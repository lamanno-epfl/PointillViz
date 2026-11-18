// PointillViz — Sections: an interactive, arbitrarily oriented "Section
// Plane" through the 3D cell cloud, and a "3D Section Series" popup showing
// a complete set of parallel 2D sections generated along the plane's normal
// ("Section Direction") in one operation.
//
// This is a VISUALIZATION feature layered entirely on top of the shared
// rendering/selection pipeline, which it leaves unchanged:
//   - it never computes its own cell-visibility rule — candidate cells are
//     simply whichever cells currently have alpha > 0 in VIEWER._lastColors,
//     the same final per-cell buffer the main viewer and the UMAP inset
//     already read (see _lastColors' role in viewer.js/embedinset.js);
//   - it never touches VIEWER.slabs, the 3D Box, POLYGON.selectedIndices,
//     or Region Summary/Comparison;
//   - section colors are looked up from that SAME buffer, never recomputed.
//
// Plane state (SECTIONS.plane) is the ONE central representation the tab's
// sliders, "Use current view", "Reverse direction", "Reset plane", the 3D
// viewer's Section Plane overlay, and section generation all read/write —
// there is no second, independent orientation state anywhere in this file.

// Restrained default dimming factor for the large-image category hover
// highlight (see _drawSectionCanvas's hoveredValue handling) — cells NOT
// matching the hovered category keep their RGB but have alpha multiplied by
// this, never replaced/mutated in the shared buffer.
const SECTIONS_HOVER_DIM_ALPHA = 0.15;

// ArrowLeft/ArrowRight section navigation — see SECTIONS.keyboardNavigationActive
// and _handleKeyboardNav. Two distinct exclusion selectors for two distinct
// rules:
//  - KEY_EXCLUDE: checked on every keydown's e.target — a focused BUTTON
//    (Percentage/Count/Cell Types/Close) must keep arrow keys from being
//    hijacked, same as any input/select/textarea/contenteditable.
//  - FOCUS_EXCLUDE: checked by the broader focusin-based deactivation
//    (see _wireKeyboardNavGlobal) — deliberately does NOT include "button",
//    since focusing a button inside the popup should not drop the whole
//    navigation CONTEXT, only the per-keystroke target check above.
const SECTIONS_KEY_EXCLUDE_SELECTOR = 'input, textarea, select, button, [contenteditable]';
const SECTIONS_FOCUS_EXCLUDE_SELECTOR = 'input, textarea, select, [contenteditable]';
// Below this gap (ms) since the previous processed arrow key, thumbnail
// scrollIntoView uses "auto" instead of "smooth" so rapid repeats don't
// feel laggy/queued (see _scrollThumbIntoView).
const SECTIONS_NAV_RAPID_MS = 200;

// Single source of truth for the three Gene Expression metrics — label,
// axis label, color, and whether the line is dashed. Colors deliberately
// reuse the SAME hex values PointillViz's Gradient analysis uses for
// mean/% (gradient.js's "#6FE0BD"/"#FFB74D"), plus a violet from that same
// file's categorical palette ("#9b59b6") for median — so this chart
// visually relates to the Gradient feature rather than inventing an
// unrelated palette. `group` distinguishes the "expr" family (Mean/Median,
// share one upper scale) from "pct" (its own 0-100% scale) — see
// _renderExpressionChart's layout logic.
const SECTIONS_METRIC_INFO = {
  mean:    { label: "Mean expression",     axisLabel: "Mean expression",      color: "#6FE0BD", dash: false, group: "expr" },
  median:  { label: "Median expression",   axisLabel: "Median expression",    color: "#9b59b6", dash: true,  group: "expr" },
  pctExpr: { label: "% expressing",        axisLabel: "Cells expressing (%)", color: "#FFB74D", dash: false, group: "pct"  },
};
const SECTIONS_METRIC_ORDER = ["mean", "median", "pctExpr"];

