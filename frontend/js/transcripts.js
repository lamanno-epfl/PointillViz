// PointillViz — transcripts overlay (meta.transcripts, format TXB1) and the
// Transcripts tab.
//
// Molecules are a SECOND point cloud drawn over the cells, never a property of
// a cell: this module owns the pv-tx-* layer family the way imagetiles.js owns
// pv-img-*, and never calls VIEWER.setPaint. Two sources, one family:
//   pv-tx-g-<gene>  one ScatterplotLayer per selected gene (<= 12), fed by ONE
//                   Range prefix of genes.bin. Records are stored in a fixed
//                   random priority order, so any prefix is a uniform
//                   subsample of that gene. Every molecule (up to GENE_CAP) is
//                   loaded at once — a pyramid would drop a rare gene when
//                   zoomed out — and each frame draws the prefix the zoom has
//                   room for (frameLook): all of them once zoomed in.
//   pv-tx-all       one TileLayer over the nested random pyramid tiles/L<L>/,
//                   neutral colour, the selected genes left out of it (they
//                   are drawn in colour, on top, by their own layers).
//
// On-disk contract (backend/transcripts.py), little-endian:
//   genes.bin  6 B {u16 qx, u16 qy, u8 qv, u8 flags}; gene g starts at record
//              sum(gene_counts[:g]); x = quant.x0 + qx/65535 * (x1 - x0)
//   tile       8 B {u16 qx, u16 qy, u16 gene, u8 qv, u8 flags}; headerless,
//              x = quant.x0 + tx*side + qx/65535 * side, side = t0 * 2^L
//   flags      bit0 assigned to a cell, bit1 control probe
// Positions are decoded RELATIVE to the quant origin, and every layer carries
// one modelMatrix = rotation · translate(quant origin + world_offset). deck's
// TileLayer grid starts at 0 in model space, so this is what lines the
// pyramid up with its tile indices without a matrix per tile (the quant
// origin is in general not a multiple of t0).
//
// Colour follows the fluorescence convention, not the cell palettes: bright
// "emission" colours added onto a dark ground (a glowing spot that keeps the
// gene's literal colour in its core), drawn OVER a light ground — the light
// theme (with deep "ink" colours) or a brightfield image such as H&E — where
// added light would wash out to white.
(function () {
  "use strict";

  const GENE_CAP = 2000000;         // records per gene = one 12 MB Range request
  const MAX_GENES = 12;
  const POINT_BUDGET = 2500000;     // pyramid points drawn at once, every tile together
  // Glow draws a disc ~2.6x the core radius, so its budget is set by fragments:
  // ~1.5e8 per frame suits a discrete GPU.
  const FRAG_BUDGET = 1.5e8;
  const TILE_PX = 512;              // a level is shown while one tile spans 256-512 CSS px
  const GLOW_MIN_PX = 1.5;          // below this core radius a halo only blurs the dot
  const Q = 65535;
  // deck draws layer opacity as opacity^(1/2.2): Dim's 0.1 on the default 0.85
  // lands at alpha ~0.33 per cell. Overlapping cells at the fit zoom stack back
  // towards opaque, which is why Dim also greys them (MUTE below).
  const CELL_FACTOR = { show: 1, dim: 0.1, hide: 0 };

  // Fluorophore-like, most distinct first (green, magenta, cyan, yellow, ...).
  // Dark: light and saturated, since they are ADDED onto near-black. Light: the
  // same hues darkened to ink. Neither reuses HC_COLORS, whose #000075/#800000
  // vanish when added onto black and #fffac8/#fabed4 vanish on cream.
  const PALETTE = {
    dark: ["#3DF57A", "#FF4FD8", "#3CD7FF", "#FFE03D", "#FF8C2E", "#8A94FF",
           "#FF5050", "#B8FF3D", "#C586FF", "#2EF0C4", "#FFA8CF", "#A9E4FF"],
    light: ["#0A8C43", "#B0158E", "#0879A0", "#8E7000", "#C2500A", "#3344C4",
            "#C21E2A", "#4E8700", "#6D34C6", "#067C68", "#C83F78", "#2C6389"],
  };
  // "All transcripts" is a quiet neutral haze under the selected genes.
  const NEUTRAL = { dark: [150, 162, 180, 130], light: [84, 94, 110, 140] };
  // Glow profile per ground: `core` is the solid core as a fraction of the drawn
  // radius, `halo` the peak alpha of the falloff around it. `target` is the
  // alpha allowed to pile up per pixel where a layer is densest (its p90):
  // added light saturates to white above ~1, ink turns into a solid carpet.
  // The selected genes SHARE the target (each gets target/n): co-localised
  // genes at target/sqrt(n) would still overlap, and two added colours read
  // as white. The neutral haze gets 60%.
  const LOOK = {
    dark:  { core: 0.36, halo: 0.5,  target: 0.5 },
    light: { core: 0.6,  halo: 0.22, target: 0.8 },
  };
  const HAZE_TARGET = 0.6;
  // The views that never draw transcripts (see _viewBlock), as the header
  // toggle's title, its toast and the tab's note word them.
  const BLOCK_NOTE = {
    "3d": "not drawn in the 3D view (2D only)",
    embedding: "not drawn in the embedding view — switch back to spatial",
    landscape: "not drawn in the Expression Landscape",
  };
  // All six blend fields, always: luma 9.0 only switches blending on when an
  // operation is given, and every factor left out defaults to one/zero —
  // alpha would be overwritten and the cells underneath would show holes.
  // Dark adds light (colour src-alpha/one) AND adds alpha (one/one), which
  // keeps the premultiplied canvas valid: sum(rgb*a) never exceeds sum(a),
  // so the screen, the PNG export and the transparent export agree.
  // Light is ordinary "over" blending. Both skip the depth test: transcripts
  // sit at z = 0 like the cells and must never be occluded by them.
  const BLEND = {
    dark: {
      blendColorOperation: "add", blendColorSrcFactor: "src-alpha", blendColorDstFactor: "one",
      blendAlphaOperation: "add", blendAlphaSrcFactor: "one", blendAlphaDstFactor: "one",
      depthWriteEnabled: false, depthCompare: "always",
    },
    light: {
      blendColorOperation: "add", blendColorSrcFactor: "src-alpha", blendColorDstFactor: "one-minus-src-alpha",
      blendAlphaOperation: "add", blendAlphaSrcFactor: "one", blendAlphaDstFactor: "one-minus-src-alpha",
      depthWriteEnabled: false, depthCompare: "always",
    },
  };

  // ---- pure helpers (exported on PVTranscripts._lib for the tests) ---------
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
    } catch (e) { /* a bad mask must never break the viewer */ }
    return null;
  }

  function hexRgb(hex) {
    const h = String(hex).replace("#", "");
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }

  function fmtN(n) {
    if (typeof fmtCells === "function") return fmtCells(n);
    return n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "K" : String(n);
  }

  // Depth as a percentage with the precision its log grid needs (1.02%,
  // 12.3%, 100%) — the Depth replay steps are ~2.3% apart in ratio.
  function fmtDepth(p) {
    const v = 100 * p;
    return (v >= 99.95 ? "100" : v >= 10 ? v.toFixed(1) : v.toFixed(2)) + "%";
  }

  function esc(s) {
    if (typeof escapeHtml === "function") return escapeHtml(s);
    return String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // genes.bin records -> Float32 xyz relative to the quant origin, dropping
  // qv < qvMin. Two passes (count, then fill) so the output is exact-sized.
  function decodeGenes(u8, n, qvMin, sx, sy) {
    const u16 = new Uint16Array(u8.buffer, u8.byteOffset, (n * 6) >> 1);
    let m = 0;
    if (qvMin > 0) { for (let i = 0; i < n; i++) if (u8[6 * i + 4] >= qvMin) m++; }
    else m = n;
    const pos = new Float32Array(3 * Math.max(1, m));
    let w = 0;
    for (let i = 0; i < n; i++) {
      if (u8[6 * i + 4] < qvMin) continue;
      pos[w] = u16[3 * i] * sx;
      pos[w + 1] = u16[3 * i + 1] * sy;
      w += 3;
    }
    return { pos, count: m };
  }

  // One pyramid tile -> Float32 xyz relative to the quant origin. Keeps the
  // file's priority order, so a prefix of the result is still a uniform
  // subsample of what passed the filter. `sel` (Uint8Array over gene ids)
  // drops the selected genes, which their own layers already draw in colour;
  // control probes are left out of the neutral haze.
  function decodeTile(u8, n, qvMin, side, ox, oy, sel) {
    const u16 = new Uint16Array(u8.buffer, u8.byteOffset, n * 4);
    const keep = (i) => u8[8 * i + 6] >= qvMin && !(u8[8 * i + 7] & 2)
      && !(sel && sel[u16[4 * i + 2]]);
    let m = 0;
    for (let i = 0; i < n; i++) if (keep(i)) m++;
    const pos = new Float32Array(3 * Math.max(1, m));
    const s = side / Q;
    let w = 0;
    for (let i = 0; i < n; i++) {
      if (!keep(i)) continue;
      pos[w] = ox + u16[4 * i] * s;
      pos[w + 1] = oy + u16[4 * i + 1] * s;
      w += 3;
    }
    return { pos, count: m };
  }

  // Share of each visible tile to draw so the whole viewport stays in budget.
  function drawFraction(sum, budget) {
    return sum > budget ? budget / sum : 1;
  }

  function pointBudget(glow, radiusPx) {
    if (!glow) return POINT_BUDGET;
    const byFrag = Math.floor(FRAG_BUDGET / (Math.PI * radiusPx * radiusPx));
    return Math.max(250000, Math.min(POINT_BUDGET, byFrag));
  }

  // Alpha one dot deposits, in CSS px², for the shader's profile (numeric
  // integral over the drawn disc of radius R).
  function profileArea(glow, core, halo, R) {
    if (!glow) return Math.PI * R * R;
    const N = 64;
    let a = 0;
    for (let i = 0; i < N; i++) {
      const r = (i + 0.5) / N;
      const t = Math.min(1, Math.max(0, (r - core) / (1 - core)));
      const h = halo * (1 - t) * (1 - t);
      a += Math.max(r <= core ? 1 : 0, h) * 2 * Math.PI * r / N;
    }
    return a * R * R;
  }

  // Thinning: where a layer's dots pile up (density in points per world unit²,
  // its 90th percentile) the expected alpha per pixel is density/ppu² · area.
  // Above `target` only a PREFIX of the layer is drawn — records are in random
  // priority order, so that is a uniform subsample, and the densest regions
  // reach full colour instead of saturating to white. Dimming the dots instead
  // does not work: at a dense gene's fit-zoom density each dot would add less
  // than one step of an 8-bit framebuffer and simply vanish. Evaluated per
  // frame in the glow extension's draw(), so zooming back in brings every dot
  // back with no repaint.
  function thinFraction(density, ppu, area, target) {
    if (!(density > 0) || !(ppu > 0) || !(area > 0)) return 1;
    const stack = density / (ppu * ppu) * area;
    return stack > target ? target / stack : 1;
  }

  // Level of detail for one frame. As the dots get denser the halo fades
  // first (every dot kept; halos are what pile up, and at the fit zoom they
  // only blur), then the layer is thinned to a prefix. So a zoomed-in view
  // glows, and the fit zoom shows small crisp dots — twice as many of them as
  // a full halo would leave room for. Halo alpha only adds outside the core,
  // so the deposited area is linear in the halo factor.
  function frameLook(density, ppu, coreArea, glowArea, target) {
    const S = (density > 0 && ppu > 0) ? density / (ppu * ppu) : 0;   // dots per CSS px²
    if (!(S * glowArea > target)) return { halo: 1, frac: 1 };
    let halo = 0;
    if (glowArea > coreArea * 1.001 && S * coreArea < target) {
      halo = Math.min(1, (target / (S * coreArea) - 1) / (glowArea / coreArea - 1));
    }
    const area = coreArea + halo * (glowArea - coreArea);
    return { halo, frac: thinFraction(density, ppu, area, target) };
  }

  // 90th percentile of the per-bin density over the occupied bins of a
  // 128-bin grid (points per world unit²).
  function densityP90(pos, count, spanX, spanY) {
    if (!(count > 0)) return 0;
    const G = 128;
    const bin = Math.max(spanX, spanY, 1) / G;
    const gx = Math.max(1, Math.ceil(spanX / bin)), gy = Math.max(1, Math.ceil(spanY / bin));
    const h = new Uint32Array(gx * gy);
    const inv = 1 / bin;
    // No Math.* in the loop: positions are >= 0 (quant-relative), so a
    // truncation plus one clamp is the floor.
    for (let i = 0; i < count; i++) {
      let x = (pos[3 * i] * inv) | 0, y = (pos[3 * i + 1] * inv) | 0;
      if (x >= gx) x = gx - 1; else if (x < 0) x = 0;
      if (y >= gy) y = gy - 1; else if (y < 0) y = 0;
      h[y * gx + x]++;
    }
    return p90Nonzero(h) / (bin * bin);
  }

  function p90Nonzero(arr) {
    const nz = [];
    for (let i = 0; i < arr.length; i++) if (arr[i] > 0) nz.push(arr[i]);
    if (!nz.length) return 0;
    nz.sort((a, b) => a - b);
    return nz[Math.min(nz.length - 1, Math.floor(0.9 * nz.length))];
  }

  // ---- depth (the Depth replay, frontend/js/depthReplay.js) ------------------
  // Depth p keeps the molecules a p-times-shallower run would have detected.
  // Every record list is in ONE seeded random priority order (genes.bin runs
  // and pyramid tiles alike), so "the first ceil(p*n) molecules" IS a uniform
  // p-subsample, and depths nest: the molecules at 5% are among those at 10%.
  //
  // Composition with the zoom thinning (frameLook) — defined, not incidental:
  // both are prefixes of the same order, so the screen draws the SHORTER one.
  // The thinning is evaluated on the depth-cut layer (its density is p times
  // the full layer's), so the canvas at depth p is exactly what this viewer
  // would draw for a dataset sequenced p times as deep:
  //     drawn(p, zoom) = cut(p) · min(1, target / (p · stack(zoom)))
  //                    = n · min(p, f(zoom))          f = the full-depth fraction
  // Below f(zoom) every molecule at depth p is drawn (and the halo comes back
  // as the dots thin out); above it the zoom's budget decides and further depth
  // changes nothing on screen, only the per-dot ratio. At the fit zoom of a
  // gene with many molecules f is small, so a depth replay develops when
  // zoomed in.
  //
  // QV. The cut is over the RAW record order — sequencing depth thins every
  // molecule and the QV floor applies afterwards — so the depth set of a
  // QV-filtered gene is the passing records among the first ceil(p*n) raw
  // ones. `cum[b]` counts those among raw records [0, b*CUT_BLOCK), so one
  // lookup plus at most CUT_BLOCK - 1 byte reads answer any prefix.
  const CUT_BLOCK = 1024;
  function qvPrefixTable(u8, k, qvMin) {
    const nb = Math.floor(k / CUT_BLOCK);
    const cum = new Uint32Array(nb + 1);
    let c = 0;
    for (let b = 0; b < nb; b++) {
      const end = (b + 1) * CUT_BLOCK;
      for (let i = b * CUT_BLOCK; i < end; i++) if (u8[6 * i + 4] >= qvMin) c++;
      cum[b + 1] = c;
    }
    return cum;
  }
  // Passing records among raw records [0, R) (R <= the table's k).
  function qvPrefixCount(u8, cum, R, qvMin) {
    const b = Math.min(cum.length - 1, Math.floor(R / CUT_BLOCK));
    let c = cum[b];
    for (let i = b * CUT_BLOCK; i < R; i++) if (u8[6 * i + 4] >= qvMin) c++;
    return c;
  }
  // Records of a pyramid tile at level L that lie within depth p: level L
  // holds the first 4^-L of the global order, so depth p keeps the fraction
  // min(1, p * 4^L) of the tile — again a prefix (the exact count is a
  // hypergeometric draw with this expectation; the prefix IS the sample).
  function tileDepthFraction(p, L) {
    return p >= 1 ? 1 : Math.min(1, p * Math.pow(4, L));
  }
  // While the depth moves (a replay plays or is scrubbed) the dot counts change
  // every frame and a refresh can fall between a depth and the frame that
  // draws it: they are left out, and stated once the depth has been still
  // this long. Three frames at 60 Hz with room to spare.
  const DEPTH_SETTLE_MS = 250;

  // rotM (column-major, or null) · translate(X, Y)
  function composeModelMatrix(rotM, X, Y) {
    const R = rotM || [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const out = Array.from(R);
    for (let r = 0; r < 4; r++) out[12 + r] = R[r] * X + R[4 + r] * Y + R[12 + r];
    return out;
  }

  // ---- glow: one LayerExtension, used by every pv-tx point layer -----------
  // Injected at fs:DECKGL_FILTER_COLOR, where the ScatterplotLayer has set
  // geometry.uv (length 1 at the drawn rim). The core keeps the literal colour
  // at full alpha; the halo is the same colour at falling alpha, so glow never
  // shifts a gene's hue (no white-hot centre). Crisp = the plain disc.
  // The same extension thins: draw() cuts the model's instance count to the
  // kept prefix (records are in priority order, so the prefix is the sample),
  // and the vertex shader also moves any instance at or past txKeep outside
  // the clip volume (gl_InstanceID is the record's row) as a backstop.
  // Uniforms are written into params.uniforms in draw(): in deck 9.0.36 the
  // extension draw() runs first and ScatterplotLayer.draw() then hands the
  // same object to model.setUniforms().
  const GLOW_INJECT = {
    "vs:#decl": "uniform float txKeep;\n",
    "vs:DECKGL_FILTER_GL_POSITION": `
      if (float(gl_InstanceID) >= txKeep) position = vec4(0.0, 0.0, -2.0, 1.0);
    `,
    "fs:#decl": "uniform float txGlow;\nuniform float txCore;\nuniform float txHalo;\nuniform float txAA;\nuniform float txGain;\n",
    "fs:DECKGL_FILTER_COLOR": `
      if (txGlow > 0.5) {
        float txR = length(geometry.uv);
        float txC = 1.0 - smoothstep(txCore - txAA, txCore + txAA, txR);
        float txT = clamp((txR - txCore) / max(1.0 - txCore, 0.001), 0.0, 1.0);
        float txH = txHalo * (1.0 - txT) * (1.0 - txT);
        color.a *= max(txC, txH) * txGain;
      } else {
        color.a *= txGain;
      }
    `,
  };
  let _Glow = null, _GlowBase = null, _glowInstance = null;
  function glowExtension(d) {
    if (!d || typeof d.LayerExtension !== "function") return null;
    if (_glowInstance && _GlowBase === d.LayerExtension) return _glowInstance;
    class PVTxGlow extends d.LayerExtension {
      getShaders() { return { inject: GLOW_INJECT }; }
      draw(params) {
        const p = this.props;
        const vp = this.context && this.context.viewport;
        let z = vp ? vp.zoom : 0;
        if (Array.isArray(z)) z = z[0];
        const ppu = Math.pow(2, Number.isFinite(z) ? z : 0);
        const I = p.txIntensity > 0 ? p.txIntensity : 1;
        const n = (p.data && p.data.length) || 0;
        const rc = (p.radiusScale || 1) * p.txCore;
        const coreArea = Math.PI * rc * rc;
        // Depth replay: the layer's records within the current depth — a
        // prefix of the same random order — and the density that prefix has.
        // A plain function call returning n while no replay is running.
        let cut = n;
        if (typeof p.txDepthCut === "function") {
          const c = +p.txDepthCut(this.id, n, p);
          if (Number.isFinite(c)) cut = Math.max(0, Math.min(n, Math.round(c)));
        }
        const density = n > 0 ? p.txDensity * (cut / n) : 0;
        // Intensity scales both the alpha and how many dots may pile up.
        const look = frameLook(density, ppu, coreArea,
          p.txGlow > 0.5 ? Math.max(coreArea, p.txArea) : coreArea, p.txTarget * I);
        const keep = look.frac >= 1 ? cut : Math.ceil(cut * look.frac);
        // Issue ONLY the kept prefix. The txKeep cut alone would still run the
        // vertex shader for every loaded molecule — far more instances than the
        // dots drawn at the fit zoom. Layer._postUpdate resets the count on a
        // data update; the next draw cuts it again.
        const model = this.state && this.state.model;
        if (model && model.isInstanced && typeof model.setInstanceCount === "function") {
          const all = typeof this.getNumInstances === "function" ? this.getNumInstances() : n;
          model.setInstanceCount(Math.min(keep, all));
        }
        const u = params && params.uniforms;
        if (!u) return;
        u.txKeep = keep;
        u.txGlow = p.txGlow;
        u.txCore = p.txCore;
        u.txHalo = p.txHalo * look.halo;
        u.txAA = 0.75 / Math.max(1, p.radiusScale || 1);   // ~1.5 px antialiased core edge
        u.txGain = Math.min(4, I);
        if (typeof p.txOnDraw === "function") p.txOnDraw(this.id, keep, n, cut);
      }
    }
    PVTxGlow.extensionName = "PVTxGlow";
    PVTxGlow.defaultProps = {
      txGlow: 0, txCore: 1, txHalo: 0, txArea: 0, txDensity: 0, txTarget: 1, txIntensity: 1,
      txOnDraw: { type: "function", value: null, compare: false },
      // Read at DRAW time, like the zoom: a depth change is a redraw, never a
      // repaint or a data update (see PVTranscripts.setDepth).
      txDepthCut: { type: "function", value: null, compare: false },
      txTileL: 0, txTileN: 0,
    };
    _Glow = PVTxGlow;
    _GlowBase = d.LayerExtension;
    _glowInstance = new PVTxGlow();   // ONE instance: a new one per repaint would re-link the shader
    return _glowInstance;
  }

  // ---- Cells Dim: a hue-free grey context under the dots ---------------------
  // Opacity alone keeps the categorical hue, and at the fit zoom overlapping
  // dimmed cells stack back to near-opaque, where a cell type's colour can be
  // mistaken for a gene's. So Dim also maps every cell colour onto one
  // grey ramp [lo, hi] by its luminance (the tissue's structure survives, its
  // hues do not): dark greys on a dark ground, light greys on a light one.
  // Attached ONLY while Dim is in effect; Show draws the cells as painted.
  // Order 0 runs before deck's picking filter (order 99), so hover still works.
  const MUTE = { dark: [0.12, 0.36], light: [0.56, 0.86] };
  const MUTE_INJECT = {
    "fs:#decl": "uniform float txMuteLo;\nuniform float txMuteHi;\n",
    "fs:DECKGL_FILTER_COLOR": `
      color.rgb = vec3(mix(txMuteLo, txMuteHi, dot(color.rgb, vec3(0.2126, 0.7152, 0.0722))));
    `,
  };
  let _muteInstance = null, _MuteBase = null;
  function muteExtension(d) {
    if (!d || typeof d.LayerExtension !== "function") return null;
    if (_muteInstance && _MuteBase === d.LayerExtension) return _muteInstance;
    class PVTxCellMute extends d.LayerExtension {
      getShaders() { return { inject: MUTE_INJECT }; }
      draw(params) {
        const u = params && params.uniforms;
        if (!u) return;
        u.txMuteLo = this.props.txMuteLo;
        u.txMuteHi = this.props.txMuteHi;
      }
    }
    PVTxCellMute.extensionName = "PVTxCellMute";
    PVTxCellMute.defaultProps = { txMuteLo: MUTE.dark[0], txMuteHi: MUTE.dark[1] };
    _MuteBase = d.LayerExtension;
    _muteInstance = new PVTxCellMute();
    return _muteInstance;
  }
  // The same ramp on the CPU, for colours that never reach a shader hook
  // (the Genes → Density heatmap's colour range).
  function muteRgb(rgb, lo, hi) {
    const l = (0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2]) / 255;
    const g = Math.round(255 * (lo + (hi - lo) * l));
    return [g, g, g];
  }

  // The pyramid TileLayer, with a per-frame point budget. renderLayers() runs
  // on every viewport change (TileLayer.shouldUpdateState is somethingChanged),
  // so it is where the visible tile set is known; getSubLayerPropsByTile()
  // then hands each tile a prefix of its points. The data wrapper for a given
  // prefix length is cached, and it shares the tile's one {value, size}
  // position descriptor, so re-cutting a tile never re-uploads its buffer
  // (Attribute.setBinaryValue short-circuits on the same descriptor).
  let _TxTile = null, _TxTileBase = null;
  function tileLayerClass(d, TX) {
    if (_TxTile && _TxTileBase === d.TileLayer) return _TxTile;
    const Base = d.TileLayer;
    class PVTxTileLayer extends Base {
      renderLayers() {
        TX._frameBudget(this.state && this.state.tileset);
        const r = Base.prototype.renderLayers;
        return typeof r === "function" ? r.call(this) : [];
      }
      getSubLayerPropsByTile(tile) { return TX._tileSubProps(tile); }
    }
    PVTxTileLayer.layerName = "PVTxTileLayer";
    _TxTile = PVTxTileLayer;
    _TxTileBase = Base;
    return PVTxTileLayer;
  }

  const EMPTY_DATA = { length: 0, attributes: { getPosition: { value: new Float32Array(3), size: 3 } } };

  const PVTranscripts = {
    // ---- state -------------------------------------------------------------
    datasetName: null,
    tx: null,                   // meta.transcripts
    genes: [], counts: [], ctrl: [],
    geneOffsets: null,          // Float64Array(nGenes + 1), in records
    _lcIndex: null,             // lower-case name -> gene id (first of each case-fold group)
    _exactIndex: null,          // exact name -> gene id
    quant: null, spanX: 1, spanY: 1,
    origin: [0, 0],             // quant origin + world_offset
    t0: 256, tileSize: TILE_PX, zMax: 1,
    levels: [],                 // {level, side, cols, rows, n, mask, counts}
    rho0: 0,                    // p90 level-0 tile density (points / world unit²)
    contentKey: "",
    qvPresent: false, qvMin: 0,
    selected: new Map(),        // gene name -> record (see addGene)
    order: [],                  // selection order == draw order
    showAll: false,
    // Whether the molecules are on the canvas at all. Entering the Transcripts
    // tab turns it on, leaving it turns it off (both in tabs.js activate()),
    // and the header toggle #btn-transcripts flips it on any tab. Off only
    // hides the layers: the genes, Show all and the style stay, so on restores
    // the same picture. Per dataset (reset() clears it).
    shown: false,
    _panelCanShow: null,        // last buildLayers() canShow the panel was synced to
    // Display settings survive a dataset switch; the selection does not.
    // Cells default to Dim: additive light over bright cell colours reads as
    // white, and molecules are what the user came to this tab to see.
    style: "glow", size: 1.6, intensity: 1, cells: "dim",
    // Depth replay: the fraction of every molecule list drawn (1 = all). Set
    // only by the Depth replay panel, and back to 1 when it closes or the
    // dataset changes. See the depth notes above tileDepthFraction().
    depth: 1,
    _selListeners: [],          // fn() after the gene selection changed
    _token: 0,
    _inflight: 0, _lastActivity: 0,
    _warned: new Set(),
    _selMask: null, _filterKey: "",
    _frame: { f: 1, sum: 0, level: null, drawn: 0 },
    _st: null,                  // resolved style of the last buildLayers()
    _d: null,                   // the deck namespace buildLayers() was given
    _allOn: false,
    _panel: null,
    _tileStats: { requests: 0, done: 0, failed: 0, skipped: 0, ms: [] },
    _kept: new Map(),           // layer id -> [dots drawn this frame, dots in the layer]

    // ---- delegate contract -------------------------------------------------
    available(meta) {
      const t = meta && meta.transcripts;
      return !!(t && t.format === "TXB1" && Array.isArray(t.genes) && t.genes.length
        && Array.isArray(t.gene_counts) && t.gene_counts.length === t.genes.length && t.quant);
    },

    reset() {
      this._token++;
      for (const rec of this.selected.values()) this._abort(rec);
      this.datasetName = null;
      this.tx = null;
      this.genes = []; this.counts = []; this.ctrl = [];
      this.geneOffsets = null;
      this._lcIndex = null;
      this._exactIndex = null;
      this.quant = null;
      this.levels = [];
      this.rho0 = 0;
      this.contentKey = "";
      this.qvPresent = false; this.qvMin = 0;
      this.selected = new Map();
      this.order = [];
      this.showAll = false;
      this.shown = false;
      this._panelCanShow = null;
      this._inflight = 0; this._lastActivity = 0;
      this._selMask = null;
      this._filterKey = "";
      this._frame = { f: 1, sum: 0, level: null, drawn: 0 };
      this._st = null;
      this._allOn = false;
      this._panel = null;
      this._tileStats = { requests: 0, done: 0, failed: 0, skipped: 0, ms: [] };
      this._kept = new Map();
      this.depth = 1;
      clearTimeout(this._depthSettle);
      this._depthSettle = null;
      this._syncHeaderButton();       // hidden until init() finds transcripts
      this._notifySelection();        // the old genes are gone
    },

    // Async only to match the delegate contract; meta.json is already in hand.
    async init(datasetName, meta) {
      this.reset();
      if (!this.available(meta)) return;
      const t = meta.transcripts;
      this.datasetName = datasetName;
      this.tx = t;
      this.genes = t.genes.map(String);
      this.counts = t.gene_counts.map(Number);
      this.ctrl = Array.isArray(t.gene_ctrl) ? t.gene_ctrl.map(Number) : [];
      const off = new Float64Array(this.genes.length + 1);
      for (let g = 0; g < this.genes.length; g++) off[g + 1] = off[g] + this.counts[g];
      this.geneOffsets = off;
      // Exact names first: the backend keeps genes that differ only in case
      // (CD4 / Cd4) apart, and the case-folded map keeps only the first of them.
      this._exactIndex = new Map(this.genes.map((g, i) => [g, i]));
      this._lcIndex = new Map();
      this.genes.forEach((g, i) => { if (!this._lcIndex.has(g.toLowerCase())) this._lcIndex.set(g.toLowerCase(), i); });
      const q = t.quant;
      this.quant = { x0: +q.x0, y0: +q.y0, x1: +q.x1, y1: +q.y1 };
      // The builder makes the box at least one unit wide in the file's coordinates;
      // a pixel size can then make it narrower than one world unit.
      this.spanX = (this.quant.x1 - this.quant.x0) || 1;
      this.spanY = (this.quant.y1 - this.quant.y0) || 1;
      const wo = Array.isArray(t.world_offset) ? t.world_offset : [0, 0];
      this.origin = [this.quant.x0 + (+wo[0] || 0), this.quant.y0 + (+wo[1] || 0)];
      this.t0 = +t.t0 || 256;
      // deck's tile at zoom z spans tileSize/2^z world units; level L spans
      // t0·2^L. tileSize = t0·2^zMax makes z = zMax - L exact for any t0.
      this.zMax = Math.round(Math.log2(TILE_PX / this.t0));
      this.tileSize = this.t0 * Math.pow(2, this.zMax);
      this.levels = [];
      for (const raw of (t.levels || [])) {
        const L = Number(raw.level);
        if (!Number.isInteger(L) || L < 0) continue;
        const cols = +raw.cols || 0, rows = +raw.rows || 0;
        const lv = { level: L, side: +raw.side || this.t0 * Math.pow(2, L), cols, rows, n: +raw.n || 0,
                     maxTile: +raw.max_tile || 0, mask: b64ToBytes(raw.tile_mask_b64), counts: null };
        if (lv.mask && lv.mask.length !== Math.ceil((cols * rows) / 8)) {
          this._warnOnce(`tile_mask_b64 for L${L} does not describe a ${cols}x${rows} grid — ignoring it`);
          lv.mask = null;
        }
        const cb = b64ToBytes(raw.counts_b64);
        if (cb && cb.length === 4 * cols * rows) lv.counts = new Uint32Array(cb.buffer, cb.byteOffset, cols * rows);
        this.levels[L] = lv;
      }
      const L0 = this.levels[0];
      this.rho0 = L0 && L0.counts ? p90Nonzero(L0.counts) / (L0.side * L0.side) : 0;
      this.contentKey = String(t.content_key || "");
      this.qvPresent = !!(t.qv && t.qv.present);
      this.qvMin = this.qvPresent ? (Number(t.qv.default_min) || 0) : 0;
      this._updateFilter();
      this._syncHeaderButton();
    },

    // Every context in which transcripts cannot be drawn. The layers are still
    // built there (ids persist, like the image pyramid); only `visible` changes.
    _canShow(ctx) {
      return !!(ctx && ctx.active !== false && this.shown && !this._viewBlock(ctx));
    },

    // Why the current VIEW cannot draw transcripts ("" when it can), whatever
    // `shown` says. ctx is a repaint's tile ctx; without one (a click, the
    // panel) the viewer's own state is read.
    _viewBlock(ctx) {
      let c = ctx;
      if (!c) {
        const V = typeof VIEWER !== "undefined" ? VIEWER : null;
        c = V ? { view3D: V.view3D, geometryMode: V.geometryMode, landscapeActive: V.landscape && V.landscape.active } : {};
      }
      return c.view3D ? "3d" : c.geometryMode === "embedding" ? "embedding" : c.landscapeActive ? "landscape" : "";
    },

    // Whether the molecules are on the canvas now, as the panel reads it (no
    // repaint ctx): switched on, in a view that draws them. The status line
    // and the chips' "1:r" describe drawn dots, so they follow this.
    _drawing() {
      return this.shown && !this._viewBlock();
    },

    setShown(on) {
      const v = !!on && !!this.tx;
      if (v === this.shown) return;
      this.shown = v;
      this._requestRepaint();
      this._syncHeaderButton();
      this._syncControls();
      this._syncStatus(true);
      this._syncChips();
    },

    // The header toggle. Turning it on where nothing will appear says why,
    // like the Image button's 3D toast: a click with no visible effect reads
    // as a broken control.
    _onHeaderClick() {
      this.setShown(!this.shown);
      if (!this.shown) return;
      const block = this._viewBlock();
      const msg = block ? `Transcripts are ${BLOCK_NOTE[block]}`
        : (!this.order.length && !this.showAll) ? "No genes picked yet: pick genes in the Transcripts tab" : "";
      if (msg) { try { VIEWER.toast(msg, "warn"); } catch (e) {} }
    },

    // #btn-transcripts: disabled unless this dataset has transcripts, the way
    // Image and Boundaries are, so the "+" joined to it (layerAttach.js) is
    // there to add a table; pressed mirrors `shown`. Called from reset/init
    // (dataset switch), setShown, and every buildLayers() — which is what
    // follows a gene pick, Show all, or a 3D / embedding / Landscape switch —
    // so the DOM is only written when the state it shows changed.
    _syncHeaderButton(ctx) {
      const btn = typeof document !== "undefined" && typeof document.getElementById === "function"
        ? document.getElementById("btn-transcripts") : null;
      if (!btn) return;
      const has = !!this.tx;
      const on = has && this.shown;
      const block = has ? this._viewBlock(ctx) : "";
      const verb = on ? "Hide transcripts" : "Show transcripts";
      const title = !has ? "No transcripts in this dataset"
        : block ? `${verb} — ${BLOCK_NOTE[block]}`
        : (!this.order.length && !this.showAll) ? `${verb} — nothing to draw yet: pick genes in the Transcripts tab`
        : on ? verb : `${verb} over the cells`;
      btn.onclick = this._onHeaderClick;
      const key = `${has}|${on}|${title}`;
      if (btn._pvTxKey === key) return;
      btn._pvTxKey = key;
      btn.hidden = false;
      btn.disabled = !has;
      btn.classList.toggle("btn-primary", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      btn.title = title;
    },

    isShowing(ctx) {
      if (!this.tx || !this._canShow(ctx)) return false;
      if (this.showAll) return true;
      for (const rec of this.selected.values()) if (rec.view && rec.view.count > 0) return true;
      return false;
    },

    // Cells Show/Dim/Hide, applied by the viewer to the cell layers' opacity —
    // only while transcripts are actually on screen.
    cellOpacityFactor(ctx) {
      if (!this.isShowing(ctx)) return 1;
      const f = CELL_FACTOR[this.cells];
      return f === undefined ? 1 : f;
    },

    // Props the viewer spreads onto every layer that draws cells while Dim is
    // in effect (see MUTE); null whenever the cells are to be drawn as painted.
    cellMuteProps(ctx) {
      if (this.cells !== "dim" || !this.isShowing(ctx)) return null;
      const ext = muteExtension(ctx && ctx.d);
      if (!ext) return null;
      const [lo, hi] = MUTE[this._ground(ctx)];
      return { extensions: [ext], txMuteLo: lo, txMuteHi: hi };
    },

    muteColor(rgb, props) {
      return props ? muteRgb(rgb, props.txMuteLo, props.txMuteHi) : rgb;
    },

    // The full id set buildLayers() emits, in draw order.
    layerIds() {
      if (!this.tx) return [];
      return ["pv-tx-all", ...this.order.map(g => "pv-tx-g-" + g)];
    },

    // The ground under the dots decides the blending, the theme the palette.
    // A brightfield image (RGB, e.g. H&E) is a light ground even in the dark
    // theme: light added onto it would wash a gene's colour out to white. A
    // fluorescence image (one channel, DAPI) stays a dark ground.
    _ground(ctx) {
      if ((ctx && ctx.theme) === "light") return "light";
      const name = ctx && ctx.imageLayerName;
      const layers = (ctx && ctx.meta && ctx.meta.images && ctx.meta.images.layers) || [];
      const img = name ? layers.find(l => l && l.name === name) : null;
      return img && Number(img.channels) >= 3 ? "light" : "dark";
    },

    // Resolved look for this repaint: palette (theme), blending and glow
    // profile (ground), glow on/off, radii.
    _resolveStyle(ctx) {
      const theme = (ctx && ctx.theme) === "light" ? "light" : "dark";
      const ground = this._ground(ctx);
      const look = LOOK[ground];
      const size = Math.max(0.3, +this.size || 1.6);
      const glow = this.style === "glow" && size >= GLOW_MIN_PX;
      const radius = glow ? size / look.core : size;
      const d = ctx && ctx.d;
      const ext = glowExtension(d);
      return {
        theme, ground, glow, radius, size, ext,
        core: glow ? look.core : 1, halo: glow ? look.halo : 0,
        area: profileArea(glow, look.core, look.halo, radius),
        target: look.target,
        intensity: Math.max(0.05, +this.intensity || 1),
        budget: pointBudget(glow, radius),
        M: composeModelMatrix(ctx && ctx.rotM, this.origin[0], this.origin[1]),
        cs: ctx && ctx.cs,
        key: [theme, ground, glow ? 1 : 0, radius.toFixed(3), this.intensity].join("|"),
      };
    },

    // Props every pv-tx point layer shares. getRadius is the constant 1 and
    // the size rides on radiusScale, so a Size change never rebuilds a buffer.
    _pointProps(st) {
      const p = {
        radiusUnits: "pixels", getRadius: 1, radiusScale: st.radius,
        stroked: false, filled: true, pickable: false, opacity: 1,
        parameters: BLEND[st.ground],
        modelMatrix: st.M, coordinateSystem: st.cs,
      };
      if (st.ext) {
        p.extensions = [st.ext];
        p.txGlow = st.glow ? 1 : 0;
        p.txCore = st.core;
        p.txHalo = st.halo;
        p.txArea = st.area;
        p.txTarget = st.target;
        p.txIntensity = st.intensity;
        p.txOnDraw = this._noteDraw;
        p.txDepthCut = this._depthCut;
      }
      return p;
    },

    // ---- layer construction ------------------------------------------------
    buildLayers(ctx) {
      if (!this.tx) return [];
      this._syncHeaderButton(ctx);
      const d = ctx && ctx.d;
      if (!d || !d.ScatterplotLayer) return [];
      const canShow = this._canShow(ctx);
      // The panel's note, status line and chip ratios describe what is drawn:
      // a 3D / embedding / Landscape switch changes that with no panel event,
      // so resync them here, on the change only, not on every repaint.
      if (canShow !== this._panelCanShow) {
        this._panelCanShow = canShow;
        this._syncControls();
        this._scheduleStatus();
      }
      const st = this._resolveStyle(ctx);
      this._st = st;
      this._d = d;
      const out = [];
      if (d.TileLayer && this.levels.length) {
        const visible = canShow && this.showAll;
        this._allOn = visible;
        const Cls = tileLayerClass(d, this);
        out.push(new Cls({
          id: "pv-tx-all",
          tileSize: this.tileSize,
          extent: [0, 0, this.spanX, this.spanY],
          minZoom: this.zMax - (this.levels.length - 1),
          maxZoom: this.zMax,     // deck clamps (overzooms level 0) rather than asking for more
          zoomOffset: 0,
          maxRequests: 6,
          debounceTime: 100,      // motion.js rewrites the camera every spring frame
          // With "best-available" a loading child and its parent overlap, and
          // added light would draw that patch twice as bright.
          refinementStrategy: "no-overlap",
          visible,
          pickable: false,
          opacity: 1,
          modelMatrix: st.M,
          coordinateSystem: st.cs,
          // Any change here re-renders the tile sublayers from cached tiles
          // (TileLayer nulls tile.layers on a prop change, but keeps content).
          txRenderKey: st.key + "#" + this._filterKey,
          // A hidden layer does not fetch (getTileData below), so turning it on
          // must reload: TileLayer treats this trigger as tileset.reloadAll().
          updateTriggers: { getTileData: visible },
          getTileData: this._getTileData,
          renderSubLayers: this._renderTileSubLayers,
          onTileError: this._onTileError,
        }));
      }
      let nVis = 0;
      for (const rec of this.selected.values()) if (rec.view && rec.view.count > 0) nVis++;
      const geneTarget = st.target / Math.max(1, nVis);
      for (const name of this.order) {
        const rec = this.selected.get(name);
        if (!rec) continue;
        const v = rec.view;
        out.push(new d.ScatterplotLayer({
          ...this._pointProps(st),
          txTarget: geneTarget,
          id: "pv-tx-g-" + name,
          data: v ? v.wrap : EMPTY_DATA,
          getFillColor: rec.rgba[st.theme],
          txDensity: v ? v.density : 0,
          visible: canShow && !!v && v.count > 0,
        }));
      }
      return out;
    },

    // ---- pyramid tiles -----------------------------------------------------
    _levelOfZ(z) { return this.zMax - z; },

    _present(L, x, y) {
      const lv = this.levels[L];
      if (!lv || x < 0 || y < 0 || x >= lv.cols || y >= lv.rows) return false;
      if (!lv.mask) return true;
      const i = y * lv.cols + x;
      return ((lv.mask[i >> 3] >> (i & 7)) & 1) === 1;   // LSB-first, like the image masks
    },

    _tileCount(L, x, y) {
      const lv = this.levels[L];
      if (!lv || !this._present(L, x, y)) return 0;
      return lv.counts ? lv.counts[y * lv.cols + x] : (lv.maxTile || 0);
    },

    _tileUrl(L, x, y) {
      return "/datasets/" + encodeURIComponent(this.datasetName || "") + "/transcripts/tiles/L"
        + L + "/" + x + "_" + y + ".bin" + (this.contentKey ? "?v=" + this.contentKey : "");
    },

    _genesUrl() {
      return "/datasets/" + encodeURIComponent(this.datasetName || "") + "/transcripts/genes.bin"
        + (this.contentKey ? "?v=" + this.contentKey : "");
    },

    _getTileData({ index, signal }) {
      if (!index || !this._allOn || !this.tx) return null;
      const L = this._levelOfZ(index.z);
      // Empty tiles were never written: skip them BEFORE any request, since a
      // 404 makes TileLayer call onTileError.
      if (!this._present(L, index.x, index.y)) { this._tileStats.skipped++; return null; }
      const url = this._tileUrl(L, index.x, index.y);
      const tok = this._token;
      const t0 = Date.now();
      this._inflight++;
      this._lastActivity = t0;
      this._tileStats.requests++;
      const done = (v, ok) => {
        if (this._inflight > 0) this._inflight--;
        this._lastActivity = Date.now();
        if (tok === this._token) {
          if (ok) { this._tileStats.done++; this._tileStats.ms.push(Date.now() - t0); }
          else if (!(signal && signal.aborted)) this._tileStats.failed++;
        }
        return v;
      };
      let p;
      try { p = fetch(url, signal ? { signal } : undefined); }
      catch (e) { return Promise.resolve(done(null, false)); }
      return Promise.resolve(p)
        .then(r => (r && r.ok) ? r.arrayBuffer() : null)
        .then(buf => {
          if (!buf || tok !== this._token) return done(null, false);
          const lv = this.levels[L];
          return done({ L, x: index.x, y: index.y, side: lv.side, n: buf.byteLength >> 3,
                        u8: new Uint8Array(buf), view: null, byteLength: buf.byteLength }, true);
        }, () => done(null, false));
    },

    _onTileError(err) {
      this._warnOnce(`transcript tile request failed: ${err && err.message ? err.message : err}`);
    },

    // Filtered positions of one loaded tile, rebuilt only when the QV floor or
    // the gene selection changes.
    _tileView(c) {
      if (c.view && c.view.key === this._filterKey) return c.view;
      const r = decodeTile(c.u8, c.n, this.qvMin, c.side, c.x * c.side, c.y * c.side, this._selMask);
      c.view = { key: this._filterKey, pos: r.pos, count: r.count,
                 desc: { value: r.pos, size: 3 }, wrap: null, wrapK: -1 };
      return c.view;
    },

    _frameBudget(tileset) {
      const st = this._st;
      const budget = st ? st.budget : POINT_BUDGET;
      // The SELECTED tiles — what this viewport asks for, loaded or not — with
      // their counts from meta, so the fraction is known before any byte
      // arrives and does not wobble while "no-overlap" swaps placeholders in.
      let sum = 0;
      let level = null;
      const sel = (tileset && tileset.selectedTiles) || [];
      for (const t of sel) {
        if (!t || !t.index) continue;
        sum += this._tileCount(this._levelOfZ(t.index.z), t.index.x, t.index.y);
      }
      if (sel.length && sel[0].index) level = this._levelOfZ(sel[0].index.z);
      const f = drawFraction(sum, budget);
      const prev = this._frame;
      this._frame = { f, sum, level, drawn: Math.round(Math.min(sum, budget)) };
      if (!prev || prev.level !== level || prev.drawn !== this._frame.drawn) this._scheduleStatus();
    },

    _tileSubProps(tile) {
      const c = tile && tile.content;
      if (!c || !c.u8) return null;
      const v = this._tileView(c);
      const f = this._frame.f;
      const k = f >= 1 ? v.count : Math.min(v.count, Math.ceil(v.count * f));
      if (!v.wrap || v.wrapK !== k) {
        v.wrap = { length: k, attributes: { getPosition: v.desc } };
        v.wrapK = k;
      }
      // Level L holds 4^-L of the transcripts; the budget keeps f of that.
      // The tile's level and filtered size ride along for the depth cut, which
      // draw() applies per frame (_depthCut).
      return { data: v.wrap, txDensity: this.rho0 * Math.pow(4, -c.L) * f, txTileL: c.L, txTileN: v.count };
    },

    _renderTileSubLayers(props) {
      const d = this._d;
      const tile = props && props.tile;
      const c = props && props.data;
      const st = this._st;
      if (!d || !d.ScatterplotLayer || !tile || !c || !c.u8 || !st) return null;
      const sub = this._tileSubProps(tile);
      if (!sub) return null;
      return new d.ScatterplotLayer({
        ...this._pointProps(st),
        id: props.id,
        data: sub.data,
        txDensity: sub.txDensity,
        txTileL: sub.txTileL,
        txTileN: sub.txTileN,
        txTarget: st.target * HAZE_TARGET,
        getFillColor: NEUTRAL[st.theme],
        visible: props.visible,
      });
    },

    // ---- gene selection ----------------------------------------------------
    // A name (exact match first, then case-insensitive for typed lookups) or a
    // numeric gene id, which the list rows pass so no name is ever resolved.
    geneId(name) {
      if (!this._lcIndex) return -1;
      if (typeof name === "number") return Number.isInteger(name) && name >= 0 && name < this.genes.length ? name : -1;
      const s = String(name);
      let g = this._exactIndex ? this._exactIndex.get(s) : undefined;
      if (g === undefined) g = this._lcIndex.get(s.toLowerCase());
      return g === undefined ? -1 : g;
    },

    _nextColorSlot() {
      const used = new Set([...this.selected.values()].map(r => r.slot));
      for (let i = 0; i < MAX_GENES; i++) if (!used.has(i)) return i;
      return 0;
    },

    addGene(name) {
      const gid = this.geneId(name);
      if (gid < 0) return false;
      const gname = this.genes[gid];
      if (this.selected.has(gname)) return true;
      if (this.selected.size >= MAX_GENES) return false;
      const slot = this._nextColorSlot();
      const rec = {
        name: gname, gid, slot, n: this.counts[gid], k: Math.min(this.counts[gid], GENE_CAP),
        hex: { dark: PALETTE.dark[slot], light: PALETTE.light[slot] },
        rgba: { dark: [...hexRgb(PALETTE.dark[slot]), 255], light: [...hexRgb(PALETTE.light[slot]), 255] },
        status: "loading", raw: null, view: null, ctrl: null,
        tStart: Date.now(), tReady: null,
      };
      this.selected.set(gname, rec);
      this.order.push(gname);
      this._updateFilter();
      this._fetchGene(rec);
      this._requestRepaint();
      this._renderPanel();
      this._notifySelection();
      return true;
    },

    removeGene(name) {
      const gid = this.geneId(name);
      const gname = gid >= 0 ? this.genes[gid] : name;
      const rec = this.selected.get(gname);
      if (!rec) return false;
      this._abort(rec);
      this.selected.delete(gname);
      this.order = this.order.filter(g => g !== gname);
      this._updateFilter();
      this._requestRepaint();
      this._renderPanel();
      this._notifySelection();
      return true;
    },

    clearGenes() {
      for (const rec of this.selected.values()) this._abort(rec);
      this.selected = new Map();
      this.order = [];
      this._updateFilter();
      this._requestRepaint();
      this._renderPanel();
      this._notifySelection();
    },

    _abort(rec) {
      try { if (rec && rec.ctrl) rec.ctrl.abort(); } catch (e) {}
    },

    // Selected-gene mask + the key that invalidates every tile view.
    _updateFilter() {
      const ids = [...this.selected.values()].map(r => r.gid).sort((a, b) => a - b);
      let mask = null;
      if (ids.length) {
        mask = new Uint8Array(Math.max(1, this.genes.length));
        for (const g of ids) mask[g] = 1;
      }
      this._selMask = mask;
      this._filterKey = this.qvMin + "|" + ids.join(",");
    },

    async _fetchGene(rec) {
      const tok = this._token;
      const k = rec.k;
      if (!(k > 0)) { rec.status = "ready"; rec.view = null; return; }
      const start = 6 * this.geneOffsets[rec.gid];
      const end = start + 6 * k - 1;
      const ctrl = (typeof AbortController === "function") ? new AbortController() : null;
      rec.ctrl = ctrl;
      this._inflight++;
      this._lastActivity = Date.now();
      try {
        const init = { headers: { Range: `bytes=${start}-${end}` } };
        if (ctrl) init.signal = ctrl.signal;
        const r = await fetch(this._genesUrl(), init);
        if (!r || !r.ok) throw new Error(`HTTP ${r ? r.status : "?"}`);
        let buf = await r.arrayBuffer();
        // A server that ignores Range answers 200 with the whole file.
        if (r.status === 200 && buf.byteLength > 6 * k) buf = buf.slice(start, end + 1);
        if (tok !== this._token || this.selected.get(rec.name) !== rec) return;
        if (buf.byteLength < 6 * k) throw new Error(`short read: ${buf.byteLength} of ${6 * k} bytes`);
        rec.raw = new Uint8Array(buf, 0, 6 * k);
        this._rebuildGeneView(rec);
        rec.status = "ready";
        rec.tReady = Date.now();
      } catch (e) {
        if (tok !== this._token || (e && e.name === "AbortError")) return;
        rec.status = "error";
        rec.error = e && e.message ? e.message : String(e);
        this._warnOnce(`could not load transcripts for ${rec.name}: ${rec.error}`);
      } finally {
        rec.ctrl = null;
        if (this._inflight > 0) this._inflight--;
        this._lastActivity = Date.now();
      }
      if (tok === this._token && this.selected.get(rec.name) === rec) {
        this._requestRepaint();
        this._renderPanel();
        this._notifySelection();
      }
    },

    _rebuildGeneView(rec) {
      if (!rec.raw) { rec.view = null; return; }
      const r = decodeGenes(rec.raw, rec.k, this.qvMin, this.spanX / Q, this.spanY / Q);
      const desc = { value: r.pos, size: 3 };
      rec.view = {
        qvMin: this.qvMin, count: r.count, pos: r.pos, desc,
        wrap: { length: r.count, attributes: { getPosition: desc } },
        density: densityP90(r.pos, r.count, this.spanX, this.spanY),
        // Built by geneCut() the first time a depth cut needs it, never here:
        // a QV drag rebuilds every view, and a user who never opens the Depth
        // replay must not pay for it.
        cum: undefined,
        _cutP: -1, _cutV: 0,
      };
    },

    // ---- depth -------------------------------------------------------------
    // Molecules of this gene (after the QV floor) within depth p: the passing
    // records among the first ceil(p*n) raw ones, capped at what was loaded.
    geneCut(rec, p) {
      const v = rec && rec.view;
      if (!v) return 0;
      if (!(p < 1)) return v.count;
      if (v._cutP === p) return v._cutV;
      // Depth cuts over the raw order need the passing count of any raw
      // prefix, built once per view. Not needed without a floor: every
      // record passes.
      if (v.cum === undefined) v.cum = v.qvMin > 0 ? qvPrefixTable(rec.raw, rec.k, v.qvMin) : null;
      const raw = Math.min(rec.k, Math.ceil(p * rec.n));
      const c = v.cum ? qvPrefixCount(rec.raw, v.cum, raw, v.qvMin) : Math.min(v.count, raw);
      v._cutP = p; v._cutV = c;
      return c;
    },

    // txDepthCut for every pv-tx point layer (see the glow extension): how many
    // of the layer's `n` drawn-order records lie within the current depth.
    _depthCut(id, n, props) {
      const p = this.depth;
      if (!(p < 1)) return n;
      const sid = String(id);
      if (sid.startsWith("pv-tx-g-")) {
        const rec = this.selected.get(sid.slice(8));
        return rec && rec.view && rec.view.count === n ? this.geneCut(rec, p) : Math.ceil(n * p);
      }
      // A pyramid tile: `n` is its budget prefix, txTileN the whole tile.
      const L = props && Number.isFinite(props.txTileL) ? props.txTileL : 0;
      const N = props && props.txTileN > 0 ? props.txTileN : n;
      return Math.min(n, Math.ceil(N * tileDepthFraction(p, L)));
    },

    // The one writer of `depth`. A redraw, not a repaint: the cut is read in
    // the glow extension's draw(), exactly like the zoom, so a depth frame
    // costs no colour rebuild and no buffer upload. At depth 1 the hook is
    // one call returning n.
    setDepth(p) {
      const v = Math.max(0, Math.min(1, +p));
      if (!Number.isFinite(v) || v === this.depth) return;
      this.depth = v;
      this._redraw();
      // The depth and the molecule counts are known now: say them now (a few
      // text nodes). The dot counts follow once the depth has settled and a
      // frame has drawn it (DEPTH_SETTLE_MS).
      clearTimeout(this._depthSettle);
      this._depthSettle = setTimeout(() => {
        this._depthSettle = null;
        this._syncStatus();
        this._syncChips();
        for (const fn of (this._statusListeners || [])) { try { fn(); } catch (e) { console.warn(e); } }
      }, DEPTH_SETTLE_MS);
      this._syncStatus();
      this._syncChips();
    },

    // True while the depth is changing (see DEPTH_SETTLE_MS).
    depthMoving() { return !!this._depthSettle; },

    // Picked genes with more molecules than one request loads (GENE_CAP): a
    // depth past k/n cannot draw more than the loaded prefix, so their counts
    // are of that prefix and every line that states them says so.
    cappedGenes() {
      const out = [];
      for (const g of this.order) { const r = this.selected.get(g); if (r && r.n > r.k) out.push(g); }
      return out;
    },

    _redraw() {
      try {
        const lm = typeof VIEWER !== "undefined" && VIEWER.deck && VIEWER.deck.layerManager;
        if (lm && typeof lm.setNeedsRedraw === "function") lm.setNeedsRedraw("tx-depth");
      } catch (e) { /* no deck (tests, teardown): nothing to redraw */ }
    },

    onSelectionChange(fn) {
      if (typeof fn === "function" && !this._selListeners.includes(fn)) this._selListeners.push(fn);
    },

    _notifySelection() {
      for (const fn of (this._selListeners || [])) { try { fn(); } catch (e) { console.warn(e); } }
    },

    // ---- settings ----------------------------------------------------------
    setShowAll(on) { this.showAll = !!on; this._requestRepaint(); this._renderPanel(); },
    setStyle(s) { if (s === "glow" || s === "crisp") { this.style = s; this._requestRepaint(); this._renderPanel(); } },
    setSize(px) { const v = +px; if (v > 0) { this.size = v; this._requestRepaint(); this._syncStatus(); } },
    setIntensity(x) { const v = +x; if (v > 0) { this.intensity = v; this._requestRepaint(); } },
    setCells(m) { if (m in CELL_FACTOR) { this.cells = m; this._requestRepaint(); this._renderPanel(); } },
    // Re-slices the already-fetched records; nothing is fetched again.
    setQvMin(q) {
      const v = Math.max(0, Math.min(255, Math.round(+q || 0)));
      if (v === this.qvMin) return;
      this.qvMin = v;
      for (const rec of this.selected.values()) if (rec.raw) this._rebuildGeneView(rec);
      this._updateFilter();
      this._requestRepaint();
      this._syncStatus(true);
      this._syncChips();          // each chip counts what passes the new floor
      this._notifySelection();    // and so does the depth replay's molecule line
    },

    _requestRepaint() {
      if (this._repaintPending) return;
      this._repaintPending = true;
      const run = () => {
        this._repaintPending = false;
        try { if (typeof VIEWER !== "undefined" && VIEWER.deck) VIEWER.repaint(); } catch (e) { console.warn(e); }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
      else setTimeout(run, 0);
    },

    // ---- readiness gate (joined into VIEWER._waitForTilesIdle) -------------
    // The quiet window is measured from the CALL, like PVImageTiles.waitIdle:
    // right after a camera change nothing is in flight yet — the TileLayer's
    // requests are still inside its 100 ms debounce — so "idle since the last
    // response" would return before any of them started. While Show all is on,
    // the pyramid's selected tiles must also have loaded, so a load slower
    // than the window is not missed either.
    async waitIdle(timeoutMs = 8000) {
      if (!this.tx) return;
      const QUIET_MS = 250;              // > debounceTime (100 ms)
      const deadline = Date.now() + Math.max(0, timeoutMs);
      let quietSince = Date.now();
      for (;;) {
        if (this._inflight > 0 || !this._pyramidLoaded()) quietSince = Date.now();
        else if (Date.now() - Math.max(quietSince, this._lastActivity) >= QUIET_MS) return;
        if (Date.now() >= deadline) return;
        await new Promise(r => setTimeout(r, 30));
      }
    },

    _pyramidLoaded() {
      if (!this._allOn) return true;
      try {
        const lm = VIEWER.deck && VIEWER.deck.layerManager;
        if (!lm) return true;           // no deck (tests, teardown): nothing to wait for
        const layer = lm.getLayers({ layerIds: ["pv-tx-all"] }).find(l => l.id === "pv-tx-all");
        const ts = layer && layer.state && layer.state.tileset;
        // Not matched yet (the repaint that turned it on has not rendered): not loaded.
        return !!(ts && ts.isLoaded);
      } catch (e) { return true; }
    },

    // ---- status / legend ---------------------------------------------------
    stats() {
      return {
        depth: this.depth,
        genes: this.order.map(g => {
          const r = this.selected.get(g);
          const kept = this._kept.get("pv-tx-g-" + g);
          return { name: g, status: r.status, n: r.n, k: r.k, drawn: r.view ? r.view.count : 0,
                   atDepth: r.view ? this.geneCut(r, this.depth) : 0,
                   frame: kept ? { keep: kept[0], n: kept[1], cut: kept.length > 2 ? kept[2] : kept[1] } : null,
                   ms: r.tReady ? r.tReady - r.tStart : null };
        }),
        frame: { ...this._frame },
        tiles: { ...this._tileStats, ms: this._tileStats.ms.slice() },
        inflight: this._inflight,
        style: this._st ? { theme: this._st.theme, ground: this._st.ground, glow: this._st.glow,
                            radius: this._st.radius, budget: this._st.budget } : null,
      };
    },

    // Called from the glow extension's draw() on every frame with how many of
    // a layer's dots it drew. Feeds the "1:r" ratios; the text refresh is
    // throttled. Every pyramid tile shares one thinning fraction, so the tiles
    // report under one key.
    // `cut` is the depth cut the frame applied (n while no replay runs), so a
    // report from an older depth can be told apart from the current one.
    _noteDraw(id, keep, n, cut) {
      const key = String(id).startsWith("pv-tx-all") ? "pv-tx-all" : id;
      const c = Number.isFinite(cut) ? cut : n;
      const prev = this._kept.get(key);
      if (prev && prev[0] === keep && prev[1] === n && (prev.length > 2 ? prev[2] : prev[1]) === c) return;
      this._kept.set(key, [keep, n, c]);
      this._scheduleStatus();
    },

    // Molecules of this gene per dot drawn, at the current depth: the GENE_CAP
    // prefix times the zoom-dependent thinning of the depth-cut layer. 1 =
    // every molecule at this depth that passes the QV floor. NaN while the last
    // frame's report describes another depth (the next frame replaces it):
    // a ratio from a depth that is no longer on screen is not shown.
    geneRatio(rec) {
      if (!rec || !rec.view || !rec.view.count) return 1;
      const p = this.depth;
      const cut = this.geneCut(rec, p);
      const kept = this._kept.get("pv-tx-g-" + rec.name);
      let drawn = cut;
      if (kept && kept[1] === rec.view.count) {
        const kc = kept.length > 2 ? kept[2] : kept[1];
        if (kc !== cut || this._depthSettle) return NaN;
        drawn = kept[0];
      }
      // Molecules a p-deep run holds per molecule loaded (> 1 only past GENE_CAP).
      const atDepth = p < 1 ? Math.ceil(p * rec.n) : rec.n;
      const loaded = Math.min(rec.k, atDepth);
      return (atDepth / Math.max(1, loaded)) * (cut / Math.max(1, drawn));
    },

    _fmtRatio(r) { return r < 10 ? r.toFixed(1) : fmtN(Math.round(r)); },

    statusText() {
      if (!this.tx) return "";
      // Nothing on the canvas (switched off, or a view that never draws them):
      // what is picked, not the last drawn frame's dot counts. The note under
      // this line says why, and how to bring them back.
      if (!this._drawing()) {
        const picked = [];
        if (this.order.length) picked.push(`${this.order.length} gene${this.order.length > 1 ? "s" : ""}`);
        if (this.showAll) picked.push("all transcripts");
        return picked.length ? `${picked.join(" + ")} · not drawn` : "Pick genes to draw their molecules.";
      }
      const parts = [];
      const p = this.depth;
      const deep = p < 1;
      let dots = 0, total = 0, atDepth = 0, loading = 0, stale = false;
      for (const r of this.selected.values()) {
        if (r.status === "loading") loading++;
        if (!r.view) continue;
        total += r.view.count;
        const cut = deep ? this.geneCut(r, p) : r.view.count;
        atDepth += cut;
        const kept = this._kept.get("pv-tx-g-" + r.name);
        const kc = kept ? (kept.length > 2 ? kept[2] : kept[1]) : -1;
        const sameLayer = kept && kept[1] === r.view.count;
        // A frame's report counts only for the depth it drew, and not while
        // the depth moves; with no replay in play a layer not drawn yet reads
        // as fully drawn.
        if (sameLayer && kc === cut && !this._depthSettle) dots += kept[0];
        else if (!deep && !sameLayer && !this._depthSettle) dots += cut;
        else { dots += cut; stale = true; }
      }
      if (this.order.length) {
        const g = `${this.order.length} gene${this.order.length > 1 ? "s" : ""}`;
        // At depth p: the molecules a p-deep run holds (the Depth replay
        // panel has the full count); a gene past GENE_CAP counts its loaded
        // prefix, and says "capped". Until a frame has drawn this depth there
        // is no dot count to state.
        parts.push(deep
          ? `${g} · depth ${fmtDepth(p)} · ${fmtN(atDepth)} molecules` + (this.cappedGenes().length ? " · capped" : "")
            + (stale ? "" : ` · ${fmtN(dots)} dots`) + (loading ? ` · loading ${loading}` : "")
          : stale ? `${g} · ${fmtN(total)} molecules` + (loading ? ` · loading ${loading}` : "")
          : `${g} · ${fmtN(dots)} dots` + (dots < total ? ` of ${fmtN(total)}` : "") + (loading ? ` · loading ${loading}` : ""));
      }
      if (this.showAll) {
        const fr = this._frame;
        // With no gene picked, the depth still cuts the pyramid: say so first.
        if (deep && !this.order.length) parts.push(`depth ${fmtDepth(p)}`);
        if (fr.level != null) {
          const k = this._kept.get("pv-tx-all");
          const thin = k && k[1] > 0 ? k[0] / k[1] : 1;
          // Molecules at this depth per dot: level L stands for 4^L molecules
          // per record, the budget kept f of them and the frame kept[0] of n.
          const ratio = Math.pow(4, fr.level) * (deep ? p : 1) / Math.max(1e-9, fr.f * thin);
          parts.push(`all: ${fmtN(Math.round(fr.drawn * thin))} dots · level ${fr.level} · `
            + (ratio > 1.05 ? `1:${this._fmtRatio(ratio)}` : "every molecule"));
        } else parts.push("all: loading tiles…");
      }
      if (this._st && this.style === "glow" && !this._st.glow) parts.push("glow off below 1.5 px");
      return parts.length ? parts.join("  ·  ") : "Pick genes to draw their molecules.";
    },

    legendDescriptor() {
      if (!this.tx || !this.order.length) return null;
      const theme = (typeof document !== "undefined" && document.body
        && document.body.classList.contains("theme-light")) ? "light" : "dark";
      const swatches = this.order.map(g => ({ label: g, color: this.selected.get(g).hex[theme] }));
      // An exported figure made mid-replay must say it shows a subsample.
      const title = this.depth < 1 ? `Transcripts · depth ${fmtDepth(this.depth)}` : "Transcripts";
      return { kind: "swatches", title, swatches };
    },

    _warnOnce(msg) {
      if (this._warned.has(msg)) return;
      this._warned.add(msg);
      try { console.warn("PVTranscripts: " + msg); } catch (e) {}
    },

    // ---- Transcripts tab ---------------------------------------------------
    mount(panel, ctx) {
      this._panel = panel;
      const t = this.tx;
      if (!t) { panel.innerHTML = `${panelHead("Transcripts", "")}<p class="muted">No transcripts in this dataset.</p>`; return; }
      const seg = (cls, label, opts) => `
        <div class="pv-seg ${cls}" role="radiogroup" aria-label="${label}">
          ${opts.map(([v, text]) => `<button type="button" class="pv-seg-btn" data-v="${v}" role="radio" aria-checked="false">${text}</button>`).join("")}
        </div>`;
      // A setting's description: the "?" beside its label (paramHelp.js).
      const help = (about, text) => globalThis.PARAM_HELP?.html(about, text) ?? "";
      panel.innerHTML = `
        ${panelHead("Transcripts", `${fmtN(t.n_total || 0)} molecules · ${this.genes.length.toLocaleString()} genes`)}
        <p class="muted txv-status"></p>
        <span class="sr-only txv-status-live" role="status" aria-live="polite"></span>
        <p class="muted txv-note" hidden></p>
        <div class="panel-section txv-genes">
          <div class="pv-help-row"><span class="txv-label">Genes</span>${help("Genes",
            `Up to ${MAX_GENES} genes, each in its own colour. Counts are molecules.`)}</div>
          <div class="txv-chips" role="list" aria-label="Selected genes"></div>
          <input class="input txv-search" placeholder="Search gene…" autocomplete="off" spellcheck="false" aria-label="Search genes to draw">
          <ul class="legend gene-list txv-gene-list"></ul>
        </div>
        <div class="panel-section txv-display">
          <div class="panel-actions">
            <button type="button" class="btn-mini txv-all" aria-pressed="false"
              title="Every molecule as a neutral haze, subsampled to fit the view; the ratio is in the status line.">Show all transcripts</button>
            <button type="button" class="btn-mini txv-clear" title="Remove every selected gene">Clear genes</button>
            <button type="button" class="btn-mini txv-depth" aria-pressed="false"
              title="Replay sequencing depth 1–100%">Depth replay</button>
          </div>
          <div class="pv-help-row"><span class="txv-label">Style</span>${help("Style",
            "Glow: a soft halo of the same colour around each dot.\nCrisp: plain discs.")}</div>
          ${seg("txv-style", "Dot style", [["glow", "Glow"], ["crisp", "Crisp"]])}
          <div class="ctrl-row tune-row">
            <label class="tune"><span>Size</span><input type="range" class="txv-size" min="0.5" max="6" step="0.1" aria-label="Dot size"><span class="tune-val txv-size-val"></span></label>
            <label class="tune"><span>Intensity</span><input type="range" class="txv-int" min="-2" max="2" step="0.1" aria-label="Dot intensity"><span class="tune-val txv-int-val"></span></label>
          </div>
          <div class="ctrl-row tune-row txv-qv-row"${this.qvPresent ? "" : " hidden"}>
            <label class="tune"><span>Min QV</span><input type="range" class="txv-qv" min="0" max="40" step="1" aria-label="Minimum quality value"><span class="tune-val txv-qv-val"></span></label>
          </div>
          <div class="pv-help-row"><span class="txv-label">Cells</span>${help("Cells",
            "Show: cells at their normal opacity.\nDim: cells faded and in grey, so no cell-type colour "
            + "competes with the dots.\nHide: transcripts only (cells still answer hover).")}</div>
          ${seg("txv-cells", "Cells under the transcripts", [["show", "Show"], ["dim", "Dim"], ["hide", "Hide"]])}
        </div>`;

      const search = panel.querySelector(".txv-search");
      search.oninput = () => this._renderList();
      const list = panel.querySelector(".txv-gene-list");
      if (typeof pvListbox === "function") pvListbox(list, { label: "Transcript genes", multiselect: true });

      panel.querySelector(".txv-all").onclick = () => this.setShowAll(!this.showAll);
      panel.querySelector(".txv-clear").onclick = () => this.clearGenes();
      panel.querySelector(".txv-depth").onclick = () => {
        if (typeof DEPTH_REPLAY !== "undefined") DEPTH_REPLAY.toggle();
        this._syncControls();
      };
      const wireSeg = (sel, apply) => {
        const btns = [...panel.querySelectorAll(`${sel} .pv-seg-btn`)];
        btns.forEach((b, i) => {
          b.onclick = () => apply(b.dataset.v);
          b.onkeydown = (e) => {
            if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
            e.preventDefault();
            const next = btns[(i + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
            next.focus(); next.click();
          };
        });
      };
      wireSeg(".txv-style", v => this.setStyle(v));
      wireSeg(".txv-cells", v => this.setCells(v));

      const size = panel.querySelector(".txv-size");
      size.value = String(this.size);
      size.oninput = () => { this.setSize(+size.value); this._syncControls(); };
      const inten = panel.querySelector(".txv-int");
      inten.value = String(Math.log2(this.intensity));
      inten.oninput = () => { this.setIntensity(Math.pow(2, +inten.value)); this._syncControls(); };
      const qv = panel.querySelector(".txv-qv");
      qv.value = String(this.qvMin);
      // Re-slicing a dozen large genes is costly: coalesce the drag.
      let qvTimer = null;
      qv.oninput = () => {
        this._syncControls();
        clearTimeout(qvTimer);
        qvTimer = setTimeout(() => this.setQvMin(+qv.value), 60);
      };
      this._renderPanel();
    },

    refreshPanel() { this._renderPanel(); },

    _renderPanel() {
      const panel = this._panel;
      if (!panel || !panel.isConnected || !this.tx) return;
      this._renderChips();
      this._renderList();
      this._syncControls();
      this._syncStatus(true);
    },

    _syncControls() {
      const panel = this._panel;
      if (!panel) return;
      const all = panel.querySelector(".txv-all");
      if (all) { all.classList.toggle("active", this.showAll); all.setAttribute("aria-pressed", String(this.showAll)); }
      const clear = panel.querySelector(".txv-clear");
      if (clear) clear.disabled = !this.order.length;
      const depth = panel.querySelector(".txv-depth");
      if (depth) {
        const open = typeof DEPTH_REPLAY !== "undefined" && DEPTH_REPLAY.isOpen();
        depth.hidden = typeof DEPTH_REPLAY === "undefined";
        depth.classList.toggle("active", open);
        depth.setAttribute("aria-pressed", String(open));
      }
      const segSync = (sel, val) => panel.querySelectorAll(`${sel} .pv-seg-btn`).forEach(b => {
        const on = b.dataset.v === val;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      });
      segSync(".txv-style", this.style);
      segSync(".txv-cells", this.cells);
      // The spoken value matches the visible one (Intensity's raw value is its
      // log2, which would be read out as "-2" for ×0.25).
      const tuneVal = (input, out, text) => {
        if (!input) return;
        if (out) out.textContent = text;
        input.setAttribute("aria-valuetext", text);
      };
      const sz = panel.querySelector(".txv-size");
      if (sz) tuneVal(sz, panel.querySelector(".txv-size-val"), `${(+sz.value).toFixed(1)} px`);
      const it = panel.querySelector(".txv-int");
      if (it) tuneVal(it, panel.querySelector(".txv-int-val"), `×${Math.pow(2, +it.value).toFixed(2)}`);
      const qv = panel.querySelector(".txv-qv");
      if (qv) tuneVal(qv, panel.querySelector(".txv-qv-val"), `≥ ${qv.value}`);
      const note = panel.querySelector(".txv-note");
      if (note) {
        const block = this._viewBlock();
        const why = block ? `Transcripts are ${BLOCK_NOTE[block]}.`
          : !this.shown ? "Transcripts are switched off — turn them back on with Transcripts in the top bar."
          : "";
        note.hidden = !why;
        note.textContent = why;
      }
    },

    // The visible line follows every frame (throttled). The live region speaks
    // only when the user changed something — the selection, Show all, the
    // style, the QV floor — and 1 s after the last such change, so a pan, a
    // zoom or a slider drag is not read out as a stream of counts.
    _syncStatus(announce) {
      const el = this._panel && this._panel.querySelector(".txv-status");
      if (el) el.textContent = this.statusText();
      if (announce) this._announce();
    },

    _announce() {
      clearTimeout(this._announceTimer);
      this._announceTimer = setTimeout(() => {
        this._announceTimer = null;
        const live = this._panel && this._panel.querySelector(".txv-status-live");
        if (live) live.textContent = this.statusText();
      }, 1000);
    },

    _scheduleStatus() {
      if (this._statusTimer) return;
      this._statusTimer = setTimeout(() => {
        this._statusTimer = null;
        this._syncStatus();
        this._syncChips();
        for (const fn of (this._statusListeners || [])) { try { fn(); } catch (e) { console.warn(e); } }
      }, 150);
    },

    // fn() after the status line refreshed (a frame drew, the depth or the
    // selection changed) — throttled with it, so at most every 150 ms.
    onStatusChange(fn) {
      if (!this._statusListeners) this._statusListeners = [];
      if (typeof fn === "function" && !this._statusListeners.includes(fn)) this._statusListeners.push(fn);
    },

    // Counts and "1:r" ratios, in place, so a zoom or a QV drag never rebuilds
    // the chips under the pointer.
    _syncChips() {
      const host = this._panel && this._panel.querySelector(".txv-chips");
      if (!host) return;
      const deep = this.depth < 1;
      for (const chip of host.querySelectorAll(".txv-chip")) {
        const rec = this.selected.get(chip.dataset.gene);
        if (!rec) continue;
        const cnt = chip.querySelector(".txv-chip-count");
        // During a depth replay the count is the molecules AT that depth.
        if (cnt) cnt.textContent = fmtN(rec.view ? (deep ? this.geneCut(rec, this.depth) : rec.view.count) : rec.n);
        chip.classList?.toggle("at-depth", deep && !!rec.view);
        if (rec.status !== "error") chip.title = this._chipTitle(rec);
        const el = chip.querySelector(".txv-chip-ratio");
        if (!el) continue;
        const r = this.geneRatio(rec);
        el.hidden = !(r > 1.05) || !this._drawing();      // molecules per dot DRAWN
        el.textContent = `1:${this._fmtRatio(r)}`;
      }
    },

    _chipTitle(rec) {
      const base = `"1:r" = molecules per dot drawn: when the dots would pile up (zoomed out), a uniform random subsample is drawn.`;
      if (!(this.depth < 1) || !rec.view) return `${rec.n.toLocaleString()} molecules. ${base}`;
      return `${this.geneCut(rec, this.depth).toLocaleString()} of ${rec.view.count.toLocaleString()} molecules`
        + ` at ${fmtDepth(this.depth)} depth. ${base}`;
    },

    _swatch(rec) {
      return `<span class="txv-sw" style="--tx-c:${rec.hex.dark};--tx-c-light:${rec.hex.light}" aria-hidden="true"></span>`;
    },

    _renderChips() {
      const host = this._panel && this._panel.querySelector(".txv-chips");
      if (!host) return;
      host.innerHTML = "";
      for (const g of this.order) {
        const rec = this.selected.get(g);
        const chip = document.createElement("div");
        chip.className = "txv-chip" + (rec.status === "error" ? " err" : "");
        chip.setAttribute("role", "listitem");
        chip.dataset.gene = g;
        chip.title = rec.status === "error" ? `Could not load: ${rec.error}` : this._chipTitle(rec);
        chip.innerHTML = `${this._swatch(rec)}<span class="txv-chip-name">${esc(g)}</span>`
          + `<span class="txv-chip-count">${fmtN(rec.view ? rec.view.count : rec.n)}</span>`
          + `<span class="txv-chip-ratio" hidden></span>`
          + `<button type="button" class="txv-chip-x" aria-label="Remove ${esc(g)}">×</button>`;
        chip.querySelector(".txv-chip-x").onclick = () => this.removeGene(g);
        if (typeof pvSetRowBusy === "function") pvSetRowBusy(chip, rec.status === "loading");
        host.appendChild(chip);
      }
      host.hidden = !this.order.length;
      this._syncChips();
    },

    _renderList() {
      const panel = this._panel;
      const list = panel && panel.querySelector(".txv-gene-list");
      if (!list) return;
      const fl = (panel.querySelector(".txv-search")?.value || "").trim().toLowerCase();
      const full = this.genes.map((g, i) => ({ g, i, n: this.counts[i] }))
        .filter(o => !fl || o.g.toLowerCase().includes(fl))
        .sort((a, b) => b.n - a.n);
      // A toggle rebuilds the list (and so does the fetch finishing). Keyboard
      // focus and scroll must stay on the row the user is on: pvSyncRoving
      // anchors a multiselect list on its FIRST row, so without this the next
      // Space after toggling row 6 would toggle row 1.
      const active = document.activeElement;
      const hadFocus = list.contains(active);
      const focusGene = hadFocus ? active.closest?.('li[role="option"]')?.dataset.gene : undefined;
      const scroll = list.scrollTop;
      list.innerHTML = "";
      const full200 = full.slice(0, 200);
      const atMax = this.selected.size >= MAX_GENES;
      for (const o of full200) {
        const rec = this.selected.get(o.g);
        const li = document.createElement("li");
        li.dataset.gene = o.g;
        if (rec) li.classList.add("selected");
        else if (atMax) li.classList.add("disabled");
        li.innerHTML = (rec ? this._swatch(rec) : `<span class="txv-sw txv-sw-empty" aria-hidden="true"></span>`)
          + `<span class="label">${esc(o.g)}${this.ctrl[o.i] ? ` <span class="txv-ctrl">control</span>` : ""}</span>`
          + `<span class="count">${fmtN(o.n)}</span>`;
        // By id, never by name: CD4 and Cd4 are two rows and two genes.
        li.onclick = () => { if (this.selected.has(o.g)) this.removeGene(o.i); else this.addGene(o.i); };
        if (typeof pvListRow === "function") pvListRow(li, !!rec);
        list.appendChild(li);
      }
      if (!full.length) list.innerHTML = `<li class="muted">No gene matches.</li>`;
      if (typeof pvSyncRoving === "function") pvSyncRoving(list);
      list.scrollTop = scroll;
      if (hadFocus) {
        // Compared in JS, not in a selector: a gene name may hold quotes.
        const rows = [...list.querySelectorAll('li[role="option"]')];
        const row = focusGene !== undefined ? rows.find(r => r.dataset.gene === focusGene) : null;
        if (row) for (const r of rows) r.tabIndex = r === row ? 0 : -1;
        (row || list.querySelector('li[tabindex="0"]'))?.focus({ preventScroll: true });
      }
    },
  };

  // Stable bound callbacks: the TileLayer reads them off its props, and the
  // tile sublayers must see the CURRENT state, not a repaint-time closure.
  PVTranscripts._getTileData = PVTranscripts._getTileData.bind(PVTranscripts);
  PVTranscripts._renderTileSubLayers = PVTranscripts._renderTileSubLayers.bind(PVTranscripts);
  PVTranscripts._onTileError = PVTranscripts._onTileError.bind(PVTranscripts);
  PVTranscripts._noteDraw = PVTranscripts._noteDraw.bind(PVTranscripts);
  PVTranscripts._onHeaderClick = PVTranscripts._onHeaderClick.bind(PVTranscripts);
  PVTranscripts._depthCut = PVTranscripts._depthCut.bind(PVTranscripts);

  PVTranscripts._lib = {
    GENE_CAP, MAX_GENES, POINT_BUDGET, FRAG_BUDGET, GLOW_MIN_PX, PALETTE, NEUTRAL, LOOK, BLEND,
    GLOW_INJECT, MUTE, MUTE_INJECT, muteRgb, decodeGenes, decodeTile, drawFraction, pointBudget, profileArea,
    thinFraction, frameLook, densityP90, composeModelMatrix, b64ToBytes,
    CUT_BLOCK, qvPrefixTable, qvPrefixCount, tileDepthFraction, fmtDepth,
  };

  if (typeof window !== "undefined") window.PVTranscripts = PVTranscripts;
  else if (typeof globalThis !== "undefined") globalThis.PVTranscripts = PVTranscripts;

  // The tab. Loaded after tabs.js (TABS must exist); the strip is only built
  // when a dataset opens, so registering here is in time.
  if (typeof TABS !== "undefined" && TABS && typeof TABS.register === "function") {
    TABS.register({
      // The soft hyphen: the rail fits ~8 mono caps per line, so the label
      // breaks as TRAN- / SCRIPTS instead of TRANSCRI / PTS.
      id: "transcripts", icon: "grain", label: "Tran­scripts",
      priority: 34,
      visible(meta) { return PVTranscripts.available(meta); },
      build(panel, ctx) { PVTranscripts.mount(panel, ctx); },
      // Entering this tab shows the molecules and leaving it hides them: both
      // are TABS.activate's, which knows whether a click enters the tab or
      // lands on the one already open (that keeps the header toggle's choice).
      onActivate() { PVTranscripts.refreshPanel(); },
      // Only reached while this tab is the paint source, which is only while
      // the Depth replay paints the cells by a gene's count at its depth.
      hover(i) {
        return (typeof DEPTH_REPLAY !== "undefined" && DEPTH_REPLAY.hoverText) ? DEPTH_REPLAY.hoverText(i) : "";
      },
    });
  }
})();
