// PointillViz — Sample Quality Control: Cell Complexity + Top genes.
//
// One extra section of the QC page, rendered directly below the existing
// per-cell distribution cards by qcRender() in app.js. This is part of the
// Sample Quality Control VIEW — not a Spatial Workspace tab — so it depends on
// nothing in VIEWER and works whether or not the workspace was ever opened.
//
// Data comes from the same precomputed QC pipeline the histograms use:
//   * qc.json `per_cell` -> qc_percell.bin  (per-cell arrays, one point/cell)
//   * qc.json `genes`                        (per-gene totals, already ranked)
// Nothing is derived, normalized or thresholded here. The scatter plots the
// raw per-cell transcript totals against raw detected genes, and the table
// shows the backend's own totals against the backend's own whole-panel
// denominator.
//
// The threshold controls are EXPLORATORY ONLY: they draw two lines, count the
// cells on each side and report the tally. No cell is filtered, hidden,
// recoloured or removed; no dataset, workspace or selection state is touched.
//
// Reused from the QC page: .qc-section/.qc-section-head/.qc-section-title
// typography, qcFmt() number formatting, and the .qc-empty/.qc-placeholder
// empty state.

const CELLQC = {
  el: null,               // the Cell Complexity section we own
  rankEl: null,           // the full-width gene-ranking section we own
  _token: 0,              // stale-async guard across dataset switches
  _cleanup: [],
  _pts: null,             // { xs, ys, idx, n } device-px coords + cell indices
  _plot: null,
  _arr: null,             // { counts, genes, mito|null, n }
  _genes: null,           // qc.json genes block (already ranked)
  _dataset: null,         // dataset name, for workspace navigation
  _dpr: 1,

  // ---- Cell Complexity thresholds -------------------------------------
  // Terminology is resolved from qc.json's metric registry, never hard-coded
  // (see _resolveAxes): a dataset that calls its X metric something other than
  // "transcripts" is labelled with ITS OWN documented label/unit everywhere.
  _axes: null,            // { xId, yId, x:{label,unit,short,color}, y:{...} }
  _th: {},                // { <datasetName>: { x, y } } — in memory only
  _valid: null,           // { idx:Uint32Array, n, xMin, xMax, yMin, yMax }
  _sortedX: null,         // Float64Array of the eligible X values, ascending
  _sortedY: null,         // Float64Array of the eligible Y values, ascending
  _cnt: null,             // last computed tally (see _tally)
  _base: null,            // offscreen snapshot of grid+points+axes
  _drag: null,            // "x" | "y" while a line is being dragged
  _raf: 0,

  TOP_N: 20,
  H_RATIO: 0.68,
  TH_DEFAULT_X: 300,      // documented starting points, clamped to the data
  TH_DEFAULT_Y: 200,
  HIT_PX: 6,              // grab radius around a line, in CSS px

  // =======================================================================
  // Entry point — called by qcRender() after the distribution section.
  // =======================================================================
  async mount(container, qc, datasetName) {
    this.destroy();
    if (!container || !qc) return;
    const token = ++this._token;
    const pc = qc.per_cell, gb = qc.genes;
    if (!pc && !gb) return;                       // nothing to add for this dataset

    // Full-width ranking, rendered straight onto the QC background (no card
    // shell) and placed between the per-cell distributions and the Cell
    // Complexity section. `this.el` points at that section; the ranking is
    // tracked separately and torn down alongside it.
    const rank = document.createElement("section");
    rank.className = "qc-section cqc-rank-section";
    rank.innerHTML = `
      <div class="qc-section-head">
        <h2 class="qc-section-title">TOP 20 MOST EXPRESSED GENES</h2>
        <span class="qc-section-sub cqc-rank-sub"></span>
      </div>
      <div class="cqc-rank" role="table" aria-label="Top genes by total counts"></div>`;
    container.appendChild(rank);
    this.rankEl = rank;

    this._axes = this._resolveAxes(qc);
    this._filtering = (qc && qc.filtering) || null;
    const A = this._axes;

    // The plot and the threshold controls are two plain columns on the QC
    // background, under the shared section heading — no nested panel shell,
    // no empty placeholder card.
    const row = document.createElement("section");
    row.className = "qc-section cqc-row-section";
    row.innerHTML = `
      <div class="qc-section-head">
        <h2 class="qc-section-title">CELL COMPLEXITY</h2>
        <span class="qc-section-sub cqc-count"></span>
      </div>
      <div class="cqc-row">
        <div class="cqc-plotcol">
          <div class="cqc-plot-wrap">
            <canvas class="cqc-canvas" role="img"
              aria-label="Cell complexity: ${escapeHtml(A.x.label.toLowerCase())} versus ${escapeHtml(A.y.label.toLowerCase())}, one point per cell"></canvas>
            <div class="cqc-tip" hidden role="status" aria-live="polite"></div>
          </div>
          <div class="cqc-legend" hidden></div>
        </div>
        <div class="cqc-thcol"></div>
      </div>`;
    container.appendChild(row);
    this.el = row;

    this._genes = gb || null;
    this._dataset = datasetName || null;
    this._renderGenes();

    if (!pc) { this._plotUnavailable("Per-cell QC values are not available for this dataset."); return; }
    const arr = await this._loadPerCell(datasetName, pc, gb);
    if (token !== this._token) return;            // dataset changed mid-flight
    // Both axes are required: a single metric would mean fabricating an axis,
    // so the plot (and with it the thresholds) stays unavailable instead.
    if (!arr) { this._plotUnavailable("Per-cell QC values could not be loaded."); return; }
    this._arr = arr;
    this._prep();
    if (!this._valid || !this._valid.n) {
      this._plotUnavailable("No cell has a finite value for both QC metrics.");
      return;
    }
    this._thInit();
    this._thMount();
    this._wirePlot();
    this._rebuild();
  },

  destroy() {
    this._token++;                                // invalidate any in-flight load
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    this._cleanup.forEach(fn => { try { fn(); } catch (_) {} });
    this._cleanup = [];
    if (this.el && this.el.parentNode) this.el.parentNode.removeChild(this.el);
    if (this.rankEl && this.rankEl.parentNode) this.rankEl.parentNode.removeChild(this.rankEl);
    this.el = null; this.rankEl = null; this._pts = null; this._plot = null;
    this._arr = null; this._genes = null; this._dataset = null;
    // `_th` deliberately SURVIVES: it is keyed by dataset name, so leaving QC
    // for the workspace and coming back restores the thresholds the user set,
    // while a different dataset still starts from its own defaults.
    this._valid = null; this._sortedX = null; this._sortedY = null;
    this._cnt = null; this._base = null; this._drag = null; this._axes = null;
    this._filtering = null;
  },

  // Hides any tooltip and drops hover state without unmounting — called when
  // leaving QC so a stale tip can never linger over Home or the workspace.
  hideTransient() {
    const tip = this.el?.querySelector(".cqc-tip");
    if (tip) tip.hidden = true;
  },

  // =======================================================================
  // Per-cell arrays (same sidecar the histograms were summarized from)
  // =======================================================================
  async _loadPerCell(name, pc, geneBlock = null) {
    try {
      if (!Array.isArray(pc.fields) || !pc.n_cells) return null;
      // the same URL (content key) as the violin card: one shared copy of the sidecar (util.js)
      const buf = await fetchSharedBuffer(`/datasets/${encodeURIComponent(name)}/${pc.file}?v=${contentKey(pc, geneBlock || null)}`);
      const n = pc.n_cells | 0;
      if (buf.byteLength !== n * 4 * pc.fields.length) return null;
      const at = (id) => {
        const i = pc.fields.indexOf(id);
        return i < 0 ? null : new Float32Array(buf, i * n * 4, n);   // view, no copy
      };
      const counts = at(this._axes.xId), genes = at(this._axes.yId);
      if (!counts || !genes) return null;
      // Per-cell mitochondrial percentage: only ever used when the backend
      // actually published such an array at the right length. No dataset-level
      // aggregate or MT-prefix guess is ever substituted for it.
      let mito = at("mito_pct");
      if (mito && mito.length !== n) mito = null;
      return { counts, genes, mito, n };
    } catch { return null; }
  },

  // Axis terminology, resolved ONCE from qc.json's metric registry. The label
  // is the registry's own (title-cased for prose), the unit is the registry's
  // own, and `short` — used on the threshold controls and the in-plot labels —
  // is the unit, capitalized. Nothing here invents a name like "Counts".
  _resolveAxes(qc) {
    const reg = (qc && qc.metrics) || {};
    const cap = (s) => s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
    const mk = (id, fbLabel, fbUnit) => {
      const e = reg[id] || {};
      const raw = String(e.label || "").trim();
      const label = raw ? cap(raw.toLowerCase()) : fbLabel;
      const unit = String(e.unit || "").trim() || fbUnit;
      const color = (typeof e.color === "string" && /^#[0-9a-f]{3,8}$/i.test(e.color)) ? e.color : null;
      return { id, label, unit, short: unit ? cap(unit) : label, color };
    };
    return {
      xId: "transcripts_per_cell", yId: "genes_per_cell",
      x: mk("transcripts_per_cell", "Transcripts per cell", "transcripts"),
      y: mk("genes_per_cell", "Genes per cell", "genes"),
    };
  },

  _plotUnavailable(msg) {
    const col = this.el?.querySelector(".cqc-plotcol");
    if (!col) return;
    col.querySelector(".cqc-plot-wrap").innerHTML =
      `<p class="qc-placeholder cqc-na">${msg}</p>`;
    col.querySelector(".cqc-legend").hidden = true;
    // No plot ⇒ no thresholds. The column is emptied rather than left showing
    // controls that would count against data the page cannot draw.
    const th = this.el?.querySelector(".cqc-thcol");
    if (th) th.innerHTML = "";
  },

  // =======================================================================
  // Eligible population — computed ONCE per dataset, not per resize.
  //
  // A cell is eligible only when BOTH metrics are finite for it. Missing or
  // non-finite values are excluded from the comparisons AND from the
  // denominator; they are never coerced to 0.
  // =======================================================================
  _prep() {
    const a = this._arr; if (!a) { this._valid = null; return; }
    const n = a.n;
    const idx = new Uint32Array(n);
    let k = 0, xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i < n; i++) {
      const xv = a.counts[i], yv = a.genes[i];
      if (!Number.isFinite(xv) || !Number.isFinite(yv)) continue;
      if (xv < xMin) xMin = xv; if (xv > xMax) xMax = xv;
      if (yv < yMin) yMin = yv; if (yv > yMax) yMax = yv;
      idx[k++] = i;
    }
    if (!k) { this._valid = null; this._sortedX = this._sortedY = null; return; }
    const use = idx.subarray(0, k);
    // Sorted copies of the SAME eligible set the plot draws, so every
    // below-threshold count is an O(log n) binary search instead of a scan.
    const sx = new Float64Array(k), sy = new Float64Array(k);
    for (let j = 0; j < k; j++) { sx[j] = a.counts[use[j]]; sy[j] = a.genes[use[j]]; }
    sx.sort(); sy.sort();
    this._valid = { idx: use, n: k, xMin, xMax, yMin, yMax };
    this._sortedX = sx; this._sortedY = sy;
  },

  // =======================================================================
  // Threshold state (in memory, keyed by dataset name)
  // =======================================================================
  _key() { return this._dataset || " default"; },
  _state() { return this._th[this._key()] || null; },

  _clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); },

  _thInit() {
    const v = this._valid, key = this._key();
    // A documented filtering block wins over the generic defaults.
    const f = this._filtering || {};
    const dx = Number.isFinite(f.min_counts) ? f.min_counts : this.TH_DEFAULT_X;
    const dy = Number.isFinite(f.min_genes) ? f.min_genes : this.TH_DEFAULT_Y;
    const cur = this._th[key];
    this._th[key] = {
      x: Math.round(this._clamp(Number.isFinite(cur?.x) ? cur.x : dx, v.xMin, v.xMax)),
      y: Math.round(this._clamp(Number.isFinite(cur?.y) ? cur.y : dy, v.yMin, v.yMax)),
    };
  },

  _setTh(ax, value, opts) {
    const v = this._valid, st = this._state();
    if (!v || !st || !Number.isFinite(value)) return false;
    const lo = ax === "x" ? v.xMin : v.yMin, hi = ax === "x" ? v.xMax : v.yMax;
    const next = Math.round(this._clamp(value, lo, hi));
    if (next === st[ax]) return false;
    st[ax] = next;
    if (!opts || !opts.quiet) this._thRefresh(!!(opts && opts.exact));
    return true;
  },

  // =======================================================================
  // Counting. Exact over the eligible set, by inclusion–exclusion:
  //   either = belowX + belowY - both      (a cell failing both is counted once)
  //   pass   = denom - either
  // `belowX`/`belowY` are binary searches; `both` needs one typed-array pass,
  // so it runs on drag-end / commit rather than on every pointer move.
  // =======================================================================
  _lowerBound(arr, v) {
    let lo = 0, hi = arr.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < v) lo = mid + 1; else hi = mid; }
    return lo;                                     // count of entries strictly < v
  },

  _tally(exact) {
    const st = this._state(), v = this._valid;
    if (!st || !v) return null;
    const denom = v.n;
    const belowX = this._lowerBound(this._sortedX, st.x);
    const belowY = this._lowerBound(this._sortedY, st.y);
    let both = this._cnt ? this._cnt.both : 0, isExact = false;
    if (exact) {
      const a = this._arr, use = v.idx, xT = st.x, yT = st.y;
      let b = 0;
      for (let j = 0; j < use.length; j++) {
        const i = use[j];
        if (a.counts[i] < xT && a.genes[i] < yT) b++;
      }
      both = b; isExact = true;
    }
    // Both counts bound `both`; clamp the carried-over value while dragging so
    // an interim display can never show an impossible tally.
    both = Math.max(0, Math.min(both, belowX, belowY));
    const either = belowX + belowY - both;
    return { denom, belowX, belowY, both, either, pass: denom - either, exact: isExact };
  },

  _pct(nOf, denom) { return denom > 0 ? (nOf / denom * 100) : 0; },

  // =======================================================================
  // Threshold column: controls, summary, data range
  // =======================================================================
  _thMount() {
    const host = this.el?.querySelector(".cqc-thcol");
    const A = this._axes, v = this._valid, st = this._state();
    if (!host || !A || !v || !st) return;
    const ctl = (ax, m) => {
      const lo = ax === "x" ? v.xMin : v.yMin, hi = ax === "x" ? v.xMax : v.yMax;
      return `
        <div class="cqc-th-ctl">
          <label class="cqc-th-lbl" for="cqc-in-${ax}">
            <i class="cqc-sw cqc-sw-${ax}" aria-hidden="true"></i>${escapeHtml(m.short)} &lt;
          </label>
          <input class="input cqc-th-in" id="cqc-in-${ax}" data-ax="${ax}" type="number"
                 inputmode="numeric" step="1" min="${Math.round(lo)}" max="${Math.round(hi)}"
                 value="${st[ax]}" aria-label="${escapeHtml(m.label)} threshold in ${escapeHtml(m.unit || "units")}">
          <span class="cqc-th-unit">${escapeHtml(m.unit || "")}</span>
        </div>`;
    };
    // The exploratory nature of the overlay is carried by the group's
    // accessible description and the title's "?" (paramHelp.js), not by a
    // paragraph under the controls.
    const NOTE = "Exploratory overlay: the thresholds only count cells. No cell is filtered, hidden or removed.";
    host.innerHTML = `
      <div class="cqc-th">
        <h3 class="cqc-th-title">THRESHOLDS ${globalThis.PARAM_HELP?.html("Thresholds", NOTE) ?? ""}</h3>
        <div class="cqc-th-ctls" role="group" aria-label="Cell complexity thresholds"
             aria-description="${escapeHtml(NOTE)}">${ctl("x", A.x)}${ctl("y", A.y)}</div>
        <dl class="cqc-th-sum"></dl>
        <div class="cqc-th-range"></div>
        <p class="cqc-th-live" role="status" aria-live="polite"></p>
      </div>`;

    // Numeric inputs: Enter (or a committed change) applies; anything
    // non-finite, negative or out of range reverts the field and leaves the
    // plot exactly as it was.
    const commit = (inp) => {
      const ax = inp.dataset.ax, st2 = this._state();
      const raw = inp.value.trim(), num = raw === "" ? NaN : Number(raw);
      if (!Number.isFinite(num) || num < 0) { inp.value = String(st2[ax]); return; }
      this._setTh(ax, num, { exact: true });
      inp.value = String(this._state()[ax]);        // reflect the clamp back
      this._announce();
    };
    host.querySelectorAll(".cqc-th-in").forEach(inp => {
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); commit(inp); }
        else if (e.key === "Escape") { inp.value = String(this._state()[inp.dataset.ax]); inp.blur(); }
        // The native spin buttons are hidden, but ArrowUp/ArrowDown still step
        // the field; commit after the browser has applied the step so the line
        // and the tallies follow immediately rather than waiting for a blur.
        else if (e.key === "ArrowUp" || e.key === "ArrowDown") setTimeout(() => commit(inp), 0);
      });
      inp.addEventListener("change", () => commit(inp));
      inp.addEventListener("blur", () => { inp.value = String(this._state()[inp.dataset.ax]); });
    });

    this._thRange();
    this._thRefresh(true);
  },

  _thRange() {
    const el = this.el?.querySelector(".cqc-th-range");
    const A = this._axes, v = this._valid;
    if (!el || !A || !v) return;
    const med = (s) => { const n = s.length, m = n >> 1; return n % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
    // Exact values here (not the compact axis formatting): this readout is the
    // reference the thresholds are set against.
    const f = (v) => Number.isInteger(v) ? fmtNum(v) : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
    const line = (m, lo, hi, mid) => `
      <div class="cqc-th-rrow">
        <span class="cqc-th-rlbl">${escapeHtml(m.short)}</span>
        <span class="cqc-th-rval">min ${f(lo)} · median ${f(mid)} · max ${f(hi)}</span>
      </div>`;
    el.innerHTML =
      `<h4 class="cqc-th-subtitle">DATA RANGE</h4>` +
      line(A.x, v.xMin, v.xMax, med(this._sortedX)) +
      line(A.y, v.yMin, v.yMax, med(this._sortedY));
  },

  // Repaints lines + handles + summary. `exact` runs the O(n) `both` scan;
  // the rAF-throttled drag path passes false and marks the combined rows as
  // pending rather than showing a number it has not verified.
  _thRefresh(exact) {
    this._cnt = this._tally(!!exact) || this._cnt;
    this._overlay();
    this._syncHandles();
    this._thSummary();
  },

  _thSummary() {
    const el = this.el?.querySelector(".cqc-th-sum");
    const c = this._cnt, A = this._axes, st = this._state();
    if (!el || !c || !A || !st) return;
    const n = (k) => `${fmtNum(k)} <i>(${this._pct(k, c.denom).toFixed(1)}%)</i>`;
    const row = (label, val, cls) =>
      `<div class="cqc-th-row${cls ? ` ${cls}` : ""}"><dt>${label}</dt><dd>${val}</dd></div>`;
    const pend = c.exact ? "" : "is-pending";
    const excluded = this._arr.n - c.denom;
    // Descriptive, not a verdict: these are adjustable low-complexity
    // starting points, so no group is called bad / failed / critical.
    el.innerHTML =
      row(`Low ${escapeHtml(A.x.short.toLowerCase())} (&lt; ${fmtNum(st.x)})`, n(c.belowX), "is-lead") +
      row(`Low ${escapeHtml(A.y.short.toLowerCase())} (&lt; ${fmtNum(st.y)})`, n(c.belowY), "is-lead") +
      row(`Below both thresholds`, n(c.both), `is-lead ${pend}`.trim()) +
      row(`Below either threshold`, n(c.either), pend) +
      row(`Above both thresholds`, n(c.pass), pend) +
      row(`Cells evaluated`, fmtNum(c.denom) +
          (excluded > 0 ? ` <i>(${fmtNum(excluded)} excluded)</i>` : ""), "is-foot");
  },

  // Announced only on drag-end / commit — never on every pointer move.
  _announce() {
    const el = this.el?.querySelector(".cqc-th-live");
    const c = this._cnt, A = this._axes, st = this._state();
    if (!el || !c || !A || !st) return;
    el.textContent =
      `Thresholds: ${A.x.short.toLowerCase()} below ${fmtNum(st.x)} ${A.x.unit}, ` +
      `${A.y.short.toLowerCase()} below ${fmtNum(st.y)} ${A.y.unit}. ` +
      `${fmtNum(c.belowX)} cells low in ${A.x.short.toLowerCase()} (${this._pct(c.belowX, c.denom).toFixed(1)}%), ` +
      `${fmtNum(c.belowY)} low in ${A.y.short.toLowerCase()} (${this._pct(c.belowY, c.denom).toFixed(1)}%), ` +
      `${fmtNum(c.both)} below both (${this._pct(c.both, c.denom).toFixed(1)}%), ` +
      `${fmtNum(c.pass)} of ${fmtNum(c.denom)} above both (${this._pct(c.pass, c.denom).toFixed(1)}%).`;
  },

  // =======================================================================
  // Scatter
  // =======================================================================
  _rebuild() { this._bake(); this._draw(); this._meta(); this._syncHandles(); },

  _bake() {
    const a = this._arr, cv = this.el?.querySelector(".cqc-canvas"), v = this._valid;
    if (!a || !cv || !v) return;
    const wrap = cv.parentElement;
    const cssW = Math.max(200, wrap.clientWidth || 380);
    const cssH = Math.max(180, Math.round(cssW * this.H_RATIO));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this._dpr = dpr;
    cv.style.width = `${cssW}px`; cv.style.height = `${cssH}px`;
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);

    const use = v.idx;
    const m = { l: 52, r: 10, t: 6, b: 34 };
    const p = { x0: m.l * dpr, y0: m.t * dpr,
                w: (cssW - m.l - m.r) * dpr, h: (cssH - m.t - m.b) * dpr,
                xMin: 0, yMin: 0, xMax: v.xMax || 1, yMax: v.yMax || 1, dpr, cssW, cssH };
    this._plot = p;
    // Full population is rendered — no downsampling. Coordinates are baked
    // once into typed arrays (no per-cell object, no per-cell DOM node).
    const xs = new Int32Array(use.length), ys = new Int32Array(use.length);
    for (let j = 0; j < use.length; j++) {
      const i = use[j];
      xs[j] = p.x0 + (a.counts[i] / p.xMax) * p.w;
      ys[j] = p.y0 + p.h - (a.genes[i] / p.yMax) * p.h;
    }
    this._pts = { xs, ys, idx: use, n: use.length };
  },

  _draw() {
    const cv = this.el?.querySelector(".cqc-canvas"), pts = this._pts, p = this._plot;
    if (!cv || !pts || !p) return;
    const g = cv.getContext("2d");
    g.clearRect(0, 0, cv.width, cv.height);
    const css = getComputedStyle(document.body);
    const axisCol = (css.getPropertyValue("--text-muted") || "#888").trim();
    const gridCol = (css.getPropertyValue("--rule-soft") || "rgba(128,128,128,.2)").trim();
    const light = document.body.classList.contains("theme-light");
    const dpr = p.dpr;

    const xt = this._ticks(0, p.xMax), yt = this._ticks(0, p.yMax);
    g.save(); g.strokeStyle = gridCol; g.globalAlpha = .5; g.lineWidth = 1; g.beginPath();
    for (const t of xt) { const X = Math.round(p.x0 + t / p.xMax * p.w) + .5; g.moveTo(X, p.y0); g.lineTo(X, p.y0 + p.h); }
    for (const t of yt) { const Y = Math.round(p.y0 + p.h - t / p.yMax * p.h) + .5; g.moveTo(p.x0, Y); g.lineTo(p.x0 + p.w, Y); }
    g.stroke(); g.restore();

    // Points. Neutral grey by default — deliberately NOT the workspace paint
    // state or any categorical annotation, and NOT recoloured by the
    // thresholds. Mito coloring is applied only when a real per-cell array
    // exists (see _loadPerCell).
    const a = this._arr, mito = a.mito;
    let mLo = 0, mHi = 0;
    if (mito) { mLo = Infinity; mHi = -Infinity;
      for (let j = 0; j < pts.n; j++) { const v = mito[pts.idx[j]];
        if (Number.isFinite(v)) { if (v < mLo) mLo = v; if (v > mHi) mHi = v; } }
      if (!(mHi > mLo)) { mHi = mLo + 1; } }
    const img = g.getImageData(0, 0, cv.width, cv.height);
    const d = img.data, W = cv.width, H = cv.height;
    const GR = light ? 60 : 205;                  // grey that reads on both themes
    const AL = 90;                                 // low alpha so dense cores stay legible
    const R = dpr >= 2 ? 1 : 0;
    for (let j = 0; j < pts.n; j++) {
      let r = GR, gg = GR, b = GR, al = AL;
      if (mito) {
        const v = mito[pts.idx[j]];
        // Shared continuous colormap (colors.js) — no handwritten ramp here.
        const c = GENE_CMAP.color((v - mLo) / (mHi - mLo), "viridis");
        r = c[0]; gg = c[1]; b = c[2]; al = 150;
      }
      const cx = pts.xs[j], cy = pts.ys[j];
      for (let oy = 0; oy <= R; oy++) for (let ox = 0; ox <= R; ox++) {
        const X = cx + ox, Y = cy + oy;
        if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        const o = (Y * W + X) * 4;
        // Accumulate alpha so dense regions read darker/denser than sparse ones.
        const na = Math.min(255, d[o + 3] + al);
        d[o] = r; d[o + 1] = gg; d[o + 2] = b; d[o + 3] = na;
      }
    }
    g.putImageData(img, 0, 0);

    g.save();
    g.strokeStyle = axisCol; g.globalAlpha = .7; g.lineWidth = 1; g.beginPath();
    g.moveTo(p.x0 + .5, p.y0); g.lineTo(p.x0 + .5, p.y0 + p.h + .5); g.lineTo(p.x0 + p.w, p.y0 + p.h + .5);
    g.stroke();
    g.fillStyle = axisCol; g.globalAlpha = .95;
    const mono = (css.getPropertyValue("--font-mono") || "monospace").trim();
    g.font = `${9.5 * dpr}px ${mono}`;
    g.textAlign = "center"; g.textBaseline = "top";
    for (const t of xt) g.fillText(this._tick(t), p.x0 + t / p.xMax * p.w, p.y0 + p.h + 4 * dpr);
    g.textAlign = "right"; g.textBaseline = "middle";
    for (const t of yt) g.fillText(this._tick(t), p.x0 - 4 * dpr, p.y0 + p.h - t / p.yMax * p.h);
    // Axis titles carry the dataset's OWN documented label + unit.
    const A = this._axes;
    g.font = `${10 * dpr}px ${mono}`;
    g.textAlign = "center"; g.textBaseline = "bottom";
    g.fillText(this._axisTitle(A.x), p.x0 + p.w / 2, cv.height - 2 * dpr);
    g.save();
    g.translate(11 * dpr, p.y0 + p.h / 2); g.rotate(-Math.PI / 2);
    g.textBaseline = "top"; g.fillText(this._axisTitle(A.y), 0, 0);
    g.restore(); g.restore();

    // Snapshot everything static, so dragging a threshold only re-blits this
    // bitmap and redraws two lines — the full point loop above never re-runs.
    if (!this._base) this._base = document.createElement("canvas");
    this._base.width = cv.width; this._base.height = cv.height;
    this._base.getContext("2d").drawImage(cv, 0, 0);

    this._legend(mito ? { lo: mLo, hi: mHi } : null);
    this._overlay();
  },

  _axisTitle(m) { return m.unit ? `${m.label} (${m.unit})` : m.label; },

  // =======================================================================
  // Threshold lines — drawn over the cached point bitmap.
  // Vertical = solid, horizontal = dashed, so the two are distinguishable
  // without relying on colour.
  // =======================================================================
  _overlay() {
    const cv = this.el?.querySelector(".cqc-canvas"), p = this._plot, st = this._state();
    if (!cv || !p || !this._base) return;
    const g = cv.getContext("2d");
    g.clearRect(0, 0, cv.width, cv.height);
    g.drawImage(this._base, 0, 0);
    if (!st || !this._axes) return;
    const css = getComputedStyle(document.body), dpr = p.dpr;
    const mono = (css.getPropertyValue("--font-mono") || "monospace").trim();
    const fallback = (css.getPropertyValue("--text-primary") || "#fff").trim();
    const A = this._axes;
    const X = Math.round(p.x0 + (st.x - p.xMin) / (p.xMax - p.xMin) * p.w) + .5;
    const Y = Math.round(p.y0 + p.h - (st.y - p.yMin) / (p.yMax - p.yMin) * p.h) + .5;

    g.save();
    g.lineWidth = Math.max(1, 1.5 * dpr);
    g.font = `${9.5 * dpr}px ${mono}`;

    // Vertical, SOLID
    g.strokeStyle = A.x.color || fallback; g.setLineDash([]);
    g.beginPath(); g.moveTo(X, p.y0); g.lineTo(X, p.y0 + p.h); g.stroke();
    this._lineLabel(g, `${A.x.short} < ${fmtNum(st.x)}`,
      Math.min(X + 5 * dpr, p.x0 + p.w - 2 * dpr), p.y0 + 3 * dpr,
      X > p.x0 + p.w * 0.72 ? "right" : "left", "top", A.x.color || fallback, dpr, css);

    // Horizontal, DASHED
    g.strokeStyle = A.y.color || fallback; g.setLineDash([5 * dpr, 4 * dpr]);
    g.beginPath(); g.moveTo(p.x0, Y); g.lineTo(p.x0 + p.w, Y); g.stroke();
    g.setLineDash([]);
    this._lineLabel(g, `${A.y.short} < ${fmtNum(st.y)}`,
      p.x0 + p.w - 4 * dpr, Y < p.y0 + p.h * 0.25 ? Y + 4 * dpr : Y - 4 * dpr,
      "right", Y < p.y0 + p.h * 0.25 ? "top" : "bottom", A.y.color || fallback, dpr, css);
    g.restore();
  },

  // Small chip behind each in-plot label so it stays legible over dense points.
  _lineLabel(g, text, x, y, align, baseline, color, dpr, css) {
    g.save();
    g.textAlign = align; g.textBaseline = baseline;
    const w = g.measureText(text).width, h = 12 * dpr, padX = 4 * dpr, padY = 2 * dpr;
    const bx = align === "right" ? x - w - padX : x - padX;
    const by = baseline === "bottom" ? y - h - padY : y - padY;
    g.globalAlpha = .82;
    g.fillStyle = (css.getPropertyValue("--bg-card") || "#111").trim();
    g.fillRect(bx, by, w + padX * 2, h + padY * 2);
    g.globalAlpha = 1; g.fillStyle = color;
    g.fillText(text, x, baseline === "bottom" ? y - padY : y + padY);
    g.restore();
  },

  // Focusable, keyboard-operable proxies for the two lines. They carry the
  // ARIA slider semantics and the focus ring; pointer dragging is handled on
  // the canvas itself, so these stay pointer-transparent and never steal the
  // hover hit-test.
  _syncHandles() {
    const wrap = this.el?.querySelector(".cqc-plot-wrap");
    const p = this._plot, st = this._state(), v = this._valid, A = this._axes;
    if (!wrap || !p || !st || !v || !A) return;
    let hx = wrap.querySelector(".cqc-hnd-x"), hy = wrap.querySelector(".cqc-hnd-y");
    if (!hx || !hy) {
      wrap.insertAdjacentHTML("beforeend",
        `<div class="cqc-hnd cqc-hnd-x" role="slider" tabindex="0" aria-orientation="vertical"></div>
         <div class="cqc-hnd cqc-hnd-y" role="slider" tabindex="0" aria-orientation="horizontal"></div>`);
      hx = wrap.querySelector(".cqc-hnd-x"); hy = wrap.querySelector(".cqc-hnd-y");
      // Arrows step by 1, Shift+arrow by 10; Home/End jump to the data range.
      const onKey = (e) => {
        const ax = e.currentTarget.classList.contains("cqc-hnd-x") ? "x" : "y";
        const big = e.shiftKey ? 10 : 1;
        const vv = this._valid, cur = this._state()[ax];
        const lo = ax === "x" ? vv.xMin : vv.yMin, hi = ax === "x" ? vv.xMax : vv.yMax;
        let next;
        if (e.key === "ArrowRight" || e.key === "ArrowUp") next = cur + big;
        else if (e.key === "ArrowLeft" || e.key === "ArrowDown") next = cur - big;
        else if (e.key === "Home") next = lo;
        else if (e.key === "End") next = hi;
        else return;
        e.preventDefault();
        this._setTh(ax, next, { exact: true });
        this._syncInputs();
        this._announce();
      };
      hx.addEventListener("keydown", onKey);
      hy.addEventListener("keydown", onKey);
      this._cleanup.push(() => {
        hx.removeEventListener("keydown", onKey);
        hy.removeEventListener("keydown", onKey);
      });
    }
    const dpr = p.dpr;
    const x0 = p.x0 / dpr, y0 = p.y0 / dpr, w = p.w / dpr, h = p.h / dpr;
    const X = x0 + (st.x - p.xMin) / (p.xMax - p.xMin) * w;
    const Y = y0 + h - (st.y - p.yMin) / (p.yMax - p.yMin) * h;
    hx.style.left = `${X}px`; hx.style.top = `${y0}px`; hx.style.height = `${h}px`;
    hy.style.top = `${Y}px`; hy.style.left = `${x0}px`; hy.style.width = `${w}px`;
    const set = (el, m, val, lo, hi) => {
      el.setAttribute("aria-valuemin", String(Math.round(lo)));
      el.setAttribute("aria-valuemax", String(Math.round(hi)));
      el.setAttribute("aria-valuenow", String(val));
      el.setAttribute("aria-valuetext", `${fmtNum(val)} ${m.unit}`);
      el.setAttribute("aria-label", `${m.short} threshold, ${fmtNum(val)} ${m.unit}`);
    };
    set(hx, A.x, st.x, v.xMin, v.xMax);
    set(hy, A.y, st.y, v.yMin, v.yMax);
  },

  _syncInputs() {
    const st = this._state(); if (!st) return;
    this.el?.querySelectorAll(".cqc-th-in").forEach(i => { i.value = String(st[i.dataset.ax]); });
  },

  _legend(range) {
    const el = this.el?.querySelector(".cqc-legend");
    if (!el) return;
    if (!range) { el.hidden = true; el.innerHTML = ""; return; }   // fully hidden when absent
    el.hidden = false;
    el.innerHTML =
      `<span class="cqc-legend-lbl">Mitochondrial counts (%)</span>
       <span class="cqc-legend-bar" style="background:${GENE_CMAP.cssGradient("viridis")}"></span>
       <span class="cqc-legend-ends"><i>${qcFmt(range.lo)}</i><i>${qcFmt(range.hi)}</i></span>`;
  },

  _meta() {
    const c = this.el?.querySelector(".cqc-count");
    if (c && this._pts) c.textContent = `${fmtNum(this._pts.n)} cells`;
  },

  _ticks(lo, hi) {
    const span = hi - lo; if (!(span > 0)) return [lo];
    const raw = span / 4, mag = Math.pow(10, Math.floor(Math.log10(raw))), nrm = raw / mag;
    const step = (nrm >= 5 ? 5 : nrm >= 2 ? 2 : 1) * mag;
    const out = [];
    for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(t);
    return out;
  },
  _tick(v) {
    if (Math.abs(v) >= 1000) return `${Math.round(v / 100) / 10}k`;
    return String(Math.round(v * 100) / 100);
  },

  // =======================================================================
  // Hover + threshold dragging
  // =======================================================================
  _wirePlot() {
    const cv = this.el.querySelector(".cqc-canvas");
    const tip = this.el.querySelector(".cqc-tip");
    const A = this._axes;
    const toDev = (e) => {
      const r = cv.getBoundingClientRect();
      return [(e.clientX - r.left) * (cv.width / r.width),
              (e.clientY - r.top) * (cv.height / r.height)];
    };
    // Which line (if any) is under the cursor. Returns null when the cursor is
    // not near one, so the point hover below still runs.
    const nearLine = (x, y) => {
      const p = this._plot, st = this._state();
      if (!p || !st) return null;
      const tol = this.HIT_PX * this._dpr;
      const X = p.x0 + (st.x - p.xMin) / (p.xMax - p.xMin) * p.w;
      const Y = p.y0 + p.h - (st.y - p.yMin) / (p.yMax - p.yMin) * p.h;
      const dx = Math.abs(x - X), dy = Math.abs(y - Y);
      const onX = dx <= tol && y >= p.y0 - tol && y <= p.y0 + p.h + tol;
      const onY = dy <= tol && x >= p.x0 - tol && x <= p.x0 + p.w + tol;
      if (onX && (!onY || dx <= dy)) return "x";
      if (onY) return "y";
      return null;
    };
    const valueAt = (ax, x, y) => {
      const p = this._plot;
      return ax === "x"
        ? p.xMin + (x - p.x0) / p.w * (p.xMax - p.xMin)
        : p.yMin + (p.y0 + p.h - y) / p.h * (p.yMax - p.yMin);
    };

    const onDown = (e) => {
      const [x, y] = toDev(e);
      const ax = nearLine(x, y);
      if (!ax) return;                          // falls through to normal hover
      e.preventDefault();
      this._drag = ax;
      tip.hidden = true;
      cv.classList.add("is-dragging");
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    };
    const onMove = (e) => {
      const [x, y] = toDev(e);
      if (this._drag) {
        const ax = this._drag;
        this._setTh(ax, valueAt(ax, x, y), { quiet: true });
        // rAF-throttled: lines + handles + the two binary-search counts only.
        if (!this._raf) this._raf = requestAnimationFrame(() => {
          this._raf = 0;
          if (!this.el) return;
          this._thRefresh(false);
          this._syncInputs();
        });
        return;
      }
      cv.style.cursor = nearLine(x, y) === "x" ? "col-resize"
        : nearLine(x, y) === "y" ? "row-resize" : "";
      const j = this._nearest(x, y, 7 * this._dpr);
      if (j < 0) { tip.hidden = true; return; }
      const i = this._pts.idx[j], a = this._arr;         // i is the internal 0-based index
      const rows = [
        // Display label is 1-based for humans; `i` itself stays 0-based.
        `<b>Cell ${fmtNum(i + 1)}</b>`,
        `${A.x.label}: ${qcFmt(a.counts[i])} ${A.x.unit}`,
        `${A.y.label}: ${qcFmt(a.genes[i])} ${A.y.unit}`,
      ];
      if (a.mito && Number.isFinite(a.mito[i]))
        rows.push(`Mitochondrial counts: ${a.mito[i].toFixed(1)}%`);
      tip.innerHTML = rows.join("<br>");
      tip.hidden = false;
      // Clamp inside the column so the tip never leaves the viewport edge.
      const wrap = cv.parentElement.getBoundingClientRect();
      const tw = tip.offsetWidth || 150, th = tip.offsetHeight || 54;
      let lx = e.clientX - wrap.left + 12, ly = e.clientY - wrap.top - th - 8;
      if (lx + tw > wrap.width) lx = Math.max(0, e.clientX - wrap.left - tw - 12);
      if (ly < 0) ly = e.clientY - wrap.top + 14;
      tip.style.left = `${lx}px`; tip.style.top = `${ly}px`;
    };
    const onUp = (e) => {
      if (!this._drag) return;
      this._drag = null;
      cv.classList.remove("is-dragging");
      try { cv.releasePointerCapture(e.pointerId); } catch (_) {}
      if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
      this._thRefresh(true);                    // exact `both` scan on drag-end
      this._syncInputs();
      this._announce();
    };
    const onLeave = () => { if (!this._drag) tip.hidden = true; };
    cv.addEventListener("pointerdown", onDown);
    cv.addEventListener("pointermove", onMove);
    cv.addEventListener("pointerup", onUp);
    cv.addEventListener("pointercancel", onUp);
    cv.addEventListener("pointerleave", onLeave);
    this._cleanup.push(() => {
      cv.removeEventListener("pointerdown", onDown);
      cv.removeEventListener("pointermove", onMove);
      cv.removeEventListener("pointerup", onUp);
      cv.removeEventListener("pointercancel", onUp);
      cv.removeEventListener("pointerleave", onLeave);
    });
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => { this._bake(); this._draw(); this._meta(); this._syncHandles(); });
      ro.observe(cv.parentElement);
      this._cleanup.push(() => ro.disconnect());
    }
  },

  _nearest(x, y, maxD) {
    const p = this._pts; if (!p || !p.n) return -1;
    let best = -1, bd = maxD * maxD;
    for (let j = 0; j < p.n; j++) {
      const dx = p.xs[j] - x, dy = p.ys[j] - y, d2 = dx * dx + dy * dy;
      if (d2 <= bd) { bd = d2; best = j; }
    }
    return best;
  },

  // Opens this dataset in the Spatial Workspace and shows `gene` there,
  // reusing the app's own navigation + gene-selection path end to end:
  // openDataset() (the same call the chooser's Spatial button makes), then
  // the Types tab's _openGeneInGenesTab() helper, which already activates the
  // Genes tab, builds it if needed, forces Raw mode and calls _pickGene().
  // Falls back to the identical TABS.activate + _pickGene pair used by
  // sections.js. No loading, painting, caching or normalization is
  // reimplemented here, and no DOM selector is scraped to find a gene.
  async openGeneInWorkspace(gene) {
    if (!gene || !this._dataset) return;
    const name = this._dataset;
    try {
      if (!(typeof VIEWER !== "undefined" && VIEWER.meta && VIEWER.meta.name === name)) {
        await openDataset(name);
      }
      // TABS.build() runs inside openDataset; wait for the Genes tab to exist.
      for (let i = 0; i < 200 && !(typeof TABS !== "undefined" && TABS.built &&
             TABS.built.some(t => t.id === "genes")); i++) {
        await new Promise(r => setTimeout(r, 50));
      }
      const types = TABS.built.find(t => t.id === "types");
      if (types && typeof types.mod._openGeneInGenesTab === "function") {
        await types.mod._openGeneInGenesTab(gene);
        return;
      }
      const gt = TABS.built.find(t => t.id === "genes");
      if (!gt) return;
      TABS.activate("genes", VIEWER._ctx());
      if (typeof gt.mod._pickGene === "function") await gt.mod._pickGene(gene, VIEWER._ctx());
    } catch (e) { console.error("[cellqc] open gene failed:", e); }
  },

  // =======================================================================
  // Top genes table — values come straight from qc.json's ranked block, so
  // switching Top 25 / All only changes how many rows are emitted.
  // =======================================================================
  _renderGenes() {
    const host = this.rankEl?.querySelector(".cqc-rank");
    const sub = this.rankEl?.querySelector(".cqc-rank-sub");
    if (!host) return;
    const gb = this._genes;
    if (!gb || !gb.names || !gb.names.length) {
      if (sub) sub.textContent = "";
      host.innerHTML = `<p class="qc-placeholder cqc-na">Gene-level counts are not available for this dataset.</p>`;
      return;
    }
    // Ordering and values are the backend's, untouched: gb is already sorted
    // descending by total with a gene-name tie-break, and grand_total is the
    // whole-panel denominator.
    const total = gb.grand_total || 0;
    const canOpen = typeof openDataset === "function" && this._dataset;
    const lim = Math.min(this.TOP_N, gb.names.length);
    // ONE shared scale for every bar: rank 1 defines full width, so lengths
    // are directly comparable down the list.
    const max = gb.totals[0] || 1;

    const rows = [];
    for (let i = 0; i < lim; i++) {
      const t = gb.totals[i], nm = gb.names[i];
      const pct = total > 0 ? (t / total * 100) : 0;
      const w = Math.max(0.5, (t / max) * 100);
      const act = canOpen
        ? ` tabindex="0" role="button" class="cqc-rrow cqc-grow" data-gene="${escapeHtml(nm)}"` +
          ` aria-label="${escapeHtml(nm)}, ${pct.toFixed(2)} percent of total counts, ${fmtNum(t)} counts. Show in the Spatial Workspace"`
        : ` class="cqc-rrow"`;
      rows.push(
        `<div${act}>` +
          `<span class="cqc-rrank">${i + 1}</span>` +
          `<span class="cqc-rname" title="${escapeHtml(nm)}">${escapeHtml(nm)}</span>` +
          `<span class="cqc-rbar"><i style="width:${w.toFixed(2)}%"></i></span>` +
          `<span class="cqc-rpct">${pct.toFixed(2)}%</span>` +
          `<span class="cqc-rcount">${fmtNum(t)}</span>` +
        `</div>`);
    }
    host.innerHTML = rows.join("");
    if (sub) sub.textContent = `${fmtNum(lim)} of ${fmtNum(gb.n_genes)} genes`;

    if (canOpen) {
      const go = (e) => {
        const r = e.target.closest(".cqc-grow"); if (!r) return;
        if (e.type === "keydown") {
          if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
          e.preventDefault();
        }
        this.openGeneInWorkspace(r.dataset.gene);
      };
      // Delegated on the container, which is replaced wholesale on every
      // render, so listeners are never stacked.
      host.addEventListener("click", go);
      host.addEventListener("keydown", go);
    }
  },
};
