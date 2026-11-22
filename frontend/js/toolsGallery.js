// PointillViz — the Tools tab as a full-workspace view.
//
// WHAT THIS IS NOT: a second tool registry, a second set of click handlers, a
// modal, or a reparented copy of the launcher cards. The Tools tab builds the
// cards into its own panel (#tab-panel-tools), and every card carries the one
// listener tabs.js attaches to it. This module adds three things around that:
//
//   1. a LAYOUT MODE — two classes (see toolsgallery.css) that take the canvas
//      stage out of the layout and let #tab-panels have the width, so the
//      gallery fills the area right of the tab rail instead of a 340px column;
//   2. a RETURN PATH — the tab the user came from, and the ordinary
//      TABS.activate() call that goes back to it;
//   3. a small DOM-only search over the cards that are already on the page.
//
// The rail keeps working as the rail: clicking any other tab runs its normal
// activation, and the mode class comes off in the same toggle that moves the
// accent bar (TABS.activate). There is no second navigation history, no
// Escape-to-close and no hash route — this app has no convention for any of
// them.

const TOOLS_GALLERY = {
  TAB_ID: "tools",
  MODE_CLASS: "pv-tools-mode",
  // A click on a card launches its tool. The card whose details the pane
  // shows (opened from its "?") carries SELECTED_CLASS, and that class is the
  // source of truth for "which card is described"; every reader re-derives it
  // from the DOM. Selecting also writes `.is-selected` on the slot,
  // aria-expanded on the "?", `tools-split` on the panel and `detail._card`,
  // and the last two live outside the card. So a card that is re-rendered
  // (the Community Tools list replaces its children on install/uninstall)
  // would leave the pane behind; the `isConnected` check at the top of
  // _observeLateCards' callback is what closes it.
  SELECTED_CLASS: "tools-card-selected",

  _prevTabId: null,      // the non-Tools tab the workspace was entered from
  // True for the length of one card click when that card's details were
  // showing: only then do the pane's pickers shape the launch.
  _launchFromPane: false,
  _panel: null,          // #tab-panel-tools for the CURRENT dataset build
  _query: "",
  _observer: null,       // watches for the async Community Tools cards
  _chromeRO: null,       // measures the header and the panel — see _observeChrome

  // ---- mode ---------------------------------------------------------------

  // Called from TABS.activate() on EVERY tab change, so entering and leaving
  // ride the same toggle as the rail highlight. Nothing else may set the mode.
  syncTab(id, prevId) {
    if (id === this.TAB_ID) {
      if (prevId && prevId !== this.TAB_ID) this._prevTabId = prevId;
      this._setMode(true);
    } else {
      // Leaving the gallery closes the detail pane, so coming back always
      // starts from the full grid. Every exit (rail button, Back to viewer, a
      // launcher's own TABS.activate) passes through here. _deselect() guards
      // on the panel being mounted and connected, so this is a no-op before
      // mount and after a rebuild.
      this._deselect();
      this._setMode(false);
      // The tool windows the gallery covered are in view again, so a run that
      // ended behind it counts as seen.
      if (typeof PLUGINS !== "undefined" && PLUGINS.markShownSeen) PLUGINS.markShownSeen();
    }
  },

  // A dataset switch rebuilds every panel (TABS.build), so the remembered
  // return tab, the query and the observer all belong to the panel that is
  // about to be discarded.
  reset() {
    this._deselect();
    this._launchFromPane = false;
    // A dataset switch invalidates the preview's pending category outright:
    // the next dataset's categorical columns are a different set.
    this.splitPreview.reset();
    this.violinPreview.reset();
    this.ridgelinePreview.reset();
    this.alluvialPreview.reset();
    this.pathwayPreview.reset();
    this.landscapePreview.reset();
    this.bands.detach();
    this.detail.detach();
    this._setMode(false);
    this._prevTabId = null;
    this._panel = null;
    this._query = "";
    if (this._observer) { this._observer.disconnect(); this._observer = null; }
    if (this._chromeRO) { this._chromeRO.disconnect(); this._chromeRO = null; }
  },

  _setMode(on) {
    const body = document.getElementById("viewer-body");
    if (body) body.classList.toggle(this.MODE_CLASS, on);
    document.body.classList.toggle(this.MODE_CLASS, on);
  },

  isOpen() { return document.body.classList.contains(this.MODE_CLASS); },

  // ---- header -------------------------------------------------------------

  // Replaces panelHead() for this one tab. Same position in the markup, same
  // role, but it also carries the return control and the search field — both
  // of which only make sense once the panel owns the whole area.
  //
  // <h2> with the group titles' <h3>s under it: the panel is a view of its
  // own, so it owes the page a heading level, not a styled <span>.
  head() {
    return `
      <div class="tools-workspace-head">
        <div class="tools-workspace-head-row tools-workspace-head-top">
          <button type="button" class="btn tools-workspace-back"
                  aria-label="Back to viewer">
            <span class="material-symbols-outlined" aria-hidden="true">arrow_back</span>
            <span>Back to viewer</span>
          </button>
          <div class="tools-workspace-titleblock">
            <h2 class="tools-workspace-title">Tools</h2>
            <p class="tools-workspace-subtitle">Analysis launchers available for this dataset.</p>
          </div>
        </div>
        <div class="tools-workspace-head-row tools-workspace-head-filters">
          <div class="tools-workspace-filter">
            <span class="ctrl-label" id="tools-workspace-search-label">Find</span>
            <input type="search" class="input tools-workspace-search" id="tools-workspace-search"
                   placeholder="Search tools…" autocomplete="off" spellcheck="false"
                   aria-labelledby="tools-workspace-search-label">
          </div>
          <span class="tools-workspace-count" role="status"></span>
        </div>
      </div>`;
  },

  // ---- wiring -------------------------------------------------------------

  // Called at the END of the Tools tab's build(), after PLUGINS has appended
  // its group, so everything this wires is already on the page.
  mount(panel) {
    if (!panel) return;
    this._panel = panel;
    this._query = "";

    const back = panel.querySelector(".tools-workspace-back");
    if (back) back.addEventListener("click", () => this.backToViewer());

    const search = panel.querySelector(".tools-workspace-search");
    if (search) {
      search.addEventListener("input", () => {
        this._query = search.value.trim().toLowerCase();
        // applyFilter closes the open card if the new query hides it, and
        // leaves it open otherwise.
        this.applyFilter();
      });
      // A type-to-filter field owns Escape while it has text — clearing the
      // query is what the user means there. Same contract as the Pathway
      // Gallery's search; nothing here closes the workspace on Escape.
      search.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && search.value) {
          e.stopPropagation();
          search.value = "";
          this._query = "";
          this.applyFilter();
        }
      });
    }

    // THE ONE CLICK ROUTER for the gallery. It runs on the CAPTURE phase, so
    // it sits in front of a card whose own handler stops propagation (Region
    // Summary & Comparison does, to keep its shape menu from closing itself),
    // and it is where a card click drops the workspace layout before the
    // card's own launcher runs.
    panel.addEventListener("click", (e) => {
      const target = e.target;
      if (!target || typeof target.closest !== "function") return;

      // The gallery's OWN controls are left alone — not stopped, because
      // stopping on capture would keep the event from ever reaching their own
      // handlers. The pane's arrows and the preview overlays live in the
      // detail pane, outside every card, so no card handler is on their path.
      if (target.closest(".tools-workspace-nav")) return;
      if (target.closest(".tools-split-overlay")) return;
      if (target.closest(".tools-violin-overlay")) return;
      if (target.closest(".tools-ridge-overlay")) return;
      if (target.closest(".tools-alluvial-overlay")) return;
      if (target.closest(".tools-pathway-overlay")) return;
      if (target.closest(".tools-ls-overlay")) return;
      if (target.closest(".tools-bands-overlay")) return;

      // Anything past this point is a click OUTSIDE the preview controls, so
      // any picker they left open is dismissed before the click is routed.
      this.splitPreview.closeMenu();
      this.violinPreview.closeMenu();
      this.ridgelinePreview.closeMenus();
      this.alluvialPreview.closeMenus();
      this.pathwayPreview.closeMenu();

      // The "?" and the detail pane carry their own listeners (Open, close,
      // the arrows), so they pass through. The "?" handler stops propagation
      // itself, which keeps opening the details from also launching the card.
      if (target.closest("[data-tools-help]")) return;
      if (target.closest(".tools-detail")) return;

      // Anything inside a [data-tools-inert] subtree swallows its own click.
      if (target.closest("[data-tools-inert]")) {
        e.stopPropagation();
        e.preventDefault();
        return;
      }

      const card = target.closest(".tool-launcher-card");
      if (!card) {
        // A click on the gallery's own background (the panel, the list, a
        // group or a group's card row, never a control) closes the details.
        if (this._isFreeArea(target)) this._deselect();
        return;
      }
      if (card.disabled) return;

      // A CLICK ON A CARD LAUNCHES ITS TOOL. The event is left alone, so it
      // reaches the card's own listener (tabs.js, or card.onclick in
      // plugins.js), which either activates the tab or sub-tab the tool lives
      // in or opens the tool's own window or page.
      //
      // Step 1, synchronously and BEFORE the card's handler: drop the layout
      // mode only. A launcher that opens a floating panel places and focuses
      // it inside its own handler, and a panel placed against a display:none
      // stage would measure zero.
      //
      // Step 2, one frame later: return to the previous tab, but ONLY if the
      // card did not navigate itself. rAF runs before the next paint, so the
      // in-between state is never rendered.
      //
      // The pane's pickers (the preview objects' launchOptions) shape the
      // launch only when this card's details are showing — a click on the
      // described card, or the pane's Open. A plain click launches with the
      // tool's own defaults, never with a choice left in a closed pane.
      this._launchFromPane = card.classList.contains(this.SELECTED_CLASS);
      this._setMode(false);
      const settle = () => {
        this._launchFromPane = false;
        if (typeof TABS !== "undefined" && TABS.activeId === this.TAB_ID) {
          this.backToViewer({ restoreFocus: false });
        }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(settle);
      else setTimeout(settle, 0);
    }, true);

    // The arrows. One listener for both, because the only thing that differs
    // is the sign in data-tools-step. A disabled button fires no click at all,
    // so a boundary arrow is inert by construction and not by a guard.
    panel.querySelectorAll(".tools-workspace-nav-btn").forEach(btn => {
      btn.addEventListener("click", (e) => {
        // Belt and braces only: the structural separation above is what
        // actually guarantees no launcher can be reached from here.
        e.stopPropagation();
        e.preventDefault();
        this._step(Number(btn.dataset.toolsStep) || 0, btn);
      });
    });

    // Escape closes the details and does nothing else — it never leaves the
    // gallery. ArrowLeft / ArrowRight step the details to the neighbouring
    // card. Scoped to the panel rather than the document: the "?" or the pane
    // holds focus while details are open, and the workspace container itself
    // takes focus when the view opens, so the keys always arrive here without
    // a global listener. The search field's own Escape runs first and stops
    // the event while it still has text, so clearing a query and closing the
    // details can never happen in one press.
    panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        // Layered, innermost first: an open listbox in the pane's preview is
        // what Escape means while it is showing. Only once nothing is open
        // inside the pane does Escape close the pane itself.
        if (this.splitPreview.isMenuOpen()) {
          e.stopPropagation();
          this.splitPreview.closeMenu({ focus: true });
          return;
        }
        if (this.violinPreview.isMenuOpen()) {
          e.stopPropagation();
          this.violinPreview.closeMenu({ focus: true });
          return;
        }
        if (this.ridgelinePreview.isMenuOpen()) {
          e.stopPropagation();
          this.ridgelinePreview.closeMenus({ focus: true });
          return;
        }
        if (this.alluvialPreview.isMenuOpen()) {
          e.stopPropagation();
          this.alluvialPreview.closeMenus({ focus: true });
          return;
        }
        if (this.pathwayPreview.isMenuOpen()) {
          e.stopPropagation();
          this.pathwayPreview.closeMenu({ focus: true });
          return;
        }
        if (this.bands.isOpen()) { e.stopPropagation(); this.bands.close(); return; }
        const open = panel.querySelector("." + this.SELECTED_CLASS);
        if (!open) return;
        e.stopPropagation();
        this._deselect();
        // Focus returns to the "?" that opened the details.
        const slot = open.closest(".tools-card-slot");
        const back = (slot && slot.querySelector(".tools-help-btn")) || open;
        if (typeof back.focus === "function") back.focus();
        return;
      }
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      // Never while a control owns the arrow keys: a text field's caret, a
      // select's option list, a slider's value, and — through the same
      // [data-tools-inert] marker the click router uses — the interactive
      // preview elements in the pane.
      if (this._ownsArrowKeys(e.target)) return;
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (!panel.querySelector("." + this.SELECTED_CLASS)) return;
      e.preventDefault();
      e.stopPropagation();
      this._step(e.key === "ArrowRight" ? 1 : -1, null);
    });

    this._ensureEmptyNote(panel);
    this._observeLateCards(panel);
    this._observeChrome(panel);
    this.applyFilter();
  },

  // ---- the selected card and its details -----------------------------------

  // The plate a preview overlay sits over: the detail pane's plate, and only
  // while the pane shows THIS card. Every overlay asks for its own card's
  // plate, so a preview object still holding a stale card gets null, which
  // every caller treats as "nothing to sit over".
  _plateOf(card) {
    const box = this.detail.plate();
    if (!box) return null;
    return (!card || this.detail._card === card) ? box : null;
  },

  // ONE AT A TIME, enforced by construction: selecting always deselects every
  // other card first, so a second described card cannot exist.
  _select(card) {
    if (!card) return;
    this._deselect(card);
    card.classList.add(this.SELECTED_CLASS);
    const slot = card.closest(".tools-card-slot");
    if (slot) {
      slot.classList.add("is-selected");
      const help = slot.querySelector(".tools-help-btn");
      if (help) help.setAttribute("aria-expanded", "true");
    }
    // detail.attach() builds .tools-detail-plate-wrap and .tools-detail-bands,
    // which every attach below looks for and silently skips when missing, so
    // it must come first.
    this.detail.attach(card);
    this._syncNav();
    this.bands.attach(card);
    this.splitPreview.attach(card);
    this.violinPreview.attach(card);
    this.ridgelinePreview.attach(card);
    this.alluvialPreview.attach(card);
    this.pathwayPreview.attach(card);
    this.landscapePreview.attach(card);
  },

  // Below 1101px the pane stacks above the cards (toolsgallery.css §8).
  _paneStacked() {
    return typeof matchMedia === "function" && matchMedia("(max-width: 1100px)").matches;
  },

  // Reads the DOM rather than a remembered element, so it is correct after a
  // Community Tools re-render and safe to call at any time, including when no
  // card is selected and when the panel is already gone. `except` is passed
  // only by _select, which syncs the arrows itself once the new card is in.
  _deselect(except) {
    const panel = this._panel;
    if (!panel || !panel.isConnected) return;
    panel.querySelectorAll("." + this.SELECTED_CLASS).forEach(card => {
      if (card === except) return;
      card.classList.remove(this.SELECTED_CLASS);
      const slot = card.closest(".tools-card-slot");
      if (slot) {
        slot.classList.remove("is-selected");
        const help = slot.querySelector(".tools-help-btn");
        if (help) help.setAttribute("aria-expanded", "false");
      }
    });
    if (!except) {
      this.splitPreview.detach();
      this.violinPreview.detach();
      this.ridgelinePreview.detach();
      this.alluvialPreview.detach();
      this.pathwayPreview.detach();
      this.landscapePreview.detach();
      this.bands.detach();
      this.detail.detach();
      this._syncNav();
    }
  },

  // The "?" on a card: opens that card's details, or closes them when they
  // are already showing.
  _toggleDetails(card) {
    if (!card || card.disabled) return;
    if (card.classList.contains(this.SELECTED_CLASS)) { this._deselect(); return; }
    this._select(card);
    // A stacked pane sits above the cards, out of view of the "?" that opened
    // it; beside the cards it is in view already.
    if (this._paneStacked()) {
      const pane = this.detail.el();
      if (pane) {
        try { pane.scrollIntoView({ block: "start", behavior: "auto" }); }
        catch (e) { pane.scrollIntoView(true); }
      }
    }
  },

  // ---- the split, and the one relayout it costs ---------------------------

  // grid-template-columns IS NEVER ANIMATED, and that is the design rather
  // than a limitation. It is animatable in current Chrome and Firefox, and
  // animating it would re-run auto-fill every frame: cards popping between
  // columns sixty times a second, plus a forced layout per frame for anything
  // still measuring. So the columns change ONCE, synchronously, and the only
  // things that move afterwards are opacity and transform on the pane, neither
  // of which can reflow anything.
  //
  // The `is-entering` class is applied in the SAME statement as `tools-split`
  // and removed one frame later. `void panel.offsetWidth` between them flushes
  // layout, which is what guarantees the entering state (pane at opacity 0,
  // offset by --sp-5) is the frame the columns change on rather than a state
  // the browser coalesces away. The single reflow is acknowledged by one
  // composited 0.94 -> 1 fade on ONE element — not sixteen per-card
  // animations, which would be noise, and not a FLIP, which would pretend the
  // cards had travelled somewhere.
  _openSplit() {
    const panel = this._panel;
    if (!panel || !panel.isConnected) return;
    // A card-to-card swap re-renders the pane and reflows nothing, so it must
    // not replay the entrance: arrow-stepping through sixteen tools would
    // otherwise flash the pane sixteen times.
    if (panel.classList.contains("tools-split")) return;
    panel.classList.add("is-entering", "tools-split");
    void panel.offsetWidth;
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => panel.classList.remove("is-entering"));
    } else {
      panel.classList.remove("is-entering");
    }
  },

  // ASYMMETRIC ON PURPOSE: one relayout and no exit animation. An exit for a
  // surface the user just dismissed explains nothing, and holding the 520px
  // track open for 320ms would delay the full-width grid they asked for.
  _closeSplit() {
    const panel = this._panel;
    if (!panel) return;
    panel.classList.remove("tools-split", "is-entering");
  },

  // THE ONE MEASUREMENT IN THE GALLERY, and it is not a position. The six
  // preview overlays place themselves with CSS; the violin captions do
  // not, because they sit inside a box that is inset from the plate by the
  // overlay's padding, the group box's padding and border, and a leading
  // label — four tokens a percentage would have to restate and then go stale
  // against. See _alignCaptions' own comment.
  _relayout() {
    this.violinPreview._alignCaptions();
  },

  // ONE ResizeObserver FOR THE WHOLE TAB. It writes two custom properties the
  // CSS needs and cannot compute — the header's height, which is the sticky
  // offset for both the pane and the group headings, and the panel's height,
  // which is the pane's scroll ceiling — and then re-runs the one measurement
  // above.
  //
  // A ResizeObserver rather than a resize listener because the things that
  // move here are not the window: the header wraps to a third row when the
  // workspace narrows, and the panel's own height changes whenever the app
  // chrome does. A rAF or a transitionend hook cannot promise the same thing
  // either — RO callbacks run after layout and before paint, so no stale frame
  // is ever painted. The default content-box observation is the right one: it
  // also fires when a scrollbar appears inside the panel, not only when the
  // border box moves.
  _observeChrome(panel) {
    if (this._chromeRO) { this._chromeRO.disconnect(); this._chromeRO = null; }
    if (typeof ResizeObserver === "undefined") return;
    const head = panel.querySelector(".tools-workspace-head");
    const write = () => {
      if (head) panel.style.setProperty("--tools-head-h", `${head.offsetHeight}px`);
      panel.style.setProperty("--tools-panel-h", `${panel.clientHeight}px`);
      this._relayout();
    };
    this._chromeRO = new ResizeObserver(write);
    if (head) this._chromeRO.observe(head);
    this._chromeRO.observe(panel);
    write();
  },

  // ---- prev / next --------------------------------------------------------

  // THE NAVIGATION ORDER, and it is not a list this module keeps. It is the
  // gallery itself, read in document order: every launcher card the registry
  // rendered, across every group, exactly as it is laid out on the page. That
  // gives all four properties for free —
  //   * the registry's order and grouping, with no second hard-coded sequence;
  //   * search results only, because the filter's `hidden` is what is skipped;
  //   * hidden groups skipped, because their cards are inside them;
  //   * disabled community tools skipped, since they cannot be opened at all.
  // Recomputed per call rather than cached: the Community Tools list can be
  // replaced by a fetch at any moment, and a cached array would outlive it.
  _navCards() {
    const panel = this._panel;
    if (!panel || !panel.isConnected) return [];
    return Array.from(panel.querySelectorAll(".tool-launcher-card")).filter(card => {
      if (card.disabled) return false;
      // THE OUTER slot, which closest() finds in both the wrapped and the
      // double-wrapped (unavailable community) case, so there is no second
      // branch for community cards.
      const item = card.closest(".tools-card-slot") || card;
      if (item.hidden) return false;
      const group = card.closest(".tools-launcher-group");
      return !(group && group.hidden);
    });
  },

  _cardName(card) {
    const el = card && card.querySelector(".tool-launcher-title");
    return el ? (el.textContent || "").trim() : "";
  },

  // Step the details to the neighbouring card through the same _select() the
  // "?" uses. The tool is not launched, no request is made and no analysis
  // state is read or written; the only change is which card is described.
  _step(delta, sourceBtn) {
    if (!delta) return;
    const panel = this._panel;
    if (!panel || !panel.isConnected) return;
    const open = panel.querySelector("." + this.SELECTED_CLASS);
    if (!open) return;
    const cards = this._navCards();
    const i = cards.indexOf(open);
    if (i < 0) return;
    const target = cards[i + delta];
    if (!target) return;                       // hard stop at both ends, no wrap
    this._select(target);
    // block:"nearest" scrolls the minimum needed and nothing at all when the
    // card is already visible, so crossing a category boundary never throws the
    // user back to the top of the gallery. The panel's scroll-padding-top keeps
    // it clear of the sticky header. A stacked pane is where the user is
    // reading and where the arrows are, so the gallery stays put under it.
    if (!this._paneStacked()) {
      try { target.scrollIntoView({ block: "nearest", behavior: "smooth" }); }
      catch (e) { target.scrollIntoView(false); }
    }
    // Focus stays on the arrow the user is pressing so a run of steps needs one
    // key or one pointer position — unless that arrow just became the boundary
    // and disabled itself, in which case it can hold focus no longer and the
    // new card takes it.
    const keep = sourceBtn && !sourceBtn.disabled ? sourceBtn : target;
    try { keep.focus({ preventScroll: true }); } catch (e) { keep.focus(); }
  },

  // The arrows describe where they go, by name, and are genuinely disabled at
  // the ends rather than merely styled that way — a disabled <button> fires no
  // click and leaves the tab order, so it cannot navigate at all.
  _syncNav() {
    const panel = this._panel;
    if (!panel || !panel.isConnected) return;
    const nav = panel.querySelector(".tools-workspace-nav");
    if (!nav) return;
    const open = panel.querySelector("." + this.SELECTED_CLASS);
    nav.hidden = !open;
    if (!open) return;
    const cards = this._navCards();
    const i = cards.indexOf(open);
    nav.querySelectorAll(".tools-workspace-nav-btn").forEach(btn => {
      const delta = Number(btn.dataset.toolsStep) || 0;
      const target = i < 0 ? null : cards[i + delta];
      const word = delta < 0 ? "Previous" : "Next";
      btn.disabled = !target;
      btn.setAttribute("aria-label", target
        ? `${word} tool: ${this._cardName(target)}`
        : `${word} tool`);
      btn.title = target ? this._cardName(target) : "";
    });
  },

  // Controls that legitimately own the arrow keys. The [data-tools-inert]
  // marker is the same seam the click router honours, so a later interactive
  // preview element opts out of BOTH by marking itself once.
  _ownsArrowKeys(el) {
    if (!el || typeof el.closest !== "function") return false;
    if (el.closest("[data-tools-inert]")) return true;
    if (el.isContentEditable) return true;
    const tag = (el.tagName || "").toLowerCase();
    return tag === "input" || tag === "select" || tag === "textarea";
  },

  // "Free area" is the gallery's own structural boxes and nothing else — the
  // scroll container, the list, a group, a group's card row. Deliberately not
  // "anything that is not a card": the header, the search field and the
  // Community Tools buttons are controls, and a click on one of them is not a
  // click on the background.
  _isFreeArea(el) {
    if (!el) return false;
    if (el === this._panel) return true;
    const list = el.classList;
    return !!list && (list.contains("tools-launcher-list")
      || list.contains("tools-launcher-group")
      || list.contains("tools-launcher-group-list"));
  },

  // The Community Tools cards arrive from a fetch, i.e. possibly after the
  // user has already typed. childList only — the filter's own writes are
  // attribute changes, so re-applying can never retrigger this.
  _observeLateCards(panel) {
    if (this._observer) { this._observer.disconnect(); this._observer = null; }
    if (typeof MutationObserver === "undefined") return;
    // A Community Tools re-render can add, remove or replace cards, which moves
    // the described card's neighbours — and, because PLUGINS._renderCards()
    // calls list.replaceChildren(), it can DESTROY the selected card outright.
    // The pane, the panel's `tools-split` and detail._card sit outside the
    // card and do not go with it, so a selected card that is no longer
    // connected closes the details through _deselect(), whose `if (!except)`
    // tail detaches the overlays, the bands and the pane and re-syncs the
    // arrows. It runs FIRST so it covers the applyFilter() branch as well as
    // _syncNav(). A selected BUILT-IN card is not inside the community list
    // and stays connected across an install; built-in cards are only rebuilt
    // by TABS.build, which calls reset().
    this._observer = new MutationObserver(() => {
      if (this.detail._card && !this.detail._card.isConnected) this._deselect();
      if (this._query) this.applyFilter();
      else this._syncNav();
    });
    // Scoped to the launcher list rather than the whole panel: PLUGINS
    // .mountToolsGroup appends its section there and nowhere else, so that is
    // the only source of a card this observer has not already seen. Narrowing
    // it keeps the header's own writes — the role="status" count line, which
    // applyFilter itself rewrites — off the callback that re-runs applyFilter.
    this._observer.observe(panel.querySelector(".tools-launcher-list") || panel,
                           { childList: true, subtree: true });
  },

  // ---- return path --------------------------------------------------------

  // The tab the user came from, or — when there is none, e.g. Tools was the
  // first tab visited this session — the canonical default TABS.build() itself
  // activates: the first built tab. Never a hard-coded id.
  _resolveReturnTab() {
    const built = (typeof TABS !== "undefined" && TABS.built) || [];
    if (this._prevTabId && built.some(t => t.id === this._prevTabId)) return this._prevTabId;
    const first = built.find(t => t.id !== this.TAB_ID);
    return first ? first.id : null;
  },

  // Ordinary tab navigation, nothing more: the target tab's own build/
  // onActivate restores its state, VIEWER is never reloaded, and the canvas is
  // re-measured by the ResizeObserver that watches
  // #viewer-canvas-wrap. deferBuild matches what the rail buttons do — this is
  // the same kind of click, watched by the same user.
  backToViewer(opts) {
    const target = this._resolveReturnTab();
    if (!target || typeof TABS === "undefined" || typeof VIEWER === "undefined") {
      this._setMode(false);
      return;
    }
    TABS.activate(target, VIEWER._ctx(), { deferBuild: true });
    if (!opts || opts.restoreFocus !== false) this._focusToolsTab();
  },

  // Focus goes back to the control that opened the workspace. Skipped when a
  // launcher card was the reason for leaving: the tool being opened places
  // focus itself, and pulling it back to the rail would undo that.
  _focusToolsTab() {
    const rec = (typeof TABS !== "undefined" && TABS.built)
      ? TABS.built.find(t => t.id === this.TAB_ID) : null;
    if (rec && rec.btn && typeof rec.btn.focus === "function") rec.btn.focus();
  },

  // Called from the Tools tab's onActivate, i.e. after build() has run. The
  // panel is the workspace container AND its scroll box, so it is the right
  // thing to land on: from here Tab reaches Back, then Find, then the cards.
  // preventScroll keeps the per-tab scroll position the panel remembers.
  focusWorkspace() {
    const panel = document.getElementById("tab-panel-tools");
    if (!panel) return;
    if (!panel.hasAttribute("tabindex")) panel.setAttribute("tabindex", "-1");
    try { panel.focus({ preventScroll: true }); }
    catch (e) { panel.focus(); }
  },

  // ---- search -------------------------------------------------------------

  // The haystack is read off the card itself — its title, its subtitle and the
  // COMPARES/SHOWS (or SHOWS/DRAWS/NOT HERE) lines — so there is no parallel
  // copy of the tool list to keep in step, and a card that does not exist for
  // this dataset cannot be searched into existence. Cached on the node because
  // a card's text never changes after build; community cards are replaced as
  // whole elements, which brings a fresh cache with them.
  _haystack(card) {
    if (card.dataset.toolsSearch !== undefined) return card.dataset.toolsSearch;
    const parts = [];
    const title = card.querySelector(".tool-launcher-title");
    if (title) parts.push(title.textContent || "");
    const subtitle = card.querySelector(".tool-launcher-subtitle");
    if (subtitle) parts.push(subtitle.textContent || "");
    card.querySelectorAll(".tool-launcher-fact").forEach(fact => {
      Array.from(fact.children).forEach(child => {
        // The kicker is a label ("Compares"), not content — matching on it
        // would make every card a hit for half the words in the header.
        if (!child.classList.contains("tool-launcher-kicker")) parts.push(child.textContent || "");
      });
    });
    const value = parts.join(" ").replace(/\s+/g, " ").trim().toLowerCase();
    card.dataset.toolsSearch = value;
    return value;
  },

  // The filter's ONLY effect on a CARD is the `hidden` attribute — on the
  // card's slot (which carries its "?", and for an unavailable community tool
  // the nested wrapper holding its Remove button, so all of them go with their
  // card), and on a group that has nothing left to show. No card is removed,
  // re-created, re-ordered or re-listened. A described card the query hides
  // has its details closed at the bottom of this function.
  applyFilter() {
    const panel = this._panel;
    if (!panel || !panel.isConnected) return;
    const q = this._query;
    const cards = Array.from(panel.querySelectorAll(".tool-launcher-card"));
    let shown = 0;
    for (const card of cards) {
      const match = !q || this._haystack(card).includes(q);
      if (match) shown++;
      const slot = card.closest(".tools-card-slot") || card;
      slot.hidden = !match;
    }
    // THE STORE'S CARDS (plugins.js, the Community Tools group's lower part)
    // answer the same query, so a name finds its tool whether or not it is
    // installed yet. They are not launchers — no slot, no "?", no selection,
    // no place in the arrows' order — so `hidden` on the cell is all the
    // filter does to them. Their haystack is written by plugins.js when the
    // card is built (data-tools-search), which _haystack() returns as is.
    const offers = Array.from(panel.querySelectorAll(".pvt-store-cell"));
    for (const cell of offers) {
      const match = !q || this._haystack(cell).includes(q);
      if (match) shown++;
      cell.hidden = !match;
    }
    const visible = (root) =>
      Array.from(root.querySelectorAll(".tool-launcher-card"))
        .some(c => !(c.closest(".tools-card-slot") || c).hidden)
      || Array.from(root.querySelectorAll(".pvt-store-cell")).some(c => !c.hidden);
    panel.querySelectorAll(".tools-launcher-group").forEach(group => {
      // Only a live query may empty a group. With no query, a group with no
      // cards yet (Community Tools, still loading) must keep its heading and
      // its status line.
      group.hidden = !!q && !visible(group);
    });
    // The same rule one level down, for the two parts of the Community Tools
    // group: a part with nothing left to show takes its heading with it.
    panel.querySelectorAll(".pvt-part").forEach(part => {
      part.hidden = !!q && !visible(part);
    });

    const count = panel.querySelector(".tools-workspace-count");
    if (count) count.textContent = q ? `${shown} of ${cards.length + offers.length} tools` : "";
    const empty = panel.querySelector(".tools-workspace-empty");
    if (empty) {
      empty.hidden = !(q && shown === 0);
      if (!empty.hidden) empty.textContent = `No tools match “${this._query}”.`;
    }

    // A query that hides the described card closes its details: details for a
    // card nobody can see would otherwise reappear when the query is cleared.
    // A card that survives the filter stays described; only its neighbours,
    // and therefore the arrows, change. The overlays are laid out by CSS
    // inside the pane, which is not in the grid, so a filter cannot move them.
    const open = panel.querySelector("." + this.SELECTED_CLASS);
    if (open && this._navCards().indexOf(open) < 0) {
      this._deselect();
    } else {
      this._syncNav();
    }
  },

  // The schematic word an expanded preview numbers its rows with: "Cell Type I",
  // "Niche II". Shared by the Split Distribution and Ridgeline previews so the
  // two cannot drift apart — a third would use it too rather than copy it.
  //
  // "Cell Type" and "Niche" are the singulars this codebase already uses for
  // those two families (VIOLIN_GROUPING_PROVIDERS carries them as `singular`).
  // Every other categorical column keeps its own visible label verbatim:
  // singularising an arbitrary label needs a dictionary ("Batches" -> "Batch"
  // but "Niches" -> "Niche"), and a rule that is right most of the time would
  // quietly invent a word the rest of it. The label is already the category's
  // honest name.
  categoryCaption(family, label) {
    if (family === "cell_types") return "Cell Type";
    if (family === "niches") return "Niche";
    return String(label || "Group").trim().replace(/\s+/g, " ") || "Group";
  },

  // ---- the detail pane's METHOD band --------------------------------------

  // THE SECOND LAYER. The "?" sheet says what a tool shows; this says how it
  // computes it.
  // One entry per tool key — the same class-derived keys TOOL_PREVIEWS and
  // ABOUT use — with a one-line summary and the sections worth spelling out.
  // A section with nothing real to say is left out rather than padded.
  //
  // EVERY LINE IS READ OUT OF THE IMPLEMENTATION, not out of the tool's name.
  // Where a module already documents itself — backend/diffexp.py's normalization
  // block, backend/moran.py's spatial-weights note, backend/colocalize.py's
  // formula, compare.js's own .diff-help line, violin.js's comment on width
  // normalization — that text is the source and is condensed, not reinvented.
  // `summary` may be a function so a tool with live, user-adjustable parameters
  // reports what is actually set instead of a stale constant.
  METHOD: {
    "alluvial": {
      summary: "Cross-tabulation of two categorical columns · ribbon width = cell count",
      sections: [
        ["INPUT", "Every cell that carries a value in both chosen columns. The Population control decides whether that is the currently visible cells or all of them. On an atlas the cells are those loaded: below Full Detail a sample of the shown sections, said beside the count."],
        ["NORMALIZATION", "None. The counts are raw cell numbers; the Count / Percent switch only changes how they are labelled."],
        ["CALCULATION", "A contingency table of the two columns: one ribbon per (left level, right level) pair that has at least one cell."],
        ["PLOT ENCODING", "Node height and ribbon width are both proportional to the number of cells, on one shared scale, so ribbons are comparable across the whole diagram."],
      ],
    },
    "violin": {
      summary: "Binned density per group · each violin normalized to its own peak",
      sections: [
        ["INPUT", "The selected gene's expression in every loaded cell of each group of the chosen grouping; on an atlas below Full Detail a sample of the shown sections, said beside the count."],
        ["CALCULATION", "Values are histogrammed and smoothed into a silhouette per group; the interquartile box and the median tick are computed from the same values."],
        ["PLOT ENCODING", "WIDTH IS SHAPE, NOT SIZE: each violin's peak is normalized independently to the same maximum half-width, so a wide violin means a concentrated distribution, never a larger group."],
        ["LIMITATIONS", "Because every group is scaled to its own peak, two violins cannot be compared by area. A small group can still produce a confident-looking shape."],
      ],
    },
    "split-violin-plot": {
      summary: () => {
        const s = (typeof DIFFEXP !== "undefined" && DIFFEXP._state) || null;
        const fdr = s && s.fdr != null ? s.fdr : 0.05;
        const lfc = s && s.lfc != null ? s.lfc : 0.25;
        return `t-test across sections or Wilcoxon · BH-adjusted · q < ${fdr} · |log₂FC| > ${lfc}`;
      },
      sections: [
        ["INPUT", "Every gene, in every cell of the two chosen groups of one categorical column or section covariate; on an atlas, every cell of the shown sections, whatever Detail draws. A group needs at least 3 cells to be tested; a section stands as a replicate with at least 10 cells of each group."],
        ["NORMALIZATION", "Counts per cell are scaled to 10,000 and log1p-transformed: x = log1p(count / total × 10⁴)."],
        ["CALCULATION", "Over several sections, each section is a replicate: the per-section mean of log1p(CP10K) of each group, compared with a two-sided paired t-test when at least 3 sections hold both groups (Welch's t-test between the sections of a section covariate). Otherwise a two-sided Wilcoxon rank-sum (Mann-Whitney U) per gene, asymptotic. log₂ fold change is taken on the linear scale recovered from the log means with a tiny pseudocount, so a positive value always means higher in group A. P-values are corrected across all tested genes with Benjamini-Hochberg."],
        ["PLOT ENCODING", "Volcano: x = log₂ fold change, y = −log₁₀ adjusted p. The split violins draw each group on its own side; by default they are built from the expressing cells only, so the zero spike does not flatten the shape."],
        ["LIMITATIONS", "A test reports a difference, not its cause. A per-cell test over the cells of one or two sections treats cells as independent samples; untested genes are reported with q = 1."],
      ],
    },
    "landscape": {
      summary: () => {
        const L = (typeof VIEWER !== "undefined") ? VIEWER.landscape : null;
        const m = (L && L.mode === "smooth") ? "Smooth Landscape" : "Cells";
        const sc = (L && L.scaling === "linear") ? "linear" : "log1p";
        return `${m} · height = gene expression (${sc}, clipped at P99) · colour = annotation`;
      },
      sections: [
        ["INPUT", "The selected gene's expression and a categorical annotation, for the cells at their own spatial coordinates. A 2D dataset only."],
        ["NORMALIZATION", "Heights are log1p-transformed (or left linear), then clipped at the 99th percentile over ALL cells and scaled to 0–1, so a few outliers cannot flatten everything else. When P99 is ~0 for a very sparse gene the maximum is used instead."],
        ["CALCULATION", "Cells: no aggregation at all — each cell is lifted to a column of its own value, and cells at or near zero stay flat on the footprint. Smooth Landscape: expression is accumulated on a regular grid in data coordinates as a per-cell MEAN (zero-expression cells included in the denominator), then smoothed with a normalized Gaussian whose sigma is measured in grid cells. It is an estimate, not raw per-cell values."],
        ["PLOT ENCODING", "Height is expression, colour is the category — two independent channels, so a bright column is never merely a tall one. The surface takes the modal category of its grid cell, and its corner heights are the mean of the adjacent supported cells, so neighbouring facets meet exactly."],
        ["LIMITATIONS", "Height scale, width and the smoothing radius are presentation only and never change the stored value a tooltip reports. Switching between the two views changes nothing but the drawing."],
      ],
    },
    "marker-dotplot": {
      summary: "Mean log1p(CP10K) per (group, gene) · colour scaled per gene · size = % expressing",
      sections: [
        ["INPUT", "The chosen genes in every loaded, labelled cell of each group: cell types, or the levels of one niche resolution. On an atlas below Full Detail the cells are a sample of the shown sections, said under the title. A cell whose section did not measure a gene counts neither as zero nor in that gene's denominator."],
        ["NORMALIZATION", "Expression is log1p(CP10K). Colour is scaled PER GENE: a z-score clipped to ±2.5σ (the default), the mean over the gene's largest group mean (raw), or min–max (unit)."],
        ["CALCULATION", "Per (group, gene): the mean log1p(CP10K) over the group's cells and the share of them with a value above zero. The Radar view plots that share, or the mean divided by the gene's largest group mean, on spokes with one shared scale."],
        ["PLOT ENCODING", "Dot colour is the scaled mean and dot size the percentage expressing, with 10, 40 and 100% in the legend. Groups and genes are ordered so the strong dots run along the diagonal: each dot weighs (mean ÷ the gene's largest group mean × fraction expressing)², reciprocal averaging gives the start and barycentric passes refine it. In the Radar each group is a profile over the chosen genes, overlaid or drawn one per group."],
        ["LIMITATIONS", "A per-gene scale means the brightest dot in one column and in another can stand for very different absolute levels. Top markers adds the genes detected in the most cells, which is not a marker test."],
      ],
    },
    "ridgeline-plot": {
      summary: "Binned distribution per category · one ridge per group, stacked",
      sections: [
        ["INPUT", "One continuous column — or one gene — for every loaded cell of each level of the chosen categorical column; on an atlas below Full Detail a sample of the shown sections, said beside the count."],
        ["CALCULATION", "Values are histogrammed into fixed bins over the shared value range, in one pass over the cells, and drawn as a filled silhouette per group."],
        ["PLOT ENCODING", "x is the value, and every ridge shares that axis, so positions are directly comparable. The ridges are drawn taller than their spacing, which is what makes a nearer one occlude the one above it."],
        ["LIMITATIONS", "Ridge height is shape, not group size; a level with few cells still gets a full-height ridge."],
      ],
    },
    "colocalization": {
      summary: "Fraction of A-cells with at least one B-cell in their neighbourhood",
      sections: [
        ["INPUT", "Every cell with a cell-type label and real spatial coordinates; on an atlas, every cell of the shown sections, whatever Detail draws."],
        ["CALCULATION", "coloc[A][B] = (cells of type A whose neighbourhood contains at least one type B cell) / (cells of type A). A neighbourhood is either the k nearest neighbours, excluding the cell itself, or every cell within a radius, always within the cell's own section; both counts are summed over the sections."],
        ["PLOT ENCODING", "Row = the reference type, column = the neighbour type, so the matrix is directional and generally asymmetric. The diagonal is 1 by construction: a cell's own neighbourhood trivially contains its own type."],
        ["LIMITATIONS", "This is a presence test, not a count — one neighbour scores the same as ten. Spatial association is not interaction."],
      ],
    },
    "distance-gradient": {
      summary: () => {
        const g = (typeof GRADIENT !== "undefined") ? GRADIENT : null;
        const bins = g && g.bins != null ? g.bins : 30;
        const metric = g && g.metric === "pct" ? "% expressing"
                     : (g && g.metric === "both" ? "mean + % expressing" : "mean");
        if (g && g.mode === "polygon") {
          return `Distance from the polygon's edge in 10 sectors · ${bins} bins · ${metric}`;
        }
        const band = g && typeof g.activeBandPct === "function" ? g.activeBandPct() : 10;
        const shape = g && g.mode === "curve" ? "curve" : "line";
        return `Projection onto the drawn ${shape} · ${bins} bins · band ${band}% · ${metric}`;
      },
      sections: [
        ["INPUT", "One feature: a gene's stored value (the most widely detected gene by default), a continuous column, an obsm channel, or a cell type or niche level read as 1 for its cells and 0 for the rest. Only the cells the geometry keeps count: for a line or curve, those within the band (the Band % of its length) that project onto it; for a polygon, those outside it up to the Radius (Outer) or inside it (Inner)."],
        ["CALCULATION", "On a line a cell's position is t = ((c − a)·(b − a)) / |b − a|²; on a curve, the arc length to its nearest point; around a polygon, its distance to the nearest edge, in each of 10 angular sectors around the vertices' centre. Positions are binned, the mean and the share of cells above zero are taken per bin, and both are smoothed with a Whittaker–Eilers smoother (λ = 2 by default, off at 0)."],
        ["PLOT ENCODING", "x is distance along the transect from A to B, or from the polygon's edge; y is the chosen metric per bin. On the tissue, the default for a line or polygon, the profile is anchored to the drawn geometry and pans and zooms with it; in the panel, always used for a curve, it is a chart with distance in data units on x."],
        ["LIMITATIONS", "Widening the band admits cells further off-axis, which flattens the profile; narrowing it makes bins sparse. Where a curve comes back near itself a cell counts once, for the stretch nearest to it, and with the polygon Band above 100% a cell can count in two sectors. A 2D dataset only."],
      ],
    },
    "spatial-gene-patterns": {
      summary: "Moran's I on a k = 6 spatial KNN graph · BH-adjusted q-values",
      sections: [
        ["INPUT", "Genes above a minimum detection rate, over the dataset's real spatial coordinates — 2D or 3D as the dataset stores them, never an embedding. On an atlas, every cell of the shown sections, whatever Detail draws."],
        ["CALCULATION", "Spatial weights are the k nearest neighbours per cell, k = 6 by default, row-standardised so each cell's edges sum to 1 and the spatial lag is a plain neighbour mean. The graph is built per section and stacked, so no cell is ever given a neighbour in another section. Global Moran's I is computed per gene, each section centred on its own mean and the sections' statistics combined in proportion to each one's share of the sum of squares, with an analytic p-value under randomisation within sections and Benjamini-Hochberg correction."],
        ["PLOT ENCODING", "Genes are ranked by Moran's I. Picking one paints its expression; Annotation match and Similar spatial genes compare its hotspot, the cells where it is high and so are their neighbours (local Moran's I, BH q < 0.05), with annotations and with other genes."],
        ["LIMITATIONS", "Moran's I measures spatial autocorrelation, not biological importance. A hotspot is a region read from neighbourhoods of six cells, not a call on single cells, and it depends on that neighbourhood and on the normalisation."],
      ],
    },
    "lasso-comparison": {
      summary: "Region vs rest: log₂ enrichment and a quick log₂FC · A vs B: Wilcoxon rank-sum, BH-adjusted",
      sections: [
        ["INPUT", "The cells of a region: a freehand, rectangle or circle Lasso shape (in 3D, the cells inside the active slab whose projection falls in it), a 3D sphere volume, the Slab's active volume, or the Lens' view on Freeze. Region B is made with the tool that made A, or the Lasso for a Lens region, while A stays frozen. On an atlas a region with a 2D shape is every cell of the shown sections inside it, whatever Detail draws; one without (a slab or a volume) is the cells drawn."],
        ["NORMALIZATION", "Genes are read as log1p(CP10K); the summary can also rank on the raw stored values."],
        ["CALCULATION", "Summary: each cell type's share in the region against its share of the section or sections the region lies in (each section weighted by the region's cells in it), as log₂(region ÷ those sections), and a log₂ fold change of mean expression inside over the rest of those sections for the 600 most widely detected genes, with no test. Comparison, on the server: the percentage of each region's cells per cell type and niche, means per continuous column, and a two-sided Wilcoxon rank-sum per gene over every gene detected in either region, Benjamini–Hochberg-adjusted; a cell inside both regions counts in both. Means per obsm channel are read in the browser, over the cells drawn."],
        ["PLOT ENCODING", "The summary lists the 12 largest cell types with share and log₂, and the 12 genes highest in the region. The comparison ranks rows by the gap between A and B; the top 15 genes per side grow from a centre line, right for higher in A and left for higher in B, and a volcano shows every tested gene."],
        ["LIMITATIONS", "The summary's gene list is a quick readout, not a statistic. Two regions you drew are a comparison you chose, not a sample: a difference between them is association, not cause."],
      ],
    },
    "section-comparison": {
      summary: "Categorical composition per section · percentages within each section",
      sections: [
        ["INPUT", "Every cell of each tissue section that carries a value in the chosen categorical column."],
        ["CALCULATION", "The composition of each section is counted and expressed as a share of that section's own cells."],
        ["LIMITATIONS", "Sections differ in cell number and in how much tissue they caught, so a shift in share is not automatically a shift in abundance."],
      ],
    },
    "section-gene-comparison": {
      summary: "Mean, median and % expressing of one gene, per section",
      sections: [
        ["INPUT", "One selected gene, across the cells of each tissue section."],
        ["CALCULATION", "Per section: the mean and the median of the gene's values, and the fraction of that section's cells with non-zero expression."],
        ["LIMITATIONS", "Mean and % expressing answer different questions — a gene can rise in mean while reaching no additional cells."],
      ],
    },
    "niche-enrichment": {
      summary: "log₂((observed + 1) / (expected + 1)) per (niche, cell type) · expected from each section's marginals",
      sections: [
        ["INPUT", "Every cell that carries both a niche level and a cell type. On an atlas, every cell of the shown sections, counted by the server whatever Detail draws; on any other dataset, every cell, counted in the browser."],
        ["CALCULATION", "Per section, expected = the section's niche total × its type total ÷ its cells carrying both; observed and expected are summed over the sections, so each niche is compared with its own section's cell types, never with a pool of sections. The value is log₂((observed + 1) / (expected + 1)), so zero means as expected, not absent. The Radar view can also show each niche's composition (% of its cells) or each type's spread across niches (% of that type)."],
        ["PLOT ENCODING", "Rows are the levels of the chosen niche resolution, columns the cell types by count; icefire colour is symmetric about zero and capped at the 95th percentile of |log₂|. The Radar uses one scale for every profile, with a dashed ring at zero for enrichment."],
        ["LIMITATIONS", "This is descriptive enrichment, not a significance test: a pair with very few cells can still reach a large ratio."],
      ],
    },
    "celltype-distribution": {
      summary: "Cell counts per type and their share of the sample",
      sections: [
        ["INPUT", "Every loaded cell carrying a cell-type label; on an atlas below Full Detail a sample of the shown sections, said above the bars."],
        ["NORMALIZATION", "None. Shares are the plain count divided by the labelled cells."],
        ["PLOT ENCODING", "Bar length is proportional to the count, ordered descending, with the percentage stated alongside."],
      ],
    },
    "pathway-gallery": {
      summary: "Module score per cell against a matched control gene set · icefire scale",
      sections: [
        ["INPUT", "A pathway's genes — one of the 50 MSigDB Hallmark gene sets, or one you saved — scored over the chosen population — the currently visible cells by default, or all of them. Genes the dataset does not carry are reported as missing rather than treated as zero."],
        ["CALCULATION", "Scanpy's score_genes on log1p(CP10K): each cell's mean over the pathway's genes, minus its mean over control genes drawn 50 at a time from the same expression bins (25, by mean expression over every cell of the dataset; on an atlas, of the shown sections, whatever Detail draws), so a score is relative to what that cell expresses generally."],
        ["PLOT ENCODING", "On the diverging icefire scale, zero at its midpoint, each map is stretched to its own 99th percentile of |score|, so a weak pathway shows its shape too; ±1 (in Filters) runs every map from −1 through zero to +1 instead, so the maps compare in strength. Every card shares the same population and layout."],
        ["LIMITATIONS", "A module score is a relative signature value, not pathway activity measured directly, and a gene set defined in one context may not transfer to another tissue."],
      ],
    },
    "gating": {
      summary: "Half-open gates on transformed channels · exact counts · precision, recall and Cohen's κ against one type",
      sections: [
        ["INPUT", "Two channels, each a gene, an obsm channel or a continuous column (at first the two most widely detected genes), shown linear, log1p or asinh(x / c), with the cofactor c starting at the median of the channel's positive values (1 for a gene). A cell counts only when both channels have a value; a missing value, or one outside the transform's domain, never enters a gate or a denominator."],
        ["CALCULATION", "Gates are half-open, so a quadrant cut puts values at the cut on its + side and the four quadrants sum to the eligible cells. Each cell type gets its share of the gate and its enrichment over its share of all cells; one reference type, the enriched one with the largest p·ln(p/q) unless pinned, gets precision, recall and Cohen's κ, and a breakdown gives the gated share of each niche or section."],
        ["PLOT ENCODING", "The density plot counts cells in 2-pixel bins coloured viridis on log1p(count), with axes over the 0.5th–99.5th percentiles (Full: every value). On the tissue, cells outside the gate lose most of their saturation and opacity, and gated cells keep the current colouring."],
        ["LIMITATIONS", "Numbers resting on fewer than 30 cells are dimmed. On an atlas of more than a million cells a drag frame counts a sample and is marked approximate; releasing the gate counts every loaded cell. Below Full Detail those are a sample of the shown sections, marked beside the count."],
      ],
    },
    "multiomics-analysis": {
      summary: "Pearson r per shared gene · tertile states · z(B) − z(A)",
      sections: [
        ["INPUT", "Two modalities of the same spots, A and B. Coupling reads every feature; States and Lead–lag read the feature loaded in View, smoothed over each spot and its 6 nearest neighbours while Smooth is on."],
        ["CALCULATION", "Coupling: for every gene measured in both, Pearson r of its A and B values across spots, with Lee's L when the dataset has spatial coordinates. States: each modality cut at its own tertiles and crossed into nine classes. Lead–lag: the z-score of B minus the z-score of A at each spot."],
        ["LIMITATIONS", "A spot can hold several cells, so a joint state or a disagreement can be a mixture of cells."],
      ],
    },
    "annotation-match": {
      summary: "Hotspot vs annotation levels · Jaccard match score · one-sided hypergeometric test, BH-adjusted",
      sections: [
        ["INPUT", "The selected gene's hotspot, its significant High–High cells of local Moran's I on the 6-nearest-neighbour graph (each cell tested within its own section, Benjamini–Hochberg q < 0.05 across cells), against the levels of the cell-type column and the other categorical columns; on an atlas, over every cell of the shown sections, whatever Detail draws. A column with one level, a technical name (sample, batch, section, QC and the like) or two yes/no-style levels is left out, and so is any level under 20 cells."],
        ["CALCULATION", "Per level: the Jaccard index of hotspot and level as the match score, the share of the hotspot inside the level (precision), the share of the level inside the hotspot (coverage), and enrichment = precision ÷ the level's share of the cells compared. A one-sided hypergeometric test gives the chance of that much overlap at random, Benjamini–Hochberg-corrected across every tested level."],
        ["PLOT ENCODING", "Levels rank by q, then match score, then enrichment. A best match is named only with at least 20 overlapping cells and q < 0.05; the other levels are listed by rank with their match score."],
        ["LIMITATIONS", "Cells without coordinates, and cells whose section did not measure the gene, are outside the comparison. An annotation with more than 100 levels is flagged, since small levels match easily by chance."],
      ],
    },
    "similar-spatial-genes": {
      summary: "Hotspot overlap · Jaccard similarity · one-sided hypergeometric test, BH-adjusted",
      sections: [
        ["INPUT", "Hotspots, the significant High–High cells of local Moran's I (each cell tested within its own section, Benjamini–Hochberg q < 0.05 across cells), of the selected gene and of up to 400 candidates: the genes with Global Moran's I q < 0.05, highest I first; on an atlas, over every cell of the shown sections, whatever Detail draws. A candidate whose hotspot holds fewer than 20 cells, or that some section of the view did not measure, is left out and counted."],
        ["CALCULATION", "Per candidate: the Jaccard index of the two hotspots, the share of each covered by the other, enrichment over chance, and a one-sided hypergeometric p-value, Benjamini–Hochberg-corrected across the candidates. The candidates' hotspots are stored as packed bits, built on the first request and reused for every later gene."],
        ["PLOT ENCODING", "A gene is listed only with at least 20 overlapping cells and q < 0.05, ranked by q, then similarity, then enrichment. The comparison map paints four classes: both hotspots, the selected gene's alone, the candidate's alone, and neither."],
        ["LIMITATIONS", "The search is bounded to the candidates, so a significant gene outside the first 400 is never compared; the help text says how many were left out. On an atlas below Full Detail the comparison map paints the cells drawn, while its counts are of every cell."],
      ],
    },
    "depth-from-surface": {
      summary: "3D alpha-shape surface · depth = distance to the nearest surface vertex · min–max depth filter",
      sections: [
        ["INPUT", "The x, y and z of every cell with finite coordinates, on the axis scale the viewer uses for distance; at least 12 distinct points that do not lie in one plane."],
        ["CALCULATION", "The points are Delaunay-tetrahedralised and every tetrahedron whose circumsphere radius exceeds 2.5 × the median edge length is dropped; the surface is the faces that belong to exactly one remaining tetrahedron. A cell's depth is its distance to the nearest surface vertex of its own connected piece, so separate pieces are never bridged."],
        ["PLOT ENCODING", "The surface is drawn as a thin wireframe from a decimated mesh, and a ruler on the canvas runs from Surface to Interior with the kept band between its handles. Depth itself uses the full-resolution surface."],
        ["LIMITATIONS", "Depth is unsigned and measured to the nearest surface vertex, not the nearest face, so it is accurate to about one vertex spacing. Cells without a depth are left out while this mode is active."],
      ],
    },
    "cell-communication": {
      summary: "NATMI specificity ranking · Co-variation: bivariate Moran's R with SpatialDM's z · Proximity: share within a radius",
      sections: [
        ["INPUT", "Pairs from LIANA+'s consensus resource (OmniPath), mouse or human as the case of the gene symbols says; a pair needs every subunit in the panel, and self-pairs are dropped. Populations are the cell-type column, or else the first categorical column, without types under 5 cells. On an atlas the ranking reads every cell of the shown sections, whatever Detail draws."],
        ["NORMALIZATION", "log1p(CP10K) per cell; a complex takes the minimum over its subunits."],
        ["CALCULATION", "The list ranks pairs by NATMI specificity, the ligand's share of its summed type means in the sender times the receptor's share in the receiver, or by Expression, the geometric mean of both sides' tissue means. Co-variation is bivariate Moran's R = z_receptor · (W z_ligand) on the 6-nearest-neighbour graph built per section, each side centred on its own section's mean, with SpatialDM's closed-form z and p, the null variance summed over the sections; Proximity is the share of receptor-positive cells with a ligand-positive cell within the radius."],
        ["PLOT ENCODING", "Co-variation paints each cell's signed contribution to R, faint near zero, and its heatmap sums the contributions by sender (rows) and receiver (columns). Proximity colours reached receptor cells by closeness, greys the rest, and plots the share reached against a radius of 1 to 300 in the dataset's units."],
        ["LIMITATIONS", "Proximity reports no p-value, and any value above zero makes a cell positive. In the Default order, pairs flagged Low expression (under 5% of cells in their best population) come after the rest; the spatial measures are not offered on atlases."],
      ],
    },
    "pathway-scores": {
      summary: "Scanpy's score_genes on log1p(CP10K) · pathway mean − control mean · icefire Auto or ±1",
      sections: [
        ["INPUT", "A gene set in the dataset's species: a Hallmark (MSigDB's own mouse or human list), a Reactome pathway (human genes, mapped to mouse orthologs through HGNC HCOP for mouse data), a GO biological process (curated evidence unless switched off), a saved pathway or a typed list. Genes match case-insensitively and through current symbols and unambiguous aliases; genes the panel lacks are reported as missing."],
        ["NORMALIZATION", "Each cell's counts are scaled to 10,000 and log1p-transformed."],
        ["CALCULATION", "Genes are ranked by their mean log1p(CP10K) over every cell of the dataset (on an atlas, of the shown sections, whatever Detail draws) and cut into 25 bins; from every bin holding a pathway gene, up to 50 genes are drawn as controls and the pathway's own genes removed. A cell's score is its mean over the pathway genes minus its mean over the controls, the draw seeded from the gene list so a re-score picks the same controls."],
        ["PLOT ENCODING", "Diverging icefire, zero at its midpoint, stretched to the map's own 99th percentile of |score| (Auto); ±1 runs from −1 through 0 to +1 on every map. Switching changes only the colours."],
        ["LIMITATIONS", "A module score is relative to what the cell expresses generally, not measured pathway activity. A gene some section did not measure is left out of both signature and controls, and Reactome and GO need an internet connection."],
      ],
    },
    "under-the-lens": {
      summary: "Exact counts in view · share vs its sections' share · log₂ enrichment · binomial z",
      sections: [
        ["INPUT", "In 2D, the cells whose drawn position lies in the visible area, dimmed cells included; in 3D, the cells inside the slab selection that project onto the canvas in front of the camera, those hidden behind others included. The composition is of the painting tab's categorical field at the level it paints, or of cell types. On an atlas below Full Detail the cells drawn are a sample, said in the header."],
        ["CALCULATION", "Per category: count and share in view; the expected count E = Σ_s n_s·p_s over the sections in view (n_s a section's labelled cells in view, p_s the category's share of that section; one section, its share); log₂(share in view ÷ E/n) and a binomial z = (k − E) / √(Σ_s n_s·p_s·(1 − p_s)). In 2D the counts come from a grid with per-category summed-area tables and an exact scan of its border bins; nothing is sent to the server."],
        ["PLOT ENCODING", "Each composition row is a bar for the share in view with a tick at the share its sections give it; a value paint adds a histogram in view against everywhere, and multi-section data the top sections in view. Callouts name at most three types on the canvas, each with z ≥ 3 and at least 1.5× the share its sections give it."],
        ["LIMITATIONS", "z and log₂ are dimmed unless E ≥ 5 and n − E ≥ 5, and value statistics below 30 cells. The loupe and callouts need a flat view and are off in 3D."],
      ],
    },
    "stats-section-comparison": {
      summary: "Share of each category within each section, or each section's mean · grouped bars",
      sections: [
        ["INPUT", "The loaded cells of the sections you tick (all of them at first, at least two), for one feature: cell types, any other categorical column, or the mean of a continuous column."],
        ["CALCULATION", "A categorical feature is counted per section, unlabelled cells left out, and divided by that section's labelled cells; categories are ranked by their summed share across the ticked sections and the top 20 kept. A continuous feature gives each section's mean over its finite values."],
        ["PLOT ENCODING", "One block per category with one bar per section in that section's colour; every bar shares one scale, set by the largest value shown."],
        ["LIMITATIONS", "No test is run. On an atlas the Stats tab counts only the cells currently loaded, which can be a sample; the Atlas tab counts every cell."],
      ],
    },
    "atlas-composition": {
      summary: "Cell-type shares per section or covariate level · counted over every cell at import",
      sections: [
        ["INPUT", "Per-section cell-type counts written at import over every cell of every section, never the subsampled cells on the canvas; all sections of the atlas, or only those shown."],
        ["CALCULATION", "Each section's counts are divided by its own total. Grouped by a covariate, the counts of a level's sections are summed before dividing."],
        ["PLOT ENCODING", "One bar per section or level: the 12 types most abundant across the cohort in their own colours, the rest pooled as Other, and the cell count at the end of the row. Without grouping, a rule marks the sections on the canvas."],
        ["LIMITATIONS", "A pooled level is the share of all its cells, so its larger sections weigh more than its smaller ones."],
      ],
    },
    "atlas-differential-abundance": {
      summary: "Welch's t on logit shares · sections as replicates · Benjamini–Hochberg · log₂ A/B",
      sections: [
        ["INPUT", "Per-section cell-type counts written at import over every cell, for the sections in two levels of a grouping covariate; at least two sections per group, and a section with no counted cell is left out."],
        ["CALCULATION", "Per cell type, Welch's t-test on each section's share on the empirical logit scale, log((k + 0.5) / (n − k + 0.5)); the effect is log₂ of the ratio of the two groups' mean shares. P-values are Benjamini–Hochberg-adjusted across the types shown, those above 0.1% mean share in either group."],
        ["PLOT ENCODING", "Volcano: x = log₂ A/B, y = −log₁₀ adjusted p, warm for A and cool for B when p adj < 0.05, neutral otherwise. The table lists the 25 largest changes; the plot shows every type."],
        ["LIMITATIONS", "Each section is one replicate, so several sections from one animal are not independent and make p too small. A type absent from one group reaches a very large log₂ through its tiny pseudo-share."],
      ],
    },
    "multiomics-view": {
      summary: "Each modality on its own 1st–99th percentile · optional 7-spot smoothing · Pearson r and Lee's L between modalities",
      sections: [
        ["INPUT", "One feature, a gene or a protein mapped onto its gene, in every modality that measures it; names match case-insensitively or through a modality's alias onto a gene."],
        ["NORMALIZATION", "Counts are log1p(x / library size × 10⁴) with each modality's own library size; protein counts are CLR per cell, log1p(x) minus the cell's mean over proteins; values that are not counts are used as they are."],
        ["CALCULATION", "With Smooth on, each spot takes the mean of itself and its 6 nearest spatial neighbours in its own section. Side by side gives, for every pair of modalities, Pearson r over spots finite in both and Lee's L on the row-standardised 6-nearest-neighbour graph, whose diagonal is each map's own spatial smoothness."],
        ["PLOT ENCODING", "Every map uses the Genes tab's colormap over its own 1st–99th percentile (a feature in under about 1% of spots: up to the 99th percentile of the spots that carry it), and a count-derived zero is grey. Blend adds up to three modalities as red, green and blue; Split shows A left of a divider and B right of it."],
        ["LIMITATIONS", "A log1p(CP10K) value and a CLR value share no unit, so maps compare by pattern, not level. Without spatial coordinates nothing is smoothed and there is no Lee's L; Split needs the 2D spatial view."],
      ],
    },
    "qc-by-annotation": {
      summary: "Gaussian density per group · shared y axis · exact mean, median and quartiles",
      sections: [
        ["INPUT", "A per-cell QC metric the dataset's QC marks available (transcripts per cell only when the expression is verified as raw counts) and a categorical column with at least two populated groups; on an atlas, a uniform sample of each section's cells, of the sections the viewer shows when the atlas is open there and of every section otherwise, said on the card."],
        ["CALCULATION", "Per group, over the cells with a label and a finite value: mean, median and quartiles from every value, and a Gaussian density on a 64-point grid with Silverman's bandwidth, shaped from at most 20,000 of its values."],
        ["PLOT ENCODING", "Violins share one y axis, each scaled to its own density peak, with an interquartile bar and a median tick, in the annotation's own colours. The 20 largest groups are drawn first."],
        ["LIMITATIONS", "Violin width shows shape, not group size. Groups left unticked are not drawn and never merged into an Other group."],
      ],
    },
    "depth-replay": {
      summary: "201 log-spaced depths from 1% to 100% · nested binomial thinning of per-cell counts",
      sections: [
        ["INPUT", "The molecules of the genes picked in the Transcripts tab, and those genes' per-cell integer counts."],
        ["CALCULATION", "Every count unit of a cell gets a fixed pseudo-random rank from the gene name, cell index and unit index, and is kept at depth p when its rank is below p, so kept counts are Binomial(count, p) and the kept sets nest from one depth to the next. Each readout is exact at every depth: the share of all cells detecting the gene, the mean count per detecting cell, Pearson r of log1p(kept) against log1p(full count), and, for two or more genes, the picked genes detected per cell."],
        ["PLOT ENCODING", "The canvas keeps the first share p of each gene's randomly ordered molecules. The four curves share a depth axis with a playhead; Paint cells colours each cell by one gene's kept count on the full-depth log1p scale."],
        ["LIMITATIONS", "The curves model each cell's thinning rather than counting the dots drawn, which carry no cell index. A matrix that is not integer counts cannot be thinned: only the molecules replay."],
      ],
    },
  },

  // Community tools carry no method field in plugin.json, so nothing is
  // guessed from their name or their code. If the manifest ever grows one, it
  // reaches this band without a change here — until then this says so plainly.
  COMMUNITY_METHOD: "Method details were not provided by the tool author.",

  // ==========================================================================
  // INTERACTIONS — what the user can actually do in each tool.
  //
  // ONE table, read by the shared band component below, exactly like METHOD.
  // Every line is taken from the tool's own handlers, and nothing that is not
  // in the code is listed here: no shortcut is carried over from a similar
  // tool, and no interaction is inferred from a name. THIS TABLE DOCUMENTS,
  // IT DOES NOT IMPLEMENT — no handler, key or effect is defined here.
  //
  // Shape: { summary, groups: [[GROUP, [[action, effect], …]], …] }.
  // A row with an empty action is a plain note.
  // ==========================================================================

  // Every analysis panel in PointillViz is the same window, so the panel
  // interactions are stated once and appended to each built-in tool rather
  // than repeated in sixteen slightly different wordings.
  // The tools that are not a dockable window — a tab or a block of one, the
  // QC page, a modal, or a floating panel without dock buttons — get no PANEL
  // note.
  NO_PANEL_NOTE: new Set([
    "spatial-gene-patterns", "annotation-match", "similar-spatial-genes", "landscape",
    "depth-from-surface", "cell-communication", "pathway-scores", "pathway-gallery",
    "under-the-lens", "stats-section-comparison", "atlas-composition",
    "atlas-differential-abundance", "multiomics-view", "qc-by-annotation",
  ]),
  PANEL_NOTE: ["PANEL", [
    ["Drag the title bar", "Move the floating window. Undock / dock buttons switch between the sidebar and a floating window."],
    ["Drag the lower-right corner", "Resize the floating window; the plot redraws at the new size."],
    ["Close", "Hide the window. The result, the selection and the viewer's colours are kept."],
  ]],

  // The global keys, defined once in app.js's key chain. Only the ones that
  // belong to a given tool are attached to it, and they are marked global so
  // it is clear they are not that panel's own shortcut.
  INTERACTIONS: {
    "split-violin-plot": {
      summary: "Click volcano points · reorder genes · linked pulse",
      groups: [
        ["POINTER", [
          ["Hover a volcano point", "Show the gene with its fold change and adjusted p-value. The cursor becomes a hand only on a point that passes both thresholds."],
          ["Click a significant point", "Add that gene to the violin strip and scroll it into view. A gene already shown is only scrolled to. Points below the thresholds do not respond."],
          ["Click a violin", "Pulse the matching volcano point three times, in the point's own group colour."],
          ["Click a result row", "Add the gene to the violin strip, or remove it if it is already there."],
          ["Click a column header", "Sort the result table by that column."],
          ["Click a chip's ×", "Remove that gene from the violin strip."],
          ["Show in viewer", "Paint that gene in the viewer through the Genes tab's own picker. The analysis, the selection and the violins all survive."],
          ["Scroll the violin strip", "Move through the selected genes; the strip scrolls rather than shrinking them."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused result row or column header: the same as clicking it."],
        ]],
        ["LINKED VIEWS", [
          ["", "Volcano plot and violin strip are two views of one selection: picking in either one moves the other."],
          ["", "\"Show in viewer\" re-paints the tissue through the Genes tab, so the gene pill there changes too."],
        ]],
        ["AVAILABILITY", [
          ["", "The volcano and the violins appear only after a comparison has been run."],
        ]],
      ],
    },

    violin: {
      summary: "Hover for stats · drag violins to reorder",
      groups: [
        ["POINTER", [
          ["Hover a violin", "Show cell count, expressing count and percentage, mean, median, Q1 and Q3 for that group. The cursor becomes a grab hand."],
          ["Drag a violin sideways", "Move the group to a new position. A ghost and an insertion marker follow the pointer; the chart is redrawn once on release and the sort switches to Manual."],
          ["Release without moving", "Counts as an ordinary click, not a reorder."],
          ["Tick a group", "Add or remove that group from the plot."],
          ["Top 20 · Select all · Clear", "Change which groups are plotted."],
          ["Grouping buttons", "Switch between the groupings this dataset offers, e.g. Cell Types and Niches."],
          ["Sort", "Reorder the violins by median expression (the default), count, mean, share expressing, name, or the manual order a drag produced."],
          ["Search", "Filter the group list."],
        ]],
        ["AVAILABILITY", [
          ["", "A gene has to be selected in the Genes tab; without one the plot shows its empty state."],
          ["", "The Niches grouping appears only for a dataset that has a niche annotation."],
        ]],
      ],
    },

    "distance-gradient": {
      summary: "Draw A→B · G to arm · Escape to cancel",
      groups: [
        ["POINTER", [
          ["Draw on the tissue", "Draw the transect. In Line mode drag one A→B line; in Curve mode click points along the curve, or press and drag to sketch it; in Polygon mode click a chain of points."],
          ["Double-click", "Finish the curve, or close the polygon (from its third point on)."],
          ["Bins · Band · Metric", "Change how the projected cells are binned and what is measured. The curve is recomputed."],
          ["Profile", "Line and Polygon: draw the profile on the tissue or in the panel under the controls. A curve's profile is always in the panel."],
          ["Hover the panel chart", "Read one bin's values; the slice of the band its cells come from lights up on the tissue."],
          ["Feature search", "Choose the gene or column the profile is measured on."],
        ]],
        ["KEYBOARD", [
          ["G", "Arm or disarm the tool. A global key; it is ignored while you are typing in a field."],
          ["Enter · Backspace", "Curve mode, while drawing: finish the curve, or take back its last point."],
          ["← →", "On the focused panel chart: step from bin to bin."],
          ["Escape", "Disarm the tool while it is active."],
        ]],
        ["LINKED VIEWS", [
          ["", "On the tissue, the profile is drawn along the line it was measured on and stays anchored to it while you pan and zoom. In the panel, the bin under the pointer is shown on the tissue as its slice of the band."],
        ]],
      ],
    },

    "lasso-comparison": {
      summary: "P for the Lasso · draw A · Draw region B · ⌘C / ⌘V · Escape steps back",
      groups: [
        ["POINTER", [
          ["Lasso shape menu", "Choose a freehand, rectangle or circle outline; in 3D, a 3D Object volume as well."],
          ["Drag on the tissue", "Draw region A. Its summary opens in the Region panel."],
          ["Drag a finished shape", "Move it, scale it or reshape it with its handles; the region is selected again on release."],
          ["Analyze active volume", "Slab tab: make a region of the cells inside the current box or depth band."],
          ["Freeze", "Under the Lens: make a region of the cells in view."],
          ["log1p(CP10K) · Raw", "Region panel: rank the top genes on either reading."],
          ["Draw region B to compare", "Freeze region A and make region B: draw a second shape, set a second slab or place a second volume."],
          ["Compare regions · Compare A with shown cells", "Confirm region B and open the comparison. Cancel drops region B and keeps A."],
          ["Click a tab", "Cell types, Niches, Diff genes, Obsm or Continuous. Diff genes runs its test when first opened."],
          ["Volcano: scroll · drag · double-click", "Zoom, pan, or return to the full view; hovering a point names the gene with its log₂FC and adjusted p."],
        ]],
        ["KEYBOARD", [
          ["P", "Arm or disarm the Lasso. A global key."],
          ["⌘C / Ctrl+C", "Copy region A's shape. Ignored while you are editing text or while the viewer is not in front."],
          ["⌘V / Ctrl+V", "Paste the copied shape as an editable region B."],
          ["Escape", "Steps back one stage at a time: first an edit in progress, then the shape menu, then region B, then the session."],
        ]],
        ["LINKED VIEWS", [
          ["", "Both regions stay drawn on the tissue while their comparison is open, so a bar and a place are the same thing."],
          ["", "A region taken from the slab is marked outdated when the slab moves."],
        ]],
      ],
    },

    colocalization: {
      summary: "Hover for the value · click to flash both types",
      groups: [
        ["POINTER", [
          ["Hover a matrix cell", "Show the pair, the value and the counts behind it — how many A cells there are and how many of them have at least one B neighbour."],
          ["Click a matrix cell", "Flash both of that pair's cell types in the tissue for about 1.4 seconds; everything else is dimmed, then the previous colouring returns on its own."],
          ["Neighbourhood mode", "Switch between k nearest neighbours and a radius. The matrix has to be recomputed."],
          ["Compute", "Run the analysis for the current settings."],
          ["Reset", "Clear the matrix and the settings."],
        ]],
        ["LINKED VIEWS", [
          ["", "The flash is a temporary viewer paint. It restores the previous colouring itself and leaves no selection behind."],
        ]],
      ],
    },

    "marker-dotplot": {
      summary: "Click a gene label · click a group to flash it · Dot plot / Radar",
      groups: [
        ["POINTER", [
          ["Hover a dot", "Show the group, the gene, its mean expression and the percentage of cells expressing it."],
          ["Click a gene label", "Open that gene in the Genes tab and paint it in the viewer."],
          ["Click a group label", "Flash that group in the tissue for about 1.4 seconds, then the previous colouring returns."],
          ["View: Dot plot · Radar profiles", "Switch between the dot matrix and radial profiles of the same groups and genes."],
          ["Group by · Resolution", "Make the rows cell types, or the levels of a niche resolution."],
          ["Top markers", "Add up to 12 genes detected in the most cells."],
          ["Clear · × on a chip", "Empty the gene list, or remove one gene."],
          ["COLOR raw · z · unit", "Dot plot: scale the colour per gene against its largest group mean, as a z-score, or min–max."],
          ["Measure · Layout", "Radar: cells expressing (%) or relative mean expression; profiles overlaid or one per group."],
          ["Profiles · Spokes", "Radar: choose the groups drawn and the genes on the spokes (three or more)."],
          ["Click a profile point", "Radar: flash that group in the tissue."],
          ["Save SVG · Save values", "Radar: download the charts, or their values as CSV."],
        ]],
        ["KEYBOARD", [
          ["↑ / ↓", "Move through the gene search suggestions."],
          ["Enter", "Add the highlighted suggestion."],
          ["Escape", "Close the suggestion list."],
          ["", "All four work while the gene search field has focus."],
          ["Enter", "On a focused radar point: flash its group."],
        ]],
        ["LINKED VIEWS", [
          ["", "Clicking a gene label changes the Genes tab's selected gene and the viewer's colouring."],
        ]],
      ],
    },

    "ridgeline-plot": {
      summary: "Click a row to isolate its cells · click again to clear",
      groups: [
        ["POINTER", [
          ["Click a row", "Isolate that category's cells in the tissue. Clicking the same row again releases it."],
          ["Value source", "Switch between a gene and a stored column."],
          ["Gene search", "Choose the gene the distributions are built from."],
          ["Category", "Choose which column the rows are."],
          ["Clear", "Drop the chosen value and return to the empty state."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused row: the same as clicking it."],
        ]],
        ["LINKED VIEWS", [
          ["", "The isolation is the viewer's shared category focus, so another panel showing the same column follows it."],
        ]],
      ],
    },

    alluvial: {
      summary: "Hover to trace · click to pin · Escape clears",
      groups: [
        ["POINTER", [
          ["Hover a band or a block", "Trace that flow through the diagram and outline the cells it holds in the tissue."],
          ["Click a band or a block", "Pin that highlight so it survives moving the pointer away."],
          ["Click it again", "Release the pin."],
          ["Clear highlight", "Release the pin from the button instead."],
          ["Population", "Compare all cells or only the ones currently visible."],
          ["Compute · Reset", "Run the cross-tabulation, or clear it."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused band or block: pin or release it."],
          ["Escape", "Release a pinned highlight. With nothing pinned, a floating panel docks back to Stats instead."],
        ]],
        ["LINKED VIEWS", [
          ["", "A highlighted flow is outlined on the tissue, so a ribbon in the diagram and a group of cells are the same thing."],
        ]],
      ],
    },

    "spatial-gene-patterns": {
      summary: "Click a gene to map it · sort and search the ranking",
      groups: [
        ["POINTER", [
          ["Calculate spatial gene patterns", "Run the ranking for this dataset, or run it again. A tab switch never re-runs it."],
          ["Click a gene row", "Paint that gene's expression through the Genes tab, show its Moran's I, q-value, rank and % expressing, and load its annotation match and similar genes."],
          ["Click a column header", "Sort by gene, Moran's I, q-value or % expressing; clicking the same header again reverses the order."],
          ["Search genes", "Filter the ranking by name."],
          ["Show more", "Add the next 50 genes to the table."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused gene row or column header: the same as clicking it."],
        ]],
        ["LINKED VIEWS", [
          ["", "Selecting a gene changes the Genes tab's gene and the viewer's colouring; the ranking, its sort and its scroll position stay."],
        ]],
      ],
    },

    "section-comparison": {
      summary: "← / → between sections · click a bar segment",
      groups: [
        ["POINTER", [
          ["Click a thumbnail", "Select that section and show it large."],
          ["Hover a bar segment", "Show the category with its count and its share of that section; the other categories are dimmed in the section image."],
          ["Click a bar segment", "Select that section as well, and keep its category highlighted."],
          ["Percentage / Count", "Switch between shares within each section and absolute counts. In Percentage every bar is full height."],
          ["Analyze by", "Choose which categorical column the composition is built from."],
        ]],
        ["KEYBOARD", [
          ["← / →", "Move to the previous or next section. Works while the section window has focus, and keeps working while another tab is in front. A focused button, field or menu takes the arrow keys instead."],
        ]],
        ["LINKED VIEWS", [
          ["", "Thumbnail, large image and bar chart are three views of one selected section — picking in any of them moves the others."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a generated section series and a categorical annotation."],
        ]],
      ],
    },

    "section-gene-comparison": {
      summary: "← / → between sections · click a point on the curve",
      groups: [
        ["POINTER", [
          ["Click a thumbnail", "Select that section and show it large."],
          ["Hover the curve", "Show that section's values for the visible metrics."],
          ["Click a point", "Select the section it belongs to."],
          ["Metric toggles", "Show or hide Mean expression, Median expression and % expressing. Mean and median share one scale; % expressing has its own."],
          ["Choose gene", "Pick the gene the curve is measured for."],
        ]],
        ["KEYBOARD", [
          ["← / →", "Move to the previous or next section, as in the composition view."],
          ["Enter · Space", "On the focused chart: confirm the section that is currently selected."],
        ]],
        ["LINKED VIEWS", [
          ["", "Each point on the curve is one of the section images above it; selecting either one moves the other."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a generated section series and a selected gene."],
        ]],
      ],
    },

    "niche-enrichment": {
      summary: "Click a row or column label to flash those cells · Heatmap / Radar",
      groups: [
        ["POINTER", [
          ["Hover a matrix cell", "Show the niche and cell type, the log₂ enrichment, the observed count out of the niche's cells and the expected count."],
          ["Click a row label", "Flash that niche's cells in the tissue for about 1.4 seconds."],
          ["Click a column label", "Flash that cell type for about 1.4 seconds."],
          ["", "Clicking inside the matrix itself does nothing — only the labels are targets."],
          ["View: Enrichment heatmap · Radar profiles", "Switch between the matrix and radial profiles of the niches."],
          ["Measure · Layout", "Radar: cell types within each niche, each type across niches, or log₂ enrichment; profiles overlaid or one per niche."],
          ["Profiles · Spokes", "Radar: choose the niches drawn and the cell types on the spokes (three or more)."],
          ["Save SVG · Save values", "Radar: download the charts, or their values as CSV."],
        ]],
        ["LINKED VIEWS", [
          ["", "Both flashes are temporary viewer paints that restore the previous colouring themselves."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a niche annotation and cell types."],
        ]],
      ],
    },

    "pathway-gallery": {
      summary: "Click a card to paint it · Escape closes the gallery",
      groups: [
        ["POINTER", [
          ["Click a pathway card", "Score that pathway and paint it in the tissue."],
          ["Click a category header", "Fold that category open or shut."],
          ["Population", "Score all cells or only the ones currently visible."],
          ["Click the backdrop", "Close the gallery."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused card: the same as clicking it."],
          ["Escape", "In the search field with text: clear the text. Otherwise: close the gallery — which is the first thing Escape does while the gallery is open."],
        ]],
        ["LINKED VIEWS", [
          ["", "The chosen pathway becomes the viewer's colouring and stays after the gallery closes."],
        ]],
      ],
    },

    "gating": {
      summary: "Drag on the plot · click a type row to pin it · Escape cancels",
      groups: [
        ["POINTER", [
          ["X · Y source, channel, transform", "Choose each axis from an obsm matrix, a gene or a numeric column, and its transform; asinh takes a cofactor."],
          ["Rect", "Drag on the plot to draw; drag an edge or corner to resize, or the inside to move. An edge dragged onto the plot's border opens that side."],
          ["Quad", "Drag a line or the crossing to move the cut; click a quadrant to select it."],
          ["Poly", "Click vertices and close on the first one or with a double-click; drag a vertex or the inside to edit. Clear removes it."],
          ["Bound fields", "Type exact bounds; an empty field is an open side."],
          ["Full", "Axes over every value instead of the 0.5th–99.5th percentiles."],
          ["Tissue", "Turn the gate's highlight on the tissue on or off."],
          ["Click a type row", "Pin that type as the reference for precision, recall and κ; clicking it again returns to automatic."],
          ["By", "Open the per-group breakdown and choose its column: niches by default, sections on an atlas."],
        ]],
        ["KEYBOARD", [
          ["Escape", "On the plot: cancel a drag in progress, or discard an unfinished polygon. In a bound field: restore the value in force."],
          ["Enter", "In a bound or cofactor field: apply the value."],
          ["Enter · Space", "On a focused type row: pin or unpin it."],
        ]],
        ["LINKED VIEWS", [
          ["", "The gate is drawn on the tissue on every frame of a drag. When the Types tab colours a coarser hierarchy level, the type rows use that level."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs at least two channels in total across obsm matrices, genes and numeric columns. Reopening on the same dataset restores the channels and the gate."],
        ]],
      ],
    },

    "multiomics-analysis": {
      summary: "Pick A and B · choose an analysis · click a ranked gene",
      groups: [
        ["POINTER", [
          ["View · Analysis", "Switch the tab between showing one feature and analysing two modalities."],
          ["A · B · ⇄", "Choose the two modalities to compare; ⇄ swaps them."],
          ["Coupling · States · Lead–lag", "Run that analysis. Its result opens below, and the \"?\" beside the buttons says what it computes."],
          ["Top coupled · Top anti-coupled", "Show the Coupling ranking from either end."],
          ["Click a ranked gene", "Load that gene as the feature."],
          ["Show on canvas", "Paint the analysis again after a View took the canvas back."],
        ]],
      ],
    },

    landscape: {
      summary: "Cells / Smooth · drag to orbit · scroll to zoom",
      groups: [
        ["POINTER", [
          ["Drag the tissue", "Orbit the landscape — this view is a 3D camera, not the flat map."],
          ["Scroll", "Zoom the landscape."],
          ["View: Cells / Smooth Landscape", "Switch between one column per cell and the smoothed surface. Presentation only — gene, colour, camera, filters and selection are left as they are."],
          ["Height scale · Width", "Reshape the columns. The landscape follows the slider as it moves."],
          ["Smoothness", "Widen or narrow the smoothing kernel. Offered in Smooth Landscape only."],
          ["Color by", "Choose which categorical column colours the columns."],
          ["Height by", "Pick the gene the height is built from."],
          ["Reset view", "Return the height scale to its default and refit the camera to it."],
        ]],
        ["KEYBOARD", [
          ["F", "Reset the view. A global key."],
        ]],
        ["LINKED VIEWS", [
          ["", "The expanded tool card carries the same Cells / Smooth switch; the view you pick there is the view the tool opens in."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a 2D dataset with genes and a selected gene."],
          ["", "The Smoothness slider appears only in Smooth Landscape."],
        ]],
      ],
    },

    "celltype-distribution": {
      summary: "No direct plot interaction",
      groups: [
        ["POINTER", [
          ["", "No direct plot interaction. Use the controls above the chart to change what is displayed."],
          ["Top 25 / All", "Switch between the most frequent cell types and the full list. Counts, percentages, colours and bar widths are the same in both."],
        ]],
      ],
    },
    "annotation-match": {
      summary: "Click a level to light it up · click it again to return",
      groups: [
        ["POINTER", [
          ["Click the best match or a ranked level", "Paint that level on the tissue in yellow, every other cell faint grey. Clicking it again returns to the gene's expression."],
          ["Show all matches", "List every tested level instead of the first five."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On the focused best match or level row: the same as clicking it."],
        ]],
        ["LINKED VIEWS", [
          ["", "Selecting another gene in the spatial gene ranking recomputes the match from its hotspot; Moran's I is not recomputed."],
          ["", "The viewer shows one thing at a time: a highlighted level replaces a preview or a hotspot comparison, and the reverse."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a finished spatial gene ranking and a selected gene. The panel says so when the gene has no hotspot, no annotation is eligible, or no level clears the floors."],
        ]],
      ],
    },
    "similar-spatial-genes": {
      summary: "Click a gene to preview it · ◫ to compare the two hotspots",
      groups: [
        ["POINTER", [
          ["Click a gene row", "Preview that gene's expression on the tissue. The analysis stays on the selected gene; clicking the row again returns to it."],
          ["Hover a row", "Show the similarity, q-value, overlapping cells, the coverage of each hotspot, the enrichment and the candidate's hotspot size."],
          ["◫ on a row", "Paint where the two hotspots agree and differ, with a cell count per class. Clicking it again, or Back to the gene's expression, ends the comparison."],
          ["Show more", "List up to 20 genes instead of 5."],
        ]],
        ["KEYBOARD", [
          ["Enter · Space", "On a focused gene row: preview it, as a click does."],
        ]],
        ["LINKED VIEWS", [
          ["", "A preview and a comparison are temporary viewer paints: the selected gene, its annotation match and this list stay as they are."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a finished spatial gene ranking and a selected gene whose hotspot holds at least 20 cells."],
        ]],
      ],
    },
    "depth-from-surface": {
      summary: "Box / Depth from Surface · min–max sliders · drag the ruler",
      groups: [
        ["POINTER", [
          ["Box · Depth from Surface", "Switch the Slab tab's selection shape. The surface is computed once per dataset, on the first switch to depth."],
          ["min · max", "Set the band of depths kept; cells outside it are hidden."],
          ["Drag a ruler handle", "Set the band from the canvas; the camera holds still during the drag."],
          ["Reset surface depth", "Keep every depth again."],
          ["Analyze active volume", "Open a region summary for the cells inside the band."],
        ]],
        ["KEYBOARD", [
          ["← → ↑ ↓", "On a focused ruler handle: nudge it by 2% of the depth range."],
        ]],
        ["LINKED VIEWS", [
          ["", "The band is the slab selection, so every view shows only the kept cells, and a region summary taken from the slab is marked outdated when the band moves."],
          ["", "Once computed, the per-cell depth can be exported as a column from the data export."],
        ]],
        ["AVAILABILITY", [
          ["", "3D datasets only."],
        ]],
      ],
    },
    "cell-communication": {
      summary: "Search and sort pairs · click one · Co-variation / Proximity · scrub the radius",
      groups: [
        ["POINTER", [
          ["Ligand · Receptor search", "Filter the pairs by a symbol, a complex subunit or a prefix, each side on its own."],
          ["Default · Expression · Specificity", "Re-order the list; each row's bar shows the number it is sorted on. Sorting never asks the server."],
          ["Hover a pair", "Show its sender and receiver, the best share of cells expressing each side, its specificity and its expression."],
          ["Click a pair", "Score it in space with the current measure; the list folds to one line."],
          ["Change · ×", "Reopen the list to pick another pair, or clear the pair and its map."],
          ["Co-variation · Proximity", "Switch the measure; the pair is scored again."],
          ["Within slider · drag on the curve", "Set the Proximity radius. The share, the heatmap and the map follow on the next frame, without a request."],
          ["Show map", "Paint the pair's per-cell values on the tissue."],
          ["Colormap", "Recolour the map, its scale and the heatmap; nothing is recomputed."],
          ["Top 8 · Top 16 · All", "Choose how many cell types the heatmap shows."],
          ["Hover the heatmap", "Name the sender → receiver square and its value."],
          ["Show more", "Add the next 200 pairs to the list."],
        ]],
        ["LINKED VIEWS", [
          ["", "Hovering a painted cell reads its local R, or its distance to the nearest ligand-positive cell. Returning to the tab puts the current pair's map back on the tissue."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs genes, spatial coordinates and a categorical column with more than one level. The spatial measures are not offered on atlases."],
        ]],
      ],
    },
    "pathway-scores": {
      summary: "Pick a source · click a pathway · Score",
      groups: [
        ["POINTER", [
          ["Mouse · Human", "Match pathway genes as mouse or human symbols. Scores computed so far are cleared."],
          ["Hallmark · Reactome · GO · Mine", "Choose where the pathways come from."],
          ["Search", "Filter the Hallmarks or your pathways by name, ID or gene; Reactome and GO are searched online from the second character, or at once on Enter."],
          ["Curated annotations only", "GO only: keep curator-reviewed annotations, or include computer predictions too."],
          ["Click a pathway", "Select it: its genes fill the gene box and a card lists them as measured, renamed or missing."],
          ["Customize · Save to My Pathways · Edit", "Copy a Hallmark into an editable pathway, save a Reactome or GO pathway, or edit a saved one."],
          ["New pathway · Duplicate · Delete", "Manage your own gene sets, kept in this browser for this dataset."],
          ["Score", "Score the genes in the box and paint the result. Clear removes it."],
          ["±1 · Auto", "Switch the colour scale; the map is redrawn, not recomputed."],
          ["Open Pathway Gallery", "Show every Hallmark and saved pathway as a small map, each scored as its card comes into view."],
          ["Hover a cell", "Read its pathway score."],
        ]],
        ["KEYBOARD", [
          ["← →", "On a focused source tab: move to the next source."],
          ["Enter", "In the Reactome or GO search box: search now."],
          ["↑ ↓ · Enter · Escape", "In the editor's gene box: move through the suggestions, add the gene or a pasted list, close the suggestions."],
        ]],
        ["LINKED VIEWS", [
          ["", "The score of an unedited Hallmark or saved pathway is shared with the Pathway Gallery, the data export and the pathway report."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs genes. Reactome and GO need the server to reach the internet."],
        ]],
      ],
    },
    "under-the-lens": {
      summary: "L to open · pan and zoom · Loupe · Freeze",
      groups: [
        ["POINTER", [
          ["Pan · zoom · hover the tissue", "Every readout follows on the next frame; nothing is sent to the server."],
          ["Callouts", "Label enriched types on the canvas."],
          ["Loupe", "Show the composition under the cursor within a radius, and the distance from the cursor to the nearest cell of each type."],
          ["Loupe radius slider · number box", "Set the radius on a log scale or as a number; the reset button returns to following the zoom."],
          ["Top", "How many composition rows to list, from one to every category; past five they scroll."],
          ["Freeze", "Send the cells in view to the Region panel, which opens their region summary."],
          ["×", "Close the lens."],
        ]],
        ["KEYBOARD", [
          ["L", "Open or close the lens. A global key: plain L only, ignored in a select or an editable field."],
          ["Enter · Escape", "In the radius or Top box: the value applies as you type; Enter leaves the box, Escape restores the value in force."],
        ]],
        ["LINKED VIEWS", [
          ["", "The lens summarises whatever the canvas paints: switching the painted field, or its hierarchy level, changes the composition it reports."],
        ]],
      ],
    },
    "stats-section-comparison": {
      summary: "Pick a feature · tick sections · hover a bar",
      groups: [
        ["POINTER", [
          ["Feature", "Choose the column the breakdown is built from."],
          ["Tick a section", "Add it to the comparison or take it out; at least two are needed."],
          ["Hover a bar", "Show the section and its value."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs more than one section."],
        ]],
      ],
    },
    "atlas-composition": {
      summary: "Group rows · hover a segment · click a section",
      groups: [
        ["POINTER", [
          ["Statistics over", "All sections in the atlas, or only those shown."],
          ["Group rows by", "Section, or a section covariate."],
          ["Hover a segment", "Show the cell type and its share."],
          ["Click a section row", "Show only that section on the canvas. Per-section rows only."],
        ]],
        ["AVAILABILITY", [
          ["", "Atlases with cell types."],
        ]],
      ],
    },
    "atlas-differential-abundance": {
      summary: "Pick a covariate and two groups · hover the volcano",
      groups: [
        ["POINTER", [
          ["Covariate · Group A · Group B", "Choose what to compare; each group is labelled with its number of sections."],
          ["Statistics over", "All sections in the atlas, or only those shown; the replicates follow."],
          ["Hover a volcano point", "Show the cell type, both groups' mean shares, log₂, p and p adj."],
          ["Hover a table row", "Show the cell type, both groups' mean shares, p and p adj."],
        ]],
        ["AVAILABILITY", [
          ["", "Atlases with cell types and a grouping covariate whose two chosen levels have two or more sections each."],
        ]],
      ],
    },
    "multiomics-view": {
      summary: "Pick a feature · Single / Side by side / Blend / Split · keys 1–9",
      groups: [
        ["POINTER", [
          ["View · Analysis", "Switch between showing one feature and the two-modality analyses."],
          ["Search features · click a feature", "Load it in every modality."],
          ["Smooth", "Turn the 7-spot mean on or off."],
          ["Single · Side by side · Blend · Split", "Choose how the modalities are put on screen."],
          ["Modality chips", "Single and Side by side: choose the modality painted on the canvas."],
          ["R · G · B", "Blend: choose the modality of each channel."],
          ["Left · Right · Divider", "Split: choose the two modalities and move the divider across the tissue's width on screen."],
          ["Hover a mini-map", "Side by side: ring the same spot on every map, and spotlight it on the canvas after a short pause."],
          ["Click a mini-map", "Paint that modality on the canvas."],
          ["Pearson r · Lee's L", "Switch the statistic in the matrix; hover a cell for the pair and its value."],
        ]],
        ["KEYBOARD", [
          ["1–9", "Pick a modality. Only while this tab is active and no field has focus."],
          ["↑ ↓ · Home · End · Enter · Space", "In the feature list: move, and load the focused feature."],
        ]],
        ["LINKED VIEWS", [
          ["", "Side by side opens as a floating panel that can dock into the tab; closing it returns to Single."],
        ]],
        ["AVAILABILITY", [
          ["", "Datasets with two or more modalities; not atlases."],
        ]],
      ],
    },
    "qc-by-annotation": {
      summary: "Group by · QC metric · pick groups · hover a violin",
      groups: [
        ["POINTER", [
          ["Group by", "Choose the annotation; the groups shown start again from the largest."],
          ["QC metric", "Choose the metric; the groups you picked are kept."],
          ["Groups shown", "Search the groups and tick which are drawn."],
          ["Hover a violin", "Highlight it and show its cells, mean, median and Q1–Q3."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs a documented per-cell QC metric and a categorical annotation with two or more groups."],
        ]],
      ],
    },
    "depth-replay": {
      summary: "Play or scrub depth · Space · drag on a curve",
      groups: [
        ["POINTER", [
          ["Play · Pause", "Sweep depth from 1% to 100%; playing at the end starts again from the top."],
          ["Speed", "½× to 4×, a sweep of 20 s down to 2.5 s."],
          ["Scrubber", "Set the depth; playback pauses."],
          ["Press or drag on a curve", "Seek to that depth."],
          ["Hover a curve", "Read each gene's value at the depth under the pointer."],
          ["Paint cells", "Colour every cell by one gene's kept count at the current depth."],
          ["+N genes · fewer", "Show every gene in the table, or the first few."],
          ["×", "Close the replay; the canvas returns to full depth."],
        ]],
        ["KEYBOARD", [
          ["Space", "Play or pause from anywhere in the panel."],
          ["← → · Page Up · Page Down · Home · End", "On the focused scrubber: step the depth."],
        ]],
        ["LINKED VIEWS", [
          ["", "Depth is shared with the Transcripts layer: the molecules on the canvas are the ones a run that deep would detect. With Paint cells on, hovering a cell reads its kept and full count."],
        ]],
        ["AVAILABILITY", [
          ["", "Needs transcripts and picked genes; the curves and Paint cells need an integer-count gene matrix."],
        ]],
      ],
    },
  },

  // Community tools have no interaction field in their manifest, so nothing is
  // guessed from their name, their description or their code. If the manifest
  // ever grows one, it reaches this band unchanged — until then this says so.
  COMMUNITY_INTERACTIONS: "Interaction details were not provided by the tool author.",

  // ---- each card's description (the pane's first paragraph) ---------------

  // ONE SENTENCE OR THREE, per tool, and the ONE place they live. The keys are
  // the same class-derived tool keys TOOL_PREVIEWS uses, so a card and its
  // text cannot drift apart.
  //
  // These are a condensation of what each card ALREADY says in its own
  // COMPARES/SHOWS lines — the authors' own summaries — into running prose,
  // checked against each module's implementation rather than invented: the
  // grouping model in violin.js, the two-group test in diffexp.js, the row/
  // column encoding in markerdotplot.js, the Moran ranking in moran.js, the
  // continuous-or-gene source in ridgeline.js, and so on. A tool with no entry
  // here is not left blank — _aboutFromCard() below composes one from the same
  // card's own facts, which is what carries every community tool's manifest
  // description through unchanged.
  ABOUT: {
    "alluvial":
      "Cross-tabulates two categorical annotations and draws one ribbon per combination, " +
      "its width standing for how many cells take that path. Use it to see how one grouping " +
      "maps onto another — which cell types a niche is built from, for example.",
    "violin":
      "Draws the expression distribution of one selected gene separately for each group of a " +
      "chosen annotation, with the interquartile box and the median marked. Use it to compare " +
      "level, spread and shape between groups.",
    "split-violin-plot":
      "Tests differential expression between two groups of one categorical annotation and " +
      "reports it as ranked genes, a volcano plot and split violins. Use it to find the genes " +
      "that separate two populations.",
    "landscape":
      "Raises every cell into a column standing at its own spatial position, with height taken " +
      "from the selected gene's expression and colour from a categorical annotation. Use it to " +
      "see where in the tissue a gene is high.",
    "marker-dotplot":
      "One row per group (cell types or a niche resolution) and one column per gene: dot size is " +
      "the share expressing, colour the mean expression. A Radar view draws each group as a " +
      "radial profile. Use it to read marker patterns across many genes.",
    "ridgeline-plot":
      "Stacks the distribution of one continuous measurement — or one gene — as a separate " +
      "density curve per category. Use it to compare position, spread and shape across groups " +
      "in a single glance.",
    "colocalization":
      "Counts how often each cell type is found in the neighbourhood of each other type and " +
      "lays the result out as a matrix. Use it to spot the pairs that sit together, or apart, " +
      "more than the rest.",
    "distance-gradient":
      "Profiles a feature (a gene by default, or a cell type, niche, numeric column or obsm " +
      "channel) by distance along a line or curve you draw, or inward or outward from a polygon. " +
      "Use it to see how expression or composition changes across the tissue.",
    "spatial-gene-patterns":
      "Ranks genes by Global Moran's I, a measure of how spatially structured their expression is, " +
      "and lists those with q < 0.05; picking one paints it and opens its annotation match and " +
      "similar genes. Use it to find genes with real spatial patterning.",
    "lasso-comparison":
      "Summarises a region you make (a Lasso shape, a 3D volume or the Slab's active volume) " +
      "against the section or sections it lies in, then compares it with a second region B: composition, " +
      "niches and differentially expressed genes. Use it to characterise an area or contrast two.",
    "section-comparison":
      "Compares the categorical composition of the tissue sections in a 3D dataset. Use it to see " +
      "how populations shift from one section to the next.",
    "section-gene-comparison":
      "Reports one gene's mean, median and share of expressing cells for every tissue section. " +
      "Use it to follow a gene through a 3D dataset section by section.",
    "niche-enrichment":
      "Measures how strongly each cell type is enriched inside each spatial niche, as log₂ " +
      "observed over expected in a heatmap; its Radar view draws each niche as a radial profile " +
      "of composition, distribution or enrichment. Use it to characterise what a niche is made of.",
    "celltype-distribution":
      "Counts the cells of each type and shows both the absolute number and the share of the " +
      "sample. Use it as the quick baseline before any comparison.",
    "pathway-gallery":
      "Scores the 50 MSigDB Hallmark gene sets, and the pathways you saved, across the tissue and paints each one as its own map. " +
      "Use it to scan many pathways for spatial activity at once.",
    "gating":
      "Plots two channels (genes, obsm channels or numeric columns) as a density plot for drawing " +
      "a rectangle, quadrant or polygon gate; the gated cells light up on the tissue with their " +
      "count and cell types. Use it to define a population by its values.",
    "multiomics-analysis":
      "Compares two modalities measured on the same spots: genes ranked by how closely their " +
      "maps correlate, how far the modalities agree on each spot's neighbours, the nine joint " +
      "states of one feature, and where one is high relative to the other. Use it to see where " +
      "chromatin, RNA and protein agree and where they part.",
    "annotation-match":
      "Takes the selected spatial gene's hotspot, the cells where it is high and so are their " +
      "neighbours, and ranks the levels of the dataset's annotations by how well they overlap it. " +
      "Use it to see which cell type or niche a spatial pattern belongs to.",
    "similar-spatial-genes":
      "Ranks other spatially patterned genes by how much their hotspots overlap the selected " +
      "gene's hotspot, and maps where two hotspots agree and where they differ. Use it to find " +
      "genes that share a spatial pattern.",
    "depth-from-surface":
      "Estimates each cell's distance inward from the outer surface of a 3D specimen and keeps " +
      "only the cells within a depth range you set. Use it to separate the surface layer of the " +
      "tissue from its interior.",
    "cell-communication":
      "Ranks ligand–receptor pairs by how specific each is to a sender and a receiver cell type, " +
      "then maps a pair spatially: whether its receptor follows nearby ligand, and how close " +
      "receptor cells sit to ligand cells. Use it to see who could signal to whom.",
    "pathway-scores":
      "Scores every cell for one gene set and paints the result: the 50 MSigDB Hallmarks built " +
      "in, Reactome and GO pathways searched online, your saved pathways, or a gene list you " +
      "paste. Use it to see where a gene program is active.",
    "under-the-lens":
      "A floating panel that re-reads, every frame, what the canvas shows: the cells in view, " +
      "their composition against the shares of their own sections, the painted value in view, and an optional " +
      "loupe under the cursor. Use it to read an area just by framing it.",
    "stats-section-comparison":
      "Puts two or more tissue sections side by side for one feature: the share of each category " +
      "of a column within each section, or a numeric column's mean. Use it to see how composition " +
      "or a measurement shifts from section to section.",
    "atlas-composition":
      "Shows the cell-type make-up of every section of an atlas as stacked bars, or pooled by a " +
      "section covariate, counted over every cell at import. Use it to compare composition across " +
      "a whole cohort.",
    "atlas-differential-abundance":
      "Tests which cell types change in share between two groups of an atlas's sections, such as " +
      "two conditions, with each section as one replicate. Use it to find composition changes " +
      "between conditions.",
    "multiomics-view":
      "Shows one feature across every modality of the same spots: one at a time, as linked " +
      "side-by-side maps with their correlation matrix, blended as red, green and blue, or split " +
      "by a divider. Use it to compare modalities by eye.",
    "qc-by-annotation":
      "Draws one violin per group of a chosen annotation for a per-cell QC metric, such as genes " +
      "or transcripts per cell, on one shared axis. Use it to spot groups whose data quality " +
      "differs from the rest.",
    "depth-replay":
      "Replays sequencing depth from 1% to 100% for the genes picked in Transcripts: molecules " +
      "thin out on the canvas while curves show detection, mean count, stability and genes per " +
      "cell. Use it to judge whether the run is deep enough.",
  },

  // ---- the card mark ------------------------------------------------------
  //
  // One Material Symbol per tool, keyed exactly like ABOUT / METHOD /
  // INTERACTIONS — BARE keys ("violin"), never the class literal. That is not
  // a style preference: five systems key on `tool-launcher-<key>` and three
  // tests count how many times each of those strings occurs in tabs.js, so a
  // table written with full class names here would silently move those counts
  // and pin the icon list to the card markup it is deliberately kept out of.
  //
  // SIX OF THEM REUSE THE DESTINATION TAB'S RAIL GLYPH — Stats, Niches,
  // Landscape, Pathways, Sections, Genes — which turns the mark into
  // wayfinding rather than decoration: the picture on the card is the picture
  // on the rail button the card is about to take you to. The others are
  // drawn from the shape of the answer (symmetric lobes for a violin,
  // stacked curves for a ridgeline, a filled intersection for colocalization).
  //
  // THE LAST PAIR IS DOING REAL WORK. Section Comparison and Section Gene
  // Comparison share a title and are told apart only by their subtitle, so on
  // a small card the glyph is the first discriminator to arrive: a layered
  // slab and a double helix share no stroke and separate in peripheral vision
  // before a character is read.
  //
  // Community cards need no entry: slotFor() mirrors the glyph the card is
  // already carrying in its .pvt-preview-icon, which plugins.js filled from
  // the manifest's own `icon`.
  MARKS: {
    "celltype-distribution": "bar_chart",
    "alluvial": "alt_route",
    "niche-enrichment": "hub",
    "colocalization": "join_inner",
    "violin": "graphic_eq",
    "split-violin-plot": "compare",
    "ridgeline-plot": "stacked_line_chart",
    "marker-dotplot": "bubble_chart",
    "landscape": "landscape",
    "distance-gradient": "polyline",
    "spatial-gene-patterns": "grain",
    "pathway-gallery": "auto_awesome_mosaic",
    "lasso-comparison": "lasso_select",
    "section-comparison": "stacks",
    "section-gene-comparison": "genetics",
    "gating": "filter_alt",
    "multiomics-analysis": "layers",
    "annotation-match": "join_left",
    "similar-spatial-genes": "filter_none",
    "depth-from-surface": "view_in_ar",
    "cell-communication": "conversion_path",
    "pathway-scores": "schema",
    "under-the-lens": "center_focus_weak",
    "stats-section-comparison": "stacked_bar_chart",
    "atlas-composition": "grid_view",
    "atlas-differential-abundance": "volcano",
    "multiomics-view": "vertical_split",
    "qc-by-annotation": "fact_check",
    "depth-replay": "replay",
  },

  // The tool key a card stands for — the same class-to-key resolution
  // TOOL_PREVIEWS.mount() uses, asked of the ABOUT table instead.
  _aboutKey(card) {
    if (!card || !card.classList) return null;
    return [...card.classList]
      .map(c => c.replace(/^tool-launcher-/, ""))
      .find(c => c !== "card" && typeof this.ABOUT[c] === "string") || null;
  },

  // The fallback, and it is a REUSE rather than a second description: a card
  // that has no entry above is summarised from the facts it already carries.
  // For a community tool the "Shows" fact IS its manifest description, so its
  // band says exactly what its card said, in the same voice as the built-ins.
  _aboutFromCard(card) {
    const facts = Array.from(card.querySelectorAll(".tool-launcher-fact"));
    if (!facts.length) return "";
    const read = (f) => Array.from(f.children)
      .filter(c => !c.classList.contains("tool-launcher-kicker"))
      .map(c => (c.textContent || "").trim())
      .filter(Boolean).join(" ");
    const shows = facts.find(f => {
      const k = f.querySelector(".tool-launcher-kicker");
      return k && /^shows$/i.test((k.textContent || "").trim());
    });
    const text = (shows ? read(shows) : facts.map(read).filter(Boolean).join(". ")).trim();
    if (!text) return "";
    return /[.!?]$/.test(text) ? text : `${text}.`;
  },

  aboutText(card) {
    const key = this._aboutKey(card);
    return (key && this.ABOUT[key]) || this._aboutFromCard(card);
  },

  // aboutText() has two consumers: slotFor(), which decides whether a card
  // gets a "?" at all, and detail.render(), which opens the pane with it.

  // ---- the slot and its "?" ------------------------------------------------
  //
  // WHY A WRAPPER EXISTS AT ALL: a launcher card is a native <button>, a
  // <button> may not contain another button or any focusable element, and the
  // "?" is a button. So the "?" cannot be a child of the card; it is a
  // SIBLING of the card inside this slot, which is also the grid item.
  // plugins.js already wraps an unavailable community card in .pvt-card-slot
  // so its Remove button can be a sibling too; that wrapper survives nested
  // inside this one.
  //
  // ONE BUILDER, TWO CALLERS: the regroup loop in tabs.js and PLUGINS._slot().
  // Both call it at BUILD TIME, before the slot enters the DOM, so the
  // late-cards MutationObserver sees one childList mutation per slot and there
  // is no re-entry path. Everything after build is attribute and class
  // writes, which that observer does not watch.

  // `node` is either a bare card or plugins.js's .pvt-card-slot, and the card
  // is found the same way in both cases. Returns the slot, so the caller's
  // appendChild is still a MOVE of the identical card node and every listener
  // attached afterwards by class lookup still lands on the element the user
  // clicks.
  slotFor(node) {
    if (!node || !node.classList) return node;
    if (node.classList.contains("tools-card-slot")) return node;   // idempotent
    const card = node.matches && node.matches(".tool-launcher-card")
      ? node
      : (node.querySelector ? node.querySelector(".tool-launcher-card") : null);
    const slot = document.createElement("div");
    slot.className = "tools-card-slot";
    slot.appendChild(node);
    if (!card) return slot;

    // THE MARK. An aria-hidden <span> is the one thing that may be added
    // INSIDE the card, because it is not focusable, and being a sibling of
    // .tool-launcher-title it stays out of _haystack() (which reads the title,
    // the subtitle and the non-kicker fact children) and out of the card's
    // accessible name, which the aria-label supplies.
    // insertBefore(firstElementChild) is correct for both card shapes: the
    // built-ins put .tool-launcher-title first in the row, the community cards
    // put a .tool-launcher-title-stack there.
    const titleRow = card.querySelector(".tool-launcher-title-row");
    if (titleRow && !titleRow.querySelector(".tool-launcher-icon")) {
      const markKey = this._aboutKey(card);
      const glyph = (markKey && this.MARKS[markKey])
        || (card.querySelector(".pvt-preview-icon") || {}).textContent
        || "extension";
      const mark = document.createElement("span");
      mark.className = "material-symbols-outlined tool-launcher-icon";
      mark.setAttribute("aria-hidden", "true");
      mark.textContent = String(glyph).trim();
      titleRow.insertBefore(mark, titleRow.firstElementChild);
    }

    // NO "?" ON A CARD THAT HAS NOTHING TO SAY, and none on a disabled one: a
    // blocked community card already prints its own reason ON the card.
    if (card.disabled || !this.aboutText(card)) return slot;

    const titleEl = card.querySelector(".tool-launcher-title");
    const name = ((titleEl && titleEl.textContent) || "this tool").trim();

    // The "?" is the disclosure for the detail pane: aria-expanded says
    // whether the pane is showing THIS card. Its label is a noun phrase that
    // does not change on open; aria-expanded carries the state.
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-mini tools-help-btn";
    btn.setAttribute("data-tools-help", "");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-controls", "tools-detail");
    btn.setAttribute("aria-label", `About ${name}`);
    btn.title = `About ${name}`;
    const btnGlyph = document.createElement("span");
    btnGlyph.className = "material-symbols-outlined";
    btnGlyph.setAttribute("aria-hidden", "true");
    btnGlyph.textContent = "help";
    btn.appendChild(btnGlyph);
    // Stopped here, not in the router: the router runs on CAPTURE, so stopping
    // there would keep this click from ever reaching this handler. Stopping
    // here is what keeps opening the details from also launching the card.
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      TOOLS_GALLERY._toggleDetails(card);
    });

    slot.appendChild(btn);
    return slot;
  },

  // ---- the detail pane -----------------------------------------------------
  //
  // WHAT THE PANE IS FOR, and what it deliberately is not. The "?" on a card
  // puts the gallery into a split: cards on the left, this pane on the right.
  // The pane carries the tool's description, its large schematic, whatever
  // interactive preview controls that tool has, its METHOD and INTERACTIONS
  // bands, where the tool came from, and an Open action. It is NOT a
  // re-hosted analysis panel — no request is made, no viewer state is read,
  // nothing is computed. It answers "what is this and what will it do", and
  // Open (or a click on the card itself) answers the rest.
  //
  // The pane's plate is not inside a <button>, so the preview overlays are
  // ordinary absolutely-positioned children of .tools-detail-plate-wrap at
  // inset: 0 and nothing has to be measured to place them.
  //
  // THE WRAP IS NOT THE PLATE, and that distinction is the single most
  // breakable thing here. .tool-launcher-preview carries overflow: hidden, and
  // this file says three times over that the overlays live OUTSIDE it so their
  // top:100% listboxes (max-height 200-220px) are not clipped. The plate keeps
  // its own clip for the picture; the overlays are its SIBLINGS inside an
  // unclipped wrap. An overlay parented to the plate would lose every menu.
  detail: {
    // The card the pane is currently showing, and the only state this object
    // keeps. Everything else is read back out of the DOM, for the reason
    // _deselect gives: the Community Tools list replaces its children on
    // every install, so a remembered element outlives the card it points at.
    _card: null,

    // The shell is emitted by tabs.js with the panel — see the comment there.
    // It is found rather than remembered so a dataset rebuild cannot strand it.
    el() {
      const panel = TOOLS_GALLERY._panel;
      return panel && panel.isConnected ? panel.querySelector(".tools-detail") : null;
    },
    plate() {
      const el = this.el();
      return el ? el.querySelector(".tools-detail-plate") : null;
    },
    plateWrap() {
      const el = this.el();
      return el ? el.querySelector(".tools-detail-plate-wrap") : null;
    },

    // Called from _select as the FIRST thing after the card's own state is
    // written, and before anything that needs a host inside the pane.
    attach(card) {
      const panel = TOOLS_GALLERY._panel;
      const el = this.el();
      if (!panel || !el || !card) return;
      this._card = card;
      this.render(card);
      el.hidden = false;
      TOOLS_GALLERY._openSplit();
    },

    // Everything the pane holds is rebuilt per selection EXCEPT the prev/next
    // arrows, whose two listeners were attached once at mount time. They are
    // moved back out to be the pane's only child rather than re-created, so
    // panel.querySelector(".tools-workspace-nav") keeps resolving and _syncNav
    // keeps working while nothing is selected.
    detach() {
      this._card = null;
      const el = this.el();
      if (el) {
        const nav = el.querySelector(".tools-workspace-nav");
        if (nav) el.replaceChildren(nav);
        else el.replaceChildren();
        el.hidden = true;
      }
      TOOLS_GALLERY._closeSplit();
    },

    // Built with createElement and textContent throughout: a community tool's
    // name and subtitle are third-party strings and never become markup.
    render(card) {
      const el = this.el();
      if (!el || !card) return;
      const titleEl = card.querySelector(".tool-launcher-title");
      const subEl = card.querySelector(".tool-launcher-subtitle");
      const name = ((titleEl && titleEl.textContent) || "This tool").trim();
      const nav = el.querySelector(".tools-workspace-nav");

      const head = document.createElement("div");
      head.className = "tools-detail-head";

      // The same glyph the card carries, from the same table, so the pane and
      // the card the user just clicked are visibly the same object.
      const key = TOOLS_GALLERY._aboutKey(card);
      const icon = document.createElement("span");
      icon.className = "material-symbols-outlined tools-detail-icon";
      icon.setAttribute("aria-hidden", "true");
      icon.textContent = String((key && TOOLS_GALLERY.MARKS[key])
        || (card.querySelector(".pvt-preview-icon") || {}).textContent
        || "extension").trim();

      const titleblock = document.createElement("span");
      titleblock.className = "tools-detail-titleblock";
      const h3 = document.createElement("h3");
      h3.className = "tools-detail-title";
      h3.id = "tools-detail-title";          // the pane's aria-labelledby target
      h3.textContent = name;
      titleblock.appendChild(h3);
      // THE SUBTITLE IS NOT DECORATION HERE. Two cards are titled "Section
      // Comparison" and are told apart only by it, so the pane repeats it
      // whenever the card has one and omits the element entirely when it does
      // not — an empty line would be a second thing to read.
      const subText = subEl ? (subEl.textContent || "").trim() : "";
      if (subText) {
        const sub = document.createElement("p");
        sub.className = "tools-detail-subtitle";
        sub.textContent = subText;
        titleblock.appendChild(sub);
      }

      const close = document.createElement("button");
      close.type = "button";
      close.className = "btn-mini tools-detail-close";
      close.setAttribute("aria-label", "Close tool details");
      const closeGlyph = document.createElement("span");
      closeGlyph.className = "material-symbols-outlined";
      closeGlyph.setAttribute("aria-hidden", "true");
      closeGlyph.textContent = "close";
      close.appendChild(closeGlyph);
      // Deselects, which tears the pane down through the one path that does
      // it, and hands focus back to the card's "?" — the same return Escape
      // makes.
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const c = TOOLS_GALLERY.detail._card;
        TOOLS_GALLERY._deselect();
        const slot = c && c.closest(".tools-card-slot");
        const back = (slot && slot.querySelector(".tools-help-btn")) || c;
        if (back && typeof back.focus === "function") back.focus();
      });

      head.append(icon, titleblock, this._source(card));
      if (nav) head.appendChild(nav);
      head.appendChild(close);

      // The description first, under the name: what the tool shows and what
      // it is for. textContent, so a community tool's prose stays inert.
      const about = document.createElement("p");
      about.className = "tools-detail-about";
      about.textContent = TOOLS_GALLERY.aboutText(card);

      const wrap = document.createElement("div");
      wrap.className = "tools-detail-plate-wrap";
      const plate = document.createElement("div");
      plate.className = "tools-detail-plate";
      wrap.appendChild(plate);

      const bandsHost = document.createElement("div");
      bandsHost.className = "tools-detail-bands";

      const foot = document.createElement("div");
      foot.className = "tools-detail-foot";
      const open = document.createElement("button");
      open.type = "button";
      open.className = "btn btn-primary tools-detail-open";
      open.textContent = "Open ";
      const arrow = document.createElement("span");
      arrow.setAttribute("aria-hidden", "true");
      arrow.textContent = "→";
      open.appendChild(arrow);
      open.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        TOOLS_GALLERY.detail.open();
      });
      const hint = document.createElement("p");
      hint.className = "tools-detail-hint muted";
      hint.textContent = "Opens the tool and returns you to the viewer. A click on the card does the same.";
      foot.append(open, hint);

      el.replaceChildren(head, ...(about.textContent ? [about] : []), wrap, bandsHost, foot);
      this._drawPlate(card);
    },

    // WHERE THIS TOOL CAME FROM — four states, and the fourth is why it is not
    // two. A built-in is exactly "not a .pvt-card", the only discriminator
    // that exists, so none of the sixteen card templates needs a flag.
    // Everything else is PLUGINS.provenance(), which reads the manifest's own
    // source.kind: a sidecar-less plugin directory is "local", not "store".
    // NEVER A DEAD ANCHOR: provenance() returns url: null for every kind but
    // store, and for store when no base exists, and the <a> is appended only
    // when a url came back.
    _source(card) {
      const WORDS = {
        builtin: ["verified", "Built in"],
        store: ["extension", "From the store"],
        upload: ["upload_file", "Installed from a file"],
        local: ["folder", "Installed locally"],
        unknown: ["help_center", "Source unknown"],
      };
      let kind = "builtin";
      let url = null;
      if (card.classList && card.classList.contains("pvt-card")) {
        const id = card.dataset ? card.dataset.pvtId : null;
        const prov = (typeof PLUGINS !== "undefined" && PLUGINS.provenance && id)
          ? PLUGINS.provenance(id)
          : { kind: "unknown", url: null };
        kind = prov.kind || "unknown";
        url = prov.url || null;
      }
      const [glyph, text] = WORDS[kind] || WORDS.unknown;
      const p = document.createElement("p");
      p.className = "tools-detail-source";
      // The answer, as an assertable fact and the styling hook at once.
      p.setAttribute("data-source", kind);
      const g = document.createElement("span");
      g.className = "material-symbols-outlined";
      g.setAttribute("aria-hidden", "true");
      g.textContent = glyph;
      const t = document.createElement("span");
      t.className = "tools-detail-source-text";
      t.textContent = text;
      p.append(g, t);
      if (url) {
        const a = document.createElement("a");
        a.className = "btn-mini tools-detail-store";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.href = url;
        a.textContent = "Store page";
        p.appendChild(a);
      }
      return p;
    },

    // THE SCHEMATIC. Fourteen of the sixteen tools have an expanded variant
    // drawn at the 172x128 viewBox; mountExpanded takes the box to write
    // into, so the pane gets that drawing without the card ever losing its
    // own small one.
    _drawPlate(card, opts) {
      const box = this.plate();
      if (!box) return;
      // The stash exists so unmountExpanded can put a card's small drawing
      // back. The pane has no small drawing to restore and is rebuilt per
      // selection, so clearing it is what stops one selection's markup from
      // being remembered as the next one's "normal" state.
      box._tlpNormal = null;
      box.className = "tools-detail-plate";
      if (typeof TOOL_PREVIEWS !== "undefined"
          && TOOL_PREVIEWS.mountExpanded(card, opts, box)) return;
      // No expanded variant — niche-enrichment, split-violin-plot, and every
      // community card. Mirror the card's own small drawing at pane scale.
      // Deliberately card.querySelector and NOT _plateOf: _plateOf answers
      // "the box this card's overlays belong over", which is this very box.
      const src = card.querySelector(".tool-launcher-preview");
      if (!src) return;
      box.innerHTML = src.innerHTML;
      // The card's run badge is the card's own and is kept current there; a
      // copy here would keep whatever it said when the pane was drawn.
      box.querySelectorAll(".pvt-card-run").forEach((n) => n.remove());
      if (src.classList.contains("pvt-preview")) box.classList.add("pvt-preview");
      if (src.classList.contains("pvt-preview-art")) box.classList.add("pvt-preview-art");
      // innerHTML copies markup, not JS properties, so the img.onerror
      // plugins.js set on the card's own <img> does not come across. A bundle
      // art URL that 404s between the list fetch and this render would then
      // show a broken-image box instead of the glyph fallback. Re-attach it.
      const img = box.querySelector("img");
      if (img) {
        img.onerror = () => {
          box.classList.remove("pvt-preview-art");
          const glyph = document.createElement("span");
          glyph.className = "material-symbols-outlined pvt-preview-icon";
          glyph.textContent = ((card.querySelector(".pvt-preview-icon") || {}).textContent
            || "extension").trim();
          box.replaceChildren(glyph);
        };
      }
    },

    // The three tools whose drawing carries labels the user can change
    // (ridgeline's category, alluvial's two sides, landscape's mode) redraw
    // through here. Guarded on identity because a preview object holds its own
    // _card reference and the pane may already have moved on.
    redraw(card, opts) {
      if (!card || card !== this._card) return;
      this._drawPlate(card, opts);
    },

    // LAUNCH, and it is one line on purpose. The card's own listener is the
    // only launch path in the gallery — TABS.activate(tab, ctx) then
    // module.openFromTools() — so the pane re-enters it rather than
    // re-implementing it. The click router sees the described card, notes that
    // its details are showing (so the pane's pickers apply), and the card's
    // handler reads launchOptions() off the six preview objects exactly once,
    // in the same turn. No undock, no placeAt, no bringToFront, no setPaint.
    open() {
      const card = this._card;
      if (!card || card.disabled || !card.isConnected) return;
      card.click();
    },
  },

  // ---- the shared expandable-band component --------------------------------
  //
  // ONE component for Σ METHOD and touch_app INTERACTIONS, and for every card.
  // Built like the preview pickers: a toggle has to be a real <button>, and a
  // launcher card IS a <button>, so the bands live in the detail pane rather
  // than inside the card.
  //
  // BOTH BANDS SIT IN ONE OVERLAY, stacked in normal flow. That is what makes
  // three requirements structural rather than maintained:
  //   * identical outer width — one element carries the width, both bands are
  //     block children of it, so they cannot be measured differently;
  //   * the accordion — one `_open` value naming at most one band, so two
  //     detail panels can never be open at once and fill the card;
  //   * the stacking — METHOD above INTERACTIONS is flow order, not a second
  //     measurement that would have to follow the first band's height.
  //
  // The overlay is an ordinary block in .tools-detail-bands and takes that
  // box's width by being laid out in it. The pane scrolls, so an open detail
  // simply grows; nothing is clipped and no type is shrunk to fit.
  bands: {
    OVERLAY_CLASS: "tools-bands-overlay",
    _el: null,
    _card: null,
    _open: null,           // null | "method" | "interactions" — the accordion

    // The two bands, declared once. Everything that differs between them is
    // here; nothing below this list branches on which band it is rendering.
    SPECS: [
      {
        key: "method",
        mark: "Σ",                     // a glyph, not an icon font
        title: "METHOD",
        label: "Method",
        table: "METHOD",
        fallback: "COMMUNITY_METHOD",
        detailKey: "sections",
      },
      {
        key: "interactions",
        icon: "touch_app",             // the Material symbol for pointer input
        title: "INTERACTIONS",
        label: "Interactions",
        table: "INTERACTIONS",
        fallback: "COMMUNITY_INTERACTIONS",
        detailKey: "groups",
      },
    ],

    _key(card, table) {
      if (!card || !card.classList) return null;
      const t = TOOLS_GALLERY[table] || {};
      return [...card.classList]
        .map(c => c.replace(/^tool-launcher-/, ""))
        .find(c => c !== "card" && t[c]) || null;
    },

    // The entry for this card and this band, or the honest community fallback.
    // A summary may be a function so a tool with live parameters reports what
    // is set now; it is read from the tool's own state, never from a copy.
    entry(card, spec) {
      const key = this._key(card, spec.table);
      const e = key ? TOOLS_GALLERY[spec.table][key] : null;
      if (!e) return { summary: TOOLS_GALLERY[spec.fallback], detail: [] };
      let summary = e.summary;
      if (typeof summary === "function") {
        try { summary = summary(); } catch (err) { summary = ""; }
      }
      let detail = e[spec.detailKey] || [];
      // The panel interactions are the same window everywhere, so they are
      // stated once and appended here instead of being repeated per tool —
      // to the tools that open such a window.
      if (spec.key === "interactions" && detail.length && !TOOLS_GALLERY.NO_PANEL_NOTE.has(key)) {
        detail = detail.concat([TOOLS_GALLERY.PANEL_NOTE]);
      }
      return { summary: summary || "", detail };
    },

    attach(card) {
      if (!card) { this.detach(); return; }
      const panel = TOOLS_GALLERY._panel;
      if (!panel) { this.detach(); return; }
      // The bands sit UNDER the pane's schematic, in normal flow, in their own
      // slot of the pane. That slot is built by detail.render(), so this bails
      // silently when the pane has not been attached yet — which is exactly
      // why _select calls detail.attach() before it calls this.
      const host = panel.querySelector(".tools-detail-bands");
      if (!host) { this.detach(); return; }
      // Nothing to show at all — neither band has a summary for this card.
      const any = this.SPECS.some(s => this.entry(card, s).summary);
      if (!any) { this.detach(); return; }
      this._card = card;
      this._open = null;
      if (!this._el) {
        this._el = document.createElement("div");
        this._el.className = this.OVERLAY_CLASS;
        // Owns its own keys, so ArrowLeft/Right inside a detail never steps
        // the gallery to the next card. The click router has an explicit pass
        // for this class, so a toggle still receives its own clicks.
        this._el.setAttribute("data-tools-inert", "");
      }
      // Re-parented per attach, for the same reason the six preview overlays
      // are: the pane rebuilds its whole subtree on every selection, so an
      // overlay that survived a card-to-card swap is in a detached host.
      if (this._el.parentNode !== host) host.appendChild(this._el);
      this.render();
    },

    detach() {
      if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
      this._el = null;
      this._card = null;
      this._open = null;
    },

    _esc(t) {
      return String(t == null ? "" : t)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    },

    // One markup routine for both bands. METHOD's detail is a flat list of
    // [LABEL, text]; INTERACTIONS' is [GROUP, [[action, effect], …]] — the
    // only difference, and it is decided by the shape of the data, not by a
    // branch on which band this is.
    _detailHtml(spec, detail) {
      const esc = (t) => this._esc(t);
      if (spec.key === "method") {
        return detail.map(([label, text]) =>
          `<div class="tools-band-sec">` +
            `<span class="tools-band-sec-label">${esc(label)}</span>` +
            `<span class="tools-band-sec-text">${esc(text)}</span>` +
          `</div>`).join("");
      }
      return detail.map(([group, rows]) =>
        `<div class="tools-band-sec">` +
          `<span class="tools-band-sec-label">${esc(group)}</span>` +
          (rows || []).map(([action, effect]) => action
            // Action and effect, so the two read as a pair rather than as
            // prose. The shortcut is TEXT, never only a glyph.
            ? `<span class="tools-band-row">` +
                `<span class="tools-band-act">${esc(action)}</span>` +
                `<span class="tools-band-eff">${esc(effect)}</span>` +
              `</span>`
            // A row with no action is a plain note about the whole group.
            : `<span class="tools-band-note">${esc(effect)}</span>`).join("") +
        `</div>`).join("");
    },

    render() {
      const el = this._el, card = this._card;
      if (!el || !card) return;
      const esc = (t) => this._esc(t);
      el.innerHTML = this.SPECS.map(spec => {
        const info = this.entry(card, spec);
        if (!info.summary) return "";
        const open = this._open === spec.key;
        const has = info.detail.length > 0;
        const id = `tools-band-detail-${spec.key}`;
        return `<section class="tools-band tools-band-${spec.key}${open ? " is-open" : ""}">
          <button type="button" class="tools-band-head" data-band="${spec.key}"
                  aria-expanded="${open ? "true" : "false"}"
                  ${has ? `aria-controls="${id}"` : "disabled"}
                  aria-label="${esc(spec.label)}${has ? `. Show the full ${spec.label.toLowerCase()}.` : ""}">
            ${spec.icon
              ? `<span class="tools-band-icon material-symbols-outlined" aria-hidden="true">${spec.icon}</span>`
              : `<span class="tools-band-mark" aria-hidden="true">${spec.mark}</span>`}
            <span class="tools-band-title">${esc(spec.title)}</span>
            ${has ? `<span class="tools-band-caret material-symbols-outlined" aria-hidden="true">expand_more</span>` : ""}
          </button>
          <p class="tools-band-summary">${esc(info.summary)}</p>
          ${has ? `<div class="tools-band-detail" id="${id}" role="region" tabindex="0"
                        aria-label="${esc(spec.label)}"${open ? "" : " hidden"}>${
                          this._detailHtml(spec, info.detail)}</div>` : ""}
        </section>`;
      }).join("");
      el.querySelectorAll(".tools-band-head").forEach(head => {
        head.addEventListener("click", (e) => {
          // Stopped here, so a toggle is only a toggle — nothing about the
          // preview's own state is read or written either way.
          e.stopPropagation();
          e.preventDefault();
          this.toggle(head.dataset.band);
        });
      });
    },

    // THE ACCORDION. One value, so opening either band closes the other by
    // construction; there is no second flag that could disagree.
    toggle(key) {
      if (!key) return;
      this._open = this._open === key ? null : key;
      this.render();
      const head = this._el && this._el.querySelector(`.tools-band-head[data-band="${key}"]`);
      if (head && !head.disabled) head.focus();
    },

    isOpen() { return this._open != null; },

    close() {
      if (this._open == null) return false;
      this._open = null;
      this.render();
      return true;
    },
  },

  _ensureEmptyNote(panel) {
    if (panel.querySelector(".tools-workspace-empty")) return;
    const list = panel.querySelector(".tools-launcher-list");
    if (!list || !list.parentNode) return;
    const note = document.createElement("p");
    note.className = "muted tools-workspace-empty";
    note.setAttribute("role", "status");
    note.hidden = true;
    list.parentNode.insertBefore(note, list.nextSibling);
  },
};

// ===========================================================================
// The Split Distribution Plot's augmented preview, in the detail pane.
//
// SCOPE: this one card. It is deliberately not a framework — it is a small
// object with three seams a second tool could later copy without any of this
// having to be generalised first: CARD_CLASS says which card it belongs to,
// attach/detach are called when the card's details open and close, and
// launchOptions() is what the card's existing launcher asks for. Nothing else
// in the gallery knows what an augmented preview is.
//
// IT OWNS EXACTLY ONE VALUE: _pending, a categorical field key. No group
// state, no result, no data array, no second copy of the tool's model. Every
// list, label, colour and default below is derived on demand from the tool's
// own canonical sources:
//   * the options and their visible labels ...... getCategoricalDescriptors(),
//     which is the same call that fills the real panel's Category select, in
//     the same order and with the same fieldLabel strings;
//   * which of them can actually be compared ..... DIFFEXP.defaultComparison(
//     ctx, field), i.e. the tool's own MIN_GROUP_CELLS rule, asked per field;
//   * the two legend rows ....................... NOT from the data at all:
//     "<Category> I" / "<Category> II", schematic on purpose. A preview that
//     printed two real level names would be asserting which pair the tool is
//     going to compare, which is defaultComparison()'s decision at launch and
//     not the gallery's to announce;
//   * the default category ....................... the tool's live state when
//     it already has a valid one, otherwise defaultComparison(ctx) — the exact
//     path openFromTools() takes;
//   * the two colours ............................ paletteForN(2), the array
//     the preview's own two violin halves are filled from (toolpreviews.js
//     "split-violin-plot"), so legend and picture cannot disagree.
//
// THE OVERLAY LIVES IN THE DETAIL PANE, NOT IN THE CARD. A launcher card is a
// <button>, and a <button> may not contain the real <button> + listbox this
// legend has to be. So the overlay sits over the pane's large plate, as a
// child of .tools-detail-plate-wrap, and is pointer-events:none except on its
// own controls.
//
// The preview SVG is never touched: nothing here writes into
// .tool-launcher-preview or into toolpreviews.js's drawings.
// ===========================================================================
TOOLS_GALLERY.splitPreview = {
  CARD_CLASS: "tool-launcher-split-violin-plot",
  OVERLAY_CLASS: "tools-split-overlay",

  // The preview's viewBox is 86x64 and its two violins are centred on x=26 and
  // x=62 with the baseline at y=51 (toolpreviews.js "split-violin-plot"). The
  // overlay is laid exactly over the plate, so those user units become
  // percentages and the gene labels land under the right violin at any size.
  GENE_MARKS: [{ label: "Gene 1", x: 26 / 86 }, { label: "Gene 2", x: 62 / 86 }],
  BASELINE: 51 / 64,

  _pending: null,        // a categorical field key, or null for "the default"
  _el: null,             // the overlay, while a matching card's details show
  _card: null,
  _open: false,          // is the listbox showing

  // ---- canonical lookups --------------------------------------------------

  _ctx() {
    try { return (typeof VIEWER !== "undefined") ? VIEWER._ctx() : null; }
    catch (e) { return null; }
  },

  // Every categorical column the real panel's select offers, in its order and
  // with its labels, minus the ones the tool could not actually compare — that
  // exclusion is the tool's own answer, asked once per field, never a rule of
  // ours. `pick` is kept only as that answer; the legend does NOT read the two
  // group names out of it (see render).
  options() {
    const ctx = this._ctx();
    if (!ctx || typeof DIFFEXP === "undefined") return [];
    if (typeof getCategoricalDescriptors !== "function") return [];
    const cats = getCategoricalDescriptors(ctx.meta, ctx.fields) || [];
    const out = [];
    for (const cat of cats) {
      const pick = DIFFEXP.defaultComparison(ctx, cat.field);
      if (pick) out.push({ field: cat.field, family: cat.family, label: cat.fieldLabel, pick });
    }
    return out;
  },

  // The word the two schematic legend rows are built from. "Cell Type" and
  // "Niche" are the singulars the app itself uses for those two families —
  // the same words VIOLIN_GROUPING_PROVIDERS carries as `singular` — so the
  // two categories that have a name in this codebase get it.
  //
  // Anything else keeps its own visible label verbatim: "Donors I", not
  // "Donor I". Singularising an arbitrary column label needs a dictionary
  // ("Batches" -> "Batch" but "Niches" -> "Niche"), and a rule that is right
  // most of the time would silently invent a word like "Classe" the rest of
  // it. The label is already the honest name of the category.
  _captionBase(opt) {
    return TOOLS_GALLERY.categoryCaption(opt && opt.family, opt && opt.label);
  },

  // The category the preview shows. The pending choice while it is still valid,
  // otherwise exactly what openFromTools() would land on: the tool's live
  // selection when it has a usable one, else its default. No gallery default.
  field() {
    const opts = this.options();
    if (!opts.length) return null;
    if (this._pending && opts.some(o => o.field === this._pending)) return this._pending;
    if (typeof DIFFEXP !== "undefined") {
      const live = DIFFEXP._state && DIFFEXP._state.field;
      if (live && opts.some(o => o.field === live)) return live;
      const def = DIFFEXP.defaultComparison(this._ctx());
      if (def && opts.some(o => o.field === def.field)) return def.field;
    }
    return opts[0].field;
  },

  // What the card's launcher hands to the tool when its details were showing.
  // Null otherwise, and when there is nothing to say: the tool then opens
  // with its own defaults.
  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const f = this.field();
    return f ? { field: f } : null;
  },

  // The two halves of the preview's violins, from the array they are filled
  // from. index 0 is the LEFT half (group A), index 1 the right (group B).
  _colors() {
    const p = (typeof paletteForN === "function") ? paletteForN(2) : null;
    return (p && p.length >= 2) ? p : ["#e6194b", "#3cb44b"];
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host || !this.options().length) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      // Marks the whole overlay as a region that owns its own keys, which is
      // what keeps ArrowLeft/Right off the gallery's card-to-card navigation
      // while the listbox has focus. The click router has an explicit pass for
      // this class, so the buttons inside still receive their own clicks.
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.render();
  },

  detach() {
    this.closeMenu();
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  // A dataset switch invalidates the pending category outright — the next
  // field() call re-derives everything from the new dataset's descriptors.
  reset() {
    this._pending = null;
    this.detach();
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const opts = this.options();
    const field = this.field();
    const active = opts.find(o => o.field === field) || opts[0];
    if (!active) { this.detach(); return; }
    const [colorA, colorB] = this._colors();
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    // SCHEMATIC, NEVER REAL GROUP NAMES. The two rows illustrate which
    // CATEGORY the comparison runs in; they are not a claim about which two
    // levels of it the tool will pick, and they are never handed over —
    // launchOptions() carries the field key and nothing else, so the real
    // groups stay DIFFEXP.defaultComparison()'s decision.
    const base = this._captionBase(active);
    const a = `${base} I`, b = `${base} II`;
    const single = opts.length < 2;
    el.innerHTML = `
      <div class="tools-split-legend-wrap">
      <button type="button" class="tools-split-legend"
              aria-haspopup="listbox" aria-expanded="false"
              ${single ? "disabled" : ""}
              aria-label="Comparison category: ${esc(active.label)}. Choose another category.">
        <span class="tools-split-legend-rows">
          <span class="tools-split-legend-row">
            <span class="tools-split-swatch" style="background:${esc(colorA)}" aria-hidden="true"></span>
            <span class="tools-split-legend-name">${esc(a)}</span>
          </span>
          <span class="tools-split-legend-row">
            <span class="tools-split-swatch" style="background:${esc(colorB)}" aria-hidden="true"></span>
            <span class="tools-split-legend-name">${esc(b)}</span>
          </span>
        </span>
        ${single ? "" : `<span class="tools-split-caret material-symbols-outlined" aria-hidden="true">expand_more</span>`}
      </button>
      <ul class="tools-split-menu" role="listbox" tabindex="-1"
          aria-label="Comparison category" hidden>
        ${opts.map(o => `<li role="option" tabindex="-1" data-field="${esc(o.field)}"
              aria-selected="${o.field === active.field ? "true" : "false"}"
              class="tools-split-option${o.field === active.field ? " is-selected" : ""}"
            >${esc(o.label)}</li>`).join("")}
      </ul>
      </div>
      ${this.GENE_MARKS.map(g => `<span class="tools-split-gene" aria-hidden="true"
            style="left:${(g.x * 100).toFixed(2)}%; top:${(this.BASELINE * 100).toFixed(2)}%"
          >${esc(g.label)}</span>`).join("")}`;
    this._wire();
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-split-legend");
    const menu = el.querySelector(".tools-split-menu");
    if (!btn || !menu) return;

    btn.addEventListener("click", (e) => {
      // Stopped here, so opening the legend is all the click does.
      e.stopPropagation();
      e.preventDefault();
      this._open ? this.closeMenu() : this.openMenu();
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        this.openMenu();
      }
    });

    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const li = e.target && e.target.closest && e.target.closest(".tools-split-option");
      if (li) this.choose(li.dataset.field);
    });
    menu.addEventListener("keydown", (e) => {
      const items = Array.from(menu.querySelectorAll(".tools-split-option"));
      const i = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        const next = e.key === "ArrowDown"
          ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
        if (items[next]) items[next].focus();
      } else if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault(); e.stopPropagation();
        if (items[i]) this.choose(items[i].dataset.field);
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault(); e.stopPropagation();
        const t = e.key === "Home" ? items[0] : items[items.length - 1];
        if (t) t.focus();
      }
    });
  },

  // ---- interaction --------------------------------------------------------

  isMenuOpen() { return !!this._open; },

  openMenu() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-split-legend");
    const menu = el.querySelector(".tools-split-menu");
    if (!btn || !menu || btn.disabled) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    this._open = true;
    const sel = menu.querySelector(".tools-split-option.is-selected") ||
                menu.querySelector(".tools-split-option");
    if (sel) sel.focus();
  },

  closeMenu(opts) {
    const el = this._el;
    this._open = false;
    if (!el) return;
    const btn = el.querySelector(".tools-split-legend");
    const menu = el.querySelector(".tools-split-menu");
    if (menu) menu.hidden = true;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (opts && opts.focus && !btn.disabled) btn.focus();
    }
  },

  // LOCAL ONLY. This writes one field key and re-renders the legend. It does
  // not activate a tab, open a panel, start an analysis, make a request, touch
  // DIFFEXP's state or repaint the viewer — the choice reaches the tool only
  // when the card is clicked a second time and launchOptions() is read.
  choose(field) {
    if (!field) return;
    if (!this.options().some(o => o.field === field)) return;
    this._pending = field;
    this.closeMenu();
    this.render();
    const btn = this._el && this._el.querySelector(".tools-split-legend");
    if (btn && !btn.disabled) btn.focus();
  },
};

// ===========================================================================
// The Violin Plot's augmented expanded preview.
//
// A deliberate sibling of splitPreview rather than a generalisation of it: the
// two answer to different tools, read different canonical sources and show
// different things, and the shared part is a dozen lines of geometry. Folding
// them into one abstraction would cost more than it saves.
//
// IT OWNS EXACTLY ONE VALUE: _pending, a grouping descriptor key. Everything
// else is derived on demand from the violin module's own canonical sources:
//   * the options ......... VIOLIN.listGroupings(ctx), i.e. every descriptor
//     VIOLIN_GROUPING_PROVIDERS produces for this dataset, in provider order.
//     A provider added there appears here with no change to this file;
//   * the default ......... VIOLIN.defaultGrouping(ctx) — cell types, else the
//     preferred niche resolution, else the first descriptor — or the live
//     grouping when the popup already holds a valid one for this dataset;
//   * the family names .... each descriptor's own `label`, and its `fieldLabel`
//     for the concrete niche resolution, exactly as the popup's own resolution
//     select prints them;
//   * the three captions .. each descriptor's own `singular`, so a family that
//     is not cell types or niches names itself correctly with no rule here.
//
// The three Roman captions ILLUSTRATE the family. They are not the dataset's
// first three levels and must never be mistaken for a selection of them — the
// real popup's own checklist is where groups get chosen.
// ===========================================================================
TOOLS_GALLERY.violinPreview = {
  CARD_CLASS: "tool-launcher-violin",
  OVERLAY_CLASS: "tools-violin-overlay",
  ROMAN: ["I", "II", "III"],

  _pending: null,
  _el: null,
  _card: null,
  _open: false,

  _ctx() {
    try { return (typeof VIEWER !== "undefined") ? VIEWER._ctx() : null; }
    catch (e) { return null; }
  },

  // Every grouping the real popup offers for this dataset, with the label it
  // prints for it. A family with more than one concrete descriptor names the
  // resolution too, which is the only case where the family label alone would
  // not say which grouping is active — the same condition the popup uses to
  // show or hide its resolution select.
  options() {
    const ctx = this._ctx();
    if (!ctx || typeof VIOLIN === "undefined") return [];
    const list = VIOLIN.listGroupings(ctx) || [];
    const perFamily = new Map();
    list.forEach(d => perFamily.set(d.family, (perFamily.get(d.family) || 0) + 1));
    return list.map(d => ({
      key: d.key,
      descriptor: d,
      label: (perFamily.get(d.family) > 1 && d.fieldLabel && d.fieldLabel !== d.label)
        ? `${d.label} · ${d.fieldLabel}` : d.label,
      ambiguous: perFamily.get(d.family) > 1,
    }));
  },

  // The pending choice while it is still valid, else the popup's live grouping
  // when it has one for this dataset, else the module's own default. No
  // gallery default exists.
  active() {
    const opts = this.options();
    if (!opts.length) return null;
    const byKey = (k) => opts.find(o => o.key === k) || null;
    if (this._pending) { const p = byKey(this._pending); if (p) return p; }
    if (typeof VIOLIN !== "undefined") {
      const live = VIOLIN.groupingState && VIOLIN.groupingState.activeGroupingKey;
      const l = live ? byKey(live) : null;
      if (l) return l;
      const def = VIOLIN.defaultGrouping(this._ctx());
      const d = def ? byKey(def.key) : null;
      if (d) return d;
    }
    return opts[0];
  },

  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const a = this.active();
    return a ? { groupingKey: a.key } : null;
  },

  // "cell type" -> "Cell Type", straight off the descriptor, so the captions
  // follow whatever a provider calls its unit.
  _captionBase(desc) {
    const s = String((desc && desc.singular) || "group").trim();
    return s.replace(/\S+/g, w => w.charAt(0).toUpperCase() + w.slice(1));
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host || !this.options().length) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      // Owns its own arrow keys while the menu has focus; the click router has
      // an explicit pass for this class so the button still gets its clicks.
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.render();
  },

  detach() {
    this.closeMenu();
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  reset() {
    this._pending = null;
    this.detach();
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const opts = this.options();
    const active = this.active();
    if (!active) { this.detach(); return; }
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const base = this._captionBase(active.descriptor);
    // THE ONE CONDITION. Exactly one grouping means this dataset has nothing
    // to switch to, so there is no control at all: no border, no caret, no
    // hit area — see the .is-static branch below and rule 6c in the stylesheet.
    // The count is opts.length, i.e. VIOLIN.listGroupings(ctx), so it is the
    // real plot's own answer for this dataset and never a second list.
    const single = opts.length < 2;
    // The concrete resolution is spelled out only when the family alone would
    // not identify it; the accessible name always carries the full label.
    const note = active.ambiguous && active.descriptor.fieldLabel
      ? `<span class="tools-violin-res">${esc(active.descriptor.fieldLabel)}</span>` : "";
    // The captions. Absolutely placed by _alignCaptions() onto the violin
    // centres, so the row is a positioning context and carries no line box of
    // its own — the zero-width strut is what gives it exactly one line's
    // height, in the captions' own type, without a hard-coded number.
    const names =
      `<span class="tools-violin-names">` +
        `<span class="tools-violin-strut" aria-hidden="true">​</span>` +
        this.ROMAN.map(n => `<span class="tools-violin-name">${esc(base)} ${n}</span>`).join("") +
      `</span>`;
    el.innerHTML = `
      <div class="tools-violin-wrap${single ? " is-static" : ""}">
      ${single
        // Case A: plain captions. A <span>, not a disabled <button> — a
        // disabled control is still a control, and the point of this state is
        // that there is nothing to operate. The band stays transparent to the
        // pointer.
        ? `<span class="tools-violin-static">${names}${note}</span>`
        // Case B: ONE box around all three captions, and the whole box is the
        // grouping button.
        : `<button type="button" class="tools-violin-groups"
              aria-haspopup="listbox" aria-expanded="false"
              aria-label="Grouping: ${esc(active.label)}. Choose another grouping.">
             ${names}
             ${note}
             <span class="tools-violin-caret material-symbols-outlined" aria-hidden="true">expand_more</span>
           </button>`}
      ${single ? "" : `<ul class="tools-violin-menu" role="listbox" tabindex="-1"
          aria-label="Grouping" hidden>
        ${opts.map(o => `<li role="option" tabindex="-1" data-key="${esc(o.key)}"
              aria-selected="${o.key === active.key ? "true" : "false"}"
              class="tools-violin-option${o.key === active.key ? " is-selected" : ""}"
            ><span class="tools-violin-option-label">${esc(o.label)}</span
            ><span class="tools-violin-check material-symbols-outlined" aria-hidden="true">check</span></li>`).join("")}
      </ul>`}
      </div>`;
    this._wire();
    this._alignCaptions();
  },

  // Each caption directly under ITS OWN violin. The centres come from
  // TOOL_PREVIEWS.EXP_VIOLIN_CX — the same array expanded.violin() draws
  // from — as a fraction of the viewBox width, and the plate carries that
  // viewBox's aspect ratio exactly, so the fraction is the on-screen position.
  // Measured rather than expressed in percent because the caption row sits
  // inside the box and is therefore inset from the plate by the overlay's
  // padding, the box's margin, its border and its padding; measuring asks the
  // browser what those add up to instead of restating four tokens here and
  // going stale when one of them moves. Re-run from _relayout() by the tab's
  // ResizeObserver, so it also survives a resize.
  _alignCaptions() {
    const el = this._el, card = this._card;
    if (!el || !card || !card.isConnected) return;
    const plate = TOOLS_GALLERY._plateOf(card);
    const row = el.querySelector(".tools-violin-names");
    if (!plate || !row) return;
    const names = row.querySelectorAll(".tools-violin-name");
    if (!names.length) return;
    const TP = (typeof TOOL_PREVIEWS !== "undefined") ? TOOL_PREVIEWS : null;
    const cx = (TP && TP.EXP_VIOLIN_CX) || [62, 104, 146];
    const vbW = (TP && TP.EXP_W) || 172;
    const p = plate.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    if (!p.width || !r.width) return;
    // Neighbouring violins are the same distance apart, so half that distance
    // is the widest a caption can be without reaching into its neighbour.
    const pitch = cx.length > 1 ? Math.abs(cx[1] - cx[0]) / vbW * p.width : p.width;
    names.forEach((n, i) => {
      if (cx[i] == null) return;
      n.style.left = `${p.left + (cx[i] / vbW) * p.width - r.left}px`;
      n.style.maxWidth = `${Math.max(0, pitch - 6)}px`;
    });
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-violin-groups");
    const menu = el.querySelector(".tools-violin-menu");
    if (!btn || !menu) return;

    btn.addEventListener("click", (e) => {
      // Stopped here, so opening the grouping box is all the click does.
      e.stopPropagation();
      e.preventDefault();
      this._open ? this.closeMenu() : this.openMenu();
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        this.openMenu();
      }
    });

    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const li = e.target && e.target.closest && e.target.closest(".tools-violin-option");
      if (li) this.choose(li.dataset.key);
    });
    menu.addEventListener("keydown", (e) => {
      const items = Array.from(menu.querySelectorAll(".tools-violin-option"));
      const i = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        const next = e.key === "ArrowDown"
          ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
        if (items[next]) items[next].focus();
      } else if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault(); e.stopPropagation();
        if (items[i]) this.choose(items[i].dataset.key);
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault(); e.stopPropagation();
        const t = e.key === "Home" ? items[0] : items[items.length - 1];
        if (t) t.focus();
      }
    });
  },

  // ---- interaction --------------------------------------------------------

  isMenuOpen() { return !!this._open; },

  openMenu() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-violin-groups");
    const menu = el.querySelector(".tools-violin-menu");
    if (!btn || !menu || btn.disabled) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    this._open = true;
    const sel = menu.querySelector(".tools-violin-option.is-selected")
             || menu.querySelector(".tools-violin-option");
    if (sel) sel.focus();
  },

  closeMenu(opts) {
    const el = this._el;
    this._open = false;
    if (!el) return;
    const btn = el.querySelector(".tools-violin-groups");
    const menu = el.querySelector(".tools-violin-menu");
    if (menu) menu.hidden = true;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (opts && opts.focus && !btn.disabled) btn.focus();
    }
  },

  // LOCAL ONLY. One key and a re-render. No popup is opened, no gene loaded,
  // no expression computed, no request made, no viewer paint touched, and
  // VIOLIN.groupingState is not written — the choice reaches the plot only
  // when the card is clicked a second time and launchOptions() is read.
  choose(key) {
    if (!key) return;
    if (!this.options().some(o => o.key === key)) return;
    this._pending = key;
    this.closeMenu();
    this.render();
    const btn = this._el && this._el.querySelector(".tools-violin-groups");
    if (btn && !btn.disabled) btn.focus();
  },
};

