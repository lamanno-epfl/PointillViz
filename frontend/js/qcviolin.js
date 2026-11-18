// PointillViz — Sample Quality Control: QC distributions by annotation.
//
// The bottom card of the Sample Quality Control view: violins of a per-cell QC
// metric split by a categorical annotation. Part of the standalone QC VIEW —
// it never touches VIEWER, TABS or the Spatial Workspace Violin popup, so it
// has no cross-view state and works whether or not the workspace was opened.
//
// Data path (all existing, nothing recomputed here):
//   * qc.json `metrics`   — the documented metric registry: label, unit,
//                           source_type/source_field and availability. A
//                           numeric column is only ever offered as a QC metric
//                           when it has an entry here that the BACKEND marked
//                           available; nothing is guessed from a column name.
//   * qc_percell.bin      — per-cell arrays for the gene-panel-derived metrics
//                           (already validated count-like during generation).
//   * meta.json + cells.bin — the canonical per-cell record store, decoded with
//                           the file's own `record_layout`. Supplies BOTH the
//                           categorical codes (cell_type_idx, cat_*) and the
//                           continuous obs columns (cont_*), so no categorical
//                           data is duplicated into a second sidecar.
//
// Raw-count provenance is decided during QC generation, not here: the backend
// only publishes transcripts_per_cell when the expression source is verified
// count-like, and this module simply refuses any metric whose qc.json
// availability is false. Normalized/log/scaled values can therefore never
// reach this plot.

