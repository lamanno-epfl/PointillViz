// PointillViz — Vector Glyphs: drawing a tool's `vectors` result as arrows.
//
// The viewer's half of the plugin contract's sixth result kind. A community
// tool returns anchors and components (see ARCHITECTURE.md, "Community
// tools"); this module owns everything about how they are DRAWN — the length
// map, the arrow sprite, the two deck.gl layers and the sign conventions that
// decide which way a head points. It computes no field and knows no
// statistics: the numerics live in the vector-field tool
// (tools/vector-field/vfield_core.py in the public registry) and run in the
// tool's own process, like every other tool.
//
// WHY THE LENGTH IS NOT THE TOOL'S TO CHOOSE
//
//   A tool declares a quantity; the viewer chooses how to show it. That is the
//   same division `cells` already follows — a tool returns values and the
//   viewer picks the ramp — and it is what keeps two tools from disagreeing
//   about what a long arrow means. So a tool hands back (u, v) in the units it
//   names, and the mapping from magnitude to on-screen length happens here,
//   once, against the lattice pitch the tool reported.
//
//   The map is a SQUARE ROOT against a robust percentile, not a linear one.
//   Gradient magnitude distributions are heavy-tailed, so a linear map leaves
//   many arrows only a few pixels long and the overlay reads as a few
//   dramatic hotspots in an empty field.
//
//   Length is in DATA space on purpose: it is a spatial derivative, so it must
//   pan and zoom rigidly with the tissue at zero per-frame cost. Only the shaft
//   width and the head size are pixel units, applied by the layer.
//
// WHERE THE ARROWS ARE REFUSED
//
//   `vectors` is the one result kind carrying COORDINATES, which makes it the
//   one whose meaning depends on the viewer and the tool agreeing about a
//   frame rather than about an index. Three modes break that agreement, and in
//   all three the overlay is withheld with a sentence rather than drawn in the
//   wrong place:
//
//     * an ATLAS COMPOSITION, where the viewer lays sections out on a runtime
//       grid the tool never sees, so every arrow would be offset by that
//       section's placement;
//     * EMBEDDING geometry, where VIEWER.positions holds UMAP coordinates and
//       a gradient over anatomy drawn as if it were over the embedding is a
//       meaningless image that looks entirely plausible — the worst outcome;
//     * the 3D and Landscape views, whose geometry is not the plane the
//       anchors were measured in.
//
// LAYER CONTRACT
//
//   available(meta) / buildLayers(ctx) mirror PVBoundaries, so viewer.js can
//   spread the result into its setProps sites the same way. Layers are
//   constructed FRESH on every call — deck.gl layer objects are single-use
//   descriptors, and re-passing a cached instance after it has been removed
//   renders nothing at all.

