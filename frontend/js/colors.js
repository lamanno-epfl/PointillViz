// PointillViz — color palettes, LUTs, and gradients.

const HC_COLORS = [
  "#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231",
  "#911eb4", "#42d4f4", "#f032e6", "#bfef45", "#fabed4",
  "#469990", "#dcbeff", "#9a6324", "#fffac8", "#800000",
  "#aaffc3", "#808000", "#ffd8b1", "#000075", "#a9a9a9",
  "#e6beff", "#1abc9c", "#ff6348", "#7bed9f", "#ff4757",
  "#70a1ff", "#ffa502", "#2ed573", "#5352ed", "#ff6b81",
  "#dfe6e9", "#fd79a8", "#00cec9", "#e17055", "#0984e3",
  "#6c5ce7", "#fdcb6e", "#fab1a0", "#74b9ff", "#a29bfe",
];

const VIRIDIS_STOPS = [
  [68,1,84],[71,19,101],[72,40,120],[68,58,131],[62,74,137],[55,91,141],[49,104,142],
  [42,118,142],[36,134,141],[30,148,139],[26,165,131],[40,174,128],[92,200,99],
  [173,216,28],[222,220,39],[253,231,37],
];
const PLASMA_STOPS = [
  [13,8,135],[75,3,161],[125,3,168],[166,32,152],[203,70,121],
  [233,114,87],[251,159,58],[252,210,37],[240,249,33],
];
// icefire diverging: bright cyan → blue → muted center → red → orange → yellow
const ICEFIRE_STOPS = [
  [0, 213, 255], [60, 130, 240], [50, 80, 180], [40, 40, 80], [30, 30, 30],
  [80, 30, 30], [180, 50, 50], [240, 100, 60], [255, 180, 40], [255, 230, 60],
];

function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0,2),16), parseInt(h.slice(2,4),16), parseInt(h.slice(4,6),16)];
}
function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2*l - 1)) * s;
  const x = c * (1 - Math.abs(((h/60) % 2) - 1));
  const m = l - c/2;
  let r=0,g=0,b=0;
  if (h < 60) { r=c; g=x; }
  else if (h < 120) { r=x; g=c; }
  else if (h < 180) { g=c; b=x; }
  else if (h < 240) { g=x; b=c; }
  else if (h < 300) { r=x; b=c; }
  else { r=c; b=x; }
  return `#${[r+m,g+m,b+m].map(v=>Math.round(v*255).toString(16).padStart(2,"0")).join("")}`;
}

function paletteForN(n) {
  if (n <= HC_COLORS.length) return HC_COLORS.slice(0, n);
  const out = HC_COLORS.slice();
  for (let i = 0; i < n - HC_COLORS.length; i++)
    out.push(hslToHex((i / (n - HC_COLORS.length)) * 360, 0.7, 0.55));
  return out;
}

// Build a 256-entry LUT from a stop list.
function _buildLUT(stops) {
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    const f = t * (stops.length - 1);
    const a = Math.floor(f), b = Math.min(a + 1, stops.length - 1);
    const m = f - a;
    lut[i*3]   = Math.round(stops[a][0]*(1-m) + stops[b][0]*m);
    lut[i*3+1] = Math.round(stops[a][1]*(1-m) + stops[b][1]*m);
    lut[i*3+2] = Math.round(stops[a][2]*(1-m) + stops[b][2]*m);
  }
  return lut;
}
const VIRIDIS_LUT = _buildLUT(VIRIDIS_STOPS);
const PLASMA_LUT  = _buildLUT(PLASMA_STOPS);
const ICEFIRE_LUT = _buildLUT(ICEFIRE_STOPS);

function _sample(lut, t) {
  if (!Number.isFinite(t)) return [128, 128, 128];
  const i = Math.max(0, Math.min(255, Math.round(t * 255)));
  return [lut[i*3], lut[i*3+1], lut[i*3+2]];
}
const viridis = (t) => _sample(VIRIDIS_LUT, t);
const plasma  = (t) => _sample(PLASMA_LUT,  t);
const icefire = (t) => _sample(ICEFIRE_LUT, t);

