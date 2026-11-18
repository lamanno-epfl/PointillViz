// PointillViz — image pyramid layer (deck.gl TileLayer + BitmapLayer).
//
// One TileLayer per image layer in meta.images (H&E, Xenium DAPI, every
// channel of a multiplexed stain, ...). They are ALWAYS present in the layer
// array and switched with `visible`, never by omission: repaint() reconciles
// deck.gl layers by id, so a branch that drops `pv-img-<name>` finalizes the
// layer and throws away the whole tile cache and every GPU texture with it.
//
// On-disk contract (backend/imagepyramid.py, backend/imagefiles.py):
//   datasets/<name>/images/<layer>/<level>/<x>_<y>.jpg     level 0 = full res
// deck z = -level, so z ∈ [-(n_levels-1) .. 0]. Everything else — level dims,
// per-level grid, the blank-tile bitmask — comes from meta.json, because a
// *.json sidecar under /datasets/ is served `no-store` and would be
// re-downloaded on every view.
//
// IMAGES AND CHANNELS. A layer is one tile pyramid; an IMAGE (a "group") is
// what the reader thinks of as one picture: a brightfield image is one RGB
// layer, a fluorescence image is N single-channel layers that ADD. meta may
// say so (meta.images.groups, written by imagefiles.py); when it does not, the
// groups are inferred — each RGB layer is an image, and single-channel layers
// of one size are the channels of one. Several images can be on at once, drawn
// in a fixed order (brightfield under fluorescence), each with its own opacity.
//
// LEVELS ARE A REDRAW, NEVER A REPAINT. A channel's colour, window and gamma,
// and an image's opacity, are uniforms read at DRAW time by one shared
// LayerExtension (PVImageLevels), from this module's state. Dragging a handle
// therefore costs one deck redraw: no tile is refetched, no texture is
// re-uploaded, no sublayer is rebuilt and — the expensive part of a repaint —
// no cell colour buffer is recomputed. Only what changes WHICH tiles are
// wanted (an image or a channel switched on or off) is a repaint.
//
// THE TILE CODE. A tile is 8-bit; layer.encoding says how a code maps back to
// source intensity (linear, or a square root with a floor — see
// backend/imagefiles.py for why). The shader undoes the code first, so a
// window is always set, shown and stored in SOURCE units, and a layer without
// `encoding` is a linear code over its display_range.
//
// A fluorescence image is light on black: its channels are drawn with additive
// blending over an opaque black plate the size of the image. The plate is what
// makes the result the same on the light theme, where adding light to cream
// would wash every channel out, and where a blank (never written) tile would
// otherwise show the page through the image.
//
// This module owns EVERY image tile URL (_tileUrl). Keeping that in one place
// is what makes a "packed blob + client-side Range coalescing" optimisation a
// one-function change.
(function () {
  "use strict";

  // Channels of one image drawn at once. Every one is a full viewport of
  // textures, and past a handful added colours stop being readable anyway.
  const MAX_CHANNELS = 8;
  // Tiles kept across ALL visible layers (deck's own default is 5 viewports
  // per layer, which is ~1 GB of RGBA at eight channels).
  const CACHE_TILES = 480;
  const GAMMA_MIN = 0.2, GAMMA_MAX = 5;
  // Cells over an image: a factor on the cell layers' opacity. deck draws
  // layer opacity as opacity^(1/2.2), so Dim's 0.12 lands at alpha ~0.38 per
  // cell — the tissue still reads as cells, and the picture shows through.
  const CELL_FACTOR = { show: 1, dim: 0.12, hide: 0 };

  // Emission-like colours for a dark ground, most distinct first; the same
  // family the Transcripts tab draws molecules in. A nuclear counterstain gets
  // the blue it has in every fluorescence figure, so it stays out of the way
  // of the markers added on top of it.
  const PALETTE = ["#3DF57A", "#FF4FD8", "#3CD7FF", "#FFE03D", "#FF8C2E", "#8A94FF",
                   "#FF5050", "#B8FF3D", "#C586FF", "#2EF0C4", "#FFA8CF", "#A9E4FF"];
  const NUCLEAR_COLOR = "#5B8CFF";
  const NUCLEAR_RE = /^(dapi|hoechst|dna\d*|nucle(us|ar|i)|draq5|sytox|histone|h3)\b|\b(dapi|hoechst)\b/i;

  // Decodes standard base64 without needing the DOM. atob() is present in
  // every browser and in node ≥16, which is what the .cjs test harnesses run.
  function b64ToBytes(b64) {
    if (typeof b64 !== "string" || !b64.length) return null;
    try {
      if (typeof atob === "function") {
        const raw = atob(b64);
        const out = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i) & 0xFF;
        return out;
      }
      if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
    } catch (e) { /* fall through — a bad mask must never break the viewer */ }
    return null;
  }

  const POPCOUNT = new Uint8Array(256);
  for (let i = 0; i < 256; i++) POPCOUNT[i] = (i & 1) + POPCOUNT[i >> 1];
  function popcount(bytes) {
    let n = 0;
    for (let i = 0; i < bytes.length; i++) n += POPCOUNT[bytes[i]];
    return n;
  }

  // ---- pure helpers (exported on PVImageTiles._lib for the tests) ----------
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function hexToRgb01(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    if (!m) return [1, 1, 1];
    const n = parseInt(m[1], 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  function normHex(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || "").trim());
    return m ? "#" + m[1].toLowerCase() : null;
  }

  // The tile code of one layer: {type, lo, hi, floor, s0, s1}. s0/s1 are the
  // square roots the sqrt code runs between, in units of the range (so the
  // shader and the panel share two numbers and no formula can drift).
  function makeEncoding(raw) {
    const e = raw && raw.encoding;
    let lo = 0, hi = 255, type = "linear", floor = 0;
    const rng = (e && Array.isArray(e.range)) ? e.range
      : (raw && Array.isArray(raw.display_range)) ? raw.display_range : null;
    if (rng && Number.isFinite(+rng[0]) && Number.isFinite(+rng[1]) && +rng[1] > +rng[0]) {
      lo = +rng[0]; hi = +rng[1];
    }
    if (e && e.type === "sqrt") { type = "sqrt"; floor = Math.max(0, +e.floor || 0); }
    const k = type === "sqrt" ? floor / (hi - lo) : 0;
    return { type, lo, hi, floor, s0: Math.sqrt(k), s1: Math.sqrt(1 + k) };
  }
  // code fraction t ∈ [0,1]  →  intensity as a fraction u ∈ [0,1] of the range
  function decodeFrac(enc, t) {
    if (enc.type !== "sqrt") return t;
    const s = t * (enc.s1 - enc.s0) + enc.s0;
    return s * s - enc.s0 * enc.s0;
  }
  function encodeFrac(enc, u) {
    if (enc.type !== "sqrt") return u;
    return (Math.sqrt(Math.max(0, u) + enc.s0 * enc.s0) - enc.s0) / (enc.s1 - enc.s0);
  }
  const codeToValue = (enc, t) => enc.lo + decodeFrac(enc, clamp(t, 0, 1)) * (enc.hi - enc.lo);
  const valueToCode = (enc, v) => clamp(encodeFrac(enc, (v - enc.lo) / (enc.hi - enc.lo)), 0, 1);

  // Percentile window of a 256-bin code histogram, in code fractions. The
  // lowest occupied bin is left out when it alone holds more than 2% of the
  // pixels: that is the padding a stitched scan is framed with.
  function autoWindowFromHistogram(hist, qLo = 0.02, qHi = 0.998) {
    if (!hist || hist.length < 2) return null;
    let first = -1, total = 0;
    for (let i = 0; i < hist.length; i++) { if (hist[i] > 0 && first < 0) first = i; total += hist[i]; }
    if (first < 0 || total <= 0) return null;
    // ... unless it is ALL there is (a flat image): then it is the data.
    const skip = (hist[first] / total > 0.02 && hist[first] < total) ? first : -1;
    if (skip >= 0) total -= hist[skip];
    let acc = 0, a = -1, b = -1;
    for (let i = 0; i < hist.length; i++) {
      if (i === skip) continue;
      acc += hist[i];
      if (a < 0 && acc >= qLo * total) a = i;
      if (b < 0 && acc >= qHi * total) { b = i; break; }
    }
    if (a < 0 || b < 0) return null;
    // One occupied bin: a window one code wide that ends on it.
    if (b <= a) { if (a + 1 < hist.length) b = a + 1; else a = b - 1; }
    const n = hist.length - 1;
    return [a / n, b / n];
  }

  // 2x3 affine [[a,b,c],[d,e,f]] (image px → world) as a column-major 4x4,
  // left-multiplied by the viewer's rotation matrix (column-major, or null).
  function composeAffine(rotM, A) {
    const M = [A[0][0], A[1][0], 0, 0,
               A[0][1], A[1][1], 0, 0,
               0, 0, 1, 0,
               A[0][2], A[1][2], 0, 1];
    if (!rotM) return M;
    const out = new Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      let v = 0;
      for (let k = 0; k < 4; k++) v += rotM[k * 4 + r] * M[c * 4 + k];
      out[c * 4 + r] = v;
    }
    return out;
  }
  function affineBounds(A, w, h) {
    const xs = [], ys = [];
    for (const [x, y] of [[0, 0], [w, 0], [0, h], [w, h]]) {
      xs.push(A[0][0] * x + A[0][1] * y + A[0][2]);
      ys.push(A[1][0] * x + A[1][1] * y + A[1][2]);
    }
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  }
  function validAffine(t) {
    if (!Array.isArray(t) || t.length !== 2) return null;
    const A = t.map(r => Array.isArray(r) ? r.slice(0, 3).map(Number) : []);
    if (A.some(r => r.length !== 3 || r.some(v => !Number.isFinite(v)))) return null;
    const det = A[0][0] * A[1][1] - A[0][1] * A[1][0];
    if (!(Math.abs(det) > 1e-12)) return null;
    const identity = A[0][0] === 1 && A[0][1] === 0 && A[0][2] === 0
      && A[1][0] === 0 && A[1][1] === 1 && A[1][2] === 0;
    return identity ? null : A;
  }

  // ---- the levels extension: ONE instance, shared by every image sublayer --
  // Injected at fs:DECKGL_FILTER_COLOR, after BitmapLayer has sampled the tile
  // (tint white, desaturate 0, layer opacity 1, so `color` is the texel).
  //   mode 1  a channel: undo the tile code, window, gamma, then the channel's
  //           colour times the image's opacity — premultiplied, because the
  //           blend adds it (one, one) onto the plate. Its alpha is not
  //           blended in (see BLEND_ADD).
  //   mode 0  a colour picture: black/white point and gamma on every channel,
  //           then saturation, at the image's opacity (ordinary "over" blend).
  //   mode 2  the black plate under a fluorescence image.
  // Uniforms are written into params.uniforms in draw(): in deck 9.0.36 the
  // extension draw() runs first and the layer's own draw() then hands the same
  // object to model.setUniforms().
  const LEVELS_INJECT = {
    "fs:#decl": "uniform float pvimMode;\nuniform vec2 pvimWindow;\nuniform float pvimGamma;\n"
      + "uniform vec3 pvimColor;\nuniform float pvimOpacity;\nuniform vec2 pvimCode;\n"
      + "uniform float pvimSat;\n",
    "fs:DECKGL_FILTER_COLOR": `
      if (pvimMode > 1.5) {
        color = vec4(0.0, 0.0, 0.0, pvimOpacity);
      } else if (pvimMode > 0.5) {
        float pvV = color.r;
        if (pvimCode.y > 0.0) {
          float pvS = pvV * (pvimCode.y - pvimCode.x) + pvimCode.x;
          pvV = pvS * pvS - pvimCode.x * pvimCode.x;
        }
        pvV = clamp((pvV - pvimWindow.x) / max(pvimWindow.y - pvimWindow.x, 1e-6), 0.0, 1.0);
        pvV = pow(pvV, pvimGamma) * pvimOpacity;
        color = vec4(pvimColor * pvV, pvV * max(pvimColor.r, max(pvimColor.g, pvimColor.b)));
      } else {
        vec3 pvC = clamp((color.rgb - pvimWindow.x) / max(pvimWindow.y - pvimWindow.x, 1e-6), 0.0, 1.0);
        pvC = pow(pvC, vec3(pvimGamma));
        pvC = mix(vec3(dot(pvC, vec3(0.2126, 0.7152, 0.0722))), pvC, pvimSat);
        color = vec4(pvC, pvimOpacity);
      }
    `,
  };
  let _levelsInstance = null, _LevelsBase = null;
  function levelsExtension(d) {
    if (!d || typeof d.LayerExtension !== "function") return null;
    if (_levelsInstance && _LevelsBase === d.LayerExtension) return _levelsInstance;
    class PVImageLevels extends d.LayerExtension {
      getShaders() { return { inject: LEVELS_INJECT }; }
      draw(params) {
        const u = params && params.uniforms;
        if (!u) return;
        const v = PVImageTiles.uniformsFor(this.props.pvimKey);
        u.pvimMode = v.mode;
        u.pvimWindow = v.window;
        u.pvimGamma = v.gamma;
        u.pvimColor = v.color;
        u.pvimOpacity = v.opacity;
        u.pvimCode = v.code;
        u.pvimSat = v.sat;
      }
    }
    PVImageLevels.extensionName = "PVImageLevels";
    PVImageLevels.defaultProps = { pvimKey: "" };
    _LevelsBase = d.LayerExtension;
    _levelsInstance = new PVImageLevels();   // ONE instance: a new one per repaint would re-link the shader
    return _levelsInstance;
  }

  // Channels add their LIGHT and leave alpha alone. All six blend fields,
  // always: luma 9.0 only switches blending on when an operation is given, and
  // every factor left out defaults to one/zero. No depth test: the image sits
  // at z = 0 like everything else.
  // Alpha is the plate's business: it lays down the image's opacity once, and a
  // channel that added its own would make every bright pixel more opaque than
  // the dark ones around it.
  const BLEND_ADD = {
    blendColorOperation: "add", blendColorSrcFactor: "one", blendColorDstFactor: "one",
    blendAlphaOperation: "add", blendAlphaSrcFactor: "zero", blendAlphaDstFactor: "one",
    depthWriteEnabled: false, depthCompare: "always",
  };

  const PVImageTiles = {
    // ---- state -------------------------------------------------------------
    datasetName: null,
    images: null,               // the raw meta.images object
    layers: [],                 // normalized per-layer records (see _initLayer)
    groups: [],                 // images: {id, label, kind, layers[], transform, bounds}
    tileSize: 512,
    ext: "jpg",
    worldOffset: [0, 0],
    defaultLayer: null,
    cacheKey: "",               // content key appended to tile URLs (see _cacheKey)
    // View state. `stack` is the set of images switched on; the viewer's
    // imageLayerName is still what says whether anything shows at all (see
    // _shownGroups). `chan` / `look` hold what the user set, by layer name and
    // by group id; a key that is absent is at its default.
    stack: new Set(),
    chan: {},
    look: {},
    cells: "show",              // cells over an image: "show" | "dim" | "hide"
    cellsChosen: false,         // somebody picked `cells` (the Image tab opens on Dim otherwise)
    _ver: 0,                    // bumped on every state change (uniform cache key)
    _uCache: new Map(),
    _listeners: [],
    _histCache: new Map(),
    _inflight: 0,
    _lastActivity: 0,
    _warned: null,

    MAX_CHANNELS,

    // ---- contract ---------------------------------------------------------
    available(meta) {
      const im = meta && meta.images;
      return !!(im && Array.isArray(im.layers) && im.layers.length);
    },

    // Async only to match the PVImageTiles/PVBoundaries delegate contract —
    // meta.json is already in hand, so nothing is fetched here.
    async init(datasetName, meta) {
      this.reset();
      if (!this.available(meta)) return;
      const im = meta.images;
      this.datasetName = datasetName;
      this.images = im;
      this.tileSize = Number(im.tile_size) || 512;
      this.ext = String(im.ext || "jpg").replace(/^\./, "");
      const wo = Array.isArray(im.world_offset) ? im.world_offset : [0, 0];
      this.worldOffset = [Number(wo[0]) || 0, Number(wo[1]) || 0];
      this.cacheKey = this._cacheKey(im);
      for (const raw of im.layers) {
        const rec = this._initLayer(raw);
        if (rec) this.layers.push(rec);
      }
      this._initGroups(im);
      const wanted = im.default_layer;
      this.defaultLayer = this.layers.some(l => l.name === wanted)
        ? wanted
        : (this.layers.length ? this.layers[0].name : null);
      this._loadState();
    },

    reset() {
      this.datasetName = null;
      this.images = null;
      this.layers = [];
      this.groups = [];
      this.tileSize = 512;
      this.ext = "jpg";
      this.worldOffset = [0, 0];
      this.defaultLayer = null;
      this.cacheKey = "";
      this.stack = new Set();
      this.chan = {};
      this.look = {};
      this.cells = "show";
      this.cellsChosen = false;
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
      this._ver++;
      this._uCache = new Map();
      this._histCache = new Map();
      this._inflight = 0;
      this._lastActivity = 0;
      this._warned = new Set();
    },

    // The full, STABLE id set of the tile layers — the same one buildLayers()
    // emits on every call, in the same order. Tests assert layer-id
    // persistence against it. (The plates are extra, see plateIds().)
    layerIds() {
      const out = [];
      for (const g of this.groups) for (const l of g.layers) out.push("pv-img-" + l.name);
      return out;
    },
    plateIds() {
      return this.groups.filter(g => g.kind === "fluorescence").map(g => "pv-imgplate-" + g.id);
    },

    layerNames() { return this.layers.map(l => l.name); },
    groupIds() { return this.groups.map(g => g.id); },

    layer(name) { return this.layers.find(l => l.name === name) || null; },
    group(id) { return this.groups.find(g => g.id === id) || null; },
    // The image a name refers to: an image id, or any of its layers' names.
    groupOf(name) {
      if (name == null) return null;
      return this.group(name) || this.groups.find(g => g.layers.some(l => l.name === name)) || null;
    },

    labelFor(name) {
      const g = this.group(name);
      if (g) return g.label || g.id;
      const l = this.layer(name);
      return (l && l.label) || name || "";
    },

    // World bbox [left, top, right, bottom] of one image (or one layer), or of
    // the union of all of them when `name` is omitted. _fitView() unions this
    // with the cell bbox so the image is not cropped.
    worldBounds(name) {
      let out = null;
      const only = name != null ? this.groupOf(name) : null;
      if (name != null && !only) return null;
      for (const g of this.groups) {
        if (only && g !== only) continue;
        const b = g.bounds;
        out = out
          ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]),
             Math.max(out[2], b[2]), Math.max(out[3], b[3])]
          : b.slice();
      }
      return out;
    },

    // Union of the images that are on, given the viewer's imageLayerName.
    shownBounds(primaryName) {
      let out = null;
      for (const id of this._shownGroups(primaryName)) {
        const b = this.group(id).bounds;
        out = out
          ? [Math.min(out[0], b[0]), Math.min(out[1], b[1]),
             Math.max(out[2], b[2]), Math.max(out[3], b[3])]
          : b.slice();
      }
      return out;
    },

    // ---- layer / level normalization ---------------------------------------
    _initLayer(raw) {
      if (!raw || !raw.name) return null;
      const width = Number(raw.width) || 0;
      const height = Number(raw.height) || 0;
      if (width <= 0 || height <= 0) return null;
      const [ox, oy] = this.worldOffset;
      const levels = [];
      for (const lraw of (raw.levels || [])) {
        const L = Number(lraw.level);
        if (!Number.isInteger(L) || L < 0) continue;
        const lv = {
          level: L,
          width: Number(lraw.width) || 0,
          height: Number(lraw.height) || 0,
          cols: Number(lraw.cols) || 0,
          rows: Number(lraw.rows) || 0,
          nTiles: Number(lraw.n_tiles) || 0,
          mask: b64ToBytes(lraw.tile_mask_b64),
          msbFirst: true,
        };
        // A mask whose length or popcount disagrees with the level it
        // describes is not trustworthy, and a WRONG mask punches invisible
        // holes in the image. Fail OPEN (drop the mask, every tile is
        // considered present) — the cost is a handful of 404s on genuinely
        // blank tiles, which is loud rather than silent.
        if (lv.mask) {
          const need = Math.ceil((lv.cols * lv.rows) / 8);
          if (lv.mask.length !== need || (lv.nTiles > 0 && popcount(lv.mask) !== lv.nTiles)) {
            this._warnOnce(`tile_mask_b64 for ${raw.name} L${L} does not describe a ${lv.cols}x${lv.rows} grid of ${lv.nTiles} tiles — ignoring it`);
            lv.mask = null;
          }
        }
        levels[L] = lv;
      }
      if (!levels.length) return null;
      const nLevels = Number(raw.n_levels) || levels.length;
      const msbFirst = this._detectMsbFirst(levels);
      for (const lv of levels) if (lv) lv.msbFirst = msbFirst;
      const channels = Number(raw.channels) || 3;
      const enc = makeEncoding(raw);
      const pair = (v) => (Array.isArray(v) && v.length >= 2 && Number.isFinite(+v[0])
        && Number.isFinite(+v[1]) && +v[1] > +v[0]) ? [+v[0], +v[1]] : null;
      const hist = Array.isArray(raw.histogram) && raw.histogram.length >= 2
        ? Float64Array.from(raw.histogram, Number) : null;
      return {
        name: String(raw.name),
        label: raw.label || raw.name,
        channels,
        kind: raw.kind === "brightfield" || raw.kind === "fluorescence"
          ? raw.kind : (channels >= 3 ? "brightfield" : "fluorescence"),
        groupId: raw.group != null ? String(raw.group) : null,
        displayRange: Array.isArray(raw.display_range) ? raw.display_range : null,
        micronsPerPixel: Number(raw.microns_per_pixel) || null,
        encoding: enc,
        // The window the layer opens with, in source units: the file's own
        // suggestion when it made one, else the whole coded range.
        window: pair(raw.window) || [enc.lo, enc.hi],
        autoWindow: pair(raw.auto_window),
        stats: (raw.stats && typeof raw.stats === "object") ? raw.stats : null,
        histogram: hist,
        colorHint: normHex(raw.color),
        visibleHint: typeof raw.visible === "boolean" ? raw.visible : null,
        info: (raw.info && typeof raw.info === "object") ? raw.info : null,
        sourceDtype: raw.source_dtype || null,
        width, height, nLevels,
        // deck z = -level. Honour meta's own min_z/max_z when present so a
        // pyramid with a different level count needs no client change.
        minZ: Number.isFinite(raw.min_z) ? Number(raw.min_z) : -(nLevels - 1),
        maxZ: Number.isFinite(raw.max_z) ? Number(raw.max_z) : 0,
        // Derived from world_offset + level-0 dims rather than read from
        // meta.bounds, so the layer extent and the per-tile bounds below can
        // never disagree: they come out of the same two numbers. For the
        // shipped contract the two are identical. A layer whose image carries
        // a transform gets its bounds in _initGroups.
        bounds: [ox, oy, ox + width, oy + height],
        transform: null,
        levels,
      };
    },

    // Images, from meta.images.groups or inferred (see the header note).
    // Drawing order is brightfield first, then fluorescence, each in meta
    // order, so a stain is never hidden under an opaque H&E.
    _initGroups(im) {
      const byName = new Map(this.layers.map(l => [l.name, l]));
      const taken = new Set();
      const groups = [];
      for (const g of (Array.isArray(im.groups) ? im.groups : [])) {
        if (!g || g.id == null) continue;
        const members = (g.layers || []).map(n => byName.get(n)).filter(l => l && !taken.has(l.name));
        if (!members.length) continue;
        members.forEach(l => taken.add(l.name));
        groups.push({ id: String(g.id), label: g.label || String(g.id), layers: members,
                      kind: g.kind === "brightfield" ? "brightfield" : (g.kind === "fluorescence"
                        ? "fluorescence" : members[0].kind),
                      transform: validAffine(g.transform), source: g.source || null });
      }
      // Whatever meta did not group: an RGB layer is an image; single-channel
      // layers of one size are the channels of one image.
      const loose = this.layers.filter(l => !taken.has(l.name));
      const bySize = new Map();
      for (const l of loose) {
        if (l.kind === "brightfield") {
          groups.push({ id: l.name, label: l.label, layers: [l], kind: "brightfield",
                        transform: null, source: null, order: this.layers.indexOf(l) });
          continue;
        }
        const key = l.groupId != null ? "g:" + l.groupId : l.width + "x" + l.height;
        if (!bySize.has(key)) bySize.set(key, []);
        bySize.get(key).push(l);
      }
      const used = new Set(groups.map(g => g.id));
      for (const [key, members] of bySize) {
        let id, label;
        if (members.length === 1) { id = members[0].name; label = members[0].label; }
        else if (key.startsWith("g:")) { id = key.slice(2); label = id; }
        else { id = "channels"; label = "Channels"; }
        for (let k = 2; used.has(id); k++) id = `${id.replace(/_\d+$/, "")}_${k}`;
        used.add(id);
        groups.push({ id, label, layers: members, kind: "fluorescence", transform: null,
                      source: null, order: this.layers.indexOf(members[0]) });
      }
      groups.forEach((g, i) => { if (g.order == null) g.order = this.layers.indexOf(g.layers[0]); g._i = i; });
      groups.sort((a, b) => (a.kind === b.kind ? a.order - b.order
        : (a.kind === "brightfield" ? -1 : 1)));
      for (const g of groups) {
        const w = g.layers[0].width, h = g.layers[0].height;
        if (g.transform) {
          g.bounds = affineBounds(g.transform, w, h);
          g.scale = Math.sqrt(Math.abs(g.transform[0][0] * g.transform[1][1]
                                       - g.transform[0][1] * g.transform[1][0]));
        } else {
          g.bounds = g.layers[0].bounds.slice();
          for (const l of g.layers) {
            g.bounds = [Math.min(g.bounds[0], l.bounds[0]), Math.min(g.bounds[1], l.bounds[1]),
                        Math.max(g.bounds[2], l.bounds[2]), Math.max(g.bounds[3], l.bounds[3])];
          }
          g.scale = 1;
        }
        g.layers.forEach((l, i) => {
          l.group = g; l.index = i; l.transform = g.transform;
          if (g.transform) l.bounds = g.bounds.slice();
        });
      }
      this.groups = groups;
    },

    // The contract pins the bitmask LAYOUT (bit per tile, row-major, x fastest,
    // 1 = present) but NOT the bit order inside each byte — the one part of the
    // contract meta.json does not state. The builder writes LSB-first
    // (np.packbits(bitorder="little")), and that is the default here.
    //
    // The probe is a safety net for a pyramid built by some other writer.
    // On any level whose entire grid fits in ONE byte — the coarsest (2x2,
    // 1x1) always do — big-order packing leaves the low 8-nbits bits zero and
    // little-order leaves the high ones zero, which tells the two apart.
    // Getting this backwards punches invisible holes in the image, so it is
    // worth the eight lines.
    _detectMsbFirst(levels) {
      for (const lv of levels) {
        if (!lv || !lv.mask || lv.mask.length !== 1) continue;
        const nbits = lv.cols * lv.rows;
        if (nbits <= 0 || nbits >= 8) continue;
        const b = lv.mask[0];
        if (b === 0) continue;                       // no information either way
        const lowZero = (b & ((1 << (8 - nbits)) - 1)) === 0;
        const highZero = (b >>> nbits) === 0;
        if (lowZero && !highZero) return true;
        if (highZero && !lowZero) return false;
      }
      return false;   // LSB-first — the builder's convention
    },

    // ---- which images show --------------------------------------------------
    // The viewer's imageLayerName stays the one switch for "is an image on":
    // null shows nothing, whatever this module's stack says. When it names an
    // image that is in the stack, the whole stack shows; when it names one
    // that is not (the field was set directly, as the tests and some callers
    // do), that image shows alone.
    _shownGroups(primaryName) {
      const g = this.groupOf(primaryName);
      if (!g) return new Set();
      return this.stack.has(g.id) ? new Set(this.stack) : new Set([g.id]);
    },

    // The image the header names: the topmost one that is on.
    primary() {
      let top = null;
      for (const g of this.groups) if (this.stack.has(g.id)) top = g;
      return top ? top.id : null;
    },
    isGroupOn(id) { return this.stack.has(id); },
    visibleGroupIds() { return this.groups.filter(g => this.stack.has(g.id)).map(g => g.id); },

    // Show exactly this image (or none). A LAYER's name shows its image with
    // that channel alone: a caller that names a layer means that one layer.
    // Returns the image id, or null.
    show(name) {
      const g = this.groupOf(name);
      this.stack = new Set(g ? [g.id] : []);
      if (g && g.kind === "fluorescence" && g.id !== name && g.layers.length > 1) {
        for (const l of g.layers) this._chan(l.name).on = l.name === name;
      }
      this._changed("stack");
      return g ? g.id : null;
    },
    setGroupOn(id, on) {
      const g = this.group(id);
      if (!g || this.stack.has(g.id) === !!on) return;
      if (on) this.stack.add(g.id); else this.stack.delete(g.id);
      this._changed("stack");
    },
    // Adopt the viewer's field when it was set without going through show()
    // (a restored session, a test): the stack must describe what is drawn
    // before any panel reads it.
    syncPrimary(primaryName) {
      const g = this.groupOf(primaryName);
      if (!g) { if (this.stack.size) { this.stack = new Set(); this._changed("stack", true); } return; }
      if (!this.stack.has(g.id)) { this.stack = new Set([g.id]); this._changed("stack", true); }
    },

    // Cells Show / Dim / Hide while an image is on screen, applied by the
    // viewer to the cell layers' opacity (the Transcripts tab's vocabulary).
    // Dim keeps segmentation outlines at full strength, which is how a stain
    // is read against its cell boundaries.
    setCells(v) {
      if (!(v in CELL_FACTOR)) return;
      this.cellsChosen = true;
      if (v === this.cells) return;
      this.cells = v;
      this._changed("cells");
    },
    cellOpacityFactor(ctx) {
      if (!ctx || !ctx.active || ctx.view3D || ctx.landscapeActive
          || ctx.geometryMode === "embedding") return 1;
      if (!this._shownGroups(ctx.imageLayerName).size) return 1;
      const f = CELL_FACTOR[this.cells];
      return f === undefined ? 1 : f;
    },

    // ---- per-image and per-channel look ------------------------------------
    // A channel's colour is its own only once somebody chose it (`pinned`: the
    // user, or the file). Until then it is handed out as the channel is
    // switched ON — the first palette colour no visible channel of the image
    // is using — so whatever three markers are up are green, magenta and cyan,
    // not three neighbouring blues because they happen to be channels 28-30.
    _defaultChan(layer) {
      const g = layer.group;
      const solo = !g || g.layers.length === 1;
      let color = layer.colorHint;
      if (!color) {
        if (solo) color = "#ffffff";                 // a lone channel is a grey image
        else if (NUCLEAR_RE.test(layer.label || layer.name)) color = NUCLEAR_COLOR;
        else color = PALETTE[0];
      }
      return { on: this._defaultOn(layer), color: normHex(color) || "#ffffff",
               pinned: !!layer.colorHint || solo || NUCLEAR_RE.test(layer.label || layer.name),
               lo: layer.window[0], hi: layer.window[1], gamma: 1 };
    },
    // The first palette colour free among the image's visible channels (the
    // channel's current one, when that is still free).
    _freeColor(layer) {
      const used = new Set();
      for (const o of layer.group.layers) {
        if (o !== layer && this._chan(o.name).on) used.add(this._chan(o.name).color);
      }
      const cur = this._chan(layer.name).color;
      if (!used.has(cur) && PALETTE.some(c => c.toLowerCase() === cur)) return cur;
      const free = PALETTE.find(c => !used.has(c.toLowerCase()));
      return (free || PALETTE[layer.index % PALETTE.length]).toLowerCase();
    },
    // On by default: what the file marks visible; else the nuclear
    // counterstain; else the first channel.
    _defaultOn(layer) {
      const g = layer.group;
      if (!g || g.layers.length === 1) return true;
      if (g.layers.some(l => l.visibleHint != null)) return layer.visibleHint === true;
      const nuc = g.layers.find(l => NUCLEAR_RE.test(l.label || l.name));
      return layer === (nuc || g.layers[0]);
    },
    _chan(name) {
      let c = this.chan[name];
      if (!c) {
        const layer = this.layer(name);
        c = this.chan[name] = layer ? this._defaultChan(layer)
          : { on: false, color: "#ffffff", pinned: true, lo: 0, hi: 255, gamma: 1 };
      }
      return c;
    },
    _defaultLook() { return { opacity: 1, lo: 0, hi: 1, gamma: 1, saturation: 1 }; },
    _look(id) {
      return this.look[id] || (this.look[id] = this._defaultLook());
    },

    // Read-only views for the panel. Values are in SOURCE units.
    channelState(name) { return { ...this._chan(name) }; },
    channelDefault(name) {
      const layer = this.layer(name);
      return layer ? this._defaultChan(layer) : null;
    },
    groupLook(id) { return { ...this._look(id) }; },
    visibleChannels(id) {
      const g = this.group(id);
      return g ? g.layers.filter(l => this._chan(l.name).on) : [];
    },

    // Change a channel's colour / window / gamma. A redraw.
    setChannel(name, patch) {
      const layer = this.layer(name);
      if (!layer || !patch) return;
      const c = this._chan(name), enc = layer.encoding;
      if (patch.color != null && normHex(patch.color)) { c.color = normHex(patch.color); c.pinned = true; }
      if (patch.gamma != null && Number.isFinite(+patch.gamma)) c.gamma = clamp(+patch.gamma, GAMMA_MIN, GAMMA_MAX);
      let lo = patch.lo != null && Number.isFinite(+patch.lo) ? +patch.lo : c.lo;
      let hi = patch.hi != null && Number.isFinite(+patch.hi) ? +patch.hi : c.hi;
      // Inside what the tiles can express, and never an empty window: the
      // handle being dragged stops one code step short of the other.
      const step = (enc.hi - enc.lo) / 255;
      lo = clamp(lo, enc.lo, enc.hi - step);
      hi = clamp(hi, enc.lo + step, enc.hi);
      if (hi - lo < step) { if (patch.lo != null && patch.hi == null) lo = hi - step; else hi = lo + step; }
      c.lo = lo; c.hi = hi;
      this._changed("look");
    },
    // Switch a channel on or off. A repaint (it changes which tiles are
    // wanted). Returns false when the image already shows MAX_CHANNELS.
    setChannelOn(name, on) {
      const layer = this.layer(name);
      if (!layer) return false;
      const c = this._chan(name);
      if (c.on === !!on) return true;
      if (on && this.visibleChannels(layer.group.id).length >= MAX_CHANNELS) return false;
      if (on && !c.pinned) c.color = this._freeColor(layer);
      c.on = !!on;
      this._changed("channels");
      return true;
    },
    soloChannel(name) {
      const layer = this.layer(name);
      if (!layer) return;
      for (const l of layer.group.layers) this._chan(l.name).on = false;
      const c = this._chan(name);
      if (!c.pinned) c.color = this._freeColor(layer);
      c.on = true;
      this._changed("channels");
    },
    resetChannel(name) {
      const layer = this.layer(name);
      if (!layer) return;
      const c = this._chan(name), d = this._defaultChan(layer);
      c.lo = d.lo; c.hi = d.hi; c.gamma = d.gamma;
      this._changed("look");
    },
    // Percentile window (2nd to 99.8th). Of `hist` when one is given — the
    // panel passes what is on screen (viewHistogram), so Auto fits the window
    // to the region being looked at — else the one the builder computed over
    // every pixel, else from the whole-image histogram.
    autoChannel(name, hist) {
      const layer = this.layer(name);
      if (!layer) return false;
      let w = null;
      const frac = hist ? autoWindowFromHistogram(hist) : null;
      if (frac) w = [codeToValue(layer.encoding, frac[0]), codeToValue(layer.encoding, frac[1])];
      if (!w) w = layer.autoWindow;
      if (!w) {
        const f2 = autoWindowFromHistogram(layer.histogram || this._histCache.get(name));
        if (f2) w = [codeToValue(layer.encoding, f2[0]), codeToValue(layer.encoding, f2[1])];
      }
      if (!w) return false;
      this.setChannel(name, { lo: w[0], hi: w[1] });
      return true;
    },
    setGroupLook(id, patch) {
      if (!this.group(id) || !patch) return;
      const k = this._look(id);
      const num = (v, lo, hi, cur) => (v != null && Number.isFinite(+v)) ? clamp(+v, lo, hi) : cur;
      k.opacity = num(patch.opacity, 0, 1, k.opacity);
      k.gamma = num(patch.gamma, GAMMA_MIN, GAMMA_MAX, k.gamma);
      k.saturation = num(patch.saturation, 0, 2, k.saturation);
      let lo = num(patch.lo, 0, 1, k.lo), hi = num(patch.hi, 0, 1, k.hi);
      if (hi - lo < 1 / 255) { if (patch.lo != null && patch.hi == null) lo = hi - 1 / 255; else hi = lo + 1 / 255; }
      k.lo = clamp(lo, 0, 1 - 1 / 255); k.hi = clamp(hi, 1 / 255, 1);
      this._changed("look");
    },
    resetGroup(id) {
      const g = this.group(id);
      if (!g) return;
      const keep = this._look(id).opacity;
      this.look[id] = { ...this._defaultLook(), opacity: keep };
      for (const l of g.layers) {
        const c = this._chan(l.name), d = this._defaultChan(l);
        c.lo = d.lo; c.hi = d.hi; c.gamma = d.gamma; c.pinned = d.pinned;
        if (d.pinned) c.color = d.color;
      }
      // Hand the unpinned colours out afresh, in channel order.
      const on = g.layers.filter(l => this._chan(l.name).on && !this._chan(l.name).pinned);
      on.forEach(l => { this._chan(l.name).color = ""; });
      on.forEach(l => { this._chan(l.name).color = this._freeColor(l); });
      this._changed("look");
    },

    // What the levels extension sets for one sublayer, cached until the state
    // moves. `key` is a layer name, or "plate:<image id>".
    uniformsFor(key) {
      const hit = this._uCache.get(key);
      if (hit && hit.ver === this._ver) return hit.u;
      let u;
      if (typeof key === "string" && key.startsWith("plate:")) {
        const k = this._look(key.slice(6));
        u = { mode: 2, window: [0, 1], gamma: 1, color: [0, 0, 0], opacity: k.opacity, code: [0, 0], sat: 1 };
      } else {
        const layer = this.layer(key);
        if (!layer) {
          u = { mode: 0, window: [0, 1], gamma: 1, color: [1, 1, 1], opacity: 1, code: [0, 0], sat: 1 };
        } else if (layer.kind === "brightfield") {
          const k = this._look(layer.group.id);
          u = { mode: 0, window: [k.lo, k.hi], gamma: k.gamma, color: [1, 1, 1],
                opacity: k.opacity, code: [0, 0], sat: k.saturation };
        } else {
          const c = this._chan(layer.name), enc = layer.encoding, span = enc.hi - enc.lo;
          u = { mode: 1, window: [(c.lo - enc.lo) / span, (c.hi - enc.lo) / span], gamma: c.gamma,
                color: hexToRgb01(c.color), opacity: this._look(layer.group.id).opacity,
                code: enc.type === "sqrt" ? [enc.s0, enc.s1] : [0, 0], sat: 1 };
        }
      }
      this._uCache.set(key, { ver: this._ver, u });
      return u;
    },

    // What a change costs: "look" is a redraw; "channels" and "stack" change
    // which tiles are wanted and "cells" how the cells are drawn, so they
    // repaint (the viewer does, from its listener).
    _changed(kind, quiet) {
      this._ver++;
      if (kind === "look") this._redraw();
      // A drag is sixty of these a second; one write when it settles.
      clearTimeout(this._saveTimer);
      this._saveTimer = setTimeout(() => { this._saveTimer = null; this._saveState(); }, 250);
      if (quiet) return;
      for (const fn of this._listeners) { try { fn(kind); } catch (e) { console.warn(e); } }
    },
    onChange(fn) {
      if (typeof fn === "function" && !this._listeners.includes(fn)) this._listeners.push(fn);
    },
    _redraw() {
      try {
        const lm = typeof VIEWER !== "undefined" && VIEWER.deck && VIEWER.deck.layerManager;
        if (lm && typeof lm.setNeedsRedraw === "function") lm.setNeedsRedraw("image-levels");
      } catch (e) { /* no deck (tests, teardown): nothing to redraw */ }
    },

    // ---- persistence (per dataset, like the Style settings) ----------------
    _storeKey() { return `viewer.images.${this.datasetName || "_"}`; },
    _saveState() {
      if (typeof STORE === "undefined" || !this.datasetName) return;
      try {
        STORE.set(this._storeKey(), { v: 1, chan: this.chan, look: this.look,
                                      ...(this.cellsChosen ? { cells: this.cells } : {}) });
      } catch (e) { /* storage full or disabled: the session still works */ }
    },
    // Validated, not trusted: localStorage is user-editable, and a pyramid
    // rebuilt with another code has other limits. Which images are ON is not
    // stored — a dataset opens with no image.
    _loadState() {
      if (typeof STORE === "undefined" || !this.datasetName) return;
      let s = null;
      try { s = STORE.get(this._storeKey(), null); } catch (e) { s = null; }
      if (!s || typeof s !== "object") return;
      if (s.cells in CELL_FACTOR) { this.cells = s.cells; this.cellsChosen = true; }
      for (const layer of this.layers) {
        const got = s.chan && s.chan[layer.name];
        if (!got || typeof got !== "object" || layer.kind !== "fluorescence") continue;
        const c = this._chan(layer.name), enc = layer.encoding;
        if (typeof got.on === "boolean") c.on = got.on;
        if (normHex(got.color)) c.color = normHex(got.color);
        if (typeof got.pinned === "boolean") c.pinned = got.pinned;
        if (Number.isFinite(+got.gamma)) c.gamma = clamp(+got.gamma, GAMMA_MIN, GAMMA_MAX);
        const lo = +got.lo, hi = +got.hi;
        if (Number.isFinite(lo) && Number.isFinite(hi) && hi > lo && lo >= enc.lo - 1e-6 && hi <= enc.hi + 1e-6) {
          c.lo = lo; c.hi = hi;
        }
      }
      for (const g of this.groups) {
        const got = s.look && s.look[g.id];
        if (!got || typeof got !== "object") continue;
        const k = this._look(g.id);
        for (const [f, a, b] of [["opacity", 0, 1], ["gamma", GAMMA_MIN, GAMMA_MAX],
                                 ["saturation", 0, 2], ["lo", 0, 1], ["hi", 0, 1]]) {
          if (Number.isFinite(+got[f])) k[f] = clamp(+got[f], a, b);
        }
        if (!(k.hi > k.lo)) { k.lo = 0; k.hi = 1; }
        // No more channels on than the cap, however the stored state got there.
        const on = g.layers.filter(l => this._chan(l.name).on);
        on.slice(MAX_CHANNELS).forEach(l => { this._chan(l.name).on = false; });
      }
      this._ver++;
    },

    // ---- histograms ---------------------------------------------------------
    // 256 counts over the tile CODES of one layer (luminance for a colour
    // picture). From meta when the builder wrote it — exact, over every level-0
    // pixel — else counted here from the coarsest level that is still at least
    // a tile wide.
    histogram(name) {
      const layer = this.layer(name);
      if (!layer) return Promise.resolve(null);
      if (layer.histogram) return Promise.resolve(layer.histogram);
      const hit = this._histCache.get(name);
      if (hit) return Promise.resolve(hit);
      if (typeof document === "undefined" || typeof createImageBitmap !== "function") return Promise.resolve(null);
      const pending = this._histPending || (this._histPending = new Map());
      if (pending.has(name)) return pending.get(name);
      const p = this._countHistogram(layer).then((h) => {
        pending.delete(name);
        if (h) this._histCache.set(name, h);
        return h;
      }, () => { pending.delete(name); return null; });
      pending.set(name, p);
      return p;
    },
    async _countHistogram(layer) {
      const dataset = this.datasetName;
      let L = layer.levels.length - 1;
      while (L > 0 && layer.levels[L] && Math.max(layer.levels[L].width, layer.levels[L].height) < 1024) L--;
      const lv = layer.levels[L];
      if (!lv) return null;
      const hist = new Float64Array(256);
      const cv = document.createElement("canvas");
      const cx = cv.getContext("2d", { willReadFrequently: true });
      for (let y = 0; y < lv.rows; y++) {
        for (let x = 0; x < lv.cols; x++) {
          if (!this._present(layer, L, x, y)) continue;
          let bmp = null;
          try {
            const r = await fetch(this._tileUrl(layer.name, L, x, y));
            if (!r.ok) continue;
            bmp = await createImageBitmap(await r.blob());
          } catch (e) { continue; }
          if (this.datasetName !== dataset) return null;       // the dataset changed underneath
          cv.width = bmp.width; cv.height = bmp.height;
          cx.drawImage(bmp, 0, 0);
          const px = cx.getImageData(0, 0, bmp.width, bmp.height).data;
          if (layer.kind === "brightfield") {
            for (let i = 0; i < px.length; i += 4) {
              hist[(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] + 0.5) | 0]++;
            }
          } else {
            for (let i = 0; i < px.length; i += 4) hist[px[i]]++;
          }
          if (typeof bmp.close === "function") bmp.close();
        }
      }
      return hist;
    },

    // 256 counts over the codes of the pixels ON SCREEN: the tiles the layer is
    // drawing now, cut to the viewport. Read off the bitmaps deck already
    // holds, so it fetches nothing; null when the layer has no tile loaded.
    // (With the view rotated the tiles are counted whole.)
    viewHistogram(name) {
      const layer = this.layer(name);
      const V = typeof VIEWER !== "undefined" ? VIEWER : null;
      const deck = V && V.deck;
      if (!layer || !deck || !deck.layerManager || typeof document === "undefined") return null;
      let tiles = null, box = null;
      try {
        const tl = deck.layerManager.getLayers().find(l => l.id === "pv-img-" + name);
        const ts = tl && tl.state && tl.state.tileset;
        // The tiles being DRAWN: the selected ones once they are in, the
        // coarser stand-ins "best-available" shows until then.
        tiles = ts ? (ts.tiles || []).filter(t => t && t.isVisible && t.content) : null;
        if (!V.rotation2D) box = this._worldBoxToPixels(layer, deck.getViewports()[0].getBounds());
      } catch (e) { return null; }
      if (!tiles || !tiles.length) return null;
      const hist = new Float64Array(256);
      const cv = document.createElement("canvas");
      const cx = cv.getContext("2d", { willReadFrequently: true });
      const S = this.tileSize;
      let counted = 0;
      for (const t of tiles) {
        const bmp = t && t.content, idx = t && t.index;
        if (!bmp || !bmp.width || !idx) continue;
        const k = Math.pow(2, -idx.z);
        const x0 = idx.x * S * k, y0 = idx.y * S * k;
        let sx = 0, sy = 0, sw = bmp.width, sh = bmp.height;
        if (box) {
          sx = Math.max(0, Math.floor((box[0] - x0) / k));
          sy = Math.max(0, Math.floor((box[1] - y0) / k));
          sw = Math.min(bmp.width, Math.ceil((box[2] - x0) / k)) - sx;
          sh = Math.min(bmp.height, Math.ceil((box[3] - y0) / k)) - sy;
        }
        if (sw <= 0 || sh <= 0) continue;
        cv.width = sw; cv.height = sh;
        cx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
        const px = cx.getImageData(0, 0, sw, sh).data;
        if (layer.kind === "brightfield") {
          for (let i = 0; i < px.length; i += 4) {
            hist[(0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2] + 0.5) | 0]++;
          }
        } else {
          for (let i = 0; i < px.length; i += 4) hist[px[i]]++;
        }
        counted += sw * sh;
      }
      return counted ? hist : null;
    },
    // A world bbox [minX, minY, maxX, maxY] as a bbox in the layer's pixels.
    _worldBoxToPixels(layer, b) {
      const A = layer.transform;
      const pts = [[b[0], b[1]], [b[2], b[1]], [b[0], b[3]], [b[2], b[3]]].map(([x, y]) => {
        if (!A) return [x - this.worldOffset[0], y - this.worldOffset[1]];
        const det = A[0][0] * A[1][1] - A[0][1] * A[1][0];
        const dx = x - A[0][2], dy = y - A[1][2];
        return [(A[1][1] * dx - A[0][1] * dy) / det, (A[0][0] * dy - A[1][0] * dx) / det];
      });
      const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    },

    // ---- tiles -------------------------------------------------------------
    // THE one place an image tile URL is built (see the header note).
    // Content cache key, appended to every tile URL. Tiles are served
    // Cache-Control: immutable, which is what removes the revalidation round
    // trip — and which also means a rebuild that writes DIFFERENT bytes to the
    // SAME url is invisible to a browser that already has the old one.
    // Derived from meta rather than from a build timestamp so that an
    // IDENTICAL rebuild keeps every cached tile valid.
    _cacheKey(images) {
      const src = [images && images.codec, images && images.tile_size,
                   images && images.total_tiles, images && images.total_bytes,
                   (images && images.layers || []).length].join("|");
      let h = 2166136261;                       // FNV-1a, 32-bit
      for (let i = 0; i < src.length; i++) {
        h ^= src.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return (h >>> 0).toString(36);
    },

    _tileUrl(layerName, level, x, y) {
      return "/datasets/" + encodeURIComponent(this.datasetName || "")
           + "/images/" + encodeURIComponent(layerName)
           + "/" + level + "/" + x + "_" + y + "." + this.ext
           + (this.cacheKey ? "?v=" + this.cacheKey : "");
    },

    // Blank-tile / out-of-grid test. Near-blank tiles are never written, so
    // this must be consulted BEFORE any fetch: a 404 makes deck.gl's
    // TileLayer call onTileError, whose default is console.error.
    // The out-of-grid guard matters too — the extent clamp can hand back one
    // extra column or row from float rounding at the image edge.
    _present(layer, level, x, y) {
      const lv = layer.levels[level];
      if (!lv) return false;
      if (x < 0 || y < 0 || x >= lv.cols || y >= lv.rows) return false;
      if (!lv.mask) return true;
      const i = y * lv.cols + x;
      const byte = lv.mask[i >> 3];
      if (byte === undefined) return false;
      return lv.msbFirst
        ? ((byte >> (7 - (i & 7))) & 1) === 1
        : ((byte >> (i & 7)) & 1) === 1;
    },

    // Bbox of one tile, in BitmapLayer's [left, bottom, right, top] order.
    // Edge tiles are stored CROPPED (not padded), so the right/bottom extent
    // comes from the level's own pixel dims, and the full texture maps onto
    // the smaller quad.
    //
    // The y order is inverted on purpose. BitmapLayer's mesh puts texCoord
    // (0,0) — the image's FIRST row — at (bounds[0], bounds[3]), and the
    // OrthographicView is flipY:true, so world y grows DOWNWARD on screen.
    // The first image row therefore belongs at the SMALLER world y, i.e. at
    // bounds[3]. Swapping these two would mirror every tile vertically.
    //
    // World coordinates for an untransformed image (world_offset added here).
    // IMAGE PIXELS for a transformed one: its affine is the layer's model
    // matrix, which is also what lets deck select tiles in pixel space.
    _tileBounds(layer, level, x, y) {
      const lv = layer.levels[level];
      const S = this.tileSize;
      const k = Math.pow(2, level);
      const ox = layer.transform ? 0 : this.worldOffset[0];
      const oy = layer.transform ? 0 : this.worldOffset[1];
      const wpx = lv ? lv.width : (x + 1) * S;
      const hpx = lv ? lv.height : (y + 1) * S;
      const x0 = ox + x * S * k;
      const y0 = oy + y * S * k;
      const x1 = ox + Math.min((x + 1) * S, wpx) * k;
      const y1 = oy + Math.min((y + 1) * S, hpx) * k;
      return [x0, y1, x1, y0];
    },

    _fetchTile(layer, level, x, y, signal) {
      const url = this._tileUrl(layer.name, level, x, y);
      this._inflight++;
      this._lastActivity = Date.now();
      const done = (v) => {
        if (this._inflight > 0) this._inflight--;
        this._lastActivity = Date.now();
        return v;
      };
      let p;
      try {
        p = fetch(url, signal ? { signal } : undefined);
      } catch (e) {
        return Promise.resolve(done(null));
      }
      return Promise.resolve(p)
        .then(r => (r && r.ok && typeof r.blob === "function") ? r.blob() : null)
        // createImageBitmap decodes off the main thread and hands deck.gl
        // something it can upload directly. Where fetch exists but
        // createImageBitmap does not, the blob itself is passed on.
        .then(b => (b && typeof createImageBitmap === "function") ? createImageBitmap(b) : b)
        .then(done, (e) => done(null));
    },

    // ---- layer construction ------------------------------------------------
    buildLayers(ctx) {
      if (!this.layers.length) return [];
      const d = ctx && ctx.d;
      // Guarded feature detection on the vendored deck.gl globals: the .cjs
      // test harnesses stub only a handful of layer classes, so an unguarded
      // `new d.TileLayer(...)` would throw there.
      if (!d || !d.TileLayer || !d.BitmapLayer) return [];
      // Every context in which the pyramid cannot be shown at all. The layers
      // are still built (ids must persist) — only `visible` changes.
      const canShow = !!ctx.active
        && !ctx.view3D
        && !ctx.landscapeActive
        && ctx.geometryMode !== "embedding";
      const cs = ctx.cs;
      const rotM = ctx.rotM;
      const shown = canShow ? this._shownGroups(ctx.imageLayerName) : new Set();
      const ext = levelsExtension(d);
      const extensions = ext ? [ext] : [];
      const isOn = (g, layer) => shown.has(g.id)
        && (g.kind === "brightfield" || this._chan(layer.name).on);
      let nVisible = 0;
      for (const g of this.groups) for (const l of g.layers) if (isOn(g, l)) nVisible++;
      // deck keeps 5 viewports of tiles per layer by default. Shared out over
      // every visible layer instead, with a floor that still covers a pan.
      const cacheSize = nVisible > 2 ? Math.max(48, Math.round(CACHE_TILES / nVisible)) : null;
      const out = [];
      for (const g of this.groups) {
        const modelMatrix = g.transform ? composeAffine(rotM, g.transform) : rotM;
        const w0 = g.layers[0].width, h0 = g.layers[0].height;
        // Level selection is `ceil(zoom) + zoomOffset` on the VIEW's zoom; an
        // image whose pixel is `scale` world units needs that many octaves
        // more (or fewer) to land on the level whose texel is a screen pixel.
        const zoomOffset = g.transform ? Math.ceil(Math.log2(g.scale) - 1e-9) : 0;
        if (g.kind === "fluorescence" && d.SolidPolygonLayer) {
          const b = g.transform ? [0, 0, w0, h0] : g.bounds;
          out.push(new d.SolidPolygonLayer({
            id: "pv-imgplate-" + g.id,
            data: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]]]],
            getPolygon: (p) => p,
            getFillColor: [0, 0, 0, 255],
            visible: shown.has(g.id),
            opacity: 1.0,
            pickable: false,
            modelMatrix,
            coordinateSystem: cs,
            extensions,
            pvimKey: "plate:" + g.id,
          }));
        }
        for (const layer of g.layers) {
          const visible = isOn(g, layer);
          const additive = g.kind === "fluorescence";
          out.push(new d.TileLayer({
            id: "pv-img-" + layer.name,
            tileSize: this.tileSize,
            extent: g.transform ? [0, 0, w0, h0] : layer.bounds,
            minZoom: layer.minZ,
            maxZoom: layer.maxZ,   // deck CLAMPS to it instead of requesting above native res
            zoomOffset,
            maxRequests: 6,
            ...(cacheSize ? { maxCacheSize: cacheSize } : {}),
            // motion.js writes initialViewState every spring frame during a
            // camera fit; without a debounce the tileset re-selects on each one.
            debounceTime: 100,
            refinementStrategy: "best-available",
            visible,
            opacity: 1.0,
            // MANDATORY. Every image layer is background imagery, and
            // _cellIndexFromPick's fallthrough would otherwise turn a tile pick
            // into a bogus cell index in the hover tooltip and in the
            // Colocalization reference picker.
            pickable: false,
            modelMatrix,           // 2D presentation rotation (· the image's affine); the tileset inverts it for tile selection
            coordinateSystem: cs,
            onTileError: (err) => this._warnOnce(`image tile request failed for ${layer.name}: ${err && err.message ? err.message : err}`),
            // Flipping `visible` must reload this layer's tiles, because the
            // getTileData below refuses to fetch while the layer is hidden.
            // In the vendored bundle, TileLayer.updateState treats
            // updateTriggersChanged.getTileData as tileset.reloadAll(), so the
            // tiles skipped while hidden are re-requested on activation. The
            // layer object itself is never dropped from the array, so its id and
            // its GPU textures survive — only the tile data is re-fetched, and
            // that comes back off the browser's immutable cache.
            updateTriggers: { getTileData: visible },
            getTileData: ({ index, signal }) => {
              if (!index) return null;
              // A hidden layer must not fetch. deck.gl's `visible` only skips
              // DRAWING and PICKING — updateState and renderLayers still run for
              // an invisible layer, so without this every hidden image layer
              // downloads a full viewport of tiles it can never show — for a
              // multi-channel stain, once per channel.
              if (!visible) return null;
              const level = -index.z;
              if (!(level >= 0) || !layer.levels[level]) return null;
              // Blank-tile skip, BEFORE any fetch (see _present).
              if (!this._present(layer, level, index.x, index.y)) return null;
              return this._fetchTile(layer, level, index.x, index.y, signal);
            },
            renderSubLayers: (props) => {
              const idx = props && props.tile && props.tile.index;
              if (!props || !props.data || !idx) return null;
              const level = -idx.z;
              if (!(level >= 0) || !layer.levels[level]) return null;
              return new d.BitmapLayer(props, {
                data: null,
                image: props.data,
                bounds: this._tileBounds(layer, level, idx.x, idx.y),
                modelMatrix,
                coordinateSystem: cs,
                pickable: false,
                extensions,
                pvimKey: layer.name,
                ...(additive ? { parameters: BLEND_ADD } : {}),
              });
            },
          }));
        }
      }
      return out;
    },

    // ---- readiness gate ----------------------------------------------------
    // Screenshot / thumbnail capture raises useDevicePixels, which resizes the
    // drawing buffer and therefore changes which tiles the layer wants. The
    // single onAfterRender gate is not enough on its own: it fires on the
    // frame that still shows blank or stale tiles.
    //
    // Resolves once nothing is in flight AND has stayed that way for longer
    // than `debounceTime`, so a request the tileset has queued but not yet
    // issued still counts as "not idle".
    async waitIdle(timeoutMs = 8000) {
      if (!this.layers.length) return;
      const QUIET_MS = 250;              // > debounceTime (100 ms)
      const STEP_MS = 30;
      const deadline = Date.now() + Math.max(0, timeoutMs);
      let quietSince = Date.now();
      for (;;) {
        if (this._inflight > 0) quietSince = Date.now();
        else if (Date.now() - Math.max(quietSince, this._lastActivity) >= QUIET_MS) return;
        if (Date.now() >= deadline) return;
        await new Promise(r => setTimeout(r, STEP_MS));
      }
    },

    _warnOnce(msg) {
      if (!this._warned) this._warned = new Set();
      if (this._warned.has(msg)) return;
      this._warned.add(msg);
      try { console.warn("PVImageTiles: " + msg); } catch (e) {}
    },
  };

  PVImageTiles._warned = new Set();
  PVImageTiles._lib = {
    MAX_CHANNELS, CACHE_TILES, GAMMA_MIN, GAMMA_MAX, CELL_FACTOR, PALETTE, NUCLEAR_COLOR, NUCLEAR_RE,
    LEVELS_INJECT, BLEND_ADD, makeEncoding, decodeFrac, encodeFrac, codeToValue, valueToCode,
    autoWindowFromHistogram, composeAffine, affineBounds, validAffine, hexToRgb01, normHex,
    b64ToBytes,
  };
  // window in the browser (same convention as motion.js); globalThis is the
  // fallback for the .cjs harnesses, whose vm sandbox may have no `window`.
  if (typeof window !== "undefined") window.PVImageTiles = PVImageTiles;
  else if (typeof globalThis !== "undefined") globalThis.PVImageTiles = PVImageTiles;
})();
