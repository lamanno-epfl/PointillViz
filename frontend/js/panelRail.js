/* ==========================================================================
   panelRail.js — the minimize rail for floating analysis panels.

   THE PROBLEM. Every floating analysis panel opens at the SAME anchor
   (--analysis-panel-default-top / --analysis-panel-default-right, see
   PANEL_INTERACTIONS.placeAtDefault), so opening a second tool drops it exactly
   on top of the first. The first is still there, still full size, still
   reserving the right lane — visible only as an edge peeking out from behind
   the new one, which reads as clutter.

   WHAT THIS DOES. A panel that would be covered is MINIMIZED into a tab on a
   40px rail at the right edge: the panel is hidden, and a small rounded tab
   carrying its icon takes its place. Hovering or focusing the tab slides it out
   to reveal the panel's name; clicking it restores the panel exactly as it was.

   WHAT IT DELIBERATELY DOES NOT DO.
     * It never MOVES a panel. Position and size live in PANEL_INTERACTIONS'
       --pv-left/--pv-top/--pv-w/--pv-h custom properties, which display:none
       does not disturb, so "restore it as it was" needs no saved state here —
       only a promise not to re-place it (see suppressAutoPlacement below).
     * It never destroys a panel, and never touches its contents. A minimized
       plot keeps its result, its scroll position, its selection and any
       request in flight, exactly like the existing view-exit hide.
     * It minimizes only panels the new one would actually COVER. A panel the
       user has dragged aside is not in the way, so it stays open and two
       panels can be read side by side.

   OWNERSHIP. PANEL_INTERACTIONS owns placement, clamping and z-order and is a
   hard dependency; PANEL_REGISTRY owns the inventory (which panels exist, what
   they are called, which icon stands for them). This file owns only the rail
   DOM, the minimized/expanded state and the overlap rule. There is no second
   list of panel selectors here: the minimizable set IS
   PANEL_INTERACTIONS.FLOATING_ANALYSIS, which is already the app's definition
   of "panels that share the floating stack and the default anchor" — i.e.
   exactly the set that can collide.
   ========================================================================== */
