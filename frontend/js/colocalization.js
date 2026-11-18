// =========================================================================
// Colocalization Matrix (frontend)
// =========================================================================
// The markup, the KNN/Radius controls, the /api/colocalize request, the
// status/error line, the canvas heatmap with its tooltip and click-to-flash
// interaction, and the interactive viewer neighborhood preview all live here
// as ONE unit. tabs.js keeps only the availability rule, an empty
// `.colocalization-block` host, the mount call, the Stats tab activation and
// the Tools-launcher delegation.
//
// The module is a single long-lived instance: it owns exactly one panel
// element, one neighborhood-pick handler, one debounce timer and one compute
// generation at a time, and it tears all four down on a dataset switch. The
// panel element is REPARENTABLE — tabs.js's `.colocalization-block` is only a
// host, and a Stats rebuild moves the same instance rather than recreating
// it, which is what keeps the controls and a computed heatmap alive.
// The instance is attached to the shared DOCKABLE_PANELS controller: it can
// be undocked into the common floating layer, dragged, resized and re-docked
// into its exact Stats position through the two header buttons, with the
// computed heatmap, controls, status and canvas surviving every move. The
// dock/undock state machine, the reparenting and the PANEL_INTERACTIONS
// coupling all live in the controller — this module implements no pointer
// handlers, no positioning and no z-order of its own.
//
// THE LADDER. Compute asks /api/colocalize_ladder for the matrix at EVERY k
// (or radius) the slider can reach, from one neighbour search — each rung
// exactly the matrix /api/colocalize returns there. Dragging K or the radius
// then only INDEXES that ladder: the heatmap, the per-pair curve with its
// playhead, the info line and the reference cell's outline follow on the next
// animation frame, and no request is sent per tick. The slider is laid out on
// the rungs, so it can only stop where the numbers are exact. The reference
// cell's neighbours are fetched once at the top of the slider and sliced per
// frame the same way (a smaller k is a prefix, a smaller radius a cut).
//
// In an atlas the matrix is computed over the sections shown, every cell of
// them, whatever Detail the viewer draws (the requests carry ATLAS.tag), each
// cell's neighbours found within its own section; the status line says which
// sections. A change of the sections shown drops the matrix and, once one was
// asked for, computes it again (onCompositionChanged). The reference cell's
// outline is the one exception: it is drawn on the viewer's own cells.
//
// Compute stays a click rather than firing when the panel opens: Stats mounts
// this panel on every visit, a ladder costs real server CPU, and every ladder
// is written to coloc_cache/ where the Assistant's Analysis Ledger presents it
// as something the user computed. Once asked for, a ladder reloads by itself
// when the mode or max distance changes (one request).
//
// Globals used, all already loaded before this file: apiJSON (util.js),
// viridis (colors.js), flashCellType (tabs.js), VIEWER (viewer.js),
// SCALE_SCRUB (scaleScrub.js).
// =========================================================================
// Registry key of this module's ONE dockable panel. DOCKABLE_PANELS keys on
// it, so creating a controller again for the same panel disposes the previous
// one instead of leaving two behind.
const COLOCALIZATION_DOCK_KEY = "colocalization";

