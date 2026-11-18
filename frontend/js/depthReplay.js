// PointillViz — Depth replay: watch the transcripts "develop" as sequencing
// depth grows from 1% to 100%, and see when the readouts stop changing.
//
// Two linked views of ONE quantity, the depth p:
//
//   On the canvas — every picked gene draws only the molecules a p-deep run
//   would have detected: the first ceil(p*n) of its random-ordered records
//   (PVTranscripts.setDepth; the cut and its composition with the zoom
//   thinning are defined in transcripts.js, above tileDepthFraction).
//
//   In the panel — saturation curves over p for each picked gene, computed
//   here from its per-cell counts (gene_counts.bin, through VIEWER.fetchGene)
//   by NESTED BINOMIAL THINNING:
//
//     Every count unit j of cell i of gene g gets a fixed rank
//         u = mix32(mix32(seed(g) ^ mix32(i + φ)) + (j + 1) * C2) / 2^32,
//     a deterministic function of (gene name, cell index, unit index) and a
//     constant seed — the same number in every session, on every machine.
//     A unit is kept at depth p iff u < p, so
//         kept_i(p) = #{ j < count_i : u_ij < p } ~ Binomial(count_i, p),
//         E[kept_i(p)] = p * count_i,
//     kept is monotone in p and the sets nest (kept at 5% ⊆ kept at 10%), so
//     scrubbing back and forth replays exactly the same cells.
//
//     This is how the molecules on the canvas thin a cell, too: a uniform
//     prefix of p*n randomly ordered molecules takes a HYPERGEOMETRIC number
//     of cell i's count_i molecules, which is Binomial(count_i, p) to within a
//     factor (n - p*n)/(n - 1) on the variance — nothing for count_i << n. The
//     curves are that model, not a tally of the drawn dots: genes.bin carries
//     no cell index, so the drawn molecules cannot be assigned to cells here.
//
// Readouts, each exact at every grid depth (never interpolated):
//     detected    cells with kept >= 1, as a share of ALL cells (n shown)
//     mean/det.   kept units per detecting cell (n = the detecting cells)
//     stability r Pearson r between log1p(kept) and log1p(count) over ALL
//                 cells — how much of the full-depth map is already there
//     genes/cell  mean number of the picked genes a cell detects (>= 2 genes)
//
// Depth takes P = 201 values, log-spaced from 1% to 100% (2.3% apart in
// ratio), and every readout is computed exactly at those values in ONE pass
// over the units: each unit lands in the bin of the first grid depth that
// keeps it, and cumulative sums over the bins give every depth at once.
// Only integer-count matrices (value_dtype u16) can be thinned; a normalized
// (f32) matrix has no units to keep or drop, and the panel says so.
//
// Optional: "Paint cells" colours every cell by one gene's kept count at the
// current depth, on the fixed full-depth log1p scale of the Genes tab, so the
// cell map develops with the molecules. One repaint per frame — and only
// while this panel owns the paint; another tab taking it ends the paint.
(function () {
  "use strict";

  // ---- the nested thinning (pure; exposed as PV_DEPTH_LIB) -----------------
  const P = 201;                  // grid depths
  const P0 = 0.01;                // the first: 1%
  const SEED = 0x2026d3e9;        // fixed: the ranks are part of the method
  const PHI = 0x9e3779b9;         // Weyl increments (golden ratio, splitmix)
  const C2 = 0x85ebca6b;

  // "lowbias32" (C. Wellons): a bijective 32-bit mixer with a very low bias.
  function mix32(x) {
    x = x >>> 0;
    x ^= x >>> 16; x = Math.imul(x, 0x7feb352d);
    x ^= x >>> 15; x = Math.imul(x, 0x846ca68b);
    x ^= x >>> 16;
    return x >>> 0;
  }
  // FNV-1a of the gene NAME (never its column index, which differs between
  // datasets and builds) mixed with the seed.
  function geneSeed(name) {
    let h = 2166136261;
    const s = String(name);
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    return mix32((h ^ SEED) >>> 0);
  }
  function cellKey(gs, cell) { return mix32((gs ^ mix32((cell + PHI) >>> 0)) >>> 0); }
  function unitRank(key, j) { return mix32((key + Math.imul(j + 1, C2)) >>> 0) / 4294967296; }

  // kept(p) for one (gene, cell): the direct definition, for the hover
  // readout.
  function keptAt(count, gs, cell, p) {
    const key = cellKey(gs, cell);
    let k = 0;
    for (let j = 0; j < count; j++) if (unitRank(key, j) < p) k++;
    return k;
  }

  function depthGrid(n, p0) {
    const m = n || P, lo = p0 || P0;
    const g = new Float64Array(m);
    const step = Math.log(1 / lo) / (m - 1);
    for (let b = 0; b < m; b++) g[b] = lo * Math.exp(step * b);
    g[0] = lo; g[m - 1] = 1;
    return g;
  }
  const GRID = depthGrid(P, P0);
  const INV_LOG_STEP = (P - 1) / Math.log(1 / P0);

  // Smallest b with u < grid[b]: the first grid depth that keeps the unit.
  function binOf(u, grid) {
    const g = grid || GRID;
    const last = g.length - 1;
    if (u < g[0]) return 0;
    let b = g === GRID ? Math.floor(Math.log(u / P0) * INV_LOG_STEP) + 1
      : Math.floor(Math.log(u / g[0]) * (last / Math.log(g[last] / g[0]))) + 1;
    if (!(b >= 0)) b = 0;
    if (b > last) b = last;
    while (b > 0 && u < g[b - 1]) b--;
    while (b < last && u >= g[b]) b++;
    return b;
  }

  // Nearest grid index to a depth (a scrub target, a restored state).
  function gridIndex(p) {
    if (!(p > P0)) return 0;
    if (p >= 1) return P - 1;
    return Math.max(0, Math.min(P - 1, Math.round(Math.log(p / P0) * INV_LOG_STEP)));
  }

  function insertionSort(a, n) {
    for (let i = 1; i < n; i++) {
      const v = a[i];
      let j = i - 1;
      while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j--; }
      a[j + 1] = v;
    }
  }

  // One gene's saturation curves over the grid, from its sparse per-cell
  // counts. `keepBins` also returns every unit's bin, sorted per cell, so the
  // cell paint can read kept_i at any grid depth without re-hashing.
  //
  // Per cell with count c: its c units' bins, sorted; walking them in order,
  // kept goes K -> K + m at bin b, which adds to that bin's
  //   dDet  (+1 the first time), dKept (+m),
  //   dX    (log1p(K+m) - log1p(K)), dX2 (its square difference),
  //   dXY   (dX * log1p(c)).
  // Prefix sums over the bins are then the exact totals at every grid depth.
  function saturation(indices, values, nCells, name, opts) {
    const grid = (opts && opts.grid) || GRID;
    const keepBins = !!(opts && opts.keepBins);
    const nb = grid.length;
    const dDet = new Float64Array(nb), dKept = new Float64Array(nb);
    const dX = new Float64Array(nb), dX2 = new Float64Array(nb), dXY = new Float64Array(nb);
    const gs = geneSeed(name);
    const m = indices.length;
    let nnz = 0, C = 0, sumY = 0, sumY2 = 0, maxC = 0;
    for (let e = 0; e < m; e++) {
      const c = values[e];
      if (c > 0) { nnz++; C += c; if (c > maxC) maxC = c; }
    }
    const binsAll = keepBins ? new Uint8Array(C) : null;       // P <= 256
    const cellsOf = keepBins ? new Uint32Array(nnz) : null;
    const offs = keepBins ? new Uint32Array(nnz + 1) : null;
    let bins = new Uint16Array(Math.max(16, Math.min(maxC, 1 << 16)));
    const lg = new Float64Array(Math.min(maxC, 4096) + 1);    // log1p table for small k
    for (let k = 0; k < lg.length; k++) lg[k] = Math.log1p(k);
    const L = (k) => (k < lg.length ? lg[k] : Math.log1p(k));
    let w = 0, ei = 0;
    for (let e = 0; e < m; e++) {
      const c = values[e];
      if (!(c > 0)) continue;
      const cell = indices[e];
      const y = L(c);
      sumY += y; sumY2 += y * y;
      if (bins.length < c) bins = new Uint16Array(c);
      const key = cellKey(gs, cell);
      for (let j = 0; j < c; j++) bins[j] = binOf(unitRank(key, j), grid);
      if (c <= 32) insertionSort(bins, c);
      else bins.subarray(0, c).sort();
      let K = 0, xPrev = 0, j = 0;
      while (j < c) {
        const b = bins[j];
        let run = 0;
        while (j < c && bins[j] === b) { j++; run++; }
        const K2 = K + run, x2 = L(K2), dx = x2 - xPrev;
        if (K === 0) dDet[b] += 1;
        dKept[b] += run;
        dX[b] += dx;
        dX2[b] += x2 * x2 - xPrev * xPrev;
        dXY[b] += dx * y;
        K = K2; xPrev = x2;
      }
      if (keepBins) {
        cellsOf[ei] = cell;
        offs[ei] = w;
        for (let q = 0; q < c; q++) binsAll[w + q] = bins[q];
        w += c; ei++;
      }
    }
    if (keepBins) offs[nnz] = w;
    const N = nCells;
    const det = new Float64Array(nb), kept = new Float64Array(nb), r = new Float64Array(nb);
    let D = 0, K = 0, SX = 0, SX2 = 0, SXY = 0;
    const vy = N * sumY2 - sumY * sumY;
    for (let b = 0; b < nb; b++) {
      D += dDet[b]; K += dKept[b]; SX += dX[b]; SX2 += dX2[b]; SXY += dXY[b];
      det[b] = D; kept[b] = K;
      const vx = N * SX2 - SX * SX;
      const cov = N * SXY - SX * sumY;
      r[b] = (vx > 0 && vy > 0) ? Math.max(-1, Math.min(1, cov / Math.sqrt(vx * vy))) : NaN;
    }
    return {
      name, N, nnz, C, maxC, grid, det, kept, r,
      bins: keepBins ? { cells: cellsOf, offs, bins: binsAll } : null,
    };
  }

  // Mean number of the given genes a cell detects, at every grid depth.
  function genesPerCell(curves, N) {
    const out = new Float64Array(P);
    if (!(N > 0)) return out;
    // A gene a section did not measure (a dataset joining different gene
    // panels) has its curve over the cells that measured it (cv.N < N; see
    // _curvesOnce): its detections are a rate over THOSE cells, so a cell with
    // no reading never counts as one that missed it.
    if (curves.some(cv => cv.N > 0 && cv.N !== N)) {
      for (const cv of curves) {
        const n = cv.N > 0 ? cv.N : N;
        for (let b = 0; b < out.length; b++) out[b] += cv.det[b] / n;
      }
      return out;
    }
    for (const cv of curves) for (let b = 0; b < out.length; b++) out[b] += cv.det[b];
    for (let b = 0; b < out.length; b++) out[b] /= N;
    return out;
  }

  // Per-cell kept counts of one gene at grid index b, into a dense array.
  function keptPerCell(bins, b, out) {
    out.fill(0);
    const { cells, offs, bins: u } = bins;
    for (let e = 0; e < cells.length; e++) {
      let k = 0;
      for (let q = offs[e], end = offs[e + 1]; q < end && u[q] <= b; q++) k++;
      if (k) out[cells[e]] = k;
    }
    return out;
  }

  const LIB = {
    P, P0, SEED, GRID, mix32, geneSeed, cellKey, unitRank, keptAt, depthGrid, binOf,
    gridIndex, saturation, genesPerCell, keptPerCell,
  };

  // ---- formatting ------------------------------------------------------------
  function fmtN(n) {
    if (typeof fmtCells === "function") return fmtCells(n);
    return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n);
  }
  // The depth reads the same here as in the status line and the export legend:
  // one definition, in transcripts.js.
  function fmtDepth(p) {
    const T = typeof PVTranscripts !== "undefined" ? PVTranscripts : null;
    return T && T._lib && T._lib.fmtDepth ? T._lib.fmtDepth(p) : (100 * p).toFixed(2) + "%";
  }
  function fmtPct(f) {
    if (!Number.isFinite(f)) return "—";
    const v = 100 * f;
    return (v >= 10 ? v.toFixed(1) : v.toFixed(2)) + "%";
  }
  function fmtR(r) { return Number.isFinite(r) ? r.toFixed(2) : "—"; }
  function fmtMean(x) { return Number.isFinite(x) ? x.toFixed(2) : "—"; }
  function esc(s) {
    if (typeof escapeHtml === "function") return escapeHtml(s);
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  const SPEEDS = [
    { value: 0.5, label: "½×", title: "20 s sweep" },
    { value: 1, label: "1×", title: "10 s sweep" },
    { value: 2, label: "2×", title: "5 s sweep" },
    { value: 4, label: "4×", title: "2.5 s sweep" },
  ];
  const STEPS_PER_SEC = 20;       // at 1×: 200 grid steps in 10 s

  // The four readouts, in the order the panel shows them. Titles are labels,
  // units say what the axis counts; `help` is the one sentence the chart's
  // "?" opens (the header comment above has the exact definitions).
  const CHARTS = [
    { k: "det", title: "Detected", unit: "% cells",
      help: "Share of all cells with at least one count of the gene; it flattens once every expressing cell is found.",
      of: (cv, b) => cv.det[b] / cv.N, fmt: fmtPct, lo: 0 },
    { k: "mean", title: "Mean count", unit: "per det. cell",
      help: "Average count in the cells that detect the gene; it keeps rising with depth rather than flattening.",
      of: (cv, b) => (cv.det[b] > 0 ? cv.kept[b] / cv.det[b] : NaN), fmt: fmtMean, lo: 1 },
    { k: "r", title: "Stability", unit: "r",
      help: "Correlation between each cell's count at this depth and at full depth (log1p); near 1, the map is already there.",
      of: (cv, b) => cv.r[b], fmt: fmtR, lo: 0, hi: 1 },
    { k: "gpc", title: "Genes/cell", unit: "", multi: true,
      help: "Average number of the picked genes each cell detects at this depth, counting every cell.",
      fmt: (x) => (Number.isFinite(x) ? x.toFixed(2) : "—"), lo: 0 },
  ];

  // Chart height: the plot, its tick labels, then the "Depth" axis title in
  // the last XL px (its baseline 3 px up, so the "p" stays inside).
  const XL = 13;
  const SPARK_H = 54 + XL;
  // The table shows every gene up to this many rows; past it, the first
  // TABLE_ROWS - 1 and a toggle, so the charts above never leave the screen.
  const TABLE_ROWS = 4;

  const DEPTH_REPLAY = {
    PANEL_ID: "tx-depth-panel",
    DOCK_KEY: "depthReplayPanel",
    _el: null,
    _ctl: null,
    _open: false,
    _player: null,
    _index: P - 1,                 // current grid position
    _curves: new Map(),            // gene name -> saturation result
    _missing: new Map(),           // gene name -> no per-cell counts (definitive)
    _failed: new Map(),            // gene name -> a fetch error; retried on the next pass
    _curvePass: null,              // the running pass (one at a time)
    _curveAgain: false,            // the selection changed during it: go round again
    _curveKey: "",                 // dataset the cache belongs to
    _curveTok: 0,
    _computing: null,              // gene being computed
    _tableAll: false,              // the "+N" toggle
    _paint: null,                  // {gene, prevTab, prevFn, prevCells, dense, full, b}
    _wired: false,

    // ---- lifecycle -----------------------------------------------------------
    available() {
      return typeof PVTranscripts !== "undefined" && !!PVTranscripts.tx;
    },
    isOpen() { return this._open; },
    toggle() { return this._open ? this.close() : this.open(); },

    open() {
      if (!this.available()) return false;
      if (typeof isViewerActive === "function" && !isViewerActive()) return false;
      this._wire();
      const el = this._ensurePanel();
      if (!el) return false;
      this._open = true;
      el.style.display = "";
      this._index = LIB.gridIndex(PVTranscripts.depth);
      if (this._player) this._player.setIndex(this._index);
      if (this._ctl) {
        if (this._ctl.isFloating()) this._ctl.bringToFront();
        else this._ctl.undock();
      }
      this._renderAll();
      this._refreshCurves();
      this._syncTab();
      this._mountAdd();
      return true;
    },

    // "+" (EXPORT_ADD.plot): the saturation curves of the picked genes as a
    // table, the charts as the picture; Open puts the genes and the depth back.
    _mountAdd() {
      if (typeof EXPORT_ADD === "undefined" || !this._el) return;
      const self = this;
      EXPORT_ADD.plot(this._el, {
        id: "transcripts.depth_replay", tab: null, label: "these saturation curves",
        key: () => {
          const a = self._activeCurves();
          return (self._open && a.length) ? `depth:${VIEWER.meta ? VIEWER.meta.name : ""}:${a.map(x => x.cv.name).join(",")}` : null;
        },
        title: () => `Depth replay · ${self._activeCurves().map(x => x.cv.name).join(", ")}`,
        data: () => {
          const rows = [];
          for (const { cv } of self._activeCurves()) cv.grid.forEach((p, b) => rows.push([cv.name, p, cv.det[b], cv.kept[b], Number.isNaN(cv.r[b]) ? null : cv.r[b]]));
          return { tables: [{ name: "depth_saturation", columns: ["gene", "depth_fraction", "cells_detected", "molecules_kept", "correlation_with_full"], rows }] };
        },
        picture: () => self._el.querySelector(".txd-charts"),
        params: () => ({ genes: self._activeCurves().map(x => x.cv.name).join(", "), depth: GRID[self._index] }),
        state: () => ({ genes: self._activeCurves().map(x => x.cv.name), index: self._index }),
        leave: () => { self.close(); },
        restore: async (st) => {
          if (!self._open) self.open();
          for (const g of (st.genes || [])) { try { await PVTranscripts.addGene(g); } catch (_) {} }
          if (Number.isInteger(st.index) && st.index >= 0 && st.index < GRID.length) {
            self._index = st.index;
            if (self._player) self._player.setIndex(st.index);
            PVTranscripts.setDepth(GRID[st.index]);
          }
          self._refreshCurves();
        },
      });
    },

    // Closing returns the canvas to full depth: a subsample left behind a
    // closed panel would be a picture nobody asked for.
    close() {
      if (this._player) this._player.pause();
      this._stopPaint(true);
      this._open = false;
      if (this._el) this._el.style.display = "none";
      if (typeof PVTranscripts !== "undefined") PVTranscripts.setDepth(1);
      this._index = P - 1;
      if (this._player) this._player.setIndex(this._index);
      this._syncTab();
      return true;
    },

    hideForViewExit() { return this.close(); },

    // A new dataset: new cells, new genes. The cache and the panel go.
    resetForDatasetSwitch() {
      this._curveTok++;
      this._curves = new Map();
      this._missing = new Map();
      this._failed = new Map();
      this._curveKey = "";
      // The paint went with the old dataset; the Cells mode it borrowed (a
      // display setting, which survives the switch) goes back to the user's.
      this._stopPaint(false);
      if (this._open) this.close();
    },

    _wire() {
      if (this._wired || typeof PVTranscripts === "undefined") return;
      this._wired = true;
      PVTranscripts.onSelectionChange(() => {
        if (!this._open) return;
        this._renderAll();
        this._refreshCurves();
      });
      if (typeof PVTranscripts.onStatusChange === "function") {
        PVTranscripts.onStatusChange(() => { if (this._open) this._syncLive(); });
      }
    },

    _syncTab() {
      if (typeof PVTranscripts !== "undefined" && typeof PVTranscripts._syncControls === "function") {
        try { PVTranscripts._syncControls(); } catch (e) {}
      }
    },

    // ---- the panel -------------------------------------------------------------
    // Everything that moves during a replay — the player, the curves with
    // their playhead, the numbers — sits in one screenful at the default size
    // (1280×800 and up); nothing below it is needed to follow a sweep.
    _ensurePanel() {
      if (this._el) return this._el;
      if (typeof DOCKABLE_PANELS === "undefined" || typeof document === "undefined") return null;
      const p = document.createElement("div");
      p.id = this.PANEL_ID;
      p.className = "txd-panel pv-panel-chrome";
      p.innerHTML = `
        <header class="txd-header pv-panel-header">
          <h4 class="pv-panel-title txd-title">
            <span class="material-symbols-outlined" aria-hidden="true">slow_motion_video</span>Depth replay
          </h4>
          <span class="pv-panel-grip" aria-hidden="true"></span>
          <div class="pv-panel-actions">
            <button type="button" class="btn-mini txd-close" aria-label="Close depth replay" title="Close">&times;</button>
          </div>
        </header>
        <div class="txd-body pv-panel-body">
          <div class="txd-player"></div>
          <div class="txd-stats">
            <span class="txd-mol" title="Molecules at this depth / all"><b class="v-mol">—</b> molecules</span>
            <span class="txd-badges"></span>
          </div>
          <div class="txd-charts"></div>
          <table class="txd-table"></table>
          <div class="txd-foot">
            <label class="txd-paint"><span>Paint cells</span>
              <select class="txd-paint-sel" aria-label="Paint cells by a gene's count at this depth"></select>
            </label>
            <span class="txd-n" title="Cells"></span>
          </div>
          <div class="txd-cbar" hidden></div>
        </div>`;
      this._el = p;
      p.querySelector(".txd-close").onclick = () => this.close();
      p.querySelector(".txd-paint-sel").onchange = (e) => this._setPaintGene(e.target.value || null);
      // Space plays / pauses from anywhere in the panel (the player's own
      // listener has already answered presses inside it). The charts' "?" are
      // the shared control (paramHelp.js), which answers its own Escape first.
      p.addEventListener("keydown", (e) => {
        if (this._player && this._player.handleKey(e)) e.preventDefault();
      });
      this._player = PVPlayer.create({
        host: p.querySelector(".txd-player"),
        count: P,
        index: this._index,
        speeds: SPEEDS,
        speed: 1,
        rate: (s) => STEPS_PER_SEC * s,
        label: "Depth",
        format: (i) => fmtDepth(GRID[i]),
        onSeek: (i) => this._seek(i),
      });
      this._ctl = DOCKABLE_PANELS.create({ key: this.DOCK_KEY, panel: p });
      return p;
    },

    // One grid position: the canvas cut (a redraw, not a repaint), the
    // playhead and the numbers; with Paint cells on, one repaint as well.
    // Minimized to the rail it keeps playing: the canvas is what is being
    // watched. Leaving the workspace closes it (hideForViewExit).
    _seek(i) {
      if (!this._open) return;
      this._index = i;
      PVTranscripts.setDepth(GRID[i]);
      this._paintFrame();
      this._syncPlayhead();
      this._syncValues();
      this._syncLive();
    },

    _renderAll() {
      if (!this._el) return;
      this._renderPaintSelect();
      this._renderCharts();
      this._renderTable();
      this._syncPlayhead();
      this._syncValues();
      this._syncLive();
    },

    // ---- per-cell counts -> curves -------------------------------------------
    _datasetKey() {
      const m = typeof VIEWER !== "undefined" && VIEWER.meta;
      return m ? `${m.name}|${m.n_cells}` : "";
    },

    // Why this dataset's counts cannot be thinned ("" when they can): a badge.
    _thinningBlock() {
      const gi = typeof VIEWER !== "undefined" ? VIEWER.geneIndex : null;
      if (!gi) return "no counts";
      if (gi.value_dtype !== "u16") return "needs counts";
      return "";
    },

    // One pass at a time: a selection change during a pass asks it to go
    // round again rather than starting a second one, so no gene is ever
    // thinned twice. A result is cached as soon as it exists (it is a fact
    // about this dataset's counts, whoever asked for it); only a dataset
    // switch (_curveTok) makes a pass stop and drop what it has.
    async _refreshCurves() {
      if (this._curvePass) { this._curveAgain = true; return this._curvePass; }
      this._curvePass = (async () => {
        do { this._curveAgain = false; await this._curvesOnce(); } while (this._curveAgain && this._open);
      })();
      try { await this._curvePass; }
      finally { this._curvePass = null; this._computing = null; if (this._open) this._renderAll(); }
    },

    async _curvesOnce() {
      const tok = this._curveTok;
      const key = this._datasetKey();
      if (key !== this._curveKey) {
        this._curves = new Map(); this._missing = new Map(); this._failed = new Map(); this._curveKey = key;
      }
      if (this._thinningBlock()) return;
      const N = VIEWER.meta.n_cells;
      for (const name of PVTranscripts.order.slice()) {
        if (this._curves.has(name) || this._missing.has(name)) continue;
        if (!PVTranscripts.selected.has(name)) continue;   // removed meanwhile
        this._computing = name;
        this._syncLive();
        let vec = null, err = null;
        try { vec = await VIEWER.fetchGene(name); } catch (e) { err = e; }
        if (tok !== this._curveTok || key !== this._datasetKey()) return;
        if (!vec || !vec.indices) {
          // Absent from the gene matrix is an answer; a failed request is not,
          // and is tried again on the next pass.
          if (!err && !this._inGeneIndex(name)) this._missing.set(name, "no counts");
          else this._failed.set(name, err && err.message ? err.message : "load failed");
          continue;
        }
        this._failed.delete(name);
        // Let the frame that shows "thinning" paint before the pass runs.
        await new Promise(r => setTimeout(r, 0));
        if (tok !== this._curveTok || key !== this._datasetKey()) return;
        // Once per gene; the result is cached.
        const t0 = performance.now();
        // Over the cells whose section measured the gene: the curves' zeros
        // are cells that saw none of it, never cells with no reading.
        let Ng = N;
        const nm = VIEWER.geneUnmeasuredTest(vec);
        if (nm) { Ng = 0; for (let i = 0; i < N; i++) if (!nm(i)) Ng++; }
        const cv = LIB.saturation(vec.indices, vec.values, Ng, name, { keepBins: true });
        cv.ms = performance.now() - t0;
        this._curves.set(name, cv);
        if (this._open) this._renderAll();
      }
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    },

    _inGeneIndex(name) {
      const gi = typeof VIEWER !== "undefined" ? VIEWER.geneIndex : null;
      if (!gi || !Array.isArray(gi.genes)) return false;
      const lc = String(name).toLowerCase();
      return gi.genes.some(g => g === name || String(g).toLowerCase() === lc);
    },

    _activeCurves() {
      const out = [];
      if (typeof PVTranscripts === "undefined") return out;
      for (const g of PVTranscripts.order) {
        const cv = this._curves.get(g);
        const rec = PVTranscripts.selected.get(g);
        if (cv && rec) out.push({ cv, rec });
      }
      return out;
    },

    // ---- the live row: molecules at this depth, and short state badges -------
    _syncLive() {
      if (!this._el || typeof PVTranscripts === "undefined") return;
      const T = PVTranscripts;
      const p = GRID[this._index];
      // While the depth moves, a frame may not have drawn it yet; whether the
      // last frame was THINNED is still known, and is what "screen full" needs.
      const moving = !!(T.depthMoving && T.depthMoving());
      let atDepth = 0, total = 0, maxRatio = 1, thinned = false;
      for (const g of T.order) {
        const rec = T.selected.get(g);
        if (!rec || !rec.view) continue;
        atDepth += T.geneCut(rec, p);
        total += rec.view.count;
        const k = T._kept.get("pv-tx-g-" + g);
        const kc = k ? (k.length > 2 ? k[2] : k[1]) : -1;
        if (k && k[1] === rec.view.count && k[0] < kc) thinned = true;
        const r = T.geneRatio(rec);
        if (r > maxRatio) maxRatio = r;
      }
      const mol = this._el.querySelector(".v-mol");
      const molText = T.order.length ? `${fmtN(atDepth)} / ${fmtN(total)}` : "—";
      if (mol && mol.textContent !== molText) mol.textContent = molText;
      // Badges: a word or two each, the detail in a short tooltip.
      const badges = [];
      const block = this._thinningBlock();
      if (!T.order.length) badges.push(["pick genes", "Transcripts tab: pick genes"]);
      if (!T.shown) badges.push(["hidden", "Molecules off (Transcripts button)"]);
      else if (T._viewBlock()) badges.push(["not drawn", "Not drawn in this view"]);
      else if (T.order.length && (moving ? thinned : maxRatio > 1.05)) {
        badges.push(["screen full", moving || !(maxRatio > 1.05) ? "More depth adds no dots; zoom in"
          : `1 dot per ${maxRatio < 10 ? maxRatio.toFixed(1) : fmtN(Math.round(maxRatio))} molecules; zoom in`]);
      }
      const capped = typeof T.cappedGenes === "function" ? T.cappedGenes() : [];
      if (capped.length) badges.push(["capped", `${capped.join(", ")}: first ${fmtN(T._lib.GENE_CAP)} loaded`]);
      if (block) badges.push([block, block === "needs counts" ? "Matrix is normalized (f32)" : "No gene matrix"]);
      else if (this._computing) badges.push(["thinning…", this._computing]);
      for (const [g, why] of this._missing) if (T.selected.has(g)) badges.push([`${g}: ${why}`, ""]);
      for (const [g, why] of this._failed) if (T.selected.has(g)) badges.push([`${g}: load failed`, why]);
      const host = this._el.querySelector(".txd-badges");
      const key = JSON.stringify(badges);
      if (host && host.dataset.key !== key) {
        host.dataset.key = key;
        host.replaceChildren(...badges.map(([text, tip]) => {
          const b = document.createElement("span");
          b.className = "txd-badge";
          b.textContent = text;
          if (tip) b.title = tip;
          return b;
        }));
      }
      const sel = this._el.querySelector(".txd-paint");
      if (sel) sel.hidden = !!block;
    },

    // ---- charts ------------------------------------------------------------------
    _chartWidth() {
      const host = this._el && this._el.querySelector(".txd-charts");
      const w = host ? host.clientWidth : 0;
      return Math.max(120, Math.floor((w - 10) / 2) || 160);
    },

    onResize() { if (this._open) { this._renderCharts(); this._syncPlayhead(); } },

    _series(chart, list) {
      if (chart.multi) {
        if (list.length < 2) return [];
        const N = list[0].cv.N;
        const g = LIB.genesPerCell(list.map(o => o.cv), N);
        return [{ key: "all", label: "genes/cell", color: null, vals: g, n: N }];
      }
      return list.map(({ cv, rec }) => {
        const vals = new Float64Array(P);
        for (let b = 0; b < P; b++) vals[b] = chart.of(cv, b);
        return { key: rec.name, label: rec.name, color: rec.hex, vals, n: cv.N };
      });
    },

    _renderCharts() {
      if (!this._el) return;
      const host = this._el.querySelector(".txd-charts");
      const list = this._activeCurves();
      if (!list.length || this._thinningBlock()) {
        host.innerHTML = ""; host.hidden = true; this._charts = [];
        return;
      }
      host.hidden = false;
      const w = this._chartWidth();
      const H = SPARK_H, M = { l: 28, r: 4, t: 3, b: 12 + XL };
      const iw = w - M.l - M.r, ih = H - M.t - M.b;
      const xOf = (b) => M.l + iw * b / (P - 1);          // the grid is log-spaced: index is log p
      const yTick = M.t + ih + 11;                         // tick labels' baseline ("Depth": H - 3)
      this._charts = [];
      const parts = [];
      for (const chart of CHARTS) {
        const series = this._series(chart, list);
        if (!series.length) continue;
        let lo = chart.lo, hi = chart.hi;
        if (hi === undefined) {
          hi = -Infinity;
          for (const s of series) for (let b = 0; b < P; b++) if (Number.isFinite(s.vals[b]) && s.vals[b] > hi) hi = s.vals[b];
          if (!(hi > lo)) hi = lo + 1;
        }
        const yOf = (v) => M.t + ih - (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo) * ih;
        const paths = series.map(s => {
          let d = "", pen = false;
          for (let b = 0; b < P; b++) {
            const v = s.vals[b];
            if (!Number.isFinite(v)) { pen = false; continue; }
            d += `${pen ? "L" : "M"}${xOf(b).toFixed(1)},${yOf(v).toFixed(1)}`;
            pen = true;
          }
          const style = s.color ? ` style="--tx-c:${s.color.dark};--tx-c-light:${s.color.light}"` : "";
          return `<path class="txd-line${s.color ? "" : " txd-line-ink"}"${style} d="${d}"/>`;
        }).join("");
        const ticks = [0, 100, 200].map((b, k) =>
          `<text class="txd-tick" x="${xOf(b).toFixed(1)}" y="${yTick}" text-anchor="${["start", "middle", "end"][k]}">${["1%", "10%", "100%"][k]}</text>`).join("");
        const yl = (v) => chart.k === "det" ? `${Math.round(100 * v)}%` : chart.k === "r" ? v.toFixed(1) : v.toFixed(v >= 10 ? 0 : 1);
        // The "?" is the shared control; its id is what keeps an open
        // description on this chart when the figures are rebuilt.
        const help = globalThis.PARAM_HELP?.html(chart.title, chart.help,
          { id: `txd-help-${chart.k}`, cls: "txd-help" }) ?? "";
        parts.push(`<figure class="txd-chart" data-k="${chart.k}">
          <figcaption>${help}<span class="txd-chart-title">${chart.title}</span><span class="txd-chart-unit">${chart.unit}</span>${chart.multi ? `<b class="txd-chart-val"></b>` : ""}</figcaption>
          <svg class="txd-spark" viewBox="0 0 ${w} ${H}" width="${w}" height="${H}" role="img" aria-label="${chart.title} vs depth">
            <line class="txd-axis" x1="${M.l}" x2="${M.l + iw}" y1="${M.t + ih}" y2="${M.t + ih}"/>
            <line class="txd-grid" x1="${xOf(100).toFixed(1)}" x2="${xOf(100).toFixed(1)}" y1="${M.t}" y2="${M.t + ih}"/>
            <text class="txd-tick" x="${M.l - 3}" y="${M.t + 7}" text-anchor="end">${yl(hi)}</text>
            <text class="txd-tick" x="${M.l - 3}" y="${M.t + ih}" text-anchor="end">${yl(lo)}</text>
            ${paths}
            ${ticks}
            <text class="txd-xlabel" x="${(M.l + iw / 2).toFixed(1)}" y="${H - 3}" text-anchor="middle">Depth</text>
            <line class="txd-hover" x1="0" x2="0" y1="${M.t}" y2="${M.t + ih}" visibility="hidden"/>
            <line class="txd-playhead" x1="0" x2="0" y1="${M.t - 2}" y2="${M.t + ih + 2}"/>
            <rect class="txd-hit" x="${M.l}" y="0" width="${iw}" height="${H}"/>
          </svg>
          <div class="txd-tip" hidden></div>
        </figure>`);
        this._charts.push({ chart, series, xOf, M, iw });
      }
      host.innerHTML = parts.join("");
      host.querySelectorAll(".txd-chart").forEach((fig, k) => this._wireChart(fig, this._charts[k]));
    },

    // Crosshair + one tooltip for every series at the hovered depth; a click
    // (or a drag) seeks there. The hover never changes the canvas.
    _wireChart(fig, ch) {
      const svg = fig.querySelector("svg");
      const hit = fig.querySelector(".txd-hit");
      const tip = fig.querySelector(".txd-tip");
      const bAt = (e) => {
        const r = svg.getBoundingClientRect();
        const sx = (e.clientX - r.left) * (svg.viewBox.baseVal.width / Math.max(1, r.width));
        return Math.max(0, Math.min(P - 1, Math.round((sx - ch.M.l) / ch.iw * (P - 1))));
      };
      const show = (e) => {
        const b = bAt(e);
        const x = ch.xOf(b);
        for (const ln of this._el.querySelectorAll(".txd-hover")) {
          ln.setAttribute("x1", x.toFixed(1)); ln.setAttribute("x2", x.toFixed(1)); ln.setAttribute("visibility", "visible");
        }
        tip.replaceChildren();
        const head = document.createElement("div");
        head.className = "txd-tip-head";
        head.textContent = fmtDepth(GRID[b]);
        tip.appendChild(head);
        for (const s of ch.series) {
          const row = document.createElement("div");
          row.className = "txd-tip-row";
          const key = document.createElement("i");
          key.className = "txd-key" + (s.color ? "" : " txd-key-ink");
          if (s.color) { key.style.setProperty("--tx-c", s.color.dark); key.style.setProperty("--tx-c-light", s.color.light); }
          const v = document.createElement("b");
          v.textContent = ch.chart.fmt(s.vals[b]);
          const l = document.createElement("span");
          l.textContent = s.label;
          row.append(key, v, l);
          tip.appendChild(row);
        }
        tip.hidden = false;
        const fb = fig.getBoundingClientRect();
        const sb = svg.getBoundingClientRect();
        const px = sb.left - fb.left + x * (sb.width / svg.viewBox.baseVal.width);
        tip.style.left = `${Math.max(0, Math.min(fb.width - tip.offsetWidth, px + 10))}px`;
        tip.style.top = `${Math.max(0, sb.top - fb.top - 4)}px`;
      };
      const hide = () => {
        tip.hidden = true;
        for (const ln of this._el.querySelectorAll(".txd-hover")) ln.setAttribute("visibility", "hidden");
      };
      // A drag seeks at most once per animation frame, like the scrubber: with
      // Paint cells on every seek is a repaint, and pointermove fires faster.
      let dragging = false, dragTo = -1, dragRaf = 0;
      const dragSeek = (b) => {
        dragTo = b;
        if (dragRaf) return;
        dragRaf = requestAnimationFrame(() => {
          dragRaf = 0;
          if (dragTo >= 0 && this._player) this._player.seek(dragTo, "chart");
        });
      };
      hit.addEventListener("pointermove", (e) => {
        show(e);
        if (dragging) dragSeek(bAt(e));
      });
      hit.addEventListener("pointerleave", () => { if (!dragging) hide(); });
      hit.addEventListener("pointerdown", (e) => {
        dragging = true;
        try { hit.setPointerCapture(e.pointerId); } catch (_) {}
        if (this._player) this._player.seek(bAt(e), "chart");
      });
      const end = (e) => {
        dragging = false;
        try { hit.releasePointerCapture(e.pointerId); } catch (_) {}
      };
      hit.addEventListener("pointerup", end);
      hit.addEventListener("pointercancel", (e) => { end(e); hide(); });
    },

    _syncPlayhead() {
      if (!this._el || !this._charts) return;
      const figs = this._el.querySelectorAll(".txd-chart");
      figs.forEach((fig, k) => {
        const ch = this._charts[k];
        const ln = fig.querySelector(".txd-playhead");
        if (!ch || !ln) return;
        const x = ch.xOf(this._index).toFixed(1);
        if (ln.getAttribute("x1") !== x) { ln.setAttribute("x1", x); ln.setAttribute("x2", x); }
      });
    },

    // ---- the table: every readout at the current depth -----------------------
    _renderTable() {
      if (!this._el) return;
      const table = this._el.querySelector(".txd-table");
      const nEl = this._el.querySelector(".txd-n");
      const list = this._activeCurves();
      if (!list.length || this._thinningBlock()) {
        table.innerHTML = ""; table.hidden = true;
        if (nEl) nEl.textContent = "";
        return;
      }
      table.hidden = false;
      const N = list[0].cv.N;
      if (nEl) nEl.textContent = `n ${fmtN(N)}`;
      const many = list.length > TABLE_ROWS;
      const rows = many && !this._tableAll ? list.slice(0, TABLE_ROWS - 1) : list;
      table.innerHTML = `
        <caption class="sr-only">Readouts at this depth</caption>
        <thead><tr>
          <th scope="col">Gene</th>
          <th scope="col" title="Share of cells detecting it">Det.</th>
          <th scope="col" title="Detecting cells">Cells</th>
          <th scope="col" title="Counts per detecting cell">Mean</th>
          <th scope="col" title="Pearson r vs full depth">r</th>
        </tr></thead>
        <tbody>${rows.map(({ rec }) => `
          <tr data-g="${esc(rec.name)}">
            <th scope="row"><i class="txd-key" style="--tx-c:${rec.hex.dark};--tx-c-light:${rec.hex.light}"></i>${esc(rec.name)}</th>
            <td class="v-det"></td><td class="v-cells"></td><td class="v-mean"></td><td class="v-r"></td>
          </tr>`).join("")}
        </tbody>
        ${many ? `<tfoot><tr><td colspan="5"><button type="button" class="btn-mini txd-more"
          aria-expanded="${this._tableAll}">${this._tableAll ? "fewer" : `+${list.length - rows.length} genes`}</button></td></tr></tfoot>` : ""}`;
      const more = table.querySelector(".txd-more");
      if (more) more.onclick = () => { this._tableAll = !this._tableAll; this._renderTable(); };
      this._syncValues();
    },

    _syncValues() {
      if (!this._el) return;
      const b = this._index;
      const set = (el, t) => { if (el && el.textContent !== t) el.textContent = t; };
      const list = this._activeCurves();
      const table = this._el.querySelector(".txd-table");
      if (table && table.tBodies.length) {
        for (const { cv, rec } of list) {
          const row = [...table.tBodies[0].rows].find(r => r.dataset.g === rec.name);
          if (!row) continue;
          set(row.querySelector(".v-det"), fmtPct(cv.det[b] / cv.N));
          set(row.querySelector(".v-cells"), fmtN(cv.det[b]));
          set(row.querySelector(".v-mean"), fmtMean(cv.det[b] > 0 ? cv.kept[b] / cv.det[b] : NaN));
          set(row.querySelector(".v-r"), fmtR(cv.r[b]));
        }
      }
      // Genes per cell: one series, so its value sits in its chart's title.
      const gpc = this._el.querySelector('.txd-chart[data-k="gpc"] .txd-chart-val');
      if (gpc && list.length >= 2) {
        const g = LIB.genesPerCell(list.map(o => o.cv), list[0].cv.N);
        set(gpc, `${g[b].toFixed(2)} / ${list.length}`);
      }
    },

    // ---- optional: paint the cells by one gene's kept count ------------------
    _renderPaintSelect() {
      const sel = this._el && this._el.querySelector(".txd-paint-sel");
      if (!sel) return;
      const list = this._activeCurves();
      const cur = this._paint ? this._paint.gene : "";
      sel.innerHTML = `<option value="">Off</option>` + list.map(({ rec }) =>
        `<option value="${esc(rec.name)}">${esc(rec.name)}</option>`).join("");
      if (this._paint && !list.some(o => o.rec.name === cur)) this._stopPaint(true);
      sel.value = this._paint ? this._paint.gene : "";
      sel.disabled = !list.length;
      this._renderColorbar();
    },

    // The paint's scale: the Genes tab's colormap over log1p of the kept count,
    // FIXED at the gene's full-depth maximum so a colour means the same count
    // at every depth (a shallow map is darker, never rescaled).
    _renderColorbar() {
      const host = this._el && this._el.querySelector(".txd-cbar");
      if (!host) return;
      const P_ = this._paint;
      const cv = P_ && this._curves.get(P_.gene);
      host.hidden = !cv;
      if (!cv) { host.innerHTML = ""; return; }
      const html = typeof colorbarHTML === "function"
        ? colorbarHTML("", "0", String(cv.maxC), `log1p ${esc(P_.gene)}`, GENE_CMAP.cssGradient())
          + (typeof geneNotMeasuredLegendHTML === "function"
            ? geneNotMeasuredLegendHTML(VIEWER.geneCache.get(P_.gene)) : "")
        : "";
      if (host.innerHTML !== html) host.innerHTML = html;
    },

    _setPaintGene(gene) {
      if (!gene) { this._stopPaint(true); this._renderPaintSelect(); return; }
      const cv = this._curves.get(gene);
      if (!cv || !cv.bins || typeof VIEWER === "undefined") return;
      if (!this._paint) {
        // Remember what was painting and how the cells were drawn, to hand
        // both back unchanged when the paint stops.
        this._paint = { gene, prevTab: VIEWER.paintTabId, prevFn: VIEWER.paintFn,
                        prevCells: PVTranscripts.cells, dense: new Uint16Array(cv.N),
                        full: null, b: -1 };
        // Dim greys every cell colour; the map is the point here.
        if (PVTranscripts.cells === "dim") PVTranscripts.setCells("show");
      } else {
        this._paint.gene = gene;
        this._paint.b = -1;
      }
      // Full-depth counts, dense, for the hover readout.
      const full = new Uint16Array(cv.N);
      const { cells, offs } = cv.bins;
      for (let e = 0; e < cells.length; e++) full[cells[e]] = offs[e + 1] - offs[e];
      this._paint.full = full;
      this._paintFrame(true);
      this._renderColorbar();
    },

    // At most ONE repaint per depth frame, and only while this panel still
    // owns the paint: once another tab paints, the replay stops painting.
    _paintFrame(force) {
      const P_ = this._paint;
      if (!P_ || typeof VIEWER === "undefined") return;
      if (!force && TABS.paintingId !== "transcripts") { this._stopPaint(false); this._renderPaintSelect(); return; }
      const cv = this._curves.get(P_.gene);
      if (!cv || !cv.bins) return;
      if (!force && P_.b === this._index) return;
      P_.b = this._index;
      LIB.keptPerCell(cv.bins, this._index, P_.dense);
      const dense = P_.dense;
      const logmax = Math.log1p(Math.max(1, cv.maxC));   // the FULL-depth scale, fixed across depths
      // A cell whose section did not measure the gene: the not-measured grey,
      // whatever the depth — it holds no count to thin.
      const nm = VIEWER.geneUnmeasuredTest(VIEWER.geneCache.get(P_.gene));
      const fn = (i) => {
        if (nm && nm(i)) return VIEWER._nmRGBA;
        const v = dense[i];
        if (!v) return [40, 40, 50, 50];
        const c = GENE_CMAP.color(Math.log1p(v) / logmax);
        return [c[0], c[1], c[2], 230];
      };
      VIEWER.setPaint("transcripts", fn);
    },

    // `restore`: give the previous paint back (the user switched it off). A
    // paint another tab already replaced is left alone.
    _stopPaint(restore) {
      const P_ = this._paint;
      if (!P_) return;
      this._paint = null;
      if (typeof PVTranscripts !== "undefined" && P_.prevCells && PVTranscripts.cells === "show" && P_.prevCells !== "show") {
        PVTranscripts.setCells(P_.prevCells);
      }
      if (restore && typeof VIEWER !== "undefined" && TABS.paintingId === "transcripts") {
        // Exactly what was there: the previous tab's own paint function, or —
        // if nothing was painting — no paint at all (the viewer's default).
        VIEWER.setPaint(P_.prevTab || null, typeof P_.prevFn === "function" ? P_.prevFn : null);
      }
    },

    // Hover readout while the replay paints the cells (the Transcripts tab
    // routes TABS.hoverInfo here).
    hoverText(i) {
      const P_ = this._paint;
      if (!P_) return "";
      const cv = this._curves.get(P_.gene);
      if (!cv) return "";
      const k = P_.dense[i] || 0;
      const full = P_.full ? P_.full[i] || 0 : 0;
      return `<div class="tt-detail">${esc(P_.gene)} ${fmtDepth(GRID[this._index])}: <b>${k}</b> / ${full}</div>`;
    },
  };

  DEPTH_REPLAY._lib = LIB;
  if (typeof window !== "undefined") { window.DEPTH_REPLAY = DEPTH_REPLAY; window.PV_DEPTH_LIB = LIB; }
  else if (typeof globalThis !== "undefined") { globalThis.DEPTH_REPLAY = DEPTH_REPLAY; globalThis.PV_DEPTH_LIB = LIB; }
})();
