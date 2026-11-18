// =========================================================================
// Niche Enrichment Plot (Niches tab > Enrichment sub-mode)
// =========================================================================
// Rows are the levels of the currently selected niche resolution, columns are
// the cell types, and each cell is the log2 fold-enrichment of that (niche,
// type) pair against what its section predicts:
//
//     observed[k][t] = Σ_s O_s[k][t]
//     expected[k][t] = Σ_s rows_s[k] · cols_s[t] / N_s
//     value          = log2((observed + 1) / (expected + 1))
//
// with O_s section s's joint counts and rows_s, cols_s, N_s its niche totals,
// cell-type totals and labelled cells (backend/nicheenrichment.py). A niche is
// compared with its own section's cell types, never with a pool of sections;
// one section gives the product of the marginals over all its cells.
//
// The counts are of every cell of the cells counted. An atlas asks the server
// for them (POST /api/niche_counts, one table per shown section, every row of
// each whatever Detail draws); any other dataset holds every cell, so they are
// counted here from ctx.fields, per section when its cells carry a section
// column. Results are cached per (dataset, niche field, the cells counted).
//
// tabs.js keeps only the availability rule, the Cells/Enrichment sub-mode
// switch, the niche-resolution picker, the empty `.enrichment-host` dock host
// and the thin delegations below. Everything else — the panel markup, the
// enrichment computation and its cache, the canvas renderer, the tooltip, the
// cell click that flashes a cell type and the niche click that flashes a
// niche level — lives here.
//
// Globals used, all loaded before this file: VIEWER (viewer.js), TABS,
// flashCellType, findNicheCats and fmtCells (tabs.js), hexToRgb (colors.js),
// ATLAS (atlas.js).
// =========================================================================
// Registry key of this module's ONE dockable panel. DOCKABLE_PANELS keys on
// it, so creating a controller again for the same panel disposes the previous
// one instead of leaving two behind.
const NICHE_ENRICHMENT_DOCK_KEY = "nicheEnrichment";

