// PointillViz — distance-gradient analysis.
// Three reference geometries × any feature (gene / cell-type / niche /
// continuous / obsm):
//   line     A→B. A cell within the band projects perpendicularly onto the
//            segment; its position is how far along A→B that foot lies.
//   curve    an open curve the user draws. The line mode generalised: a cell
//            within the band projects onto its NEAREST point of the curve, and
//            its position is the arc length from the curve's start to that
//            point. The band's half-width is a Band % of the curve's length,
//            as it is of the line's; the curve keeps its own Band % (2% by
//            default, the line's is 10%).
//   polygon  radial, in 10 angular sectors around a closed polygon.
// Algorithm: Whittaker–Eilers smoother + Catmull–Rom rendering +
// ray-polygon intersection + per-sector adaptive height.
//
// WHERE THE PROFILE IS DRAWN. By default the line and polygon profiles go into
// #gradient-svg, anchored to the drawn geometry in data coordinates so they
// pan + zoom with the canvas. On request — and always for a curve, whose bends
// would fold an on-tissue chart over itself — the profile is drawn instead as
// an ordinary chart in the popup's profile panel (#gradient-profile), under
// the controls, with the distance in data units on its x-axis.

const POLY_NRAYS = 10;
const A_VS_OUTLINE_COLOR = "#3d5afe";   // matches lasso accent
const SECTOR_PALETTE = [
  "#e74c3c", "#f39c12", "#f1c40f", "#2ecc71", "#1abc9c",
  "#3498db", "#9b59b6", "#e84393", "#fd79a8", "#a29bfe",
];
// Curve mode. The stroke is simplified at hand-tremor scale, splined, and
// resampled into at most CURVE_MAX_SEGMENTS equal arcs, which bounds the
// per-cell projection cost however long or wiggly the drawing was.
const CURVE_MAX_SEGMENTS = 256;
const CURVE_SEGMENT_PX = 3;     // target arc per segment, in screen px when drawn
const CURVE_SIMPLIFY_PX = 2.5;  // Douglas–Peucker tolerance (hand tremor), screen px
const CURVE_SAMPLE_PX = 3;      // a sketch takes a point every 3 px of movement
const CURVE_MERGE_PX = 4;       // a click this close to the last point adds none
const CURVE_DRAG_PX = 6;        // movement that turns a press into a sketch
// The Smooth slider's stops: the Whittaker–Eilers lambda at each position, 0
// being off. The position is an index into this list, the one place the levels
// are written; GRADIENT.smooth holds the lambda itself, not the position.
const GRADIENT_SMOOTH_LEVELS = [0, 1, 2, 5, 10, 20, 50, 100, 200, 500];
function gradientSmoothText(lambda) { return lambda > 0 ? String(lambda) : "off"; }

