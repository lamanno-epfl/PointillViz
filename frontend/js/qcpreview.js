// PointillViz — Split View "Sample Quality Control" card preview.
//
// A compact, dataset-aware summary rendered inside the chooser card's square
// preview area: the per-cell depth distribution on the left, the top expressed
// genes on the right.
//
// NOTHING is computed here. Every number comes from the SAME precomputed
// `qc.json` the Sample Quality Control page itself renders:
//
//   * left  — `metrics[<id>].histogram` (the backend's own 40-bin robust
//             histogram) plus `availability` and `stats`. Preview bars are
//             contiguous GROUPS of those bins summed together, which is a
//             pure re-aggregation of the published counts, not a second
//             histogram. `sum(histogram.counts) === availability.n_valid` by
//             construction (backend/qc.py clips into the end bins), so the
//             percentages below are shares of the valid population.
//   * right — the `genes` block: already ranked descending by total counts
//             with a gene-name tie-break, and `grand_total` as the whole-panel
//             denominator. qc.py emits that block ONLY for a count-like
//             expression source, so a normalized/log-scaled matrix can never
//             reach this table.
//
// Bin wording, edge formatting, unit names and cell counts reuse the QC page's
// own helpers (qcBinLabel / qcCountLabel / qcMetricUI in app.js), so the
// preview and the full page can never describe the same bin differently.
//
// The expression matrix is never touched. The two upper quadrants need nothing
// but qc.json; the two lower ones (violin, cell complexity) read the per-cell
// arrays through QCVIOLINCORE's shared, per-dataset cache — ONE decode of
// meta.json + cells.bin + qc_percell.bin serving both, which the chooser
// already pays for when it opens.
//
// The module has TWO entry points, one per honest state of the panel:
//   * mount()     — qc.json is resolved (present, or definitively absent)
//   * computing() — no qc.json yet and the backend is deriving one right now
// They are separate because "we don't know" must never be drawn as "there is
// nothing". See computing() for the full argument.