// CSS gradient strings (for inline colorbars where useful)
const VIRIDIS_CSS = "linear-gradient(to right, #440154, #3b528b, #21918c, #5dc863, #fde725)";
const PLASMA_CSS  = "linear-gradient(to right, #0d0887, #7e03a8, #cc4778, #f89540, #f0f921)";
const ICEFIRE_CSS = "linear-gradient(to right, #00d5ff, #4d6df8, #1a1a1a, #ff5252, #ffd600)";

// =========================================================================
// Gene-expression colormaps — user-selectable, canonical Matplotlib.
//
// Each stop list is 64 evenly spaced anchors read straight out of
// Matplotlib 3.11.1 (`colormaps[name](k/63)`, rounded to 8-bit). At 64
// anchors the piecewise-linear _buildLUT interpolation below reproduces
// Matplotlib's own 256-entry table to within 2/255 per channel on all five
// (fewer anchors alias cividis, whose dark-blue -> gray kink near t=0.09 is
// sharp), so these are canonical definitions embedded as static data — the
// browser never needs Python or Matplotlib at runtime.
//
// These are deliberately SEPARATE from VIRIDIS_STOPS above, a coarser
// 16-anchor approximation (it deviates from canonical viridis by up to
// 44/255) that backs the continuous-channel tab and the Colocalization
// heatmap; gene expression uses the canonical tables.
// -------------------------------------------------------------------------
const GENE_CMAP_STOPS = {
  viridis: [[68,1,84],[70,7,90],[71,13,96],[71,19,101],[72,24,106],[72,29,111],[72,35,116],[72,40,120],[71,45,123],[70,50,126],[69,55,129],[68,59,132],[66,64,134],[64,69,136],[62,73,137],[61,78,138],[58,83,139],[56,88,140],[54,92,141],[52,96,141],[50,100,142],[49,104,142],[47,108,142],[45,112,142],[44,115,142],[42,119,142],[41,123,142],[39,127,142],[38,130,142],[36,134,142],[35,138,141],[33,142,141],[32,146,140],[31,150,139],[31,154,138],[31,158,137],[31,161,135],[33,165,133],[35,169,131],[38,173,129],[42,176,127],[47,180,124],[53,183,121],[59,187,117],[66,190,113],[74,193,109],[82,197,105],[90,200,100],[101,203,94],[110,206,88],[119,209,83],[129,211,77],[139,214,70],[149,216,64],[160,218,57],[170,220,50],[181,222,43],[192,223,37],[202,225,31],[213,226,26],[223,227,24],[234,229,26],[244,230,30],[253,231,37]],
  plasma:  [[13,8,135],[25,6,140],[34,6,144],[42,5,147],[49,5,151],[56,4,154],[63,4,156],[70,3,159],[76,2,161],[83,2,163],[89,1,165],[96,1,166],[102,0,167],[108,0,168],[114,1,168],[120,1,168],[128,4,168],[134,6,166],[139,10,165],[145,14,163],[150,19,161],[156,23,158],[161,27,155],[166,32,152],[171,36,148],[176,41,145],[180,46,141],[184,50,137],[189,55,134],[193,59,130],[197,64,126],[201,68,122],[205,74,118],[209,78,114],[213,83,111],[216,87,107],[219,92,104],[222,97,100],[226,101,97],[229,106,93],[231,111,90],[234,116,87],[237,121,83],[239,126,80],[241,131,76],[244,136,73],[246,141,69],[247,147,66],[249,154,62],[251,159,58],[252,165,55],[253,171,51],[253,177,48],[254,183,45],[254,189,42],[253,195,40],[253,202,38],[252,208,37],[251,215,36],[249,221,37],[247,228,37],[245,235,39],[242,242,39],[240,249,33]],
  inferno: [[0,0,4],[2,1,10],[4,3,18],[7,5,27],[11,7,36],[16,9,45],[21,11,55],[27,12,65],[33,12,74],[40,11,83],[47,10,91],[54,9,97],[61,9,101],[68,10,104],[74,12,107],[81,14,108],[89,16,110],[95,19,110],[101,21,110],[108,24,110],[114,26,110],[120,28,109],[127,30,108],[133,33,107],[140,35,105],[146,37,104],[152,39,102],[159,42,99],[165,44,96],[171,47,94],[177,50,90],[183,53,87],[191,57,82],[196,60,78],[202,64,74],[207,68,70],[212,72,66],[217,77,61],[222,82,56],[226,87,52],[230,93,47],[234,99,42],[237,105,37],[240,111,32],[243,118,27],[245,125,21],[247,132,16],[249,139,11],[250,148,7],[251,155,6],[252,163,9],[252,170,15],[252,178,22],[251,186,31],[250,194,40],[249,201,50],[247,209,61],[245,217,73],[244,225,86],[242,232,101],[241,239,117],[243,245,134],[246,250,150],[252,255,164]],
  magma:   [[0,0,4],[2,1,9],[3,3,18],[6,5,26],[10,8,34],[14,11,43],[19,13,52],[24,15,61],[29,17,71],[34,17,80],[41,17,90],[47,17,99],[54,16,107],[61,15,113],[68,15,118],[74,16,121],[82,19,124],[89,21,126],[95,24,127],[101,26,128],[107,29,129],[114,31,129],[120,34,129],[126,36,130],[132,38,129],[139,41,129],[145,43,129],[152,45,128],[158,47,127],[165,49,126],[171,51,124],[178,53,123],[186,56,120],[192,58,118],[199,61,115],[205,64,113],[211,67,110],[217,70,107],[223,74,104],[228,79,100],[233,84,98],[237,90,95],[241,96,93],[244,103,92],[246,110,92],[248,118,92],[250,125,94],[251,133,96],[252,142,100],[253,150,104],[254,157,108],[254,165,113],[254,172,118],[254,180,123],[254,187,129],[254,194,135],[254,202,141],[254,209,148],[254,216,154],[253,224,161],[253,231,169],[252,238,176],[252,246,184],[252,253,191]],
  cividis: [[0,34,78],[0,37,84],[0,40,91],[0,43,98],[0,46,106],[0,48,112],[5,51,113],[18,53,112],[26,56,111],[33,59,110],[39,62,110],[45,65,109],[50,67,109],[54,70,108],[59,73,108],[63,76,108],[68,79,108],[72,82,108],[76,85,108],[80,87,108],[84,90,109],[87,93,109],[91,96,110],[94,99,111],[98,101,111],[101,104,112],[105,107,113],[108,110,114],[112,113,115],[115,116,117],[119,119,118],[122,122,120],[126,125,120],[130,128,121],[134,131,121],[138,134,120],[142,137,120],[146,140,120],[149,143,119],[153,146,119],[157,149,118],[161,153,117],[165,156,116],[169,159,115],[173,162,114],[177,165,112],[182,169,111],[186,172,109],[191,176,107],[195,179,105],[199,183,103],[204,186,100],[208,190,98],[212,193,95],[217,197,92],[221,200,88],[225,204,85],[230,208,81],[234,211,76],[239,215,72],[243,219,66],[248,223,60],[253,227,52],[254,232,56]],
};
// Selector order + display labels.
const GENE_COLORMAPS = [
  { id: "viridis", label: "Viridis" },
  { id: "plasma",  label: "Plasma"  },
  { id: "inferno", label: "Inferno" },
  { id: "magma",   label: "Magma"   },
  { id: "cividis", label: "Cividis" },
];
const _GENE_CMAP_LUTS = {};
for (const k of Object.keys(GENE_CMAP_STOPS)) _GENE_CMAP_LUTS[k] = _buildLUT(GENE_CMAP_STOPS[k]);