const GRADIENT = {
  // UI mode
  active: false,
  mode: "line",                // "line" | "curve" | "polygon"
  drawing: false,
  // Geometry (data coords)
  line: null,                  // { a:{x,y}, b:{x,y} }
  poly: null,                  // array of {x,y}    (polygon vertices)
  polyClosed: false,
  curvePts: null,              // the points as drawn, array of {x,y}
  curve: null,                 // the finished, smoothed curve — see gradientBuildCurve()
  curveDrawing: false,         // a curve is open and still taking points
  _curveStroke: null,          // { sx, sy, moved } while the button is held in Curve mode
  _curveVersion: 0,
  // Feature
  feature: null,               // see featureValues spec
  metric: "mean",              // "mean" | "pct" | "both"
  // Where the line / polygon profile is drawn: "tissue" (default) | "panel".
  // A curve's profile is always drawn in the panel.
  profileWhere: "tissue",
  // Cached projections + results
  proj: null,                  // { mode: 'line'|'curve'|'polygon', ... } from compute*
  transect: null,              // { proj, bins, kind, label }
  _projCache: null,            // { key, fields, proj } — a slider that only re-bins keeps it
  _fvCache: null,              // { key, fields, genes, fv } — the last feature's values
  _hover: null,                // { bin, nBins } while the panel chart is hovered
  // Tuning (synced with sliders)
  bins: 30,
  smooth: 2,                   // the smoother's lambda itself; 0 = off
  bandPct: 10,                 // line: % of length
  curveBandPct: 2,             // curve: % of length (see activeBandPct)
  polyRadius: 500,             // polygon outer mode (data units)
  polyBandPct: 100,            // polygon sector angular tolerance
  polyDirection: "outer",      // "outer" | "inner"
  // Cancellation token so dragging sliders / typing doesn't pile up stale results
  runToken: 0,

  // ---- public API ----------------------------------------------------------

  // One shared capability check for the existing header tool and the Tools
  // launcher. A distance gradient needs a real 2D coordinate pair and at
  // least one feature from the same catalog its picker already consumes.
  isAvailable(ctx) {
    const meta = ctx?.meta || VIEWER.meta;
    const fields = ctx?.fields || VIEWER.fields;
    const n = meta?.n_cells || 0;
    if (meta?.spatial?.mode !== "2d" || !n || !fields?.x || !fields?.y) return false;
    if (fields.x.length !== n || fields.y.length !== n) return false;
    const catalog = VIEWER.featureCatalog ? VIEWER.featureCatalog() : [];
    return catalog.length > 0;
  },

  // Apply isAvailable() to the header button. Called on every dataset open /
  // switch (VIEWER.open) and once at init, so the button's presence always
  // reflects the SAME predicate that guards activation — the two can't drift.
  //
  // Hidden with display:none, matching the existing per-dataset header-button
  // precedent (_wireLayoutPopover's Layout button). That alone removes the
  // button from the tab order and the accessibility tree; aria-hidden and
  // tabindex are set alongside so the intent is explicit and testable, and
  // both are removed again when the button comes back.
  syncAvailability(ctx) {
    const ok = this.isAvailable(ctx);
    const btn = document.getElementById("btn-gradient");
    if (btn) {
      btn.style.display = ok ? "" : "none";
      if (ok) { btn.removeAttribute("aria-hidden"); btn.removeAttribute("tabindex"); }
      else { btn.setAttribute("aria-hidden", "true"); btn.setAttribute("tabindex", "-1"); }
    }
    // Switching from a supported to an unsupported dataset while the tool is
    // open must close it through the normal lifecycle, never leave it armed.
    if (!ok && this.active) this.setActive(false);
    return ok;
  },

  // Tools-tab entry point: open the ONE canonical popup and arm its existing
  // drawing interaction. Mode, feature, metric, geometry, and results remain
  // owned by GRADIENT and are preserved exactly as with the header button.
  openFromTools(ctx) {
    if (!this.isAvailable(ctx)) return false;
    this.setActive(true);
    return this.active;
  },

  setActive(on) {
    const next = !!on;
    // Don't open the gradient tool when the workspace isn't the active view.
    if (next && typeof isViewerActive === "function" && !isViewerActive()) return;
    // The ONE availability gate for every entry point — header button, the
    // "G" keybinding and openFromTools all land here, so an unsupported
    // dataset can never arm the tool. Deactivation is always allowed.
    if (next && !this.isAvailable()) return;
    if (this.active === next) return;
    this.active = next;
    document.getElementById("btn-gradient")?.classList.toggle("btn-primary", this.active);
    if (next) {
      VIEWER._setActiveTool?.("gradient");
      this._openPopup();
      // Disable deck interactions while drawing (same trick as lasso).
      this._setDeckPointerEvents(false);
    } else {
      this._setDeckPointerEvents(true);
      this._hidePopup();
      this._clearGeom();
      this._redrawOverlay();
      this._renderProfilePanel();
      if (VIEWER._activeTool === "gradient") VIEWER._activeTool = null;
    }
  },

  // "+" (EXPORT_ADD.plot): the transect as a table (per bin — or per sector
  // and bin for a polygon — mean, % expressing, cells) and each cell's
  // position as columns: along a line or a curve, the fraction of the way
  // from A and the distance from A (empty outside the band); around a
  // polygon, the signed distance to its edge (negative inside). The stage
  // with the drawn geometry and chart is the picture; the geometry, the
  // feature and every slider are what Open puts back.
  _mountAdd() {
    if (typeof EXPORT_ADD === "undefined") return;
    const popup = document.getElementById("gradient-popup");
    if (!popup) return;
    const r2 = (v) => Math.round(v * 100) / 100;
    const geomKey = () => {
      if (this.mode === "line") return this.line ? `L${[this.line.a.x, this.line.a.y, this.line.b.x, this.line.b.y].map(r2).join(",")}` : "";
      if (this.mode === "curve") return this.curve ? `C${this.curve.control.map(p => `${r2(p.x)},${r2(p.y)}`).join(";")}:${this.curve.xs.length - 1}` : "";
      return (this.poly && this.polyClosed) ? `P${this.poly.map(p => `${r2(p.x)},${r2(p.y)}`).join(";")}:${this.polyDirection}:${this.polyRadius}:${this.polyBandPct}` : "";
    };
    const shape = () => this.mode === "line" ? "A→B line" : this.mode === "curve" ? "curve" : `polygon (${this.polyDirection})`;
    const units = () => (VIEWER.meta && VIEWER.meta.spatial && VIEWER.meta.spatial.units) || null;
    const cellColumns = (p) => {
      if (p.mode === "polygon") {
        // A cell without coordinates has no distance (its projection reads Infinity): empty.
        const d = Float32Array.from(p.sdist, (v) => (Number.isFinite(v) ? v : NaN));
        return [{ name: "gradient_signed_distance", type: "float", values: d, unit: units() }];
      }
      const n = p.tArr.length, frac = new Float32Array(n), dist = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const inBand = p.inBand[i] === 1;
        frac[i] = inBand ? p.tArr[i] : NaN;
        dist[i] = inBand ? p.tArr[i] * p.len : NaN;
      }
      return [{ name: "gradient_position", type: "float", values: frac },
              { name: "gradient_distance", type: "float", values: dist, unit: units() }];
    };
    EXPORT_ADD.plot(popup, {
      id: "gradient.transect", tab: null, label: "this gradient", slot: ".analysis-popup-head",
      key: () => (this.active && this.transect && this.feature && geomKey())
        ? `grad:${VIEWER.meta ? VIEWER.meta.name : ""}:${JSON.stringify(this.feature)}:${this.mode}:${geomKey()}:${this.bins}:${this.smooth}:${this.activeBandPct()}:${this.metric}` : null,
      title: () => `Gradient of ${this.transect.label || this.feature} · ${shape()}`,
      data: () => {
        const t = this.transect, rows = [];
        const columns = t.proj ? cellColumns(t.proj) : [];
        if (this.mode === "line" || this.mode === "curve") {
          const n = t.bins.mean.length;
          for (let i = 0; i < n; i++) rows.push([i + 1, (i + 0.5) / n, (i + 0.5) / n * (t.bins.len || 0), t.bins.mean[i], t.bins.pct[i], t.bins.total[i], t.bins.expr[i]]);
          const geometry = this.mode === "line"
            ? { mode: "line", a: this.line.a, b: this.line.b, band_pct: this.bandPct, feature: this.feature, kind: t.kind }
            : { mode: "curve", control_points: this.curve.control.map(p => ({ x: p.x, y: p.y })), length: this.curve.total,
                band_pct: this.curveBandPct, feature: this.feature, kind: t.kind };
          return { columns,
                   tables: [{ name: "gradient_transect", columns: ["bin", "fraction_a_to_b", "distance", "mean", "pct_expressing", "cells", "expressing"], rows }],
                   objects: { gradient_geometry: geometry } };
        }
        const pa = t.bins.perAngle, nS = pa.mean.length;
        for (let k = 0; k < nS; k++) { const n = pa.mean[k].length; for (let i = 0; i < n; i++) rows.push([k + 1, i + 1, (i + 0.5) / n, pa.mean[k][i], pa.pct[k][i], pa.total[k][i]]); }
        return { columns,
                 tables: [{ name: "gradient_transect", columns: ["sector", "bin", "fraction", "mean", "pct_expressing", "cells"], rows }],
                 objects: { gradient_geometry: { mode: "polygon", vertices: this.poly, direction: this.polyDirection, radius: this.polyRadius, band_pct: this.polyBandPct, feature: this.feature, kind: t.kind } } };
      },
      picture: async () => {
        const got = await EXPORT_ADD.pictureOf("stage");
        if (!got || !got.canvas) return null;
        // The geometry and the chart live on the overlay SVG: drawn on top.
        const svg = document.getElementById("gradient-svg");
        if (svg) { try { const ov = await EXPORT_ADD._pictureOfSvg(svg); if (ov && ov.canvas) got.canvas.getContext("2d").drawImage(ov.canvas, 0, 0, got.canvas.width, got.canvas.height); } catch (_) {} }
        return got.canvas;
      },
      params: () => ({ feature: (this.transect && this.transect.label) || (typeof this.feature === "string" ? this.feature : JSON.stringify(this.feature)), mode: this.mode, bins: this.bins, smooth: this.smooth, metric: this.metric,
                       band_pct: this.mode === "polygon" ? this.polyBandPct : this.activeBandPct(), radius: this.mode === "polygon" ? this.polyRadius : null,
                       direction: this.mode === "polygon" ? this.polyDirection : null, cells: this.transect && this.transect.proj ? this.transect.proj.countIn : null }),
      fields: () => [
        { key: "bins", label: "Bins", type: "range", min: 5, max: 100, step: 1 },
        { key: "smooth", label: "Smoothing", type: "range", min: 0, max: 5, step: 1 },
        { key: "metric", label: "Curve", type: "select", options: [{ value: "both", label: "mean and % expressing" }, { value: "mean", label: "mean" }, { value: "pct", label: "% expressing" }] },
        { key: "bandPct", param: "band_pct", label: "Band width", type: "range", min: 1, max: 50, step: 1, unit: "%", when: (st) => st.mode !== "polygon" },
        { key: "polyRadius", param: "radius", label: "Outer radius", type: "range", min: 10, max: 2000, step: 10, when: (st) => st.mode === "polygon" },
        { key: "polyBandPct", label: "Band width", type: "range", min: 1, max: 50, step: 1, unit: "%", when: (st) => st.mode === "polygon" },
        { key: "polyDirection", param: "direction", label: "Direction", type: "select", options: [{ value: "outer", label: "outward" }, { value: "inner", label: "inward" }], when: (st) => st.mode === "polygon" },
      ],
      state: () => ({ mode: this.mode, feature: this.feature, line: this.line ? JSON.parse(JSON.stringify(this.line)) : null,
                      poly: this.poly ? this.poly.map(p => ({ x: p.x, y: p.y })) : null, polyClosed: !!this.polyClosed, polyDirection: this.polyDirection,
                      // A curve is its control points and its number of segments: rebuilt from them, it is the same curve.
                      curve: this.curve ? { control: this.curve.control.map(p => ({ x: p.x, y: p.y })), total: this.curve.total, segments: this.curve.xs.length - 1 } : null,
                      // bandPct is the Band % of the mode kept: Line's or Curve's.
                      bins: this.bins, smooth: this.smooth, bandPct: this.activeBandPct(), polyRadius: this.polyRadius, polyBandPct: this.polyBandPct, metric: this.metric,
                      camera: EXPORT_ADD._cameraRecipe() }),
      leave: () => this.setActive(false),
      restore: async (st) => {
        if (!st || !st.feature) throw new Error("this gradient kept no settings");
        this.setActive(true);
        if (!this.active) throw new Error("the gradient tool is not available here");
        if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
        this.mode = (st.mode === "polygon" || st.mode === "curve") ? st.mode : "line";
        this._syncModeControls();
        this.feature = st.feature;
        this.metric = st.metric || "mean";
        document.querySelectorAll("[data-grad-metric]").forEach(b => b.classList.toggle("active", b.dataset.gradMetric === this.metric));
        this.polyDirection = st.polyDirection || "outer";
        document.querySelectorAll("[data-grad-dir]").forEach(b => b.classList.toggle("active", b.dataset.gradDir === this.polyDirection));
        const slider = (id, valId, v, fmt) => { const sl = document.getElementById(id), lbl = document.getElementById(valId); if (!Number.isFinite(v)) return; if (sl) sl.value = String(v); if (lbl) lbl.textContent = fmt(v); };
        if (Number.isFinite(st.bins)) this.bins = st.bins; slider("gradient-bins", "gradient-bins-val", this.bins, v => `${v | 0}`);
        if (Number.isFinite(st.smooth)) this.smooth = st.smooth; slider("gradient-smooth", "gradient-smooth-val", this.smooth, v => `${v | 0}`);
        if (Number.isFinite(st.bandPct)) this._setActiveBandPct(st.bandPct);
        this._syncBandSlider();
        if (Number.isFinite(st.polyRadius)) this.polyRadius = st.polyRadius; slider("gradient-radius", "gradient-radius-val", this.polyRadius, v => `${v | 0}`);
        if (Number.isFinite(st.polyBandPct)) this.polyBandPct = st.polyBandPct; slider("gradient-poly-band", "gradient-poly-band-val", this.polyBandPct, v => `${v | 0}%`);
        this._rebuildFeatureList("");
        this.line = st.line ? JSON.parse(JSON.stringify(st.line)) : null;
        this.poly = st.poly ? st.poly.map(p => ({ x: p.x, y: p.y })) : null;
        this.polyClosed = !!st.polyClosed;
        this.drawing = false;
        this.curvePts = null; this.curveDrawing = false; this._curveStroke = null;
        const c = st.curve;
        const k = c && Number.isInteger(c.segments) ? c.segments : 0;
        this.curve = (this.mode === "curve" && c && Array.isArray(c.control) && k > 0)
          ? gradientBuildCurve(c.control, { simplify: 0, minSegments: k, maxSegments: k }) : null;
        if (this.curve) this._curveVersion++;
        await this._recomputeAndRender();
      },
    });
  },

  reset() {
    this._clearGeom();
    this.transect = null;
    this.proj = null;
    this._redrawOverlay();
    this._renderPopupStatus();
    this._renderProfilePanel();
  },

  init() {
    if (this._initted) return;
    this._initted = true;

    document.getElementById("btn-gradient")?.addEventListener("click", () => {
      this.setActive(!this.active);
    });
    this.syncAvailability();          // correct state before the first dataset paints
    document.querySelector(".gradient-close")?.addEventListener("click", () => this.setActive(false));

    // Mode tabs
    document.querySelectorAll("[data-grad-mode]").forEach(btn => {
      btn.addEventListener("click", () => this._setMode(btn.dataset.gradMode));
    });

    // Direction
    document.querySelectorAll("[data-grad-dir]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-grad-dir]").forEach(b => b.classList.toggle("active", b === btn));
        this.polyDirection = btn.dataset.gradDir;
        this._recomputeAndRender();
      });
    });

    // Metric
    document.querySelectorAll("[data-grad-metric]").forEach(btn => {
      btn.addEventListener("click", () => {
        document.querySelectorAll("[data-grad-metric]").forEach(b => b.classList.toggle("active", b === btn));
        this.metric = btn.dataset.gradMetric;
        this._redrawOverlay();
        this._renderProfilePanel();
      });
    });

    // Where the line / polygon profile is drawn (a curve's is always the panel).
    document.querySelectorAll("[data-grad-profile]").forEach(btn => {
      btn.addEventListener("click", () => {
        this.profileWhere = btn.dataset.gradProfile === "panel" ? "panel" : "tissue";
        this._hover = null;
        this._syncModeControls();
        this._redrawOverlay();
        this._renderProfilePanel();
      });
    });

    // Sliders. A recompute is coalesced to one per frame: dragging the Band
    // slider over a few million cells must not queue one projection per
    // input event.
    const wire = (id, valId, fmt, set) => {
      const sl = document.getElementById(id); const lbl = document.getElementById(valId);
      if (!sl) return;
      sl.addEventListener("input", () => {
        const v = parseFloat(sl.value);
        if (lbl) lbl.textContent = fmt(v);
        set(v);
        this._scheduleRecompute();
      });
    };
    wire("gradient-bins",      "gradient-bins-val",      v => `${v|0}`,        v => this.bins = v|0);
    wire("gradient-smooth",    "gradient-smooth-val",    i => gradientSmoothText(GRADIENT_SMOOTH_LEVELS[i]), i => this.smooth = GRADIENT_SMOOTH_LEVELS[i]);
    wire("gradient-band",      "gradient-band-val",      v => `${v|0}%`,       v => this._setActiveBandPct(v));
    wire("gradient-radius",    "gradient-radius-val",    v => `${v|0}${(VIEWER.meta?.spatial?.units || "u")[0]==="µ"?"µm":""}`, v => this.polyRadius = v);
    wire("gradient-poly-band", "gradient-poly-band-val", v => `${v|0}%`,       v => this.polyBandPct = v);
    const smoothSlider = document.getElementById("gradient-smooth");
    if (smoothSlider) smoothSlider.max = GRADIENT_SMOOTH_LEVELS.length - 1;
    this._syncSmoothSlider();

    // Feature picker
    document.getElementById("gradient-feature-group")?.addEventListener("change", () => this._rebuildFeatureList(""));
    document.getElementById("gradient-feature-search")?.addEventListener("input", e => this._rebuildFeatureList(e.target.value));

    // Mouse handlers on the canvas wrap for drawing geometry
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (wrap) {
      wrap.addEventListener("mousedown", e => this._onMouseDown(e));
      window.addEventListener("mousemove", e => this._onMouseMove(e));
      window.addEventListener("mouseup",   e => this._onMouseUp(e));
      wrap.addEventListener("dblclick", e => this._onDoubleClick(e));
      wrap.addEventListener("wheel", e => this._forwardWheel(e), { passive: false });
    }

    // Redraw overlay on viewport changes so chart stays anchored
    window.addEventListener("resize", () => this._redrawOverlay());

    // Keybinding
    window.addEventListener("keydown", e => {
      if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" || e.target.tagName === "SELECT") return;
      // While a curve is open: Enter finishes it, Backspace takes back its
      // last point. preventDefault also keeps Enter from pressing whatever
      // button still holds focus (the Curve tab, typically).
      if (this.active && this.mode === "curve" && this.curveDrawing) {
        if (e.key === "Enter") { e.preventDefault(); this._finishCurve(); return; }
        if (e.key === "Backspace") { e.preventDefault(); this._curveUndo(); return; }
      }
      if (e.key === "g" || e.key === "G") this.setActive(!this.active);
      if (e.key === "Escape" && this.active) this.setActive(false);
    });
  },

  // Called by viewer after every paint / view-state change. Even when the
  // tool isn't actively armed, we still need to track the geometry so the
  // line / curve / polygon stays anchored on the data while the user pans
  // and zooms with a finalized analysis on screen.
  onViewStateChange() {
    if (!this.line && !this.poly && !this.curve && !this.curvePts) return;
    this._redrawOverlay();
  },

  // ---- popup wiring --------------------------------------------------------
  _openPopup() {
    const popup = document.getElementById("gradient-popup");
    if (popup) popup.style.display = "";
    this._ensureDefaultFeature();
    this._populateFeatureGroups();
    this._rebuildFeatureList("");
    this._syncModeControls();
    this._renderPopupStatus();
    this._renderProfilePanel();
    // The export hook exists from the moment the popup does (its "+" stays
    // disabled until a transect is drawn), so an item can reopen a gradient
    // after a reload.
    this._mountAdd();
  },
  _hidePopup() {
    const popup = document.getElementById("gradient-popup");
    if (popup) popup.style.display = "none";
  },
  _setMode(mode) {
    this.mode = (mode === "curve" || mode === "polygon") ? mode : "line";
    this._syncModeControls();
    this._syncBandSlider();
    this._clearGeom();
    this._redrawOverlay();
    this._renderPopupStatus();
    this._renderProfilePanel();
  },
  // The ONE place the popup's mode-dependent controls are shown or hidden.
  //   .line-only  "Band %" — the perpendicular half-width as a fraction of the
  //               line's or the curve's length (line + curve).
  //   .poly-only  the polygon's radius and angular tolerance.
  //   Direction   polygon only. Profile (tissue | panel): line + polygon — a
  //               curve's profile is always in the panel.
  _syncModeControls() {
    const m = this.mode;
    document.querySelectorAll("[data-grad-mode]").forEach(b => {
      const on = b.dataset.gradMode === m;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", on ? "true" : "false");
    });
    const lineLike = m === "line" || m === "curve";
    document.querySelectorAll(".line-only").forEach(el => el.style.display = lineLike ? "" : "none");
    document.querySelectorAll(".poly-only").forEach(el => el.style.display = m === "polygon" ? "" : "none");
    const dirRow = document.getElementById("gradient-poly-dir-row");
    if (dirRow) dirRow.style.display = m === "polygon" ? "" : "none";
    const profRow = document.getElementById("gradient-profile-row");
    if (profRow) profRow.style.display = m === "curve" ? "none" : "";
    document.querySelectorAll("[data-grad-profile]").forEach(b => {
      const on = b.dataset.gradProfile === this.profileWhere;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", on ? "true" : "false");
    });
  },
  // The slider shows GRADIENT.smooth however it was set: at start-up, by the
  // slider itself, or from outside (a script) before a recompute. A
  // lambda off the list is computed and read out as given, with the thumb on
  // the nearest level.
  _syncSmoothSlider() {
    const sl = document.getElementById("gradient-smooth");
    if (!sl) return;
    const levels = GRADIENT_SMOOTH_LEVELS, lambda = this.smooth;
    const at = levels.reduce((best, l, i) => Math.abs(l - lambda) < Math.abs(levels[best] - lambda) ? i : best, 0);
    if (Number(sl.value) !== at) sl.value = at;
    const text = gradientSmoothText(lambda);
    sl.setAttribute("aria-valuetext", lambda > 0 ? `lambda ${text}` : text);
    const lbl = document.getElementById("gradient-smooth-val");
    if (lbl) lbl.textContent = text;
  },
  // The picker's catalog: the shared feature catalog with its genes moved to
  // the front, so the group menu, the "All features" list and the default
  // feature all start at Genes.
  _catalog() {
    const cat = VIEWER.featureCatalog ? VIEWER.featureCatalog() : [];
    return cat.filter(c => c.kind === "gene").concat(cat.filter(c => c.kind !== "gene"));
  },
  _populateFeatureGroups() {
    const sel = document.getElementById("gradient-feature-group");
    if (!sel) return;
    const cat = this._catalog();
    const groups = Array.from(new Set(cat.map(c => c.group)));
    sel.innerHTML = '<option value="__all__">All features</option>' +
      groups.map(g => `<option value="${escapeHtml(g)}">${escapeHtml(g)}</option>`).join("");
  },
  _ensureDefaultFeature() {
    const catalog = this._catalog();
    if (!catalog.length) { this.feature = null; return null; }

    // Preserve a valid user choice. JSON equality is the module's existing
    // feature identity contract and is also used by the list highlight.
    const current = catalog.find(it => this._sameFeature(this.feature, it.value));
    if (current) return current;

    // Fresh or stale dataset state: choose a deterministic, useful default.
    // Genes come first (the gene detected in the most cells heads the
    // catalog's gene list), followed by Cell Types, Niches, continuous
    // fields, and finally any other feature the shared catalog may expose.
    const priority = { gene: 0, celltype: 1, niche: 2, continuous: 3, obsm: 4 };
    const selected = catalog
      .map((it, index) => ({ it, index, rank: priority[it.kind] ?? 5 }))
      .sort((a, b) => a.rank - b.rank || a.index - b.index)[0].it;

    this.feature = selected.value;
    this.mode = "line";
    this.metric = "mean";
    this._clearGeom();

    // Keep the canonical controls in sync with the new state. This runs only
    // for an absent/invalid feature, never when reopening a valid selection.
    document.querySelectorAll("[data-grad-metric]").forEach(btn =>
      btn.classList.toggle("active", btn.dataset.gradMetric === this.metric));
    this._syncModeControls();
    this._syncBandSlider();
    const group = document.getElementById("gradient-feature-group");
    if (group) group.value = "__all__";
    const search = document.getElementById("gradient-feature-search");
    if (search) search.value = "";
    return selected;
  },
  _rebuildFeatureList(filterText) {
    const list = document.getElementById("gradient-feature-list");
    if (!list) return;
    const cat = this._catalog();
    const groupSel = document.getElementById("gradient-feature-group")?.value || "__all__";
    const f = (filterText || "").toLowerCase();
    let items = cat;
    if (groupSel !== "__all__") items = items.filter(c => c.group === groupSel);
    if (f) items = items.filter(c => c.label.toLowerCase().includes(f) || c.group.toLowerCase().includes(f));
    items = items.slice(0, 400);
    list.innerHTML = "";
    let curGroup = null;
    for (const it of items) {
      if (it.group !== curGroup) {
        const h = document.createElement("li");
        h.className = "group-hdr";
        h.textContent = it.group;
        list.appendChild(h);
        curGroup = it.group;
      }
      const li = document.createElement("li");
      li.innerHTML = `<span class="label">${escapeHtml(it.label)}</span><span class="count">${it.kind}</span>`;
      if (this._sameFeature(this.feature, it.value)) li.classList.add("selected");
      li.addEventListener("click", () => {
        this.feature = it.value;
        list.querySelectorAll("li").forEach(x => x.classList.toggle("selected", x === li));
        this._recomputeAndRender();
      });
      list.appendChild(li);
    }
  },
  _sameFeature(a, b) { return a && b && JSON.stringify(a) === JSON.stringify(b); },
  _renderPopupStatus() {
    const el = document.getElementById("gradient-status");
    if (el) {
      let text = "";
      if (!this.feature) text += "Pick a feature, then draw a line (click → drag → release), a curve (click points or drag; double-click or Enter to finish) or a polygon (click vertices; click the first vertex again to close).\n";
      if (this.mode === "line"    && !this.line)  text += this.feature ? "Click and drag on the canvas to draw the A→B line." : "";
      if (this.mode === "curve") {
        if (this.curveDrawing) {
          const n = this.curvePts ? this.curvePts.length : 0;
          text += `${n} point${n === 1 ? "" : "s"} · double-click or press Enter to finish · Backspace removes the last point.`;
        } else if (!this.curve) {
          text += this.feature ? "Click points along the curve, or press and drag to sketch it; double-click or press Enter to finish." : "";
        }
      }
      if (this.mode === "polygon" && (!this.poly || this.poly.length < 3 || !this.polyClosed)) text += this.feature ? "Click polygon vertices on the canvas; click the first vertex again (or double-click) to close." : "";
      if (this.transect) {
        const p = this.transect.proj;
        const total = (p.countIn ?? 0);
        text += `\n${total.toLocaleString()} cells in analysis · feature: ${this.transect.label || "?"}`;
      }
      el.textContent = text.trim();
    }
    // The header badge: how many cells the profile on screen is made of.
    const badge = document.getElementById("gradient-cell-count");
    if (badge) {
      const n = this.transect ? (this.transect.proj.countIn ?? 0) : null;
      badge.textContent = n == null ? "" : `${n.toLocaleString()} cells`;
      badge.hidden = n == null;
    }
  },
  _setDeckPointerEvents(on) {
    const c = document.getElementById("deck-canvas");
    if (c) c.style.pointerEvents = on ? "" : "none";
  },
  // While the tool owns the pointer the map canvas takes no events (see
  // _setDeckPointerEvents), so a wheel turn over the canvas area is handed to
  // it here: its own controller zooms around the cursor, during a drawing as
  // before one. The handed-on copy targets the canvas and is passed over.
  _forwardWheel(e) {
    if (!this.active || VIEWER._activeTool !== "gradient" || VIEWER.view3D) return;
    const canvas = document.getElementById("deck-canvas");
    if (!canvas || e.target === canvas) return;
    e.preventDefault();
    canvas.dispatchEvent(new WheelEvent("wheel", {
      deltaX: e.deltaX, deltaY: e.deltaY, deltaZ: e.deltaZ, deltaMode: e.deltaMode,
      clientX: e.clientX, clientY: e.clientY, screenX: e.screenX, screenY: e.screenY,
      ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, altKey: e.altKey, metaKey: e.metaKey,
      bubbles: true, cancelable: true,
    }));
  },
  // Line and Curve each keep their own Band %; the slider shows and sets the
  // one of the mode on screen.
  activeBandPct() { return this.mode === "curve" ? this.curveBandPct : this.bandPct; },
  _setActiveBandPct(v) {
    if (this.mode === "curve") this.curveBandPct = v;
    else this.bandPct = v;
  },
  _syncBandSlider() {
    const v = this.activeBandPct();
    const sl = document.getElementById("gradient-band"), lbl = document.getElementById("gradient-band-val");
    if (sl && Number(sl.value) !== v) sl.value = String(v);
    if (lbl) lbl.textContent = `${v | 0}%`;
  },

  // ---- mouse handlers ------------------------------------------------------
  _screenXY(e) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  },
  _toData(e) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (VIEWER.view3D) return null;        // gradient only supported in 2D for now
    const p = VIEWER.unprojectToData(sx, sy);
    return p ? { x: p[0], y: p[1] } : null;
  },
  // Screen distance between a data point and a screen position.
  _screenDist(p, s) {
    const q = VIEWER.projectToScreen(p.x, p.y);
    return q ? Math.hypot(q[0] - s[0], q[1] - s[1]) : Infinity;
  },
  // Screen pixels per data unit at (x, y). The 2D view is a uniform zoom,
  // possibly turned by a multiple of 90°, so one step along x tells it.
  _pxPerData(x, y) {
    const a = VIEWER.projectToScreen(x, y, undefined, this._dims);
    const b = VIEWER.projectToScreen(x + 1, y, undefined, this._dims);
    const d = (a && b) ? Math.hypot(b[0] - a[0], b[1] - a[1]) : 0;
    return d > 0 && Number.isFinite(d) ? d : 1;
  },
  _onMouseDown(e) {
    if (!this.active || VIEWER._activeTool !== "gradient") return;
    if (VIEWER.view3D) return;
    if (this.mode === "curve" && e.button) return;      // primary button only
    const p = this._toData(e); if (!p) return;
    if (this.mode === "line") {
      this.line = { a: { ...p }, b: { ...p } };
      this.drawing = true;
      e.preventDefault(); e.stopPropagation();
    } else if (this.mode === "curve") {
      this._curveDown(e, p);
    } else {
      // polygon
      if (!this.poly) { this.poly = []; this.polyClosed = false; }
      if (this.polyClosed) { this.poly = []; this.polyClosed = false; this.transect = null; }
      // Click-on-first-vertex closes the polygon (within ~12 screen px).
      if (this.poly.length >= 3) {
        const first = this.poly[0];
        const fScreen = VIEWER.projectToScreen(first.x, first.y);
        const wrap = document.getElementById("viewer-canvas-wrap");
        const r = wrap.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        if (fScreen && Math.hypot(sx - fScreen[0], sy - fScreen[1]) <= 12) {
          this.polyClosed = true;
          this._cursor = null;
          e.preventDefault(); e.stopPropagation();
          this._recomputeAndRender();
          return;
        }
      }
      this.poly.push({ ...p });
      e.preventDefault(); e.stopPropagation();
      this._redrawOverlay();
    }
  },
  _onMouseMove(e) {
    if (!this.active || VIEWER._activeTool !== "gradient") return;
    if (this.mode === "line" && this.drawing) {
      const p = this._toData(e); if (!p) return;
      this.line.b = p;
      this._redrawOverlay();
    } else if (this.mode === "curve" && this.curveDrawing) {
      const p = this._toData(e); if (!p) return;
      const st = this._curveStroke;
      if (st) {
        // Sketching: a point every CURVE_SAMPLE_PX of movement.
        const s = this._screenXY(e);
        if (!st.moved && Math.hypot(s[0] - st.sx, s[1] - st.sy) > CURVE_DRAG_PX) st.moved = true;
        const last = this.curvePts[this.curvePts.length - 1];
        if (this._screenDist(last, s) >= CURVE_SAMPLE_PX) this.curvePts.push(p);
        this._cursor = null;
      } else {
        this._cursor = p;               // the next segment, previewed to the cursor
      }
      this._redrawOverlay();
    } else if (this.mode === "polygon" && this.poly && !this.polyClosed) {
      // Preview last segment to cursor (just redraw with cursor as tail)
      const p = this._toData(e); if (!p) return;
      this._cursor = p;
      this._redrawOverlay();
    }
  },
  _onMouseUp(e) {
    if (!this.active || VIEWER._activeTool !== "gradient") return;
    if (this.mode === "line" && this.drawing) {
      this.drawing = false;
      const dx = this.line.b.x - this.line.a.x;
      const dy = this.line.b.y - this.line.a.y;
      if (Math.hypot(dx, dy) < 5) { this.line = null; this._redrawOverlay(); return; }
      this._recomputeAndRender();
    } else if (this.mode === "curve" && this._curveStroke) {
      // A press that moved was a sketch, and releasing it finishes the curve
      // (as releasing finishes a line). A press that did not move placed one
      // point, and the curve stays open for the next.
      const sketched = this._curveStroke.moved;
      this._curveStroke = null;
      if (sketched) this._finishCurve();
      else this._renderPopupStatus();
    }
  },
  _onDoubleClick(e) {
    if (!this.active) return;
    if (this.mode === "curve") {
      // The double-click's own first press already placed the last point; its
      // second press landed on it and was merged away (CURVE_MERGE_PX).
      if (!this.curveDrawing) return;
      this._finishCurve();
      e.preventDefault(); e.stopPropagation();
      return;
    }
    if (this.mode !== "polygon" || !this.poly || this.poly.length < 3) return;
    this.polyClosed = true;
    this._cursor = null;
    this._recomputeAndRender();
    e.preventDefault(); e.stopPropagation();
  },
  // Curve mode, a press. Click to place a point, or press and drag to sketch;
  // the first press after a finished curve starts a new one.
  _curveDown(e, p) {
    const s = this._screenXY(e);
    if (!this.curveDrawing) {
      this.curve = null; this.transect = null; this.proj = null; this._hover = null;
      this.curvePts = [{ ...p }];
      this.curveDrawing = true;
    } else {
      const last = this.curvePts[this.curvePts.length - 1];
      if (this._screenDist(last, s) >= CURVE_MERGE_PX) this.curvePts.push({ ...p });
    }
    this._curveStroke = { sx: s[0], sy: s[1], moved: false };
    this._cursor = null;
    e.preventDefault(); e.stopPropagation();
    this._redrawOverlay();
    this._renderPopupStatus();
    this._renderProfilePanel();
  },
  _curveUndo() {
    if (!this.curveDrawing || !this.curvePts) return;
    if (this.curvePts.length > 1) this.curvePts.pop();
    else { this.curvePts = null; this.curveDrawing = false; this._cursor = null; }
    this._redrawOverlay();
    this._renderPopupStatus();
  },
  // Close the open curve: simplify + spline + resample it (gradientBuildCurve)
  // at the current zoom, so "hand tremor" and "segment length" are measured in
  // the pixels the user drew with. Too short a curve is dropped, with the same
  // 5-unit floor as a line.
  _finishCurve() {
    if (!this.curveDrawing) return;
    this.curveDrawing = false;
    this._curveStroke = null;
    this._cursor = null;
    const pts = this.curvePts || [];
    const ppu = pts.length ? this._pxPerData(pts[0].x, pts[0].y) : 1;
    const curve = gradientBuildCurve(pts, {
      simplify: CURVE_SIMPLIFY_PX / ppu,
      segmentLength: CURVE_SEGMENT_PX / ppu,
      maxSegments: CURVE_MAX_SEGMENTS,
    });
    if (!curve || curve.total < 5) {
      this.curvePts = null; this.curve = null;
      this._redrawOverlay(); this._renderPopupStatus(); this._renderProfilePanel();
      return;
    }
    this.curve = curve;
    this._curveVersion++;
    this._recomputeAndRender();
  },
  _clearGeom() {
    this.line = null; this.poly = null;
    this.polyClosed = false; this._cursor = null;
    this.drawing = false;
    this.curvePts = null; this.curve = null; this.curveDrawing = false; this._curveStroke = null;
    this._hover = null;
    this.transect = null; this.proj = null;
  },

  // ---- projection compute --------------------------------------------------
  _computeLineProj() {
    if (!this.line || !VIEWER.fields) return null;
    const a = this.line.a, b = this.line.b;
    const dx = b.x - a.x, dy = b.y - a.y;
    const lenSq = dx*dx + dy*dy;
    const len = Math.sqrt(lenSq);
    if (len < 1) return null;
    const bandHalf = len * (this.bandPct / 100);
    const xs = VIEWER.fields.x, ys = VIEWER.fields.y;
    const n = xs.length;
    const tArr  = new Float32Array(n);
    const inBand = new Uint8Array(n);
    let countIn = 0;
    for (let i = 0; i < n; i++) {
      const vx = xs[i] - a.x, vy = ys[i] - a.y;
      const t = (vx*dx + vy*dy) / lenSq;
      if (t < 0 || t > 1) continue;
      const cross = vx*dy - vy*dx;
      const perp = Math.abs(cross) / len;
      if (perp > bandHalf) continue;
      tArr[i] = t; inBand[i] = 1; countIn++;
    }
    return { mode: "line", a, b, tArr, inBand, countIn, len, bandHalf };
  },
  // The curve as the line generalised: same band (Band % of the curve's own
  // length), same exclusion of the cells beyond either end, and the same
  // { tArr, inBand, countIn, len } shape, so _computeLineTransect() bins it
  // unchanged. tArr is the arc length as a fraction of the total.
  _computeCurveProj() {
    const c = this.curve;
    if (!c || !VIEWER.fields || !(c.total >= 1)) return null;
    const bandHalf = c.total * (this.curveBandPct / 100);
    const t0 = (typeof performance !== "undefined") ? performance.now() : Date.now();
    const r = gradientCurveProject(VIEWER.fields.x, VIEWER.fields.y, c, bandHalf);
    const ms = ((typeof performance !== "undefined") ? performance.now() : Date.now()) - t0;
    const K = c.xs.length - 1;
    return {
      mode: "curve", curve: c,
      a: { x: c.xs[0], y: c.ys[0] }, b: { x: c.xs[K], y: c.ys[K] },
      tArr: r.tArr, inBand: r.inBand, countIn: r.countIn,
      beyondStart: r.beyondStart, beyondEnd: r.beyondEnd,
      len: c.total, bandHalf, ms,
    };
  },
  _computePolyProj() {
    if (!this.poly || this.poly.length < 3 || !this.polyClosed || !VIEWER.fields) return null;
    const xs = VIEWER.fields.x, ys = VIEWER.fields.y;
    const n = xs.length, m = this.poly.length;
    let cxC = 0, cyC = 0;
    for (let j = 0; j < m; j++) { cxC += this.poly[j].x; cyC += this.poly[j].y; }
    cxC /= m; cyC /= m;
    const N = POLY_NRAYS;
    const sdist  = new Float32Array(n);
    const angBin = new Int8Array(n);
    const ring = this.poly.map(p => [p.x, p.y]);       // once, not once per cell
    let countOuter = 0, countInner = 0;
    const sampOuter = [], sampInner = [];
    for (let i = 0; i < n; i++) {
      const x = xs[i], y = ys[i];
      let bestSq = Infinity;
      for (let j = 0; j < m; j++) {
        const A = this.poly[j], B = this.poly[(j+1) % m];
        const ex = B.x - A.x, ey = B.y - A.y;
        const wx = x - A.x, wy = y - A.y;
        const eLenSq = ex*ex + ey*ey;
        let t = eLenSq > 0 ? (wx*ex + wy*ey) / eLenSq : 0;
        if (t < 0) t = 0; else if (t > 1) t = 1;
        const px = A.x + t*ex, py = A.y + t*ey;
        const ddx = x - px, ddy = y - py;
        const d2 = ddx*ddx + ddy*ddy;
        if (d2 < bestSq) bestSq = d2;
      }
      const d = Math.sqrt(bestSq);
      const inside = pointInPolygon(x, y, ring);
      sdist[i] = inside ? -d : d;
      let phi = Math.atan2(y - cyC, x - cxC); if (phi < 0) phi += 2*Math.PI;
      let k = Math.floor((phi / (2*Math.PI)) * N);
      if (k >= N) k = N - 1; if (k < 0) k = 0;
      angBin[i] = k;
      if (inside) { countInner++; if ((i & 31) === 0) sampInner.push(d); }
      else        { countOuter++; if ((i & 31) === 0) sampOuter.push(d); }
    }
    // Per-ray edge crossings (used for inner-mode binning + chart length)
    const tEdges = new Array(N);
    for (let k = 0; k < N; k++) {
      const phi = (k + 0.5) * (2*Math.PI / N);
      tEdges[k] = this._rayPolyIntersectDist(cxC, cyC, Math.cos(phi), Math.sin(phi));
    }
    const maxDistOuter = this._p95(sampOuter) || 1;
    const maxDistInner = this._p95(sampInner) || 1;
    return {
      mode: "polygon", sdist, angBin, nRays: N,
      centroid: { x: cxC, y: cyC },
      maxDistOuter, maxDistInner, tEdges,
      countOuter, countInner,
    };
  },
  _p95(arr) {
    if (!arr.length) return 0;
    const sorted = arr.slice().sort((a,b)=>a-b);
    return sorted[Math.min(sorted.length-1, Math.floor(0.95 * sorted.length))];
  },
  _rayPolyIntersectDist(ox, oy, dx, dy) {
    let best = Infinity;
    const p = this.poly;
    for (let j = 0; j < p.length; j++) {
      const A = p[j], B = p[(j+1) % p.length];
      const ex = B.x - A.x, ey = B.y - A.y;
      // Solve  (ox,oy) + t * (dx,dy) = A + s * (ex,ey)
      const denom = dx * ey - dy * ex;
      if (Math.abs(denom) < 1e-12) continue;
      const wx = A.x - ox, wy = A.y - oy;
      const t = (wx * ey - wy * ex) / denom;
      const s = (wx * dy - wy * dx) / denom;
      if (t > 0 && s >= 0 && s <= 1 && t < best) best = t;
    }
    return isFinite(best) ? best : 0;
  },

  // What the current projection depends on. The bins, smoothness, metric,
  // polygon radius / tolerance and direction only re-bin a projection, so a
  // slider that moves one of them reuses the cached one.
  _projKey() {
    if (this.mode === "line" && this.line) {
      const { a, b } = this.line;
      return `line|${a.x}|${a.y}|${b.x}|${b.y}|${this.bandPct}`;
    }
    if (this.mode === "curve" && this.curve) return `curve|${this._curveVersion}|${this.curveBandPct}`;
    if (this.mode === "polygon" && this.poly && this.polyClosed) {
      return "polygon|" + this.poly.map(p => `${p.x},${p.y}`).join(";");
    }
    return null;
  },
  _currentProj() {
    const key = this._projKey();
    if (!key) return null;
    const c = this._projCache;
    if (c && c.key === key && c.fields === VIEWER.fields) return c.proj;
    let proj = null;
    if (this.mode === "line")    proj = this._computeLineProj();
    if (this.mode === "curve")   proj = this._computeCurveProj();
    if (this.mode === "polygon") proj = this._computePolyProj();
    this._projCache = proj ? { key, fields: VIEWER.fields, proj } : null;
    return proj;
  },
  // A feature's per-cell values are a pure function of the dataset state, so
  // the last one is kept for the next re-bin instead of rebuilt per slider step.
  async _featureValues(feature) {
    const key = JSON.stringify(feature);
    const c = this._fvCache;
    if (c && c.key === key && c.fields === VIEWER.fields && c.genes === VIEWER.geneIndex) return c.fv;
    const fields = VIEWER.fields, genes = VIEWER.geneIndex;
    const fv = await VIEWER.featureValues(feature);
    if (fv && VIEWER.fields === fields) this._fvCache = { key, fields, genes, fv };
    return fv;
  },

  // ---- async compute + render --------------------------------------------
  _scheduleRecompute() {
    if (this._recomputeQueued) return;
    this._recomputeQueued = true;
    const run = () => { this._recomputeQueued = false; this._recomputeAndRender(); };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else setTimeout(run, 0);
  },
  async _recomputeAndRender() {
    this._syncSmoothSlider();
    this._renderPopupStatus();
    if (!this.feature) { this._redrawOverlay(); this._renderProfilePanel(); return; }
    const token = ++this.runToken;
    const proj = this._currentProj();
    this.proj = proj;
    if (!proj) { this.transect = null; this._redrawOverlay(); this._renderPopupStatus(); this._renderProfilePanel(); return; }

    const fv = await this._featureValues(this.feature);
    if (token !== this.runToken) return;        // newer run started
    if (!fv) { this._redrawOverlay(); this._renderProfilePanel(); return; }

    if (proj.mode === "polygon") {
      this.transect = this._computePolyTransect(proj, fv);
    } else {
      this.transect = this._computeLineTransect(proj, fv);   // line and curve
    }
    if (this._hover && this._hover.nBins !== this.bins) this._hover = null;
    this._redrawOverlay();
    this._renderPopupStatus();
    this._renderProfilePanel();
    this._mountAdd();
  },

  _computeLineTransect(proj, fv) {
    const nBins = this.bins;
    const total = new Uint32Array(nBins);
    const expr  = new Uint32Array(nBins);
    const counts = new Float64Array(nBins);
    const n = proj.tArr.length;
    for (let i = 0; i < n; i++) {
      if (!proj.inBand[i] || !fv.valid[i]) continue;
      const t = proj.tArr[i];
      let bin = Math.floor(t * nBins);
      if (bin >= nBins) bin = nBins - 1; if (bin < 0) bin = 0;
      total[bin]++;
      counts[bin] += fv.vals[i];
      if (fv.has[i]) expr[bin]++;
    }
    const meanRaw = new Float32Array(nBins);
    const pctRaw  = new Float32Array(nBins);
    for (let i = 0; i < nBins; i++) {
      if (total[i] > 0) {
        meanRaw[i] = counts[i] / total[i];
        pctRaw[i]  = expr[i] / total[i] * 100;
      }
    }
    const w = new Float32Array(nBins);
    for (let i = 0; i < nBins; i++) w[i] = total[i] > 0 ? 1 : 0;
    const lambda = this.smooth;
    const mean = lambda > 0 ? whittakerSmooth(meanRaw, w, lambda) : meanRaw;
    const pct  = lambda > 0 ? whittakerSmooth(pctRaw,  w, lambda) : pctRaw;
    return {
      // countIn is the projection's own count of in-band cells (re-counting the
      // n-length mask here would allocate an n-element array per re-bin).
      proj: { ...proj, countIn: proj.countIn },
      kind: fv.kind, label: fv.label,
      bins: { mean, pct, total, expr, counts, len: proj.len, raw: { mean: meanRaw, pct: pctRaw } },
    };
  },

  _computePolyTransect(proj, fv) {
    const N = proj.nRays;
    const nBins = this.bins;
    const counts = new Array(N), expr = new Array(N), total = new Array(N);
    for (let k = 0; k < N; k++) {
      counts[k] = new Float64Array(nBins);
      expr[k]   = new Uint32Array(nBins);
      total[k]  = new Uint32Array(nBins);
    }
    const wantInside = this.polyDirection === "inner";
    const outerR = this.polyRadius;
    const bandHalfRad = (Math.PI / N) * (this.polyBandPct / 100);
    const angleStep = (2 * Math.PI) / N;
    const xs = VIEWER.fields.x, ys = VIEWER.fields.y;
    const cx = proj.centroid.x, cy = proj.centroid.y;
    let countIn = 0;
    for (let i = 0; i < proj.sdist.length; i++) {
      const d = proj.sdist[i];
      if (wantInside ? d > 0 : d < 0) continue;
      if (!fv.valid[i]) continue;
      const ad = Math.abs(d);
      let phi = Math.atan2(ys[i] - cy, xs[i] - cx); if (phi < 0) phi += 2*Math.PI;
      let firstHit = false;
      for (let k = 0; k < N; k++) {
        const bis = (k + 0.5) * angleStep;
        let delta = Math.abs(phi - bis); if (delta > Math.PI) delta = 2*Math.PI - delta;
        if (delta > bandHalfRad) continue;
        let xNorm;
        if (wantInside) {
          const tk = proj.tEdges[k];
          if (!isFinite(tk) || tk <= 0) continue;
          xNorm = ad / tk; if (xNorm > 1) continue;
        } else {
          if (ad > outerR) continue;
          xNorm = ad / outerR;
        }
        let bin = Math.floor(xNorm * nBins);
        if (bin >= nBins) bin = nBins - 1; if (bin < 0) bin = 0;
        total[k][bin]++;
        counts[k][bin] += fv.vals[i];
        if (fv.has[i]) expr[k][bin]++;
        if (!firstHit) { countIn++; firstHit = true; }
      }
    }
    const meanArr = new Array(N), pctArr = new Array(N);
    const rawMean = new Array(N), rawPct = new Array(N);
    const lambda = this.smooth;
    for (let k = 0; k < N; k++) {
      const m = new Float32Array(nBins), p = new Float32Array(nBins);
      for (let i = 0; i < nBins; i++) {
        if (total[k][i] > 0) {
          m[i] = counts[k][i] / total[k][i];
          p[i] = expr[k][i] / total[k][i] * 100;
        }
      }
      rawMean[k] = m; rawPct[k] = p;
      if (lambda > 0) {
        const w = new Float32Array(nBins);
        for (let i = 0; i < nBins; i++) w[i] = total[k][i] > 0 ? 1 : 0;
        meanArr[k] = whittakerSmooth(m, w, lambda);
        pctArr[k]  = whittakerSmooth(p, w, lambda);
      } else { meanArr[k] = m; pctArr[k] = p; }
    }
    const lenForStats = wantInside
      ? (proj.tEdges.reduce((a,b)=>a+(isFinite(b)?b:0),0) / N || 100)
      : outerR;
    return {
      proj: { ...proj, len: lenForStats, outerRadius: outerR, countIn, direction: this.polyDirection },
      kind: fv.kind, label: fv.label,
      bins: { perAngle: { mean: meanArr, pct: pctArr, total, expr, raw: { mean: rawMean, pct: rawPct } } },
    };
  },

  // ---- overlay rendering (SVG) --------------------------------------------
  // `_dims` is the canvas size measured once per redraw: projecting with it
  // spares a forced layout per point after the first DOM write of the frame.
  _project(x, y) { return VIEWER.projectToScreen(x, y, undefined, this._dims) || [0, 0]; },
  _redrawOverlay() {
    const svg = document.getElementById("gradient-svg");
    if (!svg) return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    this._dims = wrap ? [wrap.clientWidth, wrap.clientHeight] : null;
    while (svg.firstChild) svg.removeChild(svg.firstChild);
    if (wrap) {
      svg.setAttribute("viewBox", `0 0 ${this._dims[0]} ${this._dims[1]}`);
      svg.setAttribute("width",  this._dims[0]);
      svg.setAttribute("height", this._dims[1]);
    }
    try {
      // Draw whatever geometry exists, regardless of whether the tool is
      // currently armed — this is what keeps the chart anchored when the user
      // pans / zooms after a finalized analysis.
      if (this.line)            this._drawLineGeom(svg);
      if (this.curve || this.curvePts) this._drawCurveGeom(svg);
      if (this.poly)            this._drawPolyGeom(svg);
      if (this.transect) {
        const m = this.transect.proj.mode;
        // The profile goes on the tissue only when it is not in the panel.
        // The polygon keeps its sector numbers on the tissue either way: they
        // are what the panel's sector key refers to.
        const onTissue = !this._profileInPanel();
        if (m === "line" && onTissue) this._drawLineChart(svg);
        if (m === "polygon") {
          if (onTissue) this._drawPolyChart(svg);
          else this._drawPolySectorLabels(svg, this.transect.proj, true);
        }
        if (this._hover) this._drawHoverSlab(svg);
      }
    } finally {
      this._dims = null;
    }
  },

  _drawLineGeom(svg) {
    if (!this.line) return;
    const a = this._project(this.line.a.x, this.line.a.y);
    const b = this._project(this.line.b.x, this.line.b.y);
    // Band rectangle around the line (perpendicular)
    const dx = this.line.b.x - this.line.a.x;
    const dy = this.line.b.y - this.line.a.y;
    const len = Math.hypot(dx, dy) || 1;
    const bandHalf = len * (this.bandPct / 100);
    const nx = -dy / len, ny = dx / len;
    const p1 = this._project(this.line.a.x + nx*bandHalf, this.line.a.y + ny*bandHalf);
    const p2 = this._project(this.line.b.x + nx*bandHalf, this.line.b.y + ny*bandHalf);
    const p3 = this._project(this.line.b.x - nx*bandHalf, this.line.b.y - ny*bandHalf);
    const p4 = this._project(this.line.a.x - nx*bandHalf, this.line.a.y - ny*bandHalf);
    const band = document.createElementNS("http://www.w3.org/2000/svg", "polygon");
    band.setAttribute("points", `${p1[0]},${p1[1]} ${p2[0]},${p2[1]} ${p3[0]},${p3[1]} ${p4[0]},${p4[1]}`);
    band.setAttribute("class", "grad-band-fill");
    svg.appendChild(band);
    // The line A→B
    const line = document.createElementNS("http://www.w3.org/2000/svg", "line");
    line.setAttribute("x1", a[0]); line.setAttribute("y1", a[1]);
    line.setAttribute("x2", b[0]); line.setAttribute("y2", b[1]);
    line.setAttribute("stroke", A_VS_OUTLINE_COLOR);
    line.setAttribute("stroke-width", 2);
    line.setAttribute("stroke-linecap", "round");
    svg.appendChild(line);
    this._drawEndMarkers(svg, a, b);
  },
  // A and B markers (shared by the line and the curve).
  _drawEndMarkers(svg, a, b) {
    for (const [p, label, anchor] of [[a, "A", "end"], [b, "B", "start"]]) {
      if (!p) continue;
      const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      c.setAttribute("cx", p[0]); c.setAttribute("cy", p[1]); c.setAttribute("r", 4);
      c.setAttribute("fill", A_VS_OUTLINE_COLOR); c.setAttribute("stroke", "#fff"); c.setAttribute("stroke-width", 1.5);
      svg.appendChild(c);
      const t = document.createElementNS("http://www.w3.org/2000/svg", "text");
      t.textContent = label; t.setAttribute("class", "grad-axis-text");
      t.setAttribute("x", p[0] + (label === "A" ? -8 : 8));
      t.setAttribute("y", p[1] - 6);
      t.setAttribute("text-anchor", anchor);
      svg.appendChild(t);
    }
  },
  // The curve: while open, its points as drawn (dashed, like an open polygon)
  // with the next segment previewed to the cursor; once finished, the smoothed
  // curve, its band and its A / B ends.
  //
  // The band is every point within bandHalf of the curve, drawn as ONE stroke
  // of width 2·bandHalf with butt ends: a stroke's area is the union of its
  // perpendiculars, so a curve that bends tighter than the band, or comes back
  // near itself, still gets a band that is filled once and never folds. Its
  // edge is the outline of that union — the same stroke 2 px wider, with the
  // band itself masked out of it — plus a short cap across each end, where the
  // band stops exactly as the line's rectangle does.
  _drawCurveGeom(svg) {
    if (this.curveDrawing && this.curvePts && this.curvePts.length) {
      const pts = this.curvePts.map(p => this._project(p.x, p.y));
      if (this._cursor && !this._curveStroke) pts.push(this._project(this._cursor.x, this._cursor.y));
      if (pts.length > 1) {
        const draft = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
        draft.setAttribute("points", pts.map(p => `${p[0]},${p[1]}`).join(" "));
        draft.setAttribute("fill", "none");
        draft.setAttribute("stroke", A_VS_OUTLINE_COLOR);
        draft.setAttribute("stroke-width", 2);
        draft.setAttribute("stroke-dasharray", "6,3");
        draft.setAttribute("stroke-linecap", "round");
        draft.setAttribute("stroke-linejoin", "round");
        draft.setAttribute("class", "grad-curve-draft");
        svg.appendChild(draft);
      }
      this._drawEndMarkers(svg, pts[0], null);
      return;
    }
    const c = this.curve;
    if (!c) return;
    const K = c.xs.length - 1;
    const scr = new Array(K + 1);
    for (let i = 0; i <= K; i++) scr[i] = this._project(c.xs[i], c.ys[i]);
    const d = gradientPathD(scr);
    const halfPx = c.total * (this.curveBandPct / 100) * this._pxPerData(c.xs[0], c.ys[0]);
    const W = this._dims ? this._dims[0] : 0, H = this._dims ? this._dims[1] : 0;
    if (halfPx > 0.5) {
      const ribbon = document.createElementNS("http://www.w3.org/2000/svg", "path");
      ribbon.setAttribute("d", d);
      ribbon.setAttribute("class", "grad-band-ribbon");
      ribbon.setAttribute("fill", "none");
      ribbon.setAttribute("stroke", "rgba(61,90,254,0.08)");     // export fallback; CSS wins live
      ribbon.setAttribute("stroke-width", 2 * halfPx);
      ribbon.setAttribute("stroke-linecap", "butt");
      ribbon.setAttribute("stroke-linejoin", "round");
      svg.appendChild(ribbon);
      // Edge: the band stroke + 1 px each side, minus the band.
      const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
      const mask = document.createElementNS("http://www.w3.org/2000/svg", "mask");
      mask.setAttribute("id", "gradient-curve-band-edge");
      mask.setAttribute("maskUnits", "userSpaceOnUse");
      mask.setAttribute("x", 0); mask.setAttribute("y", 0);
      mask.setAttribute("width", W || 1e5); mask.setAttribute("height", H || 1e5);
      const all = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      all.setAttribute("x", 0); all.setAttribute("y", 0);
      all.setAttribute("width", W || 1e5); all.setAttribute("height", H || 1e5);
      all.setAttribute("fill", "#fff");
      const hole = document.createElementNS("http://www.w3.org/2000/svg", "path");
      hole.setAttribute("d", d);
      hole.setAttribute("fill", "none");
      hole.setAttribute("stroke", "#000");
      hole.setAttribute("stroke-width", 2 * halfPx);
      hole.setAttribute("stroke-linecap", "butt");
      hole.setAttribute("stroke-linejoin", "round");
      mask.appendChild(all); mask.appendChild(hole);
      defs.appendChild(mask);
      svg.appendChild(defs);
      const edge = document.createElementNS("http://www.w3.org/2000/svg", "path");
      edge.setAttribute("d", d);
      edge.setAttribute("class", "grad-band-edge");
      edge.setAttribute("fill", "none");
      edge.setAttribute("stroke", "rgba(61,90,254,0.40)");
      edge.setAttribute("stroke-width", 2 * halfPx + 2);
      edge.setAttribute("stroke-linecap", "butt");
      edge.setAttribute("stroke-linejoin", "round");
      edge.setAttribute("mask", "url(#gradient-curve-band-edge)");
      svg.appendChild(edge);
      // Caps across the two ends, perpendicular to the curve there.
      for (const [p, q] of [[scr[0], scr[1]], [scr[K], scr[K - 1]]]) {
        const tx = q[0] - p[0], ty = q[1] - p[1], tl = Math.hypot(tx, ty) || 1;
        const nx = -ty / tl * halfPx, ny = tx / tl * halfPx;
        const cap = document.createElementNS("http://www.w3.org/2000/svg", "line");
        cap.setAttribute("x1", p[0] + nx); cap.setAttribute("y1", p[1] + ny);
        cap.setAttribute("x2", p[0] - nx); cap.setAttribute("y2", p[1] - ny);
        cap.setAttribute("class", "grad-band-cap");
        cap.setAttribute("stroke", "rgba(61,90,254,0.40)");
        cap.setAttribute("stroke-width", 1);
        svg.appendChild(cap);
      }
    }
    const curve = document.createElementNS("http://www.w3.org/2000/svg", "path");
    curve.setAttribute("d", d);
    curve.setAttribute("fill", "none");
    curve.setAttribute("stroke", A_VS_OUTLINE_COLOR);
    curve.setAttribute("stroke-width", 2);
    curve.setAttribute("stroke-linecap", "round");
    curve.setAttribute("stroke-linejoin", "round");
    svg.appendChild(curve);
    this._drawEndMarkers(svg, scr[0], scr[K]);
  },
  _drawPolyGeom(svg) {
    if (!this.poly || this.poly.length === 0) return;
    const pts = this.poly.map(p => this._project(p.x, p.y));
    let ptStr = pts.map(p => `${p[0]},${p[1]}`).join(" ");
    if (!this.polyClosed && this._cursor) {
      const cur = this._project(this._cursor.x, this._cursor.y);
      ptStr += ` ${cur[0]},${cur[1]}`;
    }
    const tag = this.polyClosed ? "polygon" : "polyline";
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    el.setAttribute("points", ptStr);
    el.setAttribute("fill", this.polyClosed ? "rgba(61,90,254,0.10)" : "none");
    el.setAttribute("stroke", A_VS_OUTLINE_COLOR);
    el.setAttribute("stroke-width", 2);
    el.setAttribute("stroke-dasharray", this.polyClosed ? "" : "6,3");
    svg.appendChild(el);
    // First-vertex close marker — clickable when poly has >= 3 vertices.
    if (!this.polyClosed && this.poly.length >= 3) {
      const first = this._project(this.poly[0].x, this.poly[0].y);
      const ring = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      ring.setAttribute("cx", first[0]); ring.setAttribute("cy", first[1]);
      ring.setAttribute("r", 7);
      ring.setAttribute("fill", "rgba(61,90,254,0.18)");
      ring.setAttribute("stroke", A_VS_OUTLINE_COLOR);
      ring.setAttribute("stroke-width", 2);
      svg.appendChild(ring);
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("cx", first[0]); dot.setAttribute("cy", first[1]);
      dot.setAttribute("r", 3);
      dot.setAttribute("fill", A_VS_OUTLINE_COLOR);
      svg.appendChild(dot);
    }
    if (this.polyClosed && this.proj?.centroid) {
      const c = this._project(this.proj.centroid.x, this.proj.centroid.y);
      const dot = document.createElementNS("http://www.w3.org/2000/svg", "circle");
      dot.setAttribute("cx", c[0]); dot.setAttribute("cy", c[1]); dot.setAttribute("r", 4);
      dot.setAttribute("fill", "#fff"); dot.setAttribute("stroke", A_VS_OUTLINE_COLOR); dot.setAttribute("stroke-width", 2);
      svg.appendChild(dot);
      // Draw 10 short colored ray markers
      const N = POLY_NRAYS;
      for (let k = 0; k < N; k++) {
        const phi = (k + 0.5) * (2*Math.PI / N);
        const xEdge = this.proj.centroid.x + Math.cos(phi) * (this.proj.tEdges[k] || 50);
        const yEdge = this.proj.centroid.y + Math.sin(phi) * (this.proj.tEdges[k] || 50);
        const a = this._project(this.proj.centroid.x, this.proj.centroid.y);
        const b = this._project(xEdge, yEdge);
        const dx = b[0] - a[0], dy = b[1] - a[1]; const L = Math.hypot(dx, dy) || 1;
        const ux = dx / L, uy = dy / L;
        const ray = document.createElementNS("http://www.w3.org/2000/svg", "line");
        ray.setAttribute("x1", a[0] + ux * 6); ray.setAttribute("y1", a[1] + uy * 6);
        ray.setAttribute("x2", a[0] + ux * 28); ray.setAttribute("y2", a[1] + uy * 28);
        ray.setAttribute("stroke", SECTOR_PALETTE[k]); ray.setAttribute("stroke-width", 2.5);
        ray.setAttribute("stroke-linecap", "round");
        svg.appendChild(ray);
      }
    }
  },

  // Line chart anchored along the A→B line. Histogram + mean (green) +
  // %expr (orange) perpendicular to the line: the mean above it, % expressing
  // below.
  _drawLineChart(svg) {
    const t = this.transect; if (!t || !t.bins || !t.bins.mean) return;
    const a = this._project(t.proj.a.x, t.proj.a.y);
    const b = this._project(t.proj.b.x, t.proj.b.y);
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len, uy = dy / len;
    // The perpendicular towards the mean's side: up on screen (the left for a
    // vertical line), whichever way the line was drawn; % expressing takes the
    // other side.
    const flip = (ux > 0 || (ux === 0 && uy < 0)) ? -1 : 1;
    const nx = -uy * flip, ny = ux * flip;
    const chartH = 90;
    const nBins = t.bins.mean.length;
    const showMean = this.metric === "mean" || this.metric === "both";
    const showPct  = this.metric === "pct"  || this.metric === "both";
    const meanMax = Math.max(0.001, ...t.bins.mean);
    const pctMax  = Math.max(0.001, ...t.bins.pct);
    // Build curve paths
    const meanPts = [], pctPts = [];
    for (let i = 0; i < nBins; i++) {
      const frac = (i + 0.5) / nBins;
      const baseX = a[0] + ux * (frac * len);
      const baseY = a[1] + uy * (frac * len);
      if (showMean) {
        const h = (t.bins.mean[i] / meanMax) * chartH;
        meanPts.push([baseX + nx * h, baseY + ny * h]);
      }
      if (showPct) {
        const h = (t.bins.pct[i] / pctMax) * chartH;
        pctPts.push([baseX - nx * h, baseY - ny * h]);   // % on the other side
      }
    }
    const _drawCurve = (pts, color, fillSide /* {a,b} side endpoints for area */) => {
      // Catmull-Rom smoothed path
      const samples = catmullRomSample2D(pts, 6);
      const dpath = samples.map((p,i) => `${i===0?"M":"L"} ${p[0]} ${p[1]}`).join(" ");
      // Area fill (close to baseline)
      const baselineStart = fillSide.a, baselineEnd = fillSide.b;
      const areaPath = dpath + ` L ${baselineEnd[0]} ${baselineEnd[1]} L ${baselineStart[0]} ${baselineStart[1]} Z`;
      const area = document.createElementNS("http://www.w3.org/2000/svg", "path");
      area.setAttribute("d", areaPath);
      area.setAttribute("fill", color); area.setAttribute("opacity", 0.18);
      svg.appendChild(area);
      const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
      line.setAttribute("d", dpath); line.setAttribute("fill", "none");
      line.setAttribute("stroke", color); line.setAttribute("stroke-width", 2);
      line.setAttribute("stroke-linecap", "round"); line.setAttribute("stroke-linejoin", "round");
      svg.appendChild(line);
    };
    if (showMean && meanPts.length) {
      _drawCurve(meanPts, "#6FE0BD", { a: a, b: b });
      // y-axis label at A (green)
      const lbl = document.createElementNS("http://www.w3.org/2000/svg", "text");
      lbl.setAttribute("class", "grad-axis-text");
      lbl.setAttribute("x", a[0] + nx * (chartH + 6));
      lbl.setAttribute("y", a[1] + ny * (chartH + 6));
      lbl.setAttribute("text-anchor", "middle");
      lbl.textContent = `mean ${meanMax.toFixed(2)}`;
      svg.appendChild(lbl);
    }
    if (showPct && pctPts.length) {
      _drawCurve(pctPts, "#FFB74D", { a: a, b: b });
      const lbl = document.createElementNS("http://www.w3.org/2000/svg", "text");
      lbl.setAttribute("class", "grad-axis-text");
      lbl.setAttribute("x", b[0] - nx * (chartH + 6));
      lbl.setAttribute("y", b[1] - ny * (chartH + 6));
      lbl.setAttribute("text-anchor", "middle");
      lbl.textContent = `%expr ${pctMax.toFixed(0)}%`;
      svg.appendChild(lbl);
    }
  },

  // Polygon-radial chart: 10 per-sector curves anchored at the polygon edge
  // along each ray; perpendicular offset = expression value.
  _drawPolyChart(svg) {
    const t = this.transect; if (!t || !t.bins || !t.bins.perAngle) return;
    const proj = t.proj;
    const N = proj.nRays;
    const wantInside = proj.direction === "inner";
    const meanArr = t.bins.perAngle.mean, pctArr = t.bins.perAngle.pct;
    const showMean = this.metric === "mean" || this.metric === "both";
    const showPct  = this.metric === "pct"  || this.metric === "both";
    // Global max across all rays for unified scale (so neighbor rays compare)
    let meanMaxAll = 0, pctMaxAll = 0;
    for (let k = 0; k < N; k++) {
      for (let i = 0; i < meanArr[k].length; i++) {
        if (meanArr[k][i] > meanMaxAll) meanMaxAll = meanArr[k][i];
        if (pctArr[k][i] > pctMaxAll) pctMaxAll = pctArr[k][i];
      }
    }
    if (meanMaxAll <= 0) meanMaxAll = 1;
    if (pctMaxAll  <= 0) pctMaxAll  = 1;
    // chart height in data units: clamp by adjacent sector width
    const tEdges = proj.tEdges;
    let meanT = 0, cT = 0;
    for (let k = 0; k < N; k++) if (isFinite(tEdges[k])) { meanT += tEdges[k]; cT++; }
    meanT = cT ? meanT / cT : 100;
    let minT = Infinity;
    for (let k = 0; k < N; k++) if (isFinite(tEdges[k])) minT = Math.min(minT, tEdges[k]);
    if (minT === Infinity) minT = 50;
    const tan36 = Math.tan(2 * Math.PI / N);
    const desiredH = 0.40 * meanT;
    const safeH    = minT * tan36 * 0.85;
    const chartHData = Math.min(desiredH, safeH);
    // Render each ray's curve(s)
    for (let k = 0; k < N; k++) {
      const phi = (k + 0.5) * (2*Math.PI / N);
      const cosp = Math.cos(phi), sinp = Math.sin(phi);
      const rayDir = { x: cosp, y: sinp };
      // Perpendicular CCW direction
      const perp = { x: -sinp, y: cosp };
      const color = SECTOR_PALETTE[k];
      const nBins = meanArr[k].length;
      // For "outer" mode, distances run from the polygon edge outward by R.
      // For "inner" mode, distances run from the polygon edge inward to centroid (length = tEdges[k]).
      const baseStart = wantInside ? tEdges[k] : tEdges[k];
      const segLen = wantInside ? tEdges[k] : proj.outerRadius;
      if (!isFinite(baseStart) || baseStart <= 0) continue;
      const cx = proj.centroid.x, cy = proj.centroid.y;
      const _drawSectorCurve = (arr, valMax, color, style) => {
        const pts = [];
        for (let i = 0; i < nBins; i++) {
          const frac = (i + 0.5) / nBins;
          // r along ray (data units)
          const r = wantInside ? baseStart - frac * baseStart : baseStart + frac * segLen;
          const baseX = cx + rayDir.x * r;
          const baseY = cy + rayDir.y * r;
          // Per-bin perpendicular cap so rays converging at centroid don't cross
          const maxPerpHere = Math.min(chartHData, r * tan36 * 0.85);
          const v = (arr[i] / valMax) * maxPerpHere;
          pts.push([baseX + perp.x * v, baseY + perp.y * v]);
        }
        const samples = catmullRomSample2DXY(pts, 4);
        // Project all samples to screen
        const proj2 = samples.map(p => this._project(p[0], p[1]));
        const dpath = proj2.map((p, i) => `${i === 0 ? "M" : "L"} ${p[0]} ${p[1]}`).join(" ");
        if (style === "solid") {
          // Area fill back to baseline along the ray
          const baseline = [];
          for (let i = 0; i < nBins; i++) {
            const frac = (i + 0.5) / nBins;
            const r = wantInside ? baseStart - frac * baseStart : baseStart + frac * segLen;
            const bx = cx + rayDir.x * r, by = cy + rayDir.y * r;
            baseline.push(this._project(bx, by));
          }
          let area = dpath;
          for (let i = baseline.length - 1; i >= 0; i--) area += ` L ${baseline[i][0]} ${baseline[i][1]}`;
          area += " Z";
          const a = document.createElementNS("http://www.w3.org/2000/svg", "path");
          a.setAttribute("d", area); a.setAttribute("fill", color); a.setAttribute("opacity", 0.20);
          svg.appendChild(a);
        }
        const line = document.createElementNS("http://www.w3.org/2000/svg", "path");
        line.setAttribute("d", dpath); line.setAttribute("fill", "none");
        line.setAttribute("stroke", color); line.setAttribute("stroke-width", 1.8);
        if (style === "dashed") line.setAttribute("stroke-dasharray", "5,4");
        svg.appendChild(line);
      };
      if (showMean) _drawSectorCurve(meanArr[k], meanMaxAll, color, showPct ? "solid" : "solid");
      if (showPct)  _drawSectorCurve(pctArr[k],  pctMaxAll,  color, showMean ? "dashed" : "solid");
    }
    // Center small max labels at the polygon edge for each ray (suppress if chart too small)
    const chartPx = Math.max(10, Math.min(110, chartHData * (VIEWER.viewState ? Math.pow(2, VIEWER.viewState.zoom || 0) : 1)));
    if (chartPx >= 14) this._drawPolySectorLabels(svg, proj, false);
  },
  // The sector numbers at the polygon edge, one per ray. With the profile in
  // the panel they are the tissue end of the panel's sector key.
  _drawPolySectorLabels(svg, proj, keyed) {
    const N = proj.nRays, tEdges = proj.tEdges;
    for (let k = 0; k < N; k++) {
      const phi = (k + 0.5) * (2*Math.PI / N);
      const edgeX = proj.centroid.x + Math.cos(phi) * tEdges[k];
      const edgeY = proj.centroid.y + Math.sin(phi) * tEdges[k];
      const p = this._project(edgeX, edgeY);
      const lbl = document.createElementNS("http://www.w3.org/2000/svg", "text");
      lbl.setAttribute("class", keyed ? "grad-axis-text grad-sector-label" : "grad-axis-text");
      lbl.setAttribute("x", p[0]); lbl.setAttribute("y", p[1] - 8);
      lbl.setAttribute("text-anchor", "middle");
      lbl.setAttribute("fill", SECTOR_PALETTE[k]);
      lbl.textContent = `${k}`;
      svg.appendChild(lbl);
    }
  },
  // The bin under the panel's crosshair, shown on the tissue: the slice of the
  // band whose cells make that bin (line and curve).
  _drawHoverSlab(svg) {
    const t = this.transect, h = this._hover;
    if (!t || !h || !t.bins || !t.bins.mean || t.bins.mean.length !== h.nBins) return;
    const p = t.proj;
    if (p.mode !== "line" && p.mode !== "curve") return;
    const L = p.len, s0 = (h.bin / h.nBins) * L, s1 = ((h.bin + 1) / h.nBins) * L;
    let pts;
    if (p.mode === "line") {
      const ax = p.a.x, ay = p.a.y, dx = p.b.x - ax, dy = p.b.y - ay;
      pts = [{ x: ax + dx * s0 / L, y: ay + dy * s0 / L }, { x: ax + dx * s1 / L, y: ay + dy * s1 / L }];
    } else {
      pts = gradientCurveSlice(p.curve, s0, s1);
    }
    if (!pts || pts.length < 2) return;
    const scr = pts.map(q => this._project(q.x, q.y));
    const halfPx = p.bandHalf * this._pxPerData(pts[0].x, pts[0].y);
    const slab = document.createElementNS("http://www.w3.org/2000/svg", "path");
    slab.setAttribute("d", gradientPathD(scr));
    slab.setAttribute("class", "grad-hover-slab");
    slab.setAttribute("fill", "none");
    slab.setAttribute("stroke", "rgba(61,90,254,0.25)");
    slab.setAttribute("stroke-width", Math.max(2, 2 * halfPx));
    slab.setAttribute("stroke-linecap", "butt");
    slab.setAttribute("stroke-linejoin", "round");
    svg.appendChild(slab);
  },

  // ---- profile panel (#gradient-profile, under the controls) ---------------
  // Always the curve's profile; the line's and the polygon's when asked for.
  // Same encoding as the on-tissue chart — mean and % expressing as the two
  // series of a line / curve, the ten sector colours of a polygon (mean
  // solid, % expressing dashed when both show) — but on ordinary axes: x is
  // the distance in data units, and each metric gets its own plot with its
  // own y-axis (never two scales on one plot). A series runs from its first
  // to its last bin with cells (gradientDataRange).
  _profileInPanel() { return this.mode === "curve" || this.profileWhere === "panel"; },
  _renderProfilePanel() {
    const host = document.getElementById("gradient-profile");
    if (!host) return;
    const show = !!this.active && this._profileInPanel();
    host.hidden = !show;
    this._observeProfileWidth(host);
    host.textContent = "";
    if (!show) return;
    const t = this.transect;
    const ok = !!(t && t.proj && t.proj.mode === this.mode && t.bins);
    const head = document.createElement("div");
    head.className = "grad-profile-head";
    const title = document.createElement("span");
    title.className = "ctrl-label grad-profile-title";
    title.textContent = this._profileTitle(t);
    head.appendChild(title);
    if (ok) {
      const feat = document.createElement("span");
      feat.className = "grad-profile-feature";
      feat.textContent = t.label || "";
      feat.title = t.label || "";
      head.appendChild(feat);
    }
    host.appendChild(head);
    if (!ok) {
      const empty = document.createElement("div");
      empty.className = "grad-profile-empty";
      empty.textContent = this.mode === "curve" ? "Draw a curve on the tissue to see its profile here."
        : this.mode === "polygon" ? "Close a polygon on the tissue to see its profile here."
        : "Draw a line on the tissue to see its profile here.";
      host.appendChild(empty);
      return;
    }
    if (t.proj.mode === "polygon") host.appendChild(this._profileKey());
    const chart = document.createElement("div");
    chart.className = "grad-profile-chart";
    host.appendChild(chart);
    const width = Math.round(chart.clientWidth || (host.clientWidth ? host.clientWidth - 24 : 0) || 356);
    this._profileWidth = width;
    this._buildProfileChart(chart, t, Math.max(220, width));
  },
  _profileTitle(t) {
    if (this.mode === "curve") return "Profile along the curve";
    if (this.mode === "polygon") {
      const dir = (t && t.proj && t.proj.direction) || this.polyDirection;
      return dir === "inner" ? "Profile inward from the edge" : "Profile outward from the edge";
    }
    return "Profile along A→B";
  },
  // Redraw the chart at its new width when the panel is resized (PANEL_INTERACTIONS
  // resizes the popup; the narrow-window rule sets a 320 px default).
  _observeProfileWidth(host) {
    if (this._profileRO || typeof ResizeObserver === "undefined") return;
    this._profileRO = new ResizeObserver(() => {
      if (host.hidden) return;
      const w = Math.round(host.clientWidth - 24);
      if (w > 0 && Math.abs(w - (this._profileWidth || 0)) >= 2) this._renderProfilePanel();
    });
    this._profileRO.observe(host);
  },
  _profileKey() {
    const key = document.createElement("div");
    key.className = "grad-profile-key";
    key.setAttribute("role", "list");
    key.setAttribute("aria-label", "Sectors");
    const lab = document.createElement("span");
    lab.className = "grad-profile-key-label";
    lab.textContent = "Sector";
    key.appendChild(lab);
    for (let k = 0; k < POLY_NRAYS; k++) {
      const item = document.createElement("span");
      item.className = "grad-profile-key-item";
      item.setAttribute("role", "listitem");
      const sw = document.createElement("span");
      sw.className = "grad-profile-key-swatch";
      sw.style.background = SECTOR_PALETTE[k];
      const tx = document.createElement("span");
      tx.textContent = String(k);
      item.appendChild(sw); item.appendChild(tx);
      key.appendChild(item);
    }
    return key;
  },
  // x-axis domain and title of the profile in the panel.
  _profileAxis(t) {
    const u = VIEWER.meta?.spatial?.units || "";
    const unit = u ? ` (${u})` : "";
    const p = t.proj;
    if (p.mode === "curve") return { max: p.len, unit: u, pct: false, title: `Arc length from A${unit}` };
    if (p.mode === "line")  return { max: p.len, unit: u, pct: false, title: `Distance from A${unit}` };
    if (p.direction === "inner") return { max: 100, unit: "%", pct: true, title: "Inward from the edge (% of the way to the centre)" };
    return { max: p.outerRadius, unit: u, pct: false, title: `Distance outward from the edge${unit}` };
  },
  _buildProfileChart(host, t, W) {
    const poly = t.proj.mode === "polygon";
    const series = [];
    if (this.metric !== "pct")  series.push({ key: "mean", title: "Mean" });
    if (this.metric !== "mean") series.push({ key: "pct",  title: "% expressing" });
    const nBins = poly ? t.bins.perAngle.mean[0].length : t.bins.mean.length;
    const ax = this._profileAxis(t);
    const xMax = ax.max > 0 ? ax.max : 1;
    const M = { l: 40, r: 12, t: 20, b: 34 };
    const plotH = series.length === 2 ? 64 : 104, gap = 28;
    const H = M.t + series.length * plotH + (series.length - 1) * gap + M.b;
    const pw = W - M.l - M.r;
    const X = (v) => M.l + (v / xMax) * pw;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("width", W); svg.setAttribute("height", H);
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("class", "grad-profile-svg");
    svg.setAttribute("role", "img");
    svg.setAttribute("tabindex", "0");
    svg.setAttribute("aria-label", `${this._profileTitle(t)}: ${series.map(s => s.title).join(" and ")} of ${t.label || "the feature"}, ` +
      `${ax.pct ? "0 to 100%" : `0 to ${gradientFmt(xMax)}${ax.unit ? " " + ax.unit : ""}`}, ${nBins} bins. Arrow keys read the bins.`);
    const add = (parent, tag, attrs, text) => {
      const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
      for (const k in attrs) e.setAttribute(k, attrs[k]);
      if (text != null) e.textContent = text;
      parent.appendChild(e);
      return e;
    };
    // Each series is drawn between its first and last bin that hold cells
    // (gradientDataRange): beyond them the smoother only extrapolates.
    const ranges = poly ? t.bins.perAngle.total.map(gradientDataRange) : [gradientDataRange(t.bins.total)];
    this._profileRanges = ranges;
    series.forEach((s, si) => {
      const top = M.t + si * (plotH + gap);
      const arrays = poly ? t.bins.perAngle[s.key] : [t.bins[s.key]];
      // The floor comes from the measured (unsmoothed) bins: smoothing can dip
      // a curve of counts or percentages a little below zero, and that dip is
      // an artefact to clip, not a reason for a negative axis. A smoothed peak
      // above the measured maximum still gets room — within the drawn range.
      const raw = poly ? t.bins.perAngle.raw : t.bins.raw;
      const measured = raw ? (poly ? raw[s.key] : [raw[s.key]]) : arrays;
      let lo = 0, hi = 0;
      arrays.forEach((arr, k) => {
        const r = ranges[k];
        if (!r) return;
        for (let i = r[0]; i <= r[1]; i++) {
          const m = measured[k][i], v = arr[i];
          if (Number.isFinite(m)) { if (m < lo) lo = m; if (m > hi) hi = m; }
          if (Number.isFinite(v) && v > hi) hi = v;
        }
      });
      const dom = gradientNiceDomain(lo, hi, s.key === "pct");
      const Y = (v) => top + plotH - ((v - dom.lo) / (dom.hi - dom.lo)) * plotH;
      const yClamp = (y) => Math.max(top, Math.min(top + plotH, y));
      add(svg, "text", { class: "gp-title", x: M.l, y: top - 10 }, s.title.toUpperCase());
      for (const v of dom.ticks) {
        const y = Y(v);
        add(svg, "line", { class: "gp-grid", x1: M.l, x2: M.l + pw, y1: y, y2: y });
        add(svg, "text", { class: "gp-tick", x: M.l - 6, y: y + 3, "text-anchor": "end" },
            s.key === "pct" ? `${gradientFmt(v)}%` : gradientFmt(v));
      }
      const base = yClamp(Y(Math.max(dom.lo, Math.min(dom.hi, 0))));
      add(svg, "line", { class: "gp-axis", x1: M.l, x2: M.l + pw, y1: base, y2: base });
      arrays.forEach((arr, k) => {
        const r = ranges[k];
        if (!r) return;                                   // a sector without a cell draws nothing
        const pts = [];
        for (let i = r[0]; i <= r[1]; i++) pts.push([X(((i + 0.5) / nBins) * xMax), Y(arr[i])]);
        // One measured bin is a short level stroke across it, not a dot.
        if (pts.length === 1) {
          const half = pw / nBins / 2, [x0, y0] = pts[0];
          pts.splice(0, 1, [x0 - half, y0], [x0 + half, y0]);
        }
        const smp = catmullRomSample2D(pts, 6).map(p => [p[0], yClamp(p[1])]);
        const d = gradientPathD(smp);
        if (!poly) {
          add(svg, "path", { class: `gp-area gp-${s.key}-area`, d: `${d} L ${smp[smp.length - 1][0]} ${base} L ${smp[0][0]} ${base} Z` });
          add(svg, "path", { class: `gp-line gp-${s.key}-line`, d });
        } else {
          const ln = add(svg, "path", { class: "gp-line gp-sector-line", d, stroke: SECTOR_PALETTE[k] });
          if (s.key === "pct" && series.length === 2) ln.setAttribute("stroke-dasharray", "5,4");
        }
      });
    });
    // x-axis, under the last plot
    const xBase = M.t + series.length * plotH + (series.length - 1) * gap;
    add(svg, "line", { class: "gp-axis", x1: M.l, x2: M.l + pw, y1: xBase, y2: xBase });
    const step = gradientNiceStep(xMax, Math.max(2, Math.min(5, Math.floor(pw / 70))));
    for (let v = 0; v <= xMax * (1 + 1e-9); v += step) {
      const x = X(v);
      add(svg, "line", { class: "gp-axis", x1: x, x2: x, y1: xBase, y2: xBase + 3 });
      add(svg, "text", { class: "gp-tick", x, y: xBase + 13, "text-anchor": v === 0 ? "start" : "middle" },
          ax.pct ? `${gradientFmt(v)}%` : gradientFmt(v));
    }
    add(svg, "text", { class: "gp-axis-title", x: M.l + pw / 2, y: xBase + 27, "text-anchor": "middle" }, ax.title);
    // Hover / keyboard layer: a crosshair that snaps to the nearest bin.
    const cross = add(svg, "line", { class: "gp-cross", x1: 0, x2: 0, y1: M.t, y2: xBase, visibility: "hidden" });
    const hit = add(svg, "rect", { class: "gp-hit", x: M.l, y: M.t - 4, width: pw, height: xBase - M.t + 4, fill: "transparent" });
    host.appendChild(svg);
    const tip = document.createElement("div");
    tip.className = "grad-profile-tip";
    tip.hidden = true;
    host.appendChild(tip);
    const show = (bin) => {
      if (bin == null) {
        cross.setAttribute("visibility", "hidden"); tip.hidden = true;
        if (this._hover) { this._hover = null; this._redrawOverlay(); }
        return;
      }
      const x = X(((bin + 0.5) / nBins) * xMax);
      cross.setAttribute("x1", x); cross.setAttribute("x2", x);
      cross.setAttribute("visibility", "visible");
      this._fillProfileTip(tip, t, bin, nBins, xMax, ax, series);
      tip.hidden = false;
      const tw = tip.offsetWidth || 150;
      const left = (x + 12 + tw <= W) ? x + 12 : Math.max(0, x - 12 - tw);
      tip.style.left = `${left}px`;
      tip.style.top = `${M.t}px`;
      this._hover = { bin, nBins };
      this._redrawOverlay();
    };
    const binAt = (clientX) => {
      const r = svg.getBoundingClientRect();
      const sx = (clientX - r.left) * (W / (r.width || W));
      const f = (sx - M.l) / pw;
      return Math.max(0, Math.min(nBins - 1, Math.floor(f * nBins)));
    };
    hit.addEventListener("pointermove", (e) => show(binAt(e.clientX)));
    hit.addEventListener("pointerleave", () => show(null));
    svg.addEventListener("focus", () => show(this._hover && this._hover.nBins === nBins ? this._hover.bin : Math.floor(nBins / 2)));
    svg.addEventListener("blur", () => show(null));
    svg.addEventListener("keydown", (e) => {
      const cur = this._hover && this._hover.nBins === nBins ? this._hover.bin : Math.floor(nBins / 2);
      let next = null;
      if (e.key === "ArrowLeft") next = Math.max(0, cur - 1);
      else if (e.key === "ArrowRight") next = Math.min(nBins - 1, cur + 1);
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = nBins - 1;
      if (next == null) return;
      e.preventDefault();
      show(next);
    });
    // A re-render while the pointer rests on the chart keeps its readout.
    if (this._hover && this._hover.nBins === nBins) show(this._hover.bin);
  },
  // The readout for one bin: its distance range, then every series' value.
  // Text only (labels are data), values first.
  _fillProfileTip(tip, t, bin, nBins, xMax, ax, series) {
    tip.textContent = "";
    const row = (cls) => { const d = document.createElement("div"); d.className = cls; tip.appendChild(d); return d; };
    const span = (parent, cls, text, color) => {
      const s = document.createElement("span");
      if (cls) s.className = cls;
      if (color) s.style.setProperty("--gp-key", color);
      if (text != null) s.textContent = text;
      parent.appendChild(s);
      return s;
    };
    const lo = (bin / nBins) * xMax, hi = ((bin + 1) / nBins) * xMax;
    const unit = ax.pct ? "%" : (ax.unit ? ` ${ax.unit}` : "");
    row("gp-tip-range").textContent = `${gradientFmt(lo)}–${gradientFmt(hi)}${unit}`;
    // A value only where the series is drawn (see gradientDataRange).
    const ranges = this._profileRanges || [];
    const inRange = (k) => !!ranges[k] && bin >= ranges[k][0] && bin <= ranges[k][1];
    const fmtV = (key, v, k) => !inRange(k) ? "–" : key === "pct" ? `${gradientFmt(v)}%` : gradientFmt(v);
    if (t.proj.mode !== "polygon") {
      for (const s of series) {
        const r = row("gp-tip-row");
        span(r, `gp-tip-key gp-tip-key-${s.key}`);
        span(r, "gp-tip-val", fmtV(s.key, t.bins[s.key][bin], 0));
        span(r, "gp-tip-lab", s.key === "pct" ? "expressing" : "mean");
      }
      const nb = t.bins.total[bin] || 0;
      // An empty bin between measured ones is drawn with the smoother's value
      // through the gap; say so, unless smoothing is off. Outside them nothing
      // is drawn.
      row("gp-tip-n").textContent = nb ? `${nb.toLocaleString()} cells`
        : inRange(0) && this.smooth > 0 ? "no cells · smoothed across" : "no cells";
      return;
    }
    const pa = t.bins.perAngle;
    for (let k = 0; k < POLY_NRAYS; k++) {
      const r = row("gp-tip-row");
      span(r, "gp-tip-key", null, SECTOR_PALETTE[k]);
      span(r, "gp-tip-sector", String(k));
      span(r, "gp-tip-val", series.map(s => fmtV(s.key, pa[s.key][k][bin], k)).join(" · "));
      span(r, "gp-tip-lab", `${(pa.total[k][bin] || 0).toLocaleString()} cells`);
    }
  },
};

