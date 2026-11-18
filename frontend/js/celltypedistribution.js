// PointillViz — Cell-Type Distribution (Stats tab).
//
// One module holds the state, the markup, the renderer, the handlers and the
// lifecycle of the panel.
//
// ---------------------------------------------------------------------------
// THE TOOLS CONTRACT HERE IS DELIBERATELY DIFFERENT
// ---------------------------------------------------------------------------
// Colocalization, Marker Dot Plot and Niche Enrichment open as a FLOATING panel
// from the Tools tab. Cell-Type Distribution must NOT. Its Tools entry is:
//
//     activate Stats  ->  dock into Stats if needed  ->  scroll there  ->  focus
//
// and nothing else. Undocking stays a manual act through the panel's own
// controls. openInStats() keeps this contract instead of copying the
// Marker/Niche flow — see openInStats().
//
// ---------------------------------------------------------------------------
// ONE STABLE INSTANCE
// ---------------------------------------------------------------------------
// The panel element is created once per dataset and afterwards only MOVED
// (appendChild) when Stats is rebuilt under the same dataset. No second
// innerHTML, no second handler set, no recount just because the host changed.
//
// TABS.build() wipes #tab-panels wholesale on a dataset switch, so a rebuild
// under the SAME dataset does not occur through that path. The move branch is
// still what makes the instance stable rather than incidentally single, and
// it is the branch a docked/undocked panel relies on.

