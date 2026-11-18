// PointillViz — Alluvial Plot: an inline, collapsible "Categorical
// relationships" section inside the Stats tab, showing how the same cells
// are assigned across two categorical annotations (Cell Types, any Niche
// resolution, any Cats field, or Section identity).
//
// This is a VISUALIZATION feature layered entirely on top of existing,
// unchanged data/state:
//   - descriptor discovery reuses tabs.js's getAlluvialDescriptors() (itself
//     a thin, additive extension of getCategoricalDescriptors() — see that
//     file), never a second/independent definition of what counts as a
//     Niche/Cats/Section field;
//   - "Current visible cells" reads VIEWER._lastColors' alpha channel
//     directly (alpha>0), the exact same "inherited for free" pattern the
//     3D Box/Sections/Pathway Gallery features already use — never a second
//     visibility computation, and never mutates viewer filters/slabs/focus;
//   - the viewer highlight (hover/pin) is an independent outline source
//     (VIEWER.setAlluvialHighlight/_alluvialOutlineIdx), combined with the
//     Colocalization-neighborhood outline only at the final render step —
//     never overwriting or clearing it, and never
//     recoloring cells with category colors;
//   - the cross-table is computed in one O(n) pass per (dataset, left
//     field, right field, population mode, visibility revision), cached,
//     and reused across summary/mode/hover/pin/resize interactions.
const ALLUVIAL_MAX_CATEGORIES = 10;      // per side: 9 most abundant + "Other"
const ALLUVIAL_OTHER_COLOR = "#7a7f96";  // neutral muted blue-gray
const ALLUVIAL_NODE_MIN_H = 16;
const ALLUVIAL_NODE_GAP = 5;
const ALLUVIAL_MIN_PLOT_H = 160;
const ALLUVIAL_MIN_CHART_W = 220;    // below this the two label zones stop being readable
const ALLUVIAL_CHART_BOTTOM_PAD = 6; // breathing room between the chart and the summary line
const ALLUVIAL_NODE_W = 8;
const ALLUVIAL_SIDE_ZONE_FRAC = 0.38;    // per-gutter cap as a fraction of width (narrow/docked end)
// Responsive horizontal layout: the inner width is split into three regions —
// [left label gutter][flow area][right label gutter]. Each gutter is measured
// from the longest label it must hold, then clamped so it (a) always fits a few
// characters (MIN) and (b) never eats a wide panel's width (MAX_PX, and the
// per-gutter fraction cap above). The flow area gets everything in between and
// is floored at MIN_FLOW_W. This is what lets the node columns move apart and
// the ribbons span most of the width.
const ALLUVIAL_MIN_GUTTER = 40;          // px — floor so a few chars + clearance always fit
const ALLUVIAL_MAX_GUTTER_PX = 240;      // px — absolute cap so wide panels don't waste width on gutters
const ALLUVIAL_MIN_FLOW_W = 120;         // px — the flow area never collapses below this
const ALLUVIAL_GUTTER_FRAC_WIDE = 0.18;  // per-gutter fraction cap at the WIDE end (SIDE_ZONE_FRAC is the narrow end)
// Responsive visual scale (fonts / node width / gaps / margins / label offsets)
// applied ONLY when the floating panel has an explicit user-set height — the
// docked and un-resized layouts keep visualScale = 1 and render unscaled.
// The scale is a BOUNDED geometric mean of the measured chart box against a
// reference size, so enlarging the panel grows the visual weights moderately
// without ever touching the value->height flow mapping (ribbon thickness stays
// vertical-layout-based and data-faithful; see _drawSvg). REF_W/REF_H are the
// box a freshly-resized floating panel is scored against (scale ~1 near it).
const ALLUVIAL_REF_W = 480;
const ALLUVIAL_REF_H = 360;
const ALLUVIAL_SCALE_MIN = 0.9;
const ALLUVIAL_SCALE_MAX = 2.2;
const ALLUVIAL_BASE_FONT = 10.5;         // the label/probe face size at scale 1
// Flow/node fill-opacity ladder. "Related" is the band that makes hovering a
// NODE useful: its own incident flows stay clearly visible while genuinely
// unrelated ones drop away (see _drawSvg's relation graph).
const ALLUVIAL_FLOW_OPACITY_IDLE = 0.38;    // nothing hovered/pinned
const ALLUVIAL_FLOW_OPACITY_ACTIVE = 0.85;  // the hovered/pinned flow itself
const ALLUVIAL_FLOW_OPACITY_RELATED = 0.62; // incident to the hovered/pinned node
const ALLUVIAL_FLOW_OPACITY_DIM = 0.08;     // unrelated
const ALLUVIAL_NODE_OPACITY_DIM = 0.3;      // unrelated node
const ALLUVIAL_LABEL_CHAR_W = 6.3;          // ~0.6em advance of the 10.5px mono label face
const ALLUVIAL_LABEL_GUTTER = 6;            // px kept clear between a label and where the flows start
// Registry key of this module's ONE dockable panel. DOCKABLE_PANELS keys on
// it, so creating a controller again for the same panel disposes the previous
// one instead of leaving two behind.
//
// The drag threshold and the "never start a drag from here" selector list both
// live in the shared dock gestures (frontend/js/dockablePanel.js); this
// module only adds `.alluvial-svg` to that baseline so the chart surface keeps
// its own hover/tooltip behaviour.
const ALLUVIAL_DOCK_KEY = "alluvial";