// ---------- Curve geometry (pure: no DOM, no VIEWER) -------------------------
// The drawn points become a smooth curve in three steps, then cells are
// projected onto it:
//   gradientCurveSimplify   Douglas–Peucker at hand-tremor scale (a sketch's
//                           jitter goes; a click's corner stays)
//   gradientCurveSpline     centripetal Catmull–Rom through what is left (it
//                           passes through every kept point and, unlike the
//                           uniform kind, makes no loops or cusps when the
//                           points are unevenly spaced)
//   gradientBuildCurve      … resampled into K ≤ maxSegments equal arcs, the
//                           polyline every later step measures on
//   gradientCurveProject    every cell → its nearest point on that polyline

// Douglas–Peucker simplification of an open polyline [{x,y}], tolerance eps.
function gradientCurveSimplify(pts, eps) {
  const n = pts.length;
  if (n <= 2 || !(eps > 0)) return pts.slice();
  const keep = new Uint8Array(n);
  keep[0] = 1; keep[n - 1] = 1;
  const stack = [0, n - 1];
  const eps2 = eps * eps;
  while (stack.length) {
    const b = stack.pop(), a = stack.pop();
    const ax = pts[a].x, ay = pts[a].y;
    const ex = pts[b].x - ax, ey = pts[b].y - ay, L2 = ex * ex + ey * ey;
    let best = -1, bestD = eps2;
    for (let i = a + 1; i < b; i++) {
      const wx = pts[i].x - ax, wy = pts[i].y - ay;
      let t = L2 > 0 ? (wx * ex + wy * ey) / L2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dx = wx - t * ex, dy = wy - t * ey, d2 = dx * dx + dy * dy;
      if (d2 > bestD) { bestD = d2; best = i; }
    }
    if (best >= 0) { keep[best] = 1; stack.push(a, best, best, b); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i]);
  return out;
}

