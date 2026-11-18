/* ==========================================================================
   multiomics.js — the Multi-omics tab.

   A modality is a named cells x features matrix (RNA, ATAC, one histone mark,
   protein …) over the SAME cells as cells.bin. Every number shown here comes
   from backend/multiomics.py, computed over cell index i; this file owns only
   the picker, the painting and the small charts.

     Feature  one feature (a gene, or a protein mapped onto its gene) across
              every modality: /api/multiomics/feature returns one per-cell
              array per modality, already transformed and (by default)
              smoothed over each spot and its 6 nearest neighbours.
     View     Single / Side by side / Blend / Split — four ways to put those
              arrays on screen. Each modality is scaled to ITS OWN p1..p99,
              because a log1p(CP10K) RNA value and a CLR protein value share
              no unit (a feature in under ~1% of spots: to the p99 of the
              spots that carry it, the server's `hi`).
     Analysis Coupling asks the server (a genome-wide ranking); States
              and Lead–lag are computed here from the two smoothed arrays
              already in hand, so they cost nothing.

   Two sub-tabs, as in the Genes tab: View holds Feature and View, Analysis
   holds the three analyses. One "?" beside the three buttons says what the
   chosen analysis computes and how to read it (TOOL_HELP); the result panel
   carries numbers only.

   PAINT PRIORITY follows the L-R / Ridgeline rule: the canvas is painted only
   while this tab already owns the colouring or is the active tab, so a fetch
   landing late never repaints under another tab. The paint key is the tab id
   itself — TABS.hoverInfo routes hover text by an EXACT id match.
   ========================================================================== */
