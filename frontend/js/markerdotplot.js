// =========================================================================
// Marker Dot Plot (Types tab > Markers sub-mode)
// =========================================================================
// Rows are every cell type with cells, columns are a user-curated list of
// genes, both drawn in diagonal order (dotPlotDiagonalOrder). Only genes the
// user explicitly adds — via the search box or the "Top markers" preset — are
// fetched, in parallel batches, so there is never an upfront
// full-transcriptome scan.
//
// tabs.js keeps only the availability rule, the empty `.markers-mode` dock
// host, the mount call, the Cells/Markers mode switch and the thin
// Tools-launcher delegation. Everything else — markup, controls, gene
// selection, the per-gene aggregate cache, the canvas renderer, the legends,
// the tooltip and the gene-tab hand-off — lives here.
//
// Expression is read on the one analysis scale, log1p(CP10K) (EXPRESSION_NORM,
// expressionNorm.js): a dot's colour is the mean of each cell's log1p(CP10K)
// over the type — Scanpy's dot plot of normalize_total + log1p data — whatever
// the dataset stores (counts, CP10K or CPM, logged or not).
//
// "Group by": the rows of the dot plot and the profiles of the radar are the
// levels of ONE categorical grouping — Cell Types, or a Niches resolution.
// The groupings are the shared descriptors of tabs.js
// (getCategoricalDescriptors / categoricalDescriptorFor: field, levels,
// colours, missing value, the labels the Niches tab uses); this module keeps
// only the active descriptor KEY (_groupKey) and aggregates per (grouping,
// gene) — _perGene is Map(groupKey -> Map(gene -> aggregate)), so cell-type
// aggregates are never read as niche values. Both displays read the same
// aggregates; a grouping switch recomputes nothing but them.
//
// Globals used, all loaded before this file: VIEWER (viewer.js), TABS,
// getCategoricalDescriptors, flashCellType, flashCategory and
// technicalObsLabel (tabs.js), viridis/hexToRgb (colors.js), EXPRESSION_NORM
// (expressionNorm.js).
// =========================================================================
const DOT_BATCH = 25;              // gene fetches launched in one Promise.all
const DOT_MAX_GENES = 30;          // soft cap on chips
const DOT_PRESET_N = 12;           // "Top markers" count

// Registry key of this module's ONE dockable panel. DOCKABLE_PANELS keys on
// it, so creating a controller again for the same panel disposes the previous
// one instead of leaving two behind.
const MARKER_DOTPLOT_DOCK_KEY = "markerDotPlot";

// The dot plot's diagonal order: groups (rows) and genes (columns) arranged so
// the strong dots run from the top left to the bottom right. A dot weighs
// w = (r · f)², with r its mean over the gene's largest group mean and f the
// fraction of the group expressing, so each gene's strongest groups dominate.
// Reciprocal averaging gives the start: a gene's score is the weighted mean of
// its groups' scores and a group's the weighted mean of its genes', centred
// and rescaled each round, which converges to correspondence analysis' first
// axis. The barycentric heuristic then polishes the order: genes by the
// weighted mean position of their groups, groups by that of their genes, in
// turn, until neither changes. Of every order met, the one with the least
// weighted squared distance from the diagonal is kept. Groups and genes with
// no weight follow the rest in their incoming order, and the direction is the
// one that keeps larger groups (the incoming order) nearer the top. Returns
// { rows, cols }: row r of the new plot is row rows[r] of the old, column c is
// column cols[c]. mean and pct are nRows × nCols, row-major; NaN (not
// measured) weighs nothing.
function dotPlotDiagonalOrder(mean, pct, nRows, nCols) {
  const rows = Array.from({ length: nRows }, (_, i) => i);
  const cols = Array.from({ length: nCols }, (_, i) => i);
  if (nRows < 2 || nCols < 2) return { rows, cols };
  const W = new Float64Array(nRows * nCols);
  const rowSum = new Float64Array(nRows), colSum = new Float64Array(nCols);
  for (let c = 0; c < nCols; c++) {
    let mx = 0;
    for (let r = 0; r < nRows; r++) { const v = mean[r * nCols + c]; if (v > mx) mx = v; }
    if (!(mx > 0)) continue;
    for (let r = 0; r < nRows; r++) {
      const m = mean[r * nCols + c], p = pct[r * nCols + c];
      if (!(m > 0) || !(p > 0)) continue;
      const w = (m / mx) * Math.min(1, p / 100);
      W[r * nCols + c] = w * w;
      rowSum[r] += w * w; colSum[c] += w * w;
    }
  }
  let activeR = 0, activeC = 0, total = 0;
  for (let r = 0; r < nRows; r++) if (rowSum[r] > 0) activeR++;
  for (let c = 0; c < nCols; c++) if (colSum[c] > 0) { activeC++; total += colSum[c]; }
  if (activeR < 2 || activeC < 2) return { rows, cols };

  const rowPos = new Float64Array(nRows), colPos = new Float64Array(nCols);
  const place = (order, pos) => { for (let i = 0; i < order.length; i++) pos[order[i]] = i; };
  // Weighted entries by key, then the weightless; ties keep their place.
  const sortBy = (order, key, sum, pos) => order.sort((a, b) => {
    const wa = sum[a] > 0, wb = sum[b] > 0;
    if (wa !== wb) return wa ? -1 : 1;
    if (wa && key[a] !== key[b]) return key[a] - key[b];
    return pos[a] - pos[b];
  });
  const rowKey = new Float64Array(nRows), colKey = new Float64Array(nCols);
  const rowMeans = (x) => {
    for (let r = 0; r < nRows; r++) {
      if (!(rowSum[r] > 0)) continue;
      let s = 0;
      for (let c = 0; c < nCols; c++) s += W[r * nCols + c] * x[c];
      rowKey[r] = s / rowSum[r];
    }
  };
  const colMeans = (y) => {
    for (let c = 0; c < nCols; c++) {
      if (!(colSum[c] > 0)) continue;
      let s = 0;
      for (let r = 0; r < nRows; r++) s += W[r * nCols + c] * y[r];
      colKey[c] = s / colSum[c];
    }
  };

  // Reciprocal averaging, from the genes' incoming positions.
  const x = new Float64Array(nCols);
  for (let c = 0; c < nCols; c++) x[c] = c;
  for (let round = 0; round < 500; round++) {
    rowMeans(x);
    colMeans(rowKey);
    let mu = 0;
    for (let c = 0; c < nCols; c++) if (colSum[c] > 0) mu += colSum[c] * colKey[c];
    mu /= total;
    let v = 0;
    for (let c = 0; c < nCols; c++) if (colSum[c] > 0) v += colSum[c] * (colKey[c] - mu) ** 2;
    const sd = Math.sqrt(v / total);
    if (!(sd > 1e-12)) break;
    let delta = 0;
    for (let c = 0; c < nCols; c++) {
      if (!(colSum[c] > 0)) continue;
      const nx = (colKey[c] - mu) / sd;
      delta = Math.max(delta, Math.abs(nx - x[c]));
      x[c] = nx;
    }
    if (delta < 1e-9) break;
  }
  rowMeans(x);
  // Larger groups nearer the top: flip when the scores fall with the
  // incoming order.
  let lead = 0, k = 0, rMean = 0, sMean = 0;
  for (let r = 0; r < nRows; r++) if (rowSum[r] > 0) { rMean += r; sMean += rowKey[r]; k++; }
  rMean /= k; sMean /= k;
  for (let r = 0; r < nRows; r++) if (rowSum[r] > 0) lead += (r - rMean) * (rowKey[r] - sMean);
  if (lead < 0) {
    for (let r = 0; r < nRows; r++) rowKey[r] = -rowKey[r];
    for (let c = 0; c < nCols; c++) x[c] = -x[c];
  }
  place(rows, rowPos);
  place(cols, colPos);
  sortBy(rows, rowKey, rowSum, rowPos);
  sortBy(cols, x, colSum, colPos);
  place(rows, rowPos);
  place(cols, colPos);

  const cost = () => {
    let e = 0;
    for (let r = 0; r < nRows; r++) {
      if (!(rowSum[r] > 0)) continue;
      const y = rowPos[r] / (activeR - 1);
      for (let c = 0; c < nCols; c++) {
        const w = W[r * nCols + c];
        if (w > 0) { const d = y - colPos[c] / (activeC - 1); e += w * d * d; }
      }
    }
    return e;
  };
  let best = { e: cost(), rows: rows.slice(), cols: cols.slice() };
  for (let pass = 0; pass < 64; pass++) {
    const beforeR = rows.join(","), beforeC = cols.join(",");
    colMeans(rowPos);
    sortBy(cols, colKey, colSum, colPos);
    place(cols, colPos);
    rowMeans(colPos);
    sortBy(rows, rowKey, rowSum, rowPos);
    place(rows, rowPos);
    const e = cost();
    if (e < best.e - 1e-12) best = { e, rows: rows.slice(), cols: cols.slice() };
    if (rows.join(",") === beforeR && cols.join(",") === beforeC) break;
  }
  return { rows: best.rows, cols: best.cols };
}

