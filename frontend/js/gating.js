// PointillViz — Gating: flow cytometry on the tissue.
//
// Pick two channels (one from an obsm matrix, a gene, or a continuous obs
// column), draw a gate on their density plot, and every drag frame shows
// the true answer: which cells are in the gate (lit on the tissue, the rest
// dimmed), how many, which cell types they are called, how well the gate
// agrees with the annotation, and how the gated share varies across niches or
// sections. Nothing is tweened; every number is recomputed for the gate as it
// is right now, and says how many cells it rests on.
//
// WHERE THE WORK HAPPENS
//   * Counting: gatingMath.js, one pass over an interleaved Float32Array of
//     the two TRANSFORMED channels (branchless; see ARCHITECTURE.md).
//     Exact on every frame for a single section. On an atlas composition over
//     SAMPLE_OVER cells a drag frame counts a uniform shard-prefix sample and
//     says so; releasing the gate counts every cell.
//   * The density plot is baked ONCE per channel pair / transform / range /
//     size into an offscreen bitmap (log-scaled counts per 2-px bin). A drag
//     frame only re-blits it and draws the gate — the cellqc.js pattern.
//   * The tissue highlight never touches the colour buffer. The same `xy`
//     array rides to the GPU as one instanced vec2 attribute, uploaded once
//     per channel change, and the gate is a handful of uniforms read by a
//     LayerExtension on the cell layer (the PVTxCellMute pattern). A drag frame
//     re-issues the layer with new uniforms (VIEWER.refreshGateLayers):
//     no _buildColors, no attribute upload, the same cost at 3M cells as at 3k.
//     Cells outside the gate keep their hue at low alpha and lose most of their
//     saturation; the gated ones are left exactly as painted, so gating never
//     takes the colouring away from whichever tab owns it.
//
// ASYNC. Channel loads are token-guarded twice: per axis (a newer pick wins)
// and per dataset/composition (_token), so a slow gene fetch never lands on a
// dataset or a composition it was not asked for.

// ---- the tissue highlight: one LayerExtension on the cell layer -----------
// Up to GT_POLY_MAX polygon vertices, two per vec4 uniform: twelve named
// uniforms rather than an array, which is the one uniform shape deck.gl
// 9.0.36 / luma.gl pass through setUniforms without question.
const GT_POLY_MAX = 24;

function _gtGLSL() {
  const M = typeof GATING_MATH !== "undefined" ? GATING_MATH : null;
  // The sentinels as GLSL float literals — the exact values gatingMath.js
  // compares against, so a missing cell is outside every gate on both sides.
  const openLo = M ? M.OPEN_LO.toExponential(8) : "-1.0e29";
  let decl = "in vec2 pvGateXY;\n" +
    "uniform float pvGateMode;\n" +     // 0 no gate, 1 rectangle, 2 polygon
    "uniform vec4 pvGateRect;\n" +      // x0, x1, y0, y1 — half-open
    "uniform float pvGateDim;\n" +      // alpha multiplier outside the gate
    "uniform float pvGateGrey;\n" +     // 0..1 desaturation outside the gate
    "uniform float pvGateN;\n";
  for (let k = 0; k < GT_POLY_MAX / 2; k++) decl += `uniform vec4 pvGateP${k};\n`;
  let fill = "";
  for (let k = 0; k < GT_POLY_MAX / 2; k++) {
    fill += `  v[${2 * k}] = pvGateP${k}.xy; v[${2 * k + 1}] = pvGateP${k}.zw;\n`;
  }
  decl += `
bool pvGate_inside(vec2 p) {
  if (p.x < ${openLo} || p.y < ${openLo}) return false;
  if (pvGateMode < 1.5) {
    return p.x >= pvGateRect.x && p.x < pvGateRect.y && p.y >= pvGateRect.z && p.y < pvGateRect.w;
  }
  vec2 v[${GT_POLY_MAX}];
${fill}  int n = int(pvGateN + 0.5);
  bool inside = false;
  for (int i = 0; i < ${GT_POLY_MAX}; i++) {
    if (i >= n) break;
    vec2 a = v[i];
    vec2 b = v[i == 0 ? n - 1 : i - 1];
    if (((a.y > p.y) != (b.y > p.y)) && (p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x)) inside = !inside;
  }
  return inside;
}
`;
  // vs: the membership test runs once per vertex, in the same float32 the
  // counts compare in. The fill and the stroke colour both pass through here.
  const color = `
  if (pvGateMode > 0.5 && !pvGate_inside(pvGateXY)) {
    float pvGateL = dot(color.rgb, vec3(0.2126, 0.7152, 0.0722));
    color.rgb = mix(color.rgb, vec3(pvGateL), pvGateGrey);
    color.a *= pvGateDim;
  }
`;
  return { "vs:#decl": decl, "vs:DECKGL_FILTER_COLOR": color };
}

let _gtExtInstance = null, _gtExtBase = null;
function _gtExtension(d) {
  if (!d || typeof d.LayerExtension !== "function") return null;
  if (_gtExtInstance && _gtExtBase === d.LayerExtension) return _gtExtInstance;
  const inject = _gtGLSL();
  const MISSING = typeof GATING_MATH !== "undefined" ? GATING_MATH.MISSING : -1e30;
  class PVGate extends d.LayerExtension {
    getShaders() { return { inject }; }
    // Runs only when the layer is CREATED (deck.gl 9.0.36) — which is why the
    // viewer suffixes the cell layer's id while a gate is live.
    initializeState() {
      const am = this.getAttributeManager();
      if (am) am.add({ pvGateXY: { size: 2, stepMode: "dynamic", accessor: "getGateXY",
                                   defaultValue: [MISSING, MISSING] } });
    }
    // deck 9.0.36: an extension's draw() runs first and the layer's draw() then
    // hands this same object to model.setUniforms() — see PVTxGlow.
    draw(params) {
      const u = params && params.uniforms;
      if (!u) return;
      const p = this.props;
      u.pvGateMode = p.pvGateMode;
      u.pvGateRect = p.pvGateRect;
      u.pvGateDim = p.pvGateDim;
      u.pvGateGrey = p.pvGateGrey;
      u.pvGateN = p.pvGateN;
      for (let k = 0; k < GT_POLY_MAX / 2; k++) u[`pvGateP${k}`] = p[`pvGateP${k}`];
    }
  }
  PVGate.extensionName = "PVGate";
  const defaults = {
    getGateXY: { type: "accessor", value: [MISSING, MISSING] },
    pvGateMode: 0, pvGateRect: [0, 0, 0, 0], pvGateDim: 0.14, pvGateGrey: 0.7, pvGateN: 0,
  };
  for (let k = 0; k < GT_POLY_MAX / 2; k++) defaults[`pvGateP${k}`] = [0, 0, 0, 0];
  PVGate.defaultProps = defaults;
  _gtExtBase = d.LayerExtension;
  _gtExtInstance = new PVGate();   // ONE instance: a new one per repaint would re-link the shader
  return _gtExtInstance;
}

// ---- small pure helpers -----------------------------------------------------
function _gtEsc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
// Compact raw values for ticks and thresholds: 3 significant figures.
function _gtFmt(v) {
  if (v === Infinity) return "∞";
  if (v === -Infinity) return "−∞";
  if (!Number.isFinite(v)) return "—";
  const a = Math.abs(v);
  const trim = (s) => s.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  const sign = v < 0 ? "−" : "";
  if (a >= 1e9) return sign + trim((a / 1e9).toPrecision(3)) + "G";
  if (a >= 1e6) return sign + trim((a / 1e6).toPrecision(3)) + "M";
  if (a >= 1e4) return sign + trim((a / 1e3).toPrecision(3)) + "k";
  if (a >= 100) return sign + Math.round(a).toLocaleString("en-US");
  if (a === 0) return "0";
  if (a >= 1) return sign + trim(a.toPrecision(3));
  return sign + trim(a.toPrecision(2));
}
// The inverse of _gtFmt for typed values: 1200, 1.2e3, 1.2k, 3M, −5.
// Empty or ∞ / inf mean an open side (±Infinity by `sign`); garbage is NaN.
function _gtParse(str, sign) {
  const s = String(str == null ? "" : str).trim().replace(/[−–]/g, "-").replace(/,/g, "");
  if (s === "" || /^[+-]?(∞|inf(inity)?)$/i.test(s)) return /^-/.test(s) || sign < 0 ? -Infinity : Infinity;
  const m = /^([+-]?\d*\.?\d+(?:e[+-]?\d+)?)\s*([kmg])?$/i.exec(s);
  if (!m) return NaN;
  return Number(m[1]) * ({ k: 1e3, m: 1e6, g: 1e9 }[String(m[2] || "").toLowerCase()] || 1);
}
function _gtPct(f) {
  if (!Number.isFinite(f)) return "—";
  const p = f * 100;
  if (p === 0) return "0%";
  if (p < 0.1) return "<0.1%";
  if (p < 10) return p.toFixed(1) + "%";
  return Math.round(p) + "%";
}
function _gtInt(n) { return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "—"; }
function _gtCss(name, fb) {
  if (typeof document === "undefined" || !document.body) return fb;
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fb;
}
function _gtRgb(css) {
  const s = String(css || "").trim();
  let m = /^#([0-9a-f]{3})$/i.exec(s);
  if (m) return m[1].split("").map(h => parseInt(h + h, 16));
  m = /^#([0-9a-f]{6})/i.exec(s);
  if (m) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16));
  m = /rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)/i.exec(s);
  if (m) return [+m[1], +m[2], +m[3]];
  return [128, 128, 128];
}
// Nice linear ticks (1 / 2 / 5 × 10^k).
function _gtNice(lo, hi, target) {
  const span = hi - lo;
  if (!(span > 0)) return [lo];
  const raw = span / Math.max(1, target), mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const r = raw / mag, step = (r >= 5 ? 5 : r >= 2 ? 2 : 1) * mag;
  const out = [];
  for (let t = Math.ceil(lo / step) * step; t <= hi + step * 1e-9; t += step) out.push(Math.abs(t) < step * 1e-9 ? 0 : t);
  return out;
}