const CELL_TYPE_DISTRIBUTION = {
  // Rows are counted and sorted ONCE per dataset (cached in _data); the
  // Top-25 / All toggle only re-slices them, so switching modes can never
  // recount cells or shift a percentage.
  TOP_N: 25,

  _panelEl: null,        // the one stable instance, or null
  _datasetName: null,    // which dataset _panelEl belongs to
  _data: null,           // { rows (full, sorted desc), total, max }
  _dsKey: "",            // key _modes is read/written under for this dataset
  _sources: null,        // identity of the inputs _data was computed from
  _dockCtl: null,        // the ONE DOCKABLE_PANELS controller for this panel
  _hiddenForViewExit: false,  // a FLOATING panel hidden by leaving the viewer

  // Map<datasetName, "top"|"all"> — in-memory only, never localStorage, and
  // deliberately NOT cleared by resetForDatasetSwitch(): returning to a dataset
  // restores the display mode it was last left in. It is the one piece of
  // state that outlives the panel it belongs to.
  _modes: new Map(),

  // -----------------------------------------------------------------------
  // Availability. The same rule the Tools launcher gate and the Stats host
  // share, so a card can never offer a distribution the panel cannot draw.
  // -----------------------------------------------------------------------
  isAvailable(ctx) {
    if (!ctx || !ctx.meta || !ctx.fields) return false;
    const levels = ctx.meta.cell_types || [];
    const arr = ctx.fields.cell_type_idx;
    if (!levels.length || !arr || arr.length !== ctx.meta.n_cells) return false;
    // Bounded early-exit scan: a distribution is meaningful as soon as one
    // cell has a valid, non-missing category assignment.
    const missing = ctx.meta.cell_type_missing_idx ?? 255;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v !== missing && v >= 0 && v < levels.length) return true;
    }
    return false;
  },

  // -----------------------------------------------------------------------
  // The inputs that DETERMINE the drawn result, by identity. A stable
  // reference check, never a deep copy or a content comparison:
  //   fields.cell_type_idx  the counts themselves
  //   meta.cell_types       which types exist, and their order
  //   meta.cell_type_colors the per-type bar colour
  //   meta.n_cells          decides availability against the column's length
  // Nothing else feeds a row, a percentage, a width or a colour, so nothing
  // else belongs here.
  //
  // cell_type_colors is MUTATED IN PLACE by the colour picker, so a colour
  // change keeps this reference and does not force a recompute: the bars
  // pick up a new colour on the next rebuild, not immediately.
  // -----------------------------------------------------------------------
  _sourcesOf(ctx) {
    const meta = (ctx && ctx.meta) || {};
    const fields = (ctx && ctx.fields) || {};
    return {
      arr: fields.cell_type_idx || null,
      types: meta.cell_types || null,
      colors: meta.cell_type_colors || null,
      nCells: meta.n_cells,
    };
  },

  _sameSources(ctx) {
    const a = this._sources, b = this._sourcesOf(ctx);
    return !!a && a.arr === b.arr && a.types === b.types
      && a.colors === b.colors && a.nCells === b.nCells;
  },

  // -----------------------------------------------------------------------
  // Mount. Four cases:
  //   new dataset (or nothing yet)    → drop the old generation, build one
  //                                     instance, wire it once, compute once
  //   same dataset, same sources      → MOVE the instance if the host changed
  //                                     and stop. No innerHTML, no re-wiring,
  //                                     no recount: rows and mode survive.
  //   same dataset, NEW sources       → keep the instance, recompute and
  //                                     re-render into it. Reloading the same
  //                                     dataset name hands over fresh arrays,
  //                                     and reusing the old rows would show
  //                                     counts that belong to data no longer
  //                                     loaded. The stored top/all mode is
  //                                     dataset state, not data state, so it
  //                                     is kept.
  //   same dataset, same host, same sources → no-op
  // -----------------------------------------------------------------------
  mount(hostEl, ctx) {
    if (!hostEl) return;
    const datasetName = (ctx && ctx.meta && ctx.meta.name) || null;
    if (this._panelEl && this._datasetName === datasetName) {
      // The controller owns every location change from creation onwards. Docked
      // it MOVES the same instance into the rebuilt host; floating it only
      // records the new dock target and leaves the panel where the user put it.
      this.setDockHost(hostEl);
      if (this._sameSources(ctx)) return;
      this._applyData(ctx);
      return;
    }
    this.resetForDatasetSwitch();
    this._datasetName = datasetName;
    this._dsKey = (ctx && ctx.meta && ctx.meta.name) || "";

    const panelEl = document.createElement("div");
    panelEl.id = "cell-type-distribution-panel";
    // .pv-panel-chrome is the PERMANENT half of the shared panel chrome and
    // stays on the element in both locations; the floating half
    // (.pv-panel-floating) is toggled exclusively by the dock controller.
    panelEl.className = "celltype-distribution-panel pv-panel-chrome";
    // A real <header> and a DIRECT child of the panel, because
    // PANEL_INTERACTIONS picks its drag handle with `:scope > header` — that is
    // what makes the shared manager drag the floating panel by exactly this row
    // and nothing else (not the toggle, not the bars).
    panelEl.innerHTML = `
      <header class="ct-header pv-panel-header">
        <h4 class="celltype-distribution-heading pv-panel-title" tabindex="-1" style="font-family:var(--font-mono); font-size:10px; letter-spacing:0.08em; text-transform:uppercase; color:var(--text-primary); margin:8px 0 4px">Cell-Type Distribution</h4>
        <span class="ct-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="ct-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn ct-undock" aria-label="Open Cell-Type Distribution as a floating panel" title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn ct-dock" aria-label="Dock Cell-Type Distribution in Stats" title="Dock in Stats">⇤</button>
        </div>
      </header>
      <div class="ct-body pv-panel-body">
        <div class="ct-controls"></div>
        <div class="ct-bars"></div>
      </div>`;
    hostEl.appendChild(panelEl);
    this._panelEl = panelEl;
    this._dockCtl = this._createDockController(panelEl, hostEl);
    this._enableDockGestures(this._dockCtl);
    this._wireDockButtons(panelEl);
    this._applyData(ctx);
  },

  // -----------------------------------------------------------------------
  // Drag-out-to-undock, drop-to-dock and the inline placeholder all come from
  // the shared controller. This module implements NO pointer handling of its
  // own; it only describes WHERE a drag may start and what the placeholder
  // says. Everything else — the 6px movement threshold, primary-button-only,
  // the pointer-capture handover across the reparent, and the abort paths
  // (pointercancel, lost capture, window blur, hidden tab) — is generic and
  // already covered there.
  //
  // The grabbable surface is the HEADER only, like Colocalization, Marker Dot
  // Plot and Niche Enrichment. That is what keeps the Display toggle, the bar
  // rows, the labels and the scroller from ever starting a gesture: they are
  // not inside the drag surface at all. The generic non-drag baseline already
  // covers `button`, so the undock/dock buttons cannot start one either;
  // .ct-header-actions is named anyway so the padding AROUND those buttons is
  // excluded too, matching how Niche Enrichment states it.
  // -----------------------------------------------------------------------
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".ct-header"),
      floatingHandle: ".ct-header",
      nonDragSelector: ".ct-header-actions",
      placeholder: {
        message: "Cell-Type Distribution is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Cell-Type Distribution here",
        ariaLabel: "Dock the Cell-Type Distribution panel back into the Stats tab",
      },
    });
  },

  // Window controls. Wired ONCE per panel instance; a location change never
  // re-runs this. Each stops propagation so a click can never reach the header
  // drag. Their VISIBILITY is the controller's job (syncDom toggles `hidden`),
  // which is why this only adds behaviour and never touches display state.
  _wireDockButtons(panelEl) {
    const un = panelEl.querySelector(".ct-undock");
    const dk = panelEl.querySelector(".ct-dock");
    if (un) un.addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    if (dk) dk.addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
  },

  // -----------------------------------------------------------------------
  // The ONE dock controller. Responsibility split, as for the other panels:
  // the CONTROLLER owns the docked/floating state, the reparenting, the
  // .pv-panel-floating class, [data-no-drag] while docked and the two buttons'
  // visibility; PANEL_INTERACTIONS owns drag, the corner handles, clamping,
  // the shared default placement and the shared z-order; this module owns only
  // the counting, the renderer and the toggle.
  //
  // No relayout hook is needed: the bars are ordinary DOM in a scrolling body,
  // so a location change needs no redraw and can never trigger a recompute.
  // afterLocationChange exists solely to clear the view-exit hide when the
  // panel comes back to Stats.
  // -----------------------------------------------------------------------
  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: "cellTypeDistribution",
      panel: panelEl,
      dockHost: hostEl,
      // floatHost omitted — the shared default (document.body) is the same
      // layer every other analysis panel resolves against.
      undockButton: ".ct-undock",
      dockButton: ".ct-dock",
      hooks: {
        afterLocationChange: ({ floating }) => {
          // Docking returns the panel to Stats content, where a leftover
          // display:none from a view exit would blank an ordinary section.
          // _clearViewExitHide() also syncs the right lane, so that branch must
          // not sync a second time. Undocking claims the lane here. Exactly one
          // sync either way.
          if (!floating) this._clearViewExitHide();
          else this._syncRightLane();
        },
      },
    });
  },

  // ---- thin delegations to the controller -------------------------------
  // Deliberately thin: there is exactly ONE dock state, and it lives in the
  // controller. This module never keeps a second copy of it.
  isFloating() { return !!(this._dockCtl && this._dockCtl.isFloating()); },
  undock() { return !!(this._dockCtl && this._dockCtl.undock()); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },
  bringToFront() { return !!(this._dockCtl && this._dockCtl.bringToFront()); },

  // Floating AND not hidden by a view exit — what "the user can see it right
  // now" means for callers outside this module.
  isFloatingVisible() { return this.isFloating() && !this._hiddenForViewExit; },

  // Hands a rebuilt Stats host to the controller. Docked, it MOVES the same
  // instance there; floating, it only records the new dock target. Never
  // rebuilds, never recomputes.
  setDockHost(hostEl) {
    if (!hostEl || !this._dockCtl) return false;
    return this._dockCtl.setDockHost(hostEl);
  },

  // ---- view lifecycle ---------------------------------------------------
  // Leaving the Spatial Workspace hides a FLOATING panel; a DOCKED one is
  // ordinary Stats content that the .view cascade already hides, and blanking
  // it with display:none would damage the section. The registry selector is
  // state-qualified to .pv-panel-floating for exactly that reason.
  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    this._syncRightLane();
    return true;
  },

  // The counterpart, used by docking and by the Tools entry. Idempotent.
  _clearViewExitHide() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
    this._syncRightLane();
  },

  // Right lane: a VISIBLE floating panel reserves space on the right of the
  // cell viewer; a docked or view-exit-hidden one must not. The rule itself
  // lives in VIEWER.RIGHT_LANE_PANELS (this panel's entry is state-qualified
  // to .pv-panel-floating), and the recompute is VIEWER._syncRightLane() —
  // there is no second lane implementation here and no observer of our own.
  //
  // The shared MutationObserver only watches elements that exist when the
  // viewer initialises; this panel is created later, with the Stats tab, so
  // every state change calls this explicitly — exactly as MARKER_DOTPLOT and
  // NICHE_ENRICHMENT do. Always AFTER the DOM/class/visibility change, never
  // before, or the lane would be computed from the previous state.
  _syncRightLane() {
    if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
  },

  focus() {
    const h = this._panelEl
      && this._panelEl.querySelector(".celltype-distribution-heading");
    if (!h) return false;
    requestAnimationFrame(() => h.focus({ preventScroll: true }));
    return true;
  },

  // The ONE path from a ctx to what the panel shows. Used by the initial build
  // and by a same-name reload alike, so those two can never drift apart.
  // Rewriting .ct-controls drops the previous buttons together with their
  // listeners, so a recompute cannot leave a second handler behind — and a
  // dataset that fell to TOP_N or fewer types loses the toggle rather than
  // keeping stale buttons.
  _applyData(ctx) {
    const panel = this._panelEl;
    if (!panel) return;
    this._sources = this._sourcesOf(ctx);
    panel.querySelector(".ct-controls").innerHTML = "";
    if (!this.isAvailable(ctx)) {
      // No orphan instance and no console noise on a dataset without cell
      // types: the panel exists, states why it is empty, and owns nothing else.
      panel.querySelector(".ct-bars").innerHTML =
        "<p class='muted'>No cell types in this dataset.</p>";
      this._data = null;
      return;
    }
    this._compute(ctx);
    this._buildControls();
    this._render(this._mode());
  },

  // -----------------------------------------------------------------------
  // The ONE compute path. Counts every validly assigned cell once and sorts
  // the full list; the renderer decides only how many rows to emit.
  // -----------------------------------------------------------------------
  _compute(ctx) {
    const counts = new Uint32Array(ctx.meta.cell_types.length);
    const arr = ctx.fields.cell_type_idx;
    const missing = ctx.meta.cell_type_missing_idx ?? 255;
    for (let i = 0; i < arr.length; i++) {
      const v = arr[i];
      if (v !== missing && v < counts.length) counts[v]++;
    }
    const max = Math.max(1, ...counts);
    // Denominator is the full valid population (every assigned cell,
    // v !== missing above) — the same population the bars themselves encode —
    // not just the top-25 rows actually rendered below, so a percentage
    // stays a true share of the distribution even if a dataset has more
    // than 25 cell types and some rows are cut from the list.
    const total = counts.reduce((a, b) => a + b, 0);
    // Every DEFINED cell type, sorted by descending count — including any
    // with zero cells. The Top-25 cut is applied by the renderer, not here,
    // so both display modes share one already-counted, already-sorted list.
    const rows = ctx.meta.cell_types
      .map((t, i) => ({ t, c: counts[i], col: ctx.meta.cell_type_colors[t] || "#888" }))
      .sort((a, b) => b.c - a.c);
    this._data = { rows, total, max };
  },

  // Per-dataset display mode. A dataset never seen before (and any dataset
  // whose stored key is gone) falls back to Top 25. With TOP_N or fewer
  // defined cell types both options render an identical list, so the mode is
  // pinned to "top" — which shows every row anyway.
  _mode() {
    if (!this._data) return "top";
    if (this._data.rows.length <= this.TOP_N) return "top";
    return this._modes.get(this._dsKey) === "all" ? "all" : "top";
  },

  // The ONE event path: the two display buttons. Built only when the toggle
  // would actually change what is shown, so a small dataset gets no noise.
  // The container is cleared by _applyData before this runs, so this only ever
  // adds handlers to buttons it created in the same call.
  _buildControls() {
    const panel = this._panelEl;
    if (!panel || !this._data || this._data.rows.length <= this.TOP_N) return;
    panel.querySelector(".ct-controls").innerHTML = `
      <div class="ct-display-row">
        <span class="ct-display-lbl">Display</span>
        <div class="ct-display" role="group" aria-label="Cell-type distribution display">
          <button type="button" class="btn-mini ct-display-btn" data-ct-mode="top" aria-pressed="false">Top ${this.TOP_N}</button>
          <button type="button" class="btn-mini ct-display-btn" data-ct-mode="all" aria-pressed="false">All cell types</button>
        </div>
      </div>
      <p class="muted ct-display-status"></p>`;
    panel.querySelectorAll(".ct-display-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const m = btn.dataset.ctMode;
        this._modes.set(this._dsKey, m);
        this._render(m);
      });
    });
  },

  // -----------------------------------------------------------------------
  // The ONE renderer — both display modes and the initial build go through
  // here. It never touches the cell counts: it reads the list cached by
  // _compute() and decides only HOW MANY of those rows to emit. The
  // percentage denominator stays `total` (all validly assigned cells) in both
  // modes, so a given cell type shows exactly the same count, percentage,
  // colour and bar width whether it is displayed among the top 25 or among
  // all of them.
  //
  // .stats-bar / .stats-bar--pct are SHARED with the Sections block above.
  // -----------------------------------------------------------------------
  _render(mode) {
    const panel = this._panelEl;
    const host = panel && panel.querySelector(".ct-bars");
    const data = this._data;
    if (!host || !data) return;
    // "+" (EXPORT_ADD.plot): the counts as a table, the bars as a picture,
    // Top-N / all as what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      EXPORT_ADD.plot(panel, {
        id: "stats.celltype_distribution", tab: "stats", provider: "table.cell_type_distribution", label: "this distribution",
        key: () => this._data ? `ctd:${this._dsKey}:${this._mode()}:${this._data.total}` : null,
        title: () => `Cell-type distribution · ${this._mode() === "all" ? "all types" : `top ${this.TOP_N}`}`,
        data: () => ({ providers: [{ id: "table.cell_type_distribution" }] }),
        picture: () => panel.querySelector(".ct-bars"),
        params: () => ({ display: this._mode(), types: this._data.rows.length, cells: this._data.total }),
        state: () => ({ mode: this._mode() }),
        // The parameter window embeds this very panel (the Top-N/all
        // buttons, the bars) — see exportParams.js's embedDockablePanel.
        dockKey: "cellTypeDistribution",
        restore: (st) => {
          if (st.mode) { this._modes.set(this._dsKey, st.mode); this._render(st.mode); }
          panel.querySelectorAll(".ct-display-btn").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.ctMode === st.mode)));
          if (panel.scrollIntoView) panel.scrollIntoView({ block: "start" });
        },
      });
    }
    const showAll = mode === "all";
    const { total, max } = data;
    const rows = showAll ? data.rows : data.rows.slice(0, this.TOP_N);
    host.innerHTML = rows.map(r => {
      const pct = total > 0 ? (r.c / total * 100).toFixed(1) : "0.0";
      // The label ellipsises when the panel is narrow, so the full name is
      // carried as a title. Layout-neutral in both locations — it adds a
      // tooltip and changes nothing that is drawn.
      const full = String(r.t).replace(/&/g, "&amp;").replace(/"/g, "&quot;")
        .replace(/</g, "&lt;").replace(/>/g, "&gt;");
      return `
        <div class="stats-bar stats-bar--pct">
          <div class="lbl" title="${full}"><span class="swatch" style="display:inline-block;width:9px;height:9px;background:${r.col};border-radius:2px;margin-right:6px"></span>${r.t}</div>
          <div class="v">${fmtCells(r.c)}, ${pct}%</div>
          <div class="bar" style="grid-column:1/-1; background:var(--bg-card); height:6px; border-radius:1px; overflow:hidden"><div style="width:${r.c/max*100}%;height:100%;background:${r.col}"></div></div>
        </div>`;
    }).join("");
    // Toggle state — absent for datasets small enough that it was never built.
    panel.querySelectorAll(".ct-display-btn").forEach(btn => {
      const on = btn.dataset.ctMode === mode;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    const status = panel.querySelector(".ct-display-status");
    if (status) status.textContent = showAll
      ? `Showing all ${data.rows.length} cell types`
      : `Showing ${rows.length} of ${data.rows.length} cell types`;
    // The counts are of the cells the browser holds: on an atlas below Full
    // Detail a sample, said above the bars. Nothing is added otherwise.
    const sample = typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function" ? ATLAS.sampleText() : "";
    let note = panel.querySelector(".ct-sample");
    if (sample) {
      if (!note) {
        note = document.createElement("p");
        note.className = "muted ct-sample";
        note.style.cssText = "font-size:var(--fs-10); margin:2px 0 4px";
        host.parentNode.insertBefore(note, host);
      }
      note.textContent = `${fmtCells(total)} cells counted · ${sample}`;
    } else if (note) {
      note.remove();
    }
  },

  // -----------------------------------------------------------------------
  // Tools entry. See the contract note at the top of this file: this reveals
  // and focuses the panel where it already is. It must NEVER open a floating
  // panel, and it docks a floating panel back into Stats rather than leave
  // it out. Caller activates the Stats tab first (that is what mounts the
  // panel on a first visit).
  //
  // No recompute: the rows are already cached, so a repeated Tools click is a
  // scroll and a focus, nothing more.
  // -----------------------------------------------------------------------
  openInStats(ctx) {
    if (!this.isAvailable(ctx)) return false;
    const heading = this._panelEl
      && this._panelEl.querySelector(".celltype-distribution-heading");
    if (!heading) return false;
    // A floating panel is DOCKED BACK — never left floating, never raised in
    // place, and its floating position is deliberately not restored. dock()
    // reparents the same instance and, through afterLocationChange, clears the
    // view-exit hide AND releases the right lane. It returns false when the
    // panel is already docked, and only then does this have to do that work
    // itself — so the lane is recomputed exactly once per Tools click.
    if (!this.dock()) this._clearViewExitHide();
    heading.scrollIntoView({ block: "start", behavior: "smooth" });
    this.focus();
    return true;
  },

  // -----------------------------------------------------------------------
  // Teardown. Removes the instance and every piece of transient state that
  // belongs to the dataset being left. `_modes` survives on purpose — see the
  // note on the field.
  // -----------------------------------------------------------------------
  // Controller FIRST, then the DOM and the module state: disposing the
  // controller releases the panel's explicit size/position and removes its
  // registry slot while that slot still belongs to it. Removing the element
  // first would leave the controller holding a detached node.
  destroy() {
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
    if (this._panelEl && this._panelEl.parentNode) {
      this._panelEl.parentNode.removeChild(this._panelEl);
    }
    this._panelEl = null;
    this._datasetName = null;
    this._data = null;
    this._dsKey = "";
    this._sources = null;
    this._hiddenForViewExit = false;
    // The floating instance is gone; release the lane unless another
    // right-lane panel is still visible.
    this._syncRightLane();
  },

  // Called from the ONE central dataset-switch cleanup block in atlas.js,
  // alongside the other modules' resets. Registering there (rather than
  // relying on the next mount) also covers the case where the NEW dataset has
  // no cell types: Stats then mounts an empty-state panel, and without this
  // the previous dataset's rows would be what the reader sees first.
  resetForDatasetSwitch() { this.destroy(); },
};
