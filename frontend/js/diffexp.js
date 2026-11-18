// ---------------------------------------------------------------------------
// Differential Expression — ONE implementation, built as a prototype.
//
// This file owns the whole differential-expression experience. Its panel is
// built from a prototype (see the instance at the foot of the file):
//
//   DIFFEXP           Genes > Analysis > Differential Analysis. Category A vs
//                     category B, chosen with this panel's own field/group
//                     selects.
//
// Every instance shares the statistics, the volcano, the split violins, the
// thresholds, the significance rule, the gene table, the tooltips and the
// resize/theme handling — because all of that exists exactly once, here.
// Instances share NO state: each owns its element, its dock controller, its
// request token, its result and its plot models.
//
// Owns the whole Differential Analysis view of the Genes tab's Analysis
// sub-mode: the section markup, the category/group selection, the backend
// call and every empty, loading and error state. tabs.js keeps only an empty
// host and the mount call, the same split colocalization.js /
// markerdotplot.js / nicheenrichment.js already use.
//
// The Analysis sub-mode has two views behind one switch, each a
// <div class="analysis-sections"> stack: Differential Analysis (this module)
// and Spatial Analysis (moran.js). Each analysis renders into its own element
// inside its view and never touches the other's.
//
// STATE LIVES IN THIS MODULE, not in the DOM, and is keyed per dataset. That
// is what lets the user switch to Raw, Density or Multi-RGB and come back to a
// finished analysis: tabs.js may rebuild its panel, but this module's
// _state survives and re-renders from it. Nothing here reruns the analysis on
// a tab switch or a camera move — only the Run button does.
// ---------------------------------------------------------------------------
// The behaviour of ONE differential-expression panel, written once and shared
// by every instance as a prototype (see makeDiffExpPanel below). One panel
// exists — the Genes > Analysis category comparison — and any other
// would run the same statistics, the same volcano, the same split violins, the
// same thresholds and the same table, because there is only this one
// implementation of all of it.
//
// Everything on this object is either a METHOD or a read-only default. No
// mutable object or array may be declared here: a `{}` or `[]` default would
// be shared by every instance until the first assignment replaced it, which is
// exactly the kind of cross-panel leak the split exists to prevent. All
// per-instance state is written through `this.` (own properties), and
// `_blankState()` returns a fresh object per call.
const DIFFEXP_PANEL = {
  _hostEl: null,
  _sectionEl: null,
  _ctx: null,
  _datasetName: null,
  // Per-dataset analysis state. Everything the UI needs to redraw itself.
  _state: null,
  _inflight: 0,            // generation token; late responses are discarded

  // Defaults for the significance filters. They are pure display filters —
  // changing them never re-runs the backend.
  DEFAULT_FDR: 0.05,
  DEFAULT_LFC: 0.25,

  _blankState() {
    return {
      field: null,          // categorical column key
      groupA: null,
      groupB: null,
      // Where the two groups come from. null = the ordinary category + two
      // levels selection below. Otherwise a foreign grouping that is NOT a
      // stored column, currently only:
      //   {kind:"community", key, community, groupLabel, detailLabel,
      //    embedding, color, atlas}
      // set by COMMUNITIES.findMarkers (see communities.js). Everything below
      // this line — the thresholds, the volcano, the violins, the table — is
      // untouched by it: a source only changes which endpoint produces the
      // payload and how the comparison is captioned, never how it is drawn.
      source: null,
      fdr: this.DEFAULT_FDR,
      lfc: this.DEFAULT_LFC,
      result: null,         // last successful backend payload
      ranAs: null,          // {field, groupA, groupB} the result belongs to
      running: false,
      error: null,          // {code, message}
      // Violin selection, ordered OLDEST FIRST.
      violinGenes: [],
      violinData: null,     // {gene -> {a, b}} for the genes above
      violinLoading: false,
      violinError: null,
      // Draw the shape from the expressing cells alone. A VIEW switch: the
      // same payload, read differently, with no refetch and no recomputation.
      // DEFAULT ON. Spatial transcriptomics counts are mostly zeros, so "all
      // cells" puts almost the whole density mass in a spike at zero and
      // flattens the part of the distribution the comparison is actually
      // about. The zero fraction is not lost by defaulting the other way — it
      // is the "% expressed" in every tooltip and the % A / % B table columns.
      violinExprOnly: true,
      // Ring the genes currently chosen for the violins in the volcano. Purely
      // a way of LOOKING at the plot: it reads violinGenes above and never
      // writes to it, so there is exactly one selection in this module and the
      // toggle can neither add to it, remove from it nor reset it.
      volcanoHighlightSelected: false,
      search: "",
      sortKey: "fdr",       // fdr | log2fc | abslog2fc | pct_a | pct_b
      sortDir: 1,           // 1 ascending, -1 descending
      // Minimum total expression per cell (the sum of its stored values).
      // Cells below it leave both groups at the next run; 0 keeps every cell.
      minTotal: 0,
      // The two groups' per-cell totals as histograms (/api/diffexp_totals),
      // tagged with the selection they describe (_totalsSig). `totalsLoading`
      // holds the signature being fetched.
      totals: null,
      totalsLoading: null,
    };
  },

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  // The ONE stable root. Everything this analysis owns lives inside it, so
  // that single element can be handed to the shared dock controller and
  // MOVED between the tab and a floating position without rebuilding
  // anything. `_render()` never touches it — see the render boundary below.
  // Instance identity. Defaults describe the Genes > Analysis panel and apply
  // when no config is supplied; a community instance overrides them. Every
  // one of these must be UNIQUE per instance — PANEL_ID becomes a DOM id,
  // DOCK_KEY keys the shared controller map (DOCKABLE_PANELS.create destroys
  // a previous controller with the same key), and ID_PREFIX namespaces the
  // handful of ids the body markup needs.
  PANEL_ID: "differential-expression-panel",
  DOCK_KEY: "differentialExpression",
  ID_PREFIX: "de",
  TITLE: "Differential Expression",
  HELP: "",                // what the analysis does: the title's "?" (none when empty)
  // The kind of comparison this instance is FOR. "category" is the ordinary
  // field + two levels analysis; "community" accepts only a community source
  // and shows no category controls at all. An instance never switches kind.
  KIND: "category",
  DOCK_LABELS: null,       // filled in by makeDiffExpPanel; see _dockLabels()
  _panelEl: null,

  // Three paths, deliberately distinct:
  //
  //   new dataset            -> destroy() the previous generation, build ONE
  //                             panel, render once.
  //   same dataset, same host -> nothing at all. A rebuild that hands back the
  //                             host we are already in must not re-render.
  //   same dataset, new host  -> MOVE the same element. No innerHTML, no
  //                             render, no request; the result, the selection,
  //                             the chosen genes and the plot's scroll
  //                             position all survive because the DOM survives.
  //
  // The move itself belongs to the shared dock controller: this module asks
  // for it rather than performing it.
  mount(hostEl, ctx) {
    if (!hostEl || !ctx) return;
    const name = ctx.meta?.name || null;
    // A different dataset invalidates every stored selection: level names,
    // colors and results all belong to the previous one.
    if (name !== this._datasetName) this.destroy();
    this._ctx = ctx;
    this._datasetName = name;
    if (!this._state) this._state = this._blankState();

    if (this._panelEl && this._panelEl.parentNode === hostEl) {
      this._hostEl = hostEl;
      return;                                   // already exactly where it belongs
    }

    if (!this._panelEl) {
      const panel = document.createElement("div");
      panel.id = this.PANEL_ID;
      panel.className = "differential-expression-panel pv-panel-chrome";
      panel.innerHTML = this._chrome();
      this._panelEl = panel;
      this._sectionEl = panel.querySelector(".de-section");
      hostEl.appendChild(panel);
      this._hostEl = hostEl;
      this._dockCtl = this._createDockController(panel, hostEl);
      this._enableDockGestures(this._dockCtl);
      this._wireDockButtons(panel);
      // "+" (EXPORT_ADD.plot): the ranking as a table, the volcano as a
      // picture, the comparison and the thresholds as what Open puts back.
      if (typeof EXPORT_ADD !== "undefined") {
        EXPORT_ADD.plot(panel, {
          id: "genes.diffexp", tab: "genes", provider: "table.differential_expression", label: "this ranking",
          key: () => {
            const s = this._state;
            return (s && s.result && Array.isArray(s.result.genes) && s.result.genes.length)
              ? `de:${JSON.stringify(s.ranAs)}:${s.result.genes.length}:${s.result.genes[0] && s.result.genes[0].gene}` : null;
          },
          title: () => { const r = this._state.ranAs || {}; return r.source ? `DE · community ${r.source.community}` : `DE · ${r.groupA} vs ${r.groupB}`; },
          data: () => ({ providers: [{ id: "table.differential_expression" }] }),
          picture: () => panel.querySelector(".de-volcano-canvas"),
          params: () => { const s = this._state, r = s.ranAs || {}; return Object.assign(r.source ? { community: r.source.community } : { field: r.field, group_a: r.groupA, group_b: r.groupB }, { rows: s.result.genes.length, fdr: s.fdr, lfc: s.lfc, min_total: r.minTotal || 0 }); },
          // The thresholds are live (they filter the ranking and the volcano);
          // the groups are what the comparison was run with and need a new run.
          // The parameter window embeds this very panel (the group pickers,
          // the FDR/|log2FC| inputs, the table, the volcano) — see
          // exportParams.js's embedDockablePanel.
          dockKey: this.DOCK_KEY,
          state: () => { const s = this._state, r = s.ranAs || {}; return { field: r.field || null, groupA: r.groupA || null, groupB: r.groupB || null, source: r.source ? JSON.parse(JSON.stringify(r.source)) : null, fdr: s.fdr, lfc: s.lfc, minTotal: r.minTotal || 0 }; },
          restore: (st) => {
            const genes = (typeof TABS !== "undefined" && TABS.built) ? TABS.built.find(t => t.id === "genes") : null;
            if (genes && genes.mod && genes.mod._mode !== "analysis" && typeof genes.mod._showMode === "function") genes.mod._showMode("analysis");
            if (genes && genes.mod && typeof genes.mod._showAnalysisView === "function") genes.mod._showAnalysisView("differential");
            const s = this._state;
            if (st.field != null) s.field = st.field;
            if (st.groupA != null) s.groupA = st.groupA;
            if (st.groupB != null) s.groupB = st.groupB;
            if ("source" in st) s.source = st.source || null;
            if (Number.isFinite(st.fdr)) s.fdr = st.fdr;
            if (Number.isFinite(st.lfc)) s.lfc = st.lfc;
            if (Number.isFinite(st.minTotal)) s.minTotal = st.minTotal;
            this._render();
            if (panel.scrollIntoView) panel.scrollIntoView({ block: "start" });
          },
        });
      }
      this._render();
      return;
    }

    // Same dataset, different host. The controller owns where the panel lives
    // from here on: docked it re-parents the SAME element, floating it only
    // remembers the new dock target and leaves the panel where the user put it.
    this._hostEl = hostEl;
    this.setDockHost(hostEl);
  },

  // The chrome is written ONCE and never again: _render() only replaces the
  // body of .de-section inside it, so the header, its buttons and the panel
  // root survive every render, every dock cycle and every host change.
  //
  // The heading is the analysis' own, used as the panel title rather than
  // duplicated — there is exactly one "Differential Expression" in the panel.
  // The accessible names for the two dock buttons and the drop placeholder.
  // Both panels look alike, so a screen reader has only these to tell them
  // apart — they name the panel AND where it docks, never just "Dock".
  _dockLabels() {
    return this.DOCK_LABELS || {
      undock: `Open ${this.TITLE} as a floating panel`,
      dock: `Dock ${this.TITLE}`,
      dockHere: `Dock ${this.TITLE} here`,
      placeholder: `${this.TITLE} is open as a floating panel.`,
      placeholderAria: `Dock the ${this.TITLE} panel back into its tab`,
    };
  },

  // A setting's description lives behind its "?" (paramHelp.js), never as a
  // line under it. Nothing when the shared control is not loaded.
  _help(about, text, opts) {
    return globalThis.PARAM_HELP?.html(about, text, opts) ?? "";
  },

  _chrome() {
    const L = this._dockLabels();
    const esc = (v) => String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    return `
      <header class="de-panel-header pv-panel-header">
        <h4 class="de-h pv-panel-title">${esc(this.TITLE)}</h4>
        ${this._help(this.TITLE, this.HELP, { cls: "pv-help-flush" })}
        <span class="de-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="de-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn de-undock"
                  aria-label="${esc(L.undock)}"
                  title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn de-dock"
                  aria-label="${esc(L.dock)}"
                  title="${esc(L.dock)}">⇤</button>
        </div>
      </header>
      <div class="de-panel-body pv-panel-body">
        <section class="de-section"></section>
      </div>`;
  },

  // ---- docking ------------------------------------------------------------
  // One controller, from the shared factory. It owns the docked/floating state,
  // the re-parenting, the .pv-panel-floating class and the dock buttons'
  // VISIBILITY — this module keeps no second flag and does no positioning.
  _dockCtl: null,
  _hiddenForViewExit: false,

  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: this.DOCK_KEY,
      panel: panelEl,
      dockHost: hostEl,
      undockButton: ".de-undock",
      dockButton: ".de-dock",
      hooks: {
        // Location changed, nothing else did. Deliberately NO _render() here:
        // the analysis, its result, the chosen genes and the plot's scroll
        // offset all live in the DOM that just moved. _clearViewExitHide()
        // syncs the lane itself, so exactly one sync happens either way.
        afterLocationChange: ({ floating, rehosted }) => {
          if (!floating) this._clearViewExitHide();
          else this._syncRightLane();
          // Docked by the reader (a rebuild re-hosting it is not news): say
          // so from the slot, so the Genes tab can show the view it is in.
          if (!floating && !rehosted && this._panelEl && typeof CustomEvent === "function") {
            this._panelEl.dispatchEvent(new CustomEvent("pv-panel-docked", { bubbles: true }));
          }
          this._restoreViolinScroll();
          // The panel changed size when it changed place; re-lay out from the
          // models already in hand. Never a rebuild and never a request.
          this._scheduleViolinLayout();
          this._scheduleVolcanoLayout();
        },
      },
    });
  },

  // Drag-out, drop-to-dock and the placeholder all come from the shared
  // gesture layer. The grabbable surface is the HEADER only, so the category
  // and group selects, the thresholds, the search box, the table rows and the
  // violin strip can never start a gesture. No threshold, no pointer capture
  // and no move handler of this module's own.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".de-panel-header"),
      floatingHandle: ".de-panel-header",
      nonDragSelector: ".de-header-actions",
      placeholder: (() => {
        const L = this._dockLabels();
        return {
          message: L.placeholder,
          dropMessage: "Drop to dock",
          dockLabel: L.dockHere,
          ariaLabel: L.placeholderAria,
        };
      })(),
    });
  },

  // The controller shows and hides these buttons; what they DO is wired here,
  // exactly once, on the chrome that is written once.
  _wireDockButtons(panelEl) {
    const un = panelEl.querySelector(".de-undock");
    const dk = panelEl.querySelector(".de-dock");
    if (un) un.addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    if (dk) dk.addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
  },

  // ---- thin delegations ---------------------------------------------------
  isFloating() { return !!(this._dockCtl && this._dockCtl.isFloating()); },
  undock(at) { return !!(this._dockCtl && this._dockCtl.undock(at)); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },
  bringToFront() { return !!(this._dockCtl && this._dockCtl.bringToFront()); },
  isFloatingVisible() { return this.isFloating() && !this._hiddenForViewExit; },

  // Re-parenting drops the scroll offset of the detached subtree, so the
  // remembered value is put back. Presentational only: no render, no request.
  _restoreViolinScroll() {
    const strip = this._sectionEl && this._sectionEl.querySelector(".de-violin-scroll");
    if (strip) strip.scrollLeft = this._violinScrollLeft;
  },

  setDockHost(hostEl) {
    if (!hostEl || !this._dockCtl) return false;
    return this._dockCtl.setDockHost(hostEl);
  },

  // ---- right lane ---------------------------------------------------------
  // A VISIBLE floating panel reserves space right of the cell viewer; a docked
  // or view-exit-hidden one must not. The rule lives in
  // VIEWER.RIGHT_LANE_PANELS (state-qualified to .pv-panel-floating) and the
  // recompute is VIEWER._syncRightLane(). No second implementation here, and
  // always called AFTER the state change.
  _syncRightLane() {
    if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
  },

  // Leaving the viewer hides a FLOATING panel and releases the lane. A docked
  // one is an ordinary tab section and must be left alone — hiding it would
  // blank the Analysis stack. The dock state, the selection and the result all
  // survive; returning to the viewer alone does not reveal it again.
  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    this._syncRightLane();
    return true;
  },

  showFloating() { this._clearViewExitHide(); },

  _clearViewExitHide() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
    this._syncRightLane();
  },

  // ---- Tools --------------------------------------------------------------
  // The ONE public entry for the Tools card. The caller has already made sure
  // the Genes tab exists and its Analysis sub-mode is showing the Differential
  // Analysis view; everything from here — selection, panel, computation —
  // belongs to this module.
  //
  //   first click   -> respect any valid selection, otherwise take the default
  //                    comparison, UNDOCK straight away so the panel is on
  //                    screen before any request resolves, raise it, focus it,
  //                    and start the analysis through the shared entry point.
  //   already open  -> never a second instance, never a reposition. Reveal it
  //                    if a view exit hid it, raise it, focus it, and compute
  //                    only if there is neither a valid result nor the same
  //                    request already in flight.
  //   docked        -> the same instance and the same state: undock it, which
  //                    applies the shared default placement once.
  //
  // Returns what the analysis did, or false when it could not act.
  openFromTools(ctx, opts) {
    if (ctx) this._ctx = ctx;
    const panel = this._panelEl;
    if (!panel || !panel.isConnected) return false;

    // A selection the user made and that still fits this dataset is kept; only
    // what is missing or no longer valid is filled in.
    //
    // OPEN WITH AN INITIAL CATEGORY. `opts.field` is the ONE thing a caller may
    // decide for this panel, and it decides nothing else: the two groups for it
    // come from the same defaultComparison() the no-argument path uses, and
    // every other default, rule, threshold and request below is untouched.
    // Asking for the category that is already selected is a no-op, so a
    // selection the user refined by hand survives reopening from the same card.
    // Asking for one that cannot be compared falls through to the ordinary
    // guard below rather than failing. After this the panel behaves exactly as
    // if the category had been picked in its own select.
    let picked = false;
    const wanted = (opts && opts.field) || null;
    if (wanted && this._state.field !== wanted) {
      const pick = this.defaultComparison(this._ctx, wanted);
      if (pick) { this._applyComparison(pick); picked = true; }
    }
    if (!this._selectionValid()) {
      const pick = this.defaultComparison(this._ctx);
      if (!pick) return false;
      this._applyComparison(pick);
      picked = true;
    }
    if (picked) this._render();             // the controls must show the choice

    const wasFloating = this.isFloating();
    if (wasFloating) {
      // Position and manual size are the user's; only visibility changes.
      this._clearViewExitHide();
    } else {
      this.undock();
    }
    this.bringToFront();
    this.focus();
    // Scheduled, never forced: the panel just changed size, and the shared
    // layout pass is the only thing allowed to redraw the plots.
    this._scheduleViolinLayout();
    this._scheduleVolcanoLayout();
    return this.ensureAnalysis({ force: false });
  },

  // Open THIS panel on a UMAP-community comparison.
  //
  // Called by COMMUNITIES.findMarkers (communities.js) on the community
  // instance only. The Embed tab grows no second volcano, violin or
  // significance table: it hands this instance a named comparison, and every
  // renderer below is the one the category panel uses.
  //
  // Reuse is the default. Reopening the SAME community must not re-rank, so
  // the request is left to ensureAnalysis(), which asks _hasCurrentResult()
  // and only starts work when the signature has actually moved.
  openForCommunity(ctx, source) {
    // Guard the instance contract rather than trusting the caller: a community
    // source on the category panel would replace the user's Genes analysis,
    // which is exactly what this split exists to prevent.
    if (this.KIND !== "community") return false;
    if (ctx) this._ctx = ctx;
    if (!source || !source.key || source.community === undefined) return false;
    const panel = this._panelEl;
    if (!panel || !panel.isConnected) return false;
    const s = this._state;
    if (!s) return false;

    const next = {
      kind: "community",
      key: source.key,
      community: source.community,
      groupLabel: source.groupLabel || "Community",
      detailLabel: source.detailLabel || "",
      embedding: source.embedding || "",
      color: source.color || null,
      atlas: source.atlas || null,
    };
    // A DIFFERENT community replaces the displayed one outright — the old
    // ranking, its violins and its volcano describe other cells. The same one
    // keeps everything, so reopening costs nothing.
    const changed = !s.source
      || s.source.key !== next.key
      || s.source.community !== next.community;
    s.source = next;
    if (changed) this._dropResult();
    this._render();

    // Placement and z-order come from the shared infrastructure, and mirror
    // openFromTools() above exactly: an ALREADY FLOATING panel is only
    // revealed and raised — its position, size and any in-progress request
    // are untouched — but otherwise this call floats it, in front of the
    // Cluster Analysis panel it was opened from, as its own window. That is
    // the point of "Find marker genes": a comparison the user asked to see
    // now, not a passive section waiting to be scrolled to. The panel's own
    // Dock button still docks it back into Cluster Analysis at any time —
    // that manual choice is simply not what a NEW "Find marker genes" click
    // is for, exactly as a Tools-launcher click never respects a prior dock
    // either (see openFromTools above).
    const wasFloating = this.isFloating();
    if (wasFloating) {
      this._clearViewExitHide();
    } else {
      this.undock();
    }
    this.bringToFront();
    this.focus();
    this._scheduleViolinLayout();
    this._scheduleVolcanoLayout();
    return this.ensureAnalysis({ force: false }) !== "invalid";
  },

  // Drop the displayed result and every model derived from it, leaving the
  // source and the panel itself alone. Shared by "a different community was
  // asked for" and by the invalidation the Embed tab triggers when the
  // community labelling underneath changes.
  _dropResult() {
    const s = this._state;
    if (!s) return;
    s.result = null;
    s.ranAs = null;
    s.error = null;
    s.violinGenes = [];
    s.violinFocus = null;
    s.violinData = null;
    s.violinError = null;
    this._releaseVolcanoPlot();
    this._syncTitleHelp();
  },

  // The community labelling this result was computed against is gone — a new
  // run, a different preset, a different embedding. The groups are no longer
  // the same cells, so the ranking must not stay on screen under a title that
  // still looks current. The panel itself is left where the user put it.
  invalidateSource(reason) {
    const s = this._state;
    if (!s || (!s.source && !s.result)) return false;
    this._inflight++;                // strand any in-flight community response
    s.source = null;
    this._dropResult();
    if (reason) s.error = { code: "stale_source", message: reason };
    this._render();
    return true;
  },

  // Somewhere useful and harmless inside the panel: the Run button when there
  // is nothing to read yet, otherwise the search box over the results.
  focus() {
    const panel = this._panelEl;
    if (!panel) return false;
    const target = panel.querySelector(".de-search")
      || panel.querySelector(".de-run")
      || panel.querySelector(".de-h") || panel;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => target.focus && target.focus({ preventScroll: true }));
    } else if (target.focus) {
      target.focus({ preventScroll: true });
    }
    return true;
  },

  // Drops this generation completely: the gesture layer and the controller
  // first, while the panel is still theirs, then the element, the state and
  // both request paths. Bumping _inflight is what makes a late /api/diffexp or
  // /api/diffexp_values answer land in the void instead of in the next
  // dataset's state — the two share the one token.
  destroy() {
    this._releaseViolinPlot();
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
    this._inflight++;
    this._releaseTotals();
    if (this._panelEl && this._panelEl.parentNode) {
      this._panelEl.parentNode.removeChild(this._panelEl);
    }
    this._panelEl = null;
    this._sectionEl = null;
    this._hostEl = null;
    this._ctx = null;
    this._datasetName = null;
    this._state = null;
    this._pendingScrollGene = null;
    this._violinScrollLeft = 0;
    this._hiddenForViewExit = false;
    // The floating instance is gone; release the lane unless another
    // right-lane panel is still visible.
    this._syncRightLane();
  },

  resetForDatasetSwitch() { this.destroy(); },

  // -------------------------------------------------------------------------
  // Availability
  // -------------------------------------------------------------------------
  // What the SERVER refuses on, mirrored once here so a launcher gate cannot
  // drift from what the analysis can actually do:
  //   * no gene-expression matrix   -> "no_expression"  (diffexp.py:359)
  //   * no category with two groups -> "missing_field" / "missing_groups"
  //   * a group below this floor    -> the rank-sum p-value is meaningless
  //                                    (MIN_GROUP_CELLS, diffexp.py:83/:375)
  //
  // Counting matters. meta.levels lists the levels a column DECLARES; it says
  // nothing about how many cells actually carry them in the dataset that is
  // loaded. A column with two declared levels of which one is empty — or holds
  // two cells — cannot be compared, and offering it would open a panel that
  // can only fail. So the levels are counted over ctx.fields, with the same
  // pass ridgeline.js and celltypedistribution.js already use.
  MIN_GROUP_CELLS: 3,        // mirrored from backend/diffexp.py:83

  // Cells per level of one descriptor, skipping the missing marker. Returns a
  // plain array indexed like descriptor.levels.
  _levelCounts(descriptor, fields) {
    const arr = fields && descriptor && fields[descriptor.field];
    const levels = (descriptor && descriptor.levels) || [];
    const counts = new Array(levels.length).fill(0);
    if (!arr || !arr.length) return counts;
    const missing = descriptor.missingValue ?? 255;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v === missing || v < 0 || v >= levels.length) continue;
      counts[v]++;
    }
    return counts;
  },

  // The first descriptor — in the order the Category select offers them — that
  // has two groups big enough to compare, together with those two groups.
  // Largest first, ties broken by the level index, so the answer is the same
  // on every call and on every machine. Null when no category qualifies.
  //
  // The one place a defaultComparison() result is written into _state, so both
  // callers below apply it identically.
  _applyComparison(pick) {
    const s = this._state;
    s.field = pick.field;
    s.groupA = pick.groupA;
    s.groupB = pick.groupB;
    s.error = null;
  },

  // Pure: it reads ctx and returns a value. It never touches _state, so the
  // caller decides whether to apply it.
  //
  // `field` is an OPTIONAL filter and not a second rule: naming one asks
  // exactly the same question of exactly that descriptor. It lets a caller
  // find out "can THIS category be compared, and with which two groups"
  // without knowing anything about levels, cell counts or MIN_GROUP_CELLS —
  // which is what the Tools gallery's expanded preview needs both to decide
  // which categories to offer and to name the groups in its legend. Called
  // without it, every descriptor is considered.
  defaultComparison(ctx, field) {
    const meta = ctx?.meta || (typeof VIEWER !== "undefined" ? VIEWER.meta : null);
    const fields = ctx?.fields || (typeof VIEWER !== "undefined" ? VIEWER.fields : null);
    if (!meta || !(meta.genes?.n_genes > 0)) return null;
    if (typeof getCategoricalDescriptors !== "function") return null;
    const all = getCategoricalDescriptors(meta, fields) || [];
    const cats = field ? all.filter(c => c.field === field) : all;
    for (const cat of cats) {
      const levels = cat.levels || [];
      if (levels.length < 2) continue;
      const counts = this._levelCounts(cat, fields);
      const usable = [];
      for (let i = 0; i < levels.length; i++) {
        if (counts[i] >= this.MIN_GROUP_CELLS) usable.push(i);
      }
      if (usable.length < 2) continue;
      usable.sort((a, b) => counts[b] - counts[a] || a - b);
      const [a, b] = usable;
      return {
        field: cat.field,
        groupA: String(levels[a]),
        groupB: String(levels[b]),
        counts: { [String(levels[a])]: counts[a], [String(levels[b])]: counts[b] },
      };
    }
    return null;
  },

  // The ONE availability rule: a comparison is possible exactly when a default
  // comparison can be named. The Tools card asks this, and so does anything
  // else that needs to know — there is no second rule in tabs.js.
  isAvailable(ctx) {
    return !!this.defaultComparison(ctx);
  },

  // -------------------------------------------------------------------------
  // Selection model
  // -------------------------------------------------------------------------
  // Only CATEGORICAL columns, from the same shared discovery every other tab
  // uses. Continuous columns can never appear here.
  _categories() {
    if (!this._ctx) return [];
    if (typeof getCategoricalDescriptors !== "function") return [];
    return getCategoricalDescriptors(this._ctx.meta, this._ctx.fields) || [];
  },

  _category() {
    const s = this._state;
    if (!s || !s.field) return null;
    return this._categories().find(c => c.field === s.field) || null;
  },

  // A run needs a category and two DIFFERENT levels of it — or a source that
  // has already named both groups for us.
  _selectionValid() {
    const s = this._state;
    if (s.source) return !!(s.source.key && s.source.community !== undefined);
    const cat = this._category();
    if (!cat || !s.groupA || !s.groupB) return false;
    if (s.groupA === s.groupB) return false;
    return cat.levels.includes(s.groupA) && cat.levels.includes(s.groupB);
  },

  // The displayed result belongs to an older selection than the current one.
  // A source-driven comparison has no user-editable selection to fall behind:
  // it is replaced wholesale or not at all, so it is never outdated.
  _isOutdated() {
    const s = this._state;
    if (s.source) return false;
    if (!s.result || !s.ranAs) return false;
    return s.ranAs.field !== s.field
        || s.ranAs.groupA !== s.groupA
        || s.ranAs.groupB !== s.groupB
        || (s.ranAs.minTotal || 0) !== (s.minTotal || 0)
        || (s.ranAs.scope || "") !== this._scopeKey();
  },

  // -------------------------------------------------------------------------
  // Scope
  // -------------------------------------------------------------------------
  // In an atlas the server compares the sections the browser shows, every
  // cell of each, whatever Detail they are drawn at: every request carries
  // the composition (ATLAS.tag). Outside an atlas both are no-ops.
  _tag(body) {
    return (typeof ATLAS !== "undefined" && ATLAS && typeof ATLAS.tag === "function")
      ? ATLAS.tag(body) : body;
  },

  // The shown sections' ids, in order: what a result depends on. The rows of
  // each (Detail) are left out, because the server reads every row whatever
  // the browser draws. "" outside an atlas.
  _scopeKey(comp) {
    const c = comp !== undefined ? comp
      : ((typeof ATLAS !== "undefined" && ATLAS && typeof ATLAS.composition === "function")
        ? ATLAS.composition() : null);
    return Array.isArray(c) ? c.map(e => e.section_id).join("\u0001") : "";
  },

  // Is the panel on screen (docked in a visible tab, or floating and not
  // hidden by a view exit)?
  _isShown() {
    const el = this._panelEl;
    if (!el || !el.isConnected || this._hiddenForViewExit) return false;
    return typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : true;
  },

  // The atlas composition changed (ATLAS.recompose). A result, the totals
  // histograms and the violins describe the sections they were computed
  // over, so another set of sections drops them, and an analysis that was on
  // screen or under way runs again on the new sections. A change of Detail
  // alone keeps everything: the server reads every cell of the shown
  // sections either way. Returns whether anything was dropped.
  onCompositionChanged() {
    const s = this._state;
    if (!s || s.source) return false;
    const scope = this._scopeKey();
    const stale = (s.ranAs && (s.ranAs.scope || "") !== scope)
      || (s.running && (this._runScope || "") !== scope)
      || (s.totals && s.totals.sig !== this._totalsSig())
      || (s.totalsLoading && s.totalsLoading !== this._totalsSig());
    if (!stale) return false;
    const again = !!(s.result || s.running) && this._isShown() && this._selectionValid();
    this._inflight++;                      // a late answer for the old sections lands nowhere
    s.running = false;
    s.violinLoading = false;
    s.totals = null;
    s.totalsLoading = null;
    this._dropResult();
    this._render();
    if (again) this.run();
    return true;
  },

  // -------------------------------------------------------------------------
  // Minimum total expression
  // -------------------------------------------------------------------------
  // The two groups' histograms are fetched once per selection (dataset,
  // category, two groups); moving the threshold never refetches them. The
  // slider runs in equal steps of log1p from 0 to the largest total, the axis
  // the histograms are drawn on, so the line sits under the thumb.
  TOTAL_STEPS: 1000,
  TOTAL_INSET: 8,          // px on each side: half a native range thumb

  _totalsSig() {
    const s = this._state;
    if (!s || s.source || !this._selectionValid()) return null;
    return [this._datasetName, s.field, s.groupA, s.groupB, this._scopeKey()].join("\u0000");
  },

  // The histograms of the current selection, or null while they load or when
  // they could not be had.
  _currentTotals() {
    const s = this._state;
    const sig = this._totalsSig();
    const t = s && s.totals;
    return (sig && t && t.sig === sig && !t.failed) ? t : null;
  },

  _ensureTotals() {
    const s = this._state;
    const sig = this._totalsSig();
    if (!sig || (s.totals && s.totals.sig === sig) || s.totalsLoading === sig) return;
    this._loadTotals(sig);
  },

  async _loadTotals(sig) {
    const s = this._state;
    s.totalsLoading = sig;
    let payload = null;
    try {
      payload = await apiJSON("/api/diffexp_totals", this._tag({
        dataset: this._datasetName,
        field: s.field,
        group_a: s.groupA,
        group_b: s.groupB,
      }));
    } catch (err) {
      payload = null;
    }
    // A dataset switch replaces the state; a newer selection replaces the
    // signature. Either way this answer describes nothing on screen.
    if (this._state !== s || s.totalsLoading !== sig) return;
    s.totalsLoading = null;
    s.totals = (payload && payload.status === "ok"
                && Array.isArray(payload.edges) && payload.a && payload.b)
      ? { ...payload, sig } : { sig, failed: true };
    if (this._totalsSig() === sig) this._render();
  },

  _totalPos(v, t) {
    const u = Math.log1p(t.max);
    if (!(u > 0) || !(v > 0)) return 0;
    const p = Math.round(Math.log1p(v) / u * this.TOTAL_STEPS);
    return Math.max(0, Math.min(this.TOTAL_STEPS, p));
  },

  _totalAt(pos, t) {
    if (!(pos > 0)) return 0;
    if (pos >= this.TOTAL_STEPS) return t.max;
    const v = Math.expm1(pos / this.TOTAL_STEPS * Math.log1p(t.max));
    return t.integer ? Math.round(v) : Number(v.toPrecision(3));
  },

  _fmtTotal(v, t) {
    if (!(v > 0)) return "0";
    if (t && t.integer) return String(Math.round(v));
    return String(Number(v.toPrecision(4)));
  },

  _fmtTick(v) {
    if (v >= 1e6) return `${Number((v / 1e6).toPrecision(2))}M`;
    if (v >= 1e3) return `${Number((v / 1e3).toPrecision(2))}k`;
    return String(Number(v.toPrecision(2)));
  },

  _totalsHtml(esc) {
    const s = this._state;
    if (!this._totalsSig()) return "";
    const t = this._currentTotals();
    if (!t) {
      return s.totalsLoading === this._totalsSig()
        ? `<div class="de-total de-total-pending" aria-hidden="true"></div>` : "";
    }
    const id = `${this.ID_PREFIX}-total`;
    return `
      <div class="de-total">
        <div class="de-total-head">
          <label class="de-lbl" for="${id}">Min. total expression</label>
          ${this._help("Min. total expression", "Cells whose total expression (the "
            + "sum of all their values) is below this threshold are left out of both "
            + "groups. The volcano plot, the table and the split distribution plot "
            + "then use only the cells at or above it. Run the analysis to apply it.")}
          <input class="input de-total-num" id="${id}" type="number" min="0" step="any"
                 value="${esc(this._fmtTotal(s.minTotal, t))}"
                 aria-label="Minimum total expression per cell">
        </div>
        <canvas class="de-total-hist" role="img"
                aria-label="Total expression per cell in ${esc(s.groupA)} and ${esc(s.groupB)}"></canvas>
        <input class="de-total-range" type="range" min="0" max="${this.TOTAL_STEPS}" step="1"
               value="${this._totalPos(s.minTotal, t)}"
               aria-label="Minimum total expression per cell">
      </div>`;
  },

  // Both histograms on one canvas, A above B, on the slider's log1p axis.
  // Bars are densities (count per pixel), so bins of unequal width compare;
  // each group is scaled to its own peak. Bins below the threshold are faint.
  _drawTotals() {
    const root = this._sectionEl;
    const canvas = root && root.querySelector(".de-total-hist");
    const t = this._currentTotals();
    if (!canvas || !t || typeof canvas.getContext !== "function") return;
    const box = canvas.getBoundingClientRect();
    const cw = box.width, ch = box.height;
    if (!(cw > 0 && ch > 0)) return;
    const dpr = Math.max(1, Math.min(3,
      (typeof window !== "undefined" && window.devicePixelRatio) || 1));
    const bw = Math.round(cw * dpr), bh = Math.round(ch * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const T = (typeof LIVECHARTS !== "undefined" && LIVECHARTS.tokens) ? LIVECHARTS.tokens()
      : { text: "#e4e6f0", muted: "#8085a8", border: "#252840", mono: "monospace" };
    const s = this._state;
    const L = this.TOTAL_INSET, R = this.TOTAL_INSET;
    const AX = 13, GAP = 4, HEAD = 11;
    const bandH = (ch - AX - GAP) / 2;
    const u = Math.log1p(t.max);
    const W = cw - L - R;
    const X = (v) => L + (u > 0 ? Math.log1p(Math.max(0, Math.min(v, t.max))) / u : 0) * W;
    const xt = X(s.minTotal || 0);
    const font = `9px ${T.mono}`;
    ctx.font = font;
    ctx.textBaseline = "top";
    const bands = [["a", s.groupA, 0], ["b", s.groupB, bandH + GAP]];
    for (const [side, level, top] of bands) {
      const counts = (t[side] && t[side].counts) || [];
      const base = top + bandH - 1;
      ctx.fillStyle = T.border;
      ctx.fillRect(L, base, W, 1);
      let peak = 0;
      const dens = counts.map((c, k) => {
        const w = X(t.edges[k + 1]) - X(t.edges[k]);
        const d = w > 0 ? c / w : 0;
        if (d > peak) peak = d;
        return d;
      });
      ctx.fillStyle = this._colorFor(level);
      const bar = (x0, x1, h, alpha) => {
        if (!(x1 > x0)) return;
        ctx.globalAlpha = alpha;
        ctx.fillRect(x0, base - h, Math.max(1, x1 - x0), h);
      };
      if (peak > 0) {
        for (let k = 0; k < counts.length; k++) {
          if (!counts[k]) continue;
          const x0 = X(t.edges[k]), x1 = X(t.edges[k + 1]);
          const h = Math.max(1, (dens[k] / peak) * (bandH - HEAD - 1));
          if (x1 <= xt) bar(x0, x1, h, 0.22);
          else if (x0 >= xt) bar(x0, x1, h, 0.9);
          else { bar(x0, xt, h, 0.22); bar(xt, x1, h, 0.9); }
        }
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = T.muted;
      let name = String(level == null ? "" : level);
      while (name.length > 1 && ctx.measureText(name).width > W * 0.7) name = name.slice(0, -2) + "…";
      ctx.fillText(name, L, top);
    }
    // The threshold, across both histograms.
    ctx.fillStyle = T.text;
    ctx.fillRect(Math.round(xt) - 0.75, 0, 1.5, 2 * bandH + GAP);
    // Axis labels: 0, then powers of ten, then 5s and 2s, while they fit.
    const yLab = ch - AX + 3;
    const placed = [];
    const fits = (x0, x1) => placed.every(([a, b]) => x1 + 6 <= a || x0 >= b + 6);
    const cands = [0];
    if (t.max > 0) {
      const top10 = Math.floor(Math.log10(t.max));
      for (const m of [1, 5, 2]) {
        for (let e = top10 - 3; e <= top10; e++) {
          const v = m * Math.pow(10, e);
          if (v > 0 && v <= t.max) cands.push(v);
        }
      }
    }
    ctx.fillStyle = T.muted;
    for (const v of cands) {
      const lab = this._fmtTick(v);
      const tw = ctx.measureText(lab).width;
      const x = X(v);
      const x0 = Math.max(0, Math.min(cw - tw, x - tw / 2));
      if (!fits(x0, x0 + tw)) continue;
      placed.push([x0, x0 + tw]);
      ctx.fillRect(Math.round(x), ch - AX, 1, 2);
      ctx.fillText(lab, x0, yLab);
    }
  },

  // Redraws the histograms when their box or the theme changes.
  _observeTotals() {
    this._releaseTotals();
    const canvas = this._sectionEl && this._sectionEl.querySelector(".de-total-hist");
    if (!canvas) return;
    if (typeof ResizeObserver !== "undefined") {
      this._totalsRo = new ResizeObserver(() => this._drawTotals());
      this._totalsRo.observe(canvas);
    }
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined"
        && document.body) {
      this._totalsThemeMo = new MutationObserver(() => this._drawTotals());
      this._totalsThemeMo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
  },

  _releaseTotals() {
    if (this._totalsRo) this._totalsRo.disconnect();
    this._totalsRo = null;
    if (this._totalsThemeMo) this._totalsThemeMo.disconnect();
    this._totalsThemeMo = null;
  },

  // A re-render rebuilds the controls; the one that was being used keeps focus.
  _rerenderKeeping(selector) {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const had = !!(active && typeof active.matches === "function" && active.matches(selector));
    this._render();
    if (!had) return;
    const el = this._sectionEl && this._sectionEl.querySelector(selector);
    if (el && typeof el.focus === "function") el.focus();
  },

  // The colour of one level of a GIVEN category. `_colorFor` below is the same
  // lookup against the live selection; this takes the category explicitly so a
  // displayed result can be coloured by the category it was computed for.
  _colorIn(cat, level) {
    const explicit = cat && cat.colors && cat.colors[level];
    if (explicit) return explicit;
    // Fall back to the shared per-index palette rather than inventing one.
    if (cat && typeof paletteForN === "function") {
      const i = cat.levels.indexOf(level);
      if (i >= 0) return (paletteForN(cat.levels.length) || [])[i] || "#888888";
    }
    return "#888888";
  },

  _colorFor(level) {
    return this._colorIn(this._category(), level);
  },

  // The colour a RESULT's group is drawn in, everywhere one is drawn: the
  // summary swatches, the table's Direction column, the violin halves and the
  // volcano points.
  //
  // The backend's own colour always wins. The FALLBACK is the point of this
  // helper: it resolves against the category the result was computed for —
  // summary.field, or ranAs.field — never against the live selection. While a
  // result is outdated those two are different categories, and looking the
  // level up in the newly chosen one would either miss (grey) or, worse, hit a
  // same-named level and paint the old result in a new category's colours.
  // No second colour state is introduced: this is the same descriptor lookup
  // _category() does, pointed at a different field.
  // The community's own legend colour, straight from the source the opener
  // handed over. It comes from COMMUNITIES.colorHex(), i.e. the SAME
  // paletteForN index the legend swatch, the UMAP points and the tissue points
  // are drawn with — so a community is one colour everywhere in the app. The
  // backend deliberately does not carry it: it is a frontend palette value and
  // duplicating it server-side would create a second source of truth.
  _communityColor(src) {
    return (src && src.color) || "#888888";
  },

  // "All other cells" is a reference population, not a category, so it gets the
  // established neutral context colour — the same NEUTRAL_CONTEXT_RGB the
  // viewer paints unselected/unassigned cells with — rather than a palette
  // entry that would read as a group of its own.
  _restColor() {
    const g = (typeof NEUTRAL_CONTEXT_RGB !== "undefined")
      ? NEUTRAL_CONTEXT_RGB : [110, 120, 140];
    return (typeof rgbToHex === "function")
      ? rgbToHex(g[0], g[1], g[2]) : "#6e7a8c";
  },

  _resultColor(sum, which) {
    const explicit = which === "a" ? sum.color_a : sum.color_b;
    if (explicit) return explicit;
    // A source-driven result has no category to look a level up in, and
    // falling through to _colorIn() would miss and return grey for BOTH sides.
    // Resolve from the source instead, for every consumer of this one helper
    // at once.
    const s = this._state;
    const src = (s && s.ranAs && s.ranAs.source) || (s && s.source) || null;
    if (src) return which === "a" ? this._communityColor(src) : this._restColor();
    const level = which === "a" ? sum.group_a : sum.group_b;
    const field = sum.field || (s && s.ranAs && s.ranAs.field) || null;
    const cat = field
      ? (this._categories().find(c => c.field === field) || null)
      : this._category();
    return this._colorIn(cat, level);
  },

  // Genes passing the CURRENT thresholds, in the one fixed ranking:
  // FDR ascending, then |log2FC| descending. Pure filtering over the cached
  // payload — never a backend call.
  significant() {
    const s = this._state;
    if (!s.result) return [];
    const fdrMax = Number.isFinite(s.fdr) ? s.fdr : this.DEFAULT_FDR;
    const lfcMin = Number.isFinite(s.lfc) ? s.lfc : this.DEFAULT_LFC;
    return s.result.genes
      .filter(g => g.fdr < fdrMax && Math.abs(g.log2fc) > lfcMin)
      .sort((a, b) => a.fdr - b.fdr || Math.abs(b.log2fc) - Math.abs(a.log2fc));
  },

  // -------------------------------------------------------------------------
  // Run
  // -------------------------------------------------------------------------
  // What a result BELONGS to. Only used to answer "is the thing on screen the
  // thing that was asked for" — it is never a second source of truth, it is
  // derived from _state every time it is asked for.
  _signature(sel) {
    const s = this._state;
    if (!s) return null;
    const from = sel || s.ranAs;
    if (!from) return null;
    // A source-driven comparison is identified by the community result key
    // plus the community id — that key already covers dataset, embedding,
    // coordinates and HDBSCAN parameters, so two different clusterings can
    // never be mistaken for the same comparison.
    if (from.source) {
      return [this._datasetName, "community", from.source.key,
              String(from.source.community)].join("|");
    }
    if (!from.field || !from.groupA || !from.groupB) return null;
    return [this._datasetName, from.field, from.groupA, from.groupB,
            String(from.minTotal > 0 ? from.minTotal : 0), from.scope || ""].join("\u0000");
  },

  // The signature of what the controls are asking for RIGHT NOW, as opposed to
  // what is on screen (that is _signature(s.ranAs)). Two shapes, one per source
  // kind — and getting this wrong is invisible except as wasted work: a
  // community selection described with {field, groupA, groupB}, all null for
  // it, would give a null signature that never matches, and reopening the
  // same community would re-rank every gene.
  _wantedSignature() {
    const s = this._state;
    if (!s) return null;
    if (s.source) return this._signature({ source: s.source });
    return this._signature({ field: s.field, groupA: s.groupA, groupB: s.groupB,
                             minTotal: s.minTotal, scope: this._scopeKey() });
  },

  // Is a finished ranking on screen for the CURRENT selection?
  _hasCurrentResult() {
    const s = this._state;
    if (!s || !s.result || s.error) return false;
    const want = this._wantedSignature();
    return !!want && want === this._signature(s.ranAs);
  },

  // Is a request already in flight FOR THAT SAME selection? Both stages count:
  // while the values are loading the ranking is already the current one, and
  // starting again would only throw the first run away through the shared
  // token.
  _isBusyFor() {
    const s = this._state;
    if (!s) return false;
    if (s.running) return true;
    return !!(s.violinLoading && this._hasCurrentResult());
  },

  // The ONE entry into the analysis. The Calculate button means "do it now" and
  // recomputes; Tools means "make sure it is there" and reuses.
  //
  // Returns what it did: "busy" | "reused" | "started" | "invalid".
  ensureAnalysis(opts) {
    const force = !!(opts && opts.force);
    const s = this._state;
    if (!s || !this._selectionValid()) return "invalid";
    if (this._isBusyFor()) return "busy";
    if (!force && this._hasCurrentResult()) {
      // A ranking is there. The violins may still be missing — a gene was
      // added while the values failed, say — so the canonical values path is
      // asked, never a second fetch of its own.
      if (!s.violinData && s.violinGenes.length && !s.violinLoading) this._loadViolins();
      return "reused";
    }
    this.run();
    return "started";
  },

  // Structured backend refusal vs. a server that genuinely did not answer.
  // /api/diffexp and /api/community_diffexp both reply to a DiffExpError with
  // HTTP 400 (and the community route with 503 when scikit-learn is absent),
  // carrying {status:"error", code, error}. apiJSON puts `status` and the
  // parsed `payload` on the thrown Error precisely so this distinction is
  // possible — see util.js. `fallback` is used ONLY when fetch itself failed.
  _errorFrom(err, fallback) {
    const payload = err && err.payload;
    if (err && err.status) {
      return {
        code: (payload && payload.code) || `http_${err.status}`,
        message: (payload && (payload.error || payload.message))
          || `The server rejected the request (HTTP ${err.status}).`,
      };
    }
    return { code: "network", message: fallback };
  },

  async run() {
    const s = this._state;
    if (!this._selectionValid() || s.running) return;
    const token = ++this._inflight;
    const asked = { field: s.field, groupA: s.groupA, groupB: s.groupB,
                    minTotal: s.minTotal > 0 ? s.minTotal : 0 };
    // The sections this run compares, kept with its result: the violins of
    // the result are asked for over the same ones.
    const body = s.source ? null : this._tag({
      dataset: this._datasetName,
      field: asked.field,
      group_a: asked.groupA,
      group_b: asked.groupB,
      ...(asked.minTotal > 0 ? { min_total: asked.minTotal } : {}),
    });
    asked.composition = (body && body.atlas_composition) || null;
    asked.scope = this._scopeKey(asked.composition);
    this._runScope = asked.scope;
    s.running = true;
    s.error = null;
    this._render();
    let payload;
    try {
      // Two endpoints, ONE statistic: /api/community_diffexp derives its two
      // masks from the cached community labels and calls the same
      // compute_diffexp core /api/diffexp does (backend/diffexp.py), so the
      // normalization, the Wilcoxon test, the BH correction and the log2FC
      // sign convention are literally the same code. The payload shape is
      // identical, which is why everything below renders it unchanged.
      payload = s.source
        ? await apiJSON("/api/community_diffexp", {
            dataset: this._datasetName,
            key: s.source.key,
            community: s.source.community,
            ...(s.source.atlas ? { atlas_composition: s.source.atlas } : {}),
          })
        : await apiJSON("/api/diffexp", body);
    } catch (err) {
      if (token !== this._inflight) return;   // superseded or dataset switched
      s.running = false;
      // A refusal the backend WORDED (too few cells, an unknown level, a
      // missing dependency behind the community route) arrives as HTTP 400 or
      // 503 with a structured body, which apiJSON carries on the Error; "could
      // not be reached" would blame the network for a reply the server has
      // just sent. Only a real fetch failure — no status at all — gets the
      // unreachable wording.
      s.error = this._errorFrom(err,
        "The analysis could not be reached. Check that the "
        + "server is running and try again.");
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.running = false;
    if (!payload || payload.status !== "ok") {
      s.error = {
        code: payload?.code || "failed",
        message: payload?.error
          || "The analysis failed. Try a different pair of groups.",
      };
      this._render();
      return;
    }
    s.result = payload;
    s.ranAs = s.source ? { source: s.source } : asked;
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    // A NEW payload, even for the same category and groups. _volcanoKey is
    // built from the selection and the thresholds, none of which changed on a
    // re-run, so the cached model would be kept and the plot would go on
    // showing the previous run's numbers. Dropping it through the existing
    // teardown is the whole invalidation: the key goes with the model, the
    // observers and the pending frame are released, and the _render() below
    // rebuilds all of it from this payload. No hash over the gene list, and no
    // second copy of the result to keep in step.
    this._releaseVolcanoPlot();
    this.resetViolinGenes();
    this._render();
    this._syncTitleHelp();
    this._loadViolins();
  },

  // The title's "?": what the analysis does and, once there is a result, how
  // that result was computed — the method line. Swapped in place through
  // PARAM_HELP, the way any "?" whose text depends on state is; the chrome
  // itself is never rebuilt.
  _syncTitleHelp() {
    const btn = this._panelEl && this._panelEl.querySelector(".de-panel-header .pv-help");
    if (!btn || !globalThis.PARAM_HELP) return;
    const sum = this._state && this._state.result && this._state.result.summary;
    const method = sum ? `${sum.method_label} · ${sum.normalization} · `
      + (sum.min_total > 0 ? `cells with a total of at least ${this._fmtTotal(sum.min_total)} · ` : "")
      + `${Number(sum.n_genes_tested || 0).toLocaleString("en-US")} genes tested.` : "";
    globalThis.PARAM_HELP.set(btn, method ? `${this.HELP}\n${method}` : this.HELP);
  },

  // The default ten: the one fixed ranking — FDR ascending, then
  // |log2FC| descending — restricted to genes passing the CURRENT thresholds.
  // Fewer than ten is a legitimate outcome, not an error.
  resetViolinGenes() {
    const s = this._state;
    s.violinGenes = this.significant().slice(0, this.DEFAULT_VIOLINS).map(g => g.gene);
    s.violinFocus = null;
  },

  DEFAULT_VIOLINS: 10,    // how many are shown after a run — NOT a ceiling
  VIOLIN_SLOT: 69,        // px per violin. Chosen so exactly FOUR fit in the
                          // 277px scroller at the panel's default width: at 60
                          // a fifth violin was half-visible, which reads as a
                          // clipped plot rather than as "scroll for more".
  // Below this many genuinely expressing cells the expressing-cells view draws
  // the individual values instead of a smoothed curve. A KDE over a dozen
  // points is a confident-looking shape built from almost nothing, and those
  // are exactly the rare genes the view exists to show.
  MIN_EXPR_CELLS: 20,
  MAX_TABLE_ROWS: 200,    // DOM guard: thousands of rows would stall the panel

  // Selecting a gene APPENDS it. Nothing is evicted: the ten the ranking chose
  // stay put, and manually added genes keep the order they were added in, so
  // the first one lands at position 11. Clicking an already-shown gene removes
  // it again — that is the existing removal path and the chips' × uses it too.
  // The plot scrolls horizontally instead of shrinking, so there is no reason
  // to cap the list.
  toggleGene(gene) {
    const s = this._state;
    const at = s.violinGenes.indexOf(gene);
    if (at >= 0) {
      s.violinGenes.splice(at, 1);
      if (s.violinFocus === gene) s.violinFocus = null;
    } else {
      s.violinGenes.push(gene);
      // Bring the new one into view once its values have arrived and the plot
      // has been rebuilt at its new width.
      this._pendingScrollGene = gene;
    }
    this._render();
    this._loadViolins();
  },

  // A Significant Genes row: "show me this gene". One not in the strip yet is
  // appended through toggleGene, the one append path; one already there is NOT
  // removed (that is the chip's ×), the strip just goes to it. Either way it
  // becomes the strip's focus: its slot is marked, the strip scrolls to it and
  // comes into view in the panel, so the click always shows its result.
  showGene(gene) {
    const s = this._state;
    if (!s || !gene) return "none";
    s.violinFocus = gene;
    if (!s.violinGenes.includes(gene)) {
      this.toggleGene(gene);
      return "added";
    }
    this._markViolinFocus();
    this._scrollToGene(gene);
    this._violinScrollLeft = this._violinStripScrollLeft();
    this._revealViolins();
    return "focused";
  },

  // The focus mark on the violins already drawn, without a redraw. _drawViolins
  // sets the same class, so the mark survives every later layout pass.
  _markViolinFocus() {
    const root = this._sectionEl;
    const focus = this._state && this._state.violinFocus;
    if (!root) return;
    root.querySelectorAll(".de-violin").forEach(g =>
      g.classList.toggle("de-violin-focus", !!focus && g.getAttribute("data-gene") === focus));
  },

  _violinStripScrollLeft() {
    const root = this._sectionEl;
    const strip = root && root.querySelector(".de-violin-scroll");
    return strip ? strip.scrollLeft : 0;
  },

  _pendingScrollGene: null,
  _violinScrollLeft: 0,     // the strip's offset, carried across renders and moves
  _violinModel: null,       // the FACTS, rebuilt only when the data changes
  _violinLayout: null,      // the GEOMETRY of the last drawn pass
  _violinBox: null,         // the box that geometry was computed for
  _violinRo: null,          // the ONE ResizeObserver on the strip
  _violinRaf: 0,            // pending one-per-frame layout
  _violinCtx: null,         // cached 2D context for measureText

  // Scrolls the plot so a given gene's slot is fully visible. Called after the
  // render that added it, because only then does the slot exist.
  _scrollToGene(gene) {
    const root = this._sectionEl;
    if (!root || !gene) return;
    const scroller = root.querySelector(".de-violin-scroll");
    if (!scroller) return;
    const i = this._state.violinGenes.indexOf(gene);
    if (i < 0) return;
    // The slot is responsive, so the scroll target has to come from the
    // layout that was actually drawn — VIOLIN_SLOT is only the reference.
    const slot = (this._violinLayout && this._violinLayout.slot) || this.VIOLIN_SLOT;
    const left = i * slot;
    const right = left + slot;
    const view = scroller.clientWidth;
    if (right > scroller.scrollLeft + view) scroller.scrollLeft = right - view;
    else if (left < scroller.scrollLeft) scroller.scrollLeft = left;
  },

  // Paint the gene in the viewer through the Genes tab's OWN picker, so the
  // Raw sub-mode, the gene pill and VIEWER._lastColors all stay consistent.
  // Deliberately does not touch the analysis state: the result, the selection
  // and the violins all survive.
  showInViewer(gene) {
    const tab = (typeof TABS !== "undefined" && TABS.built)
      ? TABS.built.find(t => t.id === "genes") : null;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    if (tab && tab.mod && typeof tab.mod._pickGene === "function" && ctx) {
      tab.mod._pickGene(gene, ctx);
    }
  },

  // Fetches per-cell values for the SELECTED genes only. Never the matrix.
  async _loadViolins() {
    const s = this._state;
    if (!s.result || !s.violinGenes.length) {
      s.violinData = null;
      this._render();
      return;
    }
    const token = ++this._inflight;
    s.violinLoading = true;
    s.violinError = null;
    this._render();
    let payload;
    try {
      // Same split as run(): the community path resolves the identical two
      // masks and reaches the identical per-cell sampling code, so the violins
      // are drawn from the same numbers a category comparison would produce.
      payload = s.ranAs.source
        ? await apiJSON("/api/community_diffexp_values", {
            dataset: this._datasetName,
            key: s.ranAs.source.key,
            community: s.ranAs.source.community,
            genes: s.violinGenes,
            ...(s.ranAs.source.atlas
              ? { atlas_composition: s.ranAs.source.atlas } : {}),
          })
        : await apiJSON("/api/diffexp_values", {
            dataset: this._datasetName,
            field: s.ranAs.field,
            group_a: s.ranAs.groupA,
            group_b: s.ranAs.groupB,
            ...(s.ranAs.minTotal > 0 ? { min_total: s.ranAs.minTotal } : {}),
            // The result's own sections, so the violins show its cells.
            ...(s.ranAs.composition ? { atlas_composition: s.ranAs.composition } : {}),
            genes: s.violinGenes,
          });
    } catch (err) {
      if (token !== this._inflight) return;
      s.violinLoading = false;
      s.violinError = this._errorFrom(err,
        "The expression values for these genes could not be "
        + "loaded. Try running the analysis again.").message;
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.violinLoading = false;
    if (!payload || payload.status !== "ok") {
      s.violinError = payload?.error || "The expression values could not be loaded.";
      this._render();
      return;
    }
    const by = {};
    for (const g of payload.genes) by[g.gene] = g;
    s.violinData = by;
    this._render();
  },

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  // The render boundary: this writes ONLY into the section inside the stable
  // root. #differential-expression-panel, its host and any chrome added later
  // are never replaced, which is what lets the element be moved with its
  // listeners, its scroll position and its state intact.
  _render() {
    if (!this._sectionEl) return;
    const s = this._state;

    // The community panel before anything has been asked of it. Checked FIRST,
    // ahead of the categorical discovery below: this panel has no category
    // controls, so enumerating descriptors for it is work whose result it can
    // never use, and falling through would offer a comparison it cannot run.
    // Docked in the Embed rail this is also its resting state, so it stays one
    // short line rather than a large empty frame.
    if (this.KIND === "community" && !s.source) {
      this._sectionEl.innerHTML =
        `<p class="muted de-empty">Select a community in UMAP Communities and `
        + `choose <strong>Find marker genes</strong>.</p>`;
      this._releaseViolinPlot();
      this._releaseVolcanoPlot();
      return;
    }

    const cats = this._categories();
    const cat = this._category();
    const esc = (v) => String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

    // A community comparison needs no categorical column at all, so the empty
    // state below must not swallow it.
    if (!cats.length && !s.source) {
      // The heading is the panel header's, so the empty state is only the
      // explanation — writing a second one here would duplicate the title.
      this._sectionEl.innerHTML =
        `<p class="muted de-empty">This dataset has no categorical annotation `
        + `to compare, so there are no groups to test.</p>`;
      return;
    }

    const levelOptions = (selected, exclude) => (cat ? cat.levels : [])
      .map(l => `<option value="${esc(l)}"${l === selected ? " selected" : ""}`
              + `${l === exclude ? " disabled" : ""}>${esc(l)}</option>`).join("");

    const swatch = (level) => level
      ? `<span class="de-swatch" style="background:${esc(this._colorFor(level))}"
              aria-hidden="true"></span>`
      : `<span class="de-swatch de-swatch-empty" aria-hidden="true"></span>`;

    const canRun = this._selectionValid() && !s.running;

    // A source-driven comparison has no category controls, because none could
    // express it: the two groups come from a cached community labelling, not
    // from a stored column. This is the ONLY layout the community panel ever
    // renders, and it carries no way back to a category comparison — that
    // analysis lives in its own panel under Genes, which this one never
    // touches.
    if (s.source) {
      const src = s.source;
      const sub = [src.detailLabel, src.embedding].filter(Boolean).map(esc);
      this._sectionEl.innerHTML = `
        <div class="de-source" role="status">
          <div class="de-vs">
            <span class="de-vs-group"><span class="de-swatch"
              style="background:${esc(this._communityColor(src))}"
              aria-hidden="true"></span>${esc(src.groupLabel)}</span>
            <span class="de-vs-sep">vs.</span>
            <span class="de-vs-group"><span class="de-swatch"
              style="background:${esc(this._restColor())}"
              aria-hidden="true"></span>All other UMAP cells</span>
          </div>
          ${sub.length ? `<p class="muted de-source-sub">${sub.join(" · ")}</p>` : ""}
          <p class="muted de-source-note">Exploratory groups derived from the
            stored 2D projection — not validated cell types, and not Leiden
            communities. &ldquo;All other cells&rdquo; is every other cell this
            embedding actually placed.</p>
        </div>

        <div class="de-actions">
          <button class="btn btn-primary de-run" ${canRun ? "" : "disabled"}>
            ${s.running ? "Running…" : "Run differential expression"}</button>
        </div>

        <div class="de-body">${this._bodyHtml(esc)}</div>`;
      this._wire();
      this._afterRenderPlots();
      return;
    }

    this._sectionEl.innerHTML = `
      <div class="de-controls">
        <label class="de-lbl" for="${this.ID_PREFIX}-cat">Category</label>
        <select class="input pv-flat-select de-cat" id="${this.ID_PREFIX}-cat"
                aria-label="Categorical column to compare within">
          <option value=""${s.field ? "" : " selected"}>Select a category…</option>
          ${cats.map(c => `<option value="${esc(c.field)}"`
            + `${c.field === s.field ? " selected" : ""}>${esc(c.fieldLabel)}</option>`).join("")}
        </select>

        <label class="de-lbl" for="${this.ID_PREFIX}-a">Group A</label>
        <div class="de-group-row">
          ${swatch(s.groupA)}
          <select class="input pv-flat-select de-a" id="${this.ID_PREFIX}-a" ${cat ? "" : "disabled"}
                  aria-label="First comparison group">
            <option value=""${s.groupA ? "" : " selected"}>Select a group…</option>
            ${levelOptions(s.groupA, s.groupB)}
          </select>
        </div>

        <label class="de-lbl" for="${this.ID_PREFIX}-b">Group B</label>
        <div class="de-group-row">
          ${swatch(s.groupB)}
          <select class="input pv-flat-select de-b" id="${this.ID_PREFIX}-b" ${cat ? "" : "disabled"}
                  aria-label="Second comparison group">
            <option value=""${s.groupB ? "" : " selected"}>Select a group…</option>
            ${levelOptions(s.groupB, s.groupA)}
          </select>
        </div>
      </div>

      ${this._totalsHtml(esc)}

      <div class="de-actions">
        <button class="btn btn-primary de-run" ${canRun ? "" : "disabled"}>
          ${s.running ? "Running…" : "Run differential expression"}</button>
      </div>

      <div class="de-body">${this._bodyHtml(esc)}</div>`;

    this._wire();
    this._afterRenderPlots();
    this._observeTotals();
    this._drawTotals();
    this._ensureTotals();
  },

  // The plot half of _render(), split out so the two markup branches (the
  // ordinary category controls and the source-driven banner) cannot drift
  // apart in how they rebuild the violins and the volcano.
  _afterRenderPlots() {
    // The model is a function of the DATA, so it is rebuilt here — where the
    // data may have changed — and never by a resize. The first layout runs
    // straight away so the plot is complete in this frame; every later one is
    // scheduled by the observer.
    this._violinModel = this._buildViolinModel();
    this._violinLayout = null;
    this._violinBox = null;
    if (this._violinModel) {
      this._observeViolinBox();
      this._layoutViolins();
    } else {
      this._releaseViolinOnly();
    }
    // The volcano follows the same three steps, with one difference: its model
    // is a function of the RESULT and the two thresholds only, so a search
    // keystroke or a table sort — both of which re-render — reuses the model
    // that is already built instead of walking every gene again. The
    // canvas element is new after every render, so the geometry is always
    // discarded and drawn afresh.
    const volcanoKey = this._volcanoKey();
    if (!volcanoKey) {
      this._releaseVolcanoPlot();
    } else {
      if (!this._volcanoModel || this._volcanoModelKey !== volcanoKey) {
        this._volcanoModel = this._buildVolcanoModel();
        this._volcanoModelKey = volcanoKey;
      }
      this._volcanoLayout = null;
      this._volcanoBox = null;
      if (this._volcanoModel) {
        this._observeVolcanoBox();
        this._layoutVolcano();
      } else {
        this._releaseVolcanoPlot();
      }
    }
    if (this._pendingScrollGene) {
      this._scrollToGene(this._pendingScrollGene);
      // Cleared only once the gene is actually drawn; until its values arrive
      // the slot does not exist yet and the scroll would be a no-op. Then the
      // strip itself is brought into view, because the row that asked for it
      // usually sits far below it in the panel.
      if (this._state.violinData && this._state.violinData[this._pendingScrollGene]) {
        this._pendingScrollGene = null;
        this._revealViolins();
      }
    }
  },

  // Everything below the Run button: the state message OR the summary.
  _bodyHtml(esc) {
    const s = this._state;
    const cat = this._category();

    if (s.running) {
      return `<div class="de-state de-running" role="status">
        <span class="de-spinner" aria-hidden="true"></span>
        Comparing both groups across every gene…</div>`;
    }
    if (s.error) {
      return `<div class="de-state de-error" role="alert">
        <strong>Analysis failed.</strong> ${esc(s.error.message)}</div>`;
    }
    if (!s.result) {
      if (s.source) {
        return `<div class="de-state">Ready. Run the analysis to compare
          <strong>${esc(s.source.groupLabel)}</strong> with
          <strong>all other cells</strong> of
          ${esc(s.source.embedding || "the embedding")} across all
          ${esc(this._ctx?.meta?.genes?.n_genes ?? "")} genes.</div>`;
      }
      // Distinct empty states, so the message always names the next action.
      if (!s.field) {
        return `<div class="de-state">Choose a category to compare within.</div>`;
      }
      if (!s.groupA || !s.groupB) {
        return `<div class="de-state">Choose two groups of
          ${esc(cat ? cat.fieldLabel : "this category")} to compare.</div>`;
      }
      if (s.groupA === s.groupB) {
        return `<div class="de-state de-invalid">Group A and Group B must be
          different. Pick another level for one of them.</div>`;
      }
      return `<div class="de-state">Ready. Run the analysis to compare
        <strong>${esc(s.groupA)}</strong> with <strong>${esc(s.groupB)}</strong>
        across all ${esc(this._ctx?.meta?.genes?.n_genes ?? "")} genes.</div>`;
    }

    const sum = s.result.summary;
    const sig = this.significant();
    const outdated = this._isOutdated();
    // The thresholds sit ABOVE both plots, because they govern both: the
    // volcano's reference lines and point colours and the violin selection all
    // read the same two numbers. The violin block is skipped when nothing
    // passes them — there would be nothing to draw — but the VOLCANO is not:
    // an empty result is exactly when the reader needs to see the cloud and
    // where the lines fall relative to it.
    const violins = sig.length ? this._violinsHtml(esc, sum, sig) : "";
    return `
      ${outdated ? `<div class="de-state de-outdated" role="status">
        These results are for
        <strong>${esc(sum.group_a)}</strong> vs <strong>${esc(sum.group_b)}</strong>.
        The selection has changed since — run the analysis again to update
        them.</div>` : ""}
      <div class="de-summary">
        <div class="de-vs">
          <span class="de-vs-group"><span class="de-swatch"
            style="background:${esc(this._resultColor(sum, "a"))}"
            aria-hidden="true"></span>${esc(sum.group_a)}</span>
          <span class="de-vs-sep">vs.</span>
          <span class="de-vs-group"><span class="de-swatch"
            style="background:${esc(this._resultColor(sum, "b"))}"
            aria-hidden="true"></span>${esc(sum.group_b)}</span>
        </div>
        <dl class="de-stats">
          <div><dt>Group A</dt><dd>${esc(this._groupSizeText(sum, "a"))}</dd></div>
          <div><dt>Group B</dt><dd>${esc(this._groupSizeText(sum, "b"))}</dd></div>
          <div><dt>Significant genes</dt><dd>${sig.length.toLocaleString("en-US")}</dd></div>
          ${this._testRowsHtml(esc, sum)}
        </dl>
        ${this._notMeasuredHtml(esc, sum)}
      </div>
      ${this._thresholdsHtml(esc)}
      ${sig.length === 0 ? `<div class="de-state de-none">No gene passes
        FDR &lt; ${s.fdr} and |log2 fold change| &gt; ${s.lfc}. Loosen the
        thresholds, or compare groups that differ more.</div>` : ""}
      <div class="de-sub">
        <div class="de-sub-head">
          <h5 class="de-h2">Volcano Plot ${this._help("Volcano Plot", "Each point is one "
            + `tested gene. To the right of zero a gene is higher in ${sum.group_a}, to the `
            + `left higher in ${sum.group_b}. The dashed lines are the thresholds above; the `
            + "shaded zone is where a gene does not pass them.\n"
            + "Both axes are compressed, so every gene fits and none is pinned to an edge: "
            + "-log10 FDR is on a log scale above about 1, the fold change on a log scale "
            + "beyond ±1. The ticks read the true values.\n"
            + "A gene expressed in only one group has no real fold change: it sits in that "
            + `group's side rail (only in ${sum.group_a} on the right, only in `
            + `${sum.group_b} on the left), at its true height.\n`
            + "Scroll to zoom, drag to pan, double-click or Reset zoom for the whole plot. "
            + "Click a significant point to add it to the Split Distribution Plot.")}</h5>
          <button type="button" class="btn-mini de-vol-hl${
              s.volcanoHighlightSelected ? " active" : ""}"
            aria-pressed="${!!s.volcanoHighlightSelected}"
            title="Highlight the genes currently selected for the Split Distribution Plot"
            >Highlight selected genes</button>
          <button type="button" class="btn-mini de-vol-reset" hidden
            title="Show the whole plot again (or double-click it)">Reset zoom</button>
        </div>
        ${this._volcanoHtml(esc, sum)}
      </div>
      ${violins ? `<div class="de-sub">
        <h5 class="de-h2">Split Distribution Plot ${this._help("Split Distribution Plot",
          `Each violin is one gene: the left half is ${sum.group_a}, the right half `
          + `${sum.group_b}, on one shared scale. Hover a violin for its numbers (each `
          + "group's share of cells expressing the gene, and its mean); click it to find "
          + "the gene in the Volcano Plot.")}</h5>
        ${violins}
      </div>` : ""}
      ${sig.length ? `<div class="de-sub">
        <h5 class="de-h2">Significant Genes</h5>
        ${this._tableHtml(esc, sum, sig)}
      </div>` : ""}`;
  },

  // A group's size as the server counted it: every cell of the shown
  // sections the test read, whatever Detail the browser draws, and how many
  // sections they come from when there are several.
  _groupSizeText(sum, side) {
    const n = Number(side === "a" ? sum.n_cells_a : sum.n_cells_b) || 0;
    const k = Number(side === "a" ? sum.n_sections_a : sum.n_sections_b) || 0;
    const multi = (sum.test && sum.test !== "wilcoxon") || (sum.n_sections || 0) > 1;
    return `${n.toLocaleString("en-US")} cells`
      + (multi && k ? ` · ${k} section${k === 1 ? "" : "s"}` : "");
  },

  // The test the server ran (backend/diffexp.py, Across sections), in words;
  // "" for a result that does not say (a community comparison).
  _testText(sum) {
    const n = (k) => `${k} section${k === 1 ? "" : "s"}`;
    if (sum.test === "pseudobulk_paired_t") {
      return `Pseudobulk across ${n(sum.n_sections_a)} (paired t-test)`;
    }
    if (sum.test === "pseudobulk_welch") {
      return `Pseudobulk, ${sum.n_sections_a} vs ${n(sum.n_sections_b)} (Welch's t-test)`;
    }
    if (sum.test === "wilcoxon") return `Per-cell Wilcoxon (${n(Math.max(1, sum.n_sections || 1))})`;
    return "";
  },

  _testHelpText(sum) {
    const cells = sum.pseudobulk_min_cells || 10;
    if (sum.test === "pseudobulk_paired_t") {
      return "Cells of one section are not independent samples, so each section is a "
        + "replicate: per gene and group, the mean of log1p(CP10K) over the group's cells "
        + "in the section. The differences between the two groups' means are tested "
        + "across the sections with a two-sided paired t-test, then corrected with "
        + `Benjamini-Hochberg. Sections with at least ${cells} cells of each group take part.`;
    }
    if (sum.test === "pseudobulk_welch") {
      return "Each section is one replicate: per gene, the mean of log1p(CP10K) over its "
        + "cells. The two groups of sections are compared with Welch's t-test, then "
        + `corrected with Benjamini-Hochberg. Sections with at least ${cells} cells take part.`;
    }
    const base = "Each cell is one sample: a two-sided Wilcoxon rank-sum test, then "
      + "Benjamini-Hochberg.";
    if (sum.method_requested === "wilcoxon") return `${base} The per-cell test was asked for.`;
    if ((sum.scope && sum.scope.n_sections > 1) || (sum.n_sections || 0) > 1) {
      const k = sum.n_sections_usable || 0;
      const need = sum.pseudobulk_min_sections || 3;
      return `${base} Sections become replicates, compared with a paired t-test, when at `
        + `least ${need} of them hold at least ${cells} cells of each group; `
        + `${k === 0 ? "none does" : k === 1 ? "1 does" : `${k} do`} here.`;
    }
    return base;
  },

  // The test and, in an atlas, the sections it read (ATLAS.scopeText): rows
  // of the summary, under the group sizes.
  _testRowsHtml(esc, sum) {
    const test = this._testText(sum);
    if (!test) return "";
    const scope = (typeof ATLAS !== "undefined" && ATLAS && typeof ATLAS.scopeText === "function")
      ? ATLAS.scopeText({ allCells: true }) : "";
    // A narrow panel wraps the row between words, never inside "(paired t-test)".
    const at = test.lastIndexOf(" (");
    const text = at > 0
      ? `${esc(test.slice(0, at))} <span class="de-nowrap">${esc(test.slice(at + 1))}</span>`
      : esc(test);
    return `<div><dt class="de-test-dt">Test ${this._help("Test", this._testHelpText(sum))}</dt>`
      + `<dd class="de-test">${text}</dd></div>`
      + (scope ? `<div><dt>Scope</dt><dd class="de-scope">${esc(scope)}</dd></div>` : "");
  },

  // Sections measured on different gene panels (backend/diffexp.py): genes
  // either group has too few MEASURED cells for were not tested, and genes
  // some cells' sections lacked were compared over the measured cells only.
  // Both are said here, under the method line — never silently dropped. The
  // backend sends these keys only when the panels differ.
  _notMeasuredHtml(esc, sum) {
    const nNot = sum.n_genes_not_measured || 0, nPart = sum.n_genes_partial || 0;
    if (!nNot && !nPart) return "";
    const listed = (sum.genes_not_measured || []).slice(0, 12);
    const more = nNot - listed.length;
    const names = listed.length
      ? ` (${listed.map(esc).join(", ")}${more > 0 ? `, and ${more.toLocaleString("en-US")} more` : ""})` : "";
    return `<p class="muted de-not-measured">${nNot
        ? `${nNot.toLocaleString("en-US")} gene${nNot === 1 ? "" : "s"} not tested: not measured
           in enough cells of one group${names}. ` : ""}${nPart
        ? `${nPart.toLocaleString("en-US")} gene${nPart === 1 ? " was" : "s were"} compared over
           the cells whose section measured ${nPart === 1 ? "it" : "them"}.` : ""}</p>`;
  },

  // Display-only filters. Changing them re-filters the cached payload and
  // never calls the backend again — that is the whole reason the full table
  // is fetched once.
  _thresholdsHtml(esc) {
    const s = this._state;
    return `
      <div class="de-thresholds">
        <label class="de-th-item">FDR &lt;
          <input class="input de-fdr" type="number" step="0.01" min="0" max="1"
                 value="${s.fdr}" aria-label="Maximum false discovery rate">
        </label>
        <label class="de-th-item">|log2 FC| &gt;
          <input class="input de-lfc" type="number" step="0.05" min="0"
                 value="${s.lfc}" aria-label="Minimum absolute log2 fold change">
        </label>
      </div>`;
  },

  _sorted(sig) {
    const s = this._state;
    const q = s.search.trim().toLowerCase();
    const rows = q ? sig.filter(g => g.gene.toLowerCase().includes(q)) : sig;
    const key = s.sortKey, dir = s.sortDir;
    if (key === "gene") {
      return rows.slice().sort((a, b) => a.gene.localeCompare(b.gene) * dir);
    }
    const val = (g) => key === "abslog2fc" ? Math.abs(g.log2fc) : g[key];
    return rows.slice().sort((a, b) => {
      const d = val(a) - val(b);
      if (d) return d * dir;
      // Sorting by FDR breaks ties by |log2FC| descending — the SAME ranking
      // significant() uses to pick the default five, so those five sit at the
      // top of the table instead of being scattered among the many genes that
      // share an FDR of 0. Any other column falls back to the gene name, which
      // keeps the order independent of the filter that produced the array.
      if (key === "fdr") {
        const m = Math.abs(b.log2fc) - Math.abs(a.log2fc);
        if (m) return m;
      }
      return a.gene.localeCompare(b.gene);
    });
  },

  _tableHtml(esc, sum, sig) {
    const s = this._state;
    const rows = this._sorted(sig);
    const shown = rows.slice(0, this.MAX_TABLE_ROWS);
    const sel = new Set(s.violinGenes);
    const arrow = (k) => s.sortKey === k ? (s.sortDir === 1 ? " ▲" : " ▼") : "";
    const th = (k, label, title) =>
      `<th class="de-th${s.sortKey === k ? " de-th-on" : ""}" data-sort="${k}"` +
      ` role="button" tabindex="0" title="${esc(title)}"` +
      ` aria-sort="${s.sortKey === k ? (s.sortDir === 1 ? "ascending" : "descending") : "none"}">` +
      `${esc(label)}${arrow(k)}</th>`;

    return `
      <div class="de-table-wrap">
        <div class="de-table-head">
          <input class="input de-search" type="search" placeholder="Search genes…"
                 value="${esc(s.search)}" aria-label="Filter the results by gene name">
          <button class="btn-mini de-reset-top" ${sel.size ? "" : "disabled"}
            title="Show the ${this.DEFAULT_VIOLINS} highest-ranked significant genes again"
            >Reset to top ${this.DEFAULT_VIOLINS}</button>
        </div>
        ${s.violinGenes.length ? `<div class="de-chips">
          ${s.violinGenes.map(g => `<span class="de-chip" data-gene="${esc(g)}">
            ${esc(g)}<button class="de-chip-x" data-gene="${esc(g)}"
              aria-label="Remove ${esc(g)} from the violin plots">×</button></span>`).join("")}
        </div>` : ""}
        <div class="de-table-scroll">
          <table class="de-table">
            <thead><tr>
              ${th("gene", "Gene", "Sort by gene name")}
              ${th("log2fc", "log2FC", "Sort by signed log2 fold change")}
              ${th("abslog2fc", "|FC|", "Sort by absolute log2 fold change")}
              ${th("fdr", "FDR", "Sort by false discovery rate")}
              ${th("mean_a", "Mean A", "Sort by mean expression in group A")}
              ${th("mean_b", "Mean B", "Sort by mean expression in group B")}
              ${th("pct_a", "% A", "Sort by percentage expressing in group A")}
              ${th("pct_b", "% B", "Sort by percentage expressing in group B")}
              <th class="de-th-plain">Direction</th>
              <th class="de-th-plain"><span class="de-sr">Show in viewer</span></th>
            </tr></thead>
            <tbody>
              ${shown.map(g => {
                const up = g.log2fc >= 0;
                const on = sel.has(g.gene);
                return `<tr class="de-row${on ? " de-row-on" : ""}" data-gene="${esc(g.gene)}"
                  role="button" tabindex="0"
                  aria-pressed="${on}"
                  aria-label="${esc(g.gene)}, ${up ? "up in " + sum.group_a : "up in " + sum.group_b}">
                  <td class="de-td-gene">${on ? `<span class="de-row-mark"
                    aria-hidden="true">●</span>` : ""}${esc(g.gene)}</td>
                  <td class="de-num">${g.log2fc >= 0 ? "+" : ""}${g.log2fc.toFixed(2)}</td>
                  <td class="de-num">${Math.abs(g.log2fc).toFixed(2)}</td>
                  <td class="de-num">${esc(this._fmtP(g.fdr))}</td>
                  <td class="de-num">${g.mean_a.toFixed(2)}</td>
                  <td class="de-num">${g.mean_b.toFixed(2)}</td>
                  <td class="de-num">${(g.pct_a * 100).toFixed(0)}%</td>
                  <td class="de-num">${(g.pct_b * 100).toFixed(0)}%</td>
                  <td class="de-dir"><span class="de-swatch" aria-hidden="true"
                    style="background:${esc(this._resultColor(sum, up ? "a" : "b"))}"></span
                    >Up in ${esc(up ? "A" : "B")}</td>
                  <td><button class="de-show" data-gene="${esc(g.gene)}"
                    title="Paint this gene in the viewer"
                    aria-label="Show ${esc(g.gene)} in the viewer">◉</button></td>
                </tr>`;
              }).join("")}
            </tbody>
          </table>
        </div>
        <p class="muted de-table-note">
          ${rows.length > shown.length
            ? `Showing the first ${shown.length} of ${rows.length.toLocaleString("en-US")} matching genes — refine the search or the thresholds to narrow it.`
            : `${rows.length.toLocaleString("en-US")} gene${rows.length === 1 ? "" : "s"} shown.`}
          Click a row to put that gene in the violin plots.</p>
      </div>`;
  },

  // -------------------------------------------------------------------------
  // Split violins. One SVG, one shared y-scale, one violin per gene: the LEFT
  // half is group A, the RIGHT half group B. A split violin (rather than two
  // side-by-side ones) is what makes the overlap of the two distributions
  // readable at a glance, which is the whole point of the panel.
  // -------------------------------------------------------------------------
  // ---- the split violin strip ---------------------------------------------
  // Three separate steps, so a resize costs geometry and nothing else:
  //
  //   _buildViolinModel()   the FACTS, from the loaded state alone: which genes,
  //                         their densities, the shared domain, the colours and
  //                         the tooltips. Width plays no part, so a resize never
  //                         rebuilds it and the per-cell values fetched once are
  //                         simply reused.
  //   _computeViolinLayout() the GEOMETRY, from a measured box. Pure arithmetic.
  //   _drawViolins()        the only place that writes the plot's SVG.
  //
  // _violinsHtml() below produces the surrounding shell — legend, the
  // Shape-from control, the fixed y-axis, the notes; only the
  // <svg class="de-violin-svg"> is left empty for _drawViolins to fill.

  // Slot geometry. VIOLIN_SLOT is the REFERENCE: at the docked width four
  // violins fit, which is what that constant was chosen for, so dividing the
  // measured strip by four reproduces 69px there and grows or shrinks from it.
  VIOLIN_VISIBLE_TARGET: 4,
  VIOLIN_SLOT_MIN: 46,     // below this the two halves are no longer readable
  VIOLIN_SLOT_MAX: 132,    // above it a single violin looks absurd in a wide panel

  // The REFERENCE drawing, i.e. the plot as drawn docked. Every scaled value
  // below is this value times a bounded factor, so the docked panel draws
  // the picture these numbers describe.
  VIOLIN_H: 190,           // plot height at the reference
  VIOLIN_AXIS_W: 34,       // the fixed y-axis gutter at the reference
  VIOLIN_PAD_T: 8,
  VIOLIN_PAD_B: 34,        // the gene label and the direction line live in here
  VIOLIN_FONT_GENE: 8,     // .de-v-gene
  VIOLIN_FONT_TICK: 7.5,   // .de-v-tick and .de-v-ylabel
  VIOLIN_FONT_DIR: 7.5,    // .de-v-dir

  // Type follows the SLOT, because horizontal space is what limits a label.
  // The floor keeps the mono face legible; the ceiling stops the labels from
  // dominating a very wide panel.
  VIOLIN_TYPE_K_MIN: 0.9,
  VIOLIN_TYPE_K_MAX: 1.8,
  VIOLIN_FONT_MIN: 7,
  VIOLIN_FONT_MAX: 15,

  // Height follows the PANEL, and only while floating — see _measureViolinBox.
  // The share is chosen so the panel's own opening height (~354px) reproduces
  // the 190px reference; the floor keeps a readable plot at the panel's 300px
  // minimum, the ceiling stops one plot from filling a tall screen alone.
  VIOLIN_H_SHARE: 0.54,
  VIOLIN_H_MIN: 150,
  VIOLIN_H_MAX: 420,

  _buildViolinModel() {
    const s = this._state;
    if (!s || !s.result || !s.violinData) return null;
    const sum = s.result.summary;
    const genes = s.violinGenes.filter(g => s.violinData && s.violinData[g]);
    if (!genes.length) return null;

    const colA = this._resultColor(sum, "a");
    const colB = this._resultColor(sum, "b");
    const stats = {};
    for (const g of s.result.genes) stats[g.gene] = g;

    // Shared y domain across all genes, so heights stay comparable. BOTH
    // samples are considered even though only one is drawn: they are thinned
    // independently, so `expr_values` can hold a value the strided `values`
    // dropped, and the axis must not move when the view is switched.
    let hi = 0;
    for (const gene of genes) {
      const d = s.violinData[gene];
      for (const side of ["a", "b"]) {
        for (const arr of [d[side].values, d[side].expr_values]) {
          if (arr && arr.length) hi = Math.max(hi, arr[arr.length - 1]);
        }
      }
    }
    if (!(hi > 0)) hi = 1;
    const lo = 0;                              // expression starts at zero

    const KDE_N = (typeof QCVIOLINCORE !== "undefined" && QCVIOLINCORE.KDE_N) || 64;
    const exprOnly = !!s.violinExprOnly;
    const dens = (values) => {
      if (typeof QCVIOLINCORE === "undefined" || !QCVIOLINCORE.density) return null;
      // Both arrays arrive sorted. The default one INCLUDES the zeros, so the
      // density keeps the zero inflation instead of pretending those cells do
      // not exist; `expr_values` holds the same cells minus the zeros.
      return QCVIOLINCORE.density(values, lo, hi, KDE_N);
    };
    // Which sample a side is drawn from, and how many cells actually stand
    // behind it. `n - n_zero` is the TRUE count and is independent of any
    // thinning, so the floor below is never fooled by the sample size.
    const sideOf = (d) => {
      const expressing = Math.max(0, (d.n || 0) - (d.n_zero || 0));
      if (!exprOnly) return { values: d.values, expressing, sparse: false };
      const vals = d.expr_values || d.values.filter(v => v > 0);
      return { values: vals, expressing, sparse: expressing < this.MIN_EXPR_CELLS };
    };

    const pct = (v) => `${(v * 100).toFixed(1)}%`;
    const rows = genes.map((gene) => {
      const d = s.violinData[gene];
      const st = stats[gene] || {};
      const sA = sideOf(d.a), sB = sideOf(d.b);
      // A side below the floor is never smoothed, so its values must not set
      // the shared peak either — a dozen points can spike the density and
      // squash the other half.
      const dA = sA.sparse ? null : dens(sA.values);
      const dB = sB.sparse ? null : dens(sB.values);
      let peak = 0;
      for (const arr of [dA, dB]) if (arr) for (const v of arr) peak = Math.max(peak, v);
      if (!(peak > 0)) peak = 1;
      // A group with no cell that measured the gene (sections of different
      // panels) has no distribution: say so, never "0% expressed".
      const sideTip = (grp, dd, ss) => dd.not_measured
        ? `${grp}: not measured (no cell's section measured ${gene})`
        : `${grp}: ${pct(dd.pct)} expressed (${ss.expressing.toLocaleString()}` +
          ` cells), mean ${dd.mean.toFixed(3)}`;
      const tip = [
        gene,
        `log2FC ${st.log2fc >= 0 ? "+" : ""}${(st.log2fc ?? 0).toFixed(3)}`,
        `FDR ${this._fmtP(st.fdr)}`,
        sideTip(sum.group_a, d.a, sA),
        sideTip(sum.group_b, d.b, sB),
        ...(st.n_a != null ? [`Compared over the cells whose section measured ${gene} ` +
          `(${st.n_a.toLocaleString()} vs ${st.n_b.toLocaleString()})`] : []),
      ].join("\n");
      // The hover card's numbers, kept structured: the card is built from
      // these, the plain `tip` above stays the violin's accessible reading.
      const side = (grp, color, dd, ss) => ({ name: grp, color,
        notMeasured: !!dd.not_measured, pct: dd.pct, mean: dd.mean,
        expressing: ss.expressing });
      const info = {
        gene, up: (st.log2fc ?? 0) >= 0, log2fc: st.log2fc ?? 0,
        fdr: st.fdr, nlfdr: st.nlfdr,
        a: side(sum.group_a, colA, d.a, sA), b: side(sum.group_b, colB, d.b, sB),
        measured: st.n_a != null ? [st.n_a, st.n_b] : null,
      };
      // No label here on purpose: how much of the name fits is a question of
      // the drawn font size and slot, so it belongs to the layout pass.
      return {
        gene, tip, info, dA, dB, peak, sA, sB,
        dir: (st.log2fc ?? 0) >= 0 ? "▲A" : "▲B",
      };
    });

    return { genes, rows, lo, hi, colA, colB, exprOnly, KDE_N,
             groupA: sum.group_a, groupB: sum.group_b };
  },

  // The one measurement, and the only place a size is read.
  //
  // WIDTH comes from the scrolling strip. That is safe: the strip's width is
  // set by the flex row around it, never by the SVG inside it, and the
  // floating body reserves its scrollbar gutter so a vertical scrollbar
  // appearing cannot narrow it and start an A/B oscillation.
  //
  // HEIGHT is deliberately NOT read from the strip. The strip is
  // overflow-y:hidden and content-fit, so its height is whatever SVG we last
  // wrote — measuring it would be measuring our own output. It comes from the
  // PANEL instead, and only while floating: docked, the panel has no bounded
  // height either (it is a section in the scrolling sidebar), so a taller plot
  // would push the panel taller and feed straight back. Docked therefore keeps
  // the reference height.
  _measureViolinBox() {
    const root = this._sectionEl;
    const strip = root && root.querySelector(".de-violin-scroll");
    if (!strip) return null;
    const w = strip.clientWidth || 0;
    if (!(w > 0)) return null;
    let panelH = 0;
    if (this.isFloating() && this._panelEl) panelH = this._panelEl.clientHeight || 0;
    return { w: Math.round(w), panelH: Math.round(panelH) };
  },

  // Pure arithmetic: no DOM, no state. The slot follows the measured width so
  // a wider panel really shows wider violins; below the minimum the strip goes
  // back to scrolling, above the maximum a single violin stops growing.
  _computeViolinLayout(model, box) {
    const n = model.genes.length;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const slot = clamp(Math.round(box.w / this.VIOLIN_VISIBLE_TARGET),
                       this.VIOLIN_SLOT_MIN, this.VIOLIN_SLOT_MAX);

    // Type scale from the slot. At the reference slot this is exactly 1, so
    // the reference drawing is reproduced unchanged.
    const k = clamp(slot / this.VIOLIN_SLOT, this.VIOLIN_TYPE_K_MIN, this.VIOLIN_TYPE_K_MAX);
    const font = (ref) => clamp(Math.round(ref * k * 2) / 2,
                                this.VIOLIN_FONT_MIN, this.VIOLIN_FONT_MAX);
    const fontGene = font(this.VIOLIN_FONT_GENE);
    const fontTick = font(this.VIOLIN_FONT_TICK);
    const fontDir = font(this.VIOLIN_FONT_DIR);

    // The bottom gutter carries the gene label and the direction line, so it
    // grows with the type rather than by a factor of its own.
    const padT = Math.round(this.VIOLIN_PAD_T * k);
    const padB = Math.round(this.VIOLIN_PAD_B * k);
    const axisW = Math.round(this.VIOLIN_AXIS_W * k);

    // ONE plot height, shared by the axis and the strip. Without a panel
    // height (docked, or not yet measurable) it is the reference.
    const H = box.panelH
      ? clamp(Math.round(box.panelH * this.VIOLIN_H_SHARE), this.VIOLIN_H_MIN, this.VIOLIN_H_MAX)
      : this.VIOLIN_H;

    return {
      n, slot, H, axisW, padT, padB, k,
      fontGene, fontTick, fontDir,
      plotH: H - padT - padB,
      plotW: slot * n,
      halfW: slot * 0.42,
      // How much room a gene label actually has, measured against below.
      labelW: Math.max(8, slot - Math.round(4 * k)),
    };
  },

  // Label truncation by MEASUREMENT, not by a character count: the mono face
  // and the scaled font size decide how much fits, so a wider panel really
  // does show more of a long name. The canvas context is cached; without one
  // (no DOM, older engine) it falls back to the face's advance width, which is
  // an estimate rather than a second policy.
  _violinTextWidth(text, px) {
    if (!this._violinCtx && typeof document !== "undefined" && document.createElement) {
      try { this._violinCtx = document.createElement("canvas").getContext("2d"); }
      catch (_) { this._violinCtx = null; }
    }
    const ctx = this._violinCtx;
    if (ctx && typeof ctx.measureText === "function") {
      ctx.font = `${px}px ${this.VIOLIN_FONT_FACE}`;
      return ctx.measureText(text).width;
    }
    return text.length * px * 0.6;      // mono advance, documented fallback
  },

  VIOLIN_FONT_FACE: "ui-monospace, SFMono-Regular, Menlo, monospace",

  _fitViolinLabel(name, layout) {
    const px = layout.fontGene, budget = layout.labelW;
    if (this._violinTextWidth(name, px) <= budget) return name;
    let cut = name.length;
    while (cut > 1 && this._violinTextWidth(name.slice(0, cut) + "…", px) > budget) cut--;
    return name.slice(0, cut) + "…";
  },

  // The ONE place the plot's SVG is written. Everything around it — legend,
  // Shape-from, axis, notes, table, controls — is untouched.
  _drawViolins(model, layout) {
    const root = this._sectionEl;
    const svg = root && root.querySelector(".de-violin-svg");
    if (!svg || !model || !layout) return false;
    const esc = (v) => String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const { slot, H, padT, padB, plotH, plotW, halfW, k,
            fontGene, fontTick, fontDir, axisW } = layout;
    const { lo, hi, colA, colB, KDE_N } = model;
    // Dot radius rides the SAME responsive factor the type does, so a dot
    // stays visible in the narrow docked column and never turns into a blob in
    // a wide floating panel. Bounded, because a cell mark has a natural size.
    const dotR = Math.max(1.5, Math.min(2.5, 1.7 * k));
    const y = (v) => padT + plotH - (v - lo) / (hi - lo) * plotH;
    // The gene last picked from the table, marked so it is found at once.
    const focus = this._state && this._state.violinFocus;

    const parts = [];
    model.rows.forEach((row, i) => {
      const cx = slot * (i + 0.5);
      const label = this._fitViolinLabel(row.gene, layout);
      // Each half is drawn from the baseline down and back, so the two halves
      // share the centre line exactly and no seam shows between them.
      const half = (arr, sign) => {
        if (!arr) return "";
        let path = `M ${cx.toFixed(2)} ${y(lo).toFixed(2)}`;
        for (let k = 0; k < KDE_N; k++) {
          const v = lo + (hi - lo) * (k / (KDE_N - 1));
          path += ` L ${(cx + sign * (arr[k] / row.peak) * halfW).toFixed(2)} ${y(v).toFixed(2)}`;
        }
        path += ` L ${cx.toFixed(2)} ${y(hi).toFixed(2)} Z`;
        return path;
      };
      // Too few expressing cells to smooth: show the values themselves. The
      // reader sees how little there is instead of a curve that hides it.
      // One DOT per expressing cell, not a rule per value: a full-width line
      // reads as a measurement across the half, which is exactly what these
      // marks are not. The circle sits at the cell's real expression value and
      // says nothing else.
      //
      // The horizontal offset carries NO information. It exists only so that
      // equal or near-equal values stay countable, and it comes from a
      // golden-ratio low-discrepancy sequence over the index: that spreads any
      // count evenly without clustering, and being a pure function of the
      // index it redraws identically after a render, a dock, an undock or a
      // resize. Never Math.random().
      const dots = (side, sign, colour) => {
        if (!side.sparse) return "";
        // The band clears the centre line by a radius and stops a radius short
        // of the slot edge, so no dot can cross either however many there are.
        const near = dotR + 1;
        const far = Math.max(near, halfW - dotR);
        return side.values.map((v, i) => {
          const f = (i * 0.618033988749895) % 1;
          const dx = near + f * (far - near);
          return `<circle class="de-v-cell-dot" r="${dotR.toFixed(2)}"` +
            ` cx="${(cx + sign * dx).toFixed(2)}" cy="${y(v).toFixed(2)}"` +
            ` fill="${esc(colour)}"/>`;
        }).join("");
      };
      parts.push(
        // A button in substance: clicking or pressing it locates the gene in
        // the volcano. The hint is appended to the EXISTING hover overlay
        // rather than added as a native title, which would show a second,
        // delayed tooltip on top of the one already there.
        // data-gene and data-tip stay ADJACENT: they are read as a pair, here
        // and in the layout suite's markup parser. The button attributes go
        // in front of them rather than between.
        `<g class="de-violin${row.gene === focus ? " de-violin-focus" : ""}" role="button" tabindex="0"` +
        ` aria-label="${esc(row.gene)}. Locate ${esc(row.gene)} in the Volcano Plot."` +
        ` data-gene="${esc(row.gene)}" data-tip="${esc(row.tip
            + "\nClick to locate " + row.gene + " in the Volcano Plot")}">` +
        // Invisible hit area over the whole slot. Without it only the painted
        // silhouette responds, and a gene expressed in a few percent of cells
        // draws a sliver too thin to hover — exactly the genes worth reading.
        `<rect class="de-v-hit" x="${(cx - slot / 2).toFixed(2)}" y="${padT}"` +
        ` width="${slot.toFixed(2)}" height="${(H - padT).toFixed(2)}"/>` +
        `<path class="de-v-half" d="${half(row.dA, -1)}" fill="${esc(colA)}" stroke="${esc(colA)}"/>` +
        `<path class="de-v-half" d="${half(row.dB, 1)}" fill="${esc(colB)}" stroke="${esc(colB)}"/>` +
        dots(row.sA, -1, colA) + dots(row.sB, 1, colB) +
        `<line class="de-v-axis" x1="${cx.toFixed(2)}" y1="${y(lo).toFixed(2)}"` +
        ` x2="${cx.toFixed(2)}" y2="${y(hi).toFixed(2)}"/>` +
        `<text class="de-v-gene" style="font-size:${fontGene}px" x="${cx.toFixed(2)}"` +
        ` y="${(H - padB * 0.59).toFixed(2)}" text-anchor="middle">${esc(label)}</text>` +
        // The direction is stated in text as well, never by colour alone.
        `<text class="de-v-dir" style="font-size:${fontDir}px" x="${cx.toFixed(2)}"` +
        ` y="${(H - padB * 0.29).toFixed(2)}" text-anchor="middle">${row.dir}</text>` +
        // The FULL name stays reachable even when the label is cut: the hover
        // overlay already carries it as the first line of data-tip.
        `</g>`);
    });

    // The fixed axis on the left is drawn from the SAME layout object, so its
    // height, its baseline and its type can never drift from the strip's.
    const axis = root.querySelector(".de-violin-axis");
    if (axis) {
      const ticks = [lo, hi / 2, hi].map(v =>
        `<text class="de-v-tick" style="font-size:${fontTick}px" x="${axisW - 4}"` +
        ` y="${(y(v) + fontTick * 0.4).toFixed(2)}" text-anchor="end">${v.toFixed(1)}</text>`).join("");
      axis.setAttribute("width", String(axisW));
      axis.setAttribute("height", String(H));
      axis.setAttribute("viewBox", `0 0 ${axisW} ${H}`);
      axis.innerHTML =
        `<text class="de-v-ylabel" style="font-size:${fontTick}px"` +
        ` transform="translate(${(axisW * 0.27).toFixed(1)} ${padT + plotH / 2}) rotate(-90)"` +
        ` text-anchor="middle">Log-normalized expression</text>` + ticks;
    }

    svg.setAttribute("width", String(plotW));
    svg.setAttribute("height", String(H));
    svg.setAttribute("viewBox", `0 0 ${plotW} ${H}`);
    svg.setAttribute("aria-label",
      `Split distribution plots of ${model.genes.length} differentially expressed genes, ` +
      `left half ${model.groupA}, right half ${model.groupB}. Widths come from ` +
      (model.exprOnly ? "the expressing cells only"
                      : "all cells, zero-expression cells included") +
      ". Scroll sideways to see them all.");
    svg.innerHTML =
      `<line class="de-v-baseline" x1="0" y1="${y(lo).toFixed(2)}"` +
      ` x2="${plotW}" y2="${y(lo).toFixed(2)}"/>` + parts.join("");
    this._wireViolinHover();
    return true;
  },

  // One layout pass: measure, compute, draw, and keep the reading position.
  // Returns false when there is nothing to do, so a hidden or empty panel
  // leaves the last valid layout exactly as it was.
  _layoutViolins() {
    const model = this._violinModel;
    if (!model) return false;
    const box = this._measureViolinBox();
    if (!box) return false;
    // An identical box is a no-op: nothing to recompute and nothing to redraw.
    // BOTH dimensions count — a height-only change is still a change, and
    // comparing the width alone would leave the plot drawn for the previous
    // height.
    if (this._violinLayout && this._violinBox
        && this._violinBox.w === box.w && this._violinBox.panelH === box.panelH) return false;
    const anchor = this._violinScrollAnchor();
    const layout = this._computeViolinLayout(model, box);
    this._violinBox = box;
    const drawn = this._drawViolins(model, layout);
    if (!drawn) return false;
    this._violinLayout = layout;
    this._applyViolinScrollAnchor(anchor);
    this._mountViolinAdd(model);
    return true;
  },

  // "+" (EXPORT_ADD.plot) on the split violins: one row per gene (both
  // groups' mean, % expressing and expressing cells) as a table, the violin
  // strip with its axis as the picture; the run's settings come back
  // through the differential-expression restorer.
  _mountViolinAdd(model) {
    if (typeof EXPORT_ADD === "undefined" || !this._sectionEl) return;
    const frame = this._sectionEl.querySelector(".de-violin-frame");
    if (!frame) return;
    this._lastViolinModel = model;
    EXPORT_ADD.plot(frame, {
      id: "genes.split_violins", tab: "genes", label: "these split violins",
      key: () => {
        const m = this._lastViolinModel, s = this._state;
        if (!m || !m.rows.length || !s.result || !this._sectionEl.querySelector(".de-violin-svg g")) return null;
        return `desplit:${JSON.stringify(s.ranAs || null)}:${m.genes.join(",")}:${m.exprOnly ? 1 : 0}`;
      },
      title: () => { const m = this._lastViolinModel; return `Split violins · ${m.groupA} vs ${m.groupB} (${m.genes.length} genes)`; },
      data: () => {
        const m = this._lastViolinModel, s = this._state;
        const rows = m.rows.map(r => {
          const d = (s.violinData || {})[r.gene] || {}, a = d.a || {}, b = d.b || {};
          return [r.gene, a.mean == null ? null : a.mean, a.pct == null ? null : a.pct, r.sA ? r.sA.expressing : null,
                  b.mean == null ? null : b.mean, b.pct == null ? null : b.pct, r.sB ? r.sB.expressing : null, r.dir === "▲A" ? m.groupA : m.groupB];
        });
        return { tables: [{ name: "split_violins", columns: ["gene", `mean_${m.groupA}`, `pct_${m.groupA}`, `expressing_${m.groupA}`, `mean_${m.groupB}`, `pct_${m.groupB}`, `expressing_${m.groupB}`, "higher_in"], rows }] };
      },
      picture: () => frame,
      params: () => { const m = this._lastViolinModel; return { group_a: m.groupA, group_b: m.groupB, genes: m.genes.length, shape: m.exprOnly ? "expressing cells only" : "all cells" }; },
      state: () => { const de = EXPORT_ADD._plots.get("genes.diffexp"); return de ? de.state() : null; },
      restore: (st) => { const de = EXPORT_ADD._plots.get("genes.diffexp"); if (de) return de.restore(st || {}); },
    });
  },

  // Where the reader is, expressed in the plot's own terms rather than in
  // pixels: which gene sits at the left edge, and how far into its slot. A raw
  // scrollLeft would point at a different gene as soon as the slot changes.
  _violinScrollAnchor() {
    const root = this._sectionEl;
    const strip = root && root.querySelector(".de-violin-scroll");
    const slot = this._violinLayout && this._violinLayout.slot;
    if (!strip || !slot) return null;
    const at = strip.scrollLeft / slot;
    // At the right end — where a newly appended gene is shown — the reader is
    // reading the END of the strip, and that is what a relayout keeps.
    const max = this._violinLayout.plotW - strip.clientWidth;
    const atEnd = max > 0 && strip.scrollLeft >= max - 1;
    return { index: Math.floor(at), frac: at - Math.floor(at), atEnd };
  },

  _applyViolinScrollAnchor(anchor) {
    const root = this._sectionEl;
    const strip = root && root.querySelector(".de-violin-scroll");
    if (!strip || !this._violinLayout) return;
    // A pending "show this gene" wins: it is an explicit request, the anchor
    // is only where the reader happened to be.
    if (this._pendingScrollGene) { this._scrollToGene(this._pendingScrollGene); return; }
    if (!anchor) { strip.scrollLeft = this._violinScrollLeft || 0; return; }
    const want = (anchor.index + anchor.frac) * this._violinLayout.slot;
    const max = Math.max(0, this._violinLayout.plotW - strip.clientWidth);
    strip.scrollLeft = anchor.atEnd ? max : Math.max(0, Math.min(max, want));
    this._violinScrollLeft = strip.scrollLeft;
  },

  // At most ONE layout pass per frame, however many size events arrive.
  _scheduleViolinLayout() {
    if (this._violinRaf) return;
    if (typeof requestAnimationFrame !== "function") { this._layoutViolins(); return; }
    this._violinRaf = requestAnimationFrame(() => {
      this._violinRaf = 0;
      this._layoutViolins();
    });
  },

  // Exactly ONE observer, watching two boxes. The strip reports width changes;
  // the panel reports height changes, which the strip cannot — it is
  // overflow-y:hidden and content-fit, so a shorter panel leaves its width
  // untouched and nothing would fire. Watching both from one observer keeps a
  // single scheduling path.
  //
  // It only ever schedules. Reading the panel's height while writing nothing
  // but SVG inside the body cannot feed back: floating, the panel's height is
  // an explicit, user-owned number; docked, the height is not read at all.
  _observeViolinBox() {
    const root = this._sectionEl;
    const strip = root && root.querySelector(".de-violin-scroll");
    if (!strip || typeof ResizeObserver === "undefined") return;
    if (this._violinRo) this._violinRo.disconnect();
    this._violinRo = new ResizeObserver(() => this._scheduleViolinLayout());
    this._violinRo.observe(strip);
    if (this._panelEl) this._violinRo.observe(this._panelEl);
  },

  // BOTH plots. destroy() calls this first, while the panel is still ours, so
  // the volcano's observers and pending frame are released from here rather
  // than as a second statement there. A render that merely has no violins to
  // draw must NOT come through here — it calls _releaseViolinOnly below, or it
  // would tear down and rebuild the volcano's observers on every pass.
  _releaseViolinPlot() {
    this._releaseVolcanoPlot();
    this._releaseViolinOnly();
  },

  _releaseViolinOnly() {
    if (this._violinRo) this._violinRo.disconnect();
    this._violinRo = null;
    if (this._violinRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._violinRaf);
    }
    this._violinRaf = 0;
    this._violinModel = null;
    this._violinLayout = null;
    this._violinBox = null;
    this._violinCtx = null;   // the cached measuring context
  },

  // The shell around the plot: the legend, the Shape-from control, the fixed
  // axis and the notes. <svg class="de-violin-svg"> starts empty and is
  // filled by _drawViolins, so a resize touches nothing else.
  _violinsHtml(esc, sum, sig) {
    const s = this._state;
    if (s.violinLoading) {
      return `<div class="de-state de-running" role="status">
        <span class="de-spinner" aria-hidden="true"></span>
        Loading expression values for the selected genes…</div>`;
    }
    if (s.violinError) {
      return `<div class="de-state de-error" role="alert">${esc(s.violinError)}</div>`;
    }
    const genes = s.violinGenes.filter(g => s.violinData && s.violinData[g]);
    if (!genes.length) return "";

    const colA = this._resultColor(sum, "a");
    const colB = this._resultColor(sum, "b");
    const exprOnly = !!s.violinExprOnly;
    const short = genes.length < this.DEFAULT_VIOLINS;
    return `
      <div class="de-violins">
        <div class="pv-help-row">
          <label class="de-lbl" id="${this.ID_PREFIX}-shape-label">Shape from</label>
          ${this._help("Shape from", "Expressing cells: the widths come from the cells "
            + "that express the gene; the zero-expression cells are left out of the shape "
            + "(most cells do not express it, so including them peaks the density at zero "
            + "and squeezes the rest). Their share is the % expressed in each tooltip. "
            + `Group sides with fewer than ${this.MIN_EXPR_CELLS} expressing cells show `
            + "one dot per expressing cell instead of a smoothed curve — each dot sits at "
            + "that cell's expression value, and dots are offset horizontally only, to "
            + "separate values that would otherwise overlap.\n"
            + "All cells: the widths come from every cell, zero-expression cells included, "
            + "so the shape carries the proportion that does not express the gene.")}
        </div>
        <div class="pv-seg" role="radiogroup"
             aria-labelledby="${this.ID_PREFIX}-shape-label">
          <button type="button" class="pv-seg-btn de-shape-btn${exprOnly ? " active" : ""}"
            data-expr-only="1" role="radio" aria-checked="${exprOnly}"
            >Expressing cells</button>
          <button type="button" class="pv-seg-btn de-shape-btn${exprOnly ? "" : " active"}"
            data-expr-only="" role="radio" aria-checked="${!exprOnly}"
            >All cells</button>
        </div>
        <div class="de-violin-frame">
          <svg class="de-violin-axis" aria-hidden="true"></svg>
          <div class="de-violin-scroll">
            <svg class="de-violin-svg" role="img"></svg>
          </div>
        </div>
        <div class="de-violin-tip" hidden></div>
        ${short ? `<p class="muted de-v-note">Only ${genes.length}
          gene${genes.length === 1 ? "" : "s"} pass${genes.length === 1 ? "es" : ""}
          the current thresholds, so fewer than ${this.DEFAULT_VIOLINS} violins
          are shown.</p>` : ""}
      </div>`;
  },

  _fmtP(v) {
    if (v == null) return "—";
    if (v === 0) return "< 1e-300";
    return v < 1e-4 ? v.toExponential(1) : v.toFixed(4);
  },

  // -------------------------------------------------------------------------
  // Wiring. Re-attached on every render; the module state is the source of
  // truth, so a rebuilt DOM never loses a selection.
  // -------------------------------------------------------------------------
  _wire() {
    const root = this._sectionEl;
    const s = this._state;
    if (!root) return;

    const cat = root.querySelector(".de-cat");
    if (cat) cat.onchange = () => {
      s.field = cat.value || null;
      // Levels belong to a category, so switching category clears the groups
      // rather than leaving names that no longer exist.
      s.groupA = null;
      s.groupB = null;
      s.error = null;
      this._render();
    };
    const a = root.querySelector(".de-a");
    if (a) a.onchange = () => { s.groupA = a.value || null; s.error = null; this._render(); };
    const b = root.querySelector(".de-b");
    if (b) b.onchange = () => { s.groupB = b.value || null; s.error = null; this._render(); };

    // -- Minimum total. The slider and the number set one value; dragging
    // redraws the histograms only, and the release re-renders, which marks a
    // result computed at another threshold as out of date.
    const range = root.querySelector(".de-total-range");
    const totalIn = root.querySelector(".de-total-num");
    if (range) {
      range.oninput = () => {
        const t = this._currentTotals();
        if (!t) return;
        s.minTotal = this._totalAt(Number(range.value), t);
        if (totalIn) totalIn.value = this._fmtTotal(s.minTotal, t);
        this._drawTotals();
      };
      range.onchange = () => this._rerenderKeeping(".de-total-range");
    }
    if (totalIn) totalIn.onchange = () => {
      const t = this._currentTotals();
      const v = parseFloat(totalIn.value);
      // Anything but a number of 0 or more keeps the previous value; the
      // re-render writes it back into the field.
      if (Number.isFinite(v) && v >= 0) s.minTotal = (t && t.integer) ? Math.round(v) : v;
      this._rerenderKeeping(".de-total-num");
    };


    // The same entry point Tools uses. No `force` flag is needed here beyond
    // the default: pressing Calculate is an explicit request to run it again.
    const run = root.querySelector(".de-run");
    if (run) run.onclick = () => this.ensureAnalysis({ force: true });

    // -- Thresholds. Pure display filters: re-render, never re-run. ----------
    // |log2FC| is a magnitude, so any non-negative number is meaningful.
    const num = (el, fallback) => {
      const v = parseFloat(el.value);
      return Number.isFinite(v) && v >= 0 ? v : fallback;
    };
    // FDR is a probability and needs its own rule. max="1" on the input binds
    // the spinner only — a typed 5 arrives here unchallenged — and 0 is not a
    // usable threshold either: the test is `fdr < threshold`, so at 0 nothing
    // can ever pass. Anything outside (0, 1] is refused and the PREVIOUS valid
    // value is kept, so no invalid number is ever stored. The re-render below
    // rewrites the field from s.fdr, which is what puts the used value back on
    // screen. Very small thresholds such as 1e-12 stay perfectly legal.
    const prob = (el, fallback) => {
      const v = parseFloat(el.value);
      return (Number.isFinite(v) && v > 0 && v <= 1) ? v : fallback;
    };
    const fdr = root.querySelector(".de-fdr");
    if (fdr) fdr.onchange = () => {
      s.fdr = prob(fdr, Number.isFinite(s.fdr) && s.fdr > 0 && s.fdr <= 1
        ? s.fdr : this.DEFAULT_FDR);
      // A tighter threshold can drop a selected gene out of the results; keep
      // only the ones that still qualify, then top the selection back up.
      const ok = new Set(this.significant().map(g => g.gene));
      s.violinGenes = s.violinGenes.filter(g => ok.has(g));
      if (!s.violinGenes.length) this.resetViolinGenes();
      this._render();
      this._loadViolins();
    };
    const lfc = root.querySelector(".de-lfc");
    if (lfc) lfc.onchange = () => {
      s.lfc = num(lfc, this.DEFAULT_LFC);
      const ok = new Set(this.significant().map(g => g.gene));
      s.violinGenes = s.violinGenes.filter(g => ok.has(g));
      if (!s.violinGenes.length) this.resetViolinGenes();
      this._render();
      this._loadViolins();
    };

    // -- Search, sorting, selection ------------------------------------------
    const search = root.querySelector(".de-search");
    if (search) search.oninput = () => {
      s.search = search.value;
      this._render();
      // Keep the caret where the user left it across the re-render.
      const again = this._sectionEl.querySelector(".de-search");
      if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
    };
    root.querySelectorAll(".de-th[data-sort]").forEach(th => {
      const apply = () => {
        const k = th.dataset.sort;
        // Re-clicking the active column flips the direction; a new column
        // starts in its most useful direction: ascending for FDR (best first),
        // descending for every magnitude.
        if (s.sortKey === k) s.sortDir = -s.sortDir;
        else { s.sortKey = k; s.sortDir = (k === "fdr" || k === "gene") ? 1 : -1; }
        this._render();
      };
      th.onclick = apply;
      th.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); apply();
      };
    });
    root.querySelectorAll(".de-row").forEach(row => {
      const pick = (e) => {
        // The per-row "show in viewer" button lives inside the row; it must
        // not also change the violin selection.
        if (e.target.closest(".de-show")) return;
        this.showGene(row.dataset.gene);
      };
      row.onclick = pick;
      row.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); pick(e);
      };
    });
    root.querySelectorAll(".de-show").forEach(btn => {
      btn.onclick = (e) => { e.stopPropagation(); this.showInViewer(btn.dataset.gene); };
    });
    root.querySelectorAll(".de-chip-x").forEach(btn => {
      btn.onclick = () => this.toggleGene(btn.dataset.gene);
    });
    const resetTop = root.querySelector(".de-reset-top");
    if (resetTop) resetTop.onclick = () => {
      this.resetViolinGenes();
      this._render();
      this._loadViolins();
    };
    // A pure VIEW switch: the payload already holds both samples, so this
    // re-renders and never refetches or recomputes. Both choices stay on
    // screen and set an absolute value rather than flipping the flag, so
    // clicking the already-active one is a no-op instead of a silent undo.
    // A pure VIEW switch over the SAME selection: it flips one boolean and
    // re-renders. It never touches violinGenes or violinData, so it can add
    // nothing, remove nothing and reset nothing — and the re-render redraws
    // the canvas from the model already in hand, with no request and no
    // recomputation. Assigned, so repeated renders leave one handler.
    const volReset = root.querySelector(".de-vol-reset");
    if (volReset) volReset.onclick = () => this.resetVolcanoView();
    const volHl = root.querySelector(".de-vol-hl");
    if (volHl) volHl.onclick = () => {
      this._state.volcanoHighlightSelected = !this._state.volcanoHighlightSelected;
      this._render();
    };

    root.querySelectorAll(".de-shape-btn").forEach(btn => {
      btn.onclick = () => {
        const want = !!btn.dataset.exprOnly;
        if (this._state.violinExprOnly === want) return;
        this._state.violinExprOnly = want;
        this._render();
      };
    });

    // Violin tooltips. Own overlay rather than <title>: a native tooltip only
    // appears after the browser's ~1s delay and cannot show several lines.
    // The violin strip's horizontal offset is USER state, but the strip itself
    // is rebuilt by every render and loses its offset whenever the panel is
    // re-parented (a browser drops the scroll of a detached subtree). So the
    // module remembers it and puts it back — here after a render, and in
    // afterLocationChange after a dock, undock or host change.
    const strip = root.querySelector(".de-violin-scroll");
    if (strip) {
      if (this._violinScrollLeft) strip.scrollLeft = this._violinScrollLeft;
      strip.onscroll = () => { this._violinScrollLeft = strip.scrollLeft; };
    }

  },

  // Violin tooltips. Own overlay rather than <title>: a native tooltip only
  // appears after the browser's ~1s delay and cannot show several lines.
  //
  // Called from _drawViolins, because the <g> elements it binds to are created
  // there. Assigned with on* rather than addEventListener, so redrawing the
  // strip a hundred times leaves exactly one handler per element — the new
  // elements are fresh and the old ones are gone with the markup they were in.
  _wireViolinHover() {
    const root = this._sectionEl;
    if (!root) return;
    const tip = root.querySelector(".de-violin-tip");
    if (!tip) return;
    // A small card ABOVE the strip, centred on the hovered violin, so it never
    // covers a violin; below the strip only when there is no room above.
    const place = (v) => {
      const row = this._violinModel && this._violinModel.rows
        .find(r => r.gene === v.getAttribute("data-gene"));
      if (!row) return;
      tip.innerHTML = this._violinTipHtml(row.info);
      tip.hidden = false;
      const box = tip.parentElement.getBoundingClientRect();
      const frame = root.querySelector(".de-violin-frame");
      const fr = frame ? frame.getBoundingClientRect() : box;
      const hit = v.querySelector(".de-v-hit");
      const sr = (hit || v).getBoundingClientRect();
      const t = tip.getBoundingClientRect();
      const x = Math.max(0, Math.min(box.width - t.width,
        sr.left + sr.width / 2 - t.width / 2 - box.left));
      let y = fr.top - box.top - t.height - 4;
      if (y < -30) y = fr.bottom - box.top + 4;
      tip.style.left = x + "px";
      tip.style.top = y + "px";
    };
    root.querySelectorAll(".de-violin").forEach(v => {
      v.onpointerenter = () => place(v);
      v.onpointerleave = () => { tip.hidden = true; };
      // Locate, never select: violinGenes is not touched, nothing is fetched
      // and nothing is recomputed. Assigned like the hover handlers above, so
      // redrawing the strip leaves exactly one handler per violin.
      v.onclick = () => this.locateGeneInVolcano(v.dataset.gene);
      v.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        this.locateGeneInVolcano(v.dataset.gene);
      };
    });
  },

  // The violin's hover card: the gene and its two numbers, then one row per
  // group with its colour, its share of expressing cells and its mean — short
  // rows, never full sentences, so the card stays narrower than the strip it
  // covers.
  _violinTipHtml(info) {
    if (!info) return "";
    const esc = (v) => String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const pct = (v) => `${Math.round((v || 0) * 100)}%`;
    const fdr = !(info.fdr > 0) && Number.isFinite(info.nlfdr)
      ? this._fmtNlp(info.nlfdr) : this._fmtP(info.fdr);
    const side = (sd) => `<div class="de-vt-side"><span class="de-swatch"
        style="background:${esc(sd.color)}" aria-hidden="true"></span><span
        class="de-vt-name">${esc(sd.name)}</span><span class="de-vt-num">${sd.notMeasured
        ? "not measured" : `${pct(sd.pct)} · mean ${(sd.mean || 0).toFixed(2)}`}</span></div>`;
    return `<div class="de-vt-head"><b>${esc(info.gene)}</b><span
        class="de-vt-dir">${info.up ? "▲A" : "▲B"}</span></div>`
      + `<div class="de-vt-stat">log2FC ${info.log2fc >= 0 ? "+" : ""}${
        info.log2fc.toFixed(2)} · FDR ${esc(fdr)}</div>`
      + side(info.a) + side(info.b)
      + (info.measured ? `<div class="de-vt-note">over ${info.measured[0].toLocaleString("en-US")}
          vs ${info.measured[1].toLocaleString("en-US")} measured cells</div>` : "");
  },

  // ==========================================================================
  // Volcano plot — effect size against evidence, over the SAME result the
  // table and the violins read. It is a second VIEW of `_state.result`, not a
  // second analysis: no control of its own, no request of its own, and every
  // name, colour and direction taken from `result.summary` rather than from
  // the live selection, so an outdated result keeps describing the comparison
  // it was actually computed for.
  //
  //   x = log2 fold change (A / B), positive = higher in group A
  //   y = −log10(FDR)
  //   colour = group A / group B / neutral below the thresholds
  //
  // Canvas rather than SVG: the tested set runs to thousands of genes, and
  // as many DOM nodes rewritten on every search keystroke would stall the
  // panel the way MAX_TABLE_ROWS exists to prevent. The trade — no per-point
  // element to hover — is paid back by the pixel buckets built while drawing.
  //
  // The same three steps the violin strip uses, for the same reason: a resize
  // costs geometry and pixels, never a model rebuild and never a request.
  //
  //   _buildVolcanoModel()    the FACTS: points, domains, colours, cut lines.
  //   _computeVolcanoLayout() the GEOMETRY, from a measured box. Pure.
  //   _drawVolcano()          the only place that touches the canvas.
  // ==========================================================================
  _volcanoModel: null,
  _volcanoModelKey: null,   // result + thresholds the model was built for
  _volcanoLayout: null,
  _volcanoBox: null,
  _volcanoHits: null,       // pixel buckets, rebuilt with every drawn pass
  _volcanoRo: null,         // the ONE ResizeObserver on the plot box
  _volcanoThemeMo: null,    // the ONE MutationObserver on the theme class
  _volcanoRaf: 0,           // pending one-per-frame layout

  VOLCANO_H: 210,           // plot height when docked, i.e. the reference
  VOLCANO_H_SHARE: 0.40,    // share of a FLOATING panel's height
  VOLCANO_H_MIN: 168,
  VOLCANO_H_MAX: 460,
  VOLCANO_W_MIN: 150,       // below this the axes stop being readable
  // The axes are COMPRESSED (volcanoScale.js), so the home view holds every
  // gene and nothing is pinned to an edge. A gene expressed in only one group
  // goes to a rail at that end of the x axis, this many px wide.
  VOLCANO_RAIL_MIN: 9,
  VOLCANO_RAIL_MAX: 16,
  // One wheel step zooms the view to this share of its size (out: the inverse),
  // never deeper than VOLCANO_ZOOM_MAX times the whole plot.
  VOLCANO_ZOOM_IN: 0.8,
  VOLCANO_ZOOM_MAX: 200,
  VOLCANO_BUCKET_PX: 14,    // hit-test grid; must be ≥ VOLCANO_HIT_PX
  VOLCANO_HIT_PX: 7,        // how close the pointer must come to a point
  // The selected-gene ring. Bigger and outlined, never recoloured: the fill
  // still carries the direction, so highlighting cannot be mistaken for a
  // second colour scale. The radius stays under VOLCANO_HIT_PX, so an enlarged
  // point is never larger than the area that already answers the pointer.
  VOLCANO_SEL_SCALE: 1.7,
  VOLCANO_SEL_MIN_R: 3.4,   // at least the size of a significant point
  VOLCANO_SEL_RING: 1.5,    // ring width, CSS px
  // Selected genes pile up far more often than the scatter suggests. The
  // default ten come from significant(), which ranks FDR ascending then
  // |log2FC| descending — so on a panel with many FDR = 0 rows the ten winners
  // are the largest fold changes, and ten rings on one pixel read as one gene.
  //
  // The cure is purely visual: the marks are nudged apart, the data behind
  // them is untouched, and a leader line keeps pointing at the true position.
  VOLCANO_SEL_COLLIDE_PX: 3,   // centres this close count as one pile
  VOLCANO_SEL_SPREAD_PX: 7,    // ring radius per layer
  VOLCANO_SEL_RING_N: 8,       // marks per layer before a second one starts
  VOLCANO_SEL_LEADER_PX: 2,    // draw the leader past this displacement
  VOLCANO_FONT_FACE: "ui-monospace, SFMono-Regular, Menlo, monospace",

  // The genes to ring, or null when the toggle is off.
  //
  // Read straight from state.violinGenes — the ONE selection this module has,
  // the same array the chips, the table rows and the violin strip read. There
  // is deliberately no copy: adding a gene in the table, removing one with a
  // chip and "Reset to top N" all change that array, and the next render rings
  // exactly what it then holds. It is a Set only because the draw asks it
  // thousands of questions; nothing is ever written back.
  //
  // Built once per draw and kept for the tooltip, so hovering allocates
  // nothing. It is a VIEW cache, not state: _releaseVolcanoPlot drops it.
  _volcanoSelSet: null,

  _volcanoSelected() {
    const s = this._state;
    if (!s || !s.volcanoHighlightSelected) return null;
    return new Set(s.violinGenes || []);
  },

  // What the model is a function of. Anything else that triggers a render —
  // search, sorting, the violin selection, the shape switch, the highlight
  // toggle — leaves it valid. The highlight is deliberately NOT part of this:
  // it changes how the points are drawn, not what the points are, and every
  // render discards the geometry and draws again anyway.
  _volcanoKey() {
    const s = this._state;
    if (!s || !s.result || !Array.isArray(s.result.genes)) return null;
    return [this._signature(s.ranAs) || "", s.fdr, s.lfc].join("\u0000");
  },

  // The shell. The canvas starts empty and carries NO width or height
  // attribute: both are written by _drawVolcano from the measured box, which
  // is the whole of the responsive behaviour. The legend counts every tested
  // gene into exactly one of its three classes, so the share that does NOT
  // pass is stated as plainly as the two that do.
  _volcanoHtml(esc, sum) {
    const s = this._state;
    if (!s || !s.result) return "";
    const groupA = sum.group_a, groupB = sum.group_b;
    const colA = this._resultColor(sum, "a");
    const colB = this._resultColor(sum, "b");
    const sig = this.significant();
    const nA = sig.filter(g => g.log2fc >= 0).length, nB = sig.length - nA;
    const nNs = (s.result.genes || []).length - sig.length;
    const n = (v) => v.toLocaleString("en-US");
    return `
      <div class="de-volcano">
        <div class="de-legend">
          <span class="de-legend-item"><span class="de-swatch"
            style="background:${esc(colA)}" aria-hidden="true"></span>
            higher in ${esc(groupA)} <span class="de-legend-side">(right)</span>
            <span class="de-legend-n">${n(nA)}</span></span>
          <span class="de-legend-item"><span class="de-swatch"
            style="background:${esc(colB)}" aria-hidden="true"></span>
            higher in ${esc(groupB)} <span class="de-legend-side">(left)</span>
            <span class="de-legend-n">${n(nB)}</span></span>
          <span class="de-legend-item"><span class="de-swatch de-swatch-ns"
            aria-hidden="true"></span>does not pass the current thresholds
            <span class="de-legend-n">${n(nNs)}</span></span>
        </div>
        <div class="de-volcano-plot">
          <canvas class="de-volcano-canvas" role="img"
            aria-label="Volcano plot of log2 fold change against minus log10 FDR
            for every tested gene, ${esc(groupA)} versus ${esc(groupB)}. The
            Significant Genes table below lists only the genes that pass the
            current thresholds."></canvas>
          <div class="de-volcano-tip" hidden></div>
        </div>
      </div>`;
  },

  // ---- the facts ----------------------------------------------------------
  // Every tested gene, placed in the DISPLAY units of the compressed axes
  // (volcanoScale.js): tx is the fold change on sign·log2(1 + |x|), ty the
  // evidence on log10(1 + v / C). A gene expressed in only one group goes to
  // that side's rail instead of an x position, because its fold change is just
  // the pseudocount. The home domain holds every gene: nothing is pinned.
  _buildVolcanoModel() {
    const s = this._state;
    if (!s || !s.result || !Array.isArray(s.result.genes) || !s.result.genes.length) {
      return null;
    }
    const VS = VOLCANO_SCALE;
    const rows = s.result.genes;
    const sum = s.result.summary || {};
    // From the RESULT, never from s.field/s.groupA/s.groupB: while a result is
    // outdated those two disagree, and what is on screen belongs to the result.
    const groupA = sum.group_a, groupB = sum.group_b;
    const colA = this._resultColor(sum, "a");
    const colB = this._resultColor(sum, "b");

    // EXACTLY significant()'s rule, read from the same two state fields, so a
    // point can never be coloured differently from its row in the table.
    const fdrMax = Number.isFinite(s.fdr) ? s.fdr : this.DEFAULT_FDR;
    const lfcMin = Number.isFinite(s.lfc) ? s.lfc : this.DEFAULT_LFC;
    const cutY = (fdrMax > 0 && fdrMax < 1) ? -Math.log10(fdrMax) : null;

    // The evidence is the backend's nlfdr, −log10 FDR computed in log space:
    // finite for every gene, including those whose fdr underflows to 0.
    // A payload without nlfdr falls back to −log10 fdr; a 0 there has no
    // height to be drawn at, so it goes to the top of the axis (`top`).
    const evOf = (g) => Number.isFinite(g.nlfdr) ? Math.max(0, g.nlfdr)
      : (g.fdr > 0 ? -Math.log10(g.fdr) : Infinity);
    let maxEv = 0, maxFc = 0;
    const points = rows.map((g, i) => {
      const raw = Number.isFinite(g.log2fc) ? g.log2fc : 0;
      const rail = VS.onlyIn(g.pct_a, g.pct_b);
      const ev = evOf(g);
      if (Number.isFinite(ev) && ev > maxEv) maxEv = ev;
      if (!rail && Math.abs(raw) > maxFc) maxFc = Math.abs(raw);
      return {
        g,                                    // the row, for the tooltip
        gene: g.gene,
        raw,
        ev,
        rail,                                 // "a" | "b" | null
        sig: g.fdr < fdrMax && Math.abs(raw) > lfcMin,
        up: raw >= 0,
        jit: VS.jitter(i),                    // its place across a rail's width
      };
    });
    // The top of the evidence axis: the strongest gene, and never so low that
    // the threshold line has no room above it.
    const evTop = Math.max(maxEv, cutY != null ? cutY * 1.5 : 0, 2);
    let nUpA = 0, nUpB = 0, nRailA = 0, nRailB = 0;
    for (const p of points) {
      p.top = !Number.isFinite(p.ev);
      p.tx = p.rail ? 0 : VS.fc(p.raw);
      p.ty = VS.ev(p.top ? evTop : p.ev);
      if (p.sig) { if (p.up) nUpA++; else nUpB++; }
      if (p.rail === "a") nRailA++;
      else if (p.rail === "b") nRailB++;
    }
    const nSig = nUpA + nUpB;
    // Painting order, fixed once here: the neutral cloud first so a
    // significant gene is never buried under it.
    const order = points.map((_, i) => i)
      .sort((a, b) => (points[a].sig ? 1 : 0) - (points[b].sig ? 1 : 0));

    return {
      points, order, cutY, lfcMin, fdrMax, colA, colB, groupA, groupB,
      // The home domain, in display units: x symmetric about 0 and wide enough
      // for the threshold lines; y from just under 0 to the strongest gene.
      xT: VS.fc(Math.max(maxFc, lfcMin * 1.5, 1)) * 1.06,
      yT: VS.ev(evTop) * 1.05,
      nSig, nUpA, nUpB, nNs: points.length - nSig, nRailA, nRailB,
    };
  },

  // ---- the measurement ----------------------------------------------------
  // WIDTH comes from the plot box, which is a plain block in the panel body:
  // its width is set by the panel, never by the canvas inside it, so writing
  // the canvas cannot feed back into it.
  //
  // HEIGHT comes from the PANEL, and only while floating — the same rule the
  // violin strip follows and for the same reason: docked, the panel sits in a
  // scrolling sidebar with no bounded height, so a taller plot would make the
  // panel taller and feed straight back. Docked therefore keeps VOLCANO_H.
  //
  // The theme is part of the box because the canvas bakes its colours in:
  // toggling light/dark has to count as a change, or the guard below would
  // reject the redraw that the toggle needs.
  _measureVolcanoBox() {
    const root = this._sectionEl;
    const host = root && root.querySelector(".de-volcano-plot");
    if (!host) return null;
    const w = host.clientWidth || 0;
    if (!(w > 0)) return null;
    let panelH = 0;
    if (this.isFloating() && this._panelEl) panelH = this._panelEl.clientHeight || 0;
    const dpr = (typeof window !== "undefined" && window.devicePixelRatio) || 1;
    const light = !!(typeof document !== "undefined" && document.body
      && document.body.classList.contains("theme-light"));
    return { w: Math.round(w), panelH: Math.round(panelH),
             dpr: Math.round(dpr * 100) / 100, light };
  },

  // ---- the geometry (pure arithmetic: no DOM, no state) -------------------
  _computeVolcanoLayout(model, box) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const W = Math.max(this.VOLCANO_W_MIN, box.w);
    const H = box.panelH
      ? clamp(Math.round(box.panelH * this.VOLCANO_H_SHARE),
              this.VOLCANO_H_MIN, this.VOLCANO_H_MAX)
      : this.VOLCANO_H;
    // Type follows the width, the way the violin's follows its slot: the same
    // bounded factor, so a narrow docked panel stays legible and a wide
    // floating one does not turn into billboard lettering.
    const font = clamp(Math.round(W / 32), 7, 11);
    const M = {
      t: Math.round(font * 1.7),      // room for the rails' names above the plot
      r: Math.round(font * 1.4),
      b: Math.round(font * 4.2),      // ticks + axis title + the direction line
      l: Math.round(font * 3.8),      // ticks + rotated axis title
    };
    const iw = Math.max(20, W - M.l - M.r);
    const ih = Math.max(20, H - M.t - M.b);
    // The rails: a slim band at each end of the x axis, only on a side that has
    // a gene to show. The fold-change plot gets the width between them.
    const railW = clamp(Math.round(W / 26), this.VOLCANO_RAIL_MIN, this.VOLCANO_RAIL_MAX);
    const gap = 3;
    const railB = model.nRailB ? { x: M.l, w: railW } : null;
    const railA = model.nRailA ? { x: M.l + iw - railW, w: railW } : null;
    const px0 = M.l + (railB ? railW + gap : 0);
    const pw = Math.max(20, iw - (railB ? railW + gap : 0) - (railA ? railW + gap : 0));
    return {
      W, H, M, iw, ih, font, dpr: box.dpr || 1,
      px0, pw, railA, railB,
      rSig: clamp(W / 150, 2, 3.4),
      rNs: clamp(W / 230, 1.3, 2.2),
    };
  },

  // Colours are read from the CSS custom properties rather than hard-coded per
  // theme: the canvas cannot inherit them the way the SVG plots do, so this is
  // the one place they are resolved, and both themes stay driven by the tokens.
  _volcanoTokens() {
    const fallback = { muted: "#565a78", secondary: "#8e92b0",
                       primary: "#e4e6f0", border: "#252840" };
    const el = this._panelEl
      || (typeof document !== "undefined" ? document.body : null);
    if (!el || typeof getComputedStyle !== "function") return fallback;
    let cs;
    try { cs = getComputedStyle(el); } catch (_) { return fallback; }
    if (!cs || typeof cs.getPropertyValue !== "function") return fallback;
    const read = (name, dflt) => (cs.getPropertyValue(name) || "").trim() || dflt;
    return {
      muted: read("--text-muted", fallback.muted),
      secondary: read("--text-secondary", fallback.secondary),
      primary: read("--text-primary", fallback.primary),
      border: read("--border", fallback.border),
    };
  },

  // ---- the drawing --------------------------------------------------------
  // The ONE place the canvas is written. It also builds the hit structure, so
  // the buckets can never describe a picture other than the one on screen.
  _drawVolcano(model, layout) {
    const root = this._sectionEl;
    const canvas = root && root.querySelector(".de-volcano-canvas");
    if (!canvas || !model || !layout) return false;
    if (typeof canvas.getContext !== "function") return false;
    const ctx = canvas.getContext("2d");
    if (!ctx) return false;

    const VS = VOLCANO_SCALE;
    const { W, H, M, iw, ih, font, rSig, rNs, px0, pw, railA, railB } = layout;
    const dpr = layout.dpr || 1;
    // CSS pixels decide the layout; the backing store is scaled by the device
    // ratio so the marks and the type stay crisp on a retina screen.
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    canvas.width = Math.max(1, Math.round(W * dpr));
    canvas.height = Math.max(1, Math.round(H * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const t = this._volcanoTokens();
    // Built once here and kept for the tooltip, so a mouse move allocates
    // nothing. Null when the toggle is off, which is what returns the plot to
    // its previous appearance and drops the extra tooltip line with it.
    const sel = this._volcanoSelected();
    this._volcanoSelSet = sel;
    // gene -> the position the mark was actually DRAWN at, collision offset
    // included. This is what lets a violin click find its point without
    // recomputing any geometry. Only the genes that HAVE a violin are recorded:
    // they are the only ones a violin click can ask for.
    const s = this._state || {};
    const wantSpot = new Set(s.violinGenes || []);
    const spots = new Map();

    // The view: the whole plot (home), or the reader's zoom. A new result
    // starts at home; a threshold change, a resize or a theme switch keeps it.
    const home = { x0: -model.xT, x1: model.xT, y0: -model.yT * 0.04, y1: model.yT };
    if (this._volcanoViewOf !== s.result) {
      this._volcanoView = null;
      this._volcanoViewOf = s.result;
    }
    this._volcanoHome = home;
    const v = this._volcanoView || home;
    const X = (tx) => px0 + (tx - v.x0) / (v.x1 - v.x0) * pw;
    const Y = (ty) => M.t + ih - (ty - v.y0) / (v.y1 - v.y0) * ih;
    // Where a gene is drawn, or null when a zoomed view leaves it out. A rail
    // gene keeps its height and is spread across the rail's width — except as
    // a selection ANCHOR (`centre`): selected rail genes at one height must
    // share one anchor, so they form one pile and spread into one ring instead
    // of several piles slid onto each other at the edge.
    const posOf = (p, centre) => {
      const y = Y(p.ty);
      if (y < M.t - 0.5 || y > M.t + ih + 0.5) return null;
      if (p.rail) {
        const r = p.rail === "a" ? railA : railB;
        return r ? { x: r.x + r.w / 2 + (centre ? 0 : p.jit * r.w * 0.6), y } : null;
      }
      const x = X(p.tx);
      if (x < px0 - 0.5 || x > px0 + pw + 0.5) return null;
      return { x, y };
    };
    const mono = (px) => `${px}px ${this.VOLCANO_FONT_FACE}`;
    const cutT = model.cutY != null ? VS.ev(model.cutY) : null;
    const lfcT = model.lfcMin > 0 ? VS.fc(model.lfcMin) : 0;

    ctx.save();
    ctx.beginPath();
    ctx.rect(M.l, M.t, iw, ih);
    ctx.clip();

    // ---- the zones, under everything ---------------------------------------
    // The rails' own ground, so they read as their own band of the plot.
    ctx.fillStyle = t.muted;
    ctx.globalAlpha = 0.06;
    for (const r of [railA, railB]) if (r) ctx.fillRect(r.x, M.t, r.w, ih);
    // Where a gene does NOT pass: under the FDR line (across the rails too)
    // and between the two fold-change lines. One path filled once, so the
    // overlap is not darker than the rest.
    ctx.globalAlpha = 0.09;
    ctx.beginPath();
    if (cutT != null) {
      const yc = Math.max(M.t, Y(cutT));
      if (yc < M.t + ih) ctx.rect(M.l, yc, iw, M.t + ih - yc);
    }
    if (lfcT > 0) {
      const xa = Math.max(px0, X(-lfcT)), xb = Math.min(px0 + pw, X(lfcT));
      if (xb > xa) ctx.rect(xa, M.t, xb - xa, ih);
    }
    ctx.fill();
    ctx.globalAlpha = 1;

    // ---- reference lines ---------------------------------------------------
    ctx.lineWidth = 1;
    ctx.strokeStyle = t.border;
    const vline = (x) => {
      const px = Math.round(x) + 0.5;
      ctx.beginPath(); ctx.moveTo(px, M.t); ctx.lineTo(px, M.t + ih); ctx.stroke();
    };
    if (X(0) >= px0 && X(0) <= px0 + pw) vline(X(0));
    if (railB) vline(railB.x + railB.w);       // the rails' inner edges
    if (railA) vline(railA.x);
    ctx.strokeStyle = t.muted;
    ctx.setLineDash([3, 3]);
    if (lfcT > 0) {
      for (const tx of [-lfcT, lfcT]) {
        const px = X(tx);
        if (px >= px0 && px <= px0 + pw) vline(px);
      }
    }
    if (cutT != null) {
      const py = Y(cutT);
      if (py >= M.t && py <= M.t + ih) {
        const yy = Math.round(py) + 0.5;
        ctx.beginPath(); ctx.moveTo(M.l, yy); ctx.lineTo(M.l + iw, yy); ctx.stroke();
      }
    }
    ctx.setLineDash([]);

    // ---- the points, plus the buckets the hover reads ---------------------
    const bs = this.VOLCANO_BUCKET_PX;
    const buckets = new Map();
    const put = (px, py, p, isSel) => {
      const key = Math.floor(px / bs) + "," + Math.floor(py / bs);
      let arr = buckets.get(key);
      if (!arr) buckets.set(key, arr = []);
      arr.push({ x: px, y: py, p, sel: isSel });
    };
    const drawOne = (p) => {
      const at = posOf(p);
      if (!at) return;
      const r = p.sig ? rSig : rNs;
      ctx.globalAlpha = p.sig ? 0.85 : 0.6;
      ctx.fillStyle = p.sig ? (p.up ? model.colA : model.colB) : t.muted;
      ctx.beginPath();
      ctx.arc(at.x, at.y, r, 0, Math.PI * 2);
      ctx.fill();
      put(at.x, at.y, p, false);
      if (wantSpot.has(p.gene)) spots.set(p.gene, { x: at.x, y: at.y, color: ctx.fillStyle });
    };
    // Pass one: everything that is not selected, in the model's own order.
    // Nothing is filtered out but what a zoomed view leaves outside it.
    for (const i of model.order) {
      const p = model.points[i];
      if (sel && sel.has(p.gene)) continue;
      drawOne(p);
    }
    // Pass two: the selection, on top. Placed BEFORE any of it is drawn,
    // because a mark may have to step out of a pile and every leader line has
    // to end up underneath every mark.
    if (sel) {
      const placed = [];
      for (const i of model.order) {
        const p = model.points[i];
        if (!sel.has(p.gene)) continue;
        const at = posOf(p, true);
        if (at) placed.push({ p, ax: at.x, ay: at.y, x: 0, y: 0, moved: 0 });
      }
      this._spreadSelected(placed, layout);
      // Leaders first, so they run under the marks instead of across them.
      ctx.globalAlpha = 0.7;
      ctx.strokeStyle = t.muted;
      ctx.lineWidth = 1;
      for (const it of placed) {
        if (it.moved <= this.VOLCANO_SEL_LEADER_PX) continue;
        ctx.beginPath();
        ctx.moveTo(it.ax, it.ay);
        ctx.lineTo(it.x, it.y);
        ctx.stroke();
      }
      for (const it of placed) {
        const p = it.p;
        const base = p.sig ? rSig : rNs;
        const r = Math.max(base * this.VOLCANO_SEL_SCALE, this.VOLCANO_SEL_MIN_R);
        ctx.globalAlpha = 1;
        // The FILL is unchanged, so the direction still reads as group A or
        // group B; the ring is what says "selected". No second colour scale.
        ctx.fillStyle = p.sig ? (p.up ? model.colA : model.colB) : t.muted;
        ctx.beginPath();
        ctx.arc(it.x, it.y, r, 0, Math.PI * 2);
        ctx.fill();
        // --text-primary inverts with the theme, so the ring keeps its
        // contrast against both the light and the dark surface.
        ctx.lineWidth = this.VOLCANO_SEL_RING;
        ctx.strokeStyle = t.primary;
        ctx.stroke();                          // the same path, just outlined
        // The VISIBLE position answers the mouse, so a nudged mark is
        // hovered where it is drawn and still names its own gene.
        put(it.x, it.y, p, true);
        if (wantSpot.has(p.gene)) {
          spots.set(p.gene, { x: it.x, y: it.y, color: ctx.fillStyle });
        }
      }
    }
    this._volcanoSpots = spots;
    ctx.globalAlpha = 1;
    ctx.restore();

    // ---- axes, ticks and titles ------------------------------------------
    ctx.strokeStyle = t.border;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(M.l, Math.round(M.t + ih) + 0.5);
    ctx.lineTo(M.l + iw, Math.round(M.t + ih) + 0.5);
    ctx.moveTo(Math.round(M.l) + 0.5, M.t);
    ctx.lineTo(Math.round(M.l) + 0.5, M.t + ih);
    ctx.stroke();

    // Ticks in the data's own units, at their compressed positions. The
    // ladder keeps them apart at any zoom (volcanoScale.js).
    const tickPx = Math.max(7, font - 1.5);
    ctx.font = mono(tickPx);
    ctx.fillStyle = t.muted;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    for (const k of VS.ticks("fc", v.x0, v.x1, X, tickPx * 3.2)) {
      ctx.fillText(VS.label(k.v), X(k.t), M.t + ih + 4);
    }
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    for (const k of VS.ticks("ev", Math.max(0, v.y0), v.y1, Y, tickPx * 1.9)) {
      ctx.fillText(VS.label(k.v), M.l - 4, Y(k.t));
    }
    // The rails' names, above them.
    ctx.font = mono(Math.max(6.5, font - 2));
    ctx.textBaseline = "bottom";
    if (railB) { ctx.textAlign = "left"; ctx.fillText("only in B", railB.x, M.t - 2); }
    if (railA) { ctx.textAlign = "right"; ctx.fillText("only in A", railA.x + railA.w, M.t - 2); }

    // Axis titles. The x title names the direction explicitly, so the reading
    // never depends on the two group colours alone.
    ctx.fillStyle = t.secondary;
    ctx.font = mono(font);
    ctx.textAlign = "center";
    ctx.textBaseline = "bottom";
    ctx.fillText("log2 fold change (A / B)", px0 + pw / 2, H - font * 1.35);
    ctx.save();
    ctx.translate(font * 0.95, M.t + ih / 2);
    ctx.rotate(-Math.PI / 2);
    ctx.fillText("-log10(FDR)", 0, 0);
    ctx.restore();

    ctx.font = mono(Math.max(7, font - 1.5));
    ctx.fillStyle = t.muted;
    ctx.textBaseline = "bottom";
    const room = iw / 2 - font;
    ctx.textAlign = "left";
    ctx.fillText(this._volcanoFit(ctx, "← higher in " + model.groupB, room),
                 M.l, H - 2);
    ctx.textAlign = "right";
    ctx.fillText(this._volcanoFit(ctx, "higher in " + model.groupA + " →", room),
                 M.l + iw, H - 2);

    this._volcanoHits = { buckets, bs };
    // Says what the plot actually holds: EVERY tested gene, of which only some
    // pass. The table below is the accessible reading of the passing ones, not
    // of the whole plot, and must not be described as carrying the same rows.
    const n = (x) => x.toLocaleString("en-US");
    canvas.setAttribute("aria-label",
      `Volcano plot of all ${n(model.points.length)} tested genes, log2 fold ` +
      `change against minus log10 FDR, ${model.groupA} versus ${model.groupB}, ` +
      `on compressed axes that hold every gene. ${n(model.nSig)} pass the ` +
      `current thresholds; positive values are higher in ${model.groupA}. ` +
      `${n(model.nRailA + model.nRailB)} expressed in only one group are drawn ` +
      `in a side rail. The Significant Genes table below lists the passing ` +
      `genes with the same numbers.`);
    this._wireVolcanoHover();
    // The Reset zoom button is there exactly while the view is zoomed.
    const reset = root.querySelector(".de-vol-reset");
    if (reset) reset.hidden = !this._volcanoView;
    return true;
  },

  // Where each selected mark is DRAWN. Visual only: `ax`/`ay` stay the data
  // anchor, the model, the log2FC, the FDR and the two clamp flags are never
  // touched, and a leader line keeps pointing at the anchor — so a nudged mark
  // never claims a position the gene does not have.
  //
  // Only marks that genuinely coincide are moved. A selected gene sitting on
  // its own keeps its exact coordinate.
  //
  // Deterministic by construction: the piles are built by walking `placed` in
  // the model's own painting order, and each offset is a pure function of the
  // index within its pile and of the layout. The same model at the same size
  // therefore always produces the same picture — across re-renders, dock
  // cycles and theme switches — and returning to a width restores it exactly.
  _spreadSelected(placed, layout) {
    const near = this.VOLCANO_SEL_COLLIDE_PX;
    const piles = [];
    for (const it of placed) {
      it.x = it.ax; it.y = it.ay; it.moved = 0;
      let pile = null;
      for (const q of piles) {
        if (Math.hypot(q.ax - it.ax, q.ay - it.ay) <= near) { pile = q; break; }
      }
      if (!pile) piles.push(pile = { ax: it.ax, ay: it.ay, items: [] });
      pile.items.push(it);
    }

    const { M, iw, ih } = layout;
    const pad = this.VOLCANO_SEL_MIN_R + this.VOLCANO_SEL_RING;
    const per = this.VOLCANO_SEL_RING_N;
    for (const pile of piles) {
      const n = pile.items.length;
      if (n < 2) continue;                    // a lone mark is never moved
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      pile.items.forEach((it, k) => {
        const ring = Math.floor(k / per);
        const inRing = Math.min(per, n - ring * per);
        // A half-step per ring, so an outer mark never lands on the same ray
        // as an inner one and the two cannot merge again.
        const ang = ((k - ring * per + (ring % 2) * 0.5) / inRing) * Math.PI * 2
                  - Math.PI / 2;
        const rad = this.VOLCANO_SEL_SPREAD_PX * (ring + 1);
        it.x = it.ax + Math.cos(ang) * rad;
        it.y = it.ay + Math.sin(ang) * rad;
        if (it.x < minX) minX = it.x;
        if (it.x > maxX) maxX = it.x;
        if (it.y < minY) minY = it.y;
        if (it.y > maxY) maxY = it.y;
      });
      // A pile at the edge is slid inwards AS A WHOLE. Clamping the marks one
      // by one would flatten two of them onto the same pixel and undo the very
      // separation this exists for.
      let dx = 0, dy = 0;
      if (minX - pad < M.l) dx = M.l + pad - minX;
      else if (maxX + pad > M.l + iw) dx = M.l + iw - pad - maxX;
      if (minY - pad < M.t) dy = M.t + pad - minY;
      else if (maxY + pad > M.t + ih) dy = M.t + ih - pad - maxY;
      for (const it of pile.items) {
        it.x += dx;
        it.y += dy;
        it.moved = Math.hypot(it.x - it.ax, it.y - it.ay);
      }
    }
    return placed;
  },

  // Truncation by MEASUREMENT, so a group name shortens only as far as the
  // available width actually demands — the same policy _fitViolinLabel uses.
  _volcanoFit(ctx, text, budget) {
    if (!(budget > 0)) return "";
    if (ctx.measureText(text).width <= budget) return text;
    let cut = text.length;
    while (cut > 1 && ctx.measureText(text.slice(0, cut) + "…").width > budget) cut--;
    return text.slice(0, cut) + "…";
  },

  // ---- one layout pass ----------------------------------------------------
  _layoutVolcano() {
    const model = this._volcanoModel;
    if (!model) return false;
    const box = this._measureVolcanoBox();
    if (!box) return false;
    // An identical box is a no-op. This is also what keeps the observer from
    // looping: writing the canvas changes the plot box's HEIGHT, the observer
    // fires, the box measures the same width/panel height/theme, and the pass
    // stops here without drawing.
    if (this._volcanoLayout && this._volcanoBox
        && this._volcanoBox.w === box.w
        && this._volcanoBox.panelH === box.panelH
        && this._volcanoBox.dpr === box.dpr
        && this._volcanoBox.light === box.light) return false;
    const layout = this._computeVolcanoLayout(model, box);
    this._volcanoBox = box;
    if (!this._drawVolcano(model, layout)) return false;
    this._volcanoLayout = layout;
    return true;
  },

  // At most ONE layout pass per frame, however many size events arrive.
  _scheduleVolcanoLayout() {
    if (this._volcanoRaf) return;
    if (typeof requestAnimationFrame !== "function") { this._layoutVolcano(); return; }
    this._volcanoRaf = requestAnimationFrame(() => {
      this._volcanoRaf = 0;
      this._layoutVolcano();
    });
  },

  // Exactly ONE resize observer, watching the plot box (width) and the panel
  // (height while floating), and exactly ONE mutation observer for the theme
  // class. Both are replaced rather than added to, so any number of renders,
  // dock cycles and Tools openings leave one of each.
  _observeVolcanoBox() {
    const root = this._sectionEl;
    const host = root && root.querySelector(".de-volcano-plot");
    if (!host) return;
    if (typeof ResizeObserver !== "undefined") {
      if (this._volcanoRo) this._volcanoRo.disconnect();
      this._volcanoRo = new ResizeObserver(() => this._scheduleVolcanoLayout());
      this._volcanoRo.observe(host);
      if (this._panelEl) this._volcanoRo.observe(this._panelEl);
    }
    // A theme switch changes no size, so the resize observer never hears about
    // it — but the canvas has the old theme's colours baked into its pixels.
    if (!this._volcanoThemeMo && typeof MutationObserver !== "undefined"
        && typeof document !== "undefined" && document.body) {
      this._volcanoThemeMo = new MutationObserver(() => this._scheduleVolcanoLayout());
      this._volcanoThemeMo.observe(document.body,
        { attributes: true, attributeFilter: ["class"] });
    }
  },

  _releaseVolcanoPlot() {
    // A running pulse belongs to the plot that is going away: a new run, a
    // dataset switch and destroy() all come through here, so no overlay and no
    // stale position map can outlive the drawing they described.
    this._clearVolcanoPulse();
    this._volcanoSpots = null;
    if (this._volcanoRo) this._volcanoRo.disconnect();
    this._volcanoRo = null;
    if (this._volcanoThemeMo) this._volcanoThemeMo.disconnect();
    this._volcanoThemeMo = null;
    if (this._volcanoRaf && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(this._volcanoRaf);
    }
    this._volcanoRaf = 0;
    this._volcanoModel = null;
    this._volcanoModelKey = null;
    this._volcanoLayout = null;
    this._volcanoBox = null;
    this._volcanoHits = null;
    this._volcanoSelSet = null;
  },

  // ---- hover --------------------------------------------------------------
  // The bucket lookup. A linear scan over every point on every pointermove
  // would cost more than the draw itself; the grid is built while drawing, so
  // only the nine cells around the pointer are ever examined. The bucket size
  // is ≥ the hit radius, which is what makes those nine cells sufficient.
  _volcanoHitAt(mx, my) {
    const hits = this._volcanoHits;
    if (!hits) return null;
    const bs = hits.bs;
    const gx = Math.floor(mx / bs), gy = Math.floor(my / bs);
    const rMax = this.VOLCANO_HIT_PX * this.VOLCANO_HIT_PX;
    let best = null, bestD = Infinity, bestRank = -1;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const arr = hits.buckets.get((gx + i) + "," + (gy + j));
        if (!arr) continue;
        for (const e of arr) {
          const dx = e.x - mx, dy = e.y - my;
          const d = dx * dx + dy * dy;
          if (d > rMax) continue;
          // Ties go to whatever is drawn on top, because that is what the
          // reader believes they are pointing at: a ringed gene first, then a
          // significant one.
          const rank = (e.sel ? 2 : 0) + (e.p.sig ? 1 : 0);
          if (d < bestD || (d === bestD && rank > bestRank)) {
            bestD = d; bestRank = rank; best = e.p;
          }
        }
      }
    }
    return best;
  },

  // A p or FDR from its −log10, for the values a double cannot hold: "3.2e-412"
  // rather than "< 1e-300", so the strongest genes still read as numbers.
  _fmtNlp(nl) {
    if (!(nl > 0)) return "1.0000";
    if (nl < 4) return Math.pow(10, -nl).toFixed(4);
    let e = Math.ceil(nl), m = Math.pow(10, e - nl);
    if (m >= 9.95) { m = 1; e -= 1; }
    return `${m.toFixed(1)}e-${e}`;
  },

  _volcanoTipText(model, p) {
    const g = p.g;
    const pct = (v) => `${Math.round((v || 0) * 100)}%`;
    // An FDR that underflowed to 0 is read from its log-space value instead.
    const fdr = !(g.fdr > 0) && Number.isFinite(g.nlfdr) ? this._fmtNlp(g.nlfdr) : this._fmtP(g.fdr);
    const lines = [
      p.gene,
      `log2FC ${p.raw >= 0 ? "+" : ""}${p.raw.toFixed(3)}`,
      `p ${this._fmtP(g.pval)}`,
      `FDR ${fdr}`,
      `${model.groupA}: mean ${(g.mean_a ?? 0).toFixed(3)}, ${pct(g.pct_a)} expressing`,
      `${model.groupB}: mean ${(g.mean_b ?? 0).toFixed(3)}, ${pct(g.pct_b)} expressing`,
      `Higher in ${p.up ? model.groupA : model.groupB}`,
    ];
    // Only while the toggle is on, and only for a gene that really is in the
    // selection — with the toggle off the set is null and the tooltip has no
    // selection line.
    if (this._volcanoSelSet && this._volcanoSelSet.has(p.gene)) {
      lines.push("Selected for Split Distribution Plot");
    }
    // "Does not pass", not "below the thresholds": a gene can be neutral
    // because of the FDR, because of the fold change, or because it merely
    // equals a bound that is compared strictly. Only "does not pass" covers
    // all three.
    if (!p.sig) lines.push("Does not pass the current thresholds");
    // Where a mark sits other than at its fold change, the tooltip says why.
    if (p.rail) {
      lines.push(`Expressed only in ${p.rail === "a" ? model.groupA : model.groupB}: ` +
                 "its fold change is the pseudocount, so it sits in the side rail");
    }
    if (p.top) lines.push("Drawn at the top: this result holds no finite FDR for it");
    return lines.join("\n");
  },

  // ---- violin -> volcano ---------------------------------------------------
  // Locating a gene: bring the plot into view if it is scrolled away, then
  // pulse its point three times. Deliberately reads NOTHING but the spot map
  // the last draw left behind, so it changes no state, asks for nothing and
  // rebuilds no model. The selection is untouched — this only points.
  locateGeneInVolcano(gene) {
    if (!gene) return false;
    this._revealVolcano();
    // A zoomed view may leave the gene out: show the whole plot first.
    if (this._volcanoView && !(this._volcanoSpots && this._volcanoSpots.has(gene))) {
      this.resetVolcanoView();
    }
    return this._pulseVolcanoGene(gene);
  },

  _volcanoSpots: null,      // gene -> the position the last draw used
  _volcanoPulseEl: null,    // the ONE overlay, replaced rather than stacked

  // A single absolutely-positioned overlay inside .de-volcano-plot, animated
  // by a CSS keyframe and removed when the keyframe ends. No frame loop, no
  // timer, no redraw of the canvas — and because it is one element held in one
  // field, a second click replaces it instead of stacking a second pulse.
  _pulseVolcanoGene(gene) {
    this._clearVolcanoPulse();
    const root = this._sectionEl;
    const host = root && root.querySelector(".de-volcano-plot");
    const spot = this._volcanoSpots && this._volcanoSpots.get(gene);
    if (!host || !spot || typeof document === "undefined") return false;
    const el = document.createElement("div");
    el.className = "de-volcano-pulse";
    el.setAttribute("aria-hidden", "true");
    el.style.left = spot.x + "px";
    el.style.top = spot.y + "px";
    // The point's own group colour, so the pulse never implies a new meaning.
    el.style.background = spot.color;
    // The keyframe runs three times and then ends; animationend removes the
    // element, which is what returns the plot to its normal state completely.
    // Under prefers-reduced-motion the shared rule in tokens.css collapses the
    // duration, the event still fires and the element still goes.
    el.addEventListener("animationend", () => {
      if (this._volcanoPulseEl === el) this._clearVolcanoPulse();
    });
    host.appendChild(el);
    this._volcanoPulseEl = el;
    return true;
  },

  _clearVolcanoPulse() {
    const el = this._volcanoPulseEl;
    this._volcanoPulseEl = null;
    if (el && el.parentNode) el.parentNode.removeChild(el);
  },

  // Scrolls the panel's OWN scroller — the floating body, or the tab panel
  // when docked — just far enough to put the plot in view, and only when it is
  // not already there. Never the page, and never a horizontal offset, so the
  // violin strip's reading position is untouched.
  _revealVolcano() {
    const root = this._sectionEl;
    return this._revealInPanel(root && root.querySelector(".de-volcano-plot"));
  },

  // The same, for the split violins: a gene picked far down the table shows
  // its violin, which sits above the table.
  _revealViolins() {
    const root = this._sectionEl;
    return this._revealInPanel(root && root.querySelector(".de-violin-frame"));
  },

  _revealInPanel(host) {
    if (!host || typeof host.getBoundingClientRect !== "function") return false;
    if (typeof getComputedStyle !== "function") return false;
    let scroller = host.parentNode;
    while (scroller && scroller.nodeType === 1) {
      let overflowY = "";
      try { overflowY = getComputedStyle(scroller).overflowY || ""; } catch (_) { }
      if (/(auto|scroll)/.test(overflowY)
          && scroller.scrollHeight > scroller.clientHeight + 1) break;
      scroller = scroller.parentNode;
    }
    if (!scroller || scroller.nodeType !== 1) return false;
    const box = host.getBoundingClientRect();
    const view = scroller.getBoundingClientRect();
    const pad = 8;
    if (box.top >= view.top && box.bottom <= view.bottom) return false;  // already there
    const delta = box.top < view.top
      ? box.top - view.top - pad
      : box.bottom - view.bottom + pad;
    const top = Math.max(0, scroller.scrollTop + delta);
    if (typeof scroller.scrollTo === "function") {
      scroller.scrollTo({ top, behavior: "smooth" });
    } else {
      scroller.scrollTop = top;
    }
    return true;
  },

  // The ONE pointer-to-point resolution, shared by the hover and the click so
  // the two can never disagree about which gene is under the cursor —
  // collision offsets and clamping included, because _volcanoHitAt reads the
  // buckets the draw filled with the positions it actually painted.
  _volcanoPointFromEvent(canvas, event) {
    if (!canvas || typeof canvas.getBoundingClientRect !== "function") return null;
    const rect = canvas.getBoundingClientRect();
    // The buckets are in the canvas' own CSS-pixel space. That is normally the
    // rendered box exactly, but a max-width can shrink the element below the
    // width it was drawn at, so the pointer is scaled into drawing space
    // rather than assumed to be there already.
    const drawn = this._volcanoLayout;
    const sx = (drawn && rect.width > 0) ? drawn.W / rect.width : 1;
    const sy = (drawn && rect.height > 0) ? drawn.H / rect.height : 1;
    return this._volcanoHitAt((event.clientX - rect.left) * sx,
                              (event.clientY - rect.top) * sy);
  },

  // A click on a volcano point, routed straight into the EXISTING selection
  // path. Returns what it did, which is what the test reads.
  //
  //   not significant -> nothing. The Significant Genes table does not list it
  //                      either, so there is nothing to add it to; hover and
  //                      the tooltip are unaffected.
  //   already chosen  -> NEVER removed. Removal is the chip's job; a click
  //                      here only brings its violin into view, with no state
  //                      change and no request.
  //   new             -> toggleGene(), the one append path there is. It puts
  //                      the gene at the END of violinGenes, sets
  //                      _pendingScrollGene, re-renders and asks the existing
  //                      values endpoint. Nothing here re-implements any of it,
  //                      so the row, the chip, the violin and — when the toggle
  //                      is on — the volcano ring all follow from that one
  //                      array.
  selectFromVolcano(gene, sig) {
    const s = this._state;
    if (!s || !gene) return "none";
    if (!sig) return "none";
    if (s.violinGenes.includes(gene)) {
      this._scrollToGene(gene);
      return "focused";
    }
    this.toggleGene(gene);
    return "added";
  },

  // ---- zoom and pan ------------------------------------------------------
  // Every zoomed or panned view comes through here, in the display units the
  // axes are drawn in: never wider than the whole plot, never past its ends,
  // never deeper than VOLCANO_ZOOM_MAX. The whole plot is stored as no view.
  // `pan` keeps the span and only slides the view back inside.
  _setVolcanoView(view, pan) {
    const home = this._volcanoHome;
    if (!home || !view) return false;
    const fit = (lo, hi, a, b) => {
      const span = b - a, full = hi - lo;
      if (!(span > 0) || span >= full - full * 1e-9) return [lo, hi];
      if (!pan && span < full / this.VOLCANO_ZOOM_MAX) return null;
      if (a < lo) { b += lo - a; a = lo; }
      if (b > hi) { a -= b - hi; b = hi; }
      return [a, b];
    };
    const x = fit(home.x0, home.x1, view.x0, view.x1);
    const y = fit(home.y0, home.y1, view.y0, view.y1);
    if (!x || !y) return false;
    const v = { x0: x[0], x1: x[1], y0: y[0], y1: y[1] };
    const atHome = v.x0 === home.x0 && v.x1 === home.x1
                && v.y0 === home.y0 && v.y1 === home.y1;
    this._volcanoView = atHome ? null : v;
    this._redrawVolcano();
    return true;
  },

  // Back to the whole plot: the Reset zoom button, a double-click, and a
  // violin click whose gene a zoomed view leaves out.
  resetVolcanoView() {
    if (!this._volcanoView) return false;
    this._volcanoView = null;
    this._redrawVolcano();
    return true;
  },

  // A redraw at the current geometry: a zoom is pixels, never a new layout,
  // a new model or a request.
  _redrawVolcano() {
    if (this._volcanoModel && this._volcanoLayout) {
      this._drawVolcano(this._volcanoModel, this._volcanoLayout);
    }
  },

  // Assigned with on* rather than addEventListener, so redrawing the canvas any
  // number of times leaves exactly one handler on it. Hover reads a gene; a
  // click adds a significant one to the Split Distribution Plot; the wheel
  // zooms about the mouse, a drag pans a zoomed view and a double-click
  // returns to the whole plot.
  _wireVolcanoHover() {
    const root = this._sectionEl;
    if (!root) return;
    const canvas = root.querySelector(".de-volcano-canvas");
    const tip = root.querySelector(".de-volcano-tip");
    const model = this._volcanoModel;
    if (!canvas || !tip || !model) return;
    const hide = () => {
      if (!tip.hidden) tip.hidden = true;
      canvas.style.cursor = "";
    };
    // Empty canvas resolves to no point, so a click on blank space does
    // nothing at all — and the end of a pan is not a click on what lies under it.
    canvas.onclick = (event) => {
      if (this._volcanoPanned) { this._volcanoPanned = false; return; }
      const p = this._volcanoPointFromEvent(canvas, event);
      if (p) this.selectFromVolcano(p.gene, p.sig);
    };
    canvas.ondblclick = () => { this.resetVolcanoView(); };
    // The CSS-to-canvas factor, for a canvas shown smaller than it was drawn.
    const scale = (L) => {
      const rect = canvas.getBoundingClientRect();
      return { rect, sx: L.W / (rect.width || L.W), sy: L.H / (rect.height || L.H) };
    };
    canvas.onwheel = (event) => {
      const L = this._volcanoLayout, home = this._volcanoHome;
      if (!L || !home) return;
      event.preventDefault();
      hide();
      const { rect, sx, sy } = scale(L);
      const mx = (event.clientX - rect.left) * sx, my = (event.clientY - rect.top) * sy;
      const v = this._volcanoView || home;
      const clamp = (a, lo, hi) => Math.max(lo, Math.min(hi, a));
      const fx = clamp(v.x0 + (mx - L.px0) / L.pw * (v.x1 - v.x0), v.x0, v.x1);
      const fy = clamp(v.y0 + (L.M.t + L.ih - my) / L.ih * (v.y1 - v.y0), v.y0, v.y1);
      const k = event.deltaY < 0 ? this.VOLCANO_ZOOM_IN : 1 / this.VOLCANO_ZOOM_IN;
      this._setVolcanoView({ x0: fx - (fx - v.x0) * k, x1: fx + (v.x1 - fx) * k,
                             y0: fy - (fy - v.y0) * k, y1: fy + (v.y1 - fy) * k });
    };
    // Drag: pan a zoomed view; the whole plot has nowhere to pan to. The window
    // listeners live only for the drag, so a canvas that was re-rendered away
    // leaves none behind.
    canvas.onmousedown = (event) => {
      if (event.button !== 0 || !this._volcanoView) return;
      const start = { x: event.clientX, y: event.clientY, v: { ...this._volcanoView } };
      this._volcanoPanned = false;
      const move = (ev) => {
        const L = this._volcanoLayout;
        if (!L) return;
        const { sx, sy } = scale(L);
        const dx = (ev.clientX - start.x) * sx, dy = (ev.clientY - start.y) * sy;
        if (!this._volcanoPanned && Math.abs(dx) + Math.abs(dy) < 3) return;
        this._volcanoPanned = true;
        hide();
        const v = start.v, kx = (v.x1 - v.x0) / L.pw, ky = (v.y1 - v.y0) / L.ih;
        this._setVolcanoView({ x0: v.x0 - dx * kx, x1: v.x1 - dx * kx,
                               y0: v.y0 + dy * ky, y1: v.y1 + dy * ky }, true);
      };
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    };
    canvas.onpointermove = (event) => {
      const p = this._volcanoPointFromEvent(canvas, event);
      if (!p) {
        hide();
        // A zoomed view can be dragged: say so where no point is under it.
        if (this._volcanoView) canvas.style.cursor = "grab";
        return;
      }
      tip.textContent = this._volcanoTipText(model, p);
      tip.hidden = false;
      // Only a point that can actually be picked offers the hand.
      canvas.style.cursor = p.sig ? "pointer" : "crosshair";
      // Kept inside the plot box, which is the panel's own width in both the
      // docked column and the floating window: offered below-right of the
      // mouse, flipped to the left when it would run past the right edge,
      // and clamped either way so no corner can escape the container.
      const box = tip.parentElement.getBoundingClientRect();
      const t = tip.getBoundingClientRect();
      let x = event.clientX - box.left + 12;
      let y = event.clientY - box.top + 12;
      if (x + t.width > box.width) x = event.clientX - box.left - t.width - 12;
      if (y + t.height > box.height) y = event.clientY - box.top - t.height - 12;
      tip.style.left = Math.max(0, Math.min(Math.max(0, box.width - t.width), x)) + "px";
      tip.style.top = Math.max(0, Math.min(Math.max(0, box.height - t.height), y)) + "px";
    };
    canvas.onpointerleave = hide;
    canvas.onpointercancel = hide;
  },
};