// Centripetal Catmull–Rom (α = ½, Barry–Goldman) through every control point;
// the two ends are extended by reflection. `perUnit` is samples per data unit
// (each span gets 2–64). Returns { xs, ys } plain arrays, ctrl[0] first.
function gradientCurveSpline(ctrl, perUnit) {
  const m = ctrl.length;
  const xs = [ctrl[0].x], ys = [ctrl[0].y];
  if (m < 2) return { xs, ys };
  const P = (i) => {
    if (i < 0) return { x: 2 * ctrl[0].x - ctrl[1].x, y: 2 * ctrl[0].y - ctrl[1].y };
    if (i >= m) return { x: 2 * ctrl[m - 1].x - ctrl[m - 2].x, y: 2 * ctrl[m - 1].y - ctrl[m - 2].y };
    return ctrl[i];
  };
  const knot = (a, b) => Math.max(1e-12, Math.sqrt(Math.hypot(b.x - a.x, b.y - a.y)));
  const lerp = (a, b, ta, tb, t) => {
    const u = (t - ta) / (tb - ta);
    return { x: a.x + (b.x - a.x) * u, y: a.y + (b.y - a.y) * u };
  };
  for (let i = 0; i < m - 1; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    const t0 = 0, t1 = t0 + knot(p0, p1), t2 = t1 + knot(p1, p2), t3 = t2 + knot(p2, p3);
    const span = Math.hypot(p2.x - p1.x, p2.y - p1.y);
    const ns = Math.max(2, Math.min(64, Math.ceil(span * perUnit)));
    for (let s = 1; s <= ns; s++) {
      if (s === ns) { xs.push(p2.x); ys.push(p2.y); break; }
      const t = t1 + (t2 - t1) * (s / ns);
      const A1 = lerp(p0, p1, t0, t1, t), A2 = lerp(p1, p2, t1, t2, t), A3 = lerp(p2, p3, t2, t3, t);
      const B1 = lerp(A1, A2, t0, t2, t), B2 = lerp(A2, A3, t1, t3, t);
      const C = lerp(B1, B2, t1, t2, t);
      xs.push(C.x); ys.push(C.y);
    }
  }
  return { xs, ys };
}