// THE single source of truth for gene-expression color. Both the spatial
// viewer's per-cell color function and the colorbar legend read from here,
// so the two can never disagree about which map is showing: the legend
// gradient is generated FROM the same LUT the viewer samples, not from a
// parallel hand-written CSS string.
const GENE_CMAP = {
  DEFAULT: "magma",
  _id: "magma",             // in-memory only — a reload starts at Magma again
  get id() { return this._id; },
  has(id) { return Object.prototype.hasOwnProperty.call(_GENE_CMAP_LUTS, id); },
  set(id) { if (this.has(id)) this._id = id; return this._id; },
  label(id) { return (GENE_COLORMAPS.find(c => c.id === (id || this._id)) || {}).label || ""; },
  // Normalized [0,1] -> [r,g,b]. Same _sample() clamping/NaN handling every
  // other LUT in this file uses, so switching maps changes color only —
  // never which values are considered in range.
  color(t, id) { return _sample(_GENE_CMAP_LUTS[id || this._id] || _GENE_CMAP_LUTS[this.DEFAULT], t); },
  // CSS `linear-gradient` sampled off the LUT itself (17 stops is smooth at
  // colorbar sizes) so the legend is literally the same table as the cells.
  cssGradient(id) {
    const lut = _GENE_CMAP_LUTS[id || this._id] || _GENE_CMAP_LUTS[this.DEFAULT];
    const parts = [];
    for (let k = 0; k <= 16; k++) {
      const i = Math.round((k / 16) * 255);
      parts.push(`rgb(${lut[i*3]},${lut[i*3+1]},${lut[i*3+2]}) ${(k / 16 * 100).toFixed(2)}%`);
    }
    return `linear-gradient(to right, ${parts.join(", ")})`;
  },
};