const PVVectorGlyphs = (function () {
  "use strict";

  const HEAD_PX = 11;      // head size at full magnitude
  const HEAD_MIN_PX = 4;   // ...and at the shortest drawn arrow
  const SHAFT_PX = 1.4;
  // Longest arrow, as a fraction of the lattice pitch. Just under one step, so
  // neighbouring arrows never overlap into a mat that has no readable
  // direction anywhere in it.
  const LEN_MAX_FRAC = 0.85;
  const LEN_MIN_FRAC = 0.18;   // ...of LEN_MAX, so the shortest arrow still reads
  // Percentile of |v| the longest arrow is scaled against. Robust rather than
  // the maximum: one runaway site would otherwise compress every real arrow.
  const REF_PCT = 0.95;

  // ---- arrow head sprite ---------------------------------------------------
  // One 64x64 canvas, built once, reused by every IconLayer. `mask: true` makes
  // the fragment shader use only the sprite's alpha and take RGB from the
  // per-instance colour, so a single white triangle tints for free.
  //
  // IconLayer is the ONLY layer in the vendored bundle that draws a
  // pixel-sized, per-instance-rotated quad anchored at a data-space point,
  // which is the only mechanism that keeps a head legible across the app's full
  // zoom range while the shaft stays in data space.
  let ARROW_ATLAS = null;
  function arrowAtlas() {
    if (ARROW_ATLAS || typeof document === "undefined") return ARROW_ATLAS;
    const c = document.createElement("canvas");
    c.width = 64; c.height = 64;
    const g = c.getContext("2d");
    if (!g) return null;
    g.clearRect(0, 0, 64, 64);
    g.fillStyle = "#fff";
    g.beginPath();
    // Tip at the right edge, base at the left. iconMapping's anchorX 10 lines
    // the sprite's BASE up with the arrow's data-space endpoint, so the head
    // grows forward from the shaft tip rather than straddling it.
    g.moveTo(60, 32); g.lineTo(10, 8); g.lineTo(20, 32); g.lineTo(10, 56);
    g.closePath(); g.fill();
    ARROW_ATLAS = c;
    return c;
  }

  const VG = {
    // ---- the installed field -----------------------------------------------
    field: null,            // { x, y, u, v, rgba, pitch, label, units, n }
    _buf: null,             // { src, dst, rgba, angle, size, n }
    _key: null,             // what _buf was built from
    _ref: 0,                // the magnitude the longest arrow stands for

    // =======================================================================
    // Availability. Arrows need real 2D spatial coordinates; everything else
    // about whether they CAN be drawn right now is blockedReason().
    // =======================================================================
    available(meta) {
      return !!(meta && meta.spatial && meta.spatial.mode === "2d" && meta.n_cells > 0);
    },

    hasField() { return !!(this.field && this.field.n > 0); },

    /**
     * Why the arrows are not on screen, as a sentence, or "" if they are.
     *
     * Returned rather than merely acted on because a silently absent overlay
     * is indistinguishable from a broken one, and the panel that offered the
     * button is the only place that can say which.
     */
    blockedReason(ctx) {
      const V = (typeof VIEWER !== "undefined") ? VIEWER : null;
      const meta = (ctx && ctx.meta) || (V && V.meta) || null;
      if (!this.available(meta)) {
        return "Arrows need a 2D spatial dataset.";
      }
      if (typeof ATLAS !== "undefined" && ATLAS.active) {
        return "Arrows are measured in the dataset's own coordinates, and an " +
               "atlas composition places its sections on a layout grid the tool " +
               "never sees — so they would land in the wrong place. Open a " +
               "single section to overlay them.";
      }
      const mode = (ctx && ctx.geometryMode) || (V && V.geometryMode);
      if (mode === "embedding") {
        return "Arrows are spatial. In embedding geometry the canvas is showing " +
               "UMAP coordinates, and drawing them over it would look entirely " +
               "plausible and mean nothing.";
      }
      if ((ctx && ctx.view3D) || (V && V.view3D)) {
        return "Arrows are drawn in the section plane; switch out of the 3D view to see them.";
      }
      if ((ctx && ctx.landscapeActive) || (V && V.landscapeActive)) {
        return "Arrows are drawn in the section plane; leave the Expression Landscape to see them.";
      }
      return "";
    },

    // =======================================================================
    // Install / remove. Both repaint: this module owns no paint function, so
    // unlike every setPaint-driven surface nothing else would trigger one and
    // the arrows would sit over the canvas until something unrelated repainted.
    // =======================================================================
    /**
     * @param {{x:number[],y:number[],u:number[],v:number[],rgba:Uint8Array,
     *          pitch:?number,label:?string,units:?string}} f
     * Arrays are parallel and already filtered to drawable arrows by the caller.
     */
    setField(f) {
      const n = f && f.x ? f.x.length : 0;
      if (!n) return this.clear();
      this.field = {
        x: f.x, y: f.y, u: f.u, v: f.v, rgba: f.rgba,
        pitch: Number(f.pitch) > 0 ? Number(f.pitch) : this._derivePitch(f.x, f.y),
        label: String(f.label || "vector"),
        units: String(f.units || ""),
        n,
      };
      this._key = null;
      this._repaint();
      return true;
    },

    clear() {
      const had = !!this.field;
      this.field = null; this._buf = null; this._key = null; this._ref = 0;
      if (had) this._repaint();
      return had;
    },

    resetForDatasetSwitch() { this.field = null; this._buf = null; this._key = null; this._ref = 0; },

    /**
     * A lattice pitch for a tool that declared none. Pure.
     *
     * sqrt(bounding area / count) — the spacing a square lattice of this many
     * anchors would have over this extent. Not the true nearest-anchor
     * distance for an irregular set, and it does not need to be: it only sets
     * the longest arrow, and being within a factor of two of the real spacing
     * is the difference between "readable" and "readable".
     */
    _derivePitch(x, y) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, n = 0;
      for (let i = 0; i < x.length; i++) {
        const a = x[i], b = y[i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        if (a < minX) minX = a; if (a > maxX) maxX = a;
        if (b < minY) minY = b; if (b > maxY) maxY = b;
        n++;
      }
      if (!n) return 1;
      const area = Math.max(maxX - minX, 1e-9) * Math.max(maxY - minY, 1e-9);
      return Math.sqrt(area / n) || 1;
    },

    // =======================================================================
    // Head orientation. Isolated here because it composes independent sign
    // conventions, and getting any one wrong produces arrows that look
    // entirely plausible and point wrong — the failure no magnitude, curl or
    // boundary test can detect. It is therefore MEASURED, not reasoned:
    // headless Chromium against this app's own OrthographicView, reading the
    // painted sprite's centroid back out of the framebuffer.
    //
    //   1. getAngle = A points the sprite tip along the screen unit vector
    //      (cos A, sin A) in CSS coordinates, y DOWN: a pure rotation, no
    //      reflection.
    //
    //   2. DATA +y RENDERS DOWNWARD. Despite OrthographicView({flipY: true}),
    //      data +x lands on screen 0 deg and data +y on screen 90 deg in that
    //      same y-down frame. The data-space angle and getAngle therefore live
    //      in the SAME frame and NO negation belongs anywhere.
    //
    //      This is the part that is easy to get backwards from first
    //      principles. "flipY is set, so negate" is wrong, and it is wrong for
    //      every arrow that is not exactly horizontal, by exactly -2*theta —
    //      which is why it has to be measured and not argued.
    //
    //   3. modelMatrix rotates the shaft's data-space endpoints by
    //      +rotation2D but never reaches getAngle, so the head re-applies that
    //      rotation here, with a PLUS, by 2. Only theta+rot is right:
    //      -(theta+rot), theta-rot and -theta+rot each point most heads 90 or
    //      180 deg wrong.
    // =======================================================================
    HEAD_SIGN: 1,
    _headAngle(dx, dy, rotDeg) {
      const theta = Math.atan2(dy, dx) * 180 / Math.PI;
      return this.HEAD_SIGN * (theta + (rotDeg || 0));
    },

    // =======================================================================
    // Buffers. Rebuilt only when the field or the 2D rotation moves, because
    // the head angle is the one quantity that depends on the camera.
    // =======================================================================
    _ensure() {
      const f = this.field;
      if (!f || !f.n) return false;
      const rot = (typeof VIEWER !== "undefined" && !VIEWER.view3D)
        ? (VIEWER.rotation2D || 0) : 0;
      const key = `${f.n}|${f.pitch}|${rot}`;
      if (this._key === key && this._buf) return true;

      const n = f.n;
      const mag = new Float64Array(n);
      for (let i = 0; i < n; i++) mag[i] = Math.hypot(f.u[i], f.v[i]);

      // Robust reference: a sorted copy is fine here — n is capped at 20,000
      // by the result contract, three orders below the cell counts elsewhere
      // in this app that justify a histogram.
      const sorted = Float64Array.from(mag).sort();
      const ref = sorted[Math.min(n - 1, Math.max(0, Math.round(REF_PCT * (n - 1))))] || 1;
      this._ref = ref;

      const lenMax = LEN_MAX_FRAC * f.pitch;
      const lenMin = LEN_MIN_FRAC * lenMax;
      const B = {
        src: new Float32Array(n * 3),
        dst: new Float32Array(n * 3),
        rgba: f.rgba,
        angle: new Float32Array(n),
        size: new Float32Array(n),
        n,
      };
      for (let i = 0; i < n; i++) {
        const m = mag[i] || 0;
        const t = Math.sqrt(Math.min(m / ref, 1));
        const len = lenMin + (lenMax - lenMin) * t;
        const ux = m > 0 ? f.u[i] / m : 0;
        const uy = m > 0 ? f.v[i] / m : 0;
        // Centre the shaft on the anchor so the arrow marks where the
        // measurement was taken, not where it happens to end.
        const hx = 0.5 * len * ux, hy = 0.5 * len * uy;
        const o = i * 3;
        B.src[o] = f.x[i] - hx; B.src[o + 1] = f.y[i] - hy; B.src[o + 2] = 0;
        B.dst[o] = f.x[i] + hx; B.dst[o + 1] = f.y[i] + hy; B.dst[o + 2] = 0;
        // atan2 is scale-invariant, so the unit direction is the whole input.
        B.angle[i] = this._headAngle(ux, uy, rot);
        // Head size follows the arrow's own magnitude. A fixed pixel head is
        // the right idea for legibility across zoom, but at a fitted
        // full-section view the shaft is only a few pixels long, so a constant
        // 11 px head paints several times the ink of its own shaft and the
        // arrow becomes a dot with a direction — length, the entire magnitude
        // channel, stops being readable.
        B.size[i] = HEAD_MIN_PX + (HEAD_PX - HEAD_MIN_PX) * t;
      }
      this._buf = B;
      this._key = key;
      return true;
    },

    // =======================================================================
    // deck.gl layers. Constructed FRESH every call — see the header note.
    // =======================================================================
    buildLayers(ctx) {
      ctx = ctx || {};
      const d = ctx.d || (typeof deck !== "undefined" ? deck : null);
      // Several .cjs tests stub only a handful of layer classes; an unguarded
      // d.LineLayer is undefined there and would throw inside repaint().
      if (!d || !d.LineLayer || !d.IconLayer) return [];
      if (!this.hasField()) return [];
      if (this.blockedReason(ctx)) return [];
      let ok = false;
      try { ok = this._ensure(); }
      catch (e) { console.warn("vector glyph layout failed:", e); return []; }
      if (!ok) return [];

      const B = this._buf;
      const atlas = arrowAtlas();
      const opacity = ctx.layerOpacity != null ? ctx.layerOpacity : 1;
      const cs = ctx.cs;
      const colorKey = this._key;
      const layers = [];

      layers.push(new d.LineLayer({
        id: "pv-vf-shaft",
        data: {
          length: B.n,
          attributes: {
            getSourcePosition: { value: B.src, size: 3 },
            getTargetPosition: { value: B.dst, size: 3 },
            getColor: { value: B.rgba, size: 4 },
          },
        },
        // widthUnits already defaults to "pixels" on LineLayer, but state it:
        // a shaft that scaled with zoom would read as a different measurement
        // at every camera distance.
        getWidth: SHAFT_PX,
        widthUnits: "pixels",
        widthMinPixels: 1,
        widthMaxPixels: 3,
        opacity,
        pickable: false,
        coordinateSystem: cs,
        modelMatrix: ctx.rotM || null,
        updateTriggers: { getColor: [colorKey] },
      }));

      if (atlas) {
        layers.push(new d.IconLayer({
          id: "pv-vf-head",
          data: {
            length: B.n,
            attributes: {
              getPosition: { value: B.dst, size: 3 },
              getAngle: { value: B.angle, size: 1 },
              getSize: { value: B.size, size: 1 },
              getColor: { value: B.rgba, size: 4 },
            },
          },
          iconAtlas: atlas,
          iconMapping: { head: { x: 0, y: 0, width: 64, height: 64, anchorX: 10, anchorY: 32, mask: true } },
          getIcon: () => "head",
          sizeUnits: "pixels",
          sizeMinPixels: HEAD_MIN_PX,
          sizeMaxPixels: 20,
          billboard: false,
          alphaCutoff: 0.05,
          opacity,
          pickable: false,
          coordinateSystem: cs,
          modelMatrix: ctx.rotM || null,
          updateTriggers: { getColor: [colorKey], getAngle: [colorKey], getSize: [colorKey] },
        }));
      }
      return layers;
    },

    // =======================================================================
    // Readout for the panel that installed the field.
    // =======================================================================
    summary() {
      if (!this.hasField()) return null;
      return {
        drawn: this.field.n,
        pitch: this.field.pitch,
        ref: this._ref,
        units: this.field.units,
        label: this.field.label,
      };
    },

    _repaint() { if (typeof VIEWER !== "undefined" && VIEWER.repaint) VIEWER.repaint(); },

    HEAD_PX, HEAD_MIN_PX, SHAFT_PX, LEN_MAX_FRAC, LEN_MIN_FRAC, REF_PCT,
  };

  return VG;
})();

// Exposed on window to match PVBoundaries / PVImageTiles, so the .cjs test
// harnesses (which set up a fake window rather than a module scope) find it the
// same way they find the others.
if (typeof window !== "undefined") window.PVVectorGlyphs = PVVectorGlyphs;
if (typeof module !== "undefined" && module.exports) module.exports = PVVectorGlyphs;