// The drawn points → the curve every later step uses:
//   { xs, ys }   K+1 vertices (Float64Array), K equal arcs, ends kept exactly
//   cum          arc length at each vertex, measured along that polyline
//   total        cum[K]
//   control      the points the spline passes through
// opts: simplify (DP tolerance), segmentLength (target arc per segment),
// maxSegments (default 256), minSegments (default 8). Null when fewer than two
// distinct points remain.
function gradientBuildCurve(raw, opts) {
  const o = opts || {};
  const pts = [];
  for (const p of raw || []) {
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
    const q = pts[pts.length - 1];
    if (q && q.x === p.x && q.y === p.y) continue;
    pts.push({ x: +p.x, y: +p.y });
  }
  if (pts.length < 2) return null;
  const ctrl = o.simplify > 0 ? gradientCurveSimplify(pts, o.simplify) : pts;
  let ctrlLen = 0;
  for (let i = 1; i < ctrl.length; i++) ctrlLen += Math.hypot(ctrl[i].x - ctrl[i - 1].x, ctrl[i].y - ctrl[i - 1].y);
  if (!(ctrlLen > 0)) return null;
  const dense = gradientCurveSpline(ctrl, 1024 / ctrlLen);
  const dn = dense.xs.length;
  const dcum = new Float64Array(dn);
  for (let i = 1; i < dn; i++) dcum[i] = dcum[i - 1] + Math.hypot(dense.xs[i] - dense.xs[i - 1], dense.ys[i] - dense.ys[i - 1]);
  const dTotal = dcum[dn - 1];
  if (!(dTotal > 0)) return null;
  const maxSeg = Math.max(1, o.maxSegments || CURVE_MAX_SEGMENTS);
  const minSeg = Math.min(maxSeg, Math.max(1, o.minSegments || 8));
  let K = o.segmentLength > 0 ? Math.round(dTotal / o.segmentLength) : maxSeg;
  K = Math.max(minSeg, Math.min(maxSeg, K));
  const xs = new Float64Array(K + 1), ys = new Float64Array(K + 1);
  let j = 0;
  for (let k = 0; k <= K; k++) {
    const s = dTotal * k / K;
    while (j < dn - 2 && dcum[j + 1] < s) j++;
    const seg = dcum[j + 1] - dcum[j];
    let u = seg > 0 ? (s - dcum[j]) / seg : 0;
    u = u < 0 ? 0 : u > 1 ? 1 : u;
    xs[k] = dense.xs[j] + (dense.xs[j + 1] - dense.xs[j]) * u;
    ys[k] = dense.ys[j] + (dense.ys[j + 1] - dense.ys[j]) * u;
  }
  xs[0] = dense.xs[0]; ys[0] = dense.ys[0];
  xs[K] = dense.xs[dn - 1]; ys[K] = dense.ys[dn - 1];
  const cum = new Float64Array(K + 1);
  for (let k = 1; k <= K; k++) cum[k] = cum[k - 1] + Math.hypot(xs[k] - xs[k - 1], ys[k] - ys[k - 1]);
  return { xs, ys, cum, total: cum[K], control: ctrl.map(p => ({ x: p.x, y: p.y })) };
}

