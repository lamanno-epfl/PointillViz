// PointillViz — Ridgeline Plot (Continuous tab).
//
// A dockable panel that follows the Marker Dot Plot's contract: one stable
// instance, shared chrome, manual dock/undock, drag-out and drop-to-dock
// through the shared controller, right-lane integration, and a Tools entry
// that opens it floating.
//
// The whole plot is here — the value and grouping selects, the gene picker, the
// searches, the colourbar, the stack, the tooltip and the "?" — because a
// floating plot the user cannot re-target would not be independently usable.
// The Continuous tab keeps only the dock host, the availability rule, the mount
// call and its own paint identity.
//
// ---------------------------------------------------------------------------
// TWO VALUE SOURCES, ONE PLOT
// ---------------------------------------------------------------------------
// A ridge stack needs one number per cell plus a range. That can come from a
// continuous obs column (already resident in ctx.fields) or from ONE GENE
// (fetched through VIEWER.fetchGene and densified here). _activeValue() is the
// single description both collapse to — values, range, title, count noun,
// colourbar, painter — and everything under it (the model cache, the layout,
// the SVG, the tooltip, the hover line) is written against that shape alone and
// never asks which source produced it. The gene source additionally chooses how
// zero-expression cells are treated, and expresses that choice as NaN in the
// same dense array rather than as a second code path, because every consumer
// already skips non-finite values.
//
// ---------------------------------------------------------------------------
// PAINT PRIORITY — deliberately NOT taken over
// ---------------------------------------------------------------------------
// VIEWER.setPaint(tabId, fn) is unconditional: it seizes the viewer colouring
// and calls TABS.markPainting(). Docked in its tab, that is harmless, because
// changing a select means the user is standing on that tab. Floating, it
// would let this panel steal the colouring from whatever tab owns it. So the
// painter is kept up to date at all times but APPLIED only when it is
// already the owner, or when its own tab is the active one — see
// _applyPaintIfOwned(). The tab's onActivate() re-applies it on return, which
// is what "the continuous painter picks up the current selection when it
// becomes active again" means in practice.

const CONTINUOUS_RIDGE_LIMIT = 25;
const CONTINUOUS_RIDGE_BINS = 40;
const CONTINUOUS_RIDGE_CACHE_LIMIT = 12;
// Joyplot layout. The ridges are drawn TALLER than the distance between their
// baselines, so every ridge reaches up into the band of the one above it —
// that overlap, plus the opaque silhouette, is what creates the layered look.
// No transforms, no shadows: this stays a plain 2D stack.
const CONTINUOUS_RIDGE_STEP_MAX = 24;   // few groups: keep the stack airy
const CONTINUOUS_RIDGE_STEP_MIN = 14;   // many groups: tightest readable band
                                        // (the 9px group label still fits)
const CONTINUOUS_RIDGE_AMP_MIN = 20;
const CONTINUOUS_RIDGE_AMP_MAX = 34;
const CONTINUOUS_RIDGE_AMP_RATIO = 1.55; // amplitude / step; > 1 means overlap
const CONTINUOUS_RIDGE_BAND = 300;      // height budget the stack aims to fill

// Kernel bandwidth, in DATA units, for the pooled sample. Silverman's rule of
// thumb sets the scale, and `granularity` puts a floor under it: values that
// only ever land on multiples of some step (integer transcript counts, the
// common case for a gene) put all their mass on isolated bins, and a kernel
// narrower than that step cannot bridge the empty bins between them. The
// result is a comb of identical spikes at identical x positions in every row —
// the shape the group's mean is invisible behind. Half the step is enough to
// merge neighbours while still resolving a genuinely bimodal count profile.
//
// The cap is the other half of the story: a gene detected in a handful of
// cells has a narrow cut of 1-2 counts, so half a count is a quarter of the
// whole axis and the "distribution" smears into a blob spanning it.
//
// The two get DIFFERENT ceilings on purpose. Silverman is a preference and
// stops at a tenth of the axis. The granularity floor is a correctness need —
// below it adjacent integers cannot merge and the comb returns — so it is
// allowed further, to a sixth. The narrower the axis, the further apart
// integers sit in bins, and a single shared ceiling would let the axis width
// silently reintroduce the comb it was raised to prevent.
const RIDGE_BW_MIN_BINS = 1;
const RIDGE_BW_MAX_BIN_FRACTION = 0.1;
const RIDGE_BW_GRANULARITY_MAX_BIN_FRACTION = 1 / 6;

function ridgeKernelSdBins(sd, sampleCount, granularity, binWidth, binCount) {
  if (!(binWidth > 0)) return RIDGE_BW_MIN_BINS;
  const silverman = sampleCount > 1 && sd > 0
    ? 1.06 * sd * Math.pow(sampleCount, -0.2) : 0;
  const silvermanBins = Math.min(binCount * RIDGE_BW_MAX_BIN_FRACTION,
    silverman / binWidth);
  const granularityBins = Math.min(binCount * RIDGE_BW_GRANULARITY_MAX_BIN_FRACTION,
    (0.5 * granularity) / binWidth);
  return Math.max(RIDGE_BW_MIN_BINS, silvermanBins, granularityBins);
}

// Discrete Gaussian, normalized to sum 1, truncated at 3 sd where the tail is
// worth ~0.3% of the mass.
function ridgeGaussianKernel(sdBins) {
  const radius = Math.max(1, Math.ceil(3 * sdBins));
  const kernel = new Float64Array(2 * radius + 1);
  for (let offset = -radius; offset <= radius; offset++) {
    kernel[offset + radius] = Math.exp(-0.5 * (offset / sdBins) * (offset / sdBins));
  }
  let total = 0;
  for (let i = 0; i < kernel.length; i++) total += kernel[i];
  if (total > 0) for (let i = 0; i < kernel.length; i++) kernel[i] /= total;
  return { kernel, radius };
}

// Build a bounded ridgeline model in one pass over the cells. All groups share

function buildContinuousRidgelineModel(
  descriptor, groupValues, continuousValues, lo, hi, filterText = "",
  limit = CONTINUOUS_RIDGE_LIMIT, binCount = CONTINUOUS_RIDGE_BINS,
) {
  const levels = descriptor?.levels || [];
  const missing = descriptor?.missingValue ?? 255;
  const span = hi - lo;
  if (!levels.length || !groupValues || !continuousValues || !(span > 0)) {
    return { rows: [], totalGroups: 0, matchedGroups: 0, lo, hi, binCount, sdBins: 1, bandwidth: 0 };
  }
  const counts = new Uint32Array(levels.length);
  // Running sum per group, so the mean costs one add in the pass we already
  // make over every cell — no second traversal and no stored value list.
  const sums = new Float64Array(levels.length);
  const histograms = new Array(levels.length);
  // Pooled moments and an integrality flag, gathered in the SAME pass, so the
  // bandwidth below costs no extra traversal either. Pooled rather than
  // per-group on purpose: one kernel for the whole plot is what makes two rows
  // comparable — a per-group bandwidth would let a wide group be smoothed more
  // than a narrow one and turn a real difference into a rendering artefact.
  let pooledN = 0, pooledSum = 0, pooledSumSq = 0, allInteger = true;
  const n = Math.min(groupValues.length, continuousValues.length);
  for (let i = 0; i < n; i++) {
    const levelIdx = groupValues[i];
    const value = continuousValues[i];
    if (levelIdx === missing || levelIdx < 0 || levelIdx >= levels.length || !Number.isFinite(value)) continue;
    counts[levelIdx]++;
    sums[levelIdx] += value;
    pooledN++;
    pooledSum += value;
    pooledSumSq += value * value;
    if (allInteger && value !== Math.floor(value)) allInteger = false;
    let hist = histograms[levelIdx];
    if (!hist) hist = histograms[levelIdx] = new Uint32Array(binCount);
    const t = Math.max(0, Math.min(1, (value - lo) / span));
    hist[Math.min(binCount - 1, Math.floor(t * binCount))]++;
  }

  const binWidth = span / binCount;
  const pooledMean = pooledN ? pooledSum / pooledN : 0;
  const pooledVar = pooledN > 1
    ? Math.max(0, pooledSumSq / pooledN - pooledMean * pooledMean) : 0;
  const sdBins = ridgeKernelSdBins(
    Math.sqrt(pooledVar), pooledN, allInteger ? 1 : 0, binWidth, binCount);
  const { kernel, radius } = ridgeGaussianKernel(sdBins);

  const query = String(filterText || "").trim().toLowerCase();
  const populated = [];
  for (let levelIdx = 0; levelIdx < levels.length; levelIdx++) {
    if (!counts[levelIdx]) continue;
    populated.push(levelIdx);
  }
  const matching = populated.filter(levelIdx =>
    !query || String(levels[levelIdx]).toLowerCase().includes(query));
  matching.sort((a, b) => counts[b] - counts[a] || a - b);

  const rows = matching.slice(0, Math.max(0, limit)).map(levelIdx => {
    const source = histograms[levelIdx];
    const smooth = new Float32Array(binCount);
    // Convolution with REFLECTING boundaries. The axis limits are hard edges —
    // zero is a real floor for expression, and both ends are percentile cuts
    // that clamp rather than discard — so weight reaching past an end is
    // folded back in. That keeps a distribution piled against a limit (every
    // gene, at zero) at full height AND preserves total mass exactly, which is
    // what makes the area normalization below trustworthy.
    //
    // Dividing by the in-bounds weight instead would be a local MEAN, not a
    // density: it inflates the edge bins by up to 1/0.5 and, once the kernel
    // is wide enough for its radius to cover much of the array, warps the
    // whole curve and loses part of a row's mass; reflection loses none.
    for (let b = 0; b < binCount; b++) {
      let weighted = 0;
      for (let offset = -radius; offset <= radius; offset++) {
        let j = b + offset;
        // Repeat: one fold is not enough when radius exceeds binCount.
        while (j < 0 || j >= binCount) {
          if (j < 0) j = -j - 1;
          if (j >= binCount) j = 2 * binCount - j - 1;
        }
        weighted += source[j] * kernel[offset + radius];
      }
      smooth[b] = weighted;
    }
    // Normalize by AREA, not by peak. Peak normalization pins every row's
    // tallest bin to the same height, which throws away exactly the difference
    // the plot exists to show: a group whose values are concentrated and one
    // whose values are spread over the whole axis come out the same height,
    // and with a common x-axis they then look like the same distribution.
    // Under area normalization each row integrates to 1, so concentration
    // shows up as height and spread as width — and because the renderer scales
    // every row by ONE shared maximum, two rows are directly comparable.
    let area = 0;
    for (let b = 0; b < binCount; b++) area += smooth[b];
    area *= binWidth;
    let peak = 0;
    if (area > 0) {
      for (let b = 0; b < binCount; b++) {
        smooth[b] /= area;
        if (smooth[b] > peak) peak = smooth[b];
      }
    }
    return {
      levelIdx, label: String(levels[levelIdx]), count: counts[levelIdx], density: smooth,
      peak,
      mean: counts[levelIdx] ? sums[levelIdx] / counts[levelIdx] : null,
    };
  });
  return {
    rows,
    totalGroups: populated.length,
    matchedGroups: matching.length,
    lo, hi, binCount,
    sdBins,
    bandwidth: sdBins * binWidth,
  };
}

