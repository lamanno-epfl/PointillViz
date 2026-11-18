// PointillViz — the Split View (#view-chooser): what each of its two halves shows.
//
// The screen after a dataset is picked is two full-height fields side by side,
// Quality Control on the left and the Tissue on the right, each ONE standardized
// picture of the dataset with the same composition for every dataset:
//
//   left  — the three core QC metrics of the backend's registry (backend/qc.py
//           METRIC_REGISTRY), always the same three rows in the same order:
//           genes per cell, transcripts per cell, cell area. Each row is the
//           metric's own published 40-bin histogram from qc.json, as columns of
//           points in the metric's registry colour, with
//           its middle half (p25–p75) banded and the median marked, over a strip of
//           every cell type's own median in that type's map colour. A metric
//           this dataset does not have keeps its row and says so, so the rows
//           of two datasets always line up. Beside the rows: the cell-
//           complexity cloud (genes against transcripts, each cell in its
//           type's colour) and the most expressed genes; under them three
//           numbers, level with the Tissue half's: transcripts, genes
//           detected, and the top ten genes' share.
//   right — the stored specimen preview (thumbnail.png, fitted and oriented by
//           THUMBS exactly as on the Home cards; for an atlas it is the cohort
//           montage), replaced for a 2D section by the sharper Home specimen
//           decal once that is built, and three headline numbers: cells, genes,
//           and cell types (sections for an atlas).
//
// The rows, the gene list and the numbers read qc.json alone. The cell-type
// strips and the cloud need per-cell values, read through QCVIOLINCORE.load —
// the QC page's own cached decode of meta.json + cells.bin + qc_percell.bin —
// so opening the QC page afterwards costs no second download. They arrive a
// moment later. The right half reads the /api/datasets entry,
// meta.json and those two pictures. app.js owns the
// state machine (dataset identity, the lazily computed QC, the gate); this file
// only turns a state into markup.
//
// Everything visual is aria-hidden: each half is one <button> whose accessible
// name is its label plus a short sentence (qcSummary / the stats' own text).
const SPLITVIEW = {
  // The registry's three core metrics, in the order the rows are drawn. The
  // accent is the registry colour's name (qcAccentName in app.js); it is the
  // fallback for a metric qc.json does not carry at all, so an absent row still
  // sits in its usual colour family.
  ROWS: [
    { id: "genes_per_cell",       name: "Genes per cell",       accent: "mint" },
    { id: "transcripts_per_cell", name: "Transcripts per cell", accent: "indigo" },
    { id: "cell_area",            name: "Cell area",            accent: "gold" },
  ],
  // Rows of the gene list, cell types in a row's strip (the most populous
  // first), and the cloud's stride-sample ceiling.
  TOP_GENES: 8,
  RUG_MAX: 80,
  CLOUD_POINTS: 16000,

  // The page's title, by the rule of the label on Home's showcase (displayName in
  // specimen.js): the title when it is more than the raw id, else the tissue the
  // dataset records, else nothing and the caller shows the id.
  titleOf(entry, meta) {
    if (entry && entry.title && entry.title !== entry.name) return entry.title;
    return (meta && meta.provenance && meta.provenance.tissue) || (entry && entry.name) || "";
  },

  // ===== Quality Control half =================================================

  /**
   * Paint the QC half for one state of the dataset's QC:
   *   {phase: "loading"}                    — not resolved yet: an empty field
   *   {phase: "computing", pct, msg}        — the backend is deriving it now
   *   {phase: "ready" | "unavailable", qc}  — resolved (qc may lack metrics)
   *   {phase: "error", error}               — the computation failed
   * Repeated "computing" calls patch the progress in place, so the bar eases
   * forward instead of being rebuilt on every poll.
   */
  renderQc(host, st) {
    if (!host) return;
    const phase = (st && st.phase) || "loading";
    // Every render retires a per-cell paint still in flight for an earlier one
    // (a dataset switch, a recompute): _perCell compares this before it paints.
    host.dataset.svSeq = String((Number(host.dataset.svSeq) || 0) + 1);
    const stats = this._statsHost(host);
    if (stats && phase !== "ready" && phase !== "unavailable") stats.replaceChildren();
    if (phase === "computing") {
      const live = host.querySelector(".sv-busy");
      if (live) { this._busyUpdate(live, st); return; }
      host.innerHTML = `
        <span class="sv-note sv-busy">
          <span class="sv-note-title">Computing quality control</span>
          <span class="sv-busy-bar"><i></i></span>
          <span class="sv-note-msg"></span>
        </span>`;
      this._busyUpdate(host.querySelector(".sv-busy"), st);
      return;
    }
    if (phase === "loading") { host.replaceChildren(); return; }
    if (phase === "error") {
      host.innerHTML = `
        <span class="sv-note">
          <span class="sv-note-title">Quality control could not be computed</span>
          <span class="sv-note-msg">Open to try again</span>
        </span>`;
      return;
    }
    const qc = st.qc || null;
    if (stats) this._statsInto(stats, qc);
    if (!this.hasMetrics(qc)) {
      host.innerHTML = `
        <span class="sv-note">
          <span class="sv-note-title">No quality-control metrics</span>
          <span class="sv-note-msg">This dataset has none to review</span>
        </span>`;
      return;
    }
    // The side column shows only what this dataset can fill: a cloud needs both
    // per-cell metrics, the gene list a count-like gene block. Without either,
    // the rows keep the whole field.
    const genes = this._genesModel(qc);
    const cloud = this._cloudPossible(qc);
    const side = (genes || cloud)
      ? `<span class="sv-side">${cloud ? this._cloudHtml() : ""}${genes ? this._genesHtml(genes) : ""}</span>`
      : "";
    host.innerHTML = `
      <span class="sv-qc${side ? "" : " is-single"}">
        <span class="sv-ridges">${this.ROWS.map(r => this._rowHtml(r, qc)).join("")}</span>
        ${side}
      </span>`;
    host.querySelectorAll(".sv-ridge-bars").forEach((svg) => this._dotsInto(svg));
    if (st.name) this._perCell(host, qc, st.name, host.dataset.svSeq);
  },

  // The QC half's numbers sit outside its picture, as the Tissue half's do, so
  // the two rows share one baseline.
  _statsHost(host) {
    const half = host.closest && host.closest(".sv-half");
    return half ? half.querySelector(".sv-qc-stats") : null;
  },

  /**
   * Three numbers from qc.json's gene block (emitted only for a count-like
   * expression source): all transcripts, the genes detected at least once,
   * and the share of all transcripts held by the ten most expressed genes (the
   * block is ranked by total). A dataset without that block shows none of
   * them rather than a stand-in.
   */
  _statsModel(qc) {
    const g = qc && qc.genes;
    const totals = g && Array.isArray(g.totals) ? g.totals.map(Number) : null;
    const grand = g ? Number(g.grand_total) : NaN;
    if (!totals || !totals.length) return [];
    const out = [];
    if (grand > 0) out.push({ v: this._abbr(grand), label: "transcripts" });
    const detected = totals.reduce((a, t) => a + (t > 0 ? 1 : 0), 0);
    out.push({ v: detected.toLocaleString("en-US"), label: detected === 1 ? "gene detected" : "genes detected" });
    if (grand > 0) {
      const top = totals.slice(0, 10).reduce((a, t) => a + (t > 0 ? t : 0), 0);
      out.push({ v: `${(top / grand * 100).toFixed(1)}%`, label: "top-10 share" });
    }
    return out;
  },

  _statsInto(el, qc) {
    el.innerHTML = this._statsModel(qc)
      .map(s => `<span class="sv-stat"><b>${s.v}</b> <i>${s.label}</i></span>`).join("");
  },

  // 12,345,678 → "12.3M": a total, read at a glance; the exact number is in
  // the half's accessible sentence and on the QC page.
  _abbr(n) {
    const a = Math.abs(n);
    if (a >= 1e9) return `${(n / 1e9).toFixed(a >= 1e10 ? 0 : 1)}B`;
    if (a >= 1e6) return `${(n / 1e6).toFixed(a >= 1e7 ? 1 : 2)}M`;
    if (a >= 1e4) return `${(n / 1e3).toFixed(0)}K`;
    return Math.round(n).toLocaleString("en-US");
  },

  // ---- most expressed genes (qc.json's own ranking, untouched) ---------------
  _genesModel(qc) {
    const g = (qc && qc.genes) || null;
    if (!g || !Array.isArray(g.names) || !Array.isArray(g.totals)) return null;
    const n = Math.min(g.names.length, g.totals.length);
    const grand = Number(g.grand_total) || 0;
    const rows = [];
    for (let i = 0; i < n && rows.length < this.TOP_GENES; i++) {
      const t = Number(g.totals[i]);
      if (!Number.isFinite(t) || g.names[i] == null) continue;   // never fabricate a row
      rows.push({ rank: rows.length + 1, name: String(g.names[i]), total: t,
                  pct: grand > 0 ? t / grand * 100 : null });
    }
    if (!rows.length) return null;
    return { rows, max: Math.max(...rows.map(r => r.total)) || 1 };
  },

  _genesHtml(g) {
    const esc = (s) => s.replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const rows = g.rows.map(r => `
          <span class="sv-gene-rank">${r.rank}</span>
          <span class="sv-gene-name">${esc(r.name)}</span>
          <span class="sv-gene-bar"><i style="--w:${Math.max(2, r.total / g.max * 100).toFixed(1)}%"></i></span>
          <span class="sv-gene-pct">${r.pct == null ? "—" : `${r.pct.toFixed(r.pct >= 10 ? 0 : 1)}%`}</span>`).join("");
    return `
      <span class="sv-panel sv-genes">
        <span class="sv-panel-head"><span class="sv-panel-name">Top genes</span><span class="sv-panel-sub">of all transcripts</span></span>
        <span class="sv-gene-list">${rows}</span>
      </span>`;
  },

  // ---- cell complexity -------------------------------------------------------
  // Possible when both axes are per-cell metrics qc.json publishes in its
  // qc_percell.bin sidecar; the picture itself arrives with the per-cell load.
  _cloudPossible(qc) {
    const pc = qc && qc.per_cell;
    const fields = pc && Array.isArray(pc.fields) ? pc.fields : [];
    const ok = (id) => fields.includes(id) && !!(((qc.metrics || {})[id] || {}).availability || {}).available;
    return ok("genes_per_cell") && ok("transcripts_per_cell");
  },

  _cloudHtml() {
    return `
      <span class="sv-panel sv-cloud">
        <span class="sv-panel-head"><span class="sv-panel-name">Cell complexity</span></span>
        <span class="sv-cloud-plot"><canvas></canvas><span class="sv-cloud-tick sv-cloud-y"></span><span class="sv-cloud-tick sv-cloud-x"></span></span>
      </span>`;
  },

  /**
   * The per-cell layer: each row's cell-type strip and the complexity cloud,
   * from QCVIOLINCORE's decode (cached per dataset, shared with the QC page).
   * `seq` is the render this belongs to; a later render retires it.
   */
  async _perCell(host, qc, name, seq) {
    if (typeof QCVIOLINCORE === "undefined") return;
    let res = null;
    try { res = await QCVIOLINCORE.load(name, qc); } catch (_) { res = null; }
    if (!host.isConnected || host.dataset.svSeq !== seq || !res || !res.ok) return;
    const gid = QCVIOLINCORE.defaultGroup(res.groups);
    const group = res.groups.find(g => g.id === gid) || res.groups[0];
    for (const row of this.ROWS) this._rugInto(host, row.id, res, group);
    this._cloudInto(host, res, group);
  },

  // One row's strip: every cell type's median of that metric, on the row's own
  // axis, in the type's map colour — the spread between populations that the
  // pooled histogram above cannot show. The most populous types first, so a
  // taxonomy of a thousand supertypes does not turn the strip into a smear.
  _rugInto(host, id, res, group) {
    const rug = host.querySelector(`.sv-ridge[data-metric="${id}"] .sv-rug`);
    const metric = res.metrics.find(m => m.id === id);
    if (!rug || !metric || !group) return;
    const d0 = Number(rug.dataset.d0), d1 = Number(rug.dataset.d1);
    if (!(d1 > d0)) return;
    const shown = QCVIOLINCORE.levelStats(group, metric).per.filter(Boolean)
      .sort((a, b) => b.n - a.n).slice(0, this.RUG_MAX);
    rug.innerHTML = shown.map(s => {
      const x = Math.min(1, Math.max(0, (s.median - d0) / (d1 - d0)));
      return `<i style="left:${(x * 100).toFixed(2)}%;background:${QCVIOLINCORE.levelHex(group, s.level)}"></i>`;
    }).join("");
  },

  // The cloud's data: a deterministic stride sample of the cells with both
  // values finite (never reweighted or binned), each with its type's colour.
  // Axes run from 0 to the 99.5th percentile, so a handful of extreme cells
  // does not squeeze the rest into a corner; those few lie outside the frame,
  // as on any clipped axis (the QC page plots every cell).
  _cloudInto(host, res, group) {
    const canvas = host.querySelector(".sv-cloud canvas");
    const mx = res.metrics.find(m => m.id === "transcripts_per_cell");
    const my = res.metrics.find(m => m.id === "genes_per_cell");
    if (!canvas || !mx || !my) return;
    const xv = mx.values, yv = my.values, n = Math.min(xv.length, yv.length);
    const ok = [];
    for (let i = 0; i < n; i++) if (Number.isFinite(xv[i]) && Number.isFinite(yv[i])) ok.push(i);
    if (!ok.length) return;
    const step = Math.max(1, Math.ceil(ok.length / this.CLOUD_POINTS));
    const idx = ok.filter((_, k) => k % step === 0);
    const q995 = (vals) => {
      const a = Float32Array.from(idx, i => vals[i]).sort();
      return a[Math.min(a.length - 1, Math.floor(a.length * 0.995))] || 1;
    };
    const missing = group ? (group.missingIdx ?? 255) : -1;
    const colours = [], code = new Int32Array(idx.length);
    idx.forEach((i, k) => {
      const c = group ? group.codes[i] : -1;
      code[k] = (c === missing || !group || c >= group.levels.length) ? -1 : c;
    });
    if (group) for (let l = 0; l < group.levels.length; l++) colours[l] = QCVIOLINCORE.levelHex(group, l);
    const median = (vals) => {
      const a = Float32Array.from(idx, i => vals[i]).sort();
      return a[Math.floor(a.length / 2)];
    };
    canvas._sv = { idx, xv, yv, code, colours, xMax: q995(xv), yMax: q995(yv), xMed: median(xv), yMed: median(yv) };
    const fmt = (v) => Math.round(v).toLocaleString("en-US");
    const tx = host.querySelector(".sv-cloud-x"), ty = host.querySelector(".sv-cloud-y");
    if (tx) tx.textContent = `${fmt(canvas._sv.xMax)} transcripts`;
    if (ty) ty.textContent = `${fmt(canvas._sv.yMax)} genes`;
    this._drawCloud(canvas);
    // The halves are fluid: redraw at the plot's new size, never stretch pixels.
    if (typeof ResizeObserver === "function" && !canvas._svRO) {
      canvas._svRO = new ResizeObserver(() => { if (canvas.isConnected) this._drawCloud(canvas); });
      canvas._svRO.observe(canvas.parentElement);
    }
  },

  _drawCloud(canvas) {
    const d = canvas._sv, box = canvas.parentElement;
    if (!d || !box) return;
    const W = box.clientWidth, H = box.clientHeight;
    if (!(W > 0 && H > 0)) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const css = getComputedStyle(canvas);
    const light = document.body.classList.contains("theme-light");
    const sx = (v) => (v / d.xMax) * (W - 1);
    const sy = (v) => H - 1 - (v / d.yMax) * (H - 1);
    // The medians as the rows mark them: a hairline across each axis.
    ctx.strokeStyle = css.getPropertyValue("--text-muted").trim() || "gray";
    ctx.globalAlpha = 0.6; ctx.lineWidth = 1; ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(Math.round(sx(d.xMed)) + 0.5, 22); ctx.lineTo(Math.round(sx(d.xMed)) + 0.5, H);   // under the axis's label
    ctx.moveTo(0, Math.round(sy(d.yMed)) + 0.5); ctx.lineTo(W, Math.round(sy(d.yMed)) + 0.5);
    ctx.stroke(); ctx.setLineDash([]);
    // Cells, grouped by colour (one fillStyle per type). Additive light on the
    // dark ground, so dense regions glow; plain alpha on cream.
    const r = Math.max(1, Math.min(2.2, Math.sqrt((W * H) / d.idx.length) * 0.32));
    ctx.globalCompositeOperation = light ? "source-over" : "lighter";
    ctx.globalAlpha = light ? 0.3 : 0.17;   // low enough on the dark ground for a type's colour to last
    const fallback = css.getPropertyValue("--text-secondary").trim() || "gray";
    const order = Array.from(d.code.keys()).sort((a, b) => d.code[a] - d.code[b]);
    let cur = null;
    for (const k of order) {
      const i = d.idx[k];
      if (d.xv[i] > d.xMax || d.yv[i] > d.yMax) continue;
      const col = d.code[k] >= 0 ? d.colours[d.code[k]] : fallback;
      if (col !== cur) { ctx.fillStyle = col; cur = col; }
      ctx.fillRect(sx(d.xv[i]) - r / 2, sy(d.yv[i]) - r / 2, r, r);
    }
    ctx.globalCompositeOperation = "source-over"; ctx.globalAlpha = 1;
    canvas.classList.add("is-drawn");
  },

  // The same rule the QC page and the chooser gate use (qcMetricList in app.js),
  // restated defensively so the copy painter works before app.js has loaded.
  hasMetrics(qc) {
    if (typeof qcMetricList === "function") return qcMetricList(qc).length > 0;
    return !!(qc && qc.metrics && Object.keys(qc.metrics).length);
  },

  _busyUpdate(el, st) {
    const pct = Math.max(0, Math.min(100, Number(st && st.pct) || 0));
    const bar = el.querySelector(".sv-busy-bar > i");
    if (bar) bar.style.width = pct + "%";
    const msg = el.querySelector(".sv-note-msg");
    if (msg) msg.textContent = `${Math.round(pct)}%${st && st.msg ? ` · ${st.msg}` : ""}`;
  },

  // The metric as the QC page sees it: qc.json's entry with its id (qcMetricUI
  // keys its integer/continuous formatting on the id).
  _metric(qc, id) {
    const m = qc && qc.metrics ? qc.metrics[id] : null;
    return m ? { id, ...m } : null;
  },

  // One row: the metric's name, quartiles and median on a line; its
  // histogram with the middle half banded; the cell-type strip under it.
  _rowHtml(row, qc) {
    const m = this._metric(qc, row.id);
    const accent = (m && typeof qcAccentName === "function" && m.color) ? qcAccentName(m.color) : row.accent;
    const model = this._model(m);
    if (!model) {
      return `
        <span class="sv-ridge is-na" data-accent="${accent}" data-metric="${row.id}">
          <span class="sv-ridge-head"><span class="sv-ridge-name">${row.name}</span><span class="sv-ridge-val">not available</span></span>
          <span class="sv-ridge-plot"></span>
        </span>`;
    }
    const med = model.median, iqr = model.iqr;
    const marker = med
      ? `<i class="sv-ridge-med" style="left:${(med.x * 100).toFixed(2)}%;height:${(med.y * 100).toFixed(2)}%"></i>`
      : "";
    const band = iqr
      ? `<i class="sv-ridge-iqr" style="left:${(iqr.x0 * 100).toFixed(2)}%;width:${((iqr.x1 - iqr.x0) * 100).toFixed(2)}%"></i>`
      : "";
    // The quartiles carry no unit: the median beside them names it.
    const q = (v) => this._fmt(v, { ...model, unit: "" });
    return `
      <span class="sv-ridge" data-accent="${accent}" data-metric="${row.id}">
        <span class="sv-ridge-head">
          <span class="sv-ridge-name">${row.name}</span>
          <span class="sv-ridge-vals">
            ${iqr ? `<span class="sv-ridge-iqrv"><i>IQR</i> ${q(iqr.lo)}–${q(iqr.hi)}</span>` : ""}
            ${med ? `<span class="sv-ridge-val"><i>median</i> ${this._fmt(med.value, model)}</span>` : ""}
          </span>
        </span>
        <span class="sv-ridge-plot">
          ${band}
          <svg class="sv-ridge-bars" focusable="false" data-h="${model.heights.join(",")}"><path/></svg>
          ${marker}
        </span>
        <span class="sv-rug" data-d0="${model.d0}" data-d1="${model.d1}"></span>
      </span>`;
  },

  /**
   * qc.json's histogram for one metric → its bins' heights (fractions of the
   * row, drawn as columns of points by _dotsInto) and the median's place on them,
   * or null when the metric has no histogram (absent, or not available for this
   * data).
   *
   * The heights are the QC page's own (qcHistogramSVG in app.js): the published
   * bins exactly as stored — no smoothing, merging or trimming — with the same
   * floor height for a non-empty bin, scaled to the tallest bin. The median's dot
   * sits on the column of the bin it falls in.
   */
  _model(m) {
    const h = m && m.histogram, s = (m && m.stats) || {};
    if (!h || !Array.isArray(h.counts) || h.counts.length < 2) return null;
    const lo = Number(h.lo), hi = Number(h.hi);
    if (!isFinite(lo) || !isFinite(hi) || !(hi > lo)) return null;
    const counts = h.counts.map(c => Math.max(0, Number(c) || 0));
    const n = counts.length, max = Math.max(...counts);
    if (!(max > 0)) return null;
    // The QC page's floor (0.6 of a 40-unit plot), here out of 100. The tallest
    // column stops short of the top, leaving the air the QC page keeps above its
    // bars for the median.
    const floor = 1.5, top = 90;
    const height = (c) => (c > 0 ? Math.max(floor, (c / max) * top) : 0);
    const heights = counts.map(c => +(height(c) / 100).toFixed(4));
    const ui = typeof qcMetricUI === "function" ? qcMetricUI(m) : { integer: false };
    const at = (v) => Math.min(1, Math.max(0, (v - lo) / (hi - lo)));
    let median = null;
    if (isFinite(s.median)) {
      const x = at(s.median);
      median = { value: s.median, x, y: height(counts[Math.min(n - 1, Math.floor(x * n))]) / 100 };
    }
    // The middle half of the cells (qc.json's own p25 / p75), on the same axis.
    const iqr = (isFinite(s.p25) && isFinite(s.p75) && s.p75 >= s.p25)
      ? { lo: s.p25, hi: s.p75, x0: at(s.p25), x1: at(s.p75) } : null;
    return { heights, median, iqr, d0: lo, d1: hi, ui, unit: (m && m.unit) || "" };
  },

  // A histogram as points: one column to a bin, on a square lattice whose pitch is
  // the bin's width, filled from the baseline up to the bin's height. The top point
  // of a column has the area the rest of that height calls for, as on a halftone, so
  // a height is read exactly. Drawn in the row's real pixels and redrawn when the row
  // changes size, never stretched; the fill comes from CSS, so it follows the theme.
  _dotsInto(svg) {
    const draw = () => {
      const box = svg.parentElement, W = box.clientWidth, H = box.clientHeight;
      if (!(W > 0 && H > 0) || (svg._w === W && svg._h === H)) return;
      svg._w = W; svg._h = H;
      const hs = svg.dataset.h.split(",").map(Number);
      const p = W / hs.length, R = p * 0.37;
      let d = "";
      const dot = (cx, k, r) => {
        const a = r.toFixed(2), x = (cx - r).toFixed(2), y = (H - (k + 0.5) * p).toFixed(2);
        d += `M${x} ${y}a${a} ${a} 0 1 0 ${(2 * r).toFixed(2)} 0a${a} ${a} 0 1 0 ${(-2 * r).toFixed(2)} 0`;
      };
      hs.forEach((h, i) => {
        if (!(h > 0)) return;
        const cx = (i + 0.5) * p, rows = (h * H) / p, whole = Math.floor(rows), rest = rows - whole;
        for (let k = 0; k < whole; k++) dot(cx, k, R);
        if (rest > 0.04 || !whole) dot(cx, whole, Math.max(0.8, R * Math.sqrt(rest)));
      });
      svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
      svg.firstElementChild.setAttribute("d", d);
    };
    draw();
    if (typeof ResizeObserver === "function") new ResizeObserver(draw).observe(svg.parentElement);
  },

  _fmt(v, model) {
    if (!isFinite(v)) return "—";
    const a = Math.abs(v);
    const whole = (model.ui && model.ui.integer) || a >= 100 || Math.abs(v - Math.round(v)) < 1e-6;
    const num = whole ? Math.round(v).toLocaleString("en-US") : v.toFixed(a >= 10 ? 1 : 2);
    // Genes and transcripts are named by the row; only a physical unit is added.
    const unit = (model.ui && model.ui.integer) ? "" : model.unit;
    return unit ? `${num} ${unit}` : num;
  },

  // The QC half's sentence for assistive tech (its visuals are aria-hidden).
  qcSummary(st) {
    const phase = (st && st.phase) || "loading";
    if (phase === "computing") return "Computing quality control.";
    if (phase === "error") return "Quality control could not be computed.";
    if (phase === "loading") return "";
    const qc = st.qc || null;
    if (!this.hasMetrics(qc)) return "No quality-control metrics for this dataset.";
    const parts = [];
    for (const r of this.ROWS) {
      const model = this._model(this._metric(qc, r.id));
      if (model && model.median) parts.push(`${r.name.toLowerCase()} ${this._fmt(model.median.value, model)}`);
    }
    // The numbers row is aria-hidden; its figures are read here instead.
    const totals = this._statsModel(qc).map(s => `${s.v} ${s.label}`);
    return [parts.length ? `Medians: ${parts.join(", ")}.` : "",
            totals.length ? `${totals.join(", ")}.` : ""].filter(Boolean).join(" ");
  },

  // ===== Tissue half ==========================================================

  // dataset@version -> Promise<blob URL | null>, the few most recent only.
  _decals: new Map(),
  DECALS_MAX: 4,

  /**
   * A sharper picture of a 2D section than its 640 × 400 thumbnail: the Home
   * specimen's decal (backend/plinth.py) — every cell at 2048 px, in the
   * thumbnail's own orientation, served with an immutable cache — when the
   * server already has it built. Resolves a blob URL THUMBS can fit like any
   * preview, or null (3D, an atlas, no decal), in which case the thumbnail
   * simply stays the picture. Asking queues the decal's build when it is
   * missing, exactly as the Home Showcase does when the dataset comes into
   * view. With `wait`, a build in progress is waited for (until `signal`
   * aborts); without it, a decal not built yet is null at once.
   */
  decalUrl(entry, { wait = false, signal = null } = {}) {
    if (!entry || entry.atlas || entry.spatial_mode !== "2d" || !window.PLINTH_ASSETS) return Promise.resolve(null);
    const name = entry.name;
    return PLINTH_ASSETS.status(name, { wait, signal }).then((st) => {
      const files = st && st.status === "ready" && st.asset && st.asset.kind === "2d" ? st.asset.files || {} : null;
      if (!files || !files.composite_color || !files.composite_alpha) return null;
      const key = `${name}@${st.version}`;
      if (this._decals.has(key)) return this._decals.get(key);
      const p = PLINTH_ASSETS.decalCanvas(st, "composite")
        .then((c) => new Promise((res) => c.toBlob((b) => res(b ? URL.createObjectURL(b) : null), "image/png")))
        .catch(() => null);
      this._decals.set(key, p);
      while (this._decals.size > this.DECALS_MAX) {
        const oldest = this._decals.keys().next().value;
        const gone = this._decals.get(oldest);
        this._decals.delete(oldest);
        Promise.resolve(gone).then((u) => { if (u) URL.revokeObjectURL(u); });
      }
      return p;
    }).catch(() => null);
  },

  /**
   * Put the decal (decalUrl) in place of a fitted thumbnail <img>. THUMBS'
   * measurement and crop for the frame are made — and the crop decoded —
   * BEFORE the swap, so the frame goes from one finished fit straight to the
   * next, with no unfitted or undecoded picture in between. `isCurrent()` is
   * asked after every wait; a dataset switch abandons the swap.
   *
   * A dataset converted a moment ago has no decal yet: its build starts now,
   * the thumbnail stays the picture meanwhile, and the decal takes its place
   * when the build lands, for as long as this chooser still shows the dataset.
   * Without that wait, the first view of a new dataset would keep the
   * 640 × 400 thumbnail, and only a later visit from Home would be sharp.
   */
  async sharpen(img, entry, isCurrent) {
    if (!img || !entry || typeof THUMBS === "undefined") return false;
    const ac = typeof AbortController === "function" ? new AbortController() : null;
    const watch = ac ? setInterval(() => { if (!isCurrent()) ac.abort(); }, 400) : 0;
    const cap = ac ? setTimeout(() => ac.abort(), 180000) : 0;
    let url = null;
    try {
      url = await this.decalUrl(entry, { wait: !!ac, signal: ac ? ac.signal : null });
    } finally {
      clearInterval(watch);
      clearTimeout(cap);
    }
    const frame = img.parentElement;
    if (!url || !frame || !isCurrent()) return false;
    const b = await THUMBS._measure(url);
    const W = frame.clientWidth, H = frame.clientHeight;
    if (b && W && H) {
      const cr = await THUMBS._crop(url, b, W, H);
      if (cr && cr.url) {
        const pre = new Image();
        pre.src = cr.url;
        try { await pre.decode(); } catch (_) { /* shown when it loads, then */ }
      }
    }
    if (!isCurrent()) return false;
    img.onload = img.onerror = null;
    img.src = url;
    img.style.display = "";
    const fallback = frame.querySelector(".sv-tissue-fallback");
    if (fallback) fallback.style.display = "none";
    THUMBS.apply(img, entry.name, 0, false);    // drawn unrotated: its base angle is 0
    return true;
  },

  /**
   * The Tissue half's three numbers. `meta` (meta.json) is optional and only
   * adds the cell-type count; without it that column waits as a dash. An atlas
   * (or any multi-section dataset) counts its sections instead, since that is
   * what the cohort picture shows.
   */
  renderStats(host, entry, meta) {
    if (!host) return;
    const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "—");
    const nSections = Number(entry && entry.n_sections) || 0;
    const third = (entry && (entry.atlas || nSections > 1))
      ? { n: nSections, one: "section", many: "sections" }
      : { n: meta && Array.isArray(meta.cell_types) ? meta.cell_types.length : NaN, one: "cell type", many: "cell types" };
    const stat = (n, one, many) =>
      `<span class="sv-stat"><b>${fmt(n)}</b> <i>${n === 1 ? one : many}</i></span>`;
    host.innerHTML =
      stat(Number(entry && entry.n_cells), "cell", "cells") +
      stat(Number(entry && entry.n_genes), "gene", "genes") +
      stat(third.n, third.one, third.many);
  },
};

window.SPLITVIEW = SPLITVIEW;
