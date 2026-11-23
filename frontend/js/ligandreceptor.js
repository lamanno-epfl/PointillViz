/* ==========================================================================
   ligandreceptor.js — the Cell Communication tab: ligand-receptor pairs.

   TWO TIERS, and the split is the whole point. The pair database is long
   (thousands of interactions), so the user has to be able to SEE which pairs
   are worth opening before opening one.

     tier 1  /api/lr_pairs  ranks every measurable pair NON-spatially, in one
             call, from two cell-type x gene matrices the backend computes once
             per composition. Searchable and sortable here; no per-pair cost.
     tier 2  /api/lr_score  computes a SPATIAL statistic for the ONE pair the
             user clicked. Nothing spatial is ever precomputed — sweeping the
             whole database would be slow and large, and would be invalidated
             by any change to k, the section filter or the atlas composition.

   In an atlas the pairs are ranked, and a pair scored, over the sections
   shown, every cell of them, whatever Detail the viewer draws (the requests
   carry ATLAS.tag), and the status line says which sections; the map paints
   the drawn cells (_buildPaint). A change of the sections shown drops the
   ranking and the score and asks again (onCompositionChanged).

   Two statistics, because they answer different questions — see backend/lr.py.
   The switch between them is a re-request, not a recompute here: this file owns
   no statistics of its own, only the picker, the readouts and the painting.

   THE PROXIMITY RADIUS IS SCRUBBED, NOT RE-REQUESTED. Nothing expensive in
   exposure depends on the radius (backend/lr.py, "Exposure is scored ONCE"),
   so /api/lr_score returns each receiver's nearest-ligand distance and that
   source's cell type once, and every radius is a threshold over those two
   arrays. Dragging the slider (or the playhead on the curve) re-derives the
   share reached, the sender x receiver matrix and the painted map on the next
   animation frame — through scaleScrub.js, which restates lr.py's own
   arithmetic. The whole curve, share reached against radius, stays on screen
   with the playhead on it: every radius is visible, not only the one that
   looked best.

   PAINT PRIORITY follows the Ridgeline's rule rather than seizing the viewer:
   the per-cell values are applied only when this tab already owns the colouring
   or is the active tab, so a background request can never repaint under another
   tab (see _applyPaintIfOwned).

   COLOUR is the Genes tab's: the same five colormaps from colors.js
   (GENE_CMAP's tables), the same default, the same Colormap control
   (geneCmapRowHTML). Both measures' maps, their heatmaps and all four scales
   sample them. The choice is this tab's own and lives here, like the Genes
   tab's in GENE_CMAP: it survives the tab being rebuilt and a dataset switch,
   and a reload starts at the default again. Changing it redraws what is
   already here; it never asks the server again.
   ========================================================================== */