const NICHE_ENRICHMENT = {
  _view: "heatmap",
  _radarState: null,
  _radarField: null,
  // ---- lifecycle state --------------------------------------------------
  // THE panel instance: one element per dataset, owned by this module and
  // never rebuilt while the dataset stays the same. tabs.js's
  // `.enrichment-host` is only a host; a rebuilt Niches tab moves this same
  // element instead of recreating it, which is what keeps an already computed
  // heatmap alive across a host rebuild.
  _panelEl: null,
  _bodyEl: null,              // .ne-body — everything the plot renders into
  // The ONE shared dock controller for that instance. It — not this module —
  // owns the docked/floating state and the current `.enrichment-host` dock
  // target, so there is no second location source and no second reparenting
  // path.
  _dockCtl: null,
  _plot: null,               // { host, ctx, nicheCat, data, wrap, canvas, tooltip }
  _layout: null,             // the geometry the CURRENT pixels were drawn with
  _plotRaf: null,            // pending one-per-frame relayout
  _plotRo: null,             // the ONE ResizeObserver for this instance
  _lastPlotBox: null,        // {w,h} the layout last ran for — observer loop guard
  _floatSize: null,          // {w,h} the pinned outer floating size — set ONCE per
                             // undock and then only by a real user resize
  // Open/hidden, and ONLY that. The controller stays the single source of
  // docked-vs-floating; this flag says whether a FLOATING panel is on screen.
  _hiddenForViewExit: false,
  _host: null,                // the `.enrichment-host` currently holding it
  _datasetName: null,
  // The FULL niche category the currently drawn plot belongs to — levels,
  // colors, missing_idx, source_obs — not just its name, so a location
  // change can redraw without asking the Niches tab again. Owning the whole
  // descriptor makes the panel self-sufficient: dock, undock, remount and tab
  // switches all work from this, and none of them recompute (the result
  // itself stays cached in _enrichCache).
  _nicheCat: null,
  // log2 fold-enrichment results, keyed "dataset:nicheField:cells counted"
  // (_cacheKey), so a result is never shown for other sections than its own.
  // Dropped as one unit on a dataset switch.
  _enrichCache: null,
  _inflight: null,            // cache key -> Promise of an atlas's result
  _renderKey: null,           // the cache key the body was last rendered for
  _shown: null,               // {key, data, field}: the result last drawn
  // Generation guard: a result that arrives for a render since replaced (a
  // new resolution, a new composition, a dataset switch) is dropped.
  _generation: 0,
  // Pending _flashNiche restore timer, held so a teardown can cancel it.
  _flashTimer: null,

  // Called from the Niches tab's build() with the pre-declared
  // `.enrichment-host`. Idempotent per dataset:
  //   same dataset, same host  -> complete no-op
  //   same dataset, new host   -> hand the new dock target to the controller,
  //                               which MOVES the existing instance (docked)
  //                               or only remembers it (floating); no rebuild,
  //                               no second set of handlers, so a drawn
  //                               heatmap survives a Niches rebuild
  //   new dataset              -> destroy the old generation, build exactly
  //                               one fresh instance
  mount(hostEl, ctx) {
    if (!hostEl) return;
    const datasetName = (ctx && ctx.meta && ctx.meta.name) || null;
    if (this._panelEl && this._datasetName === datasetName) {
      // The controller owns reparenting. Docked, setDockHost MOVES the same
      // instance into the rebuilt host; floating, it only records the new dock
      // target and leaves the panel where the user put it. Identical host is
      // its own no-op. This module never reparents after the initial build,
      // and neither path recomputes or redraws.
      this.setDockHost(hostEl);
      return;
    }
    this.resetForDatasetSwitch();
    this._datasetName = datasetName;
    const panelEl = document.createElement("div");
    panelEl.id = "niche-enrichment-panel";
    // .pv-panel-chrome is the PERMANENT half of the shared panel chrome and
    // stays on the element in both locations; the floating half
    // (.pv-panel-floating) is toggled exclusively by the dock controller.
    panelEl.className = "niche-enrichment-panel pv-panel-chrome";
    // A real <header> and a DIRECT child of the panel, because
    // PANEL_INTERACTIONS picks its drag handle with `:scope > header`. The
    // heading uses the project's existing mono-uppercase section language, so
    // docked it reads like the other analysis sections rather than new chrome.
    // Button symbols/classes/ARIA mirror Colocalization and the Marker Dot
    // Plot verbatim rather than inventing a second convention.
    panelEl.innerHTML = `
      <header class="ne-header pv-panel-header">
        <h4 class="ne-heading pv-panel-title">Niche Enrichment</h4>
        <span class="ne-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="ne-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn ne-undock" aria-label="Open as floating panel" title="Open as floating panel">\u29c9</button>
          <button type="button" class="btn-mini pv-panel-dock-btn ne-dock" aria-label="Dock Niche Enrichment panel in Niches" title="Dock Niche Enrichment panel in Niches">\u21e4</button>
        </div>
      </header>
      <div class="ne-body pv-panel-body"></div>`;
    this._panelEl = panelEl;
    this._bodyEl = panelEl.querySelector(".ne-body");
    this._host = hostEl;
    hostEl.appendChild(panelEl);
    this._wireDockButtons(panelEl);
    // Exactly one controller per panel instance. create() disposes any previous
    // controller registered under the same key and performs the initial DOM
    // sync (chrome class, [data-no-drag], button visibility).
    this._dockCtl = this._createDockController(panelEl, hostEl);
    this._enableDockGestures(this._dockCtl);
  },


  // ---- responsive plot layout -------------------------------------------
  // Calibration: at the docked sidebar width the solver lands on CELL_W ~= 20
  // and 10px label faces — the docked default density. Those are CALIBRATION
  // points, not fixed layout: a wider or taller floating panel grows the grid
  // and the type proportionally, a narrower one shrinks them to the readable
  // floor and then lets .enrich-canvas-wrap scroll instead of compressing
  // further.
  _CELL_W_MIN: 14, _CELL_W_MAX: 34,     // 34 ~= 1.7x the reference: visible growth, coherent grid
  _CELL_RATIO: 16 / 20,                 // the (non-square) reference aspect
  _CELL_H_MIN: 12, _CELL_H_MAX: 28,
  _LABEL_FONT_MIN: 9,  _LABEL_FONT_MAX: 15,
  _AXIS_FONT_MIN: 8,   _AXIS_FONT_MAX: 12,
  _NICHE_GUTTER_MAX: 200,               // cap on the niche-label gutter
  _TYPE_GUTTER_MAX: 190,                // cap on the cell-type-label gutter
  _LABEL_PAD: 10,
  _PLOT_PAD: 4,

  // The measured space the plot may use. Height only counts while the panel
  // floats: docked, the wrapper's height is a CONSEQUENCE of the canvas, so
  // feeding it back would be circular — docked layout stays width-driven.
  // Returns null while the panel is hidden (view exit) so the last valid
  // layout is kept instead of being replaced by a 0-box one.
  _measurePlotBox() {
    const p = this._plot;
    if (!p || !p.wrap) return null;
    if (this._hiddenForViewExit) return null;
    // The BORDER box, not clientWidth/clientHeight.
    //
    // client* excludes the scrollbars, so it depends on whether the wrapper is
    // currently scrolling — which depends on the canvas we are about to size.
    // That closes a loop: a canvas one pixel too wide makes the scrollbars
    // appear, the smaller box yields a smaller canvas, the scrollbars go away,
    // and the box grows again. WebKit lands exactly on that edge (Chromium
    // does not), where it would oscillate at full frame rate, alternating
    // every frame.
    //
    // getBoundingClientRect() is the border box. It follows from the PINNED
    // panel size and the flex layout above it; scrollbars live inside it and
    // cannot change it. So the measurement is content-independent and the
    // solve has a single fixed point.
    //
    // Consequence, accepted deliberately: the canvas may end up a few pixels
    // wider than the visible area, so the wrapper scrolls slightly. That is the
    // designed overflow path, and it costs no stored scrollbar width.
    const rect = p.wrap.getBoundingClientRect();
    const w = Math.max(0, Math.round(rect.width));
    if (w === 0) return null;
    // Floating: the panel's outer size is PINNED (see _pinFloatingSize), so
    // reading the wrapper height is purely reactive — it can never travel back
    // into the panel. Docked: the panel lives in normal tab flow and has no
    // height to fit into, so the solve stays width-driven.
    const h = this.isFloating() ? Math.max(0, Math.round(rect.height)) : 0;
    return { w, h };
  },

  // Widest actually-rendered label at a given font — the gutters are sized
  // from this, never from a font multiplier, so short niche names keep the
  // matrix tight against the axis.
  _maxLabelWidth(ctx2d, labels, fontSpec) {
    ctx2d.font = fontSpec;
    let max = 0;
    for (const t of labels) {
      const w = ctx2d.measureText(String(t == null ? "?" : t)).width;
      if (w > max) max = w;
    }
    return max;
  },

  // Grid, type sizes and gutters depend on each other, so they are solved
  // together: _solveLayout answers "given THIS cell width, how much gutter do
  // the real labels need and how big can the grid then be", and the loop feeds
  // the result back until it stops changing (at most four evaluations, never a
  // layout loop). A final solve guarantees the returned values are mutually
  // consistent. Starting from the widest allowed cell makes the sequence
  // monotone downwards, so it cannot oscillate.
  _computeLayout(ctx2d, data, box) {
    const availW = box.w > 0 ? box.w : 300;   // pre-layout fallback ~= docked sidebar
    let cellW = this._CELL_W_MAX;
    for (let pass = 0; pass < 3; pass++) {
      const s = this._solveLayout(ctx2d, data, availW, box.h, cellW);
      if (s.CELL_W === cellW) break;
      cellW = s.CELL_W;
    }
    return this._solveLayout(ctx2d, data, availW, box.h, cellW);
  },

  // ONE evaluation: derive the type sizes from `cellWIn`, measure the real
  // labels at those sizes, reserve exactly what they need, then fit the grid
  // into what is left.
  _solveLayout(ctx2d, data, availW, availH, cellWIn) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const SIN60 = Math.sin(Math.PI / 3);
    const nCols = Math.max(1, data.typesOrder.length);
    const nRows = Math.max(1, data.niches.length);

    // Typography follows the grid. The factors are chosen so cellW = 20 yields
    // exactly 10px label / 10px axis faces.
    const labelFont = clamp(Math.round(cellWIn * 0.5), this._LABEL_FONT_MIN, this._LABEL_FONT_MAX);
    const axisFont = clamp(Math.round(labelFont * 1.0), this._AXIS_FONT_MIN, this._AXIS_FONT_MAX);
    const AXIS_TITLE_H = Math.max(14, Math.round(axisFont * 1.8));
    const AXIS_TITLE_W = Math.max(14, Math.round(axisFont * 1.8));

    const maxNicheW = this._maxLabelWidth(ctx2d, data.niches, `${labelFont}px 'JetBrains Mono', monospace`);
    const visibleNicheW = Math.min(this._NICHE_GUTTER_MAX, maxNicheW);
    const ROW_LABEL_W = Math.ceil(AXIS_TITLE_W + this._LABEL_PAD + visibleNicheW);

    // Cell-type headers are rotated, so a string of width w occupies
    // w * sin(60 deg) VERTICALLY. Reserve that and nothing more, up to the cap.
    const maxTypeW = this._maxLabelWidth(ctx2d, data.typesOrder.map(t => data.types[t]),
                                         `${labelFont}px 'DM Sans', sans-serif`);
    const visibleTypeW = Math.min(this._TYPE_GUTTER_MAX, maxTypeW);
    const COL_LABEL_H = AXIS_TITLE_H
      + Math.ceil(Math.max(26, this._LABEL_PAD + visibleTypeW * SIN60));

    // Grid. Width drives the column, the row follows the reference aspect, and
    // the available height (floating only) may only SHRINK it — never stretch
    // it, so the grid is never distorted. Extra height simply shows more rows.
    const fitW = (availW - ROW_LABEL_W - this._PLOT_PAD) / nCols;
    const CELL_W = clamp(Math.floor(fitW), this._CELL_W_MIN, this._CELL_W_MAX);
    let CELL_H = clamp(Math.round(CELL_W * this._CELL_RATIO), this._CELL_H_MIN, this._CELL_H_MAX);
    if (availH > 0) {
      const fitH = Math.floor((availH - COL_LABEL_H - this._PLOT_PAD) / nRows);
      CELL_H = clamp(Math.min(CELL_H, fitH), this._CELL_H_MIN, this._CELL_H_MAX);
    }

    return {
      ROW_LABEL_W, COL_LABEL_H, CELL_W, CELL_H,
      AXIS_TITLE_H, AXIS_TITLE_W, axisFont, labelFont,
      W: ROW_LABEL_W + CELL_W * nCols + this._PLOT_PAD,
      H: COL_LABEL_H + CELL_H * nRows + this._PLOT_PAD,
      // Truncation budgets come from the SAME numbers the gutters were
      // reserved from, so fitLabel only shortens a name when the cap bit.
      nicheLabelMaxW: Math.max(0, ROW_LABEL_W - AXIS_TITLE_W - this._LABEL_PAD),
      typeLabelMaxW: Math.max(0, (COL_LABEL_H - AXIS_TITLE_H - this._LABEL_PAD) / SIN60),
    };
  },

  // Single entry point for "the plot needs laying out again", rAF-bundled so a
  // continuous resize drag redraws at most once per frame. It repaints the
  // STORED model only — it can never call _computeEnrichment().
  _schedulePlotLayout() {
    if (!this._plot || this._plotRaf != null) return;
    this._plotRaf = requestAnimationFrame(() => {
      this._plotRaf = null;
      this._layoutAndDraw();
    });
  },

  // Immediate, atomic layout for DISCRETE transitions (dock / undock) only.
  //
  // At that moment the panel is already reparented, already carries its new
  // width and is already visible — but the canvas still holds the bitmap sized
  // for the OLD location. Going through _schedulePlotLayout() would leave that
  // mismatch on screen for one full frame, which reads as the panel jumping or
  // vibrating. Laying out synchronously here means the browser never paints
  // that intermediate frame. Reading clientWidth below deliberately forces a
  // style/layout flush; that is the point, and it happens once per location
  // change, not per resize.
  //
  // Continuous size changes (ResizeObserver, manual resize, window resize)
  // keep using _schedulePlotLayout() — batching is right for those.
  _layoutPlotNow() {
    if (!this._plot) return;
    if (this._plotRaf != null) { cancelAnimationFrame(this._plotRaf); this._plotRaf = null; }
    this._layoutAndDraw();
  },

  // ---------------------------------------------------------------------
  // THE outer floating size. One writer, one moment.
  //
  // Called exactly once per undock, before the panel is painted. Afterwards
  // the size lives in PANEL_INTERACTIONS' --pv-w/--pv-h and only a real user
  // resize changes it. Nothing in the render path may call this.
  // ---------------------------------------------------------------------
  _pinFloatingSize() {
    const panel = this._panelEl;
    const PI = (typeof PANEL_INTERACTIONS !== "undefined") ? PANEL_INTERACTIONS : null;
    if (!panel || !PI || typeof PI._setExplicitSize !== "function") return false;

    // Without a remembered size the panel is still auto-height at this point,
    // so its own box IS the natural size: chrome + stats + plot + scale, and
    // the stylesheet's max-height has already capped it. No arithmetic over
    // individual chrome elements, and no second measurement pass.
    const rect = panel.getBoundingClientRect();
    const min = (PI.MIN_SIZE && PI.MIN_SIZE.nicheEnrichmentPanel) || { w: 340, h: 280 };
    const cs = (typeof getComputedStyle === "function") ? getComputedStyle(panel) : null;
    const cssMaxH = cs ? parseFloat(cs.maxHeight) : NaN;
    const viewH = (typeof window !== "undefined" && window.innerHeight) || 0;
    const viewW = (typeof window !== "undefined" && window.innerWidth) || 0;
    const maxH = Math.max(min.h, Number.isFinite(cssMaxH) ? cssMaxH
                                : (viewH ? viewH - 24 : min.h));
    const maxW = Math.max(min.w, viewW ? viewW - 24 : min.w);

    const src = this._floatSize || { w: rect.width, h: rect.height };
    const w = Math.round(Math.max(min.w, Math.min(maxW, src.w)));
    const h = Math.round(Math.max(min.h, Math.min(maxH, src.h)));
    if (!(w > 0 && h > 0)) return false;

    PI._setExplicitSize(panel, w, h);
    this._floatSize = { w, h };
    return true;
  },

  // Snapshot of the size the user is leaving behind, taken while the panel is
  // still floating (the controller calls this before it releases the panel).
  // A later undock reopens at exactly this size.
  _rememberFloatSize() {
    const panel = this._panelEl;
    if (!panel || !this.isFloating()) return;
    const r = panel.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      this._floatSize = { w: Math.round(r.width), h: Math.round(r.height) };
    }
  },

  // The single place that reacts to a real dock/undock. Kept as a named
  // operation (rather than an inline hook body) so the transition is testable
  // through the very code the controller runs.
  _onLocationChange(floating) {
    // Docking returns the panel to Niches content; showFromTools() clears the
    // view-exit hidden state AND syncs the lane, so that branch must not sync a
    // second time. Undocking claims the lane here. Exactly one sync either way.
    if (!floating) this.showFromTools();
    else this._syncRightLane();

    // Everything below runs synchronously, so the browser paints ONE frame.
    this._layoutPlotNow();
    if (floating) {
      // The panel is still auto-height here, so the layout above gave it its
      // natural box. Freeze that box (or the user's remembered one) and redraw
      // into it. From now on the size only changes when the user resizes.
      if (this._pinFloatingSize()) this._layoutPlotNow();
    }
  },

  // The ONE ResizeObserver for this panel instance. Registered once and
  // re-pointed at the current plot wrapper; every size source (panel resize
  // via PANEL_INTERACTIONS, dock, undock, a rebuilt Niches host, a window
  // change) reaches the redraw through it and through _schedulePlotLayout().
  _observePlotBox() {
    const p = this._plot;
    if (!p || !p.wrap || typeof ResizeObserver === "undefined") return;
    if (!this._plotRo) {
      this._plotRo = new ResizeObserver(() => {
        const box = this._measurePlotBox();
        if (!box) return;                       // hidden or not laid out yet
        const last = this._lastPlotBox;
        // Loop guard: resizing the canvas changes the wrapper's own box.
        if (last && last.w === box.w && last.h === box.h) return;
        this._schedulePlotLayout();
      });
    }
    this._plotRo.disconnect();
    this._lastPlotBox = null;
    this._plotRo.observe(p.wrap);
  },

  // Drops everything scheduled or observed for the current plot.
  _releasePlot() {
    if (this._plotRaf != null) { cancelAnimationFrame(this._plotRaf); this._plotRaf = null; }
    if (this._plotRo) this._plotRo.disconnect();
    this._lastPlotBox = null;
    this._plot = null;
    this._layout = null;
  },

  // ---- shared dock controller -------------------------------------------
  // Everything generic — docked/floating state, reparenting, the
  // .pv-panel-floating chrome class, [data-no-drag], dock/undock button
  // visibility, release/placement/z-order through PANEL_INTERACTIONS — belongs
  // to the controller. This module keeps only the enrichment computation, the
  // canvas renderer and the tooltip.
  //
  // Two hooks: beforeDock remembers the floating size, and
  // afterLocationChange (_onLocationChange) re-lays out the stored model — a
  // location change can never trigger a recomputation.
  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: NICHE_ENRICHMENT_DOCK_KEY,
      panel: panelEl,
      // The dock target is owned by the controller from here on: a rebuilt
      // Niches tab is handed over with setDockHost(), never re-appended here.
      dockHost: hostEl,
      // floatHost omitted — the shared default (document.body) is the same
      // layer every other analysis panel resolves against.
      undockButton: ".ne-undock",
      dockButton: ".ne-dock",
      hooks: {
        beforeDock: () => this._rememberFloatSize(),
        afterLocationChange: ({ floating }) => this._onLocationChange(floating),
      },
    });
  },

  // Drag-out-to-undock, drop-to-dock and the inline placeholder all come from
  // the shared controller (enableDockGestures). This module implements no
  // pointer handling of its own; it only describes WHERE a drag may start and
  // what the placeholder says.
  //
  // The grabbable surface is the HEADER only — like Colocalization and the
  // Marker Dot Plot, and unlike Alluvial. The body is the heatmap canvas, its
  // tooltip and the colour scale; dragging the panel off the sidebar by any of
  // those would fight their own hover/click interaction. Because the listener
  // lives on the header, nothing in the body can start a gesture at all; the
  // extra nonDragSelector is defence in depth for controls that may later join
  // the header row.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".ne-header"),
      floatingHandle: ".ne-header",
      nonDragSelector: ".ne-header-actions, .enrich-canvas-wrap, .enrich-tooltip, .enrich-scale",
      placeholder: {
        message: "Niche Enrichment is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Niche Enrichment here",
        ariaLabel: "Dock the Niche Enrichment panel back into the Niches tab's Enrichment mode",
      },
    });
  },

  // Window controls. Wired ONCE per panel instance; a location change never
  // re-runs this. Each stops propagation so a click can never reach the plot.
  // Their VISIBILITY is the controller's job.
  _wireDockButtons(panelEl) {
    const un = panelEl.querySelector(".ne-undock");
    const dk = panelEl.querySelector(".ne-dock");
    if (un) un.addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    if (dk) dk.addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
  },

  // Thin delegations — there is no second dock/undock state machine here.
  undock() { return !!(this._dockCtl && this._dockCtl.undock()); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },
  // Pure dock state — answered by the controller alone.
  isFloating() { return !!(this._dockCtl && this._dockCtl.isFloating()); },
  // Floating AND actually on screen.
  isFloatingVisible() { return this.isFloating() && !this._hiddenForViewExit; },

  // The floating panel reserves the SHARED right viewer lane (see
  // VIEWER.RIGHT_LANE_PANELS). VIEWER._syncRightLane() is normally driven by a
  // MutationObserver attached at startup — and this panel does not exist yet at
  // that point, so nothing would ever trigger it for us. Calling that
  // function at our own state boundaries is all it takes: no second lane
  // implementation, no camera, resize or refit logic. Always AFTER the
  // class/style/DOM change, so _anyRightPanelVisible() sees the final state.
  _syncRightLane() {
    if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
  },

  // ---- view-scope visibility ---------------------------------------------
  // Called from PANEL_REGISTRY.deactivateScope("viewer") when the user leaves
  // the Spatial Workspace. HIDE, never destroy: the element, its listeners,
  // the drawn matrix and the selected resolution all survive.
  //
  // Docked is a no-op by design — the .view cascade already hides the whole
  // Niches tab, and the registry selector is state-qualified so its
  // belt-and-braces display:none can only ever reach a floating panel.
  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    this._syncRightLane();
    return true;
  },

  // The counterpart, used by the Tools launcher and by docking. Idempotent.
  showFromTools() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
    this._syncRightLane();
    // A panel revealed after a view exit may have been laid out for a 0-box;
    // re-run the shared scheduler so it fits its restored size.
    this._schedulePlotLayout();
  },

  // Hands a rebuilt Niches host to the controller. Docked, it MOVES the same
  // instance there; floating, it only records the new dock target and leaves
  // the panel where the user put it. Never rebuilds, never recomputes.
  setDockHost(hostEl) {
    if (!hostEl || !this._dockCtl) return false;
    this._host = hostEl;
    return this._dockCtl.setDockHost(hostEl);
  },

  // Raises the floating panel in the SHARED z-order via the controller — the
  // module never touches PANEL_INTERACTIONS or a z-index itself.
  bringToFront() { return !!(this._dockCtl && this._dockCtl.bringToFront()); },

  // Tools-tab launcher. tabs.js activates the Niches tab and resolves the
  // valid resolution; everything else — showing the enrichment, undocking,
  // raising and focusing — belongs here. There is no second Tools path.
  //
  //   not floating yet -> show the plot for `nicheCat`, then UNDOCK through the
  //                       controller: it reparents the SAME instance, applies
  //                       the shared default placement exactly once and raises
  //                       it. At most one computation happens (inside show()).
  //   already floating -> reveal it if a view exit hid it, raise it, focus it.
  //                       No re-activation, no repositioning, no recompute.
  openFromTools(ctx, nicheCat) {
    if (!this._panelEl || !this._panelEl.isConnected) return false;
    if (this.isFloating()) {
      this.showFromTools();
      this.bringToFront();
      this.focus();
      return true;
    }
    if (nicheCat) this.show(ctx, nicheCat);
    this.undock();          // placement + bringToFront, exactly once
    this.focus();
    return true;
  },

  // Focuses the panel's own undock/dock control so keyboard users land inside
  // it after a Tools activation.
  focus() {
    if (!this._panelEl) return false;
    const target = this._panelEl.querySelector(".ne-dock:not([hidden])")
                || this._panelEl.querySelector(".ne-undock:not([hidden])")
                || this._panelEl;
    requestAnimationFrame(() => target.focus({ preventScroll: true }));
    return true;
  },

  // Disposes this module's controller, if any.
  _disposeDockController() {
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
  },

  // Renders the enrichment heatmap for `nicheCat` into the stable panel.
  // Called when the Enrichment sub-mode becomes visible and when the niche
  // resolution changes. Repeating it for the SAME field over the SAME cells is
  // a no-op, so a mere tab switch or remount never recomputes and never
  // redraws; other cells (an atlas showing other sections) draw their own.
  show(ctx, nicheCat) {
    if (!this._panelEl) return;
    if (!nicheCat) {
      this._nicheCat = null;
      this._renderKey = null;
      if (this._bodyEl) this._bodyEl.innerHTML = `<p class="muted">No niche field.</p>`;
      return;
    }
    const key = this._cacheKey(ctx, nicheCat);
    if (this._nicheCat && this._nicheCat.name === nicheCat.name && this._renderKey === key
        && this._bodyEl && this._bodyEl.firstElementChild) return;
    this._nicheCat = nicheCat;
    this._renderKey = key;
    this._renderEnrichment(this._bodyEl, ctx, nicheCat);
  },

  // Drops the drawn plot so the next show() rebuilds it — used when the niche
  // resolution changes underneath us.
  invalidate() {
    this._generation++;
    this._nicheCat = null;
    this._renderKey = null;
    this._releasePlot();
  },

  // Atlas recomposition (ATLAS.recompose): the same dataset, other cells. What
  // is drawn belongs to the previous sections, so it goes; a panel on screen
  // draws the same niche resolution again for the new ones.
  onCompositionChanged() {
    this._generation++;
    this._shown = null;
    const was = this._nicheCat;
    this._nicheCat = null;
    this._renderKey = null;
    this._releasePlot();
    if (!this._panelEl || !this._bodyEl || !was) return;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    const cats = ctx && typeof findNicheCats === "function" ? findNicheCats(ctx.meta) : [];
    const cat = cats.find(c => c.name === was.name) || null;
    const onScreen = this.isFloatingVisible()
      || (this._panelEl.isConnected && this._panelEl.offsetParent !== null);
    if (cat && onScreen) this.show(ctx, cat);
    else this._bodyEl.innerHTML = "";
  },

  // The result last drawn, for the export: the niche field on screen over the
  // cells it was counted on, never another cached one. null before a draw.
  currentResult() {
    return this._shown ? { ...this._shown } : null;
  },

  // Full disposal. The host itself belongs to tabs.js and is left alone.
  destroy() {
    // Controller first: it releases the panel from the shared manager's clamp
    // list and drops its registry slot while the element still exists.
    this._disposeDockController();
    this._releasePlot();
    this._generation++;
    if (this._flashTimer != null) { clearTimeout(this._flashTimer); this._flashTimer = null; }
    if (this._panelEl) this._panelEl.remove();
    this._panelEl = null;
    this._bodyEl = null;
    this._host = null;
    this._datasetName = null;
    this._nicheCat = null;
    this._hiddenForViewExit = false;
    this._enrichCache = null;
    this._inflight = null;
    this._renderKey = null;
    this._shown = null;
    this._view = "heatmap";
    this._radarState = null;
    this._radarField = null;
    // The floating instance is gone; release the lane unless another
    // right-lane panel is still visible.
    this._syncRightLane();
  },

  // Dataset-switch hook, same convention as the other analysis modules.
  resetForDatasetSwitch() {
    // A different dataset means a different matrix, so a size remembered for
    // the previous one would reopen at the wrong height.
    this._floatSize = null; this.destroy(); },

  // -----------------------------------------------------------------------
  // The cells counted, and the cache.
  // -----------------------------------------------------------------------
  CACHE_KEEP: 12,             // results kept per dataset (fields × compositions)

  // An atlas's counts come from the server; every other dataset's from the
  // resident columns, which hold every cell.
  _isAtlas(ctx) {
    return !!(ctx && ctx.meta && ctx.meta.atlas && typeof ATLAS !== "undefined" && ATLAS.active);
  },

  // The cells a result is of: an atlas's shown sections, in their order, every
  // cell of each whatever Detail draws (so a change of Detail alone keeps the
  // result); any other dataset's cells.
  _scopeKey(ctx) {
    const m = ctx.meta;
    if (this._isAtlas(ctx)) return "sections:" + (m.sections || []).map(s => s.section_id).join("\u0001");
    return "cells:" + (m.n_cells | 0);
  },

  _cacheKey(ctx, nicheCat) {
    return `${ctx.meta.name}:${nicheCat.name}:${this._scopeKey(ctx)}`;
  },

  _remember(key, data) {
    if (!this._enrichCache) this._enrichCache = new Map();
    this._enrichCache.delete(key);
    this._enrichCache.set(key, data);
    while (this._enrichCache.size > this.CACHE_KEEP) {
      this._enrichCache.delete(this._enrichCache.keys().next().value);
    }
  },

  // -----------------------------------------------------------------------
  // Per-section joint counts: [{section_id, counts}] with counts a
  // Float64Array of nNiches × nTypes, niche-major. The same tables
  // backend/nicheenrichment.py writes, counted here from the resident columns
  // of a dataset that holds every cell: one per section when its cells carry
  // a section column, else one. Cells missing either annotation count in
  // none. null when a column is not loaded.
  // -----------------------------------------------------------------------
  _localCounts(ctx, nicheCat) {
    const meta = ctx.meta;
    const nN = (nicheCat.levels || []).length, nT = (meta.cell_types || []).length;
    const nicheArr = ctx.fields[nicheCat.name];
    const typeArr = ctx.fields.cell_type_idx;
    if (!nicheArr || !typeArr || !nN || !nT) return null;
    const nicheMissing = nicheCat.missing_idx ?? 255;
    const typeMissing = meta.cell_type_missing_idx ?? 255;
    const secs = meta.sections || [];
    const secArr = secs.length > 1 ? ctx.fields.section_idx : null;
    const strata = secArr
      ? secs.map((s, i) => ({ section_id: String(s.section_id), code: s.index ?? i,
                              counts: new Float64Array(nN * nT) }))
      : [{ section_id: secs.length === 1 ? String(secs[0].section_id) : "all", code: 0,
           counts: new Float64Array(nN * nT) }];
    const byCode = [];
    for (const s of strata) byCode[s.code] = s.counts;
    const n = meta.n_cells;
    for (let i = 0; i < n; i++) {
      const k = nicheArr[i], t = typeArr[i];
      if (k === nicheMissing || k >= nN) continue;
      if (t === typeMissing || t >= nT) continue;
      const c = secArr ? byCode[secArr[i]] : strata[0].counts;
      if (c) c[k * nT + t] += 1;
    }
    return strata.map(s => ({ section_id: s.section_id, counts: s.counts }));
  },

  // An atlas's tables, from the server: every cell of each shown section.
  async _serverCounts(ctx, nicheCat) {
    const body = { dataset: ctx.meta.name, field: nicheCat.name };
    if (typeof ATLAS !== "undefined" && typeof ATLAS.tag === "function") ATLAS.tag(body);
    const res = await fetch("/api/niche_counts", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    let j = null;
    try { j = await res.json(); } catch (_e) { j = null; }
    if (!res.ok || !j || j.status !== "ok") {
      throw new Error((j && j.error) || `the niche counts could not be read (HTTP ${res.status})`);
    }
    const nN = (nicheCat.levels || []).length, nT = (ctx.meta.cell_types || []).length;
    if ((j.niches || []).length !== nN || (j.cell_types || []).length !== nT) {
      throw new Error("the counts the server sent do not fit this dataset's niches and cell types");
    }
    return {
      strata: (j.sections || []).map(s => ({ section_id: String(s.section_id), counts: Float64Array.from(s.counts) })),
      nCells: j.n_cells,
    };
  },

  // -----------------------------------------------------------------------
  // The per-(niche, cell-type) log₂ fold-enrichment from per-section tables:
  // observed = Σ_s O_s, expected = Σ_s rows_s · cols_s / N_s, value =
  // log₂((observed + 1) / (expected + 1)). A section without a labelled cell
  // adds nothing. With one section this is exactly the product of the
  // marginals. Returns { niches, types, matrix, observed, expected,
  // perNicheTotals, perTypeTotals, typesOrder, maxAbs, N, nSections }.
  // -----------------------------------------------------------------------
  _fromCounts(strata, niches, types) {
    const nNiches = niches.length, nTypes = types.length;
    const observed = Array.from({ length: nNiches }, () => new Float64Array(nTypes));
    const expected = Array.from({ length: nNiches }, () => new Float64Array(nTypes));
    const perNicheTotals = new Float64Array(nNiches);
    const perTypeTotals  = new Float64Array(nTypes);
    let N = 0, nSections = 0;
    for (const s of strata) {
      const c = s.counts;
      const rows = new Float64Array(nNiches), cols = new Float64Array(nTypes);
      let Ns = 0;
      for (let k = 0; k < nNiches; k++) {
        for (let t = 0; t < nTypes; t++) {
          const v = c[k * nTypes + t];
          if (!v) continue;
          observed[k][t] += v;
          rows[k] += v;
          cols[t] += v;
          Ns += v;
        }
      }
      if (!(Ns > 0)) continue;
      nSections++;
      for (let k = 0; k < nNiches; k++) {
        if (!rows[k]) continue;
        perNicheTotals[k] += rows[k];
        for (let t = 0; t < nTypes; t++) expected[k][t] += (rows[k] * cols[t]) / Ns;
      }
      for (let t = 0; t < nTypes; t++) perTypeTotals[t] += cols[t];
      N += Ns;
    }

    // Build matrix of log2((observed + 1) / (expected + 1))
    const matrix   = Array.from({ length: nNiches }, () => new Float32Array(nTypes));
    const absVals  = [];
    if (N > 0) {
      for (let k = 0; k < nNiches; k++) {
        for (let t = 0; t < nTypes; t++) {
          const fe = Math.log2((observed[k][t] + 1) / (expected[k][t] + 1));
          matrix[k][t] = fe;
          absVals.push(Math.abs(fe));
        }
      }
    }

    // Sort cell-type columns by total count desc; filter to types that have
    // at least one cell present in any niche.
    const typeIdxOrder = [];
    for (let t = 0; t < nTypes; t++) {
      let any = 0;
      for (let k = 0; k < nNiches; k++) any += observed[k][t];
      if (any > 0) typeIdxOrder.push({ t, c: perTypeTotals[t] });
    }
    typeIdxOrder.sort((a, b) => b.c - a.c);
    const typesOrder = typeIdxOrder.map(x => x.t);

    // Symmetric scale = 95th percentile of |log2_FE|
    let maxAbs = 0;
    if (absVals.length) {
      absVals.sort((a, b) => a - b);
      const q = absVals[Math.floor(0.95 * (absVals.length - 1))];
      maxAbs = Math.max(0.1, q || 0);
    }

    return {
      niches, types, matrix, observed, expected,
      perNicheTotals, perTypeTotals, typesOrder, maxAbs, N, nSections,
    };
  },

  // What a result was counted on, for its labels and the export. `text` is
  // "3 of 9 sections" for an atlas (ATLAS.scopeText's words, for the view
  // the request was made from), else "".
  _scopeOf(ctx, strata, nCells, text = "") {
    return {
      atlas: this._isAtlas(ctx),
      sections: strata.map(s => s.section_id),
      nCells: Number.isFinite(nCells) ? nCells : (ctx.meta.n_cells | 0),
      text,
    };
  },

  _empty(nicheCat) {
    return { niches: nicheCat.levels, types: [], matrix: [], observed: [], expected: [],
             perNicheTotals: [], perTypeTotals: [], typesOrder: [], maxAbs: 0, N: 0, nSections: 0,
             scope: null };
  },

  // -----------------------------------------------------------------------
  // The result for `nicheCat` over the cells of `ctx`, cached per (dataset,
  // field, cells counted): synchronous where the browser holds every cell, a
  // Promise for an atlas (one request per key in flight).
  // -----------------------------------------------------------------------
  _computeEnrichment(ctx, nicheCat) {
    const key = this._cacheKey(ctx, nicheCat);
    const hit = this._enrichCache && this._enrichCache.get(key);
    if (hit) return hit;
    if (this._isAtlas(ctx)) {
      if (!this._inflight) this._inflight = new Map();
      const pending = this._inflight.get(key);
      if (pending) return pending;
      const inflight = this._inflight;
      // Taken now: by the time the counts arrive the view may show others.
      const text = typeof ATLAS.scopeText === "function" ? ATLAS.scopeText() : "";
      const p = this._serverCounts(ctx, nicheCat).then(({ strata, nCells }) => {
        const data = this._fromCounts(strata, nicheCat.levels, ctx.meta.cell_types || []);
        data.scope = this._scopeOf(ctx, strata, nCells, text);
        // Kept only while the dataset is the same one (destroy() replaces the map).
        if (this._inflight === inflight) this._remember(key, data);
        return data;
      }).finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    }
    const strata = this._localCounts(ctx, nicheCat);
    let data;
    if (!strata) data = this._empty(nicheCat);
    else {
      data = this._fromCounts(strata, nicheCat.levels, ctx.meta.cell_types || []);
      data.scope = this._scopeOf(ctx, strata, ctx.meta.n_cells | 0);
    }
    this._remember(key, data);
    return data;
  },

  // One sentence under the plot: which cells were counted, and what a niche is
  // compared with.
  _scopeSentence(data) {
    const s = data.scope;
    if (!s) return "";
    const cells = s.atlas ? `Every cell of ${s.text}, whatever the Detail drawn`
      : s.sections.length > 1 ? `Every cell of the ${s.sections.length} sections` : "Every cell";
    const against = s.sections.length > 1 ? "each niche against its own section's cell types"
      : s.atlas ? "each niche against the section's cell types"
        : "each niche against the cell types of the whole dataset";
    return `${cells}; ${against}.`;
  },

  // -----------------------------------------------------------------------
  // Render the enrichment heatmap into `host`. Canvas2D-based for speed. An
  // atlas waits for the server's counts; anything else draws at once.
  // -----------------------------------------------------------------------
  _renderEnrichment(host, ctx, nicheCat) {
    this._releasePlot();
    const gen = ++this._generation;
    const key = this._cacheKey(ctx, nicheCat);
    const result = this._computeEnrichment(ctx, nicheCat);
    if (!result || typeof result.then !== "function") {
      this._drawResult(host, ctx, nicheCat, result, key);
      return;
    }
    const where = typeof ATLAS !== "undefined" && typeof ATLAS.scopeText === "function" ? ATLAS.scopeText() : "";
    host.innerHTML = `<p class="muted ne-loading">Counting every cell of ${escapeHtml(where || "the shown sections")}…</p>`;
    result.then((data) => {
      if (gen !== this._generation || host !== this._bodyEl) return;
      this._drawResult(host, ctx, nicheCat, data, key);
    }, (err) => {
      if (gen !== this._generation || host !== this._bodyEl) return;
      // Not drawn: the next show() asks again.
      this._nicheCat = null;
      this._renderKey = null;
      host.innerHTML = `<p class="muted">The niche counts could not be read: ${escapeHtml((err && err.message) || String(err))}</p>`;
    });
  },

  _drawResult(host, ctx, nicheCat, data, key) {
    this._releasePlot();
    // typesOrder is what the matrix actually draws — types.length can be
    // non-zero while every column was filtered out, which would otherwise
    // produce a 0-column canvas instead of the empty-state message.
    if (!data.typesOrder.length || !data.niches.length) {
      host.innerHTML = `<p class="muted">No overlap between cell-type column and this niche field.</p>`;
      return;
    }
    this._shown = { key, data, field: nicheCat.name };
    host.innerHTML = `
      <label class="pv-profile-view">View
        <select class="ne-view input" aria-label="Niche profile view"><option value="heatmap">Enrichment heatmap</option><option value="radar">Radar profiles</option></select>
      </label>
      <div class="ne-radar" hidden></div>
      <div class="enrich-stats muted">${data.niches.length} NICHES × ${data.typesOrder.length} CELL TYPES</div>
      <p class="enrich-scope muted" style="font-size:var(--fs-10); margin:0 0 6px; flex:0 0 auto">${escapeHtml(this._scopeSentence(data))}</p>
      <div class="enrich-canvas-wrap">
        <div class="dp-plot-heading enrich-plot-heading">
          <div class="dp-plot-title">Cell Type Enrichment</div>
        </div>
        <!-- No width/height here: the drawing-buffer size and the CSS size are
             set exclusively by _layoutAndDraw() from the measured layout, so
             there is only ONE sizing authority. -->
        <canvas class="enrich-canvas"></canvas>
        <div class="enrich-tooltip" style="display:none"></div>
      </div>
      <div class="enrich-scale">
        <div class="enrich-scale-title">log₂ fold-enrichment</div>
        <div class="enrich-colorbar">
          <span class="enrich-cb-lo">−${data.maxAbs.toFixed(2)}</span>
          <span class="enrich-cb-bar"></span>
          <span class="enrich-cb-hi">+${data.maxAbs.toFixed(2)}</span>
        </div>
        <div class="enrich-scale-directions">
          <span>Depleted</span>
          <span>Enriched</span>
        </div>
      </div>`;


    // The persistent plot model: the computed matrix plus the element handles.
    // Every later redraw (a panel resize, a dock or undock, a view re-open)
    // repaints THIS model — it never re-enters _computeEnrichment and never
    // asks the server again.
    this._plot = {
      host, ctx, nicheCat, data, key,
      wrap: host.querySelector(".enrich-canvas-wrap"),
      canvas: host.querySelector(".enrich-canvas"),
      tooltip: host.querySelector(".enrich-tooltip"),
    };
    const view = host.querySelector(".ne-view");
    view.value = this._view;
    view.onchange = () => { this._view = view.value; this._syncRadialView(); this._layoutAndDraw(); };
    this._syncRadialView();
    this._wireCanvas();
    this._observePlotBox();
    this._layoutAndDraw();
    // "+" (EXPORT_ADD.plot): the enrichment table as numbers, the heatmap or
    // the radar as the picture, the niche field and the view as what Open
    // puts back.
    if (typeof EXPORT_ADD !== "undefined" && this._panelEl) {
      EXPORT_ADD.plot(this._panelEl, {
        id: "niches.enrichment", tab: "niches", provider: "table.niche_enrichment", label: "this enrichment",
        key: () => this._plot ? `niche:${this._plot.nicheCat.name}:${this._view}` : null,
        title: () => `Niche enrichment · ${this._plot ? humanizeObsLabel(this._plot.nicheCat.source_obs || this._plot.nicheCat.name) : ""}`,
        data: () => ({ providers: [{ id: "table.niche_enrichment" }] }),
        picture: () => this._view === "radar" ? (this._plot.host.querySelector(".ne-radar svg") || this._plot.canvas) : this._plot.canvas,
        params: () => ({ niche_field: this._plot.nicheCat.name, view: this._view,
                         niches: this._plot.data.niches.length, cell_types: this._plot.data.typesOrder.length }),
        state: () => ({ view: this._view, niche: this._plot.nicheCat.name }),
        // The parameter window embeds this very panel — see exportParams.js's
        // embedDockablePanel.
        dockKey: NICHE_ENRICHMENT_DOCK_KEY,
        restore: (st) => {
          const view = this._plot && this._plot.host.querySelector(".ne-view");
          if (view && st.view && view.value !== st.view) { view.value = st.view; view.dispatchEvent(new Event("change", { bubbles: true })); }
          if (this._panelEl.scrollIntoView) this._panelEl.scrollIntoView({ block: "start" });
        },
      });
    }
  },

  _syncRadialView() {
    const p = this._plot;
    if (!p) return;
    const host = p.host.querySelector(".ne-radar");
    const radial = this._view === "radar";
    host.hidden = !radial;
    p.wrap.hidden = radial;
    p.host.querySelector(".enrich-scale").hidden = radial;
    if (!radial) return;
    if (this._radarField !== p.nicheCat.name) { this._radarField = p.nicheCat.name; this._radarState = null; }
    const d = p.data;
    const rows = d.niches.map((label, id) => ({ label, id })).filter(r => d.perNicheTotals[r.id] > 0);
    rows.sort((a, b) => d.perNicheTotals[b.id] - d.perNicheTotals[a.id]);
    this._radarState = RADIAL.profiles(host, {
      metrics: [["composition", "Cell types within niche (%)"], ["distribution", "Cell type across niches (%)"], ["enrichment", "log₂ enrichment"]],
      rows, axes: d.typesOrder.map(id => ({ id, label: d.types[id] })),
      build: (selected, axes, metric) => {
        // One fixed scale across ALL niche/type combinations, never per polygon.
        let max = 0.1;
        if (metric === "enrichment") for (const row of d.matrix) for (const v of row) max = Math.max(max, Math.abs(v));
        return {
          axes: axes.map(a => a.label), domain: metric === "enrichment" ? [-max, max] : [0, 100],
          units: metric === "enrichment" ? "log₂ observed/expected" : "%",
          profiles: selected.map(r => ({ label: r.label,
            color: RADIAL.color((p.nicheCat.colors || {})[r.label] || (p.nicheCat.colors || [])[r.id], r.id),
            values: axes.map(a => metric === "composition" ? 100 * d.observed[r.id][a.id] / d.perNicheTotals[r.id]
              : metric === "distribution" ? 100 * d.observed[r.id][a.id] / d.perTypeTotals[a.id] : d.matrix[r.id][a.id]) })),
          note: this._radarScope(d) + " Cells must have both annotations. " + (metric === "composition"
            ? "Denominator: all labelled cells in each niche. Unselected cell types remain in the denominator."
            : metric === "distribution" ? "Denominator: all cells of each cell type across all niches. Profiles remain niches; values sum to 100% across all niche profiles for each spoke."
            : "log₂((observed + 1)/(expected + 1)), expected from each section's own niche and cell-type totals; zero means expected abundance. The dashed zero ring separates depletion from enrichment. Descriptive enrichment, not a significance test.")
        };
      }
    }, this._radarState || {});
  },

  // The radar note's first sentence: the cells its values are counted on.
  _radarScope(d) {
    const s = d && d.scope;
    if (!s) return "Whole dataset.";
    if (s.atlas) return `Every cell of ${s.text}.`;
    return s.sections.length > 1 ? `Whole dataset, ${s.sections.length} sections.` : "Whole dataset.";
  },

  // Canvas interaction, wired ONCE per computed plot. The handlers hold NO
  // layout values in their closure — they read this._layout at event time, so
  // hit-testing stays correct after every resize.
  _wireCanvas() {
    const p = this._plot;
    if (!p) return;
    const canvas = p.canvas, tooltip = p.tooltip;
    const ctx2d = canvas.getContext("2d");

    // Tooltip + click handlers via mouse events
    const onMove = (e) => {
      const L = this._layout; const data = this._plot && this._plot.data;
      if (!L || !data) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const r = Math.floor((y - L.COL_LABEL_H) / L.CELL_H);
      const c = Math.floor((x - L.ROW_LABEL_W) / L.CELL_W);
      if (r < 0 || r >= data.niches.length || c < 0 || c >= data.typesOrder.length) {
        tooltip.style.display = "none";
        return;
      }
      const t = data.typesOrder[c];
      const obs = data.observed[r][t];
      const exp = data.expected[r][t];
      const fe = data.matrix[r][t];
      const tot = data.perNicheTotals[r] || 1;
      const pct = (obs / tot) * 100;
      tooltip.style.display = "block";
      tooltip.style.left = canvas.offsetLeft + Math.min(L.W - 200, x + 8) + "px";
      tooltip.style.top  = canvas.offsetTop + Math.min(L.H - 80, y + 8) + "px";
      tooltip.innerHTML = `
        <div class="enrich-tt-row"><b>${data.niches[r]}</b> × <b>${data.types[t]}</b></div>
        <div class="enrich-tt-row">log₂ FE: <span class="mono">${fe.toFixed(3)}</span></div>
        <div class="enrich-tt-row">raw: <span class="mono">${obs|0}</span> of ${tot|0} (${pct.toFixed(1)}%)</div>
        <div class="enrich-tt-row">expected: <span class="mono">${exp.toFixed(1)}</span></div>`;
    };
    const onLeave = () => { tooltip.style.display = "none"; };
    canvas.addEventListener("mousemove", onMove);
    canvas.addEventListener("mouseleave", onLeave);

    // Click niche-row label → flash isolation of that niche for 1.4s.
    canvas.addEventListener("click", (e) => {
      const L = this._layout; const data = this._plot && this._plot.data;
      if (!L || !data) return;
      const rect = canvas.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      // Row-label click (x < L.ROW_LABEL_W) → isolate niche level r
      if (x < L.ROW_LABEL_W) {
        const r = Math.floor((y - L.COL_LABEL_H) / L.CELL_H);
        if (r >= 0 && r < data.niches.length) {
          this._flashNiche(this._plot.ctx, this._plot.nicheCat, r);
        }
        return;
      }
      // Col-label click (y < L.COL_LABEL_H) → flash isolation of that cell type
      if (y < L.COL_LABEL_H) {
        const c = Math.floor((x - L.ROW_LABEL_W) / L.CELL_W);
        if (c >= 0 && c < data.typesOrder.length) {
          const t = data.typesOrder[c];
          flashCellType(this._plot.ctx, [t], 1400);
        }
      }
    });
  },

  // Lays out for the measured space and repaints the STORED model.
  _layoutAndDraw() {
    const p = this._plot;
    if (!p || !p.canvas || !p.canvas.isConnected) return;
    if (this._view === "radar") return;
    const box = this._measurePlotBox();
    if (!box) return;
    const data = p.data;
    const canvas = p.canvas, tooltip = p.tooltip;
    const ctx2d = canvas.getContext("2d");
    const L = this._computeLayout(ctx2d, data, box);
    this._layout = L;
    this._lastPlotBox = box;
    const { ROW_LABEL_W, COL_LABEL_H, CELL_W, CELL_H, W, H,
            AXIS_TITLE_H, AXIS_TITLE_W, axisFont, labelFont,
            nicheLabelMaxW, typeLabelMaxW } = L;

    const dpr = window.devicePixelRatio || 1;
    canvas.style.width = W + "px";
    canvas.style.height = H + "px";
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
    // setTransform (not scale) so the ratio is set absolutely on every run and
    // can never accumulate across redraws.
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, W, H);
    // A resize invalidates whatever cell the pointer was last over.
    if (tooltip) tooltip.style.display = "none";

    const isLight = document.body.classList.contains("theme-light");
    const labelCol = isLight ? "#2a2c3a" : "#cfd2e6";
    const dim = isLight ? "#5a5d6d" : "#8a8e9d";

    const fitLabel = (value, maxWidth) => {
      const full = String(value);
      if (ctx2d.measureText(full).width <= maxWidth) return full;
      let shortened = full;
      while (shortened.length > 1 && ctx2d.measureText(shortened + "…").width > maxWidth) {
        shortened = shortened.slice(0, -1);
      }
      return shortened + "…";
    };

    // Clear bg (transparent — sidebar bg shows through)
    ctx2d.clearRect(0, 0, W, H);

    // Draw cells
    const maxAbs = data.maxAbs || 1;
    for (let r = 0; r < data.niches.length; r++) {
      for (let c = 0; c < data.typesOrder.length; c++) {
        const t = data.typesOrder[c];
        const fe = data.matrix[r][t];
        const tnorm = Math.max(-1, Math.min(1, fe / maxAbs));
        const col = icefire((tnorm + 1) / 2);
        ctx2d.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
        ctx2d.fillRect(ROW_LABEL_W + c * CELL_W, COL_LABEL_H + r * CELL_H, CELL_W - 1, CELL_H - 1);
      }
    }

    // Column (cell-type) labels — rotated 45 deg
    ctx2d.save();
    ctx2d.fillStyle = labelCol;
    ctx2d.font = `${labelFont}px 'DM Sans', sans-serif`;
    for (let c = 0; c < data.typesOrder.length; c++) {
      const t = data.typesOrder[c];
      const label = data.types[t] || `t${t}`;
      const x = ROW_LABEL_W + c * CELL_W + CELL_W / 2;
      const y = COL_LABEL_H - 4;
      ctx2d.save();
      ctx2d.translate(x, y);
      ctx2d.rotate(-Math.PI / 3);
      const truncated = fitLabel(label, typeLabelMaxW);
      ctx2d.fillText(truncated, 0, 0);
      ctx2d.restore();
    }
    ctx2d.restore();

    // Row (niche) labels
    ctx2d.fillStyle = labelCol;
    ctx2d.font = `${labelFont}px 'JetBrains Mono', monospace`;
    ctx2d.textAlign = "right";
    ctx2d.textBaseline = "middle";
    for (let r = 0; r < data.niches.length; r++) {
      const label = String(data.niches[r] ?? `n${r}`);
      const truncated = fitLabel(label, nicheLabelMaxW);
      ctx2d.fillText(truncated, ROW_LABEL_W - 5, COL_LABEL_H + r * CELL_H + CELL_H / 2);
    }

    // Axis titles remain aligned with the dynamically sized label gutters.
    ctx2d.fillStyle = dim;
    ctx2d.font = `600 ${axisFont}px 'JetBrains Mono', monospace`;
    ctx2d.textAlign = "center";
    ctx2d.textBaseline = "middle";
    ctx2d.fillText("CELL TYPES", ROW_LABEL_W + data.typesOrder.length * CELL_W / 2, AXIS_TITLE_H / 2);
    ctx2d.save();
    ctx2d.translate(AXIS_TITLE_W / 2, COL_LABEL_H + data.niches.length * CELL_H / 2);
    ctx2d.rotate(-Math.PI / 2);
    ctx2d.fillText("NICHES", 0, 0);
    ctx2d.restore();
  },

  // Briefly isolate a single niche level on the canvas, then restore.
  _flashNiche(ctx, nicheCat, levelIdx) {
    const fieldName = nicheCat.name;
    const arr = ctx.fields[fieldName];
    if (!arr) return;
    const prevPaintFn = VIEWER.paintFn;
    const prevPaintTab = VIEWER.paintTabId;
    const colors = nicheCat.colors || {};
    const lvl = nicheCat.levels[levelIdx];
    const hex = colors[lvl] || "#3d5afe";
    const rgb = hexToRgb(hex);
    const fn = (i) => {
      const v = arr[i];
      if (v === levelIdx) return [rgb[0], rgb[1], rgb[2], 235];
      return [30, 30, 40, 35];
    };
    VIEWER.setPaint("niches:flash", fn);
    // Timer held on the module so destroy()/a dataset switch can cancel it and
    // never restore a paint belonging to the previous dataset.
    if (this._flashTimer != null) clearTimeout(this._flashTimer);
    this._flashTimer = setTimeout(() => {
      this._flashTimer = null;
      // Restore the previous paint function — but only if no one else has
      // claimed the canvas in the meantime.
      if (VIEWER.paintTabId === "niches:flash") {
        VIEWER.paintFn = prevPaintFn;
        VIEWER.paintTabId = prevPaintTab;
        VIEWER.paintHash++;
        VIEWER.repaint();
        TABS.markPainting(prevPaintTab);
      }
    }, 1400);
  },
};