(function () {
  "use strict";

  const PAINT_KEY = "multiomics";
  const ROWS_SHOWN = 200;          // the same bounded window the gene lists use
  const TABLE_ROWS = 100;          // coupling rows per direction
  const CACHE_FEATURES = 6;        // parsed /feature responses kept per dataset
  const HOVER_DWELL_MS = 140;      // mini-map hover -> main-canvas spotlight
  const HIGHLIGHT_MIRROR_MAX = 5000;
  // Modality identity colours: HC_COLORS (colors.js) minus its pale yellow,
  // which is unreadable as a 7px dot on the light theme.
  const MOD_COLORS = ["#4363d8", "#e6194b", "#3cb44b", "#f58231", "#911eb4",
                      "#42d4f4", "#f032e6", "#469990", "#9a6324"];
  const NAN_RGBA = [40, 40, 50, 50];      // the Genes tab's "no value" grey
  const BLEND_EMPTY = [30, 30, 40, 60];   // the Genes tab's Multi-RGB floor
  const MARK_TEXT = {
    accessibility: "open chromatin",
    active: "active mark",
    repressive: "repressive mark",
  };
  // What each analysis computes and how to read its result: the text of the
  // one "?" beside the three buttons, which follows the analysis chosen
  // (MO._toolHelpText adds what depends on the dataset and the result).
  const TOOL_HELP = {
    none: "Compare modality A with B. Choose an analysis; this \"?\" then says what it computes.\n"
      + "Coupling: every gene measured in both, ranked by how its A and B maps correlate across spots.\n"
      + "States: the feature in A and in B, each cut into low / mid / high thirds, crossed into nine classes.\n"
      + "Lead–lag: where B is higher than A, each measured in its own standard deviations.",
    coupling: "Every gene measured in both A and B, ranked by the correlation of its A and B maps across spots (Pearson r). "
      + "r > 0: B is high where A is high. r < 0: one is high where the other is low.",
    states: "The feature in A and in B, each cut into low / mid / high thirds of its values and crossed into nine classes. "
      + "A value on a threshold counts as the lower third. Corners are named when A is an active or open-chromatin mark "
      + "and B a repressive one.",
    leadlag: "z(B) − z(A) of the feature. Each map is z-scored over all spots, so this compares where each modality is "
      + "high relative to its own range, not absolute amounts.",
  };

  // =======================================================================
  // Pure helpers. No DOM, no VIEWER.
  // =======================================================================
  const MO_MATH = {
    // The server ships per-cell float32 as base64 (little-endian, like every
    // browser this runs on).
    decodeF32(b64) {
      if (!b64) return new Float32Array(0);
      const bin = atob(b64);
      const n = bin.length >> 2;
      const u8 = new Uint8Array(n * 4);
      for (let i = 0; i < u8.length; i++) u8[i] = bin.charCodeAt(i);
      return new Float32Array(u8.buffer);
    },

    popcount(m) { let c = 0; for (let v = m >>> 0; v; v &= v - 1) c++; return c; },

    finiteSorted(v) {
      let n = 0;
      for (let i = 0; i < v.length; i++) if (Number.isFinite(v[i])) n++;
      const out = new Float64Array(n);
      for (let i = 0, k = 0; i < v.length; i++) if (Number.isFinite(v[i])) out[k++] = v[i];
      return out.sort();
    },

    // numpy's default (linear) quantile, so a tertile here is the tertile
    // np.quantile would report on the same array.
    quantile(sorted, q) {
      const n = sorted.length;
      if (!n) return NaN;
      const h = (n - 1) * q, lo = Math.floor(h), hi = Math.ceil(h);
      return sorted[lo] + (h - lo) * (sorted[hi] - sorted[lo]);
    },

    tertiles(v) {
      const s = MO_MATH.finiteSorted(v);
      return [MO_MATH.quantile(s, 1 / 3), MO_MATH.quantile(s, 2 / 3)];
    },

    // 0 low, 1 mid, 2 high, -1 no value. `<=` puts a tie ON a threshold in
    // the lower class: a sparse mark whose lower two thirds are all 0 then
    // reads as "0 = low, anything above = high" with an honest empty middle.
    level(x, t) {
      if (!Number.isFinite(x)) return -1;
      return x <= t[0] ? 0 : (x <= t[1] ? 1 : 2);
    },

    // class = 3 * level(A) + level(B): row = A (0 low .. 2 high), col = B.
    bivariateClass(a, b, ta, tb) {
      const la = MO_MATH.level(a, ta), lb = MO_MATH.level(b, tb);
      return (la < 0 || lb < 0) ? -1 : 3 * la + lb;
    },

    // A additive-looking 3x3 palette: A pushes toward orange, B toward blue.
    // Dark theme ADDS light (both high -> near white, neither -> the dim
    // ground); light theme SUBTRACTS ink (both high -> near black, neither ->
    // close to the cream ground). Either way "unmarked" recedes and "both"
    // is the strongest mark on screen.
    bivariateColor(cls, light) {
      if (!(cls >= 0 && cls <= 8)) return null;
      const a = Math.floor(cls / 3) / 2, b = (cls % 3) / 2;
      const c = light
        ? [222 - a * 20 - b * 176, 220 - a * 110 - b * 90, 212 - a * 160 - b * 20]
        : [52 + a * 184 + b * 20, 54 + a * 78 + b * 118, 68 + a * 14 + b * 186];
      return c.map(x => Math.max(0, Math.min(255, Math.round(x))));
    },

    meanSd(v) {
      let n = 0, s = 0, s2 = 0;
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        if (!Number.isFinite(x)) continue;
        n++; s += x; s2 += x * x;
      }
      if (!n) return { n: 0, mean: NaN, sd: NaN };
      const mean = s / n;
      return { n, mean, sd: Math.sqrt(Math.max(0, s2 / n - mean * mean)) };
    },

    zscore(v) {
      const { mean, sd } = MO_MATH.meanSd(v);
      const out = new Float32Array(v.length);
      for (let i = 0; i < v.length; i++) {
        const x = v[i];
        out[i] = Number.isFinite(x) ? (sd > 0 ? (x - mean) / sd : 0) : NaN;
      }
      return out;
    },

    // z(B) - z(A): positive where B is relatively higher than A.
    leadLag(a, b) {
      const za = MO_MATH.zscore(a), zb = MO_MATH.zscore(b);
      const out = new Float32Array(a.length);
      for (let i = 0; i < a.length; i++) out[i] = zb[i] - za[i];
      return out;
    },

    // Symmetric colour limit for a diverging map: the 99th percentile of |d|,
    // so one outlier spot cannot flatten the rest of the tissue to grey.
    absLimit(d) {
      const abs = new Float32Array(d.length);
      for (let i = 0; i < d.length; i++) abs[i] = Math.abs(d[i]);
      const q = MO_MATH.quantile(MO_MATH.finiteSorted(abs), 0.99);
      return Number.isFinite(q) && q > 0 ? q : 1;
    },

    norm01(v, lo, hi) {
      if (!Number.isFinite(v)) return NaN;
      const span = hi - lo;
      if (!(span > 0)) return 0;
      return Math.max(0, Math.min(1, (v - lo) / span));
    },

    // The colour top of a map, backend/multiomics.py _display_range's rule:
    // p99, unless p99 <= p1 (a feature in under ~1% of spots, where every
    // spot WITH signal would sit at the colormap floor), then the p99 of the
    // values above p1. Used when a response carries no `hi` of its own.
    displayRange(values, p1, p99) {
      if (p99 > p1) return { hi: p99, range: "p1-p99" };
      const rest = [];
      if (values) for (let i = 0; i < values.length; i++) if (values[i] > p1) rest.push(values[i]);
      if (!rest.length) return { hi: p99, range: "constant" };
      return { hi: MO_MATH.quantile(Float64Array.from(rest).sort(), 0.99), range: "detected-p99" };
    },

    // Share of the finite values above the array's lowest value (for a log1p
    // map, the share of spots with any signal) and that lowest value.
    aboveFloor(v) {
      let n = 0, min = Infinity;
      for (let i = 0; i < v.length; i++) if (Number.isFinite(v[i])) { n++; if (v[i] < min) min = v[i]; }
      let k = 0;
      for (let i = 0; i < v.length; i++) if (v[i] > min) k++;
      return { min: n ? min : NaN, frac: n ? k / n : 0 };
    },

    // Real spatial coordinates? backend/multiomics.py _is_spatial: a
    // spatial.mode 'none' import stores an embedding (or zeros) in x/y, so
    // the server neither smooths nor reports Lee's L for it.
    isSpatial(meta) {
      const mode = meta && meta.spatial && meta.spatial.mode;
      return mode === "2d" || mode === "3d";
    },

    // Additive RGB of up to three [0,1] channels — the Genes Multi-RGB rule.
    blendColor(r, g, b) {
      const R = Number.isFinite(r) ? r : 0, G = Number.isFinite(g) ? g : 0,
            B = Number.isFinite(b) ? b : 0;
      if (Math.max(R, G, B) < 0.02) return BLEND_EMPTY.slice();
      return [Math.round(R * 255), Math.round(G * 255), Math.round(B * 255), 230];
    },

    // Positions as the canvas presents them: rotated by `deg` about (cx, cy),
    // the same rotation as VIEWER._rot (a positive angle is clockwise on the
    // flipY screen). Returns the inputs themselves at 0°.
    rotate(x, y, deg, cx, cy) {
      if (!deg) return { x, y };
      const a = deg * Math.PI / 180, c = Math.cos(a), s = Math.sin(a), n = x.length;
      const rx = new Float32Array(n), ry = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const dx = x[i] - cx, dy = y[i] - cy;
        rx[i] = cx + c * dx - s * dy; ry[i] = cy + s * dx + c * dy;
      }
      return { x: rx, y: ry };
    },

    // 0 = left of the divider (modality A), 1 = right (B), -1 = no position.
    splitSide(x, xd) {
      if (!Number.isFinite(x)) return -1;
      return x < xd ? 0 : 1;
    },

    dividerX(x0, x1, pct) { return x0 + (x1 - x0) * Math.max(0, Math.min(100, pct)) / 100; },

    // Equal-width bins over [lo, hi]; values outside are clamped into the end
    // bins, NaN skipped. The coupling panel bins the returned r values itself
    // so the axis spans the data, not a fixed -1..1 that would squeeze every
    // bar into a narrow part of the chart.
    histogram(vals, lo, hi, bins) {
      const counts = new Array(bins).fill(0), w = (hi - lo) / bins;
      for (const v of vals) {
        if (!Number.isFinite(v)) continue;
        counts[Math.max(0, Math.min(bins - 1, Math.floor((v - lo) / w)))]++;
      }
      return { edges: Array.from({ length: bins + 1 }, (_, k) => lo + k * w), counts };
    },

    // The feature a new dataset opens on: measured in the most modalities,
    // then the most widely detected in RNA.
    defaultFeature(names, masks, nnzOf) {
      let best = -1, bestPop = -1, bestNnz = -1;
      for (let j = 0; j < names.length; j++) {
        const p = MO_MATH.popcount(masks[j]);
        if (p < bestPop) continue;
        const z = nnzOf(names[j]) || 0;
        if (p > bestPop || z > bestNnz) { best = j; bestPop = p; bestNnz = z; }
      }
      return best;
    },
  };

  const esc = (s) => (typeof escapeHtml === "function" ? escapeHtml(String(s)) : String(s));
  // A setting's description: the "?" beside its label (paramHelp.js).
  const help = (about, text, opts) => globalThis.PARAM_HELP?.html(about, text, opts) ?? "";
  const fmt2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : "—");
  const fmtN = (n) => (typeof fmtNum === "function" ? fmtNum(n) : String(n));
  function fmtSig(v, digits = 2) {
    if (!Number.isFinite(v)) return "—";
    const a = Math.abs(v);
    if (a >= 1 || a === 0) return v.toFixed(digits);
    return v.toPrecision(digits);
  }
  const isLight = () => document.body.classList.contains("theme-light");
  const rgbCss = (c) => `rgb(${c[0]},${c[1]},${c[2]})`;
  // A legend gradient sampled from the very function that colours the cells,
  // the GENE_CMAP.cssGradient() rule, for maps that are not gene maps.
  function lutGradient(fn) {
    const stops = [];
    for (let k = 0; k <= 16; k++) stops.push(`${rgbCss(fn(k / 16))} ${(k / 16 * 100).toFixed(2)}%`);
    return `linear-gradient(to right, ${stops.join(", ")})`;
  }
  // Text on a data-coloured swatch: whichever of near-black / near-white
  // reads better on it (relative luminance, WCAG weights).
  function inkFor(c) {
    const l = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
    return l > 0.55 ? "rgb(20,20,26)" : "rgb(245,245,248)";
  }
  // The blend channels' literal colours: pure additive primaries, exactly
  // what blendColor() writes, so the swatch is the mark.
  const rgbSwatch = (c, text) =>
    `<span class="mo-rgb" style="background:${rgbCss(c)};color:${inkFor(c)}" aria-hidden="true">${text}</span>`;
  // A modality's type in words: what the person called it at import
  // (kind_label: Proteins, Metabolome, their own), with a chromatin mark still
  // said, else the word for its kind. Always escaped by the caller.
  function kindText(m) {
    const mark = m.kind === "chromatin" ? MARK_TEXT[m.mark] : "";
    if (m.kind_label) return mark ? `${m.kind_label} · ${mark}` : m.kind_label;
    if (m.kind === "chromatin") return mark || "chromatin";
    if (m.kind === "rna") return "expression";
    if (m.kind === "protein") return "protein";
    return "other";
  }
  // An <svg> has no `hidden` property (that is HTMLElement's), so the
  // attribute is set directly; multiomics.css maps [hidden] to display:none.
  const hideSvg = (el, on) => { if (el) { if (on) el.setAttribute("hidden", ""); else el.removeAttribute("hidden"); } };
  const zeroMeansAbsent = (fm) => /^(log1p|CP10K)/.test(fm.transform || "");
  // What the colour bar spans, in words: a sparse feature's bar is not p1-p99
  // (that would read "0 – 0"), it is the top of the spots that carry signal.
  function rangeLabel(fm) {
    if (fm.range === "detected-p99") return zeroMeansAbsent(fm) ? "p1 – p99 of detected spots" : "p1 – p99 of spots above p1";
    if (fm.range === "constant") return "one value everywhere";
    return "p1 – p99";
  }
  const fmtPct = (f) => (f > 0 && f < 0.005 ? "<1%" : `${Math.round(f * 100)}%`);
  // The modality's own name for the column drawn, when it differs from the
  // row's: a protein mapped onto its gene (Thy1 -> CD90.1) or a case variant.
  const chanOf = (F, fm) => (fm && fm.present && fm.matched && fm.matched !== F.name ? fm.matched : "");
  const isActiveMark = (m) => m.kind === "chromatin" && (m.mark === "active" || m.mark === "accessibility");
  const isRepressive = (m) => m.kind === "chromatin" && m.mark === "repressive";

  function errorFrom(err, fallback) {
    const p = err && err.payload;
    if (err && err.status) return (p && (p.error || p.message)) || `The server rejected the request (HTTP ${err.status}).`;
    return fallback;
  }

  // =======================================================================
  // The module
  // =======================================================================
  const MO = {
    _ds: null, _ctx: null, _host: null,
    _info: null,              // /features: {modalities, features, mask, aliases}
    _mods: [],                // modalities + {color, index}
    _names: [], _lc: [], _mask: null, _rank: null, _index: null, _alias: null,
    _loadErr: null,
    _feature: null,           // parsed /feature response for the current name
    _featCache: new Map(),
    _pending: null,           // feature name in flight
    _smooth: true,            // the user's choice; see _smoothOn()
    _spatial: true,           // real x/y (meta.spatial.mode 2d/3d)?
    _view: "single",
    _mode: "view",            // the sub-tab: "view" or "analysis"
    _active: 0,
    _blend: [0, 1, 2],
    _split: { a: 0, b: 1, pos: 50 },
    _pair: { a: 0, b: 1 },
    _tool: null,              // tool whose result is shown
    _paintTool: null,         // tool painting the canvas, else the View paints
    _coupling: null, _couplingDir: "top",
    _toolBusy: false, _toolErr: null,
    _states: null, _leadlag: null,
    _paintFn: null, _label: "",
    _tok: 0, _toolTok: 0,
    _grid: null,              // mini-map hover index, in _xy() coordinates
    _pres: null,              // _xy(): spot positions as the canvas presents them
    _frame: null, _frameQueued: false,   // see _onRepaint
    _nnzSrc: null, _nnzMap: null, _nnzLc: null,
    _side: null,              // {el, ctl, ro, corr, hover, layout}
    _result: null,            // {el, ctl}
    _hl: null,                // mirrored VIEWER.highlight (small sets only)
    _ownHighlight: null,      // the one-cell spotlight WE set, if any
    _dwell: null, _linkTimer: null,
    _splitSvg: null,
    _light: false,
    _wired: false,

    // ---- availability -----------------------------------------------------
    // Two modalities to compare, one cell order to compare them on. Atlases
    // are sharded per section and the server refuses them (atlas_unsupported).
    isAvailable(ctx) {
      const meta = ctx && ctx.meta;
      if (!meta || meta.atlas) return false;
      return (meta.modalities || []).filter(m => m && typeof m === "object").length >= 2;
    },

    // ---- mount ------------------------------------------------------------
    mount(host, ctx) {
      if (!host) return;
      const ds = (ctx && ctx.meta && ctx.meta.name) || null;
      if (this._ds !== ds) this.resetForDatasetSwitch();
      this._ds = ds;
      this._ctx = ctx;
      this._host = host;
      this._spatial = MO_MATH.isSpatial(ctx.meta);
      this._wireOnce();
      this._chainViewerHooks();
      host.innerHTML = this._markup(ctx.meta);
      this._wireControls();
      this.showMode(this._mode);
      // Panels outlive a sidebar rebuild: hand them the new dock hosts.
      if (this._side && this._side.ctl) this._side.ctl.setDockHost(host.querySelector(".mo-side-host"));
      if (this._result && this._result.ctl) this._result.ctl.setDockHost(host.querySelector(".mo-result-host"));
      if (this._info) this._afterInfo();
      else this._loadInfo();
    },

    onActivate() {
      // The canvas may have been rotated or re-geometried under another tab.
      const repainted = this._frame !== null && this._frame !== this._frameKey() && this._reframe();
      if (!repainted) this._applyPaintIfOwned();
      this._syncSplitOverlay();
    },

    // Smoothing averages over spatial neighbours, so a dataset without real
    // coordinates never smooths (the server refuses too); the user's choice
    // is kept for the next spatial dataset.
    _smoothOn() { return this._spatial && this._smooth; },

    _markup(meta) {
      const nSec = meta.n_sections || (meta.section_levels || []).length || 1;
      this._nSec = nSec;
      return `
        <div class="panel-actions mo-modes" style="gap:4px">
          <button type="button" class="btn-mini mo-mode" data-mode="view" aria-pressed="true">View</button>
          <button type="button" class="btn-mini mo-mode" data-mode="analysis" aria-pressed="false"
            aria-label="Analyses comparing two modalities: coupling, states and lead–lag"
            title="Coupling, States and Lead–lag between two modalities.">Analysis</button>
        </div>
        <p class="mo-status muted" role="status" aria-live="polite">Loading modalities…</p>
        <div class="mo-pane" data-pane="view">
        <section class="mo-sec mo-feature-sec" aria-label="Feature">
          <div class="mo-sec-head">
            <span class="mo-label">Feature</span>
            ${this._spatial ? `<label class="mo-check">
              <input type="checkbox" class="mo-smooth" aria-label="Smooth" ${this._smooth ? "checked" : ""}> Smooth${
                help("Smooth", "Mean of each spot and its 6 nearest spatial neighbours. Single-spot chromatin is too sparse to compare raw."
                  + (nSec > 1 ? ` With ${nSec} sections, each spot's neighbours come from its own section.` : ""),
                  { cls: "pv-help-flush" })}
            </label>` : ""}
          </div>
          <div class="mo-current" hidden>
            <b class="mo-cur-name"></b><span class="mo-cur-alias muted"></span>
            <span class="mo-dots mo-cur-dots" aria-hidden="true"></span>
          </div>
          <p class="mo-cur-meta muted"></p>
          <input class="input mo-search" placeholder="Search features…" autocomplete="off" spellcheck="false" aria-label="Search features">
          <ul class="legend mo-feature-list"></ul>
          <p class="mo-list-note muted"></p>
        </section>

        <section class="mo-sec mo-view-sec" aria-label="View">
          <div class="pv-help-row"><span class="mo-label" id="mo-view-label">View</span>${help("View",
            "Single: one modality on the canvas.\nSide by side: a small map per modality, linked, in a panel.\n"
            + "Blend: up to three modalities as red, green and blue.\nSplit: modality A left of a divider, B right of it."
            + (this._spatial ? "" : "\nNo spatial coordinates in this import, so values are unsmoothed."))}</div>
          <div class="pv-seg mo-seg mo-view" role="radiogroup" aria-labelledby="mo-view-label">
            ${[["single", "Single"], ["side", "Side by side"], ["blend", "Blend"], ["split", "Split"]]
              .map(([v, t]) => `<button type="button" class="pv-seg-btn" data-view="${v}" role="radio" aria-checked="false">${t}</button>`).join("")}
          </div>
          <div class="mo-view-body">
            <div class="mo-chips" role="radiogroup" aria-label="Modality"></div>
            <div class="mo-blend-ctl" hidden>
              ${["R", "G", "B"].map((c, k) => `
                <label class="mo-slot">${rgbSwatch([[255, 0, 0], [0, 255, 0], [0, 0, 255]][k], c)}
                  <select class="input pv-flat-select mo-blend-pick" data-ch="${k}" aria-label="${c} channel"></select></label>`).join("")}
            </div>
            <div class="mo-split-ctl" hidden>
              <div class="mo-pair-row">
                <label class="mo-slot"><span class="mo-side-tag">Left</span>
                  <select class="input pv-flat-select mo-split-a" aria-label="Left of the divider"></select></label>
                <label class="mo-slot"><span class="mo-side-tag">Right</span>
                  <select class="input pv-flat-select mo-split-b" aria-label="Right of the divider"></select></label>
              </div>
              <div class="tune-row mo-tune"><label class="tune"><span>Divider</span>
                <input type="range" class="mo-split-pos" min="0" max="100" step="1" value="${this._split.pos}" aria-label="Divider position, percent of the tissue's width on screen">
                <span class="tune-val mo-split-val">${this._split.pos}%</span></label></div>
            </div>
            <div class="mo-legend"></div>
            <div class="mo-side-host" hidden></div>
          </div>
        </section>
        </div>

        <div class="mo-pane" data-pane="analysis" hidden>
        <section class="mo-sec mo-analyze-sec" aria-label="Analysis">
          <div class="mo-pair-row">
            <label class="mo-slot"><span class="mo-side-tag">A</span>
              <select class="input pv-flat-select mo-pair-a" aria-label="Modality A"></select></label>
            <button type="button" class="btn-mini mo-swap" title="Swap A and B" aria-label="Swap A and B">⇄</button>
            <label class="mo-slot"><span class="mo-side-tag">B</span>
              <select class="input pv-flat-select mo-pair-b" aria-label="Modality B"></select></label>
          </div>
          <div class="mo-tools panel-actions">
            <button type="button" class="btn-mini mo-tool" data-tool="coupling" aria-pressed="false">Coupling</button>
            <button type="button" class="btn-mini mo-tool" data-tool="states" aria-pressed="false">States</button>
            <button type="button" class="btn-mini mo-tool" data-tool="leadlag" aria-pressed="false">Lead–lag</button>
            ${help("Analysis", this._toolHelpText(), { cls: "mo-tool-help-btn", id: "mo-tool-help-btn" })}
          </div>
          <p class="mo-tool-help muted"></p>
          <div class="mo-result-host" hidden></div>
        </section>
        </div>`;
    },

    // ---- sub-tabs -------------------------------------------------------------
    // View and Analysis, as in the Genes tab. Switching never repaints: the
    // canvas keeps what the View or an analysis last put on it.
    showMode(m) {
      if (m !== "view" && m !== "analysis") return;
      this._mode = m;
      const h = this._host;
      if (!h) return;
      h.querySelectorAll(".mo-mode").forEach(b => {
        const on = b.dataset.mode === m;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
      h.querySelectorAll(".mo-pane").forEach(p => { p.hidden = p.dataset.pane !== m; });
    },

    // Tools > Multi-omics Analysis: the tab is already active (tabs.js), so
    // this only opens its Analysis sub-tab.
    openAnalysisFromTools() {
      this.showMode("analysis");
      const first = this._host && this._host.querySelector(".mo-mode.active");
      if (first && typeof first.focus === "function") first.focus();
    },

    // Tools > Multi-omics View: the same, for the View sub-tab.
    openViewFromTools() {
      this.showMode("view");
      const first = this._host && this._host.querySelector(".mo-mode.active");
      if (first && typeof first.focus === "function") first.focus();
    },

    // The shared "?" for the analysis chosen, with what depends on the
    // dataset and on the result in hand.
    _toolHelpText() {
      const t = this._tool;
      let text = TOOL_HELP[t] || TOOL_HELP.none;
      if (t === "coupling") {
        text += this._spatial ? " Lee's L also weighs spatial co-patterning." : " Without spatial coordinates there is no Lee's L.";
        if (this._spatial && this._nSec > 1) text += ` With ${this._nSec} sections, Lee's L uses each section's own neighbours; r pools all spots.`;
        text += "\nClick a gene to load it as the feature.";
        const m = this._coupling && this._coupling.summary && this._coupling.summary.method_label;
        if (m) text += `\n${m}`;
      } else if (t === "leadlag" && this._leadlag && this._leadlag.read) {
        text += `\n${this._leadlag.read}`;
      }
      return text;
    },

    // ---- one-time wiring (keys, theme, viewer hooks) ----------------------
    _wireOnce() {
      if (this._wired) return;
      this._wired = true;
      this._light = isLight();
      // Keys 1–9 pick a modality, but only on this tab and never while typing.
      window.addEventListener("keydown", (e) => {
        if (typeof TABS === "undefined" || TABS.activeId !== PAINT_KEY || !this._feature) return;
        if (e.altKey || e.ctrlKey || e.metaKey) return;
        // TABS.activeId outlives the viewer (Home, the wizard), and full-area
        // modals hide the canvas: the same shields app.js puts on its keys.
        if (!document.getElementById("view-viewer")?.classList.contains("active")) return;
        if (typeof REPORT_WORKSPACE !== "undefined" && REPORT_WORKSPACE.isOpen()) return;
        if (typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen()) return;
        const pgm = document.getElementById("pathway-gallery-modal");
        if (pgm && pgm.style.display !== "none") return;
        const t = e.target;
        if (t && (t.tagName === "INPUT" || t.tagName === "SELECT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        if (!/^[1-9]$/.test(e.key)) return;
        const m = Number(e.key) - 1;
        if (m >= this._mods.length) return;
        e.preventDefault();
        this._pickModality(m);
      });
      // The bivariate palette and the mini-maps' neutral grey follow the theme.
      new MutationObserver(() => {
        const l = isLight();
        if (l === this._light) return;
        this._light = l;
        if (this._paintTool === "states") { this._renderPaint(); this._renderResult(); }
        this._drawMaps();
      }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    },

    // VIEWER.onColorsChanged / onHighlightChange are single slots that
    // EMBEDINSET re-assigns in its own init. Chain rather than overwrite, and
    // re-check at every mount because a later assignment drops our link.
    _chainViewerHooks() {
      if (typeof VIEWER === "undefined") return;
      const cc = VIEWER.onColorsChanged;
      if (!(cc && cc._mo)) {
        const f = () => { if (typeof cc === "function") cc(); MO._onRepaint(); };
        f._mo = true;
        VIEWER.onColorsChanged = f;
      }
      const hc = VIEWER.onHighlightChange;
      if (!(hc && hc._mo)) {
        const f = (h) => { if (typeof hc === "function") hc(h); MO._onHighlight(h); };
        f._mo = true;
        VIEWER.onHighlightChange = f;
      }
    },

    // ---- /features ----------------------------------------------------------
    async _loadInfo() {
      const tok = ++this._tok;
      const ds = this._ds;
      let info = null, err = null;
      try { info = await apiJSON("/api/multiomics/features", { dataset: ds }); }
      catch (e) { err = errorFrom(e, "The server could not be reached."); }
      if (tok !== this._tok || ds !== this._ds) return;
      if (!info) { this._loadErr = err; this._setStatus(err, true); return; }
      this._setInfo(info);
      this._afterInfo();
      const j = MO_MATH.defaultFeature(this._names, this._mask, (n) => this._rnaNnz(n));
      if (j >= 0) this.loadFeature(this._names[j]);
    },

    _setInfo(info) {
      this._info = info;
      this._mods = info.modalities.map((m, i) => ({ ...m, index: i, color: MOD_COLORS[i % MOD_COLORS.length] }));
      this._names = info.features;
      this._lc = info.features.map(s => s.toLowerCase());   // search only
      this._mask = Int32Array.from(info.mask);
      // Exact names: two rows can differ only in case (a var with Foxp1 and
      // FOXP1), and a lowercase index would send one's name for the other.
      this._index = new Map(info.features.map((s, j) => [s, j]));
      this._alias = new Map();                 // union index -> [own names]
      for (const [own, union] of Object.entries(info.aliases || {})) {
        const j = this._index.get(String(union));
        if (j === undefined) continue;
        if (!this._alias.has(j)) this._alias.set(j, []);
        this._alias.get(j).push(own);
      }
      // List order: measured in more modalities first, then RNA detection.
      const pop = this._mask.map(m => MO_MATH.popcount(m));
      const nnz = this._names.map(n => this._rnaNnz(n));
      this._rank = Int32Array.from(this._names.keys())
        .sort((a, b) => (pop[b] - pop[a]) || (nnz[b] - nnz[a]) || (a - b));
      const M = this._mods.length;
      const rna = this._mods.findIndex(m => m.kind === "rna");
      this._pair.a = rna >= 0 ? rna : 0;
      const pickB = this._mods.findIndex(m => m.index !== this._pair.a && m.kind === "chromatin" && m.mark === "accessibility");
      const anyB = this._mods.findIndex(m => m.index !== this._pair.a && m.kind === "chromatin");
      this._pair.b = pickB >= 0 ? pickB : (anyB >= 0 ? anyB : (this._pair.a === 0 ? 1 : 0));
      this._active = this._pair.a;
      this._split.a = this._pair.a; this._split.b = this._pair.b;
      this._blend = [0, 1, 2].map(k => (k < M ? k : -1));
    },

    // RNA detection (spots with a nonzero count) from the viewer's gene index,
    // looked up by name; cached here, keyed on that index object's identity.
    _rnaNnz(name) {
      const gi = this._ctx && this._ctx.geneIndex;
      if (!gi || !gi.genes) return 0;
      if (this._nnzSrc !== gi) {
        this._nnzSrc = gi;
        this._nnzMap = new Map(gi.genes.map((g, i) => [String(g), gi.nnz ? gi.nnz[i] : 0]));
        this._nnzLc = new Map();
        for (const [g, z] of this._nnzMap) if (!this._nnzLc.has(g.toLowerCase())) this._nnzLc.set(g.toLowerCase(), z);
      }
      const s = String(name);
      return this._nnzMap.get(s) ?? this._nnzLc.get(s.toLowerCase()) ?? 0;
    },

    _afterInfo() {
      if (!this._host) return;
      this._setStatus("");
      this._renderChips();
      this._renderSelects();
      this._renderFeatureList();
      this._syncView();
      this._syncTools();
      if (this._feature) { this._renderCurrent(); this._renderPaint(); }
      if (this._tool) this._renderResult();
    },

    _setStatus(text, err) {
      const el = this._host && this._host.querySelector(".mo-status");
      if (!el) return;
      el.textContent = text || "";
      el.hidden = !text;
      el.classList.toggle("status", !!err);
      el.classList.toggle("err", !!err);
    },

    // ---- controls -----------------------------------------------------------
    _wireControls() {
      const h = this._host;
      const sm = h.querySelector(".mo-smooth");
      if (sm) sm.onchange = (e) => {
        this._smooth = e.target.checked;
        // The feature in flight, if any, is the one the user asked for last.
        const name = this._pending || (this._feature && this._feature.name);
        if (name) this.loadFeature(name);
        // Coupling ranks by the same smoothed or unsmoothed r the matrix shows.
        if (this._tool === "coupling") this.runTool("coupling");
      };
      const search = h.querySelector(".mo-search");
      search.oninput = () => this._renderFeatureList();
      pvListbox(h.querySelector(".mo-feature-list"), { label: "Features" });
      const seg = [...h.querySelectorAll(".mo-view .pv-seg-btn")];
      seg.forEach((b, i) => {
        b.onclick = () => this.setView(b.dataset.view);
        b.onkeydown = (e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const next = seg[(i + (e.key === "ArrowRight" ? 1 : seg.length - 1)) % seg.length];
          next.focus(); next.click();
        };
      });
      h.querySelectorAll(".mo-blend-pick").forEach(sel => {
        sel.onchange = () => { this._blend[+sel.dataset.ch] = +sel.value; this._paintTool = null; this._renderPaint(); };
      });
      h.querySelector(".mo-split-a").onchange = (e) => { this._split.a = +e.target.value; this._paintTool = null; this._renderPaint(); };
      h.querySelector(".mo-split-b").onchange = (e) => { this._split.b = +e.target.value; this._paintTool = null; this._renderPaint(); };
      const pos = h.querySelector(".mo-split-pos");
      pos.oninput = () => {
        this._split.pos = +pos.value;
        h.querySelector(".mo-split-val").textContent = `${pos.value}%`;
        this._paintTool = null;
        this._renderPaint();
      };
      h.querySelector(".mo-pair-a").onchange = (e) => this._setPair(+e.target.value, this._pair.b);
      h.querySelector(".mo-pair-b").onchange = (e) => this._setPair(this._pair.a, +e.target.value);
      h.querySelector(".mo-swap").onclick = () => this._setPair(this._pair.b, this._pair.a);
      h.querySelectorAll(".mo-tool").forEach(b => { b.onclick = () => this.runTool(b.dataset.tool); });
      h.querySelectorAll(".mo-mode").forEach(b => { b.onclick = () => this.showMode(b.dataset.mode); });
    },

    _renderSelects() {
      const opts = (sel, none) => this._mods.map(m => `<option value="${m.index}">${esc(m.name)}</option>`).join("")
        + (none ? `<option value="-1">—</option>` : "");
      const h = this._host;
      h.querySelectorAll(".mo-blend-pick").forEach(sel => {
        sel.innerHTML = opts(sel, true);
        sel.value = String(this._blend[+sel.dataset.ch]);
      });
      for (const [cls, v] of [[".mo-split-a", this._split.a], [".mo-split-b", this._split.b],
                              [".mo-pair-a", this._pair.a], [".mo-pair-b", this._pair.b]]) {
        const sel = h.querySelector(cls);
        sel.innerHTML = opts(sel, false);
        sel.value = String(v);
      }
    },

    _renderChips() {
      const host = this._host && this._host.querySelector(".mo-chips");
      if (!host) return;
      const F = this._feature;
      host.innerHTML = this._mods.map(m => {
        const fm = F && F.mods[m.index];
        const absent = F && !(fm && fm.present);
        const on = m.index === this._active;
        const ch = F ? chanOf(F, fm) : "";
        return `<button type="button" class="mg-slot mo-chip${on ? " active" : ""}${absent ? " absent" : ""}"
            role="radio" aria-checked="${on}" data-m="${m.index}"
            title="${esc(m.name)} · ${esc(kindText(m))} · ${esc(m.transform)}${ch ? ` · draws ${esc(ch)}` : ""}${absent ? " · feature not measured here" : ""}">
          <span class="mo-dot" style="--mo-c:${m.color}" aria-hidden="true"></span>
          <span class="mo-chip-text"><span class="mo-chip-name">${esc(m.name)}</span>
            <span class="mo-chip-kind">${absent ? "not measured" : (ch ? `<span class="mo-chan">${esc(ch)}</span>` : esc(kindText(m)))}</span></span>
          ${m.index < 9 ? `<kbd class="mo-key" aria-hidden="true">${m.index + 1}</kbd>` : ""}
        </button>`;
      }).join("");
      host.querySelectorAll(".mo-chip").forEach(b => { b.onclick = () => this._pickModality(+b.dataset.m); });
    },

    // Chips, keys and mini-map clicks all mean "show me this modality".
    _pickModality(m) {
      this._active = m;
      if (this._view !== "single" && this._view !== "side") this._view = "single";
      this._paintTool = null;
      this._syncView();
      this._renderChips();
      this._renderPaint();
      this._drawMaps();
      this._syncTools();
    },

    setView(v) {
      if (!["single", "side", "blend", "split"].includes(v)) return;
      this._view = v;
      this._paintTool = null;
      this._syncView();
      this._syncTools();
      this._renderPaint();
    },

    _syncView() {
      const h = this._host;
      if (!h) return;
      h.querySelectorAll(".mo-view .pv-seg-btn").forEach(b => {
        const on = b.dataset.view === this._view;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      });
      h.querySelector(".mo-chips").hidden = !(this._view === "single" || this._view === "side");
      h.querySelector(".mo-blend-ctl").hidden = this._view !== "blend";
      h.querySelector(".mo-split-ctl").hidden = this._view !== "split";
      if (this._view === "side") this._openSide();
      else this._hideSide();
    },

    // ---- feature list -------------------------------------------------------
    _dotsHTML(mask) {
      return this._mods.map(m => `<i class="${(mask >> m.index) & 1 ? "on" : "off"}" style="--mo-c:${m.color}"></i>`).join("");
    },

    _renderFeatureList() {
      const h = this._host;
      if (!h || !this._rank) return;
      const ul = h.querySelector(".mo-feature-list");
      const q = (h.querySelector(".mo-search").value || "").trim().toLowerCase();
      const cur = this._feature ? this._feature.name : (this._pending || "");
      let hits = [];
      if (!q) {
        hits = Array.from(this._rank.subarray(0, ROWS_SHOWN));
      } else {
        // Prefix matches first, then substring; an alias (CD140a) finds its gene.
        const pre = [], sub = [];
        for (const j of this._rank) {
          const s = this._lc[j];
          let hit = s.startsWith(q) ? 1 : (s.includes(q) ? 2 : 0);
          if (!hit && this._alias.has(j)) {
            for (const a of this._alias.get(j)) {
              const al = a.toLowerCase();
              if (al.startsWith(q)) { hit = 1; break; }
              if (al.includes(q)) hit = 2;
            }
          }
          if (hit === 1) pre.push(j); else if (hit === 2) sub.push(j);
          if (pre.length >= ROWS_SHOWN) break;
        }
        hits = pre.concat(sub).slice(0, ROWS_SHOWN);
      }
      ul.innerHTML = "";
      for (const j of hits) {
        const li = document.createElement("li");
        const al = this._alias.get(j);
        li.innerHTML = `<span class="label">${esc(this._names[j])}${al ? `<span class="muted mo-alias"> ${esc(al.join(", "))}</span>` : ""}</span>
          <span class="mo-dots" aria-hidden="true">${this._dotsHTML(this._mask[j])}</span>`;
        li.title = `${this._names[j]} · measured in ${MO_MATH.popcount(this._mask[j])} of ${this._mods.length} modalities`;
        if (this._names[j] === cur) li.classList.add("selected");
        li.dataset.j = String(j);
        li.onclick = () => this.loadFeature(this._names[j]);
        pvListRow(li);
        ul.appendChild(li);
      }
      pvSyncRoving(ul);
      h.querySelector(".mo-list-note").textContent = hits.length
        ? (q ? "" : `${fmtN(this._names.length)} features · measured in most modalities first`)
        : "No feature matches.";
    },

    // ---- /feature -----------------------------------------------------------
    async loadFeature(name) {
      if (!name || !this._info) return;
      const smooth = this._smoothOn();
      const key = `${name}|${smooth ? 1 : 0}`;
      const tok = ++this._tok;
      const ds = this._ds;
      this._pending = name;
      this._markRow(name, true);
      let F = this._featCache.get(key) || null, err = null;
      if (!F) {
        try {
          const r = await apiJSON("/api/multiomics/feature", { dataset: ds, feature: name, smooth });
          F = this._parseFeature(r);
        } catch (e) {
          const p = e && e.payload;
          err = p && p.code === "ambiguous_feature" && Array.isArray(p.candidates)
            ? `“${name}” matches several features (${p.candidates.join(", ")}). Pick one from the list.`
            : errorFrom(e, "The server could not be reached.");
        }
      }
      if (tok !== this._tok || ds !== this._ds) return;   // superseded
      this._pending = null;
      if (!F) { this._markRow(this._feature && this._feature.name, false); this._setStatus(err, true); return; }
      this._featCache.delete(key);
      this._featCache.set(key, F);
      while (this._featCache.size > CACHE_FEATURES) this._featCache.delete(this._featCache.keys().next().value);
      this._setStatus("");
      this._feature = F;
      if (!F.mods[this._active].present) {
        const first = F.mods.findIndex(m => m.present);
        if (first >= 0 && (this._view === "single" || this._view === "side")) this._active = first;
      }
      // A new feature is what the user asked to see. States and Lead–lag are
      // built from it, so they recompute (instantly) whether their result is
      // open OR their paint is on the canvas: a result kept from the old
      // feature would later paint its classes under the new name.
      // Other tools hand the canvas back, and so does a States / Lead–lag
      // the new feature cannot feed (_renderPaint falls back).
      if (this._tool === "states" || this._paintTool === "states") this._computeStates();
      if (this._tool === "leadlag" || this._paintTool === "leadlag") this._computeLeadLag();
      if (this._paintTool !== "states" && this._paintTool !== "leadlag") this._paintTool = null;
      this._markRow(F.name, false);
      this._renderCurrent();
      this._renderChips();
      this._renderPaint();
      if (this._view === "side") this._openSide();
      if (this._tool === "states" || this._tool === "leadlag" || this._tool === "coupling") this._renderResult();
    },

    _parseFeature(r) {
      return {
        name: r.feature || r.query,
        smooth: !!r.smooth,
        spatial: r.spatial !== false,
        k: r.k,
        mods: r.modalities.map(m => {
          const values = m.present ? MO_MATH.decodeF32(m.values_b64) : null;
          // `hi` is the colour top (p99, or the top of the detected spots
          // when p99 <= p1); worked out here for a server without it.
          const dr = !m.present ? { hi: null, range: null }
            : Number.isFinite(m.hi) ? { hi: m.hi, range: m.range || "p1-p99" }
            : MO_MATH.displayRange(values, m.p1, m.p99);
          return {
            name: m.name, present: !!m.present, matched: m.matched, values,
            p1: m.p1, p99: m.p99, hi: dr.hi, range: dr.range,
            mean: m.mean, frac: m.frac_nonzero, transform: m.transform,
          };
        }),
        pearson: r.pearson, lee: r.lee_l,
      };
    },

    _markRow(name, busy) {
      const ul = this._host && this._host.querySelector(".mo-feature-list");
      if (!ul) return;
      ul.querySelectorAll("li").forEach(li => {
        const hit = !!name && this._names[+li.dataset.j] === name;
        pvSetRowSelected(li, hit);
        pvSetRowBusy(li, hit && busy);
      });
      pvSyncRoving(ul);
    },

    _renderCurrent() {
      const h = this._host, F = this._feature;
      if (!h || !F) return;
      const j = this._index.get(F.name);
      h.querySelector(".mo-current").hidden = false;
      h.querySelector(".mo-cur-name").textContent = F.name;
      const al = j !== undefined ? this._alias.get(j) : null;
      h.querySelector(".mo-cur-alias").textContent = al ? ` ${al.join(", ")}` : "";
      h.querySelector(".mo-cur-dots").innerHTML = j !== undefined ? this._dotsHTML(this._mask[j]) : "";
      const n = F.mods.filter(m => m.present).length;
      // Which column each modality draws, when it is not the row's own name.
      const ch = F.mods.map((fm, k) => (chanOf(F, fm) ? `${this._mods[k].name} · ${fm.matched}` : "")).filter(Boolean);
      h.querySelector(".mo-cur-meta").textContent =
        `Measured in ${n} of ${F.mods.length} modalities · ${F.smooth ? "smoothed (7-spot mean)" : (F.spatial ? "unsmoothed" : "unsmoothed (no spatial coordinates)")}`
        + (ch.length ? ` · ${ch.join(", ")}` : "");
    },

    // ---- painting -----------------------------------------------------------
    // Spot positions as the 2D canvas presents them: VIEWER.rotation2D applied
    // about the viewer's own pivot (the centre of the x and y ranges, which is
    // _rotCenter() in the spatial view). Split's divider and the mini-maps
    // live in this frame, so "left" is always screen-left and a mini-map
    // shows the tissue the way the canvas does. One pass per angle; at 0°
    // (and in 3D, which never rotates) the fields themselves.
    _xy() {
      const f = VIEWER.fields, rot = VIEWER.view3D ? 0 : (VIEWER.rotation2D || 0);
      const P = this._pres;
      if (P && P.fx === f.x && P.rot === rot) return P;
      const fx = f.x, fy = f.y;
      let ax0 = Infinity, ax1 = -Infinity, ay0 = Infinity, ay1 = -Infinity;
      for (let i = 0; i < fx.length; i++) {
        const a = fx[i], b = fy[i];
        if (Number.isFinite(a)) { if (a < ax0) ax0 = a; if (a > ax1) ax1 = a; }
        if (Number.isFinite(b)) { if (b < ay0) ay0 = b; if (b > ay1) ay1 = b; }
      }
      const cx = (ax0 + ax1) / 2, cy = (ay0 + ay1) / 2;
      const { x, y } = MO_MATH.rotate(fx, fy, rot, cx, cy);
      let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, n = 0;
      for (let i = 0; i < x.length; i++) {
        const a = x[i], b = y[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        n++;
        if (a < x0) x0 = a; if (a > x1) x1 = a;
        if (b < y0) y0 = b; if (b > y1) y1 = b;
      }
      const w = Math.max(1e-6, x1 - x0), hgt = Math.max(1e-6, y1 - y0);
      // Typical spot spacing, from area over count, which is what sizes a
      // mini-map square.
      const ext = { x0, x1, y0, y1, w, h: hgt, n, spacing: Math.sqrt(w * hgt / Math.max(1, n)) };
      // Presentation -> data (VIEWER._unrot's formula), so the divider can be
      // projected through the viewer's own projectToScreen.
      const a = rot * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
      const toData = (px, py) => { const dx = px - cx, dy = py - cy; return [cx + c * dx + s * dy, cy - s * dx + c * dy]; };
      this._pres = { fx, rot, x, y, ext, toData };
      this._grid = null;
      return this._pres;
    },

    _extent() { return this._xy().ext; },

    // Split compares two halves of the TISSUE as laid out on screen; an
    // embedding, the 3D view or the landscape has no such halves.
    _splitGeomOK() {
      return typeof VIEWER !== "undefined" && !!VIEWER.fields && !VIEWER.view3D
        && VIEWER.geometryMode !== "embedding" && !(VIEWER.landscape && VIEWER.landscape.active);
    },

    // For a count-derived map (log1p) an exact 0 means "not detected in this
    // spot or its neighbours" and gets the Genes tab's dim grey rather than
    // the colormap's black, which would erase the tissue outline on the dark
    // ground. CLR and as-is values have no special zero.
    _colorOf(mi) {
      const m = this._feature && this._feature.mods[mi];
      if (!m || !m.present) return () => NAN_RGBA;
      const v = m.values, lo = m.p1, hi = m.hi, zeroAbsent = zeroMeansAbsent(m);
      return (i) => {
        const x = v[i];
        if (zeroAbsent && x === 0) return NAN_RGBA;
        const t = MO_MATH.norm01(x, lo, hi);
        if (!Number.isFinite(t)) return NAN_RGBA;
        const c = GENE_CMAP.color(t);
        return [c[0], c[1], c[2], 230];
      };
    },

    _renderPaint() {
      const F = this._feature;
      if (!F || !this._host) return;
      const mods = this._mods;
      let fn = null, label = "";
      if (this._paintTool === "states" && this._states && this._states.cls) {
        // .cls, not just a result: a feature this pair cannot compare leaves
        // {missing} only, which has no classes to paint.
        const cls = this._states.cls, light = this._light;
        const pal = Array.from({ length: 9 }, (_, k) => MO_MATH.bivariateColor(k, light));
        fn = (i) => { const k = cls[i]; if (k < 0) return NAN_RGBA; const c = pal[k]; return [c[0], c[1], c[2], 235]; };
        label = `States · ${this._states.feature} · ${this._states.a} vs ${this._states.b}`;
      } else if (this._paintTool === "leadlag" && this._leadlag && this._leadlag.d) {
        const d = this._leadlag.d, lim = this._leadlag.lim;
        fn = (i) => {
          const x = d[i];
          if (!Number.isFinite(x)) return NAN_RGBA;
          const c = icefire(Math.max(0, Math.min(1, (x / lim + 1) / 2)));
          return [c[0], c[1], c[2], 230];
        };
        label = `Lead–lag · ${this._leadlag.feature} · ${this._leadlag.b} − ${this._leadlag.a}`;
      } else {
        this._paintTool = null;
        if (this._view === "blend") {
          const ch = this._blend.map(mi => {
            const m = mi >= 0 ? F.mods[mi] : null;
            return m && m.present ? m : null;
          });
          fn = (i) => MO_MATH.blendColor(
            ch[0] ? MO_MATH.norm01(ch[0].values[i], ch[0].p1, ch[0].hi) : 0,
            ch[1] ? MO_MATH.norm01(ch[1].values[i], ch[1].p1, ch[1].hi) : 0,
            ch[2] ? MO_MATH.norm01(ch[2].values[i], ch[2].p1, ch[2].hi) : 0);
          label = `Blend · ${F.name} · ${this._blend.filter(m => m >= 0).map(m => mods[m].name).join(" / ")}`;
        } else if (this._view === "split" && !this._splitGeomOK()) {
          // Split by tissue x means nothing in an embedding (the divider is
          // not even drawn there): paint A alone and say so.
          fn = this._colorOf(this._split.a);
          label = `${F.name} · ${mods[this._split.a].name} (Split needs the 2D spatial view)`;
        } else if (this._view === "split") {
          // Sides are taken on the ROTATED x, so A is always screen-left.
          const P = this._xy(), x = P.x;
          const xd = MO_MATH.dividerX(P.ext.x0, P.ext.x1, this._split.pos);
          const ca = this._colorOf(this._split.a), cb = this._colorOf(this._split.b);
          fn = (i) => { const s = MO_MATH.splitSide(x[i], xd); return s < 0 ? null : (s === 0 ? ca(i) : cb(i)); };
          label = `Split · ${F.name} · ${mods[this._split.a].name} | ${mods[this._split.b].name}`;
        } else {
          fn = this._colorOf(this._active);
          label = `${F.name} · ${mods[this._active].name}`;
        }
      }
      this._paintFn = fn;
      this._label = label;
      this._renderLegend();
      this._applyPaintIfOwned();
      this._syncSplitOverlay();
      this._syncTools();
    },

    _applyPaintIfOwned() {
      if (!this._paintFn || typeof TABS === "undefined") return false;
      if (TABS.paintingId !== PAINT_KEY && TABS.activeId !== PAINT_KEY) return false;
      this._chainViewerHooks();
      VIEWER.setPaint(PAINT_KEY, this._paintFn);
      return true;
    },

    // An explicit "paint this" (Show on canvas, a mini-map click) takes the
    // canvas even while another tab colours it, the way L-R's "Show spatial
    // map" does; a floating panel is still clickable from any tab.
    // Late fetches and theme changes keep going through _applyPaintIfOwned.
    _claimPaint() {
      if (!this._paintFn || typeof VIEWER === "undefined") return;
      this._chainViewerHooks();
      if (VIEWER.paintTabId !== PAINT_KEY || VIEWER.paintFn !== this._paintFn) VIEWER.setPaint(PAINT_KEY, this._paintFn);
      this._syncSplitOverlay();
    },

    // Chained onto VIEWER.onColorsChanged, so this runs INSIDE repaint():
    // setRotation2D and setGeometry both repaint, and Split's sides and the
    // mini-map layout depend on rotation and geometry. A re-render from here
    // would be drawn over by the outer repaint's own (stale) colour buffer,
    // so it is deferred to a microtask.
    _onRepaint() {
      this._syncSplitOverlay();
      const key = this._frameKey();
      if (this._frame === null) { this._frame = key; return; }
      if (key === this._frame || this._frameQueued) return;
      this._frameQueued = true;
      queueMicrotask(() => { this._frameQueued = false; this._reframe(); });
    },

    _frameKey() {
      if (typeof VIEWER === "undefined") return "";
      return `${VIEWER.view3D ? 0 : (VIEWER.rotation2D || 0)}|${this._splitGeomOK() ? 1 : 0}`;
    },

    // True when it re-rendered (and so re-applied) the paint.
    _reframe() {
      this._frame = this._frameKey();
      if (this._side && this._side.layout) this._layoutMaps();
      if (!(this._feature && this._view === "split" && !this._paintTool)) return false;
      this._renderPaint();
      return true;
    },

    _cbar(m, fm, prefix) {
      if (!fm || !fm.present) {
        return `<p class="mo-leg-line muted">${prefix ? `${esc(prefix)} · ` : ""}<b>${esc(m.name)}</b> does not measure this feature.</p>`;
      }
      const ch = chanOf(this._feature, fm);
      return `<div class="mo-leg-title"><span class="mo-dot" style="--mo-c:${m.color}"></span>${prefix ? `<span class="muted">${esc(prefix)}</span>` : ""}
          <b>${esc(m.name)}</b>${ch ? `<span class="mo-chan">· ${esc(ch)}</span>` : ""}<span class="muted">${esc(fm.transform)}${Number.isFinite(fm.frac) ? ` · detected in ${fmtPct(fm.frac)} of spots` : ""}</span></div>
        ${colorbarHTML("", fmtSig(fm.p1), fmtSig(fm.hi), rangeLabel(fm), GENE_CMAP.cssGradient())}`;
    },

    _renderLegend() {
      const host = this._host && this._host.querySelector(".mo-legend");
      const F = this._feature;
      if (!host || !F) return;
      const mods = this._mods;
      let html = "";
      if (this._view === "blend") {
        const missing = this._blend.filter(mi => mi >= 0 && !F.mods[mi].present).map(mi => mods[mi].name);
        const mix = [["R+G", [255, 255, 0]], ["R+B", [255, 0, 255]], ["G+B", [0, 255, 255]], ["all", [255, 255, 255]]];
        html = `<div class="mo-rgb-mix" aria-label="Where channels overlap">
            ${mix.map(([t, c]) => `<span>${rgbSwatch(c, "")}${t}</span>`).join("")}
          </div>
          <p class="mo-leg-line muted">Each modality is scaled to its own p1–p99; channels add, so overlap mixes colour.${missing.length ? ` ${esc(missing.join(", "))}: feature not measured (channel empty).` : ""}</p>`;
      } else if (this._view === "split" && !this._splitGeomOK()) {
        const a = mods[this._split.a];
        html = this._cbar(a, F.mods[a.index], "")
          + `<p class="mo-leg-line muted">Split divides the tissue as laid out on screen, so it needs the 2D spatial view: showing ${esc(a.name)} alone.</p>`;
      } else if (this._view === "split") {
        const a = mods[this._split.a], b = mods[this._split.b];
        html = this._cbar(a, F.mods[a.index], "Left") + this._cbar(b, F.mods[b.index], "Right")
          + `<p class="mo-leg-line muted">Same colour map, each side scaled to its own p1–p99.</p>`;
      } else {
        const m = mods[this._active];
        html = this._cbar(m, F.mods[m.index], "")
          + (this._view === "single" ? `<p class="mo-leg-line muted">Keys 1–${Math.min(9, mods.length)} switch modality.</p>` : "");
      }
      host.innerHTML = html;
      host.classList.toggle("mo-dim", !!this._paintTool);
      const pos = this._host.querySelector(".mo-split-pos");
      if (pos) pos.disabled = this._view === "split" && !this._splitGeomOK();
    },

    // ---- split divider overlay ------------------------------------------------
    // An SVG line over the canvas at the divider, projected with the viewer's
    // own ortho math (so it follows pan and zoom). Shown only while THIS tab's
    // split paint is on the canvas. Ownership is read from VIEWER.paintTabId /
    // paintFn, which setPaint assigns BEFORE it repaints; TABS.paintingId is
    // only updated after, so the onColorsChanged hook (chained above) would
    // see the old owner and keep the line over another tab's colours.
    _splitShown() {
      return !!(this._feature && this._view === "split" && !this._paintTool && this._paintFn
        && typeof VIEWER !== "undefined" && VIEWER.paintTabId === PAINT_KEY && VIEWER.paintFn === this._paintFn
        && this._splitGeomOK());
    },

    _syncSplitOverlay() {
      if (!this._splitShown()) { hideSvg(this._splitSvg, true); return; }
      this._renderSplitOverlay();
    },

    // Also the pan / zoom entry point (VIEWER._notifyOverlaysViewChanged).
    _renderSplitOverlay() {
      if (!this._splitShown()) { hideSvg(this._splitSvg, true); return; }
      const wrap = document.getElementById("viewer-canvas-wrap");
      if (!wrap) return;
      let svg = this._splitSvg;
      if (!svg || !svg.isConnected) {
        svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("class", "mo-split-overlay");
        svg.setAttribute("aria-hidden", "true");
        svg.innerHTML = `<line class="mo-split-line"></line><text class="mo-split-tag mo-split-tag-a"></text><text class="mo-split-tag mo-split-tag-b"></text>`;
        wrap.appendChild(svg);
        this._splitSvg = svg;
      }
      // The divider is vertical in the presentation frame the paint splits
      // on, so it is vertical on screen at every rotation and ◀ A / B ▶ hold.
      const P = this._xy(), ext = P.ext;
      const xd = MO_MATH.dividerX(ext.x0, ext.x1, this._split.pos);
      const pad = ext.spacing;
      const p = VIEWER.projectToScreen(...P.toData(xd, ext.y0 - pad)), q = VIEWER.projectToScreen(...P.toData(xd, ext.y1 + pad));
      if (!p || !q) { hideSvg(svg, true); return; }
      hideSvg(svg, false);
      const line = svg.querySelector("line");
      line.setAttribute("x1", p[0]); line.setAttribute("y1", p[1]);
      line.setAttribute("x2", q[0]); line.setAttribute("y2", q[1]);
      const top = p[1] <= q[1] ? p : q;
      const ta = svg.querySelector(".mo-split-tag-a"), tb = svg.querySelector(".mo-split-tag-b");
      ta.textContent = `◀ ${this._mods[this._split.a].name}`;
      tb.textContent = `${this._mods[this._split.b].name} ▶`;
      const ty = Math.max(14, top[1] - 6);
      ta.setAttribute("x", top[0] - 8); ta.setAttribute("y", ty);
      tb.setAttribute("x", top[0] + 8); tb.setAttribute("y", ty);
    },

    // ---- hover ----------------------------------------------------------------
    hoverText(i) {
      const F = this._feature;
      if (!F || !(i >= 0)) return "";
      this._linkHover(i);
      const lines = [];
      if (this._paintTool === "states" && this._states && this._states.cls) {
        const k = this._states.cls[i];
        if (k >= 0) lines.push(`<span class="muted">State:</span> ${esc(this._states.cellNames[k])}`);
      } else if (this._paintTool === "leadlag" && this._leadlag && this._leadlag.d) {
        const d = this._leadlag.d[i];
        if (Number.isFinite(d)) lines.push(`<span class="muted">z(${esc(this._leadlag.b)}) − z(${esc(this._leadlag.a)}):</span> ${d >= 0 ? "+" : ""}${d.toFixed(2)}`);
      }
      const shown = this._shownModalities();
      const vals = F.mods.map((m, k) => {
        if (!m.present) return null;
        const ch = chanOf(F, m);
        const t = `${esc(this._mods[k].name)}${ch ? ` (${esc(ch)})` : ""} ${fmt2(m.values[i])}`;
        return shown.has(k) ? `<b>${t}</b>` : t;
      }).filter(Boolean);
      lines.push(`<span class="muted">${esc(F.name)}:</span> ${vals.join(" · ")}`);
      return lines.join("<br>");
    },

    _shownModalities() {
      if (this._paintTool) return new Set();
      if (this._view === "blend") return new Set(this._blend.filter(m => m >= 0));
      if (this._view === "split") return new Set(this._splitGeomOK() ? [this._split.a, this._split.b] : [this._split.a]);
      return new Set([this._active]);
    },

    paintDescription() { return this._label || "Multi-omics"; },

    // ---- Analysis ---------------------------------------------------------------
    _setPair(a, b) {
      this._pair = { a, b };
      if (this._host) {
        this._host.querySelector(".mo-pair-a").value = String(a);
        this._host.querySelector(".mo-pair-b").value = String(b);
      }
      if (this._tool) this.runTool(this._tool);
      else this._syncTools();
    },

    _syncTools() {
      const h = this._host;
      if (!h) return;
      h.querySelectorAll(".mo-tool").forEach(b => {
        const on = b.dataset.tool === this._tool;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
      const A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      // What each tool does is the shared "?"; only the warning stays here.
      const el = h.querySelector(".mo-tool-help");
      el.textContent = A && B && A === B ? "Choose two different modalities." : "";
      const q = h.querySelector(".mo-tool-help-btn");
      if (q && globalThis.PARAM_HELP) globalThis.PARAM_HELP.set(q, this._toolHelpText());
      const rp = this._result && this._result.el && this._result.el.querySelector(".mo-repaint");
      if (rp) rp.hidden = this._paintTool === this._tool;
    },

    async runTool(tool) {
      if (!["coupling", "states", "leadlag"].includes(tool) || !this._info) return;
      const A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      this._tool = tool;
      this._toolErr = null;
      this._syncTools();
      // A newer run supersedes any request in flight, whose late answer the
      // token below discards before it could clear the flag itself.
      const tok = ++this._toolTok;
      this._toolBusy = false;
      if (!A || !B || A === B) { this._toolErr = "Choose two different modalities."; this._renderResult(); return; }
      if (tool === "states" || tool === "leadlag") {
        if (!this._feature) return;
        if (tool === "states") this._computeStates(); else this._computeLeadLag();
        const res = tool === "states" ? this._states : this._leadlag;
        // A feature the pair cannot compare keeps the View on the canvas;
        // the result panel says which modality lacks it.
        this._paintTool = res && !res.missing ? tool : null;
        this._renderResult();
        this._renderPaint();
        return;
      }
      this._toolBusy = true;
      this._renderResult();
      const ds = this._ds;
      let r = null, err = null;
      try {
        // Coupling follows the tab's Smooth, so its r is the matrix's r.
        const body = { dataset: ds, a: A.name, b: B.name };
        if (tool === "coupling") body.smooth = this._smoothOn();
        r = await apiJSON(`/api/multiomics/${tool}`, body);
      } catch (e) { err = errorFrom(e, "The server could not be reached."); }
      if (tok !== this._toolTok || ds !== this._ds) return;
      this._toolBusy = false;
      if (!r) { this._toolErr = err; this._renderResult(); return; }
      this._coupling = r;
      this._paintTool = null;
      this._renderPaint();
      this._renderResult();
    },

    _computeStates() {
      const F = this._feature, A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      const fa = F.mods[A.index], fb = F.mods[B.index];
      if (!fa.present || !fb.present) {
        this._states = { missing: !fa.present ? A.name : B.name, a: A.name, b: B.name, feature: F.name, smooth: F.smooth };
        return;
      }
      const ta = MO_MATH.tertiles(fa.values), tb = MO_MATH.tertiles(fb.values);
      const n = fa.values.length;
      const cls = new Int8Array(n), counts = new Array(9).fill(0);
      for (let i = 0; i < n; i++) {
        const k = MO_MATH.bivariateClass(fa.values[i], fb.values[i], ta, tb);
        cls[i] = k;
        if (k >= 0) counts[k]++;
      }
      // Named corners only when the pair means something chromatin-wise, and
      // only when each mark has signal in at least a third of the spots: below
      // that its top third is simply "any read nearby", and corner names
      // would mislead.
      let corner = null, caveat = "", sparse = "";
      const act = isActiveMark(A) && isRepressive(B) ? "A" : (isActiveMark(B) && isRepressive(A) ? "B" : null);
      const thin = act ? [[A, fa], [B, fb]].map(([m, fm]) => ({ m, fm, ...MO_MATH.aboveFloor(fm.values) }))
        .filter(d => d.frac < 1 / 3) : [];
      if (thin.length) {
        const what = (d) => `${d.m.name} ${d.min === 0 ? "is nonzero" : "is above its lowest value"} in only ${fmtPct(d.frac)} of spots`;
        sparse = `${thin.map(what).join(" and ")} for ${F.name}: ${thin.length > 1 ? "their" : "its"} "high" third is any signal ${F.smooth ? "in the 7-spot window" : "in the spot"}, so the corners are not named.`;
      } else if (act) {
        const hiAct = act === "A" ? 6 : 2, hiRep = act === "A" ? 2 : 6;   // class = 3*A + B
        corner = { [hiAct]: "Active", [hiRep]: "Repressed", 8: "Mixed", 0: "Unmarked" };
        const pairNames = [A.name, B.name].map(s => s.toUpperCase());
        if (pairNames.includes("H3K27AC") && pairNames.includes("H3K27ME3")) {
          caveat = "H3K27ac and H3K27me3 sit on the same lysine and exclude each other on a nucleosome: a Mixed spot is a mixture of cells, not bivalent chromatin.";
        } else if (pairNames.includes("H3K4ME3") && pairNames.includes("H3K27ME3")) {
          caveat = "H3K4me3 and H3K27me3 can share a promoter (bivalent, poised genes); a Mixed spot is bivalency or a mixture of cells.";
        } else {
          caveat = "A Mixed spot can be a mixture of cells: one spot can hold several.";
        }
      }
      const lv = ["low", "mid", "high"];
      const cellNames = Array.from({ length: 9 }, (_, k) =>
        (corner && corner[k]) || `${A.name} ${lv[Math.floor(k / 3)]} · ${B.name} ${lv[k % 3]}`);
      this._states = { cls, counts, ta, tb, corner, caveat, sparse, cellNames, a: A.name, b: B.name, feature: F.name, smooth: F.smooth };
    },

    _computeLeadLag() {
      const F = this._feature, A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      const fa = F.mods[A.index], fb = F.mods[B.index];
      if (!fa.present || !fb.present) {
        this._leadlag = { missing: !fa.present ? A.name : B.name, a: A.name, b: B.name, feature: F.name, smooth: F.smooth };
        return;
      }
      const d = MO_MATH.leadLag(fa.values, fb.values);
      const lim = Math.max(0.5, Math.round(MO_MATH.absLimit(d) * 10) / 10);
      let read;
      if (A.kind === "rna" && isActiveMark(B)) read = `Warm: ${B.name} is ahead of RNA — chromatin open or active while expression is still low (primed). Cool: RNA without matching ${B.name}.`;
      else if (B.kind === "rna" && isActiveMark(A)) read = `Warm: RNA ahead of ${A.name}. Cool: ${A.name} open or active while RNA is still low (primed).`;
      else if (A.kind === "rna" && isRepressive(B)) read = `Warm: ${B.name} high where RNA is relatively low (silencing). Cool: expressed with little ${B.name}.`;
      else if (B.kind === "rna" && isRepressive(A)) read = `Cool: ${A.name} high where RNA is relatively low (silencing). Warm: expressed with little ${A.name}.`;
      else read = `Warm: ${B.name} relatively higher than ${A.name}. Cool: the reverse. Both are z-scored, so units cancel.`;
      this._leadlag = { d, lim, a: A.name, b: B.name, read, feature: F.name, smooth: F.smooth };
    },

    // ---- result panel -------------------------------------------------------------
    _ensureResult() {
      if (this._result && this._result.el && this._result.el.isConnected) return this._result;
      const host = this._host && this._host.querySelector(".mo-result-host");
      if (!host) return null;
      const el = document.createElement("div");
      el.id = "multiomics-result-panel";
      el.className = "mo-panel pv-panel-chrome";
      el.innerHTML = `
        <header class="mo-panel-header pv-panel-header">
          <h4 class="mo-panel-title pv-panel-title"><span class="mo-res-title">Result</span></h4>
          <span class="pv-panel-grip" aria-hidden="true"></span>
          <div class="pv-panel-actions mo-panel-actions">
            <button type="button" class="btn-mini pv-panel-dock-btn mo-res-undock" aria-label="Open the result as a floating panel" title="Open as floating panel">⧉</button>
            <button type="button" class="btn-mini pv-panel-dock-btn mo-res-dock" aria-label="Dock the result" title="Dock">⇤</button>
            <button type="button" class="btn-mini pv-panel-dock-btn mo-res-close" aria-label="Close the result" title="Close">×</button>
          </div>
        </header>
        <div class="mo-panel-body pv-panel-body mo-res-body"></div>`;
      host.appendChild(el);
      const ctl = this._dock("multiomics-result", el, () => this._host && this._host.querySelector(".mo-result-host"),
        ".mo-res-undock", ".mo-res-dock", "The result is open as a floating panel.", "Analysis");
      el.querySelector(".mo-res-close").onclick = (e) => { e.stopPropagation(); this.closeTool(); };
      this._result = { el, ctl };
      return this._result;
    },

    closeTool() {
      this._toolTok++;
      this._tool = null;
      this._toolBusy = false;
      if (this._result && this._result.el) {
        if (this._result.ctl && this._result.ctl.isFloating()) this._result.ctl.dock();
        this._result.el.hidden = true;
      }
      const host = this._host && this._host.querySelector(".mo-result-host");
      if (host) host.hidden = true;
      const repaint = !!this._paintTool;
      this._paintTool = null;
      this._syncTools();
      if (repaint) this._renderPaint();
    },

    _renderResult() {
      if (!this._tool) return;
      const R = this._ensureResult();
      if (!R) return;
      const host = this._host && this._host.querySelector(".mo-result-host");
      if (host) host.hidden = false;
      R.el.hidden = false;
      R.el.style.display = "";
      const A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      const title = { coupling: "Coupling", states: "States", leadlag: "Lead–lag" }[this._tool];
      R.el.querySelector(".mo-res-title").textContent = `${title} · ${A ? A.name : "?"} vs ${B ? B.name : "?"}`;
      const body = R.el.querySelector(".mo-res-body");
      if (this._toolErr) { body.innerHTML = `<p class="status err">${esc(this._toolErr)}</p>`; return; }
      if (this._toolBusy) {
        body.innerHTML = `<p class="muted mo-busy">Ranking every shared gene…</p>`;
        return;
      }
      if (this._tool === "coupling") body.innerHTML = this._couplingHTML();
      else if (this._tool === "states") body.innerHTML = this._statesHTML();
      else body.innerHTML = this._leadlagHTML();
      // A View took the canvas back while this result stays open: offer the
      // way back instead of leaving the pressed tool button to imply it paints.
      if (this._tool !== "coupling" && !body.querySelector(".status.err")) {
        body.insertAdjacentHTML("afterbegin",
          `<button type="button" class="btn-mini mo-repaint" hidden>Show on canvas</button>`);
      }
      this._wireResult(body);
      this._syncTools();
      this._mountResultAdd(R);
    },

    // ---- "+" (EXPORT_ADD.plot) ---------------------------------------------
    // One "+" in the result panel's header, for the analysis it shows:
    //   Coupling  the ranked features as a table, the histogram of r as the
    //             picture; the pair and the direction shown come back on Open
    //             (the ranking is recomputed for that pair).
    //   States    each spot's class of the nine as a category column, the map
    //             as the picture; the feature and the pair come back.
    //   Lead–lag  each spot's z(B) − z(A) as a column, the map as the picture;
    //             the feature and the pair come back.
    // The side-by-side maps: one obs column per modality of the feature, the
    // maps as the picture; the feature, the view and the modality in front
    // come back.
    _mountResultAdd(R) {
      if (typeof EXPORT_ADD === "undefined" || !R || !R.el) return;
      const want = `multiomics.${this._tool}`;
      R.el.querySelectorAll(".pv-add-btn[data-plot]").forEach(b => { if (b.dataset.plot !== want) b.remove(); });
      if (this._tool === "coupling") this._mountCouplingAdd(R);
      else if (this._tool === "states" || this._tool === "leadlag") this._mountMapAdd(R, this._tool);
    },
    _mountMapAdd(R, tool) {
      const res = () => (tool === "states" ? this._states : this._leadlag);
      const ready = () => {
        const x = res();
        return !!(this._tool === tool && x && !x.missing && (tool === "states" ? x.cls : x.d) && !this._toolErr);
      };
      const slug = (s) => String(s || "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
      EXPORT_ADD.plot(R.el, {
        id: `multiomics.${tool}`, tab: "multiomics",
        label: tool === "states" ? "these states" : "this lead–lag map",
        key: () => {
          if (!ready()) return null;
          const x = res();
          return `mo.${tool}:${VIEWER.meta ? VIEWER.meta.name : ""}:${x.feature}:${x.a}:${x.b}:${x.smooth ? 1 : 0}`;
        },
        title: () => {
          const x = res();
          return tool === "states" ? `States · ${x.feature} · ${x.a} vs ${x.b}` : `Lead–lag · ${x.feature} · ${x.b} − ${x.a}`;
        },
        data: () => {
          const x = res();
          if (tool === "states") {
            const cls = x.cls, names = x.cellNames.slice();
            return { columns: [{
              name: `${slug(x.feature)}_states_${slug(x.a)}_vs_${slug(x.b)}`, type: "category", categories: names, values: cls, keepOrder: true,
              // A spot outside the nine classes is empty, never the first class.
              format: (i) => { const k = cls[i]; return (k >= 0 && k < names.length) ? names[k] : ""; },
            }] };
          }
          return { columns: [{ name: `${slug(x.feature)}_leadlag_${slug(x.b)}_minus_${slug(x.a)}`, type: "float", values: x.d, unit: "z-score difference" }] };
        },
        // The map is the picture, so the canvas shows this result when it is
        // taken (a View may have the canvas): the same as "Show on canvas".
        picture: async () => {
          if (this._paintTool !== tool) {
            if (tool === "states") this._computeStates(); else this._computeLeadLag();
            this._paintTool = tool;
            this._renderPaint();
          }
          this._claimPaint();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          return "stage";
        },
        params: () => {
          const x = res();
          const out = { feature: x.feature, a: x.a, b: x.b, smoothed: !!x.smooth };
          if (tool === "states") {
            const sig = (v) => (Number.isFinite(v) ? Number(v.toPrecision(4)) : v);
            out.thresholds_a = `${sig(x.ta[0])} / ${sig(x.ta[1])}`;
            out.thresholds_b = `${sig(x.tb[0])} / ${sig(x.tb[1])}`;
          } else {
            out.colour_limit = x.lim;
          }
          return out;
        },
        state: () => ({ tool, pair: { ...this._pair }, feature: res() ? res().feature : null }),
        restore: (st) => this.openAnalysis(Object.assign({}, st, { tool })),
        // Leaving an Open that found no analysis showing closes the result again.
        leave: () => this.closeTool(),
      });
    },
    // An analysis back from an export item: its feature (States, Lead–lag),
    // its direction (Coupling) and its pair, then the run that draws it.
    async openAnalysis(st) {
      if (!this._info) throw new Error("open the Multi-omics tab first");
      const tool = st && st.tool;
      if (!["coupling", "states", "leadlag"].includes(tool)) return;
      this._tool = tool;
      if (tool === "coupling" && (st.dir === "top" || st.dir === "anti")) this._couplingDir = st.dir;
      if (tool !== "coupling" && st.feature && (!this._feature || this._feature.name !== st.feature)) await this.loadFeature(st.feature);
      if (st.pair) this._setPair(st.pair.a, st.pair.b); else this.runTool(tool);
    },
    _mountCouplingAdd(R) {
      const names = () => { const A = this._mods[this._pair.a], B = this._mods[this._pair.b]; return [A ? A.name : "?", B ? B.name : "?"]; };
      EXPORT_ADD.plot(R.el, {
        id: "multiomics.coupling", tab: "multiomics", label: "this coupling result",
        key: () => (this._tool === "coupling" && this._coupling && !this._toolBusy && !this._toolErr)
          ? `mo.coupling:${VIEWER.meta ? VIEWER.meta.name : ""}:${this._pair.a}:${this._pair.b}:${this._couplingDir}` : null,
        title: () => `Coupling · ${names().join(" vs ")}${this._couplingDir === "anti" ? " · anti-coupled" : ""}`,
        data: () => {
          const r = this._coupling, s = r.summary || {};
          const lee = s.spatial !== false;
          const cols = ["feature", "rank", "r"].concat(lee ? ["lee_l"] : []).concat(["detected_a", "detected_b", "name_a", "name_b"]);
          const rows = (r.features || []).map(x => [x.feature, x.rank, x.r].concat(lee ? [x.lee_l == null ? null : x.lee_l] : []).concat([x.det_a == null ? null : x.det_a, x.det_b == null ? null : x.det_b, x.name_a || null, x.name_b || null]));
          return { tables: [{ name: "multiomics_coupling", columns: cols, rows }],
                   objects: { multiomics_coupling_summary: JSON.parse(JSON.stringify({ a: names()[0], b: names()[1], ...s })) } };
        },
        // The histogram of r is the picture; the ranked features are a table.
        picture: () => R.el.querySelector("svg.mo-hist"),
        params: () => { const s = (this._coupling && this._coupling.summary) || {}; return { a: names()[0], b: names()[1], direction: this._couplingDir, n_tested: s.n_tested, median_r: s.median_r, method: s.method_label || null }; },
        state: () => ({ tool: "coupling", pair: { ...this._pair }, dir: this._couplingDir }),
        restore: (st) => this.openAnalysis(Object.assign({}, st, { tool: "coupling" })),
        leave: () => this.closeTool(),
      });
    },
    _mountSideAdd() {
      if (typeof EXPORT_ADD === "undefined") return;
      const S = this._side, F = this._feature;
      if (!S || !S.el) return;
      EXPORT_ADD.plot(S.el, {
        id: "multiomics.maps", tab: "multiomics", label: "these maps",
        key: () => (this._feature && this._side && !this._side.el.hidden && this._side.maps.length)
          ? `mo.maps:${VIEWER.meta ? VIEWER.meta.name : ""}:${this._feature.name}:${this._view}:${this._active}` : null,
        title: () => `${this._feature.name} · ${this._feature.mods.filter(m => m.present).length} modalities side by side`,
        data: () => {
          const F = this._feature, columns = [];
          F.mods.forEach((fm, mi) => {
            if (!fm.present || !fm.values) return;
            const m = this._mods[mi];
            columns.push({ name: `${String(F.name).replace(/[^A-Za-z0-9]+/g, "_")}_${String(m ? m.name : mi).replace(/[^A-Za-z0-9]+/g, "_")}`.toLowerCase(), type: "float", values: fm.values, unit: fm.transform || null });
          });
          return { columns };
        },
        picture: () => {
          const S = this._side, maps = S.maps.map(f => f.querySelector(".mo-map-cells")).filter(c => c && c.width);
          if (!maps.length) return null;
          const gap = 8, w = maps.reduce((a, c) => a + c.width, 0) + gap * (maps.length - 1), h = Math.max(...maps.map(c => c.height));
          const out = document.createElement("canvas"); out.width = w; out.height = h;
          const g = out.getContext("2d");
          g.fillStyle = getComputedStyle(document.body).getPropertyValue("--bg-card").trim() || "#111827"; g.fillRect(0, 0, w, h);
          let x = 0;
          S.maps.forEach(f => { const c = f.querySelector(".mo-map-cells"), o = f.querySelector(".mo-map-over"); if (!c || !c.width) return; g.drawImage(c, x, 0); if (o && o.width) g.drawImage(o, x, 0); x += c.width + gap; });
          return out;
        },
        params: () => ({ feature: this._feature.name, view: this._view, modalities: this._feature.mods.filter(m => m.present).map(m => m.name || "").join(", "), smooth: this._feature.smooth || null }),
        state: () => ({ feature: this._feature.name, view: this._view, active: this._active }),
        restore: async (st) => {
          if (!this._info) throw new Error("open the Multi-omics tab first");
          if (st.feature && (!this._feature || this._feature.name !== st.feature)) await this.loadFeature(st.feature);
          if (st.view) this.setView(st.view);
          if (Number.isInteger(st.active)) this._pickModality(st.active);
          this._openSide();
        },
      });
    },

    _wireResult(body) {
      body.querySelectorAll(".mo-dir .pv-seg-btn").forEach(b => {
        b.onclick = () => { this._couplingDir = b.dataset.dir; this._renderResult(); };
      });
      const ul = body.querySelector(".mo-cp-list");
      if (ul) {
        pvListbox(ul, { label: "Ranked features" });
        ul.querySelectorAll("li").forEach(li => {
          pvListRow(li);
          li.onclick = () => this.loadFeature(li.dataset.f);
        });
        pvSyncRoving(ul);
      }
      const rp = body.querySelector(".mo-repaint");
      if (rp) rp.onclick = () => {
        // Rebuilt from the feature and pair in hand, never an older result.
        if (this._tool === "states") this._computeStates();
        else if (this._tool === "leadlag") this._computeLeadLag();
        this._paintTool = this._tool;
        this._renderPaint();
        this._claimPaint();
        this._renderResult();
      };
      const sug = body.querySelector(".mo-suggest");
      if (sug) sug.onclick = () => this._setPair(+sug.dataset.a, +sug.dataset.b);
    },

    _couplingHTML() {
      const r = this._coupling;
      if (!r) return "";
      const s = r.summary, rows = r.features || [];
      const dir = this._couplingDir;
      const list = dir === "anti" ? rows.slice(-TABLE_ROWS).reverse() : rows.slice(0, TABLE_ROWS);
      const cur = this._feature ? this._feature.name : "";
      const curRow = rows.find(x => x.feature === cur);
      // No spatial coordinates: the server sends no Lee's L, so no L column.
      const lee = s.spatial !== false;
      // Ranks count from the top of the SHOWN direction (1 = most anti-coupled
      // there); the global rank by r is in the row's tooltip.
      const lis = list.map((x, k) => {
        const alias = [x.name_a, x.name_b].filter(Boolean).join(", ");
        const w = Math.min(1, Math.abs(x.r));
        return `<li data-f="${esc(x.feature)}" class="${x.feature === cur ? "selected" : ""}"
            title="${esc(x.feature)}: rank ${x.rank} of ${rows.length} by r">
          <span class="mo-cp-rank">${k + 1}</span>
          <span class="label">${esc(x.feature)}${alias ? `<span class="muted mo-alias"> ${esc(alias)}</span>` : ""}</span>
          <span class="mo-cp-r ${x.r < 0 ? "neg" : "pos"}"><i style="--w:${w.toFixed(3)}"></i>${x.r.toFixed(2)}</span>
          ${lee ? `<span class="count">${fmt2(x.lee_l)}</span>` : ""}
          <span class="count">${Math.round(x.det_a * 100)}·${Math.round(x.det_b * 100)}</span>
        </li>`;
      }).join("");
      const rs = rows.map(x => x.r);
      const span = Math.max(0.2, Math.ceil(Math.max(0, ...rs.map(Math.abs)) * 10) / 10);
      const hist = rs.length ? MO_MATH.histogram(rs, -span, span, 40) : r.hist;
      const sm = s.smooth ? "smoothed (7-spot means)" : (lee ? "unsmoothed" : "unsmoothed (no spatial coordinates)");
      return `
        <p class="mo-res-line">${fmtN(s.n_tested)} genes detected in ≥${Math.round(s.min_frac * 100)}% of spots in both · ${sm} · median r ${fmtSig(s.median_r)}${s.n_excluded_mt ? ` · ${s.n_excluded_mt} mt- genes left out` : ""}</p>
        ${this._histSVG(hist, s.median_r, curRow ? curRow.r : null)}
        <div class="pv-seg mo-seg mo-dir" role="radiogroup" aria-label="Ranking direction">
          <button type="button" class="pv-seg-btn${dir === "top" ? " active" : ""}" data-dir="top" role="radio" aria-checked="${dir === "top"}">Top coupled</button>
          <button type="button" class="pv-seg-btn${dir === "anti" ? " active" : ""}" data-dir="anti" role="radio" aria-checked="${dir === "anti"}">Top anti-coupled</button>
        </div>
        <div class="mo-cp-head${lee ? "" : " mo-nolee"}" aria-hidden="true"><span>#</span><span>Gene</span><span>r</span>${lee ? "<span>L</span>" : ""}<span title="% of spots detected in A · in B">Det %</span></div>
        <ul class="legend mo-cp-list${lee ? "" : " mo-nolee"}">${lis}</ul>`;
    },

    _histSVG(hist, median, mark) {
      const W = 300, H = 70, B = 14;
      const counts = hist.counts, edges = hist.edges;
      const max = Math.max(1, ...counts);
      const xOf = (v) => ((v - edges[0]) / (edges[edges.length - 1] - edges[0])) * W;
      const bars = counts.map((c, k) => {
        const x = xOf(edges[k]), w = Math.max(0.5, xOf(edges[k + 1]) - x - 0.6);
        const h = c > 0 ? Math.max(1, (c / max) * (H - B - 4)) : 0;
        const mid = (edges[k] + edges[k + 1]) / 2;
        return `<rect class="mo-hist-bar ${mid < 0 ? "neg" : "pos"}" x="${x.toFixed(1)}" y="${(H - B - h).toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}"><title>${edges[k].toFixed(2)} to ${edges[k + 1].toFixed(2)}: ${c}</title></rect>`;
      }).join("");
      const lo = edges[0], hi = edges[edges.length - 1];
      const tick = (v, t) => `<text class="mo-axis" x="${xOf(v).toFixed(1)}" y="${H - 2}" text-anchor="${v <= lo ? "start" : v >= hi ? "end" : "middle"}">${t}</text>`;
      const med = Number.isFinite(median) ? `<line class="mo-hist-med" x1="${xOf(median).toFixed(1)}" x2="${xOf(median).toFixed(1)}" y1="2" y2="${H - B}"><title>median ${median}</title></line>` : "";
      const cur = Number.isFinite(mark) ? `<line class="mo-hist-cur" x1="${xOf(mark).toFixed(1)}" x2="${xOf(mark).toFixed(1)}" y1="0" y2="${H - B}"><title>${esc(this._feature.name)}: r ${mark}</title></line>` : "";
      return `<svg class="mo-hist" viewBox="0 0 ${W} ${H}" role="img" aria-label="Histogram of r">
        <line class="mo-hist-zero" x1="${xOf(0)}" x2="${xOf(0)}" y1="0" y2="${H - B}"></line>
        ${bars}${med}${cur}
        ${tick(lo, `−${Math.abs(lo).toFixed(1)}`)}${tick(0, "r = 0")}${tick(hi, `+${hi.toFixed(1)}`)}
      </svg>`;
    },

    _matrixHTML(names, M, cell) {
      const mods = this._mods;
      const head = names.map(n => {
        const m = mods.find(x => x.name === n);
        return `<th scope="col" title="${esc(n)}"><span class="mo-dot" style="--mo-c:${m ? m.color : "var(--border)"}"></span>${esc(n)}</th>`;
      }).join("");
      const body = names.map((n, i) => `<tr><th scope="row" title="${esc(n)}">${esc(n)}</th>${names.map((_, j) => cell(M[i] ? M[i][j] : null, i, j)).join("")}</tr>`).join("");
      return `<div class="mo-matrix-wrap"><table class="mo-matrix"><thead><tr><th></th>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
    },

    _statesHTML() {
      const S = this._states;
      if (!S) return "";
      if (S.missing) return `<p class="status err">${esc(S.missing)} does not measure ${esc(S.feature)}.</p>`;
      const light = this._light, lv = ["low", "mid", "high"];
      const total = S.counts.reduce((a, b) => a + b, 0) || 1;
      let grid = "";
      for (let row = 2; row >= 0; row--) {                // A high at the top
        grid += `<span class="mo-biv-lv">${lv[row]}</span>`;
        for (let col = 0; col < 3; col++) {
          const k = 3 * row + col, c = MO_MATH.bivariateColor(k, light), name = S.corner && S.corner[k];
          grid += `<div class="mo-biv-cell${name ? " named" : ""}" style="background:${rgbCss(c)};color:${inkFor(c)}"
              title="${esc(S.cellNames[k])}: ${fmtN(S.counts[k])} spots (${Math.round(100 * S.counts[k] / total)}%)">
            ${name ? `<b>${esc(name)}</b>` : ""}<span>${fmtN(S.counts[k])}</span></div>`;
        }
      }
      grid += `<span></span>${lv.map(l => `<span class="mo-biv-lv mo-biv-lvx">${l}</span>`).join("")}`;
      const A = this._mods[this._pair.a], B = this._mods[this._pair.b];
      let suggest = "";
      if (!S.corner && !S.sparse) {
        const act = this._mods.find(m => isActiveMark(m) && m.mark === "active") || this._mods.find(isActiveMark);
        const rep = this._mods.find(isRepressive);
        if (act && rep) suggest = `<button type="button" class="btn-mini mo-suggest" data-a="${act.index}" data-b="${rep.index}">Use ${esc(act.name)} vs ${esc(rep.name)}</button>`;
      }
      return `
        <p class="mo-res-line">${esc(S.feature)} · thirds of the ${S.smooth ? "smoothed" : "unsmoothed"} values in each modality</p>
        <div class="mo-biv" role="img" aria-label="Bivariate legend with spot counts">
          <span class="mo-biv-ya">${esc(A.name)} ↑</span>
          <div class="mo-biv-grid">${grid}</div>
          <span class="mo-biv-xa">${esc(B.name)} →</span>
        </div>
        ${S.caveat ? `<p class="mo-caveat">${esc(S.caveat)}</p>`
          : S.sparse ? `<p class="mo-caveat">${esc(S.sparse)}</p>`
          : suggest}
        <p class="mo-res-help muted">Thresholds: ${esc(A.name)} ${fmtSig(S.ta[0])} / ${fmtSig(S.ta[1])} · ${esc(B.name)} ${fmtSig(S.tb[0])} / ${fmtSig(S.tb[1])}.</p>`;
    },

    _leadlagHTML() {
      const L = this._leadlag;
      if (!L) return "";
      if (L.missing) return `<p class="status err">${esc(L.missing)} does not measure ${esc(L.feature)}.</p>`;
      return `
        <p class="mo-res-line">${esc(L.feature)} · z(${esc(L.b)}) − z(${esc(L.a)}) of the ${L.smooth ? "smoothed" : "unsmoothed"} values</p>
        ${colorbarHTML("icefire", `−${L.lim}`, `+${L.lim}`, "z-score difference", lutGradient(icefire))}
        <div class="mo-ll-ends"><span>◀ ${esc(L.a)} ahead</span><span>${esc(L.b)} ahead ▶</span></div>`;
    },

    // ---- dock controller (shared by both panels) -------------------------------
    _dock(key, el, dockHost, undockSel, dockSel, message, tabName, onMove) {
      if (typeof DOCKABLE_PANELS === "undefined") return null;
      const ctl = DOCKABLE_PANELS.create({
        key, panel: el, dockHost,
        undockButton: undockSel, dockButton: dockSel,
        hooks: {
          afterLocationChange: ({ floating }) => {
            if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
            if (onMove) onMove(floating);
          },
        },
      });
      ctl.enableDockGestures({
        dragSurface: () => el.querySelector(".mo-panel-header"),
        floatingHandle: ".mo-panel-header",
        nonDragSelector: ".mo-panel-actions",
        placeholder: {
          message, dropMessage: "Drop to dock",
          dockLabel: `Dock it back into ${tabName}`,
          ariaLabel: `Dock the panel back into the Multi-omics tab (${tabName})`,
        },
      });
      el.querySelector(undockSel).addEventListener("click", (e) => { e.stopPropagation(); ctl.undock(); });
      el.querySelector(dockSel).addEventListener("click", (e) => { e.stopPropagation(); ctl.dock(); });
      return ctl;
    },

    // ---- side-by-side panel ------------------------------------------------------
    // Side by side opens FLOATING (it needs the room) unless the user docked it
    // last time. Leaving the view hides the panel and its dock slot together,
    // so no "open as a floating panel" placeholder is left behind.
    _openSide() {
      if (!this._feature) return;
      const S = this._ensureSide();
      if (!S) return;
      const host = this._host && this._host.querySelector(".mo-side-host");
      if (host) host.hidden = false;
      S.el.hidden = false;
      S.el.style.display = "";
      if (S.ctl && !S.ctl.isFloating() && !S.docked) S.ctl.undock();
      else if (S.ctl && S.ctl.isFloating()) S.ctl.bringToFront();
      this._renderSideMeta();
      this._layoutMaps();
      if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
    },

    _hideSide() {
      const host = this._host && this._host.querySelector(".mo-side-host");
      if (host) host.hidden = true;
      const S = this._side;
      if (!S || !S.el) return;
      S.el.hidden = true;
      clearTimeout(this._dwell);
      S.hover = -1;
      this._clearOwnHighlight();
      if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
    },

    _ensureSide() {
      if (this._side && this._side.el && this._side.el.isConnected) return this._side;
      const host = this._host && this._host.querySelector(".mo-side-host");
      if (!host) return null;
      const el = document.createElement("div");
      el.id = "multiomics-panel";
      el.className = "mo-panel pv-panel-chrome";
      el.innerHTML = `
        <header class="mo-panel-header pv-panel-header">
          <h4 class="mo-panel-title pv-panel-title"><span class="mo-side-title">Side by side</span></h4>
          <span class="pv-panel-grip" aria-hidden="true"></span>
          <div class="pv-panel-actions mo-panel-actions">
            <button type="button" class="btn-mini pv-panel-dock-btn mo-side-undock" aria-label="Open side by side as a floating panel" title="Open as floating panel">⧉</button>
            <button type="button" class="btn-mini pv-panel-dock-btn mo-side-dock" aria-label="Dock side by side" title="Dock">⇤</button>
            <button type="button" class="btn-mini pv-panel-dock-btn mo-side-close" aria-label="Close side by side" title="Close">×</button>
          </div>
        </header>
        <div class="mo-panel-body pv-panel-body">
          <p class="mo-side-feature"><b class="mo-side-name"></b><span class="muted mo-side-sub"></span></p>
          <p class="mo-hover-line muted" aria-live="off">Hover a map to find the same spot everywhere; click it to paint that modality.</p>
          <div class="mo-maps"></div>
          <div class="mo-corr-head">
            <span class="pv-help-row"><span class="mo-label">Correlation of the maps</span>${help("Correlation of the maps",
              "Pearson r: correlation across spots of the values shown (smoothed when Smooth is on).\n"
              + "Lee's L: correlation of the neighbourhood-averaged maps; the diagonal is each map's own spatial smoothness.")}</span>
            <div class="pv-seg mo-seg mo-corr-kind" role="radiogroup" aria-label="Correlation statistic">
              <button type="button" class="pv-seg-btn" data-k="pearson" role="radio">Pearson r</button>
              ${this._spatial ? `<button type="button" class="pv-seg-btn" data-k="lee" role="radio">Lee's L</button>` : ""}
            </div>
          </div>
          <div class="mo-corr-host"></div>
          <p class="mo-corr-note muted"></p>
        </div>`;
      host.appendChild(el);
      const S = { el, ctl: null, corr: "pearson", hover: -1, layout: null, ro: null, docked: false, maps: [] };
      // Remember where the user put it (button or drag), so re-entering Side
      // by side keeps a docked panel docked; then re-lay out for the new width.
      S.ctl = this._dock("multiomics-side", el, () => this._host && this._host.querySelector(".mo-side-host"),
        ".mo-side-undock", ".mo-side-dock", "Side by side is open as a floating panel.", "View",
        (floating) => { S.docked = !floating; this._layoutMaps(); });
      el.querySelector(".mo-side-close").onclick = (e) => { e.stopPropagation(); this.setView("single"); };
      el.querySelectorAll(".mo-corr-kind .pv-seg-btn").forEach(b => {
        b.onclick = () => { this._side.corr = b.dataset.k; this._renderCorr(); };
      });
      if (typeof ResizeObserver === "function") {
        // Width only: a relayout changes the maps' HEIGHT, which must not
        // trigger another relayout.
        S.ro = new ResizeObserver(() => {
          const w = el.querySelector(".mo-maps").clientWidth;
          if (!w || (S.layout && Math.abs(S.layout.mapsW - w) < 1)) return;
          this._layoutMaps();
        });
        S.ro.observe(el.querySelector(".mo-maps"));
      }
      this._side = S;
      return S;
    },

    _renderSideMeta() {
      const S = this._side, F = this._feature;
      if (!S || !F) return;
      // The name goes in the body: the header's tracked caps truncate a gene
      // name next to the grip and three buttons at the default 380px width.
      S.el.querySelector(".mo-side-name").textContent = F.name;
      S.el.querySelector(".mo-side-sub").textContent =
        ` · ${F.mods.filter(m => m.present).length} of ${F.mods.length} modalities · each map scaled to its own p1–p99`;
      this._renderCorr();
    },

    _renderCorr() {
      const S = this._side, F = this._feature;
      if (!S || !F) return;
      if (!this._spatial) S.corr = "pearson";      // no Lee's L without coordinates
      S.el.querySelectorAll(".mo-corr-kind .pv-seg-btn").forEach(b => {
        const on = b.dataset.k === S.corr;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
      });
      const M = S.corr === "lee" ? F.lee : F.pearson;
      const names = this._mods.map(m => m.name);
      const cell = (v, i, j) => {
        if (!Number.isFinite(v)) return `<td class="mo-na" title="not measured">—</td>`;
        const a = Math.min(1, Math.abs(v));
        return `<td class="${v < 0 ? "neg" : "pos"}${i === j ? " mo-diag" : ""}" style="--v:${a.toFixed(3)}" title="${esc(names[i])} vs ${esc(names[j])}: ${v.toFixed(3)}">${v.toFixed(2)}</td>`;
      };
      S.el.querySelector(".mo-corr-host").innerHTML = this._matrixHTML(names, M, cell);
      // What each statistic is lives in the "?" beside the heading; the note
      // keeps what this matrix shows and how its colours read.
      S.el.querySelector(".mo-corr-note").textContent = S.corr === "lee"
        ? "Lee's L of the neighbourhood-averaged maps."
        : `Pearson r of the ${F.smooth ? "smoothed" : "unsmoothed"} values. Orange: rise together; blue: one rises as the other falls.`
          + (this._spatial ? "" : " No Lee's L: this import has no spatial coordinates.");
    },

    // One layout for every mini-map: same extent, same transform, so a spot is
    // at the same pixel in each and hover can be linked by index alone.
    _layoutMaps() {
      const S = this._side, F = this._feature;
      if (!S || !F || S.el.hidden || !VIEWER.fields) return;
      const wrap = S.el.querySelector(".mo-maps");
      if (!S.maps.length || S.maps.length !== this._mods.length) {
        wrap.innerHTML = this._mods.map(m => `
          <figure class="mo-map" data-m="${m.index}">
            <figcaption><span class="mo-dot" style="--mo-c:${m.color}"></span><b>${esc(m.name)}</b>
              <span class="muted mo-map-sub"></span></figcaption>
            <div class="mo-map-box"><canvas class="mo-map-cells"></canvas><canvas class="mo-map-over"></canvas></div>
            <div class="mo-map-scale muted"><span class="mo-map-lo"></span><span class="mo-map-grad"></span><span class="mo-map-hi"></span></div>
          </figure>`).join("");
        S.maps = [...wrap.querySelectorAll(".mo-map")];
        S.maps.forEach((fig, mi) => {
          const box = fig.querySelector(".mo-map-box");
          box.addEventListener("pointermove", (e) => this._mapHover(e, box));
          box.addEventListener("pointerleave", () => this._mapLeave());
          box.addEventListener("click", () => { this._pickModality(mi); this._claimPaint(); });
        });
      }
      // The canvas's own orientation: _xy() is rotated by rotation2D,
      // and _reframe re-lays the maps out when the angle changes.
      const ext = this._extent();
      const cssW = S.maps[0].querySelector(".mo-map-box").clientWidth || 150;
      const aspect = Math.max(0.5, Math.min(1.4, ext.h / ext.w));
      const cssH = Math.round(cssW * aspect);
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr), pad = 3 * dpr;
      const s = Math.min((W - 2 * pad) / ext.w, (H - 2 * pad) / ext.h);
      S.layout = { mapsW: wrap.clientWidth, cssW, cssH, dpr, W, H, s,
                   ox: (W - ext.w * s) / 2, oy: (H - ext.h * s) / 2,
                   sz: Math.max(1, Math.ceil(ext.spacing * s)) };   // ceil: no hairline gaps between grid spots
      for (const fig of S.maps) {
        for (const cv of fig.querySelectorAll("canvas")) {
          cv.width = W; cv.height = H;
          cv.style.width = `${cssW}px`; cv.style.height = `${cssH}px`;
        }
      }
      this._drawMaps();
    },

    _drawMaps() {
      const S = this._side, F = this._feature;
      if (!S || !F || !S.layout || S.el.hidden || !VIEWER.fields) return;
      const { W, H, s, ox, oy, sz } = S.layout;
      const P = this._xy(), ext = P.ext, x = P.x, y = P.y, n = x.length;
      const off = Math.floor(sz / 2);
      const neutral = this._light ? [196, 198, 208] : [62, 66, 82];
      S.maps.forEach((fig, mi) => {
        const fm = F.mods[mi], m = this._mods[mi];
        fig.classList.toggle("active", mi === this._active && !this._paintTool && (this._view === "side" || this._view === "single"));
        fig.classList.toggle("absent", !fm.present);
        const ch = chanOf(F, fm);
        fig.querySelector(".mo-map-sub").textContent = fm.present ? `${ch ? `${ch} · ` : ""}${fm.transform}` : "not measured";
        fig.querySelector(".mo-map-lo").textContent = fm.present ? fmtSig(fm.p1) : "";
        fig.querySelector(".mo-map-hi").textContent = fm.present ? fmtSig(fm.hi) : "";
        fig.querySelector(".mo-map-scale").title = fm.present ? rangeLabel(fm) : "";
        fig.querySelector(".mo-map-grad").style.background = fm.present ? GENE_CMAP.cssGradient() : "none";
        fig.title = `${m.name}: click to paint it on the canvas`;
        const cv = fig.querySelector(".mo-map-cells");
        const g = cv.getContext("2d");
        const img = g.createImageData(W, H), px = img.data;
        const v = fm.present ? fm.values : null, zeroAbsent = zeroMeansAbsent(fm);
        for (let i = 0; i < n; i++) {
          const xi = x[i], yi = y[i];
          if (!Number.isFinite(xi) || !Number.isFinite(yi)) continue;
          let c = neutral;
          if (v && !(zeroAbsent && v[i] === 0)) {
            const t = MO_MATH.norm01(v[i], fm.p1, fm.hi);
            if (Number.isFinite(t)) c = GENE_CMAP.color(t);
          }
          const cx = Math.round(ox + (xi - ext.x0) * s) - off, cy = Math.round(oy + (yi - ext.y0) * s) - off;
          for (let dy = 0; dy < sz; dy++) {
            const yy = cy + dy;
            if (yy < 0 || yy >= H) continue;
            let p = (yy * W + cx) * 4;
            for (let dx = 0; dx < sz; dx++, p += 4) {
              const xx = cx + dx;
              if (xx < 0 || xx >= W) continue;
              px[p] = c[0]; px[p + 1] = c[1]; px[p + 2] = c[2]; px[p + 3] = 255;
            }
          }
        }
        g.putImageData(img, 0, 0);
      });
      this._drawOverlays();
      this._mountSideAdd();
    },

    _drawOverlays() {
      const S = this._side;
      if (!S || !S.layout || S.el.hidden || !VIEWER.fields) return;
      const { W, H, s, ox, oy, sz, dpr } = S.layout;
      const P = this._xy(), ext = P.ext, x = P.x, y = P.y;
      const ring =getComputedStyle(document.body).getPropertyValue("--hl-ring").trim() || "#6FE0BD";
      const hl = this._hl;
      for (const fig of S.maps) {
        const g = fig.querySelector(".mo-map-over").getContext("2d");
        g.clearRect(0, 0, W, H);
        if (hl && hl.size && hl.size <= HIGHLIGHT_MIRROR_MAX && !(hl.size === 1 && hl.has(S.hover))) {
          g.strokeStyle = ring; g.lineWidth = Math.max(1, dpr);
          for (const i of hl) {
            const cx = ox + (x[i] - ext.x0) * s, cy = oy + (y[i] - ext.y0) * s;
            g.strokeRect(cx - sz / 2 - 0.5, cy - sz / 2 - 0.5, sz + 1, sz + 1);
          }
        }
        const i = S.hover;
        if (i >= 0 && Number.isFinite(x[i])) {
          const cx = ox + (x[i] - ext.x0) * s, cy = oy + (y[i] - ext.y0) * s;
          const r = Math.max(6 * dpr, sz * 2);
          g.lineWidth = 3 * dpr; g.strokeStyle = this._light ? "rgba(255,255,255,0.9)" : "rgba(0,0,0,0.75)";
          g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
          g.lineWidth = 1.5 * dpr; g.strokeStyle = ring;
          g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.stroke();
        }
      }
    },

    // Nearest spot under the pointer, via a uniform grid over the _xy()
    // positions (rebuilt when the rotation changes: _xy() drops it).
    _nearest(dxw, dyw) {
      const P = this._xy();
      if (!this._grid) {
        const ext = P.ext, x = P.x, y = P.y, n = x.length;
        let cell = ext.spacing * 2;
        let gw = Math.ceil(ext.w / cell) + 1, gh = Math.ceil(ext.h / cell) + 1;
        while (gw * gh > 4e6) { cell *= 2; gw = Math.ceil(ext.w / cell) + 1; gh = Math.ceil(ext.h / cell) + 1; }
        const bin = new Int32Array(n).fill(-1), start = new Int32Array(gw * gh + 1);
        for (let i = 0; i < n; i++) {
          if (!Number.isFinite(x[i]) || !Number.isFinite(y[i])) continue;
          bin[i] = Math.floor((y[i] - ext.y0) / cell) * gw + Math.floor((x[i] - ext.x0) / cell);
          start[bin[i] + 1]++;
        }
        for (let b = 0; b < gw * gh; b++) start[b + 1] += start[b];
        const fill = start.slice(0, gw * gh), items = new Int32Array(start[gw * gh]);
        for (let i = 0; i < n; i++) if (bin[i] >= 0) items[fill[bin[i]]++] = i;
        this._grid = { cell, gw, gh, start, items };
      }
      const G = this._grid, ext = P.ext, x = P.x, y = P.y;
      const gx =Math.floor((dxw - ext.x0) / G.cell), gy = Math.floor((dyw - ext.y0) / G.cell);
      let best = -1, bd = (ext.spacing * 1.5) ** 2;
      for (let yy = gy - 1; yy <= gy + 1; yy++) {
        if (yy < 0 || yy >= G.gh) continue;
        for (let xx = gx - 1; xx <= gx + 1; xx++) {
          if (xx < 0 || xx >= G.gw) continue;
          const b = yy * G.gw + xx;
          for (let k = G.start[b]; k < G.start[b + 1]; k++) {
            const i = G.items[k], d = (x[i] - dxw) ** 2 + (y[i] - dyw) ** 2;
            if (d < bd) { bd = d; best = i; }
          }
        }
      }
      return best;
    },

    _mapHover(e, box) {
      const S = this._side;
      if (!S || !S.layout) return;
      const r = box.getBoundingClientRect(), L = S.layout, ext = this._extent();
      const dx = ((e.clientX - r.left) * L.dpr - L.ox) / L.s + ext.x0;
      const dy = ((e.clientY - r.top) * L.dpr - L.oy) / L.s + ext.y0;
      const i = this._nearest(dx, dy);
      if (i === S.hover) return;
      S.hover = i;
      this._drawOverlays();
      this._renderHoverLine(i);
      clearTimeout(this._dwell);
      if (i < 0) { this._clearOwnHighlight(); return; }
      // Spotlight on the main canvas only once the pointer rests: setHighlight
      // ramps the rest of the tissue down over 0.4 s, and restarting that ramp
      // on every pointermove would make the whole canvas flicker.
      this._dwell = setTimeout(() => {
        if (!this._side || this._side.hover !== i) return;
        this._ownHighlight = i;
        VIEWER.setHighlight(new Set([i]), { dim: 0.55 });
      }, HOVER_DWELL_MS);
    },

    _mapLeave() {
      const S = this._side;
      if (!S) return;
      clearTimeout(this._dwell);
      S.hover = -1;
      this._drawOverlays();
      this._renderHoverLine(-1);
      this._clearOwnHighlight();
    },

    _renderHoverLine(i) {
      const S = this._side, F = this._feature;
      if (!S || !F) return;
      const el = S.el.querySelector(".mo-hover-line");
      if (i < 0) { el.textContent = "Hover a map to find the same spot everywhere; click it to paint that modality."; return; }
      el.innerHTML = `<b>Spot ${i}</b> · ` + F.mods.map((m, k) => (m.present
        ? `${esc(this._mods[k].name)} ${fmt2(m.values[i])}` : null)).filter(Boolean).join(" · ");
    },

    _clearOwnHighlight() {
      if (this._ownHighlight == null || typeof VIEWER === "undefined") return;
      const own = this._ownHighlight;
      this._ownHighlight = null;
      const h = VIEWER.highlight;
      if (h && h.size === 1 && h.has(own)) VIEWER.clearHighlight();
    },

    // Main-canvas hover -> ring on the mini-maps (from hoverText, which the
    // viewer calls for the painting tab). Cleared shortly after hover stops.
    _linkHover(i) {
      const S = this._side;
      if (!S || S.el.hidden || !S.layout) return;
      if (S.hover !== i) { S.hover = i; this._drawOverlays(); this._renderHoverLine(i); }
      clearTimeout(this._linkTimer);
      this._linkTimer = setTimeout(() => {
        if (this._side && this._side.hover === i && this._ownHighlight == null) {
          this._side.hover = -1; this._drawOverlays(); this._renderHoverLine(-1);
        }
      }, 800);
    },

    _onHighlight(h) {
      this._hl = (h && h.size && h.size <= HIGHLIGHT_MIRROR_MAX) ? h : null;
      this._drawOverlays();
    },

    // ---- lifecycle -----------------------------------------------------------------
    // A FLOATING panel is hidden on the way out of the Spatial Workspace, never
    // destroyed (PANEL_REGISTRY.deactivateScope); a docked one goes with the tab.
    hideForViewExit(which) {
      const P = which === "result" ? this._result : this._side;
      if (!P || !P.el || !(P.ctl && P.ctl.isFloating())) return false;
      P.el.style.display = "none";
      if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
      return true;
    },

    _destroyPanel(P) {
      if (!P) return;
      if (P.ro) P.ro.disconnect();
      if (P.ctl) P.ctl.destroy();
      if (P.el && P.el.parentNode) P.el.parentNode.removeChild(P.el);
    },

    resetForDatasetSwitch() {
      this._tok++; this._toolTok++;
      clearTimeout(this._dwell); clearTimeout(this._linkTimer);
      // Our one-cell spotlight indexes the OLD cells. Dropped directly: the
      // viewer is mid-open (no fields), so a clearHighlight() repaint is moot.
      if (this._ownHighlight != null && typeof VIEWER !== "undefined") {
        const h = VIEWER.highlight;
        if (h && h.size === 1 && h.has(this._ownHighlight)) VIEWER.highlight = null;
      }
      this._ownHighlight = null;
      this._destroyPanel(this._side); this._side = null;
      this._destroyPanel(this._result); this._result = null;
      if (this._splitSvg && this._splitSvg.parentNode) this._splitSvg.parentNode.removeChild(this._splitSvg);
      this._splitSvg = null;
      this._ds = null; this._ctx = null; this._host = null;
      this._info = null; this._mods = []; this._names = []; this._lc = []; this._mask = null;
      this._rank = null; this._index = null; this._alias = null; this._loadErr = null;
      this._feature = null; this._featCache = new Map(); this._pending = null;
      this._view = "single"; this._mode = "view"; this._active = 0; this._blend = [0, 1, 2];
      this._split = { a: 0, b: 1, pos: 50 }; this._pair = { a: 0, b: 1 };
      this._tool = null; this._paintTool = null;
      this._coupling = null; this._states = null; this._leadlag = null;
      this._toolBusy = false; this._toolErr = null;
      this._paintFn = null; this._label = "";
      this._grid = null; this._pres = null; this._frame = null; this._hl = null;
      this._nnzSrc = null; this._nnzMap = null; this._nnzLc = null;
      if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
    },
  };

  window.MULTIOMICS = MO;
  window.MO_MATH = MO_MATH;

  // ---- the tab --------------------------------------------------------------------
  // Registered from this file (loaded after tabs.js), so tabs.js stays
  // untouched; the strip is only built when a dataset opens, by which time
  // every register() call has run.
  if (typeof TABS !== "undefined") {
    TABS.register({
      id: PAINT_KEY, icon: "layers", label: "Multi-omics",
      priority: 41,             // after Obsm (40): the matrices it reads
      visible(meta) { return MO.isAvailable({ meta }); },
      build(panel, ctx) {
        const n = (ctx.meta.modalities || []).length;
        panel.innerHTML = `${panelHead("Multi-omics", `${n} modalities · ${fmtN(ctx.meta.n_cells)} spots`)}
          <div class="mo-block"></div>`;
        MO.mount(panel.querySelector(".mo-block"), ctx);
      },
      onActivate() { MO.onActivate(); },
      hover(i) { return MO.hoverText(i); },
      paintDescription() { return MO.paintDescription(); },
    });
  }

  // Inventory entries for the two floating panels: the minimize rail reads
  // their icon/title here and deactivateScope() hides them on view exit.
  if (typeof PANEL_REGISTRY !== "undefined" && PANEL_REGISTRY.registerDynamic) {
    const common = {
      scope: "viewer", category: "floating-panel", presence: "dynamic",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/multiomics.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
    };
    PANEL_REGISTRY.registerDynamic({
      ...common, key: "multiomicsSidePanel", title: "Side by side", icon: "grid_view",
      selector: "#multiomics-panel.pv-panel-floating",
      hide: () => MO.hideForViewExit("side"),
      availability: "Multi-omics tab, View = Side by side (datasets with two or more modalities)",
      notes: "One mini-map per modality for the current feature, linked hover (ring on every map, spotlight on the main canvas after a short dwell), plus the per-feature Pearson / Lee's L matrix. Docks into the tab's View section.",
    });
    PANEL_REGISTRY.registerDynamic({
      ...common, key: "multiomicsResultPanel", title: "Multi-omics result", icon: "layers",
      selector: "#multiomics-result-panel.pv-panel-floating",
      hide: () => MO.hideForViewExit("result"),
      availability: "Multi-omics tab, after running Coupling, States or Lead–lag",
      notes: "Starts docked in the Analysis sub-tab; undock to float it. Coupling comes from /api/multiomics/coupling; States and Lead–lag are computed client-side from the loaded feature.",
    });
  }
})();