// The point at arc length s (clamped to the curve), with the unit tangent.
function gradientCurvePointAt(curve, s) {
  const cum = curve.cum, K = cum.length - 1;
  if (!(s > 0)) s = 0; else if (s > cum[K]) s = cum[K];
  let lo = 0, hi = K - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (cum[mid] <= s) lo = mid; else hi = mid - 1; }
  const seg = cum[lo + 1] - cum[lo];
  const u = seg > 0 ? (s - cum[lo]) / seg : 0;
  const dx = curve.xs[lo + 1] - curve.xs[lo], dy = curve.ys[lo + 1] - curve.ys[lo];
  const L = Math.hypot(dx, dy) || 1;
  return { x: curve.xs[lo] + dx * u, y: curve.ys[lo] + dy * u, tx: dx / L, ty: dy / L, seg: lo };
}

// The part of the curve between arc lengths s0 < s1, as [{x,y}].
function gradientCurveSlice(curve, s0, s1) {
  const a = gradientCurvePointAt(curve, Math.min(s0, s1));
  const b = gradientCurvePointAt(curve, Math.max(s0, s1));
  const out = [{ x: a.x, y: a.y }];
  for (let k = a.seg + 1; k <= b.seg; k++) out.push({ x: curve.xs[k], y: curve.ys[k] });
  out.push({ x: b.x, y: b.y });
  return out;
}