(function () {
  "use strict";

  const ROWS_SHOWN = 200;          // the same bounded window the gene lists use
  const PAINT_KEY = "lr";
  // The Genes tab's default map. colors.js loads first in index.html; the
  // fallback only keeps a stripped-down host from throwing.
  const DEFAULT_CMAP = (typeof GENE_CMAP !== "undefined" && GENE_CMAP.DEFAULT) || "magma";
  // A cell carrying a value is drawn at the Genes tab's alpha for an
  // expressing cell, so the two maps read alike.
  const SIGNAL_ALPHA = 230;
  // Co-variation is signed, the maps are sequential, and most cells sit near
  // zero: a near-zero cell is drawn faint (this alpha) and gains opacity with
  // |value| along a 0.65 power (_signedColor says why).
  const ZERO_ALPHA = 70;
  const SIGNED_GAMMA = 0.65;
  // Cells outside the radius, non-receivers and receivers with no source:
  // tissue context, deliberately visible, carrying no proximity claim.
  const PROXIMITY_GREY = [125, 125, 135, 180];
  // The ramp is sampled once into a table rather than per cell per frame: a
  // scrub repaints every cell on every frame, so the painter must not
  // allocate a fresh array per cell. 1024 steps reproduce the colormap's own
  // 256-entry table exactly. Rebuilt when the colormap changes.
  const PROXIMITY_LUT_N = 1024;
  // Radius slider range, in the dataset's own units (px or µm).
  const RADIUS_MIN = 1, RADIUS_MAX = 300, RADIUS_STEP = 1;
  // The curve's height in CSS px. Short enough that, once a pair is chosen,
  // slider + curve + readout + matrix fit a 1280x800 sidebar with no scroll.
  const CDF_HEIGHT = 92;
  // The Co-variation map's scale never tops out below 1/this of the strongest
  // cell (_buildPaint says why).
  const MORAN_SCALE_FLOOR = 300;
  // Short, stable labels for the errors a pair can hit; the server's full
  // sentence goes in the title tooltip.
  const SHORT_ERRORS = {
    no_positive_cells: "No expressing cells",
    constant_gene: "No variation",
    unknown_gene: "Gene not in panel",
    atlas_percell_unsupported: "Not for atlases",
  };
  // The orders of the pair list, and the number each one's bar draws. Default
  // is the server's own (backend/lr.py says why): specificity, with the pairs
  // flagged Low expression after the rest. Sorting never reaches the server.
  const bySpecificity = (a, b) => (b.score || 0) - (a.score || 0);
  const SORTS = {
    default: { bar: "score",
      compare: (a, b) => (!!a.low_expression - !!b.low_expression) || bySpecificity(a, b) },
    expression: { bar: "expression",
      compare: (a, b) => ((b.expression || 0) - (a.expression || 0)) || bySpecificity(a, b) },
    specificity: { bar: "score", compare: bySpecificity },
  };
  const SORT_HELP = "Default: the most specific pairs first, with pairs marked Low expression after the rest.\n" +
    "Expression: the most expressed across all cells, whichever cell types express them.\n" +
    "Specificity: how much a pair belongs to one sender and one receiver cell type, however few cells express it.";
  // Co-variation settings: LIANA+'s li.mt.bivariate and li.pp.spatial_neighbors
  // (backend/lr.py). The defaults are the plain Moran's R request.
  const COV_DEFAULTS = { graph: "knn", k: 6, kernel: "gaussian", bandwidth: null, cutoff: 0.1,
                         local: "contribution", mask: false, cats: false, nPerms: 0, nzProp: 0 };
  const LOCAL_SCORES = [
    ["contribution", "Moran's R"], ["morans", "Local Moran's R"], ["cosine", "Cosine"],
    ["pearson", "Pearson"], ["spearman", "Spearman"], ["masked_spearman", "Masked Spearman"],
    ["jaccard", "Jaccard"], ["product", "Product"], ["norm_product", "Normalised product"],
  ];
  const KERNELS = ["gaussian", "exponential", "linear", "misty_rbf"];
  const PERM_CHOICES = [[0, "Analytic"], [100, "100 permutations"], [1000, "1,000 permutations"]];
  // The bandwidth slider: a log scale from a tenth to ten times the default.
  const BW_MID = 50;
  const NO_CATEGORY = -128;
  const CATEGORY_NAMES = [[1, "High–high"], [-1, "One high, one low"], [0, "Low–low"]];
  const HELP = {
    graph: "Which cells are a cell's neighbours: its k nearest (kNN), or LIANA+'s distance kernel, whose weights fall with distance.",
    k: "How many nearest cells make up each cell's neighbourhood.",
    kernel: "How the weight falls with distance: gaussian, exponential, linear or misty_rbf, as in LIANA+'s spatial_neighbors.",
    bandwidth: "The kernel's distance scale, in the dataset's units; it starts at the distance holding about 6 cells around each cell.",
    cutoff: "Neighbours whose kernel weight is at or below this value are left out.",
    local: "What each cell shows: its contribution to Moran's R (all cells add up to R), or one of LIANA+'s local scores.",
    mask: "Sets every cell that is not high–high to zero and makes the p-value one-sided, as LIANA+'s mask_negatives does.",
    cats: "Colours each cell by LIANA+'s category: ligand and receptor both high around it, both low, or one of each.",
    perms: "Analytic is SpatialDM's normal approximation; the permutation test shuffles the cells 100 or 1,000 times with LIANA+'s seed.",
    nz: "A pair whose ligand or receptor is non-zero in fewer than this share of the cells is not scored.",
    thresh: "A cell counts as expressing the ligand or the receptor only above this value (log1p CP10K).",
  };
  // What one square of the sender × receiver heatmap holds, per measure.
  const MATRIX_HELP = {
    morans: "Rows are senders, columns receivers. A square is the part of the pair's Moran's R that "
      + "comes from cells of the receiver type and their neighbours of the sender type: the receptor "
      + "in the cell times the ligand around it, both relative to their means. All squares add up "
      + "to R; a negative square means one is high where the other is low.",
    exposure: "Rows are senders, columns receivers. A square counts the receptor+ cells of the "
      + "receiver type that have a ligand+ cell within the radius, filed under the type of that "
      + "nearest ligand+ cell.",
  };
  const help = (title, text) => globalThis.PARAM_HELP?.html(title, text) ?? "";

  const LR = {
    _panel: null,
    _ctx: null,
    _datasetName: null,
    _pairs: null,                  // the ranked list from tier 1
    _summary: null,
    _scope: "",                    // in an atlas, the sections the list was ranked over
    // Search each side independently; symbols include complex subunits.
    _fLig: "", _fRec: "",
    _searchNames: { ligand: [], receptor: [] },
    _sort: "default",
    _rowsShown: ROWS_SHOWN,
    _matrixLimit: 8,
    _resizeObserver: null,
    _paintScale: null,
    _selected: null,               // {ligand, receptor}
    _picking: false,               // list reopened with "Change" while a pair is shown
    _errorCode: null,
    _result: null,                 // the tier-2 payload
    _statistic: "morans",
    _radius: 50,
    _cov: { ...COV_DEFAULTS },     // the co-variation settings, kept across pairs
    _thresh: 0,                    // Proximity: the expression a cell must exceed
    _defaultBw: null,              // the dataset's default kernel bandwidth, from the server
    _cats: null,                   // Int8Array of the result's local categories
    _level: null,                  // a coarser cell-type level's field, or null: the cell types
    // The Colormap control's choice (a GENE_COLORMAPS id). Kept across
    // remounts AND dataset switches — resetForDatasetSwitch leaves it — the
    // way GENE_CMAP keeps the Genes tab's; a reload starts at the default.
    _cmap: DEFAULT_CMAP,
    _lut: null, _lutId: null,      // the proximity table, and the map it holds
    _reqToken: 0,
    _paintFn: null,
    _loading: false,
    _error: null,
    // Decoded per-cell values of the current result (Float32Array over every
    // cell), and for Proximity the scrub model + its state at this._radius.
    _cellValues: null,
    _prox: null,                   // SCALE_SCRUB.proximityModel
    _live: null,                   // { at, ref, lut } — the state at the radius
    _scrub: null,                  // rAF coalescer for radius input
    _meter: null,                  // measured per-frame cost of one scrub step
    _cdfGeom: null,                // plot box of the curve, for pointer scrubbing
    _themeMo: null,

    // ---- availability -----------------------------------------------------
    // The three things the backend genuinely needs. Checked here so the tab
    // hides rather than opening on an error the user cannot act on.
    isAvailable(ctx) {
      const meta = ctx && ctx.meta;
      if (!meta) return false;
      if (!((meta.genes || {}).n_genes > 0)) return false;
      if (!(meta.spatial && meta.spatial.mode)) return false;
      return (meta.extra_categorical || []).some(c => (c.levels || []).length > 1);
    },

    // ---- mount ------------------------------------------------------------
    mount(panel, ctx) {
      const name = (ctx && ctx.meta && ctx.meta.name) || null;
      if (this._datasetName !== name) this.resetForDatasetSwitch();
      this._datasetName = name;
      this._ctx = ctx;
      if (this._resizeObserver) this._resizeObserver.disconnect();
      this._panel = panel;
      panel.innerHTML = this._markup();
      this._wire();
      this._renderSearchOptions();
      this._renderAll();
      if (typeof ResizeObserver !== "undefined") {
        let width = 0;
        this._resizeObserver = new ResizeObserver(entries => {
          const next = entries[0].contentRect.width;
          if (next > 0 && Math.abs(next - width) > 1) {
            width = next;
            this._drawMatrix();
            this._drawCdf();
          }
        });
        this._resizeObserver.observe(panel);
      }
      // Both plots are canvas pixels baked in the theme's ink; a theme switch
      // must redraw them (diffexp.js's volcano does the same).
      if (!this._themeMo && typeof MutationObserver !== "undefined"
          && typeof document !== "undefined" && document.body) {
        this._themeMo = new MutationObserver(() => { this._drawMatrix(); this._drawCdf(); });
        this._themeMo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
      }
      if (!this._scrub && typeof SCALE_SCRUB !== "undefined") {
        this._meter = SCALE_SCRUB.frameMeter();
        this._scrub = SCALE_SCRUB.coalesce(() => this._applyRadius(), this._meter);
      }
      if (!this._pairs && !this._loading) this._loadPairs();
    },

    resetForDatasetSwitch() {
      this._reqToken++;
      this._pairs = null; this._summary = null; this._selected = null; this._scope = "";
      this._result = null; this._error = null;
      this._fLig = ""; this._fRec = "";
      this._searchNames = { ligand: [], receptor: [] };
      this._sort = "default";
      this._rowsShown = ROWS_SHOWN; this._matrixLimit = 8;
      this._paintScale = null;
      if (this._resizeObserver) this._resizeObserver.disconnect();
      if (this._scrub) this._scrub.cancel();
      this._loading = false; this._paintFn = null;
      this._cellValues = null; this._prox = null; this._live = null; this._cats = null; this._cdfGeom = null;
      this._statistic = "morans"; this._radius = 50;
      this._cov = { ...COV_DEFAULTS }; this._thresh = 0; this._defaultBw = null; this._cats = null;
      this._level = null;
      // Not this._cmap: the colormap is the user's, not the dataset's.
    },

    // ATLAS.recompose: the sections shown changed, so the ranking (and any
    // pair scored on the old cells) describes other cells. Both are dropped,
    // a reply in flight is ignored, and an open tab ranks the new sections;
    // a tab not on screen ranks them when it is next mounted.
    onCompositionChanged() {
      this._reqToken++;
      const wasShowing = typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY;
      this._pairs = null; this._summary = null; this._scope = "";
      this._selected = null; this._picking = false;
      this._result = null; this._error = null; this._errorCode = null;
      this._loading = false; this._paintFn = null; this._paintScale = null;
      if (this._scrub) this._scrub.cancel();
      this._cellValues = null; this._prox = null; this._live = null; this._cats = null; this._cdfGeom = null;
      this._searchNames = { ligand: [], receptor: [] };
      if (wasShowing && typeof VIEWER !== "undefined") VIEWER.setPaint(PAINT_KEY, null);
      const p = this._panel;
      if (p && p.isConnected && p.offsetParent !== null) {
        this._renderSearchOptions();
        this._renderAll();
        this._loadPairs();
      }
    },

    // The request body with the atlas sections shown; unchanged outside an atlas.
    _tag(body) {
      return typeof ATLAS !== "undefined" && typeof ATLAS.tag === "function" ? ATLAS.tag(body) : body;
    },

    // Measured cost of one scrub step (the radius applied to the readout,
    // the matrix, the curve and — when it is on screen — the painted map),
    // in ms over the recent frames.
    scrubStats() { return this._meter ? this._meter.stats() : { n: 0 }; },

    // Once a pair is chosen the picker folds into one line (pair · Change · ×),
    // so the controls and every readout they drive fit the sidebar together.
    _markup() {
      return `
        <div class="panel-section lr-section">
          <label class="lr-level-row" hidden><span class="lr-label">Senders and receivers</span>
            <select class="input pv-flat-select lr-level" aria-label="Cell-type level of the senders and receivers"></select>
          </label>
          <div class="lr-status muted" role="status" aria-live="polite"></div>
          <div class="lr-filters">
            <label class="lr-search-label">Ligand
              <input class="input lr-search-lig" type="search" placeholder="Gene or prefix"
                     title="Symbol, complex subunit or prefix"
                     list="lr-lig-options" autocomplete="off" spellcheck="false" aria-label="Filter by ligand name">
            </label>
            <span class="lr-filter-arrow" aria-hidden="true">→</span>
            <label class="lr-search-label">Receptor
              <input class="input lr-search-rec" type="search" placeholder="Gene or prefix"
                     title="Symbol, complex subunit or prefix"
                     list="lr-rec-options" autocomplete="off" spellcheck="false" aria-label="Filter by receptor name">
            </label>
          </div>
          <datalist class="lr-lig-options" id="lr-lig-options"></datalist>
          <datalist class="lr-rec-options" id="lr-rec-options"></datalist>
          <div class="lr-sort-row">
            <div class="lr-sort-head">
              <span class="lr-label">Sort</span>
              ${globalThis.PARAM_HELP?.html("Sort", SORT_HELP) ?? ""}
            </div>
            <div class="pv-seg lr-sort" role="radiogroup" aria-label="Sort the pairs">
              <button type="button" class="pv-seg-btn lr-sort-btn active" data-sort="default"
                role="radio" aria-checked="true">Default</button>
              <button type="button" class="pv-seg-btn lr-sort-btn" data-sort="expression"
                role="radio" aria-checked="false">Expression</button>
              <button type="button" class="pv-seg-btn lr-sort-btn" data-sort="specificity"
                role="radio" aria-checked="false">Specificity</button>
            </div>
          </div>
          <div class="lr-count-row"><span class="lr-count muted"></span><span class="lr-count-actions"></span></div>
          <ul class="legend lr-pair-list" aria-label="Ligand-receptor pairs"></ul>
          <button type="button" class="btn-mini lr-more" hidden>Show more</button>
          <button type="button" class="btn-mini lr-retry" hidden>Retry</button>
        </div>
        <div class="panel-section lr-detail" hidden>
          <div class="lr-detail-head">
            <span class="lr-pair-name"></span>
            <button type="button" class="btn-mini lr-change" title="Pick another pair">Change</button>
            <span class="lr-detail-actions"></span>
            <button type="button" class="lr-clear btn-mini" aria-label="Clear the selected pair">&times;</button>
          </div>
          <div class="pv-seg lr-stat" role="radiogroup" aria-label="Measure">
            <button type="button" class="pv-seg-btn lr-stat-btn active" data-stat="morans"
              role="radio" aria-checked="true" title="Bivariate Moran's R, with a p-value"
              >Co-variation</button>
            <button type="button" class="pv-seg-btn lr-stat-btn" data-stat="exposure"
              role="radio" aria-checked="false" title="Share of receptor+ cells near a ligand+ cell"
              >Proximity</button>
          </div>
          <div class="lr-cov">
            <div class="lr-ctl"><span class="lr-ctl-head"><span class="lr-label">Neighbours</span>${help("Neighbours", HELP.graph)}</span>
              <div class="pv-seg lr-graph" role="radiogroup" aria-label="Neighbourhood">
                <button type="button" class="pv-seg-btn lr-graph-btn" data-graph="knn" role="radio" aria-checked="true">kNN</button>
                <button type="button" class="pv-seg-btn lr-graph-btn" data-graph="kernel" role="radio" aria-checked="false">Kernel</button>
              </div></div>
            <div class="lr-ctl lr-knn-row"><span class="lr-ctl-head"><label class="lr-label" for="lr-k">k</label>${help("k", HELP.k)}</span>
              <span class="lr-ctl-body"><input type="number" class="input lr-k" id="lr-k" min="1" max="50" step="1" aria-label="Nearest neighbours"></span></div>
            <div class="lr-kernel-rows" hidden>
              <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-kernel">Kernel</label>${help("Kernel", HELP.kernel)}</span>
                <select class="input pv-flat-select lr-kernel" id="lr-kernel">${KERNELS.map(k =>
                  `<option value="${k}">${k}</option>`).join("")}</select></div>
              <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-bw">Bandwidth</label>${help("Bandwidth", HELP.bandwidth)}</span>
                <span class="lr-ctl-body"><input type="range" class="lr-bw" id="lr-bw" min="0" max="100" step="1" aria-label="Kernel bandwidth">
                <span class="lr-bw-val"></span></span></div>
              <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-cutoff">Cutoff</label>${help("Cutoff", HELP.cutoff)}</span>
                <span class="lr-ctl-body"><input type="number" class="input lr-cutoff" id="lr-cutoff" min="0" max="0.99" step="0.01" aria-label="Kernel cutoff">
                <span class="lr-unit lr-nb"></span></span></div>
            </div>
            <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-local">Map</label>${help("Map", HELP.local)}</span>
              <select class="input pv-flat-select lr-local" id="lr-local">${LOCAL_SCORES.map(([v, l]) =>
                `<option value="${v}">${l}</option>`).join("")}</select></div>
            <div class="lr-checks">
              <label class="lr-check"><input type="checkbox" class="lr-mask"> Hide low–low</label>${help("Hide low–low", HELP.mask)}
              <label class="lr-check"><input type="checkbox" class="lr-cats"> Categories</label>${help("Categories", HELP.cats)}
            </div>
            <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-perms">P-value</label>${help("P-value", HELP.perms)}</span>
              <select class="input pv-flat-select lr-perms" id="lr-perms">${PERM_CHOICES.map(([n, l]) =>
                `<option value="${n}">${l}</option>`).join("")}</select></div>
            <div class="lr-ctl"><span class="lr-ctl-head"><label class="lr-label" for="lr-nz">Min. non-zero</label>${help("Min. non-zero", HELP.nz)}</span>
              <span class="lr-ctl-body"><input type="number" class="input lr-nz" id="lr-nz" min="0" max="99" step="1" aria-label="Minimum share of cells with a non-zero value, in percent">
              <span class="lr-unit">% of cells</span></span></div>
          </div>
          <div class="lr-radius-row" hidden>
            <div class="lr-ctl lr-thresh-row"><span class="lr-ctl-head"><label class="lr-label" for="lr-thresh">Min. expression</label>${help("Min. expression", HELP.thresh)}</span>
              <input type="number" class="input lr-thresh" id="lr-thresh" min="0" step="0.1" aria-label="Minimum expression of an expressing cell"></div>
            <div class="lr-within">
              <label class="lr-label" for="lr-radius">Within</label>
              <input type="range" class="lr-radius" id="lr-radius" min="${RADIUS_MIN}" max="${RADIUS_MAX}" step="${RADIUS_STEP}" value="50"
                     aria-label="Proximity radius">
              <span class="lr-radius-val"></span>
            </div>
            <canvas class="lr-cdf" width="10" height="10" role="img" title="Share reached vs radius"
                    aria-label="Share of receptor-positive cells reached, against radius"></canvas>
          </div>
          <div class="lr-readout-row">
            <div class="lr-readout" aria-live="polite"></div>
            <button type="button" class="btn-mini lr-paint" disabled>Show map</button>
          </div>
          ${typeof geneCmapRowHTML === "function" ? geneCmapRowHTML({
            id: "lr-cmap-select", cls: "lr-cmap",
            aria: "Colormap of the cell communication map and heatmap" }) : ""}
          <div class="lr-map-legend" hidden></div>
          <div class="lr-matrix-wrap">
            <div class="lr-matrix-head">
              <select class="input lr-matrix-limit" aria-label="Cell types shown in heatmap">
                <option value="8">Top 8</option><option value="16">Top 16</option>
                <option value="0">All</option>
              </select>
              <div class="lr-matrix-legend"></div>
              ${globalThis.PARAM_HELP?.html("the heatmap", MATRIX_HELP.morans, { cls: "lr-matrix-help" }) ?? ""}
            </div>
            <div class="lr-matrix-scroll">
              <canvas class="lr-matrix" width="10" height="10" role="img" aria-label="Sender by receiver heatmap"></canvas>
            </div>
            <div class="lr-matrix-tip" hidden></div>
          </div>
        </div>`;
    },

    // ---- tier 1 -----------------------------------------------------------
    async _loadPairs() {
      const token = ++this._reqToken;
      this._loading = true; this._error = null;
      this._renderStatus();
      const scope = typeof ATLAS !== "undefined" && typeof ATLAS.scopeText === "function"
        ? ATLAS.scopeText({ allCells: true }) : "";
      let res = null;
      try {
        res = await apiJSON("/api/lr_pairs", this._tag({ dataset: this._datasetName, include_low: true,
                                                         ...(this._level ? { field: this._level } : {}) }));
      } catch (err) {
        res = { status: "error", error: String(err && err.message || err) };
      }
      if (token !== this._reqToken || !this._panel) return;
      this._loading = false;
      if (!res || res.status !== "ok") {
        this._error = (res && (res.message || res.error)) || "Pairs unavailable";
        this._pairs = null;
      } else {
        this._pairs = res.pairs || [];
        this._summary = res.summary || {};
        this._scope = scope;
        for (const side of ["ligand", "receptor"]) {
          this._searchNames[side] = [...new Set(this._pairs.flatMap(p =>
            [p[side], ...p[side].split("_")]))].sort((a, b) => a.localeCompare(b));
        }
        this._renderSearchOptions();
      }
      this._renderAll();
    },

    _renderSearchOptions() {
      for (const [side, cls, key] of [["ligand", "lig", "_fLig"], ["receptor", "rec", "_fRec"]]) {
        const input = this._panel.querySelector(`.lr-search-${cls}`);
        if (input) input.value = this[key];
        const list = this._panel.querySelector(`.lr-${cls}-options`);
        if (list) list.innerHTML = this._searchNames[side].map(name =>
          `<option value="${escapeHtml(name)}"></option>`).join("");
      }
    },

    _filtered() {
      if (!this._pairs) return [];
      const normalize = s => s.trim().toLowerCase().replace(/\s*[_+]\s*/g, "_");
      const matches = (side, query) => {
        const q = normalize(query);
        if (!q) return () => true;
        const exact = this._searchNames[side].some(name => normalize(name) === q);
        return pair => {
          const name = normalize(pair[side]);
          const candidates = [name, ...name.split("_")];
          return candidates.some(x => exact ? x === q : x.startsWith(q));
        };
      };
      return this._pairs.filter(matches("ligand", this._fLig))
                        .filter(matches("receptor", this._fRec))
                        .sort((SORTS[this._sort] || SORTS.default).compare);
    },

    // ---- tier 2 -----------------------------------------------------------
    async _score() {
      const sel = this._selected;
      if (!sel) return;
      const token = ++this._reqToken;
      this._result = null; this._error = null; this._errorCode = null; this._loading = true;
      this._paintFn = null; this._paintScale = null;
      // The previous pair's curve and scrub state go with its result: a
      // pending frame must not redraw them under the next pair's name.
      if (this._scrub) this._scrub.cancel();
      this._cellValues = null; this._prox = null; this._live = null; this._cats = null;
      if (typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY && typeof VIEWER !== "undefined") {
        VIEWER.setPaint(PAINT_KEY, null);
      }
      this._renderDetail();
      this._syncBwLabel();
      let res = null;
      try {
        res = await apiJSON("/api/lr_score", this._tag({
          dataset: this._datasetName, ligand: sel.ligand, receptor: sel.receptor,
          statistic: this._statistic, radius: this._radius,
          ...(this._statistic === "morans" ? this._covBody() : { thresh: this._thresh }),
          ...(this._level ? { field: this._level } : {}),
        }));
      } catch (err) {
        res = { status: "error", error: String(err && err.message || err) };
      }
      if (token !== this._reqToken || !this._panel) return;
      this._loading = false;
      if (!res || res.status !== "ok") {
        this._error = (res && (res.message || res.error)) || "Cannot score this pair";
        this._errorCode = (res && res.code) || null;
      } else {
        this._result = res;
        if (res.statistic === "morans" && res.summary) {
          const s = res.summary;
          if (Number.isFinite(s.default_bandwidth)) this._defaultBw = s.default_bandwidth;
          if (s.graph === "kernel" && this._cov.bandwidth == null && Number.isFinite(s.bandwidth)) this._cov.bandwidth = s.bandwidth;
          this._syncCovControls();
        }
        this._buildPaint(res);
        this._refreshPaintIfShowing();
      }
      this._renderDetail();
    },

    // Everything that changes what the pair's result holds, for the export key.
    _settingsKey() {
      return this._statistic === "morans"
        ? JSON.stringify({ ...this._covBody(), cats: this._cov.cats }) : `thresh=${this._thresh}`;
    },

    // The co-variation settings as the request names them (backend/lr.py).
    _covBody() {
      const c = this._cov;
      const out = { graph: c.graph, local: c.local, mask_negatives: c.mask, n_perms: c.nPerms, nz_prop: c.nzProp };
      if (c.graph === "knn") out.k = c.k;
      else Object.assign(out, { kernel: c.kernel, cutoff: c.cutoff }, c.bandwidth ? { bandwidth: c.bandwidth } : {});
      return out;
    },

    // The bandwidth slider reads a tenth to ten times the dataset's default,
    // on a log scale, the default in the middle.
    _bwFromSlider(pos) {
      const d = this._defaultBw;
      if (!(d > 0)) return null;
      return Number((d * Math.pow(10, (pos - BW_MID) / BW_MID)).toPrecision(3));
    },
    _sliderFromBw(bw) {
      const d = this._defaultBw;
      if (!(d > 0) || !(bw > 0)) return BW_MID;
      return Math.max(0, Math.min(2 * BW_MID, Math.round(BW_MID + BW_MID * Math.log10(bw / d))));
    },

    // Every control shows the settings this tab holds.
    _syncCovControls() {
      const p = this._panel; if (!p) return;
      const c = this._cov;
      const set = (sel, prop, v) => { const el = p.querySelector(sel); if (el && el[prop] !== v) el[prop] = v; };
      p.querySelectorAll(".lr-graph-btn").forEach(b => {
        const on = b.dataset.graph === c.graph;
        b.classList.toggle("active", on); b.setAttribute("aria-checked", String(on));
      });
      const knn = p.querySelector(".lr-knn-row"), ker = p.querySelector(".lr-kernel-rows");
      if (knn) knn.hidden = c.graph !== "knn";
      if (ker) ker.hidden = c.graph !== "kernel";
      set(".lr-k", "value", String(c.k));
      set(".lr-kernel", "value", c.kernel);
      set(".lr-cutoff", "value", String(c.cutoff));
      set(".lr-local", "value", c.local);
      set(".lr-mask", "checked", c.mask);
      set(".lr-cats", "checked", c.cats);
      set(".lr-nz", "value", String(Math.round(c.nzProp * 1000) / 10));
      set(".lr-thresh", "value", String(this._thresh));
      set(".lr-perms", "value", String(c.nPerms));
      const bw = p.querySelector(".lr-bw");
      if (bw) {
        bw.disabled = !(this._defaultBw > 0);
        if (typeof document === "undefined" || document.activeElement !== bw) {
          bw.value = String(this._sliderFromBw(c.bandwidth || this._defaultBw));
        }
      }
      this._syncBwLabel();
    },
    // The bandwidth beside its slider; the mean number of neighbours it
    // gives, once a result for these kernel settings is here.
    _syncBwLabel() {
      const p = this._panel; if (!p) return;
      const lbl = p.querySelector(".lr-bw-val"), nb = p.querySelector(".lr-nb");
      const c = this._cov, v = c.bandwidth || this._defaultBw;
      if (lbl) lbl.textContent = v ? `${this._fmtValue(v)} ${this._units()}` : "—";
      const s = this._result && this._result.statistic === "morans" && this._result.summary;
      const same = s && s.graph === "kernel" && s.bandwidth === v && s.kernel === c.kernel
        && s.cutoff === c.cutoff && Number.isFinite(s.mean_neighbours);
      if (nb) nb.textContent = same ? `≈${Math.round(s.mean_neighbours)} neighbours` : "";
    },

    // One value per cell over the FULL cell index (lr.py ships them as a
    // base64 float32 array of length meta.n_cells, NaN where the cell took no
    // part), so a cell with no coordinates stays unpainted rather than being
    // drawn at an invented value. In an atlas drawn at less than full detail
    // the arrays hold every row of the sections shown, and `view_b64` gives
    // each drawn cell's place in them: the colour scale and every proximity
    // number come from the full arrays; what is painted, hovered and
    // exported is read through the view.
    _buildPaint(res) {
      const cells = (res && res.cells) || {};
      const full = (typeof SCALE_SCRUB !== "undefined" && typeof cells.values_b64 === "string")
        ? SCALE_SCRUB.f32(cells.values_b64) : new Float32Array(0);
      const view = (typeof SCALE_SCRUB !== "undefined" && typeof cells.view_b64 === "string")
        ? SCALE_SCRUB.u32(cells.view_b64) : null;
      const drawn = (arr) => {
        if (!view) return arr;
        const out = new arr.constructor(view.length);
        for (let i = 0; i < view.length; i++) out[i] = arr[view[i]];
        return out;
      };
      const vals = drawn(full);
      const n = full.length;
      this._cellValues = vals;
      this._paintScale = null; this._prox = null; this._live = null; this._cats = null;
      if (res.statistic === "morans") {
        const sum = res.summary || {};
        const scale = res.scale || { signed: true, bounds: null };
        if (typeof cells.cats_b64 === "string" && typeof SCALE_SCRUB !== "undefined") {
          const u8 = SCALE_SCRUB.bytes(cells.cats_b64);
          this._cats = drawn(new Int8Array(u8.buffer, u8.byteOffset, u8.byteLength));
        } else {
          this._cats = null;
        }
        if (this._cov.cats && this._cats) {
          const cats = this._cats, colors = this._categoryColors();
          this._paintScale = { categories: true, colors, counts: sum.categories || null,
                               label: "LIANA+ local categories" };
          this._paintFn = i => (cats[i] === NO_CATEGORY ? null : colors[cats[i]]);
          return;
        }
        const label = sum.local_label || "Moran's R";
        if (scale.bounds) {
          // A bounded score is drawn on its own range, so two pairs read alike.
          const hi = Math.max(Math.abs(scale.bounds[0]), Math.abs(scale.bounds[1])) || 1;
          const color = scale.signed ? (x => this._signedColor(x / hi)) : (x => this._unsignedColor(x / hi));
          this._paintScale = { lo: scale.signed ? -hi : 0, hi, color, unit: "", label };
          this._paintFn = i => Number.isFinite(vals[i]) ? color(vals[i]) : null;
          return;
        }
        // SIGNED, symmetric about zero: a local Moran contribution can run
        // against the trend, and hiding that would make every pair look
        // positive everywhere. The colormap spans -hi..hi; _signedColor says
        // how zero stays "no signal". An unsigned score (the product) takes
        // the same far-tail rule over 0..hi.
        // The 99.9th percentile of |value|, NOT the 99th. In a typical pair
        // most cells are a non-expressing cell in a non-expressing
        // neighbourhood and all carry the SAME tiny constant, so the 99th
        // percentile can still sit inside that background and paint the map
        // as one flat wash. Scaling on the far tail puts the background close
        // to zero — the faint middle of the colormap — and gives the ends of
        // the map to the cells that actually carry the pair.
        // With a floor, because when under 0.1% of the cells carry the pair
        // the far tail IS that background, and the whole tissue would
        // saturate. Pairs that do not need the floor, every broadly expressed
        // one among them, keep their scale exactly.
        const absv = [];
        for (let i = 0; i < n; i++) if (Number.isFinite(full[i])) absv.push(Math.abs(full[i]));
        if (!absv.length) { this._paintFn = null; return; }
        absv.sort((a, b) => a - b);
        const at = (p) => absv[Math.min(absv.length - 1, Math.floor(p * (absv.length - 1)))];
        const strongest = absv[absv.length - 1];
        const hi = at(0.999) ? Math.max(at(0.999), strongest / MORAN_SCALE_FLOOR) : (strongest || 1);
        // Reads the colormap at call time, so a new choice recolours this
        // map, its scale and the heatmap without rebuilding anything.
        const color = scale.signed ? (x => this._signedColor(x / hi)) : (x => this._unsignedColor(x / hi));
        this._paintScale = { lo: scale.signed ? -hi : 0, hi, color, unit: "",
                             label: sum.local === "contribution" || !sum.local ? "Local contribution to Moran’s R" : label };
        this._paintFn = i => Number.isFinite(vals[i]) ? color(vals[i]) : null;
        return;
      }
      // Proximity. The model sorts the receivers by distance ONCE; every
      // radius afterwards is a prefix of that order (scaleScrub.js).
      const prox = res.proximity || {};
      const levels = prox.levels || [];
      const K = levels.length;
      const fields = (this._ctx && this._ctx.fields)
        || (typeof VIEWER !== "undefined" && VIEWER.fields) || {};
      const source = typeof cells.source_b64 === "string"
        ? SCALE_SCRUB.u16(cells.source_b64) : new Uint16Array(n).fill(65535);
      // Each receiver's own type: the viewer's field holds the drawn cells
      // only, so under a view lr.py sends it for every row.
      const recv = view
        ? (typeof cells.recv_b64 === "string" ? SCALE_SCRUB.u16(cells.recv_b64) : null)
        : (fields[prox.field] || null);
      const model = SCALE_SCRUB.proximityModel({
        dist: full, source, recv, K,
        noSource: prox.no_source == null ? 65535 : prox.no_source,
      });
      this._prox = model;
      const live = { r: this._radius, at: null, lut: this._proximityLut(),
                     buf: new Float64Array(K * K), ref: null };
      live.ref = this._matrixReference(model, prox);
      this._live = live;
      // Reads live.r and live.lut, so one painter serves every radius of the
      // scrub and every colormap.
      this._paintFn = i => {
        const d = vals[i], r = live.r;
        if (!(d <= r)) return PROXIMITY_GREY;        // NaN, +inf, or beyond r
        const t = 1 - d / r;
        return live.lut[Math.round((t < 0 ? 0 : t > 1 ? 1 : t) * (PROXIMITY_LUT_N - 1))];
      };
      this._applyRadiusState();
    },

    // One table per colormap: a scrub frame only indexes it.
    _proximityLut() {
      if (this._lut && this._lutId === this._cmap) return this._lut;
      const lut = new Array(PROXIMITY_LUT_N);
      for (let i = 0; i < PROXIMITY_LUT_N; i++) lut[i] = this._proximityColor(i / (PROXIMITY_LUT_N - 1));
      this._lut = lut; this._lutId = this._cmap;
      return lut;
    },

    // Which populations the matrix draws, and its colour domain — fixed for
    // the whole scrub, taken at the slider's MAXIMUM radius (the most
    // inclusive state it can show). Every square's VALUE is still the count at
    // the current radius; holding selection and scale still is what lets the
    // squares visibly fill in as the radius grows instead of re-normalising
    // under the pointer every frame. Same eligibility rule as lr.py
    // _drawn_types: populations of >= 5 cells, the strongest max_types.
    _matrixReference(model, prox) {
      const K = model.K;
      const eligible = (prox.eligible || []).filter(i => i >= 0 && i < K);
      const atMax = SCALE_SCRUB.proximityAt(model, RADIUS_MAX).matrix;
      const w = new Map(eligible.map(i => [i, eligible.reduce((s, j) =>
        s + atMax[i * K + j] + atMax[j * K + i], 0)]));
      const idx = eligible.slice().sort((a, b) => (w.get(b) - w.get(a)) || (a - b))
        .slice(0, prox.max_types || 60).sort((a, b) => a - b);
      return { idx, types: idx.map(i => (prox.levels || [])[i]),
               vals: idx.map(i => idx.map(j => atMax[i * K + j])), rMax: RADIUS_MAX,
               field: prox.field, label: prox.label || "Reached receptor+ cells" };
    },

    // The state at this._radius: the numbers (share, n reached, matrix) and
    // the legend that describes the painted map at that radius.
    _applyRadiusState() {
      const live = this._live, model = this._prox;
      if (!live || !model) return;
      live.r = this._radius;
      live.at = SCALE_SCRUB.proximityAt(model, live.r, live.buf);
      const lut = live.lut;
      const color = d => {
        if (!(d <= live.r)) return PROXIMITY_GREY;
        const t = 1 - d / live.r;
        return lut[Math.round((t < 0 ? 0 : t > 1 ? 1 : t) * (PROXIMITY_LUT_N - 1))];
      };
      this._paintScale = { lo: 0, hi: live.r, color, unit: this._units(),
        label: "Distance to nearest ligand+ cell" };
    },

    // ONE frame of a radius scrub: numbers, readout, legend, matrix, curve,
    // and the map if it is the one on the canvas. No request, ever.
    _applyRadius() {
      if (!this._live || !this._result || this._result.statistic !== "exposure") return;
      this._applyRadiusState();
      this._renderLive();
      this._refreshPaintIfShowing();
    },

    // Co-variation, t = value / hi in [-1, 1]. The colormaps are sequential,
    // so the value runs along the chosen one: the strongest cell against the
    // trend at its low end, zero in its middle, the strongest with the trend
    // at its top. Most cells sit near zero, and zero has to read as "no
    // signal" rather than as the middle colour washed over the whole tissue,
    // so opacity carries |t|: a near-zero cell is faint, the way the Genes
    // tab draws a cell that does not express, and builds to the Genes tab's
    // alpha for a full value. The colorbar samples this same function,
    // opacity included.
    _signedColor(t) {
      t = t > 1 ? 1 : t < -1 ? -1 : (t === t ? t : 0);
      const c = (typeof GENE_CMAP !== "undefined")
        ? GENE_CMAP.color(0.5 + 0.5 * t, this._cmap) : [128, 128, 128];
      const m = Math.pow(Math.abs(t), SIGNED_GAMMA);
      return [c[0], c[1], c[2], Math.round(ZERO_ALPHA + (SIGNAL_ALPHA - ZERO_ALPHA) * m)];
    },

    // An unsigned score, t = value / hi in [0, 1]: along the colormap from its
    // low end, faint near zero as the signed map is.
    _unsignedColor(t) {
      t = t > 1 ? 1 : t < 0 ? 0 : (t === t ? t : 0);
      const c = (typeof GENE_CMAP !== "undefined")
        ? GENE_CMAP.color(t, this._cmap) : [128, 128, 128];
      const m = Math.pow(t, SIGNED_GAMMA);
      return [c[0], c[1], c[2], Math.round(ZERO_ALPHA + (SIGNAL_ALPHA - ZERO_ALPHA) * m)];
    },

    // LIANA+'s three local categories: high-high at the colormap's top, one
    // high and one low at its middle, low-low faint grey.
    _categoryColors() {
      const top = (typeof GENE_CMAP !== "undefined") ? GENE_CMAP.color(1, this._cmap) : [230, 230, 230];
      const mid = (typeof GENE_CMAP !== "undefined") ? GENE_CMAP.color(0.5, this._cmap) : [128, 128, 128];
      return { 1: [top[0], top[1], top[2], SIGNAL_ALPHA], [-1]: [mid[0], mid[1], mid[2], 150],
               0: [125, 125, 135, ZERO_ALPHA] };
    },

    // Proximity, t = 1 - distance / radius: a receiver next to its source at
    // the top of the colormap, one at the edge of reach at its low end — more
    // reach reads brighter, as more expression does in the Genes tab.
    _proximityColor(t) {
      const c = (typeof GENE_CMAP !== "undefined")
        ? GENE_CMAP.color(Math.max(0, Math.min(1, t)), this._cmap) : [128, 128, 128];
      return [c[0], c[1], c[2], SIGNAL_ALPHA];
    },

    // The Colormap control. It changes how the result is DRAWN, never the
    // result: the map (when it is the one on the canvas), both scales and the
    // heatmap are redrawn from what is already here, with no request. An id
    // that is not one of the Genes tab's maps is refused.
    setColormap(id) {
      const valid = typeof GENE_CMAP !== "undefined" && GENE_CMAP.has(id);
      const changed = valid && id !== this._cmap;
      if (changed) this._cmap = id;
      const sel = this._panel && this._panel.querySelector(".lr-cmap");
      if (sel && sel.value !== this._cmap) sel.value = this._cmap;
      if (!changed) return this._cmap;           // nothing to redraw
      if (this._live) {
        this._live.lut = this._proximityLut();
        this._applyRadiusState();
      }
      if (this._result && this._result.statistic === "morans" && this._cov.cats) this._buildPaint(this._result);
      this._renderDetail();
      this._refreshPaintIfShowing();
      return this._cmap;
    },

    _fmtValue(v) {
      if (!Number.isFinite(v)) return "n/a";
      if (v === 0) return "0";
      return Math.abs(v) < 0.001 || Math.abs(v) >= 10000 ? v.toExponential(2) : Number(v.toPrecision(3)).toString();
    },

    // The scale and the painter sample the SAME function, including alpha.
    // One line: low end, the ramp, high end (with its unit); what the ramp
    // measures is the tooltip.
    _scaleHTML(scale) {
      if (scale.categories) {
        const css = c => `rgba(${c[0]},${c[1]},${c[2]},${(c[3] ?? 255) / 255})`;
        const keys = { 1: "high_high", [-1]: "mixed", 0: "low_low" };
        const n = (code) => scale.counts && Number.isFinite(scale.counts[keys[code]])
          ? ` <span class="lr-cat-n">${scale.counts[keys[code]].toLocaleString("en-US")}</span>` : "";
        return `<div class="lr-cat-legend" title="${escapeHtml(scale.label)}">` +
          (scale.name ? `<span class="lr-scale-name">${escapeHtml(scale.name)}</span>` : "") +
          CATEGORY_NAMES.map(([code, name]) =>
            `<span class="lr-cat"><span class="lr-cat-swatch" style="background:${css(scale.colors[code])}"></span>` +
            `${escapeHtml(name)}${n(code)}</span>`).join("") + `</div>`;
      }
      const stops = Array.from({ length: 41 }, (_, i) => {
        const c = scale.color(scale.lo + (scale.hi - scale.lo) * i / 40);
        return `rgba(${c[0]},${c[1]},${c[2]},${(c[3] ?? 255) / 255}) ${i * 2.5}%`;
      });
      const unit = scale.unit ? ` ${escapeHtml(scale.unit)}` : "";
      const name = scale.name ? `<span class="lr-scale-name">${escapeHtml(scale.name)}</span>` : "";
      return `<div class="lr-scale${scale.name ? " lr-scale-named" : ""}" title="${escapeHtml(scale.label)}">` + name +
        `<span class="lr-scale-lo">${this._fmtValue(scale.lo)}</span>` +
        `<span class="lr-scale-gradient" style="background:linear-gradient(to right,${stops.join(",")})"></span>` +
        `<span class="lr-scale-hi">${this._fmtValue(scale.hi)}${unit}</span></div>`;
    },

    // A map already on the canvas must follow what the panel now says:
    // switching statistic must not leave the PREVIOUS one painted, with the
    // panel reporting Moran's R while the canvas still shows the proximity
    // map. A new colormap comes through here too.
    //
    // Deliberately narrower than _applyPaintIfOwned: it fires only when this tab
    // ALREADY owns the colouring, never merely because the tab is active.
    // Scoring a pair is not a request to take the canvas -- "Paint this pair" is.
    _refreshPaintIfShowing() {
      if (!this._paintFn || typeof VIEWER === "undefined") return false;
      if (typeof TABS === "undefined" || TABS.paintingId !== PAINT_KEY) return false;
      VIEWER.setPaint(PAINT_KEY, this._paintFn);
      return true;
    },

    _applyPaintIfOwned() {
      if (!this._paintFn || typeof VIEWER === "undefined") return false;
      const owns = typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY;
      const onTab = typeof TABS !== "undefined" && TABS.activeId === PAINT_KEY;
      if (!owns && !onTab) return false;
      VIEWER.setPaint(PAINT_KEY, this._paintFn);
      return true;
    },
    applyPaintIfOwned() { return this._applyPaintIfOwned(); },

    // ---- wiring -----------------------------------------------------------
    _wire() {
      const p = this._panel;
      // Senders and receivers: the cell types, or a coarser level of their
      // hierarchy (HIERARCHY.cellTypeLevels), coarse -> fine with the cell
      // types last, as the Types tab's Color by lists them. A level is its
      // own ranking, so a change starts the pairs over.
      const levelRow = p.querySelector(".lr-level-row");
      const levelSel = p.querySelector(".lr-level");
      const meta = (this._ctx && this._ctx.meta) || null;
      const levels = meta && typeof HIERARCHY !== "undefined" ? HIERARCHY.cellTypeLevels(meta) : [];
      if (levelRow && levelSel && levels.length) {
        const model = HIERARCHY.model(meta, "cell_types");
        levelSel.innerHTML = levels.map(L =>
          `<option value="${escapeHtml(L.field)}">${escapeHtml(L.name)}</option>`).join("")
          + `<option value="">${escapeHtml(model ? HIERARCHY.levelName(model, model.depth) : "Cell types")}</option>`;
        if (!levels.some(L => L.field === this._level)) this._level = null;
        levelSel.value = this._level || "";
        levelRow.hidden = false;
        levelSel.onchange = () => {
          const next = levelSel.value || null;
          if (next === this._level) return;
          this._level = next;
          this._reqToken++;
          this._pairs = null; this._summary = null; this._selected = null;
          this._result = null; this._error = null; this._loading = false;
          this._renderAll();
          this._loadPairs();
        };
      } else {
        this._level = null;
        if (levelRow) levelRow.hidden = true;
      }
      for (const [sel, key] of [[".lr-search-lig", "_fLig"],
                                [".lr-search-rec", "_fRec"]]) {
        const input = p.querySelector(sel);
        if (input) input.oninput = () => {
          this[key] = input.value; this._rowsShown = ROWS_SHOWN; this._renderList();
        };
      }
      p.querySelectorAll(".lr-sort-btn").forEach(btn => {
        btn.onclick = () => {
          if (this._sort === btn.dataset.sort) return;
          this._sort = btn.dataset.sort;
          this._rowsShown = ROWS_SHOWN;
          this._syncSortButtons();
          this._renderList();
          const list = p.querySelector(".lr-pair-list");
          if (list) list.scrollTop = 0;
        };
      });
      this._syncSortButtons();
      p.querySelector(".lr-more").onclick = () => { this._rowsShown += ROWS_SHOWN; this._renderList(); };
      p.querySelector(".lr-retry").onclick = () => this._loadPairs();
      const limit = p.querySelector(".lr-matrix-limit");
      limit.value = String(this._matrixLimit);
      limit.onchange = () => { this._matrixLimit = +limit.value; this._drawMatrix(); };
      p.querySelector(".lr-clear").onclick = () => {
        this._reqToken++; this._loading = false; this._error = null; this._paintScale = null;
        if (this._scrub) this._scrub.cancel();
        const wasShowing = typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY;
        this._selected = null; this._result = null; this._paintFn = null;
        this._cellValues = null; this._prox = null; this._live = null; this._cats = null; this._picking = false;
        // Clearing the pair clears its map too, if that map was the one on
        // screen — a canvas still coloured by a pair the panel no longer names
        // is worse than a plain silhouette.
        if (wasShowing && typeof VIEWER !== "undefined") VIEWER.setPaint(PAINT_KEY, null);
        this._renderAll();
      };
      p.querySelector(".lr-change").onclick = () => {
        this._picking = !this._picking;
        this._renderList();
        if (this._picking) {
          const input = p.querySelector(".lr-search-lig");
          if (input && input.focus) input.focus();
        }
      };
      p.querySelectorAll(".lr-stat-btn").forEach(btn => {
        btn.onclick = () => {
          const want = btn.dataset.stat;
          if (this._statistic === want) return;   // absolute, never a toggle
          this._statistic = want;
          this._syncStatButtons();
          this._score();
        };
      });
      // Co-variation settings. A change asks again for the pair on screen;
      // the server keeps everything the setting does not change, so only
      // that is recomputed. Categories only repaint. The handlers read
      // this._cov when they run: a dataset switch or a restore replaces it.
      const rescore = () => { if (this._selected && this._statistic === "morans") this._score(); };
      const number = (sel, ok, apply, shown) => {
        const el = p.querySelector(sel);
        if (!el) return;
        el.onchange = () => {
          const v = Number(el.value);
          if (!ok(v)) { el.value = shown(); return; }
          if (apply(v) !== false) rescore();
        };
      };
      p.querySelectorAll(".lr-graph-btn").forEach(btn => {
        btn.onclick = () => {
          if (this._cov.graph === btn.dataset.graph) return;
          this._cov.graph = btn.dataset.graph;
          this._syncCovControls();
          rescore();
        };
      });
      number(".lr-k", v => Number.isInteger(v) && v >= 1 && v <= 50,
        v => { if (v === this._cov.k) return false; this._cov.k = v; }, () => String(this._cov.k));
      number(".lr-cutoff", v => Number.isFinite(v) && v >= 0 && v < 1,
        v => { if (v === this._cov.cutoff) return false; this._cov.cutoff = v; }, () => String(this._cov.cutoff));
      number(".lr-nz", v => Number.isFinite(v) && v >= 0 && v < 100,
        v => { const f = Math.round(v * 10) / 1000; if (f === this._cov.nzProp) return false; this._cov.nzProp = f; },
        () => String(Math.round(this._cov.nzProp * 1000) / 10));
      const kernel = p.querySelector(".lr-kernel");
      if (kernel) kernel.onchange = () => { this._cov.kernel = kernel.value; rescore(); };
      const bw = p.querySelector(".lr-bw");
      if (bw) {
        // The label follows the thumb; the request waits for its release.
        bw.oninput = () => { const v = this._bwFromSlider(+bw.value); if (v) { this._cov.bandwidth = v; this._syncBwLabel(); } };
        bw.onchange = () => { const v = this._bwFromSlider(+bw.value); if (v) { this._cov.bandwidth = v; this._syncBwLabel(); rescore(); } };
      }
      const local = p.querySelector(".lr-local");
      if (local) local.onchange = () => { this._cov.local = local.value; rescore(); };
      const mask = p.querySelector(".lr-mask");
      if (mask) mask.onchange = () => { this._cov.mask = mask.checked; rescore(); };
      const cats = p.querySelector(".lr-cats");
      if (cats) cats.onchange = () => {
        this._cov.cats = cats.checked;
        if (this._result && this._result.statistic === "morans") {
          this._buildPaint(this._result);
          this._refreshPaintIfShowing();
          this._renderDetail();
        }
      };
      const perms = p.querySelector(".lr-perms");
      if (perms) perms.onchange = () => { this._cov.nPerms = +perms.value; rescore(); };
      const thresh = p.querySelector(".lr-thresh");
      if (thresh) thresh.onchange = () => {
        const v = Number(thresh.value);
        if (!(Number.isFinite(v) && v >= 0)) { thresh.value = String(this._thresh); return; }
        if (v === this._thresh) return;
        this._thresh = v;
        if (this._selected && this._statistic === "exposure") this._score();
      };
      this._syncCovControls();
      const radius = p.querySelector(".lr-radius");
      radius.value = String(this._radius);
      // Every tick re-derives the state at the new radius from the arrays
      // already here — one application per animation frame, no request. The
      // radius travels with the NEXT score request only so a server-side
      // reader of that response sees the same radius.
      radius.oninput = () => this._setRadius(+radius.value);
      // The curve is a second handle on the same radius: press anywhere on it
      // and drag, and the playhead follows the pointer.
      const cdf = p.querySelector(".lr-cdf");
      if (cdf) {
        let dragging = false;
        cdf.onpointerdown = (e) => {
          if (!this._cdfGeom) return;
          dragging = true;
          try { cdf.setPointerCapture(e.pointerId); } catch (_) { /* synthetic event */ }
          this._scrubFromPointer(e);
        };
        cdf.onpointermove = (e) => { if (dragging) this._scrubFromPointer(e); };
        cdf.onpointerup = cdf.onpointercancel = () => { dragging = false; };
      }
      p.querySelector(".lr-paint").onclick = () => {
        if (!this._paintFn) return;
        VIEWER.setPaint(PAINT_KEY, this._paintFn);
      };
      // Shows the choice this tab already holds: a rebuilt panel or a new
      // dataset opens on the map the user last chose, as the Genes tab does.
      const cmap = p.querySelector(".lr-cmap");
      if (cmap) {
        cmap.value = this._cmap;
        cmap.onchange = () => this.setColormap(cmap.value);
      }
    },

    _units() {
      return (this._ctx && this._ctx.meta && this._ctx.meta.spatial
              && this._ctx.meta.spatial.units) || "px";
    },

    _radiusLabel() { return `${this._radius} ${this._units()}`; },

    // The one way the radius changes: slider, curve or code. The label moves
    // at once; everything derived from the radius follows on the next frame.
    _setRadius(value) {
      const v = Math.max(RADIUS_MIN, Math.min(RADIUS_MAX, Math.round(value / RADIUS_STEP) * RADIUS_STEP));
      if (!Number.isFinite(v)) return;
      this._radius = v;
      const p = this._panel;
      if (p) {
        const input = p.querySelector(".lr-radius");
        if (input && String(input.value) !== String(v)) input.value = String(v);
        const lbl = p.querySelector(".lr-radius-val");
        if (lbl) lbl.textContent = this._radiusLabel();
      }
      if (this._scrub) this._scrub.schedule(v);
      else this._applyRadius();
    },

    _scrubFromPointer(e) {
      const g = this._cdfGeom, cv = this._panel && this._panel.querySelector(".lr-cdf");
      if (!g || !cv) return;
      const box = cv.getBoundingClientRect();
      const x = (e.clientX - box.left) * (box.width ? g.width / box.width : 1);
      const f = (x - g.x0) / Math.max(1, g.x1 - g.x0);
      this._setRadius(f * g.xmax);
    },

    _syncSortButtons() {
      const p = this._panel; if (!p) return;
      p.querySelectorAll(".lr-sort-btn").forEach(btn => {
        const on = btn.dataset.sort === this._sort;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-checked", String(on));
      });
    },

    _syncStatButtons() {
      const p = this._panel; if (!p) return;
      p.querySelectorAll(".lr-stat-btn").forEach(btn => {
        const on = btn.dataset.stat === this._statistic;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-checked", String(on));
      });
      const row = p.querySelector(".lr-radius-row");
      if (row) row.hidden = this._statistic !== "exposure";
      const cov = p.querySelector(".lr-cov");
      if (cov) cov.hidden = this._statistic !== "morans";
      p.querySelector(".lr-radius-val").textContent = this._radiusLabel();
    },

    // ---- render -----------------------------------------------------------
    _renderAll() { this._renderStatus(); this._renderList(); this._renderDetail(); },

    _renderStatus() {
      const p = this._panel; if (!p) return;
      const el = p.querySelector(".lr-status");
      p.querySelector(".lr-retry").hidden = !this._error || !!this._pairs || this._loading;
      el.title = "";
      if (this._loading && !this._pairs) { el.textContent = "Ranking pairs…"; return; }
      if (this._error && !this._pairs) {
        el.textContent = "Pairs unavailable"; el.title = this._error; return;
      }
      const s = this._summary;
      // Read defensively: a summary missing a count degrades to nothing
      // rather than throwing and leaving the whole tab blank.
      const num = (v) => (Number.isFinite(v) ? v.toLocaleString("en-US") : null);
      if (!s) { el.textContent = ""; return; }
      const measurable = num(s.measurable), total = num(s.resource_total);
      // Sections of different gene panels (backend/lr.py): pairs needing a
      // gene some analysed section did not measure are left out, and counted.
      const lost = num(s.not_measured);
      el.textContent = (measurable == null || total == null) ? ""
        : `${measurable} of ${total} pairs` + (lost && s.not_measured > 0
          ? ` · ${lost} left out (a gene not measured in every section)` : "")
          + (this._scope ? ` · ${this._scope}` : "");
      if (s.resource) el.title = s.resource;
    },

    // "+" on the ranked list itself.
    _mountPairsAdd() {
      const p = this._panel; if (!p) return;
      // The ranked list itself (every pair the filters let through), as a
      // table in uns; a list has no picture of its own.
      if (typeof EXPORT_ADD !== "undefined") {
        EXPORT_ADD.plot(p.querySelector(".lr-section") || p, {
          id: "lr.pairs", tab: "lr", label: "the ranked pairs",
          slot: ".lr-count-actions",
          key: () => (this._pairs && this._pairs.length) ? `lr.pairs:${this._datasetName || ""}:${this._fLig}:${this._fRec}:${this._filtered().length}` : null,
          title: () => `L–R pairs · ${this._filtered().length} ranked`,
          data: () => ({ tables: [{ name: "lr_ranked_pairs",
            columns: ["ligand", "receptor", "sender", "receiver", "score", "pct_ligand", "pct_receptor"],
            rows: this._filtered().map(pr => [pr.ligand, pr.receptor, pr.sender || "", pr.receiver || "", pr.score != null ? pr.score : (pr.value != null ? pr.value : null), pr.pct_ligand != null ? pr.pct_ligand : null, pr.pct_receptor != null ? pr.pct_receptor : null]) }] }),
          params: () => ({ ligand_filter: this._fLig || "", receptor_filter: this._fRec || "", pairs: this._filtered().length }),
          state: () => ({ fLig: this._fLig || "", fRec: this._fRec || "" }),
          restore: async (st) => {
            this._fLig = st.fLig || ""; this._fRec = st.fRec || "";
            const a = p.querySelector(".lr-search-lig"), b = p.querySelector(".lr-search-rec");
            if (a) a.value = this._fLig; if (b) b.value = this._fRec;
            this._picking = true; this._rowsShown = ROWS_SHOWN; this._renderList();
          },
        });
      }
    },

    _renderList() {
      this._mountPairsAdd();
      const p = this._panel; if (!p) return;
      // The picker folds away while a pair is shown, unless "Change" reopened it.
      const section = p.querySelector(".lr-section");
      if (section) section.hidden = !!this._selected && !this._picking;
      const change = p.querySelector(".lr-change");
      if (change) {
        change.classList.toggle("active", !!this._picking);
        change.setAttribute("aria-expanded", String(!!this._picking));
      }
      const list = p.querySelector(".lr-pair-list");
      const count = p.querySelector(".lr-count");
      const more = p.querySelector(".lr-more");
      more.hidden = true;
      if (!this._pairs) { list.innerHTML = ""; count.textContent = ""; return; }
      const all = this._filtered();
      const shown = all.slice(0, this._rowsShown);
      const filtered = !!(this._fLig.trim() || this._fRec.trim());
      const n = all.length.toLocaleString("en-US");
      count.textContent = all.length > shown.length ? `${shown.length} of ${n}`
        : filtered ? `${n} match${all.length === 1 ? "" : "es"}`
        : `${n} pair${all.length === 1 ? "" : "s"}`;
      more.hidden = all.length <= shown.length;
      if (!all.length) count.textContent = "No match";
      // The bar draws what the list is sorted on, against the largest of ALL
      // the pairs, so a search does not rescale it.
      const barOf = (SORTS[this._sort] || SORTS.default).bar;
      const max = this._pairs.reduce((m, q) => Math.max(m, q[barOf] || 0), 0) || 1;
      list.innerHTML = "";
      for (const pr of shown) {
        const li = document.createElement("li");
        li.className = "lr-pair-row";
        const sel = this._selected &&
          this._selected.ligand === pr.ligand && this._selected.receptor === pr.receptor;
        if (sel) li.classList.add("selected");
        const w = Math.max(2, Math.round(100 * (pr[barOf] || 0) / max));
        li.innerHTML =
          `<span class="lr-names"><span class="lr-lig">${escapeHtml(pr.ligand)}</span>` +
          `<span class="lr-arrow" aria-hidden="true">→</span>` +
          `<span class="lr-rec">${escapeHtml(pr.receptor)}</span></span>` +
          `<span class="lr-bar" aria-hidden="true"><span style="width:${w}%"></span></span>` +
          `<span class="lr-where">${escapeHtml(pr.sender || "Undetected")} → ${escapeHtml(pr.receiver || "Undetected")}</span>` +
          (pr.low_expression ? '<span class="lr-low">Low expression</span>' : "");
        li.title = `${pr.sender || "undetected"} → ${pr.receiver || "undetected"} · ` +
          `${(pr.pct_l * 100).toFixed(0)}% / ${(pr.pct_r * 100).toFixed(0)}% · ` +
          `specificity ${this._fmtValue(pr.score)} · expression ${this._fmtValue(pr.expression)}`;
        li.onclick = () => {
          this._selected = { ligand: pr.ligand, receptor: pr.receptor };
          this._picking = false;
          this._renderList();
          this._score();
        };
        if (typeof pvListRow === "function") pvListRow(li, !!sel);
        list.appendChild(li);
      }
      if (typeof pvSyncRoving === "function") pvSyncRoving(list);
    },

    _renderDetail() {
      const p = this._panel; if (!p) return;
      const box = p.querySelector(".lr-detail");
      box.hidden = !this._selected;
      const legend = p.querySelector(".lr-map-legend");
      legend.hidden = !this._result || !this._paintScale;
      this._drawMatrix();
      this._drawCdf();
      if (!this._selected) return;
      p.querySelector(".lr-pair-name").innerHTML =
        `<span class="lr-lig">${escapeHtml(this._selected.ligand)}</span>` +
        `<span class="lr-arrow" aria-hidden="true">→</span>` +
        `<span class="lr-rec">${escapeHtml(this._selected.receptor)}</span>`;
      this._syncStatButtons();
      const out = p.querySelector(".lr-readout");
      const paint = p.querySelector(".lr-paint");
      if (this._loading) { out.innerHTML = '<span class="lr-sub">Scoring…</span>'; paint.disabled = true; return; }
      if (this._error) {
        const short = SHORT_ERRORS[this._errorCode] || "Cannot score this pair";
        out.innerHTML = `<span class="lr-err" role="alert" title="${escapeHtml(this._error)}">${escapeHtml(short)}</span>`;
        paint.disabled = true; return;
      }
      const r = this._result;
      if (!r) { out.innerHTML = ""; paint.disabled = true; return; }
      const s = r.summary;
      paint.disabled = !this._paintFn;
      if (this._paintScale) legend.innerHTML = this._scaleHTML({ ...this._paintScale, name: "Map" });
      if (r.statistic === "morans") {
        const z = Number.isFinite(Number(s.z)) ? Number(s.z).toFixed(1) : "n/a";
        const how = [s.pval_method === "permutation" ? `${Number(s.n_perms).toLocaleString("en-US")}&nbsp;perm.` : "",
                     s.mask_negatives ? "one-sided" : ""].filter(Boolean).join(", ");
        out.innerHTML =
          `<div class="lr-big" title="Bivariate Moran's R">${s.score.toFixed(4)}</div>` +
          `<div class="lr-sub">R · z&nbsp;${z} · <span class="lr-p">p&nbsp;${this._fmtP(s.pval).replace(" ", "&nbsp;")}</span>` +
          (how ? ` (${how})` : "") + `</div>`;
      } else {
        out.innerHTML = this._proximityReadout();
      }
    },

    // The readout at the CURRENT radius, from the scrub state — the same
    // numbers /api/lr_score would return for that radius, with the n behind
    // the share.
    _proximityReadout() {
      const r = this._result, live = this._live, model = this._prox;
      if (!r || !live || !live.at || !model) return "";
      const at = live.at, u = escapeHtml(this._units());
      const num = (v) => v.toLocaleString("en-US");
      const median = model.median;
      return `<div class="lr-big">${(at.share * 100).toFixed(1)}%</div>` +
        `<div class="lr-sub"><span class="lr-n" title="receptor+ cells reached">` +
        `${num(at.nReached)}/${num(at.nRec)}</span>` +
        (median != null ? ` · median&nbsp;${median.toFixed(0)}&nbsp;${u}` : "") + `</div>`;
    },

    // Per scrub frame: only what the radius changes. The detail box, the
    // buttons and the list are left alone.
    _renderLive() {
      const p = this._panel; if (!p || !this._live) return;
      const out = p.querySelector(".lr-readout");
      if (out && !this._loading && !this._error) out.innerHTML = this._proximityReadout();
      const legend = p.querySelector(".lr-map-legend");
      if (legend && this._paintScale && !legend.hidden) legend.innerHTML = this._scaleHTML({ ...this._paintScale, name: "Map" });
      this._drawMatrix();
      this._drawCdf();
    },

    _fmtP(v) {
      if (v == null) return "n/a";
      if (v === 0) return "< 1e-300";
      return v < 1e-4 ? v.toExponential(1) : v.toFixed(4);
    },

    // What the matrix shows. Co-variation: the server's matrix, with its
    // selection and colour scale taken from its own values. Proximity: the
    // counts AT the current radius, over populations and a colour scale fixed
    // at the slider's maximum (see _matrixReference) so a scrub fills the
    // squares in rather than re-normalising them every frame.
    // The heatmap's "?" for the measure on screen. Co-variation's heatmap is
    // the split of Moran's R whatever the Map shows, since R is the score that
    // splits into senders and receivers; another map score is named first.
    _matrixHelp() {
      const r = this._result;
      if (r && r.statistic === "exposure") return MATRIX_HELP.exposure;
      const local = (r && r.summary && r.summary.local) || this._cov.local;
      if (!local || local === "contribution") return MATRIX_HELP.morans;
      const name = (LOCAL_SCORES.find(([v]) => v === local) || [local, local])[1];
      return `The map shows the ${name} score of each cell; this heatmap stays on Moran's R, `
        + "the score that splits into senders and receivers. " + MATRIX_HELP.morans;
    },

    _matrixView() {
      const r = this._result;
      if (!r) return null;
      if (r.statistic === "exposure") {
        const live = this._live;
        if (!live || !live.at || !live.ref || !this._prox) return null;
        const ref = live.ref, K = this._prox.K, m = live.at.matrix;
        return { types: ref.types, vals: ref.idx.map(i => ref.idx.map(j => m[i * K + j])),
                 basis: ref.vals, field: ref.field, label: ref.label, signed: false,
                 r: live.r, rMax: ref.rMax };
      }
      if (!r.matrix || !r.matrix.cell_types || !r.matrix.cell_types.length) return null;
      return { types: r.matrix.cell_types, vals: r.matrix.values, basis: r.matrix.values,
               field: r.matrix.field, label: r.matrix.label, signed: r.statistic === "morans",
               r: null, rMax: null };
    },

    // Canvas uses CSS-pixel coordinates and redraws on panel width changes.
    // The plot always fits the panel's width: names label the two axes while
    // a row is tall enough to read one, and below that the type colours alone
    // do (the tooltip names the square). "Top 8" fits a sidebar with room to
    // spare; "All" shrinks rather than scrolls.
    _drawMatrix() {
      const p = this._panel; if (!p) return;
      // "+" (EXPORT_ADD.plot): sender × receiver as a table (and the ranked
      // pairs), the heatmap as the picture, pair / measure / radius as what
      // Open puts back. The measure names the item and its matrix table, so
      // the two measures of one pair are two names in the folder and the file.
      if (typeof EXPORT_ADD !== "undefined") {
        const measure = () => this._statistic === "exposure" ? "proximity" : "co-vary";
        EXPORT_ADD.plot(p, {
          id: "lr.matrix", tab: "lr", label: "this pair's matrix",
          slot: ".lr-detail-actions",
          key: () => { const mv = this._matrixView(); return (mv && mv.types.length && this._selected) ? `lr:${this._selected.ligand}:${this._selected.receptor}:${this._statistic}:${mv.r != null ? mv.r : ""}:${this._settingsKey()}` : null; },
          title: () => `L–R ${measure()} · ${this._selected.ligand} → ${this._selected.receptor}`,
          data: () => {
            const mv = this._matrixView(), rows = [];
            mv.types.forEach((a, i) => mv.types.forEach((b, j) => { const v = mv.vals[i] && mv.vals[i][j]; if (v != null) rows.push([a, b, v]); }));
            const pairs = (this._pairs || []).slice(0, 200).map(pr => [pr.ligand, pr.receptor, pr.sender || "", pr.receiver || "", pr.score != null ? pr.score : (pr.value != null ? pr.value : null), pr.pct_l, pr.pct_r]);
            // The value of every cell for this pair (what the map paints), when there is one.
            const columns = [];
            const cv = this._cellValues, sel = this._selected;
            if (cv && VIEWER.meta && cv.length === VIEWER.meta.n_cells) {
              const slug = (x) => String(x).replace(/[^A-Za-z0-9]+/g, "_").toLowerCase();
              const stem = `lr_${slug(sel.ligand)}_${slug(sel.receptor)}`;
              const local = this._statistic === "morans" ? this._cov.local : null;
              const suffix = !local || local === "contribution" ? this._statistic
                : local === "morans" ? "local_morans" : local;
              columns.push({ name: `${stem}_${suffix}`, type: "float", values: cv });
              const cats = this._cats;
              if (this._statistic === "morans" && this._cov.cats && cats && cats.length === cv.length) {
                const names = CATEGORY_NAMES.map(([, name]) => name);
                const nameOf = new Map(CATEGORY_NAMES.map(([code, name]) => [code, name]));
                columns.push({ name: `${stem}_categories`, type: "category", categories: names, values: cats,
                               keepOrder: true, format: (i) => nameOf.get(cats[i]) || "" });
              }
            }
            return { columns, tables: [{ name: `lr_matrix_${measure().replace("-", "_")}`, columns: ["sender", "receiver", mv.label || "value"], rows },
                              { name: "lr_pairs", columns: ["ligand", "receptor", "sender", "receiver", "score", "pct_ligand", "pct_receptor"], rows: pairs }] };
          },
          picture: () => p.querySelector(".lr-matrix"),
          params: () => ({ ligand: this._selected.ligand, receptor: this._selected.receptor, measure: this._statistic, radius: this._statistic === "exposure" ? this._radius : null, types_shown: this._matrixLimit,
                           ...(this._statistic === "morans" ? { ...this._covBody(), categories: this._cov.cats } : { thresh: this._thresh }) }),
          state: () => ({ ligand: this._selected.ligand, receptor: this._selected.receptor, statistic: this._statistic, radius: this._radius, limit: this._matrixLimit,
                          cov: { ...this._cov }, thresh: this._thresh }),
          restore: async (st) => {
            if (st.cov) this._cov = { ...COV_DEFAULTS, ...st.cov };
            if (Number.isFinite(st.thresh)) this._thresh = st.thresh;
            this._syncCovControls();
            const stat = st.statistic && p.querySelector(`.lr-stat-btn[data-stat="${st.statistic}"]`);
            if (stat && !stat.classList.contains("active")) stat.click();
            const rad = p.querySelector(".lr-radius");
            if (rad && Number.isFinite(st.radius) && +rad.value !== st.radius) { rad.value = st.radius; rad.dispatchEvent(new Event("input", { bubbles: true })); }
            if (st.ligand && st.receptor) {
              this._selected = { ligand: st.ligand, receptor: st.receptor };
              this._picking = false;
              if (typeof this._renderList === "function") this._renderList();
              await this._score();
            }
            if (p.scrollIntoView) p.scrollIntoView({ block: "start" });
          },
        });
      }
      const wrap = p.querySelector(".lr-matrix-wrap");
      const cv = p.querySelector(".lr-matrix");
      const tip = p.querySelector(".lr-matrix-tip");
      const mv = this._matrixView();
      if (!mv || !mv.types.length) {
        tip.hidden = true; wrap.hidden = true; this._matrixPtr = null; this._matrixGeom = null; return;
      }
      wrap.hidden = false;
      globalThis.PARAM_HELP?.set(p.querySelector(".lr-matrix-help"), this._matrixHelp());
      const types = mv.types, vals = mv.vals, basis = mv.basis;
      const weight = types.map((_, i) => types.reduce((sum, _, j) =>
        sum + Math.abs(basis[i][j] || 0) + Math.abs(basis[j][i] || 0), 0));
      const order = types.map((_, i) => i).sort((a, b) => (weight[b] - weight[a]) || (a - b))
        .slice(0, this._matrixLimit || types.length).sort((a, b) => a - b);
      const K = order.length;
      const meta = this._ctx.meta;
      const cats = meta.extra_categorical || [];
      const field = cats.find(c => c.name === mv.field) ||
        cats.find(c => c.name === "cell_type_idx" || (meta.celltype_obs && c.source_obs === meta.celltype_obs)) || cats[0];
      const colors = { ...(field?.name === "cell_type_idx" ? meta.cell_type_colors : {}), ...(field?.colors || {}) };
      const width = Math.max(120, Math.floor(wrap.getBoundingClientRect().width || 280));
      const ctx = cv.getContext("2d");
      const theme = typeof getComputedStyle === "function" ? getComputedStyle(p) : null;
      const tok = (name, fb) => (theme && theme.getPropertyValue(name).trim()) || fb;
      const ink = tok("--text-primary", "#cccccc");
      const muted = tok("--text-muted", "#8085a8");
      const font = tok("--font-sans", "sans-serif");
      const mono = tok("--font-mono", "monospace");
      // Geometry: a colour strip per type on both axes; names beside them
      // while a row is at least 11 px tall.
      const STRIP = 6, GAP = 4, FONT = 10;
      ctx.font = `${FONT}px ${font}`;
      let longest = 0;
      for (const i of order) longest = Math.max(longest, ctx.measureText(String(types[i])).width);
      let rowW = Math.min(Math.round(width * 0.34), Math.ceil(longest) + 4);
      let colH = Math.min(64, Math.ceil(longest) + 4);
      let pitch = (width - rowW - STRIP - GAP - 2) / K;
      const named = pitch >= 11;
      if (!named) { rowW = 0; colH = 0; pitch = (width - STRIP - GAP - 2) / K; }
      const x0 = rowW + STRIP + GAP, y0 = colH + STRIP + GAP;
      const height = Math.ceil(y0 + K * pitch + 2);
      const DPR = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
      cv.width = Math.round(width * DPR); cv.height = Math.round(height * DPR);
      cv.style.width = width + "px"; cv.style.height = height + "px";
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.clearRect(0, 0, width, height);
      this._matrixGeom = { width, height, x0, y0, pitch, K, named, rowW, colH, strip: STRIP };
      const signed = mv.signed;
      let hi = 0;
      for (const i of order) for (const j of order) hi = Math.max(hi, Math.abs(basis[i][j] || 0));
      const domain = hi || 1;
      const color = v => signed ? this._signedColor(v / domain) :
        this._proximityColor(v / domain);
      const cssColor = c => `rgba(${c[0]},${c[1]},${c[2]},${(c[3] ?? 255) / 255})`;
      // A value printed on a square takes the ink that reads on THAT square:
      // the square composited over the panel, then dark or light by its
      // luminance. The maps start near black, so the theme's own ink — dark
      // in the light theme — would vanish on the darkest squares.
      const hexRgb = (s, fb) => {
        const m = /^#([0-9a-f]{6})$/i.exec(String(s).trim());
        return m ? [0, 2, 4].map(k => parseInt(m[1].slice(k, k + 2), 16)) : fb;
      };
      // Unreadable as #rrggbb: the theme's ground, told by its ink.
      const inkRgb = hexRgb(ink, [204, 204, 204]);
      const ground = hexRgb(tok("--bg-secondary", ""),
        inkRgb[0] * 0.299 + inkRgb[1] * 0.587 + inkRgb[2] * 0.114 < 128 ? [236, 237, 243] : [20, 22, 32]);
      const labelInk = c => {
        const a = (c[3] ?? 255) / 255;
        const lum = [0.299, 0.587, 0.114].reduce((s, w, k) => s + w * (c[k] * a + ground[k] * (1 - a)), 0);
        return lum > 145 ? "#161616" : "#f2f3f7";
      };
      const fit = (label, maxW) => {
        let text = String(label);
        if (ctx.measureText(text).width <= maxW) return text;
        while (text.length > 1 && ctx.measureText(text + "…").width > maxW) text = text.slice(0, -1);
        return text + "…";
      };
      const inset = pitch >= 4 ? 0.5 : 0;
      ctx.font = `${FONT}px ${font}`;
      order.forEach((i, a) => {
        const center = y0 + (a + 0.5) * pitch;
        // Metadata colors match the Types tab, independent of matrix ordering.
        ctx.fillStyle = colors[types[i]] || "#888888";
        ctx.fillRect(rowW, y0 + a * pitch + inset, STRIP, pitch - 2 * inset);
        ctx.fillRect(x0 + a * pitch + inset, colH, pitch - 2 * inset, STRIP);
        if (named) {
          ctx.fillStyle = ink; ctx.textAlign = "right"; ctx.textBaseline = "middle";
          ctx.fillText(fit(types[i], rowW - 4), rowW - 3, center);
          ctx.save(); ctx.translate(x0 + (a + 0.5) * pitch, colH - 3); ctx.rotate(-Math.PI / 2);
          ctx.textAlign = "left"; ctx.fillText(fit(types[i], colH - 4), 0, 0); ctx.restore();
        }
        order.forEach((j, b) => {
          const v = vals[i][j];
          ctx.fillStyle = cssColor(color(v));
          ctx.fillRect(x0 + b * pitch + inset, y0 + a * pitch + inset, pitch - 2 * inset, pitch - 2 * inset);
          if (pitch >= 48) {
            ctx.fillStyle = labelInk(color(v));
            ctx.textAlign = "center";
            ctx.fillText(this._fmtValue(v), x0 + (b + 0.5) * pitch, center);
          }
        });
      });
      // The two axes, named in the corner the labels leave free.
      if (named && rowW >= 56 && colH >= 26) {
        ctx.fillStyle = muted; ctx.font = `9px ${mono}`; ctx.textAlign = "left";
        ctx.textBaseline = "top"; ctx.fillText("receiver →", 0, 0);
        ctx.textBaseline = "bottom"; ctx.fillText("sender ↓", 0, colH);
      }
      const label = mv.label || (signed ? "Contribution to Moran’s R" : "Reached receptor+ cells");
      p.querySelector(".lr-matrix-legend").innerHTML = this._scaleHTML({
        lo: signed ? -hi : 0, hi, color, unit: signed ? "" : "cells",
        label: signed ? label : "Receptor+ cells reached, by source",
      });
      cv.setAttribute("aria-label", `${label}. Rows are senders, columns are receivers. ${order.map(i => types[i]).join(", ")}`);
      // The tooltip names the square under the pointer. It is re-evaluated
      // after every redraw — a scrub changes the value under a still pointer.
      const describe = (x, y) => {
        const b = Math.floor((x - x0) / pitch), a = Math.floor((y - y0) / pitch);
        if (a >= 0 && a < K && b >= 0 && b < K) {
          const v = vals[order[a]][order[b]];
          return `${types[order[a]]} → ${types[order[b]]}: ${this._fmtValue(v)}` +
            (mv.r == null ? "" : " cells");
        }
        if (x < x0 && a >= 0 && a < K) return `Sender: ${types[order[a]]}`;
        if (y < y0 && b >= 0 && b < K) return `Receiver: ${types[order[b]]}`;
        return null;
      };
      const show = () => {
        const ptr = this._matrixPtr;
        const text = ptr ? describe(ptr.x, ptr.y) : null;
        tip.hidden = !text;
        if (text) tip.textContent = text;
      };
      cv.onmousemove = e => {
        const box = cv.getBoundingClientRect();
        this._matrixPtr = { x: (e.clientX - box.left) * width / box.width,
                            y: (e.clientY - box.top) * height / box.height };
        show();
      };
      cv.onmouseleave = () => { this._matrixPtr = null; tip.hidden = true; };
      show();
    },

    // Share of receptor+ cells reached, against radius, from 0 to the
    // slider's maximum — the whole empirical CDF, with the playhead at the
    // current radius. Drawn from the same sorted distances the numbers come
    // from, so the playhead's dot IS the readout's share.
    _drawCdf() {
      const p = this._panel; if (!p) return;
      const cv = p.querySelector(".lr-cdf");
      if (!cv) return;
      const model = this._prox, live = this._live;
      const on = !!(model && live && live.at && this._result
                    && this._result.statistic === "exposure");
      cv.hidden = !on;
      if (!on) { this._cdfGeom = null; return; }
      const wrap = cv.parentNode || p;
      const width = Math.max(160, Math.floor((wrap.getBoundingClientRect
        ? wrap.getBoundingClientRect().width : 0) || 280));
      const height = CDF_HEIGHT;
      const DPR = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
      cv.width = Math.round(width * DPR); cv.height = Math.round(height * DPR);
      cv.style.width = width + "px"; cv.style.height = height + "px";
      const ctx = cv.getContext("2d");
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.clearRect(0, 0, width, height);
      const theme = typeof getComputedStyle === "function" ? getComputedStyle(p) : null;
      const tok = (name, fb) => (theme && theme.getPropertyValue(name).trim()) || fb;
      const accent = tok("--accent", "#6FE0BD");
      const ink = tok("--text-primary", "#e4e6f0");
      const sub = tok("--text-secondary", "#8e92b0");
      const rule = tok("--border", "#252840");
      const mono = tok("--font-mono", "monospace");
      const x0 = 32, x1 = width - 8, y0 = 6, y1 = height - 16;
      const xmax = RADIUS_MAX;
      const X = (r) => x0 + (x1 - x0) * Math.min(1, Math.max(0, r / xmax));
      const Y = (s) => y1 - (y1 - y0) * s;
      this._cdfGeom = { x0, x1, y0, y1, xmax, width, height };
      const u = this._units();
      ctx.font = `10px ${mono}`;
      ctx.lineWidth = 1;
      // Frame: 0 / 50 / 100 % rules and the three x ticks.
      ctx.strokeStyle = rule; ctx.fillStyle = sub;
      ctx.textAlign = "right"; ctx.textBaseline = "middle";
      for (const s of [0, 0.5, 1]) {
        ctx.beginPath(); ctx.moveTo(x0, Math.round(Y(s)) + 0.5); ctx.lineTo(x1, Math.round(Y(s)) + 0.5); ctx.stroke();
        ctx.fillText(`${Math.round(s * 100)}%`, x0 - 4, Y(s));
      }
      ctx.textBaseline = "top";
      for (const [f, align] of [[0, "left"], [0.5, "center"], [1, "right"]]) {
        ctx.textAlign = align;
        ctx.fillText(f === 1 ? `${xmax} ${u}` : `${Math.round(xmax * f)}`, X(xmax * f), y1 + 4);
      }
      // The curve: one sample per CSS pixel column, each an exact count.
      const cols = Math.max(2, Math.round(x1 - x0));
      const nRec = model.nRec || 1;
      const ys = new Float64Array(cols + 1);
      for (let c = 0; c <= cols; c++) ys[c] = Y(SCALE_SCRUB.reachedAt(model, xmax * c / cols) / nRec);
      ctx.beginPath();
      ctx.moveTo(x0, Y(0));
      for (let c = 0; c <= cols; c++) ctx.lineTo(x0 + c, ys[c]);
      ctx.lineTo(x1, Y(0));
      ctx.closePath();
      ctx.globalAlpha = 0.16; ctx.fillStyle = accent; ctx.fill();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      for (let c = 0; c <= cols; c++) { if (c === 0) ctx.moveTo(x0, ys[c]); else ctx.lineTo(x0 + c, ys[c]); }
      ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke();
      // Playhead at the current radius; its dot is the readout's share.
      const at = live.at, xr = X(live.r), yr = Y(at.share);
      ctx.strokeStyle = ink; ctx.globalAlpha = 0.7; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(Math.round(xr) + 0.5, y0); ctx.lineTo(Math.round(xr) + 0.5, y1); ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.fillStyle = accent; ctx.strokeStyle = ink; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(xr, yr, 3.5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    },

    // The Continuous tab's contract: name the value under the cursor.
    hoverText(i) {
      const r = this._result, vals = this._cellValues;
      if (!r || !this._paintFn || !vals || !(i >= 0 && i < vals.length)) return "";
      const val = vals[i];
      const head = `<span class="muted">${escapeHtml(r.ligand)}→${escapeHtml(r.receptor)} `;
      if (r.statistic !== "morans" && val === Infinity) {
        // A receptor+ cell with no ligand+ source at any distance.
        return `${head}nearest ligand:</span> none`;
      }
      if (r.statistic === "morans" && this._cov.cats && this._cats) {
        const named = CATEGORY_NAMES.find(([code]) => code === this._cats[i]);
        return named ? `${head}category:</span> ${escapeHtml(named[1])}` : "";
      }
      if (!Number.isFinite(val)) return "";
      const local = r.summary && r.summary.local;
      const label = r.statistic !== "morans" ? "nearest ligand"
        : (!local || local === "contribution") ? "local R"
        : (LOCAL_SCORES.find(([v]) => v === local) || [local, local])[1].toLowerCase();
      const unit = r.statistic === "morans" ? "" : ` ${escapeHtml(this._units())}`;
      return `${head}${escapeHtml(label)}:</span> ${this._fmtValue(val)}${unit}`;
    },
  };

  window.LIGAND_RECEPTOR = LR;
})();