const QCVIOLIN = {
  el: null,
  _token: 0,
  _cleanup: [],
  _meta: null,
  _groups: null,          // [{ id, label, codes:Uint8Array, levels:[], counts:[] }]
  _metrics: null,         // [{ id, label, unit, values:Float32Array }]
  _scope: null,           // what was read (QCVIOLINCORE.load's scope)
  _groupId: null,
  _metricId: null,
  _picked: null,          // Set of level indices currently plotted
  _stats: null,           // cache: `${groupId}|${metricId}` -> per-level stats
  _geom: null,
  _dpr: 1,
  _hoverLevel: null,      // level index under the cursor (grey-only emphasis)

  MAX_SHOWN: 20,          // default number of violins (see "many groups")
  KDE_N: 64,              // bounded density grid — deterministic cost per group

  // =======================================================================
  // Mount / teardown
  // =======================================================================
  async mount(container, qc, datasetName) {
    this.destroy();
    if (!container || !qc || !datasetName) return;
    const token = ++this._token;

    const sec = document.createElement("section");
    sec.className = "qc-section qcv-section";
    sec.innerHTML = `
      <div class="qc-cards qcv-wrap">
        <article class="pv-data-panel qc-card qcv-card">
          <div class="qc-card-head">
            <h3 class="qc-card-title">QC DISTRIBUTIONS BY ANNOTATION</h3>
            <span class="qc-card-median qcv-scope"></span>
          </div>
          <div class="qcv-body"><p class="qc-loading qcv-loading">Loading annotations…</p></div>
        </article>
      </div>`;
    container.appendChild(sec);
    this.el = sec;

    const ok = await this._load(datasetName, qc, this._shownSections(datasetName));
    if (token !== this._token) return;                // dataset changed mid-flight
    if (!ok) return;                                  // _load rendered its own state
    this._renderShell();
    this._update();
  },

  destroy() {
    this._token++;
    this._cleanup.forEach(fn => { try { fn(); } catch (_) {} });
    this._cleanup = [];
    if (this.el && this.el.parentNode) this.el.parentNode.removeChild(this.el);
    this.el = null; this._meta = null; this._groups = null; this._metrics = null; this._scope = null;
    this._groupId = null; this._metricId = null; this._picked = null;
    this._stats = null; this._geom = null; this._hoverLevel = null;
  },

  hideTransient() {
    const t = this.el?.querySelector(".qcv-tip");
    if (t) t.hidden = true;
  },

  _unavailable(msg) {
    const b = this.el?.querySelector(".qcv-body");
    if (b) b.innerHTML = `<p class="qc-placeholder qcv-na">${msg}</p>`;
  },

  // =======================================================================
  // Loading + eligibility
  // =======================================================================
  // The sections an atlas shows in the viewer, when this atlas is the one the
  // Spatial Workspace has open: the card then describes those sections, as
  // every panel there does. null (every section) for an atlas not open there
  // and for any other dataset.
  _shownSections(name) {
    if (typeof ATLAS === "undefined" || !ATLAS.active || ATLAS.name !== name || !ATLAS.atlasMeta) return null;
    const secs = ATLAS.atlasMeta.sections || [];
    const ids = (ATLAS.selected || []).map(i => secs[i] && secs[i].section_id).filter(v => v != null);
    return ids.length ? ids : null;
  },

  async _load(name, qc, sections) {
    // Discovery, availability, category mapping and metric selection all live
    // in QCVIOLINCORE, shared with the Split View chooser preview, and are
    // cached per dataset (and sections) so opening one after the other never
    // refetches meta.json / cells.bin / qc_percell.bin.
    const res = await QCVIOLINCORE.load(name, qc, sections ? { sections } : undefined);
    if (!res.ok) {
      this._unavailable({
        "records":      "Per-cell records are unavailable for this dataset.",
        "records-read": "Per-cell records could not be read.",
        "no-groups":    "No categorical annotation with at least two groups is available for this dataset.",
        "no-metrics":   "No per-cell QC metric with a documented unit is available for this dataset.",
      }[res.reason] || "Annotations could not be loaded for this dataset.");
      return false;
    }
    this._groups = res.groups; this._metrics = res.metrics; this._stats = new Map();
    this._scope = res.scope || null;
    this._groupId = QCVIOLINCORE.defaultGroup(res.groups);
    this._metricId = QCVIOLINCORE.defaultMetric(res.metrics);
    this._picked = null;
    return true;
  },

  _levelsFor(meta, col) { return QCVIOLINCORE.levelsFor(meta, col); },
  _catLabel(meta, col) { return QCVIOLINCORE.catLabel(meta, col); },
  _niceLabel(m) { return QCVIOLINCORE.niceLabel(m); },

  // Deterministic defaults, each only chosen when actually present.
  _defaultGroup(cats) { return QCVIOLINCORE.defaultGroup(cats); },
  _defaultMetric(ms) { return QCVIOLINCORE.defaultMetric(ms); },

  _group() { return this._groups.find(g => g.id === this._groupId) || this._groups[0]; },
  _metric() { return this._metrics.find(m => m.id === this._metricId) || this._metrics[0]; },

  // =======================================================================
  // Statistics / density — computed by QCVIOLINCORE (see that module), cached
  // here per (group, metric) pair. Exact, from the original per-cell values.
  // =======================================================================
  _levelStats() {
    const key = `${this._groupId}|${this._metricId}`;
    if (this._stats.has(key)) return this._stats.get(key);
    const res = QCVIOLINCORE.levelStats(this._group(), this._metric());
    this._stats.set(key, res);
    return res;
  },

  _density(sorted, lo, hi) { return QCVIOLINCORE.density(sorted, lo, hi, this.KDE_N); },

  // =======================================================================
  // UI
  // =======================================================================
  _renderShell() {
    const body = this.el.querySelector(".qcv-body");
    const note = this._scopeNote();
    body.innerHTML = `
      ${note ? `<p class="qcv-note muted" style="font-size:var(--fs-11); margin:0 0 6px">${escapeHtml(note)}</p>` : ""}
      <div class="qcv-controls">
        <label class="qcv-ctl"><span class="qcv-lbl" id="qcv-gl">Group by</span>
          <select class="input qcv-group" aria-labelledby="qcv-gl">
            ${this._groups.map(g => `<option value="${g.id}"${g.id === this._groupId ? " selected" : ""}>${escapeHtml(g.label)}</option>`).join("")}
          </select></label>
        <label class="qcv-ctl"><span class="qcv-lbl" id="qcv-ml">QC metric</span>
          <select class="input qcv-metric" aria-labelledby="qcv-ml">
            ${this._metrics.map(m => `<option value="${m.id}"${m.id === this._metricId ? " selected" : ""}>${escapeHtml(m.label)}${m.unit ? ` (${escapeHtml(m.unit)})` : ""}</option>`).join("")}
          </select></label>
      </div>
      <details class="qcv-picker">
        <summary class="qcv-summary">Groups shown <span class="qcv-pcount"></span></summary>
        <input type="search" class="input qcv-search" placeholder="Search groups…" aria-label="Search groups">
        <div class="qcv-list" role="group" aria-label="Groups to display"></div>
      </details>
      <div class="qcv-plot-wrap">
        <canvas class="qcv-canvas" role="img"></canvas>
        <div class="qcv-tip" hidden role="status" aria-live="polite"></div>
      </div>
      `;

    const gsel = body.querySelector(".qcv-group"), msel = body.querySelector(".qcv-metric");
    const onG = () => { this._groupId = gsel.value; this._picked = null; this._update(); };
    const onM = () => { this._metricId = msel.value; this._update(); };  // keeps picked groups
    gsel.addEventListener("change", onG); msel.addEventListener("change", onM);
    this._cleanup.push(() => { gsel.removeEventListener("change", onG); msel.removeEventListener("change", onM); });

    const search = body.querySelector(".qcv-search");
    const onS = () => this._renderPicker(search.value);
    search.addEventListener("input", onS);
    this._cleanup.push(() => search.removeEventListener("input", onS));

    const cv = body.querySelector(".qcv-canvas");
    const tip = body.querySelector(".qcv-tip");
    const onMove = (e) => this._hover(e, cv, tip);
    const onLeave = () => { tip.hidden = true;
      if (this._hoverLevel !== null) { this._hoverLevel = null; this._draw(); } };
    cv.addEventListener("pointermove", onMove);
    cv.addEventListener("pointerleave", onLeave);
    this._cleanup.push(() => { cv.removeEventListener("pointermove", onMove); cv.removeEventListener("pointerleave", onLeave); });

    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => this._draw());
      ro.observe(body.querySelector(".qcv-plot-wrap"));
      this._cleanup.push(() => ro.disconnect());
    }
  },

  // What an atlas's card was read from: which sections (those the viewer
  // shows, or all of them) and whether it is a sample of their cells. "" for
  // any other dataset, whose card reads every cell.
  _scopeNote() {
    const s = this._scope;
    if (!s || !s.atlas) return "";
    const secs = s.nSections === s.nAllSections
      ? `All ${s.nAllSections} sections`
      : `${s.nSections} of ${s.nAllSections} sections, as shown in the viewer`;
    if (!(s.n < s.nCells)) return `${secs} · every cell`;
    const pct = (100 * s.n / Math.max(1, s.nCells));
    return `${secs} · a ${pct.toFixed(pct < 10 ? 1 : 0)}% sample of their cells (${fmtNum(s.n)} cells)`;
  },

  // Default view: the most abundant groups, deterministic (count desc, then
  // label). Omitted groups are simply not drawn — never merged into "Other",
  // which would change what the distribution means.
  _eligibleLevels() {
    const st = this._levelStats();
    return st.per.filter(Boolean).sort((a, b) => b.n - a.n || String(a.label).localeCompare(String(b.label)));
  },

  _ensurePicked() {
    const elig = this._eligibleLevels();
    if (!this._picked) {
      this._picked = new Set(elig.slice(0, this.MAX_SHOWN).map(s => s.level));
    } else {
      // Metric switch: keep the user's groups, minus any that lost all valid
      // values under the new metric.
      const ok = new Set(elig.map(s => s.level));
      this._picked = new Set([...this._picked].filter(l => ok.has(l)));
      if (!this._picked.size) this._picked = new Set(elig.slice(0, this.MAX_SHOWN).map(s => s.level));
    }
    return elig;
  },

  _renderPicker(filter) {
    const list = this.el?.querySelector(".qcv-list"); if (!list) return;
    const elig = this._eligibleLevels();
    const f = (filter || "").toLowerCase();
    const rows = elig.filter(s => !f || String(s.label).toLowerCase().includes(f)).slice(0, 300);
    list.innerHTML = rows.map(s =>
      `<label class="qcv-item"><input type="checkbox" value="${s.level}"${this._picked.has(s.level) ? " checked" : ""}>
        <span class="qcv-item-lbl" title="${escapeHtml(String(s.label))}">${escapeHtml(String(s.label))}</span>
        <span class="qcv-item-n">${fmtCells(s.n)}</span></label>`).join("");
    list.querySelectorAll("input").forEach(cb => {
      cb.addEventListener("change", () => {
        const l = +cb.value;
        if (cb.checked) this._picked.add(l); else this._picked.delete(l);
        this._draw(); this._counts();
      });
    });
    this._counts();
  },

  _counts() {
    const elig = this._eligibleLevels();
    const pc = this.el?.querySelector(".qcv-pcount");
    if (pc) pc.textContent = `· ${this._picked.size} of ${elig.length}`;
    const sc = this.el?.querySelector(".qcv-scope");
    if (sc) sc.textContent = `${this._picked.size} of ${elig.length} groups`;
  },

  _update() {
    this._ensurePicked();
    this._renderPicker(this.el?.querySelector(".qcv-search")?.value || "");
    this._draw();
    const m = this._metric(), g = this._group();
    const cv = this.el?.querySelector(".qcv-canvas");
    if (cv) cv.setAttribute("aria-label",
      `Violin plot of ${m.label} by ${g.label}, ${this._picked.size} groups, shared Y axis`);
  },

  // =======================================================================
  // Drawing
  // =======================================================================
  _draw() {
    const cv = this.el?.querySelector(".qcv-canvas"); if (!cv || !this._picked) return;
    const wrap = cv.parentElement;
    const shown = this._eligibleLevels().filter(s => this._picked.has(s.level));
    const cssW = Math.max(260, wrap.clientWidth || 640);
    const cssH = Math.max(220, Math.min(360, 150 + shown.length * 8));
    const dpr = Math.min(2, window.devicePixelRatio || 1); this._dpr = dpr;
    cv.style.width = `${cssW}px`; cv.style.height = `${cssH}px`;
    cv.width = Math.round(cssW * dpr); cv.height = Math.round(cssH * dpr);
    const g2 = cv.getContext("2d");
    g2.clearRect(0, 0, cv.width, cv.height);
    if (!shown.length) { this._geom = null; return; }

    const css = getComputedStyle(document.body);
    const mono = (css.getPropertyValue("--font-mono") || "monospace").trim();
    const axisCol = (css.getPropertyValue("--text-muted") || "#888").trim();
    const gridCol = (css.getPropertyValue("--rule-soft") || "rgba(128,128,128,.2)").trim();
    const m = { l: 58, r: 10, t: 10, b: 74 };
    const P = { x0: m.l * dpr, y0: m.t * dpr, w: (cssW - m.l - m.r) * dpr, h: (cssH - m.t - m.b) * dpr, dpr };

    // Shared Y range across the displayed groups.
    const { lo, hi } = QCVIOLINCORE.sharedDomain(shown);
    const yOf = (v) => P.y0 + P.h - ((v - lo) / (hi - lo)) * P.h;

    const ticks = this._ticks(lo, hi);
    g2.save(); g2.strokeStyle = gridCol; g2.globalAlpha = .5; g2.beginPath();
    for (const t of ticks) { const Y = Math.round(yOf(t)) + .5; g2.moveTo(P.x0, Y); g2.lineTo(P.x0 + P.w, Y); }
    g2.stroke(); g2.restore();

    const slot = P.w / shown.length, half = Math.min(slot * 0.42, 26 * dpr);
    const grp = this._group();                       // for canonical level colours
    const geom = [];
    shown.forEach((s, i) => {
      const cx = P.x0 + slot * (i + 0.5);
      const dens = this._density(s.sorted, lo, hi);
      let dmax = 0; for (const v of dens) if (v > dmax) dmax = v;
      const G = this.paintForLevel(grp, s.level);
      const hot = this._hoverLevel === s.level;
      // Violin body
      g2.beginPath();
      for (let k = 0; k < dens.length; k++) {
        const y = P.y0 + P.h - (k / (dens.length - 1)) * P.h;
        g2.lineTo(cx - (dmax ? dens[k] / dmax : 0) * half, y);
      }
      for (let k = dens.length - 1; k >= 0; k--) {
        const y = P.y0 + P.h - (k / (dens.length - 1)) * P.h;
        g2.lineTo(cx + (dmax ? dens[k] / dmax : 0) * half, y);
      }
      g2.closePath();
      g2.fillStyle = hot ? G.hoverFill : G.fill; g2.fill();
      g2.strokeStyle = G.stroke; g2.lineWidth = (hot ? 1.6 : 1) * dpr; g2.stroke();
      // IQR box + median tick — neutral contrasting tones, readable on the fill.
      g2.globalAlpha = .95; g2.fillStyle = G.iqr;
      g2.fillRect(cx - 1.5 * dpr, yOf(s.q3), 3 * dpr, Math.max(1, yOf(s.q1) - yOf(s.q3)));
      g2.fillStyle = G.median;
      g2.fillRect(cx - half * 0.5, yOf(s.median) - dpr, half, 2 * dpr);
      geom.push({ cx, half, s });
    });
    this._geom = { items: geom, P, lo, hi, slot };

    // Axes
    g2.save(); g2.strokeStyle = axisCol; g2.globalAlpha = .7; g2.beginPath();
    g2.moveTo(P.x0 + .5, P.y0); g2.lineTo(P.x0 + .5, P.y0 + P.h + .5); g2.lineTo(P.x0 + P.w, P.y0 + P.h + .5);
    g2.stroke();
    g2.fillStyle = axisCol; g2.globalAlpha = .95; g2.font = `${9.5 * dpr}px ${mono}`;
    g2.textAlign = "right"; g2.textBaseline = "middle";
    for (const t of ticks) g2.fillText(this._tick(t), P.x0 - 4 * dpr, yOf(t));
    // Rotated group labels, truncated (full name stays in the tooltip)
    g2.textAlign = "right"; g2.textBaseline = "middle"; g2.font = `${9 * dpr}px ${mono}`;
    shown.forEach((s, i) => {
      const cx = P.x0 + slot * (i + 0.5);
      let lab = String(s.label);
      if (lab.length > 18) lab = lab.slice(0, 17) + "…";
      g2.save(); g2.translate(cx, P.y0 + P.h + 6 * dpr); g2.rotate(-Math.PI / 4);
      g2.fillText(lab, 0, 0); g2.restore();
    });
    const m2 = this._metric();
    g2.textAlign = "center"; g2.textBaseline = "top"; g2.font = `${10 * dpr}px ${mono}`;
    g2.save(); g2.translate(12 * dpr, P.y0 + P.h / 2); g2.rotate(-Math.PI / 2);
    g2.fillText(`${m2.label}${m2.unit ? ` (${m2.unit})` : ""}`, 0, 0); g2.restore();
    g2.restore();
  },

  // Per-group paint: the canonical PointillViz colour for that categorical
  // LEVEL, resolved by QCVIOLINCORE (see that module for the resolution order
  // and why it can never be reassigned by display state).
  _levelHex(group, level) { return QCVIOLINCORE.levelHex(group, level); },
  paintForLevel(group, level) { return QCVIOLINCORE.paintForLevel(group, level); },

  _ticks(lo, hi) { return QCVIOLINCORE.ticks(lo, hi, 5); },
  _tick(v) { return QCVIOLINCORE.tickLabel(v); },
  _fmt(v, unit) { return QCVIOLINCORE.fmt(v, unit); },

  _hover(e, cv, tip) {
    const G = this._geom; if (!G) { tip.hidden = true; return; }
    const r = cv.getBoundingClientRect();
    const x = (e.clientX - r.left) * (cv.width / r.width);
    let best = null, bd = Infinity;
    for (const it of G.items) { const d = Math.abs(it.cx - x); if (d < bd) { bd = d; best = it; } }
    if (!best || bd > G.slot * 0.5) {
      tip.hidden = true;
      if (this._hoverLevel !== null) { this._hoverLevel = null; this._draw(); }
      return;
    }
    if (this._hoverLevel !== best.s.level) { this._hoverLevel = best.s.level; this._draw(); }
    const s = best.s, m = this._metric(), u = m.unit;
    tip.innerHTML =
      `<b>${escapeHtml(String(s.label))}</b><br><span class="qcv-tip-sub">${escapeHtml(m.label)}</span><br>` +
      `Cells: ${fmtNum(s.n)}${this._scope && this._scope.n < this._scope.nCells ? " (sample)" : ""}<br>` +
      `Mean: ${this._fmt(s.mean, u)}<br>Median: ${this._fmt(s.median, u)}<br>` +
      `Q1–Q3: ${this._fmt(s.q1, u)}–${this._fmt(s.q3, u)}`;
    tip.hidden = false;
    const wrap = cv.parentElement.getBoundingClientRect();
    const tw = tip.offsetWidth || 170, th = tip.offsetHeight || 90;
    let lx = e.clientX - wrap.left + 14, ly = e.clientY - wrap.top - th - 8;
    if (lx + tw > wrap.width) lx = Math.max(0, e.clientX - wrap.left - tw - 14);
    if (ly < 0) ly = e.clientY - wrap.top + 16;
    tip.style.left = `${lx}px`; tip.style.top = `${ly}px`;
  },
};