// ===========================================================================
// The Ridgeline Plot's augmented expanded preview.
//
// Two controls, because the real plot has two axes to choose: which continuous
// value is distributed, and which categorical column the rows are. Both read
// the plot's own sources and neither invents a list:
//   * continuous ..... paintableContinuous(meta) — literally the array
//     RIDGELINE.mount() assigns to _conts — labelled with the same
//     humanizeObsLabel(source_obs || name) its own select prints;
//   * categorical .... getCategoricalDescriptors(meta, fields) — _groupings —
//     labelled with the same fieldLabel its own select prints;
//   * both defaults .. the FIRST entry of each list, which is what a <select>
//     with no selected option lands on, i.e. exactly what the panel opens with.
//
// IT OWNS TWO VALUES: a continuous column name and a grouping key. No level,
// no group, no data. The row captions in the picture are "<Category> I..IV"
// and are drawn by TOOL_PREVIEWS.expanded["ridgeline-plot"]; they are never
// handed over, because launchOptions() carries the two field ids and nothing
// else.
// ===========================================================================
TOOLS_GALLERY.ridgelinePreview = {
  CARD_CLASS: "tool-launcher-ridgeline-plot",
  OVERLAY_CLASS: "tools-ridge-overlay",

  _pendingCont: null,      // continuous column name
  _pendingGroup: null,     // grouping descriptor key
  _el: null,
  _card: null,
  _open: null,             // "cont" | "group" | null — at most one at a time

  _ctx() {
    try { return (typeof VIEWER !== "undefined") ? VIEWER._ctx() : null; }
    catch (e) { return null; }
  },

  contOptions() {
    const ctx = this._ctx();
    if (!ctx || typeof paintableContinuous !== "function") return [];
    return (paintableContinuous(ctx.meta) || []).map(c => ({
      id: c.name,
      label: (typeof humanizeObsLabel === "function")
        ? humanizeObsLabel(c.source_obs || c.name) : (c.source_obs || c.name),
    }));
  },

  groupOptions() {
    const ctx = this._ctx();
    if (!ctx || typeof getCategoricalDescriptors !== "function") return [];
    return (getCategoricalDescriptors(ctx.meta, ctx.fields) || []).map(d => ({
      id: d.key, label: d.fieldLabel, family: d.family,
    }));
  },

  // Pending while it still exists in this dataset, otherwise the panel's own
  // default — the first entry, which is where its select sits. A pending value
  // carried over from an incompatible dataset simply fails the lookup and the
  // default takes over.
  _pick(list, pending) {
    if (!list.length) return null;
    return list.find(o => o.id === pending) || list[0];
  },
  activeCont() { return this._pick(this.contOptions(), this._pendingCont); },
  activeGroup() { return this._pick(this.groupOptions(), this._pendingGroup); },

  // The two FIELD ids and nothing else, when the card's details were showing.
  // Null otherwise, and when there is nothing to say.
  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const c = this.activeCont(), g = this.activeGroup();
    if (!c && !g) return null;
    const out = {};
    if (c) out.contName = c.id;
    if (g) out.groupingKey = g.id;
    return out;
  },

  // The schematic word the four rows are numbered with.
  captionBase() {
    const g = this.activeGroup();
    return TOOLS_GALLERY.categoryCaption(g && g.family, g && g.label);
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host) { this.detach(); return; }
    if (!this.contOptions().length && !this.groupOptions().length) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.redrawPlate();
    this.render();
  },

  // The row captions live in the drawing, so they are redrawn when the
  // category changes — through the pane, which is the one thing that knows
  // WHICH box the expanded drawing is currently in.
  redrawPlate() {
    if (!this._card) return;
    TOOLS_GALLERY.detail.redraw(this._card, { base: this.captionBase() });
  },

  detach() {
    this.closeMenus();
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  // A dataset switch drops both pending values outright; the next lookup
  // re-derives everything from the new dataset's own lists.
  reset() {
    this._pendingCont = null;
    this._pendingGroup = null;
    this.detach();
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const conts = this.contOptions(), groups = this.groupOptions();
    const c = this.activeCont(), g = this.activeGroup();
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const control = (kind, list, active, aria) => {
      if (!active) return "";
      const one = list.length < 2;
      return `
        <div class="tools-ridge-wrap tools-ridge-wrap--${kind}">
          <button type="button" class="tools-ridge-pick" data-kind="${kind}"
                  aria-haspopup="listbox" aria-expanded="false" ${one ? "disabled" : ""}
                  aria-label="${esc(aria)}: ${esc(active.label)}. Choose another.">
            <span class="tools-ridge-pick-label">${esc(active.label)}</span>
            ${one ? "" : `<span class="tools-ridge-caret material-symbols-outlined" aria-hidden="true">expand_more</span>`}
          </button>
          <ul class="tools-ridge-menu" role="listbox" tabindex="-1" data-kind="${kind}"
              aria-label="${esc(aria)}" hidden>
            ${list.map(o => `<li role="option" tabindex="-1" data-id="${esc(o.id)}"
                  aria-selected="${o.id === active.id ? "true" : "false"}"
                  class="tools-ridge-option${o.id === active.id ? " is-selected" : ""}"
                >${esc(o.label)}</li>`).join("")}
          </ul>
        </div>`;
    };
    el.innerHTML = `
      <div class="tools-ridge-head">
        <div class="tools-ridge-title">
          <span class="tools-ridge-of">Distribution of</span>
          ${control("cont", conts, c, "Continuous value")}
        </div>
        ${control("group", groups, g, "Group rows by")}
      </div>`;
    this._wire();
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    el.querySelectorAll(".tools-ridge-pick").forEach(btn => {
      btn.addEventListener("click", (e) => {
        // Stopped here, so opening a picker is all the click does.
        e.stopPropagation();
        e.preventDefault();
        const kind = btn.dataset.kind;
        this._open === kind ? this.closeMenus() : this.openMenu(kind);
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault(); e.stopPropagation();
          this.openMenu(btn.dataset.kind);
        }
      });
    });
    el.querySelectorAll(".tools-ridge-menu").forEach(menu => {
      menu.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const li = e.target && e.target.closest && e.target.closest(".tools-ridge-option");
        if (li) this.choose(menu.dataset.kind, li.dataset.id);
      });
      menu.addEventListener("keydown", (e) => {
        const items = Array.from(menu.querySelectorAll(".tools-ridge-option"));
        const i = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault(); e.stopPropagation();
          const n = e.key === "ArrowDown"
            ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
          if (items[n]) items[n].focus();
        } else if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
          e.preventDefault(); e.stopPropagation();
          if (items[i]) this.choose(menu.dataset.kind, items[i].dataset.id);
        } else if (e.key === "Home" || e.key === "End") {
          e.preventDefault(); e.stopPropagation();
          const t = e.key === "Home" ? items[0] : items[items.length - 1];
          if (t) t.focus();
        }
      });
    });
  },

  // ---- interaction --------------------------------------------------------

  isMenuOpen() { return !!this._open; },

  // ONE AT A TIME by construction: opening closes whatever was open.
  openMenu(kind) {
    const el = this._el;
    if (!el) return;
    this.closeMenus();
    const btn = el.querySelector(`.tools-ridge-pick[data-kind="${kind}"]`);
    const menu = el.querySelector(`.tools-ridge-menu[data-kind="${kind}"]`);
    if (!btn || !menu || btn.disabled) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    this._open = kind;
    const sel = menu.querySelector(".tools-ridge-option.is-selected")
             || menu.querySelector(".tools-ridge-option");
    if (sel) sel.focus();
  },

  closeMenus(opts) {
    const el = this._el;
    const was = this._open;
    this._open = null;
    if (!el) return;
    el.querySelectorAll(".tools-ridge-menu").forEach(m => { m.hidden = true; });
    el.querySelectorAll(".tools-ridge-pick").forEach(b => b.setAttribute("aria-expanded", "false"));
    if (opts && opts.focus && was) {
      const btn = el.querySelector(`.tools-ridge-pick[data-kind="${was}"]`);
      if (btn && !btn.disabled) btn.focus();
    }
  },

  // LOCAL ONLY. Two strings and a redraw of the schematic. No panel is opened,
  // no value read, no distribution computed, no request made, no viewer paint
  // touched, and RIDGELINE's own selects are not written — the choice reaches
  // the plot only when the card is clicked a second time and launchOptions()
  // is read.
  choose(kind, id) {
    if (!kind || !id) return;
    if (kind === "cont") {
      if (!this.contOptions().some(o => o.id === id)) return;
      this._pendingCont = id;
    } else {
      if (!this.groupOptions().some(o => o.id === id)) return;
      this._pendingGroup = id;
      this.redrawPlate();          // the row captions follow the category
    }
    this.closeMenus();
    this.render();
    const btn = this._el && this._el.querySelector(`.tools-ridge-pick[data-kind="${kind}"]`);
    if (btn && !btn.disabled) btn.focus();
  },
};

