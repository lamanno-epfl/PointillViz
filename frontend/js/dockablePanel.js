// =========================================================================
// DOCKABLE_PANELS — shared dock/undock controller for analysis panels
// =========================================================================
// ONE panel element, TWO possible parents. This controller owns everything
// that is generic about that arrangement:
//
//   * the docked/floating state (the single source of truth for a panel),
//   * reparenting the EXISTING element with appendChild — never a rebuild,
//     never a copy, so listeners, observers, focus, form values, canvas
//     bitmaps and rendered SVG all survive a location change untouched,
//   * the generic `.pv-panel-floating` chrome class plus any tool-specific
//     floating classes the tool needs (its own selectors, module hooks),
//   * `data-no-drag` while docked — PANEL_INTERACTIONS' documented opt-out,
//   * dock/undock button visibility,
//   * the coupling to PANEL_INTERACTIONS: releasePanel on dock,
//     placeAtDefault / placeAtViewportPosition and bringToFront on undock.
//
// It knows NOTHING about what a panel contains. No computation, no rendering,
// no SVG, no tooltips, no controls, no results, no tool-specific selectors.
// Everything module-specific happens through the hooks below, which are the
// only way tool code crosses this boundary:
//
//   beforeUndock({at})            about to leave the dock host
//   beforeDock()                  about to return to the dock host — only ever
//                                 fired once the transition is known to succeed
//   onSyncDom({floating})         tool-owned DOM outputs of the SAME state
//                                 (placeholders, drag feedback, …). Runs at
//                                 exactly the point the generic outputs are
//                                 applied, so a tool never needs its own
//                                 location listener.
//   afterLocationChange({floating, rehosted})
//                                 the transition is complete — re-layout,
//                                 re-render from cached results, etc.
//                                 `rehosted` is true only for a dock-host swap
//                                 (setDockHost while docked), where the
//                                 location did not change but the parent did.
//   onDestroy()                   the controller is going away
//
// PANEL_INTERACTIONS is a HARD dependency for placement, clamping, z-order and
// release, validated once in create(). There is deliberately NO fallback
// implementation here: a second placement path would mean the canonical
// position could come from two sources.
// =========================================================================

// Every PANEL_INTERACTIONS operation this controller needs. Checked once at
// creation so a controller is never half-functional at transition time.
const DOCKABLE_PANEL_REQUIRED_PI = [
  "releasePanel", "placeAtDefault", "placeAtViewportPosition", "bringToFront",
];

const DOCKABLE_PANELS = {
  // key -> controller. One controller per panel key; creating a second one for
  // the same key disposes the first, so a re-mount or dataset switch can never
  // leave two controllers fighting over the same element.
  _controllers: new Map(),

  create(config) {
    const key = config && config.key;
    if (!key) throw new Error("DOCKABLE_PANELS.create: `key` is required");
    if (!config.panel) throw new Error("DOCKABLE_PANELS.create: `panel` is required");
    // Hard dependency check. Failing loudly here is deliberate: a controller
    // that silently skipped placement, z-order or release would leave panels
    // stuck at the wrong position or permanently pinned to an explicit size,
    // which is far harder to diagnose than a thrown error at creation.
    const PI = (typeof PANEL_INTERACTIONS !== "undefined") ? PANEL_INTERACTIONS : null;
    if (!PI) {
      throw new Error(
        `DOCKABLE_PANELS.create("${key}"): PANEL_INTERACTIONS is not loaded. ` +
        "It is a hard dependency (placement, clamping, z-order, release) and " +
        "this controller has no fallback implementation — load " +
        "frontend/js/panelInteractions.js before creating a dockable panel.");
    }
    const missing = DOCKABLE_PANEL_REQUIRED_PI.filter(op => typeof PI[op] !== "function");
    if (missing.length) {
      throw new Error(
        `DOCKABLE_PANELS.create("${key}"): PANEL_INTERACTIONS is missing required ` +
        `operation(s): ${missing.join(", ")}.`);
    }
    const previous = this._controllers.get(key);
    if (previous) previous.destroy();
    const controller = makeDockablePanel(config, PI);
    this._controllers.set(key, controller);
    // Initial DOM sync so the panel's classes, [data-no-drag] and button
    // visibility match the starting state without the tool asserting them.
    controller.syncDom();
    return controller;
  },

  get(key) { return this._controllers.get(key) || null; },

  destroy(key) {
    const c = this._controllers.get(key);
    if (c) c.destroy();
  },
};

