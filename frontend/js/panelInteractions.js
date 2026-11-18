/* ==========================================================================
   panelInteractions.js — shared drag/resize manager for a strictly limited
   set of floating panels.

   PANEL_REGISTRY (frontend/js/panelRegistry.js) stays purely descriptive —
   selectors + capability flags only. This file is the ONLY place that
   implements the actual pointer-drag/-resize mechanics; it reads the
   registry to decide WHICH panels to touch and never keeps a second,
   separate list of panel selectors of its own.

   Violin Plot (#violin-popup) is marked `capabilities.selfManaged: true` in
   the registry and is deliberately skipped here — it has a complete,
   independent drag/resize implementation of its own (violin.js) and must
   never get a second, competing set of listeners.

   Default layout is preserved by construction: this file never sets
   `left`/`top`/`width`/`height` on any panel until the user actually starts
   a drag or resize gesture (see _convertToExplicitPosition). Before that,
   every panel keeps whatever CSS-driven position/size it already had —
   attaching listeners and small corner-handle <div>s does not itself move
   or resize anything.
   ========================================================================== */
(function () {
  "use strict";

  const MOVE_THRESHOLD_PX = 4;
  const EDGE_MARGIN = 8; // px of the viewport edge kept clear when clamping

  // Elements a drag/resize gesture must never start from, checked via
  // e.target.closest(...) at pointerdown — generic and shared across every
  // managed panel (not a per-panel list). Covers plots/canvases, buttons
  // (incl. close/collapse — .sc-collapse and .ei-close are both plain
  // <button>s), inputs/selects/textareas/checkboxes/range sliders (all
  // <input>/<select>/<textarea>), color controls, and the resize handles this
  // file itself creates.
  const NON_DRAG_SELECTOR = [
    "button", "input", "select", "textarea", "a[href]", "canvas",
    "[contenteditable]", "[role='button']", ".pv-resize-handle",
    "[data-no-drag]",
  ].join(", ");

  // Panel-specific minimum OUTER dimensions for the panels this file makes
  // resizable, chosen so the header, canvas, and labels stay usable at the
  // smallest allowed size. Violin Plot is intentionally absent — it is
  // selfManaged; its own MIN_POPUP_W/MIN_POPUP_H (violin.js) are untouched.
  const MIN_SIZE = {
    embedInset: { w: 170, h: 150 },
    minimap: { w: 140, h: 100 },
    sectionsPopup: { w: 420, h: 380 },
    // Alluvial panel: below roughly this width the two field selectors, the
    // Population/Display button rows, and the plot's own left/right label
    // zones stop being readable.
    alluvialPanel: { w: 300, h: 220 },
    // Colocalization matrix: below roughly this width the mode/K/radius
    // controls and the heatmap's own row-label gutter stop being readable.
    colocalizationPanel: { w: 300, h: 240 },
    // Marker dot plot: the actions row (Top markers / Clear / the three COLOR
    // radios) is the widest fixed element and stops wrapping cleanly below
    // roughly this width; the height leaves the search, actions and chip rows
    // plus a usable slice of the scrolling plot. The canvas itself scrolls
    // horizontally, so a narrow panel truncates the view, never the data.
    markerDotPlotPanel: { w: 340, h: 260 },
    // Distance gradient: the widest fixed element is the Metric row's
    // three-way segmented control (Mean / % expressing / Both), which stops
    // fitting on one line below roughly this width; the Feature row's
    // group select plus search input is the runner-up. The height leaves the
    // header, the Line/Path/Polygon mode tabs and the status line — none of
    // which shrink — plus a usable slice of .analysis-controls, which is a
    // scroll container and absorbs the rest.
    gradientPopup: { w: 320, h: 300 },
    // Region comparison: five tab labels (Cell types / Niches / Diff genes /
    // Obsm / Continuous) sit on one row and are the binding constraint on
    // width; the height leaves the header and that tab row plus a readable
    // slice of the active .cmp-panel, which scrolls.
    comparePopup: { w: 340, h: 280 },
    // Niche enrichment: the heatmap reserves a measured row-label gutter for
    // the niche names plus a rotated cell-type header, so below roughly this
    // width the two axes crowd each other out; the height leaves the header
    // band plus a usable slice of the matrix. The canvas scrolls inside its
    // wrapper, so a narrow panel truncates the view, never the data.
    nicheEnrichmentPanel: { w: 340, h: 280 },
    // Cell-type distribution: the widest fixed element is the Display row —
    // the "DISPLAY" label plus the "Top 25" and "All cell types" buttons,
    // which stop fitting on one line below roughly 280px. A bar row needs the
    // same width again: its value column is a fixed 15ch ("235.8K, 100.0%")
    // and the type name to its left has to keep enough room to be recognised
    // before the ellipsis. The height leaves the header, the Display row and
    // its status line plus about four readable bars; the list scrolls inside
    // .ct-body, so a short panel truncates the view, never the data.
    cellTypeDistributionPanel: { w: 280, h: 220 },
    // Ridgeline plot: the widest fixed element is the controls row — the two
    // labelled selects ("Group by" / "Value") sit side by side and stop being
    // readable below roughly this width; the plot itself then still keeps a
    // label gutter, a usable curve area and the count column. The height
    // leaves the header, both selects, the colourbar and the search above
    // about four readable ridges; the stack scrolls inside its own wrapper, so
    // a short panel truncates the view, never the data.
    ridgelinePanel: { w: 320, h: 300 },
    // Community tool windows: the binding constraint is a GENERATED form, so
    // there is no one widest control to measure — the floor is what the widest
    // thing a manifest can declare needs, which is the slider-plus-number-box
    // row plus its label. The height leaves the header, a couple of parameters
    // and the Run row above the result; the body is a scroll container, so a
    // short panel truncates the view, never the result.
    pluginToolPanel: { w: 320, h: 280 },
    // Assistant. THE WIDTH is set by the fascia's two rows, which are
    // `overflow-x: auto` with `scrollbar-width: none` — so anything that stops
    // fitting there does not wrap and does not get a scrollbar, it just leaves
    // the panel. Below roughly this width the second row (channel tabs, the
    // Mode pill, the account) starts pushing the account off; below it the
    // meter goes, and the meter is the only handle for the result index.
    // Secondarily, a published figure is authored ~640px wide, and much under
    // 380 it is a thumbnail rather than a result.
    //
    // THE HEIGHT leaves the header, the two fascia rows, the two-line composer
    // and a usable slice of the notebook. The notebook is the only band that
    // gives up height (assistant.css pins the rest), and it scrolls, so a short
    // panel truncates the VIEW and never the record.
    //
    // This must equal the min-width/min-height pair in assistant.css exactly:
    // when they disagree, a top-left resize past the CSS floor SLIDES the panel
    // instead of stopping, because applyBox anchors that corner at
    // `startRight - w` and keeps computing from the sub-floor width.
    //
    // Without an entry here at all the shared fallback is 120x90 — small enough
    // to hide the composer, i.e. to make the panel permanently unusable with
    // one careless drag.
    assistant: { w: 380, h: 420 },
    // Under the lens: the composition table is the widest fixed element — a
    // swatch, a name that still reads, the bar and three numeric columns (four
    // with the loupe on) — and stops fitting below roughly this width. The
    // height keeps the toolbar, the cells-in-view row and a few composition
    // rows; .lens-body scrolls the rest.
    lensPanel: { w: 320, h: 260 },
    // Gating: the widest fixed element is an axis row — the X/Y tag, the
    // source select, the channel picker and the transform select side by side
    // — which stops fitting below roughly this width; the density plot takes
    // the body width, so a narrower panel would also squeeze its tick labels.
    // The height leaves the header, both axis rows, the mode row and the top
    // of the plot; the body scrolls, so a short panel truncates the view,
    // never a readout.
    gatingPanel: { w: 340, h: 300 },
    // Depth replay: the player row (play, four speeds, a scrubber that still
    // has travel, the "12.3%" readout) is the widest fixed element. The height
    // keeps the player, the molecules row and the first sparkline row; the
    // body scrolls the rest.
    depthReplayPanel: { w: 320, h: 230 },
  };

  // ==========================================================================
  // Physics — springs, velocity handoff, rubber-banding.
  //
  // Everything below is local to this file and touches nothing but inline
  // style. GSAP is vendored but ships no spring, so this is a small rAF
  // spring rather than a second animation runtime for one behaviour.
  // ==========================================================================

  const RMQ = window.matchMedia
    ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  function motionOn() { return !(RMQ && RMQ.matches); }

  // Panels settle on the app's own clock: --dur, which motion.js already reads
  // at boot. The direct token read is the fallback for a page where motion.js
  // is absent — the value stays token-driven either way, never a literal here.
  function baseResponse() {
    const pv = window.PVMotion;
    if (pv && pv.D && isFinite(pv.D.base)) return pv.D.base;
    const n = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--dur"));
    return isFinite(n) && n > 0 ? n : 0.32;
  }

  // The rubber-band curve. The further past the bound, the less the
  // panel follows: a hard stop reads as "frozen", continuous resistance reads
  // as "responsive, but there is nothing more here". Sign carries through.
  function rubberband(overshoot, dimension, constant = 0.55) {
    return (overshoot * dimension * constant) /
           (dimension + constant * Math.abs(overshoot));
  }
  // Clamp WITH resistance. Inside [lo, hi] this is the identity. `loDim` and
  // `hiDim` set how quickly each wall firms up — a position wall is scaled by
  // the viewport, a min-SIZE wall by the panel's own minimum, so a small panel
  // does not need viewport-sized travel before it feels the floor.
  function softClamp(v, lo, hi, loDim, hiDim) {
    if (v < lo) return lo + rubberband(v - lo, loDim);
    if (v > hi) return hi + rubberband(v - hi, hiDim == null ? loDim : hiDim);
    return v;
  }

  // One spring per element at a time. WeakMap, so a destroyed panel's entry
  // goes with it.
  const RUNNING = new WeakMap();
  function stopSpring(el) { const r = RUNNING.get(el); if (r) r.stop(); }
  function isSpringing(el) { return RUNNING.has(el); }

  /**
   * Critically damped spring over N INDEPENDENT scalars.
   *
   * Independent is the point: 2D motion is decomposed into separate X and Y
   * springs, because one spring on the 2D distance desyncs the moment the
   * two axes carry different velocities.
   *
   * Damping ratio 1 — the only momentum in play is the
   * finger's, and it enters as v0 rather than as a bounce parameter; a panel
   * returning to a boundary it was pushed past must not oscillate around it.
   * At damping 1 the displacement d = value − target has the closed form
   * d(t) = (d0 + (v0 + ω·d0)·t)·e^(−ω·t), so each frame is an EVALUATION, not
   * an integration: it cannot drift, and it can be abandoned and restarted
   * from the on-screen value at any frame.
   *
   * `fields` is [{ from, to, v0 }]; onFrame receives the values array.
   */
  function springScalars(el, fields, response, onFrame, onDone) {
    stopSpring(el);
    const R = Math.max(0.05, response);
    const w = (2 * Math.PI) / R;
    const s = fields.map((f) => {
      const d0 = f.from - f.to;
      return { to: f.to, d0, a: (f.v0 || 0) + w * d0 };
    });
    const out = new Array(s.length);
    const t0 = performance.now();
    const tCap = 6 * R;          // guard; >99.9% settled long before this
    let raf = 0;
    const settle = () => {
      for (let i = 0; i < s.length; i++) out[i] = s[i].to;
      RUNNING.delete(el);
      onFrame(out);
      if (onDone) onDone();
    };
    const step = (now) => {
      const t = (now - t0) / 1000;
      const e = Math.exp(-w * t);
      let moving = false;
      for (let i = 0; i < s.length; i++) {
        const d = (s[i].d0 + s[i].a * t) * e;
        const v = (s[i].a - w * (s[i].d0 + s[i].a * t)) * e;
        out[i] = s[i].to + d;
        if (Math.abs(d) > 0.5 || Math.abs(v) > 40) moving = true;
      }
      if (!moving || t > tCap) { settle(); return; }
      onFrame(out);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    RUNNING.set(el, { stop() { if (raf) cancelAnimationFrame(raf); RUNNING.delete(el); } });
  }

  /**
   * The overshoot layer for a DRAG.
   *
   * The in-bounds part of a drag has to be left/top — that is the mechanism
   * .pv-panel-explicit-position, _reclampAll and every consumer of a panel's
   * saved position are built on. But the return from an overshoot then
   * animates a LAYOUT property every frame, on a page compositing a
   * multi-million-point WebGL scene. Splitting them keeps the boundary motion
   * on the compositor and makes `will-change: transform` mean something.
   *
   * A panel at rest never carries a transform: a transform makes the element a
   * containing block for position:fixed descendants (.alluvial-tooltip is one)
   * and opens a stacking context. It exists only while the pointer is actively
   * pushing past a viewport edge and for the return that follows.
   */
  function setOvershoot(el, x, y) {
    if (!x && !y) {
      if (el.style.transform) el.style.transform = "";
      return;
    }
    el.style.transform = "translate3d(" + x + "px," + y + "px,0)";
  }

  // Cancel any in-flight return and put the panel exactly on its bound.
  function settleOvershoot(el) {
    stopSpring(el);
    setOvershoot(el, 0, 0);
    if (el.style.willChange) el.style.willChange = "";
  }

  // Panels whose resize must do more than resize a CSS box: their actual
  // canvas/drawing surface has to be resized and redrawn through its own
  // EXISTING render pathway. Kept here, in the runtime file, rather than in
  // PANEL_REGISTRY, which stays descriptive metadata only. Each function
  // receives the panel's container element and is responsible for
  // measuring whatever content-box it needs.
  const RESIZE_REDRAW = {
    embedInset(el) {
      if (typeof EMBEDINSET === "undefined" || !EMBEDINSET.resize) return;
      const body = el.querySelector(".ei-body");
      if (!body) return;
      EMBEDINSET.resize(body.clientWidth, body.clientHeight);
    },
    minimap(el) {
      if (typeof VIEWER === "undefined") return;
      const cv = document.getElementById("minimap-canvas");
      if (!cv) return;
      // No devicePixelRatio scaling here — matches the EXISTING minimap
      // rendering convention (viewer.js's _renderMinimapCells/_updateMinimap
      // never use DPR either), so this isn't a second rendering approach.
      cv.width = Math.max(1, Math.round(cv.clientWidth));
      cv.height = Math.max(1, Math.round(cv.clientHeight));
      VIEWER._invalidateMinimapCache();
      VIEWER._updateMinimap();
    },
    sectionsPopup(el) {
      if (typeof SECTIONS === "undefined" || !SECTIONS.onPopupResize) return;
      SECTIONS.onPopupResize();
    },
    // The Depth replay draws its SVG sparklines to its measured width.
    depthReplayPanel() {
      if (typeof DEPTH_REPLAY !== "undefined" && DEPTH_REPLAY.onResize) DEPTH_REPLAY.onResize();
    },
  };

  const PANEL_INTERACTIONS = {
    // Exposed read-only so a panel can clamp a size it computes ITSELF
    // (e.g. an initial floating size) against the same minimum the resize
    // handler enforces, instead of duplicating the numbers.
    MIN_SIZE,
    _wiredElements: new WeakSet(), // the ELEMENTS wired (idempotent; safe to call _tryWire repeatedly)
    _active: null,           // { key, kind: "drag"|"resize", cancel() } | null — single global mutex
    _managed: new Set(),     // elements converted to explicit left/top positioning (re-clamped on window resize)
    // Managed elements still sitting at the shared default, i.e. the user has
    // not moved or resized them since they opened. Those FOLLOW the right/top
    // anchor when the window changes size; everything else keeps the position
    // the user chose (clamped back into view only if the window shrinks).
    _autoAnchored: new Set(),
    // Panels whose next unsigned "became visible" transition must NOT be read
    // as a fresh open. PANEL_RAIL brackets a restore with these: a panel coming
    // back from the rail already has a position — possibly one the user chose —
    // and sending it to the shared default anchor would throw that away.
    _noAutoPlace: new Set(),
    _dynamicObserver: null,
    _stackingMo: null,               // the ONE "a panel became visible" observer
    _stackingObserved: new WeakSet(), // elements already under it (idempotent)

    init() {
      for (const panel of PANEL_REGISTRY.panels) this._tryWire(panel);

      // UMAP inset (#embed-inset) is created lazily off VIEWER.onDatasetReady
      // (see panelRegistry.js's embedInset entry) — chain onto whatever's
      // already assigned there (EMBEDINSET's own hook) instead of
      // overwriting it. The same firing point also defensively cancels any
      // in-flight drag/resize: a dataset change must never leave the UI
      // stuck mid-gesture.
      if (typeof VIEWER !== "undefined") {
        const prevOnDatasetReady = VIEWER.onDatasetReady;
        VIEWER.onDatasetReady = () => {
          if (typeof prevOnDatasetReady === "function") prevOnDatasetReady();
          this._cancelActive();
          this._tryWire(PANEL_REGISTRY.get("embedInset"));
        };
      }

      // Generic fallback for any OTHER dynamic panel a future registry
      // entry might introduce without a dedicated lifecycle hook: a scoped
      // MutationObserver. Reads PANEL_REGISTRY on every mutation — still no
      // second hardcoded selector list.
      const wrap = document.getElementById("viewer-canvas-wrap");
      if (wrap && typeof MutationObserver !== "undefined") {
        this._dynamicObserver = new MutationObserver(() => {
          for (const panel of PANEL_REGISTRY.panels) this._tryWire(panel);
        });
        this._dynamicObserver.observe(wrap, { childList: true });
      }

      this._wireStacking();
      window.addEventListener("resize", () => this._reclampAll());
      // Any interruption (tab/app switch, alt-tab, etc.) must safely end an
      // in-flight drag/resize rather than leave the interface stuck.
      window.addEventListener("blur", () => this._cancelActive());
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) this._cancelActive();
      });
    },

    // Idempotent: does nothing if the panel's CURRENT element is already
    // wired, if the panel opts out of both capabilities, if it's selfManaged,
    // or if its element isn't in the DOM yet (dynamic panels not yet created —
    // retried by the hooks registered in init()).
    //
    // Keyed by ELEMENT, not by panel key: a dynamic panel whose DOM is
    // destroyed and rebuilt (the Alluvial panel is recreated by its Stats
    // host on every dataset switch) must get listeners on its NEW element,
    // and one registry entry can stand for several elements at once (the
    // community-tool windows). Remembering the elements wired re-wires
    // exactly once per new node and never double-wires the same one.
    //
    // `only` narrows the pass to one element the caller names (ensureWired);
    // without it every element the entry's selector matches is wired.
    _tryWire(panel, only) {
      if (!panel) return;
      const caps = panel.capabilities || {};
      const els = only ? [only] : Array.from(document.querySelectorAll(panel.selector));
      for (const el of els) {
        // Stacking first, and for EVERY floating panel — including selfManaged
        // ones and ones that opt out of drag/resize. "This panel just appeared"
        // is about the panel being on screen, not about how it can be
        // manipulated, and _observeStacking is a no-op for anything that is
        // not part of the floating stack.
        this._observeStacking(el);
        if (caps.selfManaged) continue;                   // e.g. violinPopup — owns its own drag/resize
        if (!caps.draggable && !caps.resizable) continue; // opt-in: unmarked panels stay fixed
        if (this._wiredElements.has(el)) continue;
        this._wiredElements.add(el);
        if (caps.draggable) this._wireDrag(panel, el);
        if (caps.resizable) this._wireResize(panel, el);
      }
    },

    // Public, element-driven counterpart to _tryWire. Dockable panels are
    // created dynamically inside a sidebar host and float into the shared
    // layer (document.body), so neither init()'s sweep nor the
    // #viewer-canvas-wrap observer above is guaranteed to have seen them by
    // the time they first need drag/resize. The shared dock controller
    // (frontend/js/dockablePanel.js) calls this on undock.
    //
    // Still no second selector list: the element is matched against
    // PANEL_REGISTRY, and the actual wiring goes through the SAME idempotent
    // _tryWire as every other path.
    ensureWired(el) {
      if (!el || typeof el.matches !== "function") return false;
      this._observeStacking(el);
      for (const panel of PANEL_REGISTRY.panels) {
        if (!panel.selector) continue;
        if (el.matches(panel.selector)) { this._tryWire(panel, el); return true; }
      }
      return false;
    },

    _cancelActive() {
      if (this._active) this._active.cancel();
      this._active = null;
    },

    // ---- shared gesture state (drag / resize) --------------------------------
    // ONE place that turns text-selection off for the duration of a panel
    // drag/resize and registers the gesture in the single global `_active`
    // mutex, so the window.blur / visibilitychange / dataset-change cleanup
    // already wired in init() cancels it too. Both the internal handlers below
    // and self-managed panels (e.g. the violin popup, which owns its own
    // pointer handlers) call these, so the "remove the noselect class + clear
    // _active" cleanup is never duplicated per handle.
    //
    // `dir` is optional ("horizontal" | "vertical" | "diagonal"): it sets a
    // body cursor class so the resize cursor is preserved for the WHOLE drag,
    // even once the pointer leaves the small handle. Returns false (without
    // starting) if another gesture already owns the mutex.
    beginPanelGesture(key, kind, dir, cancelFn) {
      if (this._active) return false;
      this._active = { key, kind, cancel: cancelFn || (() => {}) };
      document.body.classList.add("pv-panel-noselect");
      if (dir) document.body.classList.add("pv-panel-resizing-" + dir);
      return true;
    },
    endPanelGesture(key) {
      document.body.classList.remove(
        "pv-panel-noselect",
        "pv-panel-resizing-horizontal",
        "pv-panel-resizing-vertical",
        "pv-panel-resizing-diagonal",
      );
      if (this._active && (key == null || this._active.key === key)) this._active = null;
    },

    // ---- public helpers for panels that can also DOCK ------------------------
    // The Alluvial panel (frontend/js/alluvial.js) is the one managed panel
    // that moves between a docked position in the Stats sidebar and a floating
    // position here. It needs to (a) place itself when it first undocks and
    // (b) hand itself fully back to normal document flow when it docks. Both
    // are expressed in terms of the SAME explicit-position mechanism and the
    // SAME clamping used by drag/resize above, rather than a second
    // positioning implementation living in that module.

    // ---- shared z-order + canonical default placement -------------------
    // ONE counter for every free-floating analysis panel. It starts above
    // the static .analysis-popup value (z-index:20) and stays below the
    // deliberately higher UI layers (menus, tooltips, modals), so those are
    // never covered. No module keeps a counter of its own — Gradient,
    // Compare, Violin, Sections and the dockable panels (Alluvial,
    // Colocalization, Marker Dot Plot, …) are all served here; the dockable
    // ones only while they actually float.
    // tokens.css: --z-dropdown:20  --z-popover:30  --z-modal:100  --z-toast:200
    // The panels start at the dropdown level (the static .analysis-popup
    // value) and must stay STRICTLY below --z-popover, so popovers, modals
    // and toasts are never covered. That leaves the narrow band 21..29, and
    // _renumber() keeps the counter inside it for good — no analysis panel
    // ever reaches 30 or more.
    // 21..28 for the panels; 29 is the minimize rail (panelRail.css's
    // --z-panel-rail), which has to paint ABOVE every panel — a rail tab
    // expanding leftwards to show its label crosses the open panel's box, and
    // a control that brings a hidden panel back must never be the thing that
    // ends up hidden.
    Z_BASE: 20,
    Z_CEILING: 28,
    _zTop: 20,

    // Only these panels take part in the stacking order and the default
    // placement. The sidebar, the docked Alluvial, modals, menus and tooltips
    // are deliberately NOT included.
    FLOATING_ANALYSIS: [
      "#gradient-popup", "#compare-popup", "#violin-popup", "#sections-popup",
      "#alluvial-panel.alluvial-floating",
      // Dockable panel: only the UNDOCKED state takes part. Docked, it is an
      // ordinary Stats section and must stay out of the floating stack.
      "#colocalization-panel.pv-panel-floating",
      "#marker-dotplot-panel.pv-panel-floating",
      "#niche-enrichment-panel.pv-panel-floating",
      "#ridgeline-panel.pv-panel-floating",
      "#differential-expression-panel.pv-panel-floating",
      // The community-tool windows, one per opened tool: the one entry that
      // names a FAMILY by class rather than one panel by id, since their
      // number is not known in advance. Float-ONLY (no dock host), so the
      // qualifier never changes; each window gets the shared z-order, the
      // default anchor and its own tab on the minimize rail.
      ".plugin-tool-panel.pv-panel-floating",
      // The Assistant. Float-only like the two above. Membership gives it four
      // things that every floating panel gets for free and that its own code
      // could not supply: raise-on-click (bringToFront is wired here, in the
      // capture-phase pointerdown below, not by the panel), a slot in
      // _renumber's accounting, the "became visible" observer that places it
      // at the shared anchor, and the minimize rail — _observeStacking and
      // PANEL_RAIL._eligible both hard-refuse any element whose #id is not
      // named here.
      "#assistant-panel.pv-panel-floating",
      // (The Export sheet is deliberately NOT here: it is a fixed sheet that
      // slides in from the right, not a floating panel — no drag, no dock, no
      // rail. See exportSheet.js.)
      // Multi-omics: Side by side (opens floating) and its Result panel
      // (opens docked in the tab). Dockable, so only the undocked state counts.
      "#multiomics-panel.pv-panel-floating",
      "#multiomics-result-panel.pv-panel-floating",
      // Under the lens. Float-only (a header toggle, no dock host); listed for
      // the shared z-order, the default anchor and the minimize rail.
      "#lens-panel",
      // Gating (header button / Tools > Gating). Float-ONLY like Export data,
      // so the qualifier never changes; listed for the shared z-order and the
      // minimize rail. Minimized, its gate stays lit on the tissue.
      "#gating-panel.pv-panel-floating",
      // The Depth replay (frontend/js/depthReplay.js).
      // Float-only like the plugin panels: the shared z-order, the default
      // anchor and the minimize rail are what membership buys them.
      "#tx-depth-panel.pv-panel-floating",
      // The region summary (polygon.js), published by the Lasso, the Slab tab
      // or the Lens's Freeze. Float-only; a new region raises it over the
      // panels already open, and a tool opened after it goes over it.
      "#region-panel",
    ],
    // Every element an entry stands for: one for an #id entry, all of a
    // family for a .class entry.
    _floatingEls() {
      const out = [];
      for (const sel of this.FLOATING_ANALYSIS) {
        for (const el of document.querySelectorAll(sel)) {
          if (!out.includes(el)) out.push(el);
        }
      }
      return out;
    },

    // Is this element one of the panels FLOATING_ANALYSIS lists, in any state?
    // An #id entry is matched on its id (the state qualifier after the first
    // "." changes as the panel docks and undocks); a .class entry on the
    // whole selector, its family being float-only.
    _isFloatingMember(el) {
      if (!el) return false;
      return this.FLOATING_ANALYSIS.some(sel => (sel.startsWith("#")
        ? sel.split(".")[0] === "#" + el.id
        : (typeof el.matches === "function" && el.matches(sel))));
    },

    // Brings ONE panel to the front. All others keep their position, size,
    // content and relative order — nothing is moved in the DOM.
    bringToFront(el) {
      if (!el) return;
      if (this._zTop >= this.Z_CEILING) this._renumber();
      // Clamped as well as renumbered. _renumber leaves the counter at
      // Z_BASE + (open panels), so with more panels open at once than the band
      // has steps it would already sit on the ceiling — and the next increment
      // would put a panel on the rail's level, or past it into the popover
      // tier. Sharing the top step costs a tie broken by DOM order; crossing
      // the tier costs a menu drawn behind a panel.
      this._zTop = Math.min(this.Z_CEILING, this._zTop + 1);
      el.style.zIndex = String(this._zTop);
    },

    // Controlled renumbering, so the counter never runs into reserved
    // ranges. The existing order is preserved.
    _renumber() {
      const open = this._floatingEls()
        .filter(el => el.offsetParent !== null)
        .sort((a, b) => (parseInt(a.style.zIndex, 10) || this.Z_BASE)
                      - (parseInt(b.style.zIndex, 10) || this.Z_BASE));
      this._zTop = this.Z_BASE;
      for (const el of open) {
        this._zTop = Math.min(this.Z_CEILING, this._zTop + 1);
        el.style.zIndex = String(this._zTop);
      }
    },

    // Canonical default position from the shared CSS variables. Always
    // computed absolutely — NEVER relative to another panel, so a panel that
    // has already been moved neither affects the next one's start position
    // nor is moved itself.
    // `from` defaults to <html>, where the layout tokens are declared. It is
    // <body> for anything whose value is switched by a body CLASS — a custom
    // property declared on :root cannot be overridden higher up the tree, so
    // the rail's width has to be read where the class that changes it applies.
    _cssPx(name, fallback, from) {
      try {
        const v = getComputedStyle(from || document.documentElement).getPropertyValue(name);
        const n = parseFloat(v);
        if (Number.isFinite(n)) return n;
      } catch (_) {}
      return fallback;
    },
    placeAtDefault(el) {
      if (!el) return;
      const top = this._cssPx("--analysis-panel-default-top", 70);
      // The minimize rail (panelRail.js) occupies the right edge whenever it
      // holds a tab; --pv-rail-width is 0 the rest of the time. Read as a token
      // rather than hardcoded so the rail's width has exactly one definition,
      // in the stylesheet that draws it.
      const right = this._cssPx("--analysis-panel-default-right", 16)
                  + this._cssPx("--pv-rail-width", 0, document.body);
      // Right-aligned against the ACTUALLY rendered width; the shared default
      // is only a fallback while the panel has no layout width yet (e.g. a
      // freshly created Alluvial).
      const measured = el.getBoundingClientRect().width;
      const w = measured > 0 ? measured
                             : this._cssPx("--analysis-panel-default-width", 380);
      // Right-aligned in the viewport — the same reference box the
      // .analysis-popup rule (position:absolute without a positioned
      // ancestor) resolves against.
      this.placeAtViewportPosition(el, window.innerWidth - right - w, top);
      // Until the user moves or resizes it, this panel stays at the anchor:
      // _reclampAll() recomputes the position for every window size instead
      // of keeping a left value frozen once (otherwise, in full screen, a
      // 16px gap would grow to several hundred).
      this._autoAnchored.add(el);
    },

    // Marks a panel as positioned by the user: it stops following the shared
    // anchor and keeps its place. Public, so that a selfManaged panel
    // (violinPopup) with its own drag logic can set the same state.
    markUserPositioned(el) {
      if (el) this._autoAnchored.delete(el);
    },

    // Suppress/resume the "newly visible means newly opened" placement below,
    // for one visibility transition. Public because the minimize rail
    // (frontend/js/panelRail.js) is the only legitimate way a panel becomes
    // visible again WITHOUT being newly opened. Deliberately not a boolean
    // argument on placeAtDefault: the caller is not asking for a different
    // placement, it is asking for none at all.
    suppressAutoPlacement(el) { if (el) this._noAutoPlace.add(el); },
    releaseAutoPlacement(el) { if (el) this._noAutoPlace.delete(el); },

    // Moves a panel to an explicit VIEWPORT position through the SHARED
    // mechanism (--pv-left/--pv-top + .pv-panel-explicit-position). For
    // panels with their own drag implementation: a plain el.style.left is
    // beaten by this class's !important rule and would have no effect. The
    // caller clamps (every drag logic brings its own rules); this only
    // writes.
    setUserPosition(el, left, top) {
      if (!el) return;
      this.markUserPositioned(el);
      this._convertToExplicitPosition(el, left, top);
      this._managed.add(el);
    },

    // Wires the shared z-order centrally: a pointerdown listener in the
    // capture phase (it also raises a panel when a drag starts, since a drag
    // starts with pointerdown too) and a narrow MutationObserver that detects
    // ONLY the invisible -> visible transition. Exactly that transition means
    // "newly opened" or "undocked" and triggers placeAtDefault +
    // bringToFront; an already visible panel is only raised, never
    // repositioned.
    _wireStacking() {
      if (this._stackingWired) return;
      this._stackingWired = true;
      document.addEventListener("pointerdown", (e) => {
        for (const sel of this.FLOATING_ANALYSIS) {
          const hit = e.target && e.target.closest ? e.target.closest(sel) : null;
          if (hit) { this.bringToFront(hit); return; }
        }
      }, true);
      if (typeof MutationObserver === "undefined") return;
      const seen = new WeakMap();     // el -> { vis, display }
      const check = () => {
        // Collected, not acted on inline: tucking a covered panel away HIDES
        // it, which would change what counts as visible halfway through the
        // walk below.
        const opened = [];
        for (const el of this._floatingEls()) {
          const vis = el.offsetParent !== null;
          const display = el.style.display || "";
          const prev = seen.get(el) || { vis: false, display: null };
          seen.set(el, { vis, display });
          if (!vis) continue;
          // Every visible floating panel gets the shared minimize control. Done
          // here rather than in ten modules' markup, and here rather than at
          // wiring time, because several panels do not exist until the tool
          // that owns them first builds them.
          if (typeof PANEL_RAIL !== "undefined") PANEL_RAIL.ensureControls(el);
          if (!prev.vis) {
            // Newly opened / undocked: place canonically AND raise.
            // Exception: a panel brought back from the rail already has its
            // position (PANEL_RAIL / suppressAutoPlacement).
            if (!this._noAutoPlace.has(el)) this.placeAtDefault(el);
            this.bringToFront(el);
            // Placed and raised — now, and only now, is its box final, so this
            // is the point at which "what would this cover?" can be measured.
            opened.push(el);
          } else if (prev.display !== null && display !== prev.display) {
            // Already visible, but the open command set display again (a
            // tool call on an open panel): only raise it; position and size
            // stay untouched.
            this.bringToFront(el);
          }
        }
        if (typeof PANEL_RAIL !== "undefined") {
          for (const el of opened) PANEL_RAIL.minimizeCovered(el);
          // A tool re-opening its OWN panel does not go through
          // PANEL_RAIL.restore(), so this is where a tab that no longer stands
          // for anything hidden gets dropped.
          PANEL_RAIL._sync();
        }
      };
      const mo = this._stackingMo = new MutationObserver(check);
      for (const sel of this.FLOATING_ANALYSIS) {
        if (!sel.startsWith("#")) {
          // A family's members are built later, each observed as it is wired.
          for (const el of document.querySelectorAll(sel)) this._observeStacking(el);
          continue;
        }
        const el = document.querySelector(sel.split(".")[0]) || document.querySelector(sel);
        if (el) this._observeStacking(el);
      }
      check();
    },

    // Bring one panel element under the stacking observer above. Needed because
    // only the four static .analysis-popup panels exist when _wireStacking runs
    // — every DOCKABLE panel is built later by the tool that owns it, and
    // floats into document.body rather than into the #viewer-canvas-wrap this
    // file's other observer watches. Without this, those panels would never
    // be watched at all: their placement and z-order would come only from the
    // explicit calls in DOCKABLE_PANELS.undock(), and nothing else could tell
    // that they had just appeared. Called from _tryWire and ensureWired,
    // which between them run on every path that first puts such a panel on
    // screen.
    //
    // Deliberately does NOT run check() afterwards: at the moment a dockable
    // panel is wired it is already reparented and visible, so recording its
    // state now would mark the very transition being watched for as already
    // seen, and the "newly opened" branch would never fire for it.
    _observeStacking(el) {
      if (!this._stackingMo || !el || this._stackingObserved.has(el)) return;
      if (!this._isFloatingMember(el)) return;
      this._stackingObserved.add(el);
      this._stackingMo.observe(el, { attributes: true, attributeFilter: ["style", "class"] });
    },

    // Place a panel at an explicit VIEWPORT position, clamped into view, and
    // start tracking it for re-clamping on window resize.
    placeAtViewportPosition(el, left, top) {
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const l = Math.max(0, Math.min(Math.max(0, window.innerWidth - rect.width), left));
      const t = Math.max(0, Math.min(Math.max(0, window.innerHeight - rect.height), top));
      this._convertToExplicitPosition(el, l, t);
      this._managed.add(el);
    },

    // Stop managing a panel's explicit position/size and clear both, so it
    // returns to whatever its stylesheet/parent layout dictates. Idempotent.
    // Listeners and resize handles are deliberately LEFT in place: the element
    // itself is not being destroyed, and _wiredElements must stay accurate so a
    // later re-float never attaches a second set.
    releasePanel(el) {
      if (!el) return;
      // A docking panel must not carry a stranded rubber-band transform (or a
      // will-change hint) back into normal document flow.
      settleOvershoot(el);
      this._originCache.delete(el);
      this._managed.delete(el);
      this._autoAnchored.delete(el);
      el.classList.remove("pv-panel-explicit-position", "pv-panel-explicit-size");
      for (const prop of ["--pv-left", "--pv-top", "--pv-w", "--pv-h"]) el.style.removeProperty(prop);
    },

    // Converts a panel from its CSS-driven (often right/bottom-anchored)
    // default position to explicit left/top pinned at its CURRENT rendered
    // viewport position — zero visual jump, since the math below reproduces
    // the exact same on-screen spot. Called only once a real drag/resize
    // gesture has started, never at init() — see the file-level comment on
    // default-layout preservation.
    //
    // Uses the SAME custom-property + class technique as _setExplicitSize,
    // for the same reason: #scatter-control and #minimap-container both
    // have pre-existing `right`/`bottom: ... !important` rules (viewer.css),
    // and a stylesheet !important always beats a plain inline style — a
    // plain `el.style.bottom = "auto"` would be silently ignored, leaving
    // the OLD !important bottom active alongside the NEW explicit top. For
    // a panel whose height is otherwise 'auto' (e.g. Style, which has no
    // resize/explicit-height path at all), having both top AND bottom
    // simultaneously non-auto makes the browser STRETCH the height to fill
    // the gap between them — an unwanted size change from a pure drag.
    _convertToExplicitPosition(el, viewportLeft, viewportTop) {
      el.classList.add("pv-panel-explicit-position");
      this._setExplicitViewportPosition(el, viewportLeft, viewportTop);
    },

    // Origin of a panel's offsetParent, cached for the DURATION OF A GESTURE.
    //
    // _setExplicitViewportPosition needs it to turn a viewport position into
    // the parent-relative --pv-left/--pv-top the CSS consumes. Re-measuring on
    // every call would mean, on the drag path, a getBoundingClientRect() READ
    // immediately followed by a style WRITE, once per pointermove — the
    // classic read/write thrash, on the one path that runs at pointer rate.
    // An offsetParent cannot move while one of its own children is being
    // dragged, so one read per gesture is enough.
    //
    // Outside a gesture there is no cache and the read happens live
    // (placeAtDefault / releasePanel / _reclampAll).
    _originCache: new WeakMap(),
    _beginOriginCache(el) {
      const parent = el.offsetParent || document.body;
      const r = parent.getBoundingClientRect();
      this._originCache.set(el, { left: r.left, top: r.top });
    },
    _endOriginCache(el) { this._originCache.delete(el); },

    _setExplicitViewportPosition(el, viewportLeft, viewportTop) {
      let origin = this._originCache.get(el);
      if (!origin) {
        const parent = el.offsetParent || document.body;
        const parentRect = parent.getBoundingClientRect();
        origin = { left: parentRect.left, top: parentRect.top };
      }
      el.style.setProperty("--pv-left", (viewportLeft - origin.left) + "px");
      el.style.setProperty("--pv-top", (viewportTop - origin.top) + "px");
    },

    // Pins an explicit width/height via CSS custom properties (--pv-w/--pv-h)
    // consumed by the .pv-panel-explicit-size rule (panelInteractions.css),
    // rather than a plain inline style — some managed panels (e.g.
    // #minimap-container) have a pre-existing `width/height: ... !important`
    // rule for their default docked size, and a stylesheet !important always
    // beats a plain inline style, silently ignoring it. Custom properties
    // aren't subject to that override, so this is the one mechanism that
    // reliably works for every resizable panel regardless of its own CSS.
    _setExplicitSize(el, width, height) {
      el.classList.add("pv-panel-explicit-size");
      el.style.setProperty("--pv-w", width + "px");
      el.style.setProperty("--pv-h", height + "px");
    },

    // Re-clamps every manually-positioned panel back into the current
    // viewport on window resize, so moved panels come back into view when
    // the browser becomes smaller.
    _reclampAll() {
      for (const el of this._managed) {
        // A rubber-band transform — from a return still in flight, or from a
        // gesture the user is holding while the window resizes — would be
        // BAKED IN by the rect read below. Cancel the return and put the panel
        // on the bound it was already heading for. will-change is left alone:
        // if a gesture is still live it still needs the hint.
        if (isSpringing(el) || el.style.transform) {
          stopSpring(el);
          setOvershoot(el, 0, 0);
        }
        if (!el.isConnected) { this._managed.delete(el); this._autoAnchored.delete(el); continue; }
        if (el.offsetParent === null) continue;   // closed: placed anew when it opens anyway
        // Never moved: follow the anchor instead of a frozen pixel column.
        // placeAtDefault measures the CURRENT width, so it also covers the
        // narrower panel width of small viewports.
        if (this._autoAnchored.has(el)) { this.placeAtDefault(el); continue; }
        const rect = el.getBoundingClientRect();
        const left = Math.max(0, Math.min(Math.max(0, window.innerWidth - rect.width), rect.left));
        const top = Math.max(0, Math.min(Math.max(0, window.innerHeight - rect.height), rect.top));
        if (Math.abs(left - rect.left) > 0.5 || Math.abs(top - rect.top) > 0.5) {
          this._setExplicitViewportPosition(el, left, top);
        }
      }
    },

    // ---- dragging -----------------------------------------------------------
    _wireDrag(panel, el) {
      // Panels with a distinct <header> child (Style, Scale & Orientation,
      // UMAP inset) drag from it; MiniMap has no header sub-element, so the
      // whole container is the handle — its own canvas is still excluded
      // via NON_DRAG_SELECTOR below, so only the container's own padding
      // ring can actually start a drag.
      const handle = el.querySelector(":scope > header") || el;
      handle.classList.add("pv-panel-draggable");
      let drag = null;
      let rafId = null;

      // The ONE write of the gesture, coalesced to one per frame. Everything
      // pointermove does is record the latest sample, as on the resize path
      // below.
      const writeFrame = () => {
        rafId = null;
        if (!drag || !drag.armed) return;
        const dx = drag.lastX - drag.startClientX;
        const dy = drag.lastY - drag.startClientY;
        const rawLeft = drag.startLeft + dx;
        const rawTop = drag.startTop + dy;
        const left = Math.max(0, Math.min(drag.maxLeft, rawLeft));
        const top = Math.max(0, Math.min(drag.maxTop, rawTop));
        // Resist past the viewport instead of stopping dead. The in-bounds
        // travel still tracks the pointer 1:1 through left/top; only the part
        // past the edge goes through the transform layer (see setOvershoot).
        const ox = rubberband(rawLeft - left, drag.vw);
        const oy = rubberband(rawTop - top, drag.vh);
        // Velocity of the OVERSHOOT, not of the pointer. The rubber-band is
        // non-linear, so handing the raw finger speed to the return spring
        // would overshoot the way back; the seam must match what is
        // actually on screen.
        const now = performance.now();
        const dt = now - drag.overT;
        if (dt > 0) {
          drag.overVX = ((ox - drag.overX) / dt) * 1000;
          drag.overVY = ((oy - drag.overY) / dt) * 1000;
        }
        drag.overX = ox; drag.overY = oy; drag.overT = now;
        this._setExplicitViewportPosition(el, left, top);
        setOvershoot(el, ox, oy);
      };
      const schedule = () => {
        if (rafId == null) rafId = requestAnimationFrame(writeFrame);
      };

      const endDrag = () => {
        if (!drag) return;
        const d = drag;
        drag = null;
        if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
        if (d.armed) {
          try { handle.releasePointerCapture(d.pointerId); } catch (_) { /* already released */ }
          handle.classList.remove("pv-panel-dragging");
          el.classList.remove("pv-panel-active-interaction");
          document.body.classList.remove("pv-panel-noselect");
          this._endOriginCache(el);
          // Spring the overshoot home, entering at the speed the
          // rubber-band was actually travelling, so the release has no seam.
          if ((d.overX || d.overY) && motionOn()) {
            springScalars(el,
              [{ from: d.overX, to: 0, v0: d.overVX },
               { from: d.overY, to: 0, v0: d.overVY }],
              baseResponse(),
              (v) => setOvershoot(el, v[0], v[1]),
              () => { el.style.willChange = ""; });
          } else {
            settleOvershoot(el);      // reduced motion: land, do not travel
          }
        } else if (el.style.willChange) {
          // Belt and braces. No drag ever armed, so no spring can be starting
          // here; anything still on will-change is a leftover and must come off.
          el.style.willChange = "";
        }
        if (this._active && this._active.key === panel.key && this._active.kind === "drag") this._active = null;
      };

      handle.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return; // primary pointer button only
        if (this._active) return;   // only one active drag/resize at a time
        if (e.target.closest(NON_DRAG_SELECTOR)) return;
        // A new touch owns the panel immediately and must start from the
        // PRESENTATION value. If a return spring is still in flight, stop it
        // and fold the overshoot it had not yet given back into left/top, so
        // clearing the transform is visually a no-op instead of a jump. Only
        // an ALREADY-converted panel can be in this state, so this does not
        // breach the "never position anything before a real gesture" contract.
        if (isSpringing(el)) {
          stopSpring(el);
          const live = el.getBoundingClientRect();
          this._setExplicitViewportPosition(el, live.left, live.top);
          setOvershoot(el, 0, 0);
          // stop() deliberately does NOT run the spring's onDone, and onDone is
          // the only thing that clears the compositor hint. Without this line a
          // pointerdown that interrupts a return spring and then fails to arm
          // (i.e. a plain click, the common case) strands
          // `will-change: transform` on the panel forever — a permanently
          // promoted layer on a page holding a live WebGL context.
          el.style.willChange = "";
        }
        const rect = el.getBoundingClientRect();
        drag = {
          pointerId: e.pointerId, startClientX: e.clientX, startClientY: e.clientY,
          startLeft: rect.left, startTop: rect.top, width: rect.width, height: rect.height,
          lastX: e.clientX, lastY: e.clientY,
          // Measured once: the viewport cannot resize under a captured pointer
          // without a resize event, and _reclampAll handles that case.
          vw: window.innerWidth, vh: window.innerHeight,
          maxLeft: Math.max(0, window.innerWidth - rect.width),
          maxTop: Math.max(0, window.innerHeight - rect.height),
          overX: 0, overY: 0, overVX: 0, overVY: 0, overT: performance.now(),
          armed: false,
        };
      });

      handle.addEventListener("pointermove", (e) => {
        if (!drag || drag.pointerId !== e.pointerId) return;
        drag.lastX = e.clientX; drag.lastY = e.clientY;
        if (!drag.armed) {
          if (Math.hypot(e.clientX - drag.startClientX, e.clientY - drag.startClientY) < MOVE_THRESHOLD_PX) return;
          drag.armed = true;
          this._active = { key: panel.key, kind: "drag", cancel: endDrag };
          try { handle.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
          handle.classList.add("pv-panel-dragging");
          el.classList.add("pv-panel-active-interaction");
          document.body.classList.add("pv-panel-noselect");
          // Hint the compositor for the duration of the gesture only,
          // and only for the property that actually moves on it (the
          // rubber-band transform). Taken back in endDrag, or when the return
          // spring settles.
          el.style.willChange = "transform";
          this._beginOriginCache(el);
          // Convert to explicit left/top NOW, anchored at the CURRENT
          // rendered position — this is the only place drag ever writes
          // position, and only after the movement threshold is exceeded.
          this._convertToExplicitPosition(el, drag.startLeft, drag.startTop);
          this._managed.add(el);
          this.markUserPositioned(el);   // the user's position applies from now on
        }
        schedule();
      });

      handle.addEventListener("pointerup", (e) => { if (drag && drag.pointerId === e.pointerId) endDrag(); });
      handle.addEventListener("pointercancel", (e) => { if (drag && drag.pointerId === e.pointerId) endDrag(); });
    },

    // ---- resizing -------------------------------------------------------------
    _wireResize(panel, el) {
      const minSize = MIN_SIZE[panel.key] || { w: 120, h: 90 };
      const redraw = RESIZE_REDRAW[panel.key];
      // Top corner handles sit just below the header (if any) so they never
      // cover header content (icon/title/close button) — a measured offset
      // rather than a hardcoded guess.
      const header = el.querySelector(":scope > header");
      const topOffset = header ? Math.max(2, Math.round(header.getBoundingClientRect().height) + 2) : 2;

      let resize = null;
      let rafId = null;
      const scheduleRedraw = () => {
        if (!redraw || rafId != null) return;
        rafId = requestAnimationFrame(() => { rafId = null; redraw(el); });
      };

      // A resize is anchored at the corner OPPOSITE the handle, so position is
      // a pure function of size. One writer for both, used by the pointermove
      // path and by the spring-back below, so they cannot disagree.
      const applyBox = (r, w, h) => {
        const left = r.corner.edgeX === "right" ? r.startLeft : r.startRight - w;
        const top = r.corner.edgeY === "bottom" ? r.startTop : r.startBottom - h;
        this._setExplicitViewportPosition(el, left, top);
        this._setExplicitSize(el, w, h);
      };

      const endResize = () => {
        if (!resize) return;
        const r = resize;
        resize = null;
        const h = r.handle;
        try { h.releasePointerCapture(r.pointerId); } catch (_) { /* already released */ }
        h.classList.remove("pv-resize-active");
        el.classList.remove("pv-panel-active-interaction");
        document.body.classList.remove("pv-panel-noselect", "pv-panel-resizing-diagonal");
        if (rafId != null) { cancelAnimationFrame(rafId); rafId = null; }
        this._endOriginCache(el);
        // The rubber-band let the box travel past its min/max while the
        // pointer was down; give that back, springing rather than snapping,
        // and enter at the speed the edge was actually moving.
        //
        // Unlike a drag, a size overshoot cannot be carried on a transform
        // (scaling would distort the content), so this DOES write width/height
        // per frame — but through the SAME rAF-coalesced redraw the drag
        // itself used, so a 300 ms spring-back costs exactly what 300 ms more
        // dragging would have cost. Nothing new runs per frame.
        const wT = Math.max(r.minW, Math.min(r.maxW, r.lastW));
        const hT = Math.max(r.minH, Math.min(r.maxH, r.lastH));
        const finish = () => {
          applyBox(r, wT, hT);
          el.style.willChange = "";
          if (redraw) redraw(el); // final, unthrottled: the last frame is exact
        };
        if (!motionOn() ||
            (Math.abs(r.lastW - wT) < 0.5 && Math.abs(r.lastH - hT) < 0.5)) {
          finish();
        } else {
          springScalars(el,
            [{ from: r.lastW, to: wT, v0: r.velW },
             { from: r.lastH, to: hT, v0: r.velH }],
            baseResponse(),
            (v) => { applyBox(r, v[0], v[1]); scheduleRedraw(); },
            finish);
        }
        if (this._active && this._active.key === panel.key && this._active.kind === "resize") this._active = null;
      };

      const corners = [
        { cls: "tl", edgeX: "left", edgeY: "top" },
        { cls: "tr", edgeX: "right", edgeY: "top" },
        { cls: "bl", edgeX: "left", edgeY: "bottom" },
        { cls: "br", edgeX: "right", edgeY: "bottom" },
      ];
      for (const corner of corners) {
        const handle = document.createElement("div");
        handle.className = `pv-resize-handle pv-resize-${corner.cls}`;
        handle.setAttribute("aria-hidden", "true");
        if (corner.edgeY === "top") handle.style.top = topOffset + "px";
        el.appendChild(handle);

        handle.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          if (this._active) return;
          e.stopPropagation(); // never let this reach the panel's own drag handler
          // Same reasoning as the drag path: a return spring still in
          // flight is abandoned, and the panel is pinned where it visibly is.
          if (isSpringing(el)) settleOvershoot(el);
          const rect = el.getBoundingClientRect();
          const startRight = rect.left + rect.width;
          const startBottom = rect.top + rect.height;
          resize = {
            pointerId: e.pointerId, handle, corner,
            startClientX: e.clientX, startClientY: e.clientY,
            startLeft: rect.left, startTop: rect.top, startWidth: rect.width, startHeight: rect.height,
            startRight, startBottom,
            // Bounds and the viewport are fixed for the gesture — no reason to
            // recompute them on every move.
            vw: window.innerWidth, vh: window.innerHeight,
            minW: minSize.w, minH: minSize.h,
            maxW: corner.edgeX === "right"
              ? Math.max(minSize.w, window.innerWidth - rect.left - EDGE_MARGIN)
              : Math.max(minSize.w, startRight - EDGE_MARGIN),
            maxH: corner.edgeY === "bottom"
              ? Math.max(minSize.h, window.innerHeight - rect.top - EDGE_MARGIN)
              : Math.max(minSize.h, startBottom - EDGE_MARGIN),
            // Live box + its velocity, for the velocity handoff into the spring-back.
            lastW: rect.width, lastH: rect.height,
            velW: 0, velH: 0, lastT: performance.now(),
          };
          this._active = { key: panel.key, kind: "resize", cancel: endResize };
          try { handle.setPointerCapture(e.pointerId); } catch (_) { /* best-effort */ }
          handle.classList.add("pv-resize-active");
          el.classList.add("pv-panel-active-interaction");
          // All four corner handles resize diagonally — keep the nwse-resize
          // cursor for the whole drag, even after the pointer leaves the handle.
          document.body.classList.add("pv-panel-noselect", "pv-panel-resizing-diagonal");
          // The box itself is what moves here, so that is what gets the
          // hint; dropped again when the gesture (and its spring-back) ends.
          el.style.willChange = "width, height";
          this._beginOriginCache(el);
          this._convertToExplicitPosition(el, rect.left, rect.top);
          this._setExplicitSize(el, rect.width, rect.height);
          this._managed.add(el);
          this.markUserPositioned(el);   // own size => own position
        });
      }

      window.addEventListener("pointermove", (e) => {
        if (!resize || resize.pointerId !== e.pointerId) return;
        const r = resize;
        const dx = e.clientX - r.startClientX;
        const dy = e.clientY - r.startClientY;

        // The min-size floor and the viewport ceiling are both walls, and
        // both give before they stop. The RESISTED size is what gets
        // written, so the panel visibly pushes back rather than freezing. The
        // floor is scaled by the panel's own minimum (a 300px-min panel should
        // not need viewport-sized travel to feel it); the ceiling is scaled by
        // the viewport, which is the thing being exceeded.
        const rawW = r.corner.edgeX === "right" ? r.startWidth + dx : r.startWidth - dx;
        const rawH = r.corner.edgeY === "bottom" ? r.startHeight + dy : r.startHeight - dy;
        const newWidth = Math.max(1, softClamp(rawW, r.minW, r.maxW, r.minW, r.vw));
        const newHeight = Math.max(1, softClamp(rawH, r.minH, r.maxH, r.minH, r.vh));

        const now = performance.now();
        const dt = now - r.lastT;
        if (dt > 0) {
          r.velW = ((newWidth - r.lastW) / dt) * 1000;
          r.velH = ((newHeight - r.lastH) / dt) * 1000;
        }
        r.lastW = newWidth; r.lastH = newHeight; r.lastT = now;

        applyBox(r, newWidth, newHeight);
        scheduleRedraw();
      });
      window.addEventListener("pointerup", (e) => { if (resize && resize.pointerId === e.pointerId) endResize(); });
      window.addEventListener("pointercancel", (e) => { if (resize && resize.pointerId === e.pointerId) endResize(); });
    },
  };

  window.PANEL_INTERACTIONS = PANEL_INTERACTIONS;
})();