// ===========================================================================
// The Alluvial Plot's augmented expanded preview.
//
// Two controls over the same list, because the plot compares one categorical
// field against another. Both read the plot's own source and neither invents
// a list or a rule:
//   * the fields ...... getAlluvialDescriptors(meta, fields) — the same call
//     ALLUVIAL._rebuildDescriptors makes, so the usability gate that rejects
//     degenerate, duplicate and index-only columns applies here unchanged;
//   * the defaults .... ALLUVIAL._defaultKeys(list) — the documented cascade
//     (Cell Types -> preferred Niche -> Cats -> Section -> first two), asked
//     of this dataset's list without the panel needing to be mounted;
//   * the must-differ rule ... ALLUVIAL.resolvePair(), which is the same rule
//     _setLeftField/_setRightField apply: pick a side, the OTHER one advances.
//
// IT OWNS TWO VALUES: two descriptor keys. No level, no cross-table, no data.
// The "Cell Type I..IV" captions in the picture are schematic and are never
// handed over — launchOptions() carries the two field ids and nothing else.
// ===========================================================================
TOOLS_GALLERY.alluvialPreview = {
  CARD_CLASS: "tool-launcher-alluvial",
  OVERLAY_CLASS: "tools-alluvial-overlay",

  _pendingLeft: null,
  _pendingRight: null,
  _lastChanged: "left",    // which side the user touched last; the other yields
  _el: null,
  _card: null,
  _open: null,             // "left" | "right" | null

  _ctx() {
    try { return (typeof VIEWER !== "undefined") ? VIEWER._ctx() : null; }
    catch (e) { return null; }
  },

  descriptors() {
    const ctx = this._ctx();
    if (!ctx || typeof getAlluvialDescriptors !== "function") return [];
    return getAlluvialDescriptors(ctx.meta, ctx.fields) || [];
  },

  options() {
    return this.descriptors().map(d => ({
      id: d.key, label: d.fieldLabel, family: d.family,
    }));
  },

  // The pair the panel would settle on, resolved by the panel's own rule. A
  // pending key that this dataset does not have simply fails the lookup inside
  // resolvePair and that side falls back to the dataset default.
  pair() {
    const list = this.descriptors();
    if (list.length < 2 || typeof ALLUVIAL === "undefined") return { leftKey: null, rightKey: null };
    return ALLUVIAL.resolvePair(this._pendingLeft, this._pendingRight, this._lastChanged, list);
  },

  _optionFor(key) {
    return this.options().find(o => o.id === key) || null;
  },

  // The two FIELD ids and nothing else.
  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const { leftKey, rightKey } = this.pair();
    if (!leftKey && !rightKey) return null;
    const out = {};
    if (leftKey) out.leftKey = leftKey;
    if (rightKey) out.rightKey = rightKey;
    return out;
  },

  captions() {
    const { leftKey, rightKey } = this.pair();
    const l = this._optionFor(leftKey), r = this._optionFor(rightKey);
    return {
      leftBase: TOOLS_GALLERY.categoryCaption(l && l.family, l && l.label),
      rightBase: TOOLS_GALLERY.categoryCaption(r && r.family, r && r.label),
    };
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host || this.options().length < 2) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.redrawPlate();
    this.render();
  },

  // The side captions live in the drawing, so a field change redraws it —
  // through the pane, which owns the box the expanded drawing lives in.
  redrawPlate() {
    if (!this._card) return;
    TOOLS_GALLERY.detail.redraw(this._card, this.captions());
  },

  detach() {
    this.closeMenus();
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  reset() {
    this._pendingLeft = null;
    this._pendingRight = null;
    this._lastChanged = "left";
    this.detach();
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const list = this.options();
    const { leftKey, rightKey } = this.pair();
    const left = this._optionFor(leftKey), right = this._optionFor(rightKey);
    if (!left || !right) { this.detach(); return; }
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    const control = (side, active, aria) => {
      const one = list.length < 2;
      return `
        <div class="tools-alluvial-wrap tools-alluvial-wrap--${side}">
          <button type="button" class="tools-alluvial-pick" data-side="${side}"
                  aria-haspopup="listbox" aria-expanded="false" ${one ? "disabled" : ""}
                  aria-label="${esc(aria)}: ${esc(active.label)}. Choose another field.">
            <span class="tools-alluvial-pick-label">${esc(active.label)}</span>
            ${one ? "" : `<span class="tools-alluvial-caret material-symbols-outlined" aria-hidden="true">expand_more</span>`}
          </button>
          <ul class="tools-alluvial-menu" role="listbox" tabindex="-1" data-side="${side}"
              aria-label="${esc(aria)}" hidden>
            ${list.map(o => `<li role="option" tabindex="-1" data-id="${esc(o.id)}"
                  aria-selected="${o.id === active.id ? "true" : "false"}"
                  class="tools-alluvial-option${o.id === active.id ? " is-selected" : ""}"
                >${esc(o.label)}</li>`).join("")}
          </ul>
        </div>`;
    };
    el.innerHTML = `
      <div class="tools-alluvial-head">
        ${control("left", left, "Left field")}
        ${control("right", right, "Right field")}
      </div>`;
    this._wire();
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    el.querySelectorAll(".tools-alluvial-pick").forEach(btn => {
      btn.addEventListener("click", (e) => {
        // Stopped here, so opening a picker is all the click does.
        e.stopPropagation();
        e.preventDefault();
        const side = btn.dataset.side;
        this._open === side ? this.closeMenus() : this.openMenu(side);
      });
      btn.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault(); e.stopPropagation();
          this.openMenu(btn.dataset.side);
        }
      });
    });
    el.querySelectorAll(".tools-alluvial-menu").forEach(menu => {
      menu.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        const li = e.target && e.target.closest && e.target.closest(".tools-alluvial-option");
        if (li) this.choose(menu.dataset.side, li.dataset.id);
      });
      menu.addEventListener("keydown", (e) => {
        const items = Array.from(menu.querySelectorAll(".tools-alluvial-option"));
        const i = items.indexOf(document.activeElement);
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault(); e.stopPropagation();
          const n = e.key === "ArrowDown"
            ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
          if (items[n]) items[n].focus();
        } else if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
          e.preventDefault(); e.stopPropagation();
          if (items[i]) this.choose(menu.dataset.side, items[i].dataset.id);
        } else if (e.key === "Home" || e.key === "End") {
          e.preventDefault(); e.stopPropagation();
          const t = e.key === "Home" ? items[0] : items[items.length - 1];
          if (t) t.focus();
        }
      });
    });
  },

  // ---- interaction --------------------------------------------------------

  isMenuOpen() { return !!this._open; },

  openMenu(side) {
    const el = this._el;
    if (!el) return;
    this.closeMenus();
    const btn = el.querySelector(`.tools-alluvial-pick[data-side="${side}"]`);
    const menu = el.querySelector(`.tools-alluvial-menu[data-side="${side}"]`);
    if (!btn || !menu || btn.disabled) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    this._open = side;
    const sel = menu.querySelector(".tools-alluvial-option.is-selected")
             || menu.querySelector(".tools-alluvial-option");
    if (sel) sel.focus();
  },

  closeMenus(opts) {
    const el = this._el;
    const was = this._open;
    this._open = null;
    if (!el) return;
    el.querySelectorAll(".tools-alluvial-menu").forEach(m => { m.hidden = true; });
    el.querySelectorAll(".tools-alluvial-pick").forEach(b => b.setAttribute("aria-expanded", "false"));
    if (opts && opts.focus && was) {
      const btn = el.querySelector(`.tools-alluvial-pick[data-side="${was}"]`);
      if (btn && !btn.disabled) btn.focus();
    }
  },

  // LOCAL ONLY. Two keys and a redraw of the schematic. No panel is opened, no
  // cross-table computed, no request made, no viewer paint touched, and
  // ALLUVIAL's own leftKey/rightKey are not written — the choice reaches the
  // plot only when the card is clicked a second time and launchOptions() is
  // read. Picking the field the other side already shows is resolved by
  // ALLUVIAL.resolvePair, i.e. by the panel's own must-differ rule.
  choose(side, id) {
    if (!side || !id) return;
    if (!this.options().some(o => o.id === id)) return;
    if (side === "left") this._pendingLeft = id;
    else this._pendingRight = id;
    this._lastChanged = side;
    const settled = this.pair();
    this._pendingLeft = settled.leftKey;
    this._pendingRight = settled.rightKey;
    this.closeMenus();
    this.redrawPlate();
    this.render();
    const btn = this._el && this._el.querySelector(`.tools-alluvial-pick[data-side="${side}"]`);
    if (btn && !btn.disabled) btn.focus();
  },
};