const GATING = {
  PANEL_ID: "gating-panel",
  DOCK_KEY: "gatingPanel",
  BUTTON_ID: "btn-gating",
  // Suffix on the cell layer's id while a gate is live (see _gtExtension).
  LAYER_SUFFIX: "~gate",
  // A statistic resting on fewer cells than this is drawn dimmed.
  N_SMALL: 30,
  // Atlas compositions above this count a shard-prefix sample of this size
  // while a gate is dragged (exact on release).
  SAMPLE_OVER: 1000000,
  SAMPLE_BUDGET: 400000,
  TOP_TYPES: 6,
  BIN_PX: 2,              // density bin, CSS px
  HIT_PX: 7,              // grab radius around a handle, CSS px
  SNAP_PX: 5,             // an edge this close to the plot border opens (±∞)
  DIM: 0.14,              // alpha multiplier for cells outside the gate
  GREY: 0.7,              // how much of their saturation they lose
  // Channels a DEFAULT pick skips (a nucleus stain, autofluorescence, empty
  // fluorophore slots). Only the default: every channel stays pickable.
  SKIP_DEFAULT: /^(nucleus|dapi|hoechst|af\d*|autofluo\w*|argofluor\d*|empty|blank|background|bg)$/i,
  // A matrix can hold 32,768 channels. Up to this many the axis offers a plain
  // <select>; above it (a very long <select> is slow to open and to pick from)
  // it offers what the Gene source does, a search box over a short list of
  // matches (CHAN_LIST_MAX of them, rebuilt as the person types).
  CHAN_SELECT_MAX: 2048,
  CHAN_LIST_MAX: 200,

  _el: null,
  _ctl: null,
  _initted: false,
  _open: false,
  _token: 0,              // dataset / composition generation
  _dsKey: null,
  _n: 0,
  _xy: null,              // interleaved transformed (x, y), MISSING where absent
  _attr: null,            // {value: _xy, size: 2} — a NEW object whenever _xy changes
  _attrV: 0,
  _ax: { x: null, y: null },
  _axTok: { x: 0, y: 0 },
  _pendingReset: { x: false, y: false },
  _memory: {},            // dataset name -> the user's choices, for this session
  _lab: null,             // {codes, n, missing, names, colors} — cell types
  _grpKey: null,
  _grp: null,             // {codes, n, missing, names, colors, label}
  _groupDescs: [],
  _tot: null,             // totals over every cell
  _samp: null,            // {ranges, frac, n} when an atlas drag frame samples
  _totS: null,            // totals over that sample
  _mode: "rect",
  _gate: { rect: null, quad: null, poly: null },   // RAW units, ±Infinity = open
  _polyDraft: null,       // [[tx, ty], …] transformed, while a polygon is being drawn
  _cg: null,              // compiled gate (transformed, float32)
  _res: null, _resTot: null, _resExact: true,
  _ref: null,             // pinned reference label, or null = auto
  _refKey: null,          // the label view (_view().key) it was pinned in
  _viewC: null,           // _view() for the current counts
  _grpOpen: false,        // the per-group breakdown is expanded
  _range: "robust",
  _tissue: true,
  _drag: null,
  _raf: 0,
  _wantExact: false,
  _plot: null,
  _base: null,
  _dens: null,
  _hover: null,           // pointer position (device px) while drawing a polygon
  _ro: null,
  _themeMo: null,
  _rows: null,
  _perf: { last: null, frames: [] },

  // =========================================================================
  // Availability
  // =========================================================================
  _sources(ctx) {
    const out = [];
    const meta = ctx && ctx.meta;
    if (!meta) return out;
    for (const m of (meta.obsm_matrices || [])) {
      const idx = ctx.obsmIndices && ctx.obsmIndices.get(m.name);
      if (idx && Array.isArray(idx.channels) && idx.channels.length) {
        // Listed under its display label ("Multi-dimensional"); the id keeps the key.
        const label = typeof obsmMatrixLabel === "function" ? obsmMatrixLabel(meta, m.name) : m.name;
        out.push({ id: `obsm:${m.name}`, src: "obsm", matrix: m.name, label, n: idx.channels.length });
      }
    }
    const gi = ctx.geneIndex;
    if (gi && Array.isArray(gi.genes) && gi.genes.length) {
      out.push({ id: "gene", src: "gene", label: "Gene", n: gi.genes.length });
    }
    const conts = (meta.extra_continuous || []).filter(c => ctx.fields && ctx.fields[c.name]);
    if (conts.length) out.push({ id: "obs", src: "obs", label: "Obs", n: conts.length });
    return out;
  },

  isAvailable(ctx) {
    const c = ctx || (typeof VIEWER !== "undefined" ? VIEWER._ctx() : null);
    if (!c || !c.meta || !c.fields || !(c.meta.n_cells > 0)) return false;
    let n = 0;
    for (const s of this._sources(c)) n += s.n;
    return n >= 2;
  },

  syncAvailability() {
    const ok = this.isAvailable();
    const btn = typeof document !== "undefined" ? document.getElementById(this.BUTTON_ID) : null;
    if (btn) btn.disabled = !ok;
    if (!ok && this._open) this.close();
    return ok;
  },

  // =========================================================================
  // Lifecycle
  // =========================================================================
  init() {
    if (this._initted || typeof document === "undefined") return;
    this._initted = true;
    const btn = document.getElementById(this.BUTTON_ID);
    if (btn) btn.addEventListener("click", () => this.toggle());
    // A theme switch changes no size, so the ResizeObserver never hears it —
    // but the plot has the old theme's colours baked into its bitmap.
    if (typeof MutationObserver !== "undefined" && document.body) {
      this._themeMo = new MutationObserver(() => {
        if (!this._open) return;
        this._bake();
        this._drawOverlay();
      });
      this._themeMo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
    this.syncAvailability();
  },

  toggle() { return this._open ? this.close() : this.open(); },

  openFromTools(ctx) { return this.open(ctx); },

  open(ctx) {
    const c = ctx || (typeof VIEWER !== "undefined" ? VIEWER._ctx() : null);
    if (!this.isAvailable(c)) return false;
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    const panel = this._ensurePanel();
    if (!panel) return false;
    this._open = true;
    panel.style.display = "";
    if (this._ctl) {
      if (this._ctl.isFloating()) this._ctl.bringToFront();
      else this._ctl.undock();
    }
    this._syncButton();
    this._prepare(c);
    this._layoutPlot();
    this._bake();
    this._drawOverlay();
    this._renderReadouts();
    this._syncBounds();
    // Reopened on the same dataset: the channels are still loaded, so the gate
    // goes straight back onto the tissue. A first open waits for its loads.
    if (this._ready()) this._syncViewer(true);
    return true;
  },

  // Hidden, never destroyed. The gate and the channel choices survive in
  // _memory, so reopening puts back exactly what was there.
  close() {
    const was = this._open;
    this._open = false;
    this._cancelDrag();
    if (this._el) this._el.style.display = "none";
    this._syncButton();
    // Drop the extension from the cell layer: without the panel there is no
    // gate on screen to explain the dimming.
    if (was && typeof VIEWER !== "undefined" && VIEWER.deck) VIEWER.repaint();
    return true;
  },

  hideForViewExit() { return this.close(); },

  // A new dataset: a new cell index space. Arrays go; the per-dataset memory
  // (keyed by name) stays for the session.
  resetForDatasetSwitch() {
    this._remember();
    this._open = false;
    this._cancelDrag();
    if (this._el) this._el.style.display = "none";
    this._syncButton();
    this._dropArrays();
    this._dsKey = null;
    this._token++;
  },

  // Atlas recomposition: the same dataset, a new cell index space. The panel
  // stays open and reloads its two channels for the new composition.
  onCompositionChanged() {
    this._remember();
    this._cancelDrag();
    this._dropArrays();
    this._dsKey = null;
    this._token++;
    if (!this._open) return;
    const c = typeof VIEWER !== "undefined" ? VIEWER._ctx() : null;
    if (!this.isAvailable(c)) { this.close(); return; }
    this._prepare(c);
    this._layoutPlot();
    this._bake();
    this._drawOverlay();
    this._renderReadouts();
  },

  _dropArrays() {
    this._xy = null; this._attr = null; this._attrV++;
    this._ax = { x: null, y: null };
    this._pendingReset = { x: false, y: false };
    this._axTok.x++; this._axTok.y++;
    this._tot = null; this._totS = null; this._samp = null;
    this._res = null; this._resTot = null; this._cg = null;
    this._dens = null; this._base = null;
    this._lab = null; this._grp = null;
    this._polyDraft = null;
  },

  _syncButton() {
    const btn = typeof document !== "undefined" ? document.getElementById(this.BUTTON_ID) : null;
    if (!btn) return;
    btn.classList.toggle("btn-primary", this._open);
    btn.setAttribute("aria-expanded", String(this._open));
  },

  // =========================================================================
  // Per-dataset state
  // =========================================================================
  _dsKeyOf(meta) {
    return `${meta.name}|${meta.atlas_version != null ? meta.atlas_version : ""}|${meta.n_cells}`;
  },

  _prepare(ctx) {
    const meta = ctx.meta;
    const key = this._dsKeyOf(meta);
    if (key === this._dsKey && this._xy) return;
    this._dropArrays();
    this._dsKey = key;
    this._token++;
    const n = meta.n_cells | 0;
    this._n = n;
    this._xy = new Float32Array(2 * n).fill(GATING_MATH.MISSING);
    this._newAttr();
    // The reference annotation: the cell-type column, with ITS OWN sentinel.
    const ct = ctx.fields.cell_type_idx;
    this._lab = (ct && (meta.cell_types || []).length) ? {
      codes: ct, n: meta.cell_types.length, missing: meta.cell_type_missing_idx ?? 255,
      names: meta.cell_types, colors: meta.cell_type_colors || {},
    } : null;
    this._groupDescs = this._groupDescriptors(ctx);
    const mem = this._memory[meta.name] || {};
    const def = this._defaults(ctx);
    this._mode = mem.mode || "rect";
    this._range = mem.range || "robust";
    this._tissue = mem.tissue !== false;
    this._gate = {
      rect: mem.gate && mem.gate.rect ? { ...mem.gate.rect } : null,
      quad: mem.gate && mem.gate.quad ? { ...mem.gate.quad } : null,
      poly: mem.gate && mem.gate.poly ? mem.gate.poly.map(p => p.slice()) : null,
    };
    this._ref = mem.ref != null ? mem.ref : null;
    this._refKey = mem.refKey || null;
    this._grpOpen = !!mem.grpOpen;
    const gk = mem.grpKey && this._groupDescs.some(d => d.key === mem.grpKey) ? mem.grpKey
      : this._defaultGroupKey();
    this._setGroup(gk, { quiet: true });
    this._fillControls(ctx);
    // Remembered choices first, the defaults for whatever was never chosen.
    this._loadAxis("x", mem.x || def.x, ctx);
    this._loadAxis("y", mem.y || def.y, ctx);
  },

  // "+" (EXPORT_ADD.plot): the gated counts per type as a table, the density
  // plot with its gate as the picture, the two channels, transform, shape and
  // gate as the settings. Open puts the whole choice back through the same
  // memory a reopen uses.
  _mountAdd() {
    if (typeof EXPORT_ADD === "undefined" || !this._el) return;
    const meta = () => (typeof VIEWER !== "undefined" ? VIEWER.meta : null);
    const inf = (k, x) => (x === Infinity ? "inf" : x === -Infinity ? "-inf" : x);
    const axisName = (a) => { const ax = this._ax[a]; return ax ? (ax.label || ax.spec.channel || ax.spec.gene || ax.spec.field || "?") : "?"; };
    EXPORT_ADD.plot(this._el, {
      id: "gating.density", tab: null, label: "this gate",
      key: () => {
        if (!this._ready() || !this._res || !this._resTot) return null;
        this._remember();
        const m = meta(); const mem = m ? this._memory[m.name] : null;
        return mem ? `gate:${m.name}:${JSON.stringify({ x: mem.x, y: mem.y, mode: mem.mode, gate: mem.gate, range: mem.range }, inf)}` : null;
      },
      title: () => `Gate · ${axisName("x")} × ${axisName("y")}`,
      data: () => {
        const v = this._view();
        const rows = [];
        if (v && v.res && v.tot && v.res.typeG && v.tot.typeAll) {
          for (let i = 0; i < v.names.length; i++) {
            const g = v.res.typeG[i], all = v.tot.typeAll[i];
            if (!all && !g) continue;
            rows.push([v.names[i], g, all, all ? g / all : null]);
          }
        }
        const gate = this._gate[this._mode];
        return { tables: [{ name: "gate_counts", columns: [v ? String(v.name).toLowerCase() : "type", "in_gate", "eligible", "fraction"], rows }],
                 objects: { gate: JSON.parse(JSON.stringify({ mode: this._mode, gate: gate == null ? null : gate,
                                    x: this._ax.x ? { ...this._ax.x.spec, transform: this._ax.x.kind, cofactor: this._ax.x.cof } : null,
                                    y: this._ax.y ? { ...this._ax.y.spec, transform: this._ax.y.kind, cofactor: this._ax.y.cof } : null,
                                    gated: this._res ? this._res.gated : null, eligible: this._resTot ? this._resTot.eligible : null }, inf)) } };
      },
      picture: () => this._q(".gt-canvas"),
      params: () => ({ x: axisName("x"), y: axisName("y"), x_transform: this._ax.x ? this._ax.x.kind : null, y_transform: this._ax.y ? this._ax.y.kind : null,
                       shape: this._mode, range: this._range, gated: this._res ? this._res.gated : null, eligible: this._resTot ? this._resTot.eligible : null }),
      state: () => { this._remember(); const m = meta(); return m && this._memory[m.name] ? JSON.parse(JSON.stringify(this._memory[m.name], inf)) : null; },
      leave: () => { if (typeof this.close === "function") this.close(); },
      restore: (st) => {
        const m = meta();
        if (!m || !st) throw new Error("this gate kept no settings");
        const back = JSON.parse(JSON.stringify(st), (k, x) => (x === "inf" ? Infinity : x === "-inf" ? -Infinity : x));
        this._memory[m.name] = back;
        this._dsKey = null;                      // so open() prepares from the memory again
        this.open(VIEWER._ctx());
      },
    });
    // The cells inside the gate, as a selection of their own.
    EXPORT_ADD.cellsButton(this._el, {
      id: "gating.cells", source: "gate", label: "the cells inside the gate",
      key: () => {
        if (!this._ready() || !this._cg || !this._res || !(this._res.gated > 0)) return null;
        this._remember(); const m = meta(); const mem = m ? this._memory[m.name] : null;
        return mem ? `region:gate:${m.name}:${this._res.gated}:${JSON.stringify({ x: mem.x && mem.x.spec, y: mem.y && mem.y.spec, mode: mem.mode, gate: mem.gate }, inf)}` : null;
      },
      cells: () => this._gatedCells(),
      extra: () => {
        this._remember(); const m = meta(); const mem = m ? this._memory[m.name] : null;
        return { label: `Gate ${axisName("x")} × ${axisName("y")}`, via: "Gate",
                 origin: mem ? JSON.parse(JSON.stringify(mem, inf)) : null };
      },
    });
  },

  // The cells inside the gate, exactly as the count takes them: both channels
  // present and inside the compiled gate (GATING_MATH.contains).
  _gatedCells() {
    const M = GATING_MATH, g = this._cg, xy = this._xy, n = this._n;
    if (!g || !xy) return new Uint32Array(0);
    const out = [];
    for (let i = 0; i < n; i++) if (M.contains(g, xy[2 * i], xy[2 * i + 1])) out.push(i);
    return Uint32Array.from(out);
  },

  // The choices worth keeping across a close/reopen or a recomposition.
  _remember() {
    const meta = typeof VIEWER !== "undefined" ? VIEWER.meta : null;
    if (!meta || !this._dsKey || !this._dsKey.startsWith(meta.name + "|")) return;
    const ax = (a) => a ? { spec: { ...a.spec }, kind: a.kind, cof: a.cof } : null;
    this._memory[meta.name] = {
      x: ax(this._ax.x) || (this._memory[meta.name] || {}).x,
      y: ax(this._ax.y) || (this._memory[meta.name] || {}).y,
      mode: this._mode, range: this._range, tissue: this._tissue,
      gate: {
        rect: this._gate.rect ? { ...this._gate.rect } : null,
        quad: this._gate.quad ? { ...this._gate.quad } : null,
        poly: this._gate.poly ? this._gate.poly.map(p => p.slice()) : null,
      },
      ref: this._ref, refKey: this._refKey, grpKey: this._grpKey, grpOpen: this._grpOpen,
    };
  },

  // First visit: two distinct channels from the richest source. Genes first,
  // the two most widely detected; then an obsm panel (protein markers),
  // skipping nucleus and autofluorescence slots; then two continuous columns.
  _defaults(ctx) {
    const pick = (spec) => ({ spec, kind: null, cof: null });
    const gi = ctx.geneIndex;
    if (gi && gi.genes && gi.genes.length >= 2) {
      const nnz = gi.nnz || [];
      const order = gi.genes.map((g, i) => i).sort((a, b) => (nnz[b] || 0) - (nnz[a] || 0));
      return { x: pick({ src: "gene", gene: gi.genes[order[0]] }),
               y: pick({ src: "gene", gene: gi.genes[order[1]] }) };
    }
    for (const s of this._sources(ctx)) {
      if (s.src !== "obsm") continue;
      const idx = ctx.obsmIndices.get(s.matrix);
      const chans = idx.channels.map((c, i) => ({ c, i }))
        .filter(o => !this.SKIP_DEFAULT.test(o.c) && !(Array.isArray(idx.p99) && idx.p99[o.i] === 0));
      const use = chans.length >= 2 ? chans : idx.channels.map((c, i) => ({ c, i }));
      if (use.length >= 2) {
        return { x: pick({ src: "obsm", matrix: s.matrix, channel: use[0].c }),
                 y: pick({ src: "obsm", matrix: s.matrix, channel: use[1].c }) };
      }
    }
    const conts = (ctx.meta.extra_continuous || []).filter(c => ctx.fields[c.name]);
    if (conts.length >= 2) {
      return { x: pick({ src: "obs", field: conts[0].name }), y: pick({ src: "obs", field: conts[1].name }) };
    }
    // One of each is still two channels.
    const all = [];
    for (const s of this._sources(ctx)) {
      if (s.src === "obsm") ctx.obsmIndices.get(s.matrix).channels.forEach(c => all.push({ src: "obsm", matrix: s.matrix, channel: c }));
      if (s.src === "gene") gi.genes.slice(0, 2).forEach(g => all.push({ src: "gene", gene: g }));
      if (s.src === "obs") conts.forEach(c => all.push({ src: "obs", field: c.name }));
    }
    return { x: pick(all[0]), y: pick(all[1] || all[0]) };
  },

  _groupDescriptors(ctx) {
    const out = [];
    const all = (typeof getAlluvialDescriptors === "function")
      ? getAlluvialDescriptors(ctx.meta, ctx.fields)
      : ((typeof getCategoricalDescriptors === "function") ? getCategoricalDescriptors(ctx.meta, ctx.fields) : []);
    for (const d of all || []) {
      if (d.family === "cell_types") continue;           // that is the breakdown above
      if (!ctx.fields[d.field] || !(d.levels || []).length) continue;
      out.push({ key: d.key, field: d.field, levels: d.levels, colors: d.colors || {},
                 missing: d.missingValue ?? 255,
                 label: d.family === "section" ? "section" : (d.buttonLabel || d.fieldLabel || d.field) });
    }
    return out;
  },

  _defaultGroupKey() {
    const D = this._groupDescs;
    const sec = D.find(d => d.key === "section");
    if (sec && typeof ATLAS !== "undefined" && ATLAS.active) return sec.key;
    const niche = D.find(d => /medium/i.test(d.field) && d.key.startsWith("niches:"))
      || D.find(d => d.key.startsWith("niches:"));
    return (niche || D[0] || {}).key || null;
  },

  _setGroup(key, opts) {
    const d = this._groupDescs.find(x => x.key === key) || null;
    this._grpKey = d ? d.key : null;
    const f = d && typeof VIEWER !== "undefined" && VIEWER.fields ? VIEWER.fields[d.field] : null;
    this._grp = (d && f) ? { codes: f, n: d.levels.length, missing: d.missing,
                             names: d.levels, colors: d.colors, label: d.label } : null;
    this._rows = null;
    if (opts && opts.quiet) return;
    this._rebuildTotals();
    this._recount(true);
    this._renderReadouts();
  },

  // =========================================================================
  // Channels
  // =========================================================================
  _specKey(s) {
    if (!s) return "";
    return s.src === "obsm" ? `obsm:${s.matrix}:${s.channel}` : s.src === "gene" ? `gene:${s.gene}` : `obs:${s.field}`;
  },

  _specLabel(s, ctx) {
    if (!s) return "";
    if (s.src === "obsm") return s.channel;
    if (s.src === "gene") return s.gene;
    const c = ((ctx || VIEWER._ctx()).meta.extra_continuous || []).find(x => x.name === s.field);
    const raw = (c && (c.source_obs || c.name)) || s.field;
    return typeof humanizeObsLabel === "function" ? humanizeObsLabel(raw) : raw;
  },

  // Transform defaults. Genes stored as counts: log1p, the Genes tab's own
  // scale, and as stored once a gene transform has logged them (CP10K alone
  // still reads best in log). obsm intensities: asinh, the cytometry convention.
  // A continuous column: log1p when it is non-negative and heavy-tailed, else linear.
  _defaultKind(spec, raw) {
    if (spec.src === "gene") {
      const gi = typeof VIEWER !== "undefined" ? VIEWER.geneIndex : null;
      const tr = gi && gi.transform;
      if (tr && (tr.cp10k || tr.log1p)) return tr.log1p ? "linear" : "log1p";
      return (gi && gi.value_dtype && gi.value_dtype !== "u16") ? "linear" : "log1p";
    }
    if (spec.src === "obsm") return "asinh";
    const s = this._quickStats(raw);
    return (s && s.min >= 0 && s.p50 > 0 && s.p99 / s.p50 > 20) ? "log1p" : "linear";
  },

  // The cofactor where asinh turns from linear to logarithmic: the median of
  // the channel's positive values, to one significant figure. For a marker
  // whose negatives sit at zero that places the median positive cell at
  // asinh(1) ≈ 0.88 and a 100× brighter one at ≈ 5.3.
  _defaultCof(spec, raw) {
    if (spec.src === "gene") return 1;
    const s = this._quickStats(raw);
    const m = s && s.posMedian > 0 ? s.posMedian : 1;
    const e = Math.pow(10, Math.floor(Math.log10(m)));
    return Math.max(1e-6, Math.round(m / e) * e);
  },

  _quickStats(raw) {
    if (!raw) return null;
    if (raw.sparse) {
      const v = Float64Array.from(raw.sparse.values).sort();
      return { min: 0, p50: 0, p99: v.length ? v[Math.floor(v.length * 0.99)] : 0,
               posMedian: v.length ? v[v.length >> 1] : 0 };
    }
    const a = raw.dense, n = a.length, stride = Math.max(1, Math.ceil(n / 100000));
    const s = [], pos = [];
    let min = Infinity;
    for (let i = 0; i < n; i += stride) {
      const v = a[i];
      if (!Number.isFinite(v)) continue;
      s.push(v); if (v > 0) pos.push(v); if (v < min) min = v;
    }
    if (!s.length) return null;
    s.sort((p, q) => p - q); pos.sort((p, q) => p - q);
    return { min, p50: s[s.length >> 1], p99: s[Math.floor((s.length - 1) * 0.99)],
             posMedian: pos.length ? pos[pos.length >> 1] : 0 };
  },

  // opts.resetGate: the USER picked a new channel for this axis, so its side
  // of the gate goes back to the default (a threshold on CD3e means nothing
  // on CD8a). A load that restores a remembered choice keeps the gate.
  async _loadAxis(axis, choice, ctx, opts) {
    if (!choice || !choice.spec) return;
    const spec = { ...choice.spec };
    const tok = ++this._axTok[axis];
    const dsTok = this._token;
    const c = ctx || VIEWER._ctx();
    const st = { spec, label: this._specLabel(spec, c), kind: choice.kind || null, cof: choice.cof || null,
                 raw: null, range: null, status: "loading", msg: "" };
    this._ax[axis] = st;
    this._syncAxisControls(axis);
    this._status(`Loading ${st.label}…`);
    let raw = null;
    try {
      if (spec.src === "obsm") {
        const r = await VIEWER.fetchObsmChannel(spec.matrix, spec.channel);
        if (r && r.vals && r.vals.length === this._n) raw = { dense: r.vals };
      } else if (spec.src === "gene") {
        const v = await VIEWER.fetchGene(spec.gene);
        if (v && v.indices) { raw = { sparse: v }; st.label = v.valueLabel || v.name || st.label; spec.gene = v.name || spec.gene; }
      } else if (spec.src === "obs") {
        const f = VIEWER.fields && VIEWER.fields[spec.field];
        if (f && f.length === this._n) raw = { dense: f };
      }
    } catch (e) {
      console.warn("[gating] channel load failed:", e);
    }
    // Superseded by a newer pick on this axis, or by a dataset / composition
    // change: land nowhere.
    if (tok !== this._axTok[axis] || dsTok !== this._token || this._ax[axis] !== st) return;
    if (!raw) {
      st.status = "error";
      st.msg = `Could not load ${st.label}`;
      this._syncAxisControls(axis);
      this._status(st.msg);
      return;
    }
    st.raw = raw;
    if (!st.kind) st.kind = this._defaultKind(spec, raw);
    if (!(st.cof > 0)) st.cof = this._defaultCof(spec, raw);
    this._applyAxis(axis);
    this._syncAxisControls(axis);
    // Queued, not applied here: with both axes changing in one go the first
    // to arrive finds the other still loading, and the reset needs its range.
    if (opts && opts.resetGate) this._pendingReset[axis] = true;
    this._afterData();
  },

  // (Re)write one half of xy from the axis' raw values and transform, and
  // recompute its display range.
  _applyAxis(axis) {
    const st = this._ax[axis];
    if (!st || !st.raw || !this._xy) return;
    const a = axis === "x" ? 0 : 1, n = this._n, M = GATING_MATH;
    if (st.raw.dense) M.fillAxisDense(this._xy, a, st.raw.dense, n, st.kind, st.cof);
    else {
      M.fillAxisSparse(this._xy, a, st.raw.sparse.indices, st.raw.sparse.values, n, st.kind, st.cof);
      // A gene some section did not measure (sections of different panels):
      // those cells have no value on this axis — MISSING, which never enters a
      // gate, a denominator or a percentage — rather than the zero the sparse
      // fill gives every cell it does not list.
      const nm = VIEWER.geneUnmeasuredTest(st.raw.sparse);
      if (nm) for (let i = 0; i < n; i++) if (nm(i)) this._xy[2 * i + a] = M.MISSING;
    }
    st.range = M.displayRange(this._xy, a, n, this._range);
    st.status = st.range ? "ready" : "empty";
    st.msg = st.range ? "" : `${st.label}: no values`;
    this._newAttr();
  },

  _newAttr() {
    // A NEW descriptor object is what tells deck.gl to upload the attribute
    // again; the same object on the next repaint uploads nothing.
    this._attr = this._xy ? { value: this._xy, size: 2 } : null;
    this._attrV++;
  },

  _ready() {
    return !!(this._xy && this._ax.x && this._ax.y
      && this._ax.x.status === "ready" && this._ax.y.status === "ready");
  },

  // Everything downstream of the data: totals, a default gate if there is
  // none, the density bitmap, the counts, the readouts, and one full repaint
  // so the new attribute reaches the GPU.
  _afterData() {
    if (!this._ready()) {
      this._bake(); this._drawOverlay(); this._renderReadouts();
      return;
    }
    this._status("");
    for (const a of ["x", "y"]) {
      if (!this._pendingReset[a]) continue;
      this._pendingReset[a] = false;
      this._resetGateAxis(a);
    }
    this._ensureGate();
    this._rebuildTotals();
    this._compile();
    this._bake();
    this._recount(true);
    this._drawOverlay();
    this._renderReadouts();
    this._syncBounds();
    this._syncViewer(true);
  },

  _rebuildTotals() {
    if (!this._ready()) { this._tot = this._totS = this._samp = null; return; }
    const M = GATING_MATH, n = this._n;
    this._tot = M.totals(this._xy, n, this._lab, this._grp);
    const atlas = typeof ATLAS !== "undefined" && ATLAS.active && Array.isArray(ATLAS.slices);
    if (atlas && n > this.SAMPLE_OVER) {
      this._samp = M.sampleRanges(ATLAS.slices, this.SAMPLE_BUDGET);
      this._totS = M.totals(this._xy, n, this._lab, this._grp, this._samp.ranges);
    } else {
      this._samp = null; this._totS = null;
    }
  },

  // =========================================================================
  // The gate — stored in RAW channel units so a transform or cofactor change
  // keeps it on the same biological thresholds; compiled to transformed
  // float32 bounds for counting and for the GPU.
  // =========================================================================
  _T(axis, v) {
    if (v === Infinity || v === -Infinity) return v;
    const st = this._ax[axis];
    return GATING_MATH.forward(st.kind, v, st.cof);
  },
  _R(axis, t) {
    if (t === Infinity || t === -Infinity) return t;
    const st = this._ax[axis];
    return GATING_MATH.inverse(st.kind, t, st.cof);
  },
  _mid(axis) {
    const r = this._ax[axis].range;
    return this._R(axis, r.lo + 0.55 * (r.hi - r.lo));
  },

  // A new gate starts on the double-positive corner: from 55% of each axis
  // up, open-ended, so off-scale bright cells are inside it.
  _ensureGate() {
    if (!this._ready()) return;
    const G = this._gate;
    if (this._mode === "rect" && !G.rect) G.rect = { x0: this._mid("x"), x1: Infinity, y0: this._mid("y"), y1: Infinity };
    if (this._mode === "quad" && !G.quad) G.quad = { x: this._mid("x"), y: this._mid("y"), sel: 0 };
  },

  // A new channel on one axis: that axis' side of every gate goes back to its
  // default; the other axis stays where the user put it.
  _resetGateAxis(axis) {
    const G = this._gate;
    if (!this._ax[axis] || !this._ax[axis].range) return;
    const mid = this._mid(axis);
    if (G.rect) {
      if (axis === "x") { G.rect.x0 = mid; G.rect.x1 = Infinity; }
      else { G.rect.y0 = mid; G.rect.y1 = Infinity; }
    }
    if (G.quad) G.quad[axis] = mid;
    G.poly = null;
  },

  _compile() {
    const M = GATING_MATH, G = this._gate;
    if (!this._ready()) { this._cg = null; return; }
    if (this._mode === "rect" && G.rect) {
      this._cg = M.compile({ mode: "rect",
        x0: this._T("x", G.rect.x0), x1: this._T("x", G.rect.x1),
        y0: this._T("y", G.rect.y0), y1: this._T("y", G.rect.y1) });
    } else if (this._mode === "quad" && G.quad) {
      this._cg = M.compile({ mode: "quad", x: this._T("x", G.quad.x), y: this._T("y", G.quad.y), sel: G.quad.sel });
    } else if (this._mode === "poly" && G.poly && G.poly.length >= 3) {
      this._cg = M.compile({ mode: "poly", pts: G.poly.map(([x, y]) => [this._T("x", x), this._T("y", y)]) });
    } else {
      this._cg = null;
    }
  },

  // =========================================================================
  // Counting
  // =========================================================================
  _sampling(exact) { return !exact && !!this._samp && this._samp.frac < 1; },

  _recount(exact) {
    if (!this._ready()) { this._res = null; this._resTot = null; this._viewC = null; return; }
    const M = GATING_MATH, t0 = performance.now();
    const sample = this._sampling(exact);
    this._res = this._cg ? M.count(this._xy, this._n, this._cg, this._lab, this._grp,
                                    sample ? this._samp.ranges : null) : null;
    this._resTot = sample ? this._totS : this._tot;
    this._resExact = !sample;
    this._viewC = null;                      // the label view is rebuilt from these
    this._lastCountMs = performance.now() - t0;
    // The export buttons follow the gate once it settles (not on every drag frame).
    if (!sample && typeof EXPORT_ADD !== "undefined") {
      clearTimeout(this._syncTimer);
      this._syncTimer = setTimeout(() => EXPORT_ADD.sync(), 200);
    }
  },

  // ---- the label space of the breakdown and the verdict ---------------------
  // The cell-type column itself, or — while the Types tab paints the canvas
  // by a COARSER level of its hierarchy (hierarchy.js) — that level: the leaf
  // counts summed through the level's parents map (GATING_MATH.regroup), with
  // the level's own labels and colours. Nothing is stored per cell.
  _levelView() {
    if (!this._lab || typeof TABS === "undefined" || !Array.isArray(TABS.built)) return null;
    if (typeof VIEWER === "undefined" || VIEWER.paintTabId !== "types") return null;
    const tab = TABS.built.find(t => t.id === "types");
    const H = tab && tab.mod && tab.mod._hierarchy;
    if (!H || !H.model || H.model.n !== this._lab.n) return null;
    const inner = tab.mod._inner;
    const k = inner && typeof inner._colorBy === "function" ? inner._colorBy() : H.colorBy;
    if (!(Number.isInteger(k) && k >= 0 && k < H.model.depth)) return null;
    const lvl = H.model.levels[k];
    const name = typeof HIERARCHY !== "undefined" && HIERARCHY.levelName ? HIERARCHY.levelName(H.model, k) : `Level ${k + 1}`;
    return { key: `lvl${k}:${lvl.labels.length}`, name, names: lvl.labels, colors: lvl.colors || {}, parents: lvl.parents };
  },

  // The counts as the readouts show them, cached per count: {key, name,
  // names, colors, res, tot, auto}. Leaves unless _levelView() says otherwise.
  _view() {
    if (!this._res || !this._resTot || !this._lab) return null;
    if (this._viewC) return this._viewC;
    const V = this._levelView(), L = this._lab;
    let v;
    if (!V) {
      v = { key: "leaf", name: "Type", names: L.names, colors: L.colors, res: this._res, tot: this._resTot };
    } else {
      const g = GATING_MATH.regroup(this._res, this._resTot, V.parents, V.names.length);
      v = { key: V.key, name: V.name, names: V.names, colors: V.colors, res: g.res, tot: g.tot };
    }
    v.auto = GATING_MATH.autoReference(v.res, v.tot);
    return (this._viewC = v);
  },

  // The reference label in the CURRENT view: the pinned one while the view is
  // the one it was pinned in, else the automatic one. -1 when there is none.
  _refIndex() {
    const v = this._view();
    if (!v) return -1;
    return (this._ref != null && this._refKey === v.key && this._ref < v.names.length) ? this._ref : v.auto;
  },

  // One animation frame of a live gate. Exact unless a drag is in progress on
  // a sampled atlas composition.
  _schedule(exact) {
    if (exact) this._wantExact = true;
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => this._frame());
  },

  _frame() {
    this._raf = 0;
    if (!this._open) return;
    const exact = this._wantExact || !this._drag;
    this._wantExact = false;
    const t0 = performance.now();
    this._compile();
    this._recount(exact);
    const t1 = performance.now();
    this._drawOverlay();
    const t2 = performance.now();
    this._renderReadouts();
    this._syncBounds();
    const t3 = performance.now();
    this._syncViewer(false);
    const t4 = performance.now();
    const rec = { count: t1 - t0, plot: t2 - t1, readouts: t3 - t2, viewer: t4 - t3, total: t4 - t0,
                  exact: this._resExact, n: this._resExact ? this._n : (this._samp ? this._samp.n : this._n) };
    this._perf.last = rec;
    this._perf.frames.push(rec);
    if (this._perf.frames.length > 240) this._perf.frames.shift();
  },

  // full: a new attribute or a highlight switched on/off — rebuild the layers.
  // Otherwise (every drag frame): re-issue the gated layer with new uniforms.
  _syncViewer(full) {
    if (!this._open || typeof VIEWER === "undefined" || !VIEWER.deck) return;
    if (full) { this._repaintedAt = this._attrV; VIEWER.repaint(); return; }
    if (!this._tissue) return;                       // nothing of ours on the canvas
    if (typeof VIEWER.refreshGateLayers === "function" && VIEWER.refreshGateLayers()) return;
    // No gated layer on screen although one is wanted: the viewer rebuilt its
    // layers without us, or the current view has no cell layer that takes the
    // gate (Expression Landscape, boundaries.bin polygons). ONE repaint
    // settles which; a frame never repaints twice for the same data.
    if (this._repaintedAt === this._attrV) return;
    this._repaintedAt = this._attrV;
    VIEWER.repaint();
  },

  // =========================================================================
  // What the viewer asks for
  // =========================================================================
  // Props for the cell layer, or null (panel shut, no channels yet, highlight
  // switched off). See VIEWER._gateCellProps.
  cellLayerProps(ctx) {
    this._noticePaint();
    if (!this._open || !this._tissue || !this._ready() || !this._attr) return null;
    const ext = _gtExtension(ctx && ctx.d);
    if (!ext) return null;
    const xy = this._xy;
    return {
      suffix: this.LAYER_SUFFIX,
      attribute: this._attr,
      accessor: (cellIndex) => [xy[2 * cellIndex], xy[2 * cellIndex + 1]],
      version: this._attrV,
      extensions: [ext],
      props: this.uniformProps(),
    };
  },

  // The painted level can change under the panel (Types → Color by, or another
  // tab taking the paint). Every repaint asks cellLayerProps, so the check is
  // made there; the readouts are redrawn on the next frame, never inside the
  // viewer's own repaint.
  _noticePaint() {
    if (!this._open || !this._viewC) return;
    const V = this._levelView();
    if (this._viewC.key === (V ? V.key : "leaf")) return;
    this._viewC = null;
    if (!this._paintRaf) this._paintRaf = requestAnimationFrame(() => { this._paintRaf = 0; this._renderReadouts(); });
  },

  uniformProps() {
    const P = { pvGateMode: 0, pvGateRect: [0, 0, 0, 0], pvGateN: 0, pvGateDim: this.DIM, pvGateGrey: this.GREY };
    for (let k = 0; k < GT_POLY_MAX / 2; k++) P[`pvGateP${k}`] = [0, 0, 0, 0];
    const g = this._cg;
    if (!g) return P;
    if (g.kind === "poly") {
      P.pvGateMode = 2;
      P.pvGateN = g.n;
      for (let k = 0; k < GT_POLY_MAX / 2; k++) {
        const a = 2 * k, b = 2 * k + 1;
        P[`pvGateP${k}`] = [a < g.n ? g.pts[2 * a] : 0, a < g.n ? g.pts[2 * a + 1] : 0,
                            b < g.n ? g.pts[2 * b] : 0, b < g.n ? g.pts[2 * b + 1] : 0];
      }
    } else {
      P.pvGateMode = 1;
      P.pvGateRect = [g.x0, g.x1, g.y0, g.y1];
    }
    return P;
  },

  // One line for the viewer's hover tooltip.
  hoverLine(i) {
    if (!this._open || !this._ready() || !(i >= 0) || i >= this._n) return "";
    const x = this._xy[2 * i], y = this._xy[2 * i + 1], M = GATING_MATH;
    const v = (axis, t) => t < M.OPEN_LO ? "—" : _gtFmt(this._R(axis, t));
    const inG = this._cg ? M.contains(this._cg, x, y) : false;
    const where = !this._cg ? "" : (x < M.OPEN_LO || y < M.OPEN_LO) ? " · not gateable"
      : (inG ? " · <b>in gate</b>" : " · outside gate");
    return `<span class="muted">${_gtEsc(this._ax.x.label)}</span> ${v("x", x)} · ` +
           `<span class="muted">${_gtEsc(this._ax.y.label)}</span> ${v("y", y)}${where}`;
  },

  // =========================================================================
  // The panel
  // =========================================================================
  _ensurePanel() {
    if (this._el) return this._el;
    if (typeof DOCKABLE_PANELS === "undefined" || typeof document === "undefined") return null;
    const p = document.createElement("div");
    p.id = this.PANEL_ID;
    p.className = "gating-panel pv-panel-chrome";
    p.setAttribute("role", "region");
    p.setAttribute("aria-label", "Gating");
    // A real <header>, a DIRECT child: PANEL_INTERACTIONS drags by
    // `:scope > header`, and PANEL_RAIL adds its minimize button to
    // .pv-panel-actions.
    p.innerHTML = `
      <header class="gt-header pv-panel-header">
        <h4 class="gt-title pv-panel-title"><span class="material-symbols-outlined" aria-hidden="true">filter_alt</span>Gating</h4>
        <span class="gt-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="gt-header-actions pv-panel-actions">
          <button type="button" class="btn-mini gt-close" aria-label="Close gating" title="Close">&times;</button>
        </div>
      </header>
      <div class="gt-body pv-panel-body">
        <div class="gt-axes">
          ${["x", "y"].map(a => `
          <div class="gt-axis" data-axis="${a}">
            <span class="gt-axis-tag" aria-hidden="true">${a.toUpperCase()}</span>
            <select class="gt-src pv-flat-select" aria-label="${a.toUpperCase()} source"></select>
            <select class="gt-chan pv-flat-select" aria-label="${a.toUpperCase()} channel"></select>
            <input class="gt-gene input" list="gt-gene-list" autocomplete="off" spellcheck="false"
                   placeholder="Gene" aria-label="${a.toUpperCase()} gene" hidden>
            <select class="gt-tf pv-flat-select" aria-label="${a.toUpperCase()} transform">
              <option value="linear">linear</option>
              <option value="log1p">log1p</option>
              <option value="asinh">asinh</option>
            </select>
            <input class="gt-cof input" type="text" inputmode="decimal" spellcheck="false"
                   aria-label="${a.toUpperCase()} cofactor" title="asinh cofactor c: asinh(x/c)" hidden>
          </div>`).join("")}
          <datalist id="gt-gene-list"></datalist>
          <datalist id="gt-chan-list-x"></datalist>
          <datalist id="gt-chan-list-y"></datalist>
        </div>
        <div class="gt-modes">
          <div class="pv-seg gt-seg" role="radiogroup" aria-label="Gate shape">
            <button type="button" class="pv-seg-btn gt-mode" data-mode="rect" role="radio" aria-checked="true"
              title="Drag to draw; drag edges to resize">Rect</button>
            <button type="button" class="pv-seg-btn gt-mode" data-mode="quad" role="radio" aria-checked="false"
              title="Drag the cross; click a quadrant">Quad</button>
            <button type="button" class="pv-seg-btn gt-mode" data-mode="poly" role="radio" aria-checked="false"
              title="Click vertices; click the first to close">Poly</button>
          </div>
          <button type="button" class="btn-mini gt-range" aria-pressed="false"
            title="Axes span every value">Full</button>
          <button type="button" class="btn-mini gt-tissue active" aria-pressed="true"
            title="Light gated cells on the tissue">Tissue</button>
        </div>
        <div class="gt-plot-wrap">
          <canvas class="gt-canvas" role="img" aria-label="Gating density plot"></canvas>
          <p class="gt-plot-status" role="status" aria-live="polite" hidden></p>
        </div>
        <div class="gt-legend" aria-hidden="true">
          <span class="gt-legend-bar"></span><span class="gt-legend-txt"></span>
        </div>
        <div class="gt-bounds" aria-label="Gate bounds"></div>
        <p class="gt-verdict"></p>
        <div class="gt-types" role="table" aria-label="Gated cells by type">
          <div class="gt-thead" role="row">
            <span></span><span class="gt-th-name" role="columnheader">Type</span>
            <span role="columnheader" title="Tick: share of all cells">% gate</span>
            <span role="columnheader">Cells</span>
            <span role="columnheader" title="Enrichment vs all cells">×</span>
          </div>
          <div class="gt-type-list" role="rowgroup"></div>
        </div>
        <div class="gt-groups">
          <div class="gt-grp-head">
            <button type="button" class="gt-grp-toggle" aria-expanded="false" aria-controls="gt-grp-list">By</button>
            <select class="gt-grp pv-flat-select" aria-label="Group by"></select>
          </div>
          <div class="gt-grp-list" id="gt-grp-list" role="list" hidden></div>
        </div>
        <p class="gt-live" role="status" aria-live="polite"></p>
      </div>`;
    this._el = p;
    this._wire(p);
    this._ctl = DOCKABLE_PANELS.create({ key: this.DOCK_KEY, panel: p });
    // The right lane (VIEWER.RIGHT_LANE_PANELS) is re-evaluated by a
    // MutationObserver the viewer attaches at startup, to the panels that
    // exist then — this one does not. Watching our own style/class covers
    // every way the panel appears or goes: open, close, the minimize rail and
    // its restore, and the view-exit hide.
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver(() => {
        if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
      }).observe(p, { attributes: true, attributeFilter: ["style", "class"] });
    }
    return p;
  },

  _q(sel) { return this._el ? this._el.querySelector(sel) : null; },

  _status(msg) {
    const el = this._q(".gt-plot-status");
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  },

  // Fill every select from THIS dataset. Called on (re)prepare only.
  _fillControls(ctx) {
    if (!this._el) this._ensurePanel();
    const srcs = this._sources(ctx);
    for (const axis of ["x", "y"]) {
      const row = this._q(`.gt-axis[data-axis="${axis}"]`);
      const src = row.querySelector(".gt-src");
      src.innerHTML = srcs.map(s => `<option value="${_gtEsc(s.id)}">${_gtEsc(s.label)}</option>`).join("");
      // The channel list belongs to the previous dataset until refilled.
      const chan = row.querySelector(".gt-chan");
      chan.innerHTML = ""; delete chan.dataset.for;
    }
    const dl = this._q("#gt-gene-list");
    const gi = ctx.geneIndex;
    if (dl) {
      // Most-detected first, like every other gene list in the app.
      const genes = gi && gi.genes ? gi.genes.map((g, i) => ({ g, n: gi.nnz ? gi.nnz[i] : 0 }))
        .sort((a, b) => b.n - a.n) : [];
      dl.innerHTML = genes.map(o => `<option value="${_gtEsc(o.g)}"></option>`).join("");
    }
    const grp = this._q(".gt-grp"), gs = this._q(".gt-groups");
    if (grp) {
      grp.innerHTML = this._groupDescs.map(d => `<option value="${_gtEsc(d.key)}">${_gtEsc(d.label)}</option>`).join("");
      if (this._grpKey) grp.value = this._grpKey;
    }
    if (gs) gs.hidden = !this._groupDescs.length;
    this._syncGroupsOpen();
    const ts = this._q(".gt-types");
    if (ts) ts.hidden = !this._lab;
    this._syncModeControls();
  },

  // The per-group breakdown is one row — "▸ By [Niche Medium]" — until opened.
  _syncGroupsOpen() {
    const t = this._q(".gt-grp-toggle"), list = this._q(".gt-grp-list");
    if (t) t.setAttribute("aria-expanded", String(!!this._grpOpen));
    if (list) list.hidden = !this._grpOpen;
  },

  _syncAxisControls(axis) {
    const row = this._q(`.gt-axis[data-axis="${axis}"]`);
    const st = this._ax[axis];
    if (!row || !st) return;
    const ctx = VIEWER._ctx();
    const s = st.spec;
    const srcId = s.src === "obsm" ? `obsm:${s.matrix}` : s.src;
    const src = row.querySelector(".gt-src"), chan = row.querySelector(".gt-chan");
    const gene = row.querySelector(".gt-gene"), tf = row.querySelector(".gt-tf"), cof = row.querySelector(".gt-cof");
    src.value = srcId;
    const idx = s.src === "obsm" ? ctx.obsmIndices.get(s.matrix) : null;
    if (s.src === "gene" || (idx && idx.channels.length > this.CHAN_SELECT_MAX)) {
      chan.hidden = true; gene.hidden = false;
      const isGene = s.src === "gene", word = isGene ? "gene" : "channel";
      gene.setAttribute("list", isGene ? "gt-gene-list" : `gt-chan-list-${axis}`);
      gene.placeholder = isGene ? "Gene" : "Channel";
      gene.setAttribute("aria-label", `${axis.toUpperCase()} ${word}`);
      if (document.activeElement !== gene) gene.value = (isGene ? s.gene : s.channel) || "";
      if (!isGene) this._fillChanList(axis, idx, document.activeElement === gene ? gene.value : "");
    } else {
      chan.hidden = false; gene.hidden = true;
      if (s.src === "obsm") {
        const want = (idx ? idx.channels : []).map(c => `<option value="${_gtEsc(c)}">${_gtEsc(c)}</option>`).join("");
        if (chan.dataset.for !== srcId || chan.innerHTML.length !== want.length) { chan.innerHTML = want; chan.dataset.for = srcId; }
        chan.value = s.channel;
      } else {
        const conts = (ctx.meta.extra_continuous || []).filter(c => ctx.fields[c.name]);
        const want = conts.map(c => `<option value="${_gtEsc(c.name)}">${_gtEsc(this._specLabel({ src: "obs", field: c.name }, ctx))}</option>`).join("");
        if (chan.dataset.for !== srcId) { chan.innerHTML = want; chan.dataset.for = srcId; }
        chan.value = s.field;
      }
    }
    // Both columns are narrow and a label can be long ("Multi-dimensional (key)"):
    // the whole name stays a hover away.
    src.title = src.selectedOptions[0] ? src.selectedOptions[0].textContent : "";
    chan.title = gene.title = s.src === "obsm" ? s.channel : "";
    if (st.kind) tf.value = st.kind;
    tf.disabled = st.status === "loading";
    cof.hidden = st.kind !== "asinh";
    if (document.activeElement !== cof && st.cof > 0) cof.value = _gtFmt(st.cof).replace("−", "-");
    row.classList.toggle("is-loading", st.status === "loading");
    row.classList.toggle("is-error", st.status === "error" || st.status === "empty");
    row.title = st.msg || "";
  },

  // The suggestions under a wide matrix's search box: the first matches, as the
  // Genes list shows the first 200. Typing narrows them; any channel can be had.
  _fillChanList(axis, idx, query) {
    const dl = this._q(`#gt-chan-list-${axis}`);
    if (!dl || !idx) return;
    const q = String(query || "").trim().toLowerCase(), out = [];
    for (const c of idx.channels) {
      if (q && !c.toLowerCase().includes(q)) continue;
      out.push(`<option value="${_gtEsc(c)}"></option>`);
      if (out.length >= this.CHAN_LIST_MAX) break;
    }
    dl.innerHTML = out.join("");
  },

  _syncModeControls() {
    if (!this._el) return;
    this._el.querySelectorAll(".gt-mode").forEach(b => {
      const on = b.dataset.mode === this._mode;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", String(on));
    });
    const r = this._q(".gt-range");
    if (r) { r.classList.toggle("active", this._range === "full"); r.setAttribute("aria-pressed", String(this._range === "full")); }
    const t = this._q(".gt-tissue");
    if (t) { t.classList.toggle("active", this._tissue); t.setAttribute("aria-pressed", String(this._tissue)); }
  },

  _wire(p) {
    p.querySelector(".gt-close").onclick = () => this.close();
    for (const axis of ["x", "y"]) {
      const row = p.querySelector(`.gt-axis[data-axis="${axis}"]`);
      const src = row.querySelector(".gt-src"), chan = row.querySelector(".gt-chan");
      const gene = row.querySelector(".gt-gene"), tf = row.querySelector(".gt-tf"), cof = row.querySelector(".gt-cof");
      src.onchange = () => {
        const ctx = VIEWER._ctx();
        const v = src.value;
        let spec = null;
        if (v.startsWith("obsm:")) {
          const matrix = v.slice(5), idx = ctx.obsmIndices.get(matrix);
          const cur = this._ax[axis === "x" ? "y" : "x"];
          const other = cur && cur.spec.src === "obsm" && cur.spec.matrix === matrix ? cur.spec.channel : null;
          const ch = idx.channels.find(c => c !== other && !this.SKIP_DEFAULT.test(c)) || idx.channels[0];
          spec = { src: "obsm", matrix, channel: ch };
        } else if (v === "gene") {
          // The most widely detected gene the other axis is not already on.
          const gi = ctx.geneIndex, o = this._ax[axis === "x" ? "y" : "x"];
          const other = o && o.spec.src === "gene" ? o.spec.gene : null;
          let best = -1;
          for (let i = 0; i < gi.genes.length; i++) {
            if (gi.genes[i] === other) continue;
            if (best < 0 || (gi.nnz[i] || 0) > (gi.nnz[best] || 0)) best = i;
          }
          spec = { src: "gene", gene: gi.genes[Math.max(0, best)] };
        } else {
          const conts = (ctx.meta.extra_continuous || []).filter(c => ctx.fields[c.name]);
          const o = this._ax[axis === "x" ? "y" : "x"];
          const other = o && o.spec.src === "obs" ? o.spec.field : null;
          spec = { src: "obs", field: (conts.find(c => c.name !== other) || conts[0]).name };
        }
        this._pickAxis(axis, spec);
      };
      chan.onchange = () => {
        const s = this._ax[axis] && this._ax[axis].spec;
        if (!s) return;
        this._pickAxis(axis, s.src === "obsm" ? { src: "obsm", matrix: s.matrix, channel: chan.value }
                                              : { src: "obs", field: chan.value });
      };
      // The box serves the Gene source and a matrix too wide for a <select>.
      const wideMatrix = () => {
        const sp = this._ax[axis] && this._ax[axis].spec;
        return sp && sp.src === "obsm" ? { matrix: sp.matrix, cur: sp.channel, idx: VIEWER._ctx().obsmIndices.get(sp.matrix) } : null;
      };
      const commitGene = () => {
        const name = gene.value.trim();
        const wide = wideMatrix();
        if (wide) {
          if (!name || !wide.idx) return;
          const lc = name.toLowerCase();
          const ch = wide.idx.channels.find(c => c === name) || wide.idx.channels.find(c => c.toLowerCase() === lc);
          if (!ch) { gene.setCustomValidity("Not a channel of this matrix"); gene.reportValidity(); return; }
          gene.setCustomValidity("");
          if (ch !== wide.cur) this._pickAxis(axis, { src: "obsm", matrix: wide.matrix, channel: ch });
          return;
        }
        const gi = VIEWER.geneIndex;
        if (!name || !gi) return;
        const hit = gi.genes.find(g => g === name) || gi.genes.find(g => g.toLowerCase() === name.toLowerCase());
        if (!hit) { gene.setCustomValidity("Not a gene in this panel"); gene.reportValidity(); return; }
        gene.setCustomValidity("");
        if (this._ax[axis] && this._ax[axis].spec.gene === hit) return;
        this._pickAxis(axis, { src: "gene", gene: hit });
      };
      gene.addEventListener("change", commitGene);
      gene.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commitGene(); } });
      gene.addEventListener("input", () => {
        gene.setCustomValidity("");
        const wide = wideMatrix();
        if (wide) this._fillChanList(axis, wide.idx, gene.value);
      });
      tf.onchange = () => {
        const st = this._ax[axis];
        if (!st || !st.raw) return;
        st.kind = tf.value;
        if (st.kind === "asinh" && !(st.cof > 0)) st.cof = this._defaultCof(st.spec, st.raw);
        this._reTransform(axis);
      };
      const commitCof = () => {
        const st = this._ax[axis];
        const v = _gtParse(cof.value);
        if (!st || !(v > 0) || !Number.isFinite(v)) { if (st) cof.value = _gtFmt(st.cof); return; }
        if (v === st.cof) return;
        st.cof = v;
        this._reTransform(axis);
      };
      cof.addEventListener("change", commitCof);
      cof.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); commitCof(); } });
    }
    p.querySelectorAll(".gt-mode").forEach(b => {
      b.onclick = () => this._setMode(b.dataset.mode);
    });
    p.querySelector(".gt-range").onclick = () => {
      this._range = this._range === "full" ? "robust" : "full";
      this._syncModeControls();
      for (const a of ["x", "y"]) {
        const st = this._ax[a];
        if (st && st.status === "ready") st.range = GATING_MATH.displayRange(this._xy, a === "x" ? 0 : 1, this._n, this._range);
      }
      this._bake(); this._drawOverlay(); this._remember();
    };
    p.querySelector(".gt-tissue").onclick = () => {
      this._tissue = !this._tissue;
      this._syncModeControls();
      this._remember();
      this._syncViewer(true);
    };
    p.querySelector(".gt-grp").onchange = (e) => { this._setGroup(e.target.value); this._remember(); };
    p.querySelector(".gt-grp-toggle").onclick = () => {
      this._grpOpen = !this._grpOpen;
      this._syncGroupsOpen();
      this._remember();
      this._renderGroups(this._res);
    };
    // Type rows: click (or Enter / Space) pins that type as the reference;
    // clicking the pinned one goes back to automatic.
    const list = p.querySelector(".gt-type-list");
    const pin = (e) => {
      const row = e.target.closest(".gt-trow");
      if (!row) return;
      if (e.type === "keydown" && e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      const t = Number(row.dataset.t), v = this._view();
      const pinnedHere = this._ref === t && v && this._refKey === v.key;
      this._ref = pinnedHere ? null : t;
      this._refKey = pinnedHere || !v ? null : v.key;
      this._remember();
      this._renderReadouts();
    };
    list.addEventListener("click", pin);
    list.addEventListener("keydown", pin);
    this._wireBounds(p);
    this._wirePlot(p);
  },

  _pickAxis(axis, spec) {
    const prev = this._ax[axis];
    if (prev && this._specKey(prev.spec) === this._specKey(spec) && prev.status !== "error") return;
    this._loadAxis(axis, { spec }, VIEWER._ctx(), { resetGate: true });
    this._remember();
  },

  // A transform or cofactor change: same raw values, same RAW gate, new axis.
  _reTransform(axis) {
    this._applyAxis(axis);
    this._syncAxisControls(axis);
    this._remember();
    this._afterData();
  },

  _setMode(mode) {
    if (!["rect", "quad", "poly"].includes(mode) || mode === this._mode) return;
    this._cancelDrag();
    this._mode = mode;
    this._polyDraft = null;
    this._ensureGate();
    this._syncModeControls();
    this._remember();
    this._compile();
    this._recount(true);
    this._drawOverlay();
    this._renderReadouts();
    this._syncBounds();
    this._syncViewer(false);
  },

  // =========================================================================
  // Numeric bounds — the keyboard path, and the exact values
  // =========================================================================
  _wireBounds(p) {
    const host = p.querySelector(".gt-bounds");
    const commit = (inp) => {
      const key = inp.dataset.k;
      const G = this._gate;
      // Empty is an open side: −∞ for a lower bound, ∞ for an upper one.
      const v = _gtParse(inp.value, key.endsWith("0") ? -1 : 1);
      if (Number.isNaN(v)) { this._syncBounds(true); return; }
      if (this._mode === "rect" && G.rect) {
        const next = { ...G.rect, [key]: v };
        if (!(next.x1 > next.x0) || !(next.y1 > next.y0)) { this._syncBounds(true); return; }
        G.rect = next;
      } else if (this._mode === "quad" && G.quad) {
        if (!Number.isFinite(v)) { this._syncBounds(true); return; }
        G.quad = { ...G.quad, [key]: v };
      } else return;
      this._remember();
      this._schedule(true);
    };
    host.addEventListener("keydown", (e) => {
      const inp = e.target.closest("input");
      if (!inp) return;
      if (e.key === "Enter") { e.preventDefault(); commit(inp); }
      else if (e.key === "Escape") { inp.blur(); this._syncBounds(true); }
    });
    host.addEventListener("change", (e) => { const inp = e.target.closest("input"); if (inp) commit(inp); });
    host.addEventListener("click", (e) => {
      if (!e.target.closest(".gt-poly-clear")) return;
      this._gate.poly = null; this._polyDraft = null;
      this._remember();
      this._schedule(true);
    });
  },

  // One row: X [lo]–[hi]  Y [lo]–[hi] (or the two cuts, or the polygon's
  // vertex count). Rebuilt only when the mode changes; otherwise refreshed in
  // place and never while one of the fields has focus.
  _syncBounds(force) {
    const host = this._q(".gt-bounds");
    if (!host) return;
    const ready = this._ready();
    const mode = ready ? this._mode : "none";
    if (host.dataset.mode !== mode) {
      host.dataset.mode = mode;
      const inp = (k, lbl) => `<input class="input gt-bnd" data-k="${k}" inputmode="decimal" spellcheck="false" aria-label="${lbl}">`;
      const tag = (a) => `<b class="gt-bnd-tag" aria-hidden="true">${a}</b>`;
      if (mode === "rect") {
        host.innerHTML = `<span class="gt-bnd-grp">${tag("X")}${inp("x0", "X min")}<i>–</i>${inp("x1", "X max")}</span>` +
          `<span class="gt-bnd-grp">${tag("Y")}${inp("y0", "Y min")}<i>–</i>${inp("y1", "Y max")}</span>`;
      } else if (mode === "quad") {
        host.innerHTML = `<span class="gt-bnd-grp">${tag("X")}${inp("x", "X cut")}</span>` +
          `<span class="gt-bnd-grp">${tag("Y")}${inp("y", "Y cut")}</span>`;
      } else if (mode === "poly") {
        host.innerHTML = `<span class="gt-poly-state"></span>` +
          `<button type="button" class="btn-mini gt-poly-clear">Clear</button>`;
      } else host.innerHTML = "";
    }
    if (!ready) return;
    const G = this._gate;
    host.querySelectorAll("input.gt-bnd").forEach(inp => {
      if (!force && document.activeElement === inp) return;
      const k = inp.dataset.k;
      const src = this._mode === "rect" ? G.rect : G.quad;
      if (!src) { inp.value = ""; return; }
      const v = src[k];
      inp.value = (v === Infinity || v === -Infinity) ? "" : _gtFmt(v);
      inp.placeholder = (k === "x0" || k === "y0") ? "−∞" : "∞";
    });
    const ps = host.querySelector(".gt-poly-state");
    if (ps) {
      const n = G.poly ? G.poly.length : 0, d = this._polyDraft ? this._polyDraft.length : 0;
      ps.textContent = d ? `Drawing · ${d} pts` : n ? `${n} pts` : "Click to add vertices";
    }
  },

  // =========================================================================
  // The density plot
  // =========================================================================
  _layoutPlot() {
    const cv = this._q(".gt-canvas"), wrap = this._q(".gt-plot-wrap");
    if (!cv || !wrap) return;
    const cssW = Math.max(240, Math.floor(wrap.clientWidth || 356));
    // Wide rather than square, and capped: the plot, the verdict and the top
    // types have to share the panel's default height without a scroll, down
    // to a 1280×800 window (ARCHITECTURE.md "Gating").
    const cssH = Math.round(Math.min(240, Math.max(180, cssW * 0.66)));
    const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    cv.style.width = `${cssW}px`; cv.style.height = `${cssH}px`;
    const W = Math.round(cssW * dpr), H = Math.round(cssH * dpr);
    if (cv.width !== W) cv.width = W;
    if (cv.height !== H) cv.height = H;
    const m = { l: 48, r: 8, t: 8, b: 34 };
    this._plot = { dpr, cssW, cssH, m, x0: m.l * dpr, y0: m.t * dpr,
                   w: (cssW - m.l - m.r) * dpr, h: (cssH - m.t - m.b) * dpr };
  },

  // Transformed value <-> device px on the plot.
  _px(t) { const p = this._plot, r = this._ax.x.range; return p.x0 + (t - r.lo) / (r.hi - r.lo) * p.w; },
  _py(t) { const p = this._plot, r = this._ax.y.range; return p.y0 + p.h - (t - r.lo) / (r.hi - r.lo) * p.h; },
  _tx(px) { const p = this._plot, r = this._ax.x.range; return r.lo + (px - p.x0) / p.w * (r.hi - r.lo); },
  _ty(py) { const p = this._plot, r = this._ax.y.range; return r.lo + (p.y0 + p.h - py) / p.h * (r.hi - r.lo); },

  // Read from the CSS tokens once per bake (a theme switch re-bakes), not on
  // every drag frame.
  _theme(fresh) {
    if (!fresh && this._themeCache) return this._themeCache;
    const light = typeof document !== "undefined" && document.body && document.body.classList.contains("theme-light");
    return (this._themeCache = {
      light,
      accent: _gtCss("--accent", light ? "#17715A" : "#6FE0BD"),
      text: _gtCss("--text-primary", light ? "#1a1c2e" : "#e4e6f0"),
      muted: _gtCss("--text-muted", light ? "#63657a" : "#8085a8"),
      rule: _gtCss("--border", light ? "#d0d2e0" : "#252840"),
      card: _gtCss("--bg-card", light ? "#ffffff" : "#1a1d2e"),
      mono: _gtCss("--font-mono", "monospace"),
    });
  },

  // Ticks in RAW units at their transformed positions: decades first, then
  // 5× and 2×, keeping whatever fits without crowding.
  _ticks(axis, minGapPx) {
    const st = this._ax[axis];
    const r = st.range, kind = st.kind, c = st.cof, p = this._plot;
    const span = axis === "x" ? p.w / p.dpr : p.h / p.dpr;
    const toPx = (t) => (t - r.lo) / (r.hi - r.lo) * span;
    if (kind === "linear") {
      const ts = _gtNice(r.lo, r.hi, Math.max(2, Math.floor(span / (minGapPx * 1.4))));
      return ts.map(t => ({ t, label: _gtFmt(t) }));
    }
    const rlo = this._R(axis, r.lo), rhi = this._R(axis, r.hi);
    const cands = [];
    const maxAbs = Math.max(Math.abs(rlo), Math.abs(rhi), 1e-12);
    const kHi = Math.ceil(Math.log10(maxAbs)) + 1, kLo = kHi - 12;
    cands.push({ v: 0, rank: 0 });
    for (let k = kLo; k <= kHi; k++) {
      const d = Math.pow(10, k);
      for (const [m, rank] of [[1, 1], [5, 2], [2, 3]]) {
        cands.push({ v: m * d, rank }); cands.push({ v: -m * d, rank });
      }
    }
    const inRange = cands.map(o => ({ ...o, t: GATING_MATH.forward(kind, o.v, c) }))
      .filter(o => Number.isFinite(o.t) && o.t >= r.lo - 1e-9 && o.t <= r.hi + 1e-9)
      .sort((a, b) => a.rank - b.rank || Math.abs(a.v) - Math.abs(b.v));
    const out = [];
    for (const o of inRange) {
      const px = toPx(o.t);
      if (out.every(q => Math.abs(toPx(q.t) - px) >= minGapPx)) out.push(o);
    }
    return out.sort((a, b) => a.t - b.t).map(o => ({ t: o.t, label: _gtFmt(o.v) }));
  },

  _rampFloor(th) { return th && th.light ? 0.12 : 0.3; },

  _tfLabel(st) {
    if (!st || st.kind === "linear") return "";
    return st.kind === "asinh" ? `asinh(x/${_gtFmt(st.cof)})` : st.kind;
  },
  _axisTitle(st) {
    const tf = this._tfLabel(st);
    return tf ? `${st.label} · ${tf}` : st.label;
  },

  // Everything that does not move while a gate is dragged, baked once.
  _bake() {
    const cv = this._q(".gt-canvas"), p = this._plot;
    if (!cv || !p) return;
    if (!this._base) this._base = document.createElement("canvas");
    const base = this._base;
    base.width = cv.width; base.height = cv.height;
    const g = base.getContext("2d");
    g.clearRect(0, 0, base.width, base.height);
    const th = this._theme(true), dpr = p.dpr;
    // The plot ground, so an empty bin reads as "no cells" and not as the panel.
    g.fillStyle = th.light ? "rgba(26,28,46,0.035)" : "rgba(228,230,240,0.035)";
    g.fillRect(p.x0, p.y0, p.w, p.h);
    this._dens = null;
    const legend = this._q(".gt-legend"), legendTxt = this._q(".gt-legend-txt");
    if (!this._ready()) {
      if (legend) legend.hidden = true;
      g.strokeStyle = th.rule; g.lineWidth = 1;
      g.strokeRect(p.x0 + 0.5, p.y0 + 0.5, p.w - 1, p.h - 1);
      return;
    }
    if (legend) legend.hidden = false;
    const X = this._ax.x.range, Y = this._ax.y.range;
    const bx = Math.max(8, Math.round(p.w / (this.BIN_PX * dpr)));
    const by = Math.max(8, Math.round(p.h / (this.BIN_PX * dpr)));
    // Every cell, never a sample: this runs once per channel pair / transform
    // / range / size, not per frame.
    const D = GATING_MATH.density(this._xy, this._n, { bx, by, xlo: X.lo, xhi: X.hi, ylo: Y.lo, yhi: Y.hi });
    this._dens = D;
    const img = new ImageData(bx, by), d = img.data;
    const lmax = Math.log1p(Math.max(1, D.max));
    // Where the ramp starts: a one-cell bin has to stay visible on the plot
    // ground — viridis' dark violet disappears on the dark theme, so there the
    // ramp starts further in. The legend below is sampled over the same span.
    const t0 = this._rampFloor(th);
    for (let iy = 0; iy < by; iy++) {
      const row = (by - 1 - iy) * bx;              // bin row 0 is the BOTTOM of the plot
      for (let ix = 0; ix < bx; ix++) {
        const c = D.counts[iy * bx + ix];
        if (!c) continue;
        const rgb = GENE_CMAP.color(t0 + (1 - t0) * Math.log1p(c) / lmax, "viridis");
        const o = (row + ix) * 4;
        d[o] = rgb[0]; d[o + 1] = rgb[1]; d[o + 2] = rgb[2]; d[o + 3] = 255;
      }
    }
    const tmp = document.createElement("canvas");
    tmp.width = bx; tmp.height = by;
    tmp.getContext("2d").putImageData(img, 0, 0);
    g.imageSmoothingEnabled = false;
    g.drawImage(tmp, p.x0, p.y0, p.w, p.h);
    // Grid, axes, ticks.
    g.font = `${10 * dpr}px ${th.mono}`;
    const xt = this._ticks("x", 46), yt = this._ticks("y", 22);
    g.strokeStyle = th.rule; g.globalAlpha = 0.55; g.lineWidth = 1;
    g.beginPath();
    for (const t of xt) { const X0 = Math.round(this._px(t.t)) + 0.5; g.moveTo(X0, p.y0); g.lineTo(X0, p.y0 + p.h); }
    for (const t of yt) { const Y0 = Math.round(this._py(t.t)) + 0.5; g.moveTo(p.x0, Y0); g.lineTo(p.x0 + p.w, Y0); }
    g.stroke();
    g.globalAlpha = 1;
    g.strokeStyle = th.muted;
    g.beginPath();
    g.moveTo(p.x0 + 0.5, p.y0); g.lineTo(p.x0 + 0.5, p.y0 + p.h + 0.5); g.lineTo(p.x0 + p.w, p.y0 + p.h + 0.5);
    g.stroke();
    g.fillStyle = th.muted;
    g.textAlign = "center"; g.textBaseline = "top";
    for (const t of xt) g.fillText(t.label, this._px(t.t), p.y0 + p.h + 4 * dpr);
    g.textAlign = "right"; g.textBaseline = "middle";
    for (const t of yt) g.fillText(t.label, p.x0 - 5 * dpr, this._py(t.t));
    // Axis titles: the channel and its transform.
    g.fillStyle = th.text;
    g.font = `${10.5 * dpr}px ${th.mono}`;
    g.textAlign = "center"; g.textBaseline = "bottom";
    g.fillText(this._axisTitle(this._ax.x), p.x0 + p.w / 2, base.height - 2 * dpr);
    g.save();
    g.translate(12 * dpr, p.y0 + p.h / 2); g.rotate(-Math.PI / 2);
    g.textBaseline = "middle";
    g.fillText(this._axisTitle(this._ax.y), 0, 0);
    g.restore();
    // "1–4,302 /bin"; the cells drawn on an edge because they lie beyond it
    // are named in the tooltip, not in the panel.
    if (legendTxt) legendTxt.textContent = `1–${_gtInt(D.max)} /bin`;
    if (legend) {
      const o = D.off, parts = [];
      if (o.left) parts.push(`${_gtFmt(o.left)} left`);
      if (o.right) parts.push(`${_gtFmt(o.right)} right`);
      if (o.bottom) parts.push(`${_gtFmt(o.bottom)} below`);
      if (o.top) parts.push(`${_gtFmt(o.top)} above`);
      legend.title = parts.length ? `Off-scale: ${parts.join(", ")}` : "";
    }
    // The legend ramp is sampled over the same t-range the bins use, so its
    // left end IS the colour of a one-cell bin.
    const bar = this._q(".gt-legend-bar");
    if (bar && typeof GENE_CMAP !== "undefined") {
      const stops = [];
      for (let k = 0; k <= 12; k++) {
        const c = GENE_CMAP.color(t0 + (1 - t0) * k / 12, "viridis");
        stops.push(`rgb(${c[0]},${c[1]},${c[2]}) ${(k / 12 * 100).toFixed(1)}%`);
      }
      bar.style.background = `linear-gradient(to right, ${stops.join(", ")})`;
    }
  },

  // Per frame: the baked plot, then the gate over it.
  _drawOverlay() {
    const cv = this._q(".gt-canvas"), p = this._plot;
    if (!cv || !p) return;
    const g = cv.getContext("2d");
    g.clearRect(0, 0, cv.width, cv.height);
    if (this._base) g.drawImage(this._base, 0, 0);
    if (!this._ready()) return;
    const th = this._theme(), dpr = p.dpr;
    const [ar, ag, ab] = _gtRgb(th.accent);
    const fillA = `rgba(${ar},${ag},${ab},0.12)`;
    g.save();
    g.beginPath(); g.rect(p.x0, p.y0, p.w, p.h); g.clip();
    g.lineWidth = Math.max(1, 1.5 * dpr);
    g.strokeStyle = th.accent;
    const L = p.x0, R = p.x0 + p.w, T = p.y0, B = p.y0 + p.h;
    const cx = (t) => t === Infinity ? R + 4 * dpr : t === -Infinity ? L - 4 * dpr : this._px(t);
    const cy = (t) => t === Infinity ? T - 4 * dpr : t === -Infinity ? B + 4 * dpr : this._py(t);
    const G = this._gate;
    // Every gate line is stroked twice: a wide halo in the panel's own ground,
    // then the accent — the density ramp passes through the accent's hue in
    // both themes, and a line the same colour as the bins under it vanishes.
    const lw = Math.max(1, 1.5 * dpr);
    const halo = (path) => {
      g.save();
      g.strokeStyle = th.card; g.globalAlpha = 0.85; g.lineWidth = lw + 2.5 * dpr;
      path(); g.stroke();
      g.restore();
      path(); g.stroke();
    };
    if (this._mode === "rect" && G.rect) {
      const x0 = cx(this._T("x", G.rect.x0)), x1 = cx(this._T("x", G.rect.x1));
      const y0 = cy(this._T("y", G.rect.y0)), y1 = cy(this._T("y", G.rect.y1));
      g.fillStyle = fillA;
      g.fillRect(x0, y1, x1 - x0, y0 - y1);
      halo(() => { g.beginPath(); g.rect(x0, y1, x1 - x0, y0 - y1); });
      // Handles on the closed sides and corners.
      const hs = 3.5 * dpr;
      g.fillStyle = th.accent;
      for (const [hx, hy] of this._rectHandles().map(h => [h.x, h.y])) {
        if (hx < L - 1 || hx > R + 1 || hy < T - 1 || hy > B + 1) continue;
        g.fillRect(hx - hs, hy - hs, 2 * hs, 2 * hs);
      }
    } else if (this._mode === "quad" && G.quad) {
      const qx = this._px(this._T("x", G.quad.x)), qy = this._py(this._T("y", G.quad.y));
      const sel = G.quad.sel | 0;
      const xs = sel === 0 || sel === 1 ? [qx, R] : [L, qx];
      const ys = sel === 0 || sel === 2 ? [T, qy] : [qy, B];
      g.fillStyle = fillA;
      g.fillRect(xs[0], ys[0], xs[1] - xs[0], ys[1] - ys[0]);
      halo(() => { g.beginPath(); g.moveTo(qx, T); g.lineTo(qx, B); g.moveTo(L, qy); g.lineTo(R, qy); });
      g.fillStyle = th.accent;
      g.beginPath(); g.arc(qx, qy, 4 * dpr, 0, Math.PI * 2); g.fill();
    } else if (this._mode === "poly") {
      const pts = this._polyDraft || (G.poly ? G.poly.map(([x, y]) => [this._T("x", x), this._T("y", y)]) : null);
      if (pts && pts.length) {
        const path = () => {
          g.beginPath();
          pts.forEach(([x, y], k) => { const X0 = this._px(x), Y0 = this._py(y); if (k) g.lineTo(X0, Y0); else g.moveTo(X0, Y0); });
          if (this._polyDraft && this._hover) g.lineTo(this._hover[0], this._hover[1]);
          if (!this._polyDraft) g.closePath();
        };
        if (!this._polyDraft) { path(); g.fillStyle = fillA; g.fill(); }
        halo(path);
        g.fillStyle = th.accent;
        const hs = 3.5 * dpr;
        pts.forEach(([x, y], k) => {
          const X0 = this._px(x), Y0 = this._py(y);
          if (this._polyDraft && k === 0) { g.beginPath(); g.arc(X0, Y0, 5 * dpr, 0, Math.PI * 2); g.stroke(); }
          g.fillRect(X0 - hs, Y0 - hs, 2 * hs, 2 * hs);
        });
      }
    }
    g.restore();
    this._drawGateLabels(g, th);
  },

  // Counts written ON the plot: every quadrant's share, or the gate's.
  _drawGateLabels(g, th) {
    const p = this._plot, dpr = p.dpr, res = this._res, tot = this._resTot;
    if (!res || !tot || !(tot.eligible > 0)) return;
    const chip = (text, x, y, alignR, alignB, strong) => {
      g.font = `${(strong ? 10.5 : 10) * dpr}px ${th.mono}`;
      const w = g.measureText(text).width, h = 13 * dpr, pad = 4 * dpr;
      const bx = alignR ? x - w - 2 * pad : x, by = alignB ? y - h - pad : y;
      g.globalAlpha = 0.86;
      g.fillStyle = th.card;
      g.fillRect(bx, by, w + 2 * pad, h + pad);
      g.globalAlpha = 1;
      g.fillStyle = strong ? th.accent : th.text;
      g.textAlign = "left"; g.textBaseline = "top";
      g.fillText(text, bx + pad, by + pad * 0.6);
    };
    const approx = this._resExact ? "" : "≈";
    const L = p.x0 + 3 * dpr, R = p.x0 + p.w - 3 * dpr, T = p.y0 + 3 * dpr, B = p.y0 + p.h - 3 * dpr;
    if (this._mode === "quad" && res.quad) {
      const q = res.quad, N = tot.eligible, sel = this._gate.quad.sel | 0;
      const short = (s) => s.length > 7 ? s.slice(0, 6) + "…" : s;
      const xl = short(this._ax.x.label), yl = short(this._ax.y.label);
      const sign = (c) => c === "+" ? "+" : "−";
      const lab = (k) => {
        const Q = GATING_MATH.QUADS[k];
        return `${xl}${sign(Q[0])} ${yl}${sign(Q[1])} ${approx}${_gtPct(q[k] / N)}`;
      };
      chip(lab(2), L, T, false, false, sel === 2);
      chip(lab(0), R, T, true, false, sel === 0);
      chip(lab(3), L, B, false, true, sel === 3);
      chip(lab(1), R, B, true, true, sel === 1);
      return;
    }
    chip(`${approx}${_gtPct(res.gated / tot.eligible)}`, R, T, true, false, true);
  },

  // Handle positions of the rectangle in device px: corners and edge
  // midpoints of its CLOSED sides.
  _rectHandles() {
    const G = this._gate.rect, p = this._plot;
    if (!G || !p) return [];
    const L = p.x0, R = p.x0 + p.w, T = p.y0, B = p.y0 + p.h;
    const tx0 = this._T("x", G.x0), tx1 = this._T("x", G.x1), ty0 = this._T("y", G.y0), ty1 = this._T("y", G.y1);
    const x0 = tx0 === -Infinity ? L : this._px(tx0), x1 = tx1 === Infinity ? R : this._px(tx1);
    const y0 = ty0 === -Infinity ? B : this._py(ty0), y1 = ty1 === Infinity ? T : this._py(ty1);
    const open = { x0: tx0 === -Infinity, x1: tx1 === Infinity, y0: ty0 === -Infinity, y1: ty1 === Infinity };
    const mx = (x0 + x1) / 2, my = (y0 + y1) / 2;
    const out = [];
    const add = (k, x, y) => out.push({ k, x, y });
    if (!open.x0 && !open.y1) add("x0y1", x0, y1);
    if (!open.x1 && !open.y1) add("x1y1", x1, y1);
    if (!open.x0 && !open.y0) add("x0y0", x0, y0);
    if (!open.x1 && !open.y0) add("x1y0", x1, y0);
    if (!open.x0) add("x0", x0, my);
    if (!open.x1) add("x1", x1, my);
    if (!open.y0) add("y0", mx, y0);
    if (!open.y1) add("y1", mx, y1);
    return out;
  },

  // =========================================================================
  // Pointer interaction on the plot
  // =========================================================================
  _wirePlot(p) {
    const cv = p.querySelector(".gt-canvas");
    const toDev = (e) => {
      const r = cv.getBoundingClientRect();
      return [(e.clientX - r.left) * (cv.width / r.width), (e.clientY - r.top) * (cv.height / r.height)];
    };
    cv.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || !this._ready() || !this._plot) return;
      const pt = toDev(e);
      const d = this._startDrag(pt, e);
      if (!d) return;
      e.preventDefault();
      this._drag = d;
      this._drag.pointerId = e.pointerId;
      cv.classList.add("is-dragging");
      try { cv.setPointerCapture(e.pointerId); } catch (_) {}
    });
    cv.addEventListener("pointermove", (e) => {
      if (!this._ready() || !this._plot) return;
      const pt = toDev(e);
      if (this._drag && this._drag.pointerId === e.pointerId) {
        this._moveDrag(pt, e);
        this._schedule(false);
        return;
      }
      if (this._mode === "poly" && this._polyDraft) {
        // The rubber band only: its own frame handle, so it can never swallow
        // a scheduled recount (_raf).
        this._hover = pt;
        if (!this._hoverRaf) this._hoverRaf = requestAnimationFrame(() => { this._hoverRaf = 0; this._drawOverlay(); });
      }
      cv.style.cursor = this._cursorAt(pt);
    });
    const end = (e, commit) => {
      if (!this._drag || this._drag.pointerId !== e.pointerId) return;
      const d = this._drag;
      this._drag = null;
      cv.classList.remove("is-dragging");
      try { cv.releasePointerCapture(e.pointerId); } catch (_) {}
      if (!commit) { this._restoreDrag(d); }
      else this._endDrag(d, toDev(e));
      this._remember();
      this._schedule(true);
      this._announce();
    };
    cv.addEventListener("pointerup", (e) => end(e, true));
    cv.addEventListener("pointercancel", (e) => end(e, false));
    cv.addEventListener("dblclick", (e) => {
      if (this._mode !== "poly" || !this._polyDraft) return;
      e.preventDefault();
      this._closePoly();
    });
    cv.tabIndex = 0;
    cv.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (this._drag) { const d = this._drag; this._drag = null; this._restoreDrag(d); this._schedule(true); }
      else if (this._polyDraft) { this._polyDraft = null; this._drawOverlay(); this._syncBounds(); }
    });
    if (typeof ResizeObserver !== "undefined") {
      let pending = 0;
      this._ro = new ResizeObserver(() => {
        if (pending) return;
        pending = requestAnimationFrame(() => {
          pending = 0;
          // Minimized to the rail (or shut) the wrap measures 0: nothing to fit.
          const wrap = p.querySelector(".gt-plot-wrap");
          if (!this._open || !wrap || !(wrap.clientWidth > 0)) return;
          const before = this._plot && this._plot.cssW;
          this._layoutPlot();
          if (this._plot && this._plot.cssW === before && this._base) return;
          this._bake(); this._drawOverlay();
        });
      });
      this._ro.observe(p.querySelector(".gt-plot-wrap"));
    }
  },

  _inPlot(pt, slack) {
    const p = this._plot, s = (slack || 0) * p.dpr;
    return pt[0] >= p.x0 - s && pt[0] <= p.x0 + p.w + s && pt[1] >= p.y0 - s && pt[1] <= p.y0 + p.h + s;
  },

  _cursorAt(pt) {
    const p = this._plot, tol = this.HIT_PX * p.dpr;
    if (this._mode === "rect") {
      const h = this._rectHandles().find(o => Math.abs(o.x - pt[0]) <= tol && Math.abs(o.y - pt[1]) <= tol);
      if (h) return h.k.length === 2 ? (h.k[0] === "x" ? "ew-resize" : "ns-resize")
        : (h.k === "x0y1" || h.k === "x1y0") ? "nwse-resize" : "nesw-resize";
      if (this._inRectPx(pt)) return "move";
      return this._inPlot(pt) ? "crosshair" : "";
    }
    if (this._mode === "quad" && this._gate.quad) {
      const qx = this._px(this._T("x", this._gate.quad.x)), qy = this._py(this._T("y", this._gate.quad.y));
      const nx = Math.abs(pt[0] - qx) <= tol, ny = Math.abs(pt[1] - qy) <= tol;
      if (nx && ny) return "move";
      if (nx) return "ew-resize";
      if (ny) return "ns-resize";
      return this._inPlot(pt) ? "pointer" : "";
    }
    if (this._mode === "poly") {
      if (this._polyVertexAt(pt) >= 0) return "move";
      return this._inPlot(pt) ? "crosshair" : "";
    }
    return "";
  },

  _inRectPx(pt) {
    const G = this._gate.rect;
    if (!G) return false;
    const tx = this._tx(pt[0]), ty = this._ty(pt[1]);
    return tx >= this._T("x", G.x0) && tx < this._T("x", G.x1) && ty >= this._T("y", G.y0) && ty < this._T("y", G.y1);
  },

  _polyVertexAt(pt) {
    const G = this._gate.poly;
    if (!G || this._polyDraft) return -1;
    const tol = this.HIT_PX * this._plot.dpr;
    for (let k = 0; k < G.length; k++) {
      const X0 = this._px(this._T("x", G[k][0])), Y0 = this._py(this._T("y", G[k][1]));
      if (Math.abs(X0 - pt[0]) <= tol && Math.abs(Y0 - pt[1]) <= tol) return k;
    }
    return -1;
  },

  // A value dragged onto (or past) the plot border opens that side.
  _snapLo(axis, px, isX) {
    const p = this._plot, s = this.SNAP_PX * p.dpr;
    if (isX ? px <= p.x0 + s : px >= p.y0 + p.h - s) return -Infinity;
    return this._R(axis, isX ? this._tx(px) : this._ty(px));
  },
  _snapHi(axis, px, isX) {
    const p = this._plot, s = this.SNAP_PX * p.dpr;
    if (isX ? px >= p.x0 + p.w - s : px <= p.y0 + s) return Infinity;
    return this._R(axis, isX ? this._tx(px) : this._ty(px));
  },
  _clampPx(pt) {
    const p = this._plot;
    return [Math.min(p.x0 + p.w, Math.max(p.x0, pt[0])), Math.min(p.y0 + p.h, Math.max(p.y0, pt[1]))];
  },

  _startDrag(pt) {
    const p = this._plot, tol = this.HIT_PX * p.dpr, G = this._gate;
    const snapshot = { rect: G.rect ? { ...G.rect } : null, quad: G.quad ? { ...G.quad } : null,
                       poly: G.poly ? G.poly.map(q => q.slice()) : null };
    if (this._mode === "rect") {
      const h = this._rectHandles().find(o => Math.abs(o.x - pt[0]) <= tol && Math.abs(o.y - pt[1]) <= tol);
      if (h) return { kind: "resize", which: h.k, snapshot, start: pt, moved: false };
      if (this._inRectPx(pt)) return { kind: "move", snapshot, start: pt, moved: false,
        t0: { x0: this._T("x", G.rect.x0), x1: this._T("x", G.rect.x1), y0: this._T("y", G.rect.y0), y1: this._T("y", G.rect.y1) } };
      if (!this._inPlot(pt)) return null;
      const c = this._clampPx(pt);
      return { kind: "new", snapshot, start: c, moved: false };
    }
    if (this._mode === "quad") {
      if (!G.quad) return null;
      const qx = this._px(this._T("x", G.quad.x)), qy = this._py(this._T("y", G.quad.y));
      const nx = Math.abs(pt[0] - qx) <= tol, ny = Math.abs(pt[1] - qy) <= tol;
      if (!this._inPlot(pt, this.HIT_PX)) return null;
      return { kind: nx && ny ? "qxy" : nx ? "qx" : ny ? "qy" : "qsel", snapshot, start: pt, moved: false };
    }
    if (this._mode === "poly") {
      if (!this._inPlot(pt)) return null;
      const c = this._clampPx(pt);
      if (this._polyDraft) return { kind: "polyadd", snapshot, start: c, moved: false };
      const k = this._polyVertexAt(pt);
      if (k >= 0) return { kind: "polyvertex", k, snapshot, start: pt, moved: false };
      if (this._cg && this._cg.kind === "poly" && GATING_MATH.contains(this._cg, this._tx(pt[0]), this._ty(pt[1]))) {
        return { kind: "polymove", snapshot, start: pt, moved: false,
                 t0: G.poly.map(([x, y]) => [this._T("x", x), this._T("y", y)]) };
      }
      return { kind: "polynew", snapshot, start: c, moved: false };
    }
    return null;
  },

  _moveDrag(pt) {
    const d = this._drag, G = this._gate, p = this._plot;
    if (!d.moved && Math.hypot(pt[0] - d.start[0], pt[1] - d.start[1]) >= 3 * p.dpr) d.moved = true;
    if (!d.moved) return;
    if (d.kind === "new") {
      const [ax, ay] = d.start, [bx, by] = [pt[0], pt[1]];
      const lx = Math.min(ax, bx), hx = Math.max(ax, bx), ly = Math.max(ay, by), hy = Math.min(ay, by);
      G.rect = { x0: this._snapLo("x", lx, true), x1: this._snapHi("x", hx, true),
                 y0: this._snapLo("y", ly, false), y1: this._snapHi("y", hy, false) };
    } else if (d.kind === "resize") {
      // Always from the rectangle as it was at pointer-down, so an edge
      // dragged across its opposite one swaps with it cleanly and swaps back.
      // Only finite values can cross, so the swap never moves an open side.
      const r = { ...d.snapshot.rect }, w = d.which;
      if (w.includes("x0")) r.x0 = this._snapLo("x", pt[0], true);
      if (w.includes("x1")) r.x1 = this._snapHi("x", pt[0], true);
      if (w.includes("y0")) r.y0 = this._snapLo("y", pt[1], false);
      if (w.includes("y1")) r.y1 = this._snapHi("y", pt[1], false);
      if (!(r.x1 > r.x0)) [r.x0, r.x1] = [r.x1, r.x0];
      if (!(r.y1 > r.y0)) [r.y0, r.y1] = [r.y1, r.y0];
      if (r.x1 > r.x0 && r.y1 > r.y0) G.rect = r;
    } else if (d.kind === "move") {
      const dx = this._tx(pt[0]) - this._tx(d.start[0]), dy = this._ty(pt[1]) - this._ty(d.start[1]);
      const t = d.t0, shift = (v, dv) => (v === Infinity || v === -Infinity) ? v : v + dv;
      G.rect = { x0: this._R("x", shift(t.x0, dx)), x1: this._R("x", shift(t.x1, dx)),
                 y0: this._R("y", shift(t.y0, dy)), y1: this._R("y", shift(t.y1, dy)) };
    } else if (d.kind === "qx" || d.kind === "qy" || d.kind === "qxy") {
      const c = this._clampPx(pt);
      const q = { ...G.quad };
      if (d.kind !== "qy") q.x = this._R("x", this._tx(c[0]));
      if (d.kind !== "qx") q.y = this._R("y", this._ty(c[1]));
      G.quad = q;
    } else if (d.kind === "qsel") {
      // A drag that did not start on a line moves the crossing — the quickest
      // way to put the cut somewhere new.
      const c = this._clampPx(pt);
      G.quad = { ...G.quad, x: this._R("x", this._tx(c[0])), y: this._R("y", this._ty(c[1])) };
    } else if (d.kind === "polyvertex") {
      const c = this._clampPx(pt);
      const poly = G.poly.map(q => q.slice());
      poly[d.k] = [this._R("x", this._tx(c[0])), this._R("y", this._ty(c[1]))];
      G.poly = poly;
    } else if (d.kind === "polymove") {
      const dx = this._tx(pt[0]) - this._tx(d.start[0]), dy = this._ty(pt[1]) - this._ty(d.start[1]);
      G.poly = d.t0.map(([x, y]) => [this._R("x", x + dx), this._R("y", y + dy)]);
    }
  },

  _endDrag(d, pt) {
    const G = this._gate;
    if (d.kind === "new" && !d.moved) {
      // A click outside the rectangle: nothing to draw, keep the old gate.
      G.rect = d.snapshot.rect;
    } else if (d.kind === "qsel" && !d.moved) {
      const tx = this._tx(pt[0]), ty = this._ty(pt[1]);
      const qx = this._T("x", G.quad.x), qy = this._T("y", G.quad.y);
      G.quad = { ...G.quad, sel: (tx < qx ? 2 : 0) + (ty < qy ? 1 : 0) };
    } else if (d.kind === "polynew") {
      // A new polygon replaces the old one from its first vertex on, so the
      // tissue never keeps showing a gate that is no longer on the plot.
      G.poly = null;
      this._polyDraft = [[this._tx(d.start[0]), this._ty(d.start[1])]];
      this._hover = pt;
    } else if (d.kind === "polyadd") {
      const c = this._clampPx(pt);
      const first = this._polyDraft[0];
      const near = Math.hypot(c[0] - this._px(first[0]), c[1] - this._py(first[1])) <= this.HIT_PX * this._plot.dpr;
      if (near && this._polyDraft.length >= 3) { this._closePoly(); return; }
      const last = this._polyDraft[this._polyDraft.length - 1];
      if (Math.hypot(c[0] - this._px(last[0]), c[1] - this._py(last[1])) > 2 * this._plot.dpr) {
        this._polyDraft.push([this._tx(c[0]), this._ty(c[1])]);
      }
      if (this._polyDraft.length >= GT_POLY_MAX) this._closePoly();
      else { this._drawOverlay(); this._syncBounds(); }
    }
  },

  _closePoly() {
    const D = this._polyDraft;
    this._polyDraft = null;
    this._hover = null;
    if (D && D.length >= 3) this._gate.poly = D.map(([x, y]) => [this._R("x", x), this._R("y", y)]);
    this._remember();
    this._schedule(true);
    this._announce();
  },

  _restoreDrag(d) {
    if (!d || !d.snapshot) return;
    this._gate = { rect: d.snapshot.rect, quad: d.snapshot.quad, poly: d.snapshot.poly };
  },

  _cancelDrag() {
    if (this._raf) { cancelAnimationFrame(this._raf); this._raf = 0; }
    if (this._drag) { const d = this._drag; this._drag = null; this._restoreDrag(d); }
  },

  // =========================================================================
  // Readouts — rebuilt every frame from the counts, never tweened
  // =========================================================================
  // One line: "12,416 · 5.3% · B cell 31% · recall 14% · κ 0.13", with a
  // "sample 14%" badge while an atlas drag counts a sample, a "50% sample"
  // badge while the atlas itself is loaded below Full Detail (every count is
  // of the cells the browser holds), and "pinned" when the type was chosen by
  // hand. Anything on fewer than N_SMALL cells dims.
  _renderReadouts() {
    if (!this._el) return;
    this._mountAdd();
    const verdict = this._q(".gt-verdict");
    const res = this._res, tot = this._resTot;
    verdict.classList.remove("is-small", "is-approx");
    verdict.removeAttribute("title");
    if (!this._ready() || !tot) {
      const busy = ["x", "y"].some(a => this._ax[a] && this._ax[a].status === "loading");
      const err = ["x", "y"].map(a => this._ax[a]).find(s => s && (s.status === "error" || s.status === "empty"));
      verdict.textContent = err ? err.msg : busy ? "Loading…" : "Pick two channels";
      this._renderTypes(null); this._renderGroups(null);
      return;
    }
    if (!res) {
      verdict.textContent = this._mode === "poly" ? "Click to add vertices" : "Drag to draw a gate";
      this._renderTypes(null); this._renderGroups(null);
      return;
    }
    const N = tot.eligible, approx = this._resExact ? "" : "≈";
    // Estimated counts on a sample are scaled to the whole composition; every
    // share is the sample's own ratio.
    const scale = this._resExact ? 1 : this._tot.eligible / Math.max(1, N);
    const G = res.gated;
    const parts = [
      `<b class="gt-v-count" title="Cells in gate, of ${_gtInt(this._tot.eligible)}">${approx}${_gtInt(G * scale)}</b>`,
      `<span class="gt-v-frac">${approx}${_gtPct(N > 0 ? G / N : NaN)}</span>`,
    ];
    const v = this._view(), ref = this._refIndex();
    if (v && ref >= 0) {
      const w = GATING_MATH.verdict(v.res, v.tot, ref);
      const nm = _gtEsc(v.names[ref]), col = v.colors[v.names[ref]] || "";
      const sw = col ? `<i class="gt-sw" style="background:${_gtEsc(col)}"></i>` : "";
      const dim = (n) => n < this.N_SMALL ? " gt-dim" : "";
      parts.push(`<span class="gt-v-ref${dim(G)}" title="Share of gate with this type">${sw}${nm} <b class="gt-v-prec">${_gtPct(w.precision)}</b></span>`);
      parts.push(`<span class="${dim(w.nRef).trim()}" title="Share of this type in gate">recall <b class="gt-v-rec">${_gtPct(w.recall)}</b></span>`);
      parts.push(`<span title="Cohen's κ, gate vs this type">κ <b class="gt-v-kappa">${Number.isFinite(w.kappa) ? w.kappa.toFixed(2) : "—"}</b></span>`);
    }
    let badges = "";
    if (!this._resExact) badges += ` <span class="gt-badge" title="Exact on release">sample ${_gtPct(this._samp.frac)}</span>`;
    const lod = typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
    if (lod) badges += ` <span class="gt-badge gt-badge-lod" title="Counted on the cells loaded at this Detail; Full counts every cell of the shown sections">${_gtEsc(lod)}</span>`;
    if (v && this._ref != null && this._refKey === v.key) badges += ` <span class="gt-badge">pinned</span>`;
    // A no-break space BEFORE each dot: a wrapped line ends on "·", never
    // starts with one.
    verdict.innerHTML = parts.join("&nbsp;· ") + badges;
    if (G < this.N_SMALL) { verdict.classList.add("is-small"); verdict.title = `Fewer than ${this.N_SMALL} cells`; }
    verdict.classList.toggle("is-approx", !this._resExact);
    this._renderTypes(res);
    this._renderGroups(res);
  },

  // The top types in the gate: swatch, name, share of the gate (bar, with a
  // tick at the type's share of all cells), cells, enrichment. Rows are
  // reused by index, so a drag frame rewrites text and widths only.
  _renderTypes(res) {
    const host = this._q(".gt-type-list");
    if (!host) return;
    const v = res ? this._view() : null;
    if (!v) { host.replaceChildren(); return; }
    const head = this._q(".gt-th-name");
    if (head && head.textContent !== v.name) head.textContent = v.name;
    if (!this._rows || this._rows.key !== v.key) this._rows = { key: v.key, types: new Map(), groups: this._rows ? this._rows.groups : new Map() };
    const R = v.res, T = v.tot, G = R.gated, N = T.eligible, ref = this._refIndex();
    const order = [];
    for (let t = 0; t < R.typeG.length; t++) if (R.typeG[t] > 0) order.push(t);
    order.sort((a, b) => R.typeG[b] - R.typeG[a] || a - b);
    const shown = order.slice(0, this.TOP_TYPES);
    if (ref >= 0 && !shown.includes(ref)) shown[shown.length ? shown.length - 1 : 0] = ref;   // the reference stays in view
    const approx = this._resExact ? "" : "≈";
    const scale = this._resExact ? 1 : this._tot.eligible / Math.max(1, N);
    const frag = document.createDocumentFragment();
    for (const t of shown) {
      let row = this._rows.types.get(t);
      if (!row) {
        row = document.createElement("div");
        row.className = "gt-trow";
        row.setAttribute("role", "row");
        row.tabIndex = 0;
        row.title = "Click to compare with this type";
        row.dataset.t = String(t);
        const col = v.colors[v.names[t]] || "#888";
        row.innerHTML = `<i class="gt-sw" style="background:${_gtEsc(col)}"></i>` +
          `<span class="gt-tname">${_gtEsc(v.names[t])}</span>` +
          `<span class="gt-tbar"><i class="gt-tfill" style="background:${_gtEsc(col)}"></i><i class="gt-ttick"></i></span>` +
          `<span class="gt-tn"></span><span class="gt-te"></span>`;
        this._rows.types.set(t, row);
      }
      const k = R.typeG[t], share = G > 0 ? k / G : 0, exp = N > 0 ? T.typeAll[t] / N : 0;
      const e = GATING_MATH.enrichment(R, T, t);
      row.querySelector(".gt-tfill").style.width = `${(share * 100).toFixed(2)}%`;
      row.querySelector(".gt-ttick").style.left = `${Math.min(100, exp * 100).toFixed(2)}%`;
      row.querySelector(".gt-tn").textContent = approx + _gtInt(k * scale);
      row.querySelector(".gt-te").textContent = Number.isFinite(e) ? `×${e >= 10 ? e.toFixed(0) : e.toFixed(1)}` : "—";
      row.classList.toggle("is-small", k < this.N_SMALL);
      row.classList.toggle("is-ref", t === ref);
      row.setAttribute("aria-pressed", String(this._ref === t && this._refKey === v.key));
      row.setAttribute("aria-label", `${v.names[t]}: ${_gtInt(k * scale)} cells, ${_gtPct(share)} of gate, all cells ${_gtPct(exp)}`);
      frag.appendChild(row);
    }
    host.replaceChildren(frag);
  },

  // The gated share of each niche (or section). Collapsed by default; while
  // it is shut nothing is drawn, only its one-line summary.
  _renderGroups(res) {
    const host = this._q(".gt-grp-list");
    if (!host) return;
    const Gp = this._grp, tot = this._resTot;
    if (!res || !Gp || !tot || !this._grpOpen) { host.replaceChildren(); return; }
    if (!this._rows) this._rows = { key: null, types: new Map(), groups: new Map() };
    const N = tot.eligible, overall = N > 0 ? res.gated / N : 0;
    let maxF = overall;
    for (let k = 0; k < Gp.n; k++) {
      const all = tot.catAll[k];
      if (all >= this.N_SMALL) maxF = Math.max(maxF, res.catG[k] / all);
    }
    if (!(maxF > 0)) maxF = 1;
    const approx = this._resExact ? "" : "≈";
    const scale = this._resExact ? 1 : this._tot.eligible / Math.max(1, N);
    const frag = document.createDocumentFragment();
    for (let k = 0; k < Gp.n; k++) {
      const all = tot.catAll[k];
      if (!(all > 0)) continue;
      let row = this._rows.groups.get(k);
      if (!row) {
        row = document.createElement("div");
        row.className = "gt-grow";
        row.setAttribute("role", "listitem");
        const col = Gp.colors[Gp.names[k]] || "";
        row.innerHTML = `${col ? `<i class="gt-sw" style="background:${_gtEsc(col)}"></i>` : `<i class="gt-sw gt-sw-none"></i>`}` +
          `<span class="gt-gname">${_gtEsc(Gp.names[k])}</span>` +
          `<span class="gt-gbar" title="Tick: all cells"><i class="gt-gfill"></i><i class="gt-gtick"></i></span>` +
          `<span class="gt-gv"></span><span class="gt-gn"></span>`;
        this._rows.groups.set(k, row);
      }
      const f = res.catG[k] / all;
      row.querySelector(".gt-gfill").style.width = `${Math.min(100, f / maxF * 100).toFixed(2)}%`;
      row.querySelector(".gt-gtick").style.left = `${Math.min(100, overall / maxF * 100).toFixed(2)}%`;
      row.querySelector(".gt-gv").textContent = approx + _gtPct(f);
      row.querySelector(".gt-gn").textContent = `n ${approx}${_gtFmt(all * scale)}`;
      row.classList.toggle("is-small", all < this.N_SMALL);
      row.setAttribute("aria-label", `${Gp.names[k]}: ${_gtPct(f)} of ${_gtInt(all)} cells in gate`);
      frag.appendChild(row);
    }
    host.replaceChildren(frag);
  },

  // Said once, when a drag ends — never on every pointer move.
  _announce() {
    const el = this._q(".gt-live"), v = this._q(".gt-verdict");
    if (el && v) el.textContent = v.textContent;
  },
};

if (typeof document !== "undefined") {
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => GATING.init());
  else GATING.init();
}
