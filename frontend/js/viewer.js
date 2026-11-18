// PointillViz — deck.gl viewer (2D OrthographicView or 3D OrbitView).
// The viewer is data-driven: it reads meta.json, loads cells.bin into typed
// arrays per field, and exposes a tab registry. Each tab decides whether it's
// visible for the current dataset and provides a `paint(ctx)` returning a
// per-cell color array. The viewer is agnostic to what's in the dataset.

const NP_DTYPE_SIZE = { f32: 4, u8: 1, u16: 2, u32: 4 };

// Stats > Colocalization neighborhood preview: how long the reference/
// neighbor outlines and the radius circle/sphere stay visible after a valid
// trigger (click, K/Radius/max-distance change) before auto-hiding. Matches
// the existing Colocalization heatmap cell-type flash (see tabs.js's
// flashCellType, also 1400ms) so the two temporary-highlight behaviors feel
// consistent. Named so the duration isn't scattered across every trigger
// site — see VIEWER._showNeighborhoodPreview.
const NEIGHBORHOOD_PREVIEW_MS = 1400;

// Automatic Colocalization reference-cell selection. The selector deliberately
// stays frontend-local and bounded instead of adding a second spatial index next
// to the backend's cached cKDTree. Candidates and density probes are spread
// deterministically across the complete valid population; the expensive part is
// therefore capped at MAX_CANDIDATES * MAX_PROBES distance evaluations once per
// loaded population, then reused through VIEWER._neighborhoodAutoCache.
const AUTO_NEIGHBORHOOD_DENSITY = Object.freeze({
  K: 10,
  MAX_CANDIDATES: 512,
  MAX_PROBES: 4096,
});

function _sampleNeighborhoodPopulation(indices, limit) {
  const n = indices.length;
  if (n <= limit) return indices.slice();
  if (limit <= 1) return limit === 1 ? [indices[0]] : [];
  const out = new Array(limit);
  for (let j = 0; j < limit; j++) {
    out[j] = indices[Math.floor(j * (n - 1) / (limit - 1))];
  }
  return out;
}

// Mirrors backend/colocalize.py::_resolve_celltype_field: prefer the dedicated
// cell-type field, otherwise use the first populated extra categorical field.
// Legend visibility is intentionally absent — it is not part of the backend
// population either.
function _resolveNeighborhoodPopulation(meta, fields) {
  const extras = meta.extra_categorical || [];
  if ((meta.cell_types || []).length && fields.cell_type_idx) {
    const entry = extras.find(c => c.name === "cell_type_idx") || null;
    return {
      values: fields.cell_type_idx,
      levelCount: meta.cell_types.length,
      missing: entry?.missing_idx ?? 255,
    };
  }
  for (const entry of extras) {
    const levels = entry.levels || [];
    if (entry.name && levels.length && fields[entry.name]) {
      return {
        values: fields[entry.name],
        levelCount: levels.length,
        missing: entry.missing_idx ?? 255,
      };
    }
  }
  return { values: null, levelCount: 0, missing: 255 };
}

// Select the locally densest bounded candidate by the same Euclidean geometry
// used by /api/neighborhood. Only the k smallest distances are retained for a
// candidate; the full probe-distance list is never sorted. The coordinate-wise
// median is computed from the bounded, population-wide probe sample and is used
// solely as a late tie-breaker — never as a candidate filter.
function _pickDenseNeighborhoodReference(fields, validIndices, diagnostics) {
  const validCount = validIndices.length;
  if (validCount === 0) return null;
  if (validCount === 1) {
    if (diagnostics) Object.assign(diagnostics, { validCount: 1, candidateCount: 1, probeCount: 1, k: 0 });
    return validIndices[0];
  }

  const limits = AUTO_NEIGHBORHOOD_DENSITY;
  const candidates = _sampleNeighborhoodPopulation(validIndices, limits.MAX_CANDIDATES);
  // Every candidate must also be a probe so all candidates are compared using
  // exactly the same neighbor rank. The remaining probe budget is filled with
  // a second even sample over the full population.
  const probes = candidates.slice();
  const probeSet = new Set(probes);
  const extraBudget = Math.max(0, limits.MAX_PROBES - probes.length);
  for (const i of _sampleNeighborhoodPopulation(validIndices, extraBudget)) {
    if (!probeSet.has(i)) { probeSet.add(i); probes.push(i); }
  }
  const k = Math.min(limits.K, probes.length - 1, validCount - 1);
  if (diagnostics) Object.assign(diagnostics, {
    validCount,
    candidateCount: candidates.length,
    probeCount: probes.length,
    k,
  });

  const x = fields.x, y = fields.y, z = fields.z || null;
  const median = (values) => {
    values.sort((a, b) => a - b);
    return values[Math.floor(values.length / 2)];
  };
  const medX = median(probes.map(i => x[i]));
  const medY = median(probes.map(i => y[i]));
  const medZ = z ? median(probes.map(i => z[i])) : 0;

  let best = null;
  for (const candidate of candidates) {
    const nearest = [];
    const cx = x[candidate], cy = y[candidate], cz = z ? z[candidate] : 0;
    for (const probe of probes) {
      if (probe === candidate) continue;
      const dx = x[probe] - cx, dy = y[probe] - cy;
      const dz = z ? z[probe] - cz : 0;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (nearest.length < k || d2 < nearest[nearest.length - 1]) {
        let pos = nearest.length;
        while (pos > 0 && nearest[pos - 1] > d2) pos--;
        nearest.splice(pos, 0, d2);
        if (nearest.length > k) nearest.pop();
      }
    }
    const kthD2 = nearest[k - 1];
    let meanDistance = 0;
    for (const d2 of nearest) meanDistance += Math.sqrt(d2);
    meanDistance /= k;
    const mdx = cx - medX, mdy = cy - medY, mdz = z ? cz - medZ : 0;
    const medianD2 = mdx * mdx + mdy * mdy + mdz * mdz;
    const score = { index: candidate, kthD2, meanDistance, medianD2 };
    if (!best
        || score.kthD2 < best.kthD2
        || (score.kthD2 === best.kthD2 && score.meanDistance < best.meanDistance)
        || (score.kthD2 === best.kthD2 && score.meanDistance === best.meanDistance
            && score.medianD2 < best.medianD2)
        || (score.kthD2 === best.kthD2 && score.meanDistance === best.meanDistance
            && score.medianD2 === best.medianD2 && score.index < best.index)) {
      best = score;
    }
  }
  return best.index;
}

// Centralized appearance/wording for the cross-tab CATEGORICAL FOCUS feature
// (Cell Types, Niches — every resolution — and any user-added Cats field all
// share this SAME definition via tabs.js's makeCategoricalTab; see
// VIEWER.setCategoricalFocus/_buildColors for the state and rendering side).
// A future change to the icon, wording, active styling, or default
// opacities only ever requires editing this one object — never duplicated
// per-tab.
const CATEGORICAL_FOCUS_UI = {
  labels: {
    focus: "Pin Focus Across Tabs",
    reset: "Reset",
    clear: "Clear focus",
    focusTooltip: "Pin the currently visible categories across tabs.",
    resetAria: "Clear cross-tab focus and restore all categories to visible",
  },
  activeClass: "active",
  defaults: { focusedCellsOpacity: 1.0, otherCellsOpacity: 0.2 },
};

// 3D X/Y/Z-Slab: one axis definition table drives the Slab tab's three
// sections (tabs.js) and every axis-aware helper below, instead of three
// copy-pasted X/Y/Z code paths. Order here is the order the UI stacks them.
const SLAB_AXES = [
  { key: "x", field: "x", label: "X-Slab" },
  { key: "y", field: "y", label: "Y-Slab" },
  { key: "z", field: "z", label: "Z-Slab" },
];

// 3D Clipping Box ("3D Box" in the toolbar) — six axis-aligned faces that
// directly drag VIEWER.slabs; no second filter state, see
// VIEWER._clipBoxDisplayBounds/_renderClipBoxOverlay. Centralizing the
// face->axis/bound/plane mapping here (rather than six near-identical
// branches scattered through drag/render code) is what keeps "dragging a YZ
// face changes X-Slab" etc. unambiguous.
const CLIP_BOX_FACES = [
  { id: "x-min", axis: "x", bound: "min", plane: "yz" },
  { id: "x-max", axis: "x", bound: "max", plane: "yz" },
  { id: "y-min", axis: "y", bound: "min", plane: "xz" },
  { id: "y-max", axis: "y", bound: "max", plane: "xz" },
  { id: "z-min", axis: "z", bound: "min", plane: "xy" },
  { id: "z-max", axis: "z", bound: "max", plane: "xy" },
];
// Each entry is [cornerA, cornerB] as [xBit,yBit,zBit] triples (0=min side,
// 1=max side) — the 12 edges of a box, grouped by which axis they run along.
const CLIP_BOX_EDGES = [
  [[0,0,0],[1,0,0]], [[0,1,0],[1,1,0]], [[0,0,1],[1,0,1]], [[0,1,1],[1,1,1]],
  [[0,0,0],[0,1,0]], [[1,0,0],[1,1,0]], [[0,0,1],[0,1,1]], [[1,0,1],[1,1,1]],
  [[0,0,0],[0,0,1]], [[1,0,0],[1,0,1]], [[0,1,0],[0,1,1]], [[1,1,0],[1,1,1]],
];
// The 4 corners of each face, in cyclic (winding) order, keyed by face id.
const CLIP_BOX_FACE_CORNERS = {
  "x-min": [[0,0,0],[0,1,0],[0,1,1],[0,0,1]],
  "x-max": [[1,0,0],[1,1,0],[1,1,1],[1,0,1]],
  "y-min": [[0,0,0],[1,0,0],[1,0,1],[0,0,1]],
  "y-max": [[0,1,0],[1,1,0],[1,1,1],[0,1,1]],
  "z-min": [[0,0,0],[1,0,0],[1,1,0],[0,1,0]],
  "z-max": [[0,0,1],[1,0,1],[1,1,1],[0,1,1]],
};
// Display-only outward offset for a face sitting exactly at the dataset's
// full min/max on that axis (a fraction of that axis's extent, never a
// hardcoded world distance — see _clipBoxDisplayBounds). Purely cosmetic:
// logical VIEWER.slabs values are never touched by it.
const CLIP_BOX_EDGE_OFFSET_FRACTION = 0.01;
// Minimum gap kept between a face and its opposite (a fraction of the
// axis's extent) so opposing faces can never coincide and become
// impossible to separate again — see _applyClipBoxDrag.
const CLIP_BOX_MIN_THICKNESS_FRACTION = 0.002;

// The one neutral "no meaning attached" grey in this file. It is also the
// fallback fill for a dataset with no active paint function ("light neutral so
// the silhouette is visible" — see _buildColors), which is exactly what a
// non-selected cell becomes once a spatial Lasso selection is published: still
// there, still locating the ROI in the tissue, carrying no encoded value.
// Reused rather than duplicated so there is a single neutral in the palette.
const NEUTRAL_CONTEXT_RGB = [110, 120, 140];

// "Not measured": a cell whose section did not measure the gene being shown.
// A multi-section dataset may join sections measured on different gene panels
// (a Xenium 5K section beside a ~500-gene MERFISH one). It keeps the UNION of
// the genes, and a section lacking a gene has NO reading for it, which must
// never look like a measured zero (backend/atlas.py's docstring).
//
// So it has to read as its own state beside every grey the canvas already
// draws, over both grounds (--canvas-bg #0A0C10 dark, #fdfaf0 light):
//   no paint / background / lasso context   NEUTRAL_CONTEXT_RGB, a cool slate,
//                                           alpha 160–200 (55 for a tool's NaN)
//   measured zero (Genes, ridgeline, …)     [40, 40, 50] at alpha 50: faint
//   dimmed (focus, section focus)           the cell's own colour, alpha ×0.2–0.3
//   filtered / hidden                       alpha 0
// One RGB cannot stand apart from all of them on both grounds, so this is the
// one theme-aware cell colour: a light WARM grey on the dark ground (L* ≈ 64,
// the slate composites to ≈ 34 there) and a dark warm grey on cream (≈ 48
// against the slate's ≈ 69), warm where the slate is cool, and far from the
// faint zero grey and the ground in both. Paint functions read it through
// VIEWER._nmRGBA, which _buildColors refreshes once per pass, so a theme switch
// (applyTheme repaints) recolours it with no per-cell DOM read. Its CSS twin,
// for legend swatches, is --not-measured in tokens.css.
const NOT_MEASURED_RGBA = {
  dark:  [176, 170, 160, 230],
  light: [104,  98,  88, 230],
};
function notMeasuredRGBA() {
  return (typeof document !== "undefined" && document.body
          && document.body.classList.contains("theme-light"))
    ? NOT_MEASURED_RGBA.light : NOT_MEASURED_RGBA.dark;
}

// Segmentation-boundary render modes, in the order the Style panel's segmented
// switch stacks them. ONE table so the state field, the persisted value, the
// UI buttons and the validation all read the same three strings:
//   outline — stroke the ring in the cell's colour; what every artifact can
//             draw, so the fallback when one has no triangles
//   fill    — fill the polygon interior with the cell's colour, no stroke
//   both    — fill with the cell's colour AND rim it with a lighter shade of
//             that same colour, for contrast; the default
// The colour itself is whatever _buildColors() already produced — cell type,
// gene, continuous field, niche — so nothing new is computed for any mode.
// Rendering lives entirely in boundaries.js; the viewer owns only this state,
// its persistence, and the ctx hand-off (see _tileLayerCtx).
const BOUNDARY_MODES = ["outline", "fill", "both"];
const BOUNDARY_MODE_DEFAULT = "both";
// The mode every boundary artifact can draw: a fill mode falls back to it when
// the artifact has no triangles (PGB1).
const BOUNDARY_MODE_FALLBACK = "outline";
// Which modes need triangles in the artifact. Named rather than written as
// `mode !== "outline"` at three call sites, so "needs a fill" and "happens to
// be the default" cannot drift into each other if the default ever moves.
const boundaryModeNeedsFill = (mode) => mode === "fill" || mode === "both";

// Stroke width of the field-of-view rectangle drawn on the minimap
// (_updateMinimap). Canvas pixels, drawn 1:1 — see the note at that call site.
const MINIMAP_VIEWPORT_STROKE = 3;

// ---- Split View portal: bounded perspective point sizes (3D cells) --------
// deck.gl already draws a "pixels" size perspective-correctly: exact at the focal plane, scaled by
// focal/w elsewhere (project_pixel_size_to_clipspace). While the portal camera starts far from the
// object every cell would shrink below a pixel and sparkle, so during the flight each cell is kept
// at least `minPx` wide on screen (gain bounded at 8x). Exact no-op at strength 0, continuous in
// strength, same layer, same buffers; driven per frame by VIEWER._portalSize (portaltransition.js).
let _pvPortalSizeExt = null, _pvPortalSizeBase = null;
function _portalSizeExtension(d) {
  if (!d || typeof d.LayerExtension !== "function") return null;
  if (_pvPortalSizeExt && _pvPortalSizeBase === d.LayerExtension) return _pvPortalSizeExt;
  const inject = {
    "vs:#decl": "uniform float pvPortalStrength;\nuniform float pvPortalMinPx;\nuniform float pvPortalRadius;\nuniform float pvPortalSizeScale;\n",
    // pvPortalSizeScale: 1 on screen; the capture frame renders into the window's plane, whose
    // pixels are smaller on screen than its own, so every cell is drawn that much larger there
    "vs:DECKGL_FILTER_SIZE": `
  if (pvPortalStrength > 0.0 || pvPortalSizeScale != 1.0) {
    vec4 pvClip = project_common_position_to_clipspace(vec4(project_position(geometry.worldPosition, vec3(0.0)), 1.0));
    float pvDiam = 2.0 * pvPortalRadius * pvPortalSizeScale * project_uFocalDistance / max(pvClip.w, 1e-6);   // drawn diameter, px
    float pvGain = clamp(pvPortalMinPx / max(pvDiam, 1e-6), 1.0, 8.0);
    size.xy *= pvPortalSizeScale * mix(1.0, pvGain, pvPortalStrength);
  }
`,
  };
  class PVPortalSize extends d.LayerExtension {
    getShaders() { return { inject }; }
    draw(params) {
      const u = params && params.uniforms;
      if (!u) return;
      // A layer may carry its own size state (the chooser's live window, portalwindow.js, renders
      // on a second deck); the viewer's own layers read the shared VIEWER._portalSize.
      const ps = (this.props && this.props.pvPortalSize) || (typeof VIEWER !== "undefined" && VIEWER._portalSize) || null;
      u.pvPortalStrength = ps ? Math.max(0, Math.min(1, ps.strength || 0)) : 0;
      u.pvPortalMinPx = ps ? ps.minPx || 0 : 0;
      u.pvPortalSizeScale = ps && ps.sizeScale > 0 ? ps.sizeScale : 1;
      u.pvPortalRadius = Number(this.props.pointSize) || 0;
    }
  }
  PVPortalSize.extensionName = "PVPortalSize";
  _pvPortalSizeBase = d.LayerExtension;
  _pvPortalSizeExt = new PVPortalSize();   // ONE instance: a new one per repaint would re-link the shader
  return _pvPortalSizeExt;
}

const VIEWER = {
  meta: null,
  fields: null,                  // { x, y, z?, section_idx?, cell_type_idx?, cat_*, cont_* }
  positions: null,               // Float32Array (n*3)
  geneIndex: null,
  geneIndexError: null,          // why open() could not load the gene index, or null
  geneCache: new Map(),          // gene name → { indices, values, max }
  obsmIndices: new Map(),        // obsm name → its _index.json
  obsmCache: new Map(),          // "obsmName|channelName" → Float32Array

  // deck.gl
  deck: null,
  viewState: null,
  view3D: false,
  // 2D presentation rotation, one of 0 | 90 | 180 | 270 (degrees, clockwise on
  // screen). View-only: it drives a shared modelMatrix on the deck layers plus
  // the SAME rotation inside projectToScreen/unprojectToData, so every overlay,
  // tool and the minimap stay aligned from ONE transform + its inverse. The
  // stored spatial coordinates (this.fields / this.positions) are never touched.
  // Persisted per-dataset in localStorage (pv_rot2d_<name>), never in dataset
  // metadata. Only meaningful in 2D (always 0 while view3D).
  rotation2D: 0,

  // Expression Landscape (2.5D): a 2D dataset shown in an OrbitView with cells
  // extruded as GPU-instanced ColumnLayer prisms — X/Y from the ORIGINAL
  // spatial coords, color from a categorical field (the normal paint pipeline),
  // HEIGHT from one gene's expression. Presentation-only state; never
  // duplicates scientific state (color via setPaint, height via fetchGene's
  // cache, positions/categories reuse this.fields/this.positions). `_saved`
  // holds the complete pre-landscape visual state (2D camera + paint) so
  // leaving restores the viewer EXACTLY. Only ONE Float32 height buffer is
  // kept live at a time.
  landscape: {
    active: false,
    gene: null,                  // selected gene name (height source) | null
    heights: null,               // Float32Array(n_cells), normalized [0,1] visual height | null
    scaling: "log1p",            // "log1p" | "linear"  (visual only)
    rangeMode: "p99",            // clamp mode for the visual height
    multiplier: 2.0,             // Height-scale slider (multiplies the expression baseline); see LS_DEFAULT_MULTIPLIER
    columnWidth: 0,              // radius in data-space "common" units (0 → auto per dataset)
    status: "idle",             // "idle" | "empty" | "loading" | "ready" | "error"
    geneReqToken: 0,             // bumped per setLandscapeGene / dataset switch; stale loads no-op
    _geneHash: 0,                // updateTrigger for getElevation
    _extent: 1,                  // dataset XY extent (display-height basis)
    _saved: null,                // { viewState, paintTabId, paintFn, paintHash } — pre-landscape state

    // ---- rendering mode (presentation only; never a scientific input) ----
    // "cells"  — one column per expression-positive cell, zero-expression
    //            cells as baseline points. The exact, default view.
    // "smooth" — local Gaussian-weighted MEAN expression as a continuous
    //            surface. An estimate, labelled as such in the UI.
    mode: "cells",
    // Display-only height exponent (LSFIELD.MIN/MAX_CONTRAST). Fixed: no
    // control sets it; it is simply the mapping the landscape uses.
    heightContrast: 1.5,
    smoothSigma: 1.0,            // Gaussian sigma in GRID CELLS
    // Per-cell classification + the two disjoint index sets (see LSFIELD).
    _cls: null, _colIdx: null, _zeroIdx: null, _splitHash: -1,
    _counts: null,               // { pos, zero, anom } for the panel's help line
    // Compact gathered attribute buffers, rebuilt only when their signature
    // changes — never during camera-only movement.
    _packed: null, _packedSig: null,
    // Smoothed field + mesh, bounded cache keyed by dataset|gene|params.
    _grid: null, _mesh: null, _smoothSig: null,
    _smoothCache: new Map(),     // max SMOOTH_CACHE_MAX entries
    _smoothToken: 0,
  },
  SMOOTH_CACHE_MAX: 2,
  // Default Height scale. Applied as the FINAL uniform multiplier, after
  // normalization, p99 clipping and the height-contrast shaping, so it scales
  // every positive column by the same factor and leaves every ratio between
  // two expression values exactly unchanged. Zero stays zero (0 x k === 0).
  // Shared by BOTH modes — the smooth surface uses the same value, never its own.
  LS_DEFAULT_MULTIPLIER: 2.0,
  LS_MIN_MULTIPLIER: 0.3,
  LS_MAX_MULTIPLIER: 10.0,

  // Active tab provides the paint function
  activeTabId: null,             // id of tab whose panel is shown
  paintTabId: null,              // id of tab whose paint() drives colors
  paintFn: null,                 // (cellIdx) => [r,g,b,a]  OR  null = use _baseColors
  paintHash: 0,                  // bump to force color rebuild

  // CPU-side selection & visibility (cross-tab)
  visibleSets: {},               // { tabId: Set<int> }  for categorical tabs
  slabs: null,                    // { x:{full,min,max}, y:{...}, z:{...} } — 3D X/Y/Z-slab (see SLAB_AXES)
  // Which 3D selection geometry is active: "box" (the X/Y/Z clip box, the
  // default) or "surface" (SURFACE_DEPTH's inward-distance shell).
  // The two are mutually exclusive; each keeps its own settings while inactive.
  // isCellInsideActiveSlabSelection() dispatches on this — it is the ONE
  // membership test every slab-aware path uses, so neither Lasso, Stats,
  // Sections, minimap nor screenshots ever see a different set of visible cells.
  slabSelectionMode: "box",
  // Read-only accessor: code that expects a Z-only VIEWER.slab shape reads
  // straight through to slabs.z — VIEWER.slabs stays the one source of
  // truth.
  get slab() { return this.slabs ? this.slabs.z : null; },

  // Multi-gene RGB (genes tab)
  multiGene: { active: false, slots: [null, null, null] },

  // Pathway score (genes tab)
  pathway: null,                 // { values: Float32Array, maxAbs, used, missing }

  // Density (Genes and Types): a GPU HeatmapLayer over the original 2D spatial
  // coordinates. `density` is the presentation-mode switch; the companion state
  // holds ONE source — `vector`, the selected sparse gene vector Raw uses
  // (Genes → Density), or `category`, the cell types the Types legend shows
  // (Types → Density) — and exactly one reusable dense Float32 weight buffer.
  // No smoothed values are persisted or exposed as measurements — smoothing
  // happens only inside HeatmapLayer.
  density: false,
  geneDensity: {
    gene: null,
    vector: null,
    category: null,           // { field, setKey, missing, cmap, radiusPixels } (setCategoryDensity)
    weights: null,
    radiusPixels: 0,          // 0 until the dataset-aware default is resolved
    _geneHash: 0,
  },

  // Scatter style. focusedCellsOpacity/otherCellsOpacity are
  // per-cell alpha multipliers used ONLY while VIEWER.categoricalFocus is
  // active (see _buildColors) — opacity itself remains the deck.gl
  // layer-level multiplier used the rest of the time (see repaint()).
  style: { radius: 5, minPx: 1.0, maxPx: 12, opacity: 0.9, focusedCellsOpacity: 1.0, otherCellsOpacity: 0.2 },

  // ACTIVE_TOOL mutex — exactly one of {lasso, compare, gradient, clipbox}
  // can be claiming pointer events at a time. Modules call _setActiveTool().
  _activeTool: null,

  // 3D Clipping Box drag/hover state — transient UI state only, never a
  // second copy of the slab values themselves (those live solely in
  // VIEWER.slabs; see CLIP_BOX_FACES/_renderClipBoxOverlay).
  _clipBoxDragFace: null,      // the CLIP_BOX_FACES entry currently being dragged, or null
  _clipBoxHoverFace: null,     // the CLIP_BOX_FACES entry currently hovered, or null
  _clipBoxDragFrozen: false,   // true while the dragged axis is ~parallel to the camera ray
  _clipBoxCapturedPointerId: null,
  _clipBoxWired: false,        // guards one-time button/handle/window listener wiring

  // Tracks whether deck.gl's own controller is currently allowed to process
  // pointer gestures (pan/rotate/zoom). Modules that need exclusive pointer
  // ownership while drawing (Lasso in particular) call _setCameraInteractive
  // (false) so the SAME gesture used for drawing can't also move the camera,
  // then (true) to hand normal interaction back — see _setCameraInteractive.
  _cameraInteractive: true,

  // Geometry mode: "spatial" uses cells.bin x/y(/z); "embedding"
  // uses positions from a loaded embedding_*.csv. Switching modes re-inits
  // deck.gl (3D OrbitView → 2D OrthographicView) but does NOT touch the
  // active paint function — paint and geometry are independent.
  geometryMode: "spatial",
  embedName: null,                  // currently-active embedding name
  positionsSpatial: null,           // backup of spatial positions
  embedPositions: new Map(),        // embedName → Float32Array(n*3) + extras
  embedHasCoord: new Map(),         // embedName → Uint8Array(n) 1 if cell has a coord

  // Shared highlight / spotlight substrate (legend spotlight, lasso,
  // linked-brushing inset). Set<int> of cell indices, or null.
  highlight: null,
  highlightDim: 0.16,               // alpha multiplier for non-highlighted cells
  onHighlightChange: null,          // linked-view fan-out hook (embedinset sets it)
  onDatasetReady: null,             // dataset-ready hook (embedinset sets it)
  onColorsChanged: null,            // fires whenever _lastColors is recomputed (embedinset sets it)
  onNeighborhoodPick: null,         // (cellIndex) => void — one shared slot, owned by colocalization.js (which clears it only while the installed handler is still its own); fires after a valid in-population cell click while _colocalizationPreviewActive() holds, i.e. Stats is the active tab OR the Colocalization panel is floating
  // Cached Uint8Array(n*4) from the most recent _buildColors() — the single
  // source of truth other views (UMAP mini-inset, Alluvial, Sections, the
  // pathway gallery) reuse instead of recomputing paint/normalization/
  // highlight themselves. An accessor only so that a read inside a repaint
  // hold (holdRepaints below) settles the owed repaint first: a reader never
  // sees colours from before the hold.
  __lastColors: null,
  get _lastColors() { this._settleRepaint(); return this.__lastColors; },
  set _lastColors(v) { this.__lastColors = v; },

  // ---- repaint coalescing ---------------------------------------------------
  // A composition change (ATLAS.recompose) rebuilds the cell index space and
  // every tab, and each of those steps repaints — several full colour
  // rebuilds per section switch, of which only the last is ever on screen.
  // Between holdRepaints() and releaseRepaints() a repaint() only records that
  // one is owed; reading _lastColors settles it at once.
  _repaintHold: 0,
  _repaintOwed: false,
  holdRepaints() { this._repaintHold++; },
  // flush=false: the caller repaints right after, so the owed one is dropped.
  releaseRepaints(flush) {
    if (this._repaintHold > 0) this._repaintHold--;
    if (this._repaintHold > 0) return;
    const owed = this._repaintOwed;
    this._repaintOwed = false;
    if (owed && flush !== false) this.repaint();
  },
  _settleRepaint() {
    if (!(this._repaintHold > 0) || !this._repaintOwed) return;
    const hold = this._repaintHold;
    this._repaintHold = 0;
    this._repaintOwed = false;
    try { this.repaint(); } finally { this._repaintHold = hold; }
  },
  // Per-cell values behind a paint function, keyed by the function itself
  // (see tagPaintValues / paintValues). Weak, so a replaced paint takes its
  // entry with it and nothing here can outlive the colouring it describes.
  _paintValueTags: new WeakMap(),
  _livePaintFn: null,               // last paintFn announced on the LIVE "paint" topic

  // Stats > Colocalization: single reference-cell neighborhood preview.
  // Deliberately its OWN state, never read or written by Lasso/POLYGON (see
  // setNeighborhood/clearNeighborhood) — POLYGON.selectedIndices and these
  // fields are two fully independent index sets that only ever meet at the
  // very final render step (repaint()), where a cell in both simply gets
  // whichever ring is wider (see repaint()'s outline-layer comments).
  neighborhoodReferenceIndex: null,  // canonical cell index | null
  neighborhoodIndices: null,         // Uint32Array of canonical neighbor indices (excludes the reference itself) | null
  neighborhoodMode: "knn",           // mirrors the Colocalization UI's current mode — "knn" | "radius"
  neighborhoodRadius: 0,             // data-space radius (only meaningful/drawn while mode==="radius")
  neighborhoodAutoSelected: true,    // true until the user explicitly clicks a cell
  _neighborhoodReqToken: 0,          // monotonic — guards against a slower, older K/Radius request overwriting a newer one
  _neighborhoodAutoCache: new Map(), // dataset name -> loaded-population identity + auto-picked canonical index
  _neighborhoodOutlineIdx: null,     // neighbors that are BOTH computed neighbors AND currently visible (alpha>0) — rebuilt in _buildColors()
  _neighborhoodReferenceVisible: false,
  // Temporary-preview visibility (separate from the persistent result above).
  // true only for NEIGHBORHOOD_PREVIEW_MS after the most recent valid
  // trigger; neighborhoodReferenceIndex/neighborhoodIndices/neighborhoodMode/
  // neighborhoodRadius are untouched by expiry so a later K/Radius change (or
  // returning to Stats) can reuse the same reference cell and cached tree
  // without recomputing the auto-selection. See _showNeighborhoodPreview/
  // _expireNeighborhoodPreview.
  _neighborhoodPreviewVisible: false,
  _neighborhoodPreviewTimer: null,   // single centralized setTimeout handle — a new trigger always clears this before starting a fresh one; never more than one timer in flight

  // Multi-section layout state. Only meaningful when
  // meta.section_levels.length > 1. sectionVisibility[idx] == 0 hides the
  // section's cells (alpha → 0). sectionFocus, when non-null, dims every
  // OTHER section's alpha by × 0.30 (still visible, but faded).
  sectionVisibility: null,          // Uint8Array(n_sections) — all 1s by default
  sectionFocus: null,               // integer | null

  // Cell segmentation polygons. When the dataset has a
  // boundaries.bin file (meta.boundaries != null), the user can toggle the
  // viewer to render SolidPolygonLayer instead of the ScatterplotLayer. Color
  // still comes from _buildColors() — only the geometry changes.
  polygonsActive: false,            // bool: false → scatter, true → polygons
  polygons: null,                   // { nPolys, vertexOffsets, vertices, cellIdx }

  // Image pyramid (meta.images) + segmentation polygon tiles (meta.polygons).
  // Both are independent, additive products — a dataset without them simply
  // draws its cells. The tile machinery itself lives in imagetiles.js
  // (window.PVImageTiles) and boundaries.js (window.PVBoundaries); the viewer
  // only owns the toggle state, the layer order, and the repaint/fit/pick
  // wiring.
  imageLayerName: null,             // string | null — the image shown (an id of PVImageTiles.groups;
                                    // null = none). With several images on it names the topmost;
                                    // which channels show, and how, is PVImageTiles' own state.
  boundariesKinds: [],              // subset of meta.polygons.kinds names currently drawn
  boundariesLod: null,              // int | null — last LOD rung PVBoundaries selected (diagnostics only)
  boundariesMode: BOUNDARY_MODE_DEFAULT,  // "outline" | "fill" | "both" — see BOUNDARY_MODES; persisted per dataset with the other Style settings
  _boundaryRepaintToken: null,      // single debounce handle for the pan/zoom boundary repaint
  // Transcripts overlay (meta.transcripts). transcripts.js (window.PVTranscripts)
  // owns the gene selection, the tiles and the Cells Show/Dim/Hide choice; the
  // viewer only places the pv-tx-* layers and scales the cell layers' opacity.
  _suppressTranscriptsForCapture: false,

  // Persistent cross-tab CATEGORICAL focus — covers Cell Types, Niches
  // (every resolution field) and any user-added Cats field (see tabs.js's
  // makeCategoricalTab and CATEGORICAL_FOCUS_UI above). Exactly one focus can
  // be pinned at a time, defined by BOTH the field and the selected encoded
  // value — category indices alone are not sufficient since different
  // categorical fields reuse the same numeric range (e.g. index 3 in
  // "cell_type_idx" and index 3 in a niche field are unrelated categories).
  //   { field: "cell_type_idx" | "cat_...", // key into VIEWER.fields
  //     value: <int>,                        // encoded level index
  //     label: "T cell",                     // human-readable category name
  //     fieldLabel: "Cell Types",             // human-readable field name (chip prefix)
  //     sourceTab: "types" }                  // originating tab id, for reference
  // Stored by VALUE + FIELD (not a name string) so it stays correctly
  // attached to the same population if that category is later renamed —
  // renaming only rewrites the label at the same index, never the index
  // itself (see makeCategoricalTab's rename handler, which refreshes
  // `label`/the chip in place). Independent of the active paint tab:
  // whichever tab is painting still decides every cell's RGB, this only
  // dims the ALPHA of non-focused cells (see the dedicated block in
  // _buildColors()).
  categoricalFocus: null,            // { field, values:Set<int>, fieldLabel, sourceTab, datasetKey } | null
                                     // `values` is the SNAPSHOT of visible category
                                     // indices for the pinned field, kept live while
                                     // "Pin Focus Across Tabs" is toggled on (updated as
                                     // that field's visibility changes); null means no
                                     // focus, an empty Set means
                                     // an active focus over zero categories (all cells
                                     // dimmed) — never conflated with "no focus".
  // Fan-out resync hooks, one per categorical tab instance, keyed by a
  // STABLE tab id (e.g. "types"/"niches"/"cats" — not the per-resolution
  // sub-id Niches rebuilds on resolution switch) — rather than a single
  // overwritable callback, so multiple categorical tabs can each keep their
  // own candidate/pin UI in sync when the focus changes from elsewhere
  // (another tab's pin button, or the header chip's "Clear focus").
  _categoricalFocusListeners: new Map(),

  // ---- open dataset --------------------------------------------------------
  async open(name) {
    // Each open() owns a token; a newer open() (another dataset, or the same one
    // again) invalidates it. Every await below re-checks, so a SLOW response for
    // dataset A can never commit its meta / cells / gene index over the dataset
    // B the user has moved on to. Resolves `false` when superseded, `undefined`
    // otherwise (existing callers ignore the value).
    const openToken = (this._openToken = (this._openToken || 0) + 1);
    const stale = () => openToken !== this._openToken;
    // Cleanup
    this.fields = null; this.geneIndex = null; this.geneIndexError = null; this.geneCache.clear();
    if (this._geneIndexToast) { this._geneIndexToast.dismiss(); this._geneIndexToast = null; }
    this.obsmIndices.clear(); this.obsmCache.clear();
    this.paintFn = null; this.paintHash++;
    this.visibleSets = {}; this.slabs = null;
    this.slabSelectionMode = "box";
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH.resetForDatasetSwitch();
    // Cancel any in-progress 3D Box face drag from the previous dataset —
    // releases pointer capture and restores camera interaction so the new
    // dataset never inherits a stuck drag/camera-lock, and clears hover
    // state so stale geometry can't leak in before the box re-initializes.
    this._endClipBoxDrag();
    this._clipBoxHoverFace = null;
    this.multiGene = { active: false, slots: [null, null, null] };
    this.pathway = null; this.density = false;
    this.geneDensity.gene = null;
    this.geneDensity.vector = null;
    this.geneDensity.category = null;
    this.geneDensity.weights = null;
    this.geneDensity.radiusPixels = 0;
    this.geneDensity._geneHash++;
    this.geometryMode = "spatial";
    this.embedName = null;
    this.positionsSpatial = null;
    this.embedPositions.clear();
    this.embedHasCoord.clear();
    // Remembered per-geometry cameras are in the PREVIOUS dataset's coordinate
    // space; a UMAP camera restored onto another dataset's UMAP would frame
    // nothing in particular.
    this._cameraMemo = null;
    this.sectionVisibility = null;
    this.sectionFocus = null;
    this.polygonsActive = false;
    this.polygons = null;
    // Same reasoning for the image pyramid and the polygon tiles: their decode
    // caches, tile masks and per-tile colour buffers are all keyed to the
    // PREVIOUS dataset's meta, so they are dropped before the new meta.json is
    // even read. Guarded because either module may be absent from a build.
    this.imageLayerName = null;
    this.boundariesKinds = [];
    this.boundariesLod = null;
    // Back to the default before the new dataset's own stored value is read —
    // _loadStyle() (further down in open()) restores it if this dataset has one.
    this.boundariesMode = BOUNDARY_MODE_DEFAULT;
    this._imageTiles()?.reset();
    this._boundaries()?.reset();
    this._transcripts()?.reset();
    // Never let a categorical field/value from the previous dataset leak in —
    // encoded values are dataset-specific, so a stale focus could silently
    // point at an unrelated population (or an out-of-range index) in the new
    // one. Listeners are also cleared — each categorical tab re-registers
    // its own on the next build() (TABS.build() rebuilds every panel fresh
    // on dataset switch), so any leftover entry here would only ever
    // reference stale, about-to-be-replaced DOM/closures.
    this.categoricalFocus = null;
    this._categoricalFocusListeners.clear();
    this._updateCategoricalFocusChip();
    // Expression Landscape is a per-dataset presentation mode — clear it so the
    // new dataset opens in its normal 2D/3D view, drop the old height buffer,
    // and bump the token so any in-flight gene load from the previous dataset
    // is ignored. _initDeck() below then builds the correct (non-landscape) view.
    this.landscape.active = false;
    this.landscape.gene = null;
    this.landscape.heights = null;
    this.landscape._saved = null;
    this.landscape.columnWidth = 0;
    this.landscape._spacing = 0;         // stale local-spacing cache (per dataset)
    this.landscape._spacingKey = null;
    this.landscape.status = "idle";
    this.landscape.geneReqToken++;
    this.landscape.mode = "cells";              // always re-enter on the exact view
    this.landscape.multiplier = this.LS_DEFAULT_MULTIPLIER;
    this._disposeLandscapeDerived();
    // Same reasoning for the Lasso selection mask: indices from a
    // previous dataset are meaningless (and possibly out of range) here.
    // closeSession() drops selectedIndices/vertices, hides the region
    // panel, un-blues the button, and restores the camera in one call — a
    // dataset switch must never leave a stale session (armed, mid-drag, or
    // showing a completed result) pointing at the wrong dataset. Safe/
    // idempotent to call even if Lasso was already fully closed.
    this._selectionMask = null;
    this._selectionIndices = null;
    if (typeof POLYGON !== "undefined") POLYGON.closeSession();
    // The volume lives in the PREVIOUS dataset's coordinate space. Any
    // Region-A/Region-B comparison draft built on it goes with it — discarded,
    // not restored, since its indices address the old cell universe.
    if (typeof COMPARE !== "undefined") COMPARE.discardVolumeRegionB?.();
    if (typeof VOLSEL !== "undefined") VOLSEL.resetForDatasetSwitch();
    // Same reasoning again for the Alluvial Plot's own highlight outline
    // source (Stats tab) — a stale left/right-category membership mask from
    // the previous dataset is meaningless (and possibly out of range) here.
    this._alluvialMask = null;
    // Same reasoning again for the Genes → Raw violin plot: its cell-type
    // universe, per-gene stats cache, and current gene vector are all
    // dataset-specific — leaking any of them into a freshly-opened dataset
    // could reference out-of-range cell-type indices or a stale gene.
    if (typeof VIOLIN !== "undefined") VIOLIN.resetForDatasetSwitch();
    // Same reasoning again for Sections: the generated series' cell
    // indices/projections and the plane's origin are dataset-specific —
    // cancels generation, closes the popup, and clears the Section Plane
    // overlay immediately.
    if (typeof SECTIONS !== "undefined") SECTIONS.resetForDatasetSwitch();
    // Same reasoning again for the Pathway Gallery: cached pathway scores,
    // the preview sample, and its projected positions are all dataset-
    // specific — closes the overlay and drops every cache/queue entry.
    if (typeof PATHWAY_GALLERY !== "undefined") PATHWAY_GALLERY.resetForDatasetSwitch();
    // The shared pathway-score register: every entry is an array indexed by
    // the OLD dataset's cells, so none of it survives the switch.
    if (typeof PATHWAY_SCORES !== "undefined") PATHWAY_SCORES.resetForDatasetSwitch();
    // Same reasoning again for the Alluvial Plot (Stats tab): its
    // descriptors, cached cross-table, and hovered/pinned highlight are all
    // dataset-specific — collapses the section and drops every cache entry.
    if (typeof ALLUVIAL !== "undefined") ALLUVIAL.resetForDatasetSwitch();
    // Same reasoning again for the Stats > Colocalization block: its computed
    // matrix, any in-flight /api/colocalize request, its pending neighborhood
    // debounce and its onNeighborhoodPick hook are all dataset-specific. It
    // runs BEFORE the neighborhood state is cleared just below so a cancelled
    // debounce can no longer re-populate that state a moment later — and it
    // must run here rather than lazily on the next mount(), because a new
    // dataset without cell types never mounts a Colocalization block at all.
    if (typeof COLOCALIZATION !== "undefined") COLOCALIZATION.resetForDatasetSwitch();
    // Same reasoning again for the Types > Markers dot plot: its curated gene
    // list, the per-gene aggregate cache and any in-flight gene fetch are all
    // dataset-specific. It must run HERE rather than lazily on the next
    // mount(), because a new dataset without a gene list never mounts a dot
    // plot at all — the previous dataset's state would otherwise survive.
    if (typeof MARKER_DOTPLOT !== "undefined") MARKER_DOTPLOT.resetForDatasetSwitch();
    // Same reasoning again for the Niches > Enrichment plot: its log2
    // fold-enrichment cache is keyed per (dataset, niche field) and its flash
    // timer restores a paint from the CURRENT dataset. It must run HERE rather
    // than lazily on the next mount(), because a new dataset without a
    // niche-like field never mounts an enrichment panel at all.
    if (typeof NICHE_ENRICHMENT !== "undefined") NICHE_ENRICHMENT.resetForDatasetSwitch();
    // Same reasoning for Genes > Analysis: the differential-expression state
    // holds level names, colors and a result that all belong to the PREVIOUS
    // dataset, and a new dataset may not even offer the same categories.
    if (typeof DIFFEXP !== "undefined") DIFFEXP.resetForDatasetSwitch();
    // Same for Genes > Analysis > Spatial Gene Patterns: the ranking, the
    // selected gene, its annotation match and its similar genes all belong to
    // the PREVIOUS dataset.
    if (typeof MORAN !== "undefined") MORAN.resetForDatasetSwitch();
    // Ridgeline Plot. Registering it HERE rather than relying on its next
    // mount() is what makes an UNDOCKED panel safe: a floating panel lives in
    // document.body, so TABS.build()'s wipe of #tab-panels never reaches it,
    // and the Continuous tab is not necessarily rebuilt or activated after a
    // switch. Without this the previous dataset's panel stays on screen, with
    // its rows, its value selection and its search intact.
    if (typeof RIDGELINE !== "undefined") RIDGELINE.resetForDatasetSwitch();
    // Multi-omics: its per-cell maps index the previous dataset's cells, and
    // both of its panels can float in document.body beyond #tab-panels.
    if (typeof MULTIOMICS !== "undefined") MULTIOMICS.resetForDatasetSwitch();
    // Gating: its channel arrays and the GPU attribute index the previous
    // dataset's cells, and its panel floats in document.body. Closed here, so
    // no gate is ever drawn over cells it was not counted on.
    if (typeof GATING !== "undefined") GATING.resetForDatasetSwitch();
    // Vector glyphs. A tool's arrow field is anchored in the PREVIOUS dataset's
    // coordinates, and coordinates are not checkable the way a per-cell array
    // is — an array of the wrong length is caught, a lattice over the wrong
    // tissue is not. Dropped here rather than left to be noticed.
    if (typeof PVVectorGlyphs !== "undefined") PVVectorGlyphs.resetForDatasetSwitch();
    // Community tools. Registering it HERE rather than at the next Tools
    // build() is the same rule the dockable panels follow, and it binds harder:
    // a tool result is an array of one value PER CELL of the previous dataset,
    // and its floating panel lives in document.body where TABS.build()'s wipe
    // of #tab-panels never reaches. Left alone, the next dataset would open
    // with a paintable map indexed by cells that no longer exist.
    if (typeof PLUGINS !== "undefined") PLUGINS.reset();
    // Export data. It holds no per-cell result, but its panel also lives in
    // document.body beyond TABS.build()'s wipe of #tab-panels, and it names a
    // tab from a rail that is about to be rebuilt — so it closes here rather
    // than surviving into the next dataset naming a view that may not exist.
    if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT.resetForDatasetSwitch();
    // Design with it: its figure is made of the old dataset's export pictures.
    if (typeof REPORT_DESIGNER !== "undefined") REPORT_DESIGNER.resetForDatasetSwitch();
    // The Depth replay: its panel lives in document.body, beyond TABS.build()'s
    // wipe, holds per-cell curves indexed by the old cells and owns
    // PVTranscripts.depth.
    if (typeof DEPTH_REPLAY !== "undefined") DEPTH_REPLAY.resetForDatasetSwitch();
    // The minimize rail last, once every panel above has been reset: each tab
    // points at a panel element that has just been destroyed or emptied, so a
    // surviving tab would offer to reopen the previous dataset's result.
    if (typeof PANEL_RAIL !== "undefined") PANEL_RAIL.reset();
    // Same reasoning again for the Stats > Colocalization neighborhood
    // preview: the reference-cell index, its neighbor indices, and the
    // auto-picked-center cache are all dataset-specific.
    this.clearNeighborhood();
    this._clearNeighborhoodAutoReferenceCache();
    this.neighborhoodMode = "knn";
    this.neighborhoodRadius = 0;
    // Per-dataset feature caches
    this._markerCache = {};

    let meta = await apiGET(`/datasets/${name}/meta.json`);
    if (stale()) return false;
    // Atlas datasets are sharded per section (backend/atlas.py). ATLAS loads
    // the selected shards and returns a DERIVED meta whose n_cells / sections
    // / section_levels describe the current composition, so every consumer
    // below — and every tab — sees a normal multi-section dataset.
    if (typeof ATLAS !== "undefined") {
      ATLAS.resetForDatasetSwitch(meta);
      if (ATLAS.isAtlas(meta)) meta = await ATLAS.begin(name, meta);
      if (stale()) return false;
    }
    this.meta = meta;
    this.view3D = meta.spatial?.mode === "3d";
    // Rotate button: 2D only. Restore this dataset's saved angle (validated) so
    // the first paint below already renders in the remembered orientation; the
    // camera itself is framed by the fit path further down.
    this._restoreRotation2D();

    // Initialize multi-section state (all visible, no focus). For single-
    // section datasets the state is still allocated but never read because
    // the Layout button is hidden.
    const nSec = (meta.section_levels || []).length || 1;
    this.sectionVisibility = new Uint8Array(nSec);
    for (let i = 0; i < nSec; i++) this.sectionVisibility[i] = 1;

    const nameEl = document.getElementById("viewer-name");
    nameEl.textContent = meta.title || meta.name;
    nameEl.title = meta.title || meta.name;   // a narrow header clamps the name (style.css .viewer-title)
    const stats = [
      `${fmtCells(meta.n_cells)} cells`,
      meta.spatial?.mode === "none" ? "non-spatial" : meta.spatial.mode,
      meta.n_sections > 1 ? `${meta.n_sections} sections` : "",
      meta.genes ? `${fmtNum(meta.genes.n_genes)} genes` : "",
    ];
    document.getElementById("viewer-stats").textContent = "·  " + stats.filter(Boolean).join("  ·  ");

    await this._loadCellsBin();
    if (stale()) return false;
    if (meta.genes && meta.genes.n_genes > 0) {
      // An atlas has no root gene_index.json — its per-gene ranges are
      // per-shard, so ATLAS sums the loaded shards' indices into a composed
      // one (identical shape, so the Genes tab is unchanged).
      if (typeof ATLAS !== "undefined" && ATLAS.active) {
        this.geneIndex = ATLAS.buildGeneIndex();
      } else {
        // Only the packed layout is read (genecodec.js). A dataset in another
        // layout, or an index that cannot be read, opens without genes and
        // SAYS so: left silent, every gene panel would just read "No gene index
        // loaded" with nothing to tell the user why or what to do.
        let gi = null, why = null;
        try {
          gi = await apiGET(`/datasets/${meta.name}/gene_index.json`);
          GENECODEC.checkIndex(gi, `${meta.title || meta.name}: gene_index.json`);
        } catch (e) { gi = null; why = (e && e.message) || String(e); }
        if (stale()) return false;
        this.geneIndex = gi;
        this.geneIndexError = why;
        if (why) this._geneIndexNotice(why);
      }
    }
    // An atlas lists in meta.obsm_matrices only the matrices of the current
    // selection (ATLAS._composeMeta); every matrix's index is read here, so a
    // per-section one is ready once a single section is shown.
    const obsmMats = (typeof ATLAS !== "undefined" && ATLAS.active && ATLAS.atlasMeta)
      ? (ATLAS.atlasMeta.obsm_matrices || []) : (meta.obsm_matrices || []);
    for (const m of obsmMats) {
      try {
        // Same rule as convert._safe_name, which also strips leading/trailing
        // "_" (obsm "_H3K27ac" is written as obsm_H3K27ac.bin).
        const safe = (m.name || "").replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "dataset";
        const idx = await apiGET(`/datasets/${meta.name}/obsm_${safe}_index.json`);
        if (!stale()) this.obsmIndices.set(m.name, idx);
      } catch {}
      if (stale()) return false;
    }

    // Load per-dataset persisted scatter style
    this._loadStyle();

    // Wire the Polygons toggle button. Enabled only when the
    // dataset has a boundaries.bin file AND the polygon count is within the
    // client-side rendering budget. The button is otherwise disabled with an
    // explanatory tooltip.
    await this._wirePolygonsButton();
    if (stale()) return false;

    // Image pyramid + tiled segmentation polygons. Both parse their own slice
    // of meta.json and decode their tile presence bitmasks here, so that by
    // the time _fitView() runs the image bounds are known and by the time
    // repaint() runs both modules can build layers synchronously. Guarded:
    // either module may be missing from the page, and neither may ever throw
    // out into open() — a broken pyramid must not stop a dataset from opening.
    try { await this._imageTiles()?.init(meta.name, meta); }
    catch (e) { console.warn("image pyramid init failed:", e); }
    try { await this._boundaries()?.init(meta.name, meta); }
    catch (e) { console.warn("polygon tiles init failed:", e); }
    try { await this._transcripts()?.init(meta.name, meta); }
    catch (e) { console.warn("transcripts init failed:", e); }
    if (stale()) return false;
    this._wireImageButton();
    this._wireBoundariesButton();
    // Post-hoc layers: the "+" joined to Image, Boundaries and Transcripts
    // follows this dataset (enabled, or disabled with the reason behind its
    // "?"), and a job still adding a layer to it shows again.
    try { this._layerAttach()?.onDatasetOpen(meta); }
    catch (e) { console.warn("layer attach sync failed:", e); }

    // Initialize deck.gl + the tab registry
    this._initDeck();
    TABS.build(meta, this._ctx());
    this._initClipBox();
    this._renderClipBoxOverlay();
    if (typeof SECTIONS !== "undefined") { SECTIONS.init(); SECTIONS._renderPlaneOverlay(); }
    // Alluvial Plot (Stats tab) — chains onto VIEWER.onColorsChanged exactly
    // once per session (guarded internally), matching SECTIONS/VIOLIN/
    // PATHWAY_GALLERY's own init() convention. The per-dataset DOM/descriptor
    // rebuild itself happens later, inline, from the Stats tab's own build().
    if (typeof ALLUVIAL !== "undefined") ALLUVIAL.init();
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH.init();

    // Wire the floating scatter-control widget (idempotent)
    this._wireScatterControl();
    if (this._scSync) this._scSync();

    // Wire the categorical-focus header chip's clear button (idempotent)
    this._wireCategoricalFocusChip();

    // Wire the multi-section Layout button + popover (idempotent). Visibility
    // of the header button is keyed off meta.section_levels.length.
    this._wireLayoutPopover();

    // Distance Gradient is 2D-spatial only: re-evaluate the tool's OWN
    // availability predicate for this dataset, show/hide its header button and
    // close it if the new dataset no longer supports it.
    if (typeof GRADIENT !== "undefined") GRADIENT.syncAvailability(this._ctx());

    // Export data needs only an open dataset, but its header button starts
    // disabled and has to be released once one is — the same per-dataset
    // re-evaluation the line above performs for Gradient.
    if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT.syncAvailability();

    // Gating needs two channels (obsm, genes or continuous obs); its header
    // button follows the dataset the same way.
    if (typeof GATING !== "undefined") GATING.syncAvailability();

    // Atlas section strip: docked under the canvas. Mounted after TABS.build
    // so the strip's group/quality selects reflect the composition the tabs
    // were just built against.
    if (typeof ATLAS !== "undefined") {
      if (ATLAS.active) ATLAS.mount(); else ATLAS._hideStrip();
    }

    if (this.view3D) this._fit3D(); else this._fitView();
    // Coordinates, the initial fit-to-view zoom, and the viewport dimensions are
    // all known now — compute adaptive Cell Size plus the internal 2D pixel
    // safety bounds. Preserve a stored manual Cell Size; opacity overrides were
    // already restored by _loadStyle().
    this._applyAutoStyle();
    this.repaint();
    if (typeof this.onDatasetReady === "function") {
      try { this.onDatasetReady(); } catch (e) {}
    }
    this._emitLive("dataset", { reason: "open", name: meta.name, n: meta.n_cells });
    // command-center "boot-up": stagger the tab strip + bottom-right HUD dock in
    if (window.PVMotion && PVMotion.enabled) {
      PVMotion.revealStagger("#tab-strip .tab-strip-btn", { y: 0, stagger: 0.035, dur: 0.4 });
      PVMotion.revealStagger("#scale-bar, #scale-bar-3d, #scatter-control, #minimap-container", { y: 14, stagger: 0.08, dur: 0.5 });
    }
  },

  _ctx() {
    return {
      meta: this.meta,
      fields: this.fields,
      viewer: this,
      geneIndex: this.geneIndex,
      obsmIndices: this.obsmIndices,
    };
  },

  // ---- cells.bin loader ----------------------------------------------------
  async _loadCellsBin() {
    const meta = this.meta;
    // Atlas: the shards are already loaded; ATLAS concatenates them into
    // exactly the fields/positions this method would otherwise build.
    if (typeof ATLAS !== "undefined" && ATLAS.active) {
      ATLAS.fillFields(this);
      return;
    }
    const n = meta.n_cells;
    const recSize = meta.record_size;
    const r = await fetch(`/datasets/${meta.name}/cells.bin`);
    const buf = await r.arrayBuffer();
    // A newer open() replaced this.meta while the download was in flight: these
    // bytes belong to a dataset that is no longer the open one.
    if (this.meta !== meta) return;
    const dv = new DataView(buf);
    this.fields = {};
    for (const col of meta.record_layout) {
      if (col.role === "padding") continue;
      let arr;
      if      (col.dtype === "f32") arr = new Float32Array(n);
      else if (col.dtype === "u8")  arr = new Uint8Array(n);
      else if (col.dtype === "u16") arr = new Uint16Array(n);
      else if (col.dtype === "u32") arr = new Uint32Array(n);
      else continue;
      for (let i = 0; i < n; i++) {
        const off = i * recSize + col.offset;
        if      (col.dtype === "f32") arr[i] = dv.getFloat32(off, true);
        else if (col.dtype === "u8")  arr[i] = dv.getUint8(off);
        else if (col.dtype === "u16") arr[i] = dv.getUint16(off, true);
        else if (col.dtype === "u32") arr[i] = dv.getUint32(off, true);
      }
      this.fields[col.name] = arr;
    }
    // The coarser cell-type levels as per-cell fields (HIERARCHY.addLevelFields).
    if (typeof HIERARCHY !== "undefined") HIERARCHY.addLevelFields(meta, this.fields);
    // Interleaved positions
    const xs = this.fields.x, ys = this.fields.y, zs = this.fields.z;
    const pos = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      pos[i*3] = xs[i];
      pos[i*3+1] = ys[i];
      pos[i*3+2] = zs ? zs[i] : 0;
    }
    this.positions = pos;
    // 3D X/Y/Z-slab init — reuses _dataRange(), the same coordinate-range
    // helper fit-view/scale-bar/minimap/orientation-gizmo already rely on,
    // so every axis's "full" range agrees across the whole app rather than
    // each feature re-scanning coordinates independently.
    if (this.view3D) {
      const r = this._dataRange();
      this.slabs = {};
      for (const axis of SLAB_AXES) {
        const [lo, hi] = r[axis.key];
        this.slabs[axis.key] = { full: [lo, hi], min: lo, max: hi };
      }
    }
  },

  // ---- boundaries.bin loader ----------------------------------------------
  // Reads the small (~few MB up to 200 MB) boundaries.bin into typed arrays.
  // Layout (little-endian):
  //   uint32 n_polys
  //   uint32 vertex_offsets[n_polys + 1]   (vertex units; first 0, last total)
  //   float32 vertices[total_vertices * 2] (interleaved x,y)
  //   uint32 cell_idx[n_polys]             (cell row in cells.bin; sentinel 0xFFFFFFFF)
  async _loadBoundariesBin() {
    const meta = this.meta;
    if (!meta || !meta.boundaries) { this.polygons = null; return; }
    const r = await fetch(`/datasets/${meta.name}/boundaries.bin`);
    if (!r.ok) { this.polygons = null; return; }
    const buf = await r.arrayBuffer();
    const dv = new DataView(buf);
    let off = 0;
    const nPolys = dv.getUint32(off, true); off += 4;
    // vertex_offsets: n_polys + 1 uint32 entries (in vertex units)
    const vertexOffsets = new Uint32Array(buf, off, nPolys + 1);
    off += 4 * (nPolys + 1);
    const totalVertices = vertexOffsets[nPolys];
    // vertices: total_vertices * 2 float32 (interleaved x,y)
    const vertices = new Float32Array(buf, off, totalVertices * 2);
    off += 4 * totalVertices * 2;
    // cell_idx: n_polys uint32
    const cellIdx = new Uint32Array(buf, off, nPolys);
    this.polygons = { nPolys, vertexOffsets, vertices, cellIdx };
  },

  // Wire the header "Polygons" toggle button. Enables it only
  // when boundaries.bin exists AND the polygon count + file size are within
  // the client-side rendering budget. Otherwise stays disabled with an
  // explanatory tooltip.
  async _wirePolygonsButton() {
    const btn = document.getElementById("btn-polygons");
    if (!btn) return;
    const meta = this.meta;
    // Always reset state before deciding.
    this.polygonsActive = false;
    // .btn-primary, not .active: no `.btn.active` rule exists in frontend/css/,
    // so .active would not render as anything. Same convention as
    // polygon.js / gradient.js use for their own header buttons.
    btn.classList.remove("btn-primary");
    btn.classList.remove("active");
    // The tiled PGB1 product (meta.polygons) takes precedence over
    // boundaries.bin: it has LOD, culling and a decode cache instead of one
    // flat 200 MB cap. When it is present #btn-boundaries owns polygons and
    // this button is hidden outright. With neither, #btn-boundaries speaks for
    // the dataset, disabled with its tooltip: the header has one Boundaries
    // button at a time.
    if (meta && (meta.polygons || !meta.boundaries)) {
      this.polygons = null;
      btn.style.display = "none";
      btn.disabled = true;
      btn.title = "No cell boundaries in this dataset";
      btn.onclick = null;
      return;
    }
    btn.style.display = "";
    const bd = meta && meta.boundaries;
    const POLY_CAP = 500000;
    const SIZE_CAP = 200 * 1024 * 1024;
    if (bd && bd.n_polys > 0 && bd.n_polys <= POLY_CAP && (!bd.file_size || bd.file_size <= SIZE_CAP)) {
      try {
        await this._loadBoundariesBin();
      } catch (e) {
        console.warn("boundaries.bin load failed:", e);
        this.polygons = null;
      }
      if (this.polygons) {
        btn.disabled = false;
        btn.title = `Draw ${bd.n_polys} cell boundaries`;
      } else {
        btn.disabled = true;
        btn.title = "Failed to load boundaries.bin";
      }
    } else {
      btn.disabled = true;
      if (bd && (bd.n_polys > POLY_CAP || (bd.file_size && bd.file_size > SIZE_CAP))) {
        btn.title = "Too many cell boundaries to draw";
      } else {
        btn.title = "No cell boundaries in this dataset";
      }
    }
    btn.onclick = () => this.togglePolygons();
  },

  // Flip the polygon toggle and re-render. Refuses in 3D mode.
  togglePolygons() {
    if (!this.polygons) return;
    if (this.view3D) {
      this.toast("Cell boundaries are 2D only in this version", "warn");
      return;
    }
    this.polygonsActive = !this.polygonsActive;
    const btn = document.getElementById("btn-polygons");
    if (btn) btn.classList.toggle("btn-primary", this.polygonsActive);
    this.repaint();
  },

  // ---- image pyramid + tiled segmentation polygons -------------------------
  // Two independent, additive products (meta.images / meta.polygons), each
  // owned by its own module. Both are optional at RUNTIME as well as per
  // dataset: every call site here is guarded so the viewer works unchanged
  // when the script tag is missing entirely.
  _imageTiles() {
    return (typeof window !== "undefined" && window.PVImageTiles) || null;
  },
  _boundaries() {
    return (typeof window !== "undefined" && window.PVBoundaries) || null;
  },
  _transcripts() {
    return (typeof window !== "undefined" && window.PVTranscripts) || null;
  },
  // frontend/js/layerAttach.js: the "+" beside the three layer buttons.
  _layerAttach() {
    const L = (typeof window !== "undefined" && window.LAYER_ATTACH) || null;
    return L && typeof L.onDatasetOpen === "function" ? L : null;
  },

  // ---- header dropdowns (Image / Boundaries / Capture) ----------------------
  // Each button opens a small anchored menu: Image and Boundaries list what
  // the dataset offers (built from meta), Capture its two modes (static, wired
  // by captures.js). Mechanics are the Lasso shape menu's: fixed position
  // computed at open time, viewport-clamped, closed by outside click or
  // Escape. One list, read here and by app.js, so a menu cannot be opened
  // without also being one that the outside click and Escape close.
  HEADER_MENUS: [["image-layer-menu", "btn-image"],
                 ["boundaries-kind-menu", "btn-boundaries"],
                 ["capture-menu", "btn-screenshot"]],

  // The header menu that is open, as [menuId, btnId], or null.
  openHeaderMenuPair() {
    return this.HEADER_MENUS.find(([menuId]) => this._headerMenuOpen(menuId)) || null;
  },

  _menuOption(label, icon, checked, role) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pv-menu-opt";
    b.setAttribute("role", role);
    b.setAttribute("aria-checked", checked ? "true" : "false");
    const ico = document.createElement("span");
    ico.className = "material-symbols-outlined";
    ico.setAttribute("aria-hidden", "true");
    ico.textContent = icon;
    const txt = document.createElement("span");
    txt.textContent = label;
    const chk = document.createElement("span");
    chk.className = "material-symbols-outlined pv-menu-check";
    chk.setAttribute("aria-hidden", "true");
    chk.textContent = "check";
    b.append(ico, txt, chk);
    return b;
  },

  openHeaderMenu(menuId, btnId) {
    const btn = document.getElementById(btnId), menu = document.getElementById(menuId);
    if (!btn || !menu || !menu.children.length) return;
    this.closeHeaderMenus();
    menu.style.display = "flex";
    btn.setAttribute("aria-expanded", "true");
    // Position after layout so offsetWidth/Height are real; flip above the
    // button when there is no room below.
    requestAnimationFrame(() => {
      const r = btn.getBoundingClientRect();
      const mw = menu.offsetWidth, mh = menu.offsetHeight;
      let top = r.bottom + 6;
      if (top + mh > window.innerHeight - 8) top = r.top - mh - 6;
      let left = r.left;
      if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
      menu.style.top = `${Math.max(8, top)}px`;
      menu.style.left = `${Math.max(8, left)}px`;
    });
    (menu.querySelector('[aria-checked="true"]') || menu.firstElementChild)?.focus();
  },

  closeHeaderMenus(returnFocusTo) {
    for (const [menuId, btnId] of this.HEADER_MENUS) {
      const menu = document.getElementById(menuId);
      if (menu) menu.style.display = "none";
      document.getElementById(btnId)?.setAttribute("aria-expanded", "false");
    }
    if (returnFocusTo) document.getElementById(returnFocusTo)?.focus();
  },

  _headerMenuOpen(menuId) {
    const menu = document.getElementById(menuId);
    return !!menu && menu.style.display !== "none";
  },

  _toggleHeaderMenu(menuId, btnId) {
    if (this._headerMenuOpen(menuId)) this.closeHeaderMenus();
    else this.openHeaderMenu(menuId, btnId);
  },

  // Arrow-key roving focus, matching the Lasso menu. Wired once per menu
  // build; Enter/Space activate a focused <button> natively.
  _wireMenuKeys(menu) {
    menu.onkeydown = (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const opts = Array.from(menu.children);
      const idx = opts.indexOf(document.activeElement);
      const dir = e.key === "ArrowDown" ? 1 : -1;
      opts[(idx + dir + opts.length) % opts.length]?.focus();
    };
  },

  // Wire the header "Image" button. The dropdown lists "No image", every
  // image of the dataset, and a way into the Image tab, where the channels of
  // an image are picked and their levels set.
  _wireImageButton() {
    const btn = document.getElementById("btn-image");
    if (!btn) return;
    const IT = this._imageTiles();
    const ok = !!(IT && IT.available(this.meta));
    btn.classList.remove("btn-primary");
    if (!ok) {
      this.imageLayerName = null;
      btn.disabled = true;
      btn.title = "No image pyramid available for this dataset";
      btn.onclick = null;
      this._buildImageMenu();
      this._syncImageButton();
      return;
    }
    btn.disabled = false;
    // 3D datasets keep the button enabled but refuse with a toast, the same
    // way togglePolygons does — a disabled control with no explanation reads
    // as a bug.
    // Start with NO image. Opening with the dataset's default layer already
    // painted under the cells would be a strong opinion about what the reader
    // wants to see first — and on an H&E slide it would tint every cell colour
    // before they have chosen anything. The layer is one click away in the
    // Image dropdown; IT.defaultLayer records what the dataset itself
    // nominates, but it is not applied unasked.
    this.imageLayerName = null;
    btn.onclick = () => {
      if (this.view3D) { this.toast("Tissue images are 2D-only in this version", "warn"); return; }
      this._toggleHeaderMenu("image-layer-menu", "btn-image");
    };
    // Changes made in the Image tab (an image or a channel switched on or
    // off) come back through here. Registered once: onChange() drops a
    // listener it already holds, and the handler is one stable function.
    if (typeof IT.onChange === "function") {
      if (!this._imageChangeHandler) this._imageChangeHandler = (kind) => this._onImageStateChange(kind);
      IT.onChange(this._imageChangeHandler);
    }
    this._buildImageMenu();
    this._syncImageButton();
  },

  // The images the dropdown offers, as [id, label, n_channels]. A build of
  // imagetiles.js without groups offers its layers, one image each.
  _imageChoices() {
    const IT = this._imageTiles();
    if (!IT || !IT.available(this.meta)) return [];
    if (Array.isArray(IT.groups) && IT.groups.length) {
      return IT.groups.map(g => [g.id, g.label || g.id, g.kind === "fluorescence" ? g.layers.length : 0]);
    }
    return IT.layerNames().map(n => [n, IT.labelFor(n), 0]);
  },

  // Options: "No image", one row per image, then "Adjust…" into the Image tab.
  // A row shows that image ALONE (the dropdown is the quick switch); stacking
  // two images is done with the switches in the tab.
  _buildImageMenu() {
    const menu = document.getElementById("image-layer-menu");
    if (!menu) return;
    this.closeHeaderMenus();   // a dataset switch must not leave a stale menu open
    menu.innerHTML = "";
    const choices = this._imageChoices();
    if (!choices.length) return;
    const rows = [[null, "No image", "block"]].concat(choices.map(([id, label, n]) =>
      [id, n > 1 ? `${label} · ${n} channels` : label, "image"]));
    for (const [id, label, icon] of rows) {
      const opt = this._menuOption(label, icon, this.imageLayerName === id, "menuitemradio");
      opt.dataset.image = id == null ? "" : id;
      opt.onclick = () => { this.setImageLayer(id); this.closeHeaderMenus("btn-image"); };
      menu.appendChild(opt);
    }
    // Offered whenever the Image tab's module is loaded: the tab is shown for
    // exactly the datasets this menu has rows for. (TABS.built cannot be asked
    // here — the menu is built before the tab strip is.)
    if (typeof window !== "undefined" && window.PVImagePanel) {
      const adjust = this._menuOption("Adjust channels and levels…", "tune", false, "menuitem");
      adjust.removeAttribute("aria-checked");
      adjust.classList.add("pv-menu-action");
      adjust.onclick = () => { this.closeHeaderMenus(); this.openImageTab(); };
      menu.appendChild(adjust);
    }
    this._wireMenuKeys(menu);
  },

  // Open the Image tab; with nothing shown yet, it opens on the dataset's
  // default image (see PVImagePanel.onActivate).
  openImageTab() {
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built)) return;
    if (TABS.built.some(t => t.id === "image")) TABS.activate("image", this._ctx());
  },

  // Label + primary state follow what is ON so the header always says which
  // image is on screen.
  _syncImageButton() {
    const btn = document.getElementById("btn-image");
    if (!btn) return;
    const IT = this._imageTiles();
    const on = !!this.imageLayerName;
    const shown = (on && IT && typeof IT._shownGroups === "function")
      ? Array.from(IT._shownGroups(this.imageLayerName)) : (on ? [this.imageLayerName] : []);
    btn.classList.toggle("btn-primary", on);
    const name = !on ? "Image"
      : shown.length > 1 ? `${shown.length} images`
      : (IT ? IT.labelFor(this.imageLayerName) : this.imageLayerName);
    const label = btn.querySelector("span:not(.material-symbols-outlined)");
    if (label) label.textContent = name;
    if (!btn.disabled) {
      btn.title = on
        ? `Showing ${shown.length > 1 ? shown.map(id => IT.labelFor(id)).join(" + ") : name} — click to pick another image`
        : "Pick a registered tissue image";
    }
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    const menu = document.getElementById("image-layer-menu");
    if (menu) {
      for (const opt of Array.from(menu.children)) {
        if (!opt.hasAttribute("aria-checked")) continue;      // the "Adjust…" action
        const id = opt.dataset.image;
        opt.setAttribute("aria-checked", String(id === "" ? !on : shown.includes(id)));
      }
    }
  },

  // Show one image alone, or null for none. `name` is an image id; a LAYER's
  // name also works and shows its image with that channel alone.
  setImageLayer(name) {
    const IT = this._imageTiles();
    if (!IT || !IT.available(this.meta)) return;
    if (this.view3D) {
      this.toast("Tissue images are 2D-only in this version", "warn");
      return;
    }
    const known = typeof IT.groupOf === "function"
      ? !!IT.groupOf(name) : IT.layerNames().includes(name);
    if (name != null && !known) return;
    // IT.show() notifies its listeners, this viewer among them; the repaint
    // belongs to this call, not to a second one from the echo.
    this._imageSelfChange = true;
    try { this.imageLayerName = typeof IT.show === "function" ? IT.show(name) : name; }
    finally { this._imageSelfChange = false; }
    this._syncImageButton();
    this.repaint();
  },

  // PVImageTiles changed from the Image tab. "look" (colour, window, gamma,
  // opacity) is a redraw the module issues itself — nothing to do here.
  // "channels" and "stack" change which tiles are wanted, and "cells" how the
  // cells are drawn over them: a repaint.
  _onImageStateChange(kind) {
    if (this._imageSelfChange || kind === "look") return;
    const IT = this._imageTiles();
    if (!IT) return;
    if (kind === "stack") {
      this.imageLayerName = typeof IT.primary === "function" ? IT.primary() : this.imageLayerName;
      this._syncImageButton();
    }
    this.repaint();
  },

  // off → first image → … → last image → off. Kept as the programmatic cycle
  // (the menu itself calls setImageLayer directly).
  toggleImageLayer() {
    const IT = this._imageTiles();
    if (!IT || !IT.available(this.meta)) return;
    const names = this._imageChoices().map(c => c[0]);
    if (!names.length) return;
    const at = this.imageLayerName ? names.indexOf(this.imageLayerName) : -1;
    this.setImageLayer((at + 1 < names.length) ? names[at + 1] : null);
  },

  // Wire the header "Boundaries" button (tiled PGB1 polygons). Off by default:
  // at a dataset's fit zoom the whole slide is on screen and cells are a couple
  // of screen px across, where an outline carries no signal. The dropdown lists
  // one independently toggleable row per polygon kind.
  _wireBoundariesButton() {
    const btn = document.getElementById("btn-boundaries");
    if (!btn) return;
    const B = this._boundaries();
    const ok = !!(B && typeof B.available === "function" && B.available(this.meta));
    // One Boundaries button at a time: a boundaries.bin dataset has #btn-polygons.
    (btn.closest(".pv-menu-wrap") || btn).style.display = !ok && this.meta?.boundaries && !this.meta?.polygons ? "none" : "";
    this.boundariesKinds = [];
    this.boundariesLod = null;
    btn.classList.remove("btn-primary");
    btn.setAttribute("aria-pressed", "false");
    // Reset the label too: a dataset switch must not leave the previous
    // dataset's kind list ("cell + nucleus") sitting in the header.
    const label = btn.querySelector("span:not(.material-symbols-outlined)");
    if (label) label.textContent = "Boundaries";
    if (!ok) {
      btn.disabled = true;
      btn.title = "No cell boundaries in this dataset";
      btn.onclick = null;
      this._buildBoundariesMenu();
      if (this._scSync) this._scSync();
      return;
    }
    btn.disabled = false;
    btn.title = "Pick which cell boundaries to draw";
    btn.onclick = () => {
      if (this.view3D) { this.toast("Cell boundaries are 2D only in this version", "warn"); return; }
      this._toggleHeaderMenu("boundaries-kind-menu", "btn-boundaries");
    };
    this._buildBoundariesMenu();
    // The Style panel's Boundaries row is only shown while boundaries are ON,
    // and this just reset the kind list — re-sync so a dataset switch can never
    // leave the row visible over nothing.
    if (this._scSync) this._scSync();
  },

  // One checkbox row per kind: cell and nucleus are independent, and clearing
  // both is how boundaries are turned off. The menu stays open on click so
  // several kinds can be picked in one visit.
  _buildBoundariesMenu() {
    const menu = document.getElementById("boundaries-kind-menu");
    if (!menu) return;
    this.closeHeaderMenus();   // a dataset switch must not leave a stale menu open
    menu.innerHTML = "";
    const B = this._boundaries();
    if (!B || typeof B.available !== "function" || !B.available(this.meta)) return;
    for (const name of this._boundaryKindNames()) {
      const opt = this._menuOption(name, "shape_line",
                                   this.boundariesKinds.includes(name), "menuitemcheckbox");
      opt.onclick = () => {
        const kinds = this.boundariesKinds.includes(name)
          ? this.boundariesKinds.filter(k => k !== name)
          : this._boundaryKindNames().filter(k => k === name || this.boundariesKinds.includes(k));
        this.setBoundaryKinds(kinds);
      };
      menu.appendChild(opt);
    }
    this._wireMenuKeys(menu);
  },

  _boundaryKindNames() {
    const kinds = this.meta?.polygons?.kinds || [];
    return kinds.map(k => k && k.name).filter(Boolean);
  },

  // Draw exactly these polygon kinds (an empty list = boundaries off).
  setBoundaryKinds(kinds) {
    const B = this._boundaries();
    if (!B || !B.available(this.meta)) return;
    if (this.view3D) {
      this.toast("Cell boundaries are 2D only in this version", "warn");
      return;
    }
    const known = this._boundaryKindNames();
    this.boundariesKinds = known.filter(k => (kinds || []).includes(k));
    const btn = document.getElementById("btn-boundaries");
    if (btn) {
      const on = this.boundariesKinds.length > 0;
      btn.classList.toggle("btn-primary", on);
      btn.setAttribute("aria-pressed", on ? "true" : "false");
      const label = btn.querySelector("span:not(.material-symbols-outlined)");
      if (label) label.textContent = on ? this.boundariesKinds.join(" + ") : "Boundaries";
    }
    const menu = document.getElementById("boundaries-kind-menu");
    if (menu) {
      Array.from(menu.children).forEach((opt, i) => {
        opt.setAttribute("aria-checked", String(this.boundariesKinds.includes(known[i])));
      });
    }
    // Outline/Fill/Both only means something while something is drawn, so the
    // Style panel's row appears and disappears with this toggle.
    if (this._scSync) this._scSync();
    this.repaint();
  },

  // nothing → each kind alone → all kinds → nothing. Kept as the programmatic
  // cycle (the menu itself calls setBoundaryKinds directly).
  toggleBoundaries() {
    const B = this._boundaries();
    if (!B || !B.available(this.meta)) return;
    const names = this._boundaryKindNames();
    if (!names.length) return;
    const cur = this.boundariesKinds.join(",");
    const steps = names.map(n => [n]);
    if (names.length > 1) steps.push(names.slice());
    steps.push([]);
    let next = steps[0];
    for (let i = 0; i < steps.length; i++) {
      if (steps[i].join(",") === cur) { next = steps[(i + 1) % steps.length]; break; }
    }
    this.setBoundaryKinds(next);
  },

  // ---- post-hoc layers -----------------------------------------------------
  // A layer was added to the OPEN dataset (frontend/js/layerAttach.js): bring
  // its images / polygons / transcripts in without a page reload. Re-reads
  // meta.json and redoes, for the keys that changed and nothing else, what
  // open() does with them, in open()'s order: the module's init, the header
  // button and its menu, then the tab rail — rebuilt only when the set of tabs
  // changes (a first image brings the Image tab, a first table the Transcripts
  // tab), and back on the tab that was open.
  //   opts.show  "image" | "boundaries" | "transcripts": the layer to reveal
  //   opts.name  the image's name, when an image was added
  //   opts.kind  the boundary kind that was added
  // Guarded like open(): resolves false, having changed nothing, when another
  // dataset was opened (or this one again) while meta.json was in flight.
  // Otherwise resolves { changed: [meta keys], image: id shown | null }.
  async refreshLayers(opts = {}) {
    const meta = this.meta;
    if (!meta || !meta.name) return false;
    const token = this._openToken;
    const stale = () => token !== this._openToken || this.meta !== meta;
    const url = `/datasets/${meta.name}/meta.json`;
    const r = await fetch(url, { cache: "no-store" });
    if (stale()) return false;
    if (!r.ok) throw apiError(url, r.status, null);
    const fresh = await r.json();
    if (stale()) return false;
    const changed = ["images", "polygons", "transcripts"]
      .filter(k => JSON.stringify(meta[k] ?? null) !== JSON.stringify(fresh[k] ?? null));
    if (!changed.length) return { changed, image: null };

    const prevImages = new Set(this._imageChoices().map(c => c[0]));
    const prevImage = this.imageLayerName;
    const prevKinds = (this.boundariesKinds || []).slice();
    const txWasShown = !!this._transcripts()?.shown;
    // The same meta object, so every ctx and closure that holds it sees the layer.
    for (const k of changed) meta[k] = fresh[k] ?? null;

    this.holdRepaints();
    let shownImage = null;
    try {
      // Each init is synchronous behind its async signature (meta.json is in
      // hand), so nothing can open another dataset between these lines.
      if (changed.includes("images")) {
        try { await this._imageTiles()?.init(meta.name, meta); }
        catch (e) { console.warn("image pyramid init failed:", e); }
        this._wireImageButton();
      }
      if (changed.includes("polygons")) {
        try { await this._boundaries()?.init(meta.name, meta); }
        catch (e) { console.warn("polygon tiles init failed:", e); }
        this._wireBoundariesButton();
      }
      if (changed.includes("transcripts")) {
        // init() re-syncs #btn-transcripts itself.
        try { await this._transcripts()?.init(meta.name, meta); }
        catch (e) { console.warn("transcripts init failed:", e); }
      }
      this._refreshLayerTabs(changed);

      // Show what was added; what was on before stays on.
      if (changed.includes("images")) {
        const added = this._imageChoices().filter(c => !prevImages.has(c[0]));
        const named = opts.name ? added.find(c => c[1] === opts.name || c[0] === opts.name) : null;
        const pick = opts.show === "image" && added.length ? (named || added[added.length - 1])[0]
          : (prevImage && this._imageTiles()?.groupOf?.(prevImage) ? prevImage : null);
        if (pick && !this.view3D) {
          this.setImageLayer(pick);
          if (opts.show === "image") shownImage = this.imageLayerName;
        }
      }
      if (changed.includes("polygons")) {
        const known = this._boundaryKindNames();
        const kinds = prevKinds.filter(k => known.includes(k));
        if (opts.show === "boundaries" && opts.kind && known.includes(opts.kind) && !kinds.includes(opts.kind)) {
          kinds.push(opts.kind);
        }
        if (kinds.length && !this.view3D) this.setBoundaryKinds(kinds);
      }
      if (changed.includes("transcripts")) {
        const T = this._transcripts();
        if (T && T.tx) {
          // A new table has no genes picked yet: "Show all" is what puts its
          // molecules on the canvas.
          if (opts.show === "transcripts") { T.setShowAll?.(true); T.setShown?.(true); }
          else if (txWasShown) T.setShown?.(true);
        }
      }
      if (this._scSync) this._scSync();
    } finally {
      this.releaseRepaints(false);
    }
    this.repaint();
    return { changed, image: shownImage };
  },

  // The tab rail after a layer changed (see refreshLayers). A new set of tabs
  // is built again and the open one, and the one painting, restored (the
  // atlas's recompose does the same); the same set only builds again, in
  // place, the panels that show a changed layer, so no other tab loses its
  // state (and those panels never sit empty under a listener that renders
  // into them).
  _refreshLayerTabs(changed) {
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built) || !Array.isArray(TABS.registry)) return;
    const meta = this.meta, ctx = this._ctx();
    const ids = (list) => list.map(t => t.id).sort().join(",");
    const want = TABS.registry.filter(mod => !mod.visible || mod.visible(meta, ctx));
    if (ids(TABS.built) !== ids(want)) {
      const prevActive = TABS.activeId, prevPainting = TABS.paintingId;
      TABS.build(meta, ctx);
      if (prevActive && TABS.built.some(t => t.id === prevActive)) TABS.activate(prevActive, ctx);
      const t = prevPainting ? TABS.built.find(x => x.id === prevPainting) : null;
      if (t) {
        if (!t.mounted) { try { t.mod.build(t.panel, ctx); t.mounted = true; } catch (_) {} }
        if (t.mod.onActivate) { try { t.mod.onActivate(ctx); } catch (_) {} }
        TABS.markPainting(prevPainting);
      }
      return;
    }
    const panelOf = { image: "images", transcripts: "transcripts" };
    for (const t of TABS.built) {
      if (!panelOf[t.id] || !changed.includes(panelOf[t.id]) || !t.mounted) continue;
      try {
        t.mod.build(t.panel, ctx);
        if (TABS.activeId === t.id && t.mod.onActivate) t.mod.onActivate(ctx);
      } catch (e) { console.warn(`${t.id} panel rebuild failed:`, e); }
    }
  },

  // Does the loaded polygon artifact carry triangles (PGB2), i.e. can anything
  // be FILLED? typeof-guarded in both directions on purpose: a boundaries.js
  // build without fillAvailable() must degrade to "fill enabled" (its
  // artifact is whatever it is, and the layer branch there is the authority),
  // never to a permanently greyed-out control.
  _boundariesFillAvailable() {
    const B = this._boundaries();
    if (!B || typeof B.fillAvailable !== "function") return true;
    try { return B.fillAvailable() !== false; } catch (e) { return true; }
  },

  // What boundaries.js is actually asked to draw. A stored "fill"/"both" from a
  // dataset whose artifact is PGB1 (no triangles) would render nothing, so it
  // falls back to the mode that always works. The STORED value is deliberately
  // left alone — re-ingesting that dataset with triangles brings the user's
  // choice straight back.
  _boundariesModeEffective() {
    const m = BOUNDARY_MODES.includes(this.boundariesMode) ? this.boundariesMode : BOUNDARY_MODE_DEFAULT;
    return (boundaryModeNeedsFill(m) && !this._boundariesFillAvailable()) ? BOUNDARY_MODE_FALLBACK : m;
  },

  // Style-panel switch → state → persistence → repaint. Presentation only:
  // colours, camera, selection, focus and the boundary KIND list are untouched.
  setBoundariesMode(mode) {
    if (!BOUNDARY_MODES.includes(mode)) return;
    if (boundaryModeNeedsFill(mode) && !this._boundariesFillAvailable()) return;
    if (this.boundariesMode === mode) return;
    this.boundariesMode = mode;
    this._setStyleOverride("boundariesMode", mode);
    if (this._scSync) this._scSync();
    this.repaint();
  },

  // The one shared descriptor both tile modules read. Built once
  // per repaint, BEFORE any branch, so every setProps site below gets the same
  // layer objects — and therefore the same layer ids — no matter which
  // geometry the viewer is drawing.
  _tileLayerCtx(d, cs, rotM, layerOpacity, colors, hardFocusVisibility) {
    const wrap = (typeof document !== "undefined") ? document.getElementById("viewer-canvas-wrap") : null;
    return {
      d, cs, rotM, layerOpacity, colors,
      paintHash: this.paintHash,
      viewState: this.viewState,
      canvasW: (wrap && wrap.clientWidth) || 800,
      canvasH: (wrap && wrap.clientHeight) || 800,
      view3D: !!this.view3D,
      geometryMode: this.geometryMode,
      landscapeActive: !!(this.landscape && this.landscape.active),
      hardFocusVisibility: !!hardFocusVisibility,
      datasetName: this.meta?.name || null,
      meta: this.meta,
      imageLayerName: this.imageLayerName,
      // Both names carry the same array: `kinds` is what PVBoundaries reads,
      // `boundariesKinds` mirrors the viewer's own field name. Passing it
      // explicitly keeps the delegate off the VIEWER global.
      kinds: this.boundariesKinds || [],
      boundariesKinds: this.boundariesKinds || [],
      // Outline / fill / both. The EFFECTIVE mode, so a PGB1 artifact draws
      // outlines instead of nothing (see _boundariesModeEffective).
      boundariesMode: this._boundariesModeEffective(),
      // Transcripts take their palette from the theme (and blend over a light
      // ground, add light on a dark one); a theme switch already repaints.
      theme: (typeof document !== "undefined" && document.body
        && document.body.classList.contains("theme-light")) ? "light" : "dark",
    };
  },

  // Background image layers + boundary layers for the CURRENT state. Both
  // always return their full, stable id set (visibility, never omission), so
  // the arrays can be spread into every setProps branch unchanged. `[]` only
  // when the product is absent from meta or its module is not loaded.
  _bgLayers(ctx) {
    const IT = this._imageTiles();
    if (!IT || !IT.available(this.meta)) return [];
    try {
      // _suppressImagesForCapture: the Home plate is a CELL-IDENTITY icon — it
      // says what this specimen's cell types look like, at a size where a
      // histology backdrop reads as grey mush behind the colours. An image
      // layer may be on, so a thumbnail captured from the live viewer would
      // otherwise bake the H&E in. Suppressed only around the capture itself
      // (captureThumbnailIfNeeded), never as a user-visible state.
      const active = !!this.imageLayerName && !this._suppressImagesForCapture;
      return IT.buildLayers({ ...ctx, active }) || [];
    } catch (e) { console.warn("image tile layers failed:", e); return []; }
  },
  _boundaryLayers(ctx) {
    const B = this._boundaries();
    if (!B || typeof B.buildLayers !== "function" || !B.available(this.meta)) return [];
    try {
      return B.buildLayers({ ...ctx, active: (this.boundariesKinds || []).length > 0 }) || [];
    } catch (e) { console.warn("boundary tile layers failed:", e); return []; }
  },
  // Vector glyphs — the arrows a community tool's `vectors` result installs
  // (frontend/js/vectorglyphs.js). Same delegate shape as the two above, and
  // spread into every setProps site for the same reason. Unlike the image
  // TileLayer this module owns no GPU-resident cache, so returning [] costs
  // only a lattice pass over buffers that are already built.
  _vectorGlyphLayers(ctx) {
    const M = (typeof PVVectorGlyphs !== "undefined") ? PVVectorGlyphs : null;
    if (!M || typeof M.buildLayers !== "function" || !M.available(this.meta)) return [];
    try { return M.buildLayers(ctx) || []; }
    catch (e) { console.warn("vector glyph layers failed:", e); return []; }
  },
  // Transcripts (pv-tx-all + pv-tx-g-<gene>). Same delegate shape; the module
  // keeps its decoded buffers and the pyramid TileLayer keeps its tile cache,
  // so this is O(1) per repaint. Suppressed around a thumbnail capture only.
  _transcriptLayers(ctx) {
    const T = this._transcripts();
    if (!T || typeof T.buildLayers !== "function" || !T.available(this.meta)) return [];
    try { return T.buildLayers({ ...ctx, active: !this._suppressTranscriptsForCapture }) || []; }
    catch (e) { console.warn("transcript layers failed:", e); return []; }
  },
  // Transcripts' Cells Show/Dim/Hide: a factor on the cell layers' opacity,
  // 1 whenever no transcript is on screen.
  _transcriptCellFactor(ctx) {
    const T = this._transcripts();
    if (!T || typeof T.cellOpacityFactor !== "function" || this._suppressTranscriptsForCapture) return 1;
    try {
      const f = T.cellOpacityFactor({ ...ctx, active: true });
      return Number.isFinite(f) ? Math.max(0, Math.min(1, f)) : 1;
    } catch (e) { return 1; }
  },
  // The Image tab's Cells Show/Dim/Hide: a factor on the cell layers' opacity,
  // 1 whenever no image is on screen.
  _imageCellFactor(ctx) {
    const IT = this._imageTiles();
    if (!IT || typeof IT.cellOpacityFactor !== "function" || this._suppressImagesForCapture) return 1;
    try {
      const f = IT.cellOpacityFactor({ ...ctx, active: !!this.imageLayerName });
      return Number.isFinite(f) ? Math.max(0, Math.min(1, f)) : 1;
    } catch (e) { return 1; }
  },
  // Cells Dim also greys the cell colours (a categorical hue would compete
  // with the dots): props to spread onto each cell layer, or null — always
  // null for Show, Hide and whenever no transcript is on screen.
  _transcriptCellMute(ctx) {
    const T = this._transcripts();
    if (!T || typeof T.cellMuteProps !== "function" || this._suppressTranscriptsForCapture) return null;
    try { return T.cellMuteProps({ ...ctx, active: true }) || null; } catch (e) { return null; }
  },
  // The same onto layers another module built (the boundary tiles). clone()
  // keeps each layer's data identity, so nothing re-tesselates or re-uploads.
  _withCellMute(layers, mute) {
    if (!mute || !layers.length) return layers;
    return layers.map(l => (l && typeof l.clone === "function") ? l.clone(mute) : l);
  },

  // ---- Gating (frontend/js/gating.js) ---------------------------------------
  // While a gate is live the cell layer carries the two gating channels as one
  // instanced vec2 attribute and the gate itself as uniforms (GATING's
  // LayerExtension): the gated cells keep their painted colour and the rest
  // dim ON THE GPU, so a gate drag never rebuilds the colour buffer above.
  // null whenever the panel is shut or has no channels yet, and then every
  // cell layer below is exactly as it is without a gate.
  _gateCellProps(ctx) {
    if (typeof GATING === "undefined" || typeof GATING.cellLayerProps !== "function") return null;
    try { return GATING.cellLayerProps(ctx) || null; } catch (e) { return null; }
  },
  // Extension props for a cell layer: the Transcripts mute and the gate can
  // both be live, and each spreads its own `extensions`, so the two lists are
  // joined rather than one overwriting the other.
  _cellExtensionProps(mute, gate) {
    let out = gate
      ? { ...(mute || {}), ...gate.props, extensions: [...((mute && mute.extensions) || []), ...gate.extensions] }
      : { ...(mute || {}) };
    // 3D cells only: the Split View portal's bounded perspective point sizes (an exact no-op at
    // strength 0 — see _portalSizeExtension). Always on the layer so a transition never rebuilds it.
    if (this.view3D) {
      const ext = _portalSizeExtension(typeof deck !== "undefined" ? deck : null);
      if (ext) out = { ...out, extensions: [...(out.extensions || []), ext] };
    }
    return out;
  },
  // The two main cell layers, under either id: GATING suffixes the id while a
  // gate is live, because deck.gl 9.0.36 runs an extension's initializeState
  // (where the gate attribute is registered) only when a layer is created.
  _isCellLayerId(id) {
    const base = String(id || "").split("~")[0];
    return base === "cells-2d" || base === "cells-3d";
  },
  // One gate drag frame: re-issue the gated cell layer with the new uniforms.
  // Same data object, same attributes, so deck.gl diffs the props and redraws —
  // no colour buffer, no attribute upload (see ARCHITECTURE.md, "Gating").
  // Returns false when no gated layer is on screen; the caller then repaints.
  refreshGateLayers() {
    if (!this.deck || typeof GATING === "undefined" || typeof GATING.uniformProps !== "function") return false;
    const layers = this.deck.props && this.deck.props.layers;
    if (!Array.isArray(layers)) return false;
    const suffix = GATING.LAYER_SUFFIX;
    const props = GATING.uniformProps();
    let hit = false;
    const next = layers.map(l => {
      if (!l || typeof l.id !== "string" || !l.id.endsWith(suffix) || !this._isCellLayerId(l.id)) return l;
      hit = true;
      return l.clone(props);
    });
    if (hit) this.deck.setProps({ layers: next });
    return hit;
  },

  // repaint() is NOT called on pan/zoom (onViewStateChange only stores the
  // state and debounces the overlays), and the image TileLayer refreshes
  // itself on viewport change. The polygon tiles cannot: PVBoundaries owns
  // tile selection and LOD, so it needs an explicit, debounced nudge — and
  // viewChanged() must return false when neither the tile set nor the LOD
  // moved, otherwise every pan would rebuild every layer.
  _scheduleBoundaryRepaint() {
    if (!(this.boundariesKinds || []).length) return;
    const B = this._boundaries();
    if (!B || typeof B.viewChanged !== "function") return;
    const wrap = (typeof document !== "undefined") ? document.getElementById("viewer-canvas-wrap") : null;
    const w = (wrap && wrap.clientWidth) || 800;
    const h = (wrap && wrap.clientHeight) || 800;
    let changed = false;
    try { changed = !!B.viewChanged(this.viewState, w, h); } catch (e) { return; }
    if (!changed || this._boundaryRepaintToken) return;
    this._boundaryRepaintToken = setTimeout(() => {
      this._boundaryRepaintToken = null;
      if ((this.boundariesKinds || []).length) this.repaint();
    }, 100);
  },

  // Resolve a boundary-tile pick to a canonical cell row. Prefers an explicit
  // resolver on PVBoundaries; otherwise reads the decoded tile's own `ids`
  // stream out of its cache, keyed off the layer id
  // (pv-bnd-<kind>-<lod>-<tx>_<ty>). Wrapped because the second path depends
  // on that module's internal cache shape — if it ever changes, this must
  // degrade to "no cell", never throw into a hover handler.
  _boundaryCellIndex(layerId, index) {
    const B = this._boundaries();
    if (!B || !Number.isInteger(index) || index < 0) return -1;
    try {
      if (typeof B.cellIndexForPick === "function") {
        const v = B.cellIndexForPick(layerId, index);
        return Number.isInteger(v) ? v : -1;
      }
      // pv-bnd- is the PathLayer (outline), pv-bndf- the SolidPolygonLayer
      // (fill). Both index the SAME per-tile polygon order, so one pattern and
      // one `ids` lookup serve both.
      const m = /^pv-bndf?-(.+)-(\d+)-(\d+)_(\d+)$/.exec(layerId);
      if (!m) return -1;
      const tiles = B._tiles;
      if (!tiles || typeof tiles.get !== "function") return -1;
      const tile = tiles.get(`${m[1]}/${m[2]}/${m[3]}_${m[4]}`);
      const ids = tile && tile.ids;
      if (!ids || index >= ids.length) return -1;
      return ids[index];
    } catch (e) { return -1; }
  },

  // Screenshot / thumbnail gate: every async tile of both products settled.
  // Raising useDevicePixels resizes the drawing buffer, which changes which
  // tiles the layers want, so the single onAfterRender gate is not sufficient
  // on its own — it fires on the frame that still shows blank or stale tiles.
  async _waitForTilesIdle(ms = 8000) {
    const jobs = [];
    const IT = this._imageTiles();
    const B = this._boundaries();
    if (IT && typeof IT.waitIdle === "function") jobs.push(IT.waitIdle(ms));
    if (B && typeof B.waitIdle === "function") jobs.push(B.waitIdle(ms));
    const T = this._transcripts();
    if (T && typeof T.waitIdle === "function") jobs.push(T.waitIdle(ms));
    if (!jobs.length) return;
    try { await Promise.all(jobs); } catch (e) {}
  },

  // ---- gene fetch ----------------------------------------------------------
  // A dataset whose gene index did not load (open()): the reason, in the app's
  // toast, held long enough to be read and taken down when another dataset
  // opens. For a dataset in another layout it says to convert it again
  // (GENECODEC.checkIndex).
  _geneIndexNotice(why) {
    const msg = `Genes not loaded: ${why}`;
    console.warn("[viewer] " + msg);
    if (typeof toast === "function") this._geneIndexToast = toast(msg, "err", { timeout: 15000 }) || null;
    else this.toast(msg, "err", 15000);
  },

  async fetchGene(name) {
    if (!this.geneIndex) return null;
    let idx = this.geneIndex.genes.indexOf(name);
    if (idx < 0) {
      // Case-insensitive fallback so mouse data with Title-case symbols
      // still resolves when the user types or pastes UPPER-case.
      if (!this.geneIndex._lcMap) {
        this.geneIndex._lcMap = new Map();
        for (let i = 0; i < this.geneIndex.genes.length; i++)
          this.geneIndex._lcMap.set(this.geneIndex.genes[i].toLowerCase(),
                                    { name: this.geneIndex.genes[i], i });
      }
      const hit = this.geneIndex._lcMap.get(name.toLowerCase());
      if (!hit) return null;
      name = hit.name; idx = hit.i;
    }
    if (this.geneCache.has(name)) return this.geneCache.get(name);
    // Atlas: one ranged fetch per loaded shard, merged into a single sparse
    // vector over composed cell indices (see ATLAS.fetchGene).
    if (typeof ATLAS !== "undefined" && ATLAS.active) {
      const token = ATLAS._reqToken;
      const got = await ATLAS.fetchGene(name, token);
      if (!got || token !== ATLAS._reqToken) return null;
      const vec = this._tagGeneVector({ name, indices: got.indices, values: got.values,
                    max: this.geneIndex.max_counts[idx],
                    unmeasured: this._geneUnmeasuredSections(idx) });
      if (this.geneCache.size >= 32) {
        this.geneCache.delete(this.geneCache.keys().next().value);
      }
      this.geneCache.set(name, vec);
      return vec;
    }
    // Stash the geneIndex + meta name locally — they may be nulled by a
    // concurrent open() if the user switches datasets mid-fetch.
    const gi = this.geneIndex;
    const dsName = this.meta?.name;
    const offset = gi.offsets[idx], length = gi.lengths[idx], nnz = gi.nnz[idx];
    // A gene with no entry has an empty block: nnz 0 AND length 0. One without
    // the other is a broken index (backend/genecodec.py refuses it too), never
    // an empty gene.
    if ((length === 0) !== (nnz === 0)) {
      throw new Error(`${dsName}: gene_index.json gives gene ${name} ${nnz} entries with a ${length}-byte block`);
    }
    if (length === 0 && nnz === 0) {
      const vec = this._tagGeneVector({ name, indices: new Uint32Array(), values: new Float32Array(), max: 0,
                    unmeasured: this._geneUnmeasuredSections(idx) });
      this.geneCache.set(name, vec);
      return vec;
    }
    // One Range: the gene's whole block in the packed layout (genecodec.js).
    const r = await fetch(GENECODEC.countsUrl(dsName, gi),
      { headers: { Range: `bytes=${offset}-${offset+length-1}` } });
    // If the user switched datasets while this fetch was in flight, bail.
    if (this.geneIndex !== gi) return null;
    if (!r.ok) throw new Error(`${dsName}: gene_counts.bin HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    if (this.geneIndex !== gi) return null;
    // A server that ignores Range answers 200 with the whole file.
    const slice = buf.byteLength === length ? buf : buf.slice(offset, offset+length);
    const { indices, values } = GENECODEC.decode(slice, nnz, gi.value_dtype);
    const vec = this._tagGeneVector({ name, indices, values, max: gi.max_counts[idx],
                  unmeasured: this._geneUnmeasuredSections(idx) });
    if (this.geneCache.size >= 32) { const k = this.geneCache.keys().next().value; this.geneCache.delete(k); }
    this.geneCache.set(name, vec);
    return vec;
  },

  // meta.genes.transform: the stored values are not counts — the import took
  // every gene through CP10K and / or log1p, or the file held them normalised
  // already (in_file; CPM, a log of base 2 and the like: meta.genes.values,
  // backend/expression.py). This is the one place that says what follows for a
  // vector, and everything that displays a gene reads it from the vector. None
  // of these keys exists without a transform, and every reader then falls
  // back to treating the stored values as counts.
  //   logOf(v)     the log value the app displays for stored v: v itself when it
  //                is stored in log, so nothing is logged twice
  //   linearOf(v)  stored v on the linear scale (expm1, or 2^v - 1 for base 2)
  //   logMax       logOf of the gene's largest value, the [0, 1] normaliser
  //   scale        how a stored value maps to the colour ramp ("linear" if in log)
  //   logLabel, logUnit         what a log display shows: `log1p CP10K(Epcam)`,
  //                             `log2(CPM(Epcam)+1)` for a base-2 log of CPM
  //   valueLabel, valueUnit     what the stored value is: `CP10K(Epcam)`
  //   linearUnit                what a linear display shows: `CP10K`, `CPM`, else `counts`
  //   fmt(v)       a stored value for reading: four significant digits
  _tagGeneVector(vec) {
    const tr = this.meta && this.meta.genes && this.meta.genes.transform;
    if (!tr || !(tr.cp10k || tr.log1p)) return vec;
    const n = vec.name;
    const base2 = !!tr.log1p && (tr.log_base === 2 || tr.log_base === "2");
    const ts = Number(tr.target_sum) || 1e4;
    const U = !tr.cp10k ? "" : (ts === 1e4 ? "CP10K" : (ts === 1e6 ? "CPM" : "normalised"));
    vec.logOf = tr.log1p ? (v) => v : Math.log1p;
    vec.linearOf = !tr.log1p ? (v) => v : (base2 ? (v) => Math.pow(2, v) - 1 : Math.expm1);
    vec.logMax = vec.logOf(vec.max || 0) || 1;
    vec.scale = tr.log1p ? "linear" : "log1p";
    vec.logUnit = base2 ? `log2(${U || "counts"}+1)` : (U ? `log1p ${U}` : "log1p");
    vec.logLabel = base2 ? `log2(${U || "counts"}(${n})+1)` : (U ? `log1p ${U}(${n})` : `log1p(${n})`);
    vec.valueUnit = tr.log1p ? vec.logUnit : U;
    vec.valueLabel = tr.log1p ? vec.logLabel : `${U}(${n})`;
    vec.linearUnit = U || "counts";
    vec.fmt = (v) => String(+(+v).toPrecision(4));
    return vec;
  },

  // ---- genes a section did not measure ---------------------------------------
  // A dataset joining sections of different gene panels keeps the UNION of the
  // genes, and each such section lists the genes it lacks as
  // `meta.sections[k].unmeasured_genes` (indices into geneIndex.genes; see
  // backend/atlas.py). The sparse vector fetchGene returns holds nothing for
  // those cells — exactly like a measured zero — so every vector carries
  // `unmeasured`, and everything that reads a gene asks these helpers which
  // cells have no reading at all. `unmeasured` is null whenever every section
  // on screen measured the gene: the common case, which costs nothing.

  // Uint8Array over section codes (the values of fields.section_idx): 1 where
  // that section of the CURRENT view did not measure gene index `g`. null when
  // every shown section measured it. The derived atlas meta's sections are
  // the composition's, so this follows whatever the atlas shows.
  _geneUnmeasuredSections(g) {
    const secs = this.meta?.sections || [];
    let out = null;
    for (const s of secs) {
      const miss = s.unmeasured_genes;
      if (!miss || !miss.length || !this._nmSet(miss).has(g)) continue;
      if (!out) {
        let top = secs.length;
        for (const t of secs) top = Math.max(top, (Number(t.index) | 0) + 1);
        out = new Uint8Array(top);
      }
      out[Number(s.index) | 0] = 1;
    }
    return out;
  },
  // One Set per unmeasured list, kept as long as the list itself (the atlas's
  // derived sections share their parent's arrays, so recomposing reuses it).
  _nmSet(list) {
    if (!this._nmSets) this._nmSets = new WeakMap();
    let set = this._nmSets.get(list);
    if (!set) { set = new Set(list); this._nmSets.set(list, set); }
    return set;
  },

  // (i) => true where cell i's section did not measure the gene of `vec` (a
  // fetchGene vector), or null when no shown cell lacks it — callers keep their
  // fast path for that case.
  geneUnmeasuredTest(vec) {
    const u = vec && vec.unmeasured;
    const sec = this.fields && this.fields.section_idx;
    if (!u || !sec) return null;
    return (i) => u[sec[i]] === 1;
  },

  // Dense Float32Array(n_cells) of a gene vector: `map(value)` (the raw value
  // when omitted) where the cell's section measured the gene and it was seen,
  // 0 where it was measured and not seen, NaN where it was NOT MEASURED.
  // NaN is the "no value" every readout in the app already skips (cellgrid,
  // lens, paintValues).
  geneDense(vec, map) {
    const n = this.meta?.n_cells || 0;
    const out = new Float32Array(n);
    const idx = vec.indices, val = vec.values;
    if (map) for (let k = 0; k < idx.length; k++) out[idx[k]] = map(val[k]);
    else for (let k = 0; k < idx.length; k++) out[idx[k]] = val[k];
    const u = vec.unmeasured, sec = this.fields && this.fields.section_idx;
    if (u && sec) for (let i = 0; i < n; i++) if (u[sec[i]] === 1) out[i] = NaN;
    return out;
  },

  // {measured, total, missing: [section labels]} — how many of the CURRENT
  // view's sections measured gene `nameOrIndex`. `visibleOnly` counts only the
  // sections the Layout popover shows. total is 0 for a dataset without
  // sections, and missing is empty whenever measured === total.
  geneCoverage(nameOrIndex, visibleOnly) {
    const gi = this.geneIndex;
    const g = typeof nameOrIndex === "number" ? nameOrIndex
      : (gi && gi.genes ? gi.genes.indexOf(nameOrIndex) : -1);
    const secs = this.meta?.sections || [];
    const vis = this.sectionVisibility;
    let total = 0, measured = 0;
    const missing = [];
    for (const s of secs) {
      const code = Number(s.index) | 0;
      if (visibleOnly && vis && vis.length > code && vis[code] === 0) continue;
      total++;
      const miss = s.unmeasured_genes;
      if (g >= 0 && miss && miss.length && this._nmSet(miss).has(g)) {
        missing.push(s.label || s.section_id || `section ${code}`);
      } else measured++;
    }
    return { measured, total, missing };
  },

  // Does any section of this view lack any gene? Gates the "measured in k of
  // n sections" notes so a single-panel dataset shows none of them.
  genePanelsDiffer() {
    return (this.meta?.sections || []).some(s => s.unmeasured_genes && s.unmeasured_genes.length);
  },

  // Uint8Array over geneIndex.genes: 1 for a gene some section of the view did
  // not measure. null when every section measured every gene. For analyses
  // that score a gene SET per cell (pathway module scores): a set must be the
  // same in every section, or each section's score means something else.
  // Cached per view (an atlas recompose installs a new meta object).
  genePartialMask() {
    const meta = this.meta, gi = this.geneIndex;
    if (!meta || !gi || !gi.genes) return null;
    if (this._partialMaskFor === meta && this._partialMaskGi === gi) return this._partialMask;
    let mask = null;
    for (const s of meta.sections || []) {
      const miss = s.unmeasured_genes;
      if (!miss || !miss.length) continue;
      if (!mask) mask = new Uint8Array(gi.genes.length);
      for (const g of miss) if (g >= 0 && g < mask.length) mask[g] = 1;
    }
    this._partialMaskFor = meta; this._partialMaskGi = gi; this._partialMask = mask;
    return mask;
  },

  // Called after a repaint whose set of visible sections differs from the last
  // one's — what a legend's "Not measured" entry depends on. Idempotent per fn.
  onSectionVisibility(fn) {
    if (typeof fn !== "function") return;
    if (!this._sectionVisibilityListeners) this._sectionVisibilityListeners = new Set();
    this._sectionVisibilityListeners.add(fn);
  },

  // ---- obsm channel fetch --------------------------------------------------
  async fetchObsmChannel(matrixName, channel) {
    const idx = this.obsmIndices.get(matrixName); if (!idx) return null;
    const ci = idx.channels.indexOf(channel); if (ci < 0) return null;
    const key = `${matrixName}|${channel}`;
    if (this.obsmCache.has(key)) return { vals: this.obsmCache.get(key), index: idx, ci };
    let vals;
    if (typeof ATLAS !== "undefined" && ATLAS.active) {
      // An atlas reads the channel from its shards, for the cells of the
      // current composition. ATLAS.recompose clears this cache; a read that a
      // recomposition overtook is dropped rather than cached under a key the
      // new composition would find.
      const version = ATLAS.version;
      vals = await ATLAS.fetchObsmChannel(matrixName, ci);
      if (!vals || ATLAS.version !== version) return null;
    } else {
      const offset = idx.offsets[ci], length = idx.lengths[ci];
      const safe = matrixName.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "dataset";
      const r = await fetch(`/datasets/${this.meta.name}/obsm_${safe}.bin`,
        { headers: { Range: `bytes=${offset}-${offset+length-1}` } });
      const buf = await r.arrayBuffer();
      const slice = buf.byteLength === length ? buf : buf.slice(offset, offset+length);
      vals = new Float32Array(slice);
    }
    if (this.obsmCache.size >= 16) { const k = this.obsmCache.keys().next().value; this.obsmCache.delete(k); }
    this.obsmCache.set(key, vals);
    return { vals, index: idx, ci };
  },

  // ---- embedding loader / geometry switcher --------------------------------
  // Fetch embedding_<safe>.csv (2 cols: x,y; one row per cell ordered as
  // cells.bin). Returns Float32Array(n*3) where missing-coord rows are NaN.
  async fetchEmbedding(name) {
    if (this.embedPositions.has(name))
      return { positions: this.embedPositions.get(name),
               hasCoord: this.embedHasCoord.get(name) };
    // Atlas: shards store embeddings as interleaved f32 (embedding_<name>.bin)
    // rather than the CSV convert.py writes — a multi-million-cell atlas
    // would be a text file of hundreds of MB parsed line by line.
    if (typeof ATLAS !== "undefined" && ATLAS.active) {
      const xy = await ATLAS.fetchEmbedding(name);
      if (!xy) return null;
      const n = this.meta.n_cells;
      const positions = new Float32Array(n * 3);
      const has = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const x = xy[i * 2], y = xy[i * 2 + 1];
        if (Number.isFinite(x) && Number.isFinite(y)) {
          positions[i * 3] = x; positions[i * 3 + 1] = y; has[i] = 1;
        } else {
          positions[i * 3] = NaN; positions[i * 3 + 1] = NaN;
        }
      }
      this.embedPositions.set(name, positions);
      this.embedHasCoord.set(name, has);
      return { positions, hasCoord: has };
    }
    const safe = name.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "dataset";
    const r = await fetch(`/datasets/${this.meta.name}/embedding_${safe}.csv`);
    if (!r.ok) return null;
    const text = await r.text();
    const lines = text.split(/\r?\n/);
    const n = this.meta.n_cells;
    const positions = new Float32Array(n * 3);
    const has = new Uint8Array(n);
    // Skip header line if present
    let start = 0;
    if (lines[0] && /^\s*[a-zA-Z]/.test(lines[0])) start = 1;
    for (let i = 0; i + start < lines.length && i < n; i++) {
      const ln = lines[i + start];
      if (!ln) continue;
      const parts = ln.split(",");
      if (parts.length < 2) continue;
      const x = parseFloat(parts[0]);
      const y = parseFloat(parts[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        positions[i*3] = NaN; positions[i*3+1] = NaN; positions[i*3+2] = 0;
        continue;
      }
      positions[i*3] = x; positions[i*3+1] = y; positions[i*3+2] = 0;
      has[i] = 1;
    }
    this.embedPositions.set(name, positions);
    this.embedHasCoord.set(name, has);
    return { positions, hasCoord: has };
  },

  // Switch the viewer's geometry. Re-inits deck.gl (2D Ortho for embeddings
  // even when the dataset is otherwise 3D). Paint function is preserved.
  // Remembered camera per geometry, so switching Spatial -> UMAP -> Spatial
  // returns to the view the user had rather than refitting every time. Keyed
  // by dataset AND, for an embedding, by which embedding: a camera fitted to
  // one UMAP means nothing in another. Cleared in open() with the rest of the
  // per-dataset state.
  _cameraMemoKey(mode, embedName) {
    const ds = this.meta ? this.meta.name : "_";
    return mode === "embedding" ? `${ds}|embedding|${embedName || ""}`
                                : `${ds}|spatial`;
  },
  _rememberCamera() {
    if (!this.viewState || this.landscape.active) return;
    const key = this._cameraMemoKey(this.geometryMode, this.embedName);
    (this._cameraMemo || (this._cameraMemo = new Map())).set(key, this.viewState);
  },

  async setGeometry(mode, embedName) {
    // Snapshot the camera we are LEAVING before anything replaces it.
    this._rememberCamera();
    if (mode === "embedding") {
      const got = await this.fetchEmbedding(embedName);
      if (!got) { console.warn(`embedding ${embedName} not found`); return; }
      if (!this.positionsSpatial) this.positionsSpatial = this.positions;
      // Y IS NEGATED ON PURPOSE. The 2D view is an OrthographicView with
      // flipY:true — screen y grows DOWNWARD — which is correct for spatial
      // coordinates, because those come from an image whose row 0 is the top.
      // An embedding has no such convention: UMAP/t-SNE coordinates are plotted
      // with y growing UP (scanpy, matplotlib), and the mini-inset already
      // draws them that way (embedinset.js: py = H - ...). Rendering the raw
      // coordinates through flipY:true would mirror the full view against both
      // the inset and the original embedding.
      // Negating here (never in fetchEmbedding, whose cached array is the
      // untouched source the inset reads) puts both views in the embedding's
      // own orientation, and every consumer downstream — fit, lasso, hover,
      // minimap, capture — keeps reading one consistent positions array.
      const src = got.positions;
      const flipped = new Float32Array(src.length);
      for (let i = 0; i < src.length; i += 3) {
        flipped[i]     = src[i];
        flipped[i + 1] = -src[i + 1];
        flipped[i + 2] = src[i + 2];
      }
      this.positions = flipped;
      this.embedName = embedName;
      this.geometryMode = "embedding";
      // Force 2D for embeddings.
      this._wasView3D = this._wasView3D ?? this.view3D;
      this.view3D = false;
    } else {
      // back to spatial
      if (this.positionsSpatial) this.positions = this.positionsSpatial;
      this.positionsSpatial = null;
      this.embedName = null;
      this.geometryMode = "spatial";
      if (this._wasView3D !== undefined) { this.view3D = this._wasView3D; this._wasView3D = undefined; }
    }
    this._initDeck();
    // Restore the camera this geometry was last left at, if there is one;
    // otherwise fit. _initDeck() has just built a fresh
    // Deck with a default initialViewState, so the restore is applied through
    // setProps the same way exitLandscape() re-applies its saved camera.
    const memo = this._cameraMemo
      && this._cameraMemo.get(this._cameraMemoKey(this.geometryMode, this.embedName));
    if (memo) {
      this.viewState = memo;
      try { this.deck.setProps({ initialViewState: memo }); } catch (e) { this._fitView(); }
    } else {
      this._fitView();
    }
    // Cell Size lives in DATA units, and an embedding's units are nothing like
    // the spatial ones — a UMAP spans ~20 units where a section spans tens of
    // thousands. Without recomputing here, the spatial radius would carry
    // straight into the embedding and every point would render pinned to
    // radiusMaxPixels, with the slider's whole travel above the clamp. Must run
    // AFTER _fitView, since the auto size is derived from the projected
    // neighbour spacing at the fitted zoom.
    this._applyAutoStyle();
    this.repaint();
    // The overview inset keeps its OWN layout and is not re-projected here —
    // it only needs to restate which colouring it is following now that the
    // main view has moved. See EMBEDINSET.onMainGeometryChanged.
    if (typeof EMBEDINSET !== "undefined") EMBEDINSET.onMainGeometryChanged?.();
    // Positions were swapped, and a remembered camera is restored through
    // setProps without passing the overlay fan-out — say both at once.
    this._emitLive("dataset", { reason: "geometry", name: this.meta?.name, n: this.meta?.n_cells });
  },

  // ---- coloring ------------------------------------------------------------
  // `label` (optional) names a paint that no tab owns — an assistant
  // figure's layer — for describePaint(); a tab's own paint never passes one.
  setPaint(tabId, fn, label) {
    this.paintTabId = tabId;
    this.paintFn = fn;
    this.paintLabel = (typeof label === "string" && label) ? label : null;
    this.paintHash++;
    this.repaint();
    TABS.markPainting(tabId);
  },

  // ---- the values behind a paint ------------------------------------------
  // A paint function turns a cell index into a colour, and nothing downstream
  // can turn a colour back into the number it encodes — a colormap is not
  // invertible once alpha, focus dimming and clamping have been applied. So a
  // tab that paints ONE number per cell (a gene, a continuous column, an obsm
  // channel, a pathway score) attaches that number to the function it hands
  // to setPaint, and paintValues() reads it back for whatever is painting NOW.
  // Attached to the function rather than stored on the tab, so every path
  // that restores an earlier paint (flashCellType, exitLandscape, an atlas
  // recompose) restores its values with it and a stale answer is unreachable.
  //
  //   desc = { key, label, unit, values: Float32Array(n_cells) (NaN = none),
  //            lo, hi   — the colour scale's domain,
  //            scale    — "linear" | "log1p", how the scale maps values,
  //            ramp     — optional (t in [0,1]) => [r,g,b], the scale itself,
  //            zero     — optional, what a 0 means ("not detected") }
  tagPaintValues(fn, desc) {
    if (typeof fn === "function" && desc && desc.values) this._paintValueTags.set(fn, desc);
    return fn;
  },
  paintValues() {
    const fn = this.paintFn;
    if (typeof fn !== "function" || !this.meta) return null;
    const d = this._paintValueTags.get(fn);
    if (!d || !d.values || d.values.length !== this.meta.n_cells) return null;
    return d;
  },

  // ---- LIVE bus emitters (frontend/js/live.js) -------------------------------
  // Alongside the single-slot hooks and the synchronous overlay fan-out, not
  // instead of them. LIVE.emit returns at once when nobody listens, and the
  // payloads below are built lazily at flush, so a session without a live
  // panel pays a Map lookup per event.
  _emitLive(topic, payload) {
    if (typeof LIVE !== "undefined") LIVE.emit(topic, payload);
  },
  // The data rectangle the canvas shows, from the same pure 2D maths the
  // overlays use (unprojectToData: rotation-aware, current viewState — never
  // deck's viewport, which lags a frame). null where "in view" is not a
  // rectangle: 3D and the Landscape's tilted orbit.
  liveViewPayload() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const width = wrap?.clientWidth || 0, height = wrap?.clientHeight || 0;
    let rect = null;
    if (!this.view3D && !this.landscape.active && this.viewState && width > 0 && height > 0) {
      const d = [width, height];
      const c = [this.unprojectToData(0, 0, d), this.unprojectToData(width, 0, d),
                 this.unprojectToData(0, height, d), this.unprojectToData(width, height, d)];
      rect = {
        x0: Math.min(c[0][0], c[1][0], c[2][0], c[3][0]), x1: Math.max(c[0][0], c[1][0], c[2][0], c[3][0]),
        y0: Math.min(c[0][1], c[1][1], c[2][1], c[3][1]), y1: Math.max(c[0][1], c[1][1], c[2][1], c[3][1]),
      };
    }
    return {
      viewState: this.viewState, width, height, rect,
      view3D: !!this.view3D, landscape: !!this.landscape.active,
      geometry: this.geometryMode, embedName: this.embedName, rotation: this.rotation2D || 0,
    };
  },
  _liveHoverPayload() {
    const info = this._liveHoverInfo;
    // deck reports a pointer that left the canvas as x = y = -1.
    if (!info || !(info.x >= 0) || !(info.y >= 0)) return { index: null, sx: null, sy: null, x: null, y: null };
    const index = Number.isInteger(info.index) && info.index >= 0 ? info.index : null;
    const xy = (!this.view3D && !this.landscape.active) ? this.unprojectToData(info.x, info.y) : null;   // at flush, before any write
    return { index, sx: info.x, sy: info.y, x: xy ? xy[0] : null, y: xy ? xy[1] : null };
  },

  // A zero value on either focus-opacity control means "not rendered", not
  // merely an RGBA entry with alpha 0. This distinction matters for deck.gl
  // geometry layers: transparent points/columns/polygons can still enter the
  // depth or picking pipeline. Non-zero values keep the ordinary alpha path,
  // including very small values — there is deliberately no visibility
  // threshold above exactly zero.
  _categoricalFocusUsesHardVisibility() {
    const focus = this.categoricalFocus;
    if (!focus || (this.meta && focus.datasetKey !== this.meta.name)) return false;
    if (!this.fields?.[focus.field]) return false;
    const focusedOp = Number(this.style.focusedCellsOpacity ?? 1.0);
    const otherOp = Number(this.style.otherCellsOpacity ?? 0.2);
    return focusedOp <= 0 || otherOp <= 0;
  },

  // Does the CELL layer need a compact render list rather than the full
  // binary population? True for every rule that means "this cell is not
  // rendered at all", as opposed to "this cell is dimmed":
  //
  //   * a categorical focus with an exact zero on either opacity control, and
  //   * an active slab selection — Box or Depth from Surface alike. Cells
  //     outside the slab get alpha 0, which alone leaves them in the deck.gl
  //     layer where they can still take part in depth and picking; the
  //     compaction reads the FINAL colour buffer, so it removes them whether
  //     or not a focus is active.
  //
  // Membership and activity are NOT re-derived: _anyActiveSlabSelection()
  // remains the one definition of "a slab is restricting anything", and it is
  // already 3D-only and mode-aware (it delegates to SURFACE_DEPTH.anyActive()
  // in Depth-from-Surface mode), so both shapes are covered by this one call.
  //
  // Ordinary dimming with any non-zero opacity deliberately does NOT land
  // here: those cells are still drawn, so compacting them away would change
  // what the user sees.
  _cellLayerUsesHardVisibility() {
    return this._categoricalFocusUsesHardVisibility() || this._anyActiveSlabSelection();
  },

  // Compact canonical cell indices whose FINAL composed alpha is non-zero.
  // Called for the hard-visibility cases only (see
  // _cellLayerUsesHardVisibility); ordinary dimming retains the fast binary
  // full-population layer. Because _buildColors() has already applied slab,
  // section, embedding-validity, categorical-focus, Lasso and highlight
  // visibility, reading the final alpha makes this one list automatically the
  // correct INTERSECTION of every one of those rules — which is why adding a
  // new hard filter needs no new set logic here, only a new reason to run.
  _compactVisibleCellIndices(colors) {
    const n = this.meta?.n_cells || 0;
    let count = 0;
    for (let i = 0; i < n; i++) if (colors[i*4+3] > 0) count++;
    const out = new Uint32Array(count);
    let w = 0;
    for (let i = 0; i < n; i++) if (colors[i*4+3] > 0) out[w++] = i;
    return out;
  },

  repaint() {
    if (this._repaintHold > 0) { this._repaintOwed = true; return; }
    if (!this.deck || !this.fields) return;
    const colors = this._buildColors();
    // Cache + notify BEFORE branching on layer type so every repaint — no
    // matter which geometry it renders — updates the one shared buffer
    // linked views (UMAP mini-inset) read instead of recomputing colors.
    this._lastColors = colors;
    if (typeof this.onColorsChanged === "function") {
      try { this.onColorsChanged(); } catch (e) {}
    }
    // "paint" fires on a new paint FUNCTION, whichever path installed it —
    // setPaint, or a restore that writes paintFn directly (flashCellType,
    // exitLandscape) — and not on a visibility-only repaint.
    if (this.paintFn !== this._livePaintFn) {
      this._livePaintFn = this.paintFn;
      this._emitLive("paint", { paintTabId: this.paintTabId, paintHash: this.paintHash });
    }
    // Which sections are VISIBLE decides whether a gene legend needs its "Not
    // measured" entry (a hidden section's missing genes are not on screen).
    // Every visibility path ends in a repaint, so the change is noticed here.
    const visSig = this.sectionVisibility ? this.sectionVisibility.join("") : "";
    if (visSig !== this._nmVisSig) {
      this._nmVisSig = visSig;
      for (const fn of this._sectionVisibilityListeners || []) {
        try { fn(); } catch (e) { console.warn("section visibility listener failed:", e); }
      }
    }
    const d = deck;
    const s = this.style;
    // While a categorical focus is pinned (Cell Types, Niches, or Cats), the
    // two per-cell opacity multipliers baked into the color buffer above
    // (focusedCellsOpacity/otherCellsOpacity) are the ONLY opacity control
    // in effect — the deck.gl layer-level opacity is forced to 1.0 so it
    // can never silently re-multiply on top of them (which would make the
    // sliders' numeric labels inaccurate and could produce a confusing
    // brightness jump). style.opacity itself is left completely untouched
    // here — it's simply not the active knob while focus is pinned, and
    // reverts to being used the instant focus clears.
    const layerOpacity = (this.categoricalFocus !== null && this.categoricalFocus !== undefined) ? 1.0 : s.opacity;
    const cs = d.COORDINATE_SYSTEM ? d.COORDINATE_SYSTEM.CARTESIAN : undefined;
    // Shared 2D presentation-rotation matrix for EVERY data-space layer built
    // below (cells, selection/neighborhood outlines, segmentation polygons).
    // null in 3D and at 0°, so those paths carry no model matrix; when set,
    // deck rotates the geometry and inverts it for picking automatically.
    const rotM = this._rotationModelMatrix();
    // Alpha=0 alone is insufficient for deck.gl geometry: transparent objects
    // may still participate in depth testing/picking and appear as dark or
    // light artifacts. Lasso already uses a compact canonical-index list in
    // the view modes where it is a hard filter. A categorical focus with an
    // exact zero-opacity control goes one step further and compacts from the
    // FINAL color buffer, automatically intersecting focus with Lasso and all
    // other existing visibility rules. _cellIndexFromPick maps compact picks
    // back to their original cell index for downstream interactions.
    // Exactly the modes where _buildColors zeroes the non-selected alpha —
    // one shared predicate, because a mismatch here is what would leave those
    // alpha-0 cells in the layer as the pale artifacts described above. That is
    // the embedding view only: in both spatial views the non-selected cells
    // are recolored rather than hidden, so they legitimately stay in the
    // full-population layer and no compaction applies.
    const lassoSubsetActive = !!this._selectionMask && this._lassoHidesUnselected();
    const lassoRenderIndices = lassoSubsetActive ? this._selectionIndices : null;
    // Kept focus-only on purpose: it is what the tile, boundary-polygon and
    // Expression Landscape paths below take, and all three are 2D-only while a
    // slab is 3D-only (_anyActiveSlabSelection returns false unless view3D).
    // Widening it there would be a no-op at best.
    const hardFocusVisibility = this._categoricalFocusUsesHardVisibility();
    // The CELL layer's rule is the broader one — focus-zero OR an active slab.
    const cellHardVisibility = this._cellLayerUsesHardVisibility();
    const cellRenderIndices = cellHardVisibility
      ? this._compactVisibleCellIndices(colors)
      : lassoRenderIndices;
    const compactCellLayer = cellRenderIndices !== null;
    // Background image tiles + segmentation-boundary tiles, built ONCE here,
    // before any branch, and spread into every setProps site below. Two
    // reasons this cannot move into the branches:
    //   1. repaint() reconciles deck.gl layers BY ID. A branch that omits
    //      pv-img-<layer> finalizes that TileLayer, which destroys the whole
    //      tile cache and every GPU texture with it. Both modules therefore
    //      return their complete, stable id set every time and express state
    //      through `visible`, never through omission.
    //   2. this._lastColors / onColorsChanged() above must still run first, so
    //      nothing here may early-return.
    const _tileCtx = this._tileLayerCtx(d, cs, rotM, layerOpacity, colors, hardFocusVisibility);
    const bgLayers = this._bgLayers(_tileCtx);
    // Cells Show/Dim/Hide from the Transcripts tab — only while transcripts
    // are on screen, and only on the 2D cell geometry. Dim is a lower opacity
    // AND a grey ramp (cellMute, spread onto every cell layer; null = as
    // painted).
    // ... and from the Image tab, while an image is on screen: the same three
    // choices, as opacity only (the cells keep their colours over a picture).
    const cellFactor = this._transcriptCellFactor(_tileCtx) * this._imageCellFactor(_tileCtx);
    const cellOpacity = layerOpacity * cellFactor;
    const cellMute = this._transcriptCellMute(_tileCtx);
    // The live gate, if the Gating panel has one (see _gateCellProps). Only the
    // two main cell layers below take it; null leaves both ungated.
    const gateCell = this._gateCellProps(_tileCtx);
    // The segmentation tiles are painted from the same cell colours, so they
    // follow the choice too — a fill left opaque under 'Hide' would draw every
    // cell at full strength. Outlines are 1 px rims that cannot bury the dots:
    // Dim only greys them, Hide removes them with the rest of the cells.
    const bndOpacity = (_tileCtx.boundariesMode === "outline" && cellFactor > 0) ? layerOpacity : cellOpacity;
    const boundaryLayers = this._withCellMute(this._boundaryLayers(cellFactor === 1 ? _tileCtx
      : { ..._tileCtx, layerOpacity: bndOpacity }), cellMute);
    // Arrows go ON TOP of both the cells and the boundaries: they are an
    // annotation of the field, and anything drawn over them would break the
    // one thing they encode, which is direction.
    const arrowLayers = this._vectorGlyphLayers(_tileCtx);
    // Transcripts go above the cells and the boundaries (molecules are what
    // the user is reading there), still below the arrows. Built once and
    // spread into every branch for the same id-persistence reason as above;
    // their own `visible` hides them in 3D, landscape and embedding.
    const txLayers = this._transcriptLayers(_tileCtx);
    let layer;
    // ---- Expression Landscape (2.5D) — GPU-instanced extruded columns -------
    // Cells become ColumnLayer prisms: base X/Y from this.positions (the
    // ORIGINAL spatial coords, never mutated), fill from the same _buildColors()
    // buffer (categorical color + focus/visibility), elevation from the one
    // active normalized height buffer (gene expression). No 2D rotation applies
    // (the OrbitView camera provides orientation). Returns early like the other
    // dedicated paths. 2D-only; a 3D dataset never enters landscape mode.
    if (this.landscape.active && !this.view3D && d.ColumnLayer) {
      const L = this.landscape;
      const radius = L.columnWidth || this._landscapeDefaultWidth();
      const hasGene = !!(L.gene && L.heights && L.status === "ready");
      // bgLayers ride along INVISIBLE here (see PVImageTiles.buildLayers): the
      // 2.5D landscape runs an OrbitView, but dropping the ids would finalize
      // the TileLayers and force a full re-download on the way back out.
      const layers = [...bgLayers];

      // ---- Smooth Landscape: local Gaussian-weighted MEAN expression -----
      // A continuous triangulated surface. Category colour is a discrete
      // majority vote per grid cell painted with the EXISTING palette entry;
      // because each triangle's three vertices carry one colour, the GPU
      // interpolates a constant and category colours can never blend.
      if (hasGene && L.mode === "smooth" && d.SimpleMeshLayer) {
        const mesh = this._ensureLandscapeSmooth(colors);
        if (mesh && mesh.vertexCount > 0) {
          layers.push(new d.SimpleMeshLayer({
            id: "cells-landscape-smooth",
            data: this._LS_MESH_DATUM,
            mesh: { attributes: {
              positions: { value: mesh.positions, size: 3 },
              COLOR_0:   { value: mesh.colors, size: 4, normalized: true },
            } },
            _instanced: false,
            getPosition: this._LS_ORIGIN_ACCESSOR,
            // simple-mesh-layer-vs computes
            //     vColor = vec4(colors * instanceColors.rgb, instanceColors.a)
            // so the per-instance getColor is a MULTIPLIER over the mesh's own
            // COLOR_0. Its default is [0,0,0,255], which zeroes every channel
            // and renders the whole surface black. White is the identity
            // multiplier — it exposes the palette colours already in the mesh
            // and is not a palette change of any kind.
            getColor: this._LS_WHITE,
            material: false,          // unlit — colours render exactly as authored
            pickable: true,
            opacity: layerOpacity,
            coordinateSystem: cs,
            updateTriggers: { mesh: [L._smoothSig] },
          }));
          // Selection / focus states cannot be drawn faithfully on aggregated
          // polygons, so the original category-coloured cells stay available as
          // a lightweight overlay for exactly those states — their colours are
          // untouched, only their size is reduced.
          const P = this._packLandscape(colors, hardFocusVisibility);
          if (this._landscapeOverlayActive()) {
            layers.push(new d.ScatterplotLayer({
              id: "cells-landscape-overlay",
              data: { length: P.nc + P.nz, attributes: {
                getPosition: { value: this._lsConcatPos(P), size: 3 },
                getFillColor: { value: this._lsConcatCol(P), size: 4 },
              } },
              radiusUnits: "common",
              getRadius: this._landscapeSpacing() * this._LS_ZERO_PT_FRAC,
              billboard: false, pickable: false, opacity: layerOpacity,
              coordinateSystem: cs,
              updateTriggers: { getFillColor: [this.paintHash] },
            }));
          }
          layers.push(...txLayers, ...arrowLayers);
          this.deck.setProps({ layers });
          this._updateScaleBar(); this._updateMinimap(); this._renderNeighborhoodOverlay();
          return;
        }
      }

      // ---- Cells: the exact per-cell view (default) ----------------------
      // TWO disjoint layers, so every valid cell has exactly ONE representation:
      //  • columns — expression-positive cells (plus anomalous cells at height
      //    0)
      //  • points  — zero-expression cells at the baseline, same colour and
      //    same visibility rules, clearly smaller than any column
      const P = this._packLandscape(colors, hardFocusVisibility);
      const attrs = {
        getPosition: { value: P.cPos, size: 3 },
        getFillColor: { value: P.cCol, size: 4 },
      };
      let getElevation, elevationScale;
      if (hasGene) {
        attrs.getElevation = { value: P.cEl, size: 1 };   // already contrast-shaped
        getElevation = undefined;
        elevationScale = this._landscapeMaxHeight() * (L.multiplier || 1);
      } else {
        getElevation = this._landscapeNeutralHeight();    // constant, all cells equal
        elevationScale = 1;
      }
      layers.push(new d.ColumnLayer({
        id: "cells-landscape",
        data: { length: P.nc, attributes: attrs },
        ...(getElevation !== undefined ? { getElevation } : {}),
        diskResolution: 6,
        radius,
        radiusUnits: "common",
        elevationScale,
        extruded: true,
        material: false,
        pickable: true,
        opacity: layerOpacity,
        coordinateSystem: cs,
        updateTriggers: { getFillColor: [this.paintHash], getElevation: [L._geneHash, hasGene, this._lsContrast()] },
      }));
      if (hasGene && P.nz > 0 && d.ScatterplotLayer) {
        layers.push(new d.ScatterplotLayer({
          id: "cells-landscape-zero",
          data: { length: P.nz, attributes: {
            getPosition: { value: P.zPos, size: 3 },
            getFillColor: { value: P.zCol, size: 4 },
          } },
          radiusUnits: "common",
          getRadius: this._landscapeSpacing() * this._LS_ZERO_PT_FRAC,
          // The default landscape camera frames the whole specimen, where a
          // 0.18-spacing disc is well under one pixel, and the points would
          // read as a dark haze. A one-pixel floor keeps them legible ground.
          // Size only — no colour, opacity or palette changes, and columns
          // still dominate because they rise off the baseline.
          radiusMinPixels: this._LS_ZERO_PT_MIN_PX,
          billboard: false,            // lies flat at the baseline, reads as ground
          pickable: true,
          opacity: layerOpacity,
          coordinateSystem: cs,
          updateTriggers: { getFillColor: [this.paintHash] },
        }));
      }
      layers.push(...txLayers, ...arrowLayers);
      this.deck.setProps({ layers });
      this._updateScaleBar();
      this._updateMinimap();
      this._renderNeighborhoodOverlay();
      return;
    }
    // ---- Density — GPU-smoothed measured expression or cell density --------
    // Genes: the scientific input is the SAME sparse measured-expression
    // vector used by Raw. Types: every visible cell of the cell types the
    // legend shows weighs 1. A single reusable Float32 weight per cell is
    // rebuilt on repaint so cells hidden by the shared visibility pipeline do
    // not contribute. HeatmapLayer performs the spatial kernel aggregation on
    // the GPU with SUM semantics:
    //   D(x,y) = Σ weight_i · K(distance((x,y), cell_i), radius)
    // This is a view-only smoothing operation — no imputation, mutation, or
    // persistence of per-cell values.
    if (this.density && !this.view3D && d.HeatmapLayer
        && (this.geneDensity.vector || this.geneDensity.category)) {
      const D = this.geneDensity;
      const weights = D.category ? this._buildCategoryDensityWeights(colors)
        : this._buildGeneDensityWeights(colors);
      // The Types density has a colormap of its own; Genes reads GENE_CMAP's.
      const cmapId = D.category ? D.category.cmap : undefined;
      const colorRange = [];
      // HeatmapLayer accepts a discrete color range and interpolates between
      // its entries. Sample it from GENE_CMAP, the same canonical LUT Raw and
      // the sidebar legend use, so changing the selector cannot make the
      // viewer and legend disagree.
      // (Transcripts' Cells Dim greys it: HeatmapLayer's shader has no colour
      // hook, so the ramp is muted here instead.)
      for (let k = 0; k <= 8; k++) {
        let c = GENE_CMAP.color(k / 8, cmapId);
        if (cellMute) c = this._transcripts().muteColor(c, cellMute);
        colorRange.push([c[0], c[1], c[2], 255]);
      }
      const positions = this.positions;
      // HeatmapLayer is an AGGREGATION layer: it bins getPosition() output in
      // world space and renders a screen-aligned texture, so deck.gl never
      // applies `modelMatrix` to that aggregation pass — passing rotM here
      // would silently do nothing, leaving the density image unrotated while
      // the cells, overlays, scale bar, minimap and thumbnail all followed the
      // shared angle. The presentation rotation must therefore be baked into
      // the positions the layer aggregates, using the SAME shared transform
      // (_rot, derived from VIEWER.rotation2D) every other path uses — never a
      // second angle owned by the density code.
      // The rotation constants are resolved ONCE here, not per cell: _rot()
      // internally calls _rotCenter() -> _dataRange(), which is an uncached
      // O(n) scan, so invoking it inside the accessor would make aggregation
      // O(n^2) and the density layer would never finish drawing. Same angle,
      // same centre, same formula as _rot — only hoisted out of the hot loop.
      let rotDens = null;
      if (!this.view3D && this.rotation2D) {
        const a = this._rotAngleRad();
        const [rcx, rcy] = this._rotCenter();
        rotDens = { c: Math.cos(a), s: Math.sin(a), cx: rcx, cy: rcy };
      }
      layer = new d.HeatmapLayer({
        id: "cells-gene-density",
        // HeatmapLayer is a CompositeLayer whose GPU aggregation pass owns
        // internal `positions`/`weights` attributes. The binary-data shortcut
        // used by ScatterplotLayer does not propagate correctly through the
        // vendored deck.gl v9 composite path (it produces an empty texture on
        // a Metal backend). Indexed accessors still keep `data`
        // allocation-free and let deck.gl build exactly those internal
        // attributes once per update.
        data: { length: this.meta.n_cells },
        getPosition: (_, info) => {
          const i = info.index * 3;
          if (!rotDens) return [positions[i], positions[i+1], positions[i+2]];
          const dx = positions[i] - rotDens.cx, dy = positions[i+1] - rotDens.cy;
          return [rotDens.cx + rotDens.c * dx - rotDens.s * dy,
                  rotDens.cy + rotDens.s * dx + rotDens.c * dy,
                  positions[i+2]];
        },
        getWeight: (_, info) => weights[info.index],
        aggregation: "SUM",
        radiusPixels: (D.category ? D.category.radiusPixels : D.radiusPixels)
          || this._geneDensityAutoRadiusPixels(),
        intensity: 1,
        threshold: 0.02,
        colorRange,
        opacity: cellOpacity,
        pickable: false,
        coordinateSystem: cs,
        // No modelMatrix: it is inert on this layer (see above) and leaving it
        // set would double-apply the rotation if a future deck.gl honours it.
        updateTriggers: {
          getPosition: [this.positions, this.rotation2D],
          getWeight: [D._geneHash, this.paintHash],
          colorRange: [GENE_CMAP.id, cmapId],
        },
      });
      // A density sums expression, so a section that did not measure the gene
      // would simply look empty — the same picture as "measured, none seen".
      // Its visible cells are drawn as points in the not-measured grey beneath
      // the heatmap instead (it has no weight there to cover them).
      const nmLayer = D.vector
        ? this._densityNotMeasuredLayer(d, colors, D.vector, s, cs, rotM, cellOpacity) : null;
      // HeatmapLayer aggregates in world space and renders a screen-aligned
      // texture, so it sits ABOVE the image and BELOW the boundaries.
      this.deck.setProps({ layers: [...bgLayers, ...(nmLayer ? [nmLayer] : []), layer,
                                    ...boundaryLayers, ...txLayers, ...arrowLayers] });
      this._updateScaleBar();
      this._updateMinimap();
      this._renderNeighborhoodOverlay();
      return;
    }
    // Polygon mode. When toggled ON, render cells as filled polygons via
    // SolidPolygonLayer. 2D only (3D is refused). Color comes from the same
    // _buildColors() Uint8Array(n*4) the scatter path uses; we look up
    // cellIdx[i] per polygon.
    // Auxiliary cell outlines — thin white rings, ~1-2 screen pixels, stable
    // under zoom (radiusUnits:'pixels'). IMPLEMENTATION NOTE: ScatterplotLayer's
    // native stroked/getLineColor/getLineWidth with lineWidthUnits:'pixels' —
    // deck.gl's own documented API for exactly this use case — is not used:
    // in this app's vendored deck.gl build, combining lineWidthUnits:'pixels'
    // with any non-default getLineWidth silently blanks the ENTIRE layer (fill
    // included). Every rendering path here uses a different technique
    // instead: a SEPARATE, small overlay layer containing only the
    // selected+visible cells (never the full dataset), drawn as flat-white
    // circles at a slightly larger pixel radius, positioned BEFORE
    // (underneath) the real per-cell colors — only a thin ring peeks out
    // around each one.
    const OUTLINE_HALO_PX = 1.5;
    // Light theme's canvas background is a pale cream, not pure white — a
    // flat white ring is nearly invisible against it.
    // Add a thin, subtle dark edge just outside the white ring in that case
    // only; dark theme's near-black background already gives the white ring
    // full contrast on its own, so no second layer is drawn there.
    const outlineIsLight = document.body.classList.contains("theme-light");
    const OUTLINE_EDGE_PX = 0.75;
    if (this.polygonsActive && this.polygons && !this.view3D && d.SolidPolygonLayer) {
      const polys = this.polygons;
      const nPolys = polys.nPolys;
      const vertexOffsets = polys.vertexOffsets;
      const vertices = polys.vertices;
      const cellIdx = polys.cellIdx;
      // SolidPolygonLayer with _normalize: false expects per-polygon arrays of
      // [x, y] vertex pairs. We pass an integer index as `data` and resolve
      // the ring lazily in getPolygon — the geometry is static, so deck.gl
      // caches the result and only re-runs getFillColor when paintHash bumps.
      const data = { length: nPolys, attributes: {} };
      const nCells = this.meta.n_cells;
      // Polygon data objects are polygon indices rather than cell indices.
      // Build the equivalent compact polygon list only for hard focus
      // visibility, using the same final alpha buffer as every cell layer.
      // Invalid/unmapped polygons are omitted as well: their fill was already
      // alpha 0 and there is no useful canonical cell to pick.
      let polygonRenderIndices = null;
      if (hardFocusVisibility) {
        let visiblePolys = 0;
        for (let i = 0; i < nPolys; i++) {
          const ci = cellIdx[i];
          if (ci !== 0xFFFFFFFF && ci < nCells && colors[ci*4+3] > 0) visiblePolys++;
        }
        polygonRenderIndices = new Uint32Array(visiblePolys);
        let w = 0;
        for (let i = 0; i < nPolys; i++) {
          const ci = cellIdx[i];
          if (ci !== 0xFFFFFFFF && ci < nCells && colors[ci*4+3] > 0) polygonRenderIndices[w++] = i;
        }
      }
      const compactPolygonLayer = polygonRenderIndices !== null;
      const polygonIndex = (datum, ctx) => compactPolygonLayer ? datum : ctx.index;
      // KNOWN LIMITATION: auxiliary cell outlines are not implemented for
      // polygon mode. SolidPolygonLayer's own stroked/getLineWidth path
      // risks the same blank-render failure as ScatterplotLayer's (both share
      // the vendored bundle's line-width machinery), so the layer stays
      // stroked:false.
      layer = new d.SolidPolygonLayer({
        id: "cells-polygons",
        data: compactPolygonLayer ? polygonRenderIndices : { length: nPolys },
        _normalize: false,
        filled: true,
        stroked: false,
        pickable: true,
        coordinateSystem: cs,
        modelMatrix: rotM,   // segmentation polygons rotate with the point layer
        opacity: cellOpacity,
        getPolygon: (datum, ctx) => {
          const i = polygonIndex(datum, ctx);
          const o0 = vertexOffsets[i];
          const o1 = vertexOffsets[i + 1];
          const ring = new Array(o1 - o0);
          for (let j = 0; j < (o1 - o0); j++) {
            ring[j] = [
              vertices[(o0 + j) * 2],
              vertices[(o0 + j) * 2 + 1],
            ];
          }
          return ring;
        },
        getFillColor: (datum, ctx) => {
          const i = polygonIndex(datum, ctx);
          const ci = cellIdx[i];
          if (ci === 0xFFFFFFFF || ci >= nCells) {
            return [0, 0, 0, 0];
          }
          return [
            colors[ci * 4],
            colors[ci * 4 + 1],
            colors[ci * 4 + 2],
            colors[ci * 4 + 3],
          ];
        },
        updateTriggers: {
          getPolygon: [polygonRenderIndices],
          getFillColor: [this.paintHash, polygonRenderIndices],
        },
        ...(cellMute || {}),
      });
      // boundaries.bin fills, drawn over the image. The tiled PGB1
      // product is mutually exclusive with this branch (_wirePolygonsButton
      // hides #btn-polygons when meta.polygons exists), so no boundary layers
      // here — only the image ids, which must never be dropped.
      this.deck.setProps({ layers: [...bgLayers, layer, ...txLayers, ...arrowLayers] });
      this._updateScaleBar();
      this._updateMinimap();
      this._renderNeighborhoodOverlay();
      return;
    }
    // Auxiliary per-cell outline overlays — Lasso does not participate here:
    // its selected population is expressed through visibility plus the SVG
    // region boundary, while Colocalization and Alluvial keep their
    // independent white cell halos.
    const neighborOutlineIdx = this._neighborhoodOutlineIdx || [];
    const alluvialOutlineIdx = this._alluvialOutlineIdx || [];
    // "Thin" ring set = neighbors ∪ Alluvial highlight. The reference cell
    // is deliberately NOT in
    // neighborOutlineIdx (see _buildColors()) — it gets its own separate,
    // wider ring below instead.
    let thinOutlineIdx;
    if (neighborOutlineIdx.length || alluvialOutlineIdx.length) {
      thinOutlineIdx = Array.from(new Set([...neighborOutlineIdx, ...alluvialOutlineIdx]));
    } else {
      thinOutlineIdx = [];
    }
    const showReferenceRing = this._neighborhoodReferenceVisible
      && this._colocalizationPreviewActive()
      && this._neighborhoodPreviewVisible
      && this.neighborhoodReferenceIndex != null;
    const referenceOutlineIdx = showReferenceRing ? [this.neighborhoodReferenceIndex] : [];
    // getPosition indexes directly into the existing `this.positions` buffer
    // (no subset copy of the dataset) for whichever idx array is passed in.
    // radiusPx is the ACTUAL on-screen radius of the main cells (already
    // resolved to pixels by the caller — accounting for zoom and any
    // min/maxPixels clamp) so the ring sits flush against the real point
    // edge at any zoom level, not just at one particular radius setting.
    const buildOutlineLayer = (radiusPx, idxArray, id, color, extraRadiusPx) => {
      const positions = this.positions;
      return new d.ScatterplotLayer({
        id,
        data: { length: idxArray.length },
        getPosition: (_, ctx) => {
          const ci = idxArray[ctx.index];
          return [positions[ci*3], positions[ci*3+1], positions[ci*3+2]];
        },
        getFillColor: color,
        radiusUnits: "pixels",
        getRadius: radiusPx + extraRadiusPx,
        stroked: false,
        pickable: false,
        // The ring sits UNDER its cell, so a dimmed cell over a full-strength
        // ring would read as a white disc: it fades with the cells (and is not
        // built at all under Hide, below). 1 outside the Transcripts choice.
        opacity: cellFactor,
        coordinateSystem: cs,
        modelMatrix: rotM,   // rings rotate with the cells (null in 3D / at 0°)
        updateTriggers: { getPosition: [this.paintHash], getRadius: [this.paintHash] },
      });
    };
    // Builds the (1 or 2, theme-dependent) outline layers for a given index
    // array + halo width, in back-to-front draw order. Called once for the
    // combined thin set, and again (with a wider halo) for the single
    // neighborhood reference cell — see REFERENCE_HALO_PX below.
    const REFERENCE_HALO_PX = OUTLINE_HALO_PX + 1.5; // slightly thicker than neighbor/Alluvial rings
    const buildOutlineLayerSet = (radiusPx, idxArray, haloPx, idPrefix) => {
      if (!idxArray.length) return [];
      const out = [];
      if (outlineIsLight) {
        out.push(buildOutlineLayer(radiusPx, idxArray, `${idPrefix}-edge`, [40, 40, 48, 200], haloPx + OUTLINE_EDGE_PX));
      }
      out.push(buildOutlineLayer(radiusPx, idxArray, idPrefix, [255, 255, 255, 255], haloPx));
      return out;
    };
    const buildOutlineLayers = (radiusPx) => [
      ...buildOutlineLayerSet(radiusPx, thinOutlineIdx, OUTLINE_HALO_PX, "cells-outline"),
      ...buildOutlineLayerSet(radiusPx, referenceOutlineIdx, REFERENCE_HALO_PX, "cells-outline-ref"),
    ];
    if (this.view3D) {
      // PointCloudLayer renders unshaded points. Material is disabled so
      // user palette colors aren't darkened by Lambertian shading. pointSize
      // is in pixels — we map the Style widget's radius (with the same ×2
      // multiplier the 2D path applies) so the slider feels consistent.
      const mainPointPx = Math.max(1, s.radius * 2);
      // Both tile products are 2D-only, so both arrays are invisible (images)
      // or empty (boundaries) here — carried anyway so no id ever disappears.
      const layers = [...bgLayers];
      // pointSize is PointCloudLayer's own "diameter-like" convention — half
      // of it is the equivalent on-screen radius buildOutlineLayer expects.
      if (thinOutlineIdx.length || referenceOutlineIdx.length) layers.push(...buildOutlineLayers(mainPointPx / 2));
      layers.push(new d.PointCloudLayer({
        id: "cells-3d" + (gateCell ? gateCell.suffix : ""),
        data: compactCellLayer ? cellRenderIndices : { length: this.meta.n_cells, attributes: {
          getPosition: { value: this.positions, size: 3 },
          getColor:    { value: colors,        size: 4 },
          ...(gateCell ? { getGateXY: gateCell.attribute } : {}),
        }},
        ...(compactCellLayer ? {
          getPosition: (cellIndex) => [
            this.positions[cellIndex*3],
            this.positions[cellIndex*3+1],
            this.positions[cellIndex*3+2],
          ],
          getColor: (cellIndex) => [
            colors[cellIndex*4], colors[cellIndex*4+1],
            colors[cellIndex*4+2], colors[cellIndex*4+3],
          ],
          ...(gateCell ? { getGateXY: gateCell.accessor } : {}),
        } : {}),
        sizeUnits: "pixels",
        pointSize: mainPointPx,
        opacity: layerOpacity,
        pickable: true,
        material: false,
        coordinateSystem: cs,
        updateTriggers: {
          getColor: [this.paintHash],
          getPosition: [cellRenderIndices],
          ...(gateCell ? { getGateXY: [gateCell.version, cellRenderIndices] } : {}),
        },
        ...this._cellExtensionProps(null, gateCell),
      }));
      layers.push(...boundaryLayers);
      layers.push(...txLayers);
      layers.push(...arrowLayers);
      this.deck.setProps({ layers });
      this._updateScaleBar();
      this._updateMinimap();
      this._renderNeighborhoodOverlay();
      return;
    } else {
      // getRadius is in "common" (data-space) units, scaled to screen pixels
      // by the current zoom (deck.gl: 1 data unit -> 2^zoom px — same
      // conversion _updateScaleBar() uses), THEN clamped to
      // [radiusMinPixels, radiusMaxPixels] — replicate that exact clamp here
      // so the outline ring sits flush against the real on-screen edge
      // rather than assuming the un-clamped data-space value.
      const zoomScale = Math.pow(2, this.viewState?.zoom ?? 0);
      const screenRadiusPx = Math.min(s.maxPx, Math.max(s.minPx, s.radius * 2 * zoomScale));
      // Draw order: tissue image, then outline halos, then the cells, then the
      // segmentation boundaries on top.
      const layers = [...bgLayers];
      if ((thinOutlineIdx.length || referenceOutlineIdx.length) && cellFactor > 0) layers.push(...buildOutlineLayers(screenRadiusPx));
      layers.push(new d.ScatterplotLayer({
        id: "cells-2d" + (gateCell ? gateCell.suffix : ""),
        data: compactCellLayer ? cellRenderIndices : { length: this.meta.n_cells, attributes: {
          getPosition:  { value: this.positions, size: 3 },
          getFillColor: { value: colors,        size: 4 },
          ...(gateCell ? { getGateXY: gateCell.attribute } : {}),
        }},
        ...(compactCellLayer ? {
          getPosition: (cellIndex) => [
            this.positions[cellIndex*3],
            this.positions[cellIndex*3+1],
            this.positions[cellIndex*3+2],
          ],
          getFillColor: (cellIndex) => [
            colors[cellIndex*4], colors[cellIndex*4+1],
            colors[cellIndex*4+2], colors[cellIndex*4+3],
          ],
          ...(gateCell ? { getGateXY: gateCell.accessor } : {}),
        } : {}),
        radiusUnits: "common",
        getRadius: s.radius * 2,
        radiusMinPixels: s.minPx,
        radiusMaxPixels: s.maxPx,
        stroked: false,
        pickable: true,
        opacity: cellOpacity,
        coordinateSystem: cs,
        modelMatrix: rotM,   // presentation rotation; deck inverts it for picking
        updateTriggers: {
          getFillColor: [this.paintHash],
          getPosition: [cellRenderIndices],
          ...(gateCell ? { getGateXY: [gateCell.version, cellRenderIndices] } : {}),
        },
        ...this._cellExtensionProps(cellMute, gateCell),
      }));
      layers.push(...boundaryLayers);
      layers.push(...txLayers);
      layers.push(...arrowLayers);
      this.deck.setProps({ layers });
      this._updateScaleBar();
      this._updateMinimap();
      this._renderNeighborhoodOverlay();
      return;
    }
  },

  // opts.paintFn — build the buffer with a DIFFERENT colouring than the one
  // the main view is showing, for a companion render target (the UMAP/spatial
  // overview inset when its colouring is pinned; see embedinset.js). Every
  // other rule below — slab, embedding validity, section visibility, the
  // categorical focus dimming, the highlight overlay and the lasso policy — is
  // deliberately NOT overridable: those are selection and visibility, not
  // colouring, so both views must keep showing the same cells in the same
  // state whatever each is coloured by.
  //
  // Passing an override also makes the call SIDE-EFFECT FREE. Three outline
  // index lists are normally published on `this` from here, and each is
  // derived from the final alpha — which an override can legitimately change,
  // since a paint function returning null hides a cell. Letting a companion
  // build overwrite them would corrupt the main view's outlines from a render
  // that is not even the main view's.
  _buildColors(opts) {
    const override = !!(opts && opts.paintFn !== undefined);
    const n = this.meta.n_cells;
    const colors = new Uint8Array(n * 4);
    // The theme's "not measured" grey for the paint functions below (see
    // NOT_MEASURED_RGBA): read once per pass, never per cell.
    this._nmRGBA = notMeasuredRGBA();
    const slabActive = this._anyActiveSlabSelection();
    const fn = override ? opts.paintFn : this.paintFn;
    if (fn) {
      for (let i = 0; i < n; i++) {
        const c = fn(i);
        if (!c) { colors[i*4+3] = 0; continue; }
        colors[i*4]   = c[0]; colors[i*4+1] = c[1];
        colors[i*4+2] = c[2];
        const a = c[3] ?? 200;
        colors[i*4+3] = a < 0 ? 0 : (a > 255 ? 255 : a | 0);
      }
    } else {
      // Default: light neutral so the silhouette is visible — the same neutral
      // a spatial Lasso paints its context cells with (see NEUTRAL_CONTEXT_RGB).
      for (let i = 0; i < n; i++) {
        colors[i*4]   = NEUTRAL_CONTEXT_RGB[0];
        colors[i*4+1] = NEUTRAL_CONTEXT_RGB[1];
        colors[i*4+2] = NEUTRAL_CONTEXT_RGB[2];
        colors[i*4+3] = 200;
      }
    }
    if (slabActive) for (let i = 0; i < n; i++) if (!this.isCellInsideActiveSlabSelection(i)) colors[i*4+3] = 0;
    // Hide cells without an embedding coord when we're in UMAP mode (their
    // positions are NaN — deck.gl would render at undefined locations).
    if (this.geometryMode === "embedding" && this.embedName) {
      const has = this.embedHasCoord.get(this.embedName);
      if (has) for (let i = 0; i < n; i++) if (!has[i]) colors[i*4+3] = 0;
    }
    // Apply per-section visibility + focus dimming. Only when
    // the dataset has >1 section AND the section_idx field is loaded. For
    // single-section datasets this state is meaningless; we guard above.
    const secIdx = this.fields.section_idx;
    const secVis = this.sectionVisibility;
    if (secIdx && secVis && (this.meta.section_levels || []).length > 1) {
      const focus = this.sectionFocus;
      const hasFocus = (focus !== null && focus !== undefined);
      for (let i = 0; i < n; i++) {
        const s = secIdx[i];
        if (secVis[s] === 0) { colors[i*4+3] = 0; continue; }
        if (hasFocus && s !== focus) {
          const a = colors[i*4+3] * 0.30;
          colors[i*4+3] = a < 0 ? 0 : (a > 255 ? 255 : a | 0);
        }
      }
    }
    // Persistent cross-tab CATEGORICAL focus — covers Cell Types, Niches
    // (any resolution) and user-added Cats fields (see VIEWER.categoricalFocus/
    // setCategoricalFocus and tabs.js's makeCategoricalTab). Runs AFTER
    // every other visibility rule (slab, embedding validity, section focus)
    // and BEFORE the highlight overlay, so: (a) a cell already hidden by one
    // of those rules stays hidden (0 * multiplier === 0) — this feature
    // never makes a hidden cell visible; (b) a temporary highlight (legend
    // hover, lasso, UMAP brushing) still composes on top and can take visual
    // priority, and reverts to showing this dim again once the highlight
    // clears, since _buildColors() recomputes everything fresh each call.
    // The active paint tab's RGB is never touched here — only alpha, and the
    // multiplier is applied exactly once. The two multipliers are user-
    // controlled (Style panel's "Focused cells opacity" / "Other cells
    // opacity" while focus is pinned) — see repaint() for why the deck.gl
    // layer-level opacity is set to 1.0 while focus is active, so these are
    // the ONLY opacity multiplier in effect (never silently stacked with
    // style.opacity).
    const focus = this.categoricalFocus;
    // Ownership guard: a focus snapshot belongs to exactly the dataset it was
    // taken in (datasetKey === meta.name). open() already nulls the focus on a
    // dataset switch; this is a belt-and-suspenders check so a snapshot's cell
    // indices can never leak into a different dataset even if one survived.
    if (focus && (!this.meta || focus.datasetKey === this.meta.name)) {
      const focusValues = this.fields[focus.field];
      // Missing field (e.g. a stale focus somehow surviving a dataset
      // switch) is handled by simply not applying any multiplier, rather
      // than throwing — see setCategoricalFocus's own validation for the
      // primary guard against this.
      if (focusValues) {
        const focusedOp = this.style.focusedCellsOpacity ?? 1.0;
        const otherOp = this.style.otherCellsOpacity ?? 0.2;
        // A cell is "focused" iff its category index is in the snapshot Set.
        // An empty Set focuses nothing (every cell gets otherOp) — an active,
        // explicitly-empty focus, never "all cells".
        const focusedCats = focus.values;
        for (let i = 0; i < n; i++) {
          const mult = focusedCats.has(focusValues[i]) ? focusedOp : otherOp;
          if (mult === 1) continue; // no-op fast path
          const a = colors[i*4+3] * mult;
          colors[i*4+3] = a < 0 ? 0 : (a > 255 ? 255 : a | 0);
        }
      }
    }
    // Highlight/spotlight overlay - shared substrate, independent of the
    // active paint tab; survives geometry swaps.
    this._applyHighlight(colors);
    // Lasso population visibility, per _lassoHidesUnselected/
    // _lassoGreysUnselected. Runs after every other alpha rule so no
    // highlight/focus can bring a non-selected cell back or re-color it.
    //
    // _selectionMask is only ever written by setSelectionOutline, which the
    // Lasso calls once from _select() (on pointerup) and Region Comparison
    // calls once per finalized region — never from the draft/preview or
    // pointermove path. So this whole block stays inert while the user is
    // still drawing: the live lasso line, its preview and any existing dim
    // keep rendering exactly as before, and the switch happens only when a
    // selection is actually published.
    const selMask = this._selectionMask;
    if (selMask && this._lassoHidesUnselected()) {
      for (let i = 0; i < n; i++) {
        if (!selMask[i]) colors[i*4+3] = 0;
      }
    } else if (selMask && this._lassoGreysUnselected()) {
      // Context cells keep whatever alpha the rules above gave them (a cell
      // already hidden by a slab, a section or a focus stays hidden) and lose
      // only their encoded RGB — so nothing here can make a hidden cell
      // reappear, and no grey cell can be mistaken for a painted value.
      for (let i = 0; i < n; i++) {
        if (selMask[i]) continue;
        colors[i*4]   = NEUTRAL_CONTEXT_RGB[0];
        colors[i*4+1] = NEUTRAL_CONTEXT_RGB[1];
        colors[i*4+2] = NEUTRAL_CONTEXT_RGB[2];
      }
    }
    // Alluvial Plot highlight outline (Stats tab). Same "final alpha > 0"
    // visibility gate, same one-O(n)-pass-per-repaint convention, applied to
    // a COMPLETELY SEPARATE index namespace (_alluvialMask) — never reads or
    // writes _selectionMask/POLYGON.selectedIndices or the neighborhood
    // indices. See repaint() for how all three sources are only ever
    // combined (never merged/mutated into each other) at the final step.
    const alluvialMask = this._alluvialMask;
    const alluvialOutlineIdx = [];
    if (alluvialMask && !override) {
      for (let i = 0; i < n; i++) {
        if (alluvialMask[i] && colors[i*4+3] > 0) alluvialOutlineIdx.push(i);
      }
    }
    if (!override) this._alluvialOutlineIdx = alluvialOutlineIdx;
    // Colocalization neighborhood outline. Same "final alpha > 0" visibility
    // visibility gate as the Alluvial outline above, applied to a COMPLETELY SEPARATE
    // index namespace (neighborhoodReferenceIndex/neighborhoodIndices —
    // never POLYGON.selectedIndices/_selectionMask). Only ever shown while
    // the Stats tab (the only place the Colocalization controls live) is
    // the active tab — this is a read-only check, not a lifecycle hook: it
    // hides the outline the instant the user switches away, without needing
    // TABS.activate to know anything about this feature, and without
    // clearing neighborhoodReferenceIndex/neighborhoodIndices themselves (so
    // the reference cell survives a Stats -> Genes -> Stats round trip).
    // ALSO gated on _neighborhoodPreviewVisible: the outline is a temporary
    // preview, not a persistent highlight — it must not reappear merely
    // because the tab is (re)activated or the view repaints/pans/zooms/
    // rotates after the preview has expired (see _showNeighborhoodPreview/
    // _expireNeighborhoodPreview).
    const showNeighborhood = this._colocalizationPreviewActive()
      && this._neighborhoodPreviewVisible && !override;
    const neighborhoodOutlineIdx = [];
    let neighborhoodReferenceVisible = false;
    if (showNeighborhood && this.neighborhoodReferenceIndex != null) {
      const refI = this.neighborhoodReferenceIndex;
      if (colors[refI*4+3] > 0) neighborhoodReferenceVisible = true;
      const nbrs = this.neighborhoodIndices;
      if (nbrs) {
        for (let k = 0; k < nbrs.length; k++) {
          const ni = nbrs[k];
          if (colors[ni*4+3] > 0) neighborhoodOutlineIdx.push(ni);
        }
      }
    }
    if (!override) {
      this._neighborhoodOutlineIdx = neighborhoodOutlineIdx;
      this._neighborhoodReferenceVisible = neighborhoodReferenceVisible;
    }
    return colors;
  },

  // ---- companion render targets -------------------------------------------
  // The per-cell RGBA a companion view should draw when it is showing a
  // DIFFERENT colouring than the main view. One colour implementation, one set
  // of visibility rules: this is _buildColors with the paint function swapped,
  // not a second colour pipeline. `_lastColors` is written only by repaint(),
  // so nothing here can leak into what the main view draws.
  //
  // Returns null when there is nothing to override with, so callers fall back
  // to the shared buffer rather than silently painting neutral.
  buildColorsWith(paintFn) {
    if (!this.fields || !this.meta) return null;
    if (typeof paintFn !== "function") return null;
    return this._buildColors({ paintFn });
  },

  // The COMPLETE colouring state, in the same shape enterLandscape() already
  // snapshots it in — the codebase's existing definition of "the paint, in
  // full". Capturing the function rather than a description is what makes
  // every colouring mode work without enumerating them: whatever the active
  // tab put in paintFn is a pure (cellIndex) => [r,g,b,a], and it stays
  // evaluable after a resize, a re-render, a theme change or a reopen because
  // it closes over its own already-loaded data. It is NOT a pixel snapshot.
  capturePaintRecipe() {
    if (typeof this.paintFn !== "function") return null;
    return {
      paintTabId: this.paintTabId,
      paintFn: this.paintFn,
      paintHash: this.paintHash,
      label: this.describePaint(),
      datasetKey: this.meta ? this.meta.name : null,
    };
  },

  // A short human name for whatever is colouring the cells right now.
  //
  // Derived, never stored: a tab module may offer paintDescription() when it
  // knows something the tab label does not (which gene, which niche
  // resolution, which pathway); everything else falls back to the tab's own
  // label, which is already the name the user clicked. No second state
  // machine tracking "what is painting" — VIEWER.paintTabId is that state.
  describePaint() {
    if (!this.paintFn) return "No colouring";
    const id = this.paintTabId;
    if (!id) return "Custom colouring";
    if (this.paintLabel) return this.paintLabel;
    let entry = null;
    if (typeof TABS !== "undefined" && TABS.built) {
      entry = TABS.built.find(t => t.id === id)
        // Compound ids like "niches:niche_coarse" and "cats:<field>" belong to
        // the tab named before the colon.
        || TABS.built.find(t => t.id === String(id).split(":")[0]);
    }
    if (entry && entry.mod && typeof entry.mod.paintDescription === "function") {
      try {
        const d = entry.mod.paintDescription();
        if (d) return String(d);
      } catch (e) { /* a label is never worth throwing over */ }
    }
    if (entry && entry.mod && entry.mod.label) return String(entry.mod.label);
    return String(id);
  },

  // ---- highlight / spotlight primitive -----------------------------------
  setHighlight(set, opts) {
    const s = (set instanceof Set) ? set : (set ? new Set(set) : null);
    this.highlight = (s && s.size) ? s : null;
    const target = (opts && opts.dim != null) ? opts.dim : 0.16;
    this.paintHash++;
    // Cinematic spotlight: when a selection becomes active, ramp the
    // non-selected dim from 1.0 → target so the rest of the tissue *fades*
    // back rather than snapping. DATA-HONESTY: only the alpha of NON-selected
    // cells moves; selected cells keep their literal encoded color. Guarded
    // for reduced-motion and skipped on very large sections (per-frame repaint
    // would stutter).
    const big = this.meta && this.meta.n_cells > 300000;
    if (this.highlight && window.PVMotion && PVMotion.enabled && !big) {
      this.highlightDim = 1.0;
      this.repaint();
      PVMotion.animateScalar(this, "highlightDim", target, { dur: 0.4, onUpdate: () => this.repaint() });
    } else {
      this.highlightDim = target;
      this.repaint();
    }
    if (typeof this.onHighlightChange === "function") {
      try { this.onHighlightChange(this.highlight); } catch (e) {}
    }
    this._emitLive("highlight", () => ({ size: this.highlight ? this.highlight.size : 0 }));
  },
  clearHighlight() {
    if (!this.highlight) return;
    this.highlight = null;
    this.paintHash++;
    this.repaint();
    if (typeof this.onHighlightChange === "function") {
      try { this.onHighlightChange(this.highlight); } catch (e) {}
    }
    this._emitLive("highlight", () => ({ size: 0 }));
  },
  _applyHighlight(colors) {
    const hl = this.highlight;
    if (!hl || hl.size === 0) return;
    const n = this.meta.n_cells;
    const dim = this.highlightDim != null ? this.highlightDim : 0.16;
    for (let i = 0; i < n; i++) {
      if (hl.has(i)) { if (colors[i*4+3] > 0) colors[i*4+3] = 255; }
      else { colors[i*4+3] = (colors[i*4+3] * dim) | 0; }
    }
  },

  // ---- Section visibility / focus helpers ---------------------------------
  setSectionVisibility(idx, on) {
    if (!this.sectionVisibility) return;
    if (idx < 0 || idx >= this.sectionVisibility.length) return;
    this.sectionVisibility[idx] = on ? 1 : 0;
    this.repaint();
  },

  setSectionFocus(idxOrNull) {
    if (idxOrNull === null || idxOrNull === undefined) this.sectionFocus = null;
    else {
      const n = (this.meta.section_levels || []).length;
      if (idxOrNull < 0 || idxOrNull >= n) return;
      this.sectionFocus = idxOrNull | 0;
    }
    this.repaint();
  },

  // ---- Persistent cross-tab CATEGORICAL focus -----------------------------
  // Single entry point for activating/clearing the focus, called from any
  // categorical tab's (Types/Niches/Cats — see tabs.js's makeCategoricalTab)
  // "Pin focus across tabs" button, the header chip's "Clear focus" button,
  // and _wireCategoricalFocusChip. `focusOrNull` is either `null` (clear) or
  // `{field, value, label, fieldLabel, sourceTab}` — see the state comment
  // on VIEWER.categoricalFocus above for the exact shape. Bumps paintHash
  // (unlike setSectionFocus) because this state must also propagate through
  // the SolidPolygonLayer path, whose getFillColor is a per-polygon
  // accessor function gated on updateTriggers rather than a raw GPU-
  // uploaded array.
  setCategoricalFocus(focusOrNull) {
    const prev = this.categoricalFocus;
    let next = null;
    if (focusOrNull) {
      const { field, values } = focusOrNull;
      // Missing/unknown field — ignore rather than throw (e.g. a stale
      // caller referencing a field that no longer exists). `values` is the
      // snapshot of visible category indices; a Set is stored (deduped) so
      // membership is O(1) in _buildColors(). An empty Set is a VALID active
      // focus (zero categories → all cells dimmed), never rejected.
      if (!field || !this.fields?.[field]) return;
      const vset = (values instanceof Set) ? new Set(values) : new Set(values || []);
      next = {
        field,
        values: vset,
        fieldLabel: focusOrNull.fieldLabel ?? field,
        sourceTab: focusOrNull.sourceTab ?? null,
        datasetKey: this.meta?.name ?? null,
      };
    }
    // Starting a NEW focus session — the very first pin, or pinning a
    // DIFFERENT FIELD (e.g. replacing a pinned Cell-Types focus with a Niches
    // one) — resets the two focus-opacity sliders to their centrally-defined
    // defaults, so a freshly-pinned population always starts from a known,
    // sensible state. Deliberately keyed on the FIELD only: while a focus
    // stays pinned on the same field its `values` Set changes live as the user
    // toggles that field's category visibility (see tabs.js syncPinnedFocus),
    // and those live updates must NOT reset the user's opacity sliders. Tab
    // switches never call this at all. The normal global `opacity` slider
    // (used when no focus is active) is a separate value, never touched here.
    const isNewSession = next && (!prev || prev.field !== next.field);
    if (isNewSession) {
      this._setStyleOverride("focusedCellsOpacity", CATEGORICAL_FOCUS_UI.defaults.focusedCellsOpacity);
      this._setStyleOverride("otherCellsOpacity", CATEGORICAL_FOCUS_UI.defaults.otherCellsOpacity);
    }
    this.categoricalFocus = next;
    this.paintHash++;
    this.repaint();
    this._updateCategoricalFocusChip();
    // Immediately swap the Style panel between the single Opacity control
    // and the two focus-specific ones — _scSync is the same sync() used on
    // dataset load/collapse-restore, kept in one place per _wireScatterControl.
    if (this._scSync) this._scSync();
    this._notifyCategoricalFocusListeners();
  },

  // Registers (or replaces) a categorical tab's resync callback, keyed by a
  // STABLE tab id — see the _categoricalFocusListeners field comment above.
  _setCategoricalFocusListener(key, cb) {
    if (!key) return;
    this._categoricalFocusListeners.set(key, cb);
  },
  // The counterpart. Clearing the map wholesale on a dataset switch is enough
  // for a listener owned by a tab panel — those are rebuilt by TABS.build() at
  // exactly that moment. A listener owned by a PANEL that outlives its tab
  // build (a dockable analysis panel) needs to be able to release its own slot
  // when it is destroyed for any other reason.
  //
  // Removal is by IDENTITY: a module replaced by a newer one under the same key
  // must never remove the newer registration. Passing no callback removes the
  // slot unconditionally, which is what a caller that owns the key outright
  // wants.
  _clearCategoricalFocusListener(key, cb) {
    if (!key) return false;
    if (cb && this._categoricalFocusListeners.get(key) !== cb) return false;
    return this._categoricalFocusListeners.delete(key);
  },
  _notifyCategoricalFocusListeners() {
    for (const cb of this._categoricalFocusListeners.values()) {
      try { cb(this.categoricalFocus); } catch (e) {}
    }
  },

  // Reflects VIEWER.categoricalFocus into the header chip. Re-resolves the
  // label/color fresh every call (never cached) so a rename of the focused
  // category is picked up automatically — renaming only rewrites the
  // display name at the same index, the index itself never changes (see
  // tabs.js's makeCategoricalTab rename handler). For a single-category
  // snapshot it shows "<fieldLabel>: <category label>" with that category's
  // color; for a multi-category snapshot it shows "<fieldLabel>: N categories"
  // with a neutral swatch (there is no single representative color), so the
  // chip never implies every focus is one cell type.
  _updateCategoricalFocusChip() {
    const chip = document.getElementById("celltype-focus-chip");
    if (!chip) return;
    const focus = this.categoricalFocus;
    if (!focus) { chip.style.display = "none"; return; }
    // Resolve the label/color of a single category index for this focus's
    // field — returns null if the field metadata is unavailable.
    const resolveOne = (idx) => {
      if (focus.field === "cell_type_idx") {
        const name = this.meta?.cell_types?.[idx];
        if (name === undefined) return null;
        return { name, hex: (this.meta.cell_type_colors && this.meta.cell_type_colors[name]) || "#888888" };
      }
      const catMeta = (this.meta?.extra_categorical || []).find(c => c.name === focus.field);
      if (!catMeta) return null;
      const name = (catMeta.levels || [])[idx];
      if (name === undefined) return null;
      return { name, hex: (catMeta.colors && catMeta.colors[name]) || "#888888" };
    };
    let label, hex = "#888888";
    if (focus.values.size === 1) {
      const only = resolveOne([...focus.values][0]);
      if (!only) { chip.style.display = "none"; return; }
      label = only.name; hex = only.hex;
    } else {
      const k = focus.values.size;
      label = `${k} categor${k === 1 ? "y" : "ies"}`;
    }
    chip.querySelector(".ctf-name").textContent = `${focus.fieldLabel}: ${label}`;
    chip.querySelector(".ctf-swatch").style.background = hex;
    chip.style.display = "";
  },

  // Idempotent — binds the chip's "Clear focus" button once. Called from
  // open() on every dataset load (cheap no-op after the first time), same
  // convention as _wireScatterControl/_wireLayoutPopover.
  _wireCategoricalFocusChip() {
    if (this._catFocusChipWired) return;
    this._catFocusChipWired = true;
    const chip = document.getElementById("celltype-focus-chip");
    if (!chip) return;
    chip.querySelector(".ctf-clear")?.addEventListener("click", () => this.setCategoricalFocus(null));
  },

  // ---- Lasso selection population -----------------------------------------
  // The display policy for a PUBLISHED selection, as one pair of predicates
  // read by both consumers of _selectionMask — the compact-layer decision in
  // repaint() and the alpha/RGB rules in _buildColors(). Keeping it in one
  // place is what guarantees the compact layer and the color buffer can never
  // disagree about which cells are on screen.
  //
  // In BOTH spatial views — 2D and 3D alike — the non-selected cells stay on
  // screen and are repainted in NEUTRAL_CONTEXT_RGB. Tissue is the frame of
  // reference for a spatial ROI: a section stripped down to the selection
  // alone loses the anatomy that makes the region mean anything, and a 3D
  // point cloud additionally loses all depth and orientation cues. Grey keeps
  // that context legible while making it unmistakably value-free.
  //
  // The embedding (UMAP) view is the deliberate exception and keeps a hard
  // filter. A UMAP is an abstract layout, not anatomy — its surroundings carry
  // no spatial meaning to preserve — and its own outline, highlight, dim and
  // isolation behaviour is built on only the selected cells being present.
  // Both branches key off the geometryMode the viewer switches in
  // setGeometry; there is no parallel mode flag, and the spatial branch
  // deliberately does NOT split on view3D — 2D and 3D get the identical
  // treatment.
  //
  // Both are display-only. Neither reads or writes POLYGON.selectedIndices or
  // _selectionMask, so cell count, differential expression, region comparison
  // and every other analysis keep working off the same canonical selection.
  _lassoHidesUnselected() {
    return this.geometryMode === "embedding";
  },

  _lassoGreysUnselected() {
    return this.geometryMode === "spatial";
  },

  // The single entry point POLYGON/COMPARE call whenever the active
  // selected population changes or is cleared. Builds one compact membership
  // mask plus an original-index list; _buildColors, the compact deck layer and
  // the UMAP inset then apply the policy above. A selected cell's RGB is never
  // touched — only the non-selected ones lose their alpha (embedding) or their
  // encoded color (spatial). Passing null restores the untouched view.
  setSelectionOutline(indicesOrNull) {
    const n = this.meta?.n_cells || 0;
    if (!indicesOrNull || indicesOrNull.length === 0 || !n) {
      this._selectionMask = null;
      this._selectionIndices = null;
    } else {
      const mask = new Uint8Array(n);
      const valid = [];
      for (let k = 0; k < indicesOrNull.length; k++) {
        const idx = indicesOrNull[k];
        if (idx >= 0 && idx < n && !mask[idx]) {
          mask[idx] = 1;
          valid.push(idx);
        }
      }
      this._selectionMask = mask;
      this._selectionIndices = new Uint32Array(valid);
    }
    this.paintHash++;
    this.repaint();
  },

  // ---- Alluvial Plot highlight outline (Stats tab) -------------------------
  // An independent outline source alongside the Colocalization neighborhood
  // outline just below: its own compact Uint8Array(n_cells) membership mask,
  // built ONCE per hover/pin change (never per-frame) and combined with the
  // neighborhood source only at the final render step (_buildColors/repaint)
  // — never reading or writing POLYGON.selectedIndices/_selectionMask or the
  // neighborhood indices, and never recolored with
  // category colors (same white/edge ring, same "final alpha > 0" gate, so
  // a cell hard-hidden by any visibility rule never shows an outline merely
  // because it's in the Alluvial highlight's membership set).
  setAlluvialHighlight(indicesOrNull) {
    const n = this.meta?.n_cells || 0;
    if (!indicesOrNull || indicesOrNull.length === 0 || !n) {
      this._alluvialMask = null;
    } else {
      const mask = new Uint8Array(n);
      for (let k = 0; k < indicesOrNull.length; k++) {
        const idx = indicesOrNull[k];
        if (idx >= 0 && idx < n) mask[idx] = 1;
      }
      this._alluvialMask = mask;
    }
    this.paintHash++;
    this.repaint();
  },
  clearAlluvialHighlight() {
    if (!this._alluvialMask) return;
    this._alluvialMask = null;
    this.paintHash++;
    this.repaint();
  },

  // ---- Colocalization neighborhood (Stats tab) -----------------------------
  // See the top-of-file state block for the fields this section owns.
  // Nothing here ever reads or writes POLYGON.selectedIndices/_selectionMask
  // — see _buildColors()/repaint() for how the two outline sources are only
  // ever combined at the final render step.

  // ---- ONE activity gate for the Colocalization neighborhood preview ------
  // The preview belongs to the Colocalization panel, not to the Stats tab: it
  // must stay live while that panel is undocked, whatever sidebar tab the user
  // is on, and it must go quiet as soon as the panel is docked away again.
  //
  // Every neighborhood path (cell picking, outline construction, reference ring,
  // radius circle/sphere, repaint gates) asks THIS function and nothing else,
  // so the rule exists exactly once and the four call sites can never drift
  // apart. A tool that owns the canvas (Lasso/Gradient/Compare) still takes
  // precedence — that check lives at the picking site.
  _colocalizationPreviewActive() {
    // isFloatingVisible(), not isFloating(): a panel that is floating but
    // hidden because the user left the Spatial Workspace is not on screen and
    // must not keep cell picking or the radius overlay alive.
    if (typeof COLOCALIZATION !== "undefined"
        && typeof COLOCALIZATION.isFloatingVisible === "function"
        && COLOCALIZATION.isFloatingVisible()) return true;
    return typeof TABS !== "undefined" && TABS.activeId === "stats";
  },

  // Sets the PERSISTENT neighborhood result (reference cell + neighbor
  // indices + mode/radius) without touching preview visibility. Split out of
  // setNeighborhood() so the initial silent auto-selection populate (see
  // colocalization.js's _wire) can establish a working reference cell
  // without flashing a preview merely because the Colocalization panel was
  // built — see fetchNeighborhood's `silent` option.
  _setNeighborhoodResult(referenceIndex, neighborIndices, mode, radius) {
    this.neighborhoodReferenceIndex = referenceIndex;
    this.neighborhoodIndices = neighborIndices;
    this.neighborhoodMode = mode;
    this.neighborhoodRadius = radius || 0;
  },

  // Records a new/updated neighborhood result AND shows it as a temporary
  // preview for NEIGHBORHOOD_PREVIEW_MS (see _showNeighborhoodPreview). This
  // is the path every real trigger (click, K/Radius/max-distance/mode
  // change) goes through via fetchNeighborhood.
  setNeighborhood(referenceIndex, neighborIndices, mode, radius) {
    this._setNeighborhoodResult(referenceIndex, neighborIndices, mode, radius);
    this._showNeighborhoodPreview();
  },

  // Makes the reference/neighbor outlines and the radius circle/sphere
  // visible for exactly NEIGHBORHOOD_PREVIEW_MS, then auto-hides them (see
  // _expireNeighborhoodPreview). One centralized timer for the WHOLE
  // preview (not one per visual element) — a new call always cancels
  // whatever timer is currently pending first, so rapid slider changes just
  // keep pushing the deadline out and an old timeout can never hide a newer
  // preview. Only touches rendering — neighborhoodReferenceIndex/
  // neighborhoodIndices (the persistent result, set by the caller just
  // before this) are never read or written here.
  _showNeighborhoodPreview() {
    if (this._neighborhoodPreviewTimer != null) clearTimeout(this._neighborhoodPreviewTimer);
    this._neighborhoodPreviewVisible = true;
    this._neighborhoodPreviewTimer = setTimeout(() => this._expireNeighborhoodPreview(), NEIGHBORHOOD_PREVIEW_MS);
    this.paintHash++;
    this.repaint();
    this._renderNeighborhoodOverlay();
  },

  // Hides the preview's rendering only — never touches
  // neighborhoodReferenceIndex/neighborhoodIndices, the Colocalization
  // matrix/cache, the active paint mode, opacity, camera, or Lasso state. A
  // later K/Radius change (or a new click) simply calls
  // _showNeighborhoodPreview() again, reusing the same reference cell and
  // the backend's cached spatial index.
  _expireNeighborhoodPreview() {
    this._neighborhoodPreviewTimer = null;
    this._neighborhoodPreviewVisible = false;
    this.paintHash++;
    this.repaint();
    this._renderNeighborhoodOverlay();
  },

  // Cancels any pending preview timer without otherwise touching state (the
  // caller — clearNeighborhood, on dataset switch — resets
  // _neighborhoodPreviewVisible itself). Prevents a delayed expiry callback
  // from a previous dataset firing against a freshly-opened one.
  _cancelNeighborhoodPreviewTimer() {
    if (this._neighborhoodPreviewTimer != null) {
      clearTimeout(this._neighborhoodPreviewTimer);
      this._neighborhoodPreviewTimer = null;
    }
  },

  // Removes the reference/neighbor outlines and the radius circle/sphere,
  // and drops the persistent result entirely (unlike _expireNeighborhoodPreview,
  // which only hides rendering). Does NOT touch the Colocalization matrix/
  // cache, the active paint mode, or Lasso state. Used only for hard
  // invalidation (dataset switch) — normal preview expiry after 1.4s goes
  // through _expireNeighborhoodPreview instead, which keeps the reference cell.
  clearNeighborhood() {
    this._cancelNeighborhoodPreviewTimer();
    this.neighborhoodReferenceIndex = null;
    this.neighborhoodIndices = null;
    this.neighborhoodAutoSelected = true;
    this._neighborhoodPreviewVisible = false;
    this.paintHash++;
    this.repaint();
    this._renderNeighborhoodOverlay();
  },

  // Match backend/colocalize.py's categorical population rule, plus reject
  // non-finite spatial coordinates before doing Euclidean distance arithmetic.
  // Legend visibility deliberately does not participate.
  _neighborhoodCellIsValid(i, ctx, population) {
    const meta = ctx?.meta || this.meta;
    const fields = ctx?.fields || this.fields;
    if (!meta || !fields || !Number.isInteger(i) || i < 0 || i >= meta.n_cells) return false;
    const pop = population || _resolveNeighborhoodPopulation(meta, fields);
    if (pop.levelCount) {
      const value = pop.values?.[i];
      if (value === pop.missing || value < 0 || value >= pop.levelCount) return false;
    }
    if (!Number.isFinite(fields.x?.[i]) || !Number.isFinite(fields.y?.[i])) return false;
    return !fields.z || Number.isFinite(fields.z[i]);
  },

  _clearNeighborhoodAutoReferenceCache() {
    this._neighborhoodAutoCache.clear();
  },

  // Deterministic locally-dense reference for the current Colocalization
  // population. The cache includes loaded-array identity, so an Atlas
  // recomposition or any replacement population under the same dataset name
  // is recomputed, while slider/mode changes reuse the existing result.
  pickAutoNeighborhoodCell(ctx) {
    const datasetName = ctx.meta.name;
    const fields = ctx.fields;
    const x = fields.x, y = fields.y, z = fields.z || null;
    const n = ctx.meta.n_cells;
    const population = _resolveNeighborhoodPopulation(ctx.meta, fields);
    const cached = this._neighborhoodAutoCache.get(datasetName);
    if (cached
        && cached.x === x && cached.y === y && cached.z === z
        && cached.values === population.values && cached.n === n
        && cached.levelCount === population.levelCount
        && cached.missing === population.missing) return cached.index;

    const validIdx = [];
    for (let i = 0; i < n; i++) {
      if (this._neighborhoodCellIsValid(i, ctx, population)) validIdx.push(i);
    }
    const chosen = _pickDenseNeighborhoodReference(fields, validIdx);
    this._neighborhoodAutoCache.set(datasetName, {
      x, y, z, values: population.values, n,
      levelCount: population.levelCount,
      missing: population.missing,
      index: chosen,
    });
    return chosen;
  },

  // Fetches the K/Radius neighbors of ONE reference cell from the
  // lightweight /api/neighborhood endpoint (backend/colocalize.py's
  // neighborhood_query — reuses the SAME population/coordinate/distance
  // rules as the full A→B matrix, and a cached in-process cKDTree, never
  // rebuilt per call). `params` = {mode, k, maxDistance, radius}. Token-
  // guarded so a slower, older request (e.g. a big K on a large dataset)
  // can never overwrite a newer one fired by a subsequent slider tick — this
  // also protects the preview timer, since only a response that wins this
  // guard ever reaches setNeighborhood()/_showNeighborhoodPreview().
  //
  // `opts.silent` (default false): when true, the result is recorded as the
  // persistent reference cell/neighbors WITHOUT showing the temporary
  // preview — used only for the one-time initial auto-selection populate
  // (see colocalization.js), so simply building the Colocalization panel / opening the
  // Stats tab never flashes the preview on its own. Every real trigger
  // (click, K/Radius/max-distance/mode change) calls this without `silent`.
  //
  // `opts.apply === false`: return the (token-guarded) result WITHOUT
  // recording or showing it. The Colocalization panel fetches a reference
  // cell's neighbours once, at the top of its K / radius slider, and slices
  // them itself on every slider frame (a smaller k is a prefix of the
  // distance-sorted list, a smaller radius a distance cut) — so dragging the
  // slider never sends a request.
  async fetchNeighborhood(referenceIndex, params, opts) {
    const silent = !!(opts && opts.silent);
    const apply = !(opts && opts.apply === false);
    const myToken = ++this._neighborhoodReqToken;
    const datasetName = this.meta?.name;
    if (!datasetName) return null;
    const body = { dataset: datasetName, reference_index: referenceIndex, mode: params.mode };
    if (params.mode === "knn") {
      body.k = params.k;
      if (params.maxDistance != null && params.maxDistance > 0) body.max_distance = params.maxDistance;
    } else {
      body.radius = params.radius;
    }
    let result;
    try {
      if (typeof ATLAS !== "undefined") ATLAS.tag(body);
      result = await apiJSON("/api/neighborhood", body);
    } catch (e) {
      if (myToken !== this._neighborhoodReqToken) return null;
      return { status: "error", error: e.message };
    }
    if (myToken !== this._neighborhoodReqToken) return null; // superseded by a newer request
    if (this.meta?.name !== datasetName) return null;        // dataset switched mid-flight
    if (result.status !== "ok") return result;
    if (!apply) return result;
    const neighborIndices = new Uint32Array(result.neighbor_indices);
    const radius = result.mode === "radius" ? result.radius : 0;
    if (silent) this._setNeighborhoodResult(referenceIndex, neighborIndices, result.mode, radius);
    else this.setNeighborhood(referenceIndex, neighborIndices, result.mode, radius);
    return result;
  },

  // Compact Lasso/focus layers use original cell indices as their data
  // objects, while deck.gl's pickInfo.index is the compact draw-list offset.
  // Normalize those picks so every existing hover/click consumer keeps
  // receiving the canonical dataset index. Full binary layers have no numeric
  // object and therefore retain their ordinary info.index unchanged.
  _cellIndexFromPick(info) {
    const layerId = info?.layer?.id;
    if (this._isCellLayerId(layerId) && Number.isInteger(info?.object)) return info.object;
    if (layerId === "cells-polygons") {
      const polygonIndex = Number.isInteger(info?.object) ? info.object : info?.index;
      const cellIndex = Number.isInteger(polygonIndex) ? this.polygons?.cellIdx?.[polygonIndex] : null;
      if (cellIndex === 0xFFFFFFFF || cellIndex == null || cellIndex >= (this.meta?.n_cells || 0)) return -1;
      return cellIndex;
    }
    // Landscape draws two DISJOINT compact subsets; map the layer-local index
    // back to the canonical cell so hover, tooltips and every downstream
    // interaction address the same cell as in every other view.
    const L = this.landscape;
    const colIdx = L._packed?.cIdx || L._colIdx;
    const zeroIdx = L._packed?.zIdx || L._zeroIdx;
    if (layerId === "cells-landscape" && colIdx && Number.isInteger(info?.index)
        && info.index >= 0 && info.index < colIdx.length) return colIdx[info.index];
    if (layerId === "cells-landscape-zero" && zeroIdx && Number.isInteger(info?.index)
        && info.index >= 0 && info.index < zeroIdx.length) return zeroIdx[info.index];
    // Image pyramid + segmentation-boundary tiles. Both ship pickable:false,
    // but the fallthrough below returns info.index VERBATIM, and a tile's
    // index is a tile-local number that has nothing to do with a cell row —
    // it would silently leak into the hover tooltip and into the
    // Colocalization reference picker. So they are excluded explicitly, not
    // just by being unpickable.
    // "pv-img" with no dash: the black plate under a fluorescence image is
    // pv-imgplate-<id>, and it must not invent a cell either.
    if (typeof layerId === "string" && layerId.startsWith("pv-img")) return null;
    // Both boundary prefixes: pv-bnd- (outline PathLayer) and pv-bndf- (fill
    // SolidPolygonLayer). "pv-bndf-" does NOT start with "pv-bnd-" — the 7th
    // character differs — so the fill layer needs saying out loud or the
    // fallthrough below would invent a cell from its tile-local index.
    if (typeof layerId === "string"
        && (layerId.startsWith("pv-bnd-") || layerId.startsWith("pv-bndf-"))) {
      // A boundary layer's info.index is a TILE-LOCAL path index; the obs row
      // lives in that tile's `ids` stream, which PVBoundaries owns. -1 (no
      // cell) is the safe answer whenever it cannot be resolved. Those layers
      // ship pickable:false, so this branch exists to stop the fallthrough
      // below from inventing a cell.
      const ci = this._boundaryCellIndex(layerId, info?.index);
      if (!Number.isInteger(ci) || ci < 0 || ci >= (this.meta?.n_cells || 0)) return -1;
      return ci;
    }
    // Vector glyphs (pv-vf-shaft / pv-vf-head). An arrow's info.index is its
    // position in the ARROW FIELD — an ordinal over lattice sites with no
    // relation to any cell row. Excluded explicitly for exactly the reason
    // stated above: the fallthrough returns info.index verbatim, so an
    // unguarded arrow pick would report a wrong cell in the tooltip and hand a
    // wrong reference cell to the Colocalization picker.
    if (typeof layerId === "string" && layerId.startsWith("pv-vf-")) return null;
    // Transcripts (pv-tx-all tiles, pv-tx-g-<gene>): a molecule's index is a
    // row of genes.bin or of a tile, never a cell row. Unpickable anyway.
    if (typeof layerId === "string" && layerId.startsWith("pv-tx-")) return null;
    return info?.index;
  },

  // Distinguishes a genuine cell click from a camera drag by tracking
  // pointer-down position and movement directly (belt-and-suspenders
  // alongside deck.gl's own click/drag distinction) — only reads events,
  // never calls preventDefault/stopPropagation, so ordinary pan/zoom/rotate
  // are completely unaffected. Wired once (idempotent) since #deck-canvas
  // itself is a static element reused across dataset switches (only the
  // WebGL context bound to it is recreated in _initDeck()).
  _wireNeighborhoodPicking() {
    if (this._neighborhoodPickWired) return;
    this._neighborhoodPickWired = true;
    const canvas = document.getElementById("deck-canvas");
    if (!canvas) return;
    const CLICK_MOVE_THRESHOLD_PX = 6;
    let downPos = null;
    canvas.addEventListener("pointerdown", (e) => { downPos = { x: e.clientX, y: e.clientY }; });
    canvas.addEventListener("pointerup", (e) => {
      const dp = downPos; downPos = null;
      if (!dp) return;
      if (Math.hypot(e.clientX - dp.x, e.clientY - dp.y) > CLICK_MOVE_THRESHOLD_PX) return; // camera drag, not a click
      if (!this._colocalizationPreviewActive()) return;
      if (this._activeTool !== null) return; // another tool (Lasso/Gradient/Compare) currently owns the canvas
      if (!this.deck) return;
      const rect = canvas.getBoundingClientRect();
      let info;
      try { info = this.deck.pickObject({ x: e.clientX - rect.left, y: e.clientY - rect.top, radius: 2 }); }
      catch (_) { return; }
      const cellIndex = this._cellIndexFromPick(info);
      if (!info || cellIndex == null || cellIndex < 0) return;
      this._onNeighborhoodPick(cellIndex);
    });
  },

  _onNeighborhoodPick(cellIndex) {
    if (!this._neighborhoodCellIsValid(cellIndex)) return; // not part of the valid population — ignore, keep current reference
    this.neighborhoodAutoSelected = false;
    if (typeof this.onNeighborhoodPick === "function") this.onNeighborhoodPick(cellIndex);
  },

  // Radius indicator — a thin translucent circle (2D) or a 3-orthogonal-
  // great-circle wireframe (3D), both drawn as SVG re-projected from real
  // data-space coordinates through projectToScreen() every time the camera
  // moves (see _notifyOverlaysViewChanged) or the neighborhood state
  // changes (see setNeighborhood/clearNeighborhood) — the exact same
  // technique already used for the Lasso polygon overlay (#lasso-svg),
  // chosen deliberately over a deck.gl layer: in this app's vendored deck.gl
  // build, ScatterplotLayer's native stroked+lineWidthUnits:'pixels' path
  // silently blanks the entire layer (see repaint()'s own comment on this) —
  // a data-space-radius, pixel-stable-stroke-width RING is exactly that
  // failure combination, so drawing it via deck.gl risks the same bug. A true
  // 3D sphere mesh (SimpleMeshLayer + a hand-built sphere geometry) would
  // depend on parts of the vendored luma.gl/deck.gl bundle exercised nowhere
  // else in this app. Three orthogonal great circles (XY/XZ/YZ), each
  // independently reprojected every frame through the SAME 3D viewport math
  // real cells use, rotate/pan/zoom correctly and read as a recognizable
  // wireframe-sphere indicator without touching any unverified rendering
  // path.
  _renderNeighborhoodOverlay() {
    const circle2D = document.getElementById("neighborhood-radius-circle");
    const sphere3D = document.getElementById("neighborhood-radius-sphere");
    if (!circle2D || !sphere3D) return;
    const showNeighborhood = this._colocalizationPreviewActive()
      && this._neighborhoodPreviewVisible;
    const refI = this.neighborhoodReferenceIndex;
    const showRadius = showNeighborhood && refI != null && this.fields
      && this.neighborhoodMode === "radius" && this.neighborhoodRadius > 0;
    if (!showRadius) {
      circle2D.setAttribute("r", "0");
      sphere3D.setAttribute("d", "");
      return;
    }
    const x = this.fields.x[refI], y = this.fields.y[refI], z = this.fields.z ? this.fields.z[refI] : 0;
    const rad = this.neighborhoodRadius;
    if (!this.view3D) {
      sphere3D.setAttribute("d", "");
      const center = this.projectToScreen(x, y);
      if (!center) { circle2D.setAttribute("r", "0"); return; }
      const zoomScale = Math.pow(2, this.viewState?.zoom ?? 0);
      circle2D.setAttribute("cx", center[0]);
      circle2D.setAttribute("cy", center[1]);
      circle2D.setAttribute("r", Math.max(0, rad * zoomScale));
    } else {
      circle2D.setAttribute("r", "0");
      const N = 48;
      const planes = [
        (t) => [x + rad*Math.cos(t), y + rad*Math.sin(t), z],
        (t) => [x + rad*Math.cos(t), y, z + rad*Math.sin(t)],
        (t) => [x, y + rad*Math.cos(t), z + rad*Math.sin(t)],
      ];
      let d = "";
      for (const plane of planes) {
        let sub = "";
        for (let k = 0; k <= N; k++) {
          const t = (k / N) * Math.PI * 2;
          const [px, py, pz] = plane(t);
          const s = this.projectToScreen(px, py, pz);
          if (!s) { sub = ""; break; }
          sub += (k === 0 ? "M" : "L") + s[0].toFixed(1) + "," + s[1].toFixed(1) + " ";
        }
        if (sub) d += sub + "Z ";
      }
      sphere3D.setAttribute("d", d);
    }
  },

  // ---- 3D X/Y/Z-Slab ------------------------------------------------------
  // VIEWER.slabs = { x:{full,min,max}, y:{...}, z:{...} } | null — one
  // shared per-axis structure (see SLAB_AXES) instead of three independently
  // maintained states. `full` is the dataset's real coordinate range for
  // that axis (set once in _loadCellsBin() via _dataRange()); `min`/`max`
  // are the mutable current cursor bounds. isCellInsideSlabs(i) is the ONE
  // combined X ∩ Y ∩ Z membership test every slab-aware code path (repaint,
  // Lasso selection in polygon.js, ...) must use instead of re-implementing
  // its own per-axis comparison.
  getSlab(axisKey) {
    return this.slabs ? (this.slabs[axisKey] || null) : null;
  },

  // Resolves a possibly-crossed (min > max) pair into the correct order (raw
  // slider values sorted via Math.min/Math.max before being applied), shared
  // by every axis instead of re-implemented per call site.
  //
  // This is the ONE shared entry point every slab mutation funnels through —
  // a Slab-tab slider drag, a 3D Box face drag, or any programmatic caller
  // all end up here. It always (a) mutates VIEWER.slabs, (b) repaints the
  // cell cloud, (c) refreshes the Slab tab's sliders/labels if built
  // (_slabUIRefreshAll, registered by tabs.js), and (d) redraws the clip-box
  // geometry. Neither of those two redraw steps ever calls back into
  // setSlabRange/resetSlab/resetAllSlabs themselves — that one-way flow is
  // what rules out a slider<->box feedback loop by construction, without
  // needing a separate "programmatic vs. user" flag.
  setSlabRange(axisKey, min, max) {
    if (this._slabEditingLocked()) return;
    const s = this.getSlab(axisKey);
    if (!s) return;
    s.min = Math.min(min, max);
    s.max = Math.max(min, max);
    this.repaint();
    this._slabUIRefreshAll?.();
    this._renderClipBoxOverlay();
    this._notifySlabSelectionChanged();
  },

  resetSlab(axisKey) {
    if (this._slabEditingLocked()) return;
    const s = this.getSlab(axisKey);
    if (!s) return;
    s.min = s.full[0]; s.max = s.full[1];
    this.repaint();
    this._slabUIRefreshAll?.();
    this._renderClipBoxOverlay();
    this._notifySlabSelectionChanged();
  },

  resetAllSlabs() {
    if (this._slabEditingLocked()) return;
    if (!this.slabs) return;
    for (const axis of SLAB_AXES) {
      const s = this.slabs[axis.key];
      if (s) { s.min = s.full[0]; s.max = s.full[1]; }
    }
    this.repaint();
    this._slabUIRefreshAll?.();
    this._renderClipBoxOverlay();
    this._notifySlabSelectionChanged();
  },

  // Cheap O(#axes) check — true iff at least one axis is currently narrower
  // than its full range. Lets _buildColors() skip the O(n) per-cell
  // isCellInsideSlabs() loop entirely in the common "nothing restricted"
  // case.
  _anySlabActive() {
    if (!this.view3D || !this.slabs) return false;
    for (const axis of SLAB_AXES) {
      const s = this.slabs[axis.key];
      if (s && (s.min > s.full[0] || s.max < s.full[1])) return true;
    }
    return false;
  },

  // Combined X ∩ Y ∩ Z membership test for ONE cell. Returns true
  // (unrestricted) outside 3D/spatial contexts, where slabs don't apply.
  isCellInsideSlabs(i) {
    if (!this.view3D || !this.slabs) return true;
    for (const axis of SLAB_AXES) {
      const s = this.slabs[axis.key];
      if (!s) continue;
      const arr = this.fields && this.fields[axis.field];
      if (!arr) continue;
      const v = arr[i];
      if (!Number.isFinite(v) || v < s.min || v > s.max) return false;
    }
    return true;
  },

  // ---- Shared active-slab-selection interface -----------------------------
  // The ONE membership test / active-check every slab-aware consumer must call
  // (repaint, Lasso in polygon.js, and — transitively, via _lastColors' alpha
  // — Stats/Sections/minimap/screenshots). It dispatches on slabSelectionMode
  // so "which cells are visible" has a single definition in both Box and
  // Surface Depth modes. Box and Surface never combine: exactly one filter is
  // consulted, and the inactive mode's own state is left untouched.
  isCellInsideActiveSlabSelection(i) {
    if (this.slabSelectionMode === "surface") {
      return (typeof SURFACE_DEPTH !== "undefined") ? SURFACE_DEPTH.isCellInside(i) : true;
    }
    return this.isCellInsideSlabs(i);
  },
  _anyActiveSlabSelection() {
    if (!this.view3D) return false;
    if (this.slabSelectionMode === "surface") {
      return (typeof SURFACE_DEPTH !== "undefined") && SURFACE_DEPTH.anyActive();
    }
    return this._anySlabActive();
  },

  // Membership against the CONFIGURED bounds, ignoring any suspension.
  //
  // The suspension exists so the whole specimen stays visible during a Region
  // Comparison; this is the companion test for "which cells does the volume
  // the sliders currently describe contain", which is exactly what Region B
  // needs while the specimen around it is deliberately unclipped. Same mode
  // dispatch as isCellInsideActiveSlabSelection — no second geometry.
  _cellInsideConfiguredSlab(i) {
    if (this.slabSelectionMode === "surface") {
      return (typeof SURFACE_DEPTH !== "undefined") ? SURFACE_DEPTH.isCellInside(i) : true;
    }
    return this.isCellInsideSlabs(i);
  },

  // ---- slab snapshot / restore --------------------------------------------
  // A complete, detached copy of everything that defines the active volume:
  // the per-axis bounds AND their full extents, the selection shape, and the
  // Depth-from-Surface interval. Deep-copied, so nothing the sliders do
  // afterwards can reach into it.
  //
  // These two are the ONLY writers used by the comparison workflow, which is
  // what makes "restore A exactly" a single write-back rather than a pile of
  // per-control corrections.
  captureSlabState() {
    const axes = {};
    if (this.slabs) {
      for (const axis of SLAB_AXES) {
        const s = this.slabs[axis.key];
        if (!s) continue;
        axes[axis.key] = { full: [s.full[0], s.full[1]], min: s.min, max: s.max };
      }
    }
    const sd = (typeof SURFACE_DEPTH !== "undefined") ? SURFACE_DEPTH : null;
    return {
      datasetKey: this.meta ? this.meta.name : null,
      mode: this.slabSelectionMode,
      axes,
      surface: sd && sd.status === "ready" ? { min: sd.min, max: sd.max } : null,
    };
  },

  // Write a snapshot back and refresh every dependent surface through the
  // SHARED paths (repaint, slider/label refresh, clip-box overlay), so the
  // restored state is indistinguishable from never having left it.
  // Idempotent: applying the same snapshot twice is a no-op the second time.
  applySlabState(snap) {
    if (!snap) return false;
    // A snapshot belongs to the dataset it was taken in. Cell indices, axis
    // extents and depth values are all dataset-specific, so one that survived
    // a switch must be discarded rather than written onto the new dataset.
    if (this.meta && snap.datasetKey && snap.datasetKey !== this.meta.name) return false;
    if (this.slabs && snap.axes) {
      for (const axis of SLAB_AXES) {
        const src = snap.axes[axis.key];
        const dst = this.slabs[axis.key];
        if (!src || !dst) continue;
        dst.min = src.min;
        dst.max = src.max;
      }
    }
    if (snap.mode && snap.mode !== this.slabSelectionMode) {
      // Through the canonical setter, so the mode buttons, the overlays and
      // SURFACE_DEPTH.onModeChanged all follow.
      this.setSlabSelectionMode(snap.mode);
    }
    if (snap.surface && typeof SURFACE_DEPTH !== "undefined"
        && SURFACE_DEPTH.status === "ready") {
      SURFACE_DEPTH.setRange(snap.surface.min, snap.surface.max);
    }
    this.paintHash++;
    this.repaint();
    this._slabUIRefreshAll?.();
    this._slabModeRefresh?.();
    this._renderClipBoxOverlay();
    this._slabAnalyzeRefresh?.();
    return true;
  },

  // Open every axis to its full extent WITHOUT touching any snapshot. Region B
  // starts from "no restriction" so it is never bounded by Region A.
  openSlabToFullExtent() {
    if (this.slabs) {
      for (const axis of SLAB_AXES) {
        const s = this.slabs[axis.key];
        if (s) { s.min = s.full[0]; s.max = s.full[1]; }
      }
    }
    if (typeof SURFACE_DEPTH !== "undefined" && SURFACE_DEPTH.status === "ready") {
      SURFACE_DEPTH.setRange(SURFACE_DEPTH.full[0], SURFACE_DEPTH.full[1]);
    }
    this.paintHash++;
    this.repaint();
    this._slabUIRefreshAll?.();
    this._slabModeRefresh?.();
    this._renderClipBoxOverlay();
    this._slabAnalyzeRefresh?.();
  },


  // The ONE notification that "which cells the active volume contains" just
  // changed. Every canonical slab mutation ends here — setSlabRange (and so
  // every X/Y/Z slider AND every 3D box face drag, which funnel through it),
  // resetSlab, resetAllSlabs, setSlabSelectionMode, and SURFACE_DEPTH.setRange
  // for the depth slider and its reset. One hook instead of stale-logic bolted
  // onto each individual UI handler.
  //
  // Deliberately O(1) and side-effect-free with respect to the analysis: it
  // marks an already-published SLAB region as outdated and refreshes the Slab
  // tab's button, and it never recomputes membership or issues a request —
  // this fires continuously during a slider or face drag.
  _notifySlabSelectionChanged() {
    // While Region B is being set, the slab describes B — NOT Region A. A is
    // frozen in COMPARE's snapshot and cannot have gone stale, so marking it
    // so would put a false "Analyze again" notice on a region that never
    // moved. The preview count and the B UI are refreshed instead; the count
    // is coalesced to one animation frame inside COMPARE, so a slider drag
    // never runs more than one full cell pass per frame, and no summary,
    // differential expression or request runs at all.
    const settingB = (typeof COMPARE !== "undefined") && COMPARE.slabPhase === "drawing-b";
    // In 3D the slab decides which cells are "in view" as much as the camera.
    this._emitLive("view", this._liveViewThunk || (this._liveViewThunk = () => this.liveViewPayload()));
    if (!settingB && typeof POLYGON !== "undefined") POLYGON.markSlabSelectionStale?.();
    this._slabAnalyzeRefresh?.();
    if (typeof COMPARE !== "undefined") COMPARE.onSlabRegionBChanged?.();
  },

  // While the comparison window is open the two regions are FROZEN, so the
  // sliders and the 3D box must not be able to redefine B underneath it. One
  // guard, consulted by the three canonical mutations below.
  _slabEditingLocked() {
    return (typeof COMPARE !== "undefined") && COMPARE.slabPhase === "open";
  },

  // Switch selection geometry. Preserves each mode's own settings (Box slabs
  // and the surface min/max are never reset here), repaints through the shared
  // path, and swaps which overlay is shown. The first switch INTO surface mode
  // kicks off the (cached) reconstruction via the Slab tab / SURFACE_DEPTH.
  setSlabSelectionMode(mode) {
    mode = (mode === "surface") ? "surface" : "box";
    if (mode === this.slabSelectionMode) return;
    this.slabSelectionMode = mode;
    if (mode === "surface" && this._clipBoxDragFace) this._endClipBoxDrag();
    this.repaint();
    this._renderClipBoxOverlay();
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH.onModeChanged();
    this._slabModeRefresh?.();
    // Box and Surface select different cells, so flipping the mode changes the
    // active volume just as much as moving a bound does.
    this._notifySlabSelectionChanged();
  },

  // ---- 3D Clipping Box ("3D Box") ------------------------------------------
  // Purely a visibility/clipping control surface over the SAME VIEWER.slabs
  // state the Slab tab already owns — see CLIP_BOX_FACES up top. It never
  // computes its own visibility test; cell filtering is exactly
  // isCellInsideSlabs()/_anySlabActive() via _buildColors().

  // Logical bounds (VIEWER.slabs, exact) -> the bounds actually RENDERED.
  // A face sitting exactly at the dataset's full min/max on that axis gets
  // nudged outward by a small fraction of that axis's extent, purely so the
  // boundary faces read as sitting just outside the cloud instead of
  // exactly on its surface — the logical slab values (and therefore which
  // cells are visible) are completely untouched by this.
  _clipBoxDisplayBounds() {
    const sx = this.getSlab("x"), sy = this.getSlab("y"), sz = this.getSlab("z");
    if (!sx || !sy || !sz) return null;
    const b = {};
    for (const axis of SLAB_AXES) {
      const s = this.getSlab(axis.key);
      const extent = (s.full[1] - s.full[0]) || 0;
      const off = extent * CLIP_BOX_EDGE_OFFSET_FRACTION;
      b[`${axis.key}Min`] = s.min <= s.full[0] ? s.min - off : s.min;
      b[`${axis.key}Max`] = s.max >= s.full[1] ? s.max + off : s.max;
    }
    return b;
  },

  // bits: [xBit,yBit,zBit], each 0 (min side) or 1 (max side) — see
  // CLIP_BOX_EDGES/CLIP_BOX_FACE_CORNERS.
  _clipBoxCorner(b, bits) {
    return [
      bits[0] ? b.xMax : b.xMin,
      bits[1] ? b.yMax : b.yMin,
      bits[2] ? b.zMax : b.zMin,
    ];
  },

  _clipBoxFaceCenter(face, b) {
    const c = [(b.xMin+b.xMax)/2, (b.yMin+b.yMax)/2, (b.zMin+b.zMax)/2];
    const idx = { x: 0, y: 1, z: 2 }[face.axis];
    c[idx] = face.bound === "min" ? b[`${face.axis}Min`] : b[`${face.axis}Max`];
    return c;
  },

  // Redraws the box's SVG geometry (edges, 6 handles, at most one
  // hover/drag face-highlight quad) from current VIEWER.slabs + camera.
  // Called whenever slab values change (setSlabRange/resetSlab/
  // resetAllSlabs), the Slab tab activates/deactivates (_syncClipBoxUI),
  // or the camera moves (_notifyOverlaysViewChanged) — never on a timer,
  // never iterating over cells. Hides everything when the Slab tab isn't
  // active, 3D isn't the current geometry, or slabs aren't initialized yet.
  _renderClipBoxOverlay() {
    const edgesEl = document.getElementById("clipbox-edges");
    const faceEl = document.getElementById("clipbox-face-highlight");
    if (!edgesEl || !faceEl) return;
    // The clip box belongs to Box mode ONLY — in Surface Depth mode it is
    // hidden (SURFACE_DEPTH draws its own surface shell + ruler instead), so it
    // can never look as though it represents surface depth.
    const active = typeof TABS !== "undefined" && TABS.activeId === "slab"
      && this.view3D && this.slabs && this.slabSelectionMode === "box";
    if (!active) {
      edgesEl.setAttribute("d", "");
      faceEl.setAttribute("d", "");
      for (const face of CLIP_BOX_FACES) {
        const h = document.getElementById(`clipbox-handle-${face.id}`);
        if (h) h.setAttribute("r", "0");
      }
      return;
    }
    const b = this._clipBoxDisplayBounds();
    let vp = null;
    try { vp = this.deck?.getViewports?.()[0]; } catch (_) { vp = null; }
    if (!b || !vp) { edgesEl.setAttribute("d", ""); faceEl.setAttribute("d", ""); return; }
    const project = (bits) => {
      const p = this._clipBoxCorner(b, bits);
      return this.projectToScreen(p[0], p[1], p[2]);
    };
    let d = "";
    for (const [c1, c2] of CLIP_BOX_EDGES) {
      const p1 = project(c1), p2 = project(c2);
      if (!p1 || !p2) continue;
      d += `M${p1[0].toFixed(1)},${p1[1].toFixed(1)} L${p2[0].toFixed(1)},${p2[1].toFixed(1)} `;
    }
    edgesEl.setAttribute("d", d);
    for (const face of CLIP_BOX_FACES) {
      const h = document.getElementById(`clipbox-handle-${face.id}`);
      if (!h) continue;
      const center = this._clipBoxFaceCenter(face, b);
      const s = this.projectToScreen(center[0], center[1], center[2]);
      if (!s) { h.setAttribute("r", "0"); continue; }
      const isDragging = this._clipBoxDragFace === face;
      const isHover = this._clipBoxHoverFace === face;
      h.setAttribute("cx", s[0].toFixed(1));
      h.setAttribute("cy", s[1].toFixed(1));
      h.setAttribute("r", isDragging ? 7 : isHover ? 6.5 : 5);
      h.classList.toggle("clipbox-handle-active", isDragging);
      h.classList.toggle("clipbox-handle-hover", isHover && !isDragging);
      h.classList.toggle("clipbox-handle-frozen", isDragging && this._clipBoxDragFrozen);
    }
    const highlightFace = this._clipBoxDragFace || this._clipBoxHoverFace;
    if (highlightFace) {
      const corners = CLIP_BOX_FACE_CORNERS[highlightFace.id].map(project);
      if (corners.every(Boolean)) {
        faceEl.setAttribute("d", "M" + corners.map(p => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" L") + " Z");
        faceEl.setAttribute("fill", `var(--axis-${highlightFace.axis})`);
        faceEl.style.opacity = this._clipBoxDragFace ? "0.16" : "0.09";
      } else {
        faceEl.setAttribute("d", "");
      }
    } else {
      faceEl.setAttribute("d", "");
    }
  },

  // World-space camera ray for a screen pixel — shares its core algebra
  // with _unprojectOntoZPlane (same two-NDC-depths-through-the-inverse-
  // projection technique) but returns a general {origin, dir}, not a
  // Z-plane intersection, since face-dragging needs to solve for whichever
  // axis is being dragged, not always Z.
  _worldRayForScreenPoint(vp, sx, sy) {
    const ndcX = (sx / vp.width) * 2 - 1;
    const ndcY = 1 - (sy / vp.height) * 2;
    const pm = vp.projectionMatrix;
    const viewPointAt = (vz) => {
      const w = pm[11] * vz + pm[15];
      return [ndcX * w / pm[0], ndcY * w / pm[5], vz];
    };
    const vm = vp.viewMatrixUncentered;
    const s2 = vm[0]*vm[0] + vm[1]*vm[1] + vm[2]*vm[2];
    const t = [vm[12], vm[13], vm[14]];
    const toWorldRel = (p) => {
      const d = [p[0]-t[0], p[1]-t[1], p[2]-t[2]];
      return [
        (vm[0]*d[0] + vm[1]*d[1] + vm[2] *d[2]) / s2,
        (vm[4]*d[0] + vm[5]*d[1] + vm[6] *d[2]) / s2,
        (vm[8]*d[0] + vm[9]*d[1] + vm[10]*d[2]) / s2,
      ];
    };
    const w1 = toWorldRel(viewPointAt(-1));
    const w2 = toWorldRel(viewPointAt(-10));
    const center = vp.center;
    const origin = [center[0]+w1[0], center[1]+w1[1], center[2]+w1[2]];
    const far    = [center[0]+w2[0], center[1]+w2[1], center[2]+w2[2]];
    return { origin, dir: [far[0]-origin[0], far[1]-origin[1], far[2]-origin[2]] };
  },

  // Robust world-axis drag: closest point on the world-space axis LINE
  // (through `anchor`, direction = unit vector along axisIndex) to the
  // camera ray (standard skew-line closest-point algebra) — works at any
  // camera rotation since it solves directly against the current view/
  // projection matrices, not a fixed screen convention. Returns null when
  // the axis is nearly parallel to the ray (camera looking down the axis),
  // so the caller can freeze the face instead of producing a huge jump.
  _axisDragCoordinate(axisIndex, anchor, rayOrigin, rayDirUnit) {
    const w0 = [anchor[0]-rayOrigin[0], anchor[1]-rayOrigin[1], anchor[2]-rayOrigin[2]];
    const b = rayDirUnit[axisIndex];               // D . R  (D is the unit axis vector)
    const d = w0[axisIndex];                        // D . w0
    const e = w0[0]*rayDirUnit[0] + w0[1]*rayDirUnit[1] + w0[2]*rayDirUnit[2]; // R . w0 (R already unit)
    const denom = 1 - b*b;                          // R . R (=1) - b^2
    if (Math.abs(b) > 0.98 || denom < 1e-4) return null;
    const tAxis = (b*e - d) / denom;
    return anchor[axisIndex] + tAxis;
  },

  // Enforces the min<=max constraint AND a minimum thickness (a fraction of
  // the axis's extent, never one hardcoded world distance — see
  // CLIP_BOX_MIN_THICKNESS_FRACTION) before writing through the SAME
  // setSlabRange() every other slab mutation uses.
  _applyClipBoxDrag(face, newCoord) {
    const s = this.getSlab(face.axis);
    if (!s || !Number.isFinite(newCoord)) return;
    const extent = s.full[1] - s.full[0];
    const minThickness = Math.max(extent / 1000, extent * CLIP_BOX_MIN_THICKNESS_FRACTION);
    if (face.bound === "min") this.setSlabRange(face.axis, Math.min(newCoord, s.max - minThickness), s.max);
    else this.setSlabRange(face.axis, s.min, Math.max(newCoord, s.min + minThickness));
  },

  _onClipBoxHandleHover(face) {
    if (this._clipBoxDragFace) return; // the active drag owns the highlight
    if (this._clipBoxHoverFace === face) return;
    this._clipBoxHoverFace = face;
    this._renderClipBoxOverlay();
  },

  _onClipBoxHandleDown(e, face) {
    if (typeof TABS === "undefined" || TABS.activeId !== "slab" || !this.view3D) return;
    // Same lock the sliders obey: with the comparison window open, Region A
    // and Region B are confirmed and frozen, so the box must not start a drag
    // at all rather than dragging visibly and changing nothing.
    if (this._slabEditingLocked()) return;
    const s = this.getSlab(face.axis);
    const extent = s ? s.full[1] - s.full[0] : 0;
    if (!s || !(extent > 0) || !Number.isFinite(extent)) return; // zero/near-zero-width axis: dragging disabled
    e.preventDefault(); e.stopPropagation();
    this._clipBoxDragFace = face;
    this._clipBoxDragFrozen = false;
    this._setActiveTool("clipbox");
    this._setCameraInteractive(false);
    const svg = document.getElementById("lasso-svg");
    if (svg && svg.setPointerCapture && e.pointerId != null) {
      try { svg.setPointerCapture(e.pointerId); this._clipBoxCapturedPointerId = e.pointerId; } catch (_) {}
    }
    this._renderClipBoxOverlay();
  },

  _onClipBoxPointerMove(e) {
    const face = this._clipBoxDragFace;
    if (!face) return;
    let vp; try { vp = this.deck?.getViewports?.()[0]; } catch (_) { return; }
    if (!vp) return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const rect = wrap.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    const { origin, dir } = this._worldRayForScreenPoint(vp, sx, sy);
    const len = Math.hypot(dir[0], dir[1], dir[2]) || 1;
    const rayDirUnit = [dir[0]/len, dir[1]/len, dir[2]/len];
    const axisIndex = { x: 0, y: 1, z: 2 }[face.axis];
    const b = this._clipBoxDisplayBounds();
    if (!b) return;
    // Any point on the drag axis line works as the anchor (the closest-
    // point math only needs the LINE, not a specific point on it) — the
    // face's own current center is a convenient, always-available one.
    const anchor = this._clipBoxFaceCenter(face, b);
    const newCoord = this._axisDragCoordinate(axisIndex, anchor, origin, rayDirUnit);
    if (newCoord == null) {
      if (!this._clipBoxDragFrozen) { this._clipBoxDragFrozen = true; this._renderClipBoxOverlay(); }
      return;
    }
    if (this._clipBoxDragFrozen) this._clipBoxDragFrozen = false;
    this._applyClipBoxDrag(face, newCoord);
  },

  _onClipBoxPointerUp() {
    if (this._clipBoxDragFace) this._endClipBoxDrag();
  },

  // Single exit for ending a face-drag gesture safely, reused from
  // pointerup/pointercancel/Escape/blur/visibilitychange/tab-switch/
  // dataset-switch — mirrors POLYGON's own closeSession()/_releaseCapture()
  // lifecycle. Always safe/idempotent to call, including when no drag is
  // active.
  _endClipBoxDrag() {
    const svg = document.getElementById("lasso-svg");
    if (svg && svg.releasePointerCapture && this._clipBoxCapturedPointerId != null) {
      try { svg.releasePointerCapture(this._clipBoxCapturedPointerId); } catch (_) {}
    }
    this._clipBoxCapturedPointerId = null;
    this._clipBoxDragFace = null;
    this._clipBoxDragFrozen = false;
    if (this._activeTool === "clipbox") this._activeTool = null;
    this._setCameraInteractive(true);
    this._renderClipBoxOverlay();
  },

  // Keep the 3D box and surface overlays in sync with the active Slab tab.
  // Called from TABS.activate() on every tab switch; also defensively ends an
  // in-progress face drag if the user leaves the Slab tab mid-drag.
  _syncClipBoxUI() {
    const active = typeof TABS !== "undefined" && TABS.activeId === "slab";
    if (!active && this._clipBoxDragFace) this._endClipBoxDrag();
    this._renderClipBoxOverlay();
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH._renderOverlay();
  },

  // One-time wiring (button click, per-handle pointer/hover events, window-
  // level drag-lifecycle listeners) — guarded by _clipBoxWired so calling
  // this again after a dataset switch never adds duplicate listeners.
  _initClipBox() {
    if (this._clipBoxWired) return;
    this._clipBoxWired = true;
    for (const face of CLIP_BOX_FACES) {
      const h = document.getElementById(`clipbox-handle-${face.id}`);
      if (!h) continue;
      h.addEventListener("pointerdown", e => this._onClipBoxHandleDown(e, face));
      h.addEventListener("pointerenter", () => this._onClipBoxHandleHover(face));
      h.addEventListener("pointerleave", () => this._onClipBoxHandleHover(null));
    }
    window.addEventListener("pointermove", e => this._onClipBoxPointerMove(e));
    window.addEventListener("pointerup", () => this._onClipBoxPointerUp());
    window.addEventListener("pointercancel", () => this._endClipBoxDrag());
    window.addEventListener("blur", () => this._endClipBoxDrag());
    document.addEventListener("visibilitychange", () => { if (document.hidden) this._endClipBoxDrag(); });
  },

  // Pre-create the deck canvas's WebGL2 context with preserveDrawingBuffer:true
  // (plus the same attributes deck.gl would request) so the rendered pixels
  // stay readable for capture. WebGL hands out ONE context per canvas, so the
  // Deck built afterwards on this same canvas reuses this context rather than
  // making its own — which serves BOTH the Screenshot dialog and Specimen
  // previews through the one shared _captureCanvasAtDPI path.
  //
  // Safeguard: if a WebGL2 context can't be obtained (unsupported, or an
  // incompatible context already exists on the canvas), we do NOT force a
  // second/incompatible context — we log a clear diagnostic and let deck.gl
  // create whatever it normally would. Capture may then be blank on that
  // device, but the viewer still works and the content-validation gate rejects
  // a blank frame instead of overwriting a good thumbnail with black.
  _ensureCapturableContext(canvas) {
    this._capturableContext = false;
    if (!canvas || typeof canvas.getContext !== "function") return;
    try {
      const gl = canvas.getContext("webgl2", {
        preserveDrawingBuffer: true,
        alpha: true, antialias: true, depth: true, stencil: false,
        premultipliedAlpha: true, powerPreference: "high-performance",
      });
      if (!gl) {
        console.warn("[capture] WebGL2 preserveDrawingBuffer context unavailable on this canvas; " +
          "screenshots/thumbnails may be blank here (viewer unaffected).");
        return;
      }
      const attrs = gl.getContextAttributes ? gl.getContextAttributes() : null;
      this._capturableContext = !!(attrs && attrs.preserveDrawingBuffer);
      if (!this._capturableContext) {
        console.warn("[capture] preserveDrawingBuffer not honored by the driver; captures may be blank.");
      }
    } catch (e) {
      console.warn("[capture] WebGL2 context pre-creation failed:", e && e.message ? e.message : e);
    }
  },

  // ---- deck.gl wiring ------------------------------------------------------
  _initDeck() {
    const d = deck;
    if (this.deck) { try { this.deck.finalize(); } catch {} }
    // A freshly constructed Deck below always starts with controller: true,
    // regardless of whatever a previous instance's flag said — resync so a
    // stale "disabled" flag can't silently leave the new instance's canvas
    // pointer-events stuck off (would otherwise require a tool re-toggle).
    this._cameraInteractive = true;
    if (this._overlayWorkToken) { clearTimeout(this._overlayWorkToken); this._overlayWorkToken = null; }
    // Same reasoning: a pending boundary repaint belongs to the Deck instance
    // (and possibly the dataset) that is being thrown away right here.
    if (this._boundaryRepaintToken) { clearTimeout(this._boundaryRepaintToken); this._boundaryRepaintToken = null; }
    this._invalidateMinimapCache();
    const canvas = document.getElementById("deck-canvas");
    // Make the deck.gl canvas reliably capturable BEFORE deck creates its
    // device on it — see _ensureCapturableContext (this vendored luma.gl build
    // ignores glOptions and never sets preserveDrawingBuffer, so without this
    // the WebGL drawing buffer is not preserved and every drawImage/toDataURL
    // reads black). Must run before `new d.Deck({ canvas })` below.
    this._ensureCapturableContext(canvas);
    const wrap = document.getElementById("viewer-canvas-wrap");
    this._observeViewerResize(wrap);
    const cw = Math.max(1, wrap?.clientWidth  || canvas.clientWidth  || 800);
    const ch = Math.max(1, wrap?.clientHeight || canvas.clientHeight || 600);
    let view, initialViewState;
    if (this.view3D) {
      view = new d.OrbitView({ id: "3d", controller: true, orbitAxis: "Z" });
      initialViewState = this._fitViewState3d(this._dataRange(), cw, ch, this.meta && this.meta.name);
    } else {
      view = new d.OrthographicView({ id: "2d", controller: true, flipY: true });
      initialViewState = this._fitViewState2d(this._dataRange(), cw, ch);
    }
    this.viewState = initialViewState;
    this.deck = new d.Deck({
      canvas,
      views: [view],
      initialViewState,
      controller: true,
      // NB: no glOptions here — this vendored deck.gl (luma.gl device-based)
      // ignores it. preserveDrawingBuffer is set on the pre-created WebGL2
      // context instead (see _ensureCapturableContext, called above).
      // Interruptibility: a real gesture outranks an animation already in
      // the air. A Fit (F key / button) or a section focus runs
      // PVMotion.cameraTo, which drives the camera by writing viewState every
      // frame — so without the kill below, grabbing the canvas mid-flight
      // would let the spring keep overwriting the user's pan or zoom until it
      // settled.
      //
      // interactionState is supplied by this vendored deck.gl on every
      // controller-driven change: Controller.updateViewport() passes
      // {isDragging, isPanning, isZooming, isRotating} through to
      // onViewStateChange (wheel and double-tap set isZooming, pan sets
      // isDragging/isPanning, orbit sets isRotating). It is deliberately
      // ABSENT on programmatic changes, which is exactly the discrimination
      // needed here: cameraTo's own setProps() must not cancel cameraTo.
      onViewStateChange: ({ viewState, interactionState }) => {
        const g = interactionState;
        if (g && (g.isDragging || g.isPanning || g.isZooming || g.isRotating)) {
          const M = window.PVMotion;
          if (M && M._camTween) { M._camTween.kill(); M._camTween = null; }
        }
        this.viewState = viewState;
        this._scheduleOverlayWork();
        this._notifyOverlaysViewChanged();
        // The image TileLayer re-selects its own tiles on every viewport
        // change; the polygon tiles cannot, because PVBoundaries — not a
        // TileLayer — owns tile selection and the LOD rung. This is the one
        // place repaint() is reached from a pan/zoom, and only when the tile
        // set or the LOD actually moved.
        this._scheduleBoundaryRepaint();
      },
      onHover: (info) => this._onHover(info),
      // Render-complete signal — the readiness gate for a Viewer thumbnail
      // capture waits for at least one real deck.gl frame AFTER the fit, rather
      // than trusting a fixed timeout. Every render resolves any pending
      // one-shot frame waiter (see _waitForRenderFrame).
      onAfterRender: () => {
        this._deckRenderedOnce = true;
        if (this._frameWaiters && this._frameWaiters.length) {
          const ws = this._frameWaiters; this._frameWaiters = [];
          for (const fn of ws) { try { fn(); } catch (_) {} }
        }
      },
    });
    // A fresh Deck hasn't drawn yet; the flag flips on the first onAfterRender.
    this._deckRenderedOnce = false;
    // Idempotent — wires once even though _initDeck() itself re-runs on
    // every dataset switch (the underlying #deck-canvas element is static).
    this._wireNeighborhoodPicking();
  },

  // Toggles whether deck.gl's OWN controller processes pointer gestures
  // (pan/rotate/zoom), without touching camera position/target/zoom/
  // rotation. Recreating the View — not just deck.setProps({controller}) —
  // matters: the View instances built in _initDeck() set their OWN
  // `controller: true`, which takes precedence over the top-level Deck prop
  // and would otherwise leave interaction on even after disabling it there.
  // Idempotent: a redundant call with the same value is a no-op.
  _setCameraInteractive(enabled) {
    enabled = !!enabled;
    if (this._cameraInteractive === enabled) return;
    this._cameraInteractive = enabled;
    if (!this.deck) return;
    const d = deck;
    const view = this.view3D
      ? new d.OrbitView({ id: "3d", controller: enabled, orbitAxis: "Z" })
      : new d.OrthographicView({ id: "2d", controller: enabled, flipY: true });
    this.deck.setProps({ controller: enabled, views: [view] });
    // Belt-and-suspenders: also exclude the canvas from hit-testing so hover
    // picking/tooltips don't fire mid-draw either (controller: false alone
    // only stops deck's camera-gesture processing, not onHover picking).
    const c = document.getElementById("deck-canvas");
    if (c) c.style.pointerEvents = enabled ? "" : "none";
  },

  // Debounced scale-bar + minimap update; called from any view-state change.
  // Also retries the clip-box redraw here: deck.gl's getViewports() can
  // transiently throw/return nothing on the FIRST view-state change right
  // after certain camera changes (documented in _update3DScaleBars — self-
  // heals on the next view-state change during a continuous drag, but a
  // single discrete wheel tick may not fire another one) — by 80ms later
  // the frame has always rendered, so this debounced pass guarantees the
  // box catches up even if its immediate, synchronous redraw was skipped.
  _scheduleOverlayWork() {
    if (this._overlayWorkToken) return;
    this._overlayWorkToken = setTimeout(() => {
      this._overlayWorkToken = null;
      this._updateScaleBar();
      this._updateMinimap();
      this._renderClipBoxOverlay();
      if (typeof SECTIONS !== "undefined") SECTIONS._renderPlaneOverlay();
    }, 80);
  },

  // Fan-out to overlay modules so their SVGs stay anchored to data during
  // pan / zoom. Each module exposes its own redraw entry point; we call
  // whichever ones exist (optional chaining keeps this idempotent if a
  // module hasn't been loaded yet).
  _notifyOverlaysViewChanged() {
    // Every camera change reaches this fan-out — a gesture (onViewStateChange),
    // a Fit, a cameraTo spring frame (motion.js), a rotation, a resize — so the
    // LIVE "view" topic is emitted here once rather than at each of them.
    this._emitLive("view", this._liveViewThunk || (this._liveViewThunk = () => this.liveViewPayload()));
    if (typeof POLYGON !== "undefined") POLYGON._renderSVG?.();
    // The 3D volume is stored in world coordinates, so an orbit/zoom/pan only
    // changes where it PROJECTS — never the geometry itself.
    if (typeof VOLSEL !== "undefined") VOLSEL.onViewChanged?.();
    if (typeof COMPARE !== "undefined") COMPARE._renderBSVG?.();
    if (typeof GRADIENT !== "undefined") GRADIENT._redrawOverlay?.();
    this._renderNeighborhoodOverlay();
    this._renderClipBoxOverlay();
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH._renderOverlay();
    if (typeof SECTIONS !== "undefined") SECTIONS._renderPlaneOverlay();
    if (typeof MULTIOMICS !== "undefined") MULTIOMICS._renderSplitOverlay?.();
  },

  // Single-claim tool mutex. Callers pass 'lasso' | 'compare' | 'gradient' to
  // claim, or null to release. Claiming a tool deactivates the OTHER two.
  // We bump a guard token while we're inside _setActiveTool so the
  // deactivation cascade (which itself calls back into _setActiveTool) is
  // a no-op until we finish.
  _setActiveTool(name) {
    if (this._activeTool === name) return;
    if (this._setActiveToolGuard) { this._activeTool = name; return; }
    this._setActiveToolGuard = true;
    try {
      // Gated on drawingArmed (NOT sessionActive): another tool taking over
      // pointer ownership must interrupt an in-progress Lasso drawing
      // attempt (closeSession() — nothing was completed yet, so there's
      // nothing to preserve), but must leave an IDLE, already-completed
      // Lasso result (drawingArmed already false, camera already free)
      // alone — e.g. COMPARE.startDrawB() depends on exactly this to keep
      // region A's selection/panel visible while it claims the mutex for
      // drawing region B.
      if (name !== "lasso"    && typeof POLYGON  !== "undefined" && POLYGON.drawingArmed)  POLYGON.closeSession();
      // ONE narrow exception to the compare mutex: while a slab Region B is
      // being set, the 3D clip box is not a COMPETING tool — it is the second
      // way of editing that very region, alongside the sliders. The sliders
      // never hit this code (they call setSlabRange directly and claim no
      // tool); without the exception, grabbing a box handle would look like a
      // tool switch, cancel Region B, restore Region A, and only then run the
      // drag — so the box would appear to edit the wrong region and then mark
      // it stale. Limited to slabPhase "drawing-b": in "open" the regions are
      // frozen and the box is refused outright (see _onClipBoxHandleDown), and
      // every other tool still cancels.
      const clipBoxEditsRegionB = name === "clipbox"
        && typeof COMPARE !== "undefined" && COMPARE.slabPhase === "drawing-b";
      if (name !== "compare" && !clipBoxEditsRegionB
          && typeof COMPARE !== "undefined" && COMPARE.active) COMPARE.cancelDrawB?.();
      // Keeps the published region: a tool switch is not a reason to discard a
      // finished volume selection, only to stop owning the pointer.
      if (name !== "lasso" && typeof VOLSEL !== "undefined" && VOLSEL.active) {
        VOLSEL.deactivate({ keepSelection: true });
      }
      if (name !== "gradient" && typeof GRADIENT !== "undefined" && GRADIENT.active) GRADIENT.setActive(false);
      if (name !== "clipbox"  && this._clipBoxDragFace) this._endClipBoxDrag();
      this._activeTool = name;
    } finally {
      this._setActiveToolGuard = false;
    }
  },

  // The 3D fit camera for a data range on a cw×ch canvas: the extent occupies ~80% of the smaller
  // canvas dimension, seen from rotationX 30 / rotationOrbit 30. Shared with the Split View chooser's
  // live window (portalwindow.js), which must frame the plinth point cloud exactly as the viewer
  // will frame the full dataset, so the two are one picture at the hand-off.
  // `name`: the dataset — its fit may carry a remembered azimuth (see _initialOrbitFor).
  // The 2D view's opening camera. Also the Split View's live 2D window (portalwindow.js) and the end
  // of its entry flight (portaltransition.js), which must land on exactly this state.
  // Per-axis "contain" fit into a cw × ch canvas with 8 % of padding: the more constrained axis
  // sets the zoom, the specimen is centred.
  _fitViewState2d(r, cw = 800, ch = 800) {
    const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2;
    const w = Math.max(r.x[1]-r.x[0], 1e-6), h = Math.max(r.y[1]-r.y[0], 1e-6);
    const pad = 0.92;
    const zoom = Math.min(Math.log2((cw*pad)/w), Math.log2((ch*pad)/h));
    return { target: [cx, cy, 0], zoom, minZoom: -8, maxZoom: 10 };
  },
  _fitViewState3d(r, cw, ch, name) {
    const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2, cz = (r.z[0]+r.z[1])/2;
    const extent = Math.max(r.x[1]-r.x[0], r.y[1]-r.y[0], r.z[1]-r.z[0]) || 1;
    const zoom = Math.log2(Math.min(cw, ch) * 0.8 / extent);
    return { target: [cx, cy, cz], zoom, rotationX: 30, rotationOrbit: this._initialOrbitFor(name), minZoom: -10, maxZoom: 10 };
  },
  // The orientation a 3D dataset is first shown in, carried over from where the user last turned
  // it: the Home specimen's turntable (specimen.js sets it when its Open button is used) and the
  // Split View window's own drag (portalwindow.js). One record, for one dataset; others keep the
  // default 30°. Session-only on purpose: an orientation is something you set, not a setting.
  _initialOrbit: null,
  _initialOrbitFor(name) {
    const o = this._initialOrbit;
    return o && name && o.name === name && Number.isFinite(o.rotationOrbit) ? o.rotationOrbit : 30;
  },

  _dataRange() {
    const r = { x: [0,1], y: [0,1], z: [0,1] };
    function mm(arr, stride, off) {
      let lo = Infinity, hi = -Infinity;
      if (stride) {
        for (let i = off; i < arr.length; i += stride) {
          const v = arr[i];
          if (!Number.isFinite(v)) continue;
          if (v < lo) lo = v; if (v > hi) hi = v;
        }
      } else {
        for (const v of arr) {
          if (!Number.isFinite(v)) continue;
          if (v < lo) lo = v; if (v > hi) hi = v;
        }
      }
      return (lo === Infinity) ? [0, 1] : [lo, hi];
    }
    if (this.geometryMode === "embedding" && this.positions) {
      // Positions are interleaved [x,y,z, x,y,z, ...]; UMAP has z=0.
      r.x = mm(this.positions, 3, 0);
      r.y = mm(this.positions, 3, 1);
      r.z = [0, 0];
      return r;
    }
    const f = this.fields || {};
    if (f.x) r.x = mm(f.x);
    if (f.y) r.y = mm(f.y);
    if (f.z) r.z = mm(f.z);
    return r;
  },

  // _dataRange() describes the CELL cloud, and a dozen callers depend on that
  // exact meaning — the adaptive cell size, the rotation pivot, the minimap
  // extent, the 3D slab bounds and the landscape spacing all read it. Framing
  // is the one consumer that must also contain the tissue image: an image can
  // extend past its cells on every side, so fitting the cells alone would crop
  // it. Kept as a separate range, gated on an active image layer, so a dataset
  // without one is framed on its cells alone.
  _fitRange() {
    const r = this._dataRange();
    if (!this.imageLayerName || this.geometryMode === "embedding" || this.view3D) return r;
    const IT = this._imageTiles();
    // Every image that is on, not only the one the header names.
    const b = IT && typeof IT.shownBounds === "function" ? IT.shownBounds(this.imageLayerName)
      : (IT && typeof IT.worldBounds === "function" ? IT.worldBounds(this.imageLayerName) : null);
    if (!b) return r;
    return {
      x: [Math.min(r.x[0], b[0]), Math.max(r.x[1], b[2])],
      y: [Math.min(r.y[0], b[1]), Math.max(r.y[1], b[3])],
      z: r.z,
    };
  },

  _fitView(animate) {
    if (!this.deck) return;
    if (this.view3D) { this._fit3D(animate); return; }
    const r = this._fitRange();
    // Per-axis "contain" fit: map each data axis to its own canvas axis and
    // let the more-constrained axis set zoom. Fills + centers the specimen
    // instead of fitting the larger extent into 800px, which would leave dead
    // gutters.
    // (_fitViewState2d: the Split View's live 2D window lands its entry on this very state)
    const _wrap = document.getElementById("viewer-canvas-wrap");
    const cw = (_wrap && _wrap.clientWidth) || 800;
    const ch = (_wrap && _wrap.clientHeight) || 800;
    const { target: [cx, cy], zoom } = this._fitViewState2d(r, cw, ch);
    // Smooth spring fit on explicit user request (button / F key); instant on
    // initial open. cameraTo animates the viewState object, never the canvas,
    // and is a critically damped spring — no duration is passed
    // because a spring has none; it settles from PVMotion.SPRING.response and
    // is grabbable at any point (see onViewStateChange).
    if (animate && window.PVMotion && PVMotion.enabled && PVMotion.cameraTo) {
      this.viewState = Object.assign({}, this.viewState, { minZoom: -8, maxZoom: 10 });
      PVMotion.cameraTo({ zoom, target: [cx, cy, 0] });
    } else {
      this.viewState = { target: [cx, cy, 0], zoom, minZoom: -8, maxZoom: 10 };
      this.deck.setProps({ initialViewState: this.viewState });
      this._updateScaleBar(); this._updateMinimap();
      this._notifyOverlaysViewChanged();
    }
  },

  _fit3D(animate) {
    if (!this.deck || !this.view3D) return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const cw = Math.max(1, wrap?.clientWidth  || 800);
    const ch = Math.max(1, wrap?.clientHeight || 600);
    const r = this._dataRange();
    const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2, cz = (r.z[0]+r.z[1])/2;
    const extent = Math.max(r.x[1]-r.x[0], r.y[1]-r.y[0], r.z[1]-r.z[0]) || 1;
    const zoom = Math.log2(Math.min(cw, ch) * 0.8 / extent);
    const rotX = this.viewState?.rotationX ?? 30;
    const rotO = this.viewState?.rotationOrbit ?? 30;
    if (animate && window.PVMotion && PVMotion.enabled && PVMotion.cameraTo) {
      this.viewState = Object.assign({}, this.viewState, { minZoom: -10, maxZoom: 10 });
      // No duration: cameraTo is a spring (see _fitView).
      PVMotion.cameraTo({ zoom, target: [cx, cy, cz], rotationX: rotX, rotationOrbit: rotO });
    } else {
      this.viewState = { target: [cx, cy, cz], zoom, rotationX: rotX, rotationOrbit: rotO, minZoom: -10, maxZoom: 10 };
      this.deck.setProps({ initialViewState: this.viewState });
      this._updateScaleBar(); this._updateMinimap();
      this._notifyOverlaysViewChanged();
    }
  },

  // ================= Genes → Density (2D) ================================
  // Resolve one stable dataset-aware default in SCREEN pixels. HeatmapLayer's
  // radius is defined in pixels, while the existing robust spacing estimator
  // returns data-space units, so convert through the current OrthographicView
  // zoom. Multiplying the typical on-screen spacing creates a legible local
  // neighborhood; clamps avoid an invisible kernel for very dense datasets or
  // a whole-tissue blur for sparse ones.
  _geneDensityAutoRadiusPixels() {
    const spacingData = this._landscapeSpacing();
    const zoomScale = Math.pow(2, this.viewState?.zoom ?? 0);
    return Math.max(12, Math.min(80, Math.round(spacingData * zoomScale * 8)));
  },

  // Install/clear the selected measured-expression vector without copying it.
  // fetchGene's shared cache remains the scientific-data owner; Density owns
  // only the derived rendering buffer below.
  setGeneDensityVector(geneVector) {
    const D = this.geneDensity;
    D.gene = geneVector?.name || null;
    D.vector = geneVector || null;
    D.category = null;
    if (!D.weights || D.weights.length !== (this.meta?.n_cells || 0)) {
      D.weights = new Float32Array(this.meta?.n_cells || 0);
    }
    D._geneHash++;
  },

  // The cells of the density view whose section did not measure its gene, as
  // a point layer in their own colour (the raw paint underneath the density
  // already gives them the not-measured grey; see NOT_MEASURED_RGBA). null
  // when every visible section measured the gene.
  _densityNotMeasuredLayer(d, colors, vec, s, cs, rotM, opacity) {
    const test = this.geneUnmeasuredTest(vec);
    if (!test) return null;
    const n = this.meta.n_cells, pos = this.positions;
    const idx = [];
    for (let i = 0; i < n; i++) if (colors[i*4+3] > 0 && test(i)) idx.push(i);
    if (!idx.length) return null;
    return new d.ScatterplotLayer({
      id: "cells-gene-density-not-measured",
      data: Uint32Array.from(idx),
      getPosition: (i) => [pos[i*3], pos[i*3+1], pos[i*3+2]],
      getFillColor: (i) => [colors[i*4], colors[i*4+1], colors[i*4+2], colors[i*4+3]],
      radiusUnits: "common",
      getRadius: s.radius * 2,
      radiusMinPixels: s.minPx,
      radiusMaxPixels: s.maxPx,
      stroked: false,
      pickable: false,
      opacity,
      coordinateSystem: cs,
      modelMatrix: rotM,
      updateTriggers: { getFillColor: [this.paintHash], getPosition: [this.positions] },
    });
  },

  clearGeneDensityVector() {
    const D = this.geneDensity;
    D.gene = null;
    D.vector = null;
    if (D.weights) D.weights.fill(0);
    D._geneHash++;
  },

  // Rebuild the ONE dense GPU weight buffer from the sparse selected gene.
  // Only positive finite measured values at valid, currently visible cells
  // contribute. `colors` is the output of the shared visibility pipeline
  // (_buildColors), so section/slab/embedding hiding and a true zero-opacity
  // focus state are honored without inventing a parallel visibility rule.
  _buildGeneDensityWeights(colors) {
    const D = this.geneDensity;
    const n = this.meta?.n_cells || 0;
    if (!D.weights || D.weights.length !== n) D.weights = new Float32Array(n);
    else D.weights.fill(0);
    const g = D.vector;
    if (!g) return D.weights;
    const pos = this.positions;
    for (let k = 0; k < g.indices.length; k++) {
      const i = g.indices[k];
      // Weighted by the linear value, also on a dataset stored in log (_tagGeneVector).
      const v = g.linearOf ? g.linearOf(Number(g.values[k])) : Number(g.values[k]);
      if (i >= n || !(v > 0) || !Number.isFinite(v)) continue;
      if (!Number.isFinite(pos[i*3]) || !Number.isFinite(pos[i*3+1])) continue;
      if (colors[i*4+3] === 0) continue;
      D.weights[i] = v;
    }
    return D.weights;
  },

  // Types → Density. The source is a categorical field and the legend whose
  // shown categories count: `setKey` names that legend's set in
  // VIEWER.visibleSets, read live on every repaint as the legend's own paint
  // reads it, so a row click, All or None reshapes the density at once.
  // `missing` is the field's no-category index; `cmap` a GENE_CMAP id;
  // `radiusPixels` the smoothing radius (0: the dataset-aware default).
  setCategoryDensity({ field, setKey, missing = 255, cmap, radiusPixels = 0 } = {}) {
    const D = this.geneDensity;
    D.gene = null;
    D.vector = null;
    D.category = field
      ? { field, setKey, missing, cmap: cmap || GENE_CMAP.DEFAULT, radiusPixels: radiusPixels || 0 }
      : null;
    D._geneHash++;
  },

  clearCategoryDensity() {
    const D = this.geneDensity;
    if (!D.category) return;
    D.category = null;
    if (D.weights) D.weights.fill(0);
    D._geneHash++;
  },

  // The dense weight buffer for a Types density: 1 for each visible cell of a
  // shown category, 0 elsewhere. The categories shown follow the legend's
  // paint: a cross-tab focus pinned on this field decides alone, otherwise
  // the legend's visible set does. A cell hidden by the shared visibility
  // pipeline (alpha 0 in `colors`) does not count.
  _buildCategoryDensityWeights(colors) {
    const D = this.geneDensity;
    const n = this.meta?.n_cells || 0;
    if (!D.weights || D.weights.length !== n) D.weights = new Float32Array(n);
    else D.weights.fill(0);
    const C = D.category;
    const arr = C ? this.fields?.[C.field] : null;
    if (!arr) return D.weights;
    const focus = this.categoricalFocus;
    const shownSet = focus && focus.field === C.field ? focus.values : this.visibleSets?.[C.setKey];
    // A lookup table over the category indices, so the per-cell test is one
    // typed-array read rather than a Set lookup.
    let shown = null;
    if (shownSet) {
      let top = -1;
      for (const v of shownSet) if (v > top) top = v;
      shown = new Uint8Array(top + 1);
      for (const v of shownSet) if (v >= 0) shown[v] = 1;
    }
    const pos = this.positions;
    for (let i = 0; i < n; i++) {
      const v = arr[i];
      if (v === C.missing) continue;
      if (shown && !shown[v]) continue;
      if (colors[i*4+3] === 0) continue;
      if (!Number.isFinite(pos[i*3]) || !Number.isFinite(pos[i*3+1])) continue;
      D.weights[i] = 1;
    }
    return D.weights;
  },

  // ================= Expression Landscape (2.5D) =========================
  // Height and width are scaled to the LOCAL cell spacing, NOT the full XY
  // extent — extruding to a fraction of the whole tissue width would produce a
  // solid wall far taller than the gap between cells. Tunables (in units of
  // typical cell spacing): max column height ≈ MAX_HEIGHT_SPACINGS·spacing at
  // 1.0×, and default column radius ≈ COL_WIDTH_FRAC·spacing.
  // Height baselines, in units of typical local cell spacing:
  //  • MAX_HEIGHT — the tallest expression column (P99) at Height Scale 1.0×.
  //    Chosen so expression relief is obvious without a wall; the slider
  //    (0.3×–2.5×) then spans ~2×–17× spacing.
  //  • NEUTRAL_HEIGHT — the equal column height in the no-gene state: high
  //    enough to reveal the tilt, low enough to keep the footprint readable.
  _LS_MAX_HEIGHT_SPACINGS: 7,
  _LS_NEUTRAL_HEIGHT_SPACINGS: 1.0,
  _LS_COL_WIDTH_FRAC: 0.55,
  // Smooth-mode grid, in units of the same robust local cell spacing the
  // column geometry uses, so resolution follows the specimen rather than the
  // screen. 2x spacing keeps ~4 cells per grid cell on average.
  _LS_GRID_SPACINGS: 2.0,
  _LS_GRID_MAX: 512,          // hard bound per axis -> <=262k grid cells
  _LS_SUPPORT_MIN: 0.5,       // smoothed valid-cell count below this = absent geometry
  // Baseline point radius for zero-expression cells, as a fraction of spacing.
  // Deliberately well under _LS_COL_WIDTH_FRAC so a point can never read as a
  // short column.
  _LS_ZERO_PT_FRAC: 0.18,
  _LS_ZERO_PT_MIN_PX: 1.0,    // pixel floor so sub-pixel discs stay visible
  // Robust typical cell spacing (data-space units), cached per dataset. One O(n)
  // pass: bucket cells into a ~√n × √n grid and take spacing = √(occupiedArea /
  // n) — the mean spacing over the region cells ACTUALLY occupy, so empty
  // tissue gaps don't inflate it. Bounded and fast for >1M cells; no sampling
  // randomness, no per-cell NN search.
  _landscapeSpacing() {
    const L = this.landscape;
    if (L._spacing && L._spacingKey === this.meta?.name) return L._spacing;
    const p = this.positions, n = this.meta?.n_cells || 0;
    if (!p || n < 4) { L._spacing = 1; L._spacingKey = this.meta?.name; return 1; }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < n; i++) { const x = p[i*3], y = p[i*3+1]; if (x<minX)minX=x; if (x>maxX)maxX=x; if (y<minY)minY=y; if (y>maxY)maxY=y; }
    const w = Math.max(maxX-minX, 1e-6), h = Math.max(maxY-minY, 1e-6);
    const G = Math.max(16, Math.min(1024, Math.round(Math.sqrt(n))));
    const cw = w / G, ch = h / G, cellArea = cw * ch;
    const occ = new Uint8Array(G * G);
    let occupied = 0;
    for (let i = 0; i < n; i++) {
      let gx = ((p[i*3]-minX)/cw)|0; if (gx>=G) gx=G-1; else if (gx<0) gx=0;
      let gy = ((p[i*3+1]-minY)/ch)|0; if (gy>=G) gy=G-1; else if (gy<0) gy=0;
      const k = gy*G+gx; if (!occ[k]) { occ[k]=1; occupied++; }
    }
    const spacing = Math.sqrt((occupied * cellArea) / n) || 1;
    L._spacing = spacing > 0 ? spacing : 1;
    L._spacingKey = this.meta?.name;
    return L._spacing;
  },
  // Max visual column height at 1.0× (data-space units), from local spacing.
  _landscapeMaxHeight() { return this._landscapeSpacing() * this._LS_MAX_HEIGHT_SPACINGS; },
  // Equal column height for the no-gene neutral state (data-space units).
  _landscapeNeutralHeight() { return this._landscapeSpacing() * this._LS_NEUTRAL_HEIGHT_SPACINGS; },
  // The current tallest column height, given the active state — used to frame
  // the camera correctly for either the neutral or expression landscape.
  _landscapeTopHeight() {
    const L = this.landscape;
    const hasGene = !!(L.gene && L.heights && L.status === "ready");
    return hasGene ? this._landscapeMaxHeight() * (L.multiplier || 1) : this._landscapeNeutralHeight();
  },
  // Default column radius (data-space units) — a fraction of local spacing so
  // neighbouring columns keep visible separation.
  _landscapeDefaultWidth() {
    return Math.max(1e-4, this._landscapeSpacing() * this._LS_COL_WIDTH_FRAC);
  },
  // Compose the landscape orbit camera: frames the full XY footprint (columns
  // are short relative to it, so nothing clips), with a moderate tilt that
  // reveals both spatial position AND height — a near-side-on angle would turn
  // tall columns into an opaque curtain.
  _landscapeViewState() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const cw = Math.max(1, wrap?.clientWidth || 800), ch = Math.max(1, wrap?.clientHeight || 600);
    const r = this._dataRange();
    const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2;
    const extent = Math.max(r.x[1]-r.x[0], r.y[1]-r.y[0], 1e-6);
    const zoom = Math.log2(Math.min(cw, ch) * 0.8 / extent);
    const midH = this._landscapeTopHeight() * 0.5;   // frame the CURRENT state's tallest column
    return { target: [cx, cy, midH], zoom, rotationX: 48, rotationOrbit: 20, minZoom: -10, maxZoom: 12 };
  },
  // Enter landscape mode (2D datasets only). Snapshots the COMPLETE pre-landscape
  // visual state (2D camera + paint tab/fn/hash), swaps the live Deck's View to
  // an OrbitView, and flips the flag so repaint() builds the ColumnLayer. The
  // caller (the Expression Landscape tab) then applies the color paint + gene.
  enterLandscape() {
    if (this.view3D || this.landscape.active || !this.deck) return;
    const L = this.landscape;
    L._saved = {
      viewState: this.viewState,
      paintTabId: this.paintTabId,
      paintFn: this.paintFn,
      paintHash: this.paintHash,
    };
    const r = this._dataRange();
    L._extent = Math.max(r.x[1]-r.x[0], r.y[1]-r.y[0], 1e-6);
    if (!L.columnWidth) L.columnWidth = this._landscapeDefaultWidth();
    L.active = true;
    const d = deck;
    const view = new d.OrbitView({ id: "landscape", controller: true, orbitAxis: "Z", near: 0.05, far: 100000 });
    this.viewState = this._landscapeViewState();
    this.deck.setProps({ views: [view], initialViewState: this.viewState });
    // Screen-space selection tools (Lasso/rectangle/circle) mis-select in a
    // tilted orbit view — end any active session and disable the button with an
    // explanatory tooltip while landscape is active (restored on exit). Their
    // normal logic is untouched.
    this._setLandscapeToolsDisabled(true);
    if (this._scSync) this._scSync();   // Styles: hide size/min/max while active
    this._emitLive("dataset", { reason: "landscape", name: this.meta?.name, n: this.meta?.n_cells });
  },
  _setLandscapeToolsDisabled(disabled) {
    if (disabled && typeof POLYGON !== "undefined") POLYGON.closeSession?.();
    const btn = document.getElementById("btn-polygon");
    if (btn) {
      btn.disabled = disabled;
      btn.title = disabled
        ? "Selection tools are unavailable in Expression Landscape (tilted 2.5D view). Leave the tab to use them."
        : "Lasso selection";
    }
  },
  // Leave landscape mode: restore OrthographicView + the exact saved 2D camera
  // AND the complete saved paint state (tab, fn, hash) so the viewer returns to
  // precisely the visual state it had before entering. categorical focus,
  // visibility and colors are never touched by landscape, so they carry over.
  exitLandscape() {
    const L = this.landscape;
    if (!L.active) return;
    L.active = false;
    L.geneReqToken++;                    // ignore any in-flight gene load
    const saved = L._saved || {};
    const d = deck;
    const view = new d.OrthographicView({ id: "2d", controller: true, flipY: true });
    if (saved.viewState) this.viewState = saved.viewState;
    this.deck.setProps({ views: [view], initialViewState: this.viewState });
    if (saved.paintFn !== undefined) {
      this.paintTabId = saved.paintTabId;
      this.paintFn = saved.paintFn;
      this.paintHash = saved.paintHash;
      if (saved.paintTabId != null && typeof TABS !== "undefined") TABS.markPainting(saved.paintTabId);
    }
    L._saved = null;
    L.heights = null;                    // drop the height buffer (one active only)
    this._setLandscapeToolsDisabled(false);   // restore the Lasso button
    this.repaint();                      // rebuild ScatterplotLayer with the restored colors
    if (this._scSync) this._scSync();    // restore the ordinary Styles panel
    this._emitLive("dataset", { reason: "landscape", name: this.meta?.name, n: this.meta?.n_cells });
  },
  // Restore the default landscape camera without changing color/gene/scaling.
  resetLandscapeCamera() {
    if (!this.landscape.active) return;
    this.viewState = this._landscapeViewState();
    this.deck.setProps({ initialViewState: this.viewState });
    this._updateScaleBar(); this._updateMinimap(); this._notifyOverlaysViewChanged();
  },
  // Select (or clear) the gene whose expression drives column height. Reuses
  // fetchGene (shared cache) — no second fetch/store. A stale response from a
  // superseded selection or a dataset switch is dropped (geneReqToken). Builds
  // ONE normalized Float32 height buffer; the raw values stay in geneCache for
  // hover (never a second dense copy).
  async setLandscapeGene(name) {
    const L = this.landscape;
    const token = ++L.geneReqToken;
    L.gene = name || null;
    if (!name) { L.heights = null; L.status = "empty"; L._geneHash++; if (L.active) this.repaint(); this._landscapeUIRefresh?.(); return; }
    L.status = "loading"; this._landscapeUIRefresh?.();
    const g = await this.fetchGene(name);
    if (token !== L.geneReqToken || !L.active) return;   // superseded / left landscape
    if (!g) { L.heights = null; L.status = "error"; L._geneHash++; this.repaint(); this._landscapeUIRefresh?.(); return; }
    L.heights = this._buildLandscapeHeights(g);
    L.status = "ready"; L._geneHash++;
    this.repaint();
    this._landscapeUIRefresh?.();
  },
  // Re-derive heights from the CURRENTLY selected gene (cached) after a
  // scaling / range / (implicit) change — no refetch, no permanent dense copy.
  recomputeLandscapeHeights() {
    const L = this.landscape;
    if (!L.active || !L.gene) return;
    const g = this.geneCache.get(L.gene);
    if (!g) return;
    L.heights = this._buildLandscapeHeights(g);
    L._geneHash++;
    this.repaint();
  },
  // Build a normalized [0,1] visual-height buffer from a sparse gene vector.
  // Applies the visual scaling (log1p/linear), then clamps to the 99th
  // percentile so outliers don't flatten the rest (falling back to the max when
  // P99 is ~0 for very sparse genes, so those still show). Non-finite / negative
  // raw values → 0. A temporary dense array is used then discarded (GC); only
  // the returned Float32 buffer persists.
  _buildLandscapeHeights(g) {
    const n = this.meta.n_cells;
    const heights = new Float32Array(n);
    const log = this.landscape.scaling === "log1p";
    // Log1p and Linear keep their meaning on a dataset stored in log (_tagGeneVector).
    const logOf = g.logOf || Math.log1p, linearOf = g.linearOf;
    // transform into a temp dense array (discarded after this function)
    const dense = new Float32Array(n);
    for (let k = 0; k < g.indices.length; k++) {
      let v = g.values[k];
      if (!Number.isFinite(v) || v < 0) v = 0;
      dense[g.indices[k]] = log ? logOf(v) : (linearOf ? linearOf(v) : v);
    }
    // 99th percentile over every cell that MEASURED the gene (most are 0 for
    // sparse genes). A cell whose section did not measure it holds no value
    // and must not pull the percentile down as a zero; its height stays 0 and
    // it is drawn as a not-measured point (_packLandscape).
    const nm = this.geneUnmeasuredTest(g);
    let pool = dense;
    if (nm) {
      pool = new Float32Array(n);
      let m = 0;
      for (let i = 0; i < n; i++) if (!nm(i)) pool[m++] = dense[i];
      pool = pool.subarray(0, m);
    }
    const sorted = Float32Array.from(pool).sort();
    const m = sorted.length;
    let clamp = m ? (sorted[Math.min(m - 1, Math.floor(0.99 * m))] || 0) : 0;
    if (clamp <= 0) { let mx = 0; for (let i = 0; i < n; i++) if (dense[i] > mx) mx = dense[i]; clamp = mx || 1; }
    const inv = 1 / clamp;
    for (let i = 0; i < n; i++) { const t = dense[i] * inv; heights[i] = t < 0 ? 0 : (t > 1 ? 1 : t); }
    return heights;
  },
  // ======================================================================
  // Landscape derived state (classification, packing, smoothing).
  // All of it is PRESENTATION: L.heights stays the pure normalized scientific
  // value, so tooltips and any aggregate keep reporting raw expression.
  // ======================================================================
  // Stable identities so deck.gl never sees a "changed" prop each frame.
  _LS_MESH_DATUM: [0],
  _LS_ORIGIN_ACCESSOR: () => [0, 0, 0],
  _LS_WHITE: [255, 255, 255, 255],   // identity multiplier for mesh vertex colours
  _lsOverlayPos: null, _lsOverlayCol: null, _lsOverlaySig: null,
  // Is any per-cell interaction state active that the aggregated surface
  // cannot represent faithfully? Only then is the cell overlay drawn.
  _landscapeOverlayActive() {
    return (this.categoricalFocus !== null && this.categoricalFocus !== undefined)
        || !!(this.neighborhoodIndices && this.neighborhoodIndices.length)
        || !!(typeof POLYGON !== "undefined" && POLYGON.selectedIndices && POLYGON.selectedIndices.length);
  },
  _lsConcatPos(P) { this._lsBuildOverlay(P); return this._lsOverlayPos; },
  _lsConcatCol(P) { this._lsBuildOverlay(P); return this._lsOverlayCol; },
  _lsBuildOverlay(P) {
    const sig = `${this.landscape._packedSig}`;
    if (this._lsOverlaySig === sig && this._lsOverlayPos) return;
    const pos = new Float32Array((P.nc + P.nz) * 3), col = new Uint8Array((P.nc + P.nz) * 4);
    pos.set(P.cPos, 0); pos.set(P.zPos, P.nc * 3);
    col.set(P.cCol, 0); col.set(P.zCol, P.nc * 4);
    this._lsOverlayPos = pos; this._lsOverlayCol = col; this._lsOverlaySig = sig;
  },

  // Switch rendering mode. Presentation only: gene, categorical field, camera,
  // filters, selection, focus, visibility and every control value are untouched,
  // and the gene buffer is reused (never refetched).
  setLandscapeMode(mode) {
    const L = this.landscape;
    const m = (mode === "smooth") ? "smooth" : "cells";
    if (L.mode === m) return;
    L.mode = m;
    if (L.active) this.repaint();
    this._landscapeUIRefresh?.();
  },
  // Height scale. Presentation only: it multiplies the elevation baseline and
  // touches neither L.heights (the normalized scientific value) nor the raw
  // expression the tooltip reports.
  setLandscapeMultiplier(v) {
    const L = this.landscape;
    const m = Math.max(this.LS_MIN_MULTIPLIER, Math.min(this.LS_MAX_MULTIPLIER,
      Number.isFinite(+v) ? +v : this.LS_DEFAULT_MULTIPLIER));
    if (m === L.multiplier) return m;
    L.multiplier = m;
    // The camera is deliberately NOT refit here — a manual slider change must
    // never yank the user's view. Reset camera is the explicit way to refit.
    if (L.active) this.repaint();
    return m;
  },
  setLandscapeSigma(v) {
    const L = this.landscape;
    const sg = Math.max(0.4, Math.min(3, +v || 1));
    if (sg === L.smoothSigma) return;
    L.smoothSigma = sg;
    if (L.active && L.mode === "smooth") this.repaint();
  },

  _disposeLandscapeDerived() {
    const L = this.landscape;
    L._cls = null; L._colIdx = null; L._zeroIdx = null; L._splitHash = -1; L._counts = null;
    this._lsOverlayPos = null; this._lsOverlayCol = null; this._lsOverlaySig = null;
    L._packed = null; L._packedSig = null;
    L._grid = null; L._mesh = null; L._smoothSig = null;
    L._smoothCache.clear();
    L._smoothToken++;
  },

  _lsContrast() {
    const c = +this.landscape.heightContrast;
    if (!Number.isFinite(c)) return 1;
    return Math.max(LSFIELD.MIN_CONTRAST, Math.min(LSFIELD.MAX_CONTRAST, c));
  },

  // Classify cells for the CURRENT gene. Cheap (one pass over the sparse
  // vector) and only redone when the gene buffer changes.
  _ensureLandscapeSplit() {
    const L = this.landscape;
    if (L._colIdx && L._splitHash === L._geneHash) return;
    const n = this.meta.n_cells;
    const g = L.gene ? this.geneCache.get(L.gene) : null;
    const c = LSFIELD.classify(g, n);
    L._cls = c.cls;
    const sp = LSFIELD.split(c.cls, n);
    L._colIdx = sp.colIdx; L._zeroIdx = sp.zeroIdx;
    L._counts = { pos: c.posCount, zero: c.zeroCount, anom: c.anomCount };
    L._splitHash = L._geneHash;
  },

  // Gather the two disjoint subsets into compact deck.gl attribute buffers.
  // Signature-cached: a camera move changes nothing here, so no rebuild.
  _packLandscape(colors, omitZeroAlpha = false) {
    const L = this.landscape;
    const hasGene = !!(L.gene && L.heights && L.status === "ready");
    // The theme is in the key for the not-measured grey (a theme switch
    // repaints without touching paintHash).
    const sig = `${L._geneHash}|${this.paintHash}|${hasGene}|${this._lsContrast()}|${L.mode}|${omitZeroAlpha}` +
                `|${this._nmRGBA === NOT_MEASURED_RGBA.light ? "l" : "d"}`;
    if (L._packed && L._packedSig === sig) return L._packed;
    this._ensureLandscapeSplit();
    const P = this.positions, H = L.heights;
    const compact = (source) => {
      if (!omitZeroAlpha) return source;
      let count = 0;
      for (let a = 0; a < source.length; a++) if (colors[source[a]*4+3] > 0) count++;
      const out = new Uint32Array(count);
      let w = 0;
      for (let a = 0; a < source.length; a++) {
        const i = source[a];
        if (colors[i*4+3] > 0) out[w++] = i;
      }
      return out;
    };
    const col = compact(L._colIdx), zer = compact(L._zeroIdx);
    const nc = col.length, nz = zer.length;
    const cPos = new Float32Array(nc * 3), cCol = new Uint8Array(nc * 4), cEl = new Float32Array(nc);
    const zPos = new Float32Array(nz * 3), zCol = new Uint8Array(nz * 4);
    const k = this._lsContrast();
    for (let a = 0; a < nc; a++) {
      const i = col[a];
      cPos[a*3] = P[i*3]; cPos[a*3+1] = P[i*3+1]; cPos[a*3+2] = 0;
      cCol[a*4] = colors[i*4]; cCol[a*4+1] = colors[i*4+1];
      cCol[a*4+2] = colors[i*4+2]; cCol[a*4+3] = colors[i*4+3];
      // Anomalous cells stay at zero height.
      cEl[a] = (hasGene && L._cls[i] === LSFIELD.CLS_POS) ? LSFIELD.contrast(H[i], k) : 0;
    }
    // A cell whose section did not measure the height gene has no reading:
    // it sits at the baseline like a zero (it holds no entry), but in the
    // not-measured grey, never in the colour of a measured zero.
    const nmTest = hasGene ? this.geneUnmeasuredTest(this.geneCache.get(L.gene)) : null;
    const nm = this._nmRGBA || NOT_MEASURED_RGBA.dark;
    for (let a = 0; a < nz; a++) {
      const i = zer[a];
      zPos[a*3] = P[i*3]; zPos[a*3+1] = P[i*3+1]; zPos[a*3+2] = 0;
      if (nmTest && nmTest(i) && colors[i*4+3] > 0) {
        zCol[a*4] = nm[0]; zCol[a*4+1] = nm[1]; zCol[a*4+2] = nm[2]; zCol[a*4+3] = nm[3];
        continue;
      }
      zCol[a*4] = colors[i*4]; zCol[a*4+1] = colors[i*4+1];
      zCol[a*4+2] = colors[i*4+2]; zCol[a*4+3] = colors[i*4+3];
    }
    L._packed = { cPos, cCol, cEl, zPos, zCol, cIdx: col, zIdx: zer, nc, nz };
    L._packedSig = sig;
    return L._packed;
  },

  // Build (or reuse) the smoothed field + surface mesh for the current gene.
  // Recomputed ONLY when dataset, gene, eligible population, resolution,
  // sigma, contrast or height scale change — never on camera movement.
  _ensureLandscapeSmooth(colors) {
    const L = this.landscape;
    if (!(L.gene && L.heights && L.status === "ready")) { L._grid = null; L._mesh = null; return null; }
    const spacing = this._landscapeSpacing();
    const cellSize = spacing * this._LS_GRID_SPACINGS;
    const elevation = this._landscapeMaxHeight() * (L.multiplier || 1);
    const sig = `${this.meta.name}|${L.gene}|${L.scaling}|${L.rangeMode}|${this.paintHash}` +
                `|${cellSize.toFixed(6)}|${L.smoothSigma}|${this._lsContrast()}|${elevation.toFixed(4)}`;
    if (L._mesh && L._smoothSig === sig) return L._mesh;
    const hit = L._smoothCache.get(sig);
    if (hit) { L._grid = hit.grid; L._mesh = hit.mesh; L._smoothSig = sig; return hit.mesh; }

    const n = this.meta.n_cells;
    const r = this._dataRange();
    const desc = this._landscapeColorDesc();
    const arr = desc ? this.fields[desc.field] : null;
    const missing = desc ? (desc.missingValue ?? 255) : 255;
    const nLevels = desc ? desc.levels.length : 1;
    // Not-measured cells (their section lacks the gene) carry no height: they
    // stay out of the smoothed surface instead of pulling it to zero.
    const nmTest = this.geneUnmeasuredTest(this.geneCache.get(L.gene));
    const grid = LSFIELD.buildGrid({
      positions: this.positions, n, values: L.heights,
      eligible: nmTest ? (i) => colors[i*4+3] > 0 && !nmTest(i)
                       : (i) => colors[i*4+3] > 0,        // the shared visibility rule
      catOf: (i) => { if (!arr) return -1; const v = arr[i]; return (v === missing || v >= nLevels) ? -1 : v; },
      nLevels,
      minX: r.x[0], minY: r.y[0], maxX: r.x[1], maxY: r.y[1],
      cellSize, sigma: L.smoothSigma, support: this._LS_SUPPORT_MIN, maxG: this._LS_GRID_MAX,
    });
    const pal = desc ? desc.levels.map(l => (desc.colors && desc.colors[l]) ? hexToRgb(desc.colors[l]) : [136,136,136]) : [];
    const mesh = LSFIELD.buildMesh(grid, {
      elevation, contrast: this._lsContrast(),
      // EXACTLY the palette entry the columns use — same array, same alpha.
      paletteRGBA: (lv) => { const c = pal[lv] || [136,136,136]; return [c[0], c[1], c[2], 230]; },
      missingRGBA: [70, 70, 82, 180],
    });
    L._grid = grid; L._mesh = mesh; L._smoothSig = sig;
    if (L._smoothCache.size >= this.SMOOTH_CACHE_MAX) L._smoothCache.delete(L._smoothCache.keys().next().value);
    L._smoothCache.set(sig, { grid, mesh });
    return mesh;
  },

  // The categorical descriptor the Landscape tab is currently colouring by.
  // Read through the tab so there is never a second copy of that choice.
  _landscapeColorDesc() {
    // TABS.built entries wrap the module as `.mod` — read the tab's own
    // resolved descriptor so the surface can never colour by a second choice.
    const t = (typeof TABS !== "undefined" && TABS.built) ? TABS.built.find(x => x.id === "landscape") : null;
    return (t && t.mod && t.mod._colorDesc) || null;
  },

  // Smoothed local estimate under a data-space point (for the tooltip).
  landscapeSmoothAt(x, y) {
    const L = this.landscape;
    const k = LSFIELD.cellAt(L._grid, x, y);
    if (k < 0) return null;
    const desc = this._landscapeColorDesc();
    const lv = L._grid.cat[k];
    return {
      value: L._grid.height[k],
      support: L._grid.supportCount[k],
      category: (desc && lv >= 0 && lv < desc.levels.length) ? desc.levels[lv] : null,
      fieldLabel: desc ? desc.fieldLabel : null,
    };
  },

  // Raw (original) expression for a cell under the current landscape gene — read
  // from the shared geneCache sparse vector; never a mutated/second copy.
  // The raw count at cell i; NaN where the cell's section did not measure the
  // gene (a reading that does not exist is not a 0 — the hover says so).
  landscapeRawValue(i) {
    const L = this.landscape;
    if (!L.gene) return null;
    const g = this.geneCache.get(L.gene);
    if (!g) return null;
    const nm = this.geneUnmeasuredTest(g);
    if (nm && nm(i)) return NaN;
    const idx = g.indices; let lo = 0, hi = idx.length - 1;
    while (lo <= hi) { const m = (lo+hi) >> 1; if (idx[m] === i) return g.values[m]; if (idx[m] < i) lo = m+1; else hi = m-1; }
    return 0;
  },

  // ---- hover tooltip -------------------------------------------------------
  // rAF-throttled: store the latest pickInfo and coalesce DOM updates to one
  // per frame. Without this, deck.gl's stream of hover events on a dense
  // scatter saturates the main thread during pan / zoom.
  _onHover(info) {
    const cellIndex = this._cellIndexFromPick(info);
    if (info && cellIndex == null) {
      // A pick that resolves to no cell at all (image tiles) — rewrite to the
      // "nothing picked" sentinel so _renderHover hides the tooltip instead of
      // indexing fields[] with a foreign, tile-local number.
      info = { ...info, index: -1 };
    } else if (info && cellIndex !== info.index) {
      info = { ...info, index: cellIndex };
    }
    this._pendingHover = info;
    this._liveHoverInfo = info;
    this._emitLive("hover", this._liveHoverThunk || (this._liveHoverThunk = () => this._liveHoverPayload()));
    if (this._hoverScheduled) return;
    this._hoverScheduled = true;
    requestAnimationFrame(() => {
      this._hoverScheduled = false;
      this._renderHover(this._pendingHover);
    });
  },
  _renderHover(info) {
    const tt = document.getElementById("hover-tooltip");
    // Smooth Landscape: the surface is one aggregated mesh, so there is no
    // cell under the cursor. Report the LOCAL ESTIMATE and its support, and
    // say so explicitly — never a raw per-cell expression value.
    if (info && info.layer && info.layer.id === "cells-landscape-smooth") {
      const c = info.coordinate;
      const est = (c && c.length >= 2) ? this.landscapeSmoothAt(c[0], c[1]) : null;
      if (!est) { tt.style.display = "none"; return; }
      tt.style.display = "block";
      tt.style.left = (info.x + 12) + "px";
      tt.style.top  = (info.y + 12) + "px";
      const L = this.landscape;
      const parts = [`<strong>Smoothed estimate</strong>`];
      if (est.category) parts.push(`<span class="muted">${est.fieldLabel || "Category"} (modal):</span> ${est.category}`);
      parts.push(`<span class="muted">${L.gene} local mean:</span> ${est.value.toFixed(3)} <span class="muted">(normalized)</span>`);
      parts.push(`<span class="muted">support:</span> ${est.support.toFixed(1)} cells`);
      tt.innerHTML = parts.join("<br>");
      return;
    }
    if (!info || info.index == null || info.index < 0) { tt.style.display = "none"; return; }
    tt.style.display = "block";
    tt.style.left = (info.x + 12) + "px";
    tt.style.top  = (info.y + 12) + "px";
    const i = info.index;
    let html = `<strong>cell ${i}</strong>`;
    // Cell type if present
    if (this.fields.cell_type_idx && this.meta.cell_types) {
      const v = this.fields.cell_type_idx[i];
      if (v !== (this.meta.cell_type_missing_idx ?? 255))
        html += `<br>${this.meta.cell_types[v] ?? "?"}`;
    }
    const xyz = this.fields.z
      ? `(${this.fields.x[i].toFixed(0)}, ${this.fields.y[i].toFixed(0)}, ${this.fields.z[i].toFixed(0)})`
      : `(${this.fields.x[i].toFixed(0)}, ${this.fields.y[i].toFixed(0)})`;
    html += `<br><span class="muted">${xyz}</span>`;
    // Let tabs add hover info too
    const extra = TABS.hoverInfo(i);
    if (extra) html += `<br>${extra}`;
    // And the Gating panel, while it is open: this cell's two channel values
    // and which side of the gate it is on — the tissue highlight, in words.
    if (typeof GATING !== "undefined" && typeof GATING.hoverLine === "function") {
      let g = "";
      try { g = GATING.hoverLine(i) || ""; } catch (e) { g = ""; }
      if (g) html += `<br>${g}`;
    }
    tt.innerHTML = html;
  },

  // ---- right panel lane + resize handling ----------------------------------
  // The analysis panels that open on the right are absolutely positioned
  // overlays and reserve no space of their own. So that the cell area ends
  // exactly at their left edge, ONE lane is reserved through the class
  // pv-right-lane, however many panels are open at once.
  RIGHT_LANE_PANELS: [
    "#gradient-popup", "#compare-popup", "#violin-popup", "#sections-popup",
    "#alluvial-panel.alluvial-floating",
    // Dockable panel: only the UNDOCKED state reserves the lane. Docked it is
    // ordinary Types content and must not narrow the cell viewer.
    "#marker-dotplot-panel.pv-panel-floating",
    "#niche-enrichment-panel.pv-panel-floating",
    "#cell-type-distribution-panel.pv-panel-floating",
    "#ridgeline-panel.pv-panel-floating",
    "#differential-expression-panel.pv-panel-floating",
    "#multiomics-panel.pv-panel-floating",
    "#multiomics-result-panel.pv-panel-floating",
    // Under the lens (lens.js). It reads what the canvas shows, so it must
    // never sit ON the canvas: the lane makes the canvas end at its left edge.
    "#lens-panel",
    // Gating is float-only, and it reserves the lane on purpose (unlike Export
    // data): its whole point is the tissue lighting up beside it, so it must
    // never sit on top of the cells it is gating.
    "#gating-panel.pv-panel-floating",
    // The region summary: the region it describes stays in view beside it.
    "#region-panel",
  ],
  _anyRightPanelVisible() {
    for (const sel of this.RIGHT_LANE_PANELS) {
      const el = document.querySelector(sel);
      if (el && el.offsetParent !== null) return true;   // actually visible
    }
    return false;
  },
  _syncRightLane() {
    const on = this._anyRightPanelVisible();
    document.body.classList.toggle("pv-right-lane", on);
  },

  // ONE ResizeObserver on #viewer-canvas-wrap, batched per animation frame. It
  // calls only the existing refresh paths: deck.gl resizes its own drawing
  // buffer (no fixed width/height in the Deck constructor), and the scale bar,
  // minimap, lasso outline and the volume and gradient overlays compute against
  // wrap.clientWidth and are updated here. No parallel sizing logic, no
  // clipping of cell coordinates.
  //
  // A second, very narrow MutationObserver watches ONLY the panels' visibility
  // (style/class), not their size: it alone decides whether the lane is
  // reserved; the resulting width change then goes through the same
  // ResizeObserver.
  _observeViewerResize(wrap) {
    if (this._resizeObserved || !wrap || typeof ResizeObserver === "undefined") return;
    this._resizeObserved = true;
    let pending = 0;
    const refresh = () => {
      if (pending) return;
      pending = requestAnimationFrame(() => {
        pending = 0;
        if (!this.deck) return;
        this.repaint();
        this._updateScaleBar();
        this._updateMinimap();
        // SECOND frame for the overlay re-projection, and only for it.
        //
        // Every overlay in _notifyOverlaysViewChanged() projects world
        // coordinates through deck.getViewports()[0]. deck.gl picks up a
        // canvas resize in its OWN tick, whose ordering against this observer
        // callback is not guaranteed — so after a single rAF getViewports()
        // may still describe the PRE-resize width. Projecting against that
        // stale viewport would leave, for example, the 3D volume's outline and
        // handles beside the very cells they enclose once the region summary
        // panel narrows the viewer.
        //
        // Waiting one more frame guarantees the final post-resize viewport is
        // in place. This is the same reasoning POLYGON's own resize observer
        // applies to _renderSVG(); doing it here handles it once for every
        // overlay that re-projects, instead of per module.
        //
        // repaint/scale bar/minimap stay on the first frame: they do not read
        // the viewport projection and there is no reason to delay them.
        requestAnimationFrame(() => {
          if (!this.deck) return;
          this._notifyOverlaysViewChanged();
        });
      });
    };
    new ResizeObserver(refresh).observe(wrap);
    if (typeof MutationObserver !== "undefined") {
      const mo = new MutationObserver(() => this._syncRightLane());
      for (const sel of this.RIGHT_LANE_PANELS) {
        const el = document.querySelector(sel.split(".")[0]) || document.querySelector(sel);
        if (el) mo.observe(el, { attributes: true, attributeFilter: ["style", "class"] });
      }
      this._syncRightLane();
    }
  },

  // ---- scale bar -----------------------------------------------------------
  _updateScaleBar() {
    const sb2 = document.getElementById("scale-bar");
    const sb3 = document.getElementById("scale-bar-3d");
    if (this.view3D) {
      if (sb2) sb2.style.display = "none";
      if (sb3) sb3.style.display = "";
      this._update3DScaleBars();
      return;
    }
    if (sb3) sb3.style.display = "none";
    if (sb2) sb2.style.display = "";
    if (!this.viewState) return;
    const zoom = this.viewState.zoom ?? 0;
    const scale = Math.pow(2, zoom);                 // 1 data unit → `scale` px
    const snapped = this._snapNice(100 / scale);
    const px = snapped * scale;
    const label = this._fmtUnit(snapped);
    document.getElementById("scale-bar-line").style.width = px + "px";
    document.getElementById("scale-bar-label").textContent = label;
  },

  _snapNice(units) {
    const candidates = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
    return candidates.reduce((b, c) => Math.abs(c - units) < Math.abs(b - units) ? c : b, candidates[0]);
  },

  _fmtUnit(n) {
    const u = this.meta?.spatial?.units || "u";
    if (u === "µm" && n >= 1000) return `${(n/1000)} mm`;
    return `${n} ${u}`;
  },

  // Compute per-axis pixel/data-unit derivatives by projecting unit-vector
  // offsets through the current viewport. Snap to a nice round data length
  // whose pixel size is closest to ~100 px, then update DOM.
  _update3DScaleBars() {
    // deck.gl's getViewports() throws an assertion error if called before
    // the first frame has rendered (no viewport array yet). Swallow it —
    // we'll re-run on the next viewState change.
    let vp;
    try { vp = this.deck?.getViewports?.()[0]; }
    catch (_) { return; }
    if (!vp) return;
    const r = this._dataRange();
    const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2, cz = (r.z[0]+r.z[1])/2;
    let origin;
    try { origin = vp.project([cx, cy, cz]); }
    catch (_) { return; }
    if (!origin) return;
    const axes = [
      { id: "x", basis: [cx+1, cy, cz] },
      { id: "y", basis: [cx, cy+1, cz] },
      { id: "z", basis: [cx, cy, cz+1] },
    ];
    const candidates = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000];
    const targetPx = 100;
    for (const a of axes) {
      let p;
      try { p = vp.project(a.basis); }
      catch (_) { continue; }
      if (!p) continue;
      const dx = p[0] - origin[0], dy = p[1] - origin[1];
      const pxPerUnit = Math.hypot(dx, dy) || 1e-6;
      // Pick candidate whose pixel length is closest to 100 px.
      let best = candidates[0], bestErr = Infinity;
      for (const c of candidates) {
        const err = Math.abs(c * pxPerUnit - targetPx);
        if (err < bestErr) { bestErr = err; best = c; }
      }
      const px = Math.max(2, Math.min(220, best * pxPerUnit));
      const line = document.querySelector(`.sb3-line-${a.id}`);
      const lbl  = document.querySelector(`.sb3-label-${a.id}`);
      if (line) line.style.width = px.toFixed(1) + "px";
      if (lbl)  lbl.textContent  = this._fmtUnit(best);
    }
    this._updateOrientationGizmo(vp);
  },

  // Per-axis anisotropic scale, normalized so the longest axis is 1 — keeps
  // the gizmo inside its fixed bounding box even when scaling is active.
  // Defaults to isotropic (1,1,1) since nothing in the app sets it; set
  // VIEWER.axisScale = {x, y, z} to drive it.
  _axisScaleFactors() {
    const s = this.axisScale;
    if (!s) return { x: 1, y: 1, z: 1 };
    const ax = Math.abs(s.x ?? 1), ay = Math.abs(s.y ?? 1), az = Math.abs(s.z ?? 1);
    const max = Math.max(ax, ay, az) || 1;
    return { x: ax / max, y: ay / max, z: az / max };
  },

  // Deterministic (non-random) sample of the full 3D cell cloud, centered on
  // the dataset's bounding-box center and scaled to a SHARED max-extent so
  // relative X/Y/Z proportions survive (independently normalizing each axis
  // would distort the shape — a genuinely flat/elongated dataset must look
  // flat/elongated here too). Cached and only rebuilt when the dataset,
  // geometry mode, or axis-scale config changes — never per animation frame.
  _ensureGizmoCloudSample() {
    const GIZMO_CLOUD_SAMPLE_N = 1200;
    const key = `${this.meta?.name || "_"}|${this.geometryMode}|${JSON.stringify(this.axisScale || null)}`;
    if (this._gizmoCloudKey === key) return this._gizmoCloudSample;
    this._gizmoCloudKey = key;
    this._gizmoCloudSample = null;
    const f = this.fields;
    if (!this.view3D || !f || !f.x || !f.y || !f.z) return null; // 2D / embedding / no-3D-coords
    const n = f.x.length;
    if (n === 0) return null;
    const r = this._dataRange();
    const cx = (r.x[0] + r.x[1]) / 2, cy = (r.y[0] + r.y[1]) / 2, cz = (r.z[0] + r.z[1]) / 2;
    const af = this._axisScaleFactors();
    const ex = (r.x[1] - r.x[0]) * af.x, ey = (r.y[1] - r.y[0]) * af.y, ez = (r.z[1] - r.z[0]) * af.z;
    // Single uniform fit divisor (largest post-axis-scale extent) — NOT one
    // divisor per axis, which would stretch each axis to fill the same
    // length and destroy the dataset's actual proportions.
    const maxExtent = Math.max(ex, ey, ez) || 1;
    const step = Math.max(1, Math.floor(n / GIZMO_CLOUD_SAMPLE_N));
    const pts = [];
    for (let i = 0; i < n; i += step) {
      const x = f.x[i], y = f.y[i], z = f.z[i];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      pts.push(
        (x - cx) * af.x / maxExtent,
        (y - cy) * af.y / maxExtent,
        (z - cz) * af.z / maxExtent,
      );
    }
    // Need at least 3 points for a fillable hull; otherwise silently skip
    // the silhouette (sparse/degenerate 3D datasets keep the axis triad).
    this._gizmoCloudSample = pts.length >= 9 ? new Float32Array(pts) : null;
    return this._gizmoCloudSample;
  },

  // Andrew's monotone-chain 2D convex hull, O(n log n). Input/output are
  // flat [x,y] pairs; returns the hull vertices in CCW order (or fewer than
  // 3 points if the input is too degenerate/collinear to form a polygon).
  _convexHull2D(pts) {
    const n = pts.length;
    if (n < 3) return pts.slice();
    const sorted = pts.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const cross = (o, a, b) => (a[0]-o[0])*(b[1]-o[1]) - (a[1]-o[1])*(b[0]-o[0]);
    const lower = [];
    for (const p of sorted) {
      while (lower.length >= 2 && cross(lower[lower.length-2], lower[lower.length-1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const p = sorted[i];
      while (upper.length >= 2 && cross(upper[upper.length-2], upper[upper.length-1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  },

  // Subtle gray silhouette of the cached cell-cloud sample, drawn BEHIND the
  // axis triad using the exact same view-matrix rotation. Unlike the axis
  // arms, points are NOT individually re-normalized to unit length (that
  // would collapse the whole cloud onto a sphere) — instead deck.gl's
  // zoom-baked scale is cancelled with ONE shared scalar (the raw,
  // un-normalized length of the rotated X axis), which is valid because the
  // view matrix's rotation columns are always equal length at any zoom/
  // rotation (a uniform-scale rotation matrix keeps all columns the same
  // length by construction).
  _drawGizmoCloudSilhouette(ctx, m, cx, cy, R) {
    const pts = this._ensureGizmoCloudSample();
    if (!pts) return;
    const zoomLen = Math.hypot(m[0], m[1], m[2]) || 1;
    const SIL_FILL = 0.86;   // point-projection scale, relative to canvas radius
    const SIL_CLIP = 0.90;   // hard clip radius — keeps the hull off the labels
    const s = (R * SIL_FILL) / zoomLen;
    const n = pts.length / 3;
    const screen = new Array(n);
    for (let i = 0; i < n; i++) {
      const x = pts[i*3], y = pts[i*3+1], z = pts[i*3+2];
      const rx = m[0]*x + m[4]*y + m[8]*z;
      const ry = m[1]*x + m[5]*y + m[9]*z;
      screen[i] = [cx + rx * s, cy - ry * s]; // screen Y flipped, same convention as the arms
    }
    const hull = this._convexHull2D(screen);
    if (hull.length < 3) return; // near-collinear projection — nothing sensible to fill
    const isLight = document.body.classList.contains("theme-light");
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, R * SIL_CLIP, 0, Math.PI * 2);
    ctx.clip();
    ctx.beginPath();
    ctx.moveTo(hull[0][0], hull[0][1]);
    for (let i = 1; i < hull.length; i++) ctx.lineTo(hull[i][0], hull[i][1]);
    ctx.closePath();
    ctx.globalAlpha = 1;
    ctx.fillStyle = isLight ? "rgba(60,60,66,0.16)" : "rgba(220,224,232,0.14)";
    ctx.fill();
    ctx.strokeStyle = isLight ? "rgba(60,60,66,0.34)" : "rgba(220,224,232,0.30)";
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  },

  // Viewport-space XYZ orientation gizmo: rotates with the scene but stays
  // fixed in screen space. Direction vectors have w=0, so transforming them
  // by the camera's view matrix naturally drops translation and leaves only
  // rotation — no need to decompose/re-derive a separate rotation matrix.
  _updateOrientationGizmo(vp) {
    const canvas = document.getElementById("orientation-gizmo");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const W = canvas.width, H = canvas.height;
    ctx.clearRect(0, 0, W, H);
    const m = vp?.viewMatrix;
    if (!m) return;

    // deck.gl's view matrix bakes the current zoom/distance into its columns
    // (they aren't unit length), so normalize each rotated axis back to unit
    // length — otherwise the gizmo would balloon or collapse as the user zooms.
    const rotate = (dx, dy, dz) => {
      const rx = m[0] * dx + m[4] * dy + m[8]  * dz;
      const ry = m[1] * dx + m[5] * dy + m[9]  * dz;
      const rz = m[2] * dx + m[6] * dy + m[10] * dz;
      const len = Math.hypot(rx, ry, rz) || 1;
      return [rx / len, ry / len, rz / len];
    };
    const scale = this._axisScaleFactors();
    const cx = W / 2, cy = H / 2;
    const R = Math.min(W, H) / 2;
    const TRIAD_FILL = 0.82;       // fraction of the canvas radius the triad spans
    const armLen = R * TRIAD_FILL;
    const ARROW_LEN = 6, ARROW_HALF_W = 2.5, LABEL_GAP = 5;

    // Cell-cloud silhouette — drawn first so it sits BEHIND the axis triad.
    this._drawGizmoCloudSilhouette(ctx, m, cx, cy, R);

    const axes = [
      { id: "X", dir: rotate(1, 0, 0), color: "#ff6b81", factor: scale.x },
      { id: "Y", dir: rotate(0, 1, 0), color: "#6fe0bd", factor: scale.y },
      { id: "Z", dir: rotate(0, 0, 1), color: "#5b7bff", factor: scale.z },
    ].map(a => ({ ...a, len: Math.max(8, armLen * a.factor) }))
     .sort((a, b) => a.dir[2] - b.dir[2]); // back-to-front: farthest first

    ctx.font = "700 8px 'JetBrains Mono', monospace";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.lineWidth = 1.5;

    for (const a of axes) {
      const tipX = cx + a.dir[0] * a.len;
      const tipY = cy - a.dir[1] * a.len; // screen Y is flipped vs camera-up
      // Screen-space direction of this axis, used to orient the arrowhead
      // and push the label outward past the tip. Guard the degenerate case
      // (axis pointing straight at/away from the camera projects to ~0 length).
      let ddx = tipX - cx, ddy = tipY - cy;
      const dlen = Math.hypot(ddx, ddy);
      if (dlen > 1e-4) { ddx /= dlen; ddy /= dlen; } else { ddx = 0; ddy = -1; }

      // Continuous depth cue instead of a hard facing/away cutoff.
      const depthT = (a.dir[2] + 1) / 2; // 0 = away from camera, 1 = toward it
      const lineAlpha = 0.6 + 0.4 * depthT;
      const labelAlpha = 0.8 + 0.2 * depthT;

      ctx.strokeStyle = a.color;
      ctx.fillStyle = a.color;
      ctx.globalAlpha = lineAlpha;

      // Shaft stops short of the tip so the arrowhead sits cleanly on top.
      const shaftX = tipX - ddx * ARROW_LEN, shaftY = tipY - ddy * ARROW_LEN;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(shaftX, shaftY);
      ctx.stroke();

      // Small triangular arrowhead (no endpoint dot).
      const perpX = -ddy * ARROW_HALF_W, perpY = ddx * ARROW_HALF_W;
      ctx.beginPath();
      ctx.moveTo(tipX, tipY);
      ctx.lineTo(shaftX + perpX, shaftY + perpY);
      ctx.lineTo(shaftX - perpX, shaftY - perpY);
      ctx.closePath();
      ctx.fill();

      // Label: always drawn (not gated on facing the camera), upright, and
      // clamped fully inside the canvas so it never clips regardless of
      // camera orientation.
      let lx = tipX + ddx * LABEL_GAP, ly = tipY + ddy * LABEL_GAP;
      const halfW = ctx.measureText(a.id).width / 2 + 1, halfH = 5;
      lx = Math.min(Math.max(lx, halfW), W - halfW);
      ly = Math.min(Math.max(ly, halfH), H - halfH);
      ctx.globalAlpha = labelAlpha;
      ctx.fillText(a.id, lx, ly);
    }
    ctx.globalAlpha = 1;
  },

  // ---- minimap -------------------------------------------------------------
  // The dot pass is the slow part (one fillRect per sampled cell). We cache
  // it into an offscreen canvas keyed by (dataset, geometryMode); only the
  // viewport rectangle is redrawn on every view-state change.
  _renderMinimapCells() {
    if (!this.fields) return null;
    // Rotation is part of the cache key — the overview and its viewport rect
    // must re-render when the 2D presentation angle changes.
    const key = `${this.meta?.name || "_"}|${this.geometryMode}|${this.embedName || ""}|rot${this.rotation2D || 0}`;
    if (this._minimapCacheKey === key && this._minimapCellsCanvas) {
      return this._minimapCellsCanvas;
    }
    const cv = document.getElementById("minimap-canvas");
    const W = cv.width, H = cv.height;
    const off = document.createElement("canvas");
    off.width = W; off.height = H;
    const octx = off.getContext("2d");
    octx.clearRect(0, 0, W, H);
    const isLight = document.body.classList.contains("theme-light");
    octx.fillStyle = isLight ? "rgba(40,30,18,0.5)" : "rgba(180,180,200,0.5)";
    // Precompute the SAME rotation the main view uses, once, and inline it in
    // the plotting loop (calling _rot() per cell would recompute cos/sin and
    // _dataRange() 4000× per redraw). At 0° cos=1/sin=0 → no rotation.
    const r = this._dataRange();
    const a = this._rotAngleRad();
    const cosA = Math.cos(a), sinA = Math.sin(a);
    const cx = (r.x[0] + r.x[1]) / 2, cy = (r.y[0] + r.y[1]) / 2;
    const rot = (x, y) => {
      if (!a) return [x, y];
      const ddx = x - cx, ddy = y - cy;
      return [cx + cosA * ddx - sinA * ddy, cy + sinA * ddx + cosA * ddy];
    };
    // Rotated bounding box (from the four data-range corners) so a 90°/270°
    // overview swaps width/height and still fills the minimap without clipping.
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const px of [r.x[0], r.x[1]]) for (const py of [r.y[0], r.y[1]]) {
      const [qx, qy] = rot(px, py);
      if (qx < minX) minX = qx; if (qx > maxX) maxX = qx;
      if (qy < minY) minY = qy; if (qy > maxY) maxY = qy;
    }
    const dx = maxX - minX, dy = maxY - minY;
    const sxN = W / (dx || 1), syN = H / (dy || 1);
    const s = Math.min(sxN, syN) * 0.92;
    const ox = (W - dx * s) / 2 - minX * s;
    const oy = (H - dy * s) / 2 - minY * s;
    let xs, ys, n;
    if (this.geometryMode === "embedding" && this.positions) {
      n = this.meta.n_cells;
      // Read x/y from interleaved positions
      const step = Math.max(1, Math.floor(n / 4000));
      for (let i = 0; i < n; i += step) {
        const x = this.positions[i*3], y = this.positions[i*3+1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const [qx, qy] = rot(x, y);
        octx.fillRect(qx*s + ox, qy*s + oy, 1, 1);
      }
    } else {
      xs = this.fields.x; ys = this.fields.y; n = xs.length;
      const step = Math.max(1, Math.floor(n / 4000));
      for (let i = 0; i < n; i += step) {
        const [qx, qy] = rot(xs[i], ys[i]);
        octx.fillRect(qx*s + ox, qy*s + oy, 1, 1);
      }
    }
    this._minimapCellsCanvas = off;
    this._minimapCacheKey = key;
    this._minimapTx = { s, ox, oy };
    return off;
  },
  _invalidateMinimapCache() {
    this._minimapCellsCanvas = null;
    this._minimapCacheKey = null;
  },
  _updateMinimap() {
    if (this.view3D) { document.getElementById("minimap-container").style.display = "none"; return; }
    document.getElementById("minimap-container").style.display = "";
    const cv = document.getElementById("minimap-canvas");
    const ctx = cv.getContext("2d");
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    const dots = this._renderMinimapCells();
    if (dots) ctx.drawImage(dots, 0, 0);
    // viewport rectangle
    if (this.viewState && this._minimapTx) {
      const { s, ox, oy } = this._minimapTx;
      const wrap = document.getElementById("viewer-canvas-wrap");
      const w = wrap.clientWidth, h = wrap.clientHeight;
      const zoom = Math.pow(2, this.viewState.zoom ?? 0);
      const viewW = w / zoom, viewH = h / zoom;
      const tx = this.viewState.target[0], ty = this.viewState.target[1];
      const x0 = (tx - viewW/2) * s + ox, y0 = (ty - viewH/2) * s + oy;
      // The viewport rectangle is CHROME, not an encoded mark — the cells
      // behind it are drawn in neutral grey — so it follows the accent token
      // like every other affordance. Cached per theme: _updateMinimap runs on
      // every camera move, and getComputedStyle on the render path is exactly
      // the kind of per-frame work this scene cannot afford.
      const isLight = document.body.classList.contains("theme-light");
      if (this._minimapStroke == null || this._minimapStrokeLight !== isLight) {
        this._minimapStrokeLight = isLight;
        // Read off <body>, NOT <html>: the cream palette is declared on
        // `body.theme-light`, so :root still resolves to the dark value.
        const tok = getComputedStyle(document.body)
          .getPropertyValue("--accent").trim();
        this._minimapStroke = tok || (isLight ? "#17715A" : "#6FE0BD");
      }
      ctx.strokeStyle = this._minimapStroke;
      // 3px, not 1: the minimap is 140x100 CSS px drawn 1:1 (no DPR scaling,
      // see panelInteractions.js's minimap resizer), and at a normal working
      // zoom the viewport rectangle covers a small fraction of that box. A
      // hairline outline over the dense cell dots behind it is easy to lose.
      ctx.lineWidth = MINIMAP_VIEWPORT_STROKE;
      ctx.strokeRect(x0, y0, viewW * s, viewH * s);
    }
  },

  // ---- screenshot ----------------------------------------------------------
  // The single-click quick PNG. The button opens the Capture dialog
  // (SCREENSHOT.open); the method below is the quick path for Shift+S and is
  // also aliased as `quickCapture` for clarity.
  screenshot() {
    if (!this.deck) return;
    try {
      const url = this.deck.canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = url;
      const part = [this.meta.name];
      if (this.paintTabId) part.push(this.paintTabId);
      a.download = part.join("_") + ".png";
      document.body.appendChild(a); a.click(); a.remove();
    } catch (e) { alert("Screenshot failed: " + e.message); }
  },
  quickCapture() { return this.screenshot(); },

  // ---- 2D presentation rotation --------------------------------------------
  // ONE transform + inverse, all built from (rotation2D, dataset center). The
  // deck layers get _rotationModelMatrix() (GPU, and picking inverts it), while
  // projectToScreen applies _rot and unprojectToData applies _unrot — so every
  // SVG overlay and every drawing tool stays aligned with the rotated cells,
  // yet tools still receive ORIGINAL data coordinates. Rotation is presentation
  // only: the coordinate buffers are never rewritten.

  // Dataset center in data space — the pivot for every rotation. Cached per
  // repaint would be premature; _dataRange() is already cheap (precomputed).
  _rotCenter() {
    const r = this._dataRange();
    return [(r.x[0] + r.x[1]) / 2, (r.y[0] + r.y[1]) / 2];
  },
  // Rotation angle in radians. The screen Y axis is flipped (OrthographicView
  // flipY:true), so a POSITIVE mathematical angle here renders CLOCKWISE on
  // screen — which is what a normal (non-shift) click asks for. _rot and the
  // modelMatrix below are the SAME rotation, so they can never drift.
  _rotAngleRad() { return (this.rotation2D || 0) * Math.PI / 180; },
  _rot(x, y) {
    const a = this._rotAngleRad();
    if (!a) return [x, y];
    const [cx, cy] = this._rotCenter();
    const c = Math.cos(a), s = Math.sin(a), dx = x - cx, dy = y - cy;
    return [cx + c * dx - s * dy, cy + s * dx + c * dy];
  },
  _unrot(x, y) {
    const a = this._rotAngleRad();
    if (!a) return [x, y];
    const [cx, cy] = this._rotCenter();
    const c = Math.cos(a), s = Math.sin(a), dx = x - cx, dy = y - cy;
    // inverse rotation (angle -a)
    return [cx + c * dx + s * dy, cy - s * dx + c * dy];
  },
  // Column-major mat4 for rotation about (cx,cy) in the XY plane, or null when
  // there is nothing to rotate (angle 0, or 3D — 3D never rotates here). deck
  // applies this to layer geometry AND inverts it for pickObject, so cell
  // hover/click stay correct with no extra picking code. Identical math to
  // _rot, so the GPU geometry and the JS overlays land on the same pixels.
  _rotationModelMatrix() {
    if (this.view3D || !this.rotation2D) return null;
    const a = this._rotAngleRad();
    const [cx, cy] = this._rotCenter();
    const c = Math.cos(a), s = Math.sin(a);
    const tx = cx - c * cx + s * cy;
    const ty = cy - s * cx - c * cy;
    return [ c,  s, 0, 0,
            -s,  c, 0, 0,
             0,  0, 1, 0,
            tx, ty, 0, 1 ];
  },

  // For polygon module
  // 2D: use our own ortho math straight from this.viewState — deck.gl's
  // viewport is updated *after* onViewStateChange fires, so projecting through
  // getViewports()[0] inside an overlay redraw uses the previous viewport and
  // the lasso/gradient SVGs visibly lag the data on pan/zoom.
  // `dims` ([width, height] of the canvas) is optional: a caller projecting
  // many points in a frame in which it has already WRITTEN to the DOM passes
  // the size it measured beforehand, because reading clientWidth after a
  // write forces a synchronous layout on every call. Omitted, the canvas
  // size is read here.
  projectToScreen(x, y, z, dims) {
    if (!this.view3D && this.viewState) {
      // Rotate the DATA point exactly as the layers' modelMatrix does, so the
      // overlay lands on the same pixel as the (rotated) cell.
      if (this.rotation2D) { const p = this._rot(x, y); x = p[0]; y = p[1]; }
      let cw, ch;
      if (dims && dims[0] > 0 && dims[1] > 0) { cw = dims[0]; ch = dims[1]; }
      else {
        const wrap = document.getElementById("viewer-canvas-wrap");
        cw = wrap?.clientWidth || 800; ch = wrap?.clientHeight || 600;
      }
      const ppu = Math.pow(2, this.viewState.zoom || 0);
      const [tx, ty] = this.viewState.target || [0, 0];
      return [(x - tx) * ppu + cw / 2, (y - ty) * ppu + ch / 2];
    }
    const vp = this.deck?.getViewports?.()[0];
    return vp ? vp.project([x, y, z||0]) : null;
  },
  unprojectToData(sx, sy, dims) {
    if (!this.view3D && this.viewState) {
      let cw, ch;
      if (dims && dims[0] > 0 && dims[1] > 0) { cw = dims[0]; ch = dims[1]; }   // see projectToScreen
      else {
        const wrap = document.getElementById("viewer-canvas-wrap");
        cw = wrap?.clientWidth || 800; ch = wrap?.clientHeight || 600;
      }
      const ppu = Math.pow(2, this.viewState.zoom || 0);
      const [tx, ty] = this.viewState.target || [0, 0];
      const dx = (sx - cw / 2) / ppu + tx, dy = (sy - ch / 2) / ppu + ty;
      // Return coordinates in ORIGINAL (un-rotated) data space, so tools store
      // and test against the real dataset coordinates regardless of rotation.
      return this.rotation2D ? this._unrot(dx, dy) : [dx, dy];
    }
    const vp = this.deck?.getViewports?.()[0];
    return vp ? this._unprojectOntoZPlane(vp, sx, sy, 0) : null;
  },

  // ---- rotation control (toolbar button) -----------------------------------
  // dir: +1 clockwise (normal click), -1 counter-clockwise (shift-click).
  rotate2D(dir) {
    if (this.view3D || !this.deck || !this.meta) return;
    const next = (((this.rotation2D + (dir < 0 ? -90 : 90)) % 360) + 360) % 360;
    this.setRotation2D(next);
  },
  // Sets the angle, re-centers the camera on the dataset center (so the rotated
  // content stays centered while the current zoom is preserved), persists it
  // per-dataset, and redraws cells + every overlay from the one shared state.
  setRotation2D(angle, opts = {}) {
    const valid = [0, 90, 180, 270];
    angle = valid.includes(angle) ? angle : 0;
    this.rotation2D = angle;
    if (this.meta && this.meta.name) STORE.set("pv_rot2d_" + this.meta.name, angle);
    if (!this.view3D && this.viewState && !opts.keepTarget) {
      const [cx, cy] = this._rotCenter();
      this.viewState = { ...this.viewState, target: [cx, cy, 0] };
      this.deck?.setProps({ initialViewState: this.viewState });
    }
    this._invalidateMinimapCache();   // cells are re-plotted rotated
    this.repaint();                    // rebuilds layers with the new modelMatrix
    this._notifyOverlaysViewChanged(); // lasso/compare/gradient/etc. re-project
    this._updateScaleBar();
    this._updateMinimap();
    this._updateRotateButton();
    // Keep every Home/Table/Chooser preview of THIS dataset in sync with the new
    // angle — a display-only CSS rotation of the SAME saved PNG (no new capture,
    // no version change). Persistence itself is the STORE.set above.
    if (this.meta && this.meta.name && typeof THUMBS !== "undefined") {
      THUMBS.refreshForDataset(this.meta.name);
    }
  },
  // The toolbar "Fit" / F key = reset view: re-frames the camera AND (in 2D)
  // returns the presentation rotation to 0°. This is the documented behaviour —
  // Fit is the single "reset to default view" action here; internal _fitView()
  // calls (dataset open, window resize) deliberately do NOT reset rotation, so a
  // remembered per-dataset angle survives those.
  resetView() {
    if (!this.view3D) this.setRotation2D(0, { keepTarget: true });
    this._fitView(true);
  },
  // Restores the per-dataset saved angle on open (validated), without moving
  // the camera (the open()/fit path sets the initial view itself).
  _restoreRotation2D() {
    let a = 0;
    if (!this.view3D && this.meta && this.meta.name) {
      const raw = STORE.get("pv_rot2d_" + this.meta.name, 0);
      if ([0, 90, 180, 270].includes(raw)) a = raw; else a = 0;
    }
    this.rotation2D = a;
    this._updateRotateButton();
  },
  // Shown only for a 2D spatial dataset; label carries the live angle for AT.
  _updateRotateButton() {
    const btn = document.getElementById("btn-rotate");
    if (!btn) return;
    const show = !!this.meta && !this.view3D;
    btn.style.display = show ? "" : "none";
    if (show) {
      btn.setAttribute("aria-label",
        `Rotate view 90° clockwise (currently ${this.rotation2D}°). Shift-click to rotate counter-clockwise.`);
    }
  },

  // ---- Viewer thumbnail capture --------------------------------------------
  // Replaces the conversion-generated fallback with a real Spatial Viewer
  // capture, ONCE the viewer is genuinely ready. Non-fatal by construction: any
  // failure leaves the existing preview intact and never disturbs the viewer.

  // Resolves on the next completed deck.gl frame (onAfterRender), or after
  // `timeoutMs` as a safety net — never the ONLY readiness signal.
  _waitForRenderFrame(timeoutMs = 2500) {
    return new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      (this._frameWaiters || (this._frameWaiters = [])).push(fin);
      setTimeout(fin, timeoutMs);
    });
  },

  // Every readiness precondition, re-checkable after any await so a stale
  // async continuation bails instead of capturing the wrong dataset/view.
  // `afterRender` gates the two "only true once a frame has drawn" conditions —
  // non-zero canvas dimensions and >=1 rendered frame. They are deliberately
  // NOT required on the FIRST check, because open() resolves BEFORE the first
  // onAfterRender and before deck has sized the drawing buffer; _waitForRenderFrame
  // guarantees both before the post-wait check runs with afterRender=true.
  _captureReadinessOk(name, afterRender = true) {
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (!this.meta || this.meta.name !== name) return false;   // same dataset still open
    if (!this.positions || !this.fields) return false;         // coordinates loaded
    if (!this.deck) return false;                              // deck instance exists
    if (!this.viewState) return false;                          // camera established
    // Something must actually be PAINTING. With no paint function _buildColors
    // fills a flat neutral grey (see its else-branch), and capturing that would
    // store an uncoloured silhouette as the dataset's canonical preview,
    // replacing a palette-coloured render.
    if (!this.paintFn) return false;
    if (afterRender) {
      // deck.gl only exposes .canvas (and a sized drawing buffer) once it has
      // initialized/rendered — so the canvas existence + dimension checks live
      // here, gated behind the confirmed render, not on the first pass.
      const cv = this.deck.canvas;
      if (!cv) return false;                                    // canvas attached
      if (!(cv.width > 0 && cv.height > 0)) return false;       // non-zero dimensions
      if (!this._deckRenderedOnce) return false;               // >=1 frame rendered
    }
    return true;
  },

  // One-shot auto capture (when only a generated fallback exists) or an explicit
  // manual Update Preview. `opts.manual` toggles success/error toasts; `opts.source`
  // is the dataset's current thumbnail_source (auto skips a valid viewer_capture).
  async captureThumbnailIfNeeded(name, opts = {}) {
    const manual = !!opts.manual;
    // Auto-capture ONLY when the current thumbnail is explicitly the generated
    // fallback. Anything else (a valid viewer_capture, or an unknown source
    // because the list hasn't loaded) is left untouched — a manual click is the
    // only way to overwrite a real capture.
    if (!manual && opts.source !== "generated") return;
    // An ATLAS never auto-captures. Its "generated" thumbnail is not the plain
    // single-specimen fallback — backend/atlas.py::render_atlas_thumbnail
    // deliberately renders the WHOLE cohort as a 1280x800 montage, because a
    // cohort laid out in a grid is what the card is for. Opening one restores
    // the last selection and otherwise defaults to section 0 alone (see
    // frontend/js/atlas.js::begin), so an auto-capture here would replace that
    // montage with a 640x400 picture of ONE section. Update Preview still
    // works: an explicit click is the only way an atlas card stops being the
    // cohort.
    if (!manual && (!!(this.meta && this.meta.name === name && this.meta.atlas) ||
                    (typeof ATLAS !== "undefined" && ATLAS.active && ATLAS.name === name))) return;
    if (typeof SCREENSHOT === "undefined" || !SCREENSHOT._captureThumbnail640x400) return;

    // Generation token — a newer capture (or dataset switch) supersedes this one.
    const token = (this._captureToken = (this._captureToken || 0) + 1);
    const controller = new AbortController();

    // First gate uses the non-frame preconditions — open() resolves BEFORE the
    // first onAfterRender, which is exactly what we wait for next.
    if (!this._captureReadinessOk(name, false)) return;
    // Wait for a real rendered frame AFTER the fit, then two rAFs so the final
    // fitted frame is definitely on the canvas before toDataURL/toBlob.
    await this._waitForRenderFrame(2500);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (token !== this._captureToken || !this._captureReadinessOk(name)) return;

    // Capture at the CURRENT angle and record it as the base — the stored PNG is
    // rotated back to any display angle via (savedRotation - baseAngle). For a
    // first-open auto capture the angle is the restored value (0 for a fresh
    // dataset), so the base is naturally canonical 0° without ever flashing the
    // live viewer back to 0.
    const baseAngle = this.view3D ? 0 : (this.rotation2D || 0);
    let blob;
    // Drop the histology backdrop for the duration of the capture, then put it
    // back. Two rAFs after the repaint because the suppressed frame has to be
    // ON the canvas before toBlob reads it — the same reason the fit above
    // waits. The restore is in `finally` so a throw (including a blank-capture
    // rejection) can never leave the viewer with its image layer switched off.
    const hadImage = !!this.imageLayerName;
    // Transcripts too: the plate shows the cells, not a haze of molecules.
    const hadTx = !!this._transcripts()?.isShowing?.(this._tileLayerCtx(null, null, null, 1, null, false));
    if (hadImage || hadTx) {
      this._suppressImagesForCapture = hadImage;
      this._suppressTranscriptsForCapture = hadTx;
      this.repaint();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
    try {
      blob = await SCREENSHOT._captureThumbnail640x400();
    } catch (e) {
      // A blank/black frame is rejected here (before any upload), so the
      // existing thumbnail is preserved untouched. Surface it clearly for a
      // manual Update Preview; auto-capture just logs and leaves the fallback.
      const blank = e && e.code === "blank-capture";
      console.warn("[thumbnail] capture " + (blank ? "was blank — keeping previous thumbnail" : "failed") + ":", e);
      if (manual) this.toast(blank ? "Preview looked blank — kept the previous image" : "Preview capture failed", "err");
      return;
    } finally {
      // Runs on the catch's `return` too, so the backdrop always comes back.
      if (hadImage || hadTx) {
        this._suppressImagesForCapture = false;
        this._suppressTranscriptsForCapture = false;
        this.repaint();
      }
    }
    if (!blob || token !== this._captureToken || !this._captureReadinessOk(name)) return;

    try {
      const resp = await fetch(
        `/api/datasets/${encodeURIComponent(name)}/thumbnail?base_angle=${baseAngle}`,
        { method: "POST", headers: { "Content-Type": "image/png" }, body: blob, signal: controller.signal });
      const j = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(j.error || `HTTP ${resp.status}`);
      // Update the in-memory dataset entry + every on-screen preview WITHOUT a
      // full Home re-render; rotation is re-applied from the saved angle there.
      if (typeof THUMBS !== "undefined") THUMBS.onCaptureSaved(name, j);
      if (manual) this.toast("Preview updated", "ok");
    } catch (e) {
      if (e && e.name === "AbortError") return;
      console.warn("[thumbnail] upload failed:", e);
      if (manual) this.toast("Preview update failed", "err");
    }
  },

  // deck.gl's own vp.unproject(sx, sy) does NOT land on a fixed world plane
  // for this OrbitView: its implicit depth tracks the camera's current
  // target/distance, so a value stored at draw time goes stale the moment
  // the user pans or zooms (the reference plane moves with the camera). We
  // do our own ray/world-plane intersection against the fixed plane
  // z=worldZ (z=0 by default, matching projectToScreen's own z||0 default)
  // using the viewport's own matrices, so a committed 3D lasso vertex stays a
  // genuine, stable world point — the same guarantee 2D already has by
  // storing data coordinates instead of screen pixels.
  _unprojectOntoZPlane(vp, sx, sy, worldZ) {
    const ndcX = (sx / vp.width) * 2 - 1;
    const ndcY = 1 - (sy / vp.height) * 2;
    const pm = vp.projectionMatrix;
    // Two points along the view-space ray, parameterized by view-space z
    // (valid because this projection matrix has no shear terms — only the
    // diagonal plus the standard perspective row).
    const viewPointAt = (vz) => {
      const w = pm[11] * vz + pm[15];
      return [ndcX * w / pm[0], ndcY * w / pm[5], vz];
    };
    // viewMatrixUncentered's rotation columns carry a zoom-dependent scale
    // (not unit length) — same quirk as the orientation gizmo's viewMatrix.
    // Undo it (divide by s²) before using the transpose as the inverse
    // rotation, then go view-space → world-relative-to-vp.center.
    const vm = vp.viewMatrixUncentered;
    const s2 = vm[0] * vm[0] + vm[1] * vm[1] + vm[2] * vm[2];
    const t = [vm[12], vm[13], vm[14]];
    const toWorldRel = (p) => {
      const d = [p[0] - t[0], p[1] - t[1], p[2] - t[2]];
      return [
        (vm[0] * d[0] + vm[1] * d[1] + vm[2]  * d[2]) / s2,
        (vm[4] * d[0] + vm[5] * d[1] + vm[6]  * d[2]) / s2,
        (vm[8] * d[0] + vm[9] * d[1] + vm[10] * d[2]) / s2,
      ];
    };
    const w1 = toWorldRel(viewPointAt(-1));
    const w2 = toWorldRel(viewPointAt(-10));
    const center = vp.center;
    const targetZRel = worldZ - center[2];
    const tp = (targetZRel - w1[2]) / (w2[2] - w1[2]);
    return [
      center[0] + w1[0] + tp * (w2[0] - w1[0]),
      center[1] + w1[1] + tp * (w2[1] - w1[1]),
      worldZ,
    ];
  },

  // ---- Scatter style ------------------------------------------------------
  _styleKey() { return `viewer.style.${this.meta?.name || "_"}`; },
  _defaultStyle() {
    const base = this.view3D
      ? { radius: 4, minPx: 1,   maxPx: 18, opacity: 0.85 }
      : { radius: 5, minPx: 0.5, maxPx: 10, opacity: 0.85 };
    // boundariesMode rides along in the same per-dataset Style record as Cell
    // Size and Opacity (see _styleKey) — it answers the same "how do cells
    // look" question and the user expects it to come back with the dataset.
    return { ...base, boundariesMode: BOUNDARY_MODE_DEFAULT, ...CATEGORICAL_FOCUS_UI.defaults };
  },
  // Persistence keeps CALCULATED defaults and MANUAL overrides separate. The
  // stored value is a SPARSE object of only the fields the user explicitly
  // changed (this._styleOverride). Pixel safety bounds are internal calculated
  // values, so any stored minPx/maxPx override is removed without disturbing
  // Cell Size, opacity, focus opacity, or any other stored style fields.
  _loadStyle() {
    const def = this._defaultStyle();
    const stored = STORE.get(this._styleKey(), null);
    this._styleOverride = stored && typeof stored === "object" && !Array.isArray(stored)
      ? { ...stored }
      : {};
    const hadLegacyPixelBounds = "minPx" in this._styleOverride || "maxPx" in this._styleOverride;
    delete this._styleOverride.minPx;
    delete this._styleOverride.maxPx;
    if (hadLegacyPixelBounds) this._saveStyle();
    this.style = { ...def, ...this._styleOverride };
    // The boundary render mode is the one Style field that also lives as a
    // first-class VIEWER field, because boundaries.js reads it out of the tile
    // ctx on every repaint and _cellIndexFromPick-adjacent code reasons about
    // it — this.style stays the persistence record, this.boundariesMode is the
    // live state. Validated, not trusted: localStorage is user-editable and an
    // unknown string would silently draw nothing.
    this.boundariesMode = BOUNDARY_MODES.includes(this.style.boundariesMode)
      ? this.style.boundariesMode : BOUNDARY_MODE_DEFAULT;
  },
  _saveStyle() { STORE.set(this._styleKey(), this._styleOverride || {}); },
  // Cell Size is the one style field whose value only means something within
  // one coordinate space, so its override is recorded per space. Everything
  // else (opacities, boundary mode, focus) is unit-free and shared.
  _radiusOverrideKey() {
    return this.geometryMode === "embedding" ? `radius@embed` : "radius";
  },
  // Record a user-changed field as a manual override, then persist.
  _setStyleOverride(field, value) {
    if (!this._styleOverride) this._styleOverride = {};
    this.style[field] = value;
    this._styleOverride[field === "radius" ? this._radiusOverrideKey() : field] = value;
    this._saveStyle();
  },

  // ---- Adaptive per-dataset Cell Size and internal 2D pixel safety bounds ----
  // Deterministic, sampling-based, O(n)-bounded so it stays responsive for
  // millions of cells. Uses the initial fit-to-view projection so the target is
  // an on-screen pixel size, not a raw coordinate size. Documented formula:
  //
  //   1. sample <= AUTO_SAMPLE finite points by a deterministic index stride;
  //   2. robust typical nearest-neighbour distance in data units:
  //        - spatial-hash grid over the sample (avoids O(n^2));
  //        - MEDIAN of per-point NN distance (zero-distance duplicates dropped);
  //        - density-corrected to the full set: nnFull = nnSample * (m/n)^(1/d),
  //          where d is the SPATIAL DIMENSIONALITY (2 for 2D, 3 for 3D). For
  //          uniformly distributed points the nearest-neighbour spacing scales
  //          as density^(-1/d): density is count-per-area in 2D but count-per-
  //          volume in 3D, so quadrupling the count in 3D only ~1.59x-shrinks
  //          the spacing (cube root), not 2x (square root). Using sqrt in 3D
  //          would overestimate how much the full set tightens vs the sample.
  //          => 2D uses sqrt(m/n); 3D uses cbrt(m/n).
  //        - fallback nnFull = extent / n^(1/d) when degenerate/all-duplicate
  //          (same dimensionality reasoning: extent is sqrt(area) in 2D,
  //          cbrt(volume) in 3D);
  //   3. project to pixels at the initial zoom: nnPx = nnFull * 2^zoom;
  //   4. desired visible point DIAMETER D = ~35-50% of the projected neighbour
  //      distance, clamped to a readable range (2-5 px in 2D, 2-4 px in 3D);
  //   5. back out the control values from the renderer's own conventions:
  //        2D ScatterplotLayer: screen radius R = D/2; getRadius = radius*2 so
  //          radius = R / (2 * 2^zoom); internal minPx/maxPx clamp pixel radius;
  //        3D PointCloudLayer: pointSize = radius*2 (pixels) => radius = D/2;
  //          minPx/maxPx do not affect the PointCloudLayer.
  //   Cell Size keeps the 0.5 grid for values >= 1 (spatial coordinates) and
  //   falls back to two significant digits below that, so an embedding's much
  //   smaller data-space radius survives instead of being floored; the
  //   internal 2D safety bounds are clamped to their established safe ranges.
  _computeAutoStyle() {
    return this._autoStyleFrom({
      def: this._defaultStyle(), n: this.meta?.n_cells | 0, count: this.meta?.n_cells | 0, positions: this.positions,
      zoom: this._autoStyleZoom(), is3D: !!this.view3D, range: this._dataRange(),
      declared: +(this.meta?.display?.cell_radius), embedding: this.geometryMode === "embedding",
    });
  },
  // The zoom the Cell Size is worked out at: the fitted one, except for an atlas showing several
  // sections, which opens far enough out to show them all and would get dots far larger than its
  // cells. There it is the zoom at which a typical section fills the view, so a dot is as large as
  // when that section is opened on its own. Taken from the section's own fit rather than from the
  // camera, which is still flying to the new composition when a section change asks for this.
  _autoStyleZoom() {
    const zoom = this.viewState?.zoom ?? 0;
    const secs = this.meta?.atlas && !this.view3D && this.geometryMode !== "embedding" ? this.meta.sections : null;
    if (!Array.isArray(secs) || secs.length < 2) return zoom;
    const median = (vals) => { const v = vals.filter((x) => x > 0).sort((a, b) => a - b); return v.length ? v[v.length >> 1] : 0; };
    const w = median(secs.map((s) => +s.width)), h = median(secs.map((s) => +s.height));
    if (!(w > 0 && h > 0)) return zoom;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const cw = Math.max(1, wrap?.clientWidth || 800), ch = Math.max(1, wrap?.clientHeight || 600);
    return this._fitViewState2d({ x: [0, w], y: [0, h] }, cw, ch).zoom;
  },
  // The adaptive Cell Size as a pure function of its inputs, so the Split View chooser's live
  // window (portalwindow.js) can size the plinth SAMPLE of a dataset exactly as the viewer will
  // size the whole dataset: `positions` holds `count` points (interleaved xyz), `n` is the cell
  // count whose density they stand for (count == n for the viewer; the sample's size and the
  // dataset's size for the window — the nearest-neighbour estimate is rescaled by (m/n)^(1/dims)).
  _autoStyleFrom({ def, n, count, positions, zoom, is3D, range, declared, embedding }) {
    const pos = positions;
    const pxPerUnit = Math.pow(2, zoom);
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    if (!pos || n < 2 || !(count >= 2) || !isFinite(pxPerUnit) || pxPerUnit <= 0) return { ...def };

    const AUTO_SAMPLE = 4000;
    const dims = is3D ? 3 : 2;
    const step = Math.max(1, Math.floor(count / AUTO_SAMPLE));
    const sx = [], sy = [], sz = [];
    for (let i = 0; i < count; i += step) {
      const x = pos[i * 3], y = pos[i * 3 + 1], z = pos[i * 3 + 2];
      if (!isFinite(x) || !isFinite(y) || (is3D && !isFinite(z))) continue;
      sx.push(x); sy.push(y); if (is3D) sz.push(z);
    }
    const m = sx.length;

    // Data extent (same range helper fit-to-view uses) for the fallback + grid.
    const r = range;
    const wx = Math.max((r.x[1] - r.x[0]) || 0, 1e-9);
    const wy = Math.max((r.y[1] - r.y[0]) || 0, 1e-9);
    const wz = is3D ? Math.max((r.z?.[1] - r.z?.[0]) || 0, 1e-9) : 1;
    const extent = is3D ? Math.cbrt(wx * wy * wz) : Math.sqrt(wx * wy);

    let nnFull;
    if (m < 2) {
      nnFull = extent / Math.pow(Math.max(n, 1), 1 / dims);
    } else {
      const cpa = Math.max(1, Math.round(Math.pow(m, 1 / dims)));   // ~1 sample/cell
      const csx = wx / cpa, csy = wy / cpa, csz = wz / cpa;
      const key = (ix, iy, iz) => is3D ? `${ix},${iy},${iz}` : `${ix},${iy}`;
      const grid = new Map();
      const cell = (i) => [
        Math.floor((sx[i] - r.x[0]) / (csx || 1)),
        Math.floor((sy[i] - r.y[0]) / (csy || 1)),
        is3D ? Math.floor((sz[i] - r.z[0]) / (csz || 1)) : 0,
      ];
      for (let i = 0; i < m; i++) {
        const [ix, iy, iz] = cell(i); const k = key(ix, iy, iz);
        let arr = grid.get(k); if (!arr) { arr = []; grid.set(k, arr); } arr.push(i);
      }
      const dists = [];
      for (let i = 0; i < m; i++) {
        const [ix, iy, iz] = cell(i);
        let best = Infinity;
        for (let dx = -1; dx <= 1; dx++)
          for (let dy = -1; dy <= 1; dy++)
            for (let dz = (is3D ? -1 : 0); dz <= (is3D ? 1 : 0); dz++) {
              const arr = grid.get(key(ix + dx, iy + dy, iz + dz)); if (!arr) continue;
              for (const j of arr) {
                if (j === i) continue;
                const ddx = sx[i] - sx[j], ddy = sy[i] - sy[j], ddz = is3D ? (sz[i] - sz[j]) : 0;
                const d2 = ddx * ddx + ddy * ddy + ddz * ddz;
                if (d2 < best) best = d2;
              }
            }
        if (best !== Infinity) dists.push(Math.sqrt(best));
      }
      const nz = dists.filter(d => d > 0).sort((a, b) => a - b);
      const nnSample = nz.length ? nz[Math.floor(nz.length / 2)] : (extent / Math.pow(Math.max(m, 1), 1 / dims));
      nnFull = nnSample * Math.pow(m / Math.max(n, 1), 1 / dims);
      if (!isFinite(nnFull) || nnFull <= 0) nnFull = extent / Math.pow(Math.max(n, 1), 1 / dims);
    }

    const nnPx = nnFull * pxPerUnit;
    const snap = (v, s) => Math.round(v / s) * s;
    if (is3D) {
      const D = clamp(0.35 * nnPx, 2, 4);
      return { ...def, radius: clamp(snap(D / 2, 0.5), 0.5, 20) };
    }
    // A dataset can declare its physical spot size (meta.display.cell_radius,
    // data units): a DBiT/Visium spot is half its pitch, which the 0.4 x
    // nearest-neighbour rule below draws at a third of that, leaving a grid of
    // specks. Spatial geometry only — an embedding has no physical size.
    // style.radius is HALF the drawn radius (cells-2d draws getRadius:
    // radius * 2), so a physical radius maps to declared / 2.
    if (declared > 0 && !embedding) {
      const Rpx = declared * pxPerUnit;               // drawn radius on screen
      return { ...def, radius: declared / 2,
               minPx: clamp(snap(Rpx * 0.4, 0.5), 0.5, 1.5),
               maxPx: clamp(Math.round(Rpx * 2.5), 8, 48) };
    }
    const D = clamp(0.40 * nnPx, 2, 5);
    const R = D / 2;
    // Data-space size, snapped in a way that FOLLOWS the coordinate space.
    // A fixed grid such as clamp(snap(ideal, 0.5), 0.5, 20) is invisible on a
    // section spanning tens of thousands of units, but a UMAP spans ~20 units
    // and its ideal radius is ~0.02: a floor of 0.5 would make every embedding
    // point far too wide, pinned to radiusMaxPixels. The slider takes ITS
    // range from this value (see _wireScatterControl), not the other way round.
    const ideal = R / (2 * pxPerUnit);
    const radius = ideal >= 1
      ? clamp(snap(ideal, 0.5), 0.5, 1e4)          // spatial data: the 0.5 grid
      : Math.max(1e-6, +ideal.toPrecision(2));     // embeddings / tiny spaces
    let minPx = clamp(snap(R * 0.4, 0.5), 0.5, 1.5);
    let maxPx = clamp(Math.round(R * 2.5), 8, 18);
    if (minPx > maxPx) minPx = maxPx;
    return { ...def, radius, minPx, maxPx };
  },

  // Apply calculated defaults on dataset open. Internal pixel safety bounds
  // are always recalculated and never treated as user overrides; a stored
  // manual Cell Size remains authoritative until the user resets the style.
  _applyAutoStyle() {
    const auto = this._computeAutoStyle();
    if (!this._styleOverride) this._styleOverride = {};
    const ov = this._styleOverride;
    const rk = this._radiusOverrideKey();
    this.style.minPx = auto.minPx;
    this.style.maxPx = auto.maxPx;
    // A stored size can be a value from the other coordinate system — a UMAP
    // radius of 0.01 applied to spatial cells would make every one invisible,
    // and there would be no way back except Reset style. Anything outside the
    // range the slider can even express (auto/8 … auto*8, see
    // _wireScatterControl) is therefore treated as a leftover, not as a
    // choice, and dropped.
    if (rk in ov && !(ov[rk] >= auto.radius / 8 && ov[rk] <= auto.radius * 8)) {
      delete ov[rk];
      this._saveStyle();
    }
    // A manual size chosen in THIS coordinate space wins; one chosen in the
    // other space is not applicable and the computed size is used instead.
    this.style.radius = (rk in ov) ? ov[rk] : auto.radius;
    this._autoStyle = auto;
    if (this._scSync) this._scSync();
  },

  // Reset only presentation overrides for the current dataset. The active
  // categorical focus, selections and neighborhood highlights are separate
  // interaction state and deliberately remain untouched. Hidden focus-opacity
  // overrides are cleared too, so a later focus starts from the same defaults.
  _resetStyle() {
    const auto = this._computeAutoStyle();
    const def = this._defaultStyle();
    if (!this._styleOverride) this._styleOverride = {};
    // boundariesMode is deliberately NOT in this list: "Reset style" restores
    // automatic Cell Size and the default opacities (that is what its tooltip
    // promises), while outline/fill/both is a chosen way of LOOKING at the
    // segmentation, closer to which kinds are toggled on than to a slider.
    for (const field of ["radius", "radius@embed", "opacity", "focusedCellsOpacity", "otherCellsOpacity"]) {
      delete this._styleOverride[field];
    }
    Object.assign(this.style, {
      radius: auto.radius,
      minPx: auto.minPx,
      maxPx: auto.maxPx,
      opacity: def.opacity,
      focusedCellsOpacity: def.focusedCellsOpacity,
      otherCellsOpacity: def.otherCellsOpacity,
    });
    this._autoStyle = auto;
    this._saveStyle();
    if (this._scSync) this._scSync();
    this.repaint();
  },

  _wireScatterControl() {
    const root = document.getElementById("scatter-control");
    if (!root) return;
    const sSize = root.querySelector("#sc-size");
    const sOpa  = root.querySelector("#sc-opa");
    const sOpaFocused = root.querySelector("#sc-opa-focused");
    const sOpaOther   = root.querySelector("#sc-opa-other");
    const lSize = root.querySelector("#sc-size-val");
    const lOpa  = root.querySelector("#sc-opa-val");
    const lOpaFocused = root.querySelector("#sc-opa-focused-val");
    const lOpaOther   = root.querySelector("#sc-opa-other-val");
    const rowOpaSingle = root.querySelector(".sc-opa-single");
    const rowsOpaFocus = root.querySelectorAll(".sc-opa-focus");
    const rowBnd  = root.querySelector(".sc-bnd");
    const bndBtns = [...root.querySelectorAll(".sc-bnd-btn")];
    // The three per-mode explanations live in index.html next to the buttons,
    // so they are read out of the DOM ONCE — on the first call, when they are
    // still pristine — rather than duplicated here. Later calls may have
    // already replaced a title with the PGB1 explanation below, which is
    // exactly why re-reading them every time would poison the table.
    if (bndBtns.length && !this._bndTitles) {
      this._bndTitles = new Map(bndBtns.map(b => [b.dataset.bndMode, b.title]));
    }
    const collapse = root.querySelector(".sc-collapse");
    const sReset = root.querySelector("#sc-reset");
    const sizeNote = root.querySelector(".sc-size-note");
    if (!sSize) return;

    // Presentation modes where Cell Size is inactive.
    const updateAvailability = () => {
      // Expression Landscape uses ColumnLayer prisms and Density (Genes or
      // Types) uses HeatmapLayer, so Cell Size controls neither mode. Disable
      // it while either presentation is active and state the actual reason.
      const inLandscape = !!(this.landscape && this.landscape.active);
      const inDensity = !!this.density;
      const rowSize = sSize ? sSize.closest("label") : null;
      const disablePointSize = inLandscape || inDensity;
      if (sSize) sSize.disabled = disablePointSize;
      if (rowSize) rowSize.classList.toggle("sc-disabled", disablePointSize);
      if (sizeNote) {
        sizeNote.style.display = disablePointSize ? "" : "none";
        sizeNote.textContent = inDensity
          ? (this.geneDensity.category ? "Cell Size doesn't apply to Cell-Type Density."
            : "Cell Size doesn't apply to Gene Density.")
          : inLandscape
            ? "Cell Size doesn't apply to Expression Landscape."
            : "";
      }
    };

    // Outline / Fill / Both. The row exists only while it can mean something:
    // the dataset must HAVE polygon tiles and the Boundaries toggle must be on
    // (both conditions, same as the .sc-opa-focus rows are keyed off an actually
    // pinned focus — never merely "available"). The button that reads as
    // selected is the EFFECTIVE mode, so a PGB1 dataset shows Outline selected
    // and says why Fill/Both are unavailable instead of showing a selected mode
    // that draws nothing.
    const PGB1_NO_FILL = "This dataset's cell boundaries were built without triangles (PGB1), so only outlines can be drawn. Re-ingest the dataset to enable Fill and Both.";
    const syncBoundaryMode = () => {
      if (!rowBnd) return;
      const show = !!(this.meta && this.meta.polygons) && (this.boundariesKinds || []).length > 0;
      rowBnd.style.display = show ? "" : "none";
      if (!show) return;
      const fillOK = this._boundariesFillAvailable();
      const eff = this._boundariesModeEffective();
      for (const b of bndBtns) {
        const mode = b.dataset.bndMode;
        const off = boundaryModeNeedsFill(mode) && !fillOK;
        b.disabled = off;
        b.title = off ? PGB1_NO_FILL : ((this._bndTitles && this._bndTitles.get(mode)) || "");
        const on = mode === eff;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
        // Roving tabindex, the standard radiogroup pattern (see the Landscape
        // View switch in tabs.js). eff is never a disabled mode, so the one
        // tabbable button is always reachable.
        b.tabIndex = on ? 0 : -1;
      }
    };

    // Single Opacity row normally; two focus-specific rows ONLY while a
    // categorical focus is actually pinned (never merely candidate-selected
    // — VIEWER.categoricalFocus is the one real state this reads, no
    // separate UI-only "focus mode" flag). Identical whether the focus came
    // from Cell Types, Niches, or Cats.
    const sync = () => {
      // The markup ships min=0.5 max=20 step=0.5, which is a SPATIAL range. In
      // an embedding whose whole extent is ~20 units even the minimum is a
      // blob, so the control has to be re-scaled around the computed size —
      // otherwise every position on the slider renders identically clamped and
      // the user reasonably concludes it is broken. Range is the auto size
      // ÷8 … ×8, so the automatic value sits mid-travel in either space.
      const autoR = (this._autoStyle && this._autoStyle.radius) || 5;
      const lo = Math.max(1e-4, autoR / 8), hi = Math.max(lo * 2, autoR * 8);
      const step = Math.max(1e-4, +(lo / 2).toPrecision(1));
      sSize.min = String(+lo.toPrecision(3));
      sSize.max = String(+hi.toPrecision(3));
      sSize.step = String(step);
      sSize.value = this.style.radius;
      // Small embedding radii need real decimals; spatial sizes read better
      // rounded. Follow the magnitude rather than hardcoding one format.
      lSize.textContent = autoR < 1 ? (+this.style.radius).toFixed(2)
                                    : (+this.style.radius).toFixed(1);

      const focusActive = this.categoricalFocus !== null && this.categoricalFocus !== undefined;
      rowOpaSingle.style.display = focusActive ? "none" : "";
      rowsOpaFocus.forEach(r => { r.style.display = focusActive ? "" : "none"; });
      // Widen the panel only while the longer "Focused/Other cells opacity"
      // labels are actually showing — see .focus-wide in viewer.css.
      root.classList.toggle("focus-wide", focusActive);
      if (focusActive) {
        sOpaFocused.value = this.style.focusedCellsOpacity;
        sOpaOther.value   = this.style.otherCellsOpacity;
        lOpaFocused.textContent = (+this.style.focusedCellsOpacity).toFixed(2);
        lOpaOther.textContent   = (+this.style.otherCellsOpacity).toFixed(2);
      } else {
        sOpa.value = this.style.opacity;
        lOpa.textContent = (+this.style.opacity).toFixed(2);
      }
      syncBoundaryMode();
      updateAvailability();
    };
    sync();

    // Restore collapsed state per-user (not per-dataset).
    const wasCollapsed = STORE.get("viewer.style.collapsed", false);
    root.classList.toggle("collapsed", !!wasCollapsed);

    if (this._scWired) return;     // bind input listeners only once
    this._scWired = true;

    // Any manual edit records that field as an override so it survives reopen.
    const onSize = () => {
      this._setStyleOverride("radius", parseFloat(sSize.value));
      const autoR = (this._autoStyle && this._autoStyle.radius) || 5;
      lSize.textContent = autoR < 1 ? (+this.style.radius).toFixed(2)
                                    : (+this.style.radius).toFixed(1);
      updateAvailability(); this.repaint();
    };
    const onOpa = () => {
      this._setStyleOverride("opacity", parseFloat(sOpa.value));
      lOpa.textContent = (+this.style.opacity).toFixed(2);
      this.repaint();
    };
    const onOpaFocused = () => {
      this._setStyleOverride("focusedCellsOpacity", parseFloat(sOpaFocused.value));
      lOpaFocused.textContent = (+this.style.focusedCellsOpacity).toFixed(2);
      this.repaint();
    };
    const onOpaOther = () => {
      this._setStyleOverride("otherCellsOpacity", parseFloat(sOpaOther.value));
      lOpaOther.textContent = (+this.style.otherCellsOpacity).toFixed(2);
      this.repaint();
    };
    sSize.addEventListener("input", onSize);
    sOpa .addEventListener("input", onOpa);
    sOpaFocused.addEventListener("input", onOpaFocused);
    sOpaOther  .addEventListener("input", onOpaOther);
    // Boundary render mode. setBoundariesMode owns validation, persistence and
    // the repaint; this only reports the click.
    bndBtns.forEach((b, i) => {
      b.addEventListener("click", () => this.setBoundariesMode(b.dataset.bndMode));
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const step = e.key === "ArrowRight" ? 1 : bndBtns.length - 1;
        // Skip over a disabled choice (Fill/Both on a PGB1 artifact) rather
        // than focusing a button that cannot be activated.
        for (let k = 1; k <= bndBtns.length; k++) {
          const next = bndBtns[(i + step * k) % bndBtns.length];
          if (next.disabled) continue;
          next.focus(); next.click();
          return;
        }
      });
    });
    // Reset presentation defaults for THIS dataset. Focus/selection state and
    // the panel's per-user collapsed state deliberately remain untouched.
    if (sReset) sReset.addEventListener("click", () => this._resetStyle());

    if (collapse) collapse.onclick = () => {
      const next = !root.classList.contains("collapsed");
      root.classList.toggle("collapsed", next);
      STORE.set("viewer.style.collapsed", next);
    };

    // Re-sync sliders (and the single-vs-dual opacity row visibility) on
    // every dataset open, AND whenever the categorical focus changes — see
    // setCategoricalFocus, which calls this same function.
    this._scSync = sync;
  },

  // ---- Layout popover -----------------------------------------------------
  // Header button + floating popover that lets the user toggle per-section
  // visibility and "focus" a single section (others dim to 30% alpha).
  // Hidden entirely for single-section datasets.
  _wireLayoutPopover() {
    const btn = document.getElementById("btn-layout");
    const pop = document.getElementById("layout-popover");
    if (!btn || !pop) return;

    const nSec = (this.meta.section_levels || []).length;
    // Single-section: keep both elements hidden, do not wire.
    if (nSec <= 1) {
      btn.style.display = "none";
      pop.style.display = "none";
      return;
    }
    btn.style.display = "";

    // Build palette for sections (re-use the standard high-contrast list).
    const sectionColors = paletteForN(nSec);

    const renderRows = () => {
      const levels = this.meta.section_levels || [];
      const counts = new Uint32Array(levels.length);
      const sa = this.fields?.section_idx;
      if (sa) for (let i = 0; i < sa.length; i++) {
        const v = sa[i];
        if (v < counts.length) counts[v]++;
      }
      const host = pop.querySelector(".layout-rows");
      host.innerHTML = "";
      levels.forEach((lvl, i) => {
        const row = document.createElement("div");
        const focused = (this.sectionFocus === i);
        const visible = this.sectionVisibility[i] === 1;
        row.className = "layout-row" +
          (focused ? " focused" : "") +
          (visible ? "" : " hidden");
        row.innerHTML = `
          <input type="checkbox" class="layout-cb" ${visible ? "checked" : ""}>
          <span class="layout-swatch" style="background:${sectionColors[i]}"></span>
          <span class="layout-name" title="Click to focus / un-focus">${lvl}</span>
          <span class="layout-count">${fmtCells(counts[i])}</span>`;
        const cb = row.querySelector(".layout-cb");
        cb.addEventListener("change", (e) => {
          e.stopPropagation();
          this.setSectionVisibility(i, cb.checked);
          row.classList.toggle("hidden", !cb.checked);
        });
        const name = row.querySelector(".layout-name");
        name.addEventListener("click", (e) => {
          e.stopPropagation();
          if (this.sectionFocus === i) this.setSectionFocus(null);
          else this.setSectionFocus(i);
          renderRows();
        });
        host.appendChild(row);
      });
    };

    // Build the popover scaffold ONCE per dataset (re-render rows on every
    // open so counts/state stay fresh).
    pop.innerHTML = `
      <header class="layout-head">
        <span>Section layout</span>
        <button type="button" class="btn-mini layout-close" title="Close">×</button>
      </header>
      <div class="layout-actions">
        <button type="button" class="btn-mini layout-all">All visible</button>
        <button type="button" class="btn-mini layout-but-first">Hide all but first</button>
        <button type="button" class="btn-mini layout-clear-focus">Clear focus</button>
      </div>
      <div class="layout-rows"></div>
      <p class="layout-hint muted">Click a section name to focus it (others dim). Toggle the checkbox to hide it entirely.</p>
    `;
    renderRows();

    pop.querySelector(".layout-all").onclick = () => {
      for (let i = 0; i < this.sectionVisibility.length; i++)
        this.sectionVisibility[i] = 1;
      this.sectionFocus = null;
      this.repaint();
      renderRows();
    };
    pop.querySelector(".layout-but-first").onclick = () => {
      for (let i = 0; i < this.sectionVisibility.length; i++)
        this.sectionVisibility[i] = (i === 0) ? 1 : 0;
      this.sectionFocus = null;
      this.repaint();
      renderRows();
    };
    pop.querySelector(".layout-clear-focus").onclick = () => {
      this.setSectionFocus(null);
      renderRows();
    };
    pop.querySelector(".layout-close").onclick = () => {
      pop.style.display = "none";
    };

    // Toggle on header button click. Idempotent re-wire is safe since we
    // overwrite the onclick handler each dataset open.
    btn.onclick = (e) => {
      e.stopPropagation();
      const visible = pop.style.display !== "none";
      if (visible) { pop.style.display = "none"; return; }
      // Re-render rows on every open in case section_idx counts changed.
      renderRows();
      pop.style.display = "";
    };

    // Click-outside closes (debounced via setTimeout so the button click
    // doesn't immediately fire the outside handler).
    if (!this._layoutOutsideWired) {
      this._layoutOutsideWired = true;
      document.addEventListener("mousedown", (e) => {
        if (pop.style.display === "none") return;
        if (pop.contains(e.target) || btn.contains(e.target)) return;
        pop.style.display = "none";
      });
    }
  },

  // ---- Tiny toast (used by patch flows) -----------------------------------
  toast(msg, kind = "ok", ms = 1800) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return;
    const el = document.createElement("div");
    el.className = `viewer-toast ${kind}`;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => { el.style.opacity = "0"; el.style.transition = "opacity .25s"; }, ms - 250);
    setTimeout(() => el.remove(), ms);
  },
};