// Cell-type names are dataset text; the tooltip is HTML.
function escapeHtmlLocal(v) {
  return String(v ?? "").replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

const COLOCALIZATION = {
  // ---- Lifecycle state ---------------------------------------------------
  // THE panel instance: one element, created once per dataset, owned by this
  // module. Everything the user can interact with lives inside it — controls,
  // status line, computed heatmap. It is never rebuilt while the dataset
  // stays the same; it is only ever MOVED between hosts with appendChild(),
  // which preserves DOM state, form values, listeners and the canvas bitmap.
  // Authoritative: the Tools launcher resolves the panel through this
  // reference, so there is only one way to reach the live panel.
  _panelEl: null,
  // The ONE shared dock controller for that instance. It — not this module —
  // owns the docked/floating state and the current `.colocalization-block`
  // dock target, so there is no second location source and no second
  // reparenting path.
  _dockCtl: null,
  // Dataset the current mount belongs to. A different name means everything
  // below is stale and must be torn down before rebuilding.
  _datasetName: null,
  // Own reference to the VIEWER.onNeighborhoodPick callback this module
  // installs. The hook is a single shared slot on VIEWER, so it is released
  // ONLY while it still belongs to us — never unconditionally, which would
  // silently disable a future owner's picking.
  _neighborhoodHandler: null,
  // Pending neighborhood-preview debounce. Held on the module (not in the
  // wiring closure) so a teardown can cancel an in-flight timer that would
  // otherwise call VIEWER.fetchNeighborhood after the block is gone.
  _neighborhoodDebounce: null,
  // The ONE wired preview refresher. Published so an atlas composition change
  // can silently initialize its new automatic reference without re-wiring the
  // long-lived panel or creating a second request path.
  _refreshNeighborhood: null,
  // Compute generation. Bumped on every Compute click AND on every teardown,
  // so a slow /api/colocalize response belonging to a superseded request, a
  // replaced block or a previous dataset can never paint a heatmap, clear a
  // status line or re-enable a button that a newer owner controls.
  _computeToken: 0,
  // Dataset/composition-specific slider limits. The backend persists their
  // expensive first calculation; this small frontend cache prevents even the
  // cheap cache lookup from repeating while the same population stays open.
  _limits: null,
  _limitsKey: null,
  _limitsPendingKey: null,
  _limitsPromise: null,
  _limitsToken: 0,
  // Open/hidden, and ONLY that. The dock controller stays the single source of
  // docked-vs-floating; this flag describes whether a FLOATING panel is
  // currently on screen. It is set when the user leaves the Spatial Workspace
  // (PANEL_REGISTRY.deactivateScope("viewer") -> hideForViewExit) and cleared
  // when the Tools launcher opens the panel again. Returning to the viewer
  // deliberately does NOT clear it: a panel the user navigated away from stays
  // closed until they ask for it.
  _hiddenForViewExit: false,

  // ---- The ladder (see the header) ---------------------------------------
  // The loaded ladder: { model: SCALE_SCRUB.ladderModel, result, key } —
  // `key` is the request that produced it, so a mode or max-distance change
  // can tell the ladder no longer describes the controls.
  _ladder: null,
  // True once the user has asked for a ladder (Compute, or the Tools
  // launcher's auto-Compute): later mode / max-distance changes reload it.
  _ladderWanted: false,
  // One application per animation frame for slider input, and its
  // measured cost.
  _scrub: null,
  _meter: null,
  // The reference cell's neighbours at the TOP of the slider, sorted by
  // distance: { ref, key, mode, idx: Uint32Array, dist: Float64Array }.
  _nbr: null,
  _nbrToken: 0,
  _nbrPending: null,        // {ref, key} of the one fetch in flight
  // The (A, B) square whose curve is drawn: hovered, else pinned by a click,
  // else the default pair (see _defaultPair).
  _curvePin: null,
  _curveHover: null,
  _themeMo: null,           // the ONE observer of the theme class (canvas ink)
  _winResize: null,         // the ONE window resize listener (height budget)

  // Called from the Stats tab's own build(panel, ctx) with the pre-declared
  // `.colocalization-block` placeholder — the same inline-sub-builder
  // convention ALLUVIAL.mount() already uses. The host is emitted by tabs.js
  // only when the dataset actually has something to colocalize on (see
  // Stats' hasColocalization), so reaching this function already means the
  // block is available.
  //
  // Three outcomes, and only the first one builds anything:
  //   new dataset          → destroy the old generation, create ONE panel
  //                          instance, build its markup once, wire it once
  //   same dataset, new host → hand the new dock target to the controller.
  //                          Docked, it MOVES the existing instance with
  //                          appendChild; floating, it only records the new
  //                          target and leaves the panel where it is. Either
  //                          way: no innerHTML, no teardown, no re-wiring, so
  //                          controls, status line and computed heatmap all
  //                          survive a Stats rebuild untouched.
  //   same dataset, same host → complete no-op (the controller's own check)
  //
  // After the initial creation this module never reparents the panel itself —
  // that is exclusively the controller's job.
  mount(hostEl, ctx) {
    if (!hostEl) return;
    const datasetName = (ctx && ctx.meta && ctx.meta.name) || null;
    if (this._panelEl && this._datasetName === datasetName) {
      if (this._dockCtl) this._dockCtl.setDockHost(hostEl);
      // An atlas can rebuild Stats under the same dataset name with a new
      // section composition. Keep the panel, but refresh the population key.
      this._ensureLimits(this._panelEl, ctx);
      return;
    }
    // New dataset (or no instance yet): drop the previous generation
    // wholesale, then create exactly one fresh panel instance.
    this.resetForDatasetSwitch();
    this._datasetName = datasetName;
    const panelEl = document.createElement("div");
    panelEl.id = "colocalization-panel";
    // .pv-panel-chrome is the PERMANENT half of the shared panel chrome and
    // stays on the element in both locations; the floating half
    // (.pv-panel-floating) is toggled exclusively by the dock controller.
    panelEl.className = "colocalization-panel pv-panel-chrome";
    // A real <header> and a DIRECT child of the panel, because
    // PANEL_INTERACTIONS picks its drag handle with `:scope > header` — that
    // is what makes the shared manager drag the floating panel by exactly this
    // row and nothing else (not the controls, not the heatmap canvas).
    // Everything else lives in one body element so the floating panel can
    // scroll its content while the header stays reachable.
    //
    // Button classes/symbols/ARIA mirror the Alluvial panel's window controls
    // verbatim rather than inventing a second convention.
    // Two control rows — the scale slider and the actions — then the result:
    // the per-pair curve right under the slider, the heatmap under it.
    panelEl.innerHTML = `
      <header class="coloc-h pv-panel-header">
        <h4 class="coloc-title pv-panel-title">Colocalization Matrix</h4>
        ${globalThis.PARAM_HELP?.html("Colocalization Matrix", "Share of A cells with a B neighbour.",
          { cls: "pv-help-flush" }) ?? ""}
        <span class="coloc-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="coloc-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn coloc-undock" aria-label="Open as floating panel" title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn coloc-dock" aria-label="Dock Colocalization panel in Stats" title="Dock Colocalization panel in Stats">⇤</button>
        </div>
      </header>
      <div class="coloc-body pv-panel-body">
        <div class="coloc-controls">
          <div class="coloc-row">
            <select class="input coloc-mode pv-flat-select" aria-label="Neighbourhood" disabled>
              <option value="knn">KNN</option>
              <option value="radius">Radius</option>
            </select>
            <label class="coloc-sub-lbl coloc-knn-controls">K
              <input type="range" class="coloc-k" min="1" max="50" value="10" disabled>
              <span class="coloc-k-val">10</span>
            </label>
            <label class="coloc-sub-lbl coloc-radius-controls" style="display:none">R
              <input type="range" class="coloc-r" min="1" max="500" value="50" disabled>
              <span class="coloc-r-val">50</span>
            </label>
          </div>
          <div class="coloc-row coloc-actions">
            <label class="coloc-sub-lbl coloc-maxdist-lbl" for="coloc-maxdist">Max${
              globalThis.PARAM_HELP?.html("Max distance", "Drop neighbours farther than this.",
                { cls: "pv-help-flush" }) ?? ""}
              <input type="number" class="coloc-maxdist" id="coloc-maxdist" placeholder="—" step="1" min="0"
                     aria-label="Max distance">
            </label>
            <button class="btn btn-primary coloc-compute" disabled
                    title="Compute every K or radius at once">Compute</button>
            <button class="btn-mini coloc-reset" disabled>Reset</button>
          </div>
        </div>
        <div class="coloc-status muted">Loading…</div>
        <div class="coloc-result"></div>
      </div>`;
    this._panelEl = panelEl;
    hostEl.appendChild(panelEl);
    this._wire(panelEl, ctx);
    this._ensureLimits(panelEl, ctx);
    // Exactly one controller per panel instance. create() disposes any
    // previous controller registered under the same key and performs the
    // initial DOM sync (chrome class, [data-no-drag], button visibility), so
    // this module never asserts the location outputs itself.
    this._dockCtl = this._createDockController(panelEl, hostEl);
    this._enableDockGestures(this._dockCtl);
  },

  // ---- shared dock controller -------------------------------------------
  // Everything generic — docked/floating state, reparenting, the
  // .pv-panel-floating chrome class, [data-no-drag], dock/undock button
  // visibility, release/placement/z-order through PANEL_INTERACTIONS —
  // belongs to the controller. This module keeps only the computation, the
  // heatmap and the viewer neighborhood preview.
  //
  // ONE hook, afterLocationChange, because a location change affects exactly
  // two things this module owns:
  //   * the heatmap is laid out for the space it actually has, and docking or
  //     undocking changes that space — so the hook schedules the SAME
  //     responsive redraw path every other resize source uses. It repaints the
  //     stored result only; it can never reach the backend.
  //   * VIEWER._colocalizationPreviewActive() flips with the dock state, and
  //     that only takes visual effect on the next repaint — so the hook asks
  //     for one.
  // Unlike Alluvial there is no drag feedback of its own.
  _createDockController(panelEl, hostEl) {
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    return DOCKABLE_PANELS.create({
      key: COLOCALIZATION_DOCK_KEY,
      panel: panelEl,
      // The dock target is owned by the controller from here on: a rebuilt
      // Stats host is handed over with setDockHost(), never re-appended here.
      dockHost: hostEl,
      // floatHost omitted — the shared default (document.body) is the same
      // layer the .analysis-popup family and Alluvial resolve against.
      undockButton: ".coloc-undock",
      dockButton: ".coloc-dock",
      hooks: {
        // The ONE place a location change feeds back into this module.
        // Docking/undocking flips VIEWER._colocalizationPreviewActive(), which
        // only takes visual effect on the next repaint; and the panel's usable
        // width/height changes, so the stored plot is re-laid-out through the
        // same scheduler every other resize source uses.
        afterLocationChange: ({ floating }) => {
          // Docking puts the panel back into Stats content, where the
          // floating-only hidden state is meaningless. Clearing the inline
          // display too is what lets a panel that was hidden by a view exit
          // come back visibly through the placeholder's "Dock here" button.
          if (!floating) this.showFromTools();
          this._scheduleHeatmapLayout();
          if (typeof VIEWER !== "undefined" && VIEWER.repaint) VIEWER.repaint();
        },
      },
    });
  },

  // Drag-out-to-undock, drop-to-dock and the inline placeholder all come from
  // the shared controller (enableDockGestures). This module implements no
  // pointer handling of its own; it only describes WHERE a drag may start and
  // what the placeholder says.
  //
  // Unlike Alluvial the grabbable surface is the HEADER only: the body is full
  // of controls and the heatmap canvas, and dragging the panel off the sidebar
  // by its plot would fight the canvas' own hover/click interaction.
  _enableDockGestures(controller) {
    if (!controller || typeof controller.enableDockGestures !== "function") return;
    controller.enableDockGestures({
      dragSurface: () => this._panelEl && this._panelEl.querySelector(".coloc-h"),
      floatingHandle: ".coloc-h",
      placeholder: {
        message: "Colocalization Matrix is open as a floating panel.",
        dropMessage: "Drop to dock",
        dockLabel: "Dock Colocalization here",
      },
    });
  },

  // Thin delegations — there is no second dock/undock state machine here.
  undock() { return !!(this._dockCtl && this._dockCtl.undock()); },
  dock() { return !!(this._dockCtl && this._dockCtl.dock()); },
  // Pure dock state, answered by the controller alone.
  isFloating() { return !!(this._dockCtl && this._dockCtl.isFloating()); },
  // Floating AND actually on screen. This is what "is this panel currently a
  // live floating window" means, and it is what the viewer's neighborhood gate
  // asks: a panel hidden by a view exit must not keep cell picking alive.
  isFloatingVisible() { return this.isFloating() && !this._hiddenForViewExit; },

  // ---- view-scope visibility ---------------------------------------------
  // Called from PANEL_REGISTRY.deactivateScope("viewer") when the user leaves
  // the Spatial Workspace. HIDE, never destroy: the panel element, its
  // listeners, the computed heatmap, the controls, the explicit floating
  // position/size and any in-flight request all survive untouched, so
  // reopening is instant and costs no backend call.
  //
  // Docked is a no-op by design: the panel is then part of the Stats tab's
  // content and the .view display cascade already hides all of it. The
  // registry entry's selector is state-qualified for the same reason, so its
  // belt-and-braces display:none can only ever reach a floating panel.
  hideForViewExit() {
    if (!this.isFloating() || !this._panelEl) return false;
    this._hiddenForViewExit = true;
    this._panelEl.style.display = "none";
    return true;
  },

  // The counterpart, used by the Tools launcher. Idempotent, and safe to call
  // on a panel that was never hidden.
  showFromTools() {
    this._hiddenForViewExit = false;
    if (this._panelEl) this._panelEl.style.display = "";
  },

  // Disposes this module's controller, if any. Only ever touches the
  // controller it owns; the registry entry is removed by the controller itself
  // and only while that slot still belongs to it.
  _disposeDockController() {
    if (this._dockCtl) this._dockCtl.destroy();
    this._dockCtl = null;
  },

  // ---- Teardown ---------------------------------------------------------
  // Releases everything the CURRENT wiring owns, without touching the panel
  // element itself (destroy() removes that). Safe to call repeatedly.
  _teardown() {
    this._releaseHeatmap();
    clearTimeout(this._neighborhoodDebounce);
    this._neighborhoodDebounce = null;
    if (this._scrub) this._scrub.cancel();
    this._scrub = null;
    // A neighbour fetch still in flight can no longer slice into this panel.
    this._nbrToken++;
    this._nbr = null;
    this._nbrPending = null;
    this._ladder = null;
    // Invalidates every in-flight /api/colocalize(_ladder) response.
    this._computeToken++;
    // The limits request is not aborted, but its generation can no longer
    // mutate a replacement panel or a newly opened dataset.
    this._limitsToken++;
    this._limitsPromise = null;
    this._limitsPendingKey = null;
    // Ownership check: VIEWER.onNeighborhoodPick is one shared slot. Clear it
    // only while the installed function is still the one WE installed — if
    // another owner has taken over since, leaving it alone is the correct
    // (and only safe) behaviour.
    if (this._neighborhoodHandler
        && typeof VIEWER !== "undefined"
        && VIEWER.onNeighborhoodPick === this._neighborhoodHandler) {
      VIEWER.onNeighborhoodPick = null;
    }
    this._neighborhoodHandler = null;
    this._refreshNeighborhood = null;
  },

  // Full disposal: controller first, then this module's own wiring, then the
  // element. Disposing the controller first releases the panel from the shared
  // manager's clamp list and drops its registry slot while the element still
  // exists; the Stats host itself belongs to tabs.js and is left alone. After
  // this the module is back to its initial state and the next mount() creates
  // a genuinely fresh instance — no controller, no floating panel and no stale
  // dock host can survive a dataset switch.
  destroy() {
    this._disposeDockController();
    this._teardown();
    if (this._themeMo) { this._themeMo.disconnect(); this._themeMo = null; }
    if (this._winResize && typeof window !== "undefined" && window.removeEventListener) {
      window.removeEventListener("resize", this._winResize);
    }
    this._winResize = null;
    if (this._panelEl) this._panelEl.remove();
    this._panelEl = null;
    this._datasetName = null;
    this._limits = null;
    this._limitsKey = null;
    this._hiddenForViewExit = false;
    this._ladderWanted = false;
    this._curvePin = null;
    this._curveHover = null;
  },

  // Measured cost of one scrub frame (heatmap + curve + outline), in ms.
  scrubStats() { return this._meter ? this._meter.stats() : { n: 0 }; },

  // ATLAS.recompose: the sections shown changed, so the matrix, the
  // reference cell's neighbours and anything in flight describe other cells.
  // They are dropped; the limits are asked for the new sections, and a
  // matrix the user asked for is computed again for them.
  onCompositionChanged() {
    const panelEl = this._panelEl;
    if (!panelEl) return;
    this._computeToken++;
    this._nbrToken++;
    this._nbr = null;
    this._nbrPending = null;
    this._ladder = null;
    if (this._scrub) this._scrub.cancel();
    this._releaseHeatmap();
    const resultEl = panelEl.querySelector(".coloc-result");
    if (resultEl) resultEl.innerHTML = "";
    const ctx = this._liveCtx(null);
    if (!ctx || !ctx.meta) return;
    const wanted = this._ladderWanted;
    this._ensureLimits(panelEl, ctx).then(() => {
      if (wanted && this._ladderWanted && this._panelEl === panelEl) this._loadLadder(panelEl, ctx);
    });
  },

  // The viewer's current dataset context (its cell arrays follow the atlas
  // sections shown), else the one given.
  _liveCtx(ctx) {
    const live = typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function" ? VIEWER._ctx() : null;
    return live && live.meta && (!ctx || !ctx.meta || live.meta.name === ctx.meta.name) ? live : ctx;
  },

  // In an atlas, the sections a matrix is computed over, in words.
  _scopeNow() {
    return typeof ATLAS !== "undefined" && typeof ATLAS.scopeText === "function"
      ? ATLAS.scopeText({ allCells: true }) : "";
  },

  // Dataset-switch hook, called from viewer.js's central per-dataset cleanup
  // block alongside VIOLIN/SECTIONS/ALLUVIAL/PATHWAY_GALLERY. It runs BEFORE
  // viewer.js clears its own neighborhood state, so a debounce cancelled here
  // can no longer re-populate that state a moment later. Registering here
  // (rather than relying on the next mount()) also covers the case where the
  // NEW dataset has no cell types at all: Stats then never mounts a
  // Colocalization block, and without this the previous dataset's
  // neighborhood hook would survive as an orphan.
  resetForDatasetSwitch() { this.destroy(); },

  // -----------------------------------------------------------------------
  // Persistent dataset/composition-specific K and Radius limits.
  // -----------------------------------------------------------------------
  _limitsRequest(ctx) {
    const body = { dataset: ctx.meta.name };
    // The atlas composition is part of the spatial population. The backend
    // fingerprints the same descriptor in its persistent cache key.
    if (typeof ATLAS !== "undefined") ATLAS.tag(body);
    return body;
  },

  _limitsRequestKey(body) {
    return JSON.stringify(body);
  },

  _ensureAutoReference(ctx) {
    if (!this._refreshNeighborhood || VIEWER.neighborhoodReferenceIndex != null) return;
    const auto = VIEWER.pickAutoNeighborhoodCell(ctx);
    if (auto != null) {
      VIEWER.neighborhoodAutoSelected = true;
      this._refreshNeighborhood(auto, { silent: true });
    }
  },

  // KNN shows K and the optional max distance; Radius shows its radius.
  _syncModeControls(panelEl) {
    const knn = panelEl.querySelector(".coloc-mode").value === "knn";
    const set = (sel, on) => { const el = panelEl.querySelector(sel); if (el) el.style.display = on ? "" : "none"; };
    set(".coloc-knn-controls", knn);
    set(".coloc-maxdist-lbl", knn);
    set(".coloc-radius-controls", !knn);
  },

  _setLimitsPending(panelEl) {
    panelEl.querySelector(".coloc-mode").disabled = true;
    panelEl.querySelector(".coloc-k").disabled = true;
    panelEl.querySelector(".coloc-r").disabled = true;
    panelEl.querySelector(".coloc-maxdist").disabled = true;
    panelEl.querySelector(".coloc-compute").disabled = true;
    panelEl.querySelector(".coloc-reset").disabled = true;
    panelEl.querySelector(".coloc-status").textContent = "Loading…";
  },

  _applyLimits(panelEl, limits) {
    const modeSel = panelEl.querySelector(".coloc-mode");
    const kIn = panelEl.querySelector(".coloc-k");
    const kLbl = panelEl.querySelector(".coloc-k-val");
    const rIn = panelEl.querySelector(".coloc-r");
    const rLbl = panelEl.querySelector(".coloc-r-val");
    const mdIn = panelEl.querySelector(".coloc-maxdist");
    const computeBtn = panelEl.querySelector(".coloc-compute");
    const resetBtn = panelEl.querySelector(".coloc-reset");
    const statusEl = panelEl.querySelector(".coloc-status");
    const knnOption = modeSel.querySelector('option[value="knn"]');
    const radiusOption = modeSel.querySelector('option[value="radius"]');
    const knn = limits.knn || {};
    const radius = limits.radius || {};

    knnOption.disabled = !knn.enabled;
    radiusOption.disabled = !radius.enabled;
    kIn.disabled = !knn.enabled;
    mdIn.disabled = !knn.enabled;
    rIn.disabled = !radius.enabled;

    if (knn.enabled) {
      kIn.min = String(knn.min);
      kIn.max = String(knn.max);
      kIn.step = "1";
      kIn.value = String(knn.default);
      kLbl.textContent = kIn.value;
      kIn.title = `Safe range ${knn.min}–${knn.max}`;
    } else {
      kLbl.textContent = "—";
      kIn.title = knn.reason || "KNN is unavailable for this population.";
    }
    if (radius.enabled) {
      rIn.min = String(radius.min);
      rIn.max = String(radius.max);
      rIn.step = String(radius.step);
      rIn.value = String(radius.default);
      rLbl.textContent = this._fmtRung(rIn.value);
      rIn.title = `Safe range ${radius.min}–${radius.max}`;
    } else {
      rLbl.textContent = "—";
      rIn.title = radius.reason || "Radius mode is unavailable for this population.";
    }

    if (modeSel.value === "knn" && !knn.enabled && radius.enabled) {
      modeSel.value = "radius";
    } else if (modeSel.value === "radius" && !radius.enabled && knn.enabled) {
      modeSel.value = "knn";
    }
    const anyEnabled = !!(knn.enabled || radius.enabled);
    modeSel.disabled = !anyEnabled;
    computeBtn.disabled = !anyEnabled;
    resetBtn.disabled = !anyEnabled;
    this._syncModeControls(panelEl);
    statusEl.textContent = anyEnabled ? "" : "No safe mode";
    statusEl.title = anyEnabled ? "" : (knn.reason || radius.reason || "");
  },

  _enableLimitsFallback(panelEl, error) {
    const modeSel = panelEl.querySelector(".coloc-mode");
    const kIn = panelEl.querySelector(".coloc-k");
    const rIn = panelEl.querySelector(".coloc-r");
    modeSel.querySelectorAll("option").forEach(option => { option.disabled = false; });
    modeSel.disabled = false;
    kIn.disabled = false;
    rIn.disabled = false;
    panelEl.querySelector(".coloc-maxdist").disabled = false;
    panelEl.querySelector(".coloc-compute").disabled = false;
    panelEl.querySelector(".coloc-reset").disabled = false;
    const statusEl = panelEl.querySelector(".coloc-status");
    statusEl.textContent = "Limits unavailable";
    statusEl.title = error.message || "";
  },

  _ensureLimits(panelEl, ctx) {
    if (!panelEl || !ctx || !ctx.meta) return Promise.resolve(null);
    const body = this._limitsRequest(ctx);
    const key = this._limitsRequestKey(body);
    if (this._limits && this._limitsKey === key) {
      return Promise.resolve(this._limits);
    }
    if (this._limitsPromise && this._limitsPendingKey === key) {
      return this._limitsPromise;
    }

    if (this._limitsKey && this._limitsKey !== key) {
      // A new atlas composition is a new matrix population. Its old heatmap
      // and any in-flight computation must not remain visible under new limits.
      this._computeToken++;
      this._ladder = null;
      this._nbr = null;
      this._releaseHeatmap();
      const result = panelEl.querySelector(".coloc-result");
      if (result) result.innerHTML = "";
    }
    this._setLimitsPending(panelEl);
    this._limitsPendingKey = key;
    const token = ++this._limitsToken;
    const request = apiJSON("/api/colocalization_limits", body)
      .then(limits => {
        if (token !== this._limitsToken || this._panelEl !== panelEl) return null;
        this._limits = limits;
        this._limitsKey = key;
        this._applyLimits(panelEl, limits);
        this._ensureAutoReference(ctx);
        return limits;
      })
      .catch(error => {
        if (token !== this._limitsToken || this._panelEl !== panelEl) return null;
        this._enableLimitsFallback(panelEl, error);
        this._ensureAutoReference(ctx);
        return null;
      })
      .finally(() => {
        if (token === this._limitsToken) {
          this._limitsPromise = null;
          this._limitsPendingKey = null;
        }
      });
    this._limitsPromise = request;
    return request;
  },

  // -----------------------------------------------------------------------
  // Controls, neighborhood preview, Reset and Compute (POSTs /api/colocalize
  // and renders the heatmap below).
  // -----------------------------------------------------------------------
  // Runs exactly ONCE per panel instance, right after its markup is built.
  // Reparenting never re-runs it.
  _wire(panelEl, ctx) {
    const modeSel = panelEl.querySelector(".coloc-mode");
    const kIn    = panelEl.querySelector(".coloc-k");
    const kLbl   = panelEl.querySelector(".coloc-k-val");
    const rIn    = panelEl.querySelector(".coloc-r");
    const rLbl   = panelEl.querySelector(".coloc-r-val");
    const mdIn   = panelEl.querySelector(".coloc-maxdist");
    const computeBtn = panelEl.querySelector(".coloc-compute");
    const resetBtn   = panelEl.querySelector(".coloc-reset");
    const statusEl   = panelEl.querySelector(".coloc-status");
    const resultEl   = panelEl.querySelector(".coloc-result");

    // Window controls. Wired ONCE per panel instance, alongside every other
    // control below — a location change never re-runs _wire(). Each stops
    // propagation so a click can never reach Compute/Reset or start a drag
    // (they are <button>s, which PANEL_INTERACTIONS' NON_DRAG_SELECTOR already
    // refuses as a drag origin). Their VISIBILITY is the controller's job.
    panelEl.querySelector(".coloc-undock")
      .addEventListener("click", (e) => { e.stopPropagation(); this.undock(); });
    panelEl.querySelector(".coloc-dock")
      .addEventListener("click", (e) => { e.stopPropagation(); this.dock(); });
    // "+" — the matrix on screen into the active export folder, the way every
    // plot gets one (EXPORT_ADD.plot): the numbers as a table, the heatmap as
    // a picture, the neighbourhood and the scale as what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      EXPORT_ADD.plot(panelEl, {
        id: "coloc.heatmap", tab: "stats", provider: "table.colocalization", label: "this matrix",
        key: () => { const hm = this._heatmap, L = this._ladder; return (hm && hm.matrix && L) ? `coloc:${L.key}:${hm.rung}` : null; },
        title: () => `Colocalization · ${this._scaleLabel()}`,
        data: () => ({ providers: [{ id: "table.colocalization" }] }),
        picture: () => this._heatmap && this._heatmap.canvas,
        params: () => Object.assign({ neighbourhood: String(this._ladder.key), scale: this._scaleLabel(), types: this._heatmap.types.length }, this._topParams(panelEl)),
        state: () => Object.assign({ scale: this._sliderValue(panelEl) }, this._topParams(panelEl)),
        // The controls the parameter window shows: the neighbourhood kind and
        // its scale (a rung of the computed ladder — no recomputation).
        // The parameter window embeds this very panel (neighbourhood select,
        // the k/radius slider, Compute, the heatmap) — see exportParams.js's
        // embedDockablePanel.
        dockKey: COLOCALIZATION_DOCK_KEY,
        // Back to the settings of the moment: the neighbourhood kind and the
        // slider's position. The kept matrix is not recomputed; Compute does.
        restore: (st) => {
          const modeSel = panelEl.querySelector(".coloc-mode");
          if (modeSel && st.mode && modeSel.value !== st.mode) { modeSel.value = st.mode; modeSel.dispatchEvent(new Event("change", { bubbles: true })); }
          const input = panelEl.querySelector(st.mode === "radius" ? ".coloc-r" : ".coloc-k");
          if (input && st.scale != null) { input.value = st.scale; input.dispatchEvent(new Event("input", { bubbles: true })); }
          if (panelEl.scrollIntoView) panelEl.scrollIntoView({ block: "start" });
        },
      });
    }

    // ---- Interactive neighborhood preview (independent of the "Compute"
    // button / full A→B matrix below) ---------------------------------------
    // The reference cell's neighbours are fetched ONCE per (reference, mode)
    // at the TOP of the slider — k_max nearest, or everything within r_max —
    // and every slider position is then a slice of that answer: a smaller k
    // is a prefix of the distance-sorted list (then the max-distance clip,
    // in colocalize()'s order), a smaller radius a distance cut. So a slider
    // drag, or typing a max distance, never sends a request. VIEWER's token
    // guard (fetchNeighborhood) still drops a superseded response, and so
    // does this module's own `_nbrToken`, bumped on teardown.
    const refreshNeighborhood = (referenceIndex, opts) => {
      if (referenceIndex == null || this._panelEl !== panelEl) return;
      const want = this._neighborhoodTop(panelEl);
      const have = this._nbr;
      if (have && have.ref === referenceIndex && have.key === want.key) {
        this._applyNeighborhoodSlice(panelEl, opts);
        return;
      }
      const pend = this._nbrPending;
      if (pend && pend.ref === referenceIndex && pend.key === want.key) {
        pend.opts = opts;             // the fetch in flight will apply it
        return;
      }
      const token = ++this._nbrToken;
      const pending = { ref: referenceIndex, key: want.key, opts };
      this._nbrPending = pending;
      VIEWER.fetchNeighborhood(referenceIndex, want.params, { apply: false })
        .then((result) => {
          if (token !== this._nbrToken || this._panelEl !== panelEl) return;
          this._nbrPending = null;
          if (!result || result.status !== "ok") return;
          const idx = result.neighbor_indices || [], dist = result.distances || [];
          // KNN already arrives distance-sorted (cKDTree order, self dropped
          // server-side); radius arrives in ball order and is sorted here.
          const order = idx.map((_, i) => i);
          if (result.mode === "radius") order.sort((a, b) => (dist[a] - dist[b]) || (idx[a] - idx[b]));
          this._nbr = {
            ref: referenceIndex, key: want.key, mode: result.mode,
            idx: Uint32Array.from(order, (i) => idx[i]),
            dist: Float64Array.from(order, (i) => dist[i]),
          };
          this._applyNeighborhoodSlice(panelEl, pending.opts);
        });
    };
    this._refreshNeighborhood = refreshNeighborhood;
    // Any cell click routed through VIEWER (while Stats is active — see
    // VIEWER._wireNeighborhoodPicking) lands here, using whatever mode/K/
    // radius is currently selected. VIEWER.onNeighborhoodPick is a single
    // shared slot, so the handler is kept on the module: _teardown() can then
    // prove the hook is still ours before clearing it, and a re-mount always
    // replaces exactly one handler instead of stacking a second one.
    this._neighborhoodHandler = (cellIndex) => refreshNeighborhood(cellIndex);
    VIEWER.onNeighborhoodPick = this._neighborhoodHandler;

    // Slider input, at the pointer's full event rate, lands in ONE
    // application per animation frame: the heatmap at the new rung, the
    // curve's playhead and the reference cell's outline. No request.
    if (typeof SCALE_SCRUB !== "undefined") {
      this._meter = SCALE_SCRUB.frameMeter();
      this._scrub = SCALE_SCRUB.coalesce(() => this._applyScale(), this._meter);
    }
    const scrub = () => {
      if (this._scrub) this._scrub.schedule();
      else this._applyScale();
    };
    kIn.oninput = () => { kLbl.textContent = kIn.value; scrub(VIEWER.neighborhoodReferenceIndex); };
    rIn.oninput = () => { rLbl.textContent = this._fmtRung(rIn.value); scrub(VIEWER.neighborhoodReferenceIndex); };
    // Typing a max distance re-clips the outline at once (client-side); the
    // KNN ladder itself depends on it, so a committed value reloads that.
    mdIn.oninput = () => scrub(VIEWER.neighborhoodReferenceIndex);
    mdIn.onchange = () => { if (this._ladderWanted && modeSel.value === "knn") this._loadLadder(panelEl, ctx); };
    modeSel.onchange = () => {
      this._syncModeControls(panelEl);
      refreshNeighborhood(VIEWER.neighborhoodReferenceIndex);
      // The loaded ladder describes the other mode now. If one was asked for,
      // bring this mode's (one request); otherwise just drop the stale plot.
      if (this._ladderWanted) this._loadLadder(panelEl, ctx);
      else this._dropLadderView(panelEl);
    };

    // Automatic-reference initialization waits for the dataset-dependent
    // defaults. _ensureLimits performs it silently after applying them, and
    // repeats it only for a genuinely new atlas population. Merely opening
    // Stats still cannot flash a preview, while a manual click made during the
    // request remains authoritative.

    resetBtn.onclick = () => {
      modeSel.value = "knn";
      this._syncModeControls(panelEl);
      if (this._limits) {
        this._applyLimits(panelEl, this._limits);
      } else {
        kIn.value = 10; kLbl.textContent = "10";
        rIn.value = 50; rLbl.textContent = "50";
      }
      mdIn.value = "";
      statusEl.textContent = "";
      statusEl.title = "";
      this._computeToken++;
      this._ladderWanted = false;
      this._ladder = null;
      this._curvePin = null;
      this._releaseHeatmap();
      resultEl.innerHTML = "";
      computeBtn.disabled = !!(this._limits && !(this._limits.knn?.enabled || this._limits.radius?.enabled));
    };

    computeBtn.onclick = () => {
      this._ladderWanted = true;
      this._loadLadder(panelEl, ctx);
    };
  },

  // ---- The ladder -----------------------------------------------------------
  // The request for the controls as they stand: every rung the slider can
  // reach (its own min / step / max), the mode, KNN's max distance, and the
  // atlas composition.
  _ladderRequest(panelEl, ctx) {
    const mode = panelEl.querySelector(".coloc-mode").value;
    const body = { dataset: ctx.meta.name, mode };
    if (mode === "knn") {
      const kIn = panelEl.querySelector(".coloc-k");
      body.k_max = parseInt(kIn.max, 10) || 50;
      body.k_step = 1;
      const md = parseFloat(panelEl.querySelector(".coloc-maxdist").value);
      if (Number.isFinite(md) && md > 0) body.max_distance = md;
    } else {
      const rIn = panelEl.querySelector(".coloc-r");
      body.radius_max = parseFloat(rIn.max);
      body.radius_step = parseFloat(rIn.step) || parseFloat(rIn.min) || 1;
    }
    // An atlas composes its cell index space in the browser from the selected
    // shards, so the server cannot reconstruct which cells these indices mean
    // without being told the composition.
    if (typeof ATLAS !== "undefined") ATLAS.tag(body);
    return body;
  },

  // Does the loaded ladder describe the controls as they stand now?
  _ladderMatches(panelEl, ctx) {
    const L = this._ladder;
    if (!L || !ctx) return false;
    return L.key === JSON.stringify(this._ladderRequest(panelEl, ctx));
  },

  async _loadLadder(panelEl, ctx) {
    if (this._panelEl !== panelEl) return;
    ctx = this._liveCtx(ctx);
    const statusEl = panelEl.querySelector(".coloc-status");
    const resultEl = panelEl.querySelector(".coloc-result");
    const computeBtn = panelEl.querySelector(".coloc-compute");
    const body = this._ladderRequest(panelEl, ctx);
    const key = JSON.stringify(body);
    if (this._ladder && this._ladder.key === key && this._heatmap) {
      this._applyScale();
      return;
    }
    // Generation guard: a response is only allowed to touch the DOM while
    // it is still the newest request AND the block/dataset it was started
    // for is still the live one. _teardown() bumps the same counter, so a
    // dataset switch or a panel rebuild silently discards whatever is in
    // flight instead of painting into a detached (or foreign) block.
    const token = ++this._computeToken;
    const scope = this._scopeNow();
    statusEl.innerHTML = `<span class="coloc-status-text">Computing…</span>`;
    statusEl.title = "";
    this._ladder = null;
    this._releaseHeatmap();
    resultEl.innerHTML = "";
    computeBtn.disabled = true;
    try {
      const result = await apiJSON("/api/colocalize_ladder", body);
      if (token !== this._computeToken || this._panelEl !== panelEl) return;
      statusEl.textContent = "";
      statusEl.title = "";
      if (!result || !result.cell_types || !result.cell_types.length || !(result.rungs || []).length) {
        resultEl.innerHTML = this._emptyHTML(result && result.warning);
        return;
      }
      // A matrix drawn despite a warning (cells without coordinates) says so
      // in a badge, the sentence on hover — set before the layout measures.
      // In an atlas the line also names the sections it was computed over.
      if (result.warning || scope) {
        statusEl.textContent = [scope, result.warning ? this._shortWarning(result.warning) : ""]
          .filter(Boolean).join(" · ");
        statusEl.title = result.warning ? String(result.warning) : "";
      }
      const model = SCALE_SCRUB.ladderModel(result);
      this._ladder = { model, result, key, scope };
      this._fitSliderToRungs(panelEl, model);
      this._renderColocHeatmap(resultEl, ctx, result);
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
      // Docked, the panel sits low in the long Stats tab: bring its top to
      // the top of the sidebar, where the heatmap was sized to fit whole.
      // Floating, it already fits its own box.
      if (!this.isFloating() && panelEl.scrollIntoView) panelEl.scrollIntoView({ block: "start" });
    } catch (e) {
      if (token !== this._computeToken) return;
      statusEl.innerHTML = `<span class="err">Compute failed</span>`;
      statusEl.title = e.message || "";
    } finally {
      // Only the generation that disabled the button may re-enable it; a
      // newer request owns that state once it has started.
      if (token === this._computeToken) computeBtn.disabled = false;
    }
  },

  // Lay the slider ON the rungs: min = first rung, step = spacing, max = last.
  // Normally that is the slider it already was (the ladder uses its own
  // min/step/max); it changes only when the server thinned the rungs of an
  // oversized ladder — and then the slider must not be able to stop between
  // two rungs, where no number is exact.
  _fitSliderToRungs(panelEl, model) {
    const g = model.rungs, R = model.R;
    if (!R) return;
    const isKnn = model.mode === "knn";
    const input = panelEl.querySelector(isKnn ? ".coloc-k" : ".coloc-r");
    const label = panelEl.querySelector(isKnn ? ".coloc-k-val" : ".coloc-r-val");
    const step = R > 1 ? g[1] - g[0] : g[0];
    const fmt = (v) => String(+Number(v).toPrecision(12));
    input.min = fmt(g[0]);
    input.max = fmt(g[R - 1]);
    input.step = fmt(step);
    const ri = SCALE_SCRUB.rungIndex(model, parseFloat(input.value));
    input.value = fmt(g[ri]);
    label.textContent = isKnn ? input.value : this._fmtRung(input.value);
  },

  // What the export records and puts back: the neighbourhood kind with its
  // top-of-slider extent, the slider's own value, and the scale as a label.
  _topParams(panelEl) { try { return this._neighborhoodTop(panelEl).params || {}; } catch (_) { return {}; } },
  _sliderValue(panelEl) {
    const knn = panelEl.querySelector(".coloc-mode").value === "knn";
    const input = panelEl.querySelector(knn ? ".coloc-k" : ".coloc-r");
    return input ? parseFloat(input.value) : null;
  },
  _scaleLabel() {
    const hm = this._heatmap, L = this._ladder;
    if (!hm || !L) return "";
    const rung = L.model && L.model.rungs ? L.model.rungs[hm.rung] : null;
    return rung != null ? this._fmtRung(rung) : `rung ${hm.rung}`;
  },

  // The rung the slider points at, or -1 without a matching ladder.
  _currentRung(panelEl) {
    const L = this._ladder;
    if (!L) return -1;
    const isKnn = L.model.mode === "knn";
    const input = panelEl.querySelector(isKnn ? ".coloc-k" : ".coloc-r");
    return SCALE_SCRUB.rungIndex(L.model, parseFloat(input.value));
  },

  _dropLadderView(panelEl) {
    this._computeToken++;
    this._ladder = null;
    this._releaseHeatmap();
    const resultEl = panelEl.querySelector(".coloc-result");
    if (resultEl) resultEl.innerHTML = "";
    const statusEl = panelEl.querySelector(".coloc-status");
    if (statusEl && !/err/.test(statusEl.innerHTML || "")) { statusEl.textContent = ""; statusEl.title = ""; }
    const computeBtn = panelEl.querySelector(".coloc-compute");
    if (computeBtn && this._limits) computeBtn.disabled = !(this._limits.knn?.enabled || this._limits.radius?.enabled);
  },

  _units() {
    const meta = typeof VIEWER !== "undefined" ? VIEWER.meta : null;
    return (meta && meta.spatial && meta.spatial.units) || "px";
  },

  _fmtRung(v) {
    const n = +v;
    return Number.isFinite(n) ? `${+n.toPrecision(10)} ${this._units()}` : String(v);
  },

  // The reference neighbourhood is fetched at the TOP of the slider.
  _neighborhoodTop(panelEl) {
    const mode = panelEl.querySelector(".coloc-mode").value;
    if (mode === "knn") {
      const k = Math.min(50, parseInt(panelEl.querySelector(".coloc-k").max, 10) || 50);
      return { key: `knn:${k}`, params: { mode, k } };
    }
    const r = parseFloat(panelEl.querySelector(".coloc-r").max);
    return { key: `radius:${r}`, params: { mode, radius: r } };
  },

  // The outline at the slider's current position, from the cached top-of-
  // slider neighbours. Pure slicing: no request.
  _applyNeighborhoodSlice(panelEl, opts) {
    const nb = this._nbr;
    if (!nb || typeof VIEWER === "undefined" || this._panelEl !== panelEl) return;
    const mode = panelEl.querySelector(".coloc-mode").value;
    if (nb.mode !== mode || nb.key !== this._neighborhoodTop(panelEl).key) return;
    let idx, radius = 0;
    if (mode === "knn") {
      const k = parseInt(panelEl.querySelector(".coloc-k").value, 10) || 0;
      const md = parseFloat(panelEl.querySelector(".coloc-maxdist").value);
      const m = Math.min(k, nb.idx.length);
      const out = [];
      for (let i = 0; i < m; i++) if (!(md > 0) || nb.dist[i] <= md) out.push(nb.idx[i]);
      idx = Uint32Array.from(out);
    } else {
      radius = parseFloat(panelEl.querySelector(".coloc-r").value);
      idx = nb.idx.subarray(0, SCALE_SCRUB.upperBound(nb.dist, radius));
    }
    if (opts && opts.silent) VIEWER._setNeighborhoodResult(nb.ref, idx, mode, radius);
    else VIEWER.setNeighborhood(nb.ref, idx, mode, radius);
  },

  // ONE frame of a scrub: the heatmap at the slider's rung, the curve's
  // playhead, the info line, a tooltip under a still pointer, and the
  // reference outline. Nothing here can reach the network.
  _applyScale() {
    const panelEl = this._panelEl;
    if (!panelEl) return;
    const hm = this._heatmap;
    const ctx = hm && hm.fieldsCtx;
    if (hm && this._ladder && ctx && this._ladderMatches(panelEl, ctx)) {
      const ri = this._currentRung(panelEl);
      if (ri >= 0 && ri !== hm.rung) {
        hm.rung = ri;
        hm.matrix = SCALE_SCRUB.ladderMatrix(this._ladder.model, ri);
      }
      this._paintHeatmap();
      this._drawCurve();
      this._refreshTooltip();
    }
    if (VIEWER.neighborhoodReferenceIndex != null) this._refreshNeighborhood?.(VIEWER.neighborhoodReferenceIndex);
  },

  // ---- Heatmap: ONE render model, ONE draw path -------------------------
  // `_heatmap` is the whole rendered state: the computed result, the element
  // references and the layout the CURRENT pixels were drawn with. Every
  // redraw — a panel resize, a dock/undock, a Stats rebuild — re-runs the
  // layout and repaints this model. It never re-requests, never re-clicks
  // Compute and never rebuilds the DOM, so a resize can neither hit the
  // backend nor stack a second set of canvas listeners.
  _heatmap: null,
  _heatmapRaf: null,        // pending one-per-frame relayout
  _heatmapRo: null,         // the ONE ResizeObserver, reused across results
  _lastLayoutBox: null,     // {w,h} the layout last ran for — ResizeObserver loop guard

  // The heatmap is FITTED to the panel — width and height — so it is always
  // whole on screen next to the slider that drives it. Names label the axes
  // while a cell can carry a 9 px label; below that (many types in a narrow
  // panel) the axes are the types' colours, and the tooltip and the curve's
  // title name the square.
  _CELL_MAX: 34,
  _NAMED_MIN: 10,          // smallest cell that still gets text labels
  _FONT_MIN: 9,
  _FONT_MAX: 12,
  _PLOT_PAD: 2,
  _STRIP: 6,               // colour strip per type when there are no names
  _STRIP_GAP: 2,
  _CURVE_H: 64,
  // Label gutters are MEASURED, not guessed: the longest visible label plus a
  // little padding, capped so one long annotation cannot eat the plot.
  _ROW_LABEL_PAD: 8,
  _COL_LABEL_PAD: 4,
  _ROW_GUTTER_MIN: 16,
  _ROW_GUTTER_MAX: 170,
  _COL_GUTTER_MIN: 18,
  _COL_GUTTER_MAX: 140,
  _ROW_LABEL_FONT: "'JetBrains Mono', monospace",
  _COL_LABEL_FONT: "'DM Sans', sans-serif",

  // Renders a freshly loaded LADDER. Builds the surrounding DOM and wires the
  // canvas handlers exactly ONCE per ladder; every later change — a slider
  // frame, a panel resize, a theme switch — repaints the stored model.
  _renderColocHeatmap(host, ctx, result) {
    this._releaseHeatmap();
    const L = this._ladder;
    if (!L || !result || !result.cell_types?.length) {
      host.innerHTML = this._emptyHTML(result && result.warning);
      return;
    }
    const types = result.cell_types;
    const n = types.length;
    const ri = Math.max(0, this._currentRung(this._panelEl));
    // The curve sits by the slider; the heatmap under it; one line of scale.
    host.innerHTML = `
      <div class="coloc-curve-wrap">
        <div class="coloc-curve-title">
          <span class="coloc-curve-pair"></span>
          <span class="coloc-curve-pin" hidden>pinned</span>
          <span class="coloc-curve-val"></span>
        </div>
        <canvas class="coloc-curve" role="img" title="This pair at every K or radius"></canvas>
      </div>
      <div class="coloc-canvas-wrap">
        <canvas class="coloc-canvas"></canvas>
        <div class="coloc-tooltip" style="display:none"></div>
      </div>
      <div class="coloc-colorbar" title="Share of A cells with a B neighbour">
        <span class="coloc-cb-lo">0%</span>
        <span class="coloc-cb-bar viridis"></span>
        <span class="coloc-cb-hi">100%</span>
      </div>`;

    const meta = (ctx && ctx.meta) || {};
    const palette = { ...(meta.cell_type_colors || {}) };
    for (const c of meta.extra_categorical || []) {
      if (c.name === "cell_type_idx" && c.colors) Object.assign(palette, c.colors);
    }
    this._heatmap = {
      host,
      wrap: host.querySelector(".coloc-canvas-wrap"),
      canvas: host.querySelector(".coloc-canvas"),
      tooltip: host.querySelector(".coloc-tooltip"),
      curveWrap: host.querySelector(".coloc-curve-wrap"),
      curve: host.querySelector(".coloc-curve"),
      curvePair: host.querySelector(".coloc-curve-pair"),
      curveVal: host.querySelector(".coloc-curve-val"),
      curvePin: host.querySelector(".coloc-curve-pin"),
      types,
      colors: types.map(t => palette[t] || "#888888"),
      counts: result.counts_per_type || [],
      rung: ri,
      matrix: SCALE_SCRUB.ladderMatrix(L.model, ri),
      n,
      // Resolved once: the click-to-flash mapping never needs the live ctx
      // again, so the model holds no reference to dataset state that a later
      // dataset switch would invalidate.
      metaTypes: meta.cell_types || [],
      fieldsCtx: ctx,
      layout: null,
      ptr: null,              // last pointer position over the canvas, canvas px
    };
    this._curveHover = null;
    if (this._curvePin && (this._curvePin.a >= n || this._curvePin.b >= n)) this._curvePin = null;
    this._wireHeatmapCanvas();
    this._observeHeatmapBox();
    this._observeTheme();
    this._layoutAndDrawHeatmap();
  },

  // Canvas interaction, wired ONCE per result. The handlers deliberately hold
  // NO layout values in their closure — they read this._heatmap.layout at
  // event time, so hit-testing stays correct after every resize.
  _wireHeatmapCanvas() {
    const hm = this._heatmap;
    if (!hm) return;
    const { canvas, tooltip } = hm;

    canvas.addEventListener("mousemove", (e) => {
      const hmNow = this._heatmap;
      if (!hmNow || !hmNow.layout) return;
      const rect = canvas.getBoundingClientRect();
      const L = hmNow.layout;
      const sx = rect.width > 0 ? L.W / rect.width : 1;
      const sy = rect.height > 0 ? L.H / rect.height : 1;
      hmNow.ptr = { x: (e.clientX - rect.left) * sx, y: (e.clientY - rect.top) * sy };
      const hit = this._cellAt(hmNow.ptr);
      const next = hit ? { a: hit.r, b: hit.c } : null;
      const cur = this._curveHover;
      this._refreshTooltip();
      if ((next && (!cur || cur.a !== next.a || cur.b !== next.b)) || (!next && cur)) {
        this._curveHover = next;
        this._paintHeatmap();
        this._drawCurve();
      }
    });
    canvas.addEventListener("mouseleave", () => {
      const hmNow = this._heatmap;
      if (hmNow) hmNow.ptr = null;
      tooltip.style.display = "none";
      if (this._curveHover) { this._curveHover = null; this._paintHeatmap(); this._drawCurve(); }
    });

    canvas.addEventListener("click", (e) => {
      const hmNow = this._heatmap;
      if (!hmNow || !hmNow.layout) return;
      const rect = canvas.getBoundingClientRect();
      const L = hmNow.layout;
      const hit = this._cellAt({ x: (e.clientX - rect.left) * (rect.width > 0 ? L.W / rect.width : 1),
                                 y: (e.clientY - rect.top) * (rect.height > 0 ? L.H / rect.height : 1) });
      if (!hit) return;
      // Pin (or unpin) this square's curve.
      const pin = this._curvePin;
      this._curvePin = (pin && pin.a === hit.r && pin.b === hit.c) ? null : { a: hit.r, b: hit.c };
      this._paintHeatmap();
      this._drawCurve();
      // Map result.cell_types back to the canonical ctx.meta.cell_types order
      // so flashCellType can find indices. They should be 1:1 with the backend
      // (matrix rows == meta.cell_types), but be defensive.
      const metaTypes = hmNow.metaTypes;
      const tA = metaTypes.indexOf(hmNow.types[hit.r]);
      const tB = metaTypes.indexOf(hmNow.types[hit.c]);
      const ids = [];
      if (tA >= 0) ids.push(tA);
      if (tB >= 0 && tB !== tA) ids.push(tB);
      if (ids.length && typeof flashCellType === "function") flashCellType(hmNow.fieldsCtx, ids, 1400);
    });
  },

  // Canvas point -> matrix square, using the CURRENT layout; null outside.
  _cellAt(pt) {
    const L = this._heatmap && this._heatmap.layout;
    if (!L || !pt) return null;
    const r = Math.floor((pt.y - L.colLabelH) / L.cell);
    const c = Math.floor((pt.x - L.rowLabelW) / L.cell);
    if (r < 0 || r >= L.n || c < 0 || c >= L.n) return null;
    return { r, c };
  },

  // The tooltip for the square under a pointer that may be standing still
  // while the slider moves: re-read at the current rung every frame.
  _refreshTooltip() {
    const hm = this._heatmap;
    if (!hm || !hm.tooltip) return;
    const hit = this._cellAt(hm.ptr);
    if (!hit) { hm.tooltip.style.display = "none"; return; }
    const L = hm.layout, model = this._ladder && this._ladder.model;
    const v = hm.matrix[hit.r][hit.c];
    const nA = hm.counts[hit.r] || 0;
    const num = (x) => Number(x).toLocaleString("en-US");
    const z = hit.r === hit.c ? nA
      : (model ? SCALE_SCRUB.ladderCount(model, hm.rung, hit.r, hit.c) : Math.round(v * nA));
    const tt = hm.tooltip;
    tt.innerHTML = `
      <div class="coloc-tt-row"><b>${escapeHtmlLocal(hm.types[hit.r])}</b> → <b>${escapeHtmlLocal(hm.types[hit.c])}</b></div>
      <div class="coloc-tt-row"><span class="mono">${v.toFixed(3)}</span> · ${this._rungText()}</div>
      <div class="coloc-tt-row muted mono">${num(z)}/${num(nA)}</div>`;
    // Kept inside the wrapper, whatever the panel size: measured at its
    // natural size, then put on whichever side of the pointer it fits — a
    // tooltip crossing the edge would scroll the wrapper under the pointer.
    tt.style.display = "block";
    tt.style.left = "0px"; tt.style.top = "0px";
    const wrap = hm.wrap, cv = hm.canvas;
    const boxW = (wrap && wrap.clientWidth) || L.W, boxH = (wrap && wrap.clientHeight) || L.H;
    const tw = tt.offsetWidth || 180, th = tt.offsetHeight || 60;
    const x = hm.ptr.x + ((cv && cv.offsetLeft) || 0), y = hm.ptr.y + ((cv && cv.offsetTop) || 0);
    const left = x + 10 + tw <= boxW ? x + 10 : x - 10 - tw;
    const top = y + 10 + th <= boxH ? y + 10 : y - 10 - th;
    tt.style.left = Math.max(0, Math.min(boxW - tw, left)) + "px";
    tt.style.top = Math.max(0, Math.min(boxH - th, top)) + "px";
  },

  _rungText() {
    const L = this._ladder, hm = this._heatmap;
    if (!L || !hm) return "";
    const v = L.model.rungs[hm.rung];
    return L.model.mode === "knn" ? `k ${v}` : `r ${this._fmtRung(v)}`;
  },

  // Server warnings are sentences; the panel shows a badge and keeps the
  // sentence on hover.
  _shortWarning(w) {
    const m = /^(\d+) cells? excluded/.exec(String(w || ""));
    if (!m) return "Warning";
    const n = Number(m[1]);
    return `${n.toLocaleString("en-US")} ${n === 1 ? "cell" : "cells"} excluded`;
  },

  _emptyHTML(warning) {
    const t = warning ? ` title="${escapeHtmlLocal(warning)}"` : "";
    return `<p class="muted coloc-empty"${t}>No matrix</p>`;
  },

  // Canvases bake the theme's ink into pixels; a theme switch redraws them.
  // A window resize changes the height budget (the panel's max-height, the
  // sidebar's height) without always resizing the heatmap's own box.
  _observeTheme() {
    if (!this._winResize && typeof window !== "undefined" && window.addEventListener) {
      this._winResize = () => this._scheduleHeatmapLayout();
      window.addEventListener("resize", this._winResize);
    }
    if (this._themeMo || typeof MutationObserver === "undefined"
        || typeof document === "undefined" || !document.body) return;
    this._themeMo = new MutationObserver(() => this._scheduleHeatmapLayout());
    this._themeMo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  },

  // The ONE ResizeObserver. Registered once and re-pointed at each new plot's
  // wrapper; every size source (panel resize via PANEL_INTERACTIONS, dock,
  // undock, a rebuilt Stats host, a window/layout change) reaches the redraw
  // through it and through _scheduleHeatmapLayout() — there is no second
  // observer and no second draw call.
  _observeHeatmapBox() {
    const hm = this._heatmap;
    if (!hm || !hm.wrap || typeof ResizeObserver === "undefined") return;
    if (!this._heatmapRo) {
      this._heatmapRo = new ResizeObserver(() => {
        const box = this._measureHeatmapBox();
        const last = this._lastLayoutBox;
        // Loop guard: resizing the canvas changes the wrapper's own box, which
        // would re-trigger this observer forever. Only a box that differs from
        // the one the current pixels were laid out for schedules a redraw.
        if (box && last && box.w === last.w && box.h === last.h) return;
        this._scheduleHeatmapLayout();
      });
    }
    this._heatmapRo.disconnect();
    this._lastLayoutBox = null;
    this._heatmapRo.observe(hm.wrap);
  },

  // The box the heatmap must fit: the wrapper's width, and a height budget —
  // the panel's own box when floating (its max-height, or the size the user
  // dragged it to), the visible sidebar when docked — minus everything in the
  // panel that is not the heatmap. `other` excludes the wrapper itself, so
  // re-sizing the canvas cannot feed back into its own budget. h = 0 means
  // "no height known": the layout is then width-bound.
  _measureHeatmapBox() {
    const hm = this._heatmap;
    if (!hm || !hm.wrap) return null;
    // Hidden by a view exit: the panel has no layout box at all. Measuring
    // zero here would re-lay-out the plot for an empty space and throw away
    // the sizing the user had; skipping keeps it exactly as they left it.
    if (this._hiddenForViewExit) return null;
    const panel = this._panelEl;
    const cs = getComputedStyle(hm.wrap);
    const px = (k) => parseFloat(cs[k]) || 0;
    const w = Math.max(0, Math.round(hm.wrap.clientWidth - px("paddingLeft") - px("paddingRight")));
    let target = 0;
    if (panel && this.isFloating()) {
      const maxH = parseFloat(getComputedStyle(panel).maxHeight);
      target = panel.classList.contains("pv-panel-explicit-size")
        ? panel.getBoundingClientRect().height
        : (Number.isFinite(maxH) ? maxH
          : (typeof window !== "undefined" && window.innerHeight ? window.innerHeight - 100 : 0));
    } else if (panel && typeof panel.closest === "function") {
      const scroller = panel.closest(".tab-panel");
      target = scroller ? scroller.clientHeight - 8 : 0;
    }
    let h = 0;
    if (Number.isFinite(target) && target > 0 && panel) {
      const other = panel.getBoundingClientRect().height - hm.wrap.getBoundingClientRect().height;
      h = Math.max(0, Math.floor(target - other - px("paddingTop") - px("paddingBottom")
        - px("borderTopWidth") - px("borderBottomWidth") - 2));
    }
    return { w, h };
  },

  // Single entry point for "the plot needs to be laid out again", rAF-bundled
  // so a continuous resize drag redraws at most once per frame.
  _scheduleHeatmapLayout() {
    if (!this._heatmap) return;
    if (this._heatmapRaf != null) return;
    this._heatmapRaf = requestAnimationFrame(() => {
      this._heatmapRaf = null;
      this._layoutAndDrawHeatmap();
    });
  },

  // Widest actually-rendered label at a given font. The gutters are sized from
  // this rather than from a font multiplier, which is what keeps short labels
  // ("1", "7") from reserving the same space as long ones.
  _maxLabelWidth(ctx2d, types, fontSpec) {
    ctx2d.font = fontSpec;
    let max = 0;
    for (const t of types) {
      const w = ctx2d.measureText(String(t ?? "")).width;
      if (w > max) max = w;
    }
    return max;
  },

  // Cell size, label gutters and label type size for the measured box.
  // Named first (the font and the cell settle together in at most three
  // passes, monotone downwards so they cannot oscillate); if a cell cannot
  // carry a label, the colour-strip layout, which fits anything.
  _computeHeatmapLayout(ctx2d, types, availW, availH) {
    const n = Math.max(1, types.length);
    const hLimit = availH > 0 ? availH : Infinity;
    let font = this._FONT_MAX;
    for (let pass = 0; pass < 3; pass++) {
      const s = this._solveNamedLayout(ctx2d, types, availW, hLimit, font);
      const next = Math.max(this._FONT_MIN, Math.min(this._FONT_MAX, Math.round(s.cell * 0.8)));
      if (next === font) break;
      font = next;
    }
    const named = this._solveNamedLayout(ctx2d, types, availW, hLimit, font);
    if (named.cell >= this._NAMED_MIN) return named;
    // Fractional cells here: the painter snaps every cell edge to a whole
    // pixel, so any number of types fills the width without seams.
    const lead = this._STRIP + this._STRIP_GAP, PAD = this._PLOT_PAD;
    const fit = Math.min((availW - lead - PAD) / n, (hLimit - lead - PAD) / n);
    const cell = Math.max(1, Math.min(this._CELL_MAX, fit));
    const side = Math.floor(lead + cell * n + PAD);
    return { n, cell, font: 0, named: false, rowLabelW: lead, colLabelH: lead,
             W: side, H: side, rowLabelMaxW: 0, colLabelMaxW: 0 };
  },

  // One evaluation: measure the real labels at `font`, reserve exactly what
  // they need, and fit the largest square cell into whatever is left.
  _solveNamedLayout(ctx2d, types, availW, availH, font) {
    const PAD = this._PLOT_PAD;
    const SIN60 = Math.sin(Math.PI / 3);
    const n = Math.max(1, types.length);
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const rowMax = this._maxLabelWidth(ctx2d, types, `${font}px ${this._ROW_LABEL_FONT}`);
    const rowLabelW = Math.ceil(clamp(rowMax + this._ROW_LABEL_PAD, this._ROW_GUTTER_MIN,
                                      Math.min(this._ROW_GUTTER_MAX, availW * 0.42)));
    // Column labels are rotated -60°, so a string of width w occupies
    // w * sin(60°) vertically, plus the baseline offset and half a glyph.
    const colMax = this._maxLabelWidth(ctx2d, types, `${font}px ${this._COL_LABEL_FONT}`);
    const colCap = Number.isFinite(availH) ? Math.min(this._COL_GUTTER_MAX, availH * 0.3) : this._COL_GUTTER_MAX;
    const colLabelH = Math.ceil(clamp(colMax * SIN60 + this._COL_LABEL_PAD + font * 0.5,
                                      this._COL_GUTTER_MIN, Math.max(this._COL_GUTTER_MIN, colCap)));
    const fitW = (availW - rowLabelW - PAD) / n;
    const fitH = (availH - colLabelH - PAD) / n;
    const cell = Math.max(1, Math.min(this._CELL_MAX, Math.floor(Math.min(fitW, fitH))));
    return {
      n, cell, font, named: true, rowLabelW, colLabelH,
      W: rowLabelW + cell * n + PAD,
      H: colLabelH + cell * n + PAD,
      // The truncation budgets come from the SAME numbers the gutters were
      // reserved from, so a name is shortened only when a cap actually bit.
      rowLabelMaxW: Math.max(0, rowLabelW - this._ROW_LABEL_PAD),
      colLabelMaxW: Math.max(0, (colLabelH - this._COL_LABEL_PAD - font * 0.5) / SIN60),
    };
  },

  // Truncates to the space actually available, using the real glyph widths of
  // the font currently set on the context — not a fixed character count, so a
  // bigger panel genuinely shows more of a long name.
  _fitLabel(ctx2d, text, maxW) {
    if (maxW <= 0) return "";
    if (ctx2d.measureText(text).width <= maxW) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (ctx2d.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid;
      else hi = mid - 1;
    }
    return lo > 0 ? text.slice(0, lo) + "…" : "";
  },

  // The ONE heatmap layout implementation: lays out for the measured box,
  // sizes the canvas, then paints the STORED matrix. Never touches the
  // network, never rebuilds the DOM and never re-registers a listener.
  _layoutAndDrawHeatmap() {
    const hm = this._heatmap;
    if (!hm || !hm.canvas || !hm.canvas.isConnected) return;
    const box = this._measureHeatmapBox();
    if (!box) return;
    // Before the panel has a layout box (freshly built, or Stats not visible)
    // fall back to the shared sidebar width so the first paint is sensible;
    // the observer redraws as soon as a real width exists.
    const availW = box.w > 0 ? box.w : 300;
    const ctx2d = hm.canvas.getContext("2d");
    const prev = hm.layout;
    const L = this._computeHeatmapLayout(ctx2d, hm.types, availW, box.h);
    hm.layout = L;
    this._lastLayoutBox = box;
    const dpr = window.devicePixelRatio || 1;
    hm.canvas.style.width = L.W + "px";
    hm.canvas.style.height = L.H + "px";
    hm.canvas.width = Math.round(L.W * dpr);
    hm.canvas.height = Math.round(L.H * dpr);
    // A new geometry invalidates whatever square the pointer was over — the
    // tooltip and the hovered curve go together. The same geometry (a theme
    // switch) keeps both.
    const same = !!prev && prev.W === L.W && prev.H === L.H && prev.cell === L.cell
      && prev.rowLabelW === L.rowLabelW && prev.colLabelH === L.colLabelH;
    if (!same) {
      if (hm.tooltip) hm.tooltip.style.display = "none";
      hm.ptr = null;
      this._curveHover = null;
    }
    this._paintHeatmap();
    this._drawCurve();
    if (same) this._refreshTooltip();
  },

  // Paints the stored matrix into the laid-out canvas: every square, the
  // axes (names, or colour strips), and a ring on the square whose curve is
  // shown. Cheap enough for every scrub frame (no text measuring in strip
  // mode, no canvas resize).
  _paintHeatmap() {
    const hm = this._heatmap;
    if (!hm || !hm.layout || !hm.canvas) return;
    const L = hm.layout;
    const { canvas, types, matrix, n } = hm;
    const ctx2d = canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx2d.clearRect(0, 0, L.W, L.H);

    const isLight = document.body.classList.contains("theme-light");
    const labelCol = isLight ? "#2a2c3a" : "#cfd2e6";
    const x0 = L.rowLabelW, y0 = L.colLabelH, cell = L.cell;
    const gap = cell >= 6 ? 1 : 0;
    // Whole-pixel cell edges: a fractional cell size would leave anti-aliased
    // seams between neighbours.
    const ex = (i) => Math.round(x0 + i * cell), ey = (i) => Math.round(y0 + i * cell);

    for (let r = 0; r < n; r++) {
      const row = matrix[r];
      const top = ey(r), hgt = ey(r + 1) - top - gap;
      for (let c = 0; c < n; c++) {
        const tnorm = Math.max(0, Math.min(1, row[c]));
        const col = viridis(tnorm);
        ctx2d.fillStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
        const left = ex(c);
        ctx2d.fillRect(left, top, ex(c + 1) - left - gap, hgt);
      }
    }
    // The square whose curve is shown: pinned (solid) or hovered. Without
    // names, a faint cross through it finds its row and column strips.
    const mark = this._curveHover || this._curvePin;
    if (mark && mark.a < n && mark.b < n) {
      ctx2d.save();
      const mx = ex(mark.b), my = ey(mark.a);
      const mw = ex(mark.b + 1) - mx - gap, mh = ey(mark.a + 1) - my - gap;
      if (!L.named) {
        ctx2d.globalAlpha = 0.35;
        ctx2d.fillStyle = labelCol;
        ctx2d.fillRect(0, Math.round(my + mh / 2), mx, 1);
        ctx2d.fillRect(Math.round(mx + mw / 2), 0, 1, my);
        ctx2d.globalAlpha = 1;
      }
      ctx2d.strokeStyle = labelCol;
      ctx2d.lineWidth = this._curvePin && mark === this._curvePin ? 2 : 1;
      ctx2d.strokeRect(mx - 0.5, my - 0.5, mw + 1, mh + 1);
      ctx2d.restore();
    }

    if (!L.named) {
      // Axes as colour strips, one per type, in the Types tab's colours.
      const S = this._STRIP;
      for (let i = 0; i < n; i++) {
        ctx2d.fillStyle = hm.colors[i] || "#888888";
        ctx2d.fillRect(0, ey(i), S, Math.max(1, ey(i + 1) - ey(i) - gap));
        ctx2d.fillRect(ex(i), 0, Math.max(1, ex(i + 1) - ex(i) - gap), S);
      }
      return;
    }

    // Column labels (rotated -60°), in the run reserved for them.
    ctx2d.save();
    ctx2d.fillStyle = labelCol;
    ctx2d.font = `${L.font}px ${this._COL_LABEL_FONT}`;
    for (let c = 0; c < n; c++) {
      ctx2d.save();
      ctx2d.translate(x0 + c * cell + cell / 2, y0 - 3);
      ctx2d.rotate(-Math.PI / 3);
      ctx2d.fillText(this._fitLabel(ctx2d, String(types[c] ?? `t${c}`), L.colLabelMaxW), 0, 0);
      ctx2d.restore();
    }
    ctx2d.restore();
    // Row labels
    ctx2d.fillStyle = labelCol;
    ctx2d.font = `${L.font}px ${this._ROW_LABEL_FONT}`;
    for (let r = 0; r < n; r++) {
      ctx2d.fillText(this._fitLabel(ctx2d, String(types[r] ?? `t${r}`), L.rowLabelMaxW),
                     2, y0 + r * cell + cell * 0.72);
    }
  },

  // The pair whose curve shows when nothing is hovered or pinned: the largest
  // population, and the type it most often has among its neighbours at the
  // TOP of the slider — chosen by abundance and the widest neighbourhood,
  // never by how much the curve moves.
  _defaultPair() {
    const hm = this._heatmap, Ld = this._ladder;
    if (!hm || hm.n < 1 || !Ld) return null;
    let a = 0;
    for (let i = 1; i < hm.n; i++) if ((hm.counts[i] || 0) > (hm.counts[a] || 0)) a = i;
    let b = a, best = -1;
    const top = Ld.model.R - 1;
    for (let j = 0; j < hm.n; j++) {
      if (j === a) continue;
      const v = SCALE_SCRUB.ladderValue(Ld.model, top, a, j);
      if (v > best) { best = v; b = j; }
    }
    return { a, b, isDefault: true };
  },

  // One square across EVERY rung — the whole curve, with the playhead at the
  // slider's rung. A dot per rung (the ladder is exact there and nowhere in
  // between); the thin line only guides the eye.
  _drawCurve() {
    const hm = this._heatmap, Ld = this._ladder;
    if (!hm || !hm.curve || !Ld) return;
    const model = Ld.model;
    const pair = this._curveHover || this._curvePin || this._defaultPair();
    const cv = hm.curve, R = model.R;
    if (!pair || !R) return;
    const ys = SCALE_SCRUB.ladderCurve(model, pair.a, pair.b);
    const box = hm.curveWrap || hm.wrap;
    const width = Math.max(160, Math.round((box && box.clientWidth) || 300));
    const height = this._CURVE_H;
    const dpr = window.devicePixelRatio || 1;
    cv.style.width = width + "px"; cv.style.height = height + "px";
    cv.width = Math.round(width * dpr); cv.height = Math.round(height * dpr);
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, width, height);
    const css = getComputedStyle(this._panelEl || document.body);
    const tok = (name, fb) => (css.getPropertyValue(name) || "").trim() || fb;
    const ink = tok("--text-primary", "#e4e6f0"), sub = tok("--text-secondary", "#8e92b0");
    const rule = tok("--border", "#252840"), accent = tok("--accent", "#6FE0BD");
    const mono = tok("--font-mono", "monospace");
    const x0 = 30, x1 = width - 8, y0 = 5, y1 = height - 15;
    const lo = model.rungs[0], hi = model.rungs[R - 1];
    const X = (v) => R > 1 ? x0 + (x1 - x0) * (v - lo) / (hi - lo) : (x0 + x1) / 2;
    const Y = (f) => y1 - (y1 - y0) * f;
    g.font = `10px ${mono}`;
    g.lineWidth = 1; g.strokeStyle = rule; g.fillStyle = sub;
    g.textAlign = "right"; g.textBaseline = "middle";
    for (const f of [0, 1]) {
      g.beginPath(); g.moveTo(x0, Math.round(Y(f)) + 0.5); g.lineTo(x1, Math.round(Y(f)) + 0.5); g.stroke();
      g.fillText(`${Math.round(f * 100)}%`, x0 - 4, Y(f));
    }
    g.textBaseline = "top";
    const unit = model.mode === "knn" ? "k" : this._units();
    const fmt = (v) => model.mode === "knn" ? String(v) : String(+Number(v).toPrecision(10));
    g.textAlign = "left"; g.fillText(fmt(lo), x0, y1 + 3);
    g.textAlign = "right"; g.fillText(`${fmt(hi)} ${unit}`, x1, y1 + 3);
    // The curve.
    g.strokeStyle = accent; g.globalAlpha = 0.45; g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i < R; i++) {
      const x = X(model.rungs[i]), y = Y(ys[i]);
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.stroke();
    g.globalAlpha = 1; g.fillStyle = accent;
    const dot = R > 90 ? 1.2 : 1.8;
    for (let i = 0; i < R; i++) {
      g.beginPath(); g.arc(X(model.rungs[i]), Y(ys[i]), dot, 0, Math.PI * 2); g.fill();
    }
    // Playhead.
    const ri = Math.min(R - 1, Math.max(0, hm.rung));
    const xp = X(model.rungs[ri]), yp = Y(ys[ri]);
    g.strokeStyle = ink; g.globalAlpha = 0.7;
    g.beginPath(); g.moveTo(Math.round(xp) + 0.5, y0); g.lineTo(Math.round(xp) + 0.5, y1); g.stroke();
    g.globalAlpha = 1; g.lineWidth = 1.5; g.strokeStyle = ink;
    g.beginPath(); g.arc(xp, yp, 3.5, 0, Math.PI * 2); g.fill(); g.stroke();
    // The pair, its value at the slider, and the n behind it.
    const nA = (hm.counts[pair.a] || 0).toLocaleString("en-US");
    if (hm.curvePair) hm.curvePair.textContent = `${hm.types[pair.a]} → ${hm.types[pair.b]}`;
    if (hm.curveVal) hm.curveVal.textContent = `${ys[ri].toFixed(3)} · n ${nA}`;
    if (hm.curvePin) hm.curvePin.hidden = !(this._curvePin && !this._curveHover);
    cv.setAttribute("aria-label", `Colocalization of ${hm.types[pair.a]} with ${hm.types[pair.b]} across ${R} ${model.mode === "knn" ? "values of k" : "radii"}`);
  },

  // Drops the stored plot and everything scheduled for it. Called before a new
  // result is rendered, by Reset, and by the module teardown — so no observer,
  // no pending frame and no stale result can outlive the plot it belonged to.
  _releaseHeatmap() {
    if (this._heatmapRaf != null) { cancelAnimationFrame(this._heatmapRaf); this._heatmapRaf = null; }
    if (this._heatmapRo) this._heatmapRo.disconnect();
    this._lastLayoutBox = null;
    this._heatmap = null;
  },
  // Tools-tab launcher. Opens the ONE existing Colocalization panel as a
  // FLOATING panel, preserving its current KNN/Radius controls and any
  // computed result.
  //
  // The panel is built by the canonical Stats mount path — the caller in
  // tabs.js activates Stats first, and TABS.activate() runs build() (and with
  // it COLOCALIZATION.mount()) synchronously on first use, so by the time this
  // runs `_panelEl` is published. That reference is the single way in; there
  // is no parallel DOM lookup and no second availability rule.
  //
  // Docked -> undock through the shared controller: it reparents the SAME
  // instance into the common floating layer, applies the shared default
  // placement exactly once and raises it. Only then, and only when nothing has
  // been computed yet, the canonical Compute button is clicked once — never a
  // second request path, and never for a plot that already exists.
  //
  // Already floating -> the panel is visible by definition: do not duplicate
  // it, do not re-mount it, do not recompute. Raise it and focus it.
  openFromTools(ctx) {
    const panelEl = this._panelEl;
    if (!panelEl || !panelEl.isConnected) return false;
    if (this.isFloating()) {
      // Possibly hidden by an earlier view exit — reveal the SAME instance
      // (same heatmap, same controls, same position and size) and raise it.
      this.showFromTools();
      this._scheduleHeatmapLayout();
      this._dockCtl.bringToFront();
    } else {
      // undock() itself does the placement and the bringToFront — one call,
      // one canonical position.
      this.undock();
      const computeWhenReady = () => {
        if (this._panelEl !== panelEl) return;
        const result = panelEl.querySelector(".coloc-result");
        const compute = panelEl.querySelector(".coloc-compute");
        if (result && !result.children.length && compute && !compute.disabled) {
          compute.click();
        }
      };
      // A first Tools open can arrive while the one-time limits request is
      // still pending. Preserve the canonical auto-Compute behavior, but only
      // after the safe defaults have reached the controls.
      if (this._limitsPromise) this._limitsPromise.then(computeWhenReady);
      else computeWhenReady();
    }
    requestAnimationFrame(() => {
      const target = panelEl.querySelector(".coloc-mode") || panelEl.querySelector(".coloc-compute");
      if (target) target.focus({ preventScroll: true });
    });
    return true;
  },
};