const MARKER_DOTPLOT = {
  // ---- lifecycle state --------------------------------------------------
  // THE panel instance: one element per dataset, owned by this module and
  // never rebuilt while the dataset stays the same. tabs.js's `.markers-mode`
  // is only a host; a rebuilt Types tab moves this same element instead of
  // recreating it, which is what keeps a computed plot and the curated gene
  // list alive.
  _panelEl: null,
  _host: null,               // the `.markers-mode` element currently holding it
  _datasetName: null,
  // The curated gene list and the per-gene aggregate cache. Nothing outside
  // this feature reads them, so they live with the code that owns them and
  // are dropped as one unit on a dataset switch.
  _genes: [],
  _perGene: new Map(),       // groupKey -> Map(gene -> {exprCells, sumLog, measured} | null)
  _aggKey: null,             // the cells _perGene was aggregated over (_cellsKey)
  _diagMemo: null,           // { key, rows, cols }: the last diagonal order, reused while its inputs stay
  // The view the controls act on: handed in by mount() (the Types tab passes
  // VIEWER._ctx()) and replaced on an atlas recomposition, so a click after
  // the sections changed reads the new cells, never the ones it was wired with.
  _ctx: null,
  _groupKey: "cell_types",   // key of the active grouping descriptor (tabs.js)
  _nicheKey: null,           // the niche resolution last chosen, to return to
  _cellTypeKey: null,        // the cell-type level last chosen, to return to
  _view: "dot",
  _radarState: null,
  _dotNorm: "zscore",        // "raw" | "zscore" | "unit"
  _initialPresetHandled: false,
  _dotInflight: 0,           // generation guard against late gene fetches
  // The ONE shared dock controller for this instance. It — not this module —
  // owns the docked/floating state and the current `.markers-mode` dock
  // target, so there is no second location source and no second reparenting
  // path.
  _dockCtl: null,
  _plotRaf: null,            // pending one-per-frame relayout
  _plotRo: null,             // the ONE ResizeObserver for this instance
  _lastPlotBox: null,        // {w,h} the layout last ran for — observer loop guard
  // Open/hidden, and ONLY that. The controller stays the single source of
  // docked-vs-floating; this flag says whether a FLOATING panel is currently
  // on screen. Set when the user leaves the Spatial Workspace
  // (PANEL_REGISTRY.deactivateScope("viewer") -> hideForViewExit), cleared
  // when Tools opens it again. Returning to the viewer deliberately does NOT
  // clear it: a panel the user navigated away from stays closed.
  _hiddenForViewExit: false,

  // Called from the Types tab's build(panel, ctx) with the pre-declared
  // `.markers-mode` host. Idempotent per dataset:
  //   same dataset, same host  -> complete no-op
  //   same dataset, new host   -> MOVE the existing instance with appendChild;
  //                               no rebuild, no second set of handlers, so
  //                               the gene chips and the drawn plot survive
  //   new dataset              -> destroy the old generation, build exactly
  //                               one fresh instance
  mount(hostEl, ctx) {
    if (!hostEl) return;
    const datasetName = (ctx && ctx.meta && ctx.meta.name) || null;
    if (this._panelEl && this._datasetName === datasetName) {
      // The controller owns reparenting. Docked, setDockHost MOVES the same
      // instance into the rebuilt host; floating, it only records the new dock
      // target and leaves the panel where the user put it. Identical host is
      // its own no-op. This module never reparents after the initial build.
      if (this._dockCtl) this._dockCtl.setDockHost(hostEl);
      this._host = hostEl;
      if (ctx) this._ctx = ctx;
      return;
    }
    this.resetForDatasetSwitch();
    this._datasetName = datasetName;
    this._ctx = ctx;
    const panelEl = document.createElement("div");
    panelEl.id = "marker-dotplot-panel";
    // .pv-panel-chrome is the PERMANENT half of the shared panel chrome and
    // stays on the element in both locations; the floating half
    // (.pv-panel-floating) is toggled exclusively by the dock controller.
    panelEl.className = "marker-dotplot-panel pv-panel-chrome";
    // A real <header> and a DIRECT child of the panel, because
    // PANEL_INTERACTIONS picks its drag handle with `:scope > header`. The
    // heading uses the project's existing mono-uppercase section language, so
    // docked it reads like the other analysis sections rather than a new kind
    // of chrome. Button classes/symbols/ARIA mirror the Colocalization panel's
    // window controls verbatim rather than inventing a second convention.
    panelEl.innerHTML = `
      <header class="dp-header pv-panel-header">
        <h4 class="dp-heading pv-panel-title">Marker Dot Plot</h4>
        <span class="dp-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="dp-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn dp-undock" aria-label="Open as floating panel" title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn dp-dock" aria-label="Dock Marker Dot Plot panel in Types" title="Dock Marker Dot Plot panel in Types">⇤</button>
        </div>
      </header>
      <div class="dp-body pv-panel-body">

          <div class="dp-controls-row">
            <label class="pv-profile-view">View
              <select class="dp-view input" aria-label="Marker profile view"><option value="dot">Dot plot</option><option value="radar">Radar profiles</option></select>
            </label>
            <label class="pv-profile-view dp-group-lbl">Group by
              <select class="dp-group input" aria-label="Marker grouping"><option value="cell_types">Cell Types</option></select>
            </label>
            <label class="pv-profile-view dp-res-lbl" hidden>Resolution
              <select class="dp-res input" aria-label="Niche resolution"></select>
            </label>
            <label class="pv-profile-view dp-level-lbl" hidden>Level
              <select class="dp-level input" aria-label="Cell-type level"></select>
            </label>
          </div>
          <div class="dotplot-search-wrap">
            <input class="dotplot-search-input dp-search" type="text"
                   placeholder="Search and add a gene…" autocomplete="off" spellcheck="false">
            <ul class="dotplot-suggest dp-suggest"></ul>
          </div>
          <div class="dotplot-actions">
            <button class="btn-mini dp-preset" title="Add top genes by global non-zero count">Top markers</button>
            <button class="btn-mini dp-clear" title="Remove all selected genes">Clear</button>
            <span class="dp-norm-row">
              <span class="dp-norm-label">COLOR</span>
              <label><input type="radio" name="dp-norm" value="raw"> raw</label>
              <label><input type="radio" name="dp-norm" value="zscore" checked> z</label>
              <label><input type="radio" name="dp-norm" value="unit"> unit</label>
            </span>
          </div>
          <div class="dotplot-chips dp-chips"></div>
          <div class="dotplot-progress dp-progress"></div>
          <div class="dotplot-empty dp-empty">No genes selected. Type a gene name above or click <b>Top markers</b>.</div>
          <div class="dotplot-canvas-wrap dp-canvas-wrap" style="display:none">
            <div class="dp-plot-heading" style="display:none">
              <div class="dp-plot-title">Marker Dot Plot</div>
              <div class="dp-plot-subtitle">Gene expression by cell type</div>
            </div>
            <div class="dp-radar" hidden></div>
            <canvas class="dp-canvas"></canvas>
            <div class="dotplot-tooltip dp-tooltip"></div>
          </div>
          <div class="dotplot-legends dp-legends" style="display:none"></div>
          <div class="legend-not-measured dp-not-measured" hidden>
            <span class="nm-swatch nm-ring" aria-hidden="true"></span><span class="nm-label">Not measured</span>
            <span class="nm-cov">no cell of that type is in a section that measured the gene</span>
          </div>
      </div>`;
    this._panelEl = panelEl;
    this._host = hostEl;
    hostEl.appendChild(panelEl);
    this._wireDotPlot(panelEl, ctx);
    this._wireDockButtons(panelEl);
    // Exactly one controller per panel instance. create() disposes any previous
    // controller registered under the same key and performs the initial DOM
    // sync (chrome class, [data-no-drag], button visibility), so this module
    // never asserts the location outputs itself.
    this._dockCtl = this._createDockController(panelEl, hostEl);
    this._enableDockGestures(this._dockCtl);
  },


  // ---- responsive plot layout -------------------------------------------
  // Calibration: at the docked sidebar width the solver lands on colW = 26 and
  // rowH = 18, the reference density of the docked default. Those are
  // CALIBRATION points, not fixed layout: a wider floating panel grows the
  // grid, the dots and the labels proportionally, a narrower one shrinks them
  // to the readable floor and then lets .dotplot-canvas-wrap scroll instead
  // of compressing further.
  _COL_MIN: 18, _COL_MAX: 46,     // 46 ≈ 1.8x the reference: visible growth, still a coherent grid
  _ROW_MIN: 13, _ROW_MAX: 32,
  _ROW_RATIO: 18 / 26,            // keeps the reference aspect at every size
  _GENE_FONT_MIN: 9,  _GENE_FONT_MAX: 15,
  _TYPE_FONT_MIN: 10, _TYPE_FONT_MAX: 16,
  _AXIS_FONT_MIN: 8,  _AXIS_FONT_MAX: 12,
  _DOT_R_MIN: 4, _DOT_R_MAX: 12,
  _ROW_GUTTER_MAX: 199,           // cap on a very long annotation
  _COL_GUTTER_MAX: 200,
  _GENE_LABEL_PAD: 12,
  _CELL_LABEL_PAD: 15,
  _PAD_R: 14, _PAD_B: 12,

  // The measured space the plot may use. Height only counts while the panel
  // floats: docked, the wrapper's height is a CONSEQUENCE of the canvas, so
  // feeding it back would be circular — docked layout stays width-driven.
  _measurePlotBox(panel) {
    const wrap = panel && panel.querySelector(".dp-canvas-wrap");
    if (!wrap) return { w: 0, h: 0 };
    const w = Math.max(0, Math.round(wrap.clientWidth));
    const h = this.isFloating() ? Math.max(0, Math.round(wrap.clientHeight)) : 0;
    return { w, h };
  },

  // Widest actually-rendered label at a given font — the gutters are sized
  // from this, never from a grid multiplier, so short names ("1", "Tcell")
  // keep the matrix tight against the axis.
  _maxLabelWidth(ctx2d, labels, fontSpec) {
    ctx2d.font = fontSpec;
    let max = 0;
    for (const t of labels) {
      const w = ctx2d.measureText(String(t == null ? "?" : t)).width;
      if (w > max) max = w;
    }
    return max;
  },

  // Grid, fonts and gutters depend on each other, so they are solved together:
  // _solveDotLayout answers "given THIS column width, how much gutter do the
  // real labels need and how big can the grid then be", and the loop feeds the
  // result back until it stops changing (at most four evaluations, never a
  // layout loop). One final solve guarantees the returned values are mutually
  // consistent. Starting from the widest allowed column makes the sequence
  // monotone downwards, so it cannot oscillate.
  _computeDotLayout(ctx2d, types, used, genes, box) {
    const availW = box.w > 0 ? box.w : 300;   // pre-layout fallback ≈ the docked sidebar
    let colW = this._COL_MAX;
    for (let pass = 0; pass < 3; pass++) {
      const s = this._solveDotLayout(ctx2d, types, used, genes, availW, box.h, colW);
      if (s.colW === colW) break;
      colW = s.colW;
    }
    return this._solveDotLayout(ctx2d, types, used, genes, availW, box.h, colW);
  },

  // ONE evaluation: derive the type sizes from `colW`, measure the real labels
  // at those sizes, reserve exactly what they need, then fit the grid into
  // what is left.
  _solveDotLayout(ctx2d, types, used, genes, availW, availH, colWIn) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const nCols = Math.max(1, genes.length);
    const nRows = Math.max(1, used.length);

    // Typography follows the grid. The factors are chosen so colW = 26 yields
    // 11px gene / 12px type / 9px axis faces and r = 7.
    const geneFont = clamp(Math.round(colWIn * 0.42), this._GENE_FONT_MIN, this._GENE_FONT_MAX);
    const rowHGuess = clamp(Math.round(colWIn * this._ROW_RATIO), this._ROW_MIN, this._ROW_MAX);
    const typeFont = clamp(Math.round(rowHGuess * 0.66), this._TYPE_FONT_MIN, this._TYPE_FONT_MAX);
    const axisFont = clamp(Math.round(geneFont * 0.82), this._AXIS_FONT_MIN, this._AXIS_FONT_MAX);
    const axisTitleH = Math.max(14, Math.round(axisFont * 2));
    const axisTitleW = Math.max(14, Math.round(axisFont * 2));

    // Gene headers are rotated -45°, so a string of width w occupies w/√2
    // VERTICALLY. Reserve that and nothing more, up to the cap.
    const maxGeneW = this._maxLabelWidth(ctx2d, genes, `600 ${geneFont}px 'JetBrains Mono', monospace`);
    const labelTop = clamp(
      axisTitleH + Math.ceil(Math.max(28, this._GENE_LABEL_PAD + maxGeneW / Math.SQRT2)),
      axisTitleH + 28, this._COL_GUTTER_MAX);

    const maxTypeW = this._maxLabelWidth(ctx2d, used.map(t => types[t]), `${typeFont}px 'DM Sans', sans-serif`);
    const labelLeft = Math.ceil(clamp(maxTypeW + axisTitleW + this._CELL_LABEL_PAD,
                                      axisTitleW + this._CELL_LABEL_PAD, this._ROW_GUTTER_MAX));

    // Grid. Width drives the column, the row follows the reference aspect, and
    // the available height (floating only) may only SHRINK it — never stretch
    // it, so the plot is never distorted. Extra height simply shows more rows.
    const fitW = (availW - labelLeft - this._PAD_R) / nCols;
    const colW = clamp(Math.floor(fitW), this._COL_MIN, this._COL_MAX);
    let rowH = clamp(Math.round(colW * this._ROW_RATIO), this._ROW_MIN, this._ROW_MAX);
    if (availH > 0) {
      const fitH = Math.floor((availH - labelTop - this._PAD_B) / nRows);
      rowH = clamp(Math.min(rowH, fitH), this._ROW_MIN, this._ROW_MAX);
    }
    const dotMaxR = clamp(Math.round(colW * 0.27), this._DOT_R_MIN, this._DOT_R_MAX);

    return {
      colW, rowH, geneFont, typeFont, axisFont, axisTitleH, axisTitleW,
      labelTop, labelLeft, dotMaxR,
      padR: this._PAD_R, padB: this._PAD_B,
      cssW: labelLeft + nCols * colW + this._PAD_R,
      cssH: labelTop + nRows * rowH + this._PAD_B,
      // Truncation budgets come from the SAME numbers the gutters were
      // reserved from, so the existing ellipsis logic only ever shortens a
      // name when the cap above actually bit.
      typeLabelMaxW: Math.max(0, labelLeft - axisTitleW - this._CELL_LABEL_PAD),
      geneLabelMaxW: Math.max(0, (labelTop - axisTitleH - this._GENE_LABEL_PAD) * Math.SQRT2),
    };
  },

  // Single entry point for "the plot needs laying out again", rAF-bundled so a
  // continuous resize drag redraws at most once per frame. It re-renders the
  // STORED selection only — it can never reach VIEWER.fetchGene.
  _schedulePlotLayout() {
    if (!this._panelEl || this._plotRaf != null) return;
    this._plotRaf = requestAnimationFrame(() => {
      this._plotRaf = null;
      if (!this._panelEl || !this._panelEl.isConnected) return;
      const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
      if (!ctx) return;
      // skipFetch: a size change must never trigger a gene request.
      this._renderDotPlot(this._panelEl, ctx, /*skipFetch=*/true);
    });
  },

  // The ONE ResizeObserver for this panel instance. Registered once and
  // re-pointed at the current plot wrapper; every size source (panel resize
  // via PANEL_INTERACTIONS, dock, undock, a rebuilt Types host, a window
  // change) reaches the redraw through it and through _schedulePlotLayout().
  _observePlotBox() {
    const panel = this._panelEl;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const wrap = panel.querySelector(".dp-canvas-wrap");
    if (!wrap) return;
    if (!this._plotRo) {
      this._plotRo = new ResizeObserver(() => {
        const box = this._measurePlotBox(this._panelEl);
        // Hidden or not laid out yet: nothing to measure, and re-laying out for
        // a 0-box would throw away the sizing the user had.
        if (!box || box.w === 0) return;
        const last = this._lastPlotBox;
        // Loop guard: resizing the canvas changes the wrapper's own box.
        if (last && last.w === box.w && last.h === box.h) return;
        this._lastPlotBox = box;
        this._schedulePlotLayout();
      });
    }
    this._plotRo.disconnect();
    this._lastPlotBox = null;
    this._plotRo.observe(wrap);
  },

  // Drops everything scheduled or observed for the current plot.
  _releasePlot() {
    if (this._plotRaf != null) { cancelAnimationFrame(this._plotRaf); this._plotRaf = null; }
    if (this._plotRo) this._plotRo.disconnect();
    this._lastPlotBox = null;
  },

  // ---- shared dock controller -------------------------------------------
  // Everything generic — docked/floating state, reparenting, the
  // .pv-panel-floating chrome class, [data-no-drag], dock/undock button
  // visibility, release/placement/z-order through PANEL_INTERACTIONS — belongs
  // to the controller. This module keeps only the gene selection, the fetch
  // aggregation and the canvas renderer.
  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: MARKER_DOTPLOT_DOCK_KEY,
      panel: panelEl,
      // The dock target is owned by the controller from here on: a rebuilt
      // Types tab is handed over with setDockHost(), never re-appended here.
      dockHost: hostEl,
      // floatHost omitted — the shared default (document.body) is the same
      // layer the .analysis-popup family, Alluvial and Colocalization use.
      undockButton: ".dp-undock",
      dockButton: ".dp-dock",
      hooks: {
        afterLocationChange: ({ floating }) => {
          // The controller has already applied .pv-panel-floating (or removed
          // it) before this hook runs, so the lane sync below sees the final
          // state either way.
          if (floating) {
            // Undocked: the panel now claims the shared right lane.
            this._syncRightLane();
          } else {
            // Docking returns the panel to Types content, where the
            // floating-only hidden state is meaningless. Clearing the inline
            // display too is what lets a panel hidden by a view exit come back
            // visibly when it is docked again. showFromTools() already syncs
            // the lane, so this branch must NOT sync a second time.
            this.showFromTools();
          }
          // A location change alters the usable box; re-layout through the
          // SAME scheduler every other size source uses. Never refetches.
          this._schedulePlotLayout();
        },
      },
    });
  },

  // Drag-out-to-undock, drop-to-dock and the inline placeholder all come from
  // the shared controller (enableDockGestures). This module implements no
  // pointer handling of its own; it only describes WHERE a drag may start and
  // what the placeholder says.
  //
  // The grabbable surface is the HEADER only — like Colocalization and unlike
  // Alluvial. The body is the search box, the chip strip, the norm radios and
  // the plot canvas; dragging the panel off the sidebar by any of those would
  // fight their own interaction. Because the listener lives on the header,
  // nothing in the body can start a gesture at all; the extra nonDragSelector
  // is defence in depth for controls that may later join the header row.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".dp-header"),
      floatingHandle: ".dp-header",
      nonDragSelector: ".dp-suggest, .dotplot-chips, .dotplot-legends",
      placeholder: {
        message: "Marker Dot Plot is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Marker Dot Plot here",
        ariaLabel: "Dock the Marker Dot Plot panel back into the Types tab's Markers sub-mode",
      },
    });
  },

  // Window controls. Wired ONCE per panel instance; a location change never
  // re-runs this. Each stops propagation so a click can never reach the
  // dot-plot controls or start a drag. Their VISIBILITY is the controller's
  // job.
  _wireDockButtons(panelEl) {
    const un = panelEl.querySelector(".dp-undock");
    const dk = panelEl.querySelector(".dp-dock");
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
  // VIEWER.RIGHT_LANE_PANELS). That reservation is re-evaluated by VIEWER's
  // own _syncRightLane(), which is normally driven by a MutationObserver
  // attached at startup — and this panel does not exist yet at that point, so
  // nothing would ever trigger it for us. This module calls the EXISTING
  // function at its own state boundaries instead: no second lane
  // implementation, no camera, resize, refit or positioning logic. The
  // following resize is picked up by the viewer's existing ResizeObserver
  // alone.
  //
  // Always call this AFTER the class/style/DOM change, so _anyRightPanelVisible()
  // sees the final state rather than the one we are leaving.
  _syncRightLane() {
    if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
  },

  // ---- view-scope visibility ---------------------------------------------
  // Called from PANEL_REGISTRY.deactivateScope("viewer") when the user leaves
  // the Spatial Workspace. HIDE, never destroy: the element, its listeners,
  // the drawn plot, the curated gene list, the normalization mode and the
  // explicit floating position/size all survive, so reopening costs nothing.
  //
  // Docked is a no-op by design — the .view cascade already hides the whole
  // Types tab, and the registry selector is state-qualified so its
  // belt-and-braces display:none can only ever reach a floating panel.
  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    // Hidden panels must not keep the lane reserved.
    this._syncRightLane();
    return true;
  },

  // The counterpart, used by the Tools launcher and by docking. Idempotent.
  showFromTools() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
    // A panel that becomes visible again while floating re-claims the lane;
    // one that was just docked releases it. Both are the same call.
    this._syncRightLane();
  },

  // Disposes this module's controller, if any. Only ever touches the
  // controller it owns; the registry entry is removed by the controller itself
  // and only while that slot still belongs to it.
  _disposeDockController() {
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
  },

  // On the first Markers activation for a dataset, initialize the same Top
  // markers preset used by the Tools launcher. Later activations preserve the
  // user's curated list — including an intentional Clear — and only redraw.
  onShow(ctx) {
    if (!this._panelEl) return;
    if (!this._initialPresetHandled) {
      this._initialPresetHandled = true;
      if (!this._genes.length) {
        this._dotAddTopMarkers(this._panelEl, ctx).catch((err) =>
          console.error("Marker Dot Plot preset failed:", err));
        return;
      }
    }
    this._renderDotPlot(this._panelEl, ctx);
  },

  // A cell-type rename changes the row labels AND the left gutter, so the
  // cached canvas geometry must be invalidated even while this sub-mode is
  // hidden. Never refetches.
  onCellTypesRenamed(ctx) {
    if (this._panelEl) this._renderDotPlot(this._panelEl, ctx, /*skipFetch=*/true);
  },

  // Invalidates any in-flight gene fetch and drops this generation's state.
  // The host itself belongs to tabs.js and is left alone.
  destroy() {
    // Controller first: it releases the panel from the shared manager's clamp
    // list and drops its registry slot while the element still exists.
    this._disposeDockController();
    this._releasePlot();
    this._dotInflight++;                      // late fetches can no longer render
    if (this._panelEl) this._panelEl.remove();
    this._panelEl = null;
    this._host = null;
    this._datasetName = null;
    // The floating instance is gone; release the lane unless another
    // right-lane panel is still visible.
    this._syncRightLane();
    this._genes = [];
    this._perGene = new Map();
    this._aggKey = null;
    this._diagMemo = null;
    this._ctx = null;
    this._groupKey = "cell_types";
    this._nicheKey = null;
    this._cellTypeKey = null;
    this._dotNorm = "zscore";
    this._view = "dot";
    this._radarState = null;
    this._radarGeneKey = null;
    this._initialPresetHandled = false;
    this._hiddenForViewExit = false;
  },

  // Dataset-switch hook, same convention as the other analysis modules.
  resetForDatasetSwitch() { this.destroy(); },

  // Atlas recomposition (ATLAS.recompose): the same dataset, other cells. The
  // gene list, the grouping, the colour normalisation and the View stay; the
  // aggregates, which are sums over the previous cells, go, and the controls
  // act on the new view. A plot on screen fetches its genes again; one that is
  // not is cleared and draws afresh when it is next shown.
  onCompositionChanged() {
    this._dotInflight++;                      // a fetch for the old cells never lands
    this._perGene = new Map();
    this._aggKey = null;
    this._diagMemo = null;
    const panel = this._panelEl;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    if (!panel || !ctx) return;
    this._ctx = ctx;
    this._syncGroupControls(panel, ctx);
    this._renderChips(panel, ctx);
    const onScreen = this.isFloatingVisible() || (panel.isConnected && panel.offsetParent !== null);
    if (onScreen && this._genes.length) {
      this._renderDotPlot(panel, ctx).catch((err) => console.error("Marker Dot Plot:", err));
      return;
    }
    for (const sel of [".dp-canvas-wrap", ".dp-plot-heading", ".dp-legends"]) {
      const el = panel.querySelector(sel);
      if (el) el.style.display = "none";
    }
  },

  // The cells the aggregates are sums over: an atlas's composition (its
  // sections and how many cells of each the browser holds); "" for any other
  // dataset, whose cells do not change while it is open.
  _cellsKey(ctx) {
    const m = ctx && ctx.meta;
    if (!m || !m.atlas) return "";
    return (m.sections || []).map(s => `${s.section_id}:${s.n_cells}`).join("|");
  },

  // "50% sample" when the means and counts come from fewer than every cell of
  // the shown sections (an atlas below Full Detail), else "".
  _sampleText() {
    return typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
  },

  // The radar note's first sentence: the cells its values are of.
  _cellsSentence() {
    if (typeof ATLAS === "undefined" || !ATLAS.active || typeof ATLAS.scopeText !== "function") return "Whole dataset.";
    const sample = this._sampleText();
    return sample ? `The loaded cells of ${ATLAS.scopeText()}, a ${sample}.` : `Every cell of ${ATLAS.scopeText()}.`;
  },

  // -----------------------------------------------------------------------
  // Wire up the static DOM bits of the dot plot (search, suggest, chips,
  // preset / clear / norm). The actual matrix render is driven by
  // _renderDotPlot, which is also called whenever the gene list changes.
  // -----------------------------------------------------------------------
  _wireDotPlot(panel, ctx) {
    // Every handler below reads the CURRENT view (this._ctx), never the one
    // this ran with: an atlas recomposition replaces the cells under them.
    const live = () => this._ctx || ctx;
    const view = panel.querySelector(".dp-view");
    if (view) view.onchange = () => {
      this._view = view.value;
      this._renderDotPlot(panel, live());
    };
    // Group by: Cell Types at the level last chosen (the finest until then), or
    // Niches at the resolution last chosen (the first one until then).
    // Resolution picks among the niche descriptors by key, Level among the
    // cell-type ones (a hierarchy's coarser levels and the finest).
    const groupSel = panel.querySelector(".dp-group");
    const resSel = panel.querySelector(".dp-res");
    const levelSel = panel.querySelector(".dp-level");
    if (groupSel) groupSel.onchange = () => {
      const c = live();
      if (groupSel.value === "niches") {
        const niches = this._groupings(c).filter(d => d.family === "niches");
        const pick = niches.find(d => d.key === this._nicheKey) || niches[0];
        if (pick) this._setGrouping(pick.key, panel, c);
        else this._syncGroupControls(panel, c);
      } else {
        const types = this._groupings(c).filter(d => d.family === "cell_types");
        const pick = types.find(d => d.key === this._cellTypeKey);
        this._setGrouping(pick ? pick.key : "cell_types", panel, c);
      }
    };
    if (resSel) resSel.onchange = () => this._setGrouping(resSel.value, panel, live());
    if (levelSel) levelSel.onchange = () => this._setGrouping(levelSel.value, panel, live());
    this._syncGroupControls(panel, ctx);
    const search   = panel.querySelector(".dp-search");
    const suggest  = panel.querySelector(".dp-suggest");
    const presetBtn = panel.querySelector(".dp-preset");
    const clearBtn  = panel.querySelector(".dp-clear");
    const normRadios = panel.querySelectorAll('input[name="dp-norm"]');
    const self = this;

    let activeIdx = -1;
    let currentMatches = [];

    const renderSuggest = (q) => {
      const idx = live().geneIndex;
      if (!idx || !q) { suggest.classList.remove("visible"); return; }
      const lc = q.toLowerCase();
      const matches = [];
      const genes = idx.genes, nnz = idx.nnz;
      for (let i = 0; i < genes.length; i++) {
        if (genes[i].toLowerCase().includes(lc)) {
          matches.push({ name: genes[i], i, nnz: nnz[i] });
          if (matches.length >= 60) break;
        }
      }
      matches.sort((a, b) => b.nnz - a.nnz);
      currentMatches = matches.slice(0, 12);
      activeIdx = currentMatches.length > 0 ? 0 : -1;
      if (!currentMatches.length) { suggest.classList.remove("visible"); return; }
      // Sections of different gene panels: a partly measured gene says so.
      const differ = VIEWER.genePanelsDiffer();
      suggest.innerHTML = currentMatches.map((m, i) => {
        const taken = this._genes.includes(m.name);
        const cov = differ ? VIEWER.geneCoverage(m.i) : null;
        const part = cov && cov.measured < cov.total ? ` · measured in ${cov.measured} of ${cov.total} sections` : "";
        return `<li class="${taken ? 'disabled' : ''} ${i === activeIdx ? 'active' : ''}" data-name="${m.name}">
          <span>${m.name}</span><span class="axis-suggest-nnz">${fmtCells(m.nnz)}${part}${taken ? ' · added' : ''}</span></li>`;
      }).join("");
      suggest.classList.add("visible");
    };

    search.addEventListener("input", (e) => renderSuggest(e.target.value.trim()));
    search.addEventListener("focus", (e) => { if (e.target.value.trim()) renderSuggest(e.target.value.trim()); });
    search.addEventListener("blur", () => setTimeout(() => suggest.classList.remove("visible"), 150));
    search.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        activeIdx = Math.min(currentMatches.length - 1, activeIdx + 1);
        renderSuggest(search.value.trim());
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        activeIdx = Math.max(0, activeIdx - 1);
        renderSuggest(search.value.trim());
      } else if (e.key === "Enter") {
        e.preventDefault();
        const pick = currentMatches[activeIdx];
        if (pick && !this._genes.includes(pick.name)) {
          self._dotAddGenes([pick.name], panel, live());
          search.value = "";
          suggest.classList.remove("visible");
        }
      } else if (e.key === "Escape") {
        suggest.classList.remove("visible");
      }
    });
    suggest.addEventListener("mousedown", (e) => {
      const li = e.target.closest("li");
      if (!li || li.classList.contains("disabled")) return;
      e.preventDefault();
      self._dotAddGenes([li.dataset.name], panel, live());
      search.value = "";
      suggest.classList.remove("visible");
    });

    presetBtn.addEventListener("click", () => self._dotAddTopMarkers(panel, live()));

    clearBtn.addEventListener("click", () => {
      this._genes = [];
      self._renderChips(panel, live());
      self._renderDotPlot(panel, live());
    });

    normRadios.forEach(r => r.addEventListener("change", () => {
      self._dotNorm = r.value;
      // Re-render — matrix is already cached, only the color mapping changes.
      self._renderDotPlot(panel, live(), /*skipFetch=*/true);
    }));

    // Initial paint of any persisted state (gene list survives mode switches)
    this._renderChips(panel, ctx);
  },

  // The ONE implementation behind both the visible "Top markers" control
  // and the Tools-tab launcher. The ranking remains exactly the established
  // global non-zero-count preset; the launcher does not invent a second
  // marker definition or selection path.
  async _dotAddTopMarkers(panel, ctx) {
    const idx = ctx.geneIndex;
    if (!idx) return;
    const order = idx.genes
      .map((g, i) => ({ g, n: idx.nnz[i] }))
      .sort((a, b) => b.n - a.n);
    const have = new Set(this._genes);
    const room = DOT_MAX_GENES - this._genes.length;
    const add = [];
    for (const o of order) {
      if (add.length >= Math.min(DOT_PRESET_N, room)) break;
      if (!have.has(o.g)) add.push(o.g);
    }
    if (add.length) await this._dotAddGenes(add, panel, ctx);
  },

  // Navigate from Tools into the existing Types -> Markers section. Preserve
  // a curated list when one exists; only an empty list invokes the canonical
  // Top markers preset, producing the same plot as its visible button.
  // Tools-tab launcher. The Types tab itself is activated by the caller in
  // tabs.js; the Cells/Markers switch still lives there too, so this only
  // flips into the Markers sub-mode, seeds the preset once when nothing has
  // been selected yet, then scrolls and focuses. `_panelEl` is the single way
  // in — no parallel DOM lookup that could resolve a stale element.
  async openFromTools(ctx) {
    const panelEl = this._panelEl;
    if (!panelEl || !panelEl.isConnected) return false;
    if (this.isFloating()) {
      // Already open as a floating panel: never duplicate it and never start a
      // second gene fetch. Reveal it if a view exit hid it, raise it, focus it.
      this.showFromTools();
      if (this._dockCtl) this._dockCtl.bringToFront();
      requestAnimationFrame(() => {
        const target = panelEl.querySelector(".dp-search") || panelEl;
        target.focus({ preventScroll: true });
      });
      return true;
    }
    // Docked: flip the Types tab into its Markers sub-mode first, so the
    // module's own controls are the live ones, then UNDOCK through the shared
    // controller — it reparents the SAME instance into the common floating
    // layer, applies the shared default placement exactly once and raises it.
    const typesPanel = panelEl.closest(".tab-panel") || document.getElementById("tab-panel-types");
    const markersBtn = typesPanel && typesPanel.querySelector(".mode-markers");
    if (markersBtn) markersBtn.click();
    this.undock();
    // Only now, and only when nothing has been selected yet, seed the preset
    // once. An existing selection is never refetched.
    if (!this._genes.length) await this._dotAddTopMarkers(panelEl, ctx);
    this._schedulePlotLayout();
    requestAnimationFrame(() => {
      const target = panelEl.querySelector(".dp-search") || panelEl;
      target.focus({ preventScroll: true });
    });
    return true;
  },

  // -----------------------------------------------------------------------
  // Append one or more genes to the curated list, fetching any that aren't
  // yet in the per-gene cache via Promise.all (batched at DOT_BATCH).
  // -----------------------------------------------------------------------
  async _dotAddGenes(names, panel, ctx) {
    const slots = DOT_MAX_GENES - this._genes.length;
    const fresh = [];
    for (const n of names) {
      if (fresh.length >= slots) break;
      if (!this._genes.includes(n)) {
        this._genes.push(n);
        fresh.push(n);
      }
    }
    if (!fresh.length) return;
    this._renderChips(panel, ctx);
    await this._renderDotPlot(panel, ctx);
  },

  // ---- grouping -----------------------------------------------------------
  // The groupings this plot can aggregate by: the shared categorical
  // descriptors of tabs.js (getCategoricalDescriptors — the SAME discovery the
  // Niches tab, the Section Series and the Alluvial plot read), restricted to
  // the Cell Types family and the Niches family (one descriptor per niche
  // resolution, in the order that function lists them). A descriptor is
  // usable when its per-cell field is loaded and it has levels. Never a
  // parallel definition of what a niche field is.
  _groupings(ctx) {
    if (typeof getCategoricalDescriptors !== "function" || !ctx || !ctx.meta) return [];
    const all = (getCategoricalDescriptors(ctx.meta, ctx.fields || {}) || [])
      .filter(d => (d.family === "cell_types" || d.family === "niches")
        && d.levels && d.levels.length && ctx.fields && ctx.fields[d.field]);
    // The niche resolutions in the Niches tab's own order (a hierarchy's levels
    // first, coarse -> fine): tabs.js orderNicheCats, the same function it uses.
    const niches = all.filter(d => d.family === "niches");
    if (niches.length > 1 && typeof orderNicheCats === "function") {
      const order = orderNicheCats(ctx.meta, niches.map(d => ({ name: d.field }))).list.map(c => c.name);
      niches.sort((a, b) => order.indexOf(a.field) - order.indexOf(b.field));
    }
    return [...all.filter(d => d.family !== "niches"), ...niches];
  },

  // The active grouping's descriptor, resolved from its KEY on every call (a
  // key the dataset no longer offers falls back to the first grouping, which
  // is Cell Types whenever the panel is mounted at all). null only when the
  // dataset has no grouping.
  _descriptor(ctx) {
    const all = this._groupings(ctx);
    const d = all.find(x => x.key === this._groupKey) || all[0] || null;
    if (d && d.key !== this._groupKey) this._groupKey = d.key;
    return d;
  },

  // The word for one level of a grouping, for tooltips and notes.
  _groupNoun(desc) {
    if (!desc) return "group";
    return desc.family === "cell_types" ? "cell type" : desc.family === "niches" ? "niche" : "group";
  },

  // The per-gene aggregate cache of ONE grouping. Keyed by descriptor key, so
  // a cell-type aggregate is never read as a niche value or the other way
  // round; dropped as a whole on a dataset switch (destroy).
  _aggCache(groupKey) {
    let m = this._perGene.get(groupKey);
    if (!m) { m = new Map(); this._perGene.set(groupKey, m); }
    return m;
  },

  // Switch grouping. Only the aggregates recompute: the gene list, the COLOR
  // normalisation and the View survive; the radar keeps its measure, layout
  // and spokes but re-picks its profiles, since profile ids are levels of the
  // new grouping.
  _setGrouping(key, panel, ctx) {
    if (key === this._groupKey) { this._syncGroupControls(panel, ctx); return Promise.resolve(); }
    this._groupKey = key;
    if (String(key).startsWith("niches:")) this._nicheKey = key;
    if (String(key).startsWith("cell_types")) this._cellTypeKey = key;
    if (this._radarState) this._radarState.selected = null;
    this._syncGroupControls(panel, ctx);
    return this._renderDotPlot(panel, ctx);
  },

  // The Group by / Resolution controls follow the dataset. Niches is offered
  // (and the Group by control shown at all) only when a usable niche field
  // exists; Resolution lists the niche fields with the labels the Niches tab's
  // own picker uses (descriptor.buttonLabel = humanizeObsLabel(source_obs ||
  // name), title technicalObsLabel) and appears only while grouping by niches
  // AND more than one resolution exists.
  _syncGroupControls(panel, ctx) {
    const groupLbl = panel.querySelector(".dp-group-lbl");
    const groupSel = panel.querySelector(".dp-group");
    const resLbl = panel.querySelector(".dp-res-lbl");
    const resSel = panel.querySelector(".dp-res");
    if (!groupSel || !resSel) return;
    const niches = this._groupings(ctx).filter(d => d.family === "niches");
    const desc = this._descriptor(ctx);
    const byNiche = !!(desc && desc.family === "niches");
    const wantOpts = ["cell_types"].concat(niches.length ? ["niches"] : []);
    if ([...groupSel.options].map(o => o.value).join() !== wantOpts.join()) {
      groupSel.innerHTML = wantOpts.map(v =>
        `<option value="${v}">${v === "niches" ? "Niches" : "Cell Types"}</option>`).join("");
    }
    groupSel.value = byNiche ? "niches" : "cell_types";
    if (groupLbl) groupLbl.hidden = !niches.length;
    if ([...resSel.options].map(o => o.value).join() !== niches.map(d => d.key).join()) {
      resSel.innerHTML = "";
      for (const d of niches) {
        const o = document.createElement("option");
        o.value = d.key;
        o.textContent = d.buttonLabel;
        o.title = typeof technicalObsLabel === "function" ? technicalObsLabel(d.sourceObs || d.field) : "";
        resSel.appendChild(o);
      }
    }
    if (byNiche) resSel.value = desc.key;
    if (resLbl) resLbl.hidden = !(byNiche && niches.length > 1);
    // Level: a cell-type hierarchy's levels coarse -> fine, the finest last,
    // named as the Types tab's Color by names them; shown while grouping by
    // cell types when there is more than one.
    const levelLbl = panel.querySelector(".dp-level-lbl");
    const levelSel = panel.querySelector(".dp-level");
    if (levelSel) {
      const types = this._groupings(ctx).filter(d => d.family === "cell_types");
      const ordered = [...types.filter(d => d.level != null).sort((a, b) => a.level - b.level),
                       ...types.filter(d => d.level == null)];
      if ([...levelSel.options].map(o => o.value).join() !== ordered.map(d => d.key).join()) {
        levelSel.innerHTML = "";
        for (const d of ordered) {
          const o = document.createElement("option");
          o.value = d.key;
          o.textContent = d.levelLabel || d.buttonLabel;
          o.title = typeof technicalObsLabel === "function" ? technicalObsLabel(d.sourceObs || d.field) : "";
          levelSel.appendChild(o);
        }
      }
      const byType = !!(desc && desc.family === "cell_types");
      if (byType) levelSel.value = desc.key;
      if (levelLbl) levelLbl.hidden = !(byType && ordered.length > 1);
    }
  },

  // Flash the given levels of the active grouping on the viewer canvas. Cell
  // types use their own flash (flashCellType); any other grouping goes
  // through the generic flashCategory with its descriptor (field, levels,
  // colours) — the one helper flashCellType itself delegates to.
  _flashGroup(ctx, desc, levelIdxList, ms = 1400) {
    if (!desc) return;
    if (desc.family === "cell_types" && desc.level == null && typeof flashCellType === "function") flashCellType(ctx, levelIdxList, ms);
    else if (typeof flashCategory === "function") flashCategory(ctx, desc, levelIdxList, ms);
  },

  // -----------------------------------------------------------------------
  // Per-gene aggregate over the levels of ONE grouping (`desc`, default the
  // active one): how many cells of each level express this gene, and the sum
  // of their log1p(CP10K) per level (EXPRESSION_NORM: the stored value made
  // linear, times the cell's CP10K scale, logged once). Cached per (grouping,
  // gene) in this._perGene so it survives gene-list edits and grouping
  // switches within a dataset. Rejects when the dataset has no log1p(CP10K)
  // (scaled values): _renderDotPlot asks for the normalisation first and says
  // why.
  // -----------------------------------------------------------------------
  async _ensurePerGene(gene, ctx, desc) {
    desc = desc || this._descriptor(ctx);
    if (!desc) return null;
    const cache = this._aggCache(desc.key);
    if (cache.has(gene)) return cache.get(gene);
    const [vec, norm] = await Promise.all([VIEWER.fetchGene(gene), EXPRESSION_NORM.getScale(ctx)]);
    if (!vec) {
      // Keep a null sentinel so we don't retry on every render; the matrix
      // will simply leave this column empty.
      cache.set(gene, null);
      return null;
    }
    const agg = this._aggregateGene(vec, norm, ctx, desc);
    cache.set(gene, agg);
    return agg;
  },

  // The ONE aggregation, parameterised by the grouping descriptor: both the
  // dot plot and the radar read what it returns. Cells with the missing
  // annotation value (desc.missingValue, or a code past the levels) belong to
  // no level; cells whose section did not measure the gene count neither as
  // zero nor in the denominator.
  _aggregateGene(vec, norm, ctx, desc) {
    const nGroups = (desc.levels || []).length;
    const arr = ctx.fields[desc.field];
    const missing = desc.missingValue ?? 255;
    const exprCells = new Uint32Array(nGroups);
    const sumLog = new Float64Array(nGroups);
    const indices = vec.indices, values = vec.values, scale = norm.scale;
    // A value stored in log is made linear first (VIEWER._tagGeneVector), so
    // nothing is logged twice; a value that is not a finite positive number
    // (f32 stores keep NaN) neither expresses nor adds.
    const linearOf = vec.linearOf;
    for (let k = 0; k < indices.length; k++) {
      const v = linearOf ? linearOf(values[k]) : values[k];
      if (!(v > 0) || v === Infinity) continue;
      const t = arr[indices[k]];
      if (t !== missing && t < nGroups) {
        exprCells[t]++;
        sumLog[t] += Math.log1p(v * scale[indices[k]]);
      }
    }
    // Sections of different gene panels: per level, the cells whose section
    // MEASURED this gene — the denominator of its mean and % expressing
    // (_drawDotPlot). null when every cell of the view measured it.
    let measured = null;
    const nm = VIEWER.geneUnmeasuredTest(vec);
    if (nm && arr) {
      measured = new Uint32Array(nGroups);
      for (let i = 0; i < arr.length; i++) {
        const t = arr[i];
        if (t !== missing && t < nGroups && !nm(i)) measured[t]++;
      }
    }
    return { exprCells, sumLog, measured };
  },

  // -----------------------------------------------------------------------
  // Re-render the chip strip. Pure DOM; no async, no fetches.
  // -----------------------------------------------------------------------
  _renderChips(panel, ctx) {
    const host = panel.querySelector(".dp-chips");
    const genes = this._genes;
    if (!genes.length) { host.innerHTML = ""; return; }
    const self = this;
    host.innerHTML = genes.map(g =>
      `<span class="dotplot-chip" data-gene="${g}">${g}<button class="dotplot-chip-x" title="Remove">&times;</button></span>`
    ).join("");
    host.querySelectorAll(".dotplot-chip-x").forEach(btn => {
      btn.onclick = (e) => {
        const chip = e.target.closest(".dotplot-chip");
        const g = chip && chip.dataset.gene;
        if (!g) return;
        const i = this._genes.indexOf(g);
        if (i >= 0) this._genes.splice(i, 1);
        const now = this._ctx || ctx;
        self._renderChips(panel, now);
        // No fetch needed — the cached per-gene aggregate stays in place
        // in case the user re-adds it later.
        self._renderDotPlot(panel, now, /*skipFetch=*/true);
      };
    });
  },

  // -----------------------------------------------------------------------
  // Compute (or reuse) the matrix and redraw. With skipFetch=true the
  // function only renders from cache (used on chip remove + norm change).
  // -----------------------------------------------------------------------
  async _renderDotPlot(panel, ctx, skipFetch = false) {
    const wrap     = panel.querySelector(".dp-canvas-wrap");
    const heading  = panel.querySelector(".dp-plot-heading");
    const empty    = panel.querySelector(".dp-empty");
    const legends  = panel.querySelector(".dp-legends");
    const progress = panel.querySelector(".dp-progress");
    const genes    = this._genes.slice();

    if (!genes.length) {
      wrap.style.display = "none";
      heading.style.display = "none";
      legends.style.display = "none";
      progress.innerHTML = "";
      empty.style.display = "";
      empty.innerHTML = "No genes selected. Type a gene name above or click <b>Top markers</b>.";
      return;
    }
    empty.style.display = "none";

    if (!ctx.geneIndex || !ctx.geneIndex.genes.length) {
      progress.innerHTML = "";
      wrap.style.display = "none";
      legends.style.display = "none";
      empty.style.display = "";
      empty.textContent = "No gene index available for this dataset.";
      return;
    }

    // The grouping the rows/profiles are, resolved once per render and handed
    // down, so a switch mid-flight (which bumps _dotInflight) can never mix two.
    const desc = this._descriptor(ctx);
    this._syncGroupControls(panel, ctx);
    if (!desc) {
      progress.innerHTML = "";
      wrap.style.display = "none";
      heading.style.display = "none";
      legends.style.display = "none";
      empty.style.display = "";
      empty.textContent = "No cell-type or niche annotation to group by.";
      return;
    }

    // Aggregates belong to the cells they were summed over: other cells (an
    // atlas showing other sections, or another sample of them) start afresh,
    // and fetch even where the caller only meant to redraw.
    const cellsKey = this._cellsKey(ctx);
    if (this._aggKey !== cellsKey) {
      this._aggKey = cellsKey;
      this._perGene = new Map();
      this._diagMemo = null;
      skipFetch = false;
    }

    // Fetch any genes that aren't cached for THIS grouping yet, in parallel
    // batches — after the dataset's normalisation, which a matrix of scaled
    // values does not have.
    const cache = this._aggCache(desc.key);
    const missing = genes.filter(g => !cache.has(g));
    const myInflight = ++this._dotInflight;
    if (!skipFetch && missing.length) {
      try {
        await EXPRESSION_NORM.getScale(ctx);
      } catch (err) {
        if (myInflight !== this._dotInflight) return;
        progress.innerHTML = "";
        wrap.style.display = "none";
        heading.style.display = "none";
        legends.style.display = "none";
        empty.style.display = "";
        empty.textContent = err && err.code === "scaled_values"
          ? `The dot plot shows mean log1p(CP10K) expression. ${err.message}`
          : `Could not load the normalisation the dot plot needs: ${err.message}`;
        return;
      }
      if (myInflight !== this._dotInflight) return;
      progress.innerHTML = `<span class="dotplot-progress-text">Fetching ${missing.length} gene${missing.length > 1 ? "s" : ""}…</span>`;
      for (let i = 0; i < missing.length; i += DOT_BATCH) {
        const batch = missing.slice(i, i + DOT_BATCH);
        await Promise.all(batch.map(g => this._ensurePerGene(g, ctx, desc)));
        if (myInflight !== this._dotInflight) return; // user changed selection mid-flight
      }
    }
    progress.innerHTML = "";

    if (myInflight !== this._dotInflight) return;

    this._drawDotPlot(panel, ctx, genes, desc);
    heading.style.display = "";
    wrap.style.display = "";
    legends.style.display = "";
    this._renderLegends(panel);
  },

  // -----------------------------------------------------------------------
  // Build mean / pct / color matrices from the per-gene aggregates of the
  // grouping `desc` and paint the canvas. Rows = the grouping's levels with
  // count>0, columns = the user-curated genes; the dot plot draws them in
  // diagonal order (dotPlotDiagonalOrder), the radar in count order (rows,
  // largest first) and the gene list's own order (axes).
  // -----------------------------------------------------------------------
  _drawDotPlot(panel, ctx, genes, desc) {
    const canvas = panel.querySelector(".dp-canvas");
    const tooltip = panel.querySelector(".dp-tooltip");
    if (!canvas) return;
    desc = desc || this._descriptor(ctx);
    if (!desc) return;
    const types = desc.levels || [];
    const ctArr = ctx.fields[desc.field];
    const nTypes = types.length;
    const noun = this._groupNoun(desc);
    const cache = this._aggCache(desc.key);

    // What the rows are, in words: the subtitle, the not-measured note. The
    // means and counts are of the cells the browser holds, so below Full
    // Detail the subtitle says they are a sample.
    const sample = this._sampleText();
    const subtitle = panel.querySelector(".dp-plot-subtitle");
    if (subtitle) {
      subtitle.textContent = (desc.family === "niches" && /\(/.test(String(desc.fieldLabel))
        ? `Gene expression by niche (${desc.buttonLabel})`
        : desc.family === "cell_types" && desc.level != null
          ? `Gene expression by cell type (${desc.levelLabel})` : `Gene expression by ${noun}`)
        + (sample ? ` · ${sample}` : "");
    }
    const nmCov = panel.querySelector(".dp-not-measured .nm-cov");
    if (nmCov) nmCov.textContent = `no cell of that ${noun} is in a section that measured the gene`;

    // Level histogram (count cells per level)
    const ctMissing = desc.missingValue ?? 255;
    const typeHist = new Uint32Array(nTypes);
    if (ctArr) for (let i = 0; i < ctArr.length; i++) {
      const v = ctArr[i]; if (v !== ctMissing && v < nTypes) typeHist[v]++;
    }
    let used = [];
    for (let t = 0; t < nTypes; t++) if (typeHist[t] > 0) used.push(t);
    used.sort((a, b) => typeHist[b] - typeHist[a]);

    const nRows = used.length;
    const nCols = genes.length;
    let mean = new Float32Array(nRows * nCols);
    let pct  = new Float32Array(nRows * nCols);

    // A (type, gene) pair whose cells' sections never measured the gene has
    // no mean and no % — NaN, drawn as a hollow "not measured" ring below —
    // and a partly measured one is averaged over its measured cells only.
    let anyNotMeasured = false;
    for (let c = 0; c < nCols; c++) {
      const pg = cache.get(genes[c]);
      if (!pg) continue;
      for (let r = 0; r < nRows; r++) {
        const t = used[r];
        const tn = pg.measured ? pg.measured[t] : typeHist[t];
        if (typeHist[t] === 0) continue;
        if (tn === 0) {
          mean[r * nCols + c] = NaN; pct[r * nCols + c] = NaN;
          anyNotMeasured = true;
          continue;
        }
        mean[r * nCols + c] = pg.sumLog[t] / tn;
        pct [r * nCols + c] = pg.exprCells[t] / tn * 100;
      }
    }
    const nmNote = panel.querySelector(".dp-not-measured");
    if (nmNote) nmNote.hidden = !anyNotMeasured;
    // What the plot draws, kept for the export; and the "+" (EXPORT_ADD.plot):
    // gene × cell type as a table, the dots as a picture, the genes and the
    // colour scale as what Open puts back.
    this._dotStats = { genes: genes.slice(), types: used.map(t => types[t]), mean, pct, nCols };
    if (typeof EXPORT_ADD !== "undefined") {
      const normOf = () => (panel.querySelector('input[name="dp-norm"]:checked') || {}).value || "zscore";
      EXPORT_ADD.plot(panel, {
        id: "types.dotplot", tab: "types", label: "this dot plot",
        key: () => (this._dotStats && this._dotStats.genes.length) ? `dotplot:${this._dotStats.genes.join(",")}:${normOf()}:${this._view}` : null,
        title: () => `Marker dot plot · ${this._dotStats.genes.length} gene${this._dotStats.genes.length === 1 ? "" : "s"}`,
        data: () => {
          const d = this._dotStats, rows = [];
          d.types.forEach((ty, r) => d.genes.forEach((g, c) => rows.push([g, ty, d.mean[r * d.nCols + c], d.pct[r * d.nCols + c]])));
          return { tables: [{ name: "marker_dotplot", columns: ["gene", "cell_type", "mean_expression", "percent_expressing"], rows }] };
        },
        picture: () => this._view === "radar" ? (panel.querySelector(".dp-radar svg") || canvas) : canvas,
        params: () => ({ genes: this._dotStats.genes.slice(), colour: normOf(), view: this._view }),
        state: () => ({ genes: this._dotStats.genes.slice(), norm: normOf(), view: this._view }),
        // The parameter window embeds this very panel (gene chips, search,
        // the "+"/norm radios, the canvas) instead of rebuilding a generic
        // form — see exportParams.js's embedDockablePanel.
        dockKey: MARKER_DOTPLOT_DOCK_KEY,
        restore: async (st) => {
          const ctx = (typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") ? VIEWER._ctx() : null;
          if (!ctx) return;
          for (const g of (st.genes || [])) await this._ensurePerGene(g, ctx);
          this._genes = (st.genes || []).slice();
          const radio = st.norm && panel.querySelector(`input[name="dp-norm"][value="${st.norm}"]`);
          if (radio && !radio.checked) { radio.checked = true; radio.dispatchEvent(new Event("change", { bubbles: true })); }
          const view = panel.querySelector(".dp-view");
          if (view && st.view && view.value !== st.view) { view.value = st.view; view.dispatchEvent(new Event("change", { bubbles: true })); }
          this._renderChips(panel, ctx);
          this._drawDotPlot(panel, ctx, this._genes);
          if (panel.scrollIntoView) panel.scrollIntoView({ block: "start" });
        },
      });
    }

    const radarHost = panel.querySelector(".dp-radar");
    if (radarHost) {
      panel.classList.toggle("pv-radial-mode", this._view === "radar");
      radarHost.hidden = this._view !== "radar";
      canvas.hidden = this._view === "radar";
      const normControl = panel.querySelector(".dp-norm-row");
      if (normControl) normControl.hidden = this._view === "radar";
      const title = panel.querySelector(".dp-plot-title");
      if (title) title.textContent = this._view === "radar" ? "Marker Profiles" : "Marker Dot Plot";
      if (this._view === "radar") {
        if (tooltip) tooltip.style.display = "none";
        const key = genes.join("\0");
        if (key !== this._radarGeneKey) {
          this._radarGeneKey = key;
          if (this._radarState) this._radarState.axes = genes.slice(0, 8);
        }
        const peaks = genes.map((_, c) => Math.max(0, ...used.map((t, r) => mean[r * nCols + c])
          .filter(Number.isFinite)));
        this._radarState = RADIAL.profiles(radarHost, {
          metrics: [["pct", "Cells expressing (%)"], ["relative", "Relative mean expression"]],
          rows: used.map((t, r) => ({ id: t, label: types[t], r })),
          axes: genes.map((g, c) => ({ id: g, label: g, c })),
          build: (rows, axes, metric) => ({
            axes: axes.map(a => a.label), domain: [0, metric === "pct" ? 100 : 1],
            units: metric === "pct" ? "% expressing" : "relative mean",
            profiles: rows.map(row => ({ label: row.label, id: row.id,
              color: RADIAL.color((desc.colors || {})[row.label], row.id),
              values: axes.map(a => !cache.get(a.id) || !Number.isFinite(pct[row.r * nCols + a.c]) ? null
                : metric === "pct"
                ? pct[row.r * nCols + a.c] : peaks[a.c] > 0 ? mean[row.r * nCols + a.c] / peaks[a.c] : 0) })),
            note: `${this._cellsSentence()} All labelled cells in each ${noun} are the denominator. ` +
              (metric === "pct" ? "Expression > 0 counts as expressing. "
                : `Mean log1p(CP10K) divided by the largest ${noun} mean for each gene, across all ${noun}s. `) +
              (anyNotMeasured || this._genes.some(g => cache.get(g)?.measured)
                ? `A gene some sections did not measure uses the cells that measured it; a ${noun} none of whose cells did is a gap. ` : "") +
              `Shared scales across profiles; missing measurements are gaps. Click a profile point to highlight its ${noun}.`
          }),
          onProfile: p => this._flashGroup(ctx, desc, [p.id], 1400)
        }, this._radarState || {});
        return;
      }
    }
    const nCellsNote = sample ? ` (${sample})` : "";

    // The dot plot's rows and genes in diagonal order. It depends on the
    // values only, so a change of colour normalisation keeps the order, and
    // a redraw at a new size reuses it.
    {
      let h = 0;
      for (let i = 0; i < mean.length; i++) {
        h = (Math.imul(h, 31) + (mean[i] === mean[i] ? Math.round(mean[i] * 1e4) : -1)) | 0;
        h = (Math.imul(h, 31) + (pct[i] === pct[i] ? Math.round(pct[i] * 1e2) : -1)) | 0;
      }
      const memoKey = [ctx.meta && ctx.meta.name, desc.key, used.join(","), genes.join("\0"), h].join("\u0001");
      let ord = this._diagMemo && this._diagMemo.key === memoKey ? this._diagMemo : null;
      if (!ord) {
        ord = { key: memoKey, ...dotPlotDiagonalOrder(mean, pct, nRows, nCols) };
        this._diagMemo = ord;
      }
      const m2 = new Float32Array(nRows * nCols), p2 = new Float32Array(nRows * nCols);
      for (let r = 0; r < nRows; r++) {
        for (let c = 0; c < nCols; c++) {
          const from = ord.rows[r] * nCols + ord.cols[c];
          m2[r * nCols + c] = mean[from];
          p2[r * nCols + c] = pct[from];
        }
      }
      used = ord.rows.map(r => used[r]);
      genes = ord.cols.map(c => genes[c]);
      mean = m2;
      pct = p2;
    }

    // Per-column color normalization (raw / z-score / unit)
    const color = new Float32Array(nRows * nCols);
    const norm = this._dotNorm;
    for (let c = 0; c < nCols; c++) {
      if (norm === "zscore") {
        // Over the types that measured the gene (a NaN mean is "not measured").
        let s = 0, sq = 0, m = 0;
        for (let r = 0; r < nRows; r++) {
          const v = mean[r * nCols + c];
          if (v !== v) continue;
          s += v; sq += v * v; m++;
        }
        const mu = s / Math.max(1, m);
        const sd = Math.sqrt(Math.max(0, sq / Math.max(1, m) - mu * mu)) || 1;
        for (let r = 0; r < nRows; r++) {
          const z = (mean[r * nCols + c] - mu) / sd;
          color[r * nCols + c] = Math.max(0, Math.min(1, (z + 2.5) / 5));
        }
      } else if (norm === "unit") {
        let mn = Infinity, mx = -Infinity;
        for (let r = 0; r < nRows; r++) { const v = mean[r * nCols + c]; if (v < mn) mn = v; if (v > mx) mx = v; }
        const range = mx - mn;
        for (let r = 0; r < nRows; r++) {
          color[r * nCols + c] = range > 0 ? (mean[r * nCols + c] - mn) / range : 0;
        }
      } else {
        // raw — the mean log1p(CP10K) relative to the gene's largest type mean
        // (already on a log scale, so not logged again)
        let mx = 0;
        for (let r = 0; r < nRows; r++) if (mean[r * nCols + c] > mx) mx = mean[r * nCols + c];
        for (let r = 0; r < nRows; r++) {
          color[r * nCols + c] = mx > 0 ? mean[r * nCols + c] / mx : 0;
        }
      }
    }

    // ---- Layout ---------------------------------------------------------
    // Responsive, measured, and derived in ONE converged pass (see
    // _computeDotLayout). Every value the drawing code below uses comes from
    // that single result, and the SAME object is published on the canvas so
    // hit-testing can never read a stale generation.
    const L = this._computeDotLayout(canvas.getContext("2d"), types, used, genes,
                                     this._measurePlotBox(panel));
    const { rowH, colW, axisTitleH, axisTitleW, labelTop, labelLeft,
            padR, padB, dotMaxR, cssW, cssH } = L;
    canvas._dpLayout = L;
    const viewportW = panel.clientWidth || cssW;
    const visibleGeneW = Math.max(colW, Math.min(nCols * colW, viewportW - labelLeft - padR));
    const genesAxisX = labelLeft + visibleGeneW / 2;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    canvas.style.width = cssW + "px";
    canvas.style.height = cssH + "px";

    const g2d = canvas.getContext("2d");
    g2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    const isLight = document.body.classList.contains("theme-light");
    const bg = isLight ? "#ffffff" : "#1a1d2e";
    g2d.fillStyle = bg;
    g2d.fillRect(0, 0, cssW, cssH);

    // Grid lines
    g2d.strokeStyle = isLight ? "rgba(0,0,0,0.05)" : "rgba(255,255,255,0.05)";
    g2d.lineWidth = 1;
    for (let r = 0; r <= nRows; r++) {
      const y = labelTop + r * rowH;
      g2d.beginPath(); g2d.moveTo(labelLeft, y); g2d.lineTo(cssW - padR, y); g2d.stroke();
    }
    for (let c = 0; c <= nCols; c++) {
      const x = labelLeft + c * colW;
      g2d.beginPath(); g2d.moveTo(x, labelTop); g2d.lineTo(x, cssH - padB); g2d.stroke();
    }

    // Column headers (gene names, rotated -45°)
    const textCol = isLight ? "#1a1c2e" : "#e4e6f0";
    const axisCol = isLight ? "#666b82" : "#a8acc2";

    // Compact axis guides. Keeping them inside the canvas makes their
    // alignment follow the dynamically sized row gutter and gene columns.
    g2d.fillStyle = axisCol;
    g2d.font = `600 ${L.axisFont}px 'JetBrains Mono', monospace`;
    g2d.textBaseline = "middle";
    g2d.textAlign = "center";
    g2d.fillText("GENES", genesAxisX, axisTitleH / 2);
    g2d.save();
    g2d.translate(axisTitleW / 2, labelTop + nRows * rowH / 2);
    g2d.rotate(-Math.PI / 2);
    g2d.fillText(desc.family === "cell_types"
      ? (desc.level != null ? String(desc.levelLabel || "Cell types").toUpperCase() : "CELL TYPES")
      : desc.family === "niches" ? "NICHES" : String(desc.fieldLabel || "GROUPS").toUpperCase(), 0, 0);
    g2d.restore();

    g2d.fillStyle = textCol;
    g2d.font = `600 ${L.geneFont}px 'JetBrains Mono', monospace`;
    g2d.textAlign = "left";
    g2d.textBaseline = "alphabetic";
    for (let c = 0; c < nCols; c++) {
      const x = labelLeft + c * colW + colW / 2;
      const y = labelTop - 4;
      g2d.save();
      g2d.translate(x, y);
      g2d.rotate(-Math.PI / 4);
      // Same ellipsis rule as the row labels, against the budget the rotated
      // gutter was actually reserved from — so a name is only ever shortened
      // once the gutter cap has bitten.
      let gLabel = genes[c];
      if (g2d.measureText(gLabel).width > L.geneLabelMaxW) {
        while (gLabel.length > 3 && g2d.measureText(gLabel + "…").width > L.geneLabelMaxW) {
          gLabel = gLabel.slice(0, -1);
        }
        gLabel = gLabel + "…";
      }
      g2d.fillText(gLabel, 0, 0);
      g2d.restore();
    }

    // Row labels (level names + color swatch, the grouping's own colours)
    const colorsMap = desc.colors || {};
    g2d.font = `${L.typeFont}px 'DM Sans', sans-serif`;
    g2d.textAlign = "right";
    g2d.textBaseline = "middle";
    for (let r = 0; r < nRows; r++) {
      const t = used[r];
      const name = types[t] || "?";
      const y = labelTop + r * rowH + rowH / 2;
      const sw = colorsMap[name] || "#888";
      g2d.fillStyle = sw;
      g2d.fillRect(labelLeft - 9, y - 4, 6, 6);
      g2d.fillStyle = textCol;
      let display = name;
      const maxW = L.typeLabelMaxW;
      if (g2d.measureText(name).width > maxW) {
        while (display.length > 3 && g2d.measureText(display + "…").width > maxW) {
          display = display.slice(0, -1);
        }
        display = display + "…";
      }
      g2d.fillText(display, labelLeft - 12, y);
    }

    // Dots
    const lutSample = viridis; // [r,g,b] in 0..255
    const dotPos = [];
    for (let r = 0; r < nRows; r++) {
      for (let c = 0; c < nCols; c++) {
        const idx = r * nCols + c;
        const cx = labelLeft + c * colW + colW / 2;
        const cy = labelTop + r * rowH + rowH / 2;
        const pctV = pct[idx];
        const meanV = mean[idx];
        if (pctV !== pctV) {
          // Not measured: none of this type's cells' sections measured the
          // gene. A hollow ring in the not-measured grey, the canvas's own
          // colour for the same fact — never the empty dot of 0% expressing.
          const nm = (typeof notMeasuredRGBA === "function") ? notMeasuredRGBA() : [150, 144, 134, 230];
          g2d.strokeStyle = `rgb(${nm[0]},${nm[1]},${nm[2]})`;
          g2d.lineWidth = 1;
          const rr = Math.max(2.5, dotMaxR * 0.35);
          g2d.beginPath(); g2d.arc(cx, cy, rr, 0, Math.PI * 2); g2d.stroke();
          dotPos.push({ cx, cy, radius: rr, r, c, mean: NaN, pct: NaN, notMeasured: true });
          continue;
        }
        const radius = Math.sqrt(Math.max(0, pctV) / 100) * dotMaxR;
        if (radius <= 0.4) {
          g2d.fillStyle = isLight ? "rgba(0,0,0,0.06)" : "rgba(255,255,255,0.06)";
          g2d.beginPath(); g2d.arc(cx, cy, 0.8, 0, Math.PI * 2); g2d.fill();
          dotPos.push({ cx, cy, radius: 0.8, r, c, mean: meanV, pct: pctV });
          continue;
        }
        const rgb = lutSample(Math.max(0, Math.min(1, color[idx])));
        g2d.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
        g2d.strokeStyle = isLight ? "rgba(0,0,0,0.15)" : "rgba(255,255,255,0.18)";
        g2d.lineWidth = 0.6;
        g2d.beginPath(); g2d.arc(cx, cy, radius, 0, Math.PI * 2); g2d.fill(); g2d.stroke();
        dotPos.push({ cx, cy, radius, r, c, mean: meanV, pct: pctV });
      }
    }
    // One observer per panel instance, re-pointed at the live wrapper.
    this._observePlotBox();
    canvas._dpDots = dotPos;
    canvas._dpUsed = used;
    canvas._dpGenes = genes;
    canvas._dpGroupHist = typeHist;
    // The grouping this render is of — the hover/click handlers below read it
    // from the canvas, so a switch never leaves them naming the old levels.
    canvas._dpDesc = desc;
    canvas._dpLevels = types;
    // ...and the view it was drawn from, so a flash after a recomposition
    // paints the cells on screen.
    canvas._dpCtx = ctx;
    canvas._dpCountNote = nCellsNote;
    canvas._dpW = cssW; canvas._dpH = cssH;

    // Wire tooltip + row/header click once
    if (!canvas._dpWired) {
      canvas._dpWired = true;
      // The handlers below deliberately hold NO layout values in their closure:
      // they read canvas._dpLayout, which _drawDotPlot republishes on every
      // render, so hit-testing stays correct after any resize.
      canvas.addEventListener("mousemove", (e) => {
        const L = canvas._dpLayout; if (!L) return;
        const rect = canvas.getBoundingClientRect();
        const w = canvas._dpW || 1, h = canvas._dpH || 1;
        const mx = (e.clientX - rect.left) * (w / rect.width);
        const my = (e.clientY - rect.top)  * (h / rect.height);
        // Row label hover -> show level name + count
        if (mx < L.labelLeft && my >= L.labelTop) {
          const r = Math.floor((my - L.labelTop) / L.rowH);
          const usedNow = canvas._dpUsed || [];
          if (r >= 0 && r < usedNow.length) {
            const t = usedNow[r];
            const name = (canvas._dpLevels || [])[t] || "?";
            tooltip.innerHTML = `<b>${name}</b><br>${fmtCells(canvas._dpGroupHist[t] | 0)} cells${canvas._dpCountNote || ""} · click to flash`;
            tooltip.style.display = "block";
            const wrap = canvas.parentElement.getBoundingClientRect();
            tooltip.style.left = (e.clientX - wrap.left + 12) + "px";
            tooltip.style.top  = (e.clientY - wrap.top  - 8) + "px";
            return;
          }
        }
        const dots = canvas._dpDots || [];
        let found = null, minD = 12;
        for (const d of dots) {
          const dist = Math.hypot(mx - d.cx, my - d.cy);
          if (dist < Math.max(d.radius + 4, minD)) { minD = dist; found = d; }
        }
        if (found) {
          const usedNow = canvas._dpUsed || [];
          const t = usedNow[found.r];
          const name = (canvas._dpLevels || [])[t] || "?";
          const gene = (canvas._dpGenes || [])[found.c];
          const nounNow = this._groupNoun(canvas._dpDesc);
          tooltip.innerHTML = found.notMeasured
            ? `<b>${gene}</b> · <i>${name}</i><br>Not measured: no cell of this ${nounNow} is in a ` +
              `section that measured ${gene}`
            : `<b>${gene}</b> · <i>${name}</i><br>` +
              `Mean log1p(CP10K): ${found.mean.toFixed(3)}<br>` +
              `% expressing: ${found.pct.toFixed(1)}%<br>` +
              `Cells in ${nounNow}: ${fmtCells(canvas._dpGroupHist[t] | 0)}${canvas._dpCountNote || ""}`;
          tooltip.style.display = "block";
          const wrap = canvas.parentElement.getBoundingClientRect();
          tooltip.style.left = (e.clientX - wrap.left + 12) + "px";
          tooltip.style.top  = (e.clientY - wrap.top  - 8) + "px";
        } else {
          tooltip.style.display = "none";
        }
      });
      canvas.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
      canvas.addEventListener("click", async (e) => {
        const L = canvas._dpLayout; if (!L) return;
        const rect = canvas.getBoundingClientRect();
        const w = canvas._dpW || 1, h = canvas._dpH || 1;
        const mx = (e.clientX - rect.left) * (w / rect.width);
        const my = (e.clientY - rect.top)  * (h / rect.height);
        // Column header -> open gene in Genes tab
        if (my < L.labelTop && mx >= L.labelLeft) {
          const c = Math.floor((mx - L.labelLeft) / L.colW);
          const gs = canvas._dpGenes || [];
          if (c >= 0 && c < gs.length) await this._openGeneInGenesTab(gs[c]);
          return;
        }
        // Row label -> flash that level of the grouping on the canvas
        if (mx < L.labelLeft && my >= L.labelTop) {
          const r = Math.floor((my - L.labelTop) / L.rowH);
          const usedNow = canvas._dpUsed || [];
          if (r >= 0 && r < usedNow.length) this._flashGroup(canvas._dpCtx || ctx, canvas._dpDesc, [usedNow[r]], 1400);
        }
      });
    }
  },

  // -----------------------------------------------------------------------
  // Color + size legend below the dot plot.
  // -----------------------------------------------------------------------
  _renderLegends(panel) {
    const el = panel.querySelector(".dp-legends");
    if (!el) return;
    if (this._view === "radar") { el.style.display = "none"; return; }
    const isLight = document.body.classList.contains("theme-light");
    let lo = "0", hi = "max", note = "Mean log1p(CP10K), relative to each gene's largest";
    if (this._dotNorm === "zscore") { lo = "−2.5σ"; hi = "+2.5σ"; note = "Mean log1p(CP10K), z-scored per gene"; }
    else if (this._dotNorm === "unit") { lo = "min"; hi = "max"; note = "Mean log1p(CP10K), min–max per gene"; }
    const sw = isLight ? "#555" : "var(--text-secondary)";
    el.innerHTML = `
      <div class="dotplot-encoding-title">Marker encoding</div>
      <div class="dotplot-legend">
        <span class="dotplot-legend-title">Color</span>
        <span class="dotplot-legend-subtitle">Mean expression</span>
        <span class="dotplot-legend-note">${note}</span>
        <div class="dotplot-color-bar"></div>
        <div class="dotplot-color-labels"><span>${lo}</span><span>${hi}</span></div>
      </div>
      <div class="dotplot-legend">
        <span class="dotplot-legend-title">Size</span>
        <span class="dotplot-legend-subtitle">Cells expressing</span>
        <span class="dotplot-legend-note">Percentage of cells in group</span>
        <div class="dotplot-size-row">
          <span class="dotplot-size-dot" style="width:4px;height:4px;background:${sw}"></span><span>10%</span>
          <span class="dotplot-size-dot" style="width:8px;height:8px;background:${sw}"></span><span>40%</span>
          <span class="dotplot-size-dot" style="width:14px;height:14px;background:${sw}"></span><span>100%</span>
        </div>
      </div>`;
  },


  async _openGeneInGenesTab(geneName) {
    const genesTab = TABS.built.find(t => t.id === "genes");
    if (!genesTab) return;
    TABS.activate("genes", VIEWER._ctx());
    if (!genesTab.mounted) {
      try { genesTab.mod.build(genesTab.panel, VIEWER._ctx()); }
      catch (e) { console.error(e); return; }
      genesTab.mounted = true;
    }
    // Force the Raw sub-mode if not already active
    const panel = document.getElementById(`tab-panel-${genesTab.id}`);
    if (panel) {
      const rawBtn = panel.querySelector(".mode-raw");
      if (rawBtn) rawBtn.click();
    }
    await genesTab.mod._pickGene(geneName, VIEWER._ctx());
  },
};