// Accepts an element, a CSS selector resolved against the panel, or a
// zero-argument function returning either. The function form lets a tool keep
// ownership of a host that changes over time (e.g. a sidebar block rebuilt per
// dataset) without a second copy of that reference living here.
function _dockableResolve(value, panel) {
  const v = typeof value === "function" ? value() : value;
  if (!v) return null;
  if (typeof v === "string") return panel ? panel.querySelector(v) : null;
  return v;
}

// A host is only usable if it can actually take the panel AND is part of the
// document. Appending into a detached node would silently pull the panel out
// of the page — worse than refusing the transition.
function _dockableUsableHost(node) {
  return !!(node && typeof node.appendChild === "function" && node.isConnected !== false);
}

// An explicit spot is honoured only when BOTH coordinates are real numbers.
// Anything else (undefined, NaN, a partially-built object from a cancelled
// gesture) falls back to the shared default placement rather than moving the
// panel to an undefined position.
function _dockableValidSpot(at) {
  return !!(at && Number.isFinite(at.left) && Number.isFinite(at.top));
}

function makeDockablePanel(config, PI) {
  const hooks = config.hooks || config;
  const floatingClasses = Array.isArray(config.floatingClasses)
    ? config.floatingClasses.filter(Boolean)
    : [];

  return {
    key: config.key,
    _panel: config.panel,
    _floating: config.startFloating === true,
    _destroyed: false,
    _gestures: null,          // optional drag-out / drop-to-dock wiring

    // ---- internals ------------------------------------------------------
    _hook(name, arg) {
      const fn = hooks && hooks[name];
      if (typeof fn === "function") fn(arg);
    },
    _dockHostEl() { return _dockableResolve(config.dockHost, this._panel); },
    _floatHostEl() {
      // Default floating layer: the body's own coordinate space, the SAME one
      // the .analysis-popup family resolves against. A clipping container
      // (overflow:hidden) must never be used here.
      const host = _dockableResolve(config.floatHost, this._panel);
      return _dockableUsableHost(host) ? host : document.body;
    },

    // ---- state ----------------------------------------------------------
    isFloating() { return this._floating; },
    isDocked() { return !this._floating; },
    panel() { return this._panel; },
    // Whatever setDockHost last recorded — an element, a selector, or the
    // resolver function a module handed in at creation. Exists so a caller
    // that borrows the panel for a moment (reparenting it via setDockHost,
    // then setDockHost back) can restore the exact previous target without
    // keeping a second, parallel record of it.
    dockHostConfig() { return config.dockHost; },

    // Points the controller at a different dock target.
    //
    // While DOCKED this performs the rehost that a rebuilt sidebar needs: the
    // SAME panel element is moved into the new host with appendChild, so
    // controls, canvas, results, listeners and focus all survive and nothing
    // is rebuilt or re-registered. While FLOATING it only records the new
    // target for the eventual dock() — the panel is not moved.
    //
    // The candidate is resolved and validated BEFORE it is stored. A rejected
    // candidate therefore leaves the last usable dock target in place: a
    // transient or disconnected host cannot strand the panel by overwriting
    // the only place it could still dock to. Nothing else changes either — no
    // move, no state flip, no classes, no hooks.
    //
    // Returns true only when the panel was actually reparented.
    setDockHost(host) {
      if (this._destroyed || !this._panel) return false;
      const next = _dockableResolve(host, this._panel);
      if (!_dockableUsableHost(next)) return false;      // keep the previous target
      if (this._floating) {
        // Remember the new target and MOVE the placeholder there; the floating
        // panel itself stays exactly where the user put it.
        config.dockHost = host;
        this._syncPlaceholder();
        return false;
      }
      if (this._panel.parentNode === next) { config.dockHost = host; return false; } // same host — no-op
      config.dockHost = host;
      next.appendChild(this._panel);                     // reparent, never rebuild
      this.syncDom();
      this._hook("afterLocationChange", { floating: false, rehosted: true });
      return true;
    },

    // ---- DOM outputs of the current state -------------------------------
    // Idempotent by construction (classList.toggle + explicit attribute
    // state), so calling it repeatedly can never stack anything up.
    syncDom() {
      const panel = this._panel;
      if (!panel) return;
      const floating = this._floating;
      panel.classList.toggle("pv-panel-floating", floating);
      for (const cls of floatingClasses) panel.classList.toggle(cls, floating);
      // PANEL_INTERACTIONS' own opt-out, carried on the panel ROOT while
      // docked: closest() from any target inside the panel finds the root, so
      // the shared manager's pointerdown bails out and a docked panel is never
      // draggable or resizable by it.
      if (floating) panel.removeAttribute("data-no-drag");
      else panel.setAttribute("data-no-drag", "");
      const undockBtn = _dockableResolve(config.undockButton, panel);
      const dockBtn = _dockableResolve(config.dockButton, panel);
      if (undockBtn) undockBtn.hidden = floating;
      if (dockBtn) dockBtn.hidden = !floating;
      // The placeholder is a pure output of the dock state too, so it is kept
      // in lockstep here rather than from a second listener.
      this._syncPlaceholder();
      this._hook("onSyncDom", { floating });
    },

    // ---- transitions ----------------------------------------------------
    // `at` — {left, top} in viewport coordinates. Supplied by a drag-out
    // gesture so the panel stays under the pointer; omitted (or invalid) for
    // the button, which uses the shared default placement. Exactly ONE
    // placement call happens per undock, so the canonical position has a
    // single source.
    undock(at) {
      if (this._destroyed || !this._panel || this._floating) return false;
      this._hook("beforeUndock", { at: _dockableValidSpot(at) ? at : null });
      this._floating = true;
      this._floatHostEl().appendChild(this._panel);   // reparent, never rebuild
      this.syncDom();
      // A dockable panel is created dynamically inside a sidebar and floats
      // into the shared layer (document.body), so neither PANEL_INTERACTIONS'
      // init() sweep nor its #viewer-canvas-wrap observer is guaranteed to
      // have seen it. Ask the manager to wire drag/resize now that the panel
      // actually needs them. _tryWire is idempotent per element, so a panel
      // that was already wired is untouched. Optional-guarded so this is not
      // a hard requirement on the manager.
      if (typeof PI.ensureWired === "function") PI.ensureWired(this._panel);
      if (_dockableValidSpot(at)) PI.placeAtViewportPosition(this._panel, at.left, at.top);
      else PI.placeAtDefault(this._panel);
      PI.bringToFront(this._panel);
      this._hook("afterLocationChange", { floating: true, rehosted: false });
      return true;
    },

    // Refuses the whole transition unless a usable dock host exists. The host
    // is resolved and validated BEFORE the beforeDock hook, before the state
    // flips and before releasePanel — so a failed dock leaves the panel
    // floating, its chrome classes intact and its explicit position/size still
    // applied. isDocked() can therefore never report true while the panel is
    // still sitting in the floating host.
    dock() {
      if (this._destroyed || !this._panel || !this._floating) return false;
      const host = this._dockHostEl();
      if (!_dockableUsableHost(host)) return false;
      this._hook("beforeDock", {});
      this._floating = false;
      // Hand the panel back to normal document flow: the shared manager drops
      // its explicit position/size so the dock host's layout governs again.
      PI.releasePanel(this._panel);
      host.appendChild(this._panel);                 // reparent, never rebuild
      this.syncDom();
      this._hook("afterLocationChange", { floating: false, rehosted: false });
      return true;
    },

    // Continuous placement during a drag. Routed through the shared manager so
    // viewport clamping and the explicit-position mechanism are the SAME ones
    // drag and resize use — tools must never position a floating panel
    // themselves.
    placeAt(left, top) {
      if (this._destroyed || !this._panel || !this._floating) return false;
      if (!_dockableValidSpot({ left, top })) return false;
      PI.placeAtViewportPosition(this._panel, left, top);
      return true;
    },

    // Raises this panel in the SHARED z-order. Exists so a tool that needs to
    // surface its own already-floating panel (e.g. a Tools launcher) never has
    // to reach into PANEL_INTERACTIONS itself — z-order stays a controller
    // responsibility with a single implementation. No-op while docked, since a
    // docked panel is not part of the floating stack at all.
    bringToFront() {
      if (this._destroyed || !this._panel || !this._floating) return false;
      PI.bringToFront(this._panel);
      return true;
    },


    // ---- optional dock gestures (drag-out / drop-to-dock) ----------------
    // Opt-in: a controller without this call has no dock gestures.
    // Idempotent — calling it twice re-uses the same wiring instead of
    // stacking a second gesture.
    //
    // What this owns: the placeholder that marks the panel's dock slot while
    // it floats, the drop-target highlight, the movement threshold, the
    // drag-out transition, the pointer-capture handover across the reparent,
    // and every temporary state that must not outlive the gesture.
    //
    // What it does NOT own: the dock state and the reparenting (still dock()/
    // undock() above) and the actual movement of a floating panel (still
    // PANEL_INTERACTIONS, reached through placeAt()). While the panel already
    // floats this gesture is purely an OBSERVER of the same header press the
    // shared manager is handling, so the two never move the panel at once.
    enableDockGestures(gestureConfig) {
      if (this._destroyed || !this._panel) return false;
      if (this._gestures) return true;                 // already wired
      this._gestures = makeDockGestures(this, gestureConfig || {});
      this._gestures.wire();
      this._syncPlaceholder();
      return true;
    },

    // Placeholder presence follows the dock state; its HOST follows the
    // current dock target. Called from syncDom() and from setDockHost(), so a
    // rebuilt sidebar moves the placeholder without touching the panel.
    _syncPlaceholder() {
      if (!this._gestures) return;
      this._gestures.syncPlaceholder(this._floating, this._dockHostEl());
    },

    // ---- disposal -------------------------------------------------------
    // Releases only what this controller owns: its own panel's explicit
    // position/size and its own registry slot. It deliberately does NOT remove
    // the element from the DOM — the tool owns the element's existence — and
    // never touches another panel's PANEL_INTERACTIONS state.
    destroy() {
      if (this._destroyed) return;
      this._destroyed = true;
      if (this._gestures) { this._gestures.dispose(); this._gestures = null; }
      this._hook("onDestroy", {});
      if (this._panel) PI.releasePanel(this._panel);
      // Ownership check: only unregister while this slot is still ours, so a
      // controller created for the same key in the meantime survives.
      if (DOCKABLE_PANELS._controllers.get(this.key) === this) {
        DOCKABLE_PANELS._controllers.delete(this.key);
      }
      this._panel = null;
      this._floating = false;
    },
  };
}