// The Colormap control: the Genes tab's labelled <select> of GENE_COLORMAPS.
// Every panel that paints a value with these maps renders it from here, so
// the options, their order and their labels cannot differ from one panel to
// the next. The SELECTION is the caller's: GENE_CMAP holds the Genes tab's,
// and a panel with a map of its own keeps its own choice (the Cell
// Communication tab, ligandreceptor.js). `cls` names the panel's select and
// its row (`<cls>` and `<cls>-row`), next to the shared classes.
function geneCmapRowHTML({ id, aria, cls = "" }) {
  return `<div class="cmap-row${cls ? ` ${cls}-row` : ""}">
          <label class="cmap-lbl" for="${id}">Colormap</label>
          <select class="input gene-cmap${cls ? ` ${cls}` : ""} pv-flat-select" id="${id}" aria-label="${aria}">
            ${GENE_COLORMAPS.map(c => `<option value="${c.id}">${c.label}</option>`).join("")}
          </select>
        </div>`;
}

// =========================================================================
// HSV <-> RGB <-> hex conversions.
//
// The single, deterministic definition used by the categorical color picker
// (frontend/js/colorpicker.js) — the wheel, the saturation/value area, the
// preview swatches and the hex field all round-trip through these, so no two
// parts of the picker can disagree about what a color is. Pure functions:
// no clamping surprises, no dependence on the DOM or on picker state.
//
// h is degrees in [0,360), s and v are fractions in [0,1]. Hex output is
// always the project's established lowercase 6-digit "#rrggbb" form (the
// same shape meta.cell_type_colors already stores).
// -------------------------------------------------------------------------
function hsvToRgb(h, s, v) {
  const hh = ((h % 360) + 360) % 360;
  const ss = Math.max(0, Math.min(1, s));
  const vv = Math.max(0, Math.min(1, v));
  const c = vv * ss;
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1));
  const m = vv - c;
  let r = 0, g = 0, b = 0;
  if (hh < 60)       { r = c; g = x; }
  else if (hh < 120) { r = x; g = c; }
  else if (hh < 180) { g = c; b = x; }
  else if (hh < 240) { g = x; b = c; }
  else if (hh < 300) { r = x; b = c; }
  else               { r = c; b = x; }
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rgbToHsv(r, g, b) {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
  const d = max - min;
  let h = 0;
  if (d !== 0) {
    if (max === rn)      h = 60 * (((gn - bn) / d) % 6);
    else if (max === gn) h = 60 * (((bn - rn) / d) + 2);
    else                 h = 60 * (((rn - gn) / d) + 4);
  }
  if (h < 0) h += 360;
  return [h, max === 0 ? 0 : d / max, max];
}

function rgbToHex(r, g, b) {
  const p = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${p(r)}${p(g)}${p(b)}`;
}

// Accepts "#abc" / "abc" / "#aabbcc" / "aabbcc" (any case). Returns the
// normalized lowercase "#rrggbb" form, or null when the input is not a valid
// 3- or 6-digit hex color — callers use null as the validation signal.
function normalizeHex(raw) {
  const s = String(raw == null ? "" : raw).trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[0]}${s[0]}${s[1]}${s[1]}${s[2]}${s[2]}`.toLowerCase();
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toLowerCase()}`;
  return null;
}