const ALLUVIAL = {
  _wired: false,
  _datasetName: null,

  _availableDescriptors: [],
  _descriptorsByKey: new Map(),
  leftKey: null,
  rightKey: null,
  populationMode: "visible",   // "visible" | "all"
  displayMode: "count",        // "count" | "pct"
  expanded: false,
  hoveredItem: null,
  pinnedItem: null,
  _itemsByUid: new Map(),      // rebuilt every plot render; delegated hover/click/keydown lookup

  _crossTableCache: new Map(), // cacheKey -> { table, leftTotals, rightTotals, total, nL, nR, elapsedMs }
  _visRevision: 0,

  // ---- result lifecycle ----------------------------------------------------
  // The single source of truth for what the section is currently showing.
  // CSS classes are derived FROM this (see _renderStatus/_renderComputeControls);
  // they are never read back as state.
  //
  //   idle      no result yet (fresh dataset, or just Reset) — "Ready to compare…"
  //   computing an uncached O(n) scan is in flight for _computingKey
  //   ready     _result matches the CURRENT control configuration
  //   stale     _result exists but the controls have moved on since it was
  //             computed — the plot is dimmed and made non-interactive rather
  //             than being presented as if it matched the new settings
  //   error     the last compute threw; _errorMessage is shown inline
  resultState: "idle",
  _result: null,       // prepared data for the plot ON SCREEN (never recomputed by rendering)
  _resultKey: null,    // the cache key _result was computed from — compared against
                       // _currentKey() to detect staleness without rescanning anything
  _errorMessage: null,
  _computingKey: null, // key of the in-flight compute; also the duplicate-submission guard
  _computeToken: 0,    // bumped to abandon an in-flight result (config change, dataset switch)
  _staleRafPending: false,

  // Where the ONE panel instance currently lives: "inline" (its Stats-tab
  // host) or "floating". READ-ONLY view onto the shared controller's
  // state — this module keeps no second, separately mutable copy of the
  // location. Every reader below (gestures, sizing, mount) therefore
  // observes exactly the same source the controller uses to drive
  // reparenting and the chrome classes. With no controller (before the
  // first build, after a dataset reset) the panel does not exist, and "inline"
  // is the correct answer.
  get displayLocation() {
    return (this._dockCtl && this._dockCtl.isFloating()) ? "floating" : "inline";
  },

  _panel: null,                // #alluvial-panel — the movable panel instance itself
  _dockCtl: null,              // the ONE DOCKABLE_PANELS controller for that panel
  _inlineHost: null,           // .alluvial-block in the Stats tab — its docked home
  _resizeObserver: null,
  _lastRenderedWidth: null,
  _lastRenderedBox: null,      // {width,height} the SVG was last laid out for — resize dedup + RO loop guard
  _resizeRaf: null,            // pending one-per-frame resize redraw
  _lastCrossTableMs: null,
  _lastRenderMs: null,

  // ---- lifecycle -----------------------------------------------------------

  // Chains onto VIEWER.onColorsChanged exactly ONCE per page session
  // (guarded by _wired), matching SECTIONS/VIOLIN/PATHWAY_GALLERY's own
  // init() convention — never overwrites whatever the previous handler was.
  // Called from viewer.js's open() lifecycle, the SAME spot those modules
  // are initialized. The per-dataset DOM/descriptor rebuild happens later,
  // inline, from mount() (called by the Stats tab's own build()).
  init() {
    // The window-level drag cancels are registered centrally by the shared
    // dock gestures (frontend/js/dockablePanel.js), once per page session.
    if (this._wired) return;
    this._wired = true;
    const prev = VIEWER.onColorsChanged;
    VIEWER.onColorsChanged = () => {
      if (typeof prev === "function") prev();
      this._onColorsChanged();
    };
  },

  // Fires on every viewer repaint (paint-mode switch, slab/focus/highlight
  // change, dataset load, etc.) — NOT on camera pan/zoom, which never
  // rebuilds VIEWER._lastColors. This ONLY bumps a cheap revision counter and
  // (at most once per frame) re-checks whether the displayed result still
  // matches its configuration. It never rescans cells: a visibility change
  // marks the result STALE and waits for the user to press Compute, which is
  // what keeps a continuous slab/section slider drag from firing a burst of
  // O(n) population scans.
  //
  // Only relevant for "Current visible cells" — "All cells" ignores viewer
  // visibility entirely, so its cache key contains no visibility component
  // and ordinary visibility changes can never invalidate its result.
  //
  // repaint() calls onColorsChanged() unconditionally on EVERY repaint,
  // including the ones Alluvial's own setAlluvialHighlight()/
  // clearAlluvialHighlight() trigger for hover/pin — those never touch
  // per-cell alpha (they only add/remove an outline ring), so they must
  // never be treated as a "visibility changed" signal. _suppressVisRevision
  // is set for exactly the duration of those calls (see _applyHighlightFor)
  // so hovering/pinning never marks the result stale or rescans anything.
  _onColorsChanged() {
    if (this._suppressVisRevision) return;
    this._visRevision++;
    if (this.populationMode !== "visible") return;
    if (!this._panel || (!this._result && this.resultState !== "computing")) return;
    this._scheduleStaleCheck();
  },
  // Coalesced to one check per frame so a continuous slider drag costs a
  // single key comparison per frame rather than one per repaint.
  _scheduleStaleCheck() {
    if (this._staleRafPending) return;
    this._staleRafPending = true;
    requestAnimationFrame(() => {
      this._staleRafPending = false;
      this._syncResultState();
      this._renderStatus();
      this._renderComputeControls();
    });
  },

  // ---- result-state helpers -------------------------------------------------

  // The cache key the CURRENT control configuration would compute under.
  // Everything that can invalidate a result — dataset, both fields, population
  // mode, and (for "visible" only) the viewer visibility revision — is already
  // folded into it by _cacheKey(), so staleness is one string comparison and
  // needs no knowledge of what changed.
  _currentKey() {
    if (!this.leftKey || !this.rightKey) return null;
    return this._cacheKey(this.leftKey, this.rightKey, this.populationMode);
  },
  // Demote ready -> stale when the configuration has moved on. Never promotes:
  // only an explicit Compute can produce a ready result.
  _syncResultState() {
    if (this.resultState === "computing" || this.resultState === "error") return;
    if (!this._result) { this.resultState = "idle"; return; }
    this.resultState = (this._resultKey && this._resultKey === this._currentKey()) ? "ready" : "stale";
  },
  // A control that changes WHAT would be computed. Abandons any in-flight
  // compute (its result would describe the old configuration) and re-derives
  // the state, so an existing plot becomes stale rather than silently being
  // relabelled with the new settings.
  _invalidateResult() {
    this._computeToken++;
    this._computingKey = null;
    this._errorMessage = null;
    if (this.resultState === "computing" || this.resultState === "error") {
      this.resultState = this._result ? "stale" : "idle";
    }
    this._syncResultState();
  },

  // Dataset switch: drop every cache/descriptor/highlight — a stale field
  // selection or cross-table from the previous dataset is meaningless (and
  // possibly out of range) here. Mirrors SECTIONS/VIOLIN/PATHWAY_GALLERY's
  // own resetForDatasetSwitch(), called from the SAME cleanup block in
  // viewer.js's open(). Defaults to collapsed for the next dataset — the
  // Stats tab's own build() (via mount()) rebuilds descriptors/defaults
  // fresh once the new dataset's metadata/fields are actually loaded.
  resetForDatasetSwitch() {
    this._datasetName = null;
    this._availableDescriptors = [];
    this._descriptorsByKey = new Map();
    this.leftKey = null;
    this.rightKey = null;
    this.populationMode = "visible";
    this.displayMode = "count";
    this.expanded = false;
    this.hoveredItem = null;
    this.pinnedItem = null;
    this._itemsByUid = new Map();
    this._crossTableCache = new Map();
    this._visRevision = 0;
    this._lastRenderedWidth = null;
    this._lastRenderedBox = null;
    // Return the result lifecycle to idle and abandon anything in flight: a
    // compute started against the PREVIOUS dataset must never land in the new
    // one (_computeToken makes the pending callback a no-op), and no message,
    // plot, or field selection may carry over.
    this._computeToken++;
    this._computingKey = null;
    this.resultState = "idle";
    this._result = null;
    this._resultKey = null;
    this._errorMessage = null;
    if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
    if (this._resizeRaf != null) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = null; }
    // A floating panel belongs to the dataset that was open when it was
    // undocked: its plot, descriptors and cache are all about to become
    // meaningless. Detach and drop the whole node (rather than leaving it
    // hovering over the new dataset), release it from the shared manager's
    // clamp list, and return the location state to inline — the new dataset's
    // Stats build() then creates exactly one fresh panel via mount(). Without
    // this, a dataset switch while floating would leave an orphaned node in
    // the shared floating host (document.body) alongside the newly built one.
    // Dispose the controller FIRST: it releases the panel from the shared
    // manager's clamp list (its own panel only — never another panel's state)
    // and unregisters itself, so no orphaned controller or registry entry can
    // outlive the dataset. Removing the element itself stays this module's
    // job, since this module owns the element's existence.
    this._disposeDockController();
    if (this._panel) this._panel.remove();
    this._panel = null;
    this._inlineHost = null;
    if (typeof VIEWER !== "undefined" && VIEWER.clearAlluvialHighlight) VIEWER.clearAlluvialHighlight();
  },

  // Called from the Stats tab's own build(panel, ctx) — the SAME inline-
  // sub-builder convention _buildSectionComparison and COLOCALIZATION.mount()
  // already use. `panelEl` is the pre-declared `.alluvial-block` placeholder
  // in the Stats HTML template (see tabs.js), positioned after Sections and
  // before Colocalization. Runs once per dataset (Stats' build() itself only
  // runs once per dataset, per TABS' own mounted-tab convention).
  mount(hostEl, ctx) {
    if (!hostEl) return;
    const freshDataset = this._datasetName !== ctx.meta.name;
    // Stats rebuilt for the SAME dataset while the panel is floating (the
    // Stats panel element is new, the floating panel is not). Hand the new
    // dock target to the controller: it moves the placeholder into the fresh
    // host and leaves the floating panel exactly where it is. Rebuilding the
    // panel here would produce a second instance and throw away the live one.
    if (!freshDataset && this.displayLocation === "floating" && this._panel && this._panel.isConnected) {
      this._inlineHost = hostEl;
      hostEl.innerHTML = "";
      if (this._dockCtl) this._dockCtl.setDockHost(hostEl);
      return;
    }
    if (freshDataset) {
      this._datasetName = ctx.meta.name;
      this._rebuildDescriptors(ctx);
      this.expanded = false;
      this.populationMode = "visible";
      this.displayMode = "count";
      this.pinnedItem = null;
      this.hoveredItem = null;
      this._crossTableCache = new Map();
      this._computeToken++;
      this._computingKey = null;
      this.resultState = "idle";
      this._result = null;
      this._resultKey = null;
      this._errorMessage = null;
    }
    // Eligibility gate. An Alluvial Plot needs at least TWO usable categorical
    // annotation fields (see getAlluvialDescriptors in tabs.js — the SAME
    // _availableDescriptors that drive the selectors, Compute eligibility and
    // the calculation). With fewer than two, the ENTIRE section is omitted:
    // no heading, chevron, buttons, description, message or plot container is
    // built, and the host is display:none so none of the block's own spacing
    // remains. Any panel/result carried in from a previous (eligible) dataset
    // is torn down here so a stale plot can never survive a dataset switch.
    // The surrounding Stats tab stays visible — its other analyses live in
    // sibling blocks, untouched.
    if (this._availableDescriptors.length < 2) {
      this._disposeDockController();
      if (this._panel) {
        this._panel.remove();
        this._panel = null;
      }
      if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
      if (this._resizeRaf != null) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = null; }
      this._inlineHost = null;
      this._result = null;
      this._resultKey = null;
      this._errorMessage = null;
      this.resultState = "idle";
      if (typeof VIEWER !== "undefined" && VIEWER.clearAlluvialHighlight) VIEWER.clearAlluvialHighlight();
      hostEl.innerHTML = "";
      hostEl.style.display = "none";
      return;
    }
    hostEl.style.display = "";
    // Any previous instance (e.g. a stale one left by a Stats rebuild) is
    // discarded here, so exactly one #alluvial-panel ever exists.
    if (this._panel && this._panel.isConnected && this._panel.parentElement !== hostEl) this._panel.remove();
    // The location itself is not assigned here: _buildDOM creates a fresh
    // controller, which starts docked. displayLocation is a read-only view
    // onto that controller.
    this._buildDOM(hostEl);
    this._renderHeader();
    this._renderControls();
    this._renderBody();
  },

  // ---- descriptor discovery + defaults --------------------------------------

  // Reuses tabs.js's shared getAlluvialDescriptors() (Types/Niches/Cats via
  // getCategoricalDescriptors(), plus Section identity) — never a second/
  // parallel definition of what counts as a Niche/Cats/Section field.
  _rebuildDescriptors(ctx) {
    const descriptors = (typeof getAlluvialDescriptors === "function")
      ? getAlluvialDescriptors(ctx.meta, ctx.fields) : [];
    this._availableDescriptors = descriptors;
    this._descriptorsByKey = new Map(descriptors.map(d => [d.key, d]));
    const def = this._defaultKeys();
    this.leftKey = def.leftKey;
    this.rightKey = def.rightKey;
  },

  // The dataset-specific default field pair, in the documented fallback order:
  // Cell Types (left) -> first Niche (right) -> else first different Cats
  // field -> else Section identity -> else the first two valid different
  // descriptors overall (which falls out naturally below when Cell Types is
  // absent, since `left` becomes descriptors[0] and the SAME cascade still
  // finds the next distinct one for `right`).
  //
  // Factored out of _rebuildDescriptors so Reset restores EXACTLY the same
  // defaults the dataset opened with — one definition, never a second copy
  // that could drift from it.
  // `list` is OPTIONAL and defaults to the panel's own descriptors. It exists
  // so the Tools gallery's expanded preview can ask what THIS dataset opens
  // with before the panel has been mounted, through this one cascade rather
  // than a copy of it.
  _defaultKeys(list) {
    const descriptors = list || this._availableDescriptors;
    const cellTypes = descriptors.find(d => d.family === "cell_types");
    // Prefer a broad, readable Niche resolution for the initial scientific
    // overview. Stable sorting preserves metadata order within each tier and
    // leaves datasets without coarse/medium/fine naming unchanged.
    const nicheRank = (d) => {
      const name = `${d.key || ""} ${d.field || ""} ${d.fieldLabel || ""} ${d.sourceObs || ""}`.toLowerCase();
      if (/(^|[^a-z])coarse([^a-z]|$)/.test(name)) return 0;
      if (/(^|[^a-z])medium([^a-z]|$)/.test(name)) return 1;
      if (/(^|[^a-z])fine([^a-z]|$)/.test(name)) return 2;
      return 3;
    };
    const niches = descriptors
      .filter(d => d.family === "niches")
      .map((d, i) => ({ d, i }))
      .sort((a, b) => nicheRank(a.d) - nicheRank(b.d) || a.i - b.i)
      .map(o => o.d);
    const cats = descriptors.filter(d => d.family === "cats");
    const section = descriptors.find(d => d.family === "section");
    const left = cellTypes || descriptors[0] || null;
    let right = null;
    if (left) {
      right = niches.find(d => d.key !== left.key)
        || cats.find(d => d.key !== left.key)
        || (section && section.key !== left.key ? section : null)
        || descriptors.find(d => d.key !== left.key)
        || null;
    }
    return { leftKey: left ? left.key : null, rightKey: right ? right.key : null };
  },

  // PURE. The pair the panel would settle on for a requested left/right,
  // applying the SAME rule _setLeftField/_setRightField apply: the two must
  // differ, and it is the side that was NOT just chosen that advances to the
  // first different descriptor. An unknown key falls back to this dataset's
  // default for that side. Reads nothing and writes nothing, so the gallery's
  // preview can show exactly what a launch would produce without touching the
  // panel — and without a second copy of the rule.
  resolvePair(leftKey, rightKey, changedSide, list) {
    const descriptors = list || this._availableDescriptors;
    const has = (k) => !!k && descriptors.some(d => d.key === k);
    const def = this._defaultKeys(descriptors);
    let L = has(leftKey) ? leftKey : def.leftKey;
    let R = has(rightKey) ? rightKey : def.rightKey;
    if (L && R && L === R) {
      const fixed = changedSide === "right" ? R : L;
      const next = descriptors.find(d => d.key !== fixed);
      if (changedSide === "right") L = next ? next.key : null;
      else R = next ? next.key : null;
    }
    return { leftKey: L, rightKey: R };
  },

  // Tools-tab launcher: reuse the ONE existing panel and its normal defaults,
  // lifecycle, controls and calculation path. It deliberately does not call
  // compute(); the user sees the basic Cell Types -> preferred Niche/Custom
  // configuration and remains in control of the potentially O(n) scan.
  // `opts` is OPTIONAL and carries at most {leftKey, rightKey} — the two FIELD
  // ids the Tools gallery's expanded preview was showing. Never a level: that
  // preview's "Cell Type I" captions are schematic and live only in its
  // picture. Applied AFTER reset(), which is what restores the defaults, and
  // through the two ordinary setters, so the must-differ rule stays theirs.
  openFromTools(opts) {
    if (!this._panel || this._availableDescriptors.length < 2) return false;
    this.reset();
    this._applyToolsSelection(opts);
    this.undock();
    requestAnimationFrame(() => {
      const focusTarget = this._panel &&
        (this._panel.querySelector(".alluvial-left-select") ||
         this._panel.querySelector(".alluvial-compute"));
      if (focusTarget) focusTarget.focus({ preventScroll: true });
    });
    return true;
  },

  // Nothing but the two canonical setters, in the order two user clicks would
  // take. A key this dataset does not have is skipped, which leaves that side
  // on the default reset() just restored. Called with nothing, a no-op.
  _applyToolsSelection(opts) {
    if (!opts) return;
    if (opts.leftKey && this._descriptorsByKey.has(opts.leftKey)) this._setLeftField(opts.leftKey);
    if (opts.rightKey && this._descriptorsByKey.has(opts.rightKey)) this._setRightField(opts.rightKey);
  },

  // The two selected fields must always differ. Changing one side to match
  // the OTHER side auto-advances the other side to the next valid different
  // descriptor, rather than leaving an invalid/identical pair.
  _setLeftField(key) {
    if (key === this.leftKey) return;
    if (!this._descriptorsByKey.has(key)) return;
    this.leftKey = key;
    if (this.rightKey === key) {
      const next = this._availableDescriptors.find(d => d.key !== key);
      this.rightKey = next ? next.key : null;
    }
    this._onConfigChanged();
  },
  _setRightField(key) {
    if (key === this.rightKey) return;
    if (!this._descriptorsByKey.has(key)) return;
    this.rightKey = key;
    if (this.leftKey === key) {
      const next = this._availableDescriptors.find(d => d.key !== key);
      this.leftKey = next ? next.key : null;
    }
    this._onConfigChanged();
  },

  // Shared tail for every control that changes WHAT would be computed (left
  // field, right field, population mode). Clears the Alluvial highlight —
  // a pinned selection derived from the old configuration would otherwise
  // outlive the plot that explained it — then demotes the result to stale and
  // redraws the controls/status. Deliberately does NOT recompute: the whole
  // point of the Compute button is that the user decides when an O(n) scan
  // happens.
  _onConfigChanged() {
    this.clearHighlight();
    this._invalidateResult();
    this._renderControls();
    this._renderBody();
  },

  // ---- cross-table calculation + caching ------------------------------------

  _cacheKey(leftKey, rightKey, populationMode) {
    const visPart = populationMode === "visible" ? this._visRevision : "all";
    return `${this._datasetName}::${leftKey}::${rightKey}::${populationMode}::${visPart}`;
  },

  // One O(n) pass through the relevant cell population — never assumes
  // cell_type_idx, a missing sentinel of 255, or matching indices between
  // fields; every value is validated against its OWN descriptor's own
  // levels/missingValue. Denominator (`total`) is the intersection of cells
  // valid in BOTH fields, under the CURRENT population mode.
  _computeCrossTable(leftDesc, rightDesc, populationMode) {
    const t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    const n = VIEWER.meta.n_cells;
    const leftArr = VIEWER.fields[leftDesc.field];
    const rightArr = VIEWER.fields[rightDesc.field];
    const colors = populationMode === "visible" ? VIEWER._lastColors : null;
    const nL = leftDesc.levels.length, nR = rightDesc.levels.length;
    const table = new Float64Array(nL * nR);
    const leftTotals = new Float64Array(nL);
    const rightTotals = new Float64Array(nR);
    let total = 0;
    if (leftArr && rightArr) {
      for (let i = 0; i < n; i++) {
        if (colors && colors[i * 4 + 3] === 0) continue; // hard-hidden — excluded regardless of category validity
        const lv = leftArr[i], rv = rightArr[i];
        if (lv === leftDesc.missingValue || lv >= nL) continue;
        if (rv === rightDesc.missingValue || rv >= nR) continue;
        table[lv * nR + rv]++;
        leftTotals[lv]++;
        rightTotals[rv]++;
        total++;
      }
    }
    const t1 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    return { table, leftTotals, rightTotals, total, nL, nR, elapsedMs: t1 - t0 };
  },

  _getCrossTable() {
    const leftDesc = this._descriptorsByKey.get(this.leftKey);
    const rightDesc = this._descriptorsByKey.get(this.rightKey);
    if (!leftDesc || !rightDesc) return null;
    const key = this._cacheKey(this.leftKey, this.rightKey, this.populationMode);
    let entry = this._crossTableCache.get(key);
    if (entry) return entry;
    entry = this._computeCrossTable(leftDesc, rightDesc, this.populationMode);
    this._lastCrossTableMs = entry.elapsedMs;
    if (!this._crossTableCache.has(key) && this._crossTableCache.size >= 12) {
      const k = this._crossTableCache.keys().next().value;
      this._crossTableCache.delete(k);
    }
    this._crossTableCache.set(key, entry);
    return entry;
  },

  // ---- category ordering + "Other" aggregation ------------------------------

  // Descending valid-cell count, tie-broken by original metadata order
  // (stable, deterministic — never alphabetical, never re-sorted on
  // hover/selection). Collapses everything beyond the 9 most abundant into
  // one "Other" row when a field has more than ALLUVIAL_MAX_CATEGORIES
  // categories — Other's encodedValues preserve the EXACT original indices
  // so counts/percentages/flows/membership all stay exact, never
  // approximated, and rare-category cells are never dropped from the
  // denominator (they simply fold into Other rather than being discarded).
  _buildDisplayCategories(totals, levels, colorsMap) {
    const idxs = [];
    for (let i = 0; i < totals.length; i++) if (totals[i] > 0) idxs.push(i);
    idxs.sort((a, b) => totals[b] - totals[a] || a - b);
    const rows = [];
    if (idxs.length > ALLUVIAL_MAX_CATEGORIES) {
      const kept = idxs.slice(0, ALLUVIAL_MAX_CATEGORIES - 1);
      const other = idxs.slice(ALLUVIAL_MAX_CATEGORIES - 1);
      for (const i of kept) {
        rows.push({ label: levels[i], color: (colorsMap && colorsMap[levels[i]]) || "#888", encodedValues: [i], count: totals[i], isOther: false });
      }
      const otherCount = other.reduce((a, i) => a + totals[i], 0);
      rows.push({
        label: "Other", color: ALLUVIAL_OTHER_COLOR, encodedValues: other, count: otherCount,
        isOther: true, otherLabels: other.map(i => levels[i]),
      });
    } else {
      for (const i of idxs) {
        rows.push({ label: levels[i], color: (colorsMap && colorsMap[levels[i]]) || "#888", encodedValues: [i], count: totals[i], isOther: false });
      }
    }
    return rows;
  },

  // Small (<=10x10) display cross-table built from the display-category
  // groupings on each side, summing the ORIGINAL full-resolution raw table
  // — cheap regardless of dataset size, and never discards a single cell
  // from an aggregated Other node's flows.
  _buildDisplayTable(rawTable, nR, leftRows, rightRows) {
    return leftRows.map(lr => rightRows.map(rr => {
      let sum = 0;
      for (const lv of lr.encodedValues) for (const rv of rr.encodedValues) sum += rawTable[lv * nR + rv];
      return sum;
    }));
  },

  // Combines the (cached) raw cross-table with the cheap display-category
  // grouping. Called ONLY from compute() — rendering, hovering, tooltips and
  // resizing all read the already-prepared this._result instead, so none of
  // them can ever reach _getCrossTable() and trigger a population scan.
  //
  // The result carries its own leftDesc/rightDesc/populationMode: everything
  // downstream (tooltips, highlight membership, the summary line) describes
  // the configuration the plot was COMPUTED under, never whatever the
  // selectors happen to show now.
  _getPreparedData() {
    const leftDesc = this._descriptorsByKey.get(this.leftKey);
    const rightDesc = this._descriptorsByKey.get(this.rightKey);
    if (!leftDesc || !rightDesc) return null;
    const raw = this._getCrossTable();
    if (!raw) return null;
    const leftRows = this._buildDisplayCategories(raw.leftTotals, leftDesc.levels, leftDesc.colors || {});
    const rightRows = this._buildDisplayCategories(raw.rightTotals, rightDesc.levels, rightDesc.colors || {});
    const displayTable = this._buildDisplayTable(raw.table, raw.nR, leftRows, rightRows);
    return {
      leftDesc, rightDesc, raw, leftRows, rightRows, displayTable, total: raw.total,
      populationMode: this.populationMode,
    };
  },

  // ---- Compute / Reset ------------------------------------------------------

  // The explicit entry point into the analysis. Does NOT contain a second
  // calculation implementation — it drives the one
  // _getPreparedData() -> _getCrossTable() -> _computeCrossTable() path, and
  // only decides WHEN it runs and how the result is presented.
  //
  // Never opens a popup, never mutates viewer colors, filters, camera, slabs,
  // paint mode, Lasso or Neighborhood state, and never changes the selected
  // fields (validation only reports; it does not silently re-pick).
  compute() {
    if (this._availableDescriptors.length < 2) return;   // Compute is disabled in this case anyway
    // Expanding is part of Compute's contract: it is the discoverable entry
    // point, so pressing it while collapsed must reveal the result rather
    // than computing into a hidden section.
    if (!this.expanded) this._setExpanded(true);
    const key = this._currentKey();
    if (!key) {                                          // no valid pair selected
      this.resultState = "error";
      this._errorMessage = "Select two different categorical fields.";
      this._renderStatus(); this._renderComputeControls();
      return;
    }
    // Duplicate-submission guard: a run for THIS configuration is already in
    // flight, so a second press is a no-op rather than a second O(n) scan.
    if (this._computingKey === key) return;
    // A cached cross-table needs no scan at all, so it resolves synchronously
    // and never flashes a "Computing…" state the user cannot perceive.
    if (this._crossTableCache.has(key)) { this._finishCompute(key); return; }

    this._computingKey = key;
    this.resultState = "computing";
    this._errorMessage = null;
    this._renderStatus();
    this._renderComputeControls();
    // Yield two frames so "Computing…" and the disabled button actually paint
    // before the synchronous scan blocks the main thread. _computeToken makes
    // this callback a no-op if the configuration changed or the dataset was
    // switched in the meantime, so an abandoned run can never land.
    const token = ++this._computeToken;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (token !== this._computeToken) return;
      this._finishCompute(key, token);
    }));
  },

  _finishCompute(key, token) {
    try {
      const prepared = this._getPreparedData();
      if (token != null && token !== this._computeToken) return;  // abandoned mid-flight
      if (!prepared) throw new Error("Could not build a cross-table for the selected fields.");
      this._result = prepared;
      this._resultKey = key;
      this._computingKey = null;
      this._errorMessage = null;
      this.resultState = "ready";
    } catch (e) {
      // An inline error must not take the rest of the Stats tab down with it.
      this._computingKey = null;
      this._result = null;
      this._resultKey = null;
      this.resultState = "error";
      this._errorMessage = e && e.message ? e.message : String(e);
    }
    this._renderStatus();
    this._renderComputeControls();
    this._renderPlotArea();
  },

  // Restores the dataset-specific defaults and clears everything this section
  // is currently showing. Touches NOTHING outside the section: viewer filters,
  // colors, camera, slabs, categorical focus, Lasso, Neighborhood and the
  // selected Section are all left exactly as they were. The cross-table cache
  // is deliberately KEPT — it is keyed by configuration, so it stays valid and
  // lets a re-Compute of the default pair reuse an earlier scan.
  reset() {
    const def = this._defaultKeys();
    this.leftKey = def.leftKey;
    this.rightKey = def.rightKey;
    this.populationMode = "visible";
    this.displayMode = "count";
    this.clearHighlight();          // clears both hovered and pinned, incl. the viewer outline
    this._computeToken++;           // abandon any in-flight compute
    this._computingKey = null;
    this._result = null;
    this._resultKey = null;
    this._errorMessage = null;
    this.resultState = "idle";
    // Reset reveals its own outcome (the ready state lives inside the body).
    if (!this.expanded) this._setExpanded(true);
    this._renderControls();
    this._renderBody();
  },

  // Reset is only pointless when there is genuinely nothing to restore: no
  // result, no message, no highlight, nothing in flight, and every control
  // already sitting on its dataset default.
  _canReset() {
    if (this._result || this._errorMessage || this.pinnedItem || this.hoveredItem) return true;
    if (this.resultState !== "idle") return true;
    if (this.populationMode !== "visible" || this.displayMode !== "count") return true;
    const def = this._defaultKeys();
    return this.leftKey !== def.leftKey || this.rightKey !== def.rightKey;
  },

  // ---- highlight membership (on-demand, never a stored per-flow array) -----

  // Computed in ONE controlled O(n) pass from the already-cached encoded
  // typed arrays (VIEWER.fields[...]) — never a separately stored full
  // index array per possible flow (which would be wasteful/unbounded on a
  // large dataset with many categories). `item.leftVals`/`item.rightVals`
  // are ENCODED VALUE arrays (never reconstructed from label text), so an
  // aggregated Other node/flow highlights its exact original membership.
  // Always requires BOTH fields valid, matching what every displayed
  // count/percentage already represents — a left-only or right-only item
  // still excludes cells missing the OTHER field, so the highlighted set
  // never over-counts relative to the plotted node's own total.
  //
  // Descriptors and population mode come from the RESULT being interacted
  // with, not from the live selectors — an item can only be hovered/clicked
  // while its plot is the current one, and reading the result keeps the
  // highlighted set describing the same configuration the plot does.
  _computeHighlightIndices(item) {
    if (!item || !this._result) return null;
    const leftDesc = this._result.leftDesc;
    const rightDesc = this._result.rightDesc;
    if (!leftDesc || !rightDesc) return null;
    const leftArr = VIEWER.fields[leftDesc.field];
    const rightArr = VIEWER.fields[rightDesc.field];
    if (!leftArr || !rightArr) return null;
    const n = VIEWER.meta.n_cells;
    const colors = this._result.populationMode === "visible" ? VIEWER._lastColors : null;
    const leftSet = item.leftVals ? new Set(item.leftVals) : null;
    const rightSet = item.rightVals ? new Set(item.rightVals) : null;
    // Same validity test as _computeCrossTable — the missing sentinel AND the
    // >= levels.length out-of-range guard. Both must match exactly, or a
    // one-sided (node) highlight could include cells the plotted node's own
    // count excluded, making the highlighted set silently disagree with the
    // number in its own tooltip.
    const nL = leftDesc.levels.length, nR = rightDesc.levels.length;
    const out = [];
    for (let i = 0; i < n; i++) {
      if (colors && colors[i * 4 + 3] === 0) continue;
      const lv = leftArr[i], rv = rightArr[i];
      if (lv === leftDesc.missingValue || lv >= nL) continue;
      if (rv === rightDesc.missingValue || rv >= nR) continue;
      if (leftSet && !leftSet.has(lv)) continue;
      if (rightSet && !rightSet.has(rv)) continue;
      out.push(i);
    }
    return out;
  },

  // ---- hover / pin orchestration ---------------------------------------------

  _itemsEqual(a, b) {
    if (!a || !b) return false;
    return a.uid === b.uid;
  },
  _applyHighlightFor(item) {
    if (typeof VIEWER === "undefined") return;
    // setAlluvialHighlight/clearAlluvialHighlight only add/remove an outline
    // ring — they never touch per-cell alpha — so the repaint() they
    // trigger must not be mistaken for a "visibility changed" signal by our
    // own _onColorsChanged handler (see its comment). Suppressed for the
    // duration of this synchronous call only.
    this._suppressVisRevision = true;
    try {
      if (!item) { VIEWER.clearAlluvialHighlight(); return; }
      const idx = this._computeHighlightIndices(item);
      if (idx && idx.length) VIEWER.setAlluvialHighlight(idx);
      else VIEWER.clearAlluvialHighlight();
    } finally {
      this._suppressVisRevision = false;
    }
  },
  _onItemHoverStart(item) {
    this.hoveredItem = item;
    if (this.pinnedItem) return; // pin takes visual/highlight priority
    this._applyHighlightFor(item);
  },
  _onItemHoverEnd() {
    this.hoveredItem = null;
    if (this.pinnedItem) return;
    this._applyHighlightFor(null);
  },
  _onItemActivate(item) {
    if (this.pinnedItem && this._itemsEqual(this.pinnedItem, item)) {
      this.pinnedItem = null;
      this._applyHighlightFor(this.hoveredItem);
    } else {
      this.pinnedItem = item;
      this._applyHighlightFor(item);
    }
    this._renderClearHighlightButton();
    this._renderComputeControls();   // a pin is resettable state — keeps Reset's enabled flag honest
    this._updateHighlightVisuals();
  },
  // Public: dataset switch, section collapse, Reset, and the "Clear highlight"
  // button all funnel through this ONE method.
  clearHighlight() {
    const hadPinned = !!this.pinnedItem;
    this.pinnedItem = null;
    this.hoveredItem = null;
    if (typeof VIEWER !== "undefined" && VIEWER.clearAlluvialHighlight) {
      this._suppressVisRevision = true;
      try { VIEWER.clearAlluvialHighlight(); } finally { this._suppressVisRevision = false; }
    }
    this._renderClearHighlightButton();
    this._renderComputeControls();
    if (hadPinned) this._updateHighlightVisuals();
  },

  // ---- collapse / expand -----------------------------------------------------

  _setExpanded(val) {
    if (val === this.expanded) return;
    this.expanded = val;
    if (!val) {
      // Collapsing must not leave the viewer in an unexplained highlighted
      // state — clear any pinned/hovered Alluvial highlight. Never touches
      // viewer colors, filters, categorical focus, slabs, or paint mode.
      this.clearHighlight();
      if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
      if (this._resizeRaf != null) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = null; }
    }
    this._renderHeader();
    this._renderBody();
  },

  // ---- dock / undock ----------------------------------------------------------
  //
  // ONE panel instance, TWO possible parents. The dock STATE, the reparenting,
  // the chrome classes and the PANEL_INTERACTIONS coupling all belong to the
  // shared DOCKABLE_PANELS controller (frontend/js/dockablePanel.js); this
  // module owns only the element's existence and the Alluvial-specific work
  // the controller calls back into via hooks. There is no second state
  // machine here — `displayLocation` above is a read-only view onto the
  // controller.
  //
  // The controller REPARENTS the existing `#alluvial-panel` node with
  // appendChild and never rebuilds it, so every listener, the ResizeObserver,
  // the cached cross-table, the rendered SVG, keyboard focus and the pinned
  // highlight survive a location change untouched. Both transitions are
  // idempotent: undocking while floating and docking while docked are no-ops.
  //
  // The drag-out-to-undock / drop-to-dock GESTURE deliberately lives in
  // the shared controller (enableDockGestures). This module keeps no
  // reparenting, placement, placeholder or gesture logic of its own — only the
  // configuration that describes Alluvial's grabbable surface and wording.

  // Disposes this module's controller, if any. Only ever touches the
  // controller it owns; the registry entry is removed by the controller itself
  // and only while that slot still belongs to it.
  _disposeDockController() {
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
  },

  // Creates the ONE controller for the ONE panel element. Called from
  // _buildDOM, i.e. exactly once per panel instance. DOCKABLE_PANELS keys on
  // ALLUVIAL_DOCK_KEY, so a re-mount or dataset switch that reaches this again
  // disposes the previous controller first — there can never be two
  // controllers, two placeholders or two sets of location outputs for this
  // panel.
  //
  // The hooks are the ONLY place Alluvial-specific work crosses back over the
  // boundary. Everything generic — reparenting, state, chrome classes,
  // data-no-drag, button visibility, release/placement/z-order via
  // PANEL_INTERACTIONS — lives in the controller and is not duplicated
  // here.
  _createDockController(panel) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: ALLUVIAL_DOCK_KEY,
      panel,
      // A function, so the controller always reads the CURRENT Stats block:
      // the sidebar host is rebuilt per dataset and this module stays its
      // owner. No second copy of the host reference lives in the controller.
      dockHost: () => this._inlineHost,
      // Default floating layer (document.body) is correct here — the same one
      // the .analysis-popup family resolves against.
      undockButton: ".alluvial-undock",
      dockButton: ".alluvial-dock",
      // Behaviour class: PANEL_INTERACTIONS, viewer.js and several CSS
      // selectors key off `.alluvial-floating`, so the controller keeps
      // it in lockstep with the generic `.pv-panel-floating`.
      floatingClasses: ["alluvial-floating"],
      hooks: {
        // The placeholder, its drop highlight and the drag-out gesture are all
        // controller-owned (enableDockGestures below). The only tool-owned
        // DOM output is the drag outline: docking/undocking clears it,
        // EXCEPT during the drag-out gesture itself, which undocks mid-drag and
        // legitimately keeps showing feedback until the pointer is released.
        onSyncDom: () => {
          if (!this._dragActive && this._panel) this._panel.classList.remove("pv-panel-dragging");
        },
        afterLocationChange: () => this._afterLocationChange(),
      },
    });
  },

  // Alluvial's drag-out is deliberately broad: it starts from ANY
  // non-interactive part of the panel, not just the header, because the whole
  // docked section is meant to feel grabbable. That is the ONE thing that
  // differs from a header-only panel, and it is expressed purely as
  // configuration — `dragSurface` is the panel itself.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panel,
      floatingHandle: ".alluvial-header",
      // The plot surface must never start a drag; the generic baseline already
      // covers buttons, inputs, canvases and the resize handles.
      nonDragSelector: ".alluvial-svg",
      placeholder: {
        className: "alluvial-placeholder",
        messageClassName: "alluvial-placeholder-msg",
        buttonClassName: "alluvial-dock-here",
        message: "Categorical Relationships is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Alluvial here",
      },
      // Keeps this module's own _dragActive flag — read by onSyncDom to decide
      // whether a location change may clear the drag outline — authoritative.
      onDragStateChange: (active) => { this._dragActive = !!active; },
    });
  },

  // Thin delegations. `at` — {left, top} in viewport coordinates, supplied by
  // the drag-out gesture so the panel stays under the pointer; omitted for the
  // button, which gets the shared default placement.
  undock(at) { return !!(this._dockCtl && this._dockCtl.undock(at)); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },

  // Re-render for the new width and re-assert the plot. Deliberately routes
  // through _renderPlotArea (draws from the cached this._result) — a location
  // change never recomputes the cross-table.
  _afterLocationChange() {
    this._lastRenderedWidth = null;
    this._lastRenderedBox = null;
    this._renderHeader();
    this._renderBody();
  },

  // ---- placeholder / drop zone / drag-out gesture ----------------------------
  //
  // All of it lives in the shared controller (frontend/js/dockablePanel.js,
  // enableDockGestures): the placeholder and its "Dock here" button, the
  // drop-target highlight, the movement threshold, the drag-out transition,
  // the pointer-capture handover across the reparent and the window-level
  // cancels. This module only supplies the configuration below and keeps its
  // own drag-feedback flag in sync via the onDragStateChange hook.

  // ---- DOM construction -------------------------------------------------------

  // Builds the ONE Alluvial panel instance inside its inline host
  // (`.alluvial-block` in the Stats tab). The panel is a single self-contained
  // element (`#alluvial-panel`) holding the entire feature — header, controls,
  // plot, tooltip, summary — precisely so undocking can REPARENT it rather
  // than rebuild it: moving this one node preserves every listener, the
  // ResizeObserver, focus, and all module state (see undock()/dock()).
  _buildDOM(hostEl) {
    this._inlineHost = hostEl;
    // The .alluvial-plot-wrap a live ResizeObserver may still be watching is
    // about to be destroyed by the rebuild below. Dropping the observer here
    // (rather than only in _setExpanded/resetForDatasetSwitch) is what makes
    // _wireResizeObserver's "already wired, bail out" guard safe: without it,
    // a second mount() for the SAME dataset would leave the observer attached
    // to the detached old wrap and the guard would then refuse to observe the
    // new one — silently killing resize redraw.
    if (this._resizeObserver) { this._resizeObserver.disconnect(); this._resizeObserver = null; }
    if (this._resizeRaf != null) { cancelAnimationFrame(this._resizeRaf); this._resizeRaf = null; }
    this._lastRenderedWidth = null;
    this._lastRenderedBox = null;
    hostEl.innerHTML = "";
    const panel = document.createElement("div");
    // .pv-panel-chrome is the PERMANENT half of the shared panel chrome and
    // stays on the element in both locations; the floating half
    // (.pv-panel-floating) is toggled by the shared dock controller, together
    // with the .alluvial-floating class.
    panel.className = "alluvial-panel pv-panel-chrome";
    panel.id = "alluvial-panel";           // the selector PANEL_REGISTRY points at
    // Header = disclosure control + the actions, as SIBLINGS. Compute and
    // Reset are deliberately NOT nested inside the toggle button (nested
    // buttons are invalid HTML and would make every action click also toggle
    // the section); keeping them siblings means a click on either can never
    // reach the toggle's handler by bubbling in the first place. The explicit
    // stopPropagation() in their handlers is a second, belt-and-braces guard.
    //
    // A real <header> element, and a DIRECT child of the panel, because
    // PANEL_INTERACTIONS picks its drag handle with `:scope > header` — this
    // is what makes the shared manager drag the floating panel by exactly
    // this row and nothing else (not the plot, not the controls).
    //
    // Button classes are the project's existing ones, matching the
    // Colocalization block's own Compute/Reset pair verbatim: `btn btn-primary`
    // for the primary action, `btn-mini` for the quieter secondary ones.
    panel.innerHTML = `
      <header class="alluvial-header">
        <button type="button" class="alluvial-toggle" aria-expanded="false" aria-controls="alluvial-body">
          <span class="alluvial-heading">Categorical Relationship</span>
        </button>
        <span class="alluvial-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="alluvial-header-actions pv-panel-actions">
          <button type="button" class="btn btn-primary alluvial-compute">Compute</button>
          <button type="button" class="btn-mini alluvial-reset">Reset</button>
          <button type="button" class="btn-mini alluvial-undock" aria-label="Open as floating panel" title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini alluvial-dock" aria-label="Dock Alluvial panel in Stats" title="Dock Alluvial panel in Stats">⇤</button>
        </div>
      </header>
      <div class="alluvial-body pv-panel-body" id="alluvial-body" hidden>
        <div class="alluvial-controls"></div>
        <div class="alluvial-plot-wrap">
          <h5 class="alluvial-plot-title">Alluvial Plot</h5>
          <div class="alluvial-status muted"></div>
          <svg class="alluvial-svg" role="img" focusable="false"></svg>
          <div class="alluvial-tooltip dotplot-tooltip" style="display:none"></div>
        </div>
      </div>`;
    hostEl.appendChild(panel);
    this._panel = panel;

    const panelEl = panel;
    panelEl.querySelector(".alluvial-toggle").addEventListener("click", () => this._setExpanded(!this.expanded));
    const computeBtn = panelEl.querySelector(".alluvial-compute");
    const resetBtn = panelEl.querySelector(".alluvial-reset");
    computeBtn.addEventListener("click", (e) => { e.stopPropagation(); this.compute(); });
    resetBtn.addEventListener("click", (e) => { e.stopPropagation(); this.reset(); });
    // Window controls. Each stops propagation so it can never reach the
    // header's own drag/undock gesture handler underneath it.
    panelEl.querySelector(".alluvial-undock").addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    // Dock is the SINGLE control for returning the floating panel to Stats.
    // It moves the panel and nothing else — every piece of its state survives.
    panelEl.querySelector(".alluvial-dock").addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
    panelEl.querySelectorAll(".alluvial-undock, .alluvial-dock")
      .forEach(b => b.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); }));
    // Enter/Space already activate a <button> natively (which is what runs
    // compute()/reset() above). Stopping the keydown here keeps that same
    // press from ALSO reaching app.js's window-level shortcut handler, which
    // acts on any keydown whose target is not an INPUT/TEXTAREA. Only
    // propagation is stopped — never the default action — so native button
    // activation is untouched.
    const stopActivationKeys = (e) => { if (e.key === "Enter" || e.key === " ") e.stopPropagation(); };
    computeBtn.addEventListener("keydown", stopActivationKeys);
    resetBtn.addEventListener("keydown", stopActivationKeys);
    panelEl.querySelector(".alluvial-toggle").addEventListener("keydown", stopActivationKeys);
    // Delegated hover/click/keyboard handling for every node/flow — ONE
    // listener pair per event type, never one per element (up to ~10+10+
    // ~100 elements worst case) — looks the target up in _itemsByUid
    // (rebuilt every plot render) via its stable data-item-uid attribute.
    const svg = panelEl.querySelector(".alluvial-svg");
    svg.addEventListener("mousemove", (e) => this._onSvgPointerMove(e));
    svg.addEventListener("mouseleave", () => this._onSvgPointerLeave());
    svg.addEventListener("click", (e) => this._onSvgClick(e));
    svg.addEventListener("keydown", (e) => this._onSvgKeydown(e));
    svg.addEventListener("focusin", (e) => this._onSvgFocusIn(e));
    svg.addEventListener("focusout", () => this._onSvgFocusOut());
    // Escape clears a PINNED Alluvial highlight while focus is anywhere in
    // this section. Bound to the section element (not window), so it runs
    // during bubbling BEFORE app.js's window-level Escape chain, and calls
    // stopPropagation() only when it actually consumes the key.
    //
    // This is not merely a convenience: app.js's chain guards only against
    // INPUT/TEXTAREA targets, so an SVG <rect> that has keyboard focus would
    // fall all the way through to `switchView("home")` — Escape after a
    // keyboard pin would eject the user from the viewer entirely. Consuming
    // it here prevents that.
    //
    // Existing Escape priorities are preserved by only ever consuming the
    // key when we have something of our own to clear: with no pin, Escape
    // falls through untouched, so the staged behavior matches POLYGON's own
    // shape-menu convention (first Escape closes the inner thing, a second
    // one reaches the Lasso session / view-close chain as usual).
    // Escape priority INSIDE this panel, highest first:
    //   1. a pinned Alluvial highlight;
    //   2. otherwise, if the panel is floating, dock it back to Stats.
    // Anything else falls through untouched to app.js's window-level chain,
    // so no higher-priority existing handler is affected.
    panelEl.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      if (this.pinnedItem) {
        e.preventDefault(); e.stopPropagation();
        this.clearHighlight();
        return;
      }
      if (this.displayLocation === "floating") {
        e.preventDefault(); e.stopPropagation();
        this.dock();
      }
    });
    // Exactly one controller per panel instance. create() disposes any
    // previous controller registered under the same key and performs the
    // initial DOM sync (classes, [data-no-drag], button visibility), so this
    // module never asserts the location outputs itself.
    this._dockCtl = this._createDockController(panelEl);
    this._enableDockGestures(this._dockCtl);
  },

  _renderHeader() {
    if (!this._panel) return;
    const btn = this._panel.querySelector(".alluvial-toggle");
    const body = this._panel.querySelector(".alluvial-body");
    if (!btn || !body) return;
    btn.setAttribute("aria-expanded", String(this.expanded));
    btn.classList.toggle("collapsed", !this.expanded);
    body.hidden = !this.expanded;
    this._renderComputeControls();
  },

  // Compute/Reset enabled state and Compute's label are derived from
  // resultState — never from a CSS class, and never set ad hoc at call sites.
  _renderComputeControls() {
    if (!this._panel) return;
    const computeBtn = this._panel.querySelector(".alluvial-compute");
    const resetBtn = this._panel.querySelector(".alluvial-reset");
    if (!computeBtn || !resetBtn) return;
    const computing = this.resultState === "computing";
    const enoughFields = this._availableDescriptors.length >= 2 && !!this._currentKey();
    computeBtn.disabled = computing || !enoughFields;
    computeBtn.textContent = computing ? "Computing…" : "Compute";
    computeBtn.setAttribute("aria-busy", String(computing));
    computeBtn.title = enoughFields
      ? "Calculate the cross-table for the selected fields and draw the plot"
      : "At least two categorical annotations are required";
    resetBtn.disabled = !this._canReset();
  },

  // ---- controls (field selectors, population, display) ----------------------

  _renderControls() {
    if (!this._panel) return;
    const host = this._panel.querySelector(".alluvial-controls");
    if (!host) return;
    // The whole section is omitted upstream (mount()) whenever there are fewer
    // than two usable categorical fields, so the panel — and therefore this
    // control host — only ever exists in the eligible case. This guard is a
    // defensive no-op (render nothing rather than a stale/empty control row).
    if (this._availableDescriptors.length < 2) { host.innerHTML = ""; return; }
    host.innerHTML = `
      <div class="alluvial-row">
        <label class="alluvial-lbl">Left field
          <select class="input alluvial-left-select pv-flat-select" aria-label="Left field"></select>
        </label>
        <label class="alluvial-lbl">Right field
          <select class="input alluvial-right-select pv-flat-select" aria-label="Right field"></select>
        </label>
      </div>
      <div class="alluvial-row">
        <span class="alluvial-lbl-static">Population</span>
        <div class="alluvial-btn-group" role="group" aria-label="Cell population">
          <button type="button" class="btn-mini alluvial-pop-btn" data-pop="visible" aria-pressed="false">Current visible cells</button>
          <button type="button" class="btn-mini alluvial-pop-btn" data-pop="all" aria-pressed="false">All cells</button>
        </div>
      </div>
      <div class="alluvial-row">
        <span class="alluvial-lbl-static">Display</span>
        <div class="alluvial-btn-group" role="group" aria-label="Display mode">
          <button type="button" class="btn-mini alluvial-display-btn" data-display="count" aria-pressed="false">Counts</button>
          <button type="button" class="btn-mini alluvial-display-btn" data-display="pct" aria-pressed="false">Percentages</button>
        </div>
        <button type="button" class="btn-mini alluvial-clear-highlight" style="display:none">Clear highlight</button>
      </div>`;

    const leftSel = host.querySelector(".alluvial-left-select");
    const rightSel = host.querySelector(".alluvial-right-select");
    // Each selector OMITS the other side's current selection — structurally
    // guarantees the two fields can never be made identical via the UI.
    leftSel.innerHTML = this._availableDescriptors
      .filter(d => d.key !== this.rightKey)
      .map(d => `<option value="${d.key}"${d.key === this.leftKey ? " selected" : ""}>${escapeHtml(d.fieldLabel)}</option>`).join("");
    rightSel.innerHTML = this._availableDescriptors
      .filter(d => d.key !== this.leftKey)
      .map(d => `<option value="${d.key}"${d.key === this.rightKey ? " selected" : ""}>${escapeHtml(d.fieldLabel)}</option>`).join("");
    leftSel.addEventListener("change", () => this._setLeftField(leftSel.value));
    rightSel.addEventListener("change", () => this._setRightField(rightSel.value));

    const popBtns = host.querySelectorAll(".alluvial-pop-btn");
    popBtns.forEach(btn => {
      const active = btn.dataset.pop === this.populationMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.addEventListener("click", () => this._setPopulationMode(btn.dataset.pop));
    });
    const dispBtns = host.querySelectorAll(".alluvial-display-btn");
    dispBtns.forEach(btn => {
      const active = btn.dataset.display === this.displayMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", String(active));
      btn.addEventListener("click", () => this._setDisplayMode(btn.dataset.display));
    });
    host.querySelector(".alluvial-clear-highlight").addEventListener("click", () => this.clearHighlight());
    this._renderClearHighlightButton();
  },

  _renderClearHighlightButton() {
    const btn = this._panel && this._panel.querySelector(".alluvial-clear-highlight");
    if (!btn) return;
    btn.style.display = this.pinnedItem ? "" : "none";
  },

  // Population mode NEVER mutates VIEWER filters/slabs/focus/paint — it
  // only changes which cells THIS plot's own cross-table counts. It DOES
  // change the population, so it goes through _onConfigChanged and marks any
  // existing result stale.
  _setPopulationMode(mode) {
    if (mode === this.populationMode) return;
    this.populationMode = mode;
    this._onConfigChanged();
  },
  // Counts vs Percentages is a pure re-label of the SAME cross-table — both
  // numbers come from the already-computed result — so it re-renders straight
  // away and deliberately does NOT mark the result stale or require Compute.
  _setDisplayMode(mode) {
    if (mode === this.displayMode) return;
    this.displayMode = mode;
    this._renderControls();
    this._renderPlotArea();
  },

  // ---- body (status/empty state + plot) --------------------------------------

  _renderBody() {
    if (!this._panel || !this.expanded) return;
    if (this._availableDescriptors.length < 2) {
      const status = this._panel.querySelector(".alluvial-status");
      const svg = this._panel.querySelector(".alluvial-svg");
      if (status) status.textContent = "";
      if (svg) svg.innerHTML = "";
      this._renderComputeControls();
      return;
    }
    this._wireResizeObserver();
    this._renderStatus();
    this._renderComputeControls();
    this._renderPlotArea();
  },

  // The one place the result lifecycle becomes visible text. Every branch is
  // driven by resultState; the CSS class it toggles is an OUTPUT of that
  // state, never an input.
  _renderStatus() {
    if (!this._panel) return;
    const el = this._panel.querySelector(".alluvial-status");
    const wrap = this._panel.querySelector(".alluvial-plot-wrap");
    if (!el) return;
    if (this._availableDescriptors.length < 2) { el.textContent = ""; return; }
    switch (this.resultState) {
      case "computing":
        el.innerHTML = `<span class="alluvial-status-text">Computing…</span>`;
        break;
      case "stale":
        el.innerHTML = `<span class="alluvial-status-text">Settings changed — click Compute to update.</span>`;
        break;
      case "error":
        el.innerHTML = `<span class="err">${escapeHtml(this._errorMessage || "Calculation failed.")}</span>`;
        break;
      case "ready": {
        // The counts are of the cells the browser holds: on an atlas below
        // Full Detail a sample, said with how many were counted.
        const sample = typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
        el.textContent = sample && this._result ? `${fmtNum(this._result.total)} cells counted · ${sample}` : "";
        break;
      }
      default: // idle
        el.textContent = "Ready to compare the selected categorical fields.";
    }
    // A stale plot is dimmed AND made non-interactive (see _resolveTarget) so
    // it reads as "outdated context", never as a current answer to the
    // settings now shown in the controls above it.
    const isStale = this.resultState === "stale";
    if (wrap) wrap.classList.toggle("alluvial-stale", isStale);
  },

  // The space actually available to the chart, measured from the DOM rather
  // than derived from the panel's outer size — the header, controls and
  // status line take their share first, and their
  // heights change with content (a wrapped label, a stale-result message).
  //
  // Width always comes from the plot wrapper's own content box. Height is only
  // constrained while FLOATING: docked, the chart keeps its compact,
  // node-count-driven height so the Stats sidebar layout is unchanged.
  _measureChartBox() {
    const panel = this._panel;
    const wrap = panel && panel.querySelector(".alluvial-plot-wrap");
    if (!wrap) return { width: 0, height: 0 };
    const width = wrap.clientWidth;
    if (this.displayLocation !== "floating") return { width, height: 0 };
    // Height is only meaningful once the panel has an EXPLICIT height — i.e.
    // the user has resized it (the shared manager pins --pv-h and adds
    // .pv-panel-explicit-size). Without one the panel is auto-height, so
    // body.clientHeight is dictated by the very SVG we are about to size from
    // it: each redraw would measure its own previous output and grow the
    // chart a few pixels, a slow ResizeObserver feedback loop that eventually
    // pushes the panel past the viewport. Falling back to height 0 here means
    // an un-resized floating panel keeps the compact, content-sized layout —
    // and the moment it IS resized, the flex height becomes independent of
    // the chart and the measurement is sound.
    if (!panel.classList.contains("pv-panel-explicit-size")) return { width, height: 0 };
    const body = panel.querySelector(".alluvial-body");
    if (!body) return { width, height: 0 };
    // Everything inside the scrolling body that is NOT the chart.
    const bodyStyle = getComputedStyle(body);
    const gap = parseFloat(bodyStyle.rowGap || bodyStyle.gap) || 0;
    let taken = 0, siblings = 0;
    for (const child of body.children) {
      siblings++;
      if (child === wrap) continue;
      taken += child.getBoundingClientRect().height;
    }
    // ...plus the chart wrapper's own non-SVG children (status line, tooltip
    // is absolutely positioned so contributes nothing).
    for (const child of wrap.children) {
      if (child.tagName && child.tagName.toLowerCase() === "svg") continue;
      if (getComputedStyle(child).position === "absolute") continue;
      taken += child.getBoundingClientRect().height;
    }
    const gaps = gap * Math.max(0, siblings - 1);
    const height = body.clientHeight - taken - gaps - ALLUVIAL_CHART_BOTTOM_PAD;
    return { width, height: Math.max(0, height) };
  },

  _wireResizeObserver() {
    const wrap = this._panel && this._panel.querySelector(".alluvial-plot-wrap");
    const body = this._panel && this._panel.querySelector(".alluvial-body");
    if (!wrap || this._resizeObserver) return;
    if (typeof ResizeObserver === "undefined") return;
    this._resizeObserver = new ResizeObserver(() => this._scheduleResizeRedraw());
    this._resizeObserver.observe(wrap);
    // The body is what actually changes size when the floating panel is
    // resized; the wrapper alone only reports width changes, because its own
    // height is dictated by the SVG we are about to draw into it.
    if (body) this._resizeObserver.observe(body);
  },

  // At most ONE redraw per animation frame, with any already-scheduled frame
  // replacing the previous intent rather than queueing a second one. The
  // redraw itself is geometry-only: it reads this._result and never touches
  // _getCrossTable(), so resizing can never rescan cells, re-run Compute, or
  // change whether the result is current or stale.
  _scheduleResizeRedraw() {
    if (this._resizeRaf != null) return;          // one frame already pending
    this._resizeRaf = requestAnimationFrame(() => {
      this._resizeRaf = null;
      if (!this._panel || !this.expanded) return;
      const box = this._measureChartBox();
      if (box.width <= 0) return;
      // Bail when nothing meaningful changed. This is also the guard that
      // stops a ResizeObserver feedback loop: our own redraw resizes the SVG,
      // which resizes the wrapper, which re-fires the observer — the second
      // pass measures the same box and stops here.
      const last = this._lastRenderedBox;
      if (last && Math.abs(last.width - box.width) < 1 && Math.abs(last.height - box.height) < 1) return;
      this._renderPlotArea();
    });
  },

  // ---- SVG rendering ----------------------------------------------------------

  // Draws whatever this._result already holds. It NEVER computes: there is no
  // path from rendering (including resize and display-mode toggling) back into
  // _getCrossTable(), so no redraw can trigger a population scan.
  _renderPlotArea() {
    if (!this._panel || !this.expanded) return;
    const statusEl = this._panel.querySelector(".alluvial-status");
    const svg = this._panel.querySelector(".alluvial-svg");
    if (!svg) return;
    const prepared = this._result;
    if (!prepared) {
      // idle / computing / error — the status line carries the message.
      svg.innerHTML = ""; svg.removeAttribute("viewBox");
      this._itemsByUid = new Map();
      return;
    }
    if (prepared.total === 0) {
      svg.innerHTML = ""; svg.removeAttribute("viewBox");
      if (statusEl) statusEl.textContent = `No cells have valid ${prepared.leftDesc.fieldLabel} and ${prepared.rightDesc.fieldLabel} annotations in the current population.`;
      this._itemsByUid = new Map();
      return;
    }
    const t0 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    this._drawSvg(svg, prepared);
    const t1 = (typeof performance !== "undefined" && performance.now) ? performance.now() : Date.now();
    this._lastRenderMs = t1 - t0;
    // "+" (EXPORT_ADD.plot): the cross-table as numbers, the diagram as a
    // vector picture, the two fields and the population as what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      EXPORT_ADD.plot(this._panel, {
        id: "stats.alluvial", tab: "stats", label: "this alluvial",
        key: () => this._result ? `alluvial:${this.leftKey}:${this.rightKey}:${this.populationMode}:${this._result.total}` : null,
        title: () => `Alluvial · ${this._result.leftDesc.fieldLabel} × ${this._result.rightDesc.fieldLabel}`,
        data: () => {
          const r = this._result, ct = this._computeCrossTable(r.leftDesc, r.rightDesc, this.populationMode);
          const L = r.leftDesc.levels, R = r.rightDesc.levels, rows = [];
          for (let i = 0; i < L.length; i++) for (let j = 0; j < R.length; j++) { const v = ct.table[i * R.length + j]; if (v) rows.push([L[i], R[j], v]); }
          return { tables: [{ name: "crosstab", columns: [r.leftDesc.fieldLabel, r.rightDesc.fieldLabel, "cells"], rows }] };
        },
        picture: () => this._panel.querySelector(".alluvial-svg"),
        params: () => ({ left: this._result.leftDesc.fieldLabel, right: this._result.rightDesc.fieldLabel, population: this.populationMode, cells: this._result.total }),
        state: () => ({ left: this.leftKey, right: this.rightKey, population: this.populationMode }),
        restore: (st) => {
          const ls = this._panel.querySelector(".alluvial-left-select"), rs = this._panel.querySelector(".alluvial-right-select");
          if (ls && st.left && ls.value !== st.left) { ls.value = st.left; ls.dispatchEvent(new Event("change", { bubbles: true })); }
          if (rs && st.right && rs.value !== st.right) { rs.value = st.right; rs.dispatchEvent(new Event("change", { bubbles: true })); }
          const pop = st.population && this._panel.querySelector(`.alluvial-pop-btn[data-pop="${st.population}"]`);
          if (pop && pop.getAttribute("aria-pressed") !== "true") pop.click();
          if (this._panel.scrollIntoView) this._panel.scrollIntoView({ block: "start" });
        },
      });
    }
  },

  // Deterministic layout: proportional node heights with a minimum floor,
  // "forced" (floored) nodes get exactly the minimum, "free" nodes share the
  // remaining budget proportional to their own counts — iterates until no
  // further node needs flooring (bounded by n+2 iterations). `targetH` is
  // the raw node-height budget EXCLUDING gaps; the returned totalH always
  // equals targetH + gap*(n-1) exactly, so passing the SAME derived budget
  // to both sides (see _drawSvg) makes both columns span identical height.
  // `gap` is the inter-node vertical padding (scaled by the caller's visual
  // scale; defaults to the base constant). It affects ONLY the spacing between
  // nodes, never the proportional node-height distribution below — so ribbon
  // thickness ratios stay exactly count-faithful at any panel size.
  _layoutNodes(rows, total, targetH, gap = ALLUVIAL_NODE_GAP) {
    const n = rows.length;
    if (!n) return { rows: [], totalH: 0 };
    const counts = rows.map(r => r.count);
    const forced = new Array(n).fill(false);
    let heights = counts.map(c => (total > 0 ? (c / total) * targetH : 0));
    for (let iter = 0; iter <= n + 1; iter++) {
      let changed = false;
      for (let i = 0; i < n; i++) if (!forced[i] && heights[i] < ALLUVIAL_NODE_MIN_H) { forced[i] = true; changed = true; }
      let forcedSum = 0, freeCountSum = 0;
      for (let i = 0; i < n; i++) { if (forced[i]) forcedSum += ALLUVIAL_NODE_MIN_H; else freeCountSum += counts[i]; }
      const remaining = Math.max(0, targetH - forcedSum);
      for (let i = 0; i < n; i++) {
        heights[i] = forced[i] ? ALLUVIAL_NODE_MIN_H : (freeCountSum > 0 ? (counts[i] / freeCountSum) * remaining : ALLUVIAL_NODE_MIN_H);
      }
      if (!changed) break;
    }
    let y = 0;
    const out = rows.map((r, i) => {
      const h = heights[i];
      const y0 = y, y1 = y + h;
      y = y1 + gap;
      return Object.assign({}, r, { y0, y1, h });
    });
    const totalH = out.length ? out[out.length - 1].y1 : 0;
    return { rows: out, totalH };
  },

  // One getComputedTextLength() call per page session (cached): the label
  // face is monospace and never changes size, so a single probe describes
  // every label on every redraw. Falls back to the static estimate if the
  // measurement is unavailable (probe not laid out yet / zero-size SVG).
  _measureCharW(svg) {
    if (this._charW) return this._charW;
    const probe = document.createElementNS("http://www.w3.org/2000/svg", "text");
    probe.setAttribute("x", "-9999"); probe.setAttribute("y", "-9999");
    probe.setAttribute("font-size", "10.5");
    probe.setAttribute("font-family", "var(--font-mono, monospace)");
    probe.textContent = "0123456789";
    svg.appendChild(probe);
    let w = 0;
    try { w = probe.getComputedTextLength() / 10; } catch (e) { w = 0; }
    probe.remove();
    if (w > 0) this._charW = w;
    return this._charW || ALLUVIAL_LABEL_CHAR_W;
  },

  _fmtValue(count, total) {
    if (this.displayMode === "pct") {
      return total > 0 ? `${(count / total * 100).toFixed(1)}%` : "0.0%";
    }
    return fmtNum(count);
  },
  // Compact form used ONLY for the value baked into an in-plot node label,
  // where every character it spends is a character the category name loses
  // (the Stats sidebar is narrow, and "123,456" costs 7 of ~16 available).
  // Tooltips and aria-labels always keep the exact fmtNum() value, so no
  // precision is hidden from the reader — this affects the glanceable label
  // only.
  _fmtValueCompact(count, total) {
    if (this.displayMode === "pct") return this._fmtValue(count, total);
    if (count < 1000) return String(count);
    if (count < 1e6) return `${(count / 1e3).toFixed(count < 1e4 ? 1 : 0)}k`;
    return `${(count / 1e6).toFixed(1)}M`;
  },
  _truncateLabel(label, maxChars) {
    if (label.length <= maxChars) return label;
    return label.slice(0, Math.max(1, maxChars - 1)) + "…";
  },

  _drawSvg(svg, prepared) {
    const box = this._measureChartBox();
    const width = Math.max(ALLUVIAL_MIN_CHART_W, box.width || 280);
    this._lastRenderedWidth = width;
    this._lastRenderedBox = { width, height: box.height };
    const { leftRows, rightRows, displayTable, total } = prepared;
    const nL = leftRows.length, nR = rightRows.length;

    // ---- Responsive visual scale ----
    // A single bounded multiplier for the STYLISTIC weights only (node width,
    // fonts, gaps, margins, label offsets). It is derived from the measured
    // chart box, NOT from the data or node count, and is exactly 1 unless the
    // floating panel has an explicit user-set height (box.height > 0) — so the
    // docked and un-resized layouts are drawn unscaled. The value->
    // height flow mapping and the proportional node-height distribution below
    // are deliberately NOT multiplied by it, so ribbon thickness ratios stay
    // count-faithful at every size (a 2x-larger flow stays exactly 2x).
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    // Two scales, so that DATA FIDELITY is exact:
    //   visualScale (geometric mean of both dims) drives only the horizontal/
    //     cosmetic weights — node WIDTH, font, label offset, gutter — none of
    //     which affect the vertical proportions that encode counts.
    //   vScale (VERTICAL only) drives the vertical-space consumers — node gap,
    //     margins, the min-column-height baseline. Keeping these independent of
    //     width means that at a FIXED panel height the entire vertical layout
    //     (node heights, flow thicknesses, their ratios) is identical for any
    //     width — so widening the panel can never perturb a single ribbon-
    //     thickness ratio. Both are exactly 1 unless the floating panel has an
    //     explicit height (box.height > 0), so docked/un-resized is unscaled.
    let visualScale = 1, vScale = 1;
    if (box.height > 0) {
      const wS = width / ALLUVIAL_REF_W;
      const hS = box.height / ALLUVIAL_REF_H;
      visualScale = clamp(Math.sqrt(wS * hS), ALLUVIAL_SCALE_MIN, ALLUVIAL_SCALE_MAX);
      vScale = clamp(hS, ALLUVIAL_SCALE_MIN, ALLUVIAL_SCALE_MAX);
    }
    const nodeW     = clamp(ALLUVIAL_NODE_W * visualScale, ALLUVIAL_NODE_W, 26);
    const fontSize  = clamp(ALLUVIAL_BASE_FONT * visualScale, ALLUVIAL_BASE_FONT, 17);
    const nodeGap   = clamp(ALLUVIAL_NODE_GAP * vScale, ALLUVIAL_NODE_GAP, 15);
    const labelOff  = clamp(4 * visualScale, 4, 12);
    const gutter    = clamp(ALLUVIAL_LABEL_GUTTER * visualScale, ALLUVIAL_LABEL_GUTTER, 14);
    const margin    = clamp(6 * vScale, 6, 16);
    const columnHeadingH = clamp(22 * vScale, 22, 36);
    const columnHeadingFont = clamp(10 * visualScale, 10, 15);

    const marginTop = columnHeadingH + margin, marginBottom = margin;
    // Baseline column height: every node at its readable minimum. This is what
    // the DOCKED panel always uses, so the inline layout stays compact.
    const minSideH = Math.max(1, Math.max(nL, nR) * (ALLUVIAL_NODE_MIN_H + nodeGap));
    // Floating: grow the columns into whatever vertical room the panel gives
    // us (box.height is the measured chart area, not the panel's outer size),
    // never below the readable baseline. Recomputing the LAYOUT like this —
    // rather than scaling a rendered SVG — is what keeps ribbon thickness
    // ratios exact, the two columns aligned, and every glyph sharp at any
    // device-pixel ratio.
    const roomForColumns = box.height > 0 ? (box.height - marginTop - marginBottom) : 0;
    const targetSideH = Math.max(minSideH, roomForColumns);
    const targetHLeft = Math.max(1, targetSideH - nodeGap * Math.max(0, nL - 1));
    const targetHRight = Math.max(1, targetSideH - nodeGap * Math.max(0, nR - 1));
    const leftLayout = this._layoutNodes(leftRows, total, targetHLeft, nodeGap);
    const rightLayout = this._layoutNodes(rightRows, total, targetHRight, nodeGap);
    const plotH = Math.max(leftLayout.totalH, rightLayout.totalH, ALLUVIAL_MIN_PLOT_H);
    const height = plotH + marginTop + marginBottom;

    // Character advance of the label face, MEASURED once (monospace, so one
    // probe describes every glyph) and scaled by the current responsive font
    // ratio — otherwise a larger font would clip its own labels. Measured
    // rather than assumed because the exact advance depends on which entry of
    // the --font-mono stack actually resolved on this machine.
    const charW = this._measureCharW(svg) * (fontSize / ALLUVIAL_BASE_FONT);

    // ---- Responsive three-region horizontal layout ----
    // [left label gutter] [flow area] [right label gutter]. Each gutter is
    // sized to the LONGEST label it must show (label chars + the compact value
    // + " ()" wrapper, in px), then clamped: never below MIN_GUTTER, never
    // above MAX_GUTTER_PX nor the per-gutter fraction cap (0.38·width at the
    // narrow/docked end). The node columns then BRACKET the flow area, so
    // widening the panel moves the columns apart and stretches the ribbons
    // across the new span instead of leaving a fixed central band. Purely
    // horizontal: node heights, ribbon thicknesses and every y-coordinate are
    // unchanged, so the data mapping is untouched.
    const labelPxFor = (rows) => {
      let px = 0;
      for (const r of rows) {
        const valueStr = this._fmtValueCompact(r.count, total);
        px = Math.max(px, (r.label.length + valueStr.length + 3) * charW);
      }
      return px;
    };
    // Per-gutter cap as a fraction of width: generous on narrow panels (labels
    // need the room and there's little to spare — this keeps the docked look)
    // easing to tight on wide panels, so extra width flows into the DIAGRAM
    // rather than the gutters. Eases SIDE_ZONE_FRAC -> GUTTER_FRAC_WIDE between
    // the docked width and ~1000px; with the absolute px cap this holds the flow
    // area at roughly 55-75% of a wide panel while never starving a narrow one.
    const wideT = clamp((width - 340) / (1000 - 340), 0, 1);
    const gutterFrac = ALLUVIAL_SIDE_ZONE_FRAC - wideT * (ALLUVIAL_SIDE_ZONE_FRAC - ALLUVIAL_GUTTER_FRAC_WIDE);
    const gutterCap = Math.min(ALLUVIAL_MAX_GUTTER_PX, width * gutterFrac);
    const gutterFor = (labelPx) => clamp(labelPx + labelOff + gutter, ALLUVIAL_MIN_GUTTER, gutterCap);
    let leftGutter = gutterFor(labelPxFor(leftRows));
    let rightGutter = gutterFor(labelPxFor(rightRows));
    let flowLeft = leftGutter;
    let flowRight = width - rightGutter;
    // Guarantee a usable flow area: if the two gutters leave less than
    // MIN_FLOW_W between them, shave them back proportionally (labels then
    // truncate — their full text stays in the tooltip/<title>).
    if (flowRight - flowLeft < ALLUVIAL_MIN_FLOW_W) {
      const deficit = ALLUVIAL_MIN_FLOW_W - (flowRight - flowLeft);
      const sum = leftGutter + rightGutter || 1;
      leftGutter = Math.max(ALLUVIAL_MIN_GUTTER * 0.5, leftGutter - deficit * (leftGutter / sum));
      rightGutter = Math.max(ALLUVIAL_MIN_GUTTER * 0.5, rightGutter - deficit * (rightGutter / sum));
      flowLeft = leftGutter;
      flowRight = width - rightGutter;
    }
    // Node columns bracket the flow area; flows span between their inner edges.
    const leftNodeX = flowLeft;
    const rightNodeX = flowRight - nodeW;
    const flowStartX = flowLeft + nodeW;
    const flowEndX = flowRight - nodeW;
    // Symmetric S-curve: both control points at the horizontal midpoint of the
    // responsive span, so the links stretch across the full flow area. Wider
    // spans give proportionally larger control offsets, so the curves never
    // flatten into near-straight segments.
    const midX = (flowStartX + flowEndX) / 2;
    // Label char budget from each gutter's own usable width (outside the node).
    const labelBudget = (gutterW) => Math.max(4, Math.floor(
      (gutterW - labelOff - gutter) / charW));
    const leftLabelMaxChars = labelBudget(leftGutter);
    const rightLabelMaxChars = labelBudget(rightGutter);

    // Theme overrides are declared on body.theme-light (see style.css), not
    // :root — reading document.documentElement here would always return the
    // dark-theme defaults regardless of the active theme (embedinset.js's
    // canvas reads follow the same document.body convention correctly).
    const style = getComputedStyle(document.body);
    const textMuted = style.getPropertyValue("--text-muted").trim() || "#888";
    const textPrimary = style.getPropertyValue("--text-primary").trim() || "#eee";
    const accent = style.getPropertyValue("--accent").trim() || "#3d5afe";
    const monoFont = "var(--font-mono, monospace)";

    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", height);
    svg.setAttribute("aria-label",
      `Alluvial plot: ${prepared.leftDesc.fieldLabel} versus ${prepared.rightDesc.fieldLabel}, ${fmtNum(total)} cells`);
    // Which node/flow (if any) currently holds keyboard focus. The
    // svg.innerHTML reset below destroys it, and the browser then drops
    // focus to <body> — which silently breaks keyboard use of this section:
    // further Enter/Space/Escape presses no longer reach it at all (Escape
    // in particular would then fall through to app.js's window-level chain
    // and close the whole viewer). A redraw is NOT a user-initiated focus
    // change, so focus is restored onto the same uid afterwards. This is
    // not hypothetical: any viewer visibility change repaints, which
    // schedules exactly this redraw, so it fires during ordinary use while
    // a node is focused.
    const focusedUid = (document.activeElement && svg.contains(document.activeElement))
      ? document.activeElement.getAttribute("data-item-uid") : null;
    svg.innerHTML = "";
    this._itemsByUid = new Map();

    const NS = "http://www.w3.org/2000/svg";
    const make = (tag, attrs) => {
      const el = document.createElementNS(NS, tag);
      for (const k in attrs) el.setAttribute(k, attrs[k]);
      return el;
    };

    // Dynamic column headings identify the exact two categorical fields that
    // produced the current plot. They sit directly above the corresponding
    // node columns and share the same human-readable labels as the controls;
    // underlying field keys remain untouched.
    const displayFieldLabel = (desc) => {
      const raw = desc.buttonLabel || desc.fieldLabel || "";
      return typeof humanizeObsLabel === "function" ? humanizeObsLabel(raw) : String(raw);
    };
    const headingMaxChars = Math.max(8, Math.floor((width * 0.34) / charW));
    const headingsGroup = make("g", { class: "alluvial-column-headings" });
    const addColumnHeading = (label, x) => {
      const text = make("text", {
        x, y: columnHeadingH / 2, "text-anchor": "middle", "dominant-baseline": "middle",
        fill: textPrimary, "font-size": columnHeadingFont, "font-family": monoFont,
        "font-weight": "600", "letter-spacing": "0.06em", class: "alluvial-column-heading",
      });
      text.textContent = this._truncateLabel(label.toUpperCase(), headingMaxChars);
      const title = document.createElementNS(NS, "title");
      title.textContent = label;
      text.appendChild(title);
      headingsGroup.appendChild(text);
    };
    addColumnHeading(displayFieldLabel(prepared.leftDesc), leftNodeX + nodeW / 2);
    addColumnHeading(displayFieldLabel(prepared.rightDesc), rightNodeX + nodeW / 2);
    svg.appendChild(headingsGroup);

    // Flow/node emphasis is NOT decided here — every element is created with
    // the neutral (nothing-active) opacity and the single _updateHighlightVisuals()
    // call at the end of this method applies the real active/related/dimmed
    // state. One code path for both "redraw from scratch" and "hover changed,
    // reuse the DOM", so the two can never drift apart.

    // ---- Flows (drawn FIRST — behind nodes and labels) ----
    const flowsGroup = make("g", { class: "alluvial-flows" });
    const flowItems = [];
    const leftCursor = leftLayout.rows.map(r => r.y0);
    const rightCursor = rightLayout.rows.map(r => r.y0);
    for (let li = 0; li < leftLayout.rows.length; li++) {
      const lr = leftLayout.rows[li];
      for (let ri = 0; ri < rightLayout.rows.length; ri++) {
        const rr = rightLayout.rows[ri];
        const v = displayTable[li][ri];
        if (v <= 0) continue;
        const hLeft = lr.count > 0 ? (v / lr.count) * lr.h : 0;
        const hRight = rr.count > 0 ? (v / rr.count) * rr.h : 0;
        const y0L = leftCursor[li] + marginTop, y1L = y0L + hLeft; leftCursor[li] += hLeft;
        const y0R = rightCursor[ri] + marginTop, y1R = y0R + hRight; rightCursor[ri] += hRight;
        const uid = `flow:${lr.encodedValues.join(",")}|${rr.encodedValues.join(",")}`;
        const item = {
          uid, kind: "flow", leftVals: lr.encodedValues, rightVals: rr.encodedValues,
          leftRow: lr, rightRow: rr, value: v,
          li, ri, relatedUids: new Set(),
        };
        this._itemsByUid.set(uid, item);
        flowItems.push(item);
        const d = `M${flowStartX},${y0L} C${midX},${y0L} ${midX},${y0R} ${flowEndX},${y0R} `
          + `L${flowEndX},${y1R} C${midX},${y1R} ${midX},${y1L} ${flowStartX},${y1L} Z`;
        const path = make("path", {
          d, fill: lr.color, "fill-opacity": ALLUVIAL_FLOW_OPACITY_IDLE, class: "alluvial-flow",
          "data-item-uid": uid, tabindex: "0", role: "button",
          "aria-label": this._flowAriaLabel(prepared, lr, rr, v),
        });
        flowsGroup.appendChild(path);
      }
    }
    svg.appendChild(flowsGroup);

    // ---- Nodes ----
    const nodesGroup = make("g", { class: "alluvial-nodes" });
    const nodeUids = { left: [], right: [] };
    const addNodeCol = (rows, x, side) => {
      rows.forEach((r, i) => {
        const uid = `${side}:${r.encodedValues.join(",")}`;
        const item = {
          uid, kind: side,
          leftVals: side === "left" ? r.encodedValues : null,
          rightVals: side === "right" ? r.encodedValues : null,
          row: r, relatedUids: new Set(),
        };
        this._itemsByUid.set(uid, item);
        nodeUids[side][i] = uid;
        const rect = make("rect", {
          x, y: r.y0 + marginTop, width: nodeW, height: Math.max(1, r.h),
          fill: r.color, "fill-opacity": 1, class: "alluvial-node",
          "data-item-uid": uid, tabindex: "0", role: "button",
          "aria-label": this._nodeAriaLabel(prepared, side, r),
        });
        nodesGroup.appendChild(rect);
      });
    };
    addNodeCol(leftLayout.rows, leftNodeX, "left");
    addNodeCol(rightLayout.rows, rightNodeX, "right");
    svg.appendChild(nodesGroup);

    // ---- Relation graph (drives "dim UNRELATED flows", not "dim everything
    // except the one hovered item") ----
    // Hovering a left node must REVEAL the connections leaving it — dimming
    // its own incident flows along with everything else would hide exactly
    // what the interaction is for. Each item therefore records the uids it is
    // structurally connected to: a flow relates to its two endpoint nodes, a
    // node relates to its incident flows and to the opposite-side nodes those
    // flows reach. Computed once per draw, from the flows that actually exist
    // (zero-count flows are never emitted, so they never create a relation).
    for (const f of flowItems) {
      const lUid = nodeUids.left[f.li], rUid = nodeUids.right[f.ri];
      f.relatedUids.add(lUid).add(rUid);
      const lItem = this._itemsByUid.get(lUid), rItem = this._itemsByUid.get(rUid);
      if (lItem) lItem.relatedUids.add(f.uid).add(rUid);
      if (rItem) rItem.relatedUids.add(f.uid).add(lUid);
    }

    // ---- Labels (drawn LAST — always above flows/nodes) ----
    // Each label includes a compact value (Counts or Percentages, per the
    // active DISPLAY mode) — the plot's own visible reaction to that
    // toggle; the full count+percentage always appear together in the
    // tooltip regardless of mode.
    const labelsGroup = make("g", { class: "alluvial-labels" });
    const addSideLabels = (rows, x, anchor, maxChars) => {
      for (const r of rows) {
        const yMid = (r.y0 + r.y1) / 2 + marginTop;
        const valueStr = this._fmtValueCompact(r.count, total);
        // The rendered string is `${cat} (${valueStr})`, so the value costs
        // valueStr.length + 3 characters (space, and both parentheses) — not
        // + 1, which would let every label run two characters past its zone
        // budget into the flows.
        const catChars = Math.max(2, maxChars - valueStr.length - 3);
        const text = make("text", {
          x, y: yMid, "text-anchor": anchor, "dominant-baseline": "middle",
          fill: textPrimary, "font-size": fontSize, "font-family": monoFont, class: "alluvial-label-text",
        });
        text.textContent = `${this._truncateLabel(r.label, catChars)} (${valueStr})`;
        // Native <title> fallback — carries the UNtruncated category name and
        // the exact (non-compacted) count and percentage together, so nothing
        // the label abbreviates is unrecoverable.
        const t = document.createElementNS(NS, "title");
        t.textContent = `${r.label} — ${fmtNum(r.count)} cells, ${total > 0 ? (r.count / total * 100).toFixed(1) : "0.0"}%`;
        text.appendChild(t);
        labelsGroup.appendChild(text);
      }
    };
    // Left labels sit in the left gutter, right-aligned so they hug the left
    // node; right labels sit in the right gutter, left-aligned hugging the
    // right node — each therefore reads outward from the flow area and stays
    // visually tied to its own column at any width.
    addSideLabels(leftLayout.rows, flowLeft - labelOff, "end", leftLabelMaxChars);
    addSideLabels(rightLayout.rows, flowRight + labelOff, "start", rightLabelMaxChars);
    svg.appendChild(labelsGroup);

    // Apply the current hover/pin emphasis to the freshly built elements —
    // the SAME method the hover path uses, so a redraw that happens while an
    // item is pinned (resize, visibility change, display-mode switch) comes
    // back with identical emphasis and its pinned outline intact.
    this._updateHighlightVisuals();

    // Put keyboard focus back on the equivalent element (see focusedUid
    // above). preventScroll keeps the Stats sidebar from jumping on a
    // redraw the user didn't initiate. If that category no longer exists in
    // the new data, focus is simply not restored rather than guessed at.
    if (focusedUid) {
      const again = svg.querySelector(`[data-item-uid="${CSS.escape(focusedUid)}"]`);
      // focus() re-fires focusin -> _onSvgFocusIn -> _onItemHoverStart, which
      // is exactly right (it re-establishes the hover highlight for the
      // element that still has focus), and is a no-op when an item is pinned.
      if (again) {
        again.focus({ preventScroll: true });
      } else {
        // The focused category no longer exists in the new data (e.g. hiding
        // a section emptied it). Falling back to the section's own disclosure
        // button keeps focus INSIDE the section, which is what makes the rest
        // of the keyboard contract hold: Escape still reaches this section's
        // handler instead of app.js's window-level chain (which would close
        // the viewer), and Tab resumes from a sensible place. Letting focus
        // drop to <body> — the browser default — breaks both.
        const toggle = this._panel && this._panel.querySelector(".alluvial-toggle");
        if (toggle) toggle.focus({ preventScroll: true });
      }
    }
  },

  // ---- accessible labels / tooltip content ------------------------------------

  _nodeAriaLabel(prepared, side, row) {
    const desc = side === "left" ? prepared.leftDesc : prepared.rightDesc;
    const pct = prepared.total > 0 ? (row.count / prepared.total * 100).toFixed(1) : "0.0";
    let s = `${desc.fieldLabel}: ${row.label}, ${fmtNum(row.count)} cells, ${pct} percent of valid population`;
    if (row.isOther) s += `, combining ${row.encodedValues.length} categories`;
    if (this.pinnedItem && this.pinnedItem.uid === `${side}:${row.encodedValues.join(",")}`) s += ", pinned";
    return s;
  },
  _flowAriaLabel(prepared, lr, rr, value) {
    const pct = prepared.total > 0 ? (value / prepared.total * 100).toFixed(1) : "0.0";
    let s = `${prepared.leftDesc.fieldLabel} ${lr.label} to ${prepared.rightDesc.fieldLabel} ${rr.label}: ${fmtNum(value)} cells, ${pct} percent of valid population`;
    if (lr.isOther || rr.isOther) s += " (includes an aggregated Other category)";
    const uid = `flow:${lr.encodedValues.join(",")}|${rr.encodedValues.join(",")}`;
    if (this.pinnedItem && this.pinnedItem.uid === uid) s += ", pinned";
    return s;
  },

  _tooltipHtml(prepared, item) {
    const fmtPct = (c) => prepared.total > 0 ? `${(c / prepared.total * 100).toFixed(1)}%` : "0.0%";
    if (item.kind === "flow") {
      const lr = item.leftRow, rr = item.rightRow;
      let extra = "";
      if (lr.isOther) extra += `<br><span class="muted">Other (${lr.encodedValues.length} categories: ${lr.otherLabels.slice(0, 3).join(", ")}${lr.otherLabels.length > 3 ? ", …" : ""})</span>`;
      if (rr.isOther) extra += `<br><span class="muted">Other (${rr.encodedValues.length} categories: ${rr.otherLabels.slice(0, 3).join(", ")}${rr.otherLabels.length > 3 ? ", …" : ""})</span>`;
      return `<b>${escapeHtml(prepared.leftDesc.fieldLabel)}:</b> ${escapeHtml(lr.label)}<br>`
        + `<b>${escapeHtml(prepared.rightDesc.fieldLabel)}:</b> ${escapeHtml(rr.label)}<br><br>`
        + `${fmtNum(item.value)} cells · ${fmtPct(item.value)}${extra}`;
    }
    const side = item.kind === "left" ? "leftDesc" : "rightDesc";
    const desc = prepared[side];
    const row = item.row;
    let extra = "";
    if (row.isOther) extra = `<br><span class="muted">Other (${row.encodedValues.length} categories: ${row.otherLabels.slice(0, 3).join(", ")}${row.otherLabels.length > 3 ? ", …" : ""})</span>`;
    return `<b>${escapeHtml(desc.fieldLabel)}:</b> ${escapeHtml(row.label)}<br><br>`
      + `${fmtNum(row.count)} cells · ${fmtPct(row.count)}${extra}`;
  },

  // ---- SVG pointer / keyboard event handling (delegated) ----------------------

  // Interaction is gated on the result being CURRENT. A stale plot is kept on
  // screen dimmed for context, but hovering or pinning it would highlight
  // cells in the viewer according to settings the plot no longer matches — so
  // every hover/click/keyboard target resolves to null until Compute is
  // pressed again.
  _resolveTarget(e) {
    if (this.resultState !== "ready") return null;
    const el = e.target.closest ? e.target.closest("[data-item-uid]") : null;
    if (!el) return null;
    const uid = el.getAttribute("data-item-uid");
    return this._itemsByUid.get(uid) || null;
  },
  _onSvgPointerMove(e) {
    const item = this._resolveTarget(e);
    if (!item) {
      this._hideTooltip();
      if (this.hoveredItem) { this._onItemHoverEnd(); this._redrawHighlightStates(); }
      return;
    }
    if (!this.hoveredItem || this.hoveredItem.uid !== item.uid) {
      this._onItemHoverStart(item);
      this._redrawHighlightStates();
    }
    this._showTooltip(e.clientX, e.clientY, item);
  },
  _onSvgPointerLeave() {
    this._hideTooltip();
    if (this.hoveredItem) { this._onItemHoverEnd(); this._redrawHighlightStates(); }
  },
  _onSvgClick(e) {
    const item = this._resolveTarget(e);
    if (!item) return;
    this._onItemActivate(item);
  },
  _onSvgKeydown(e) {
    if (e.key !== "Enter" && e.key !== " ") return;
    const item = this._resolveTarget(e);
    if (!item) return;
    e.preventDefault();
    this._onItemActivate(item);
  },
  _onSvgFocusIn(e) {
    const item = this._resolveTarget(e);
    if (!item) return;
    this._onItemHoverStart(item);
    this._redrawHighlightStates();
  },
  _onSvgFocusOut() {
    if (this.hoveredItem) { this._onItemHoverEnd(); this._redrawHighlightStates(); }
  },
  // Cheap in-place opacity/pinned-class update on the EXISTING node/flow
  // elements — never tears down and rebuilds the SVG (unlike
  // _renderPlotArea/_drawSvg). This matters for two reasons beyond raw
  // speed: (1) a full svg.innerHTML rebuild on every hover-driven mousemove
  // would destroy and recreate the very element the browser is mid-way
  // through hit-testing for a click/mouseup, so pointer clicks on
  // nodes/flows would intermittently miss their target; (2) rebuilding the
  // DOM after Enter/Space activates a keyboard-focused node would silently
  // drop native focus onto nothing (the focused element no longer exists),
  // breaking keyboard pin/unpin.
  // Only actual data changes (field/population/display-mode switch,
  // resize) call the full _renderPlotArea().
  _updateHighlightVisuals() {
    const svg = this._panel && this._panel.querySelector(".alluvial-svg");
    if (!svg) return;
    // Always resolve the active item against the CURRENT render's item map:
    // pinnedItem/hoveredItem may be objects captured before the last redraw,
    // whose relatedUids belong to a layout that no longer exists.
    const stale = this.pinnedItem || this.hoveredItem;
    const active = stale ? (this._itemsByUid.get(stale.uid) || null) : null;
    const pinnedUid = this.pinnedItem ? this.pinnedItem.uid : null;
    const related = active && active.relatedUids ? active.relatedUids : null;
    svg.querySelectorAll(".alluvial-node[data-item-uid]").forEach(el => {
      const uid = el.getAttribute("data-item-uid");
      const dimmed = !!active && active.uid !== uid && !(related && related.has(uid));
      el.setAttribute("fill-opacity", dimmed ? ALLUVIAL_NODE_OPACITY_DIM : 1);
      el.classList.toggle("pinned", uid === pinnedUid);
    });
    svg.querySelectorAll(".alluvial-flow[data-item-uid]").forEach(el => {
      const uid = el.getAttribute("data-item-uid");
      let opacity = ALLUVIAL_FLOW_OPACITY_IDLE;
      if (active) {
        if (active.uid === uid) opacity = ALLUVIAL_FLOW_OPACITY_ACTIVE;
        else if (related && related.has(uid)) opacity = ALLUVIAL_FLOW_OPACITY_RELATED;
        else opacity = ALLUVIAL_FLOW_OPACITY_DIM;
      }
      el.setAttribute("fill-opacity", opacity);
      el.classList.toggle("pinned", uid === pinnedUid);
    });
  },
  _redrawHighlightStates() {
    this._updateHighlightVisuals();
  },

  _showTooltip(clientX, clientY, item) {
    const el = this._panel && this._panel.querySelector(".alluvial-tooltip");
    // Reads the already-computed result — opening a tooltip never rescans.
    const prepared = this._result;
    if (!el || !prepared) return;
    el.innerHTML = this._tooltipHtml(prepared, item);
    el.style.display = "block";
    const pad = 14;
    let left = clientX + pad, top = clientY + pad;
    const maxLeft = window.innerWidth - el.offsetWidth - 8;
    const maxTop = window.innerHeight - el.offsetHeight - 8;
    if (left > maxLeft) left = Math.max(4, clientX - el.offsetWidth - pad);
    if (top > maxTop) top = Math.max(4, maxTop);
    el.style.left = left + "px"; el.style.top = top + "px";
  },
  _hideTooltip() {
    const el = this._panel && this._panel.querySelector(".alluvial-tooltip");
    if (el) el.style.display = "none";
  },
};