// =========================================================================
// Shared dock gestures: drag-out-to-undock, drop-to-dock, and the inline
// placeholder that marks the panel's dock slot while it floats.
// =========================================================================
// Nothing here knows a tool selector or a tool's contents: every panel-
// specific detail (which surface starts a drag, which elements never do, the
// placeholder wording, an extra CSS class) comes from the config.
//
// Division of labour, as in the rest of this file:
//   * the CONTROLLER owns dock state and reparenting — this code only ever
//     calls its public dock() / undock({left,top}) / placeAt();
//   * PANEL_INTERACTIONS owns the movement of an already-floating panel. While
//     floating this gesture is a pure OBSERVER of the same header press, so
//     the two never move the panel simultaneously;
//   * this code owns only the placeholder, the drop highlight, the movement
//     threshold and the pointer bookkeeping.

const DOCK_GESTURE_THRESHOLD_PX = 6;   // matches PANEL_INTERACTIONS' own order of magnitude

// Elements a panel drag must never START from, checked with closest() at
// pointerdown. Generic baseline; a tool can extend it (e.g. its plot surface).
const DOCK_GESTURE_NON_DRAG = [
  "a[href]", "button", "input", "select", "textarea", "option", "optgroup",
  "label", "summary", "details", "[contenteditable]:not([contenteditable='false'])",
  "[role='button']", "[role='link']", "[role='checkbox']", "[role='radio']",
  "[role='switch']", "[role='tab']", "[role='menuitem']", "[role='listbox']",
  "[role='option']", "[role='slider']", "[role='spinbutton']", "[role='textbox']",
  "[tabindex]:not([tabindex='-1'])",
  "canvas", "svg", ".pv-resize-handle", "[data-no-drag]",
].join(", ");