// Per level, the share of its cells that express the gene: values above zero
// over the cells with a finite value. `allValues` is the all-cells vector, NaN
// where a cell's section did not measure the gene, so such cells count in
// neither. NaN for a level with no measured cell.
function ridgeExpressingShare(descriptor, groupValues, allValues) {
  const levels = descriptor?.levels || [];
  const missing = descriptor?.missingValue ?? 255;
  const measured = new Uint32Array(levels.length);
  const expressed = new Uint32Array(levels.length);
  const n = Math.min(groupValues?.length || 0, allValues?.length || 0);
  for (let i = 0; i < n; i++) {
    const levelIdx = groupValues[i], v = allValues[i];
    if (levelIdx === missing || levelIdx < 0 || levelIdx >= levels.length || !Number.isFinite(v)) continue;
    measured[levelIdx]++;
    if (v > 0) expressed[levelIdx]++;
  }
  const share = new Float64Array(levels.length);
  for (let k = 0; k < levels.length; k++) share[k] = measured[k] ? expressed[k] / measured[k] : NaN;
  return share;
}

// A share as the label beside a ridge: one decimal below 10%, "<0.1%" for a
// share too small to show, "" when there is none.
function fmtRidgeShare(f) {
  if (!Number.isFinite(f)) return "";
  const p = 100 * f;
  if (p > 0 && p < 0.1) return "<0.1%";
  return (p < 10 && p > 0 ? p.toFixed(1) : p.toFixed(0)) + "%";
}

// Where the x-axis is cut at the top. The tail beyond it is CLAMPED into the
// last bin, never dropped, so this trades resolution in the tail for
// resolution in the body: at p99 a long-tailed measurement spends most of the
// axis on the sparse upper 4% and squeezes every ridge into the leftmost bins.
// One constant, used by both sources, so the two axes stay comparable.
const RIDGE_HI_PERCENTILE = 0.95;

// Nearest-rank percentile over the finite values, or null when there are none.
// The typed-array sort is numeric by definition, so no comparator is needed.
// `positiveOnly` additionally skips zeros — see geneRidgelineRange.
function ridgePercentile(values, fraction, positiveOnly = false) {
  const keep = (v) => Number.isFinite(v) && (!positiveOnly || v > 0);
  let n = 0;
  for (let i = 0; values && i < values.length; i++) {
    if (keep(values[i])) n++;
  }
  if (!n) return null;
  const finite = new Float32Array(n);
  let k = 0;
  for (let i = 0; i < values.length; i++) {
    if (keep(values[i])) finite[k++] = values[i];
  }
  finite.sort();
  return finite[Math.floor(fraction * (n - 1))];
}

// x-range for a GENE, which carries no p1/p99 metadata the way a continuous
// obs column does. Zero anchors the low end — expression is a non-negative
// measurement and "no expression" is the meaningful floor — and
// RIDGE_HI_PERCENTILE caps the high end so a handful of very bright cells
// cannot squeeze every ridge into the leftmost bins.
//
// When the cut lands inside the mass at zero the axis would be zero-width and
// draw nothing, so it steps down through two fallbacks. The first is the same
// percentile taken over the EXPRESSING cells only: in a spatial panel most
// genes are detected in a minority of cells, so on the "All cells" shape the
// plain cut is zero for many of them — falling straight to the maximum there
// would hand the axis to the brightest outlier, which is the exact failure the
// percentile exists to prevent. The maximum stays as the last
// resort, for a gene with no expression at all to take a percentile of.
function geneRidgelineRange(values) {
  let n = 0, max = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    n++;
    if (v > max) max = v;
  }
  if (!n || !(max > 0)) return [0, 1];
  let hi = ridgePercentile(values, RIDGE_HI_PERCENTILE);
  if (!(hi > 0)) hi = ridgePercentile(values, RIDGE_HI_PERCENTILE, true);
  if (!(hi > 0)) hi = max;
  return [0, hi];
}

function continuousRidgelineRange(meta, values) {
  let lo = Number(meta?.p1), hi = Number(meta?.p99);
  // Ingest records p1/p99 only, so the top cut is computed from the column
  // itself. The metadata p99 stays the fallback for when the values are not in
  // hand; lo reads p1 either way.
  const cut = ridgePercentile(values, RIDGE_HI_PERCENTILE);
  if (Number.isFinite(cut) && Number.isFinite(lo) && cut > lo) hi = cut;
  if (!(Number.isFinite(lo) && Number.isFinite(hi) && hi > lo)) {
    lo = Infinity; hi = -Infinity;
    for (let i = 0; values && i < values.length; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      lo = Math.min(lo, v); hi = Math.max(hi, v);
    }
  }
  if (!(Number.isFinite(lo) && Number.isFinite(hi))) return [0, 1];
  if (hi === lo) {
    const pad = Math.max(0.5, Math.abs(lo) * 0.01);
    lo -= pad; hi += pad;
  }
  return [lo, hi];
}

// Reference layout of the SVG. Every responsive value is a scale of these, so
// the docked panel at its natural width renders exactly this geometry.
const RIDGE_REF_W = 340;
const RIDGE_SCALE_MIN = 0.85, RIDGE_SCALE_MAX = 2.0;

// Same bounded DOM window the Genes and Expression Landscape lists use: the
// complete filtered sequence is what search reports on, at most this many rows
// are ever mounted.
const RIDGE_GENE_ROWS = 200;

// What the stack is, said once. The gene source replaces it with a line that
// also states how zero-expression cells were treated (see _geneValue), so the
// "?" beside the title always describes the ridges actually on screen. The
// smoothing and normalization lines are appended at render time, because the
// bandwidth is not known until the model has been built.
const RIDGE_DEFAULT_NOTE = "Common x-axis.";