const QCPREVIEW = {
  el: null,
  summaryEl: null,
  _token: 0,             // stale-async / dataset-switch guard
  _dataset: null,
  _distM: null,          // last rendered models, so the async panels can
  _genesM: null,         // rebuild the summary without refetching anything
  _violinInfo: null,     // {group, metric, categories} once the violin painted
  _violinReady: null,
  _cplxInfo: null,       // {n, x, y} once the complexity scatter painted
  _busy: false,          // true while computing() owns the host (see below)

  // Quadrant headings, named once. Each quadrant emits EXACTLY ONE of these,
  // in every state it can be in — data, loading, or unavailable — which is what
  // keeps the 2x2 grid's heading row aligned. (.qcp-h upper-cases in CSS, so the
  // casing here is only what a screen reader would read out.)
  H_DIST:   "Per-cell distribution",
  H_GENES:  "Top expressed genes",
  H_VIOLIN: "Violin",
  H_CPLX:   "Cell complexity",

  MAX_BARS: 20,          // upper bound on preview bars (see _previewBins)
  TOP_N: 10,             // exactly ten genes when ten are available
  CPLX_POINTS: 3000,     // stride-sample ceiling for the complexity scatter
  // Mirrors cellqc.js's own documented starting points, so the preview shows
  // the threshold lines where the full page will actually put them.
  TH_DEFAULT_X: 300,
  TH_DEFAULT_Y: 200,

  // Per-cell DEPTH metrics, in the documented preference order. `cell_area`
  // and any other non-depth metric is absent from this list on purpose, so it
  // can never be substituted for a depth distribution.
  METRIC_ORDER: ["genes_per_cell", "transcripts_per_cell", "umis_per_cell", "counts_per_cell"],

  // =======================================================================
  // Entry point — called by openViewChooser() once qc.json is in hand.
  // `qc` may be null (no metrics / fetch failed); both sides then report
  // their own unavailable state instead of inventing values.
  // =======================================================================
  mount(host, qc, datasetName, summaryHost) {
    this.destroy();
    if (!host) return;
    const token = ++this._token;
    this.el = host;
    this.summaryEl = summaryHost || null;
    this._dataset = datasetName || null;

    const dist = this._distModel(qc);
    const genes = this._genesModel(qc);
    if (token !== this._token) return;              // dataset changed mid-flight

    // Balanced 2x2 grid, kept as square as the preview box allows:
    //   per-cell distribution | top expressed genes
    //   violin                | cell complexity
    // The two qc.json-backed panels paint synchronously. The lower two need the
    // per-cell sidecar and the categorical codes, so they mount placeholders now
    // and are patched in by _mountPerCell() once QCVIOLINCORE resolves — ONE
    // load feeding both (cached, so opening the full QC view afterwards
    // refetches nothing).
    host.innerHTML = `
      <span class="qcp" aria-hidden="true">
        <span class="qcp-col qcp-dist"${dist ? ` data-accent="${dist.accent}"` : ""}>${this._distHtml(dist)}</span>
        <span class="qcp-col qcp-genes">${this._genesHtml(genes)}</span>
        <span class="qcp-col qcp-violin">${this._violinPending()}</span>
        <span class="qcp-col qcp-cplx">${this._complexityPending()}</span>
      </span>`;
    this._distM = dist; this._genesM = genes;
    this._violinInfo = null; this._violinReady = null; this._cplxInfo = null;
    this._summary(dist, genes);
    this._mountPerCell(qc, datasetName, token);
  },

  // Neutral placeholders while the shared loader resolves — never a synthetic
  // chart, so a slow load can't be mistaken for data.
  _violinPending()     { return this._naTitled(this.H_VIOLIN, "Loading…"); },
  _complexityPending() { return this._naTitled(this.H_CPLX,   "Loading…"); },

  // =======================================================================
  // BUSY — quality control is being computed for this dataset right now.
  //
  // A THIRD state, distinct from both of the ones above. The 2x2 grid says
  // "here is what this dataset has"; the per-quadrant "unavailable" copy says
  // "this dataset has none". Neither is true while a job is running, and
  // showing either would be the interface asserting something it does not yet
  // know. So the quadrants are replaced outright rather than filled with
  // placeholder charts — no skeleton bars, no grey scatter, nothing shaped like
  // data. Progress is exactly what the job reports.
  //
  // Called repeatedly, once per poll: the first call renders, the rest patch
  // the numbers in place. Rebuilding would restart the spinner's rotation on
  // every tick, which reads as stuttering rather than working.
  // =======================================================================
  computing(host, state, datasetName, summaryHost) {
    if (!host) return;
    if (this._busy && this.el === host && this._dataset === (datasetName || null)) {
      this._busyUpdate(state);
      return;
    }
    this.destroy();
    this.el = host;
    this.summaryEl = summaryHost || null;
    this._dataset = datasetName || null;
    this._busy = true;
    host.innerHTML = `
      <span class="qcp-busy" aria-hidden="true">
        <span class="spinner qcp-busy-spinner"></span>
        <span class="qcp-busy-title">Computing quality control…</span>
        <span class="qcp-busy-bar"><i style="width:0%"></i></span>
        <span class="qcp-busy-msg"></span>
      </span>`;
    this._busyUpdate(state);
  },

  _busyUpdate(state) {
    if (!this.el) return;
    const pct = Math.max(0, Math.min(100, Number(state && state.pct) || 0));
    const bar = this.el.querySelector(".qcp-busy-bar > i");
    const msg = this.el.querySelector(".qcp-busy-msg");
    if (bar) bar.style.width = `${pct}%`;
    const detail = (state && state.msg) ? String(state.msg) : "";
    if (msg) msg.textContent = `${Math.round(pct)}%${detail ? ` · ${detail}` : ""}`;
    // The card is a <button> and the visuals are aria-hidden, so this sentence
    // is the ONLY thing the panel's accessible name can say about its state.
    if (this.summaryEl) {
      this.summaryEl.textContent =
        `Preview: computing quality-control metrics for this dataset, ` +
        `${Math.round(pct)} percent complete${detail ? `, ${detail}` : ""}.`;
    }
  },

  // =======================================================================
  // failed() — the computation ran and could not finish.
  //
  // The THIRD terminal state, and the reason it exists: routing an error
  // through mount() with a null qc renders the ordinary "unavailable"
  // quadrants, which say "this dataset has no quality control". That would
  // misreport the failure — a failure is not a fact about the data, and
  // stating it as one sends the user off to fix their import when the truth
  // is that the server hit an error and a retry may well work. Same four
  // quadrants so the panel keeps its shape, different wording, and the reason
  // carried into the accessible name.
  // =======================================================================
  failed(host, state, datasetName, summaryHost) {
    if (!host) return;
    this.destroy();
    this.el = host;
    this.summaryEl = summaryHost || null;
    this._dataset = datasetName || null;
    const reason = (state && state.error) ? String(state.error) : "";
    host.innerHTML = `
      <span class="qcp-grid qcp-failed">
        <span class="qcp-cell">${this._naTitled(this.H_DIST,   "Could not be computed")}</span>
        <span class="qcp-cell">${this._naTitled(this.H_GENES,  "Could not be computed")}</span>
        <span class="qcp-cell">${this._naTitled(this.H_VIOLIN, "Could not be computed")}</span>
        <span class="qcp-cell">${this._naTitled(this.H_CPLX,   "Could not be computed")}</span>
      </span>`;
    if (this.summaryEl) {
      this.summaryEl.textContent =
        "Preview: quality-control metrics could not be computed for this dataset" +
        (reason ? `: ${reason}` : "") + ". Re-opening this dataset will try again.";
    }
  },

  // Idempotent: clearing the host removes every node (and with it every
  // `title` tooltip) this module created, so re-entering Split View can never
  // stack a second chart, row set or listener. No listeners or observers are
  // registered at all — hovering uses native `title` tooltips.
  destroy() {
    this._token++;
    if (this.el) this.el.innerHTML = "";
    if (this.summaryEl) this.summaryEl.textContent = "";
    this.el = null; this.summaryEl = null; this._dataset = null;
    this._busy = false;
  },

  // =======================================================================
  // Left — per-cell depth distribution
  // =======================================================================
  // Picks the first metric in METRIC_ORDER that the BACKEND marked available
  // and that published a usable histogram. Returns null when none qualifies.
  _distModel(qc) {
    const reg = (qc && qc.metrics) || {};
    for (const id of this.METRIC_ORDER) {
      const m = reg[id];
      if (!m || !((m.availability || {}).available)) continue;
      const h = m.histogram || {};
      const counts = Array.isArray(h.counts) ? h.counts : null;
      if (!counts || !counts.length) continue;
      if (!Number.isFinite(h.lo) || !Number.isFinite(h.hi) || !(h.hi > h.lo)) continue;

      const nBins = this._previewBins(counts.length);
      const group = counts.length / nBins;
      const bars = new Array(nBins).fill(0);
      for (let i = 0; i < counts.length; i++) {
        const v = Number(counts[i]);
        if (Number.isFinite(v)) bars[Math.min(nBins - 1, Math.floor(i / group))] += v;
      }
      const total = bars.reduce((a, b) => a + b, 0);
      if (!(total > 0)) continue;

      // The exact ctx shape qcBinLabel() expects, so bin wording (including
      // the ≤ / ≥ clipped-edge cases) is the QC page's, not a copy of it.
      const ui = (typeof qcMetricUI === "function") ? qcMetricUI({ ...m, id }) : { many: m.unit || "", integer: false };
      const ctx = { lo: h.lo, hi: h.hi, n: nBins, ui, stats: m.stats || {} };
      const raw = String(m.label || id).trim();
      return {
        id, ctx, bars, total, unit: m.unit || "",
        label: raw ? raw.charAt(0).toUpperCase() + raw.slice(1).toLowerCase() : id,
        max: Math.max(...bars),
        // Same registry -> semantic-accent mapping the QC page uses, so the
        // bars resolve to the identical --qc-accent token (mint = --phosphor).
        accent: (typeof qcAccentName === "function") ? qcAccentName(m.color) : "neutral",
      };
    }
    return null;
  },

  // Largest divisor of `n` that is <= MAX_BARS, so every preview bar spans the
  // same whole number of backend bins and the group edges land exactly on
  // backend edges — otherwise qcBinLabel() would describe the wrong range.
  // A count with no such divisor (e.g. a prime) simply draws every bin.
  _previewBins(n) {
    for (let d = Math.min(this.MAX_BARS, n); d >= 2; d--) if (n % d === 0) return d;
    return n;
  },

  _distHtml(d) {
    if (!d) return this._naTitled(this.H_DIST, "Per-cell QC unavailable");
    const label = (typeof qcBinLabel === "function")
      ? (i) => qcBinLabel(d.ctx, i, false)
      : (i) => String(i);
    const cells = (typeof qcCountLabel === "function")
      ? (c) => qcCountLabel(c)
      : (c) => `${Number(c || 0).toLocaleString()} cells`;
    const many = d.ctx.ui.many ? ` ${d.ctx.ui.many}` : "";

    const bars = d.bars.map((c, i) => {
      const pct = d.total > 0 ? (c / d.total * 100) : 0;
      const h = d.max > 0 ? Math.max(c > 0 ? 2 : 0, c / d.max * 100) : 0;
      // Decorative: no title tooltip (the whole preview is pointer-events:none).
      void label; void cells; void many; void pct;
      return `<span class="qcp-bar" style="height:${h.toFixed(2)}%"></span>`;
    }).join("");

    // Compact axis: the drawn span's own ends, plus a midpoint when the
    // preview is wide enough for it (CSS hides it on the narrowest cards).
    const F = (x) => (typeof qcEdgeFmt === "function") ? qcEdgeFmt(x, d.ctx.ui.integer) : String(Math.round(x));
    return `
      <span class="qcp-h">${this.H_DIST}</span>
      <span class="qcp-plot">${bars}</span>
      <span class="qcp-axis">
        <span>${escapeHtml(F(d.ctx.lo))}</span>
        <span class="qcp-axis-mid">${escapeHtml(F((d.ctx.lo + d.ctx.hi) / 2))}</span>
        <span>${escapeHtml(F(d.ctx.hi))}</span>
      </span>
      <span class="qcp-cap">${escapeHtml(d.label)}</span>`;
  },

  // =======================================================================
  // Right — top expressed genes (the backend's ranking, untouched)
  // =======================================================================
  _genesModel(qc) {
    const g = (qc && qc.genes) || null;
    if (!g || !Array.isArray(g.names) || !Array.isArray(g.totals)) return null;
    const n = Math.min(g.names.length, g.totals.length);
    if (!n) return null;
    const grand = Number(g.grand_total) || 0;
    const rows = [];
    for (let i = 0; i < n && rows.length < this.TOP_N; i++) {
      const t = Number(g.totals[i]);
      const nm = g.names[i];
      if (!Number.isFinite(t) || nm == null) continue;   // never fabricate a row
      rows.push({ rank: rows.length + 1, name: String(nm), total: t,
                  pct: grand > 0 ? (t / grand * 100) : null });
    }
    if (!rows.length) return null;
    // Bars are scaled against the largest DISPLAYED value.
    return { rows, max: Math.max(...rows.map(r => r.total)) || 1, nGenes: g.n_genes || n, grand };
  },

  _genesHtml(g) {
    if (!g) return this._naTitled(this.H_GENES, "Raw-count ranking unavailable");
    const rows = g.rows.map(r => {
      const w = Math.max(2, (r.total / g.max) * 100);
      const pct = r.pct == null ? "—" : `${r.pct.toFixed(1)}%`;
      return `<span class="qcp-row">` +
               `<span class="qcp-rank">${r.rank}</span>` +
               `<span class="qcp-name">${escapeHtml(r.name)}</span>` +
               `<span class="qcp-gbar"><i style="width:${w.toFixed(2)}%"></i></span>` +
               `<span class="qcp-pct">${pct}</span>` +
             `</span>`;
    }).join("");
    return `<span class="qcp-h">${this.H_GENES}</span><span class="qcp-rows">${rows}</span>`;
  },

  // =======================================================================
  // Lower-left — Violin plot (REAL DATA).
  //
  // A compact rendering of the full "QC distributions by annotation" card:
  // per-cell QC metric split by a categorical annotation. Every number and
  // every colour comes from QCVIOLINCORE — the same discovery, availability
  // rules, category mapping, missing-value handling, KDE/bandwidth, shared Y
  // domain, statistics, tick selection and canonical level palette the full
  // card uses. No density or statistic is reimplemented here; this function
  // only lays the results out as SVG.
  //
  // Two deliberate, documented differences from the full card's DEFAULT VIEW:
  //   * categories are the first five in CANONICAL level order (the card's
  //     default view sorts by descending cell count), because the preview must
  //     not imply a ranking it does not draw;
  //   * ticks target ~3 instead of ~5, via the shared ticks(lo, hi, steps).
  // Neither changes any computed value.
  // =======================================================================
  VIOLIN_N: 5,                 // violins shown when five valid categories exist

  // Kicked off by mount(); patches only the violin quadrant when it resolves.
  // ONE shared load feeds BOTH lower quadrants — the violin and the cell-
  // complexity scatter draw from the same decoded per-cell arrays, so the
  // second chart costs no request and no second decode.
  async _mountPerCell(qc, name, token) {
    const cell = this.el && this.el.querySelector(".qcp-violin");
    if (!cell || !qc || !name || typeof QCVIOLINCORE === "undefined") {
      if (cell && token === this._token) {
        cell.innerHTML = this._violinNa();
        const c = this.el && this.el.querySelector(".qcp-cplx");
        if (c) c.innerHTML = this._complexityNa();
      }
      return;
    }
    let res;
    try { res = await QCVIOLINCORE.load(name, qc); }
    catch (_) { res = { ok: false }; }
    // Stale-async guard: a dataset switch or a chooser close bumps _token, so a
    // late reply for the previous dataset can never paint into this one.
    if (token !== this._token || this._dataset !== name || !this.el) return;
    const ok = !!(res && res.ok);
    const host = this.el.querySelector(".qcp-violin");
    if (!host) return;
    host.innerHTML = ok ? this._violinHtml(res) : this._violinNa();
    this._violinReady = ok ? this._violinInfo : null;
    const cplx = this.el.querySelector(".qcp-cplx");
    if (cplx) cplx.innerHTML = ok ? this._complexityHtml(res, qc) : this._complexityNa();
    this._summary(this._distM, this._genesM);
  },

  _violinNa() { return this._naTitled(this.H_VIOLIN, "Violin data unavailable"); },

  _violinHtml(res) {
    const group = res.groups.find(g => g.id === QCVIOLINCORE.defaultGroup(res.groups)) || res.groups[0];
    const metric = res.metrics.find(m => m.id === QCVIOLINCORE.defaultMetric(res.metrics)) || res.metrics[0];
    if (!group || !metric) return this._violinNa();

    // `per` is indexed BY LEVEL, so dropping the empty entries preserves the
    // annotation's canonical order. Levels with no valid metric value are
    // null here, and cells at the missing sentinel (group.missingIdx — 255 on
    // u8 columns, 65535 on u16) never reach levelStats().
    const st = QCVIOLINCORE.levelStats(group, metric);
    const shown = st.per.filter(Boolean).slice(0, this.VIOLIN_N);
    if (!shown.length) return this._violinNa();

    const { lo, hi } = QCVIOLINCORE.sharedDomain(shown);     // ONE domain, all violins
    const ticks = QCVIOLINCORE.ticks(lo, hi, 2);             // ~3 readable ticks

    const W = 100, H = 94, mL = 16, mR = 3, mT = 4, mB = 22;
    const x0 = mL, y0 = mT, pw = W - mL - mR, ph = H - mT - mB;
    const yOf = (v) => y0 + ph - ((v - lo) / (hi - lo)) * ph;
    const slot = pw / shown.length;
    // Same shape rule as the card: 42% of the slot, capped at the card's own
    // 26px-of-572px maximum expressed as a fraction of the plot width.
    const half = Math.min(slot * 0.42, pw * 0.0455);

    const css = getComputedStyle(document.body);
    const axisCol = (css.getPropertyValue("--text-muted") || "#888").trim();
    const gridCol = (css.getPropertyValue("--rule-soft") || "rgba(128,128,128,.2)").trim();

    let g = "";
    for (const t of ticks) {
      const Y = yOf(t).toFixed(2);
      g += `<line x1="${x0}" y1="${Y}" x2="${(x0 + pw).toFixed(2)}" y2="${Y}" stroke="${gridCol}" stroke-width="0.35" opacity="0.5"/>`;
    }
    shown.forEach((sv, i) => {
      const cx = x0 + slot * (i + 0.5);
      const dens = QCVIOLINCORE.density(sv.sorted, lo, hi, QCVIOLINCORE.KDE_N);
      let dmax = 0; for (const v of dens) if (v > dmax) dmax = v;
      const P = QCVIOLINCORE.paintForLevel(group, sv.level);
      const pts = [];
      for (let k = 0; k < dens.length; k++) {
        const y = y0 + ph - (k / (dens.length - 1)) * ph;
        pts.push(`${(cx - (dmax ? dens[k] / dmax : 0) * half).toFixed(2)} ${y.toFixed(2)}`);
      }
      for (let k = dens.length - 1; k >= 0; k--) {
        const y = y0 + ph - (k / (dens.length - 1)) * ph;
        pts.push(`${(cx + (dmax ? dens[k] / dmax : 0) * half).toFixed(2)} ${y.toFixed(2)}`);
      }
      g += `<path d="M${pts.join(" L")} Z" fill="${P.fill}" stroke="${P.stroke}" stroke-width="0.45"/>`;
      // IQR bar + median tick — the card's own neutral tones and proportions,
      // widened only enough to stay visible at preview scale.
      const yq3 = yOf(sv.q3), yq1 = yOf(sv.q1), wIqr = Math.max(0.7, half * 0.22);
      g += `<rect x="${(cx - wIqr / 2).toFixed(2)}" y="${yq3.toFixed(2)}" width="${wIqr.toFixed(2)}"` +
           ` height="${Math.max(0.4, yq1 - yq3).toFixed(2)}" fill="${P.iqr}" opacity="0.95"/>`;
      g += `<rect x="${(cx - half * 0.5).toFixed(2)}" y="${(yOf(sv.median) - 0.4).toFixed(2)}"` +
           ` width="${half.toFixed(2)}" height="0.8" fill="${P.median}" opacity="0.95"/>`;
    });

    // Axes: one Y line, one X baseline, ~3 ticks, metric name on Y.
    g += `<path d="M${x0} ${y0} L${x0} ${(y0 + ph).toFixed(2)} L${(x0 + pw).toFixed(2)} ${(y0 + ph).toFixed(2)}"` +
         ` fill="none" stroke="${axisCol}" stroke-width="0.4" opacity="0.7"/>`;
    for (const t of ticks) {
      g += `<text x="${x0 - 1.4}" y="${yOf(t).toFixed(2)}" fill="${axisCol}" opacity="0.95" font-size="3.2"` +
           ` text-anchor="end" dominant-baseline="middle">${escapeHtml(QCVIOLINCORE.tickLabel(t))}</text>`;
    }
    const yTitle = `${metric.label}${metric.unit ? ` (${metric.unit})` : ""}`;
    g += `<text transform="translate(3.4 ${(y0 + ph / 2).toFixed(2)}) rotate(-90)" fill="${axisCol}" opacity="0.95"` +
         ` font-size="3.4" text-anchor="middle">${escapeHtml(yTitle)}</text>`;

    // Angled category labels, truncated to the shortest prefix that still
    // tells the shown categories apart (deterministic, data-dependent only).
    const labs = this._fitLabels(shown.map(sv => String(sv.label)));
    shown.forEach((sv, i) => {
      const cx = x0 + slot * (i + 0.5);
      g += `<text transform="translate(${cx.toFixed(2)} ${(y0 + ph + 2.6).toFixed(2)}) rotate(-45)"` +
           ` fill="${axisCol}" opacity="0.95" font-size="3" text-anchor="end">${escapeHtml(labs[i])}</text>`;
    });

    this._violinInfo = { group: group.label, groupId: group.id, metric: metric.label,
                         metricId: metric.id, categories: shown.map(sv => String(sv.label)) };
    return `<span class="qcp-h">BY ${escapeHtml(group.label.toUpperCase())}</span>` +
      `<span class="qcp-svgwrap"><svg class="qcp-svg qcp-vsvg" viewBox="0 0 ${W} ${H}"` +
      ` preserveAspectRatio="xMidYMid meet" focusable="false" aria-hidden="true">${g}</svg></span>`;
  },

  // Shortest prefix in [6, 14] that keeps every shown label distinct; falls
  // back to 14 when even that collides. Deterministic — depends only on the
  // labels themselves, never on width, theme or render order.
  _fitLabels(names) {
    const MAXL = 14;
    if (names.every(n => n.length <= MAXL)) {
      if (new Set(names).size === names.length) return names.slice();
    }
    for (let k = 6; k <= MAXL; k++) {
      const cut = names.map(n => (n.length <= k ? n : n.slice(0, k - 1) + "…"));
      if (new Set(cut).size === names.length) return cut;
    }
    return names.map(n => (n.length <= MAXL ? n : n.slice(0, MAXL - 1) + "…"));
  },

  // =======================================================================
  // Lower-right — Cell Complexity (REAL per-cell scatter).
  //
  // The same pairing the full page plots: per-cell transcripts against
  // detected genes. The values come from the per-cell arrays QCVIOLINCORE has
  // ALREADY decoded for the violin, so drawing real cells here costs no extra
  // request and no second decode.
  //
  // Geometry mirrors cellqc.js `_bake()` so the thumbnail previews the actual
  // plot rather than resembling it: linear axes anchored at the ORIGIN (0..max
  // on both, not min..max), eligibility = both metrics finite (cellqc `_prep`),
  // and the two exploratory threshold lines at cellqc's own documented
  // defaults clamped into the data range (cellqc `_thInit`) — solid vertical in
  // the X metric's registry colour, dashed horizontal in the Y metric's, as
  // `_overlay()` draws them. Encoding stays the shared one: neutral grey points
  // at .qcp-pt's alpha, matching the card's own accumulate-alpha look.
  //
  // A deterministic stride sample bounds the node count. It selects a uniform
  // subset of the eligible cells and never reweights, smooths, bins or
  // rescales anything, so the shape shown is the data's own.
  // =======================================================================
  _complexityHtml(res, qc) {
    this._cplxInfo = null;
    const reg = (qc && qc.metrics) || {};
    const byId = (id) => ((res && res.metrics) || []).find(m => m.id === id);
    const mx = byId("transcripts_per_cell");      // cellqc A.x
    const my = byId("genes_per_cell");            // cellqc A.y
    if (!mx || !my || !mx.values || !my.values) return this._complexityNa();
    const xv = mx.values, yv = my.values;
    const n = Math.min(xv.length, yv.length);

    // Eligible ⇔ BOTH metrics finite for that cell — the same rule the card
    // uses. Non-finite values are excluded, never coerced to 0.
    const idx = new Uint32Array(n);
    let k = 0, xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
    for (let i = 0; i < n; i++) {
      const a = xv[i], b = yv[i];
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      if (a < xMin) xMin = a; if (a > xMax) xMax = a;
      if (b < yMin) yMin = b; if (b > yMax) yMax = b;
      idx[k++] = i;
    }
    if (!k || !(xMax > 0) || !(yMax > 0)) return this._complexityNa();

    const col = (id) => { const c = (reg[id] || {}).color;
      return (typeof c === "string" && /^#[0-9a-f]{3,8}$/i.test(c)) ? c : null; };
    const xCol = col("transcripts_per_cell"), yCol = col("genes_per_cell");
    const W = 100, H = 76, x0 = 8, y0 = 6, pw = 84, ph = 56;
    const sx = (v) => x0 + (v / xMax) * pw;
    const sy = (v) => y0 + ph - (v / yMax) * ph;

    let g = "";
    const step = Math.max(1, Math.ceil(k / this.CPLX_POINTS));
    let shown = 0;
    for (let j = 0; j < k; j += step) {
      const i = idx[j];
      g += `<circle class="qcp-pt" cx="${sx(xv[i]).toFixed(1)}" cy="${sy(yv[i]).toFixed(1)}" r="0.9"/>`;
      shown++;
    }
    const clamp = (v, lo, hi) => (v < lo ? lo : (v > hi ? hi : v));
    const tx = sx(clamp(this.TH_DEFAULT_X, xMin, xMax));
    const ty = sy(clamp(this.TH_DEFAULT_Y, yMin, yMax));
    g += `<line x1="${tx.toFixed(1)}" y1="${y0}" x2="${tx.toFixed(1)}" y2="${y0 + ph}" stroke="${xCol || "currentColor"}" stroke-width="1.2"/>`;
    g += `<line x1="${x0}" y1="${ty.toFixed(1)}" x2="${x0 + pw}" y2="${ty.toFixed(1)}" stroke="${yCol || "currentColor"}" stroke-width="1.2" stroke-dasharray="4 3"/>`;
    g += `<path class="qcp-ax" d="M${x0} ${y0} L${x0} ${y0 + ph} L${x0 + pw} ${y0 + ph}" fill="none"/>`;

    this._cplxInfo = { n: k, shown, x: mx.label, y: my.label };
    return `<span class="qcp-h">${this.H_CPLX}</span>` +
      `<span class="qcp-svgwrap"><svg class="qcp-svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet"` +
      ` focusable="false" aria-hidden="true">${g}</svg></span>`;
  },

  // No synthetic stand-in: a dataset whose expression source is not count-like
  // has no transcript metric at all (qc.py refuses to publish one), and drawing
  // a decorative cloud there would suggest data that does not exist.
  _complexityNa() { return this._naTitled(this.H_CPLX, "Cell complexity unavailable"); },

  // ONE quadrant = one heading + one body, in every state.
  //
  // The heading belongs to the CALLER in all four quadrants and in both
  // states, so the grid rows line up whatever each quadrant can show.
  _na(msg) {
    return `<span class="qcp-na">${escapeHtml(msg)}</span>`;
  },
  // Heading + unavailable message, for a quadrant that knows its own title.
  _naTitled(title, msg) {
    return `<span class="qcp-h">${escapeHtml(title)}</span>${this._na(msg)}`;
  },

  // The card is a <button>, so the visuals stay aria-hidden and this one
  // sentence carries the preview into the button's accessible name.
  _summary(dist, genes) {
    if (!this.summaryEl) return;
    const parts = [];
    parts.push(dist
      ? `Per-cell distribution of ${dist.label.toLowerCase()}${dist.unit ? ` in ${dist.unit}` : ""}, ` +
        `${fmtNum(dist.total)} valid cells across ${dist.bars.length} bins.`
      : "Per-cell quality-control distribution unavailable for this dataset.");
    parts.push(genes
      ? `Top ${genes.rows.length} of ${fmtNum(genes.nGenes)} genes by total counts.`
      : "Raw-count gene ranking unavailable for this dataset.");
    const v = this._violinInfo;
    parts.push(v
      ? `Violin of ${v.metric.toLowerCase()} across ${v.categories.length} ${v.group.toLowerCase()}: ` +
        `${v.categories.join(", ")}.`
      : "Violin data unavailable for this dataset.");
    const c = this._cplxInfo;
    parts.push(c
      ? `Cell complexity: ${c.x.toLowerCase()} against ${c.y.toLowerCase()} for ${fmtNum(c.n)} cells.`
      : "Cell complexity unavailable for this dataset.");
    this.summaryEl.textContent = `Preview: ${parts.join(" ")}`;
  },
};