// ===========================================================================
// The Pathway Gallery's augmented expanded preview.
//
// One control, because the real gallery has exactly one thing to choose
// before it opens: which population it scores. Everything is the tool's own:
//   * the two options ..... the gallery's own buttons (index.html, .pg-pop-btn):
//     "Current visible cells" (value "visible") and "All cells" (value "all") —
//     the same two values _setPopulationMode accepts and nothing else;
//   * the default ......... "visible". PATHWAY_GALLERY.populationMode is
//     declared "visible", and openFromTools() forces it back to "visible" on
//     launch, so that is what the preview opens showing.
//
// IT OWNS ONE VALUE: a population mode string. launchOptions() carries it and
// nothing else; the four schematic maps say nothing about the loaded dataset
// and no score is computed here.
// ===========================================================================
TOOLS_GALLERY.pathwayPreview = {
  CARD_CLASS: "tool-launcher-pathway-gallery",
  OVERLAY_CLASS: "tools-pathway-overlay",
  // Mirrors the gallery's own two buttons, in their order, with their labels.
  MODES: [
    { id: "visible", label: "Current visible cells" },
    { id: "all", label: "All cells" },
  ],
  DEFAULT_MODE: "visible",

  _pending: null,
  _el: null,
  _card: null,
  _open: false,

  options() { return this.MODES.slice(); },

  // The pending choice, else the tool's own default. Deliberately NOT
  // PATHWAY_GALLERY.populationMode as it stands: openFromTools() resets that to
  // "visible" on every launch, so showing a lingering "all" would promise
  // something the launch would not deliver.
  active() {
    const id = this.MODES.some(m => m.id === this._pending) ? this._pending : this.DEFAULT_MODE;
    return this.MODES.find(m => m.id === id) || this.MODES[0];
  },

  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const a = this.active();
    return a ? { populationMode: a.id } : null;
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.render();
  },

  detach() {
    this.closeMenu();
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  // The two modes exist for every dataset, so nothing here is dataset-specific
  // — but a fresh dataset still starts on the tool's default, not on whatever
  // was picked for the previous one.
  reset() {
    this._pending = null;
    this.detach();
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const active = this.active();
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    el.innerHTML = `
      <div class="tools-pathway-head">
        <span class="tools-pathway-of">Population</span>
        <div class="tools-pathway-wrap">
          <button type="button" class="tools-pathway-pick"
                  aria-haspopup="listbox" aria-expanded="false"
                  aria-label="Cell population: ${esc(active.label)}. Choose another.">
            <span class="tools-pathway-pick-label">${esc(active.label)}</span>
            <span class="tools-pathway-caret material-symbols-outlined" aria-hidden="true">expand_more</span>
          </button>
          <ul class="tools-pathway-menu" role="listbox" tabindex="-1"
              aria-label="Cell population" hidden>
            ${this.MODES.map(m => `<li role="option" tabindex="-1" data-id="${esc(m.id)}"
                  aria-selected="${m.id === active.id ? "true" : "false"}"
                  class="tools-pathway-option${m.id === active.id ? " is-selected" : ""}"
                >${esc(m.label)}</li>`).join("")}
          </ul>
        </div>
      </div>`;
    this._wire();
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-pathway-pick");
    const menu = el.querySelector(".tools-pathway-menu");
    if (!btn || !menu) return;
    btn.addEventListener("click", (e) => {
      // Stopped here, so opening the picker is all the click does.
      e.stopPropagation();
      e.preventDefault();
      this._open ? this.closeMenu() : this.openMenu();
    });
    btn.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        this.openMenu();
      }
    });
    menu.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      const li = e.target && e.target.closest && e.target.closest(".tools-pathway-option");
      if (li) this.choose(li.dataset.id);
    });
    menu.addEventListener("keydown", (e) => {
      const items = Array.from(menu.querySelectorAll(".tools-pathway-option"));
      const i = items.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault(); e.stopPropagation();
        const n = e.key === "ArrowDown"
          ? Math.min(items.length - 1, i + 1) : Math.max(0, i - 1);
        if (items[n]) items[n].focus();
      } else if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
        e.preventDefault(); e.stopPropagation();
        if (items[i]) this.choose(items[i].dataset.id);
      } else if (e.key === "Home" || e.key === "End") {
        e.preventDefault(); e.stopPropagation();
        const t = e.key === "Home" ? items[0] : items[items.length - 1];
        if (t) t.focus();
      }
    });
  },

  // ---- interaction --------------------------------------------------------

  isMenuOpen() { return !!this._open; },

  openMenu() {
    const el = this._el;
    if (!el) return;
    const btn = el.querySelector(".tools-pathway-pick");
    const menu = el.querySelector(".tools-pathway-menu");
    if (!btn || !menu || btn.disabled) return;
    menu.hidden = false;
    btn.setAttribute("aria-expanded", "true");
    this._open = true;
    const sel = menu.querySelector(".tools-pathway-option.is-selected")
             || menu.querySelector(".tools-pathway-option");
    if (sel) sel.focus();
  },

  closeMenu(opts) {
    const el = this._el;
    this._open = false;
    if (!el) return;
    const btn = el.querySelector(".tools-pathway-pick");
    const menu = el.querySelector(".tools-pathway-menu");
    if (menu) menu.hidden = true;
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      if (opts && opts.focus && !btn.disabled) btn.focus();
    }
  },

  // LOCAL ONLY. One string and a re-render. The modal is not opened, no
  // population is rebuilt, no score computed, no request made, and
  // PATHWAY_GALLERY.populationMode is not written — the choice reaches the
  // gallery only when the card is clicked a second time and launchOptions() is
  // read. The four schematic maps do not change: they illustrate what the
  // gallery does, not this dataset.
  choose(id) {
    if (!id || !this.MODES.some(m => m.id === id)) return;
    this._pending = id;
    this.closeMenu();
    this.render();
    const btn = this._el && this._el.querySelector(".tools-pathway-pick");
    if (btn && !btn.disabled) btn.focus();
  },
};