// Window-level cancels are registered ONCE per page session, not per panel, so
// rebuilding panels can never stack duplicates. Each live gesture registers
// itself here and is ended on blur / tab hide.
const _dockGestureCancelSet = new Set();
let _dockGestureCancelWired = false;
function _wireDockGestureGlobalCancel() {
  if (_dockGestureCancelWired) return;
  _dockGestureCancelWired = true;
  const cancelAll = () => { for (const fn of Array.from(_dockGestureCancelSet)) fn(); };
  window.addEventListener("blur", cancelAll);
  document.addEventListener("visibilitychange", () => { if (document.hidden) cancelAll(); });
}

function makeDockGestures(controller, cfg) {
  const ph = cfg.placeholder || {};
  const messages = {
    idle: ph.message || "This panel is open as a floating panel.",
    drop: ph.dropMessage || "Drop to dock",
    button: ph.dockLabel || "Dock here",
  };
  const nonDrag = cfg.nonDragSelector
    ? `${DOCK_GESTURE_NON_DRAG}, ${cfg.nonDragSelector}`
    : DOCK_GESTURE_NON_DRAG;
  // While DOCKED the drag may start from this element (Alluvial: the whole
  // panel; Colocalization: only its header). While FLOATING the press must
  // begin inside `floatingHandle`, matching where PANEL_INTERACTIONS itself
  // drags from, so a press on the body never produces drop feedback for a
  // panel that is not actually moving.
  const surfaceOf = () => _dockableResolve(cfg.dragSurface, controller.panel()) || controller.panel();
  const handleSel = cfg.floatingHandle || ":scope > header";

  let g = null;                 // live gesture, or null
  let placeholderEl = null;
  let surface = null;
  let listeners = [];           // [target, type, fn]

  const on = (target, type, fn) => { target.addEventListener(type, fn); listeners.push([target, type, fn]); };

  const setDragging = (active) => {
    const panel = controller.panel();
    if (panel) panel.classList.toggle("pv-panel-dragging", !!active);
    if (typeof cfg.onDragStateChange === "function") cfg.onDragStateChange(!!active);
  };

  // ---- placeholder ------------------------------------------------------
  const buildPlaceholder = () => {
    const el = document.createElement("div");
    el.className = "pv-dock-placeholder" + (ph.className ? " " + ph.className : "");
    const msg = document.createElement("p");
    msg.className = "muted pv-dock-placeholder-message"
      + (ph.messageClassName ? " " + ph.messageClassName : "");
    msg.textContent = messages.idle;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-mini pv-dock-here" + (ph.buttonClassName ? " " + ph.buttonClassName : "");
    btn.textContent = messages.button;
    // Optional distinct accessible name. The visible label is necessarily
    // short ("Dock here"), which does not say WHERE the slot is; a panel whose
    // dock target lives inside a specific tab can spell that out for screen
    // readers without lengthening the button. Panels that do not pass one keep
    // the visible text as their accessible name, unchanged.
    if (ph.ariaLabel) btn.setAttribute("aria-label", ph.ariaLabel);
    // The button docks the SAME instance through the controller — never a
    // second dock path, and never a rebuild.
    btn.addEventListener("click", (e) => { e.stopPropagation(); controller.dock(); });
    el.appendChild(msg);
    el.appendChild(btn);
    return el;
  };

  const removePlaceholder = () => {
    if (placeholderEl) placeholderEl.remove();
    placeholderEl = null;
  };

  // Exactly one placeholder, always in the CURRENT dock host. A rebuilt
  // sidebar therefore moves it without touching the floating panel, and no
  // orphan can stay behind in a detached host.
  const syncPlaceholder = (floating, host) => {
    if (!floating) { removePlaceholder(); return; }
    if (!_dockableUsableHost(host)) { removePlaceholder(); return; }
    if (placeholderEl && placeholderEl.parentNode === host) return;
    if (!placeholderEl) placeholderEl = buildPlaceholder();
    host.appendChild(placeholderEl);
  };

  const setDropActive = (active) => {
    if (!placeholderEl) return;
    if (placeholderEl.classList.contains("drop-active") === !!active) return;
    placeholderEl.classList.toggle("drop-active", !!active);
    const msg = placeholderEl.querySelector(".pv-dock-placeholder-message");
    if (msg) msg.textContent = active ? messages.drop : messages.idle;
  };

  // A drop target only when the placeholder is genuinely on screen: with Stats
  // inactive it has no layout box at all and must never accept a drop.
  const pointerOverPlaceholder = (x, y) => {
    if (!placeholderEl) return false;
    const r = placeholderEl.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  };

  // ---- gesture ----------------------------------------------------------
  // `commit` is true ONLY for a real pointerup. An abort — pointercancel, a
  // lost capture, window blur, a hidden tab — must end the gesture completely
  // WITHOUT docking: the user never released over the target, so treating it as
  // a drop would move the panel behind their back. Either way every temporary
  // state (capture, body classes, drag outline, drop highlight) is cleared.
  const endGesture = (commit) => {
    if (!g) return;
    const wasArmed = g.armed, overDrop = g.overDrop;
    if (g.captured) {
      try { (g.captureEl || surface).releasePointerCapture(g.pointerId); } catch (_) { /* already gone */ }
    }
    document.body.classList.remove("pv-panel-noselect");
    g = null;
    _dockGestureCancelSet.delete(abortGesture);
    setDragging(false);
    if (commit && wasArmed && controller.isFloating() && overDrop) {
      // Dock on the NEXT frame so the shared manager's own pointerup cleanup
      // (capture release, drag classes) completes first and the two never
      // fight over the same pointer.
      requestAnimationFrame(() => controller.dock());
    } else {
      setDropActive(false);
    }
  };

  const abortGesture = () => endGesture(false);

  const onPointerDown = (e) => {
    if (e.button !== 0) return;                       // primary pointer only
    const blocked = e.target.closest && e.target.closest(nonDrag);
    // A match on the panel ROOT is ignored: it carries [data-no-drag] while
    // docked purely to opt PANEL_INTERACTIONS out, and must not veto this.
    if (blocked && blocked !== controller.panel() && blocked !== surface) return;
    if (controller.isFloating()) {
      const handle = e.target.closest && e.target.closest(handleSel === ":scope > header" ? "header" : handleSel);
      if (!handle || !controller.panel().contains(handle)) return;
    }
    g = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, armed: false, overDrop: false };
    _dockGestureCancelSet.add(abortGesture);
    // Suppress the browser's native text-selection drag for this gesture, so
    // pressing on panel text never sweeps a selection across the sidebar.
    e.preventDefault();
    document.body.classList.add("pv-panel-noselect");
    const sel = window.getSelection && window.getSelection();
    if (sel && sel.rangeCount) sel.removeAllRanges();
    // WHICH element captures matters. Docked, this gesture owns the movement,
    // so the surface captures. Floating, PANEL_INTERACTIONS owns it and listens
    // on the header — capturing on the surface instead would retarget every
    // later move away from that listener and starve the shared manager, so the
    // header captures and the events still bubble here for the drop tracking.
    const headerEl = controller.panel().querySelector("header");
    const captureEl = controller.isFloating() && headerEl ? headerEl : surface;
    try { captureEl.setPointerCapture(e.pointerId); g.captured = true; g.captureEl = captureEl; }
    catch (_) { /* best-effort */ }
  };

  const onPointerMove = (e) => {
    if (!g || g.pointerId !== e.pointerId) return;
    if (!g.armed) {
      if (Math.hypot(e.clientX - g.startX, e.clientY - g.startY) < DOCK_GESTURE_THRESHOLD_PX) return;
      g.armed = true;
      // Only NOW — once the movement proves this is a drag and not a click —
      // does anything visible happen.
      setDragging(true);
      if (!controller.isFloating()) {
        // Drag out of the sidebar. Keep the exact grab offset so the panel
        // continues from where the user took hold of it, with no jump.
        const rect = controller.panel().getBoundingClientRect();
        g.grabDX = g.startX - rect.left;
        g.grabDY = g.startY - rect.top;
        controller.undock({ left: e.clientX - g.grabDX, top: e.clientY - g.grabDY });
        // undock() already placed the panel at exactly this point; a second
        // placeAt() in the same tick would be a duplicate.
        g.placedThisTick = true;
        // Reparenting implicitly drops any pointer capture the old parent
        // chain held; without re-acquiring it the rest of the gesture would be
        // lost and the panel would stay armed.
        try { surface.setPointerCapture(e.pointerId); g.captured = true; g.captureEl = surface; }
        catch (_) { /* best-effort */ }
      }
    }
    if (!controller.isFloating()) return;
    // Continuation of a drag-out: position through the controller, which routes
    // to PANEL_INTERACTIONS. Once the shared manager owns the drag (a press
    // that started while already floating) grabDX is unset and this observer
    // never moves anything.
    if (g.grabDX != null && !g.placedThisTick) {
      controller.placeAt(e.clientX - g.grabDX, e.clientY - g.grabDY);
    }
    g.placedThisTick = false;
    const over = pointerOverPlaceholder(e.clientX, e.clientY);
    if (over !== g.overDrop) { g.overDrop = over; setDropActive(over); }
  };

  const onLostCapture = (e) => {
    if (!g || g.pointerId !== e.pointerId) return;
    // The drag-out path deliberately re-acquires capture right after
    // reparenting, and the owning element changes between the surface and the
    // header — if whoever owns the gesture still holds the pointer this is that
    // hand-over, not a real loss.
    const owner = g.captureEl || surface;
    if (owner.hasPointerCapture && owner.hasPointerCapture(e.pointerId)) return;
    abortGesture();
  };

  return {
    wire() {
      surface = surfaceOf();
      if (!surface) return;
      _wireDockGestureGlobalCancel();
      on(surface, "pointerdown", onPointerDown);
      on(surface, "pointermove", onPointerMove);
      on(surface, "pointerup", () => endGesture(true));
      on(surface, "pointercancel", abortGesture);
      on(surface, "lostpointercapture", onLostCapture);
      // Safety net for a pointer that ends outside the panel entirely. Scoped
      // to OUR pointer id, so another panel's gesture is never touched.
      on(window, "pointerup", (e) => { if (g && g.pointerId === e.pointerId) endGesture(true); });
      on(window, "pointercancel", (e) => { if (g && g.pointerId === e.pointerId) abortGesture(); });
    },
    syncPlaceholder,
    placeholder() { return placeholderEl; },
    dispose() {
      abortGesture();
      _dockGestureCancelSet.delete(abortGesture);
      removePlaceholder();
      for (const [t, type, fn] of listeners) {
        if (t && t.removeEventListener) t.removeEventListener(type, fn);
      }
      listeners = [];
      surface = null;
    },
  };
}