// Every cell → its nearest point on the curve's polyline.
//
//   px, py     cell coordinates (any array-like)
//   curve      from gradientBuildCurve(): xs, ys, cum (K+1 each)
//   bandHalf   a cell further than this from its nearest point is out
//   opts.grid  cells along the longer side of the acceleration grid (128)
//
// THE RULE. Nearest point wins: where the curve comes back near itself, or
// crosses itself, a cell belongs to whichever stretch is closest (a tie goes
// to the earlier stretch). A cell whose nearest point is an END of the curve
// and that lies beyond it — before A along the first segment, after B along
// the last — is out, exactly as the line drops the cells with t < 0 or t > 1.
// Position: tArr[i] = the arc length from A to the nearest point, as a
// fraction of the total.
//
// THE COST. Cells outside the band's bounding box are rejected with four
// comparisons. Inside it, a uniform grid over that box lists, per grid cell,
// the only segments that can be nearest to any point in it: with c the grid
// cell's centre and r its half-diagonal, a point q in it has
// |d(q,k) − d(c,k)| ≤ r for every segment k, so its nearest segment is among
// those with d(c,k) ≤ min_k d(c,k) + 2r, and a grid cell whose nearest segment
// is further than bandHalf + r holds no cell in the band at all. Per cell:
//   * candidates are visited in order of d(c,k), and the visit stops once
//     d(c,k) − |q−c| is beyond the best distance so far (none later can win);
//   * a candidate is skipped without the full test when the tangent-plane
//     bound d(c,k) + ∇d(c,k)·(q−c) already exceeds it. The distance to a
//     segment is a convex function, so that bound never overestimates — and
//     far from the curve, where dozens of segments are nearly equidistant,
//     it is what keeps the full tests to a handful.
// Exact.
function gradientCurveProject(px, py, curve, bandHalf, opts) {
  const o = opts || {};
  const n = px.length;
  const tArr = new Float32Array(n), inBand = new Uint8Array(n);
  const out = { tArr, inBand, countIn: 0, beyondStart: 0, beyondEnd: 0, gridCells: 0, candidates: 0 };
  const cx = curve.xs, cy = curve.ys, cum = curve.cum;
  const K = cx.length - 1;
  const total = cum[K];
  if (!(K >= 1) || !(total > 0) || !(bandHalf >= 0)) return out;
  // Segments, packed [ax, ay, dx, dy, 1/len², len] — one cache line each.
  const S = new Float64Array(K * 6);
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let k = 0; k <= K; k++) {
    if (cx[k] < minX) minX = cx[k]; if (cx[k] > maxX) maxX = cx[k];
    if (cy[k] < minY) minY = cy[k]; if (cy[k] > maxY) maxY = cy[k];
    if (k < K) {
      const dx = cx[k + 1] - cx[k], dy = cy[k + 1] - cy[k], l2 = dx * dx + dy * dy;
      S[k * 6] = cx[k]; S[k * 6 + 1] = cy[k]; S[k * 6 + 2] = dx; S[k * 6 + 3] = dy;
      S[k * 6 + 4] = l2 > 0 ? 1 / l2 : 0; S[k * 6 + 5] = Math.sqrt(l2);
    }
  }
  minX -= bandHalf; minY -= bandHalf; maxX += bandHalf; maxY += bandHalf;
  // The grid. Finer for more cells: its build costs (grid cells × K), the
  // per-cell tests shrink as it gets finer.
  const G = Math.max(1, Math.round(o.grid || Math.max(48, Math.min(128, Math.sqrt(n) / 8))));
  const spanX = maxX - minX, spanY = maxY - minY;
  const cell = Math.max(spanX, spanY) / G || 1;
  const gx = Math.max(1, Math.ceil(spanX / cell)), gy = Math.max(1, Math.ceil(spanY / cell));
  const r = cell * 0.70710679 * (1 + 1e-9);
  const nCells = gx * gy;
  const start = new Uint32Array(nCells + 1);
  // Candidates, packed [k, d(c,k), ∂d/∂x, ∂d/∂y] and sorted by d(c,k).
  let C = new Float64Array(Math.max(4096, nCells * 16));
  let used = 0;
  const dist = new Float64Array(K), gxk = new Float64Array(K), gyk = new Float64Array(K);
  const order = [];
  const byDist = (a, b) => dist[a] - dist[b] || a - b;
  const reach = bandHalf + r;
  for (let j = 0; j < gy; j++) {
    const ccy = minY + (j + 0.5) * cell;
    for (let i = 0; i < gx; i++) {
      const ccx = minX + (i + 0.5) * cell;
      const ci = j * gx + i;
      start[ci] = used;
      let dmin = Infinity;
      for (let k = 0, sb = 0; k < K; k++, sb += 6) {
        const wx = ccx - S[sb], wy = ccy - S[sb + 1];
        let t = (wx * S[sb + 2] + wy * S[sb + 3]) * S[sb + 4];
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = wx - t * S[sb + 2], ey = wy - t * S[sb + 3];
        const d = Math.sqrt(ex * ex + ey * ey);
        dist[k] = d;
        if (d > 0) { gxk[k] = ex / d; gyk[k] = ey / d; } else { gxk[k] = 0; gyk[k] = 0; }
        if (d < dmin) dmin = d;
      }
      if (dmin > reach) continue;
      const lim = dmin + 2 * r;
      order.length = 0;
      for (let k = 0; k < K; k++) if (dist[k] <= lim) order.push(k);
      order.sort(byDist);
      const need = (used + order.length) * 4;
      if (need > C.length) {
        let size = C.length * 2;
        while (size < need) size *= 2;
        const c2 = new Float64Array(size); c2.set(C.subarray(0, used * 4)); C = c2;
      }
      for (let q = 0; q < order.length; q++) {
        const k = order[q], cb = used * 4;
        C[cb] = k; C[cb + 1] = dist[k]; C[cb + 2] = gxk[k]; C[cb + 3] = gyk[k];
        used++;
      }
    }
  }
  start[nCells] = used;
  out.gridCells = nCells; out.candidates = used;
  // The cells.
  const bh2 = bandHalf * bandHalf;
  const inv = 1 / cell;
  for (let i = 0; i < n; i++) {
    const x = px[i], y = py[i];
    if (!(x >= minX && x <= maxX && y >= minY && y <= maxY)) continue;     // NaN fails too
    let gi = ((x - minX) * inv) | 0; if (gi >= gx) gi = gx - 1;
    let gj = ((y - minY) * inv) | 0; if (gj >= gy) gj = gy - 1;
    const ci = gj * gx + gi;
    const a = start[ci], b = start[ci + 1];
    if (a === b) continue;
    const ox = x - (minX + (gi + 0.5) * cell), oy = y - (minY + (gj + 0.5) * cell);
    const od = Math.sqrt(ox * ox + oy * oy);
    // `bestE` is best with a 1e-9 relative margin, so rounding in the two
    // bounds can never skip a candidate that ties the best (a tie goes to the
    // lower segment, exactly as in a brute-force scan).
    let best = Infinity, bestE = Infinity, bk = -1, bt = 0;
    for (let q = a, cb = a * 4; q < b; q++, cb += 4) {
      const dc = C[cb + 1];
      const far = dc - od;
      if (far > 0 && far * far > bestE) break;            // sorted: no later candidate can win
      const lb = dc + C[cb + 2] * ox + C[cb + 3] * oy;     // convexity: d(q,k) ≥ lb
      if (lb > 0 && lb * lb > bestE) continue;
      const k = C[cb] | 0, sb = k * 6;
      const wx = x - S[sb], wy = y - S[sb + 1];
      const t = (wx * S[sb + 2] + wy * S[sb + 3]) * S[sb + 4];
      const tc = t < 0 ? 0 : t > 1 ? 1 : t;
      const ex = wx - tc * S[sb + 2], ey = wy - tc * S[sb + 3];
      const d2 = ex * ex + ey * ey;
      if (d2 < best || (d2 === best && k < bk)) { best = d2; bestE = d2 * 1.000000001; bk = k; bt = t; }
    }
    if (bk < 0 || best > bh2) continue;
    // Beyond an end — with 1e-9 of slack, so a cell sitting ON A or B is not
    // dropped for a rounding error in its last bit.
    if (bk === 0 && bt < -1e-9) { out.beyondStart++; continue; }
    if (bk === K - 1 && bt > 1 + 1e-9) { out.beyondEnd++; continue; }
    const tc = bt < 0 ? 0 : bt > 1 ? 1 : bt;
    tArr[i] = (cum[bk] + tc * S[bk * 6 + 5]) / total;
    inBand[i] = 1;
    out.countIn++;
  }
  return out;
}