// ===========================================================================
// The Expression Landscape's expanded preview switch.
//
// ONE CONTROL, TWO MODES, AND NO SECOND STATE. The real tool keeps its view
// mode in VIEWER.landscape.mode ("cells" | "smooth"), switches it through
// VIEWER.setLandscapeMode(), and resets it to "cells" on a dataset switch
// ("always re-enter on the exact view"). That is the whole lifetime, and this
// unit does not add to it:
//
//   * with nothing pending, active() IS VIEWER.landscape.mode — so the first
//     time the card's details open the switch and the picture show whatever the
//     tool is actually on, and coming back after switching inside the tool
//     shows the tool's mode. There is nothing to keep in sync because there is
//     only one value;
//   * clicking a segment records a PENDING choice here and redraws the
//     picture. It writes nothing to the viewer: no repaint, no landscape
//     render, no request. The tool is only reached by launching the card;
//   * launchOptions() hands that choice over and CLEARS it, so from the moment
//     the tool has it the preview is reading the real state again and the two
//     cannot drift;
//   * reset() drops it on a dataset switch, where the tool's own reset to
//     "cells" then answers for both.
//
// The card is a <button>, so the segments live in a sibling overlay, exactly
// like the other preview controls — same router pass, same data-tools-inert,
// same stopPropagation. The markup is the app's own .pv-seg / .pv-seg-btn
// radiogroup, the one the Landscape tab itself uses; no new button design.
// ===========================================================================
TOOLS_GALLERY.landscapePreview = {
  CARD_CLASS: "tool-launcher-landscape",
  OVERLAY_CLASS: "tools-ls-overlay",
  // The tool's own mode ids, and its own labels. "Smooth" is the tab's
  // "Smooth Landscape" shortened to fit two segments across a preview plate —
  // the id handed over is the tool's, untouched.
  MODES: [
    { id: "cells", label: "Cells" },
    { id: "smooth", label: "Smooth" },
  ],

  _pending: null,
  _el: null,
  _card: null,

  // The live mode of the real tool, or the pending preview choice while one
  // is held. Falls back to the module's own default only when there is no
  // viewer at all.
  active() {
    if (this._pending) return this._pending;
    const L = (typeof VIEWER !== "undefined") ? VIEWER.landscape : null;
    return (L && L.mode === "smooth") ? "smooth" : "cells";
  },

  // Handed to the tool on a launch from the card's details, and cleared:
  // after this the preview reads VIEWER.landscape.mode again, which is what
  // the tool has just been set to.
  launchOptions() {
    if (!TOOLS_GALLERY._launchFromPane) return null;
    const mode = this.active();
    this._pending = null;
    return { mode };
  },

  // ---- lifecycle ----------------------------------------------------------

  attach(card) {
    if (!card || !card.classList.contains(this.CARD_CLASS)) { this.detach(); return; }
    const panel = TOOLS_GALLERY._panel;
    const plate = TOOLS_GALLERY._plateOf(card);
    // The overlays are children of the pane's UNCLIPPED plate wrap, never of
    // the plate: .tools-detail-plate carries overflow: hidden for the picture,
    // and every one of these overlays opens a top:100% listbox 200-220px tall.
    const host = TOOLS_GALLERY.detail.plateWrap();
    if (!panel || !plate || !host) { this.detach(); return; }
    this._card = card;
    if (!this._el) {
      this._el = document.createElement("div");
      this._el.className = this.OVERLAY_CLASS;
      // Owns its own arrow keys — the radiogroup uses Left/Right — so they
      // never step the gallery to the next card.
      this._el.setAttribute("data-tools-inert", "");
    }
    // RE-PARENTED ON EVERY ATTACH, not only on creation. The pane rebuilds its
    // whole subtree per selection, so an overlay that survived a card-to-card
    // swap is sitting in a wrap that has left the document. The parent is
    // compared rather than the append simply repeated, because appendChild of
    // a node that is already a child is a reorder, not a no-op.
    if (this._el.parentNode !== host) host.appendChild(this._el);
    this.render();
    this._redraw();
  },

  detach() {
    if (this._el && this._el.parentNode) this._el.parentNode.removeChild(this._el);
    this._el = null;
    this._card = null;
  },

  reset() {
    this._pending = null;
    this.detach();
  },

  // The picture, through the pane's own draw path — there is no second
  // drawing path and no second expansion logic.
  _redraw() {
    if (!this._card) return;
    TOOLS_GALLERY.detail.redraw(this._card, { mode: this.active() });
  },

  // ---- rendering ----------------------------------------------------------

  render() {
    const el = this._el;
    if (!el) return;
    const cur = this.active();
    const esc = (s) => String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
    el.innerHTML = `
      <div class="tools-ls-wrap">
        <div class="pv-seg tools-ls-seg" role="radiogroup" aria-label="Landscape view">
          ${this.MODES.map(m => {
            const on = m.id === cur;
            return `<button type="button" class="pv-seg-btn${on ? " active" : ""}"
                      data-mode="${esc(m.id)}" role="radio"
                      aria-checked="${on ? "true" : "false"}"
                      tabindex="${on ? "0" : "-1"}">${esc(m.label)}</button>`;
          }).join("")}
        </div>
      </div>`;
    this._wire();
  },

  _wire() {
    const el = this._el;
    if (!el) return;
    const btns = [...el.querySelectorAll(".pv-seg-btn")];
    btns.forEach((b, i) => {
      b.addEventListener("click", (e) => {
        // Stopped here, so choosing a view never reaches anything that
        // launches the tool.
        e.stopPropagation();
        e.preventDefault();
        this.choose(b.dataset.mode);
      });
      // The standard roving-tabindex radiogroup pattern, the same one the
      // Landscape tab's own segments use.
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault(); e.stopPropagation();
        const next = btns[(i + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
        if (next) { next.focus(); this.choose(next.dataset.mode); }
      });
    });
  },

  // LOCAL ONLY. One value and a redraw of the schematic. No viewer state is
  // written, no landscape is rendered, no gene is loaded, no request is made —
  // the choice reaches the tool when the card is clicked a second time and
  // launchOptions() is read.
  choose(mode) {
    if (!mode || !this.MODES.some(m => m.id === mode)) return;
    if (this.active() === mode) return;
    this._pending = mode;
    this.render();
    this._redraw();
    const btn = this._el && this._el.querySelector(".pv-seg-btn.active");
    if (btn) btn.focus();
  },
};
