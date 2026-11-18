// PointillViz — Genes → Raw: floating "Expression distributions" violin-plot
// analysis window.
//
// Data source: reuses VIEWER.geneCache's sparse {indices, values, max} vector
// (VIEWER.fetchGene) — the SAME cache Raw-mode coloring already populates.
// This module never re-fetches or duplicates gene-expression data.
//
// Expression definition: identical to Raw-mode coloring — log1p(raw count),
// per cell, or the stored value when a gene transform already logged it
// (VIEWER._tagGeneVector). Zero-count cells (not present in the sparse vector) are included
// in every distribution as log1p(0) = 0 — the violin represents ALL valid
// cells of a group, not only expressing ones. A cell whose section did not
// measure the gene (sections of different gene panels) is not valid: it has
// no value, so it is left out rather than counted as a zero. "Expressing" = raw count > 0,
// equivalently log1p(count) > 0 for non-negative counts — same definition
// Raw mode itself uses. This is completely independent of grouping family.
//
// Shared Y-domain: [0, log1p(max(1, gene.max))] — the exact same domain
// already used for the Raw-mode colorbar (0..g.max, log1p-scaled) — so
// violins are vertically comparable to each other AND to the existing
// colorbar, with no extra percentile computation.
//
// Quantiles (median/Q1/Q3) are EXACT, not sampled: only the NONZERO log1p
// values for a group are sorted (typed-array numeric sort), then a quantile
// rank is mapped into the conceptual "zeros-then-sorted-nonzero" full array
// without ever materializing the zeros as real array entries. Linear
// interpolation between adjacent ranks matches numpy's default ("linear")
// quantile method.
//
// Density/violin shape: a fixed 40-bin histogram over the shared Y-domain
// (zeros always fall in bin 0), smoothed with a small deterministic 5-tap
// triangular kernel ([1,2,3,2,1]/9, edge-clamped), then each violin's own
// peak smoothed-bin height is independently normalized to a fixed max
// pixel half-width — so a violin's WIDTH encodes only its own within-group
// shape, never cell count (shown separately, in the tooltip and checklist).
//
// ---------------------------------------------------------------------------
// Grouping architecture
// ---------------------------------------------------------------------------
// A "concrete grouping descriptor" fully describes ONE categorical field this
// plot can group by — Cell Types, one specific Niche resolution, or (in the
// future) any other registered categorical provider:
//   {
//     key,          // stable identity, e.g. "cell_types" or "niches:cat_..."
//     family,       // "cell_types" | "niches" | future — drives which
//                   // GROUP-FAMILY button is active
//     label,        // family display name, e.g. "Cell Types" / "Niches"
//     fieldLabel,   // concrete field display name (== label for Cell Types;
//                   // the niche's source_obs, e.g. "niche_res_0.5", for
//                   // Niches — shown in the popup's "Grouped by ..." line)
//     field,        // VIEWER.fields[...] key holding the encoded value
//     levels,       // [label, ...] — index = encoded value
//     colors,       // { label -> hex }
//     missingValue, // encoded sentinel meaning "no annotation"
//     sourceObs,    // original obs column name (informational)
//     singular, plural, // for UI copy ("Search <singular>…", "<plural>")
//   }
//
// VIOLIN_GROUPING_PROVIDERS (below) is the ONLY place that knows how to
// discover concrete descriptors for a dataset. Every other method in this
// file — expression extraction, statistics, density, search, selection,
// sorting, manual ordering, tooltips, drawing — reads exclusively from
// VIOLIN.groupingState.activeDescriptor and VIOLIN._allGroups, and would work
// completely unchanged for a brand new provider (e.g. a future generic
// "Categories" provider) added to that array alone.
const VIOLIN_GROUPING_PROVIDERS = [
  {
    key: "cell_types",
    label: "Cell Types",
    getGroupings(meta, fields) {
      if (!meta.cell_types || !meta.cell_types.length || !fields || !fields.cell_type_idx) return [];
      return [{
        key: "cell_types",
        family: "cell_types",
        label: "Cell Types",
        fieldLabel: "Cell Types",
        field: "cell_type_idx",
        levels: meta.cell_types,
        colors: meta.cell_type_colors || {},
        missingValue: meta.cell_type_missing_idx ?? 255,
        sourceObs: meta.celltype_obs || null,
        singular: "cell type",
        plural: "cell types",
      }];
    },
  },
  {
    key: "niches",
    label: "Niches",
    // Reuses tabs.js's own findNicheCats(meta) — the SAME function the
    // Niches tab uses to enumerate its resolution fields — so "what counts
    // as a niche field" is never independently redefined here.
    getGroupings(meta, fields) {
      if (typeof findNicheCats !== "function") return [];
      const cats = findNicheCats(meta) || [];
      return cats
        .filter(c => fields && fields[c.name] && c.levels && c.levels.length)
        .map(c => ({
          key: `niches:${c.name}`,
          family: "niches",
          label: "Niches",
          fieldLabel: c.source_obs || c.name,
          field: c.name,
          levels: c.levels,
          colors: c.colors || {},
          missingValue: c.missing_idx ?? 255,
          sourceObs: c.source_obs || null,
          singular: "niche",
          plural: "niches",
        }));
    },
  },
];

// Neutral IQR-box fill and high-contrast median/mean colour, per theme. The
// single definition, shared with the Tools-tab launcher preview
// (frontend/js/toolpreviews.js) so the two never drift.
const VIOLIN_NEUTRALS = {
  iqrDark:       "rgba(255,255,255,0.16)",
  iqrLight:      "rgba(0,0,0,0.14)",
  contrastDark:  "#f5f5f5",
  contrastLight: "#1a1a1a",
};