(function () {
  "use strict";

  const RAIL_ID = "pv-panel-rail";
  // Fallback only. A panel that carries its own icon in its header keeps it,
  // and PANEL_REGISTRY names one for the panels whose headers have none.
  const GENERIC_ICON = "dashboard";
  // Two boxes count as colliding only once they share more than this on BOTH
  // axes. A few pixels of shared edge is not "covered", and treating it as
  // such would tuck away a panel the user had deliberately parked alongside.
  const OVERLAP_TOLERANCE_PX = 24;

  function pi() {
    return (typeof PANEL_INTERACTIONS !== "undefined") ? PANEL_INTERACTIONS : null;
  }
  function registryPanels() {
    return (typeof PANEL_REGISTRY !== "undefined" && Array.isArray(PANEL_REGISTRY.panels))
      ? PANEL_REGISTRY.panels : [];
  }
  // FLOATING_ANALYSIS entries are state-qualified ("#ridgeline-panel.pv-panel-floating");
  // the registry keys on the same id. Compare on the id alone so the two never
  // have to be kept character-identical.
  function idOf(selector) {
    const m = /^#([A-Za-z0-9_-]+)/.exec(String(selector || ""));
    return m ? m[1] : null;
  }
  function visible(el) {
    return !!(el && el.isConnected && el.offsetParent !== null);
  }
  function overlaps(a, b) {
    const shareX = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const shareY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return shareX > OVERLAP_TOLERANCE_PX && shareY > OVERLAP_TOLERANCE_PX;
  }

  const PANEL_RAIL = {
    // panel element -> its tab button. Insertion order IS the rail order, so a
    // tab keeps its slot for as long as the panel stays minimized.
    _tabs: new Map(),
    _railEl: null,
    _railOpen: false,      // mirrors the body class; guards the re-measure
    // panel element -> the timer that will hide it once its exit has played.
    // Held so a restore, a dock or a dataset switch arriving mid-exit can
    // CANCEL it; without that, a late timer would hide a panel that is on
    // screen again and has no tab left to bring it back.
    _pending: new Map(),
    // Panels whose header already carries a minimize button. WeakSet, because a
    // destroyed panel must not be kept alive by this bookkeeping.
    _wired: new WeakSet(),

    // ---- inventory --------------------------------------------------------
    // The minimizable set, resolved to live elements. No second selector list:
    // see the ownership note at the top of this file.
    _selectors() {
      const P = pi();
      return (P && Array.isArray(P.FLOATING_ANALYSIS)) ? P.FLOATING_ANALYSIS : [];
    },
    panels() {
      const out = [];
      for (const sel of this._selectors()) {
        // Resolve on the ID, not the state-qualified selector: a MINIMIZED
        // dockable panel is display:none but still floating, and a panel that
        // has just been docked must still be findable so its tab can be
        // dropped. The state is read separately, from the element. A family
        // entry (a class, see FLOATING_ANALYSIS) is float-only, so its own
        // selector finds every member, minimized ones included.
        const els = idOf(sel) ? [document.getElementById(idOf(sel))]
          : Array.from(document.querySelectorAll(sel));
        for (const el of els) if (el && !out.includes(el)) out.push(el);
      }
      return out;
    },
    // Is this element one of the panels the rail may minimize, in a state
    // where minimizing means anything? A DOCKED panel is ordinary tab content
    // and is not the rail's business.
    _eligible(el) {
      if (!el || !el.isConnected) return false;
      for (const sel of this._selectors()) {
        if (!idOf(sel)) {
          try { if (el.matches(sel)) return true; } catch (_) { /* not a family member */ }
          continue;
        }
        if (idOf(sel) !== el.id) continue;
        try { return el.matches(sel); } catch (_) { return true; }
      }
      return false;
    },
    // The registry entry for an element: by id, or by a family's selector.
    _entryFor(el) {
      if (!el) return null;
      return registryPanels().find(p => {
        if (idOf(p.selector)) return idOf(p.selector) === el.id;
        try { return !!p.selector && el.matches(p.selector); } catch (_) { return false; }
      }) || null;
    },

    // Label and icon for a panel's tab. The panel's OWN header wins, because
    // some titles are live (the Violin popup names the gene it is showing);
    // the registry is the fallback, and it is where the panels whose headers
    // carry no icon get one.
    descriptorFor(el) {
      const entry = this._entryFor(el);
      const titleEl = el && el.querySelector(".pv-panel-title");
      let title = "";
      if (titleEl) {
        // Strip the header's own icon glyph before reading the name.
        const clone = titleEl.cloneNode(true);
        clone.querySelectorAll(".material-symbols-outlined").forEach(n => n.remove());
        title = (clone.textContent || "").replace(/\s+/g, " ").trim();
      }
      if (!title && entry && entry.title) title = entry.title;
      if (!title) title = (el && el.id) || "Panel";
      // An icon in the header wins, then one the panel names for itself
      // (data-panel-icon: each community-tool window carries its tool's),
      // then the registry's.
      const headerIcon = titleEl && titleEl.querySelector(".material-symbols-outlined");
      const ownIcon = el && el.dataset ? String(el.dataset.panelIcon || "").trim() : "";
      const icon = (headerIcon && headerIcon.textContent.trim())
        || ownIcon || (entry && entry.icon) || GENERIC_ICON;
      return { title, icon, key: entry ? entry.key : (el && el.id) };
    },

    // ---- rail DOM ---------------------------------------------------------
    // Lives INSIDE #view-viewer on purpose: the `.view` display cascade then
    // hides it on the way out to Home/QC, with no hide callback of its own and
    // no entry in PANEL_REGISTRY.deactivateScope's loop. Positioned `fixed`, so
    // being nested changes nothing about where it lands.
    _rail() {
      if (this._railEl && this._railEl.isConnected) return this._railEl;
      const host = document.getElementById("view-viewer");
      if (!host) return null;
      let el = document.getElementById(RAIL_ID);
      if (!el) {
        el = document.createElement("div");
        el.id = RAIL_ID;
        el.className = "pv-rail";
        el.setAttribute("role", "toolbar");
        el.setAttribute("aria-orientation", "vertical");
        el.setAttribute("aria-label", "Minimized analysis panels");
        host.appendChild(el);
      }
      this._railEl = el;
      return el;
    },

    // ---- minimize / restore ----------------------------------------------
    isMinimized(el) { return this._tabs.has(el); },

    minimize(el) {
      if (!this._eligible(el) || this.isMinimized(el) || !visible(el)) return false;
      const rail = this._rail();
      if (!rail) return false;
      const d = this.descriptorFor(el);
      const tab = document.createElement("button");
      tab.type = "button";
      tab.className = "pv-rail-tab";
      tab.dataset.panelId = el.id;
      tab.title = `${d.title} — click to reopen`;
      tab.setAttribute("aria-label", `Reopen ${d.title}`);
      tab.innerHTML =
        '<span class="material-symbols-outlined pv-rail-icon" aria-hidden="true"></span>' +
        '<span class="pv-rail-label"></span>';
      tab.querySelector(".pv-rail-icon").textContent = d.icon;
      tab.querySelector(".pv-rail-label").textContent = d.title;
      tab.addEventListener("click", () => this.restore(el));
      rail.appendChild(tab);
      this._tabs.set(el, tab);

      // The panel leaves along the path its tab arrives on (spatial
      // consistency): a short slide toward the right edge, then hidden. The
      // class is removed again so nothing is left transitioning; the inline
      // transform is cleared explicitly because PANEL_INTERACTIONS' rubber-band
      // spring owns that property the rest of the time.
      el.classList.add("pv-panel-minimizing");
      const finish = () => {
        this._pending.delete(el);
        el.classList.remove("pv-panel-minimizing");
        el.style.removeProperty("transform");
        el.style.display = "none";
        this._sync();
      };
      this._cancelPending(el);
      // A TIMER, never requestAnimationFrame. rAF does not fire in a
      // background or occluded tab, and whether a panel is actually hidden
      // must not depend on the page being painted — a user who switches away
      // mid-exit would otherwise come back to a half-faded panel with a tab
      // already standing for it. Measured after the class is applied, so
      // reduced motion collapses it to a single tick. The margin covers the
      // style flush between adding the class and the transition starting.
      const ms = this._exitMs(el);
      this._pending.set(el, setTimeout(finish, ms > 0 ? ms + 20 : 0));
      this._sync();
      return true;
    },

    _cancelPending(el) {
      const t = this._pending.get(el);
      if (t === undefined) return false;
      clearTimeout(t);
      this._pending.delete(el);
      el.classList.remove("pv-panel-minimizing");
      el.style.removeProperty("transform");
      return true;
    },

    _exitMs(el) {
      try {
        const d = getComputedStyle(el).transitionDuration || "0s";
        const first = parseFloat(d);
        return Number.isFinite(first) ? Math.round(first * 1000) : 0;
      } catch (_) { return 0; }
    },

    restore(el) {
      const tab = this._tabs.get(el);
      if (!tab) return false;
      tab.remove();
      this._tabs.delete(el);
      // An exit still playing would hide this panel a moment from now, with
      // no tab left to bring it back.
      this._cancelPending(el);
      const P = pi();
      // The panel already HAS a position — possibly one the user chose — and a
      // place in the stack. Without this, PANEL_INTERACTIONS' "became visible"
      // observer would read the un-hide as a fresh open and send it back to the
      // shared default anchor.
      if (P && P.suppressAutoPlacement) P.suppressAutoPlacement(el);
      el.classList.remove("pv-panel-minimizing");
      el.style.removeProperty("transform");
      el.style.display = "";
      if (P && P.bringToFront) P.bringToFront(el);
      // Released on a macrotask, so it outlasts the MutationObserver callback
      // the un-hide above schedules (observer callbacks are microtasks) without
      // depending on a frame — an exemption that never lifted would leave this
      // panel permanently outside the shared anchor.
      setTimeout(() => { if (P && P.releaseAutoPlacement) P.releaseAutoPlacement(el); }, 0);
      this._sync();
      // Restoring is an open like any other: whatever this panel now covers
      // goes to the rail in its place.
      this.minimizeCovered(el);
      // The tab the user just activated has been removed from the document, so
      // keyboard focus would otherwise fall to <body>. ensureControls gives
      // every floating panel tabindex="-1" for exactly this: focus lands on the
      // thing that just appeared, which is also where a screen reader should
      // start reading.
      if (typeof el.focus === "function") {
        try { el.focus({ preventScroll: true }); } catch (_) {}
      }
      return true;
    },

    toggle(el) { return this.isMinimized(el) ? this.restore(el) : this.minimize(el); },

    // ---- the overlap rule -------------------------------------------------
    // Called with a panel that has JUST become visible and has already been
    // placed. Every OTHER visible panel whose box it covers goes to the rail.
    // Measured, not assumed: a panel dragged clear of the anchor is left alone,
    // which is what makes reading two panels side by side still possible.
    minimizeCovered(openedEl) {
      if (!this._eligible(openedEl) || !visible(openedEl)) return 0;
      const box = openedEl.getBoundingClientRect();
      if (!(box.width > 0 && box.height > 0)) return 0;
      let n = 0;
      // Snapshot first: minimize() hides panels, which would otherwise change
      // what is "visible" halfway through the walk.
      const others = this.panels().filter(
        el => el !== openedEl && this._eligible(el) && visible(el));
      for (const el of others) {
        if (overlaps(box, el.getBoundingClientRect()) && this.minimize(el)) n++;
      }
      return n;
    },

    // ---- the per-panel minimize button ------------------------------------
    // Injected rather than added to ten separate modules' markup, for the same
    // reason PANEL_INTERACTIONS injects its resize handles: the behaviour is
    // generic, so exactly one implementation of it should exist. Idempotent.
    ensureControls(el) {
      if (!this._eligible(el) || this._wired.has(el)) return false;
      const header = el.querySelector(":scope > header") || el.querySelector("header");
      if (!header) return false;
      // Programmatically focusable, never in the tab order — the landing spot
      // restore() moves focus to.
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-mini pv-panel-min-btn";
      btn.title = "Minimize to the rail";
      btn.setAttribute("aria-label", "Minimize this panel to the rail");
      btn.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">chevron_right</span>';
      btn.addEventListener("click", (e) => { e.stopPropagation(); this.minimize(el); });
      // Sit with the panel's other header actions where there are some; ahead
      // of the close button otherwise, so "minimize" never lands to the right
      // of "close" on one family of panels and to the left on the other.
      const actions = header.querySelector(".pv-panel-actions");
      const close = header.querySelector(".analysis-popup-close");
      if (actions) actions.insertBefore(btn, actions.firstChild);
      else if (close) close.parentNode.insertBefore(btn, close);
      else header.appendChild(btn);
      this._wired.add(el);
      return true;
    },

    // ---- housekeeping -----------------------------------------------------
    // Reconciles the rail with reality, then reflects "the rail has something
    // in it" on <body> so the stylesheet can reserve its width. Idempotent and
    // cheap enough to call after every change and on every visibility mutation.
    //
    // A tab is dropped when its panel:
    //   * is gone from the document (its tool destroyed it),
    //   * is no longer floating (it was docked back into its tab), or
    //   * is on screen again by some OTHER route — a tool re-opening its own
    //     panel from the Tools launcher does not go through restore(), and a
    //     tab still offering to reopen something already open is just wrong.
    // In the first two cases the panel keeps whatever display it has; in the
    // last two, a display:none this file applied is lifted, so docking a
    // minimized panel can never leave it invisible inside its dock host.
    _sync() {
      for (const [el, tab] of Array.from(this._tabs)) {
        const gone = !el.isConnected;
        const docked = !gone && !this._eligible(el);
        // Mid-flight: minimize() has started the exit but has not hidden it yet.
        const leaving = el.classList && el.classList.contains("pv-panel-minimizing");
        const reopened = !gone && !docked && !leaving && visible(el);
        if (!gone && !docked && !reopened) continue;
        tab.remove();
        this._tabs.delete(el);
        if (!gone) this._cancelPending(el);
        if (!gone && el.style.display === "none") el.style.display = "";
      }
      const rail = this._railEl;
      const n = this._tabs.size;
      if (rail) rail.classList.toggle("is-empty", n === 0);
      if ((n > 0) === this._railOpen) return;   // width unchanged: nothing to re-measure
      this._railOpen = n > 0;
      document.body.classList.toggle("pv-panel-rail-open", this._railOpen);
      // The rail takes width from the canvas, and auto-anchored panels sit
      // against that same edge, so both have to be re-measured when it opens or
      // closes. _reclampAll is the existing path for exactly that.
      const P = pi();
      if (P && P._reclampAll) P._reclampAll();
      if (typeof VIEWER !== "undefined" && VIEWER._syncRightLane) VIEWER._syncRightLane();
    },

    // Dataset switch: every panel is about to be destroyed or rebuilt, so no
    // tab can still be pointing at anything meaningful. Called from viewer.js's
    // central cleanup, alongside the modules' own resetForDatasetSwitch.
    reset() {
      for (const [el, tab] of this._tabs) { tab.remove(); this._cancelPending(el); }
      this._tabs.clear();
      this._sync();
    },

    // Test/diagnostic view of the rail, in order.
    minimizedTitles() {
      return Array.from(this._tabs.values())
        .map(tab => tab.querySelector(".pv-rail-label").textContent);
    },
  };

  window.PANEL_RAIL = PANEL_RAIL;
})();