// ---------------------------------------------------------------------------
// Instances.
//
// One prototype, one panel: the Genes > Analysis instance below. The
// prototype's community-source path (KIND "community") is unused until another
// instance asks for it. Object.create keeps the methods and the read-only
// defaults shared while every write (`this._state = …`, `this._panelEl = …`)
// lands as an own property, so instances share behaviour and share no state.
// That is the whole mechanism: no second file, no copied renderers, no
// duplicated statistics.
//
// Each instance MUST bring its own PANEL_ID (a DOM id), DOCK_KEY (the shared
// controller map's key — a collision would silently destroy the other panel's
// controller) and ID_PREFIX (the body markup's few ids and their ARIA
// references).
// ---------------------------------------------------------------------------
function makeDiffExpPanel(config) {
  return Object.assign(Object.create(DIFFEXP_PANEL), config || {});
}

// The Genes > Analysis panel. Its PANEL_ID, DOCK_KEY, ID_PREFIX, title and
// wording are what selectors, stored dock state, registry entries and callers
// rely on.
const DIFFEXP = makeDiffExpPanel({
  PANEL_ID: "differential-expression-panel",
  DOCK_KEY: "differentialExpression",
  ID_PREFIX: "de",
  TITLE: "Differential Expression",
  HELP: "Compare two groups and identify genes whose expression differs between them.",
  KIND: "category",
  DOCK_LABELS: {
    undock: "Open Differential Expression as a floating panel",
    dock: "Dock Differential Expression in Genes Analysis",
    dockHere: "Dock Differential Expression here",
    placeholder: "Differential Expression is open as a floating panel.",
    placeholderAria: "Dock the Differential Expression panel back into the "
                   + "Genes tab's Analysis mode",
  },
});