const SECTIONS = {
  // { origin:[x,y,z], normal:[nx,ny,nz], u:[ux,uy,uz], v:[vx,vy,vz],
  //   azimuth, elevation, roll (degrees) } | null
  plane: null,

  // Generated series cache — everything a redraw/reselect needs, without
  // ever rescanning cells or recomputing projections. Null until Generate.
  // series.composition (added by _computeComposition) holds the linked
  // categorical analysis for the CURRENTLY ACTIVE descriptor:
  // { nTypes, counts (Uint32Array, nSections*nTypes, flat [s*nTypes+t]),
  // missingCount (Uint32Array per section), validTypedCount (Uint32Array
  // per section), descriptorKey (which descriptor these counts belong to —
  // a safety tag so a stale composition from a DIFFERENT field is never
  // mistakenly rendered/read; see _computeComposition). }.
  series: null,
  selectedIndex: 0,

  // Central analysis-mode state — read by the Analyze-by/Values buttons and
  // the chart/legend, never a second source of truth duplicated elsewhere.
  // descriptorKey indexes into _descriptorsByKey (see _rebuildDescriptors);
  // hoveredValue is an ENCODED CATEGORY VALUE that is only ever meaningful
  // relative to the descriptor active at the moment it was set — every
  // reader re-fetches the active descriptor fresh rather than caching it,
  // so a descriptor switch can never leave a stale hovered value pointing
  // at the wrong field's category.
  analysis: { descriptorKey: null, valueMode: "percentage", hoveredValue: null },

  // Every concrete categorical descriptor available for the CURRENT dataset
  // (Cell Types + every valid Niche resolution + every valid Cats field) —
  // discovered via tabs.js's shared getCategoricalDescriptors(), never a
  // second/parallel definition of what counts as a Niche/Cats field. Flat
  // list preserves the metadata's own ordering (Cell Types, then Niches in
  // extra_categorical order, then Cats in extra_categorical order).
  _availableDescriptors: [],
  _descriptorsByKey: new Map(),
  // Which descriptor key the MAIN VIEWER is actually currently painting as
  // a result of Sections' own tab-activation calls (_activateDescriptorTab)
  // — distinct from analysis.descriptorKey, which is what Analyze-by is SET
  // to. Lets _ensureDescriptorActive/_syncDescriptorFromExternalPaint avoid
  // redundant repaints when the two already agree, and avoids an infinite
  // activate<->sync loop (see both methods below).
  _paintedDescriptorKey: null,

  // ---- Analysis Type: which of the two independent analyses is showing --
  // "categorical" | "gene". Persists while the popup stays open; reset to
  // "categorical" only on dataset switch (_resetAnalysisTypeForDataset).
  // Switching this value NEVER resets `analysis`/`geneState` below — each
  // is its own independent configuration; state is never transferred or
  // destroyed between the two types.
  analysisType: "categorical",

  // Gene Expression analysis state — fully independent of `analysis` above
  // (never confused with categorical Counts/Percentages).
  // gene: the selected Raw gene name, or null (a gene is never chosen
  //   silently — stays null until the user picks one in Genes -> Raw, or
  //   until onGeneChanged observes them doing so).
  // visibleMetrics: a Set of "mean" | "median" | "pctExpr" — INDEPENDENT
  //   visibility toggles (not a mutually-exclusive mode), all three ON by
  //   default. This is the single source of truth for both button styling
  //   and chart rendering — there is no separate CSS-only active state.
  //   Toggling membership NEVER refetches the gene, rescans expression
  //   data, recomputes section membership, or invalidates the profile
  //   cache — it only changes presentation (see _toggleMetric).
  // hoveredSection: reserved for future hover-linked highlighting; not used
  //   to gate any coloring today (mirrors analysis.hoveredValue's shape for
  //   symmetry, but the expression chart only needs a tooltip, not a
  //   large-image dim-highlight).
  // _profileCache: Map<"<dataset>::<seriesRevision>::<gene>", profile> —
  //   bounded FIFO (mirrors VIOLIN._statsCache's convention) so switching
  //   back to a previously-viewed gene within the same generated series
  //   reuses cached statistics instead of recomputing them. Always holds
  //   ALL THREE metrics together per section — visibleMetrics only affects
  //   what gets DRAWN from this same cached data.
  geneState: { gene: null, visibleMetrics: new Set(SECTIONS_METRIC_ORDER), hoveredSection: null, _profileCache: new Map() },
  // Which gene the MAIN VIEWER is actually currently painting as a result
  // of Sections' own _ensureGeneActive/_activateGeneTab calls — mirrors
  // _paintedDescriptorKey's role exactly, and the two mutually invalidate
  // each other (see both _ensure*Active methods) so switching Analysis
  // Type always correctly detects "the viewer is painting the OTHER type
  // right now" instead of stale-matching and no-op'ing.
  _paintedGeneKey: null,
  // SECTIONS' OWN stale-request guard for gene-profile computation —
  // independent of the Genes tab's _geneReqToken (that one guards ITS OWN
  // paint/DOM update; this one guards OUR profile calc/chart render), same
  // monotonic-token idiom already used throughout this codebase.
  _geneReqToken: 0,
  // Bumped once per _generateSync() call (a NEW series object) — folds
  // "section count/thickness/orientation/direction/positions changed" into
  // ONE identity, since every one of those already funnels through
  // _generateSync before it could affect membership/statistics. Included
  // in every gene-profile cache key so a regenerate always invalidates
  // stale profiles without needing to enumerate each geometry parameter
  // separately.
  _seriesRevision: 0,

  _datasetName: null,
  _wired: false,
  _popupOpen: false,
  _generating: false,
  // Set by "Use current view" only. The plane then faces the camera, so every
  // section would be seen face-on and the slices would hide one another. The
  // next generate() consumes this and tips the camera so the sections show as
  // lines (see _orientEdgeOn). Any other change to the plane clears it.
  _edgeOnPending: false,
  _statusMessage: null,
  _thumbCanvases: [],
  _tabRefs: null,
  _compSlots: [], // chart hit-test rects, rebuilt every _renderCompChart() call
  _exprSlots: [], // expression-chart hit-test rects, rebuilt every _renderExpressionChart() call

  // ArrowLeft/ArrowRight navigation context — the single source of truth
  // for "would pressing an arrow key right now change sections", read by
  // _handleKeyboardNav and mirrored (never duplicated) into the nav-hint
  // text and the container's DOM focus state. Never gates on TABS.activeId
  // (deliberately unlike Genes' _geneNavActive) — the Section Series popup,
  // and therefore its keyboard navigation, is designed to keep working
  // while any OTHER paint tab is active.
  keyboardNavigationActive: false,
  _lastNavKeyTime: null,

  // ---- vector helpers -------------------------------------------------------
  _normalize(a) { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0]/l, a[1]/l, a[2]/l]; },
  _dot(a, b) { return a[0]*b[0] + a[1]*b[1] + a[2]*b[2]; },
  _cross(a, b) {
    return [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
  },
  // Orthonormal in-plane basis for `normal`, built from a reference "up"
  // vector via Gram-Schmidt. Falls back to a different reference whenever
  // it's nearly parallel to `normal` (looking straight along the reference)
  // so azimuth/elevation sliders near the poles never produce a sudden
  // flip — the one required safeguard, applied uniformly everywhere a
  // basis is built (slider-driven AND camera-driven), even though the
  // camera-driven path's own reference (camera "up") is orthogonal to the
  // normal by construction and essentially never needs the fallback.
  _buildBasis(normal, refUp) {
    const n = this._normalize(normal);
    let ref = refUp || [0, 0, 1];
    if (Math.abs(this._dot(n, ref)) > 0.999) ref = [1, 0, 0];
    const u = this._normalize(this._cross(ref, n));
    const v = this._normalize(this._cross(n, u));
    return { u, v };
  },
  // Rodrigues' rotation formula — rotates `vec` around unit `axis` by
  // `angleRad`. Used to apply Roll to the in-plane basis.
  _rotateAroundAxis(vec, axis, angleRad) {
    const c = Math.cos(angleRad), s = Math.sin(angleRad);
    const d = this._dot(axis, vec);
    const cr = this._cross(axis, vec);
    return [
      vec[0]*c + cr[0]*s + axis[0]*d*(1-c),
      vec[1]*c + cr[1]*s + axis[1]*d*(1-c),
      vec[2]*c + cr[2]*s + axis[2]*d*(1-c),
    ];
  },

  // ---- plane construction ----------------------------------------------------
  // Azimuth (rotation around Z, degrees), elevation (tilt from the XY
  // plane, degrees), and roll (rotation of u/v around the normal, degrees)
  // fully determine an orthonormal plane basis. This is the SAME
  // construction used for slider-driven changes and for deriving a
  // canonical (roll=0) reference basis when computing roll back out of an
  // arbitrary normal/u pair (see _rollFromBasis).
  _planeFromAngles(origin, azimuthDeg, elevationDeg, rollDeg) {
    const az = azimuthDeg * Math.PI / 180, el = elevationDeg * Math.PI / 180, roll = rollDeg * Math.PI / 180;
    const normal = [Math.cos(el)*Math.cos(az), Math.cos(el)*Math.sin(az), Math.sin(el)];
    let { u, v } = this._buildBasis(normal, [0, 0, 1]);
    if (Math.abs(roll) > 1e-9) {
      u = this._rotateAroundAxis(u, normal, roll);
      v = this._rotateAroundAxis(v, normal, roll);
    }
    return { origin: origin.slice(), normal, u, v, azimuth: azimuthDeg, elevation: elevationDeg, roll: rollDeg };
  },
  _anglesFromNormal(normal) {
    const azimuth = Math.atan2(normal[1], normal[0]) * 180 / Math.PI;
    const elevation = Math.asin(Math.max(-1, Math.min(1, normal[2]))) * 180 / Math.PI;
    return { azimuth, elevation };
  },
  // Roll of `u` relative to the CANONICAL (roll=0) basis for this normal —
  // lets the Roll slider show a sensible value after "Use current view" or
  // "Reverse direction" instead of always resetting to 0.
  _rollFromBasis(normal, u) {
    const canon = this._buildBasis(normal, [0, 0, 1]);
    const cosR = this._dot(canon.u, u);
    const sinR = this._dot(this._cross(normal, canon.u), u);
    return Math.atan2(sinR, cosR) * 180 / Math.PI;
  },

  // Camera-facing plane: normal = the world-space direction the camera is
  // currently looking, up = the camera's own world-space "up" — both
  // extracted by un-rotating the fixed view-space vectors [0,0,-1]/[0,1,0]
  // through the viewport's (rotation-only, re-normalized) view matrix. This
  // mirrors the orientation-gizmo's rotate() helper (viewer.js), which
  // transforms WORLD vectors into VIEW space via the same matrix; here we
  // need the inverse direction (VIEW -> WORLD), which for an orthonormal
  // matrix is just its transpose — hence the swapped index grouping below.
  _planeFromCameraView(origin, vp) {
    const m = vp.viewMatrixUncentered || vp.viewMatrix;
    if (!m) return null;
    const unrotate = (vx, vy, vz) => {
      const wx = m[0]*vx + m[1]*vy + m[2]*vz;
      const wy = m[4]*vx + m[5]*vy + m[6]*vz;
      const wz = m[8]*vx + m[9]*vy + m[10]*vz;
      const len = Math.hypot(wx, wy, wz) || 1;
      return [wx/len, wy/len, wz/len];
    };
    const forward = unrotate(0, 0, -1); // camera looks down -Z in view space
    const up = unrotate(0, 1, 0);
    const { u, v } = this._buildBasis(forward, up);
    const angles = this._anglesFromNormal(forward);
    const roll = this._rollFromBasis(forward, u);
    return { origin: origin.slice(), normal: forward, u, v, azimuth: angles.azimuth, elevation: angles.elevation, roll };
  },

  // Default plane on first opening Sections for a dataset: through the
  // bounding-box center, camera-facing if a viewport is already available,
  // otherwise a stable XY plane with a +Z Section Direction.
  _defaultPlane() {
    const r = VIEWER._dataRange();
    const origin = [(r.x[0]+r.x[1])/2, (r.y[0]+r.y[1])/2, (r.z[0]+r.z[1])/2];
    let plane = null;
    try {
      const vp = VIEWER.deck && VIEWER.deck.getViewports && VIEWER.deck.getViewports()[0];
      if (vp) plane = this._planeFromCameraView(origin, vp);
    } catch (_) { plane = null; }
    if (!plane) plane = this._planeFromAngles(origin, 0, 90, 0); // elevation 90 -> normal [0,0,1]
    return plane;
  },

  // ---- plane mutators (all funnel through _afterPlaneChanged) ---------------
  useCurrentView() {
    if (!VIEWER.view3D || !this.plane) return;
    let vp = null;
    try { vp = VIEWER.deck && VIEWER.deck.getViewports && VIEWER.deck.getViewports()[0]; } catch (_) { vp = null; }
    if (!vp) return;
    // "place the plane through the current data center or current target
    // point" — prefer the live camera target (what the user is actually
    // looking at right now); fall back to the plane's existing origin.
    const target = VIEWER.viewState && VIEWER.viewState.target;
    const o = Array.isArray(target) && target.length >= 3 ? [target[0], target[1], target[2]] : this.plane.origin;
    const p = this._planeFromCameraView(o, vp);
    if (!p) return;
    this.plane = p;
    this._afterPlaneChanged();
    this._edgeOnPending = true;      // after _afterPlaneChanged, which clears it
  },

  setAngles(azimuthDeg, elevationDeg, rollDeg) {
    if (!this.plane) return;
    this.plane = this._planeFromAngles(this.plane.origin, azimuthDeg, elevationDeg, rollDeg);
    this._afterPlaneChanged();
  },

  // Inverts the Section Direction. Only `normal` is negated — u/v are left
  // completely untouched. This alone reverses section ORDER (every
  // d_i = dot(p-o, n) flips sign, so the former dMax/last-section position
  // becomes -dMin/first) WITHOUT mirroring any individual section's 2D
  // appearance, since sectionX/sectionY depend only on u/v, never on the
  // sign of n. Re-derives azimuth/elevation/roll purely for the sliders'
  // display; if a series already exists, regenerates it through the exact
  // same generate() pathway rather than reordering cached arrays by hand.
  reverseDirection() {
    if (!this.plane) return;
    this.plane.normal = [-this.plane.normal[0], -this.plane.normal[1], -this.plane.normal[2]];
    const angles = this._anglesFromNormal(this.plane.normal);
    this.plane.azimuth = angles.azimuth;
    this.plane.elevation = angles.elevation;
    this.plane.roll = this._rollFromBasis(this.plane.normal, this.plane.u);
    this._afterPlaneChanged();
    if (this.series) this.generate(this.series.nSections, this.series.thickness);
  },

  resetPlane() {
    if (!VIEWER.view3D) return;
    this.plane = this._defaultPlane();
    this._afterPlaneChanged();
  },

  _afterPlaneChanged() {
    this._edgeOnPending = false;
    this._updateStatusUI();
    this._renderPlaneOverlay();
  },

  // ---- dataset-relative default thickness -----------------------------------
  // A cheap estimate from the FULL dataset bounding box (not the alpha-
  // filtered candidate scan generate() does), so the Section-thickness
  // input can show a sensible starting value the instant the tab opens or
  // Number-of-sections changes, without paying generate()'s full cost.
  _estimateDefaultThickness(nSections) {
    if (!this.plane || !VIEWER.fields) return 1;
    const r = VIEWER._dataRange();
    const { origin: o, normal: n } = this.plane;
    let lo = Infinity, hi = -Infinity;
    for (const xb of [r.x[0], r.x[1]]) for (const yb of [r.y[0], r.y[1]]) for (const zb of [r.z[0], r.z[1]]) {
      const d = (xb-o[0])*n[0] + (yb-o[1])*n[1] + (zb-o[2])*n[2];
      if (d < lo) lo = d; if (d > hi) hi = d;
    }
    const extent = (hi - lo) || 1;
    return Math.max(extent / Math.max(nSections, 1), extent * 0.001);
  },

  _unitSuffix() {
    const u = VIEWER.meta && VIEWER.meta.spatial && VIEWER.meta.spatial.units;
    return u ? ` ${u}` : "";
  },
  _fmtPos(v) { return (v >= 0 ? "+" : "") + v.toFixed(1) + this._unitSuffix(); },
  _fmtLen(v) { return v.toFixed(1) + this._unitSuffix(); },

  // ---- generation -------------------------------------------------------------
  // "Generate sections" — validates inputs, determines the occupied
  // directional range, computes every section's membership + projected 2D
  // positions in one shared pass (never an nCells×nSections scan), caches
  // everything, opens the popup, and renders all thumbnails + the
  // most-populated section's large view together. No further user action
  // (Next/Previous/manual capture) is required.
  generate(nSections, thickness) {
    if (this._generating) return;
    if (!VIEWER.view3D || !this.plane || !VIEWER.fields) return;
    nSections = Math.max(2, Math.min(100, Math.round(nSections) || 10));
    thickness = Number.isFinite(thickness) && thickness > 0 ? thickness : this._estimateDefaultThickness(nSections);
    // Taken now: generation itself moves the plane to a section, which would
    // clear the flag before the result is on screen.
    const orientEdgeOn = this._edgeOnPending;
    this._edgeOnPending = false;
    this._generating = true;
    this._setGeneratingUI(true);
    // One tick so the disabled/"Generating…" button state actually paints
    // before the (synchronous) work below runs.
    setTimeout(() => {
      try {
        this._generateSync(nSections, thickness);
        // After the synchronous work, so the camera animation is not frozen by it.
        if (orientEdgeOn && this.series) this._orientEdgeOn();
      }
      finally { this._generating = false; this._setGeneratingUI(false); }
    }, 0);
  },

  // Tips the camera so the sections are seen edge-on, as parallel lines.
  //
  // The orbit camera has no roll, so the rotation is the one that keeps the
  // viewer's bearing: 90 degrees about the camera's own sideways axis. The old
  // "up" becomes the new line of sight and the section direction ends up
  // vertical on screen, which makes every section a horizontal line and the
  // series a stack. Closed form for the orbit camera: its line of sight is
  // g = normalize(z - nz*n), the part of world-up perpendicular to the normal
  // n, looked along from the side the camera is already on (above or below).
  // If n is (nearly) vertical there is no such g; any horizontal look is
  // edge-on then, so the camera levels out and keeps its heading.
  // Animated through PVMotion.cameraTo (a spring) and shortest way round.
  _orientEdgeOn() {
    const plane = this.plane, vs = VIEWER.viewState;
    if (!plane || !vs || !VIEWER.view3D) return;
    const n = plane.normal, DEG = 180 / Math.PI;
    const curX = vs.rotationX || 0, curO = vs.rotationOrbit || 0;
    const gx = -n[2] * n[0], gy = -n[2] * n[1], gz = 1 - n[2] * n[2];
    const len = Math.hypot(gx, gy, gz);
    let rotX, rotO;
    if (len < 1e-3) {
      rotX = 0; rotO = curO;
    } else {
      const side = curX >= 0 ? -1 : 1;        // above the object looks down, below looks up
      const fx = side * gx / len, fy = side * gy / len, fz = side * gz / len;
      rotX = Math.asin(Math.max(-1, Math.min(1, -fz))) * DEG;
      rotO = Math.atan2(fx, fy) * DEG;
    }
    rotO = curO + ((((rotO - curO) % 360) + 540) % 360 - 180);
    if (typeof PVMotion !== "undefined" && PVMotion.cameraTo) {
      PVMotion.cameraTo({ rotationX: rotX, rotationOrbit: rotO });
    } else if (VIEWER.deck) {
      VIEWER.viewState = Object.assign({}, VIEWER.viewState, { rotationX: rotX, rotationOrbit: rotO });
      VIEWER.deck.setProps({ initialViewState: VIEWER.viewState });
      VIEWER._notifyOverlaysViewChanged && VIEWER._notifyOverlaysViewChanged();
    }
  },

  _generateSync(nSections, thickness) {
    const { origin: o, normal: n, u, v } = this.plane;
    const fx = VIEWER.fields.x, fy = VIEWER.fields.y, fz = VIEWER.fields.z;
    const colors = VIEWER._lastColors;
    const nCells = VIEWER.meta.n_cells;
    if (!fx || !fy || !colors) { this.series = null; this._statusMessage = "No spatial data available."; this._updateStatusUI(); return; }

    // Pass 1 (single O(n) scan): candidate = finite x/y/z AND alpha > 0 in
    // the SAME final buffer the main viewer just painted with — this one
    // check already inherits X/Y/Z-Slab visibility, section visibility +
    // categorical-focus dimming-to-zero, and any other hidden-cell state,
    // exactly like the 3D Box's isCellInsideSlabs() composition. A cell
    // dimmed-but-nonzero (e.g. "other cells" focus opacity > 0) DOES count
    // as a candidate — only alpha === 0 is treated as omitted.
    const candIdx = [], candD = [], candPX = [], candPY = [];
    let dMin = Infinity, dMax = -Infinity;
    let boundMinX = Infinity, boundMaxX = -Infinity, boundMinY = Infinity, boundMaxY = -Infinity;
    for (let i = 0; i < nCells; i++) {
      if (colors[i*4+3] === 0) continue;
      const x = fx[i], y = fy[i], z = fz ? fz[i] : 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      const dx = x-o[0], dy = y-o[1], dz = z-o[2];
      const d = dx*n[0] + dy*n[1] + dz*n[2];
      const px = dx*u[0] + dy*u[1] + dz*u[2];
      const py = dx*v[0] + dy*v[1] + dz*v[2];
      candIdx.push(i); candD.push(d); candPX.push(px); candPY.push(py);
      if (d < dMin) dMin = d; if (d > dMax) dMax = d;
      if (px < boundMinX) boundMinX = px; if (px > boundMaxX) boundMaxX = px;
      if (py < boundMinY) boundMinY = py; if (py > boundMaxY) boundMaxY = py;
    }
    const nCandidates = candIdx.length;
    if (nCandidates === 0) {
      this.series = null;
      this._statusMessage = "No visible cells to section.";
      this._updateStatusUI();
      return;
    }

    // Sort candidates by directional distance once — turns "which cells
    // fall in [lo,hi]" into an O(log nCandidates) binary-search range query
    // per section instead of an O(nCandidates × nSections) scan; ranges
    // naturally cover overlapping sections too (thickness > spacing), since
    // an overlap is still just a contiguous span in the sorted array.
    const order = Array.from({ length: nCandidates }, (_, k) => k).sort((a, b) => candD[a] - candD[b]);
    const sortedD = new Float64Array(nCandidates);
    const sortedIdx = new Uint32Array(nCandidates);
    const sortedPX = new Float32Array(nCandidates);
    const sortedPY = new Float32Array(nCandidates);
    for (let k = 0; k < nCandidates; k++) {
      const o2 = order[k];
      sortedD[k] = candD[o2]; sortedIdx[k] = candIdx[o2]; sortedPX[k] = candPX[o2]; sortedPY[k] = candPY[o2];
    }

    const depthRange = dMax - dMin;
    const zeroDepth = !(depthRange > 1e-9);
    const spacing = (!zeroDepth && nSections > 1) ? depthRange / (nSections - 1) : 0;
    const effThickness = Math.max(thickness, 1e-9);

    const lowerBound = (arr, val) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo+hi)>>1; if (arr[m] < val) lo = m+1; else hi = m; } return lo; };
    const upperBound = (arr, val) => { let lo = 0, hi = arr.length; while (lo < hi) { const m = (lo+hi)>>1; if (arr[m] <= val) lo = m+1; else hi = m; } return lo; };

    const sections = [];
    let mostPopulated = 0;
    for (let j = 0; j < nSections; j++) {
      const center = zeroDepth ? dMin : dMin + j*spacing;
      const lo = center - effThickness/2, hi = center + effThickness/2;
      const startK = lowerBound(sortedD, lo), endK = upperBound(sortedD, hi);
      const indices = sortedIdx.subarray(startK, endK);
      const px = sortedPX.subarray(startK, endK);
      const py = sortedPY.subarray(startK, endK);
      sections.push({ index: j, center, count: indices.length, indices, px, py });
      if (indices.length > sections[mostPopulated].count) mostPopulated = j;
    }

    // A NEW series identity — bumped here (not merely "series exists") so
    // every geometry-affecting change (count, thickness, orientation,
    // direction, positions) that necessarily re-runs this function is
    // captured in ONE revision number, used by the gene-profile cache key
    // to invalidate stale per-section statistics without enumerating each
    // parameter separately.
    this._seriesRevision++;
    this.series = {
      nSections, thickness: effThickness, spacing, dMin, dMax, zeroDepth,
      bounds: { minX: boundMinX, maxX: boundMaxX, minY: boundMinY, maxY: boundMaxY },
      sections, mostPopulatedIndex: mostPopulated, candidateCount: nCandidates,
      // Orientation AT generation time — selecting a later thumbnail moves
      // the viewer's Section Plane along THIS fixed normal, independent of
      // whatever the sliders do afterward.
      planeAtGeneration: { origin: o.slice(), normal: n.slice(), u: u.slice(), v: v.slice() },
    };
    this.selectedIndex = mostPopulated;
    this._statusMessage = zeroDepth
      ? "Occupied range has zero depth along this direction — every section shows the same plane."
      : null;
    // Bring the main viewer's actual paint into sync with the currently
    // active Analysis Type (categorical descriptor OR gene) BEFORE
    // computing/rendering its analysis — a freshly generated series must
    // never show an analysis for something nothing on screen is actually
    // colored by yet. No-ops if the viewer is already painting the right
    // thing (e.g. a regenerate with unchanged Analyze-by/gene selection).
    this._ensureAnalysisActive();
    this._recomputeActiveAnalysis();
    this._openPopup();
    this._buildThumbGrid();
    this._movePlaneToSelected();
    this._updateStatusUI();
    this._renderActiveAnalysisChart();
    if (this._tabRefs && this._tabRefs.openSeriesBtn) this._tabRefs.openSeriesBtn.style.display = "";
    // A newly-generated series activates ArrowLeft/ArrowRight navigation
    // immediately — the user must not need to click a thumbnail first.
    this._activateKeyboardNav();
  },

  // Generalized categorical composition — reuses the per-section `indices`
  // membership arrays already built above (no rescan of all cells, no
  // nCells×nSections×nLevels structure — only one Uint32Array sized
  // nSections×nLevels). Reads EXCLUSIVELY from the currently active
  // descriptor's own field/levels/missingValue (never a hardcoded
  // cell_type_idx/255) — so it works identically for Cell Types, any Niche
  // resolution, or any Cats field. Called on new-series generation and
  // whenever the active Analyze-by descriptor changes (selection or
  // external sync) — never on value-mode/selection/resize changes, since
  // counts are indexed by the field's encoded value, which never changes
  // independent of the underlying data.
  _computeComposition() {
    if (!this.series) return;
    const d = this._activeDescriptor();
    const arr = d && VIEWER.fields ? VIEWER.fields[d.field] : null;
    const levels = d && d.levels;
    if (!d || !arr || !levels || !levels.length) { this.series.composition = null; return; }
    const nTypes = levels.length;
    const nSections = this.series.nSections;
    const counts = new Uint32Array(nSections * nTypes);
    const missingCount = new Uint32Array(nSections);
    const validTypedCount = new Uint32Array(nSections);
    const missingValue = d.missingValue;
    for (let s = 0; s < nSections; s++) {
      const idx = this.series.sections[s].indices;
      let missing = 0, valid = 0;
      for (let k = 0; k < idx.length; k++) {
        const t = arr[idx[k]];
        if (t === missingValue || t >= nTypes) { missing++; continue; }
        counts[s*nTypes + t]++;
        valid++;
      }
      missingCount[s] = missing;
      validTypedCount[s] = valid;
    }
    // descriptorKey tags WHICH field these counts belong to — a safety net
    // so a stale composition from a previously-active descriptor can never
    // be mistakenly read/rendered as if it were the current one.
    this.series.composition = { nTypes, counts, missingCount, validTypedCount, descriptorKey: d.key };
  },

  // ---- rendering: one shared draw routine, identical bounds/scale/aspect
  // for every section (thumbnails AND the large view) ------------------------
  // opts.hoveredValue (large-view only — see _renderSelected): when set, an
  // ENCODED CATEGORY VALUE in the currently active descriptor's OWN field —
  // a cell's ALPHA is locally multiplied by SECTIONS_HOVER_DIM_ALPHA if that
  // field's value doesn't match; matching cells keep their exact current
  // RGB+alpha. This only ever reads VIEWER._lastColors into a local `a`
  // variable — the shared buffer itself is never written to.
  _drawSectionCanvas(canvas, section, opts) {
    const b = this.series.bounds;
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext("2d");
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--canvas-bg") || "#0a0c10";
    ctx.fillRect(0, 0, w, h);
    const spanX = (b.maxX - b.minX) || 1, spanY = (b.maxY - b.minY) || 1;
    const pad = 0.92; // 8% total padding
    const scale = Math.min(w*pad/spanX, h*pad/spanY);
    const offX = (w - spanX*scale) / 2, offY = (h - spanY*scale) / 2;
    const colors = VIEWER._lastColors;
    const r = opts.pointRadius || 1.2;
    const idx = section.indices, px = section.px, py = section.py;
    const hoveredValue = opts.hoveredValue;
    const hoverDescriptor = hoveredValue != null ? this._activeDescriptor() : null;
    const hoverArr = hoverDescriptor ? VIEWER.fields && VIEWER.fields[hoverDescriptor.field] : null;
    for (let k = 0; k < idx.length; k++) {
      const i = idx[k];
      let a = colors[i*4+3];
      if (a === 0) continue; // defensive; candidates are already alpha>0-filtered
      if (hoverArr && hoverArr[i] !== hoveredValue) a = a * SECTIONS_HOVER_DIM_ALPHA;
      const cx = offX + (px[k]-b.minX)*scale;
      const cy = h - (offY + (py[k]-b.minY)*scale); // flip Y so +v reads as "up"
      ctx.fillStyle = `rgba(${colors[i*4]},${colors[i*4+1]},${colors[i*4+2]},${(a/255).toFixed(3)})`;
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI*2); ctx.fill();
    }
  },

  // Builds the thumbnail grid DOM once per generation (or reset selection).
  // Colors-only refreshes (paint-mode changes) go through
  // _redrawAllCanvases() instead, which never touches this DOM.
  _buildThumbGrid() {
    if (!this.series) return;
    const grid = document.getElementById("sections-thumb-grid");
    if (!grid) return;
    grid.innerHTML = "";
    this._thumbCanvases = [];
    for (const section of this.series.sections) {
      const wrap = document.createElement("div");
      wrap.className = "sections-thumb" + (section.index === this.selectedIndex ? " active" : "");
      wrap.dataset.index = String(section.index);
      const canvas = document.createElement("canvas");
      canvas.width = 160; canvas.height = 160; // fixed internal resolution; CSS scales the display size
      wrap.appendChild(canvas);
      const label = document.createElement("span");
      label.className = "sections-thumb-label";
      label.textContent = String(section.index + 1);
      wrap.appendChild(label);
      wrap.title = `Section ${section.index+1} — ${this._fmtPos(section.center)} — ${fmtNum(section.count)} cells — thickness ${this._fmtLen(this.series.thickness)}`;
      wrap.addEventListener("click", () => this.selectSection(section.index));
      grid.appendChild(wrap);
      this._thumbCanvases[section.index] = canvas;
      this._drawSectionCanvas(canvas, section, { pointRadius: 1.1 });
    }
    const totalEl = document.getElementById("sections-total-num");
    if (totalEl) totalEl.textContent = String(this.series.nSections);
    const badge = document.getElementById("sections-count-badge");
    if (badge) badge.textContent = `${this.series.nSections} sections`;
    this._renderSelected();
  },

  // Colors-only redraw path (VIEWER.onColorsChanged) — reuses the exact
  // same cached indices/projected positions/common bounds; never rescans
  // cells, never rebuilds the grid DOM, never touches the selection.
  _redrawAllCanvases() {
    if (!this.series) return;
    for (const section of this.series.sections) {
      const canvas = this._thumbCanvases[section.index];
      if (canvas) this._drawSectionCanvas(canvas, section, { pointRadius: 1.1 });
    }
    this._renderSelected();
  },

  _renderSelected() {
    if (!this.series) return;
    const section = this.series.sections[this.selectedIndex];
    const canvas = document.getElementById("sections-large-canvas");
    if (canvas) {
      const rect = canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round((rect.width || 300) * dpr));
      canvas.height = Math.max(1, Math.round((rect.height || 200) * dpr));
      // The hover-dim highlight is a Categorical-composition-only concept
      // (hovering a legend/chart segment) — never applied while Gene
      // Expression is active, even if a stale hoveredValue lingers from a
      // previous Categorical session, so switching Analysis Type can never
      // leave an incorrect dim-highlight on the large image.
      const hoveredValue = this.analysisType === "categorical" ? this.analysis.hoveredValue : null;
      this._drawSectionCanvas(canvas, section, { pointRadius: 1.8 * dpr, hoveredValue });
    }
    const selEl = document.getElementById("sections-sel-num");
    if (selEl) selEl.textContent = String(section.index + 1);
    const meta = document.getElementById("sections-selected-meta");
    if (meta) {
      meta.innerHTML = [
        `<span>Position: ${this._fmtPos(section.center)}</span>`,
        `<span>Cells: ${fmtNum(section.count)}</span>`,
        `<span>Thickness: ${this._fmtLen(this.series.thickness)}</span>`,
        `<span>Spacing: ${this._fmtLen(this.series.spacing)}</span>`,
      ].join("");
    }
    const grid = document.getElementById("sections-thumb-grid");
    if (grid) {
      grid.querySelectorAll(".sections-thumb").forEach(el => {
        el.classList.toggle("active", Number(el.dataset.index) === this.selectedIndex);
      });
    }
  },

  // THE central section-selection pathway — thumbnail clicks, composition-
  // chart-bar clicks, expression-chart-point clicks/keyboard activation,
  // and any future entry point all call this SAME method, never duplicating
  // the sync logic. Selecting a new section clears any stale categorical
  // hover-dimming from a previous section before redrawing, then updates
  // the large view, metadata, thumbnail outline, the ACTIVE analysis
  // chart's selected-point/bar highlight, and the viewer's Section Plane
  // position together.
  selectSection(j) {
    if (!this.series || j < 0 || j >= this.series.sections.length) return;
    this.selectedIndex = j;
    this.analysis.hoveredValue = null;
    this._renderSelected();
    this._movePlaneToSelected();
    this._renderActiveAnalysisChart();
  },

  // Moves the ORIGIN of the current plane along the generation-time normal
  // to the selected section's center — orientation (normal/u/v) is left
  // exactly as it was at generation time, independent of anything the
  // sliders may have changed since.
  _movePlaneToSelected() {
    if (!this.series || !this.plane) return;
    const section = this.series.sections[this.selectedIndex];
    const p = this.series.planeAtGeneration;
    this.plane.origin = [
      p.origin[0] + p.normal[0]*section.center,
      p.origin[1] + p.normal[1]*section.center,
      p.origin[2] + p.normal[2]*section.center,
    ];
    this._renderPlaneOverlay();
  },

  // ---- Categorical composition chart (stacked bars, one per section) -------
  _fmtCount(n) {
    if (n >= 1000) return (n/1000).toFixed(n >= 10000 ? 0 : 1) + "k";
    return String(n);
  },

  // Builds the legend DOM once (per generation, descriptor switch, or
  // whenever labels/colors may have changed via _onColorsChanged) — hover-
  // state toggling afterward uses _updateCompLegendHover() instead of
  // rebuilding, so it never re-attaches listeners on every pointer move.
  // Reads levels/colors from the ACTIVE descriptor, never a hardcoded
  // cell_types/cell_type_colors — the SAME descriptor _computeComposition
  // just used, guaranteed by composition.descriptorKey matching.
  _buildCompLegend() {
    const el = document.getElementById("sections-comp-legend");
    if (!el) return;
    el.innerHTML = "";
    const d = this._activeDescriptor();
    if (!this.series || !this.series.composition || !d || this.series.composition.descriptorKey !== d.key) return;
    const { nTypes } = this.series.composition;
    for (let t = 0; t < nTypes; t++) {
      const label = d.levels[t];
      const color = (d.colors && d.colors[label]) || "#888";
      const item = document.createElement("span");
      item.className = "sections-comp-legend-item";
      item.dataset.type = String(t);
      item.innerHTML = `<span class="swatch" style="background:${color}"></span>${label}`;
      // Hovering a legend item applies the same transient large-image
      // highlight as a chart-segment hover, for the CURRENTLY selected
      // section.
      item.addEventListener("mouseenter", () => {
        this.analysis.hoveredValue = t;
        this._renderSelected();
        this._updateCompLegendHover();
      });
      item.addEventListener("mouseleave", () => {
        this.analysis.hoveredValue = null;
        this._renderSelected();
        this._updateCompLegendHover();
      });
      el.appendChild(item);
    }
    this._updateCompLegendHover();
  },

  // ---- "+" (EXPORT_ADD.plot) for the two charts -----------------------------
  // Composition: a table section × level (count and share), the stacked bars
  // as the picture. Expression: a table section × metric for the gene. The
  // plane, the number of sections, the analysis and its choices are what Open
  // puts back — on the series that is generated then.
  _chartPicture(axisId, chartId) {
    const axis = document.getElementById(axisId), chart = document.getElementById(chartId);
    if (!chart) return null;
    if (!axis || !axis.width) return chart;
    const out = document.createElement("canvas");
    out.width = axis.width + chart.width; out.height = Math.max(axis.height, chart.height);
    const g = out.getContext("2d");
    g.fillStyle = getComputedStyle(document.body).getPropertyValue("--bg-card").trim() || "#111827";
    g.fillRect(0, 0, out.width, out.height);
    g.drawImage(axis, 0, 0); g.drawImage(chart, axis.width, 0);
    return out;
  },
  _seriesState() {
    const s = this.series;
    return {
      plane: s && s.planeAtGeneration ? JSON.parse(JSON.stringify(s.planeAtGeneration)) : null,
      angles: this.plane ? { az: this.plane.azimuth, el: this.plane.elevation, roll: this.plane.roll } : null,
      nSections: s ? s.nSections : null, thickness: s ? s.thickness : null,
      selectedIndex: this.selectedIndex,
      analysisType: this.analysisType, descriptorKey: this.analysis.descriptorKey, valueMode: this.analysis.valueMode,
      gene: this.geneState.gene, metrics: Array.from(this.geneState.visibleMetrics),
    };
  },
  async _restoreState(st) {
    if (!st) throw new Error("this chart kept no settings");
    if (!this.series) throw new Error("generate a section series first (Sections tab)");
    this.openSeriesPopup();
    if (Number.isInteger(st.selectedIndex) && st.selectedIndex >= 0 && st.selectedIndex < this.series.nSections) this.selectSection(st.selectedIndex);
    if (st.analysisType === "gene") {
      this._setAnalysisType("gene");
      if (st.gene) {
        this.geneState.gene = st.gene;
        this.geneState.hoveredSection = null;
        this._renderGeneControls();
        await this._computeAndRenderGeneProfile();
      }
      if (Array.isArray(st.metrics) && st.metrics.length) {
        const set = this.geneState.visibleMetrics;
        set.clear(); for (const m of st.metrics) if (SECTIONS_METRIC_ORDER.includes(m)) set.add(m);
        if (!set.size) set.add("mean");
        this._renderSummaryModeButtons();
        this._renderExpressionChart();
      }
    } else {
      this._setAnalysisType("categorical");
      if (st.descriptorKey && this._descriptorsByKey.has(st.descriptorKey)) this._selectAnalyzeBy(st.descriptorKey);
      if (st.valueMode === "percentage" || st.valueMode === "count") {
        this.analysis.valueMode = st.valueMode;
        for (const [cls, mode] of [[".sections-value-percentage", "percentage"], [".sections-value-count", "count"]]) {
          const b = document.querySelector(cls);
          if (b) { b.classList.toggle("active", mode === st.valueMode); b.setAttribute("aria-pressed", String(mode === st.valueMode)); }
        }
      }
      this._renderActiveAnalysisChart();
    }
  },
  _mountAdd(which) {
    if (typeof EXPORT_ADD === "undefined") return;
    const popup = document.getElementById("sections-popup");
    if (!popup) return;
    const planeKey = () => { const p = this.series && this.series.planeAtGeneration; return p ? JSON.stringify(p.normal || p) : ""; };
    // The headings are rewritten with textContent on every render, which takes
    // the slot with them: put it back before the button is placed.
    const ensureSlot = (hid, sid) => {
      let el = document.getElementById(sid);
      if (el) return el;
      const h = document.getElementById(hid);
      if (!h) return null;
      el = document.createElement("span"); el.id = sid; el.className = "pv-head-actions"; el.setAttribute("data-pv-plot-actions", "");
      h.appendChild(el);
      return el;
    };
    if (which === "comp") {
      if (!ensureSlot("sections-comp-heading", "sections-comp-actions")) return;
      EXPORT_ADD.plot(popup, {
        id: "sections.composition", tab: "sections", label: "this composition chart", slot: "#sections-comp-actions",
        key: () => { const d = this._activeDescriptor(); const c = this.series && this.series.composition;
          return (this.series && c && d) ? `sec.comp:${VIEWER.meta.name}:${planeKey()}:${this.series.nSections}:${d.key}:${this.analysis.valueMode}` : null; },
        title: () => { const d = this._activeDescriptor(); return `Composition across ${this.series ? this.series.nSections : 0} sections${d ? ` · ${d.label || d.field}` : ""}`; },
        data: () => {
          const d = this._activeDescriptor(), c = this.series.composition, levels = d.levels, nT = c.nTypes, rows = [];
          for (let s = 0; s < this.series.nSections; s++) {
            const total = c.validTypedCount ? c.validTypedCount[s] : null;
            for (let t = 0; t < nT; t++) { const n = c.counts[s * nT + t]; if (!n) continue; rows.push([`S${s + 1}`, this.series.sections[s].center, levels[t], n, total ? n / total : null]); }
          }
          return { tables: [{ name: "sections_composition", columns: ["section", "center", d.field || "level", "cells", "share"], rows }] };
        },
        picture: () => this._chartPicture("sections-comp-axis-canvas", "sections-comp-chart"),
        params: () => { const d = this._activeDescriptor(); return { sections: this.series.nSections, thickness: this.series.thickness, analyze_by: d ? (d.label || d.field) : null, values: this.analysis.valueMode }; },
        state: () => this._seriesState(),
        restore: (st) => this._restoreState(st),
        leave: () => { if (typeof this.closePopup === "function") this.closePopup(); },
      });
    } else {
      if (!ensureSlot("sections-expr-heading", "sections-expr-actions")) return;
      EXPORT_ADD.plot(popup, {
        id: "sections.expression", tab: "sections", label: "this expression chart", slot: "#sections-expr-actions",
        key: () => { const g = this.geneState.gene; return (this.series && g && this._getCachedGeneProfile(g))
          ? `sec.expr:${VIEWER.meta.name}:${planeKey()}:${this.series.nSections}:${g}:${Array.from(this.geneState.visibleMetrics).join("+")}` : null; },
        title: () => `${this.geneState.gene} across ${this.series ? this.series.nSections : 0} sections`,
        data: () => {
          const p = this._getCachedGeneProfile(this.geneState.gene), rows = [];
          (p.perSection || []).forEach((m, s) => rows.push([`S${s + 1}`, this.series.sections[s].center, m ? m.validCount : null, m ? m.nnz : null, m ? m.mean : null, m ? m.median : null, m ? m.pctExpr : null]));
          return { tables: [{ name: `sections_expression_${this.geneState.gene}`, columns: ["section", "center", "cells", "expressing", "mean", "median", "pct_expressing"], rows }] };
        },
        picture: () => this._chartPicture("sections-expr-axis-canvas", "sections-expr-chart"),
        params: () => ({ gene: this.geneState.gene, sections: this.series.nSections, thickness: this.series.thickness, metrics: Array.from(this.geneState.visibleMetrics).join(", ") }),
        state: () => this._seriesState(),
        restore: (st) => this._restoreState(st),
        leave: () => { if (typeof this.closePopup === "function") this.closePopup(); },
      });
    }
  },
  _updateCompLegendHover() {
    const el = document.getElementById("sections-comp-legend");
    if (!el) return;
    el.querySelectorAll(".sections-comp-legend-item").forEach(item => {
      item.classList.toggle("hovered", Number(item.dataset.type) === this.analysis.hoveredValue);
    });
  },

  // Redraws the stacked-bar composition chart from series.composition —
  // never rescans cells, never recomputes counts. Called after generation,
  // value-mode switch, selection change (for the highlight), colors-changed
  // (labels/colors may have changed), and popup resize.
  _renderCompChart() {
    const notice = document.getElementById("sections-comp-notice");
    const statusEl = document.getElementById("sections-comp-status");
    const axisCanvas = document.getElementById("sections-comp-axis-canvas");
    const chartCanvas = document.getElementById("sections-comp-chart");
    const scrollWrap = document.getElementById("sections-comp-scroll");
    if (!chartCanvas || !axisCanvas || !scrollWrap) return;
    this._compSlots = [];

    const clearBoth = () => {
      chartCanvas.getContext("2d").clearRect(0, 0, chartCanvas.width, chartCanvas.height);
      axisCanvas.getContext("2d").clearRect(0, 0, axisCanvas.width, axisCanvas.height);
    };

    const headingEl = document.getElementById("sections-comp-heading");
    if (!this.series) {
      clearBoth();
      if (statusEl) statusEl.textContent = "";
      if (notice) notice.style.display = "none";
      if (headingEl) headingEl.textContent = "Composition";
      this._buildCompLegend();
      return;
    }
    const d = this._activeDescriptor();
    const hasComposition = !!(d && this.series.composition && this.series.composition.descriptorKey === d.key);
    if (headingEl) headingEl.textContent = d ? `${d.fieldLabel} composition` : "Composition";
    if (!hasComposition) {
      clearBoth();
      if (statusEl) {
        statusEl.textContent = d
          ? `${d.fieldLabel} composition is unavailable because this dataset has no valid annotation for this field.`
          : "No categorical annotation is available for this dataset.";
      }
      if (notice) notice.style.display = "none";
      this._buildCompLegend();
      return;
    }
    if (statusEl) statusEl.textContent = "";
    chartCanvas.setAttribute("aria-label", `${d.fieldLabel} composition per section, stacked bar chart`);
    const overlapping = this.series.thickness > this.series.spacing + 1e-9;
    if (notice) {
      notice.style.display = overlapping ? "" : "none";
      notice.textContent = overlapping ? "Sections overlap; cells may contribute to more than one section." : "";
    }

    const { nTypes, counts, validTypedCount } = this.series.composition;
    const nSections = this.series.nSections;
    const dpr = window.devicePixelRatio || 1;
    const MIN_BAR_W = 18, GAP = 6;
    const cssH = scrollWrap.clientHeight || 170;
    const cssW = Math.max(scrollWrap.clientWidth || 300, nSections * (MIN_BAR_W + GAP) + GAP);

    chartCanvas.style.width = cssW + "px"; chartCanvas.style.height = cssH + "px";
    chartCanvas.width = Math.max(1, Math.round(cssW*dpr));
    chartCanvas.height = Math.max(1, Math.round(cssH*dpr));
    const axisW = axisCanvas.clientWidth || 34;
    axisCanvas.width = Math.max(1, Math.round(axisW*dpr));
    axisCanvas.height = Math.max(1, Math.round(cssH*dpr));

    const ctx = chartCanvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const axCtx = axisCanvas.getContext("2d");
    axCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    axCtx.clearRect(0, 0, axisW, cssH);

    const marginTop = 4, marginBottom = 16;
    const plotH = Math.max(1, cssH - marginTop - marginBottom);
    const barW = Math.max(MIN_BAR_W, (cssW-GAP)/nSections - GAP);
    const valueMode = this.analysis.valueMode;
    let maxTotal = 1;
    if (valueMode === "count") for (let s = 0; s < nSections; s++) if (validTypedCount[s] > maxTotal) maxTotal = validTypedCount[s];

    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--accent").trim() || "#3d5afe";
    const textMuted = style.getPropertyValue("--text-muted").trim() || "#888";
    const monoFont = '"JetBrains Mono", monospace';

    // Y-axis ticks on the separate fixed axis canvas.
    axCtx.fillStyle = textMuted;
    axCtx.font = `9px ${monoFont}`;
    axCtx.textAlign = "right"; axCtx.textBaseline = "middle";
    if (valueMode === "percentage") {
      [[0, "0%"], [50, "50%"], [100, "100%"]].forEach(([pct, label]) => {
        axCtx.fillText(label, axisW-3, marginTop + plotH*(1 - pct/100));
      });
    } else {
      axCtx.fillText("0", axisW-3, marginTop + plotH);
      axCtx.fillText(this._fmtCount(maxTotal), axisW-3, marginTop);
    }

    for (let s = 0; s < nSections; s++) {
      const x = GAP + s*(barW+GAP);
      const isSelected = s === this.selectedIndex;
      if (isSelected) {
        ctx.save(); ctx.globalAlpha = 0.14; ctx.fillStyle = accent;
        ctx.fillRect(x-2, marginTop-2, barW+4, plotH+4);
        ctx.restore();
      }
      let yCursor = marginTop + plotH;
      for (let t = 0; t < nTypes; t++) {
        const c = counts[s*nTypes + t];
        if (c <= 0) continue;
        const segH = valueMode === "percentage"
          ? (validTypedCount[s] > 0 ? (c/validTypedCount[s])*plotH : 0)
          : (plotH * (c/maxTotal));
        if (segH <= 0) continue;
        const label = d.levels[t];
        const color = (d.colors && d.colors[label]) || "#888";
        const segY = yCursor - segH;
        ctx.fillStyle = color;
        ctx.fillRect(x, segY, barW, segH);
        this._compSlots.push({
          sectionIndex: s, typeIndex: t,
          x: x*dpr, y: segY*dpr, w: barW*dpr, h: segH*dpr,
          count: c, pct: validTypedCount[s] > 0 ? (c/validTypedCount[s]*100) : 0,
        });
        yCursor = segY;
      }
      if (isSelected) {
        ctx.strokeStyle = accent; ctx.lineWidth = 2;
        ctx.strokeRect(x, marginTop, barW, plotH);
      }
      if (barW >= 16) {
        ctx.fillStyle = textMuted;
        ctx.font = `8px ${monoFont}`;
        ctx.textAlign = "center"; ctx.textBaseline = "top";
        ctx.fillText(`S${s+1}`, x+barW/2, marginTop+plotH+3);
      }
    }
    this._updateCompLegendHover();
    this._mountAdd("comp");
  },

  _showCompTooltip(clientX, clientY, hit) {
    const el = document.getElementById("sections-comp-tooltip");
    const popup = document.getElementById("sections-popup");
    const d = this._activeDescriptor();
    if (!el || !popup || !d) return;
    const label = d.levels[hit.typeIndex];
    const section = this.series.sections[hit.sectionIndex];
    const validCount = this.series.composition.validTypedCount[hit.sectionIndex];
    const pctText = validCount > 0 ? `${hit.pct.toFixed(1)}% of valid cells` : "0 valid cells";
    el.innerHTML = `<b>Section ${hit.sectionIndex+1}</b><br>${d.fieldLabel}: ${label}<br><br>`
      + `${fmtNum(hit.count)} cells<br>${pctText}<br>`
      + `Position: ${this._fmtPos(section.center)}<br>Thickness: ${this._fmtLen(this.series.thickness)}`;
    el.style.display = "block";
    const popupRect = popup.getBoundingClientRect();
    let left = clientX - popupRect.left + 14, top = clientY - popupRect.top + 14;
    const maxLeft = popupRect.width - el.offsetWidth - 6, maxTop = popupRect.height - el.offsetHeight - 6;
    if (left > maxLeft) left = Math.max(4, clientX - popupRect.left - el.offsetWidth - 10);
    if (top > maxTop) top = Math.max(4, maxTop);
    el.style.left = left + "px"; el.style.top = top + "px";
  },
  _hideCompTooltip() {
    const el = document.getElementById("sections-comp-tooltip");
    if (el) el.style.display = "none";
  },

  _hitTestCompChart(clientX, clientY) {
    const canvas = document.getElementById("sections-comp-chart");
    if (!canvas || !this._compSlots.length) return null;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const x = (clientX-rect.left)*dpr, y = (clientY-rect.top)*dpr;
    return this._compSlots.find(s => x >= s.x && x <= s.x+s.w && y >= s.y && y <= s.y+s.h) || null;
  },
  // Hover only ever redraws the large canvas (for the selected-section
  // highlight) plus a cheap legend class toggle — never the whole chart.
  _onCompChartMouseMove(e) {
    const hit = this._hitTestCompChart(e.clientX, e.clientY);
    if (!hit) { this._onCompChartMouseLeave(); return; }
    this._showCompTooltip(e.clientX, e.clientY, hit);
    if (hit.sectionIndex === this.selectedIndex) {
      if (this.analysis.hoveredValue !== hit.typeIndex) {
        this.analysis.hoveredValue = hit.typeIndex;
        this._renderSelected();
        this._updateCompLegendHover();
      }
    } else if (this.analysis.hoveredValue !== null) {
      // Hovering a segment in a NON-selected bar must not keep a stale
      // highlight from a previously-selected section's type active.
      this.analysis.hoveredValue = null;
      this._renderSelected();
      this._updateCompLegendHover();
    }
  },
  _onCompChartMouseLeave() {
    this._hideCompTooltip();
    if (this.analysis.hoveredValue !== null) {
      this.analysis.hoveredValue = null;
      this._renderSelected();
      this._updateCompLegendHover();
    }
  },
  // Clicking any segment selects its section through the SAME central
  // selectSection() pathway thumbnails use, then immediately activates the
  // hover highlight for the clicked type (the pointer need not move off
  // and back onto the segment).
  _onCompChartClick(e) {
    const hit = this._hitTestCompChart(e.clientX, e.clientY);
    if (!hit) return;
    this.selectSection(hit.sectionIndex);
    this.analysis.hoveredValue = hit.typeIndex;
    this._renderSelected();
    this._updateCompLegendHover();
  },

  // ---- ArrowLeft/ArrowRight section navigation ------------------------------
  // Activates the navigation context AND focuses the one scoped container
  // (#sections-popup .sections-body) — called only at specific moments
  // (generation completing, the popup being (re)opened, or a deliberate
  // click inside the nav region), never from repaint/color-change/resize/
  // hover paths.
  _activateKeyboardNav() {
    this.keyboardNavigationActive = true;
    this._updateNavHint();
    const el = document.querySelector("#sections-popup .sections-body");
    if (!el) return;
    requestAnimationFrame(() => { el.focus({ preventScroll: true }); });
  },
  _deactivateKeyboardNav() {
    if (!this.keyboardNavigationActive) return;
    this.keyboardNavigationActive = false;
    this._updateNavHint();
  },
  _updateNavHint() {
    const el = document.getElementById("sections-nav-hint");
    if (!el) return;
    el.textContent = this.keyboardNavigationActive
      ? "Use ← and → to navigate sections."
      : "Click a section to enable ← / → navigation.";
  },

  // "smooth" reads nicely for a single press; rapid repeats (arrow held
  // down or mashed) switch to "auto" so scrolling doesn't visibly lag
  // behind the already-updated selection.
  _scrollThumbIntoView(sectionIndex) {
    const el = document.querySelector(`.sections-thumb[data-index="${sectionIndex}"]`);
    if (!el) return;
    const now = Date.now();
    const rapid = this._lastNavKeyTime != null && (now - this._lastNavKeyTime) < SECTIONS_NAV_RAPID_MS;
    this._lastNavKeyTime = now;
    el.scrollIntoView({ behavior: rapid ? "auto" : "smooth", block: "nearest", inline: "nearest" });
  },

  // Single window-level keydown handler (wired once, see _wireKeyboardNav)
  // — mirrors the Genes tab's own _handleGeneNavKeydown priority order
  // exactly: (1) a focused form/interactive control keeps native behavior,
  // (2) defer to any handler that already claimed this key via
  // preventDefault, (3) act only while OUR context is active, (4) otherwise
  // fall through to existing application/browser behavior untouched.
  _handleKeyboardNav(e) {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && t.closest && t.closest(SECTIONS_KEY_EXCLUDE_SELECTOR)) return;
    if (e.defaultPrevented) return;
    if (!this.keyboardNavigationActive || !this.series) return;
    const delta = e.key === "ArrowRight" ? 1 : -1;
    const next = this.selectedIndex + delta;
    // Always mark the key as handled once we're in an active nav context —
    // including at a boundary (no wraparound) — so the page never scrolls
    // out from under the user.
    e.preventDefault();
    e.stopPropagation();
    if (next < 0 || next >= this.series.sections.length) return; // boundary: stay put, no-op selection
    // selectSection() is fully synchronous (no async render step), so
    // this.selectedIndex is authoritative the instant this call returns —
    // rapid repeated keydowns each run to completion in order, there is no
    // stale/async index to race against.
    this.selectSection(next);
    this._scrollThumbIntoView(next);
  },

  // Wired ONCE from init(): the keydown handler itself, plus the two rules
  // that manage the broader navigation CONTEXT (not per-keystroke target
  // exclusion, which _handleKeyboardNav already does on its own):
  //  - a capture-phase pointerdown outside #sections-popup deactivates —
  //    covers clicks on the main 3D viewer, another header-toolbar tool,
  //    another main tab, or the Sections TAB panel's own sliders (all of
  //    which live outside the popup), including non-focusable areas that
  //    would never fire a focusin;
  //  - a focusin outside the popup, OR onto an input/textarea/select/
  //    contenteditable INSIDE the popup, also deactivates (buttons inside
  //    the popup are deliberately excluded from THIS rule — see the
  //    SECTIONS_FOCUS_EXCLUDE_SELECTOR comment above).
  // A separate delegated click listener on .sections-body reactivates
  // (thumbnails/canvases/empty nav area only, never for its own buttons),
  // always AFTER whatever click handler the target itself already has,
  // since this listener is on the ancestor and click events bubble.
  _wireKeyboardNav() {
    window.addEventListener("keydown", e => this._handleKeyboardNav(e));
    document.addEventListener("pointerdown", (e) => {
      const popup = document.getElementById("sections-popup");
      if (!popup || popup.style.display === "none") return;
      if (!e.target.closest || !e.target.closest("#sections-popup")) this._deactivateKeyboardNav();
    }, true);
    document.addEventListener("focusin", (e) => {
      const popup = document.getElementById("sections-popup");
      if (!popup || popup.style.display === "none") return;
      const insidePopup = e.target.closest && e.target.closest("#sections-popup");
      if (!insidePopup) { this._deactivateKeyboardNav(); return; }
      if (e.target.closest(SECTIONS_FOCUS_EXCLUDE_SELECTOR)) this._deactivateKeyboardNav();
    });
    const body = document.querySelector("#sections-popup .sections-body");
    if (body) {
      body.addEventListener("click", (e) => {
        if (e.target.closest("button, input, textarea, select, [contenteditable]")) return;
        this._activateKeyboardNav();
      });
    }
  },

  // ---- popup lifecycle --------------------------------------------------------
  _openPopup() {
    // A section series generation can finish asynchronously; don't pop the
    // panel open if the user has already left the Spatial Workspace.
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    const popup = document.getElementById("sections-popup");
    if (popup) popup.style.display = "flex";
    this._popupOpen = true;
  },
  // "[ Open section series ]" — reopen without regenerating.
  openSeriesPopup() {
    if (!this.series) return;
    this._openPopup();
    this._renderSelected();
    // Reopening restores the preserved selection (already intact — see
    // resetForDatasetSwitch/closePopup, neither of which touch selectedIndex)
    // and activates navigation immediately, same as a fresh generation.
    this._activateKeyboardNav();
  },
  // Tools-tab entry point for the existing Gene Expression section
  // comparison. This changes only the popup's presentation state: the
  // selected gene, section generation, profile calculation, chart, metric
  // toggles, and popup lifecycle remain owned by this module.
  prepareGeneComparisonFromTools(gene) {
    if (!this._geneExpressionAvailable() || !gene) return false;
    this.analysisType = "gene";
    this.geneState.gene = gene;
    this.geneState.hoveredSection = null;
    this._paintedGeneKey = gene;
    this._paintedDescriptorKey = null;
    this._renderAnalysisTypeButtons();
    this._renderContextualControls();
    this._renderGeneControls();
    if (this.series) {
      this.openSeriesPopup();
      this._computeAndRenderGeneProfile();
    }
    return true;
  },
  closePopup() {
    const popup = document.getElementById("sections-popup");
    if (popup) popup.style.display = "none";
    this._popupOpen = false;
    this._deactivateKeyboardNav();
  },
  // Called by PANEL_INTERACTIONS' RESIZE_REDRAW (panelInteractions.js) — the
  // large canvas and composition chart re-measure their own now-resized
  // containers; thumbnails use a fixed internal resolution scaled by CSS,
  // so they need no resize work. Never regenerates membership/projections;
  // selection, value mode, and hover all carry over unchanged.
  onPopupResize() {
    if (!this.series) return;
    this._renderSelected();
    this._renderActiveAnalysisChart();
  },

  // ---- viewer-side hooks -------------------------------------------------------
  // Fires from VIEWER.onColorsChanged (chained in init(), below) whenever
  // paint mode/highlight/categorical focus changes repaint the cell cloud —
  // this is ALSO the existing, general "something changed which tab/field is
  // painting" notification (no polling, no second event mechanism needed):
  // every categorical tab's _setPaint() ends in VIEWER.setPaint() ->
  // repaint() -> onColorsChanged(), whether triggered by Sections' own
  // Analyze-by click or by the user directly switching Types/Niches/Cats
  // elsewhere. _syncDescriptorFromExternalPaint reads VIEWER.paintTabId here
  // to keep Analyze-by's selection following external tab/field changes,
  // strictly ONE-WAY (it only ever sets local state — it never calls back
  // into TABS.activate/_activateDescriptorTab), so this can never loop with
  // _selectAnalyzeBy's own forward activation.
  // Redraws only pixel colors from the fresh buffer — geometry, membership,
  // selection, plane orientation, and popup size/position are all
  // untouched. Thumbnails/large image always mirror VIEWER._lastColors
  // regardless of Analysis Type, so _redrawAllCanvases() runs unconditionally.
  // The categorical legend/chart rebuild is gated on Analysis Type: while
  // Gene Expression is showing, that DOM is hidden (display:none), so
  // re-rendering it here would just measure a 0×0 canvas for nothing — it's
  // instead refreshed the moment the user switches BACK to Categorical
  // composition (see _setAnalysisType). Gene-side reverse sync is NOT
  // paintTabId-based (see onGeneChanged) so nothing extra is needed here for
  // it either way.
  _onColorsChanged() {
    if (!this.series || !this._popupOpen) return;
    this._syncDescriptorFromExternalPaint();
    this._redrawAllCanvases();
    if (this.analysisType === "gene") return;
    this._buildCompLegend();
    this._renderCompChart();
  },

  // ---- Analyze-by: categorical descriptor discovery/selection/sync --------

  _activeDescriptor() {
    return this.analysis.descriptorKey ? (this._descriptorsByKey.get(this.analysis.descriptorKey) || null) : null;
  },

  // Rebuilds the available Analyze-by options for the CURRENT dataset via
  // tabs.js's shared getCategoricalDescriptors() — never a second/parallel
  // definition of what counts as a Niche/Cats field. Called from the
  // Sections tab's own dataset-switch guard (tabs.js), the SAME guarded
  // spot the plane itself is reset, so a fresh dataset never keeps a
  // descriptor (or button) from the previous one. Fallback order: Cell
  // Types, else the first available Niche, else the first available Cats
  // field, else none (Analyze-by shows an explanatory message instead of
  // buttons). Only updates STATE + the button row here — does NOT force an
  // immediate tab activation/repaint merely from rebuilding (that would
  // hijack the main viewer's paint just from opening the Sections config
  // tab); the actual activation happens the moment a series is generated/
  // shown (_ensureDescriptorActive) or the user explicitly picks a button.
  _rebuildDescriptors() {
    const descriptors = (typeof getCategoricalDescriptors === "function")
      ? getCategoricalDescriptors(VIEWER.meta, VIEWER.fields) : [];
    this._availableDescriptors = descriptors;
    this._descriptorsByKey = new Map(descriptors.map(d => [d.key, d]));
    const def = descriptors.find(d => d.family === "cell_types")
      || descriptors.find(d => d.family === "niches")
      || descriptors.find(d => d.family === "cats")
      || null;
    this.analysis.descriptorKey = def ? def.key : null;
    this.analysis.hoveredValue = null;
    this._paintedDescriptorKey = null;
    this._renderAnalyzeByButtons();
  },

  // Rebuilds the Analyze-by button row from _availableDescriptors, or shows
  // a concise explanatory message when no categorical annotation exists for
  // this dataset. One button per concrete descriptor (readable buttonLabel
  // from metadata, e.g. "Niche: niche_res_0.5" — never an encoded field
  // name), wrapping cleanly via CSS (see analysis.css's flex-wrap). Exactly
  // one button carries "active"/aria-pressed=true at any time.
  _renderAnalyzeByButtons() {
    const group = document.getElementById("sections-analyze-group");
    if (!group) return;
    group.innerHTML = "";
    if (!this._availableDescriptors.length) {
      const msg = document.createElement("span");
      msg.className = "sections-analyze-empty muted";
      msg.textContent = "No categorical annotation available for this dataset.";
      group.appendChild(msg);
      return;
    }
    for (const d of this._availableDescriptors) {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = d.key === this.analysis.descriptorKey;
      btn.className = "btn-mini sections-analyze-btn" + (active ? " active" : "");
      btn.setAttribute("aria-pressed", String(active));
      btn.dataset.descriptorKey = d.key;
      btn.textContent = d.buttonLabel;
      btn.addEventListener("click", () => this._selectAnalyzeBy(d.key));
      group.appendChild(btn);
    }
  },

  // Explicit user selection (Analyze-by button click) — activates the
  // corresponding tab/field (bringing the main viewer, large image, and
  // thumbnails into sync) and recomputes composition for the new
  // descriptor. A no-op if the same descriptor is already active, so
  // clicking the already-active button never triggers a redundant repaint.
  _selectAnalyzeBy(key) {
    if (key === this.analysis.descriptorKey) return;
    const d = this._descriptorsByKey.get(key);
    if (!d) return;
    this.analysis.descriptorKey = key;
    this.analysis.hoveredValue = null;
    this._renderAnalyzeByButtons();
    this._computeComposition();
    this._activateDescriptorTab(d);
    this._paintedDescriptorKey = key;
    this._paintedGeneKey = null; // categorical paint now owns the viewer — invalidate any stale gene-painted assumption
    // _activateDescriptorTab's chain (TABS.activate -> ... -> VIEWER.setPaint
    // -> repaint -> onColorsChanged) is fully synchronous for every
    // categorical tab (no gene fetch involved) and already redraws
    // canvases/legend/chart via _onColorsChanged using the composition just
    // computed above — no need to call those again here.
  },

  // Ensures the main viewer is ACTUALLY painting the currently selected
  // Analyze-by descriptor — called when a series is (re)generated, so a
  // freshly defaulted descriptor (e.g. right after a dataset switch, before
  // the user has clicked anything) gets a real coloring the moment the
  // composition chart/thumbnails become visible, without redundantly
  // repainting on every regenerate once already in sync.
  _ensureDescriptorActive() {
    const d = this._activeDescriptor();
    if (!d) return;
    if (this._paintedDescriptorKey === d.key) return;
    this._activateDescriptorTab(d);
    this._paintedDescriptorKey = d.key;
    this._paintedGeneKey = null;
  },

  // Drives the EXISTING tab-activation/paint pathway for a descriptor —
  // never recomputes colors independently. Activates the descriptor's
  // sourceTab, then (for Niches/Cats, which hold multiple fields behind one
  // tab) simulates the SAME dropdown interaction the tab's own resolution/
  // field picker already wires, and (for Cell Types/Niches, which also have
  // a Cells/Markers or Cells/Enrichment mode switch) clicks "Cells" mode if
  // it isn't already active — reusing the tab's own onclick handlers rather
  // than duplicating its internal build()/showMode()/rebuildCells() closures.
  _activateDescriptorTab(d) {
    if (typeof TABS === "undefined" || !d) return;
    TABS.activate(d.sourceTab, VIEWER._ctx());
    const panel = document.getElementById(`tab-panel-${d.sourceTab}`);
    if (!panel) return;
    if (d.family === "cell_types" || d.family === "niches") {
      const cellsBtn = panel.querySelector(".mode-cells");
      if (cellsBtn && !cellsBtn.classList.contains("active")) cellsBtn.click();
    }
    if (d.family === "cell_types") {
      // The canvas paints the level analysed: a hierarchy's level, or the
      // finest (the Types tab's Color by).
      const types = (TABS.built || []).find(t => t.id === "types");
      if (types && typeof types.mod.setPaintLevel === "function") types.mod.setPaintLevel(d.level ?? null);
    } else if (d.family === "niches") {
      const picker = panel.querySelector(".niche-pick");
      if (picker && picker.value !== d.tabFieldName) {
        picker.value = d.tabFieldName;
        picker.dispatchEvent(new Event("change"));
      }
    } else if (d.family === "cats") {
      const picker = panel.querySelector(".pick");
      if (picker && picker.value !== d.tabFieldName) {
        picker.value = d.tabFieldName;
        picker.dispatchEvent(new Event("change"));
      }
    }
  },

  // Maps VIEWER.paintTabId back to one of OUR descriptor keys, or null if
  // the current paint isn't one of the categorical tabs we track (e.g.
  // Genes/Raw, Pathway, Multi-gene RGB, a transient "flash:*" highlight) —
  // in which case _syncDescriptorFromExternalPaint deliberately does
  // nothing, since Sections must never fight another feature's own paint.
  _descriptorKeyFromPaintTabId(paintTabId) {
    if (!paintTabId) return null;
    if (paintTabId === "types") {
      // The level the Types tab paints (its Color by), the finest by default.
      const types = typeof TABS !== "undefined" ? (TABS.built || []).find(t => t.id === "types") : null;
      const k = types && typeof types.mod.paintLevel === "function" ? types.mod.paintLevel() : null;
      const d = this._availableDescriptors.find(x => x.family === "cell_types" && (x.level ?? null) === k)
        || this._availableDescriptors.find(x => x.family === "cell_types");
      return d ? d.key : null;
    }
    if (paintTabId === "niches") {
      // Single-resolution dataset: the Niches tab's inner categorical id has
      // no field suffix — unambiguous since there is only one niche field.
      const nicheDescs = this._availableDescriptors.filter(x => x.family === "niches");
      return nicheDescs.length === 1 ? nicheDescs[0].key : null;
    }
    if (paintTabId.startsWith("niches:")) {
      const fieldName = paintTabId.slice("niches:".length);
      const d = this._availableDescriptors.find(x => x.family === "niches" && x.tabFieldName === fieldName);
      return d ? d.key : null;
    }
    if (paintTabId.startsWith("cats:")) {
      const fieldName = paintTabId.slice("cats:".length);
      const d = this._availableDescriptors.find(x => x.family === "cats" && x.tabFieldName === fieldName);
      return d ? d.key : null;
    }
    return null;
  },

  // Reverse sync: keeps Analyze-by following the user directly switching
  // Types/Niches/Cats (or a specific Niche resolution / Cats field) from
  // OUTSIDE the Section Series. Strictly one-way — only ever sets local
  // state and recomputes composition, NEVER calls TABS.activate or repaints
  // — so this can never loop with _selectAnalyzeBy's own forward
  // activation (see _onColorsChanged's comment for the full picture).
  _syncDescriptorFromExternalPaint() {
    const key = this._descriptorKeyFromPaintTabId(VIEWER.paintTabId);
    if (!key || !this._descriptorsByKey.has(key)) return;
    this._paintedDescriptorKey = key; // the viewer is now genuinely painting this field
    this._paintedGeneKey = null; // something categorical just took over painting — invalidate any stale gene-painted assumption
    if (key === this.analysis.descriptorKey) return; // already selected — nothing to sync
    this.analysis.descriptorKey = key;
    this.analysis.hoveredValue = null;
    this._computeComposition();
    this._renderAnalyzeByButtons();
  },

  // =========================================================================
  // Analysis Type: top-level switch between Categorical composition and
  // Gene expression. Each has its own fully independent state (`analysis` /
  // `geneState` above) — switching this value never resets, transfers, or
  // destroys either; only DOM visibility toggles (_renderContextualControls).
  // =========================================================================

  _geneExpressionAvailable() {
    return !!(VIEWER.geneIndex && VIEWER.geneIndex.genes && VIEWER.geneIndex.genes.length > 0);
  },

  // Explicit user click on an Analysis Type button. Always (re-)activates
  // the corresponding tab — selecting Gene expression activates Genes ->
  // Raw even with no gene picked yet (so the list is ready to pick from; a
  // gene is never chosen silently) — then ensures the viewer is actually
  // painting whatever THIS type's own state currently points at.
  _setAnalysisType(type) {
    if (type === this.analysisType) return;
    if (type === "gene" && !this._geneExpressionAvailable()) return;
    this.analysisType = type;
    this._renderAnalysisTypeButtons();
    this._renderContextualControls();
    if (type === "gene") {
      this._activateGenesRawTab();
      this._ensureGeneActive(); // no-op if no gene selected yet
      this._renderGeneControls();
      this._renderExpressionChart();
    } else {
      this._ensureDescriptorActive();
      this._renderAnalyzeByButtons();
      this._renderActiveAnalysisChart();
    }
  },

  _renderAnalysisTypeButtons() {
    const geneAvailable = this._geneExpressionAvailable();
    document.querySelectorAll(".sections-analysis-type-btn").forEach(btn => {
      const type = btn.dataset.analysisType;
      if (type === "gene" && !geneAvailable) { btn.style.display = "none"; return; }
      btn.style.display = "";
      const active = type === this.analysisType;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  },

  // Shows only the contextual controls + chart for the active Analysis
  // Type — the OTHER type's DOM is hidden (display:none), never destroyed,
  // so its state (selected descriptor, gene, summary mode, cached profile)
  // is fully intact the instant the user switches back.
  _renderContextualControls() {
    const isGene = this.analysisType === "gene";
    const catCtx = document.getElementById("sections-cat-context");
    const geneCtx = document.getElementById("sections-gene-context");
    const catChart = document.getElementById("sections-cat-chart-block");
    const geneChart = document.getElementById("sections-gene-chart-block");
    if (catCtx) catCtx.style.display = isGene ? "none" : "";
    if (geneCtx) geneCtx.style.display = isGene ? "" : "none";
    if (catChart) catChart.style.display = isGene ? "none" : "";
    if (geneChart) geneChart.style.display = isGene ? "" : "none";
  },

  // Dispatches to whichever analysis is currently active — used by
  // selectSection, onPopupResize, _generateSync's tail and _setAnalysisType.
  _renderActiveAnalysisChart() {
    if (this.analysisType === "gene") {
      this._renderExpressionChart();
    } else {
      this._buildCompLegend();
      this._renderCompChart();
    }
  },
  _ensureAnalysisActive() {
    if (this.analysisType === "gene") this._ensureGeneActive();
    else this._ensureDescriptorActive();
  },
  // Called from _generateSync's tail — recomputes whichever analysis is
  // active for the FRESH series. Composition is cheap and always recomputed
  // outright; the gene profile is recomputed only if a gene is selected
  // (its cache key already includes _seriesRevision, so a stale profile
  // from the PREVIOUS series can never be mistakenly reused).
  _recomputeActiveAnalysis() {
    if (this.analysisType === "gene") {
      if (this.geneState.gene) this._computeAndRenderGeneProfile();
    } else {
      this._computeComposition();
    }
  },

  // Reset on dataset switch (called from the Sections tab's own dataset-
  // switch guard, tabs.js) — a gene/profile from the previous dataset must
  // never leak in, and Categorical composition is always the safe default.
  _resetAnalysisTypeForDataset() {
    this.analysisType = "categorical";
    this.geneState = { gene: null, visibleMetrics: new Set(SECTIONS_METRIC_ORDER), hoveredSection: null, _profileCache: new Map() };
    this._paintedGeneKey = null;
    this._seriesRevision = 0;
    this._renderAnalysisTypeButtons();
    this._renderContextualControls();
    this._renderGeneControls();
    this._renderSummaryModeButtons();
  },

  // ---- Gene expression: tab activation, gene picking, profile calc ------

  // Activates Genes -> Raw (tab + submode) without picking any gene. Used
  // both by the Gene-expression Analysis Type button and by the "Switch to
  // Raw" action (the ONE gene-related button in _renderGeneControls).
  _activateGenesRawTab() {
    if (typeof TABS === "undefined") return null;
    TABS.activate("genes", VIEWER._ctx());
    const panel = document.getElementById("tab-panel-genes");
    if (!panel) return null;
    const rawBtn = panel.querySelector(".mode-raw");
    if (rawBtn && !rawBtn.classList.contains("active")) rawBtn.click();
    return panel;
  },
  _openGenePicker() {
    this._activateGenesRawTab();
    this._renderGeneControls(); // reflect the (possibly gene-less) Raw submode immediately, even if no gene pick fires from this click
  },

  // Reads the Genes tab's CURRENT submode directly from its own mode
  // buttons — never a second/duplicated submode flag. Returns "raw" |
  // "multi" | null (Genes tab not yet built). Used so the Expression Profile
  // only ever represents a Raw gene, never Multi-RGB (see _renderGeneControls).
  // Pathway is its own primary tab, not a Genes sub-mode.
  _genesSubmode() {
    const panel = document.getElementById("tab-panel-genes");
    if (!panel) return null;
    if (panel.querySelector(".mode-multi")?.classList.contains("active")) return "multi";
    return "raw";
  },

  // Ensures the main viewer is ACTUALLY painting the currently selected
  // gene — mirrors _ensureDescriptorActive exactly. A no-op when no gene is
  // selected yet (nothing to paint) or when already in sync.
  _ensureGeneActive() {
    const gene = this.geneState.gene;
    if (!gene) return;
    if (this._paintedGeneKey === gene) return;
    this._activateGenesRawTab();
    const genesTab = typeof TABS !== "undefined" ? TABS.built?.find(t => t.id === "genes")?.mod : null;
    if (genesTab && typeof genesTab._pickGene === "function") genesTab._pickGene(gene, VIEWER._ctx());
    this._paintedGeneKey = gene;
    this._paintedDescriptorKey = null; // gene paint now owns the viewer — invalidate any stale categorical-painted assumption
  },

  // Reverse sync: direct callback from tabs.js's Genes tab _pickGene (the
  // SAME established pattern VIOLIN.onGeneChanged already uses — there is
  // no generic VIEWER.paintTabId encoding for "which gene", unlike the
  // categorical tabs, so a direct notification is the correct mechanism
  // instead of paintTabId inspection). Fires whether the pick originated
  // from the user directly in Genes -> Raw, or from Sections' own
  // _ensureGeneActive() re-affirming an already-selected gene — the early
  // return below makes the latter a no-op, so this can never loop with
  // _ensureGeneActive's own forward activation. Updates the stored gene/
  // profile even while Categorical composition is showing (so it's ready
  // the instant the user switches to Gene expression), but never forces an
  // Analysis Type switch — that stays the user's own explicit choice.
  onGeneChanged(name, ctx) {
    if (!this.series || !this._popupOpen) return;
    this._paintedGeneKey = name;
    this._paintedDescriptorKey = null;
    if (this.geneState.gene === name) return; // already known — nothing to sync
    this.geneState.gene = name;
    this.geneState.hoveredSection = null;
    this._renderGeneControls();
    this._computeAndRenderGeneProfile();
  },

  // Reverse sync: direct callback from tabs.js's Genes tab onActivate,
  // fired every time the Genes TAB itself becomes active (opening it,
  // re-clicking it, or TABS.build()'s own initial activation) — NOT tied to
  // picking a specific gene (see onGeneChanged for that). Idempotent: only
  // changes analysisType if it isn't already "gene", and NEVER calls
  // TABS.activate/_activateGenesRawTab itself — this is a pure "reflect the
  // current external state" sync, so it can never create a duplicate-
  // activation or repaint loop with the Section Series' own FORWARD
  // "Gene expression" button (_setAnalysisType), which is the only path
  // that intentionally activates Genes -> Raw.
  //
  // Deliberately does NOT force the Genes tab's own submode to Raw — if the
  // user is in Multi-RGB or Pathway, _renderGeneControls() below shows an
  // explanatory "requires Genes -> Raw" state instead of silently
  // calculating/displaying a profile from the wrong submode.
  //
  // No-ops entirely if no series has been generated yet — opening Genes
  // must never open or generate the Section Series on its own.
  onGenesTabActivated(ctx) {
    if (this.analysisType !== "gene") {
      this.analysisType = "gene";
      this._renderAnalysisTypeButtons();
      this._renderContextualControls();
    }
    this._renderGeneControls();
    this._renderExpressionChart(); // no-ops gracefully (existing guard) if !this.series
  },

  // Independent visibility TOGGLE (not a mutually-exclusive mode switch) —
  // each button turns its own metric on/off. Reuses the cached profile —
  // never refetches the gene, rescans expression data, recomputes section
  // membership, or invalidates the cache; only presentation changes.
  _toggleMetric(key) {
    const set = this.geneState.visibleMetrics;
    if (set.has(key)) {
      if (set.size <= 1) { this._showMetricRequiredHint(); return; } // at least one metric must stay visible
      set.delete(key);
    } else {
      set.add(key);
    }
    this._renderSummaryModeButtons();
    this._renderExpressionChart();
  },
  // Brief accessible + visual indication (never a blocking alert) that the
  // last visible metric cannot be turned off — the button itself is simply
  // left unchanged/active; this only explains why the click had no effect.
  _showMetricRequiredHint() {
    const el = document.getElementById("sections-summary-hint");
    if (!el) return;
    el.textContent = "At least one metric must stay visible.";
    el.classList.add("flash");
    clearTimeout(this._summaryHintTimer);
    this._summaryHintTimer = setTimeout(() => {
      el.textContent = "";
      el.classList.remove("flash");
    }, 1800);
  },
  _renderSummaryModeButtons() {
    document.querySelectorAll(".sections-summary-btn").forEach(btn => {
      const key = btn.dataset.summary;
      const active = this.geneState.visibleMetrics.has(key);
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
    });
  },

  // Rebuilds the "GENE" row: either just the selected gene NAME, an
  // explanatory message when nothing is selected yet, OR — when Genes is
  // currently in Multi-RGB — a concise "requires Raw" message with a
  // "[Switch to Raw]" action (the ONE gene-related button here: it performs
  // a real action the automatic sync doesn't, switching the Genes tab's OWN
  // submode away from Multi-RGB back to Raw; gene selection itself only
  // ever happens in Genes -> Raw and already syncs here automatically via
  // onGeneChanged/onGenesTabActivated). The Expression Profile represents a
  // single Raw gene ONLY; it never interprets Multi-RGB values as a gene
  // profile.
  _renderGeneControls() {
    const picker = document.getElementById("sections-gene-picker");
    if (!picker) return;
    picker.innerHTML = "";
    const submode = this._genesSubmode();
    if (submode === "multi") {
      const msg = document.createElement("span");
      msg.className = "sections-gene-empty muted";
      msg.textContent = `Expression profile requires Genes → Raw (currently Multi-RGB).`;
      const btn = document.createElement("button");
      btn.type = "button"; btn.className = "btn-mini sections-gene-select";
      btn.textContent = "Switch to Raw";
      btn.addEventListener("click", () => this._openGenePicker());
      picker.appendChild(msg); picker.appendChild(btn);
      return;
    }
    const gene = this.geneState.gene;
    if (gene) {
      const nameEl = document.createElement("span");
      nameEl.className = "sections-gene-name";
      nameEl.textContent = gene;
      picker.appendChild(nameEl);
    } else {
      const msg = document.createElement("span");
      msg.className = "sections-gene-empty muted";
      msg.textContent = "Select a gene in Genes → Raw to analyze its expression across sections.";
      picker.appendChild(msg);
    }
    this._renderSummaryModeButtons();
  },

  // ---- Gene expression: profile computation + caching --------------------

  // Cache key distinguishes dataset, generated-series identity (see
  // _seriesRevision), and gene — switching population/section/summary mode
  // never needs a distinct entry since none of those affect the underlying
  // per-section statistics themselves.
  _geneProfileCacheKey(gene) {
    return `${this._datasetName}::${this._seriesRevision}::${gene}`;
  },
  _getCachedGeneProfile(gene) {
    return this.geneState._profileCache.get(this._geneProfileCacheKey(gene)) || null;
  },
  _cacheGeneProfile(gene, profile) {
    const cache = this.geneState._profileCache;
    const key = this._geneProfileCacheKey(gene);
    if (!cache.has(key) && cache.size >= 16) { const k = cache.keys().next().value; cache.delete(k); }
    cache.set(key, profile);
  },

  // Computes Mean/Median/%expressing for EVERY generated section in ONE
  // pass over the gene's sparse vector + each section's cached `indices`
  // membership — the EXACT SAME cell membership the section's own image
  // already uses (never a separate/independent validity rule), and the
  // EXACT SAME zero-aware quantile algorithm VIOLIN's own _computeStats
  // established (sorted NONZERO log1p values, zeros conceptually prepended,
  // linear-interpolated quantile rank) — generalized here to per-SECTION
  // membership instead of per-categorical-GROUP membership, never a second/
  // incompatible median definition. Builds exactly ONE dense per-cell
  // lookup for the whole gene (matches tabs.js's own _pickGene idiom) —
  // never a separate dense vector per section.
  _computeGeneProfile(g) {
    if (!this.series || !g) return null;
    // NaN where the cell's source section did not measure the gene (a dataset
    // joining different gene panels; VIEWER.geneDense): such a cell has no
    // value, so it is neither a zero nor in any slab's denominator.
    const gridVals = VIEWER.geneDense(g);
    const logOf = g.logOf || Math.log1p;   // not logged twice (VIEWER._tagGeneVector)
    const nSections = this.series.nSections;
    const perSection = new Array(nSections);
    for (let s = 0; s < nSections; s++) {
      const idx = this.series.sections[s].indices;
      let validCount = idx.length;
      if (g.unmeasured) {
        validCount = 0;
        for (let k = 0; k < idx.length; k++) if (gridVals[idx[k]] === gridVals[idx[k]]) validCount++;
      }
      if (validCount === 0) { perSection[s] = null; continue; }
      // Two passes (count, then fill) so the sorted log-array is exactly
      // sized — no push/realloc — same approach VIOLIN's _computeStats uses.
      let nnz = 0;
      for (let k = 0; k < idx.length; k++) if (gridVals[idx[k]] > 0) nnz++;
      const logVals = new Float32Array(nnz);
      let w = 0, sumLog = 0;
      for (let k = 0; k < idx.length; k++) {
        const raw = gridVals[idx[k]];
        if (raw <= 0) continue; // expressing/non-expressing determined from the RAW value, never a normalized display intensity
        const lv = logOf(raw);
        logVals[w++] = lv;
        sumLog += lv;
      }
      logVals.sort(); // Float32Array's default sort is numeric ascending
      const zeros = validCount - nnz;
      const mean = sumLog / validCount; // zero-expression cells contribute 0 to the sum — INCLUDED in the denominator
      const quantile = (q) => {
        const pos = q * (validCount - 1);
        const lo = Math.floor(pos), hi = Math.ceil(pos), frac = pos - lo;
        const at = (i) => (i < zeros ? 0 : logVals[i - zeros]); // zeros conceptually prepended, never materialized
        return at(lo) + (at(hi) - at(lo)) * frac;
      };
      perSection[s] = {
        validCount, nnz,
        mean, median: quantile(0.5),
        pctExpr: (nnz / validCount) * 100,
      };
    }
    return { perSection, geneMax: g.max };
  },

  // Ensures a profile exists for the CURRENTLY selected gene, computing +
  // caching it only if not already cached for this exact (dataset, series
  // revision, gene) combination — reused as-is across section-selection and
  // metric-visibility toggles, which never call this at all (see
  // selectSection/_toggleMetric). SECTIONS' own _geneReqToken guards
  // against a rapid gene change letting an older request overwrite a newer
  // one.
  async _computeAndRenderGeneProfile() {
    const gene = this.geneState.gene;
    if (!gene || !this.series) { this._renderExpressionChart(); return; }
    if (this._getCachedGeneProfile(gene)) { this._renderExpressionChart(); return; }
    const myToken = ++this._geneReqToken;
    const g = await VIEWER.fetchGene(gene);
    if (myToken !== this._geneReqToken) return; // superseded by a newer gene/regenerate
    if (!g) { this._renderExpressionChart(); return; }
    const profile = this._computeGeneProfile(g);
    if (profile) this._cacheGeneProfile(gene, profile);
    this._renderExpressionChart();
  },

  // ---- Gene expression: chart rendering + interaction ---------------------

  // X-axis uses the EXISTING generated-section order/index (never a
  // separately derived order) — sections are evenly spaced by index,
  // labeled "S1, S2, …" exactly like the composition chart's own bars, with
  // the actual physical position (section.center) shown in the tooltip.
  //
  // Rendering mode is driven ENTIRELY by geneState.visibleMetrics (never a
  // second/duplicated selection state):
  //   - exactly ONE metric visible  -> a conventional upward bar chart;
  //   - TWO or THREE metrics visible -> smooth line plots, where:
  //     - if an Expression metric (Mean/Median) AND % expressing are BOTH
  //       visible, the chart MIRRORS around one shared Section axis:
  //       Expression line(s) above, % expressing drawn downward below (its
  //       stored value is NEVER negated — only the Y-mapping direction
  //       flips; the tooltip/cache/aria text always show the true positive
  //       percentage);
  //     - if only Mean+Median are visible (no % expressing), both lines
  //       share ONE upper-only zone with a normal zero baseline — no empty
  //       lower area is ever reserved.
  // Toggling visibleMetrics only ever re-runs this render from the SAME
  // cached profile — never refetches the gene, rescans expression data,
  // recomputes membership, or invalidates the cache.
  _renderExpressionChart() {
    const statusEl = document.getElementById("sections-expr-status");
    const axisCanvas = document.getElementById("sections-expr-axis-canvas");
    const chartCanvas = document.getElementById("sections-expr-chart");
    const scrollWrap = document.getElementById("sections-expr-scroll");
    const wrapEl = document.getElementById("sections-expr-chart-wrap");
    const headingEl = document.getElementById("sections-expr-heading");
    if (!chartCanvas || !axisCanvas || !scrollWrap) return;
    this._exprSlots = [];

    const clearBoth = () => {
      chartCanvas.getContext("2d").clearRect(0, 0, chartCanvas.width, chartCanvas.height);
      axisCanvas.getContext("2d").clearRect(0, 0, axisCanvas.width, axisCanvas.height);
    };

    const gene = this.geneState.gene;
    if (!this.series || !gene) {
      clearBoth();
      if (headingEl) headingEl.textContent = "Expression across sections";
      if (statusEl) statusEl.textContent = "";
      if (wrapEl) wrapEl.classList.remove("mirrored");
      this._renderExpressionLegend([], false);
      return;
    }
    if (headingEl) headingEl.textContent = `${gene} expression across sections`;

    const profile = this._getCachedGeneProfile(gene);
    if (!profile) {
      clearBoth();
      if (statusEl) statusEl.textContent = "Calculating expression profile…";
      return;
    }
    if (statusEl) statusEl.textContent = "";

    // Fixed catalog order regardless of click order — matches button order.
    const active = SECTIONS_METRIC_ORDER.filter(k => this.geneState.visibleMetrics.has(k));
    const hasExpr = active.includes("mean") || active.includes("median");
    const hasPct = active.includes("pctExpr");
    const isBarMode = active.length === 1;
    const mirrored = !isBarMode && hasExpr && hasPct;

    chartCanvas.setAttribute("aria-label",
      `${gene} expression across sections — showing ${active.map(k => SECTIONS_METRIC_INFO[k].label).join(", ")}` +
      (mirrored ? ". Expression is plotted above the shared section axis; percent expressing is plotted below it as a positive value, never negative." : ""));
    if (wrapEl) wrapEl.classList.toggle("mirrored", mirrored);

    const nSections = this.series.nSections;
    const dpr = window.devicePixelRatio || 1;
    const MIN_SLOT_W = 18, GAP = 6;
    const cssH = scrollWrap.clientHeight || 170; // reflects the wrap's CURRENT height (mirrored class already applied above)
    const cssW = Math.max(scrollWrap.clientWidth || 300, nSections * (MIN_SLOT_W + GAP) + GAP);
    chartCanvas.style.width = cssW + "px"; chartCanvas.style.height = cssH + "px";
    chartCanvas.width = Math.max(1, Math.round(cssW * dpr));
    chartCanvas.height = Math.max(1, Math.round(cssH * dpr));
    const axisW = axisCanvas.clientWidth || 34;
    axisCanvas.width = Math.max(1, Math.round(axisW * dpr));
    axisCanvas.height = Math.max(1, Math.round(cssH * dpr));

    const ctx = chartCanvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    const axCtx = axisCanvas.getContext("2d");
    axCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    axCtx.clearRect(0, 0, axisW, cssH);

    const style = getComputedStyle(document.documentElement);
    const accent = style.getPropertyValue("--accent").trim() || "#3d5afe";
    const textMuted = style.getPropertyValue("--text-muted").trim() || "#888";
    const monoFont = '"JetBrains Mono", monospace';
    const slotW = Math.max(MIN_SLOT_W, (cssW - GAP) / nSections - GAP);
    const xAt = (s) => GAP + s * (slotW + GAP) + slotW / 2;
    const fmtExpr = (v) => v.toFixed(2);
    const fmtPct = (v) => `${Math.round(v)}%`;
    const drawSectionLabels = (labelY) => {
      if (slotW < 16) return;
      ctx.fillStyle = textMuted; ctx.font = `8px ${monoFont}`;
      ctx.textAlign = "center"; ctx.textBaseline = "top";
      for (let s = 0; s < nSections; s++) ctx.fillText(`S${s + 1}`, xAt(s), labelY);
    };

    const valuesByMetric = {};
    for (const k of active) valuesByMetric[k] = profile.perSection.map(p => p ? p[k] : null);

    // Stroke one contiguous run through all measured points with monotone
    // cubic interpolation. The Hermite slopes prevent overshoot between
    // monotone values; unavailable sections still split the path into
    // independent runs and are never visually interpolated across.
    const strokeSmoothRun = (points) => {
      if (!points.length) return;
      ctx.moveTo(points[0].x, points[0].y);
      if (points.length === 1) return;
      if (points.length === 2) {
        ctx.lineTo(points[1].x, points[1].y);
        return;
      }

      const segmentSlopes = new Array(points.length - 1);
      const tangents = new Array(points.length);
      for (let i = 0; i < points.length - 1; i++) {
        segmentSlopes[i] = (points[i + 1].y - points[i].y) / (points[i + 1].x - points[i].x);
      }
      tangents[0] = segmentSlopes[0];
      tangents[points.length - 1] = segmentSlopes[segmentSlopes.length - 1];
      for (let i = 1; i < points.length - 1; i++) {
        const before = segmentSlopes[i - 1], after = segmentSlopes[i];
        if (before === 0 || after === 0 || before * after < 0) {
          tangents[i] = 0;
          continue;
        }
        const hBefore = points[i].x - points[i - 1].x;
        const hAfter = points[i + 1].x - points[i].x;
        const w1 = 2 * hAfter + hBefore;
        const w2 = hAfter + 2 * hBefore;
        tangents[i] = (w1 + w2) / (w1 / before + w2 / after);
      }
      for (let i = 0; i < points.length - 1; i++) {
        const a = points[i], b = points[i + 1];
        const h = b.x - a.x;
        ctx.bezierCurveTo(
          a.x + h / 3, a.y + tangents[i] * h / 3,
          b.x - h / 3, b.y - tangents[i + 1] * h / 3,
          b.x, b.y,
        );
      }
    };

    // One shared point/smooth-line-series drawer used by every line-mode branch —
    // never a second/duplicated drawing implementation per branch. `yAt`
    // captures which zone/scale this call belongs to (upper expression,
    // lower mirrored percentage, or the single non-mirrored zone).
    const drawLineSeries = (key, values, yAt) => {
      const info = SECTIONS_METRIC_INFO[key];
      ctx.save();
      ctx.strokeStyle = info.color; ctx.lineWidth = 1.75;
      ctx.setLineDash(info.dash ? [5, 3] : []);
      ctx.beginPath();
      let run = [];
      for (let s = 0; s < nSections; s++) {
        if (values[s] == null) {
          strokeSmoothRun(run);
          run = [];
          continue;
        }
        run.push({ x: xAt(s), y: yAt(values[s]) });
      }
      strokeSmoothRun(run);
      ctx.stroke();
      ctx.restore();
      for (let s = 0; s < nSections; s++) {
        const x = xAt(s);
        const isSelected = s === this.selectedIndex;
        if (values[s] == null) {
          // Unavailable section (no valid cells) — still a hit-testable
          // slot (placed at this series' own zero baseline) so hover can
          // report it as unavailable rather than as a misleading zero.
          const y0 = yAt(0);
          this._exprSlots.push({ sectionIndex: s, metricKey: key, kind: "point", x: x * dpr, y: y0 * dpr, r: 8 * dpr, unavailable: true });
          continue;
        }
        const y = yAt(values[s]);
        const r = isSelected ? 5 : 3;
        if (isSelected) {
          // Larger point + a stroked blue ring (non-color indicator, not
          // just hue) — the metric's OWN fill color is preserved, never
          // recolored blue, so multiple visible lines stay distinguishable.
          ctx.beginPath(); ctx.arc(x, y, r + 3, 0, Math.PI * 2);
          ctx.strokeStyle = accent; ctx.lineWidth = 2; ctx.stroke();
        }
        ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fillStyle = info.color;
        ctx.fill();
        if (isSelected) { ctx.lineWidth = 1; ctx.strokeStyle = "#fff"; ctx.stroke(); }
        this._exprSlots.push({ sectionIndex: s, metricKey: key, kind: "point", x: x * dpr, y: y * dpr, r: (r + 4) * dpr });
      }
    };

    if (isBarMode) {
      // ---- Exactly one metric: conventional upward bar chart, zero baseline
      const key = active[0];
      const info = SECTIONS_METRIC_INFO[key];
      const values = valuesByMetric[key];
      const isPct = key === "pctExpr";
      const marginTop = 12, marginBottom = 16;
      const plotH = Math.max(1, cssH - marginTop - marginBottom);
      const validValues = values.filter(v => v != null);
      const maxV = isPct ? 100 : (validValues.length ? Math.max(...validValues, 1e-6) : 1);
      const yAt = (v) => marginTop + plotH * (1 - Math.max(0, Math.min(1, v / maxV)));

      axCtx.fillStyle = textMuted; axCtx.font = `9px ${monoFont}`;
      axCtx.textAlign = "right"; axCtx.textBaseline = "middle";
      const fmtY = isPct ? fmtPct : fmtExpr;
      [[0, 0], [0.5, maxV * 0.5], [1, maxV]].forEach(([frac, val]) => {
        axCtx.fillText(fmtY(val), axisW - 3, marginTop + plotH * (1 - frac));
      });

      const barW = Math.max(4, slotW * 0.6);
      for (let s = 0; s < nSections; s++) {
        const xCenter = xAt(s);
        const barX = xCenter - barW / 2;
        const isSelected = s === this.selectedIndex;
        const yTopSlot = marginTop * dpr, yBottomSlot = (marginTop + plotH) * dpr;
        const xLeftSlot = (xCenter - slotW / 2) * dpr, xRightSlot = (xCenter + slotW / 2) * dpr;
        if (values[s] == null) {
          this._exprSlots.push({ sectionIndex: s, metricKey: key, kind: "bar", unavailable: true, xLeft: xLeftSlot, xRight: xRightSlot, yTop: yTopSlot, yBottom: yBottomSlot });
        } else {
          const barY = yAt(values[s]);
          const barH = (marginTop + plotH) - barY;
          if (isSelected) {
            // Blue outline/glow around the bar — its OWN fill color is
            // preserved and its height is never changed.
            ctx.save();
            ctx.shadowColor = accent; ctx.shadowBlur = 6;
            ctx.strokeStyle = accent; ctx.lineWidth = 2;
            ctx.strokeRect(barX - 2, barY - 2, barW + 4, barH + 2);
            ctx.restore();
          }
          ctx.fillStyle = info.color;
          ctx.fillRect(barX, barY, barW, barH);
          this._exprSlots.push({ sectionIndex: s, metricKey: key, kind: "bar", xLeft: xLeftSlot, xRight: xRightSlot, yTop: yTopSlot, yBottom: yBottomSlot });
        }
      }
      drawSectionLabels(marginTop + plotH + 3);
      ctx.fillStyle = textMuted; ctx.font = `700 8px ${monoFont}`;
      ctx.textAlign = "left"; ctx.textBaseline = "top";
      ctx.fillText(info.axisLabel.toUpperCase(), 2, 1);

    } else if (mirrored) {
      // ---- 2-3 metrics, an Expression metric AND % expressing both visible
      const marginTop = 16, axisStripH = 14;
      const upperH = 88, lowerH = 66;
      const axisY = marginTop + upperH;
      const lowerTop = axisY + axisStripH;

      const exprKeys = active.filter(k => SECTIONS_METRIC_INFO[k].group === "expr");
      const exprVals = exprKeys.flatMap(k => valuesByMetric[k].filter(v => v != null));
      const maxExpr = exprVals.length ? Math.max(...exprVals, 1e-6) : 1;
      const yAtExpr = (v) => axisY - upperH * Math.max(0, Math.min(1, v / maxExpr));
      // % expressing is drawn DOWNWARD (0% at the shared axis, 100% at the
      // bottom) — the stored value itself is used as-is, never negated;
      // only this Y-coordinate mapping runs in the opposite direction.
      const yAtPct = (v) => lowerTop + lowerH * Math.max(0, Math.min(1, v / 100));

      ctx.strokeStyle = textMuted; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, axisY); ctx.lineTo(cssW, axisY); ctx.stroke();
      drawSectionLabels(axisY + 3);

      for (const k of exprKeys) drawLineSeries(k, valuesByMetric[k], yAtExpr);
      axCtx.fillStyle = textMuted; axCtx.font = `9px ${monoFont}`;
      axCtx.textAlign = "right"; axCtx.textBaseline = "middle";
      [[0, 0], [0.5, maxExpr * 0.5], [1, maxExpr]].forEach(([frac, val]) => {
        axCtx.fillText(fmtExpr(val), axisW - 3, axisY - upperH * frac);
      });
      ctx.fillStyle = textMuted; ctx.font = `700 8px ${monoFont}`;
      ctx.textAlign = "left"; ctx.textBaseline = "top";
      ctx.fillText("EXPRESSION ↑", 2, 1);

      drawLineSeries("pctExpr", valuesByMetric.pctExpr, yAtPct);
      [[0, 0], [0.5, 50], [1, 100]].forEach(([frac, val]) => {
        axCtx.fillText(fmtPct(val), axisW - 3, lowerTop + lowerH * frac);
      });
      ctx.fillStyle = textMuted; ctx.font = `700 8px ${monoFont}`;
      ctx.textAlign = "left"; ctx.textBaseline = "bottom";
      ctx.fillText("CELLS EXPRESSING (%) ↓", 2, cssH - 1);

    } else {
      // ---- Mean + Median only (no % expressing): both lines share ONE
      // upper-only zone with a normal zero baseline — no lower area is ever
      // reserved for a hidden % expressing metric.
      const marginTop = 10, marginBottom = 16;
      const plotH = Math.max(1, cssH - marginTop - marginBottom);
      const allVals = active.flatMap(k => valuesByMetric[k].filter(v => v != null));
      const maxV = allVals.length ? Math.max(...allVals, 1e-6) : 1;
      const yAt = (v) => marginTop + plotH * (1 - Math.max(0, Math.min(1, v / maxV)));

      axCtx.fillStyle = textMuted; axCtx.font = `9px ${monoFont}`;
      axCtx.textAlign = "right"; axCtx.textBaseline = "middle";
      [[0, 0], [0.5, maxV * 0.5], [1, maxV]].forEach(([frac, val]) => {
        axCtx.fillText(fmtExpr(val), axisW - 3, marginTop + plotH * (1 - frac));
      });
      for (const k of active) drawLineSeries(k, valuesByMetric[k], yAt);
      drawSectionLabels(marginTop + plotH + 3);
    }

    this._renderExpressionLegend(active, isBarMode);
    this._mountAdd("expr");
  },

  // Compact legend reusing the SAME colors/dash conventions the chart just
  // drew with — never a second color definition. Swatch style (line vs
  // bar) matches the CURRENT rendering mode so it never implies a line is
  // showing when metrics are actually rendered as bars.
  _renderExpressionLegend(active, isBarMode) {
    const el = document.getElementById("sections-expr-legend");
    if (!el) return;
    el.innerHTML = "";
    for (const key of active) {
      const info = SECTIONS_METRIC_INFO[key];
      const item = document.createElement("span");
      item.className = "sections-comp-legend-item";
      const swatch = document.createElement("span");
      swatch.className = isBarMode ? "swatch-bar" : ("swatch-line" + (info.dash ? " dashed" : ""));
      swatch.style.setProperty("--swatch-color", info.color);
      item.appendChild(swatch);
      item.appendChild(document.createTextNode(info.label));
      el.appendChild(item);
    }
  },

  _hitTestExprChart(clientX, clientY) {
    const canvas = document.getElementById("sections-expr-chart");
    if (!canvas || !this._exprSlots.length) return null;
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const x = (clientX - rect.left) * dpr, y = (clientY - rect.top) * dpr;
    let best = null, bestD = Infinity;
    for (const slot of this._exprSlots) {
      if (slot.kind === "bar") {
        if (x >= slot.xLeft && x <= slot.xRight && y >= slot.yTop && y <= slot.yBottom && bestD > 0) { best = slot; bestD = 0; }
        continue;
      }
      const d = Math.hypot(x - slot.x, y - slot.y);
      if (d <= slot.r && d < bestD) { best = slot; bestD = d; }
    }
    return best;
  },
  // Uses the SAME cached per-section statistics the chart itself just drew
  // from — never recomputed on hover. Always shows all three stats
  // regardless of which one was hovered, plus which specific plotted item
  // (metric + point/bar) triggered the tooltip.
  _showExprTooltip(clientX, clientY, hit) {
    const el = document.getElementById("sections-expr-tooltip");
    const popup = document.getElementById("sections-popup");
    const gene = this.geneState.gene;
    const profile = gene ? this._getCachedGeneProfile(gene) : null;
    if (!el || !popup || !gene || !profile) return;
    const stat = profile.perSection[hit.sectionIndex];
    const section = this.series.sections[hit.sectionIndex];
    const info = SECTIONS_METRIC_INFO[hit.metricKey];
    const itemLabel = `${info.label} ${hit.kind === "bar" ? "bar" : "point"}`;
    const body = !stat
      ? `<b>Section ${hit.sectionIndex + 1}</b><br>${gene} — ${itemLabel}<br><br>No valid cells in this section.`
      : `<b>Section ${hit.sectionIndex + 1}</b><br>${gene} — ${itemLabel}<br><br>`
        + `Position: ${this._fmtPos(section.center)}<br>`
        + `${fmtNum(stat.validCount)} valid cells<br>`
        + `Mean: ${stat.mean.toFixed(3)}<br>Median: ${stat.median.toFixed(3)}<br>`
        + `% expressing: ${stat.pctExpr.toFixed(1)}%`;
    el.innerHTML = body;
    el.style.display = "block";
    const popupRect = popup.getBoundingClientRect();
    let left = clientX - popupRect.left + 14, top = clientY - popupRect.top + 14;
    const maxLeft = popupRect.width - el.offsetWidth - 6, maxTop = popupRect.height - el.offsetHeight - 6;
    if (left > maxLeft) left = Math.max(4, clientX - popupRect.left - el.offsetWidth - 10);
    if (top > maxTop) top = Math.max(4, maxTop);
    el.style.left = left + "px"; el.style.top = top + "px";
  },
  _hideExprTooltip() {
    const el = document.getElementById("sections-expr-tooltip");
    if (el) el.style.display = "none";
  },
  _onExprChartMouseMove(e) {
    const hit = this._hitTestExprChart(e.clientX, e.clientY);
    if (!hit) { this._hideExprTooltip(); return; }
    this._showExprTooltip(e.clientX, e.clientY, hit);
  },
  _onExprChartMouseLeave() { this._hideExprTooltip(); },
  // Clicking a point OR a bar selects its section through the SAME central
  // selectSection() pathway thumbnails/composition-chart bars use — never a
  // parallel section-selection path.
  _onExprChartClick(e) {
    const hit = this._hitTestExprChart(e.clientX, e.clientY);
    if (!hit || hit.unavailable) return;
    this.selectSection(hit.sectionIndex);
  },
  // Enter/Space "activates" the chart the same way a click does — confirms
  // the currently selected section through the SAME central method (the
  // chart itself is one keyboard-focusable target; ArrowLeft/ArrowRight
  // already move the selection via the existing GLOBAL section-navigation
  // handler, since a focused <canvas> isn't in its exclusion selector).
  _onExprChartKeydown(e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    this.selectSection(this.selectedIndex);
  },

  // Section Plane visibility mirrors the active Sections tab. Called from
  // TABS.activate() on every switch, both entering and leaving Sections.
  _syncUI() {
    const active = typeof TABS !== "undefined" && TABS.activeId === "sections";
    this._renderPlaneOverlay();
  },

  // Compute the plane's on-screen QUAD extent from the dataset's full 3D
  // bounding box projected into the plane's own (u, v) basis — never a
  // fixed world-coordinate square, so it scales correctly for any dataset.
  _planeExtent() {
    const r = VIEWER._dataRange();
    const { origin: o, u, v } = this.plane;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const xb of [r.x[0], r.x[1]]) for (const yb of [r.y[0], r.y[1]]) for (const zb of [r.z[0], r.z[1]]) {
      const dx = xb-o[0], dy = yb-o[1], dz = zb-o[2];
      const pu = dx*u[0] + dy*u[1] + dz*u[2];
      const pv = dx*v[0] + dy*v[1] + dz*v[2];
      if (pu < minU) minU = pu; if (pu > maxU) maxU = pu;
      if (pv < minV) minV = pv; if (pv > maxV) maxV = pv;
    }
    const pad = 1.15;
    return {
      halfU: Math.max(Math.abs(minU), Math.abs(maxU)) * pad || 1,
      halfV: Math.max(Math.abs(minV), Math.abs(maxV)) * pad || 1,
    };
  },

  // Redraws the Section Plane's SVG geometry (translucent quad, outline,
  // direction arrow + "1 -> N" label) from the current plane + camera.
  // Called on plane changes, tab activation/deactivation, camera moves
  // (_notifyOverlaysViewChanged), and the debounced overlay-work retry
  // (_scheduleOverlayWork) — the exact same fan-out points the 3D Box's
  // own overlay uses, including the same transient-getViewports() retry
  // safety net. Never iterates over cells; purely an orientation aid that
  // never itself changes cell visibility.
  _renderPlaneOverlay() {
    const quadEl = document.getElementById("section-plane-quad");
    const outlineEl = document.getElementById("section-plane-outline");
    const arrowEl = document.getElementById("section-plane-arrow");
    const labelEl = document.getElementById("section-plane-label");
    if (!quadEl || !outlineEl || !arrowEl) return;
    const active = typeof TABS !== "undefined" && TABS.activeId === "sections" && VIEWER.view3D && this.plane;
    if (!active) {
      quadEl.setAttribute("d", ""); outlineEl.setAttribute("d", ""); arrowEl.setAttribute("d", "");
      if (labelEl) labelEl.textContent = "";
      return;
    }
    let vp = null;
    try { vp = VIEWER.deck && VIEWER.deck.getViewports && VIEWER.deck.getViewports()[0]; } catch (_) { vp = null; }
    if (!vp) return;
    const { origin: o, u, v, normal: n } = this.plane;
    const { halfU, halfV } = this._planeExtent();
    const corner = (su, sv) => [o[0]+u[0]*su+v[0]*sv, o[1]+u[1]*su+v[1]*sv, o[2]+u[2]*su+v[2]*sv];
    const c00 = VIEWER.projectToScreen(...corner(-halfU, -halfV));
    const c10 = VIEWER.projectToScreen(...corner(halfU, -halfV));
    const c11 = VIEWER.projectToScreen(...corner(halfU, halfV));
    const c01 = VIEWER.projectToScreen(...corner(-halfU, halfV));
    if (!c00 || !c10 || !c11 || !c01) {
      quadEl.setAttribute("d", ""); outlineEl.setAttribute("d", ""); arrowEl.setAttribute("d", "");
      return;
    }
    const quadPath = `M${c00[0].toFixed(1)},${c00[1].toFixed(1)} L${c10[0].toFixed(1)},${c10[1].toFixed(1)} L${c11[0].toFixed(1)},${c11[1].toFixed(1)} L${c01[0].toFixed(1)},${c01[1].toFixed(1)} Z`;
    quadEl.setAttribute("d", quadPath);
    outlineEl.setAttribute("d", quadPath);

    const arrowLen = Math.max(halfU, halfV) * 0.35;
    const tip = [o[0]+n[0]*arrowLen, o[1]+n[1]*arrowLen, o[2]+n[2]*arrowLen];
    const sBase = VIEWER.projectToScreen(o[0], o[1], o[2]);
    const sTip = VIEWER.projectToScreen(tip[0], tip[1], tip[2]);
    if (sBase && sTip) {
      const dx = sTip[0]-sBase[0], dy = sTip[1]-sBase[1];
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx/len, uy = dy/len;
      const AH = 8, AW = 4;
      const bx = sTip[0]-ux*AH, by = sTip[1]-uy*AH;
      const px = -uy, py = ux;
      const arrowPath = `M${sBase[0].toFixed(1)},${sBase[1].toFixed(1)} L${bx.toFixed(1)},${by.toFixed(1)} `
        + `M${sTip[0].toFixed(1)},${sTip[1].toFixed(1)} L${(bx+px*AW).toFixed(1)},${(by+py*AW).toFixed(1)} L${(bx-px*AW).toFixed(1)},${(by-py*AW).toFixed(1)} Z`;
      arrowEl.setAttribute("d", arrowPath);
      if (labelEl) { labelEl.setAttribute("x", (sTip[0]+6).toFixed(1)); labelEl.setAttribute("y", sTip[1].toFixed(1)); labelEl.textContent = "1 → N"; }
    } else {
      arrowEl.setAttribute("d", "");
      if (labelEl) labelEl.textContent = "";
    }
  },

  _setGeneratingUI(isGenerating) {
    const refs = this._tabRefs;
    if (!refs || !refs.generateBtn) return;
    refs.generateBtn.disabled = isGenerating;
    refs.generateBtn.textContent = isGenerating ? "Generating…" : "Generate sections";
  },

  _updateStatusUI() {
    const el = document.getElementById("sections-status");
    if (!el) return;
    if (!this.plane) { el.innerHTML = "<div>Not in 3D spatial view.</div>"; return; }
    const p = this.plane;
    const lines = [];
    if (this._statusMessage) lines.push(this._statusMessage);
    lines.push(`Orientation: az ${p.azimuth.toFixed(0)}°, el ${p.elevation.toFixed(0)}°, roll ${p.roll.toFixed(0)}°`);
    lines.push(`Direction: [${p.normal[0].toFixed(2)}, ${p.normal[1].toFixed(2)}, ${p.normal[2].toFixed(2)}]`);
    if (this.series) {
      lines.push(`Range: ${this._fmtPos(this.series.dMin)} – ${this._fmtPos(this.series.dMax)}`);
      lines.push(`Spacing: ${this._fmtLen(this.series.spacing)}`);
      lines.push(`Sections: ${this.series.nSections}`);
      lines.push(`Cells considered: ${fmtNum(this.series.candidateCount)}`);
    } else {
      lines.push(`Range: —`, `Spacing: —`, `Sections: —`, `Cells considered: —`);
    }
    el.innerHTML = lines.map(l => `<div>${l}</div>`).join("");
  },

  // ---- lifecycle --------------------------------------------------------------
  // One-time wiring: toolbar button click, popup close button, and chaining
  // onto VIEWER.onColorsChanged (a single overwritable slot, same pattern
  // EMBEDINSET uses) — never overwrites a previous handler. Idempotent, so
  // calling this again on every dataset open (mirroring VIEWER._initClipBox)
  // never adds duplicate listeners.
  init() {
    if (this._wired) return;
    this._wired = true;
    const closeBtn = document.querySelector("#sections-popup .sections-close");
    if (closeBtn) closeBtn.addEventListener("click", () => this.closePopup());

    // Values: Percentage/Count — persistent mutually-exclusive mode buttons
    // (same .btn-mini.active + aria-pressed convention used by every other
    // PointillViz mode-selector group). Switching redraws ONLY the chart —
    // never the selected section, never composition counts.
    const pctBtn = document.querySelector(".sections-value-percentage");
    const cntBtn = document.querySelector(".sections-value-count");
    const setValueMode = (mode) => {
      this.analysis.valueMode = mode;
      if (pctBtn) { pctBtn.classList.toggle("active", mode === "percentage"); pctBtn.setAttribute("aria-pressed", String(mode === "percentage")); }
      if (cntBtn) { cntBtn.classList.toggle("active", mode === "count"); cntBtn.setAttribute("aria-pressed", String(mode === "count")); }
      this._renderCompChart();
    };
    if (pctBtn) pctBtn.addEventListener("click", () => setValueMode("percentage"));
    if (cntBtn) cntBtn.addEventListener("click", () => setValueMode("count"));

    // Composition chart pointer events — hit-tested against _compSlots
    // (rebuilt on every _renderCompChart() call).
    const chartCanvas = document.getElementById("sections-comp-chart");
    if (chartCanvas) {
      chartCanvas.addEventListener("mousemove", e => this._onCompChartMouseMove(e));
      chartCanvas.addEventListener("mouseleave", () => this._onCompChartMouseLeave());
      chartCanvas.addEventListener("click", e => this._onCompChartClick(e));
    }

    // Analysis Type — Categorical composition / Gene expression. Static
    // two-button group (see index.html); only visibility/active-state is
    // ever toggled, never rebuilt.
    document.querySelectorAll(".sections-analysis-type-btn").forEach(b => {
      b.addEventListener("click", () => this._setAnalysisType(b.dataset.analysisType));
    });

    // Gene-expression Display: Mean/Median/%expressing — INDEPENDENT
    // visibility toggles (all three start active), never a mutually-
    // exclusive mode group. Toggling reuses the cached profile — never
    // refetches/recomputes.
    document.querySelectorAll(".sections-summary-btn").forEach(b => {
      b.addEventListener("click", () => this._toggleMetric(b.dataset.summary));
    });

    // Expression-profile chart pointer + keyboard events — hit-tested
    // against _exprSlots (rebuilt on every _renderExpressionChart() call).
    const exprCanvas = document.getElementById("sections-expr-chart");
    if (exprCanvas) {
      exprCanvas.addEventListener("mousemove", e => this._onExprChartMouseMove(e));
      exprCanvas.addEventListener("mouseleave", () => this._onExprChartMouseLeave());
      exprCanvas.addEventListener("click", e => this._onExprChartClick(e));
      exprCanvas.addEventListener("keydown", e => this._onExprChartKeydown(e));
    }

    const prevOnColorsChanged = VIEWER.onColorsChanged;
    VIEWER.onColorsChanged = () => {
      if (typeof prevOnColorsChanged === "function") prevOnColorsChanged();
      this._onColorsChanged();
    };

    this._wireKeyboardNav();
  },

  // Dataset switch: cancel generation, close the popup, drop every cache
  // (series/plane/DOM refs), and clear the viewer overlay immediately —
  // the next Sections tab activation re-initializes a fresh default plane
  // for the new dataset (see the Sections tab's build() in tabs.js).
  resetForDatasetSwitch() {
    this.closePopup(); // also deactivates keyboard navigation
    this.series = null;
    this.selectedIndex = 0;
    this._thumbCanvases = [];
    this._compSlots = [];
    this._exprSlots = [];
    this._lastNavKeyTime = null;
    this.plane = null;
    this._datasetName = null;
    this._statusMessage = null;
    this._generating = false;
    this._tabRefs = null;
    // Categorical indices/labels/colors/counts from the previous dataset
    // must never leak in — reset the analysis mode back to its defaults
    // (not just clear composition, which series:null already implies) and
    // drop the tooltip's visible state. Descriptors themselves are dropped
    // too (never leave a descriptor from the previous dataset active) —
    // the Sections tab's own build() calls _rebuildDescriptors() fresh for
    // the new dataset once its metadata/fields are actually loaded (this
    // reset runs too early in VIEWER.open() for that — see its own comment).
    this.analysis = { descriptorKey: null, valueMode: "percentage", hoveredValue: null };
    this._availableDescriptors = [];
    this._descriptorsByKey = new Map();
    this._paintedDescriptorKey = null;
    // Same reasoning for Gene Expression: a gene name/profile from the
    // previous dataset is meaningless (and possibly invalid) here, and
    // Categorical composition is always the safe default Analysis Type.
    this.analysisType = "categorical";
    this.geneState = { gene: null, visibleMetrics: new Set(SECTIONS_METRIC_ORDER), hoveredSection: null, _profileCache: new Map() };
    this._paintedGeneKey = null;
    this._seriesRevision = 0;
    const pctBtn = document.querySelector(".sections-value-percentage");
    const cntBtn = document.querySelector(".sections-value-count");
    if (pctBtn) { pctBtn.classList.add("active"); pctBtn.setAttribute("aria-pressed", "true"); }
    if (cntBtn) { cntBtn.classList.remove("active"); cntBtn.setAttribute("aria-pressed", "false"); }
    this._hideCompTooltip();
    this._hideExprTooltip();
    this._renderAnalyzeByButtons();
    this._renderAnalysisTypeButtons();
    this._renderContextualControls();
    this._renderGeneControls();
    this._renderPlaneOverlay();
    this._renderActiveAnalysisChart();
  },
};