// The first and last bin that hold cells, as [i0, i1], or null for none. The
// smoother bridges an empty bin between two measured ones, but before the
// first and after the last it can only extrapolate — a straight line that
// runs off to any value — so the panel draws a series over [i0, i1] only.
function gradientDataRange(total) {
  let i0 = -1, i1 = -1;
  for (let i = 0; i < total.length; i++) if (total[i] > 0) { if (i0 < 0) i0 = i; i1 = i; }
  return i0 < 0 ? null : [i0, i1];
}

// "M x y L x y …" through [[x, y], …].
function gradientPathD(pts) {
  let d = "";
  for (let i = 0; i < pts.length; i++) d += `${i === 0 ? "M" : " L"} ${pts[i][0]} ${pts[i][1]}`;
  return d;
}

// ---------- Profile-panel axes ----------------------------------------------
// A step of 1, 2, 2.5 or 5 × 10^k that cuts `span` into about `target` parts.
function gradientNiceStep(span, target) {
  if (!(span > 0)) return 1;
  const raw = span / Math.max(1, target);
  const p = Math.pow(10, Math.floor(Math.log10(raw)));
  const m = raw / p;
  return (m <= 1 ? 1 : m <= 2 ? 2 : m <= 2.5 ? 2.5 : m <= 5 ? 5 : 10) * p;
}
// A y-domain that holds [lo, hi] and 0, ending on nice ticks. A percentage
// never goes past 100 (clamped BEFORE the step is chosen, so 100 is a tick).
function gradientNiceDomain(lo, hi, isPct) {
  lo = Math.min(0, lo); hi = Math.max(0, hi);
  if (isPct) { lo = Math.max(lo, 0); hi = Math.min(hi, 100); }
  if (!(hi - lo > 0)) hi = isPct ? 10 : 1;
  const step = gradientNiceStep(hi - lo, 2);
  let a = Math.floor(lo / step + 1e-9) * step, b = Math.ceil(hi / step - 1e-9) * step;
  if (isPct && b > 100) b = 100;
  if (!(b > a)) b = a + step;
  const ticks = [];
  for (let v = a; v <= b + step * 1e-6; v += step) ticks.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return { lo: a, hi: b, ticks };
}
// A number for an axis or a readout: grouped thousands, and as many decimals
// as its size needs (3 significant digits below 100, 2 below 0.01).
function gradientFmt(v) {
  if (!Number.isFinite(v)) return "–";
  const a = Math.abs(v);
  if (a > 0 && a < 0.01) return String(Number(v.toPrecision(2)));
  const dec = a >= 100 || a === 0 ? 0 : a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return Number(v.toFixed(dec)).toLocaleString("en-US", { maximumFractionDigits: dec });
}

// ---------- Whittaker–Eilers smoother (per-bin weighted) ---------------------
// Solves (W + λ DᵀD) z = W y where D is the (n-2)×n 2nd-difference operator.
// Banded Cholesky, O(n).
function whittakerSmooth(y, w, lambda) {
  const n = y.length;
  const out = new Float32Array(n);
  if (n === 0) return out;
  if (n < 3 || lambda <= 0) { for (let i = 0; i < n; i++) out[i] = y[i]; return out; }
  const a = new Float64Array(n), b = new Float64Array(n - 1), c = new Float64Array(n - 2);
  for (let i = 0; i < n; i++) {
    let dd = 0;
    if (i >= 2) dd += 1;
    if (i >= 1 && i < n - 1) dd += 4;
    if (i <= n - 3) dd += 1;
    a[i] = (w[i] || 0) + lambda * dd;
    if (a[i] <= 0) a[i] = 1e-9;
  }
  for (let i = 0; i < n - 1; i++) b[i] = lambda * ((i === 0 || i === n - 2) ? -2 : -4);
  for (let i = 0; i < n - 2; i++) c[i] = lambda;
  const ld = new Float64Array(n);
  const lb = new Float64Array(Math.max(0, n - 1));
  const lc = new Float64Array(Math.max(0, n - 2));
  for (let i = 0; i < n; i++) {
    const tail2 = i >= 2 ? lc[i - 2] * lc[i - 2] : 0;
    const tail1 = i >= 1 ? lb[i - 1] * lb[i - 1] : 0;
    let diag = a[i] - tail1 - tail2;
    if (!(diag > 0)) diag = 1e-12;
    ld[i] = Math.sqrt(diag);
    if (i < n - 1) {
      const cross = i >= 1 ? lc[i - 1] * lb[i - 1] : 0;
      lb[i] = (b[i] - cross) / ld[i];
    }
    if (i < n - 2) lc[i] = c[i] / ld[i];
  }
  const rhs = new Float64Array(n);
  for (let i = 0; i < n; i++) rhs[i] = (w[i] || 0) * y[i];
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = rhs[i];
    if (i >= 1) s -= lb[i - 1] * v[i - 1];
    if (i >= 2) s -= lc[i - 2] * v[i - 2];
    v[i] = s / ld[i];
  }
  for (let i = n - 1; i >= 0; i--) {
    let s = v[i];
    if (i + 1 < n) s -= lb[i] * out[i + 1];
    if (i + 2 < n) s -= lc[i] * out[i + 2];
    out[i] = s / ld[i];
  }
  return out;
}

// Centripetal Catmull–Rom over 1D scalar samples — returns dense points.
function catmullRomSample(yArr, samplesPerSegment) {
  const n = yArr.length;
  if (n === 0) return [];
  if (n === 1) return [yArr[0]];
  const sps = Math.max(1, samplesPerSegment | 0);
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = i === 0 ? 2 * yArr[0] - yArr[1] : yArr[i - 1];
    const p1 = yArr[i];
    const p2 = yArr[i + 1];
    const p3 = i + 2 >= n ? 2 * yArr[n - 1] - yArr[n - 2] : yArr[i + 2];
    const last = i === n - 2 ? sps : sps - 1;
    for (let s = 0; s <= last; s++) {
      const t = s / sps, t2 = t*t, t3 = t2*t;
      out.push(0.5 * (
        2*p1 + (-p0 + p2)*t + (2*p0 - 5*p1 + 4*p2 - p3)*t2 + (-p0 + 3*p1 - 3*p2 + p3)*t3
      ));
    }
  }
  return out;
}

// 2D Catmull–Rom over an array of [x,y] points (the gradient overlay uses this).
function catmullRomSample2D(pts, samplesPerSegment) {
  const n = pts.length;
  if (n === 0) return [];
  if (n === 1) return [pts[0].slice()];
  const sps = Math.max(1, samplesPerSegment | 0);
  const out = [];
  for (let i = 0; i < n - 1; i++) {
    const p0x = i === 0 ? 2*pts[0][0] - pts[1][0] : pts[i-1][0];
    const p0y = i === 0 ? 2*pts[0][1] - pts[1][1] : pts[i-1][1];
    const p1x = pts[i][0], p1y = pts[i][1];
    const p2x = pts[i+1][0], p2y = pts[i+1][1];
    const p3x = i + 2 >= n ? 2*pts[n-1][0] - pts[n-2][0] : pts[i+2][0];
    const p3y = i + 2 >= n ? 2*pts[n-1][1] - pts[n-2][1] : pts[i+2][1];
    const last = i === n - 2 ? sps : sps - 1;
    for (let s = 0; s <= last; s++) {
      const t = s / sps, t2 = t*t, t3 = t2*t;
      const xx = 0.5 * (2*p1x + (-p0x + p2x)*t + (2*p0x - 5*p1x + 4*p2x - p3x)*t2 + (-p0x + 3*p1x - 3*p2x + p3x)*t3);
      const yy = 0.5 * (2*p1y + (-p0y + p2y)*t + (2*p0y - 5*p1y + 4*p2y - p3y)*t2 + (-p0y + 3*p1y - 3*p2y + p3y)*t3);
      out.push([xx, yy]);
    }
  }
  return out;
}
// Alias (used in polygon chart for clarity with data coordinates)
function catmullRomSample2DXY(pts, samplesPerSegment) { return catmullRomSample2D(pts, samplesPerSegment); }

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}