const RIDGELINE = {
  // ---- identity ---------------------------------------------------------
  // Both keys are handed in by the owning tab so this module never hardcodes a
  // tab id: the paint key keeps the existing painter registration, and the
  // focus key keeps the existing categorical-focus listener slot.
  _paintKey: "conts",
  _focusKey: "conts",

  // ---- instance state ---------------------------------------------------
  _panelEl: null,
  _datasetName: null,
  _ctx: null,
  _conts: [],
  _groupings: [],
  _current: null,            // the selected continuous column descriptor
  _currentGrouping: null,
  // ---- gene as a value source -------------------------------------------
  // A ridge needs one number per cell and a range; where those come from is
  // the ONLY difference between the two sources, which is why everything
  // below _activeValue() is shared. "obs" is a continuous column already
  // resident in ctx.fields; "gene" is a vector fetched through
  // VIEWER.fetchGene (the same 32-entry cache the Genes tab paints from) and
  // densified here.
  _valueSource: "obs",       // "obs" | "gene"
  _gene: null,               // {name, max, nnz, all, expressing, rangeAll, rangeExpr}
  _geneStatus: "",           // "" | "loading" | "error"
  _geneMessage: "",          // what to say while loading or after a failure
  _geneReqToken: 0,          // bumped per pick, so a stale fetch cannot land
  _genePendingName: null,    // the gene the last click targeted (pre-fetch)
  // Zeros are EXCLUDED by default: in a spatial panel most cells do not
  // express most genes, so keeping them puts nearly all the density mass in
  // the first bin and every ridge collapses into the same spike at zero. The
  // switch is offered because the zero share is real information; it is just
  // not what a shape comparison is usually about.
  _geneZeros: false,
  _valueMemo: null,          // last _activeValue() keyed on what it derives from
  _ridgeCache: null,         // Map<cacheKey, model> — one scan per combination
  _model: null,              // the model the current render was drawn from
  _paintFn: null,            // always current, applied only when owned
  _focusCb: null,            // the ONE categorical-focus listener we registered
  _dockCtl: null,
  _hiddenForViewExit: false,
  _plotRaf: null,            // pending one-per-frame relayout
  _plotRo: null,             // the ONE ResizeObserver for this instance
  _lastPlotBox: null,        // observer loop guard

  // ---- availability -----------------------------------------------------
  // The same two conditions the renderer genuinely needs. The Continuous tab
  // delegates to this, and so does the Tools launcher gate, so there is one
  // rule rather than three.
  isAvailable(ctx) {
    if (!ctx || !ctx.meta || !ctx.fields) return false;
    if (typeof paintableContinuous !== "function") return false;
    if (!paintableContinuous(ctx.meta).length) return false;
    return getCategoricalDescriptors(ctx.meta, ctx.fields).length > 0;
  },

  // ---- mount ------------------------------------------------------------
  //   new dataset            -> drop the old generation, build one instance
  //   same dataset, new host -> hand the host to the controller; docked it
  //                             MOVES the same element, floating it only
  //                             records the future dock target
  //   same dataset, same host -> no-op
  mount(hostEl, ctx, opts) {
    if (!hostEl) return;
    if (opts && opts.paintKey) this._paintKey = opts.paintKey;
    if (opts && opts.focusKey) this._focusKey = opts.focusKey;
    const datasetName = (ctx && ctx.meta && ctx.meta.name) || null;
    if (this._panelEl && this._datasetName === datasetName) {
      this._ctx = ctx;
      this.setDockHost(hostEl);
      return;
    }
    this.resetForDatasetSwitch();
    this._datasetName = datasetName;
    this._ctx = ctx;
    this._conts = paintableContinuous(ctx.meta);
    this._groupings = getCategoricalDescriptors(ctx.meta, ctx.fields);
    this._ridgeCache = new Map();

    const panelEl = document.createElement("div");
    panelEl.id = "ridgeline-panel";
    panelEl.className = "ridgeline-panel pv-panel-chrome";
    panelEl.innerHTML = this._markup();
    hostEl.appendChild(panelEl);
    this._panelEl = panelEl;

    this._dockCtl = this._createDockController(panelEl, hostEl);
    this._enableDockGestures(this._dockCtl);
    this._wireDockButtons(panelEl);
    this._wireControls();
    this._registerFocusListener();
    this._observePlotBox();
    this._showValue();
  },

  // The controls, the colourbar and the plot — one of each, inside the one
  // instance, so docking moves them instead of duplicating them. What the plot
  // draws (axis, cells, smoothing, height scale) is the "?" beside the title.
  _markup() {
    // A setting's description: the "?" beside its label (paramHelp.js).
    const help = (about, text, opts) => globalThis.PARAM_HELP?.html(about, text, opts) ?? "";
    return `
      <header class="ridge-header pv-panel-header">
        <h4 class="ridge-title pv-panel-title">Ridgeline Plot</h4>
        ${help("Ridgeline Plot", RIDGE_DEFAULT_NOTE, { cls: "pv-help-flush ridge-note-help" })}
        <span class="ridge-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="ridge-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn ridge-undock" aria-label="Open Ridgeline Plot as a floating panel" title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn ridge-dock" aria-label="Dock Ridgeline Plot" title="Dock Ridgeline Plot">⇤</button>
        </div>
      </header>
      <div class="ridge-body pv-panel-body">
        <div class="cont-ridge-controls">
          <label class="cont-ridge-control"><span>Group by</span>
            <select class="input cont-group-pick pv-flat-select" aria-label="Group continuous distributions by category"></select>
          </label>
          <div class="cont-ridge-control ridge-source-row" hidden>
            <span class="pv-help-row"><span id="ridge-source-label">Value from</span>${help("Value from",
              "Continuous: draw the distributions of a continuous per-cell measurement.\n"
              + "Gene: draw the distributions of one gene's expression.")}</span>
            <div class="pv-seg ridge-source" role="radiogroup" aria-labelledby="ridge-source-label">
              <button type="button" class="pv-seg-btn ridge-source-btn active" data-source="obs"
                role="radio" aria-checked="true"
                >Continuous</button>
              <button type="button" class="pv-seg-btn ridge-source-btn" data-source="gene"
                role="radio" aria-checked="false"
                >Gene</button>
            </div>
          </div>
          <label class="cont-ridge-control ridge-obs-row"><span>Value</span>
            <select class="input pick pv-flat-select" aria-label="Continuous value"></select>
          </label>
        </div>
        <div class="ridge-gene-pick" hidden>
          <div class="ridge-gene-current" hidden>
            <span class="ridge-gene-name"></span>
            <button type="button" class="ridge-gene-clear" aria-label="Clear gene">&times;</button>
          </div>
          <div class="ridge-gene-status muted" role="status" aria-live="polite"></div>
          <input class="input ridge-gene-search" placeholder="Search gene…" autocomplete="off"
                 spellcheck="false" aria-label="Search genes">
          <ul class="legend gene-list ridge-gene-list"></ul>
          <div class="cont-ridge-control ridge-zero-row">
            <span class="pv-help-row"><span id="ridge-zero-label">Shape from</span>${help("Shape from",
              "Expressing cells: build each ridge from the cells that express the gene. Most cells do not, "
              + "so including them piles the density into a single spike at zero.\n"
              + "All cells: build each ridge from every cell, zero-expression cells included, so the shape "
              + "carries the proportion that does not express the gene.")}</span>
            <div class="pv-seg ridge-zero" role="radiogroup" aria-labelledby="ridge-zero-label">
              <button type="button" class="pv-seg-btn ridge-zero-btn active" data-zeros=""
                role="radio" aria-checked="true"
                >Expressing cells</button>
              <button type="button" class="pv-seg-btn ridge-zero-btn" data-zeros="1"
                role="radio" aria-checked="false"
                >All cells</button>
            </div>
          </div>
        </div>
        <div class="cb-host"></div>
        <section class="cont-ridge-section" aria-label="Continuous distributions by category">
          <input class="input cont-ridge-search" placeholder="Search groups…" autocomplete="off"
                 aria-label="Search category groups">
          <div class="cont-ridge-plot"></div>
        </section>
      </div>`;
  },

  _wireControls() {
    const panel = this._panelEl;
    const sel = panel.querySelector(".pick");
    const groupSel = panel.querySelector(".cont-group-pick");
    const search = panel.querySelector(".cont-ridge-search");
    this._conts.forEach(c => {
      const o = document.createElement("option");
      o.value = c.name; o.textContent = humanizeObsLabel(c.source_obs || c.name);
      sel.appendChild(o);
    });
    this._fillGroupOptions(groupSel, search);
    sel.onchange = () => this._showValue();
    groupSel.onchange = () => this._render();
    search.oninput = () => this._render();
    this._wireGeneControls(panel);
  },

  // The Group by options: one per categorical grouping of the current cells,
  // keeping the chosen one when it is still offered.
  _fillGroupOptions(groupSel, search) {
    const keep = groupSel.value;
    groupSel.innerHTML = "";
    this._groupings.forEach(d => {
      const o = document.createElement("option");
      o.value = d.key; o.textContent = d.fieldLabel;
      groupSel.appendChild(o);
    });
    const none = !this._groupings.length;
    if (none) {
      const o = document.createElement("option");
      o.textContent = "No categorical fields";
      groupSel.appendChild(o);
    }
    groupSel.disabled = none;
    if (search) search.disabled = none;
    if (keep && this._groupings.some(d => d.key === keep)) groupSel.value = keep;
  },

  // Atlas recomposition (ATLAS.recompose): the same dataset, other cells. The
  // value, the gene and the grouping stay chosen; everything computed from the
  // previous cells goes — the ridge models, the gene's dense vectors (fetched
  // again for the new cells) and the groupings, whose levels can depend on
  // the sections shown — and the plot draws again.
  onCompositionChanged() {
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    if (!this._panelEl || !ctx) return;
    this._ctx = ctx;
    this._ridgeCache = new Map();
    this._valueMemo = null;
    this._model = null;
    this._groupings = getCategoricalDescriptors(ctx.meta, ctx.fields);
    this._fillGroupOptions(this._panelEl.querySelector(".cont-group-pick"),
                           this._panelEl.querySelector(".cont-ridge-search"));
    const gene = this._gene ? this._gene.name : this._genePendingName;
    this._geneReqToken++;                     // a fetch for the old cells must not land
    this._gene = null;
    if (gene && this._hasGenes()) {
      this._pickGene(gene);                   // draws again once the new vector is in
      return;
    }
    this._genePendingName = null;
    this._geneStatus = ""; this._geneMessage = "";
    this._syncGeneUI();
    this._applyValue();
  },

  // "50% sample" when the ridges are built from fewer than every cell of the
  // shown sections (an atlas below Full Detail), else "".
  _sampleText() {
    return typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
  },

  // ---- gene picker ------------------------------------------------------
  // Offered only when the dataset ships a gene index. Without one the source
  // switch stays hidden and the panel is a continuous-column explorer.
  _hasGenes() {
    const idx = this._ctx && this._ctx.geneIndex;
    return !!(idx && idx.genes && idx.genes.length);
  },

  _wireGeneControls(panel) {
    const sourceRow = panel.querySelector(".ridge-source-row");
    if (sourceRow) sourceRow.hidden = !this._hasGenes();
    if (!this._hasGenes()) return;
    panel.querySelectorAll(".ridge-source-btn").forEach(btn => {
      btn.onclick = () => this._setValueSource(btn.dataset.source === "gene" ? "gene" : "obs");
    });
    // Absolute value, never a flip: clicking the active choice is a no-op
    // rather than a silent undo. Same contract as the Split Distribution
    // Plot's shape switch.
    panel.querySelectorAll(".ridge-zero-btn").forEach(btn => {
      btn.onclick = () => {
        const want = !!btn.dataset.zeros;
        if (this._geneZeros === want) return;
        this._geneZeros = want;
        this._syncGeneUI();
        this._applyValue();
      };
    });
    const geneSearch = panel.querySelector(".ridge-gene-search");
    if (geneSearch) geneSearch.oninput = () => this._renderGeneList(geneSearch.value);
    const clear = panel.querySelector(".ridge-gene-clear");
    if (clear) clear.onclick = () => {
      this._geneReqToken++;              // a pick still in flight must not land
      this._gene = null;
      this._genePendingName = null;
      this._geneStatus = ""; this._geneMessage = "";
      this._syncGeneUI();
      this._renderGeneList(geneSearch ? geneSearch.value : "");
      this._applyValue();
    };
    this._renderGeneList("");
    this._syncGeneUI();
  },

  // Source is a VIEW switch over controls that already exist: no fetch, and
  // the other source's selection is kept so switching back costs nothing.
  _setValueSource(source) {
    const next = source === "gene" ? "gene" : "obs";
    if (this._valueSource === next) return;
    if (next === "gene" && !this._hasGenes()) return;
    this._valueSource = next;
    this._syncGeneUI();
    this._applyValue();
  },

  // Every piece of gene chrome follows _valueSource / _gene / _geneStatus.
  // One place, so a pick, a clear, a failure and a source switch all leave the
  // panel in a state that matches what is actually drawn.
  _syncGeneUI() {
    const panel = this._panelEl;
    if (!panel) return;
    const isGene = this._valueSource === "gene";
    const obsRow = panel.querySelector(".ridge-obs-row");
    const genePick = panel.querySelector(".ridge-gene-pick");
    if (obsRow) obsRow.hidden = isGene;
    if (genePick) genePick.hidden = !isGene;
    panel.querySelectorAll(".ridge-source-btn").forEach(btn => {
      const on = (btn.dataset.source === "gene") === isGene;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-checked", String(on));
    });
    panel.querySelectorAll(".ridge-zero-btn").forEach(btn => {
      const on = !!btn.dataset.zeros === this._geneZeros;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-checked", String(on));
    });
    const cur = panel.querySelector(".ridge-gene-current");
    const name = panel.querySelector(".ridge-gene-name");
    if (cur) cur.hidden = !this._gene;
    if (name && this._gene) name.textContent = this._gene.name;
    const status = panel.querySelector(".ridge-gene-status");
    if (status) status.textContent = this._geneMessage;
  },

  _renderGeneList(filter, centerOn) {
    const panel = this._panelEl;
    const list = panel && panel.querySelector(".ridge-gene-list");
    if (!list) return;
    const ctx = this._ctx;
    if (!ctx || !ctx.geneIndex) {
      list.innerHTML = '<li class="muted">No gene index loaded.</li>';
      return;
    }
    // The SAME deterministic sequence the Genes and Landscape lists show —
    // same universe, same case-insensitive substring match, same expressing-
    // cell-count order. Only the selection action differs.
    const full = (typeof geneSearchSequence === "function")
      ? geneSearchSequence(ctx, filter) : [];
    let windowed = full.slice(0, RIDGE_GENE_ROWS);
    const target = centerOn != null ? centerOn : (this._genePendingName
      || (this._gene && this._gene.name));
    if (target && !windowed.some(o => o.name === target)) {
      const pos = full.findIndex(o => o.name === target);
      if (pos >= 0) {
        const start = Math.max(0, Math.min(Math.max(0, full.length - RIDGE_GENE_ROWS),
                                           pos - Math.floor(RIDGE_GENE_ROWS / 2)));
        windowed = full.slice(start, start + RIDGE_GENE_ROWS);
      }
    }
    if (typeof pvListbox === "function") pvListbox(list, { label: "Genes (ridge value)" });
    list.innerHTML = "";
    const differ = typeof VIEWER !== "undefined" && VIEWER.genePanelsDiffer && VIEWER.genePanelsDiffer();
    for (const o of windowed) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="label">${escapeHtml(o.name)}</span>` +
        (typeof geneCoverageHTML === "function" ? geneCoverageHTML(o.i, differ) : "") +
        `<span class="count">${fmtCells(o.nnz)}</span>`;
      if (target === o.name) li.classList.add("selected");
      li.onclick = () => this._pickGene(o.name);
      if (typeof pvListRow === "function") pvListRow(li);
      if (typeof pvSetRowBusy === "function"
          && target === o.name && this._geneStatus === "loading") {
        pvSetRowBusy(li, true);
      }
      list.appendChild(li);
    }
    if (typeof pvSyncRoving === "function") pvSyncRoving(list);
  },

  // Fetch, densify, range, redraw. Token-guarded exactly like the Genes tab's
  // own picker: a slower earlier fetch must never overwrite a later pick.
  async _pickGene(name) {
    if (!this._hasGenes()) return;
    const token = ++this._geneReqToken;
    this._genePendingName = name;
    this._geneStatus = "loading";
    this._geneMessage = `Loading ${name}…`;
    this._syncGeneUI();
    this._renderGeneList(this._geneFilter(), name);
    let vec = null, norm = null, scaleNote = "";
    try {
      vec = await VIEWER.fetchGene(name);
    } catch (err) {
      console.error("RIDGELINE.fetchGene failed for", name, err);
    }
    // The ridges are drawn on log1p(CP10K), the scale every statistic reads
    // (expressionNorm.js). A dataset with no such scale (a matrix of scaled
    // values) is drawn as stored, and the note says so.
    if (vec && typeof EXPRESSION_NORM !== "undefined" && this._ctx) {
      try {
        norm = await EXPRESSION_NORM.getScale(this._ctx);
      } catch (err) {
        scaleNote = err && err.code === "scaled_values"
          ? "This dataset stores scaled values, which have no log1p(CP10K): drawn as stored."
          : "log1p(CP10K) is not available here: drawn as stored.";
      }
    }
    if (token !== this._geneReqToken || !this._panelEl) return;   // superseded
    if (!vec) {
      this._geneStatus = "error";
      this._geneMessage = `Could not load ${name}.`;
      this._syncGeneUI();
      this._renderGeneList(this._geneFilter());
      return;
    }
    const n = (this._ctx && this._ctx.meta && this._ctx.meta.n_cells) || 0;
    // Two dense vectors, built once per gene. "expressing" writes NaN where
    // there is no expression, which every consumer already skips — both
    // buildContinuousRidgelineModel and the painter test Number.isFinite — so
    // excluding zeros needs no second code path anywhere downstream.
    // "all" is NaN too where the cell's section did not measure the gene
    // (sections of different panels; VIEWER.geneDense): such a cell is in no
    // ridge, and the map draws it in the not-measured grey (_genePaint).
    // Both hold log1p(CP10K) values when the scale is at hand.
    const logs = norm ? EXPRESSION_NORM.logVector(vec, norm) : null;
    const viaViewer = typeof VIEWER !== "undefined" && typeof VIEWER.geneDense === "function";
    const all = viaViewer ? VIEWER.geneDense(vec) : new Float32Array(n);
    const expressing = new Float32Array(n);
    expressing.fill(NaN);
    for (let k = 0; k < vec.indices.length; k++) {
      const i = vec.indices[k];
      if (i >= n) continue;
      const v = logs ? logs[k] : vec.values[k];
      all[i] = v;
      if (!logs || v > 0) expressing[i] = v;
    }
    this._gene = {
      name: vec.name || name,
      max: vec.max || 0,
      nnz: vec.indices.length,
      vec,
      log: !!logs, scaleNote,
      all, expressing,
      rangeAll: geneRidgelineRange(all),
      rangeExpr: geneRidgelineRange(expressing),
    };
    this._genePendingName = null;
    this._geneStatus = "";
    this._geneMessage = "";
    this._syncGeneUI();
    this._renderGeneList(this._geneFilter());
    this._applyValue();
  },

  _geneFilter() {
    const input = this._panelEl && this._panelEl.querySelector(".ridge-gene-search");
    return input ? input.value : "";
  },

  // ---- value selection: colourbar + painter + plot ----------------------
  // The colourbar and the painter both belong to the CHOSEN VALUE, so they are
  // updated together here and nowhere else. Exactly one colourbar exists, in
  // the panel, and it travels with it.
  //
  // The value select owns the CONTINUOUS source only; the gene picker calls
  // _applyValue() directly. Both end up in the same place because _activeValue()
  // is the single description of "what is being drawn right now".
  _showValue() {
    const panel = this._panelEl;
    if (!panel) return;
    const sel = panel.querySelector(".pick");
    const c = this._conts.find(x => x.name === sel.value);
    if (!c) return;
    this._current = c;
    this._applyValue();
  },

  // Install the colourbar and the painter for whichever source is active, then
  // redraw. Every path that can change what is on the x-axis ends here: the
  // value select, a gene pick, the zero switch and the source switch.
  _applyValue() {
    const panel = this._panelEl;
    if (!panel) return;
    const v = this._activeValue();
    const cb = panel.querySelector(".cb-host");
    if (cb) cb.innerHTML = v ? v.colorbar : "";
    this._paintFn = v ? v.paint : null;
    this._applyPaintIfOwned();
    this._render();
  },

  // The ONE description of the drawn value: a dense per-cell array, a range, a
  // title, a colourbar and a painter. Everything below this point — the model
  // cache, the layout, the SVG, the tooltip, the hover line — is written
  // against this shape and never asks which source produced it.
  //
  // A continuous column paints from the very array the ridges are built from.
  // A gene does NOT (see _genePaint): the zero policy is a statement about the
  // ridge shapes, not a reason to delete most of the specimen from the map.
  //
  // MEMOIZED on the four things it is derived from, by identity. The hover line
  // asks for it once per pointer move, and building it allocates a painter
  // closure and formats a colourbar; the four inputs only ever change through
  // _applyValue(), so a stale answer is not reachable.
  _activeValue() {
    const src = this._valueSource, cur = this._current;
    const gene = this._gene, zeros = !!this._geneZeros, ctx = this._ctx;
    const memo = this._valueMemo;
    if (memo && memo.src === src && memo.cur === cur && memo.gene === gene
        && memo.zeros === zeros && memo.ctx === ctx) return memo.value;
    const value = src === "gene" ? this._geneValue() : this._obsValue();
    this._valueMemo = { src, cur, gene, zeros, ctx, value };
    return value;
  },

  _obsValue() {
    const c = this._current;
    if (!c || !this._ctx) return null;
    const values = this._ctx.fields[c.name];
    if (!values) return null;
    const [lo, hi] = continuousRidgelineRange(c, values);
    const paint = this._continuousPaint(values, lo, hi);
    // The column this painter reads, for live readouts (VIEWER.paintValues).
    if (typeof VIEWER !== "undefined" && VIEWER.tagPaintValues) {
      VIEWER.tagPaintValues(paint, {
        key: "obs:" + c.name, label: humanizeObsLabel(c.source_obs || c.name), unit: "",
        source: "obs", values, lo, hi, scale: "linear", ramp: (t) => viridis(t),
      });
    }
    return {
      key: "obs:" + c.name,
      values, lo, hi,
      title: humanizeObsLabel(c.source_obs || c.name),
      ariaSource: c.source_obs || c.name,
      countNoun: "valid cells",
      colorbar: colorbarHTML("", c.p1.toFixed(2), c.p99.toFixed(2), c.source_obs),
      paint,
      note: RIDGE_DEFAULT_NOTE,
    };
  },

  _geneValue() {
    const g = this._gene;
    if (!g) return null;
    const zeros = !!this._geneZeros;
    const values = zeros ? g.all : g.expressing;
    const [lo, hi] = zeros ? g.rangeAll : g.rangeExpr;
    const fmt = (v) => (Math.abs(v) >= 100 ? v.toFixed(0) : v.toFixed(2));
    const paint = this._genePaint(g.all, lo, hi);
    const unit = g.log ? "log1p(CP10K)" : ((g.vec && g.vec.valueUnit) || "counts");
    // The map paints EVERY cell (zeros dimmed), whatever the ridge zero policy,
    // so the values behind it are the all-cells vector.
    if (typeof VIEWER !== "undefined" && VIEWER.tagPaintValues) {
      // Domain [0, hi] so non-expressing cells get their own first bin; the
      // ramp maps a position on that domain through the painter's own
      // [lo, hi] clamp, so it is the canvas's colour scale exactly.
      const span = (hi - lo) || 1;
      VIEWER.tagPaintValues(paint, {
        key: "gene:" + g.name, label: g.name, unit, source: "gene",
        values: g.all, lo: 0, hi, scale: "linear", zero: "not detected",
        ramp: (t) => viridis(Math.max(0, Math.min(1, (t * hi - lo) / span))),
      });
    }
    // Sections of different panels: the ridges hold the cells that measured
    // the gene, and the legend names the not-measured grey on the map.
    const cov = g.vec && g.vec.unmeasured && typeof VIEWER !== "undefined"
      ? VIEWER.geneCoverage(g.name) : null;
    const partial = !!(cov && cov.missing.length);
    return {
      key: "gene:" + g.name + (g.log ? ":log" : "") + (zeros ? ":all" : ":expr"),
      values, lo, hi,
      title: g.name,
      unit: g.log ? unit : "",
      ariaSource: g.name,
      countNoun: zeros ? "cells" : "expressing cells",
      // Beside each ridge: the share of the group's cells that express the
      // gene, whichever cells the shape is built from (see ridgeExpressingShare).
      detect: g.all,
      colorbar: colorbarHTML("", fmt(lo), fmt(hi), g.log ? `${g.name} · ${unit}` : ((g.vec && g.vec.valueLabel) || g.name))
        + (typeof geneNotMeasuredLegendHTML === "function" ? geneNotMeasuredLegendHTML(g.vec) : ""),
      paint,
      note: (zeros
        ? "Common x-axis · every cell counted, so the mass at zero is the " +
          "non-expressing share."
        : "Common x-axis · zero-expression cells are left out of the shape.")
        + (g.log ? " Values are log1p(CP10K)." : (g.scaleNote ? " " + g.scaleNote : ""))
        + " The figure beside each ridge is the share of the group's cells that express the gene."
        + (partial ? ` Measured in ${cov.measured} of ${cov.total} sections: cells of the ` +
                     "others have no value and are in no ridge." : ""),
    };
  },

  // One viridis ramp over [lo, hi], clamped at both ends — the mapping the
  // colourbar beside the plot is drawn from, so the map and the axis carry the
  // same scale whichever source is active. A non-finite value is a MISSING
  // one, and the viewer draws nothing for it (_buildColors writes alpha 0).
  _continuousPaint(values, lo, hi) {
    const span = (hi - lo) || 1;
    return (i) => {
      const v = values[i];
      if (!Number.isFinite(v)) return null;
      const t = Math.max(0, Math.min(1, (v - lo) / span));
      const rgb = viridis(t);
      return [rgb[0], rgb[1], rgb[2], 200];
    };
  },

  // The same ramp for a gene, but a cell with NO expression is dimmed, never
  // dropped — the Genes tab's own convention for the same fact (tabs.js
  // _applyRawPaint). It is deliberately built from the ALL-cells vector even
  // when the ridges exclude the zeros: those cells are the tissue the
  // expressing ones sit in, and a panel describing one gene must not delete the
  // specimen from the map to do it. The map therefore looks the same under
  // either zero policy, which is correct — that switch changes the shapes, not
  // which cells exist.
  _genePaint(all, lo, hi) {
    const span = (hi - lo) || 1;
    return (i) => {
      const v = all[i];
      // NaN in the all-cells vector is a cell whose section did not measure
      // the gene: drawn, in the not-measured grey, not dropped like a missing
      // continuous value and not dimmed like a zero.
      if (v !== v && typeof VIEWER !== "undefined" && VIEWER._nmRGBA) return VIEWER._nmRGBA;
      if (!Number.isFinite(v)) return null;
      if (!v) return [40, 40, 50, 50];
      const t = Math.max(0, Math.min(1, (v - lo) / span));
      const rgb = viridis(t);
      return [rgb[0], rgb[1], rgb[2], 200];
    };
  },

  // The Continuous tab's hover line, so the tab needs no knowledge of which
  // source is active (a gene has no entry in ctx.fields).
  hoverText(i) {
    const v = this._activeValue();
    if (!v) return "";
    const value = v.values[i];
    const g = this._gene;
    if (g && v.key.startsWith("gene:") && g.all[i] !== g.all[i]) {
      return `<span class="muted">${escapeHtml(v.ariaSource)}:</span> not measured`;
    }
    if (!Number.isFinite(value)) return "";
    return `<span class="muted">${escapeHtml(v.ariaSource)}:</span> ${value.toFixed(2)}`;
  },

  // Applies the continuous painter ONLY when it may: it already owns the
  // viewer colouring, or its own tab is the active one. Never steals it from
  // another tab, and never forces a tab activation. Public because the tab's
  // onActivate() calls it on return — that is how the painter picks the
  // current selection back up.
  _applyPaintIfOwned() {
    if (!this._paintFn || typeof VIEWER === "undefined") return false;
    const owns = typeof TABS !== "undefined" && TABS.paintingId === this._paintKey;
    const onTab = typeof TABS !== "undefined" && TABS.activeId === this._paintKey;
    if (!owns && !onTab) return false;
    VIEWER.setPaint(this._paintKey, this._paintFn);
    return true;
  },
  applyPaintIfOwned() { return this._applyPaintIfOwned(); },
  // The CONTINUOUS column currently selected, or null in gene mode. Kept for
  // callers that specifically mean the obs descriptor; anything asking "what is
  // on the x-axis" wants _activeValue() / hoverText(), which answer for both
  // sources.
  currentValue() { return this._valueSource === "obs" ? this._current : null; },

  // ---- programmatic field selection (Assistant paint control) -----------
  // The ONE external "select this continuous column" entry point, so
  // `set_viewer_paint`'s kind=continuous can drive this panel the same way a
  // click on the Value <select> does — never a private DOM structure, never
  // a gene, never a field this dataset does not actually offer. `fieldName`
  // must be one of `this._conts` (built from `paintableContinuous(meta)` at
  // mount time — the SAME list the <select>'s own options come from, so a
  // name accepted here is guaranteed to be a real option in it), which is
  // why this only ever forces the value SOURCE to "obs" (a gene pick has its
  // own path, `_pickGene`) and then reuses `_showValue()` — the exact
  // function the <select>'s own `onchange` calls — rather than writing to
  // `_current`/`_paintFn` directly. Returns false (no state changed) when
  // the panel is not mounted yet or the field is not one of this dataset's
  // paintable continuous columns.
  selectContinuousField(fieldName) {
    const panel = this._panelEl;
    if (!panel) return false;
    const c = this._conts.find((x) => x.name === fieldName);
    if (!c) return false;
    if (this._valueSource !== "obs") {
      this._valueSource = "obs";
      this._syncGeneUI();
    }
    const sel = panel.querySelector(".pick");
    if (!sel) return false;
    sel.value = fieldName;
    this._showValue();
    return this._current === c;
  },

  // ---- responsive layout ------------------------------------------------
  // Measured from the plot wrapper's BORDER box. clientWidth excludes a
  // scrollbar, which is what turns "content changed -> scrollbar appears ->
  // width shrinks -> content changes" into a visible oscillation.
  _measurePlotBox() {
    const wrap = this._panelEl && this._panelEl.querySelector(".cont-ridge-plot");
    if (!wrap) return null;
    const r = wrap.getBoundingClientRect();
    const w = Math.max(0, Math.round(r.width));
    return w === 0 ? null : { w, h: Math.max(0, Math.round(r.height)) };
  },

  // Layout is a pure function of the measured width and the row count. It
  // never writes back to the panel size — the outer box belongs to
  // PANEL_INTERACTIONS alone.
  _layout(width, rowCount) {
    const cl = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const k = cl(width / RIDGE_REF_W, RIDGE_SCALE_MIN, RIDGE_SCALE_MAX);
    const labelX = Math.round(8 * k);
    const labelW = cl(Math.round(104 * k), 78, 210);
    const countW = cl(Math.round(44 * k), 36, 84);
    const plotX = labelX + labelW;
    const plotW = Math.max(60, width - plotX - countW - labelX);
    const step = cl(Math.round((CONTINUOUS_RIDGE_BAND * k) / Math.max(1, rowCount)),
      CONTINUOUS_RIDGE_STEP_MIN, Math.round(CONTINUOUS_RIDGE_STEP_MAX * k));
    const ridgeH = cl(Math.round(step * CONTINUOUS_RIDGE_AMP_RATIO),
      CONTINUOUS_RIDGE_AMP_MIN, Math.round(CONTINUOUS_RIDGE_AMP_MAX * k));
    return {
      k, labelX, plotX, plotW, step, ridgeH,
      top: Math.round(8 * k),
      countX: width - labelX,
      labelFont: cl(+(9 * k).toFixed(2), 8, 14),
      countFont: cl(+(8.5 * k).toFixed(2), 8, 13),
      axisFont: cl(+(8.5 * k).toFixed(2), 8, 13),
      stroke: cl(+(1.35 * k).toFixed(2), 1.1, 2.4),
      swatch: cl(Math.round(7 * k), 7, 12),
      // Below this the label is ellipsised; the full name stays in the title.
      labelChars: Math.max(8, Math.round(labelW / (0.62 * cl(+(9 * k).toFixed(2), 8, 14)))),
    };
  },

  // One frame at most, and never a recompute: a size change only re-lays out
  // and redraws from the model already in hand.
  _schedulePlotLayout() {
    if (!this._panelEl || this._plotRaf != null) return;
    this._plotRaf = requestAnimationFrame(() => {
      this._plotRaf = null;
      if (!this._panelEl || !this._panelEl.isConnected) return;
      this._render();
    });
  },

  // The ONE ResizeObserver for this instance. Every size source — a user
  // resize through PANEL_INTERACTIONS, dock, undock, a rebuilt host, a window
  // change — reaches the redraw through it.
  _observePlotBox() {
    const panel = this._panelEl;
    if (!panel || typeof ResizeObserver === "undefined") return;
    const wrap = panel.querySelector(".cont-ridge-plot");
    if (!wrap) return;
    if (!this._plotRo) {
      this._plotRo = new ResizeObserver(() => {
        const box = this._measurePlotBox();
        if (!box) return;                       // hidden or not laid out yet
        const last = this._lastPlotBox;
        if (last && last.w === box.w && last.h === box.h) return;   // loop guard
        this._lastPlotBox = box;
        this._schedulePlotLayout();
      });
    }
    this._plotRo.disconnect();
    this._lastPlotBox = null;
    this._plotRo.observe(wrap);
  },

  _releasePlot() {
    if (this._plotRaf != null) { cancelAnimationFrame(this._plotRaf); this._plotRaf = null; }
    if (this._plotRo) this._plotRo.disconnect();
    this._plotRo = null;
    this._lastPlotBox = null;
  },

  // ---- render -----------------------------------------------------------
  // The ONE renderer. Compute (buildContinuousRidgelineModel) happens at most
  // once per value/grouping/range combination and is cached; this only decides
  // how that model is drawn at the CURRENT size.
  _render() {
    const panel = this._panelEl;
    if (!panel) return;
    const host = panel.querySelector(".cont-ridge-plot");
    const groupSel = panel.querySelector(".cont-group-pick");
    const search = panel.querySelector(".cont-ridge-search");
    const ctx = this._ctx;
    // "+" (EXPORT_ADD.plot): one row per group as numbers, the ridges as a
    // vector picture, value, grouping and search as what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      EXPORT_ADD.plot(panel, {
        id: "cont.ridgeline", tab: "conts", label: "these ridgelines",
        key: () => { const v = this._activeValue(); return (this._model && this._model.rows.length && v) ? `ridge:${v.key}:${groupSel.value}:${search.value.trim()}` : null; },
        title: () => { const v = this._activeValue(); return `Ridgeline · ${v ? v.title : ""} by ${this._currentGrouping ? humanizeObsLabel(this._currentGrouping.fieldLabel) : ""}`; },
        data: () => {
          const rows = this._model.rows;
          const keys = Object.keys(rows[0] || {}).filter(k => typeof rows[0][k] === "number" || typeof rows[0][k] === "string");
          return { tables: [{ name: "ridgeline", columns: keys, rows: rows.map(r => keys.map(k => r[k])) }],
                   payload: { range: [this._model.lo, this._model.hi], bandwidth: this._model.bandwidth } };
        },
        picture: () => host.querySelector(".cont-ridge-svg"),
        params: () => { const v = this._activeValue(); return { value: v ? v.title : null, grouping: groupSel.value, search: search.value.trim() || null, groups: this._model ? this._model.rows.length : 0 }; },
        state: () => ({ grouping: groupSel.value, search: search.value, source: this._valueSource, value: this._current ? this._current.name : null, gene: this._gene ? (this._gene.name || this._gene.gene || null) : null }),
        // The parameter window embeds this very panel — see exportParams.js's
        // embedDockablePanel.
        dockKey: "ridgeline",
        restore: (st) => {
          if (st.grouping && groupSel.value !== st.grouping) { groupSel.value = st.grouping; groupSel.dispatchEvent(new Event("change", { bubbles: true })); }
          if (st.source === "obs" && st.value) { const vs = panel.querySelector(".pick"); if (vs && vs.value !== st.value) { vs.value = st.value; vs.dispatchEvent(new Event("change", { bubbles: true })); } }
          if (typeof st.search === "string") { search.value = st.search; search.dispatchEvent(new Event("input", { bubbles: true })); }
          this._render();
          if (panel.scrollIntoView) panel.scrollIntoView({ block: "start" });
        },
      });
    }
    const descriptor = this._groupings.find(d => d.key === groupSel.value);
    this._currentGrouping = descriptor || null;
    if (!descriptor) {
      host.innerHTML = '<p class="muted cont-ridge-empty">No categorical grouping is available for this dataset.</p>';
      this._model = null;
      return;
    }
    // What is on the x-axis: a continuous column or a gene, described the same
    // way either side of the source switch (see _activeValue).
    const value = this._activeValue();
    const noteHelp = panel.querySelector(".ridge-note-help");
    const setNote = (text) => {
      if (noteHelp && globalThis.PARAM_HELP) globalThis.PARAM_HELP.set(noteHelp, text);
    };
    setNote((value && value.note) || RIDGE_DEFAULT_NOTE);
    if (!value) {
      // Gene source with nothing picked yet, or a pick that failed — both are
      // states the user can act on, so the panel says which one it is.
      host.innerHTML = '<p class="muted cont-ridge-empty">' +
        escapeHtml(this._valueSource === "gene"
          ? (this._geneMessage || "Choose a gene to draw its distributions.")
          : "No continuous value is available for this dataset.") + "</p>";
      this._model = null;
      return;
    }
    // A focus started from this plot belongs to its current grouping. Moving
    // to another grouping clears only that plot-owned focus; a focus pinned
    // from Types/Niches/Cats remains under its originating control.
    if (VIEWER.categoricalFocus?.sourceTab === this._focusKey
        && VIEWER.categoricalFocus.field !== descriptor.field) {
      VIEWER.setCategoricalFocus(null);
    }
    const valueTitle = value.title;
    const groupingTitle = humanizeObsLabel(descriptor.fieldLabel);
    const values = value.values;
    const groups = ctx.fields[descriptor.field];
    const lo = value.lo, hi = value.hi;
    // NUL joins the parts: it cannot occur in a column name, a gene symbol or
    // a grouping key, so no two combinations can collide on one key. Written
    // as an escape rather than as a raw control byte in the source.
    const cacheKey = [value.key, descriptor.key, lo, hi].join("\u0000");
    let baseModel = this._ridgeCache.get(cacheKey);
    if (!baseModel) {
      baseModel = buildContinuousRidgelineModel(
        descriptor, groups, values, lo, hi, "", Number.MAX_SAFE_INTEGER,
      );
      if (value.detect) {
        const share = ridgeExpressingShare(descriptor, groups, value.detect);
        for (const row of baseModel.rows) row.share = share[row.levelIdx];
      }
      if (this._ridgeCache.size >= CONTINUOUS_RIDGE_CACHE_LIMIT) {
        this._ridgeCache.delete(this._ridgeCache.keys().next().value);
      }
      this._ridgeCache.set(cacheKey, baseModel);
    }
    const query = search.value.trim().toLowerCase();
    const matching = query
      ? baseModel.rows.filter(r => r.label.toLowerCase().includes(query))
      : baseModel.rows;
    const model = {
      rows: matching.slice(0, CONTINUOUS_RIDGE_LIMIT),
      totalGroups: baseModel.totalGroups,
      matchedGroups: matching.length,
      lo: baseModel.lo, hi: baseModel.hi,
      bandwidth: baseModel.bandwidth,
    };
    this._model = model;
    if (!model.rows.length) {
      host.innerHTML = this._plotTitle(valueTitle, groupingTitle, "0 matches")
        + '<p class="muted cont-ridge-empty">No group matches this search.</p>';
      return;
    }

    // The counts are of the cells the browser holds: below Full Detail on an
    // atlas a sample, and every count says so.
    const sample = this._sampleText();
    const countNoun = value.countNoun + (sample ? ` (${sample})` : "");
    const box = this._measurePlotBox();
    const width = box ? box.w : RIDGE_REF_W;
    const L = this._layout(width, model.rows.length);
    const fallback = (typeof paletteForN === "function") ? paletteForN(descriptor.levels.length) : [];
    const axisY = L.top + (model.rows.length - 1) * L.step + L.ridgeH + Math.round(8 * L.k);
    const height = axisY + Math.round(31 * L.k);
    const fmtAxis = (v) => {
      const a = Math.abs(v);
      if (a >= 10000 || (a > 0 && a < 0.01)) return v.toExponential(1);
      if (a >= 100) return v.toFixed(0);
      return v.toFixed(2).replace(/\.00$/, "");
    };
    const ell = "…";
    const parts = ['<svg class="cont-ridge-svg" viewBox="0 0 ' + width + ' ' + height +
      '" width="' + width + '" height="' + height + '" role="img" aria-label="Ridgeline distributions of ' +
      escapeHtml(value.ariaSource) + ' grouped by ' + escapeHtml(descriptor.fieldLabel) + '">'];
    // Every row is drawn to its OWN peak, so each reaches full amplitude and
    // the shape of a rare group stays as readable as a common one's. Heights
    // therefore carry no meaning across rows — only shape and position do.
    // (The model's densities are areas; dividing by the row's own peak here is
    // the same curve as scaling the raw histogram, and keeps `peak` a real
    // density value rather than an artefact of the drawing.)
    model.rows.forEach((row, rowIndex) => {
      const baseline = L.top + rowIndex * L.step + L.ridgeH;
      const color = descriptor.colors?.[row.label] || fallback[row.levelIdx] || "#888888";
      const denom = row.peak || 1;
      let path = "M " + L.plotX + " " + baseline;
      for (let b = 0; b < row.density.length; b++) {
        const x = L.plotX + (b / Math.max(1, row.density.length - 1)) * L.plotW;
        const y = baseline - (row.density[b] / denom) * L.ridgeH;
        path += " L " + x.toFixed(2) + " " + y.toFixed(2);
      }
      path += " L " + (L.plotX + L.plotW) + " " + baseline + " Z";
      // Ellipsised only when the label cannot fit the current gutter. A native
      // SVG title element is deliberately NOT emitted: it appears only after
      // the browser's ~1s delay. The full name is already in data-label (which
      // the own hover overlay renders immediately) and in aria-label.
      // Top of this row's clear band; the first row also owns the space above it.
      const hitTop = rowIndex === 0 ? L.top : baseline - L.step;
      const shortLabel = row.label.length > L.labelChars
        ? row.label.slice(0, L.labelChars - 1) + ell : row.label;
      const shareText = value.detect ? fmtRidgeShare(row.share) : "";
      parts.push('<g class="cont-ridge-row" data-level-idx="' + row.levelIdx + '" data-field="' + escapeHtml(descriptor.field) + '"' +
        ' role="button" tabindex="0" aria-pressed="false"' +
        ' data-label="' + escapeHtml(row.label) + '" data-mean="' + (row.mean == null ? "n/a" : escapeHtml(fmtAxis(row.mean))) + '"' +
        ' data-count="' + escapeHtml(row.count.toLocaleString("en-US")) + '"' +
        // "valid cells" for a continuous column, "expressing cells" when the
        // ridges were built from a gene with the zeros left out — the count
        // column has to say what it counted, or it reads as the group size.
        ' data-count-noun="' + escapeHtml(countNoun) + '"' +
        (shareText ? ' data-share="' + escapeHtml(shareText) + '"' : '') +
        ' aria-label="' + escapeHtml(row.label) + ', mean ' + (row.mean == null ? "not available" : fmtAxis(row.mean)) +
        ', ' + row.count.toLocaleString("en-US") + ' ' + value.countNoun +
        (shareText ? ', ' + escapeHtml(shareText) + ' expressing' : '') + '. Click to focus these cells across views.">' +
        // Hit area for the WHOLE row. An SVG <g> has no geometry of its own, so
        // without this a real pointer only reaches the row where a curve, the
        // baseline or a label happens to be painted — anywhere else in the
        // visible band nothing responds.
        //
        // Height is the row's CLEAR band (L.step), not its amplitude: the
        // ridges deliberately overlap by (ridgeH - step), so a full-amplitude
        // rectangle would reach into the row above and steal its hover. The
        // first row has nothing above it, so it takes the space up to L.top.
        // Width spans the label gutter, the curve area and the count column,
        // all from the CURRENT layout — never a fixed width.
        //
        // Drawn FIRST so every painted element sits on top of it, and carrying
        // no listener of its own: events reach the group that already owns
        // them. aria-hidden + focusable="false" keep it out of the a11y tree
        // and the tab order; the <g> keeps role, tabindex and aria-label.
        '<rect class="ridge-hit-area" x="' + L.labelX + '" y="' + hitTop +
        '" width="' + (L.countX - L.labelX) + '" height="' + (baseline - hitTop) +
        '" fill="transparent" pointer-events="all" aria-hidden="true" focusable="false"/>' +
        '<line class="cont-ridge-baseline" x1="' + L.plotX + '" y1="' + baseline + '" x2="' + (L.plotX + L.plotW) + '" y2="' + baseline + '"/>' +
        '<rect x="' + L.labelX + '" y="' + (baseline - L.swatch - 4) + '" width="' + L.swatch + '" height="' + L.swatch + '" rx="2" fill="' + escapeHtml(color) + '"/>' +
        '<text class="cont-ridge-label" style="font-size:' + L.labelFont + 'px" x="' + (L.labelX + L.swatch + 4) + '" y="' + (baseline - 5) + '">' + escapeHtml(shortLabel) + '</text>' +
        '<path class="cont-ridge-back" d="' + path + '"/>' +
        '<path class="cont-ridge-shape" style="stroke-width:' + L.stroke + '" d="' + path + '" fill="' + escapeHtml(color) + '" stroke="' + escapeHtml(color) + '"/>' +
        // A gene's ridges carry the share of the group that expresses it; a
        // continuous column's carry the cell count.
        '<text class="cont-ridge-count" style="font-size:' + L.countFont + 'px" x="' + L.countX + '" y="' + (baseline - 5) + '" text-anchor="end">' +
        (value.detect ? escapeHtml(shareText) : fmtCells(row.count)) + '</text></g>');
    });
    parts.push('<line class="cont-ridge-axis" x1="' + L.plotX + '" y1="' + axisY + '" x2="' + (L.plotX + L.plotW) + '" y2="' + axisY + '"/>' +
      '<text class="cont-ridge-axis-label" style="font-size:' + L.axisFont + 'px" x="' + L.plotX + '" y="' + (axisY + 13) + '">' + fmtAxis(model.lo) + '</text>' +
      '<text class="cont-ridge-axis-label" style="font-size:' + L.axisFont + 'px" x="' + (L.plotX + L.plotW) + '" y="' + (axisY + 13) + '" text-anchor="end">' + fmtAxis(model.hi) + '</text>' +
      '<text class="cont-ridge-axis-title" style="font-size:' + L.axisFont + 'px" x="' + (L.plotX + L.plotW / 2) + '" y="' + (axisY + 26) + '" text-anchor="middle">' + escapeHtml(value.unit ? valueTitle + " · " + value.unit : valueTitle) + '</text></svg>');
    const shown = model.rows.length;
    const statusText = (query
      ? shown + " of " + model.matchedGroups + " matches"
      : (model.totalGroups > shown ? "Top " + shown + " of " + model.totalGroups
        : shown + " group" + (shown === 1 ? "" : "s")))
      + (sample ? " · " + sample : "");
    // Now that the model exists, the "?" can name the smoothing actually
    // applied after the source's own sentence.
    const bw = model.bandwidth > 0 ? "\nGaussian KDE, bandwidth " + fmtAxis(model.bandwidth) + "." : "";
    setNote(((value && value.note) || RIDGE_DEFAULT_NOTE) + bw + "\nEach ridge is normalized to its own peak.");
    host.innerHTML = this._plotTitle(valueTitle, groupingTitle, statusText) + parts.join("")
      + '<div class="cont-ridge-tip" hidden></div>';
    this._wireRows(host, descriptor);
    this._syncFocus();
  },

  _plotTitle(valueTitle, groupingTitle, statusText) {
    return '<div class="cont-ridge-plot-title">' +
      '<div class="cont-ridge-title-copy"><div class="dp-plot-title">Ridgeline Plot</div>' +
      '<div class="dp-plot-subtitle">' + escapeHtml(valueTitle) + ' by ' + escapeHtml(groupingTitle) + '</div></div>' +
      '<span class="cont-ridge-status">' + escapeHtml(statusText) + '</span></div>';
  },

  // Hover hint and click-to-focus, re-wired with the rows they belong to. The
  // rows are replaced on every render, so their listeners go with them; there
  // is no accumulation and nothing to detach.
  _wireRows(host, descriptor) {
    const tip = host.querySelector(".cont-ridge-tip");
    const placeTip = (event, source) => {
      tip.innerHTML =
        '<div class="cont-ridge-tip-label">' + escapeHtml(source.dataset.label) + '</div>' +
        '<div class="cont-ridge-tip-row">mean ' + escapeHtml(source.dataset.mean) + '</div>' +
        '<div class="cont-ridge-tip-row">' + escapeHtml(source.dataset.count) + ' ' +
          escapeHtml(source.dataset.countNoun || "valid cells") + '</div>' +
        (source.dataset.share ? '<div class="cont-ridge-tip-row">' + escapeHtml(source.dataset.share) + ' expressing</div>' : '') +
        '<div class="cont-ridge-tip-hint">click to focus</div>';
      tip.hidden = false;
      // Keep it inside the plot so it is never clipped at the right or bottom.
      const hostBox = host.getBoundingClientRect();
      const tipBox = tip.getBoundingClientRect();
      const x = event.clientX - hostBox.left + 12;
      const y = event.clientY - hostBox.top + 12;
      tip.style.left = Math.max(0, Math.min(hostBox.width - tipBox.width, x)) + "px";
      tip.style.top = Math.max(0, Math.min(hostBox.height - tipBox.height, y)) + "px";
    };
    host.querySelectorAll(".cont-ridge-row[data-level-idx]").forEach(row => {
      row.addEventListener("pointerenter", (e) => placeTip(e, row));
      row.addEventListener("pointermove", (e) => placeTip(e, row));
      row.addEventListener("pointerleave", () => { tip.hidden = true; });
      row.addEventListener("focus", () => {
        const rowBox = row.getBoundingClientRect();
        placeTip({ clientX: rowBox.left + 40, clientY: rowBox.top + rowBox.height / 2 }, row);
      });
      row.addEventListener("blur", () => { tip.hidden = true; });
      const toggleFocus = () => {
        const levelIdx = Number(row.dataset.levelIdx);
        const current = VIEWER.categoricalFocus;
        const isOnlyThis = !!(current && current.field === descriptor.field
          && current.values?.size === 1 && current.values.has(levelIdx));
        if (isOnlyThis) {
          VIEWER.setCategoricalFocus(null);
        } else {
          VIEWER.setCategoricalFocus({
            field: descriptor.field,
            values: new Set([levelIdx]),
            fieldLabel: descriptor.fieldLabel,
            sourceTab: this._focusKey,
          });
        }
      };
      row.addEventListener("click", toggleFocus);
      row.addEventListener("keydown", (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggleFocus();
      });
    });
  },

  _syncFocus() {
    const panel = this._panelEl;
    if (!panel) return;
    const focus = VIEWER.categoricalFocus;
    panel.querySelectorAll(".cont-ridge-row[data-level-idx]").forEach(row => {
      const levelIdx = Number(row.dataset.levelIdx);
      const active = !!(focus && focus.field === row.dataset.field
        && focus.values && focus.values.has(levelIdx));
      row.classList.toggle("is-focused", active);
      row.setAttribute("aria-pressed", String(active));
    });
  },

  // ---- categorical-focus listener ---------------------------------------
  // Registered ONCE per panel instance under the tab's stable key. VIEWER's
  // map is keyed, so a repeat registration replaces rather than accumulates;
  // registering here (and only here) keeps that from being relied on.
  _registerFocusListener() {
    if (typeof VIEWER === "undefined" || !VIEWER._setCategoricalFocusListener) return;
    this._focusCb = () => this._syncFocus();
    VIEWER._setCategoricalFocusListener(this._focusKey, this._focusCb);
  },

  // Removed by IDENTITY: if a newer instance already registered its own
  // callback under the same key, this must not remove it.
  _unregisterFocusListener() {
    if (this._focusCb && typeof VIEWER !== "undefined"
        && VIEWER._clearCategoricalFocusListener) {
      VIEWER._clearCategoricalFocusListener(this._focusKey, this._focusCb);
    }
    this._focusCb = null;
  },

  // ---- shared dock controller -------------------------------------------
  // The CONTROLLER owns docked/floating, the reparenting, the
  // .pv-panel-floating chrome, [data-no-drag] while docked and the buttons'
  // visibility. PANEL_INTERACTIONS owns drag, the corner handles, clamping,
  // the shared default placement, the shared z-order AND the no-select state
  // during a gesture (body.pv-panel-noselect / .pv-panel-active-interaction) —
  // which is why this module needs no text-selection handling of its own.
  // This module keeps only the model, the renderer and the controls.
  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: "ridgeline",
      panel: panelEl,
      dockHost: hostEl,
      undockButton: ".ridge-undock",
      dockButton: ".ridge-dock",
      hooks: {
        afterLocationChange: ({ floating }) => {
          // Docking returns the panel to the tab, where a leftover display:none
          // from a view exit would blank an ordinary section.
          // _clearViewExitHide() also syncs the lane, so that branch must not
          // sync a second time. Exactly one sync either way.
          if (!floating) this._clearViewExitHide();
          else this._syncRightLane();
          // The panel changed size when it changed place; re-lay out from the
          // model already in hand. Never a recompute.
          this._observePlotBox();
          this._schedulePlotLayout();
        },
      },
    });
  },

  // Drag-out, drop-to-dock and the placeholder all come from the shared
  // controller; this module implements no pointer handling. The grabbable
  // surface is the HEADER only, so the selects, the search, the colourbar and
  // the ridge rows can never start a gesture.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".ridge-header"),
      floatingHandle: ".ridge-header",
      nonDragSelector: ".ridge-header-actions",
      placeholder: {
        message: "Ridgeline Plot is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Ridgeline Plot here",
        ariaLabel: "Dock the Ridgeline Plot panel back into the Continuous tab",
      },
    });
  },

  // The controller owns these buttons' VISIBILITY but not their behaviour.
  _wireDockButtons(panelEl) {
    const un = panelEl.querySelector(".ridge-undock");
    const dk = panelEl.querySelector(".ridge-dock");
    if (un) un.addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    if (dk) dk.addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
  },

  // ---- thin delegations -------------------------------------------------
  isFloating() { return !!(this._dockCtl && this._dockCtl.isFloating()); },
  undock(at) { return !!(this._dockCtl && this._dockCtl.undock(at)); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },
  bringToFront() { return !!(this._dockCtl && this._dockCtl.bringToFront()); },
  isFloatingVisible() { return this.isFloating() && !this._hiddenForViewExit; },

  setDockHost(hostEl) {
    if (!hostEl || !this._dockCtl) return false;
    return this._dockCtl.setDockHost(hostEl);
  },

  // ---- right lane -------------------------------------------------------
  // A VISIBLE floating panel reserves space right of the cell viewer; a docked
  // or view-exit-hidden one must not. The rule lives in
  // VIEWER.RIGHT_LANE_PANELS (state-qualified to .pv-panel-floating) and the
  // recompute is VIEWER._syncRightLane() — no second implementation here and
  // no observer of our own. Always called AFTER the state change.
  _syncRightLane() {
    if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
  },

  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    this._syncRightLane();
    return true;
  },

  showFromTools() {
    this._clearViewExitHide();
    // A panel revealed after a view exit may have been laid out against a
    // 0-box; re-run the shared scheduler so it fits its restored size.
    this._schedulePlotLayout();
  },

  _clearViewExitHide() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
    this._syncRightLane();
  },

  focus() {
    const panel = this._panelEl;
    if (!panel) return false;
    const target = panel.querySelector(".cont-ridge-search")
      || panel.querySelector(".ridge-title") || panel;
    requestAnimationFrame(() => target.focus({ preventScroll: true }));
    return true;
  },

  // ---- Tools ------------------------------------------------------------
  // The Marker Dot Plot's contract, verbatim in behaviour:
  //   already floating -> never a second instance and never a recompute.
  //                       Reveal it if a view exit hid it, raise it, focus it.
  //                       Position and manual size are left exactly as they are.
  //   docked           -> UNDOCK through the shared controller, which reparents
  //                       the SAME instance, applies the shared default
  //                       placement once and raises it. The caller has already
  //                       activated the Continuous tab, so the painter and the
  //                       colourbar are consistent.
  // `opts` is OPTIONAL and carries at most {contName, groupingKey} — the two
  // FIELDS the Tools gallery's expanded preview was showing. Never a group
  // value: that preview's "Cell Type I" captions are schematic and exist only
  // inside the picture.
  openFromTools(opts) {
    const panelEl = this._panelEl;
    if (!panelEl || !panelEl.isConnected) return false;
    this._applyToolsSelection(opts);
    if (this.isFloating()) {
      this.showFromTools();
      this.bringToFront();
      this.focus();
      return true;
    }
    this.undock();
    this._schedulePlotLayout();
    this.focus();
    return true;
  },

  // THE TWO SELECTS ARE THIS PANEL'S STATE for value and grouping — _showValue()
  // reads .pick and _render() reads .cont-group-pick — so a preselection is
  // applied by writing them and then running the SAME handlers their own
  // onchange runs. No second selection model, no synthetic events, and no
  // default of ours: a name or key that does not belong to this dataset is
  // ignored outright, which leaves the panel on exactly the defaults it would
  // have had. Called with nothing, this is a no-op.
  _applyToolsSelection(opts) {
    if (!opts) return;
    const panel = this._panelEl;
    if (!panel) return;
    const sel = panel.querySelector(".pick");
    const groupSel = panel.querySelector(".cont-group-pick");
    let value = false, grouping = false;
    if (sel && opts.contName && sel.value !== opts.contName
        && this._conts.some(c => c.name === opts.contName)) {
      sel.value = opts.contName;
      value = true;
    }
    // Set BEFORE the handlers run: _showValue() ends in _render(), which is
    // what reads this select, so one pass covers both changes.
    if (groupSel && opts.groupingKey && groupSel.value !== opts.groupingKey
        && this._groupings.some(d => d.key === opts.groupingKey)) {
      groupSel.value = opts.groupingKey;
      grouping = true;
    }
    if (value) this._showValue();
    else if (grouping) this._render();
  },

  // ---- teardown ---------------------------------------------------------
  // Controller and observers FIRST, then the listener, then the DOM: disposing
  // the controller releases the panel's explicit size/position and its gesture
  // layer while they still belong to it.
  destroy() {
    this._releasePlot();
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
    this._unregisterFocusListener();
    if (this._panelEl && this._panelEl.parentNode) {
      this._panelEl.parentNode.removeChild(this._panelEl);
    }
    this._panelEl = null;
    this._datasetName = null;
    this._ctx = null;
    this._conts = [];
    this._groupings = [];
    this._current = null;
    this._currentGrouping = null;
    this._ridgeCache = null;
    this._model = null;
    this._paintFn = null;
    // The gene source resets with the dataset: a symbol, its dense vectors and
    // its range all belong to the cell set that is going away. Bumping the
    // token here is what stops a fetch still in flight from landing in the
    // NEXT dataset's panel.
    this._valueSource = "obs";
    this._gene = null;
    this._genePendingName = null;
    this._geneStatus = ""; this._geneMessage = "";
    this._geneZeros = false;
    this._geneReqToken++;
    this._valueMemo = null;
    this._hiddenForViewExit = false;
    // The floating instance is gone; release the lane unless another
    // right-lane panel is still visible.
    this._syncRightLane();
  },

  resetForDatasetSwitch() { this.destroy(); },
};