const VIOLIN = {
  N_BINS: 40,
  MAX_GROUPS_FOR_SILENT_SELECT_ALL: 100,
  SLOT_WIDTH: 74,
  MAX_HALF_WIDTH: 26,
  // Must not exceed the shared default width (380px): otherwise this
  // window's own resize logic would widen the panel on the first drag and
  // the shared default could not hold.
  MIN_POPUP_W: 380, MIN_POPUP_H: 360,

  _open: false,
  _gene: null,
  _g: null,             // current gene's sparse vector {indices, values, max}
  _datasetName: null,

  // All concrete descriptors available for the current dataset (flat list
  // across every provider) — rebuilt only on dataset switch.
  _availableGroupings: [],
  // Central active-grouping state — the ONE thing every generic method
  // below reads. Never duplicated as separate cellTypeSelection/
  // nicheSelection-style state elsewhere.
  groupingState: { activeFamily: null, activeGroupingKey: null, activeDescriptor: null },
  // Per-concrete-grouping UI state, preserved across family/resolution
  // switches while the popup stays open: descriptorKey -> { selected:
  // Set<value>, order: [value,...]|null, sortKey, search }. Cleared on
  // dataset switch (resetForDatasetSwitch) — never persisted across
  // datasets, matching every other per-dataset cache in this module.
  groupStateByKey: new Map(),
  // family -> last-active descriptor key — lets "switching group family"
  // restore the specific niche resolution (not just the first one) the
  // user had last selected for that family, this session.
  _lastActiveKeyByFamily: new Map(),

  _allGroups: null,      // [{value, name, color, validCount}] for the ACTIVE descriptor — every group with >=1 valid cell, this dataset
  _statsCache: new Map(), // "<descriptorKey>|<gene>" -> Map<value, stats>  (bounded, see _computeStats)
  _drag: null,
  _resize: null,
  _reorderDrag: null,    // in-progress violin-drag state | null — see _wireReorder
  _wired: false,

  init() {
    if (this._wired) return;
    this._wired = true;
    const popup = document.getElementById("violin-popup");
    if (!popup) return;

    document.querySelector(".violin-close")?.addEventListener("click", () => this.close());
    document.getElementById("violin-search")?.addEventListener("input", (e) => {
      const gs = this._activeGroupState();
      if (gs) gs.search = e.target.value;
      this._renderChecklist();
    });
    document.getElementById("violin-sort")?.addEventListener("change", (e) => {
      const newKey = e.target.value;
      const gs = this._activeGroupState();
      if (!gs) return;
      // Switching INTO manual mode via the dropdown (as opposed to via a
      // drag) must preserve whatever order is currently on screen — snapshot
      // it (under the OLD sortKey, before reassigning) as the new manual
      // baseline. Switching to any automatic key never touches order.
      if (newKey === "manual" && gs.sortKey !== "manual" && this._gene && this._g && this._allGroups) {
        gs.order = this._selectedSorted().map(t => t.value);
      }
      gs.sortKey = newKey;
      this._drawChart();
    });
    document.querySelector(".violin-top20")?.addEventListener("click", () => {
      const gs = this._activeGroupState();
      if (!gs) return;
      gs.selected = this._defaultSelectionSet();
      if (gs.sortKey === "manual") this._syncManualOrder();
      this._renderChecklist(); this._renderSummary(); this._drawChart();
    });
    document.querySelector(".violin-select-all")?.addEventListener("click", () => {
      const gs = this._activeGroupState();
      const d = this.groupingState.activeDescriptor;
      if (!gs || !d || !this._allGroups) return;
      if (this._allGroups.length > this.MAX_GROUPS_FOR_SILENT_SELECT_ALL) {
        const ok = window.confirm(
          `Displaying ${this._allGroups.length} ${d.plural} may be difficult to read and may reduce performance. Continue?`);
        if (!ok) return;
      }
      gs.selected = new Set(this._allGroups.map(t => t.value));
      // Select All while already in Manual order gets a full alphabetical
      // re-arrangement (a predictable starting point for a set this size),
      // NOT the usual survivors-then-newcomers merge — this still counts as
      // "manual" so the user can immediately drag it further.
      if (gs.sortKey === "manual") {
        gs.order = [...this._allGroups].sort((a, b) => a.name.localeCompare(b.name)).map(t => t.value);
      }
      this._renderChecklist(); this._renderSummary(); this._drawChart();
    });
    document.querySelector(".violin-clear-sel")?.addEventListener("click", () => {
      const gs = this._activeGroupState();
      if (!gs) return;
      gs.selected = new Set();
      gs.order = [];
      this._renderChecklist(); this._renderSummary(); this._drawChart();
    });

    // Niche-resolution selector — only ever populated/shown when the active
    // grouping is "niches" AND more than one resolution exists (see
    // _renderNicheResSelector). Switching resolutions never refetches gene
    // data (still the same _gene/_g) and never transfers selections by
    // bare numeric index (each resolution's state lives under its OWN
    // descriptor key in groupStateByKey).
    document.getElementById("violin-niche-res")?.addEventListener("change", (e) => {
      const descriptor = this._availableGroupings.find(g => g.key === e.target.value);
      if (!descriptor) return;
      this._setActiveDescriptor(descriptor);
      this._afterGroupingChanged();
    });

    this._wireDrag();
    this._wireResize();
    this._wireTooltip();
    this._wireReorder();
    window.addEventListener("resize", () => { if (this._open) this._drawChart(); });
  },

  // ---- open / close / lifecycle -------------------------------------------

  // Called by the Genes tab's Raw-mode launch button. `ctx` is VIEWER._ctx().
  open(name, ctx) {
    // Never surface a viewer-owned panel unless the Spatial Workspace is the
    // active view — guards against a delayed async caller opening it after the
    // user has already left (see isViewerActive / PANEL_REGISTRY.deactivateScope).
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    this.init();
    const popup = document.getElementById("violin-popup");
    if (!popup) return;
    if (this._datasetName !== ctx.meta.name) this._rebuildGroupings(ctx);
    popup.style.display = "flex";
    this._open = true;
    this._afterGroupingChanged();
    this._loadGene(name, ctx);
  },

  // Tools-tab launcher: open the ONE existing Violin popup with the current
  // gene when Genes already has one, otherwise present the prepared grouping
  // controls and an explicit empty state while focusing the canonical Genes
  // search field. No second popup, gene picker or calculation path is created.
  // `opts.groupingKey` is OPTIONAL and is the one thing a caller may decide:
  // which of this dataset's own descriptors the plot opens on. It is looked up
  // in _availableGroupings, so a key that does not belong to this dataset is
  // simply ignored, and it is applied through the SAME _setActiveDescriptor()
  // the family buttons use — no second switching path, and per-grouping
  // selection, order, sort and search are untouched. The gene argument and
  // everything below it are independent of opts.groupingKey.
  openFromTools(ctx, name, opts) {
    if (!ctx || !this.hasAnyGrouping(ctx)) return false;
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    this.init();
    const popup = document.getElementById("violin-popup");
    if (!popup) return false;
    if (this._datasetName !== ctx.meta.name) this._rebuildGroupings(ctx);
    if (opts && opts.groupingKey) {
      const d = (this._availableGroupings || []).find(g => g.key === opts.groupingKey);
      if (d && d.key !== this.groupingState.activeGroupingKey) this._setActiveDescriptor(d);
    }
    popup.style.display = "flex";
    this._open = true;
    this._afterGroupingChanged();
    if (name) {
      this._loadGene(name, ctx);
    } else {
      this._gene = null;
      this._g = null;
      this._showAwaitingGene();
      requestAnimationFrame(() => {
        const search = document.querySelector("#tab-panel-genes .gene-search");
        if (search) search.focus({ preventScroll: true });
      });
    }
    return true;
  },

  _showAwaitingGene() {
    const title = document.getElementById("violin-popup-title-text");
    const badge = document.getElementById("violin-count-badge");
    const wrap = document.querySelector(".violin-chart-wrap");
    const axisCanvas = document.getElementById("violin-axis-canvas");
    const scroll = document.getElementById("violin-scroll");
    if (title) title.textContent = "Expression distribution · Select a gene";
    if (badge) badge.textContent = "";
    if (!wrap) return;
    if (axisCanvas) axisCanvas.style.display = "none";
    if (scroll) scroll.style.display = "none";
    let msg = wrap.querySelector(".violin-empty-msg");
    if (!msg) {
      msg = document.createElement("div");
      msg.className = "violin-empty-msg";
      wrap.appendChild(msg);
    }
    msg.textContent = "Select a gene in the Genes tab to display its expression distribution.";
  },

  close() {
    const popup = document.getElementById("violin-popup");
    if (popup) popup.style.display = "none";
    this._open = false;
  },

  // Called from tabs.js's _pickGene() every time the Raw gene changes,
  // AFTER _pickGene's own _geneReqToken guard has already confirmed this is
  // not a stale/superseded pick — so a slow older request can never reach
  // here after a newer one. If the window isn't open, do nothing (no wasted
  // recompute) — the launch button always reads the current gene fresh when
  // clicked, so there's nothing to "catch up" on later. Grouping family,
  // resolution, selection, sort mode, manual order, and popup geometry are
  // all left completely untouched by a gene change.
  onGeneChanged(name, ctx) {
    if (!this._open) return;
    if (this._datasetName !== ctx.meta.name) this._rebuildGroupings(ctx);
    this._loadGene(name, ctx);
  },

  // True if at least one provider can offer a concrete grouping for this
  // dataset — used by the Genes tab to decide whether the launch button
  // should appear at all (any grouping, not only Cell Types).
  hasAnyGrouping(ctx) {
    for (const provider of VIOLIN_GROUPING_PROVIDERS) {
      if ((provider.getGroupings(ctx.meta, ctx.fields) || []).length > 0) return true;
    }
    return false;
  },

  // Full reset on dataset switch — called from VIEWER.open()'s cleanup.
  // Clears everything tied to the OLD dataset so no stale grouping
  // descriptor, encoded value, gene vector, or cached stats can leak into
  // the new one.
  resetForDatasetSwitch() {
    this.close();
    this._gene = null; this._g = null; this._datasetName = null;
    this._allGroups = null;
    this._availableGroupings = [];
    this.groupStateByKey.clear();
    this._lastActiveKeyByFamily.clear();
    this.groupingState = { activeFamily: null, activeGroupingKey: null, activeDescriptor: null };
    this._statsCache.clear();
    this._reorderDrag = null;
    const sortSel = document.getElementById("violin-sort");
    if (sortSel) sortSel.value = "median";
    const searchInput = document.getElementById("violin-search");
    if (searchInput) searchInput.value = "";
    const nicheRow = document.querySelector(".violin-niche-res-row");
    if (nicheRow) nicheRow.style.display = "none";
    const groupButtons = document.querySelector(".violin-group-buttons");
    if (groupButtons) groupButtons.innerHTML = "";
    const contextEl = document.getElementById("violin-group-context");
    if (contextEl) contextEl.textContent = "";
  },

  async _loadGene(name, ctx) {
    const g = VIEWER.geneCache.get(name) || await VIEWER.fetchGene(name);
    if (!g || !this._open || this._datasetName !== ctx.meta.name) return;
    this._gene = name;
    this._g = g;
    document.getElementById("violin-popup-title-text").textContent = `Expression distribution · ${name}`;
    this._renderChecklist();
    this._renderSummary();
    this._drawChart();
  },

  // ---- grouping universe ---------------------------------------------------

  // Discovers every concrete descriptor for this dataset (once per dataset
  // switch), resets all per-grouping state, and defaults to Cell Types if
  // available, else the first available supported grouping.
  // PURE, and split out of _rebuildGroupings so it can be asked without
  // opening anything: run every provider and return the flat descriptor list.
  // The Tools gallery's expanded preview offers exactly this list, so what
  // counts as a grouping is defined once, in VIOLIN_GROUPING_PROVIDERS, and a
  // provider added there reaches the preview with no further work.
  listGroupings(ctx) {
    if (!ctx || !ctx.meta) return [];
    const list = [];
    for (const provider of VIOLIN_GROUPING_PROVIDERS) {
      const groupings = provider.getGroupings(ctx.meta, ctx.fields) || [];
      for (const g of groupings) list.push(g);
    }
    return list;
  },

  // Coarse before medium before fine, anything unrecognised last — read off
  // the descriptor's own names, which is the only heuristic there is.
  _nicheRank(d) {
    const name = `${d.key || ""} ${d.field || ""} ${d.fieldLabel || ""} ${d.sourceObs || ""}`.toLowerCase();
    if (/(^|[^a-z])coarse([^a-z]|$)/.test(name)) return 0;
    if (/(^|[^a-z])medium([^a-z]|$)/.test(name)) return 1;
    if (/(^|[^a-z])fine([^a-z]|$)/.test(name)) return 2;
    return 3;
  },

  // PURE. The descriptor a fresh dataset opens on: cell types when there are
  // any, else the preferred niche resolution, else whatever came first. THE
  // default — _rebuildGroupings applies it and the gallery preview shows it,
  // both from this one function.
  defaultGrouping(ctx) {
    const list = this.listGroupings(ctx);
    const preferredNiche = list
      .filter(g => g.family === "niches")
      .map((g, i) => ({ g, i }))
      .sort((a, b) => this._nicheRank(a.g) - this._nicheRank(b.g) || a.i - b.i)[0]?.g;
    return list.find(g => g.family === "cell_types") || preferredNiche || list[0] || null;
  },

  _rebuildGroupings(ctx) {
    this._datasetName = ctx.meta.name;
    this._availableGroupings = this.listGroupings(ctx);
    this.groupStateByKey.clear();
    this._statsCache.clear();
    this._lastActiveKeyByFamily.clear();
    this._setActiveDescriptor(this.defaultGrouping(ctx));
    this._renderGroupButtons();
  },

  // Switches the active descriptor: rebuilds _allGroups from the new
  // field's raw values (cheap — no gene involved), and ensures a
  // groupStateByKey entry exists (default selection computed fresh only the
  // FIRST time a given descriptor key is activated this session — every
  // later switch back reuses whatever the user left it as).
  _setActiveDescriptor(descriptor) {
    if (!descriptor) {
      this.groupingState = { activeFamily: null, activeGroupingKey: null, activeDescriptor: null };
      this._allGroups = [];
      return;
    }
    this.groupingState = { activeFamily: descriptor.family, activeGroupingKey: descriptor.key, activeDescriptor: descriptor };
    this._lastActiveKeyByFamily.set(descriptor.family, descriptor.key);
    this._rebuildAllGroups();
    if (!this.groupStateByKey.has(descriptor.key)) {
      this.groupStateByKey.set(descriptor.key, { selected: this._defaultSelectionSet(), order: null, sortKey: "median", search: "" });
    }
  },

  _switchFamily(family) {
    if (family === this.groupingState.activeFamily) return;
    const candidates = this._availableGroupings.filter(d => d.family === family);
    if (!candidates.length) return;
    const lastKey = this._lastActiveKeyByFamily.get(family);
    const descriptor = candidates.find(d => d.key === lastKey) || candidates[0];
    this._setActiveDescriptor(descriptor);
    this._afterGroupingChanged();
  },

  _activeGroupState() {
    const key = this.groupingState.activeGroupingKey;
    return key ? this.groupStateByKey.get(key) : null;
  },

  // Generic group-size calculation: reads VIEWER.fields[descriptor.field],
  // excludes the descriptor's own missingValue and any encoded value
  // outside descriptor.levels, and counts valid cells per level. Works
  // identically for Cell Types, every Niche resolution, and any future
  // registered descriptor — descriptor.field is never hardcoded here.
  _rebuildAllGroups() {
    const d = this.groupingState.activeDescriptor;
    if (!d) { this._allGroups = []; return; }
    const arr = VIEWER.fields ? VIEWER.fields[d.field] : null;
    const nLevels = d.levels.length;
    const counts = new Uint32Array(nLevels);
    if (arr) {
      for (let i = 0; i < arr.length; i++) {
        const v = arr[i];
        if (v === d.missingValue || v >= nLevels) continue;
        counts[v]++;
      }
    }
    const fallbackPalette = (typeof paletteForN === "function") ? paletteForN(nLevels) : null;
    this._allGroups = d.levels
      .map((name, i) => ({
        value: i,
        name,
        color: (d.colors && d.colors[name]) || (fallbackPalette && fallbackPalette[i]) || "#888",
        validCount: counts[i],
      }))
      .filter(g => g.validCount > 0);
  },

  // Default selection rule, identical for every grouping family: all groups
  // if <=20 exist, else the 20 most abundant by valid-cell count — computed
  // from the ACTIVE descriptor's _allGroups, never a different family's.
  _defaultSelectionSet() {
    if (!this._allGroups) return new Set();
    const sorted = [...this._allGroups].sort((a, b) => b.validCount - a.validCount);
    return new Set(sorted.slice(0, 20).map(g => g.value));
  },

  // ---- grouping-family / niche-resolution UI --------------------------------

  _renderGroupButtons() {
    const host = document.querySelector(".violin-group-buttons");
    if (!host) return;
    const families = [];
    const seen = new Set();
    for (const d of this._availableGroupings) {
      if (!seen.has(d.family)) { seen.add(d.family); families.push({ family: d.family, label: d.label }); }
    }
    host.innerHTML = families.map(f =>
      `<button type="button" class="btn-mini violin-group-btn" data-family="${escapeHtml(f.family)}" aria-pressed="false">${escapeHtml(f.label)}</button>`
    ).join("");
    host.querySelectorAll(".violin-group-btn").forEach(btn => {
      btn.addEventListener("click", () => this._switchFamily(btn.dataset.family));
    });
    this._syncGroupButtons();
  },

  // Visual state derived directly from groupingState.activeFamily — never a
  // separately maintained CSS-only flag.
  _syncGroupButtons() {
    const host = document.querySelector(".violin-group-buttons");
    if (!host) return;
    const active = this.groupingState.activeFamily;
    host.querySelectorAll(".violin-group-btn").forEach(btn => {
      const on = btn.dataset.family === active;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
  },

  _renderNicheResSelector() {
    const row = document.querySelector(".violin-niche-res-row");
    const sel = document.getElementById("violin-niche-res");
    if (!row || !sel) return;
    const d = this.groupingState.activeDescriptor;
    if (!d || d.family !== "niches") { row.style.display = "none"; return; }
    const nicheDescriptors = this._availableGroupings.filter(g => g.family === "niches");
    if (nicheDescriptors.length <= 1) { row.style.display = "none"; return; }
    row.style.display = "";
    sel.innerHTML = nicheDescriptors.map(g =>
      `<option value="${escapeHtml(g.key)}">${escapeHtml(g.fieldLabel)}</option>`).join("");
    sel.value = d.key;
  },

  _updateGroupContext() {
    const el = document.getElementById("violin-group-context");
    if (!el) return;
    const d = this.groupingState.activeDescriptor;
    if (!d) { el.textContent = ""; return; }
    el.textContent = d.family === "niches" ? `Grouped by ${d.label} · ${d.fieldLabel}` : `Grouped by ${d.label}`;
  },

  // Refreshes every UI piece that depends on WHICH descriptor is active —
  // called after switching family or niche resolution. Deliberately never
  // touches popup position/size, never refetches gene data (this._gene/_g
  // are untouched), and never recomputes anything for OTHER descriptors.
  _afterGroupingChanged() {
    this._syncGroupButtons();
    this._renderNicheResSelector();
    const gs = this._activeGroupState();
    const d = this.groupingState.activeDescriptor;
    const searchInput = document.getElementById("violin-search");
    if (searchInput) {
      searchInput.value = gs ? (gs.search || "") : "";
      searchInput.placeholder = d ? `Search ${d.singular}…` : "Search…";
    }
    const sortSel = document.getElementById("violin-sort");
    if (sortSel) sortSel.value = gs ? gs.sortKey : "median";
    this._updateGroupContext();
    this._renderChecklist();
    this._renderSummary();
    this._drawChart();
  },

  // ---- per-gene, per-group summary statistics -------------------------------
  // Bounded cache (8 entries), keyed by "<descriptorKey>|<gene>" so switching
  // grouping never recomputes stats for a (descriptor, gene) pair already
  // seen this session, and never mixes one grouping's stats into another's —
  // same FIFO-on-insert eviction convention as VIEWER.geneCache/obsmCache.
  // Conceptually: computeGroupStats(geneData, activeGroupingDescriptor) ->
  // Map<value, stats>, identical shape regardless of grouping family.
  _computeStats(name, g) {
    const d = this.groupingState.activeDescriptor;
    if (!d) return new Map();
    const cacheKey = `${d.key}|${name}`;
    let cache = this._statsCache.get(cacheKey);
    if (cache) return cache;

    const nLevels = d.levels.length;
    const arr = VIEWER.fields ? VIEWER.fields[d.field] : null;
    const validCounts = new Uint32Array(nLevels);
    // A cell whose section did not measure the gene (sections of different
    // panels) has no value at all: it is in no group's distribution, so a
    // group's zeros are its MEASURED cells that saw none. A group none of
    // whose cells measured the gene drops out (valid === 0 below).
    const nm = VIEWER.geneUnmeasuredTest(g);
    if (arr) for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v !== d.missingValue && v < nLevels && !(nm && nm(i))) validCounts[v]++;
    }

    // Two passes over the sparse vector: first count nonzero entries per
    // group (to preallocate exactly-sized typed arrays, no push/realloc),
    // then fill them. Cells absent from the sparse vector are zero-count
    // and never touch these arrays — they're accounted for arithmetically
    // (validCounts[v] - nnzPerGroup[v]) rather than stored.
    const nnzPerGroup = new Uint32Array(nLevels);
    const idxArr = g.indices, valArr = g.values;
    for (let k = 0; k < idxArr.length; k++) {
      if (valArr[k] <= 0) continue;
      const v = arr ? arr[idxArr[k]] : d.missingValue;
      if (v === d.missingValue || v >= nLevels) continue;
      nnzPerGroup[v]++;
    }
    const logArrays = new Array(nLevels);
    for (let v = 0; v < nLevels; v++) logArrays[v] = new Float32Array(nnzPerGroup[v]);
    const writePos = new Uint32Array(nLevels);
    const sumLog = new Float64Array(nLevels);
    const logOf = g.logOf || Math.log1p;
    for (let k = 0; k < idxArr.length; k++) {
      const raw = valArr[k];
      if (raw <= 0) continue;
      const v = arr ? arr[idxArr[k]] : d.missingValue;
      if (v === d.missingValue || v >= nLevels) continue;
      const lv = logOf(raw);
      logArrays[v][writePos[v]++] = lv;
      sumLog[v] += lv;
    }

    const stats = new Map();
    for (let v = 0; v < nLevels; v++) {
      const valid = validCounts[v];
      if (valid === 0) continue;
      // Float32Array.prototype.sort's DEFAULT comparator is numeric
      // ascending (unlike plain Array.sort's string default) — safe as-is.
      const arr2 = logArrays[v];
      arr2.sort();
      const exprCount = arr2.length;
      const zeros = valid - exprCount;
      const mean = sumLog[v] / valid; // zeros contribute 0 to the sum
      const quantile = (q) => {
        const pos = q * (valid - 1);
        const lo = Math.floor(pos), hi = Math.ceil(pos), frac = pos - lo;
        const at = (i) => (i < zeros ? 0 : arr2[i - zeros]);
        return at(lo) + (at(hi) - at(lo)) * frac;
      };
      stats.set(v, {
        validCount: valid, exprCount, zeros,
        mean, median: quantile(0.5), q1: quantile(0.25), q3: quantile(0.75),
        pctExpr: (exprCount / valid) * 100,
        sortedLog: arr2,
      });
    }
    if (this._statsCache.size >= 8) {
      const k = this._statsCache.keys().next().value;
      this._statsCache.delete(k);
    }
    this._statsCache.set(cacheKey, stats);
    return stats;
  },

  // Fixed-bin histogram of a group's log1p values (zeros in bin 0) over the
  // SHARED y-domain [0,yMax], smoothed with a small deterministic 5-tap
  // triangular kernel. Returns the smoothed per-bin heights (NOT yet
  // normalized — callers normalize each violin independently by its own
  // peak, so width encodes shape, never population size). Grouping-agnostic:
  // operates only on the `stat` object _computeStats already produced.
  _histogram(stat, yMax) {
    const bins = this.N_BINS;
    const hist = new Float64Array(bins);
    const binWidth = yMax / bins;
    hist[0] += stat.zeros;
    for (let i = 0; i < stat.sortedLog.length; i++) {
      let b = Math.floor(stat.sortedLog[i] / binWidth);
      if (b >= bins) b = bins - 1; if (b < 0) b = 0;
      hist[b]++;
    }
    const K = [1, 2, 3, 2, 1], KSUM = 9;
    const smoothed = new Float64Array(bins);
    for (let i = 0; i < bins; i++) {
      let s = 0;
      for (let k = -2; k <= 2; k++) {
        const j = Math.min(bins - 1, Math.max(0, i + k));
        s += hist[j] * K[k + 2];
      }
      smoothed[i] = s / KSUM;
    }
    return smoothed;
  },

  // ---- checklist / summary UI ----------------------------------------------

  _renderChecklist() {
    const host = document.getElementById("violin-ct-list");
    const gs = this._activeGroupState();
    const d = this.groupingState.activeDescriptor;
    if (!host || !this._allGroups || !gs || !d) return;
    const q = (gs.search || "").toLowerCase();
    const rows = [...this._allGroups]
      .sort((a, b) => b.validCount - a.validCount)
      .filter(t => !q || t.name.toLowerCase().includes(q));
    host.innerHTML = rows.map(t => `
      <label class="cb-row violin-ct-row ${gs.selected.has(t.value) ? "checked" : ""}" data-value="${t.value}">
        <input type="checkbox" data-value="${t.value}" ${gs.selected.has(t.value) ? "checked" : ""}>
        <span class="cb-swatch" style="display:inline-block;background:${t.color}"></span>
        <span class="cb-name">${escapeHtml(t.name)}</span>
        <span class="cb-meta">${fmtCells(t.validCount)}</span>
      </label>`).join("") || `<li class='muted' style='padding:6px'>No ${escapeHtml(d.plural)} match.</li>`;
    host.querySelectorAll("input[type='checkbox']").forEach(cb => {
      cb.addEventListener("change", () => {
        const value = parseInt(cb.dataset.value, 10);
        if (cb.checked) gs.selected.add(value); else gs.selected.delete(value);
        cb.closest(".cb-row").classList.toggle("checked", cb.checked);
        // Ordinary selection changes while an AUTOMATIC sort is active must
        // NOT switch to manual mode — only touch order when
        // manual mode is already the active dropdown value.
        if (gs.sortKey === "manual") this._syncManualOrder();
        this._renderSummary();
        this._drawChart();
      });
    });
  },

  _renderSummary() {
    const host = document.getElementById("violin-summary");
    const badge = document.getElementById("violin-count-badge");
    const selCount = document.getElementById("violin-sel-count");
    const gs = this._activeGroupState();
    const d = this.groupingState.activeDescriptor;
    if (!host || !this._allGroups || !gs || !d) return;
    const n = this._allGroups.length;
    let msg;
    if (n <= 20) msg = `Showing all ${n} ${n === 1 ? d.singular : d.plural}`;
    else if (gs.selected.size === n) msg = `Showing all ${n} ${d.plural}`;
    else msg = `Showing ${gs.selected.size} of ${n} ${d.plural}`;
    // Sections of different gene panels: the distributions cover the cells
    // whose section measured the gene, and the summary says so.
    const cov = this._g && this._g.unmeasured ? VIEWER.geneCoverage(this._gene) : null;
    if (cov && cov.missing.length) {
      msg += ` · measured in ${cov.measured} of ${cov.total} sections; groups cover measured cells only`;
    }
    host.textContent = msg;
    host.title = cov && cov.missing.length ? `Not measured in ${cov.missing.join(", ")}` : "";
    if (selCount) selCount.textContent = `${gs.selected.size} of ${n} selected`;
    // The cells counted are the ones the browser holds: below Full Detail on
    // an atlas a sample, said beside the count.
    const sample = this._sampleText();
    if (badge) badge.textContent = this._gene
      ? `${fmtNum(this._g?.indices.length || 0)} expressing cells${sample ? ` · ${sample}` : ""}` : "";
  },

  // "50% sample" when the distributions come from fewer than every cell of the
  // shown sections (an atlas below Full Detail), else "".
  _sampleText() {
    return typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
  },

  // ---- chart rendering ------------------------------------------------------

  _selectedSorted() {
    const gs = this._activeGroupState();
    if (!gs || !this._allGroups) return [];
    const stats = this._computeStats(this._gene, this._g);
    const list = this._allGroups.filter(t => gs.selected.has(t.value)).map(t => ({ ...t, stat: stats.get(t.value) }));
    const key = gs.sortKey;
    if (key === "manual") {
      // Order by position in the stored order array (value-keyed, never
      // label-keyed — see groupStateByKey's field comment). Anything
      // selected but not (yet) present in order — shouldn't normally
      // happen given the sync helpers below, but defensive — sorts stably
      // to the end rather than throwing or silently disappearing.
      const order = gs.order || [];
      const pos = new Map(order.map((v, i) => [v, i]));
      list.sort((a, b) => (pos.has(a.value) ? pos.get(a.value) : Infinity) - (pos.has(b.value) ? pos.get(b.value) : Infinity));
    }
    else if (key === "name") list.sort((a, b) => a.name.localeCompare(b.name));
    else if (key === "count") list.sort((a, b) => b.validCount - a.validCount);
    else if (key === "mean") list.sort((a, b) => (b.stat?.mean || 0) - (a.stat?.mean || 0));
    else if (key === "pct") list.sort((a, b) => (b.stat?.pctExpr || 0) - (a.stat?.pctExpr || 0));
    // "median" (default). The median counts the zeros, so a sparse gene ties
    // many groups at 0; those are ordered by mean, then by size.
    else list.sort((a, b) => ((b.stat?.median || 0) - (a.stat?.median || 0))
      || ((b.stat?.mean || 0) - (a.stat?.mean || 0)) || (b.validCount - a.validCount));
    return list;
  },

  _nameOf(value) {
    return this._allGroups?.find(t => t.value === value)?.name || "";
  },

  // Keeps the active grouping's `order` in sync with its CURRENT `selected`
  // set while manual mode is active: survivors keep their existing relative
  // order (never re-sorted), newcomers are appended at the end —
  // alphabetically among themselves when more than one is added in the same
  // action, so the result is deterministic. Only ever called while
  // sortKey==="manual"; automatic modes derive their order fresh from stats
  // every draw instead, so `order` is simply left untouched (and
  // re-snapshotted from what's on screen if the user later switches back to
  // "Manual order" — see the sort dropdown handler). Operates entirely on
  // the ACTIVE descriptor's group state — switching family/resolution keeps
  // each one's order completely independent.
  _syncManualOrder() {
    const gs = this._activeGroupState();
    if (!gs) return;
    const order = gs.order || [];
    const survivors = order.filter(v => gs.selected.has(v));
    const survivorSet = new Set(survivors);
    const newcomers = [...gs.selected].filter(v => !survivorSet.has(v));
    newcomers.sort((a, b) => this._nameOf(a).localeCompare(this._nameOf(b)));
    gs.order = survivors.concat(newcomers);
  },

  _drawChart() {
    if (!this._open || !this._gene || !this._g || !this._allGroups) return;
    const d = this.groupingState.activeDescriptor;
    const wrap = document.querySelector(".violin-chart-wrap");
    const axisCanvas = document.getElementById("violin-axis-canvas");
    const scroll = document.getElementById("violin-scroll");
    const canvas = document.getElementById("violin-canvas");
    if (!wrap || !axisCanvas || !scroll || !canvas || !d) return;

    const existingMsg = wrap.querySelector(".violin-empty-msg");
    const list = this._selectedSorted();
    if (list.length === 0) {
      axisCanvas.style.display = "none"; scroll.style.display = "none";
      if (!existingMsg) {
        const msg = document.createElement("div");
        msg.className = "violin-empty-msg";
        msg.textContent = `No ${d.plural} selected.`;
        wrap.appendChild(msg);
      } else {
        existingMsg.textContent = `No ${d.plural} selected.`;
      }
      return;
    }
    if (existingMsg) existingMsg.remove();
    axisCanvas.style.display = ""; scroll.style.display = "";

    const dpr = window.devicePixelRatio || 1;
    const cssH = Math.max(160, wrap.clientHeight);
    const margin = { top: 12, right: 8, bottom: 78, left: 4 };
    const plotH = cssH - margin.top - margin.bottom;
    const yMax = this._g.logMax || Math.log1p(Math.max(1, this._g.max));
    const isLight = document.body.classList.contains("theme-light");
    const axisColor = isLight ? "#444" : "#999";
    const gridColor = isLight ? "rgba(0,0,0,0.07)" : "rgba(255,255,255,0.07)";
    const textColor = isLight ? "#333" : "#ccc";
    const contrast = isLight ? VIOLIN_NEUTRALS.contrastLight : VIOLIN_NEUTRALS.contrastDark;

    const sy = (v) => margin.top + plotH - (v / yMax) * plotH;

    // -- Y-axis canvas (fixed, outside the horizontally-scrolling area) -----
    const axisCssW = 44;
    axisCanvas.width = axisCssW * dpr; axisCanvas.height = cssH * dpr;
    axisCanvas.style.width = axisCssW + "px"; axisCanvas.style.height = cssH + "px";
    const actx = axisCanvas.getContext("2d"); actx.setTransform(dpr, 0, 0, dpr, 0, 0);
    actx.clearRect(0, 0, axisCssW, cssH);
    actx.strokeStyle = axisColor; actx.lineWidth = 1;
    actx.beginPath(); actx.moveTo(axisCssW - 1, margin.top); actx.lineTo(axisCssW - 1, margin.top + plotH); actx.stroke();
    actx.font = "9px 'JetBrains Mono', monospace"; actx.fillStyle = textColor; actx.textAlign = "right";
    const yStep = yMax <= 3 ? 0.5 : yMax <= 8 ? 1 : yMax <= 20 ? 2 : 5;
    for (let t = 0; t <= yMax + 1e-9; t += yStep) {
      const yy = sy(t);
      actx.beginPath(); actx.moveTo(axisCssW - 4, yy); actx.lineTo(axisCssW - 1, yy); actx.stroke();
      actx.fillText(t % 1 === 0 ? String(t) : t.toFixed(1), axisCssW - 7, yy + 3);
    }
    actx.save(); actx.translate(11, margin.top + plotH / 2); actx.rotate(-Math.PI / 2);
    actx.textAlign = "center"; actx.fillText(this._g.logUnit || "log1p expression", 0, 0);
    actx.restore();

    // -- Violins canvas (inside the scrollable container) -------------------
    const cssW = Math.max(scroll.clientWidth, list.length * this.SLOT_WIDTH);
    canvas.width = cssW * dpr; canvas.height = cssH * dpr;
    canvas.style.width = cssW + "px"; canvas.style.height = cssH + "px";
    const c = canvas.getContext("2d"); c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, cssW, cssH);

    // Horizontal gridlines matching the axis ticks, spanning the full
    // (possibly-scrolled) width.
    c.strokeStyle = gridColor; c.lineWidth = 1;
    for (let t = 0; t <= yMax + 1e-9; t += yStep) {
      const yy = sy(t);
      c.beginPath(); c.moveTo(0, yy); c.lineTo(cssW, yy); c.stroke();
    }

    const slots = [];
    list.forEach((t, i) => {
      const xCenter = i * this.SLOT_WIDTH + this.SLOT_WIDTH / 2;
      const stat = t.stat;
      slots.push({ xCenter, halfSlot: this.SLOT_WIDTH / 2, group: t, stat });
      if (!stat) return;
      const hist = this._histogram(stat, yMax);
      const peak = Math.max(...hist, 1e-9);
      const [r, g2, b] = hexToRgb(t.color);

      // Violin body: left edge bottom→top, right edge top→bottom, mirrored.
      c.beginPath();
      for (let bIdx = 0; bIdx < this.N_BINS; bIdx++) {
        const v0 = (bIdx / this.N_BINS) * yMax;
        const y = sy(v0);
        const hw = (hist[bIdx] / peak) * this.MAX_HALF_WIDTH;
        if (bIdx === 0) c.moveTo(xCenter - hw, y); else c.lineTo(xCenter - hw, y);
      }
      for (let bIdx = this.N_BINS - 1; bIdx >= 0; bIdx--) {
        const v0 = (bIdx / this.N_BINS) * yMax;
        const y = sy(v0);
        const hw = (hist[bIdx] / peak) * this.MAX_HALF_WIDTH;
        c.lineTo(xCenter + hw, y);
      }
      c.closePath();
      c.fillStyle = `rgba(${r},${g2},${b},0.35)`;
      c.fill();
      c.strokeStyle = `rgba(${r},${g2},${b},0.95)`;
      c.lineWidth = 1.25;
      c.stroke();

      // IQR box (neutral, high-contrast) + median line + mean point.
      const boxHalf = this.SLOT_WIDTH * 0.14;
      const yQ1 = sy(stat.q1), yQ3 = sy(stat.q3), yMed = sy(stat.median), yMean = sy(stat.mean);
      c.fillStyle = isLight ? VIOLIN_NEUTRALS.iqrLight : VIOLIN_NEUTRALS.iqrDark;
      c.fillRect(xCenter - boxHalf, Math.min(yQ1, yQ3), boxHalf * 2, Math.max(1, Math.abs(yQ1 - yQ3)));
      c.strokeStyle = contrast; c.lineWidth = 1;
      c.strokeRect(xCenter - boxHalf, Math.min(yQ1, yQ3), boxHalf * 2, Math.max(1, Math.abs(yQ1 - yQ3)));
      c.beginPath(); c.moveTo(xCenter - boxHalf, yMed); c.lineTo(xCenter + boxHalf, yMed);
      c.strokeStyle = contrast; c.lineWidth = 2; c.stroke();
      c.beginPath(); c.arc(xCenter, yMean, 2.6, 0, Math.PI * 2);
      c.fillStyle = contrast; c.fill();
      c.strokeStyle = isLight ? "#fff" : "#000"; c.lineWidth = 1; c.stroke();
    });

    // Rotated group-name labels below the plot area, matching the dot-plot's
    // precedent for long categorical labels (tabs.js _drawDotPlot).
    c.font = "10px 'DM Sans', sans-serif"; c.fillStyle = textColor;
    slots.forEach(s => {
      c.save();
      c.translate(s.xCenter, margin.top + plotH + 6);
      c.rotate(-Math.PI / 4);
      c.textAlign = "right";
      let label = s.group.name;
      while (c.measureText(label).width > 90 && label.length > 3) label = label.slice(0, -2) + "…";
      c.fillText(label, 0, 0);
      c.restore();
    });

    canvas._violinSlots = slots;
    // "+" (EXPORT_ADD.plot): one row per group (n, mean, median, quartiles) as
    // numbers, axis and violins together as the picture, gene and grouping as
    // what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      const popup = document.getElementById("violin-popup");
      EXPORT_ADD.plot(popup, {
        id: "genes.violin", tab: "genes", label: "these violins", slot: ".analysis-popup-head",
        key: () => (this._open && this._gene && this.groupingState.activeGroupingKey) ? `violin:${this._gene}:${this.groupingState.activeGroupingKey}` : null,
        title: () => `Violin · ${this._gene} by ${this.groupingState.activeDescriptor ? (this.groupingState.activeDescriptor.fieldLabel || this.groupingState.activeGroupingKey) : ""}`,
        data: () => {
          const stats = this._computeStats(this._gene, this._g), rows = [];
          const names = new Map((this._allGroups || []).map(g => [g.value, g.name]));
          const gs = this.groupStateByKey.get(this.groupingState.activeGroupingKey);
          const sel = gs && gs.selected;
          for (const [v, st] of stats) {
            if (sel && sel.size && !sel.has(v)) continue;
            rows.push([names.get(v) != null ? names.get(v) : String(v), st.n != null ? st.n : (st.count != null ? st.count : null), st.mean, st.median, st.q1, st.q3]);
          }
          return { tables: [{ name: "violin", columns: ["group", "n", "mean", "median", "q1", "q3"], rows }] };
        },
        picture: () => {
          const ax = document.getElementById("violin-axis-canvas"), vc = document.getElementById("violin-canvas");
          if (!ax || !vc) return vc;
          const out = document.createElement("canvas");
          out.width = ax.width + vc.width; out.height = Math.max(ax.height, vc.height);
          const g = out.getContext("2d");
          g.fillStyle = getComputedStyle(popup).backgroundColor || "#111"; g.fillRect(0, 0, out.width, out.height);
          g.drawImage(ax, 0, 0); g.drawImage(vc, ax.width, 0);
          return out;
        },
        params: () => ({ gene: this._gene, grouping: this.groupingState.activeGroupingKey, groups: this._allGroups ? this._allGroups.length : 0 }),
        state: () => ({ gene: this._gene, family: this.groupingState.activeFamily, grouping: this.groupingState.activeGroupingKey }),
        fields: () => {
          const gs = this._availableGroupings || [];
          const opts = gs.map(d => ({ value: d.key, label: d.label || d.key }));
          return [{ key: "gene", label: "Gene", type: "gene" }].concat(opts.length > 1
            ? [{ key: "grouping", label: "Grouped by", type: "select", options: opts, derive: (st) => { const d = gs.find(g => g.key === st.grouping); return d ? { family: d.family } : {}; } }] : []);
        },
        leave: () => { if (typeof this.close === "function") this.close(); },
        restore: (st) => {
          const ctx = (typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") ? VIEWER._ctx() : null;
          if (!ctx || !st.gene) return;
          this.open(st.gene, ctx);
          if (st.family && typeof this._switchFamily === "function" && this.groupingState.activeFamily !== st.family) this._switchFamily(st.family);
          if (st.grouping && this.groupingState.activeGroupingKey !== st.grouping) {
            this.groupingState.activeGroupingKey = st.grouping;
            this._afterGroupingChanged();
            this._loadGene(st.gene, ctx);
          }
        },
      });
    }
    canvas._violinMargin = margin;
    canvas._violinCssH = cssH;
  },

  // ---- drag / resize (small, scoped to THIS window only) -------------------

  // Drag (title-bar move) and resize both use Pointer Events + pointer capture
  // and route their begin/end through PANEL_INTERACTIONS' shared gesture helper
  // (beginPanelGesture/endPanelGesture), which owns the ONE place that suppresses
  // text selection (body.pv-panel-noselect) and registers the gesture in the
  // manager's global mutex — so the manager's existing window.blur /
  // visibilitychange / dataset-change cleanup ends THIS gesture too, and the
  // "release outside the window" case can never leave selection permanently off.
  // A tiny local fallback keeps the popup usable if the shared manager is absent.
  _beginGesture(kind, dir, cancelFn) {
    const PI = window.PANEL_INTERACTIONS;
    if (PI && PI.beginPanelGesture) return PI.beginPanelGesture("violinPopup", kind, dir, cancelFn);
    document.body.classList.add("pv-panel-noselect");
    if (dir) document.body.classList.add("pv-panel-resizing-" + dir);
    return true;
  },
  _endGesture() {
    const PI = window.PANEL_INTERACTIONS;
    if (PI && PI.endPanelGesture) { PI.endPanelGesture("violinPopup"); return; }
    document.body.classList.remove(
      "pv-panel-noselect", "pv-panel-resizing-horizontal",
      "pv-panel-resizing-vertical", "pv-panel-resizing-diagonal");
  },

  _wireDrag() {
    const popup = document.getElementById("violin-popup");
    const head = popup?.querySelector(".analysis-popup-head");
    if (!head) return;

    const endDrag = () => {
      if (!this._drag) return;
      try { head.releasePointerCapture(this._drag.pointerId); } catch (_) { /* already released */ }
      this._drag = null;
      this._endGesture();
    };

    // Writes one position. The shared panel manager places EVERY floating
    // panel on open through .pv-panel-explicit-position, whose
    // `left/top: var(--pv-*) !important` beats a plain popup.style.left, so
    // inline values written by this drag would never render and the popup
    // could not be moved. So the position goes through the same mechanism;
    // the clamping below stays this window's own rule. Without the manager
    // (or when the class is missing) the inline path is the fallback.
    const moveTo = (left, top) => {
      const PI = window.PANEL_INTERACTIONS;
      if (PI && typeof PI.setUserPosition === "function") { PI.setUserPosition(popup, left, top); return; }
      popup.style.left = left + "px"; popup.style.top = top + "px";
      popup.style.right = "auto";
    };

    head.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (e.target.closest(".analysis-popup-close")) return;
      const rect = popup.getBoundingClientRect();
      moveTo(rect.left, rect.top);
      // The title-bar carries a `move` cursor already (CSS), so no direction class.
      if (!this._beginGesture("drag", null, endDrag)) return;
      this._drag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, left: rect.left, top: rect.top };
      try { head.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
      e.preventDefault();
    });
    window.addEventListener("pointermove", (e) => {
      if (!this._drag || this._drag.pointerId !== e.pointerId) return;
      const dx = e.clientX - this._drag.startX, dy = e.clientY - this._drag.startY;
      let left = this._drag.left + dx, top = this._drag.top + dy;
      left = Math.max(0, Math.min(window.innerWidth - 60, left));
      top = Math.max(0, Math.min(window.innerHeight - 40, top));
      moveTo(left, top);
    });
    window.addEventListener("pointerup", (e) => { if (this._drag && this._drag.pointerId === e.pointerId) endDrag(); });
    window.addEventListener("pointercancel", (e) => { if (this._drag && this._drag.pointerId === e.pointerId) endDrag(); });
    head.addEventListener("lostpointercapture", (e) => { if (this._drag && this._drag.pointerId === e.pointerId) endDrag(); });
  },

  _wireResize() {
    const popup = document.getElementById("violin-popup");
    const handle = document.getElementById("violin-resize-handle");
    if (!handle) return;

    const endResize = () => {
      if (!this._resize) return;
      try { handle.releasePointerCapture(this._resize.pointerId); } catch (_) { /* already released */ }
      this._resize = null;
      this._endGesture();
    };

    handle.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      if (!this._beginGesture("resize", "diagonal", endResize)) return;
      // Own size => own position: from here on the panel no longer follows
      // the shared right/top anchor (the same rule as the shared resize path
      // in panelInteractions.js).
      const PI = window.PANEL_INTERACTIONS;
      if (PI && typeof PI.markUserPositioned === "function") PI.markUserPositioned(popup);
      this._resize = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, w: popup.offsetWidth, h: popup.offsetHeight };
      try { handle.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
      e.preventDefault(); e.stopPropagation();
    });
    window.addEventListener("pointermove", (e) => {
      if (!this._resize || this._resize.pointerId !== e.pointerId) return;
      const rect = popup.getBoundingClientRect();
      let w = this._resize.w + (e.clientX - this._resize.startX);
      let h = this._resize.h + (e.clientY - this._resize.startY);
      w = Math.max(this.MIN_POPUP_W, Math.min(window.innerWidth - rect.left - 8, w));
      h = Math.max(this.MIN_POPUP_H, Math.min(window.innerHeight - rect.top - 8, h));
      popup.style.width = w + "px"; popup.style.height = h + "px";
      if (this._open) this._drawChart();
    });
    window.addEventListener("pointerup", (e) => { if (this._resize && this._resize.pointerId === e.pointerId) endResize(); });
    window.addEventListener("pointercancel", (e) => { if (this._resize && this._resize.pointerId === e.pointerId) endResize(); });
    handle.addEventListener("lostpointercapture", (e) => { if (this._resize && this._resize.pointerId === e.pointerId) endResize(); });
  },

  _wireTooltip() {
    const canvas = document.getElementById("violin-canvas");
    const tooltip = document.getElementById("violin-tooltip");
    if (!canvas || !tooltip) return;
    canvas.addEventListener("mousemove", (e) => {
      // While a reorder-drag is armed, the ghost/insertion-marker overlay
      // (see _wireReorder) is the only feedback that should be visible —
      // suppress the ordinary hover tooltip entirely so it can't show a
      // stale/unrelated slot's stats mid-drag.
      if (this._reorderDrag && this._reorderDrag.armed) { tooltip.style.display = "none"; return; }
      const slots = canvas._violinSlots;
      if (!slots || !slots.length) { tooltip.style.display = "none"; return; }
      const rect = canvas.getBoundingClientRect();
      const mx = (e.clientX - rect.left) * (canvas.width / rect.width) / (window.devicePixelRatio || 1);
      const my = (e.clientY - rect.top) * (canvas.height / rect.height) / (window.devicePixelRatio || 1);
      const margin = canvas._violinMargin || { top: 12, bottom: 78 };
      let found = null;
      for (const s of slots) {
        if (Math.abs(mx - s.xCenter) <= s.halfSlot && my >= margin.top && my <= (canvas._violinCssH - margin.bottom)) { found = s; break; }
      }
      // Grab cursor whenever hovering a draggable violin (has data to grab),
      // default cursor otherwise — never overridden here while actively
      // dragging (violin-dragging's CSS rule takes over via the class).
      canvas.style.cursor = (found && found.stat) ? "grab" : "default";
      if (!found || !found.stat) { tooltip.style.display = "none"; return; }
      const st = found.stat;
      tooltip.innerHTML =
        `<b>${escapeHtml(this._gene)}</b> · ${escapeHtml(found.group.name)}<br>` +
        `${fmtNum(st.validCount)} cells · ${fmtNum(st.exprCount)} expressing (${st.pctExpr.toFixed(1)}%)` +
        `${this._sampleText() ? ` · ${this._sampleText()}` : ""}<br>` +
        `mean ${st.mean.toFixed(2)} · median ${st.median.toFixed(2)}<br>` +
        `Q1 ${st.q1.toFixed(2)} · Q3 ${st.q3.toFixed(2)}`;
      tooltip.style.display = "block";
      // Position near the cursor, clamped to stay fully within the viewport
      // (this chart's tooltip requirement is stricter than the volcano/dot-
      // plot tooltips it's modeled on, neither of which clamp).
      const popup = document.getElementById("violin-popup");
      const pRect = popup.getBoundingClientRect();
      let left = e.clientX - pRect.left + 12, top = e.clientY - pRect.top + 12;
      const tw = tooltip.offsetWidth || 180, th = tooltip.offsetHeight || 80;
      if (pRect.left + left + tw > window.innerWidth - 8) left = e.clientX - pRect.left - tw - 12;
      if (pRect.top + top + th > window.innerHeight - 8) top = e.clientY - pRect.top - th - 12;
      tooltip.style.left = Math.max(4, left) + "px";
      tooltip.style.top = Math.max(4, top) + "px";
    });
    canvas.addEventListener("mouseleave", () => { tooltip.style.display = "none"; });
  },

  // ---- manual drag-to-reorder (canvas only — scoped away from the popup's
  // own title-bar drag, see _wireDrag, purely by DOM structure: .analysis-
  // popup-head is not an ancestor of #violin-canvas, so a pointerdown here
  // can never bubble into that handler) ---------------------------------
  //
  // Deliberately a lightweight DOM overlay (a small floating "ghost" chip +
  // a thin insertion-marker line), NOT a canvas redraw, while the drag is in
  // progress — the real _drawChart() (histograms, box/median/mean, per-
  // violin normalization) only runs ONCE, on pointer release, so no
  // expensive full statistical recomputation happens during the gesture
  // itself. Reordering acts on encoded `value`s throughout (read
  // from canvas._violinSlots, the same per-draw hit-test cache _wireTooltip
  // already relies on) — never on label text — so duplicate/renamed labels
  // can't move the wrong violin, and it always writes into the ACTIVE
  // descriptor's OWN group state (never a different grouping's).
  _wireReorder() {
    const canvas = document.getElementById("violin-canvas");
    const ghost = document.getElementById("violin-drag-ghost");
    const marker = document.getElementById("violin-drag-marker");
    if (!canvas || !ghost || !marker) return;
    const THRESHOLD_PX = 6; // matches the click-vs-drag threshold used elsewhere (e.g. viewer.js's CLICK_MOVE_THRESHOLD_PX)

    const canvasX = (e) => {
      const rect = canvas.getBoundingClientRect();
      return (e.clientX - rect.left) * (canvas.width / rect.width) / (window.devicePixelRatio || 1);
    };
    const slotIndexAt = (mx) => {
      const slots = canvas._violinSlots;
      if (!slots) return null;
      for (let i = 0; i < slots.length; i++) {
        if (Math.abs(mx - slots[i].xCenter) <= slots[i].halfSlot) return i;
      }
      return null;
    };

    canvas.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return; // primary button only
      const listIdx = slotIndexAt(canvasX(e));
      if (listIdx == null) return;
      const slots = canvas._violinSlots;
      const grabbed = slots[listIdx].group; // {value, name, color, ...} — identity is `.value`, never the label
      const list = slots.map(s => s.group);
      this._reorderDrag = {
        pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, armed: false,
        grabbed,
        reduced: list.slice(0, listIdx).concat(list.slice(listIdx + 1)), // every OTHER currently-displayed group, in their existing relative order
        targetGap: listIdx,
      };
      // NOT capturing pointer events yet — an unarmed pointerdown must still
      // let an ordinary click (e.g. on the checklist) work normally if the
      // user releases without moving; capture happens only once armed below.
    });

    canvas.addEventListener("pointermove", (e) => {
      const d = this._reorderDrag;
      if (!d || d.pointerId !== e.pointerId) return;
      if (!d.armed) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < THRESHOLD_PX) return;
        d.armed = true;
        try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* already released/invalid — drag still works via canvas-scoped listeners */ }
        canvas.classList.add("violin-dragging");
        document.body.classList.add("violin-noselect");
        const tooltip = document.getElementById("violin-tooltip");
        if (tooltip) tooltip.style.display = "none";
        ghost.style.display = "flex";
        marker.style.display = "block";
        ghost.innerHTML = `<span class="violin-drag-ghost-swatch" style="background:${d.grabbed.color}"></span><span>${escapeHtml(d.grabbed.name)}</span>`;
      }
      const cssW = canvas.width / (window.devicePixelRatio || 1);
      // Clamped so the ghost/insertion point can never leave the plot area,
      // even if the pointer (which pointer capture lets travel anywhere on
      // screen) is dragged far outside the canvas.
      const mx = Math.max(0, Math.min(cssW, canvasX(e)));
      const gap = Math.max(0, Math.min(d.reduced.length, Math.round(mx / this.SLOT_WIDTH)));
      d.targetGap = gap;
      const margin = canvas._violinMargin || { top: 12, bottom: 78 };
      const cssH = canvas._violinCssH || (margin.top + margin.bottom + 100);
      ghost.style.left = mx + "px";
      ghost.style.top = (margin.top + 6) + "px";
      marker.style.left = (gap * this.SLOT_WIDTH) + "px";
      marker.style.top = margin.top + "px";
      marker.style.height = Math.max(0, cssH - margin.top - margin.bottom) + "px";
    });

    const finish = (e) => {
      const d = this._reorderDrag;
      if (!d || (e.pointerId != null && d.pointerId !== e.pointerId)) return;
      this._reorderDrag = null;
      canvas.classList.remove("violin-dragging");
      document.body.classList.remove("violin-noselect");
      ghost.style.display = "none";
      marker.style.display = "none";
      if (!d.armed) return; // released without exceeding the threshold — an ordinary click, not a reorder
      const gs = this._activeGroupState();
      if (!gs) return;
      const finalList = d.reduced.slice(0, d.targetGap).concat([d.grabbed]).concat(d.reduced.slice(d.targetGap));
      gs.order = finalList.map(t => t.value);
      gs.sortKey = "manual";
      const sel = document.getElementById("violin-sort");
      if (sel) sel.value = "manual";
      this._drawChart(); // single real redraw — the only one for the whole gesture
    };
    // pointerup AND pointercancel both resolve the drag (release outside the
    // plot, or an OS/browser-cancelled gesture, must never leave the UI
    // stuck mid-drag) — pointer capture (once armed) guarantees both are
    // delivered to this canvas regardless of where the cursor ends up.
    canvas.addEventListener("pointerup", finish);
    canvas.addEventListener("pointercancel", finish);
  },
};
