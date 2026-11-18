// PointillViz — dynamic tab registry.
// Each tab module declares: id, label, icon, visible(meta), build(panel, ctx),
// paint(ctx), refresh(ctx), hover(idx, ctx) | null.
//
// The tab strip is built from the modules in order; only `visible` ones show.

const TABS = {
  registry: [],
  built: null,            // ordered list of {id, mod, panelEl} that are visible
  activeId: null,
  paintingId: null,

  // ---- API -----------------------------------------------------------------
  register(mod) { this.registry.push(mod); },

  build(meta, ctx) {
    const strip = document.getElementById("tab-strip");
    const panels = document.getElementById("tab-panels");
    // The Tools workspace is per-dataset UI state (its return tab, its search
    // query, its observer) hanging off the panel this line is about to throw
    // away — and its layout mode must not survive into the new dataset's first
    // tab either. Reset before the panels go, never after.
    if (typeof TOOLS_GALLERY !== "undefined") TOOLS_GALLERY.reset();
    strip.innerHTML = ""; panels.innerHTML = "";
    this.built = [];
    // Sort by `priority` ascending. Default 999 if unset.
    const ordered = this.registry.slice().sort(
      (a, b) => (a.priority ?? 999) - (b.priority ?? 999));
    // Things that look the same must live in the same place. Most tabs sit
    // behind a visible() filter, so the rail's composition — and with it the
    // vertical position of every tab — changes per dataset, and the two tabs
    // that are ALWAYS present (Stats, Tools) would slide up and down with it.
    // Reserving blank slots for absent tabs would spend the rail's height,
    // the scarcest axis in the app, on holes (the rail already scrolls on a
    // short viewport). Instead the always-present pair is pinned to the
    // BOTTOM edge — a fixed landmark that costs no height. The spacer is
    // flex:1 inside the strip's flex column, so when the rail is full it
    // collapses to its 8px minimum and the group simply follows the last
    // contextual tab.
    const pinnedIds = new Set(["stats", "tools"]);
    const visible = ordered.filter(mod => !mod.visible || mod.visible(meta, ctx));
    const layout = [
      ...visible.filter(mod => !pinnedIds.has(mod.id)),
      ...visible.filter(mod => pinnedIds.has(mod.id)),
    ];
    const firstPinned = layout.find(mod => pinnedIds.has(mod.id));
    for (const mod of layout) {
      if (mod === firstPinned && layout[0] !== firstPinned) {
        const spacer = document.createElement("div");
        spacer.className = "tab-strip-spacer";
        spacer.setAttribute("aria-hidden", "true");
        spacer.style.cssText =
          "flex:1 1 auto; min-height:8px; margin-top:8px; border-top:1px solid var(--border)";
        strip.appendChild(spacer);
      }
      const btn = document.createElement("button");
      btn.className = "tab-strip-btn";
      btn.dataset.tabId = mod.id;
      btn.innerHTML = `<span class="material-symbols-outlined">${mod.icon}</span><span>${mod.label}</span>`;
      // The tooltip is the name as words: a tab's `tooltip` when its label is
      // abbreviated (Cell Comm.), and a soft hyphen in a label is for the rail's
      // line breaks only (Transcripts).
      btn.title = (mod.tooltip || mod.label).replace(/\u00ad/g, "");
      // deferBuild: this is the ONE activation path a human is watching — see
      // activate()'s comment. Every programmatic caller keeps the synchronous
      // build, because they query the panel DOM on the very next line.
      btn.onclick = () => this.activate(mod.id, ctx, { deferBuild: true });
      strip.appendChild(btn);

      const panel = document.createElement("div");
      panel.id = `tab-panel-${mod.id}`;
      panel.className = "tab-panel";
      panels.appendChild(panel);
      this.built.push({ id: mod.id, mod, btn, panel, mounted: false });
    }
    // Auto-activate the first one
    if (this.built.length) this.activate(this.built[0].id, ctx);
  },

  // opts.deferBuild — paint the rail highlight BEFORE the panel builds. If
  // the class toggles below and target.mod.build() ran in the same task, the
  // accent bar could not paint until the build returned; guarded by
  // `!target.mounted`, that would hit each tab's FIRST activation, exactly
  // when the user is least sure the click registered — and on a large
  // dataset the Types build runs a full per-cell histogram synchronously.
  //
  // Deferring is OPT-IN and only the tab-strip button asks for it. Programmatic
  // callers (sections.js _activateDescriptorTab, pathwayGallery _selectPathway,
  // markerdotplot _openGeneInGenesTab, atlas.js's rebuild-and-restore) read the
  // freshly built panel's DOM on the line after activate() returns, so for them
  // the build must stay synchronous.
  activate(id, ctx, opts) {
    const target = this.built.find(t => t.id === id);
    if (!target) return;
    const prevId = this.activeId;
    this.activeId = id;
    // Leaving Genes -> Raw for any other tab must deactivate its keyboard
    // gene-navigation context (see the Genes tab's _geneNavActive) — arrow
    // keys used elsewhere (e.g. another tab's own controls) must never
    // silently reselect a gene once the user has moved on, and returning to
    // Genes -> Raw later requires a fresh explicit gene-row click.
    if (prevId === "genes" && id !== "genes") {
      const genesTab = this.built.find(t => t.id === "genes");
      if (genesTab) genesTab.mod._geneNavActive = false;
    }
    // Density (Genes or Types) owns a dedicated HeatmapLayer rather than only
    // a paint function. Deactivate that presentation when another tab takes
    // ownership, while retaining the left tab's mode and selection so
    // returning can restore it without stale layers.
    if (prevId && prevId !== id) {
      const prevTab = this.built.find(t => t.id === prevId);
      if (prevTab) prevTab.mod._deactivateViewMode?.();
    }
    // Leaving Expression Landscape restores the ordinary 2D view + the exact
    // pre-landscape paint/camera (VIEWER.exitLandscape). Mirrors the genes hook
    // above; keeps the landscape's enter/exit tied to its own tab activation.
    if (prevId === "landscape" && id !== "landscape" && typeof VIEWER !== "undefined") {
      const landscapeTab = this.built.find(t => t.id === "landscape");
      if (landscapeTab) {
        landscapeTab.mod._geneNavActive = false;
        landscapeTab.mod._geneNavPendingName = null;
      }
      VIEWER.exitLandscape?.();
    }
    // Transcripts are drawn while their tab is open: entering it puts the
    // molecules on the canvas, leaving it takes them off, and the header toggle
    // #btn-transcripts flips them in between, over any tab. A click on the tab
    // already open is not entering it, so it keeps the toggle's choice; a
    // fresh record from TABS.build() is entered even when prevId is already
    // "transcripts" (build keeps activeId). Selection and style are kept, so
    // on restores the same view.
    if (typeof PVTranscripts !== "undefined") {
      if (prevId === "transcripts" && id !== "transcripts") PVTranscripts.setShown?.(false);
      else if (id === "transcripts" && (prevId !== id || !target.mounted)) PVTranscripts.setShown?.(true);
    }
    for (const t of this.built) {
      t.btn.classList.toggle("active", t.id === id);
      t.panel.classList.toggle("active", t.id === id);
      // aria-current rather than aria-selected: these are plain buttons, and
      // aria-selected is only meaningful inside a role=tablist/listbox, which
      // would also owe the rail full roving-tabindex semantics.
      if (t.id === id) t.btn.setAttribute("aria-current", "true");
      else t.btn.removeAttribute("aria-current");
    }
    // Tools is the one tab that is a full workspace rather than a sidebar
    // panel: entering it takes the canvas stage out of the layout and gives the
    // whole area right of the rail to the gallery, leaving it puts the stage
    // back. Class-only and deliberately HERE, in the same toggle as the accent
    // bar above — so every existing way of leaving a tab (rail button, a
    // launcher's own TABS.activate, Back to viewer) exits the workspace through
    // one path, and no second navigation model is introduced.
    if (typeof TOOLS_GALLERY !== "undefined") TOOLS_GALLERY.syncTab(id, prevId);
    // Everything from here down depends on the panel existing, so it all moves
    // behind the same defer — including onActivate, which reads DOM build()
    // just wrote.
    const mount = () => {
      // A second tab click during the two deferred frames wins: that click ran
      // its own class toggles synchronously, so building this panel now would
      // mount a tab the rail no longer shows as active. The superseding
      // activate() mounts its own target; nothing is lost.
      //
      // The identity check is not redundant with the id check. TABS.build()
      // replaces this.built with fresh records and auto-activates built[0]
      // synchronously; if a deferred mount is pending across a rebuild and the
      // new built[0].id happens to equal this id, the stale closure would pass
      // on id alone, see mounted:false on the OLD record and build() into a
      // DETACHED panel — an expensive wasted build plus a spurious onActivate
      // against a stale ctx.
      if (this.activeId !== id || !this.built.includes(target)) return;
      if (!target.mounted) {
        try { target.mod.build(target.panel, ctx || VIEWER._ctx()); }
        catch (e) { target.panel.innerHTML = `<p class="status err">${e.message}</p>`; console.error(e); }
        target.mounted = true;
      }
      if (target.mod.onActivate) target.mod.onActivate(ctx || VIEWER._ctx());
      this._afterActivate();
    };
    // Two frames, not one: the first only guarantees the style change is
    // committed, the second that it has been painted before the thread blocks.
    if (opts && opts.deferBuild && !target.mounted && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => requestAnimationFrame(mount));
      return;
    }
    mount();
  },

  // The tail of activate(), split out so the deferred and synchronous paths
  // cannot drift apart.
  _afterActivate() {
    // Colocalization neighborhood outline/radius-indicator visibility is
    // gated on VIEWER._colocalizationPreviewActive() — the single rule for
    // "is that preview allowed right now": Stats is the active tab, OR the
    // Colocalization panel is undocked and therefore visible whatever tab the
    // user is on. Switching away from Stats hides it only while the panel is
    // docked, and returning shows it again — but that only takes visual
    // effect on the NEXT
    // repaint, and not every tab's own onActivate triggers one (most do,
    // via VIEWER.setPaint, but a couple of read-only tabs don't). This one
    // extra repaint call guarantees correct show/hide on every tab switch
    // regardless of the target tab's own behavior — and is a complete
    // no-op (VIEWER.repaint() runs unconditionally elsewhere anyway) for
    // every session that never uses this feature (neighborhoodReferenceIndex
    // stays null).
    if (VIEWER.neighborhoodReferenceIndex != null) VIEWER.repaint();
    // Keep the 3D box and surface overlays in sync with the active Slab tab.
    // This runs on every switch, both entering AND leaving Slab, which is why
    // it lives here rather than only in the Slab tab's own onActivate.
    VIEWER._syncClipBoxUI?.();
    // Keep the Section Plane overlay in sync with the active Sections tab.
    SECTIONS._syncUI?.();
    // Nudge the export panel to re-read what the session holds. This is NOT
    // tab logic: no tab id is passed and the export makes no decision from
    // one. It is here because this tail is the one place every activation
    // passes through, and finishing an analysis — which is what makes a new
    // result exportable — almost always ends in a tab change. The call is a
    // no-op while both export panels are shut.
    if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT.refreshAvailability();
  },

  markPainting(id) {
    this.paintingId = id;
    for (const t of this.built) t.btn.classList.toggle("painting", t.id === id);
  },

  hoverInfo(i) {
    if (!this.paintingId) return "";
    const t = this.built.find(x => x.id === this.paintingId);
    return (t && t.mod.hover) ? (t.mod.hover(i, VIEWER._ctx()) || "") : "";
  },

  refreshAll(ctx) {
    for (const t of this.built) if (t.mounted && t.mod.refresh) t.mod.refresh(ctx);
  },
};

// =========================================================================
// Shared UI helpers
// =========================================================================
// `help`: what the panel is for, behind a "?" beside its title (paramHelp.js).
function panelHead(title, sub, help) {
  return `<div class="panel-head"><span class="title">${title}</span>${help ? helpTip(title, help) : ""}${sub ? `<span class="sub">${sub}</span>` : ""}</div>`;
}

// A setting's description, behind the "?" beside its label (paramHelp.js) —
// never as a line of text under the control. Nothing when the shared control
// is not loaded.
function helpTip(about, text, opts) {
  return globalThis.PARAM_HELP?.html(about, text, opts) ?? "";
}

// Convert a technical observation name into a concise UI label without ever
// changing the underlying field key (e.g. obs.niche_coarse → Niche Coarse).
function humanizeObsLabel(value) {
  const raw = String(value || "").trim().replace(/^obs\./i, "");
  const acronyms = { id: "ID", qc: "QC", umap: "UMAP", umi: "UMI", rna: "RNA", dna: "DNA" };
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[._\-\s]+/)
    .filter(Boolean)
    .map(token => acronyms[token.toLowerCase()] || token.charAt(0).toUpperCase() + token.slice(1))
    .join(" ");
}
function technicalObsLabel(value) {
  const raw = String(value || "").trim().replace(/^obs\./i, "");
  return raw ? `obs.${raw}` : "";
}
// `gradientCss`, when given, paints the bar with an inline gradient instead of
// a CSS palette class. Gene expression uses it so the legend is generated from
// the very LUT the viewer samples (GENE_CMAP.cssGradient()) — a hand-written
// per-palette CSS class could otherwise drift out of sync with the selected map.
function colorbarHTML(palette, lo, hi, midLabel, gradientCss) {
  return `<div class="colorbar">
    <div class="colorbar-gradient ${palette}"${gradientCss ? ` style="background:${gradientCss}"` : ""}></div>
    <div class="colorbar-labels">
      <span>${lo}</span><span class="mid">${midLabel || ""}</span><span>${hi}</span>
    </div>
  </div>`;
}

// ---- Genes a section did not measure -----------------------------------------
// A dataset can join sections measured on different gene panels (a Xenium 5K
// section beside a ~500-gene MERFISH one). It keeps the UNION of the genes;
// the cells of a section that lacks the gene on screen are "not measured",
// drawn in their own grey (NOT_MEASURED_RGBA in viewer.js) and never as a
// zero. These two helpers are the words for it, shared by every gene legend
// and gene list.

// The gene legend's "Not measured" entry, for a fetchGene vector: present when
// a VISIBLE section of the view did not measure it, "" otherwise. The swatch
// is the --not-measured token, the same grey the cells are drawn in.
function geneNotMeasuredLegendHTML(vec) {
  if (!vec || !vec.unmeasured || typeof VIEWER === "undefined") return "";
  const cov = VIEWER.geneCoverage(vec.name, true);
  if (!cov.missing.length) return "";
  const where = `Not measured in ${cov.missing.join(", ")}`;
  return `<div class="legend-not-measured" title="${escapeHtml(where)}">
      <span class="nm-swatch" aria-hidden="true"></span><span class="nm-label">Not measured</span>
      <span class="nm-cov">· ${escapeHtml(vec.name)} measured in ${cov.measured} of ${cov.total} sections</span>
    </div>`;
}

// "measured in k of n sections" for one row of a gene list, or "" when every
// section of the view measured it. `differ` is VIEWER.genePanelsDiffer(),
// passed in so a list render asks once, not once per row.
function geneCoverageHTML(nameOrIndex, differ) {
  if (!differ || typeof VIEWER === "undefined") return "";
  const cov = VIEWER.geneCoverage(nameOrIndex);
  if (cov.measured === cov.total) return "";
  const title = `Not measured in ${cov.missing.join(", ")}`;
  return `<span class="gene-cov" title="${escapeHtml(title)}">measured in ${cov.measured} of ${cov.total} sections</span>`;
}

// =========================================================================
// Accessible list rows
//
// Every row list in this file is a <ul class="legend"> of <li>s carrying an
// .onclick. On its own — no tabindex, no role, no key handling — that would
// leave the app's single most-used control (pick a gene, toggle a cell type,
// pick an obsm channel) unreachable by keyboard, silent to assistive tech,
// unable to show the :focus-visible ring tokens.css defines, and unable to
// receive the press state system.css gives `.legend li:active`.
//
// The three helpers below turn any such list into a real ARIA listbox WITHOUT
// changing its markup contract: rows keep their .swatch / .edit-pencil / .count
// children and every child keeps its own independent click handler.
//
//   pvListbox(ul, opts)  once per <ul>. role=listbox plus ONE delegated keydown
//                        listener. Delegation is not a style choice here: these
//                        lists rebuild via innerHTML on every filter keystroke,
//                        so per-row listeners would be re-created (and their
//                        rows leaked) hundreds of times per search.
//   pvListRow(li)        per row at creation. role=option, tabindex -1, and the
//                        row's own controls promoted to role=button.
//   pvSyncRoving(ul)     after a re-render. Exactly ONE row is tabbable (the
//                        selected one, else the first) — the roving-tabindex
//                        pattern. Tab reaches the list once and arrows move
//                        within it; a 200-row gene list must never become 200
//                        tab stops.
//
// Keys are borrowed, not invented:
//   ArrowUp/Down     move within the list. `arrowNav` may be a PREDICATE, which
//                    is how the two gene lists hand the keys over: while their
//                    window-level navigator is armed (_geneNavActive, set by an
//                    explicit pick) ArrowUp/Down must SELECT the next gene, not
//                    merely move focus, so this handler stands down and lets the
//                    event through to _handleGeneNavKeydown. Before the first
//                    pick it moves focus, because a list you can enter but not
//                    walk is worse than no keyboard support at all.
//   Home / End       first / last row.
//   Enter / Space    activate whatever is focused via .click(), so the existing
//                    handler runs unchanged and sees e.target === the row (which
//                    is exactly what its "was the swatch clicked?" guard wants).
//   ArrowRight/Left  step focus along the row and its own controls and back —
//                    the composite-widget pattern. Without it recolour and
//                    rename stay mouse-only.
//   F2               rename. The platform-familiar key (Finder, Explorer, every
//                    spreadsheet); a shortcut for Right-Right-Enter.
// =========================================================================
const PV_ROW_CTRL_SEL = ".swatch, .edit-pencil, .pv-row-undo";

function pvRowControls(li) {
  return [...li.querySelectorAll(PV_ROW_CTRL_SEL)];
}

// `isSelected` is passed explicitly because a row is normally prepared BEFORE
// it is appended, so it cannot yet read its list's own notion of "selected".
// The two notions differ: a gene / channel list marks the one active row with
// .selected, while the categorical legend is multi-select and marks HIDDEN
// rows with .disabled — see the selectedFrom option on pvListbox.
function pvListRow(li, isSelected) {
  li.setAttribute("role", "option");
  li.tabIndex = -1;
  const on = isSelected === undefined ? li.classList.contains("selected") : !!isSelected;
  li.setAttribute("aria-selected", on ? "true" : "false");
  for (const c of pvRowControls(li)) {
    if (c.tagName !== "BUTTON") c.setAttribute("role", "button");
    c.tabIndex = -1;
    // The controls are icon-only and .edit-pencil is opacity:0 until hover, so
    // without this a screen reader reads two unlabelled buttons per row.
    if (c.title && !c.hasAttribute("aria-label")) c.setAttribute("aria-label", c.title);
  }
  return li;
}

// Keep the class, the ARIA state and any busy mark from ever disagreeing.
function pvSetRowSelected(li, on) {
  if (!li) return;
  li.classList.toggle("selected", !!on);
  if (li.getAttribute("role") === "option") {
    li.setAttribute("aria-selected", on ? "true" : "false");
  }
}

// A row whose data is still in flight says so ON THE ROW, at
// once, instead of leaving the click unacknowledged until the ranged request
// lands. aria-busy carries it to assistive tech; the visual is the app's own
// `shimmer` keyframe (style.css) driven by --accent-soft over a token duration.
// This is CHROME on a control — never on a data mark.
//
// Under prefers-reduced-motion the shimmer is swapped for a static accent
// hairline: tokens.css's blanket `animation-duration: .01ms` would otherwise
// freeze the gradient on an arbitrary frame.
const PV_ROW_BUSY_FILL =
  "linear-gradient(90deg, transparent 20%, var(--accent-soft) 45%, transparent 70%)";
function pvSetRowBusy(li, on) {
  if (!li) return;
  if (!on) {
    li.removeAttribute("aria-busy");
    li.style.removeProperty("background-image");
    li.style.removeProperty("background-size");
    li.style.removeProperty("animation");
    li.style.removeProperty("box-shadow");
    return;
  }
  li.setAttribute("aria-busy", "true");
  const reduced = typeof matchMedia === "function"
    && matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reduced) {
    li.style.boxShadow = "inset 2px 0 0 var(--accent)";
  } else {
    li.style.backgroundImage = PV_ROW_BUSY_FILL;
    li.style.backgroundSize = "400px 100%";
    li.style.animation = "shimmer calc(var(--dur-slow) * 2) linear infinite";
  }
}

function pvSyncRoving(ul) {
  if (!ul) return;
  const rows = [...ul.querySelectorAll('li[role="option"]')];
  if (!rows.length) return;
  const sel = ul._pvSelected || (r => r.classList.contains("selected"));
  // Anchor the single tab stop on the active row when there is one — landing on
  // the current gene rather than the top of the list is the difference between
  // "resume" and "start over".
  const anchor = rows.find(r => sel(r) && !ul._pvMulti) || rows[0];
  for (const r of rows) {
    r.tabIndex = r === anchor ? 0 : -1;
    r.setAttribute("aria-selected", sel(r) ? "true" : "false");
  }
}

function pvListbox(ul, opts = {}) {
  if (!ul) return ul;
  // boolean or predicate; re-read on every call so a list can change its mind
  ul._pvArrowNav = opts.arrowNav === undefined ? true : opts.arrowNav;
  ul._pvMulti = !!opts.multiselect;
  ul._pvSelected = opts.selectedFrom || (li => li.classList.contains("selected"));
  if (ul._pvListbox) return ul;      // idempotent: build() can re-run per dataset
  ul._pvListbox = true;
  ul.setAttribute("role", "listbox");
  if (opts.multiselect) ul.setAttribute("aria-multiselectable", "true");
  if (opts.label) ul.setAttribute("aria-label", opts.label);

  const rowsOf = () => [...ul.querySelectorAll('li[role="option"]')];
  const focusRow = (li) => {
    if (!li) return;
    for (const r of rowsOf()) r.tabIndex = r === li ? 0 : -1;
    li.focus();
    li.scrollIntoView({ block: "nearest" });
  };

  // .edit-pencil is opacity:0 until the row is hovered (viewer.css), so a
  // keyboard user would be tabbing onto an invisible control. Mirror the hover
  // reveal for focus. Delegated, and only while focus is actually inside.
  ul.addEventListener("focusin", (e) => {
    const p = e.target.closest?.('li[role="option"]')?.querySelector(".edit-pencil");
    if (p) p.style.opacity = "1";
  });
  ul.addEventListener("focusout", (e) => {
    const li = e.target.closest?.('li[role="option"]');
    if (!li || li.contains(e.relatedTarget)) return;   // row -> its own pencil is not "leaving"
    li.querySelector(".edit-pencil")?.style.removeProperty("opacity");
  });

  ul.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    // A rename input lives INSIDE the row (beginRename swaps the label for an
    // <input>), so without this guard Enter and Space typed into it would be
    // hijacked by the row handler below.
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" ||
              t.tagName === "SELECT" || t.isContentEditable)) return;
    const li = t.closest?.('li[role="option"]');
    if (!li) return;
    const arrowNav = typeof ul._pvArrowNav === "function"
      ? !!ul._pvArrowNav() : !!ul._pvArrowNav;
    switch (e.key) {
      case "ArrowDown":
      case "ArrowUp": {
        // Lists that already own their arrows keep them; NOT preventing default
        // is what lets the window-level gene navigator see the event.
        if (!arrowNav) return;
        const rows = rowsOf();
        const next = rows[rows.indexOf(li) + (e.key === "ArrowDown" ? 1 : -1)];
        if (!next) return;             // no wraparound, matching the gene navigator
        e.preventDefault();
        focusRow(next);
        return;
      }
      case "Home":
      case "End": {
        if (!arrowNav) return;
        const rows = rowsOf();
        if (!rows.length) return;
        e.preventDefault();
        focusRow(e.key === "Home" ? rows[0] : rows[rows.length - 1]);
        return;
      }
      case "ArrowRight":
      case "ArrowLeft": {
        const chain = [li, ...pvRowControls(li)];
        const i = chain.indexOf(t);
        const next = i < 0 ? null : chain[i + (e.key === "ArrowRight" ? 1 : -1)];
        if (!next) return;
        e.preventDefault();
        next.focus();
        return;
      }
      case "Enter":
      case " ":
      case "Spacebar":
        e.preventDefault();            // Space must not scroll the panel
        t.click();                     // the row, or the focused swatch / pencil / undo
        return;
      case "F2": {
        const pencil = li.querySelector(".edit-pencil");
        if (!pencil) return;
        e.preventDefault();
        pencil.click();
        return;
      }
      default:
    }
  });
  return ul;
}

// -------------------------------------------------------------------------
// Undo for an irreversible commit
//
// Renaming a level writes straight to meta.json on BLUR, server-side, with no
// confirmation (recolouring, the reversible one, goes through an explicit
// Apply/Cancel picker). A slip deserves forgiveness, and the answer is not
// another dialog (overusing those trains people to click through) but an
// undo.
//
// The reverse is exact rather than approximate: meta_patch's rename is a pure
// key remap of the CURRENT label ({from: to}), so posting {new: old} restores
// meta.json to the byte it was — see backend/serve.py _handle_meta_patch.
//
// The affordance is inline on the row.
// -------------------------------------------------------------------------
const PV_UNDO_MS = 9000;   // long enough to notice a slip, short enough to not linger

function pvOfferRowUndo(li, anchorEl, describe, onUndo) {
  if (!li || !anchorEl) return;
  li.querySelector(".pv-row-undo")?.remove();
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "btn-mini pv-row-undo";
  btn.textContent = "Undo";
  btn.title = describe;
  btn.setAttribute("aria-label", describe);
  btn.tabIndex = -1;                       // reached via the row's ArrowRight chain
  const dismiss = () => { clearTimeout(timer); btn.remove(); };
  const timer = setTimeout(dismiss, PV_UNDO_MS);
  btn.onclick = async (e) => {
    e.stopPropagation();                   // never also toggle the row's visibility
    dismiss();
    await onUndo();
  };
  // Sits right after the label, so it reads as "…renamed to X · Undo" and is
  // the next stop after the row itself on ArrowRight (PV_ROW_CTRL_SEL).
  anchorEl.insertAdjacentElement("afterend", btn);
}

// =========================================================================
// Categorical tab base (shared by Cell types, extra cat tabs, ...)
//
// `kind`     — "cell_type" | "extra_cat"  (drives meta_patch payload shape)
// `obsField` — for extra_cat: the field name in meta.extra_categorical (e.g.
//              "cat_0"); ignored for cell_type.
// =========================================================================
function makeCategoricalTab({
  id, icon, label, fieldKey, levels, colors, missing, sourceObs,
  kind = "extra_cat", obsField = null, filterPlaceholder = "Filter…",
  showSourceObsInHeader = true, onLabelRenamed = null,
  // Human-readable field name shown in the cross-tab focus chip (e.g.
  // "Cell Types", "Niches (niche_res_0.5)", "treatment"). Defaults to
  // `label` when not given.
  fieldLabel = null,
  // STABLE key for VIEWER's categorical-focus resync fan-out — MUST stay
  // constant across rebuilds of the SAME logical tab (e.g. Niches rebuilding
  // its inner categorical tab with a new per-resolution `id` on resolution
  // switch), unlike `id` itself which can vary. Defaults to `id`.
  focusListenerKey = null,
  // Optional hierarchy (frontend/js/hierarchy.js) over THESE levels, which
  // are its leaves: { model, colorBy, colorByControl, title, expanded }. The
  // legend becomes a tree with a dendrogram above it; visibility stays per
  // leaf, and `colorBy` (a level index, or model.depth for the leaves) only
  // swaps the palette. `expanded` is a Set the caller keeps across rebuilds.
  hierarchy = null,
}) {
  const datasetName = () => VIEWER.meta?.name;
  const FUI = CATEGORICAL_FOCUS_UI;
  const resolvedFieldLabel = fieldLabel || label;
  const resolvedListenerKey = focusListenerKey || id;
  return {
    id, icon, label,
    sourceObs,
    kind, obsField,
    levels,           // exposed so callers can mutate after rename
    colors,           // exposed so callers can mutate after color change
    hierarchy,
    visible: () => true,                         // gated by caller
    // The hierarchy in force, or null. It must describe exactly these levels
    // as its leaves; anything else draws the flat legend.
    _hier() {
      const h = this.hierarchy;
      return (h && h.model && h.model.n === this.levels.length) ? h : null;
    },
    build(panel, ctx) {
      const visibleSet = new Set();
      for (let i = 0; i < this.levels.length; i++) visibleSet.add(i);
      VIEWER.visibleSets[id] = visibleSet;
      const H = this._hier();
      // The dendrogram sits on top; "Color by" picks the
      // level the canvas is painted with (the Niches tab drives that from its
      // own Resolution picker instead, so it asks for no control here).
      const hierHTML = H ? `
        <div class="pv-hier">
          <div class="pv-hier-head">
            <span class="pv-hier-title">${HIERARCHY._esc(H.title || "Hierarchy")}</span>
            <span class="pv-hier-hint">click to isolate · empty resets</span>
            <span class="pv-hier-actions" data-pv-plot-actions></span>
          </div>
          <div class="pv-hier-dendro"></div>
          ${H.colorByControl ? `
          <label class="niche-pick-lbl pv-hier-colorby">Color by
            <select class="input pv-flat-select pv-hier-colorby-select"></select>
          </label>` : ""}
        </div>` : "";
      // Cross-tab categorical focus: ONE shared markup block (icon, pin
      // button, wording) for every categorical tab — Cell Types, Niches
      // (any resolution), and Cats — never duplicated per tab. See
      // CATEGORICAL_FOCUS_UI for the centralized icon/labels/active class.
      panel.innerHTML = `
        ${panelHead(label, showSourceObsInHeader && sourceObs ? `obs.${sourceObs}` : "")}
        ${hierHTML}
        <div class="panel-actions">
          <button class="btn-mini act-all">All</button>
          <button class="btn-mini act-none">None</button>
          ${H ? `<button class="btn-mini act-expand" type="button" aria-pressed="false">Expand</button>` : ""}
          <input class="input filter" placeholder="${filterPlaceholder}">
        </div>
        <ul class="legend"></ul>
        <div class="cat-focus-section">
          <div class="cat-focus-btns">
            <button type="button" class="btn-mini cat-focus-pin" aria-pressed="false"
              title="${FUI.labels.focusTooltip}">${FUI.labels.focus}</button>
            <button type="button" class="btn-mini cat-focus-reset"
              aria-label="${FUI.labels.resetAria}">${FUI.labels.reset}</button>
          </div>
        </div>`;
      const ul = panel.querySelector(".legend");
      const filterIn = panel.querySelector(".filter");
      const arr = ctx.fields[fieldKey];
      const counts = new Uint32Array(this.levels.length);
      if (arr) for (let i = 0; i < arr.length; i++) { const v = arr[i]; if (v !== missing && v < counts.length) counts[v]++; }
      let _legTotal = 0; for (let _k = 0; _k < counts.length; _k++) _legTotal += counts[_k]; if (!_legTotal) _legTotal = 1;
      // Legend spotlight via event delegation (one listener pair).
      // The tree wires its own (a group row lights all of its leaves).
      if (!H && arr && VIEWER.setHighlight && !ul._pvSpot) {
        ul._pvSpot = true;
        ul.addEventListener("mouseover", (e) => {
          const row = e.target.closest("li[data-lvl]");
          if (!row) return;
          const lv = +row.dataset.lvl;
          const set = new Set();
          for (let k = 0; k < arr.length; k++) if (arr[k] === lv) set.add(k);
          if (set.size) VIEWER.setHighlight(set);
        });
        ul.addEventListener("mouseleave", () => { if (VIEWER.clearHighlight) VIEWER.clearHighlight(); });
      }
      const self = this;

      // ---- Persistent cross-tab CATEGORICAL focus -----------------------
      // "Pin Focus Across Tabs" is a true TOGGLE that pins the categories
      // currently visible in THIS tab (VIEWER.visibleSets[id]) as the shared
      // cross-tab focus. While pinned on this field it stays LIVE: changing
      // this field's visibility (rows / All / None) immediately adds/removes
      // the corresponding category indices from categoricalFocus.values via
      // the centralized setter — it is not a frozen snapshot. VIEWER.category-
      // icalFocus is the one real state; this button reflects it for THIS
      // field. There is no per-row "candidate" step.
      const focusBtn = panel.querySelector(".cat-focus-pin");
      const resetBtn = panel.querySelector(".cat-focus-reset");
      const isFocusedHere = () => !!(VIEWER.categoricalFocus
        && VIEWER.categoricalFocus.field === fieldKey);
      const renderFocusState = () => {
        // Reflect only whether a focus on THIS field is currently active — a
        // focus pinned on a different field renders this button as inactive.
        // Label text is constant; the active state is carried by BOTH the blue
        // .active class and aria-pressed (never the class alone).
        const active = isFocusedHere();
        focusBtn.setAttribute("aria-pressed", String(active));
        focusBtn.classList.toggle(FUI.activeClass, active);
      };
      // Push THIS field's current visible set into the pinned focus — used
      // whenever visibility changes while the focus is owned here, so the
      // pinned population tracks the legend live. A no-op unless the active
      // focus belongs to this field (a focus on another field is never
      // silently re-sourced — see setCategoricalFocus's source ownership).
      const syncPinnedFocus = () => {
        if (!isFocusedHere()) return;
        VIEWER.setCategoricalFocus({
          field: fieldKey, values: new Set(visibleSet),
          fieldLabel: resolvedFieldLabel,
          sourceTab: id,
        });
      };
      focusBtn.onclick = () => {
        // Toggle: pressing while THIS field's focus is active unpins it (the
        // centralized clear); otherwise pin/replace with this field's current
        // visible set. A copy is stored so it can evolve independently.
        if (isFocusedHere()) {
          VIEWER.setCategoricalFocus(null);
        } else {
          VIEWER.setCategoricalFocus({
            field: fieldKey, values: new Set(visibleSet),
            fieldLabel: resolvedFieldLabel,
            sourceTab: id,
          });
        }
        // setCategoricalFocus already notifies listeners (which call this),
        // but refresh explicitly too so the button updates synchronously.
        renderFocusState();
      };
      // Reset: restore ALL valid categories to visible AND clear any active
      // cross-tab focus — reusing the same visibility + centralized clear
      // logic the All button / header chip use, never a parallel path. Safe
      // whether or not a focus is active.
      resetBtn.onclick = () => {
        VIEWER.setCategoricalFocus(null);         // centralized clear (chip + Styles + repaint)
        self.levels.forEach((_, i) => visibleSet.add(i));
        render();                                  // refresh legend rows
        self._setPaint();                          // refresh viewer paint
      };
      // Keep this button in sync when the focus changes from OUTSIDE it — the
      // header chip's "Clear focus" button, or another categorical tab
      // activating its own focus (which replaces any focus this tab had).
      // Keyed by a STABLE id so Niches rebuilding its inner tab on resolution
      // switch replaces its own listener rather than accumulating one per
      // resolution ever visited.
      VIEWER._setCategoricalFocusListener(resolvedListenerKey, () => renderFocusState());

      // Rows become real listbox options: focusable, arrow-navigable,
      // Enter/Space-activatable, F2 to rename. Wired ONCE on the <ul> — render()
      // below replaces its children on every filter keystroke. This list is
      // multi-select and its selected state is "category is VISIBLE", which the
      // markup carries inversely, as .disabled on the hidden ones.
      // (The tree is a role=tree with its own keys — see HIERARCHY.mountTree.)
      if (!H) pvListbox(ul, {
        label: `${resolvedFieldLabel} categories`,
        multiselect: true,
        selectedFrom: (li) => !li.classList.contains("disabled"),
      });

      const render = () => {
        const fl = (filterIn.value || "").toLowerCase();
        ul.innerHTML = "";
        self.levels.forEach((lvl, i) => {
          if (fl && !String(lvl).toLowerCase().includes(fl)) return;
          const li = document.createElement("li");
          li.innerHTML = `
            <span class="swatch" title="Change color"></span>
            <span class="label"></span>
            <span class="edit-pencil" title="Rename"><span class="material-symbols-outlined">edit</span></span>
            <span class="count">${counts[i] ? fmtCells(counts[i]) : "0"}</span>`;
          const swatch = li.querySelector(".swatch");
          const labelEl = li.querySelector(".label");
          const pencil = li.querySelector(".edit-pencil");
          swatch.style.background = (self.colors && self.colors[lvl]) || "#888";
          labelEl.textContent = lvl;
          if (!visibleSet.has(i)) li.classList.add("disabled");
          li.dataset.lvl = i;
          const _pb = document.createElement("span"); _pb.className = "legend-prop";
          _pb.style.setProperty("--prop", ((counts[i] || 0) / _legTotal * 100).toFixed(2) + "%");
          _pb.style.setProperty("--swatch", (self.colors && self.colors[lvl]) || "#888");
          li.appendChild(_pb);

          // Visibility toggle on the row (but not swatch / pencil / undo / input)
          li.onclick = (e) => {
            if (e.target.closest(".swatch") || e.target.closest(".edit-pencil") ||
                e.target.closest(".pv-row-undo") || e.target.tagName === "INPUT") return;
            if (visibleSet.has(i)) visibleSet.delete(i); else visibleSet.add(i);
            li.classList.toggle("disabled");
            li.setAttribute("aria-selected", visibleSet.has(i) ? "true" : "false");
            self._setPaint();
            syncPinnedFocus();   // if pinned on this field, focus tracks the change live
          };

          // Clicking the swatch opens the color picker.
          //
          // The commit path below is shared by both pickers:
          // persistColorChange() (backend meta_patch + VIEWER.meta mirror) ->
          // local colors map -> swatch + proportion-bar tint -> _setPaint().
          // Only the UI that *produces* newHex differs: every categorical
          // field (cell types, niches, Cat.) gets the HSV wheel dialog; the
          // small popover stays as the fallback if the wheel is not loaded.
          const commitColor = async (newHex) => {
            const ok = await persistColorChange(self, lvl, newHex);
            if (!ok) return;
            self.colors[lvl] = newHex;
            swatch.style.background = newHex;
            // The row's proportion bar is tinted with the same color — keep
            // it in step so every place this row shows the color updates.
            _pb.style.setProperty("--swatch", newHex);
            self._setPaint();
          };
          swatch.onclick = (e) => {
            e.stopPropagation();
            const curHex = (self.colors && self.colors[lvl]) || "#888888";
            if (typeof COLORPICKER !== "undefined") {
              COLORPICKER.open({
                title: String(lvl),
                currentHex: curHex,
                anchorEl: swatch,
                onApply: commitColor,
              });
              return;
            }
            openColorPicker(swatch, curHex, commitColor);
          };

          // Applies a committed rename locally, in both directions. Called with
          // (lvl -> newName) on commit and (newName -> lvl) on undo, so the two
          // paths cannot drift: whatever the commit rekeys, the undo rekeys back.
          const applyRenameLocally = (from, to) => {
            self._renameLevelLocally(i, from, to);
            labelEl.textContent = to;
          };

          // Pencil → swap label for input
          pencil.onclick = (e) => {
            e.stopPropagation();
            beginRename(li, labelEl, lvl, async (newName) => {
              if (!newName || newName === lvl) { labelEl.textContent = lvl; return; }
              const ok = await persistLabelRename(self, lvl, newName);
              if (!ok) { labelEl.textContent = lvl; return; }
              applyRenameLocally(lvl, newName);
              // This just wrote meta.json on the server with no
              // confirmation step. Offer the way back for PV_UNDO_MS.
              pvOfferRowUndo(li, labelEl, `Undo rename of “${lvl}” to “${newName}”`,
                async () => {
                  const back = await persistLabelRename(self, newName, lvl, "Rename undone");
                  if (!back) return;
                  applyRenameLocally(newName, lvl);
                });
            });
          };

          pvListRow(li, visibleSet.has(i));
          ul.appendChild(li);
        });
        pvSyncRoving(ul);
        renderFocusState();
      };
      // Tree mode keeps every piece of state above (visibleSet, pinned focus,
      // All / None / Reset) and swaps only the rows: its render() re-syncs
      // the tree and the dendrogram instead of rebuilding a flat list.
      const draw = H ? mountHierarchyLegend(self, panel, ul, {
        visibleSet, counts, total: _legTotal, arr, filterIn,
        syncPinnedFocus, renderFocusState,
      }) : render;
      filterIn.oninput = draw;
      panel.querySelector(".act-all").onclick = () => { self.levels.forEach((_, i) => visibleSet.add(i)); draw(); self._setPaint(); syncPinnedFocus(); };
      panel.querySelector(".act-none").onclick = () => { visibleSet.clear(); draw(); self._setPaint(); syncPinnedFocus(); };
      this._render = draw;
      // What export needs from this legend: put a set of shown categories back,
      // and offer the cells of the shown categories as a selection.
      this._exportSetVisible = (list) => {
        visibleSet.clear();
        (list || []).forEach(i => { if (i >= 0 && i < self.levels.length) visibleSet.add(i); });
        draw(); self._setPaint(); syncPinnedFocus();
      };
      if (typeof EXPORT_ADD !== "undefined") {
        const shownKey = () => (visibleSet.size > 0 && visibleSet.size < self.levels.length) ? Array.from(visibleSet).sort((a, b) => a - b).join(",") : null;
        const shownCells = () => {
          const a = VIEWER.fields[fieldKey], out = [];
          if (a) for (let i = 0; i < a.length; i++) { const v = a[i]; if (v !== missing && visibleSet.has(v)) out.push(i); }
          return Uint32Array.from(out);
        };
        EXPORT_ADD.cellsButton(panel.querySelector(".panel-actions"), {
          id: `${id}.shown_cells`, source: "types", provider: `selection.shown.${id}`, append: true,
          label: "the cells of the shown categories",
          key: () => { const k = shownKey(); return k ? `region:shown:${VIEWER.meta ? VIEWER.meta.name : ""}:${id}:${k}` : null; },
          cells: shownCells,
          extra: () => {
            const names = Array.from(visibleSet).sort((a, b) => a - b).map(i => self.levels[i]);
            return { via: resolvedFieldLabel,
                     label: names.length <= 3 ? `${resolvedFieldLabel}: ${names.join(", ")}` : `${resolvedFieldLabel}: ${names.length} categories`,
                     origin: { tab: id, field: fieldKey, shown: names },
                     objects: { [`shown_${String(id).replace(/[^A-Za-z0-9]+/g, "_")}`]: { field: resolvedFieldLabel, categories: names } } };
          },
        });
      }
      draw();
      this._setPaint();
    },
    onActivate() { this._setPaint(); },
    hover(i, ctx) {
      const v = ctx.fields[fieldKey][i];
      if (v === missing) return "";
      const base = `<span class="muted">${sourceObs}:</span> ${this.levels[v]}`;
      const H = this._hier();
      const path = H ? HIERARCHY.pathOf(H.model, v) : [];
      return path.length
        ? `${base} <span class="muted">· ${path.map(HIERARCHY._esc).join(" › ")}</span>` : base;
    },
    // Optional hook read by VIEWER.describePaint(). A tab answers it only
    // when it knows something its own label does not — here, WHICH field is
    // painting, since Niches and Cats both cover several.
    paintDescription() {
      const base = fieldLabel || label;
      const H = this._hier();
      const k = this._colorBy();
      return H && k < H.model.depth ? `${base} (by ${HIERARCHY.levelName(H.model, k)})` : base;
    },
    // The level the canvas is painted by: an index into the hierarchy's
    // levels, or model.depth for the leaves (these levels). Null when flat.
    _colorBy() {
      const H = this._hier();
      if (!H) return null;
      const c = H.colorBy;
      return Number.isInteger(c) && c >= 0 && c <= H.model.depth ? c : 0;
    },
    // A screenshot legend for a canvas painted by a COARSER level (the leaves'
    // own legend is what callers already draw): its groups that still have a
    // visible member, in their colours. Null when that is not the case.
    legendDescriptor() {
      const H = this._hier();
      const k = this._colorBy();
      if (!H || k >= H.model.depth) return null;
      const lvl = H.model.levels[k];
      const visible = VIEWER.visibleSets[id];
      const shown = new Set();
      for (let i = 0; i < H.model.n; i++) {
        if (!visible || visible.size === 0 || visible.has(i)) shown.add(lvl.parents[i]);
      }
      const swatches = lvl.labels
        .map((l, j) => ({ label: l, color: lvl.colors[l] || "#888", j }))
        .filter(s => shown.has(s.j))
        .map(({ label, color }) => ({ label, color }));
      return swatches.length
        ? { kind: "swatches", title: HIERARCHY.levelName(H.model, k), swatches } : null;
    },
    // A committed rename of level i, applied locally — used by the flat rows
    // and the tree's leaf rows alike, commit and undo.
    _renameLevelLocally(i, from, to) {
      if (this.colors && this.colors[from] !== undefined) {
        this.colors[to] = this.colors[from];
        delete this.colors[from];
      }
      this.levels[i] = to;
      // Also update meta in place so other tabs see the new name
      syncRenameInMeta(this, from, to);
      this._setPaint();
      // The header focus chip resolves its displayed name fresh from
      // VIEWER.meta — refresh it so renaming a singly-focused category
      // is reflected immediately rather than on the next unrelated
      // repaint. Runs for every categorical tab (any can be the focus
      // source), not just kind === "cell_type".
      VIEWER._updateCategoricalFocusChip();
      if (typeof onLabelRenamed === "function") {
        onLabelRenamed({ oldName: from, newName: to, index: i });
      }
    },
    _setPaint() {
      const arr = VIEWER.fields[fieldKey];
      const visible = VIEWER.visibleSets[id];
      const H = this._hier();
      const palette = H
        ? HIERARCHY.leafPalette(H.model, this._colorBy()).map(hexToRgb)
        : this.levels.map(l => (this.colors && this.colors[l]) ? hexToRgb(this.colors[l]) : [136,136,136]);
      const fn = (i) => {
        const v = arr[i];
        if (v === missing || v >= palette.length) return null;
        // While a persistent cross-tab categorical focus is pinned ON THIS
        // TAB'S OWN FIELD, its Focused/Other-cells-opacity multipliers
        // (applied afterward, in VIEWER._buildColors) become the ONLY
        // alpha control for this field's categories — this row's own
        // visibility toggle is read FRESH here on every call, so
        // temporarily ignoring it while focus is pinned HERE doesn't touch
        // `visible` itself (nothing is deleted or mutated); the very next
        // repaint after the focus clears (or moves to a DIFFERENT field)
        // sees the real, unchanged Set again and this exact filtering
        // reappears untouched. A focus pinned on a DIFFERENT field must NOT
        // suppress this tab's own row-visibility dimming — that would
        // silently un-hide categories the user explicitly turned off here,
        // for an unrelated field's focus.
        const focusPinnedHere = VIEWER.categoricalFocus?.field === fieldKey;
        if (!focusPinnedHere && !visible.has(v)) return [40,40,40,70];
        const c = palette[v];
        return [c[0], c[1], c[2], 210];
      };
      VIEWER.setPaint(id, fn);
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();   // the shown-categories "+"
    },
  };
}

// -------------------------------------------------------------------------
// Hierarchy legend — the tree + dendrogram of a categorical tab that has a
// hierarchy (HIERARCHY in hierarchy.js; the tab's own levels are its leaves).
// Everything stateful stays the tab's: `env.visibleSet` holds leaf indices
// exactly as the flat legend's does, and a leaf row is recoloured / renamed
// through the very helpers a flat row uses. Returns the tab's render().
// -------------------------------------------------------------------------
function mountHierarchyLegend(tab, panel, ul, env) {
  const H = tab._hier();
  const model = H.model;
  const { visibleSet, counts, total, arr, filterIn, syncPinnedFocus, renderFocusState } = env;
  const tree = HIERARCHY.buildTree(model, counts);
  const dendro = panel.querySelector(".pv-hier-dendro");
  const expandBtn = panel.querySelector(".act-expand");
  if (!H.expanded) H.expanded = new Set();

  const isOn = (i) => visibleSet.has(i);
  const drawDendro = () => {
    HIERARCHY.renderDendrogram(dendro, tree, model, { colorBy: tab._colorBy() });
    HIERARCHY.syncDendrogram(dendro, isOn);
  };
  const afterVisibility = () => {
    HIERARCHY.syncDendrogram(dendro, isOn);
    tab._setPaint();
    syncPinnedFocus();
    renderFocusState();
  };
  const spotlight = (ids) => {
    if (!arr || !VIEWER.setHighlight) return;
    if (!ids) { VIEWER.clearHighlight?.(); return; }
    const mark = new Uint8Array(model.n);
    for (const i of ids) mark[i] = 1;
    const set = new Set();
    for (let c = 0; c < arr.length; c++) { const v = arr[c]; if (v < model.n && mark[v]) set.add(c); }
    if (set.size) VIEWER.setHighlight(set);
  };

  // Recolour and rename. A leaf is one of the tab's own levels; a group is
  // saved wherever its level lives (persistHierarchyLevel). The label a
  // handler acts on is read when it runs, so a rename is never followed by a
  // recolour of the old name.
  const decorate = (li, node) => {
    const swatch = li.querySelector(".swatch");
    const labelEl = li.querySelector(".label");
    const pencil = li.querySelector(".edit-pencil");
    const lvl = node.isGroup ? model.levels[node.level] : null;
    const cur = () => (lvl ? lvl.labels[node.idx] : tab.levels[node.idx]);
    const persistColor = (name, hex) => lvl
      ? persistHierarchyLevel(model, node.level, { colors: { [name]: hex } })
      : persistColorChange(tab, name, hex);
    const persistRename = (from, to, msg) => lvl
      ? persistHierarchyLevel(model, node.level, { labels: { [from]: to } }, msg)
      : persistLabelRename(tab, from, to, msg);
    const renameLocally = (from, to) => {
      if (!lvl) tab._renameLevelLocally(node.idx, from, to);
      else if (lvl.field) syncRenameInMeta({ kind: "extra_cat", obsField: lvl.field }, from, to);
      else {
        lvl.labels[node.idx] = to;
        if (lvl.colors[from] !== undefined) { lvl.colors[to] = lvl.colors[from]; delete lvl.colors[from]; }
      }
      labelEl.textContent = to;
      labelEl.title = to;
      drawDendro();
      VIEWER._updateCategoricalFocusChip();
    };

    swatch.onclick = (e) => {
      e.stopPropagation();
      const name = cur();
      const colors = lvl ? lvl.colors : (tab.colors || (tab.colors = {}));
      const commit = async (hex) => {
        if (!(await persistColor(name, hex))) return;
        colors[name] = hex;
        HIERARCHY.paintRow(li, hex);
        drawDendro();
        tab._setPaint();
      };
      if (typeof COLORPICKER !== "undefined") {
        COLORPICKER.open({ title: String(name), currentHex: colors[name] || "#888888",
                           anchorEl: swatch, onApply: commit });
      } else {
        openColorPicker(swatch, colors[name] || "#888888", commit);
      }
    };
    pencil.onclick = (e) => {
      e.stopPropagation();
      const old = cur();
      beginRename(li, labelEl, old, async (next) => {
        if (!next || next === old) { labelEl.textContent = old; return; }
        if (!(await persistRename(old, next))) { labelEl.textContent = old; return; }
        renameLocally(old, next);
        pvOfferRowUndo(li, labelEl, `Undo rename of “${old}” to “${next}”`, async () => {
          if (!(await persistRename(next, old, "Rename undone"))) return;
          renameLocally(next, old);
        });
      });
    };
  };

  let ctrl = null;
  const syncExpand = () => {
    if (!expandBtn || !ctrl) return;
    const any = ctrl.anyExpanded();
    expandBtn.textContent = any ? "Collapse" : "Expand";
    expandBtn.setAttribute("aria-pressed", String(any));
    expandBtn.title = any ? "Collapse every group" : "Expand every group";
  };
  ctrl = HIERARCHY.mountTree(ul, tree, model, {
    visibleSet, total, expanded: H.expanded,
    label: `${H.title || "Hierarchy"}: ${model.depth + 1} levels`,
    onChange: afterVisibility,
    onExpandChange: () => syncExpand(),
    decorate,
    spotlight,
  });
  if (expandBtn) expandBtn.onclick = () => { ctrl.expandAll(!ctrl.anyExpanded()); syncExpand(); };

  // Band / leaf isolates; empty space shows everything again.
  HIERARCHY.wireDendrogram(dendro, (ids) => {
    visibleSet.clear();
    for (const i of (ids || tree.leafOrder)) visibleSet.add(i);
    ctrl.sync();
    afterVisibility();
  });

  const sel = panel.querySelector(".pv-hier-colorby-select");
  if (sel) {
    for (let k = 0; k <= model.depth; k++) {
      const o = document.createElement("option");
      o.value = String(k);
      o.textContent = HIERARCHY.levelName(model, k);
      o.title = technicalObsLabel(k < model.depth ? model.levels[k].sourceObs : model.leaf.sourceObs);
      sel.appendChild(o);
    }
    sel.value = String(tab._colorBy());
    sel.onchange = () => {
      // A tab whose level is also picked elsewhere (Niches: its Resolution
      // picker) takes the choice and rebuilds; the others repaint in place.
      if (typeof H.onColorBy === "function") { H.onColorBy(+sel.value); return; }
      H.colorBy = +sel.value;
      drawDendro();
      tab._setPaint();
    };
  }

  drawDendro();
  syncExpand();
  // "+" (EXPORT_ADD.plot): the tree as a table (node, level, parent, cells,
  // shown), the dendrogram as a vector picture, the level painted and the
  // leaves shown as what Open puts back.
  if (typeof EXPORT_ADD !== "undefined") {
    const hierHost = panel.querySelector(".pv-hier");
    const nodeLabel = (n) => { try { return HIERARCHY.label(model, n); } catch (_) { return n.key; } };
    const shownKey = () => Array.from(visibleSet).sort((a, b) => a - b).join(",");
    if (hierHost) EXPORT_ADD.plot(hierHost, {
      id: `${tab.id}.dendrogram`, tab: tab.id, label: "this dendrogram",
      key: () => `dendro:${VIEWER.meta ? VIEWER.meta.name : ""}:${tab.id}:${tab._colorBy()}:${shownKey()}`,
      title: () => `${H.title || "Hierarchy"} · by ${HIERARCHY.levelName(model, tab._colorBy())}`,
      data: () => ({ tables: [{ name: `${String(tab.id).replace(/[^A-Za-z0-9]+/g, "_")}_hierarchy`,
        columns: ["node", "level", "parent", "cells", "shown"],
        rows: tree.nodes.map(n => [nodeLabel(n), n.isGroup ? HIERARCHY.levelName(model, n.level) : HIERARCHY.levelName(model, model.depth),
                                   n.parent ? nodeLabel(n.parent) : "", n.count == null ? null : n.count,
                                   n.isGroup ? null : (visibleSet.has(n.idx) ? 1 : 0)]) }] }),
      picture: () => dendro.querySelector("svg"),
      params: () => ({ color_by: HIERARCHY.levelName(model, tab._colorBy()), shown: visibleSet.size, leaves: model.n }),
      state: () => ({ colorBy: tab._colorBy(), visible: Array.from(visibleSet) }),
      restore: (st) => {
        if (Number.isInteger(st.colorBy) && st.colorBy >= 0 && st.colorBy <= model.depth) {
          H.colorBy = st.colorBy;
          if (sel) sel.value = String(st.colorBy);
        }
        if (Array.isArray(st.visible)) { visibleSet.clear(); for (const i of st.visible) if (i >= 0 && i < model.n) visibleSet.add(i); }
        drawDendro();
        ctrl.sync();
        afterVisibility();
      },
    });
  }
  return () => {
    ctrl.setFilter(filterIn.value);
    ctrl.sync();
    HIERARCHY.syncDendrogram(dendro, isOn);
    renderFocusState();
  };
}

// Persist an edit to a COARSER level of a hierarchy. A niche level is its own
// niche field, so it takes the extra_categorical patch every niche edit uses
// (which also mirrors colours into VIEWER.meta); a cell-type level carries its
// own labels and colours, patched through meta_patch's `hierarchies` key.
// `edit` is {colors: {label: hex}} or {labels: {from: to}}.
async function persistHierarchyLevel(model, k, edit, okMessage) {
  const lvl = model.levels[k];
  if (lvl.field) {
    const asField = { kind: "extra_cat", obsField: lvl.field };
    if (edit.colors) {
      const [[name, hex]] = Object.entries(edit.colors);
      return persistColorChange(asField, name, hex);
    }
    const [[from, to]] = Object.entries(edit.labels || {});
    return persistLabelRename(asField, from, to, okMessage);
  }
  const name = VIEWER.meta?.name;
  if (!name) return false;
  try {
    await apiJSON(`/api/datasets/${encodeURIComponent(name)}/meta_patch`,
                  { hierarchies: [{ kind: model.kind, level: k, ...edit }] });
    VIEWER.toast?.(okMessage || (edit.colors ? "Color saved" : "Label saved"), "ok");
    return true;
  } catch (e) {
    console.error("meta_patch (hierarchy) failed:", e);
    VIEWER.toast?.(edit.colors ? "Color change not saved — reverted" : "Rename not saved — reverted", "err");
    return false;
  }
}

// -------------------------------------------------------------------------
// Color picker popover
// -------------------------------------------------------------------------
function openColorPicker(anchorEl, currentHex, onApply) {
  const pop = document.getElementById("color-picker-popover");
  if (!pop) return;
  const cur = (currentHex || "#888888").toLowerCase();
  const input = pop.querySelector(".cpp-input");
  const sw    = pop.querySelector(".cpp-swatches");
  const cancel = pop.querySelector(".cpp-cancel");
  const apply  = pop.querySelector(".cpp-apply");
  input.value = cur.length === 7 ? cur : "#888888";

  // Quick-pick swatches (12 from HC_COLORS)
  sw.innerHTML = "";
  HC_COLORS.slice(0, 12).forEach(hex => {
    const b = document.createElement("button");
    b.type = "button";
    b.style.background = hex;
    b.title = hex;
    b.onclick = () => { input.value = hex; };
    sw.appendChild(b);
  });

  // Position near the anchor (clamped to viewport).
  const rect = anchorEl.getBoundingClientRect();
  pop.style.display = "flex";
  // Defer to next frame so width/height are reliable.
  requestAnimationFrame(() => {
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    let left = rect.right + 8;
    let top  = rect.top - 4;
    if (left + pw > window.innerWidth - 8)  left = Math.max(8, rect.left - pw - 8);
    if (top  + ph > window.innerHeight - 8) top  = Math.max(8, window.innerHeight - ph - 8);
    pop.style.left = `${left}px`;
    pop.style.top  = `${top}px`;
  });

  const close = () => {
    pop.style.display = "none";
    document.removeEventListener("mousedown", outside, true);
    cancel.onclick = null;
    apply.onclick  = null;
  };
  const outside = (e) => {
    if (pop.contains(e.target) || anchorEl.contains(e.target)) return;
    close();
  };
  setTimeout(() => document.addEventListener("mousedown", outside, true), 0);

  cancel.onclick = close;
  apply.onclick  = () => {
    const v = (input.value || "").toLowerCase();
    close();
    onApply(v);
  };
}

// Persist a color change against the backend meta_patch endpoint.
// Returns true on success, false if revert (network/server error).
async function persistColorChange(tab, level, newHex) {
  const name = VIEWER.meta?.name;
  if (!name) return false;
  let body;
  if (tab.kind === "cell_type") {
    body = { cell_type_colors: { [level]: newHex } };
  } else {
    body = { extra_categorical: [{ name: tab.obsField, colors: { [level]: newHex } }] };
  }
  try {
    await apiJSON(`/api/datasets/${encodeURIComponent(name)}/meta_patch`, body);
    // Mirror into VIEWER.meta so a re-mount sees the change.
    if (tab.kind === "cell_type") {
      VIEWER.meta.cell_type_colors = VIEWER.meta.cell_type_colors || {};
      VIEWER.meta.cell_type_colors[level] = newHex;
    } else {
      const ec = (VIEWER.meta.extra_categorical || []).find(c => c.name === tab.obsField);
      if (ec) { ec.colors = ec.colors || {}; ec.colors[level] = newHex; }
    }
    VIEWER.toast?.("Color saved", "ok");
    return true;
  } catch (e) {
    console.error("meta_patch (colors) failed:", e);
    VIEWER.toast?.("Color change not saved — reverted", "err");
    return false;
  }
}

// -------------------------------------------------------------------------
// Inline label rename
// -------------------------------------------------------------------------
function beginRename(li, labelEl, oldName, onCommit) {
  const input = document.createElement("input");
  input.type = "text";
  input.className = "label-edit";
  input.value = oldName;
  labelEl.replaceWith(input);
  // Keep a back-pointer so we can restore on cancel.
  input._labelEl = labelEl;
  input.focus(); input.select();

  let done = false;
  const restore = () => {
    if (done) return; done = true;
    input.replaceWith(labelEl);
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); commit(); }
    else if (e.key === "Escape") { e.preventDefault(); labelEl.textContent = oldName; restore(); }
  });
  input.addEventListener("blur", () => commit());

  function commit() {
    if (done) return;
    const v = (input.value || "").trim();
    if (!v || v === oldName) { labelEl.textContent = oldName; restore(); return; }
    labelEl.textContent = v;
    restore();
    onCommit(v);
  }
}

// `okMessage` exists so the undo path (which posts the exact inverse remap —
// see pvOfferRowUndo) can report itself as an undo instead of a second save.
async function persistLabelRename(tab, oldName, newName, okMessage = "Label saved") {
  const name = VIEWER.meta?.name;
  if (!name) return false;
  let body;
  if (tab.kind === "cell_type") {
    body = { cell_type_labels: { [oldName]: newName } };
  } else {
    body = { extra_categorical: [{ name: tab.obsField, labels: { [oldName]: newName } }] };
  }
  try {
    await apiJSON(`/api/datasets/${encodeURIComponent(name)}/meta_patch`, body);
    VIEWER.toast?.(okMessage, "ok");
    return true;
  } catch (e) {
    console.error("meta_patch (labels) failed:", e);
    VIEWER.toast?.("Rename not saved — reverted", "err");
    return false;
  }
}

async function persistObsmChannelRename(matrixName, oldName, newName, okMessage = "Channel renamed") {
  const name = VIEWER.meta?.name;
  if (!name) return false;
  const body = { obsm_channels: [{ name: matrixName, labels: { [oldName]: newName } }] };
  try {
    await apiJSON(`/api/datasets/${encodeURIComponent(name)}/meta_patch`, body);
    VIEWER.toast?.(okMessage, "ok");
    return true;
  } catch (e) {
    console.error("meta_patch (obsm channel) failed:", e);
    VIEWER.toast?.("Rename not saved — reverted", "err");
    return false;
  }
}

// Keep VIEWER.meta consistent after an in-place rename (covers Stats etc.).
function syncRenameInMeta(tab, oldName, newName) {
  if (tab.kind === "cell_type") {
    const ct = VIEWER.meta.cell_types || [];
    const i = ct.indexOf(oldName);
    if (i >= 0) ct[i] = newName;
    const colors = VIEWER.meta.cell_type_colors;
    if (colors && colors[oldName] !== undefined) {
      colors[newName] = colors[oldName];
      delete colors[oldName];
    }
  } else {
    const ec = (VIEWER.meta.extra_categorical || []).find(c => c.name === tab.obsField);
    if (ec) {
      const i = (ec.levels || []).indexOf(oldName);
      if (i >= 0) ec.levels[i] = newName;
      if (ec.colors && ec.colors[oldName] !== undefined) {
        ec.colors[newName] = ec.colors[oldName];
        delete ec.colors[oldName];
      }
    }
  }
}

// -------------------------------------------------------------------------
// Niche / custom categorical helpers
//
// Niches: convert.py flags niche columns with is_niche=true so we don't
// need to regex on the source name (a regex is the fallback for datasets
// without the flag). All matching columns are
// returned — the Niches tab presents a picker so the user can flip
// between coarse / medium / fine resolutions.
//
// Custom cats: shown in the Cats tab ONLY when at least one extra cat
// is explicitly user-added (is_user_custom=true). Default datasets see
// no Cats tab and avoid the corresponding DOM/legend cost.
// -------------------------------------------------------------------------
// The niche fields in the order the Niches tab offers them as resolutions:
// with a usable niche hierarchy (HIERARCHY.model: every level is itself a niche
// field) its levels lead, coarse -> fine, then the other niche fields in their
// own order. THE one definition: the Niches tab's Resolution picker and the
// Marker Dot Plot's Resolution both read it. Returns { list, hModel,
// hierFields }; hModel is null (and hierFields empty) when there is no usable
// hierarchy, and then `list` is `cats` unchanged.
function orderNicheCats(meta, cats) {
  let hModel = typeof HIERARCHY !== "undefined" ? HIERARCHY.model(meta, "niches") : null;
  const hierFields = hModel ? [...hModel.levels.map(l => l.field), hModel.leaf.field] : [];
  if (hModel && !hierFields.every(f => cats.some(c => c.name === f))) return { list: cats, hModel: null, hierFields: [] };
  const list = hModel
    ? [...hierFields.map(f => cats.find(c => c.name === f)),
       ...cats.filter(c => !hierFields.includes(c.name))]
    : cats;
  return { list, hModel, hierFields };
}

function findNicheCats(meta) {
  const re = /niche|neighborhood|nbhd|hood/i;
  const cats = (meta.extra_categorical || []).filter(c => c.name !== "cell_type_idx");
  const out = [];
  for (const c of cats) {
    if (c.is_niche === true) { out.push(c); continue; }
    // Regex fallback for datasets without is_niche.
    if (c.is_niche === undefined &&
        (re.test(c.name || "") || re.test(c.source_obs || ""))) out.push(c);
  }
  return out;
}
// levelsEqual / hasTwoDistinctNonMissing are the strict per-cell checks used by
// the Alluvial final-usability gate (getAlluvialDescriptors). They are
// deliberately NOT applied to the Cats tab, which uses the looser findCustomCats
// discovery below.
function levelsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Returns true when the loaded field array for `c` contains at least two
// DISTINCT non-missing encoded values. Bounded early-exit scan: stops as soon
// as a second distinct value is seen, so it is cheap even on multi-million-cell
// arrays. Returns false when the array is absent/empty (caller already checks
// existence, but this stays self-contained).
function hasTwoDistinctNonMissing(arr, missing) {
  if (!arr || !arr.length) return false;
  let first = null;
  for (let i = 0; i < arr.length; i++) {
    const v = arr[i];
    if (v === missing) continue;
    if (first === null) { first = v; continue; }
    if (v !== first) return true;
  }
  return false;
}

// -------------------------------------------------------------------------
// Cats-tab discovery. An extra_categorical entry is a custom categorical when
// it is (1) not the primary encoded cell-type field (cell_type_idx), (2) not a
// niche (those belong to the Niches tab), and (3) explicitly user-added
// (is_user_custom === true). Deliberately metadata-only and less restrictive
// than the Alluvial gate: it does NOT require a loaded field array, a minimum
// number of levels, or >= 2 distinct non-missing values — the stricter
// per-cell usability rules apply to the Alluvial Map only (see
// getAlluvialDescriptors), never to Cats-tab visibility/rendering.
function findCustomCats(meta) {
  const niches = new Set(findNicheCats(meta).map(c => c.name));
  return (meta.extra_categorical || []).filter(c =>
    c.name !== "cell_type_idx" &&
    !niches.has(c.name) &&
    c.is_user_custom === true
  );
}

// -------------------------------------------------------------------------
// Shared categorical-descriptor discovery — the ONE place that enumerates
// every concrete categorical grouping/coloring option available for the
// CURRENT dataset: Cell Types (if valid), every valid Niche resolution, and
// every valid Cats field. Deliberately reuses findNicheCats/findCustomCats
// above — the SAME functions the Niches/Cats tabs themselves use to decide
// what's available — so this never introduces a second, independently-
// drifting definition of "what counts as a Niche/Cats field." The shape
// mirrors (without replacing) violin.js's own VIOLIN_GROUPING_PROVIDERS
// descriptors; this is currently consumed by the 3D Section Series'
// "Analyze by" control (sections.js) — extend HERE first if a third
// consumer needs the same discovery/activation logic, rather than writing
// a parallel definition elsewhere.
//
// Each descriptor additionally carries `sourceTab` (the PointillViz tab id
// to activate: "types" | "niches" | "cats") and `tabFieldName` (for niches/
// cats: the exact extra_categorical field name to select WITHIN that tab;
// null for cell_types, which has only one field) — enough for a caller to
// both compute composition/colors locally AND drive the existing tab/paint
// pathway to bring the main viewer into sync, without recomputing colors
// independently (see sections.js's _activateDescriptorTab).
function getCategoricalDescriptors(meta, fields) {
  const out = [];
  if (meta && meta.cell_types && meta.cell_types.length && fields && fields.cell_type_idx) {
    // With a cell-type hierarchy, each coarser level is a grouping of its own,
    // after the finest one, coarse -> fine: per-cell codes derived from
    // cell_type_idx (HIERARCHY.addLevelFields). `level` is the level's index
    // (null for the finest) and `levelLabel` its name, for level pickers.
    const model = typeof HIERARCHY !== "undefined" ? HIERARCHY.model(meta, "cell_types") : null;
    out.push({
      key: "cell_types", family: "cell_types", field: "cell_type_idx",
      fieldLabel: "Cell Types", buttonLabel: "Cell Types",
      levels: meta.cell_types, colors: meta.cell_type_colors || {},
      missingValue: meta.cell_type_missing_idx ?? 255,
      sourceObs: meta.celltype_obs || null,
      sourceTab: "types", tabFieldName: null,
      level: null, levelLabel: model ? HIERARCHY.levelName(model, model.depth) : null,
    });
    if (model) {
      for (const L of HIERARCHY.addLevelFields(meta, fields)) {
        if (!fields[L.field]) continue;
        out.push({
          key: `cell_types:${L.field}`, family: "cell_types", field: L.field,
          fieldLabel: `Cell Types (${L.name})`, buttonLabel: `Cell Types (${L.name})`,
          levels: L.labels, colors: L.colors, missingValue: L.missing,
          sourceObs: L.sourceObs, sourceTab: "types", tabFieldName: null,
          level: L.k, levelLabel: L.name,
        });
      }
    }
  }
  const niches = (findNicheCats(meta) || []).filter(c => fields && fields[c.name] && c.levels && c.levels.length);
  for (const c of niches) {
    const displayLabel = humanizeObsLabel(c.source_obs || c.name);
    out.push({
      key: `niches:${c.name}`, family: "niches", field: c.name,
      fieldLabel: niches.length > 1 ? `Niches (${displayLabel})` : "Niches",
      buttonLabel: displayLabel,
      levels: c.levels, colors: c.colors || {},
      missingValue: c.missing_idx ?? 255, sourceObs: c.source_obs || null,
      sourceTab: "niches", tabFieldName: c.name,
    });
  }
  const cats = (findCustomCats(meta) || []).filter(c => fields && fields[c.name] && c.levels && c.levels.length);
  for (const c of cats) {
    out.push({
      key: `cats:${c.name}`, family: "cats", field: c.name,
      fieldLabel: c.source_obs || c.name,
      buttonLabel: c.source_obs || c.name,
      levels: c.levels, colors: c.colors || {},
      missingValue: c.missing_idx ?? 255, sourceObs: c.source_obs || null,
      sourceTab: "cats", tabFieldName: c.name,
    });
  }
  return out;
}

// The descriptor of getCategoricalDescriptors() whose `key` is `key`
// ("cell_types", "cell_types:<level field>", "niches:<field>", "cats:<field>"),
// or null when the current dataset has no such usable field. The Marker Dot
// Plot's "Group by" keeps a descriptor KEY across renders and resolves it
// through here, so it never carries a copy of a descriptor that a dataset
// switch could leave stale.
function categoricalDescriptorFor(meta, fields, key) {
  return (getCategoricalDescriptors(meta, fields) || []).find(d => d.key === key) || null;
}

// -------------------------------------------------------------------------
// Extends getCategoricalDescriptors() with a Section-identity descriptor —
// used ONLY by the Alluvial Plot (Stats tab; see alluvial.js). Deliberately
// does NOT modify getCategoricalDescriptors() itself, so its other consumers
// (Section Series' Analyze-by, etc.) never get a Section option they have no
// use for. Reuses meta.section_levels/
// fields.section_idx, the SAME fields the Stats tab's own Section-
// comparison block and viewer.js's Layout popover already read — never a
// second definition of what a "Section" is. Colors reuse paletteForN(), the
// SAME deterministic per-index palette generator Section coloring already
// uses elsewhere (Layout popover, Section comparison) — never a new
// palette. Every cell always belongs to exactly one section, so there is no
// realistic "missing" case, but missingValue still follows the same 255
// sentinel convention as every other descriptor for consistency.
// -------------------------------------------------------------------------
function getAlluvialDescriptors(meta, fields) {
  const out = getCategoricalDescriptors(meta, fields) || [];
  const levels = meta && meta.section_levels || [];
  if (levels.length > 1 && fields && fields.section_idx) {
    const palette = (typeof paletteForN === "function") ? paletteForN(levels.length) : [];
    const colors = {};
    levels.forEach((lvl, i) => { colors[lvl] = palette[i] || "#888"; });
    out.push({
      key: "section", family: "section", field: "section_idx",
      fieldLabel: "Section", buttonLabel: "Section",
      levels, colors,
      missingValue: 255, sourceObs: meta.section_obs || null,
      sourceTab: null, tabFieldName: null,
    });
  }
  // Final usability gate — the ONE place that decides which categorical
  // annotation fields are genuine Alluvial inputs, and therefore (via
  // alluvial.js's _availableDescriptors) the single source of truth for the
  // section's visibility, its selectors, Compute-button eligibility AND the
  // cross-table calculation. The Cats family entered via the looser
  // findCustomCats discovery upstream; this gate independently re-checks EVERY
  // family (cell_types / niches / cats / section) so a degenerate cell-type/
  // niche/section/single-value cat field cannot inflate the count. Applied
  // here (Alluvial-only) and
  // NOT in getCategoricalDescriptors, so the Section-Series "Analyze by"
  // consumer keeps its less strict behavior.
  //   1. per-cell array loaded;
  //   2. array length matches the dataset (when the cell count is known);
  //   4. >= 2 usable metadata levels;
  //   3. >= 2 distinct non-missing encoded values in the actual array;
  //   5/6. not an element-wise duplicate of an already-kept field — this is
  //        the single place duplicate/aliased annotations are collapsed, so a
  //        cell-type mirror cannot appear as a false second Alluvial category.
  const nCells = (meta && Number.isFinite(meta.n_cells) && meta.n_cells > 0)
    ? meta.n_cells
    : ((fields && fields.cell_type_idx && fields.cell_type_idx.length) || null);
  const kept = [];
  for (const d of out) {
    const arr = fields && fields[d.field];
    if (!arr || !arr.length) continue;                        // (1)
    if (nCells != null && arr.length !== nCells) continue;    // (2)
    if (!d.levels || d.levels.length < 2) continue;           // (4)
    if (!hasTwoDistinctNonMissing(arr, d.missingValue ?? 255)) continue; // (3)
    // (5/6) drop if element-wise identical to a field already kept. Cheap
    // gate first (same length + deep-equal level lists), then a bounded
    // element-wise scan with early-exit on the first differing cell, so
    // non-duplicates (which differ somewhere) return fast.
    const isDup = kept.some(k => {
      const kArr = fields[k.field];
      if (!kArr || kArr.length !== arr.length) return false;
      if (!levelsEqual(k.levels, d.levels)) return false;
      for (let i = 0; i < arr.length; i++) if (arr[i] !== kArr[i]) return false;
      return true;
    });
    if (isDup) continue;
    kept.push(d);
  }
  return kept;
}

// -------------------------------------------------------------------------
// Shared canvas-flash helper.
// Briefly recolor the viewer canvas to highlight only the given categories
// of ONE categorical field, then restore the prior paint after `ms`
// milliseconds. `desc` is a getCategoricalDescriptors()-shaped descriptor
// ({field, levels, colors}): the per-cell array is ctx.fields[desc.field],
// a wanted cell is painted in its level's colour, every other cell is dimmed.
// flashCellType below is the cell-type case of this — the Markers dot plot
// (row-label / profile click, for cell types AND niches), the Colocalization
// heatmap and the Niche Enrichment plot all end up here.
// -------------------------------------------------------------------------
function flashCategory(ctx, desc, levelIdxList, ms = 1400) {
  const arr = desc && desc.field ? ctx.fields?.[desc.field] : null;
  if (!arr) return;
  const want = new Set(levelIdxList);
  const colorsMap = desc.colors || {};
  const palette = (desc.levels || []).map(t =>
    colorsMap[t] ? hexToRgb(colorsMap[t]) : [136, 136, 136]);
  // The transient paint's id: "flash:celltype" for cell types, "flash:<field>"
  // for any other field, so two flashes of different fields never confuse
  // each other's restore.
  const paintId = desc.field === "cell_type_idx" ? "flash:celltype" : `flash:${desc.field}`;
  const prevPaintFn = VIEWER.paintFn;
  const prevPaintTab = VIEWER.paintTabId;
  const fn = (i) => {
    const v = arr[i];
    if (want.has(v)) {
      const c = palette[v] || [255, 255, 255];
      return [c[0], c[1], c[2], 240];
    }
    return [30, 30, 40, 35];
  };
  VIEWER.setPaint(paintId, fn);
  setTimeout(() => {
    if (VIEWER.paintTabId === paintId) {
      VIEWER.paintFn = prevPaintFn;
      VIEWER.paintTabId = prevPaintTab;
      VIEWER.paintHash++;
      VIEWER.repaint();
      TABS.markPainting(prevPaintTab);
    }
  }, ms);
}

// The cell-type flash: flashCategory over cell_type_idx with the dataset's
// cell-type levels and colours — the same field, levels and colours the
// "cell_types" descriptor of getCategoricalDescriptors carries, taken from
// meta directly so a call needs no descriptor list.
function flashCellType(ctx, typeIdxList, ms = 1400) {
  flashCategory(ctx, {
    key: "cell_types", field: "cell_type_idx",
    levels: ctx.meta.cell_types || [], colors: ctx.meta.cell_type_colors || {},
  }, typeIdxList, ms);
}

// =========================================================================
// TAB: Cell types
// Three sub-modes: `Cells` (categorical legend), `Density` (2D only: the
// smoothed spatial density of the cells of the types the legend shows, drawn
// as the Genes tab draws a gene's) and `Markers` (per-(type, gene) dot plot).
// In the Markers panel, rows are every cell type (counts > 0, sorted by
// count desc) and columns are a user-curated list of genes. Only genes the
// user explicitly adds (via the search box or the "Top markers" preset) are
// fetched, in parallel batches via Promise.all — no upfront scan of every
// gene.
// =========================================================================
TABS.register({
  id: "types", icon: "cell_tower", label: "Types",
  priority: 10,
  _mode: "cells",          // "cells" | "density" | "markers"
  // The Density colormap (a GENE_CMAP id) and smoothing radius in screen
  // pixels, this tab's own as GENE_CMAP and VIEWER.geneDensity.radiusPixels
  // are the Genes tab's. The radius starts from the dataset-aware default.
  _densityCmap: null,
  _densityRadius: null,    // { dataset, px }
  visible(meta) { return meta.cell_types && meta.cell_types.length > 0; },
  // Optional hook read by VIEWER.describePaint(). This tab is a wrapper around
  // a categorical sub-tab that does the painting, so the question is passed to
  // whoever actually painted rather than answered twice.
  paintDescription() {
    if (this._densityShowing()) return "Cell-type density";
    return (this._inner && this._inner.paintDescription)
      ? this._inner.paintDescription() : "Cell Types";
  },
  _densityShowing() {
    return this._mode === "density" && !!VIEWER.density && !!VIEWER.geneDensity.category;
  },
  _densityCmapId() {
    return this._densityCmap && GENE_CMAP.has(this._densityCmap) ? this._densityCmap : GENE_CMAP.DEFAULT;
  },
  // Density is drawn from these cells: the field the legend paints, the
  // legend's visible set, and the radius and colormap chosen here.
  _enterDensity(ctx) {
    VIEWER.setCategoryDensity({
      field: "cell_type_idx",
      setKey: this.id,
      missing: ctx.meta.cell_type_missing_idx ?? 255,
      cmap: this._densityCmapId(),
      radiusPixels: this._densityRadius ? this._densityRadius.px : 0,
    });
    VIEWER.density = true;
    VIEWER._scSync?.();
    this._renderDensityBar();
  },
  // Density is a dedicated layer type: leaving this tab (TABS.activate), or a
  // paint taking over (viewerControl), restores the standard point renderer.
  // `_mode` stays, so returning to the tab draws the density again.
  _deactivateViewMode() {
    if (!VIEWER.geneDensity.category) return;
    VIEWER.clearCategoryDensity();
    if (VIEWER.density) {
      VIEWER.density = false;
      VIEWER._scSync?.();
    }
    VIEWER.repaint();
  },
  _renderDensityBar() {
    const host = document.querySelector("#tab-panel-types .types-density-cb");
    if (!host) return;
    host.innerHTML = colorbarHTML("", "low", "high", "Smoothed cell density",
                                  GENE_CMAP.cssGradient(this._densityCmapId()));
  },
  hasMarkerDotPlot(ctx) {
    return !!(ctx && ctx.meta && ctx.meta.cell_types && ctx.meta.cell_types.length
      && ctx.fields && ctx.fields.cell_type_idx
      && ctx.geneIndex && ctx.geneIndex.genes && ctx.geneIndex.genes.length);
  },
  // The cell-type hierarchy, when the dataset was imported with one (see
  // HIERARCHY.model). Kept on the module per dataset, so a rebuild — an atlas
  // recomposition — keeps the level being painted and the groups left open.
  // Painting starts at the coarsest level: the collapsed tree and the canvas
  // then show the same few groups.
  _hierarchyFor(ctx) {
    const model = typeof HIERARCHY !== "undefined" ? HIERARCHY.model(ctx.meta, "cell_types") : null;
    if (!model) { this._hierarchy = null; return null; }
    const prev = this._hierarchy && this._hierarchy.dataset === ctx.meta.name ? this._hierarchy : null;
    this._hierarchy = {
      dataset: ctx.meta.name, model, title: "Cell-type hierarchy", colorByControl: true,
      colorBy: prev ? Math.min(prev.colorBy, model.depth) : 0,
      expanded: prev ? prev.expanded : new Set(),
    };
    return this._hierarchy;
  },
  // The cell-type level the canvas is painted by, as getCategoricalDescriptors
  // numbers it: a hierarchy level (0 the coarsest), or null for the finest
  // (always null without a hierarchy).
  paintLevel() {
    const H = this._inner && this._inner._hier ? this._inner._hier() : null;
    if (!H) return null;
    const k = this._inner._colorBy();
    return Number.isInteger(k) && k < H.model.depth ? k : null;
  },
  // Paint by level `k` (null: the finest) through the Color by control itself,
  // so the tree, the dendrogram and the canvas move together. False when the
  // panel or the hierarchy is not there.
  setPaintLevel(k) {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const sel = panel && panel.querySelector(".pv-hier-colorby-select");
    const H = this._inner && this._inner._hier ? this._inner._hier() : null;
    if (!sel || !H) return false;
    const want = String(Number.isInteger(k) && k < H.model.depth ? k : H.model.depth);
    if (sel.value !== want) {
      sel.value = want;
      sel.dispatchEvent(new Event("change"));
    }
    return true;
  },
  // Screenshot legend: the density's colour bar while Density draws the
  // canvas, the groups while a coarser hierarchy level paints it (else null).
  legendDescriptor() {
    if (this._densityShowing()) {
      const stops = [];
      for (let k = 0; k <= 32; k++) {
        const c = GENE_CMAP.color(k / 32, this._densityCmapId());
        stops.push([c[0] | 0, c[1] | 0, c[2] | 0]);
      }
      return { kind: "bar", title: "Cell-type density", stops, range: null };
    }
    return (this._mode === "cells" && this._inner && this._inner.legendDescriptor)
      ? this._inner.legendDescriptor() : null;
  },
  build(panel, ctx) {
    const hasDensity = ctx.meta.spatial?.mode === "2d";
    if (hasDensity && (!this._densityRadius || this._densityRadius.dataset !== ctx.meta.name)) {
      this._densityRadius = { dataset: ctx.meta.name, px: VIEWER._geneDensityAutoRadiusPixels() };
    }
    panel.innerHTML = `
      ${panelHead("Cell types", ctx.meta.celltype_obs ? `obs.${ctx.meta.celltype_obs}` : "")}
      <div class="panel-actions" style="gap:4px">
        <button class="btn-mini mode-cells active" aria-pressed="true">Cells</button>
        ${hasDensity ? `<button class="btn-mini mode-density" aria-pressed="false"
          aria-label="Show the smoothed spatial density of the cell types shown in the legend"
          title="Smoothed spatial density of the cells of the cell types shown in the legend.">Density</button>` : ""}
        <button class="btn-mini mode-markers" aria-pressed="false">Markers</button>
      </div>
      ${hasDensity ? `<div class="panel-section types-density" style="display:none">
        ${geneCmapRowHTML({ id: "types-density-cmap", aria: "Cell-type density colormap", cls: "types-density-cmap" })}
        <div class="types-density-cb"></div>
        <div class="gene-density-controls">
          <div class="gene-density-label-row">
            <label for="types-density-radius">Smoothing radius</label>
            <output class="gene-density-radius-value" for="types-density-radius">—</output>
          </div>
          <input id="types-density-radius" class="gene-density-radius" type="range"
                 min="5" max="100" step="1"
                 aria-label="Cell-type density smoothing radius">
        </div>
        <p class="muted" style="font-size:var(--fs-11); margin:2px 0 4px">The cells of the cell types shown in the legend. Click a type to show or hide it.</p>
      </div>` : ""}
      <div class="cells-mode">
        <div class="sub-panel"></div>
      </div>
      <!-- Marker Dot Plot — built entirely by MARKER_DOTPLOT.mount() (see
           frontend/js/markerdotplot.js); this placeholder is only the sub-mode
           host and the element the Cells/Markers switch shows and hides. -->
      <div class="markers-mode" style="display:none"></div>`;

    // ---- Cells (legend) ---------------------------------------------------
    const sub = makeCategoricalTab({
      id: this.id, icon: this.icon, label: "Cell types",
      fieldKey: "cell_type_idx",
      levels: ctx.meta.cell_types,
      colors: ctx.meta.cell_type_colors,
      missing: ctx.meta.cell_type_missing_idx ?? 255,
      sourceObs: ctx.meta.celltype_obs,
      showSourceObsInHeader: false,
      filterPlaceholder: "Search cell types…",
      kind: "cell_type",
      fieldLabel: "Cell Types",
      focusListenerKey: this.id,
      hierarchy: this._hierarchyFor(ctx),
      onLabelRenamed: () => {
        // Row labels and the left gutter of the dot plot are both derived from
        // the current cell-type names, so a successful rename must invalidate
        // its cached canvas geometry even while that sub-mode is hidden.
        if (typeof MARKER_DOTPLOT !== "undefined") MARKER_DOTPLOT.onCellTypesRenamed(ctx);
      },
    });
    this._inner = sub;
    sub.build(panel.querySelector(".cells-mode .sub-panel"), ctx);

    // ---- Markers (dot plot) ----------------------------------------------
    // A dedicated module (frontend/js/markerdotplot.js) owning its markup,
    // controls, gene selection, per-gene cache, canvas renderer and tooltip.
    // Mounted only when the dataset can actually produce a dot plot.
    const dotHost = panel.querySelector(".markers-mode");
    if (dotHost && typeof MARKER_DOTPLOT !== "undefined" && this.hasMarkerDotPlot(ctx)) {
      MARKER_DOTPLOT.mount(dotHost, ctx);
    }

    // ---- Density (2D) ------------------------------------------------------
    // The legend above stays the selection: the density counts every visible
    // cell of the types it shows, read live on each repaint (viewer.js
    // _buildCategoryDensityWeights), so a row click needs no wiring here.
    const densityHost = panel.querySelector(".types-density");
    if (densityHost) {
      const cmapSel = densityHost.querySelector(".types-density-cmap");
      cmapSel.value = this._densityCmapId();
      cmapSel.onchange = () => {
        this._densityCmap = GENE_CMAP.has(cmapSel.value) ? cmapSel.value : null;
        cmapSel.value = this._densityCmapId();
        if (VIEWER.geneDensity.category) {
          VIEWER.geneDensity.category.cmap = this._densityCmapId();
          VIEWER.repaint();
        }
        this._renderDensityBar();
      };
      const radius = densityHost.querySelector(".gene-density-radius");
      const radiusValue = densityHost.querySelector(".gene-density-radius-value");
      const syncRadius = () => {
        const px = Math.max(5, Math.min(100, Math.round(this._densityRadius.px || 5)));
        radius.value = String(px);
        radiusValue.textContent = `${px} px`;
        radius.setAttribute("aria-valuetext", `${px} pixels`);
      };
      syncRadius();
      radius.oninput = () => {
        this._densityRadius.px = Number(radius.value);
        syncRadius();
        if (VIEWER.geneDensity.category) {
          VIEWER.geneDensity.category.radiusPixels = this._densityRadius.px;
          VIEWER.repaint();
        }
      };
    }

    // ---- Mode switcher ---------------------------------------------------
    const modeBtns = hasDensity ? ["cells", "density", "markers"] : ["cells", "markers"];
    const showMode = (m) => {
      if (!modeBtns.includes(m)) m = "cells";
      this._mode = m;
      modeBtns.forEach(x => {
        const on = x === m;
        const btn = panel.querySelector(`.mode-${x}`);
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      const legendShown = m === "cells" || m === "density";
      panel.querySelector(".cells-mode").style.display = legendShown ? "" : "none";
      panel.querySelector(".markers-mode").style.display = m === "markers" ? "" : "none";
      if (densityHost) densityHost.style.display = m === "density" ? "" : "none";
      if (m === "density") this._enterDensity(ctx);
      else this._deactivateViewMode();
      if (legendShown) {
        if (this._inner && this._inner._setPaint) this._inner._setPaint();
      } else if (typeof MARKER_DOTPLOT !== "undefined") {
        // Re-render whatever is currently selected (no fetch if cached)
        MARKER_DOTPLOT.onShow(ctx);
      }
    };
    modeBtns.forEach(m => panel.querySelector(`.mode-${m}`).onclick = () => showMode(m));
    // Kept so other code switches the mode through this same path (the
    // Assistant's cell-type paint asks for Cells). Reassigned on every build.
    this._showMode = showMode;
    showMode("cells");
  },
  onActivate(ctx) {
    if (this._mode === "density" && ctx.meta.spatial?.mode === "2d") this._enterDensity(ctx);
    if ((this._mode === "cells" || this._mode === "density") && this._inner) {
      this._inner.onActivate(ctx);
    }
  },
  hover(i, ctx) { return this._inner ? this._inner.hover(i, ctx) : ""; },

});

// =========================================================================
// TAB: Niches — multi-resolution picker (coarse / medium / fine / etc.)
// One picker dropdown if more than one niche column exists; otherwise
// renders a single categorical legend like Types.
//
// A sub-mode toggle `Cells` / `Enrichment` lets the user
// switch between the legend (default) and a per-(niche, cell-type) log₂
// fold-enrichment heatmap rendered on Canvas2D.
// =========================================================================
TABS.register({
  id: "niches", icon: "hub", label: "Niches",
  priority: 20,
  _current: null,             // current legend (categorical sub-tab)
  // Optional hook read by VIEWER.describePaint(). A wrapper around per-field
  // categorical sub-tabs — the sub-tab that painted knows which field it was.
  paintDescription() {
    return (this._current && this._current.paintDescription)
      ? this._current.paintDescription() : "Niches";
  },
  _currentField: null,        // name of the active niche field
  _mode: "cells",             // "cells" | "enrichment"
  visible(meta) { return findNicheCats(meta).length > 0; },
  _usableEnrichmentNiches(ctx) {
    if (!ctx || !ctx.meta || !ctx.fields) return [];
    const n = ctx.meta.n_cells || 0;
    const typeArr = ctx.fields.cell_type_idx;
    if (!(ctx.meta.cell_types || []).length || !typeArr || typeArr.length !== n) return [];
    return findNicheCats(ctx.meta).filter(c => {
      const arr = ctx.fields[c.name];
      return !!(arr && arr.length === n && (c.levels || []).length);
    });
  },
  hasEnrichment(ctx) {
    return this._usableEnrichmentNiches(ctx).length > 0;
  },
  build(panel, ctx) {
    const found = findNicheCats(ctx.meta);
    if (!found.length) { panel.innerHTML = `<p class="muted">No niche-like field.</p>`; return; }
    // A niche hierarchy (HIERARCHY.model): its levels lead the Resolution
    // picker, coarse -> fine, and picking any of them shows the whole tree
    // painted at that level. The tree has the same "Color by" as the cell types'
    // (it and the picker always show the same level).
    // Niche fields outside the hierarchy follow, with the flat legend.
    const { list: nList, hModel, hierFields } = orderNicheCats(ctx.meta, found);
    if (hModel && !(this._hierExpanded && this._hierExpanded.dataset === ctx.meta.name)) {
      this._hierExpanded = { dataset: ctx.meta.name, set: new Set() };
    }

    // Build the panel scaffold: sub-mode buttons + a picker (if multiple
    // resolutions) + a sub-panel host (cells-mode legend) + a heatmap host.
    const showResPicker = nList.length > 1;
    panel.innerHTML = `
      ${panelHead("Niches", showResPicker ? `${nList.length} resolutions` : "")}
      <div class="panel-actions" style="gap:4px">
        <button class="btn-mini mode-cells active" aria-pressed="true">Cells</button>
        <button class="btn-mini mode-enrichment" aria-pressed="false">Enrichment</button>
      </div>
      ${showResPicker ? `
      <label class="niche-pick-lbl">Resolution
        <select class="input niche-pick pv-flat-select"></select>
      </label>` : ""}
      <div class="cells-mode">
        <div class="sub-panel"></div>
      </div>
      <!-- Niche Enrichment Plot — built entirely by NICHE_ENRICHMENT.mount()
           (see frontend/js/nicheenrichment.js); this placeholder is only the
           sub-mode host and the element the Cells/Enrichment switch shows and
           hides. -->
      <div class="enrichment-mode" style="display:none">
        <div class="enrichment-host"></div>
      </div>`;

    // The ONE way a resolution is chosen: from the Resolution picker, or — with
    // a hierarchy — from the tree's own "Color by" (same levels, same order),
    // which then shows the same value in the picker.
    const pickResolution = (name) => {
      this._currentField = name;
      const picker = panel.querySelector(".niche-pick");
      if (picker && picker.value !== name) picker.value = name;
      rebuildCells();
      // The drawn plot belongs to the previous resolution — drop it so the
      // next show() redraws for the new one.
      if (typeof NICHE_ENRICHMENT !== "undefined") NICHE_ENRICHMENT.invalidate();
      rebuildEnrichment();
    };

    // Populate niche resolution dropdown if needed.
    if (showResPicker) {
      const sel = panel.querySelector(".niche-pick");
      nList.forEach(c => {
        const o = document.createElement("option");
        o.value = c.name;
        o.textContent = humanizeObsLabel(c.source_obs || c.name);
        o.title = technicalObsLabel(c.source_obs || c.name);
        sel.appendChild(o);
      });
      sel.onchange = () => pickResolution(sel.value);
      this._currentField = nList[0].name;
    } else {
      this._currentField = nList[0].name;
    }

    const subHost = panel.querySelector(".cells-mode .sub-panel");
    const enrHost = panel.querySelector(".enrichment-host");

    // ----- Cells (legend) sub-mode ---------------------------------------
    const rebuildCells = () => {
      const c = nList.find(x => x.name === this._currentField);
      if (!c) return;
      const displayLabel = humanizeObsLabel(c.source_obs || c.name);
      // In the hierarchy, the rows are always its finest niches (the leaves)
      // and `c` is only the level the canvas is painted by.
      const k = hierFields.indexOf(c.name);
      const leafField = hModel && k >= 0 ? nList.find(x => x.name === hModel.leaf.field) : null;
      const shown = leafField || c;
      const hierarchy = leafField ? {
        model: hModel, colorBy: k, colorByControl: true,
        onColorBy: (lvl) => pickResolution(hierFields[lvl]),
        title: "Niche hierarchy", expanded: this._hierExpanded.set,
      } : null;
      const inner = makeCategoricalTab({
        id: showResPicker ? `niches:${c.name}` : this.id,
        icon: "hub", label: displayLabel,
        fieldKey: shown.name, levels: shown.levels, colors: shown.colors,
        missing: shown.missing_idx ?? 255,
        sourceObs: shown.source_obs,
        showSourceObsInHeader: false,
        filterPlaceholder: "Search niches…",
        kind: "extra_cat",
        obsField: shown.name,
        hierarchy,
        // Disambiguates WHICH resolution a pinned Niche focus refers to
        // (only needed when more than one resolution exists) — e.g. "Niches
        // (niche_res_0.5): Niche 3" in the header chip, so switching the
        // visible resolution later never leaves the pinned population's
        // origin ambiguous. focusListenerKey stays "niches" (this.id, the
        // STABLE outer tab id) regardless of resolution, so switching
        // resolutions replaces the same listener instead of accumulating
        // one per resolution ever visited. In the hierarchy a pin holds
        // leaves, so it names the leaf field whatever level is painting.
        fieldLabel: nList.length > 1
          ? `Niches (${humanizeObsLabel(shown.source_obs || shown.name)})` : "Niches",
        focusListenerKey: this.id,
      });
      this._current = inner;
      subHost.innerHTML = ""; inner.build(subHost, ctx);
      const innerHead = subHost.querySelector(".panel-head");
      if (innerHead) innerHead.title = technicalObsLabel(c.source_obs || c.name);
    };

    // ----- Enrichment sub-mode --------------------------------------------
    // A dedicated module (frontend/js/nicheenrichment.js) owning its markup,
    // the log2 fold-enrichment computation and its cache, the canvas renderer,
    // the tooltip and the click interactions. Mounted once here; show() then
    // draws for whichever niche resolution is currently selected and is a
    // no-op when that field is already on screen.
    if (typeof NICHE_ENRICHMENT !== "undefined") NICHE_ENRICHMENT.mount(enrHost, ctx);
    const rebuildEnrichment = () => {
      if (typeof NICHE_ENRICHMENT === "undefined") return;
      if (this._mode !== "enrichment") return;
      NICHE_ENRICHMENT.show(ctx, nList.find(x => x.name === this._currentField) || null);
    };

    // ----- Mode switcher --------------------------------------------------
    const modeBtns = ["cells", "enrichment"];
    const showMode = (m) => {
      this._mode = m;
      modeBtns.forEach(x => {
        const on = x === m;
        const btn = panel.querySelector(`.mode-${x}`);
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      panel.querySelector(".cells-mode").style.display = m === "cells" ? "" : "none";
      panel.querySelector(".enrichment-mode").style.display = m === "enrichment" ? "" : "none";
      if (m === "cells") {
        // Restore the categorical paint
        if (this._current && this._current._setPaint) this._current._setPaint();
      } else {
        rebuildEnrichment();
      }
    };
    modeBtns.forEach(m => panel.querySelector(`.mode-${m}`).onclick = () => showMode(m));

    rebuildCells();
    showMode("cells");
  },
  onActivate(ctx) {
    if (this._mode === "cells" && this._current && this._current.onActivate) {
      this._current.onActivate(ctx);
    } else if (this._mode === "enrichment") {
      // Painting stays whatever it was; we just re-show the heatmap.
    }
  },
  // Tools-tab launcher: activate the ONE existing Niches panel, keep its
  // current usable resolution (or fall back to the first usable one), and
  // switch through the canonical Enrichment button so the existing cached
  // computation and Canvas heatmap are reused without a second render path.
  openEnrichmentFromTools(ctx) {
    const usable = this._usableEnrichmentNiches(ctx);
    if (!usable.length) return false;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    if (!panel) return false;
    const usableNames = new Set(usable.map(c => c.name));
    const selected = usableNames.has(this._currentField) ? this._currentField : usable[0].name;
    const picker = panel.querySelector(".niche-pick");
    if (picker && picker.value !== selected) {
      picker.value = selected;
      picker.dispatchEvent(new Event("change"));
    } else if (!picker) {
      this._currentField = selected;
    }
    if (typeof NICHE_ENRICHMENT === "undefined") return false;
    // Already floating: the module reveals, raises and focuses the SAME
    // instance. No tab activation, no repositioning, no recomputation.
    if (NICHE_ENRICHMENT.isFloating()) return NICHE_ENRICHMENT.openFromTools(ctx, null);
    // Not floating yet: flip the Niches tab into its Enrichment sub-mode so the
    // panel is mounted and its host is built, then hand the resolved niche
    // resolution to the module, which shows it and undocks it exactly once.
    const enrichmentBtn = panel.querySelector(".mode-enrichment");
    if (!enrichmentBtn) return false;
    enrichmentBtn.click();
    const cat = usable.find(c => c.name === selected) || usable[0];
    return NICHE_ENRICHMENT.openFromTools(ctx, cat);
  },
  hover(i, ctx) {
    if (this._mode === "cells" && this._current) return this._current.hover(i, ctx);
    return "";
  },

});

// =========================================================================
// TAB: Extra categorical (one tab per extra cat field, lazily registered)
// =========================================================================
// We register a *group* tab that iterates extra_categorical at build-time.
// Cleaner: register multiple modules dynamically — but for simplicity we
// expose them as a select + delegated categorical UI in one tab.

TABS.register({
  id: "cats", icon: "category", label: "Cat.",
  priority: 50,
  _current: null,
  // Optional hook read by VIEWER.describePaint(). A wrapper around per-field
  // categorical sub-tabs — the sub-tab that painted knows which field it was.
  paintDescription() {
    return (this._current && this._current.paintDescription)
      ? this._current.paintDescription() : "Categories";
  },
  _filter(meta) { return findCustomCats(meta); },
  // Only visible when the user explicitly added custom categoricals in
  // the wizard's "advanced" expander. Default datasets see no Cats tab.
  visible(meta) { return findCustomCats(meta).length > 0; },
  build(panel, ctx) {
    const cats = this._filter(ctx.meta);
    panel.innerHTML = `${panelHead("Categoricals", "extra obs columns")}
      <select class="input pick pv-flat-select"></select>
      <div class="sub-panel"></div>`;
    const sel = panel.querySelector(".pick");
    const sub = panel.querySelector(".sub-panel");
    cats.forEach(c => {
      const o = document.createElement("option");
      o.value = c.name;
      o.textContent = humanizeObsLabel(c.source_obs || c.name);
      sel.appendChild(o);
    });
    const show = () => {
      const c = cats.find(x => x.name === sel.value);
      if (!c) return;
      const categoryLabel = humanizeObsLabel(c.source_obs || c.name);
      const searchTarget = /^[A-Z0-9]+$/.test(categoryLabel)
        ? categoryLabel
        : categoryLabel.charAt(0).toLowerCase() + categoryLabel.slice(1);
      const subId = `cats:${c.name}`;
      const inner = makeCategoricalTab({
        id: subId, icon: "category", label: categoryLabel,
        fieldKey: c.name, levels: c.levels, colors: c.colors,
        missing: c.missing_idx ?? 255,
        sourceObs: c.source_obs,
        showSourceObsInHeader: false,
        kind: "extra_cat",
        obsField: c.name,
        filterPlaceholder: `Search ${searchTarget}…`,
        // e.g. "treatment: control" in the header chip. focusListenerKey
        // stays "cats" (this.id, the STABLE outer tab id) regardless of
        // which field the dropdown currently shows, so switching fields
        // replaces the same listener instead of accumulating one per field
        // ever visited.
        fieldLabel: categoryLabel,
        focusListenerKey: this.id,
      });
      this._current = inner;
      sub.innerHTML = ""; inner.build(sub, ctx);
    };
    sel.onchange = show;
    show();
  },
  onActivate() { this._current && this._current.onActivate(VIEWER._ctx()); },
  hover(i, ctx) { return this._current ? this._current.hover(i, ctx) : ""; },
});

// =========================================================================
// TAB: Continuous overlays
// =========================================================================

// Ridgeline model, layout constants and renderer live in
// frontend/js/ridgeline.js — see RIDGELINE.

TABS.register({
  id: "conts", icon: "linear_scale", label: "Cont.",
  priority: 60,
  // `paintableContinuous` (util.js) drops PointillHist's own label-confidence
  // score — a model diagnostic that is not an observation of the tissue. When
  // it is the only continuous column the dataset has, the tab itself goes away
  // rather than opening on an empty select.
  visible(meta) { return paintableContinuous(meta).length > 0; },
  // Shared capability rule for the Ridgeline Plot, delegated to the panel that
  // has to draw the result so the Tools launcher cannot grow a second copy.
  hasRidgeline(ctx) {
    return typeof RIDGELINE !== "undefined" && RIDGELINE.isAvailable(ctx);
  },
  // Optional hook read by VIEWER.describePaint(). Delegated to RIDGELINE,
  // which owns the selection and already names it in the hover line — the
  // continuous painter can be driven by an obs column OR a gene, and only
  // that module knows which is live.
  paintDescription() {
    if (typeof RIDGELINE === "undefined") return "Continuous";
    const v = RIDGELINE._activeValue && RIDGELINE._activeValue();
    return (v && v.ariaSource) ? String(v.ariaSource) : "Continuous";
  },
  // The tab owns only a dock host. The plot, its two selects, the search,
  // the colourbar, the tooltip and the note all live in ONE instance built by
  // RIDGELINE.mount() (frontend/js/ridgeline.js) and move with it when the user
  // undocks — a floating plot the user cannot re-target would not be usable on
  // its own.
  //
  // The tab keeps its PAINT IDENTITY: the continuous painter is
  // registered under this tab's id, and RIDGELINE only applies it when that
  // painter may paint (see _applyPaintIfOwned there). Passing the id in rather
  // than hardcoding it there keeps the tab the owner of its own key.
  build(panel, ctx) {
    panel.innerHTML = `${panelHead("Continuous", "numeric obs columns")}
      <div class="ridgeline-block"></div>`;
    if (typeof RIDGELINE !== "undefined") {
      RIDGELINE.mount(panel.querySelector(".ridgeline-block"), ctx,
        { paintKey: this.id, focusKey: this.id });
    }
  },
  // Returning to this tab is what lets the continuous painter take the
  // colouring back, using whatever value is selected in the panel right now.
  onActivate() {
    if (typeof RIDGELINE !== "undefined") RIDGELINE.applyPaintIfOwned();
  },
  // Delegated: since the plot can also be built from a GENE, "which value is
  // on the x-axis" is not answerable from ctx.fields alone — a gene has
  // no entry there. RIDGELINE.hoverText owns that decision.
  hover(i, ctx) {
    return (typeof RIDGELINE !== "undefined") ? RIDGELINE.hoverText(i) : "";
  },
});

// =========================================================================
// TAB: Cell Communication (ligand-receptor pairs)
// =========================================================================
// A full tab rather than a Tools card because it is a place the user WORKS:
// a searchable ranking of every measurable pair, and a spatial result for the
// one they pick. Both halves live in ligandreceptor.js; this keeps only the
// visibility rule, the mount, the paint identity and the hover line.
TABS.register({
  // The rail fits ~8 mono caps a line, so the button reads CELL / COMM. like
  // the other abbreviated tabs; its tooltip (and the panel title) give the
  // whole name.
  id: "lr", icon: "conversion_path", label: "Cell Comm.", tooltip: "Cell Communication",
  priority: 33,             // after Genes (30) / Pathways (31) / Landscape (32)
  // Genes to read, coordinates to measure distance in, and cell types to
  // resolve a pair to a sender and a receiver. Without all three the tab has
  // nothing to say, so it goes away rather than opening on an error.
  visible(meta) {
    return typeof LIGAND_RECEPTOR !== "undefined"
      && LIGAND_RECEPTOR.isAvailable({ meta });
  },
  build(panel, ctx) {
    panel.innerHTML = `${panelHead("Cell Communication", "")}
      <div class="lr-block"></div>`;
    if (typeof LIGAND_RECEPTOR !== "undefined") {
      LIGAND_RECEPTOR.mount(panel.querySelector(".lr-block"), ctx);
    }
  },
  // Returning to the tab lets its painter take the colouring back, using
  // whatever pair is selected right now — the Ridgeline's rule.
  onActivate() {
    if (typeof LIGAND_RECEPTOR !== "undefined") LIGAND_RECEPTOR.applyPaintIfOwned();
  },
  // Optional hook read by VIEWER.describePaint(): the tab's name as words,
  // without the rail's soft hyphen, for the overview's header, the Lens and
  // the Assistant's view context.
  paintDescription() { return "Cell Communication"; },
  hover(i) {
    return (typeof LIGAND_RECEPTOR !== "undefined") ? LIGAND_RECEPTOR.hoverText(i) : "";
  },
});

// One deterministic sequence shared by the Genes and Expression Landscape
// searchable lists. Both show the same gene universe, the same case-insensitive
// substring matches and the same nnz-descending order; only their selection
// actions differ (Genes paints expression colour, Landscape sets height).
function geneSearchSequence(ctx, filter) {
  const idx = ctx?.geneIndex;
  if (!idx) return [];
  const fl = (filter || "").toLowerCase();
  return idx.genes
    .map((g, i) => ({ name: g, i, nnz: idx.nnz[i] }))
    .filter(o => !fl || o.name.toLowerCase().includes(fl))
    .sort((a, b) => b.nnz - a.nnz);
}

// =========================================================================
// TAB: Genes (with: search, density, multi-gene RGB, pathway, colorbar)
// =========================================================================
TABS.register({
  id: "genes", icon: "genetics", label: "Genes",
  priority: 30,
  _current: null,            // currently active single gene name
  _mode: "raw",              // "raw" | "density" (2D only) | "multi"
  _geneReqToken: 0,          // bumped per _pickGene call so stale fetches no-op
  // The single gene's colours, the Values switch (_geneScaleOptions):
  // "counts" (the stored counts on a linear ramp, offered only where the
  // dataset stores raw counts), "stored" (the default: the stored values
  // logged once, a stored log as it is) or "log1p_cp10k" (the scale every
  // statistic reads, EXPRESSION_NORM). A session choice, kept across genes and
  // datasets; a dataset that does not offer it reads "stored" (_geneScaleNow).
  _geneScale: "stored",
  _geneScaleOpts: null,      // _geneScaleOptions of the dataset built for
  _normPaint: null,          // {g, norm, dense, max}: the shown gene on log1p(CP10K)
  // The colour range under the Raw colorbar (colorRange.js): the window of the
  // shown scale the colormap spreads over, {key, lo, hi} in that scale's units,
  // or null for the whole scale, 0 to its top. It holds for one gene on one
  // Values option of one dataset (key); any other paint starts at the whole
  // scale again (_geneWindow).
  _geneRange: null,
  _geneRangeCtl: null,       // the COLOR_RANGE controller under the colorbar
  _geneRangeOn: null,        // {g, key, top}: the gene and scale the control shows
  // Genes -> Raw keyboard gene navigation (ArrowUp/ArrowDown). Deliberately
  // NOT active just because a gene got selected some other way (dataset
  // open, mode switch, auto-pick) — only an explicit click on a gene-list
  // row turns this on (see the .gene-list li onclick below); reset to false
  // on every fresh build() (dataset switch) and whenever the user leaves
  // Genes -> Raw (mode switch away from Raw, or switching to another tab —
  // see showMode()/TABS.activate()). A stale-true flag surviving a tab
  // switch would let an arrow key elsewhere silently reselect a gene here,
  // which is exactly what this reset prevents.
  _geneNavActive: false,
  _geneNavKeydownWired: false, // wires the window keydown listener exactly once (build() reruns per dataset switch; this must not stack listeners)
  // The gene the user's last navigation step (click or arrow key) targeted —
  // used INSTEAD of this._current as the "where am I" basis for the next
  // ArrowUp/ArrowDown, because _pickGene is async (this._current only
  // updates once its fetch resolves). Without this, arrow presses faster
  // than one fetch round-trip would all compute the same "next" gene from
  // the same stale this._current instead of each advancing one further —
  // exactly the rapid-press correctness this field exists to guarantee.
  _geneNavPendingName: null,
  visible(meta) { return meta.genes && meta.genes.n_genes > 0; },

  // Optional hook read by VIEWER.describePaint(). "Genes" alone would not say
  // which gene, and this tab has four quite different colourings behind that
  // one label. Reads only state this tab already keeps.
  paintDescription() {
    if (this._mode === "multi") {
      const named = (VIEWER.multiGene?.slots || [])
        .filter(Boolean).map(s => s.name).filter(Boolean);
      return named.length ? `RGB ${named.join("/")}` : "Multi-gene RGB";
    }
    if (this._mode === "density" && this._current) return `${this._current} density`;
    return this._current || "Gene";
  },

  // Optional hook read by VIEW_CONTEXT.build() (frontend/js/viewContext.js) —
  // the single active gene, or null when none is set or multi-gene RGB mode
  // is what is actually painting (its own slots are read separately, off
  // VIEWER.multiGene). Same "read only state this tab already keeps"
  // discipline as paintDescription() above; the gene's own module is the
  // only reliable source, so no other code should try to reconstruct it.
  activeGene() {
    return this._mode === "multi" ? null : (this._current || null);
  },

  // Full deterministic gene sequence backing BOTH the rendered list and
  // keyboard navigation — nnz (expressing-cell count) descending, optionally
  // filtered by a case-insensitive substring match on the name. This is the
  // EXACT ordering of the rendered gene list (see the
  // renderList sort below) — just not truncated to the 200-row render cap,
  // so ArrowUp/ArrowDown can walk the complete matching set even when only
  // the first 200 are ever mounted as <li> elements at once.
  _geneSequence(ctx, filter) {
    return geneSearchSequence(ctx, filter);
  },

  // Renders the gene <li> list for the given search filter. By default shows
  // only the top 200 matches (a performance cap).
  // `centerOn`, when given a gene name that ArrowUp/ArrowDown just navigated
  // to and which falls OUTSIDE that top-200 window, re-centers the rendered
  // window on it instead — so the newly-selected gene always has a real
  // <li> to mark `.selected` and scroll into view, even far down a long
  // list, without ever rendering the full (possibly huge) match set at once.
  _renderGeneList(ctx, filter, centerOn) {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const list = panel?.querySelector(".single-mode .gene-list");
    if (!list) return;
    const full = this._geneSequence(ctx, filter);
    if (!ctx.geneIndex) { list.innerHTML = "<li class='muted'>No gene index loaded.</li>"; return; }
    let windowed = full.slice(0, 200);
    if (centerOn && !windowed.some(o => o.name === centerOn)) {
      const pos = full.findIndex(o => o.name === centerOn);
      if (pos >= 0) {
        const start = Math.max(0, Math.min(Math.max(0, full.length - 200), pos - 100));
        windowed = full.slice(start, start + 200);
      }
    }
    // Once _geneNavActive is armed, ArrowUp/Down in this list MEAN "select the
    // next gene" (_handleGeneNavKeydown, wired on window), so the generic
    // listbox nav stands down rather than downgrading that to focus movement.
    // Before the first pick it moves focus, so a keyboard user can reach a row
    // other than the one Tab happened to land on.
    pvListbox(list, { label: "Genes", arrowNav: () => !this._geneNavActive });
    // That re-render blows away focus, so remember whether we owned it.
    const hadFocus = list.contains(document.activeElement);
    list.innerHTML = "";
    // When centering on a just-navigated-to gene, mark IT selected right
    // away rather than this._current — _pickGene is async (awaits the gene
    // fetch before updating this._current), so relying on this._current here
    // would briefly highlight the OLD gene until that fetch resolves.
    const selectedName = centerOn != null ? centerOn : this._current;
    // Every union gene is listed; one some section of the view did not
    // measure says so (geneCoverageHTML).
    const differ = VIEWER.genePanelsDiffer();
    for (const o of windowed) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="label">${o.name}</span>${geneCoverageHTML(o.i, differ)}<span class="count">${fmtCells(o.nnz)}</span>`;
      if (selectedName === o.name) li.classList.add("selected");
      li.onclick = () => { this._geneNavActive = true; this._geneNavPendingName = o.name; this._pickGene(o.name, ctx); };
      pvListRow(li);
      list.appendChild(li);
    }
    pvSyncRoving(list);
    if (centerOn) {
      const li = [...list.children].find(el => el.querySelector(".label")?.textContent === centerOn);
      li?.scrollIntoView({ block: "nearest" });
      // Arrow navigation rebuilds the rows under the user's feet; without this
      // the focus ring is dropped on the floor after the first press and every
      // later press is a keystroke into nowhere as far as the eye is concerned.
      if (hadFocus) li?.focus({ preventScroll: true });
    }
  },

  // Single ArrowUp/ArrowDown handler for Genes -> Raw, wired once (see
  // _geneNavKeydownWired). Always reads live state (TABS.activeId,
  // VIEWER._ctx(), the current search filter) rather than anything closed
  // over at wiring time, since this listener outlives any single dataset's
  // build() call.
  _handleGeneNavKeydown(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // Some other control (a dropdown, the Lasso shape-menu's own roving
    // focus, the dot-plot gene-suggest list, a future arrow-key handler)
    // already claimed this exact key event by calling preventDefault — defer
    // to it unconditionally rather than trying to enumerate every such
    // control here.
    if (e.defaultPrevented) return;
    const t = e.target;
    // Text input/search field, textarea, select/dropdown (incl. the violin
    // ordering dropdown), range slider (an <input>), checkbox (the violin
    // cell-type checklist rows are <input type="checkbox">), and any
    // contenteditable element are all excluded by this one check.
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (TABS.activeId !== "genes") return;
    if (!this._geneNavActive) return;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const singleMode = panel?.querySelector(".single-mode");
    if (!singleMode || singleMode.style.display === "none") return; // not currently in Raw sub-mode
    const basisName = this._geneNavPendingName != null ? this._geneNavPendingName : this._current;
    if (!basisName) return;
    const ctx = VIEWER._ctx();
    const searchIn = panel.querySelector(".gene-search");
    const seq = this._geneSequence(ctx, searchIn ? searchIn.value : "");
    const pos = seq.findIndex(o => o.name === basisName);
    if (pos < 0) return;
    const nextPos = pos + (e.key === "ArrowDown" ? 1 : -1);
    if (nextPos < 0 || nextPos >= seq.length) return; // no wraparound at either boundary — deliberate no-op, no refetch/repaint
    e.preventDefault(); // only now that we know we're actually handling it — don't block ordinary page scroll otherwise
    const nextName = seq[nextPos].name;
    // Set BEFORE firing the (async) pick, so a second arrow press arriving
    // before this gene's fetch resolves advances from nextName, not from
    // whatever this._current still is — see the field comment above.
    this._geneNavPendingName = nextName;
    this._pickGene(nextName, ctx);
    this._renderGeneList(ctx, searchIn ? searchIn.value : "", nextName);
  },
  build(panel, ctx) {
    const hasDensity = ctx.meta.spatial?.mode === "2d";
    panel.innerHTML = `
      ${panelHead("Gene expression", `${ctx.meta.genes.n_genes} genes`)}
      <div class="panel-actions" style="gap:4px">
        <button class="btn-mini mode-raw active" aria-pressed="true">Raw</button>
        ${hasDensity ? `<button class="btn-mini mode-density" aria-pressed="false"
          aria-label="Show smoothed spatial density for the selected gene"
          title="Smoothed spatial density of the selected gene's measured expression.">Density</button>` : ""}
        <button class="btn-mini mode-multi" aria-pressed="false">Multi-RGB</button>
        <button class="btn-mini mode-analysis" aria-pressed="false"
          aria-label="Statistical analyses of gene expression: differential and spatial"
          title="Differential Analysis between groups of cells, and Spatial Analysis of where genes are expressed.">Analysis</button>
        <span class="pv-head-actions" data-pv-plot-actions></span>
      </div>
      <div class="panel-section single-mode">
        ${geneCmapRowHTML({ id: "gene-cmap-select", aria: "Gene expression colormap" })}
        ${this._geneScaleRowHTML(ctx.meta)}
        <div class="cb-host" style="display:none"></div>
        <div class="cr-host" hidden></div>
        <div class="gene-current" style="display:none">
          <div class="gene-current-label">Selected gene</div>
          <div class="gene-current-head">
            <b class="cur-name"></b>
            <button type="button" class="clear" aria-label="Clear selected gene">×</button>
          </div>
          <div class="gene-current-meta">
            <span class="cur-cells"></span>
            <span class="cur-max"></span>
            <span class="cur-cov" hidden></span>
          </div>
        </div>
        <button class="btn violin-open-btn" style="display:none" title="Compare the selected gene's expression across Cell Types or Niches">Open Violin Plot</button>
        <input class="input gene-search" placeholder="Search gene…" autocomplete="off">
        ${hasDensity ? `<div class="gene-density-controls" style="display:none">
          <div class="gene-density-label-row">
            <label for="gene-density-radius">Smoothing radius</label>
            <output class="gene-density-radius-value" for="gene-density-radius">—</output>
          </div>
          <input id="gene-density-radius" class="gene-density-radius" type="range"
                 min="5" max="100" step="1"
                 aria-label="Gene-density smoothing radius">
        </div>` : ""}
        <p class="muted gene-nav-hint" style="font-size:var(--fs-11); margin:2px 0 4px">Select a gene, or use ↑ and ↓ to browse genes.</p>
        <ul class="legend gene-list"></ul>
      </div>
      <div class="panel-section multi-mode" style="display:none">
        <div class="pv-help-row mg-head"><span class="cmap-lbl">Channels</span>${
          helpTip("RGB channels", "Click R, G or B to focus a channel, then pick "
            + "a gene from the list (or type to filter).\nEach gene's log1p-normalized expression "
            + "goes into its channel; channels combine additively.")}</div>
        <div class="mg-slots">
          <button type="button" class="mg-slot active" data-ch="0" aria-pressed="true"><span class="mg-color" style="background:#ff4444">R</span><span class="mg-name muted">— pick a gene —</span><span class="mg-clear" data-ch="0" title="Clear">×</span></button>
          <button type="button" class="mg-slot" data-ch="1" aria-pressed="false"><span class="mg-color" style="background:#44ff44">G</span><span class="mg-name muted">— pick a gene —</span><span class="mg-clear" data-ch="1" title="Clear">×</span></button>
          <button type="button" class="mg-slot" data-ch="2" aria-pressed="false"><span class="mg-color" style="background:#4488ff">B</span><span class="mg-name muted">— pick a gene —</span><span class="mg-clear" data-ch="2" title="Clear">×</span></button>
        </div>
        <input class="input mg-search" placeholder="Search gene…" autocomplete="off">
        <ul class="legend gene-list mg-gene-list"></ul>
      </div>
    `;

    // -- Single mode wiring --------------------------------------------------
    // Genes -> Raw keyboard navigation context: reset on every fresh build()
    // (dataset switch) — see the field comment above for why this must not
    // survive across datasets or persist merely from a prior session.
    this._mode = "raw";
    this._geneNavActive = false;
    this._geneNavPendingName = null;
    const searchIn = panel.querySelector(".gene-search");
    const cbHost = panel.querySelector(".single-mode .cb-host");
    const curPill = panel.querySelector(".single-mode .gene-current");
    // The colour range of a new dataset starts at the whole scale.
    this._geneRange = null;
    this._geneRangeOn = null;
    this._geneRangeCtl = typeof COLOR_RANGE !== "undefined"
      ? COLOR_RANGE.mount(panel.querySelector(".single-mode .cr-host"), {
          onChange: (lo, hi, info) => this._onGeneRange(lo, hi, info),
        })
      : null;
    searchIn.oninput = (e) => this._renderGeneList(ctx, e.target.value);
    this._renderGeneList(ctx, "");
    panel.querySelector(".single-mode .gene-current .clear").onclick = () => {
      this._current = null; this._geneNavActive = false; this._geneNavPendingName = null; curPill.style.display = "none"; cbHost.style.display = "none";
      this._geneRangeCtl?.show(false);
      const openBtn = panel.querySelector(".single-mode .violin-open-btn");
      if (openBtn) openBtn.style.display = "none";
      if (typeof VIOLIN !== "undefined") VIOLIN.close();
      VIEWER.clearGeneDensityVector();
      VIEWER.setPaint(this.id, this._neutralFn());
      this._renderGeneList(ctx, searchIn.value);
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    };
    if (!this._geneNavKeydownWired) {
      this._geneNavKeydownWired = true;
      window.addEventListener("keydown", (e) => this._handleGeneNavKeydown(e));
      // Once, like the key listener: the legend reads live state, not a closure.
      VIEWER.onSectionVisibility(() => this._refreshGeneLegend());
    }

    // -- Colormap selector ---------------------------------------------------
    // GENE_CMAP holds the selection module-side rather than in this <select>,
    // so it survives build() re-running (dataset switch) and gene/mode
    // switches; the control just reflects it. A native <select> is keyboard-
    // operable and screen-reader labelled for free.
    const cmapSel = panel.querySelector(".gene-cmap");
    cmapSel.value = GENE_CMAP.id;
    cmapSel.onchange = () => {
      GENE_CMAP.set(cmapSel.value);
      cmapSel.value = GENE_CMAP.id;   // snap back if an unknown id was forced in
      this._refreshGeneColors();
    };

    // -- Values: counts, the stored values logged, or log1p(CP10K) ----------
    this._geneScaleOpts = this._geneScaleOptions(ctx.meta);
    this._normPaint = null;
    panel.querySelectorAll(".gene-scale [data-gene-scale]").forEach(btn => {
      btn.onclick = () => this._setGeneScale(btn.dataset.geneScale);
    });

    // -- Density smoothing --------------------------------------------------
    // The initial value is derived once from the dataset's typical local cell
    // spacing converted through the fitted 2D zoom. Thereafter the native
    // range input is the explicit user-controlled radius in screen pixels.
    const densityControls = panel.querySelector(".gene-density-controls");
    const densityRadius = panel.querySelector(".gene-density-radius");
    const densityRadiusValue = panel.querySelector(".gene-density-radius-value");
    if (densityRadius) {
      if (!VIEWER.geneDensity.radiusPixels) {
        VIEWER.geneDensity.radiusPixels = VIEWER._geneDensityAutoRadiusPixels();
      }
      const syncDensityRadius = () => {
        const px = Math.max(5, Math.min(100, Math.round(VIEWER.geneDensity.radiusPixels || 5)));
        densityRadius.value = String(px);
        densityRadiusValue.textContent = `${px} px`;
        densityRadius.setAttribute("aria-valuetext", `${px} pixels`);
      };
      syncDensityRadius();
      densityRadius.oninput = () => {
        VIEWER.geneDensity.radiusPixels = Number(densityRadius.value);
        syncDensityRadius();
        if (this._mode === "density" && VIEWER.density) VIEWER.repaint();
        if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
      };
    }

    // -- Analysis sub-mode ---------------------------------------------------
    // Two views behind one switch: Differential Analysis (diffexp.js) and
    // Spatial Analysis (moran.js: Spatial Gene Patterns down to Similar spatial
    // genes). Each view is an empty host its module renders into; the modules
    // own the markup, the selections, the backend calls and every state, and
    // this tab keeps only which view shows, so switching views or sub-modes
    // cannot lose a finished result. Both views stay in the DOM, so a hidden
    // one keeps its scroll, its results and its legends intact.
    const analysisHost = document.createElement("div");
    analysisHost.className = "panel-section analysis-mode";
    analysisHost.style.display = "none";
    analysisHost.innerHTML = `
      <div class="pv-seg analysis-view-switch" role="radiogroup" aria-label="Analysis">
        <button type="button" class="pv-seg-btn analysis-view-btn" data-view="differential"
          role="radio" aria-checked="true">Differential Analysis</button>
        <button type="button" class="pv-seg-btn analysis-view-btn" data-view="spatial"
          role="radio" aria-checked="false">Spatial Analysis</button>
      </div>
      <div class="analysis-sections analysis-view" data-view="differential"></div>
      <div class="analysis-sections analysis-view" data-view="spatial" hidden></div>`;
    panel.appendChild(analysisHost);
    // Each view's STACK belongs to the tab; an analysis owns one element
    // inside it and never the wrapper, so it cannot wipe anything else.
    const viewEl = (v) => analysisHost.querySelector(`.analysis-view[data-view="${v}"]`);
    // Differential Expression gets a stable, EMPTY dock host of its own, the
    // same shape the other modularised analyses use. The module owns one panel
    // element and moves that same element into whatever host a rebuild hands
    // it, so a view or sub-mode switch or a tab rebuild never re-renders the
    // analysis and never re-runs it.
    const deBlock = document.createElement("div");
    deBlock.className = "differential-expression-block";
    viewEl("differential").appendChild(deBlock);
    if (typeof DIFFEXP !== "undefined") DIFFEXP.mount(deBlock, ctx);
    if (typeof MORAN !== "undefined") MORAN.mount(viewEl("spatial"), ctx);
    // The view held across rebuilds and dataset switches (only the Raw /
    // Analysis sub-mode starts over), so the reader returns to the analysis
    // they last used.
    const showAnalysisView = (v) => {
      if (v !== "differential" && v !== "spatial") return;
      this._analysisView = v;
      analysisHost.querySelectorAll(".analysis-view-btn").forEach(btn => {
        const on = btn.dataset.view === v;
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-checked", String(on));
      });
      analysisHost.querySelectorAll(".analysis-view").forEach(el => {
        el.hidden = el.dataset.view !== v;
      });
    };
    analysisHost.querySelectorAll(".analysis-view-btn").forEach(btn => {
      btn.onclick = () => showAnalysisView(btn.dataset.view);
    });
    showAnalysisView(this._analysisView || "differential");
    this._showAnalysisView = showAnalysisView;
    // Docking the floating Differential Expression panel puts it back in its
    // slot, which is in the Differential view: show that view, so the panel
    // does not vanish into a hidden one.
    deBlock.addEventListener("pv-panel-docked", () => showAnalysisView("differential"));

    // -- Mode switcher -------------------------------------------------------
    const modes = hasDensity
      ? ["raw", "density", "multi", "analysis"]
      : ["raw", "multi", "analysis"];
    const showMode = (m) => {
      this._mode = m;
      modes.forEach(x => {
        const on = x === m;
        const btn = panel.querySelector(`.mode-${x}`);
        btn.classList.toggle("active", on);
        btn.setAttribute("aria-pressed", String(on));
      });
      const singleModes = m === "raw" || m === "density";
      panel.querySelector(".single-mode").style.display = singleModes ? "" : "none";
      panel.querySelector(".multi-mode").style.display = m === "multi" ? "" : "none";
      analysisHost.style.display = m === "analysis" ? "" : "none";
      if (densityControls) densityControls.style.display = m === "density" ? "" : "none";
      VIEWER.multiGene.active = (m === "multi");
      VIEWER.density = (m === "density");
      // Leaving Raw for Multi-RGB is leaving "Genes -> Raw" — keyboard gene
      // navigation must not remain armed for a control that's no longer visible
      // (and must not silently reactivate on returning to Raw either; that
      // requires a fresh explicit gene-row click).
      if (m !== "raw") this._geneNavActive = false;
      VIEWER._scSync?.();
      if ((m === "raw" || m === "density") && this._current) this._pickGene(this._current, ctx);
      else if (m === "multi") this._renderMulti(ctx);
      // Analysis is a read-only statistical view: it deliberately leaves the
      // viewer's current paint alone, so returning to Raw shows the same gene
      // the user left. The only paints it ever applies come from an explicit
      // user action — "show this gene" in the DE table, or a Spatial Analysis
      // view (a hotspot comparison or a highlighted annotation level), which is
      // re-applied here so returning to Analysis restores it.
      else if (m !== "analysis") VIEWER.setPaint(this.id, this._neutralFn());
      if (m === "analysis" && typeof MORAN !== "undefined") MORAN.reapplyPaint();
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();   // the gene view's "+"
    };
    modes.forEach(m => panel.querySelector(`.mode-${m}`).onclick = () => showMode(m));
    // The mode switcher is a closure over this build's panel and ctx. Keeping a
    // reference is what lets openSpatialGenePatternsFromTools() below reuse the
    // AUTHORITATIVE path instead of re-implementing the state change or faking
    // a click on the button. Reassigned on every build, so it can never point
    // at a stale panel.
    this._showMode = showMode;

    // -- Multi-gene RGB wiring ----------------------------------------------
    // Slots are click-to-focus chips. The active slot is the target
    // for the next gene picked from the shared filterable list.
    if (this._mgActiveCh == null) this._mgActiveCh = 0;
    const mgSearch = panel.querySelector(".mg-search");
    const mgList   = panel.querySelector(".mg-gene-list");
    const refreshMgSlotChips = () => {
      panel.querySelectorAll(".mg-slot").forEach(slot => {
        const ch = +slot.dataset.ch;
        const on = ch === this._mgActiveCh;
        slot.classList.toggle("active", on);
        slot.setAttribute("aria-pressed", String(on));
        const nameEl = slot.querySelector(".mg-name");
        const g = VIEWER.multiGene.slots[ch];
        if (g) { nameEl.textContent = g.name; nameEl.classList.remove("muted"); }
        else   { nameEl.textContent = "— pick a gene —"; nameEl.classList.add("muted"); }
      });
    };
    // Multi-select: every gene already assigned to an R/G/B slot is "selected".
    pvListbox(mgList, { label: "Genes for RGB channels", multiselect: true });
    const renderMgList = (filter) => {
      const idx = ctx.geneIndex;
      if (!idx) { mgList.innerHTML = "<li class='muted'>No gene index loaded.</li>"; return; }
      const fl = (filter || "").toLowerCase();
      mgList.innerHTML = "";
      const picked = new Set(VIEWER.multiGene.slots.filter(Boolean).map(s => s.name));
      const order = idx.genes
        .map((g, i) => ({ g, i, nnz: idx.nnz[i] }))
        .filter(o => !fl || o.g.toLowerCase().includes(fl))
        .sort((a, b) => b.nnz - a.nnz)
        .slice(0, 200);
      const differ = VIEWER.genePanelsDiffer();
      for (const o of order) {
        const li = document.createElement("li");
        const inSlots = picked.has(o.g);
        li.innerHTML = `<span class="label">${o.g}</span>${geneCoverageHTML(o.i, differ)}<span class="count">${fmtCells(o.nnz)}</span>`;
        if (inSlots) li.classList.add("selected");
        li.onclick = async () => {
          const ch = this._mgActiveCh;
          // As in _pickGene: acknowledge the row before the ranged
          // fetch. renderMgList() below rebuilds the rows, which clears it.
          pvSetRowBusy(li, true);
          // try/finally, not a bare await: fetchGene can reject (dropped
          // connection, aborted range request) and the busy mark must come off
          // either way, or the row shimmers indefinitely.
          try {
            VIEWER.multiGene.slots[ch] = await VIEWER.fetchGene(o.g);
          } catch (err) {
            console.error("fetchGene failed for", o.g, err);
          } finally {
            pvSetRowBusy(li, false);
          }
          refreshMgSlotChips();
          renderMgList(mgSearch.value);
          // Advance focus to next empty slot (R→G→B→stay on B)
          for (let k = 1; k <= 2; k++) {
            const nxt = (this._mgActiveCh + k) % 3;
            if (!VIEWER.multiGene.slots[nxt]) { this._mgActiveCh = nxt; refreshMgSlotChips(); break; }
          }
          this._renderMulti(ctx);
        };
        pvListRow(li);
        mgList.appendChild(li);
      }
      pvSyncRoving(mgList);
    };
    mgSearch.oninput = (e) => renderMgList(e.target.value);
    panel.querySelectorAll(".mg-slot").forEach(slot => {
      slot.addEventListener("click", (e) => {
        // Don't focus when the clear × was clicked — that's handled below
        if (e.target.classList.contains("mg-clear")) return;
        this._mgActiveCh = +slot.dataset.ch;
        refreshMgSlotChips();
      });
    });
    panel.querySelectorAll(".mg-clear").forEach(x => {
      x.addEventListener("click", (e) => {
        e.stopPropagation();
        const ch = +x.dataset.ch;
        VIEWER.multiGene.slots[ch] = null;
        // Focus the cleared slot so the next pick refills it
        this._mgActiveCh = ch;
        refreshMgSlotChips();
        renderMgList(mgSearch.value);
        this._renderMulti(ctx);
      });
    });
    // Initial render of slot chips + list
    refreshMgSlotChips();
    renderMgList("");

    // "+" (EXPORT_ADD.plot) for the three gene views — Raw, Density and
    // Multi-RGB. What is frozen: each shown gene's per-cell expression as an
    // obs column (what Raw paints; Density and RGB are presentations of the
    // same vectors), the stage as the picture, and the few settings that
    // make the picture: mode, gene(s), values scale (where the tab has one),
    // colormap, smoothing radius, camera. Open puts exactly those back;
    // leaving restores the mode and gene that were showing before.
    if (typeof EXPORT_ADD !== "undefined") {
      const self = this;
      const slug = (s) => String(s).replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
      const slotNames = () => VIEWER.multiGene.slots.map(s => s ? s.name : null);
      const hasScale = () => typeof self._geneScaleNow === "function" && !!self._geneScaleOpts;
      const scaleNow = () => (typeof self._geneScaleNow === "function" ? self._geneScaleNow() : "stored");
      // One value per cell, 0 where the gene is not detected — what Raw paints.
      const denseOf = (g) => {
        if (typeof VIEWER.geneDense === "function") return VIEWER.geneDense(g);
        const out = new Float32Array(VIEWER.meta.n_cells);
        for (let k = 0; k < g.indices.length; k++) out[g.indices[k]] = g.values[k];
        return out;
      };
      const exprColumn = (g, label) => {
        const np = (self._mode !== "multi" && typeof self._normPaintOf === "function") ? self._normPaintOf(g) : null;
        const values = np ? np.dense : denseOf(g);
        return { name: `expr_${slug(label)}`, type: "float", values, unit: np ? "log1p(CP10K)" : (g.logLabel || null) };
      };
      EXPORT_ADD.plot(panel, {
        id: "genes.expression", tab: "genes", label: "this gene view",
        key: () => {
          const m = self._mode;
          if (m === "multi") { const n = slotNames(); return n.some(Boolean) ? `genes:rgb:${n.join(",")}` : null; }
          if (m !== "raw" && m !== "density") return null;
          if (!self._current || !VIEWER.geneCache.get(self._current)) return null;
          return `genes:${m}:${self._current}:${scaleNow()}:${GENE_CMAP.id}${m === "density" ? ":" + Math.round(VIEWER.geneDensity.radiusPixels || 0) : ""}`;
        },
        title: () => {
          if (self._mode === "multi") return `RGB · ${slotNames().map((n, i) => n ? "RGB"[i] + " " + n : null).filter(Boolean).join(", ")}`;
          return `${self._current} · ${self._mode === "density" ? "density" : "expression"}`;
        },
        data: () => {
          if (self._mode === "multi") return { columns: VIEWER.multiGene.slots.map((g, i) => g ? Object.assign(exprColumn(g, g.name), { name: `rgb_${"rgb"[i]}_${slug(g.name)}` }) : null).filter(Boolean) };
          return { columns: [exprColumn(VIEWER.geneCache.get(self._current), self._current)] };
        },
        picture: () => "stage",
        params: () => {
          const m = self._mode;
          if (m === "multi") return { mode: "Multi-RGB", genes: slotNames().map((n, i) => n ? "RGB"[i] + ": " + n : null).filter(Boolean).join(", ") };
          return Object.assign({ mode: m === "density" ? "Density" : "Raw", gene: self._current },
                               hasScale() ? { values: scaleNow() === "log1p_cp10k" ? "log1p(CP10K)" : "as stored" } : {},
                               { colormap: GENE_CMAP.id },
                               m === "density" ? { smoothing_radius_px: Math.round(VIEWER.geneDensity.radiusPixels || 0) } : {});
        },
        state: () => ({ mode: self._mode, gene: self._current, genes: slotNames(), scale: scaleNow(), cmap: GENE_CMAP.id,
                        radius: VIEWER.geneDensity.radiusPixels || null, camera: EXPORT_ADD._cameraRecipe(), hidden: EXPORT_ADD._hiddenRecipe() }),
        fields: () => {
          const modes = [{ value: "raw", label: "Raw" }].concat(hasDensity ? [{ value: "density", label: "Density" }] : []).concat([{ value: "multi", label: "Multi-RGB" }]);
          const cmaps = (typeof GENE_COLORMAPS !== "undefined") ? GENE_COLORMAPS.map(c => ({ value: c.id, label: c.label || c.id })) : [GENE_CMAP.id];
          return [
            { key: "mode", label: "View", type: "select", options: modes },
            { key: "gene", label: "Gene", type: "gene", when: (st) => st.mode !== "multi" },
            { key: "genes", label: "R, G, B genes", type: "genes", when: (st) => st.mode === "multi" },
            { key: "cmap", param: "colormap", label: "Colormap", type: "select", options: cmaps, when: (st) => st.mode !== "multi" },
            { key: "scale", param: "values", label: "Values", type: "select", options: [{ value: "stored", label: "as stored" }, { value: "log1p_cp10k", label: "log1p(CP10K)" }], when: (st) => hasScale() && st.mode !== "multi" },
            { key: "radius", param: "smoothing_radius_px", label: "Smoothing radius", type: "range", min: 5, max: 100, step: 1, unit: "px", when: (st) => st.mode === "density" },
          ];
        },
        controls: () => [panel.querySelector(`.mode-${self._mode}`), panel.querySelector(".gene-current"), panel.querySelector(".gene-cmap"),
                         panel.querySelector(".gene-scale"), self._mode === "density" ? panel.querySelector(".gene-density-controls") : null,
                         self._mode === "multi" ? panel.querySelector(".mg-slots") : null],
        leave: () => {
          const prev = self._exportPrev || { mode: "raw", current: null };
          if (self._mode === "multi" && prev.mode !== "multi") { VIEWER.multiGene.slots = [null, null, null]; refreshMgSlotChips(); renderMgList(mgSearch.value); }
          if (prev.mode !== self._mode) self._showMode(prev.mode);
          if (!prev.current && self._current && prev.mode !== "multi") panel.querySelector(".single-mode .gene-current .clear").click();
          if (self._exportPrev && JSON.stringify(EXPORT_ADD._hiddenRecipe()) !== JSON.stringify(self._exportPrev.hidden || null)) EXPORT_ADD._restoreHidden(self._exportPrev.hidden || {});
          self._exportPrev = null;
        },
        restore: async (st) => {
          self._exportPrev = { mode: self._mode, current: self._current, hidden: EXPORT_ADD._hiddenRecipe() };
          if (st.hidden !== undefined) EXPORT_ADD._restoreHidden(st.hidden);
          const c = VIEWER._ctx();
          let mode = st.mode || "raw";
          if (mode === "density" && !hasDensity) mode = "raw";
          if (st.cmap && st.cmap !== GENE_CMAP.id) { GENE_CMAP.set(st.cmap); cmapSel.value = GENE_CMAP.id; }
          if (st.scale && hasScale() && typeof self._setGeneScale === "function") self._setGeneScale(st.scale);
          if (densityRadius && st.radius) {
            VIEWER.geneDensity.radiusPixels = st.radius;
            const px = Math.max(5, Math.min(100, Math.round(st.radius)));
            densityRadius.value = String(px); densityRadiusValue.textContent = `${px} px`;
          }
          if (self._mode !== mode) self._showMode(mode);
          if (mode === "multi") {
            const names = Array.isArray(st.genes) ? st.genes : [];
            for (let ch = 0; ch < 3; ch++) VIEWER.multiGene.slots[ch] = names[ch] ? await VIEWER.fetchGene(names[ch]) : null;
            refreshMgSlotChips(); renderMgList(mgSearch.value);
            self._renderMulti(c);
          } else if (st.gene) {
            self._geneNavActive = false;
            await self._pickGene(st.gene, c);
            self._renderGeneList(c, searchIn.value, st.gene);
          }
          if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
        },
      });
    }

    // Activate default mode
    showMode("raw");
  },

  onActivate(ctx) {
    if (this._mode === "density" && ctx.meta.spatial?.mode === "2d") {
      VIEWER.density = true;
      VIEWER.multiGene.active = false;
      VIEWER._scSync?.();
      if (this._current) this._pickGene(this._current, ctx);
      else VIEWER.setPaint(this.id, this._neutralFn());
    }
    else if (VIEWER.multiGene.active) this._renderMulti(ctx);
    else if (this._current) this._pickGene(this._current, ctx);
    else VIEWER.setPaint(this.id, this._neutralFn());
    // Direct notification (same established pattern as VIOLIN.onGeneChanged/
    // SECTIONS.onGeneChanged above) so the 3D Section Series' Analysis Type
    // follows the user opening the Genes tab itself — not just picking a
    // gene. Fires on every Genes-tab activation, including re-clicks of an
    // already-active tab; SECTIONS.onGenesTabActivated is itself idempotent
    // (compares state before changing it) and never calls TABS.activate, so
    // this can't create a duplicate-activation or repaint loop with the
    // Section Series' own forward "Gene expression" button (which DOES
    // activate Genes -> Raw, the opposite direction).
    if (typeof SECTIONS !== "undefined") SECTIONS.onGenesTabActivated(ctx);
  },

  // Tools -> "Differential Analysis". Analysis > Differential Analysis is
  // where Differential Expression lives, so the sub-mode and the view are
  // switched through the SAME showMode() and view switch the buttons use, and
  // then the module is asked to open its own panel. Nothing about the analysis
  // is decided here.
  // `opts` is handed straight on and is only ever {field}: the category the
  // Tools gallery's details pane was showing when the launch came from it.
  // Which groups that category compares, and everything else, still belongs to
  // DIFFEXP — nothing about the analysis is decided here, including this.
  openSplitViolinFromTools(ctx, opts) {
    if (typeof this._showMode !== "function") return false;
    if (this._mode !== "analysis") this._showMode("analysis");
    this._showAnalysisView?.("differential");
    if (typeof DIFFEXP === "undefined") return false;
    return DIFFEXP.openFromTools(ctx, opts);
  },

  // Tools -> "Spatial Gene Patterns". The ONE public entry point for that
  // launcher, so the card never reaches into this tab's internals.
  //
  // Three steps, in this order:
  //   1. switch to Analysis > Spatial Analysis through the SAME showMode() and
  //      view switch the buttons use — no second state machine and no
  //      synthetic click on .mode-analysis;
  //   2. ask the Moran module to start its analysis, through the same entry
  //      point its own Calculate button uses, so the user does not have to
  //      press that button afterwards;
  //   3. bring the section into view.
  // Starting before scrolling means the section is already showing its loading
  // state when it comes into view, rather than the run appearing to begin a
  // frame later.
  //
  // Deliberately absent: no gene is chosen, no viewer paint is taken over, and
  // Differential Expression (in the other view, Differential Analysis) is
  // neither opened nor shown.
  //
  // Idempotent: TABS.activate() built the panel if needed, mount() reuses an
  // existing .sgp-section, and calculateSpatialPatterns({reuse:true}) neither
  // joins a run in flight nor repeats one that already produced a result. A
  // second click therefore only scrolls back and refocuses.
  //
  // Returns false if it could not act, otherwise what the analysis did:
  // "running" | "reused" | "started".
  openSpatialGenePatternsFromTools(ctx) {
    if (typeof this._showMode !== "function") return false;
    // Already in Analysis: switching again is harmless but pointless, and
    // skipping it keeps a repeat click from re-applying the Moran paint.
    if (this._mode !== "analysis") this._showMode("analysis");
    this._showAnalysisView?.("spatial");
    if (typeof MORAN === "undefined") return false;
    const outcome = MORAN.calculateSpatialPatterns({ reuse: true });
    MORAN.revealSection();
    return outcome;
  },

  // Tools > Annotation Match / Similar Spatial Genes ("match" | "similar"):
  // the same view as Spatial Gene Patterns, then the module brings the part
  // into view once the ranking and its selected gene are in.
  openSpatialPartFromTools(ctx, part) {
    const outcome = this.openSpatialGenePatternsFromTools(ctx);
    if (outcome === false || typeof MORAN === "undefined") return outcome;
    MORAN.revealPartFromTools(part);
    return outcome;
  },

  // Density is a dedicated layer type, unlike the ordinary tab paint
  // functions. Leaving Genes must immediately restore the standard point
  // renderer so another analysis tab never inherits a stale heatmap. `_mode`
  // and the selected vector remain intact for an intentional return.
  _deactivateViewMode() {
    if (!VIEWER.density) return;
    VIEWER.density = false;
    VIEWER._scSync?.();
    VIEWER.repaint();
  },

  hover(i, ctx) {
    if (VIEWER.multiGene.active) {
      const lbl = ["R","G","B"];
      const bits = [];
      for (let ch = 0; ch < 3; ch++) {
        const s = VIEWER.multiGene.slots[ch];
        if (!s) continue;
        const nm = VIEWER.geneUnmeasuredTest(s);
        const k = nm && nm(i) ? "not measured" : this._geneReading(s, i);
        bits.push(`${lbl[ch]} ${s.name}: ${k}`);
      }
      return bits.join("&nbsp; · &nbsp;");
    }
    if (this._current) {
      const g = VIEWER.geneCache.get(this._current);
      if (!g) return "";
      // A cell whose section did not measure the gene has no value: say so,
      // never "0" (that is what a measuring section that saw none reads).
      const nm = VIEWER.geneUnmeasuredTest(g);
      const k = nm && nm(i) ? "not measured" : this._geneReading(g, i);
      return `<span class="muted">${g.valueLabel || this._current}:</span> ${k}`;
    }
    return "";
  },

  _geneReading(g, i) {
    const v = this._sparseLookup(g, i);
    return g.fmt ? g.fmt(v) : v;
  },

  _sparseLookup(g, i) {
    const idx = g.indices;
    let lo = 0, hi = idx.length - 1;
    while (lo <= hi) { const m = (lo+hi) >> 1; if (idx[m] === i) return g.values[m]; if (idx[m] < i) lo = m+1; else hi = m-1; }
    return 0;
  },

  _neutralFn() { return (i) => [110, 120, 140, 160]; },

  // Re-applies the CURRENT colormap to everything gene-expression: the
  // spatial viewer's per-cell colors and the colorbar legend, from the
  // already-cached gene. Both read GENE_CMAP, so they cannot end up showing
  // different maps. No-op in Multi-RGB (its three channels are fixed R/G/B,
  // not a colormap) and when no gene is selected.
  _refreshGeneColors() {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    if (!panel || VIEWER.multiGene.active || !this._current) return;
    const g = VIEWER.geneCache.get(this._current);
    if (!g) return;
    if (this._mode === "density") {
      VIEWER.geneDensity._geneHash++;
      VIEWER.repaint();
    } else {
      this._applyRawPaint(g);
    }
    const cbHost = panel.querySelector(".single-mode .cb-host");
    if (cbHost) cbHost.innerHTML = this._geneColorbarHTML(g);
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
  },

  // Marks `name`'s row as THE selection across the rendered window, optionally
  // with the in-flight busy state. One pass over the rows means the previously
  // selected row is cleared in the same frame the new one lights up — which is
  // also what makes the optimistic highlight below safe under the request
  // token: a superseding pick calls this again before its own await, so the
  // earlier row cannot be left highlighted by a fetch that lost the race.
  _markGeneRow(panel, name, busy) {
    if (!panel) return null;
    let hitRow = null;
    panel.querySelectorAll(".single-mode .gene-list li").forEach(li => {
      const hit = li.querySelector(".label")?.textContent === name;
      if (hit) hitRow = li;
      pvSetRowSelected(li, hit);
      pvSetRowBusy(li, hit && busy);
    });
    pvSyncRoving(panel.querySelector(".single-mode .gene-list"));
    return hitRow;
  },

  async _pickGene(name, ctx) {
    // Monotonic request token: if the user picks another gene before this
    // fetch resolves, a stale response must never overwrite the newer
    // selection's paint/DOM state (shared with the UMAP mini-inset via
    // VIEWER._lastColors, so a stale winner here would leak into both views).
    const myToken = ++this._geneReqToken;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    // Commit the selection to the UI BEFORE the await, the way
    // VIEWER.setLandscapeGene does (viewer.js: sets L.gene, refreshes,
    // then fetches). fetchGene keeps a 32-entry LRU, so the wait falls on
    // the FIRST pick of any gene — the common case while exploring — and the
    // clicked row would otherwise stay unstyled until the range request lands.
    this._markGeneRow(panel, name, true);
    // fetchGene issues a bare `await fetch(...)`, so a dropped connection or an
    // aborted range request REJECTS. Without this catch the throw escapes
    // _pickGene entirely and the row keeps aria-busy="true" and its shimmer
    // running forever, with no way for the user to clear it.
    let g = null;
    try {
      g = await VIEWER.fetchGene(name);
    } catch (err) {
      console.error("fetchGene failed for", name, err);
    }
    // Superseded: the later pick has already moved the highlight and the busy
    // mark onto its own row, so there is nothing to clean up here — touching
    // the DOM now is exactly what would produce a wrong highlight.
    if (myToken !== this._geneReqToken) return;
    // Revert to the gene that is ACTUALLY painted, not to the one that failed.
    // Marking `name` here would leave the failed row .selected/aria-selected
    // while this._current and the paint still hold the previous gene — the
    // row list claiming a gene is on screen that is not.
    if (!g) { this._markGeneRow(panel, this._current, false); return; }
    this._current = name;
    const pill = panel.querySelector(".single-mode .gene-current");
    pill.style.display = "";
    pill.querySelector(".cur-name").textContent = name;
    pill.querySelector(".cur-cells").textContent = `${fmtNum(g.indices.length)} expressing cells`;
    pill.querySelector(".cur-max").textContent = `Maximum measured value: ${g.fmt ? g.fmt(g.max) : g.max}`;
    // Sections of different panels: say where the gene has no reading.
    const cov = g.unmeasured ? VIEWER.geneCoverage(name) : null;
    const covEl = pill.querySelector(".cur-cov");
    if (covEl) {
      const partial = !!(cov && cov.missing.length);
      covEl.textContent = partial ? `Measured in ${cov.measured} of ${cov.total} sections` : "";
      covEl.title = partial ? `Not measured in ${cov.missing.join(", ")}` : "";
      covEl.hidden = !partial;
    }
    const cbHost = panel.querySelector(".single-mode .cb-host");
    cbHost.style.display = "";
    cbHost.innerHTML = this._geneColorbarHTML(g);
    // "Expression distributions" launch button — hidden until a valid gene
    // is selected (see the .clear × handler above for the reverse), and
    // only ever shown when at least one supported grouping (Cell Types or
    // Niches — see VIOLIN_GROUPING_PROVIDERS) is available. Rebinding
    // onclick here (rather than once at build time) keeps it always pointing
    // at the CURRENTLY selected gene.
    const violinBtn = panel.querySelector(".single-mode .violin-open-btn");
    if (violinBtn) {
      const hasGrouping = typeof VIOLIN !== "undefined" && VIOLIN.hasAnyGrouping(ctx);
      violinBtn.style.display = hasGrouping ? "" : "none";
      violinBtn.onclick = () => VIOLIN.open(name, ctx);
    }
    // If the violin window is already open, keep it in sync with the new
    // gene (no-op if it's closed — see VIOLIN.onGeneChanged).
    if (typeof VIOLIN !== "undefined") VIOLIN.onGeneChanged(name, ctx);
    // Same direct-callback pattern for the 3D Section Series' Gene
    // Expression analysis — there's no generic VIEWER.paintTabId encoding
    // for "which gene" the way there is for categorical tabs, so a direct
    // notification (no-op if the popup is closed or Gene expression isn't
    // the active Analysis Type's paint source) is the correct mechanism.
    if (typeof SECTIONS !== "undefined") SECTIONS.onGeneChanged(name, ctx);
    // Re-affirm the selection and clear the in-flight mark. The row is already
    // highlighted (see the optimistic call above); this is the "arrived" half.
    this._markGeneRow(panel, name, false);
    // Render through the currently selected single-gene mode. Both modes use
    // this exact fetched vector; Density changes only the presentation layer.
    if (this._mode === "density") this._applyDensityPaint(g);
    else this._applyRawPaint(g);
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();   // the gene view's "+"
  },

  // The bar runs over the scale the cells are painted on, in its own units,
  // from one end of the colour range to the other.
  _geneColorbarHTML(g) {
    const np = this._mode !== "density" ? this._normPaintOf(g) : null;
    const r = this._mode !== "density" && !np ? this._geneRamp(g) : null;
    // A chosen window's ends as its number fields print them.
    const text = (x) => COLOR_RANGE.fmt(x);
    const w = np ? this._geneWindow(g, "log1p_cp10k", np.max || 1)
      : r ? this._geneWindow(g, this._geneScaleTag(r), r.top) : null;
    return (this._mode === "density"
      ? colorbarHTML("", "low", "high", "Smoothed spatial density", GENE_CMAP.cssGradient())
      : np
      ? colorbarHTML("", w.set ? text(w.lo) : "0", w.set ? text(w.hi) : String(+np.max.toPrecision(4)),
                     `log1p CP10K(${g.name})`, GENE_CMAP.cssGradient())
      : colorbarHTML("", w.set ? text(w.lo) : "0", w.set ? text(w.hi) : r.topText, r.label, GENE_CMAP.cssGradient()))
      + geneNotMeasuredLegendHTML(g);
  },

  // ---- the colour range ------------------------------------------------------
  // The stored ramp's tag for the range key: the Values option in force and the
  // ramp's unit, so log1p(CP10K) while its normalisation is on its way (painted
  // on the stored ramp) is a scale of its own.
  _geneScaleTag(ramp) {
    return `${this._geneScaleNow()}|${ramp.unit}`;
  },
  // The window of the scale `tag` (0 to `top`) that gene g is painted over:
  // the user's, when it was set for this gene on this scale of this dataset,
  // else the whole scale. `forget` drops a window set for anything else, so a
  // window never comes back after another gene or another Values option.
  _geneWindow(g, tag, top, forget) {
    const key = `${VIEWER.meta?.name || ""}\u0001${g.name}\u0001${tag}`;
    const r = this._geneRange;
    if (r && r.key === key && typeof COLOR_RANGE !== "undefined") {
      const [lo, hi] = COLOR_RANGE.clampWindow(r.lo, r.hi, 0, top);
      return { key, lo, hi, set: true };
    }
    if (forget) this._geneRange = null;
    return { key, lo: 0, hi: top, set: false };
  },
  // Shows the control for the scale just painted (Raw only: Density and
  // Multi-RGB keep their own scales), or hides it (w null).
  _showGeneRange(g, top, w) {
    const ctl = this._geneRangeCtl;
    if (!ctl) return;
    if (!w || this._mode !== "raw") { ctl.show(false); this._geneRangeOn = null; return; }
    this._geneRangeOn = { g, key: w.key, top };
    ctl.set({ domain: [0, top], window: [w.lo, w.hi], defaults: [0, top] });
    ctl.show(true);
  },
  // The user moved the window: repaint the gene and its colorbar with it. A
  // window back at the whole scale is no window.
  _onGeneRange(lo, hi, info) {
    const on = this._geneRangeOn;
    if (!on || this._mode !== "raw" || VIEWER.multiGene.active || this._current !== on.g.name) return;
    const whole = (info && info.reset) || COLOR_RANGE.isDefault(lo, hi, 0, on.top, 0, on.top);
    this._geneRange = whole ? null : { key: on.key, lo, hi };
    this._applyRawPaint(on.g);
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const cbHost = panel?.querySelector(".single-mode .cb-host");
    if (cbHost && cbHost.style.display !== "none") cbHost.innerHTML = this._geneColorbarHTML(on.g);
  },

  // The ramp the stored values are painted on, for every scale but a ready
  // log1p(CP10K) (_normPaintOf, which stands in the stored values logged while
  // it is on its way). "counts": each value over the gene's largest. Otherwise
  // each value logged once — a stored log as it is (VIEWER._tagGeneVector
  // scale "linear") — over the log of the largest. top is the value at the
  // ramp's end, in the units the colorbar and the live readouts show.
  _geneRamp(g) {
    const text = (x) => (Number.isInteger(x) ? String(x) : String(+x.toPrecision(4)));
    if (this._geneScaleNow() === "counts") {
      const top = g.max > 0 ? g.max : 1;
      return { map: null, top, topText: text(top), label: `counts(${g.name})`, unit: "counts" };
    }
    const map = g.scale === "linear" ? null : (g.logOf || Math.log1p);
    const top = g.logMax || Math.log1p(Math.max(1, g.max || 1));
    return { map, top, topText: text(top), label: g.logLabel || `log1p(${g.name})`, unit: g.logUnit || "log1p" };
  },

  // What the Values switch offers for this dataset: null when there is no
  // choice to make — the stored values ARE log1p(CP10K) (the import's, or the
  // file's, at 10,000 per cell; a base-2 log of them colours the same), or the
  // dataset has no log1p(CP10K) at all (scaled values). counts: the plain
  // counts option, only where the stored values are raw counts. logged: the
  // stored values are a log already.
  _geneScaleOptions(meta) {
    if (typeof EXPRESSION_NORM === "undefined") return null;
    const k = EXPRESSION_NORM.kindOf(meta);
    if (k.kind === "scaled" || EXPRESSION_NORM.sameAsStored(meta)) return null;
    const unit = k.kind.includes("cp10k") ? EXPRESSION_NORM.rawUnit(meta) : "counts";
    return { unit, counts: k.kind === "counts", logged: k.kind.startsWith("log1p"),
             stored: k.log_base === 2 ? `log2(${unit}+1)` : `log1p(${unit})` };
  },
  // The option in force for options o: the session's choice where o offers
  // it, else "stored".
  _geneScaleFor(o) {
    if (!o) return "stored";
    if (this._geneScale === "log1p_cp10k") return "log1p_cp10k";
    return this._geneScale === "counts" && o.counts ? "counts" : "stored";
  },
  _geneScaleNow() {
    return this._geneScaleFor(this._geneScaleOpts);
  },
  _geneScaleRowHTML(meta) {
    const o = this._geneScaleOptions(meta);
    if (!o) return "";
    const cur = this._geneScaleFor(o);
    const btn = (v, label) => `<button type="button" class="pv-seg-btn${cur === v ? " active" : ""}" `
      + `data-gene-scale="${v}" role="radio" aria-checked="${cur === v}">${label}</button>`;
    const help = [
      o.counts ? "counts: the stored raw counts on a linear colour ramp." : "",
      o.logged
        ? `${o.stored}: the values as the dataset stores them, already logged (the default).`
        : `${o.stored}: the stored ${o.counts ? "raw counts" : `${o.unit} values`}, logged only for the colour ramp (the default).`,
      "log1p(CP10K): each cell scaled to 10,000 counts first, then log1p (Scanpy's normalize_total + log1p), "
        + "the scale every statistic in the app reads"
        + (o.unit === "counts" ? ": a cell with more RNA in total no longer reads brighter for it." : "."),
      "The colour bar runs over the chosen scale's own range.",
    ].filter(Boolean).join("\n");
    return `<div class="pp-scale gene-scale${o.counts ? " gene-scale-3" : ""}">
          <span class="pp-label">Values</span>
          <div class="pv-seg pp-scale-seg gene-scale-seg" role="radiogroup" aria-label="Gene expression values">
            ${o.counts ? btn("counts", "counts") : ""}${btn("stored", o.stored)}${btn("log1p_cp10k", "log1p(CP10K)")}
          </div>
          ${helpTip("Values", help, { cls: "pv-help-flush" })}
        </div>`;
  },
  _setGeneScale(v) {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    this._geneScale = v === "log1p_cp10k" || v === "counts" ? v : "stored";
    const cur = this._geneScaleNow();
    panel?.querySelectorAll(".gene-scale [data-gene-scale]").forEach(b => {
      const on = b.dataset.geneScale === cur;
      b.classList.toggle("active", on);
      b.setAttribute("aria-checked", String(on));
    });
    this._refreshGeneColors();
  },

  // The shown gene on log1p(CP10K), once the dataset's normalisation is here:
  // {dense, max} — each cell's log1p(linear(v) * scale[cell]) (NaN where its
  // section did not measure the gene, or the stored value is NaN), and the
  // largest finite one, the top of the ramp. Kept for one gene only (a dense
  // array per cell). null while the normalisation is on its way, or when
  // another scale is chosen. Only the per-cell scale is read, so a dataset
  // that stores its totals is coloured at once (EXPRESSION_NORM.peekScale).
  _normPaintOf(g) {
    if (this._geneScaleNow() !== "log1p_cp10k" || typeof EXPRESSION_NORM === "undefined") return null;
    const norm = EXPRESSION_NORM.peekScale(VIEWER._ctx());
    if (!norm) return null;
    const c = this._normPaint;
    if (c && c.g === g && c.norm === norm) return c;
    const dense = VIEWER.geneDense(g);
    const lin = g.linearOf || null, sc = norm.scale;
    let max = 0;
    for (let k = 0; k < g.indices.length; k++) {
      const i = g.indices[k], v = dense[i];
      if (v !== v) continue;                          // not measured, or a NaN value
      if (!(v > 0)) { dense[i] = 0; continue; }
      const x = Math.log1p((lin ? lin(v) : v) * sc[i]);
      dense[i] = x;
      if (x > max && x !== Infinity) max = x;
    }
    this._normPaint = { g, norm, dense, max };
    return this._normPaint;
  },

  // Section visibility changed (VIEWER.onSectionVisibility): the legend's "Not
  // measured" entry depends on which sections are shown.
  _refreshGeneLegend() {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const cbHost = panel?.querySelector(".single-mode .cb-host");
    if (!cbHost || cbHost.style.display === "none" || !this._current) return;
    const g = VIEWER.geneCache.get(this._current);
    if (g) cbHost.innerHTML = this._geneColorbarHTML(g);
  },

  _applyDensityPaint(g) {
    VIEWER.setGeneDensityVector(g);
    VIEWER.density = true;
    // Keep Raw's per-cell expression paint as the shared visibility source.
    // The main spatial canvas uses only its alpha mask while Heatmap RGB comes
    // from GENE_CMAP; the UMAP inset therefore remains an honest raw-expression
    // view instead of becoming an unrelated neutral silhouette. It runs over
    // the whole scale: the colour range belongs to Raw.
    this._applyRawPaint(g, { whole: true });
    VIEWER._scSync?.();
  },

  // The gene's dense values for the stored ramp, kept for the gene on screen so
  // that a colour-range drag repaints without rebuilding them: `grid`, the
  // stored values (NaN where the cell's section did not measure the gene), and
  // `vals`, the values in the colorbar's units (logged once for a logged ramp).
  _rawDenseOf(g, map) {
    const c = this._rawDense, n = VIEWER.meta?.n_cells || 0, f = VIEWER.fields;
    if (c && c.g === g && c.map === map && c.n === n && c.f === f) return c;
    const grid = VIEWER.geneDense(g);
    this._rawDense = { g, map, n, f, grid, vals: map ? VIEWER.geneDense(g, map) : grid };
    return this._rawDense;
  },

  // Builds and installs the single-gene expression paint. Split out of
  // _pickGene so changing the colormap can re-apply it synchronously from the
  // already-fetched gene, with no refetch and no async token dance.
  //
  // Everything numeric here is untouched by the colormap choice: the same
  // normalization (_geneRamp: v/max, or log1p(v)/log1p(max)), the same "no
  // expression" cutoff (`!v` -> the dim neutral gray), and the same alpha.
  // Only the [0,1] -> RGB lookup goes through GENE_CMAP, which is the same
  // table the colorbar gradient is generated from.
  //
  // The colour range (_geneWindow) sets which part of the scale the ramp spans:
  // a value below the window takes the ramp's first colour, a value above it
  // the last; a measured zero and an unmeasured cell keep their greys. With no
  // window the ramp spans 0 to the top. opts.whole paints over the whole scale
  // whatever the window (Density's visibility mask and UMAP inset).
  _applyRawPaint(g, opts) {
    const whole = !!(opts && opts.whole);
    // log1p(CP10K) colours, when chosen. The normalisation is asked for once
    // per dataset; until it arrives the stored values logged stay on screen,
    // and a dataset that has none (or a failed request) goes back to them,
    // saying why.
    if (this._geneScaleNow() === "log1p_cp10k") {
      const np = this._normPaintOf(g);
      if (np) { this._applyNormPaint(g, np, opts); return; }
      const name = g.name;
      EXPRESSION_NORM.getScale(VIEWER._ctx()).then(() => {
        if (this._current === name && this._geneScaleNow() === "log1p_cp10k") this._refreshGeneColors();
      }, (err) => {
        if (this._geneScaleNow() !== "log1p_cp10k") return;
        toast(`log1p(CP10K) colours are not available: ${err.message}`, "warn");
        this._setGeneScale("stored");
      });
    }
    // The stored counts, or the stored values logged once (_geneRamp).
    const ramp = this._geneRamp(g), map = ramp.map, top = ramp.top;
    const w = this._geneWindow(g, this._geneScaleTag(ramp), top, true);
    const lo = whole ? 0 : w.lo, hi = whole ? top : w.hi, span = hi - lo;
    // Dense lookup; NaN where the cell's section did not measure the gene
    // (VIEWER.geneDense), which is drawn in the not-measured grey — never as
    // the "no expression" grey a measured zero gets.
    const dense = this._rawDenseOf(g, map), gridVals = dense.grid;
    const fn = (i) => {
      const v = gridVals[i];
      // NaN first: `!v` is true for NaN as well as for 0.
      if (v !== v) return VIEWER._nmRGBA;                 // NaN: not measured
      if (!v) return [40, 40, 50, 50];
      const t = ((map ? map(v) : v) - lo) / span;         // clamped by the LUT
      const c = GENE_CMAP.color(t);
      return [c[0], c[1], c[2], 230];
    };
    // The numbers the ramp encodes, in the colorbar's units, for live
    // readouts (VIEWER.paintValues); lo..hi is the colour scale's domain.
    const cmapId = GENE_CMAP.id;
    VIEWER.tagPaintValues(fn, {
      key: `gene:${g.name}`, label: g.name, unit: ramp.unit, source: "gene",
      values: dense.vals, lo, hi, scale: "linear",
      ramp: (t) => GENE_CMAP.color(t, cmapId), zero: "not detected",
      ...(g.unmeasured ? { missing: "not measured" } : {}),
    });
    VIEWER.setPaint(this.id, fn);
    this._showGeneRange(g, top, whole ? null : w);
  },

  // The single-gene paint on log1p(CP10K) (_normPaintOf): the same ramp, "no
  // expression" grey and not-measured grey as the stored colours, the ramp
  // running from 0 to the gene's largest log1p(CP10K), or over the colour
  // range's window of it, as in _applyRawPaint.
  _applyNormPaint(g, np, opts) {
    const whole = !!(opts && opts.whole);
    const top = np.max || 1;
    const w = this._geneWindow(g, "log1p_cp10k", top, true);
    const set = w.set && !whole;
    const lo = set ? w.lo : 0, hi = set ? w.hi : top;
    const dense = np.dense, inv = set ? 1 / (hi - lo) : (np.max > 0 ? 1 / np.max : 0);
    const fn = (i) => {
      const v = dense[i];
      if (v !== v) return VIEWER._nmRGBA;                 // NaN: not measured
      if (!v) return [40, 40, 50, 50];
      const c = GENE_CMAP.color(Math.min(1, (v - lo) * inv));
      return [c[0], c[1], c[2], 230];
    };
    const cmapId = GENE_CMAP.id;
    VIEWER.tagPaintValues(fn, {
      key: `gene:${g.name}:log1p_cp10k`, label: g.name, unit: "log1p CP10K", source: "gene",
      values: dense, lo, hi, scale: "linear",
      ramp: (t) => GENE_CMAP.color(t, cmapId), zero: "not detected",
      ...(g.unmeasured ? { missing: "not measured" } : {}),
    });
    VIEWER.setPaint(this.id, fn);
    this._showGeneRange(g, top, whole ? null : w);
  },

  _renderMulti(ctx) {
    if (typeof EXPORT_ADD !== "undefined") queueMicrotask(() => EXPORT_ADD.sync());   // the gene view's "+"
    const slots = VIEWER.multiGene.slots;
    if (!slots.some(Boolean)) { VIEWER.setPaint(this.id, this._neutralFn()); return; }
    // For each channel, a dense Float32Array of normalized values [0..1], NaN
    // where the cell's section did not measure that channel's gene.
    const ch = slots.map(g => {
      if (!g) return null;
      const logOf = g.logOf || Math.log1p;
      const logmax = g.logMax || Math.log1p(Math.max(1, g.max || 1));
      return VIEWER.geneDense(g, v => logOf(v) / logmax);
    });
    // Channels add, so a missing channel cannot be drawn as "dark": that would
    // be a zero. A cell lacking ANY shown gene is drawn not measured instead.
    const fn = (i) => {
      const r = ch[0] ? ch[0][i] : 0;
      const g = ch[1] ? ch[1][i] : 0;
      const b = ch[2] ? ch[2][i] : 0;
      if (r !== r || g !== g || b !== b) return VIEWER._nmRGBA;   // NaN
      const m = Math.max(r, g, b);
      if (m < 0.02) return [30, 30, 40, 60];
      return [Math.round(r*255), Math.round(g*255), Math.round(b*255), 230];
    };
    VIEWER.setPaint(this.id, fn);
  },
});

// ---- The built-in pathways ------------------------------------------------
// The 50 MSigDB Hallmark gene sets for human and mouse, window.PATHWAY_HALLMARKS
// (pathways.js, generated by scripts/build_pathway_library.py, loaded before
// tabs.js). Reactome and Gene Ontology are searched online (pathwaySources.js
// -> backend/pathways.py); a pathway found there is kept only once it is saved
// to My Pathways.

// =========================================================================
// User-defined ("My Pathways") persistence + merged pathway view.
// Lists typed by hand, customized copies of Hallmarks and saved Reactome / GO
// pathways are stored per dataset in localStorage under pv_pathways_<meta.name>.
// The Hallmarks are NEVER mutated — these live in a separate, versioned,
// fail-safe store. getPathwayGroups() is the ONE merged read-only collection
// consumed by the Pathways tab, the Pathway Gallery and the report designer,
// so there is a single descriptor source (no duplicated navigation state).
// =========================================================================
const MY_PATHWAYS_GROUP = "My Pathways";
const PATHWAY_NAME_MAXLEN = 80;
const PATHWAY_STORE = {
  _key(dsKey) { return "pv_pathways_" + dsKey; },
  // Clean list of valid manual pathways for a dataset. Never throws: malformed
  // or outdated stored data yields [] rather than breaking the Pathways tab.
  list(dsKey) {
    if (!dsKey) return [];
    const raw = STORE.get(this._key(dsKey), null);
    if (!raw || raw.version !== 1 || raw.datasetKey !== dsKey || !Array.isArray(raw.pathways)) return [];
    return raw.pathways.filter(p =>
      p && typeof p.id === "string" && typeof p.name === "string" &&
      Array.isArray(p.genes) && p.genes.length > 0);
  },
  _write(dsKey, pathways) {
    STORE.set(this._key(dsKey), { version: 1, datasetKey: dsKey, pathways });
  },
  findById(dsKey, id) { return this.list(dsKey).find(p => p.id === id) || null; },
  upsert(dsKey, pw) {
    const all = this.list(dsKey);
    const i = all.findIndex(p => p.id === pw.id);
    if (i >= 0) all[i] = pw; else all.push(pw);
    this._write(dsKey, all);
    return pw;
  },
  remove(dsKey, id) { this._write(dsKey, this.list(dsKey).filter(p => p.id !== id)); },
  // Stable generated id — identity never depends on the name or a timestamp.
  newId() {
    const r = (typeof crypto !== "undefined" && crypto.randomUUID)
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 8) + Date.now().toString(36);
    return "usr_" + r;
  },
  nowISO() { return new Date().toISOString(); },
};

// The species the current dataset's pathways are matched in (pathwaySources.js:
// the person's choice, else the dataset's organism, else its gene names).
function pathwaySpecies() {
  if (typeof PATHWAY_SOURCES === "undefined" || typeof VIEWER === "undefined" || !VIEWER.meta) return "mouse";
  return PATHWAY_SOURCES.species(VIEWER.meta, VIEWER.geneIndex && VIEWER.geneIndex.genes);
}

// The Hallmarks as the shared descriptor shape {id, name, source, genes, …},
// one group per process category, genes in `species`. Built once per species;
// the arrays are the library's own and are never mutated.
const _HALLMARK_GROUPS = {};
function hallmarkGroups(species) {
  const lib = (typeof window !== "undefined" && window.PATHWAY_HALLMARKS) || null;
  if (!lib) return {};
  if (!_HALLMARK_GROUPS[species]) {
    const out = {};
    for (const c of lib.categories) out[c] = [];
    for (const s of lib.sets) {
      (out[s.category] || (out[s.category] = [])).push({
        id: s.id, name: s.name, source: "hallmark", category: s.category,
        description: s.description,
        // MSigDB's collections page for the species the genes come from.
        url: (lib.collectionUrls && lib.collectionUrls[species]) || null,
        genes: species === "human" ? s.human : s.mouse,
      });
    }
    _HALLMARK_GROUPS[species] = out;
  }
  return _HALLMARK_GROUPS[species];
}

// Merged, read-only groups for a dataset: the Hallmarks by process category
// (in the dataset's species), then "My Pathways".
function getPathwayGroups(dsKey) {
  const out = Object.assign({}, hallmarkGroups(pathwaySpecies()));
  out[MY_PATHWAYS_GROUP] = PATHWAY_STORE.list(dsKey);
  return out;
}

// THE gene matcher: a symbol -> {name, i} of the dataset's gene, or null.
// Case-folded first (Hif1a / HIF1A), then the dataset's aliases for the
// pathway species (PATHWAY_SOURCES.ensureAliases): the current symbol of a
// gene the panel names the old way (Sting1 -> Tmem173), or an unambiguous
// alias (CD25 -> Il2ra). Scoring, the editor, the chips and every count use
// it, so a gene is never found in one place and missing in another.
function _lookupGene(sym, geneIndex) {
  if (!geneIndex || !geneIndex.genes) return null;
  if (!geneIndex._lcMap) {
    geneIndex._lcMap = new Map();
    for (let i = 0; i < geneIndex.genes.length; i++)
      geneIndex._lcMap.set(geneIndex.genes[i].toLowerCase(), { name: geneIndex.genes[i], i });
  }
  const key = String(sym).trim().toLowerCase();
  const hit = geneIndex._lcMap.get(key);
  if (hit) return hit;
  const alias = geneIndex._aliasMap ? geneIndex._aliasMap.get(key) : null;
  return alias ? (geneIndex._lcMap.get(String(alias).toLowerCase()) || null) : null;
}

// The dataset's CANONICAL name for a symbol (or null), through _lookupGene.
function _resolveGene(sym, geneIndex) {
  const hit = _lookupGene(sym, geneIndex);
  return hit ? hit.name : null;
}

// =========================================================================
// TAB: Pathways (module scoring) — a primary sidebar tab. Gene sets come from
// three places, one tab each, plus the person's own:
//   Hallmark  the 50 MSigDB Hallmarks, built in (no internet needed);
//   Reactome  searched online, human pathways mapped to the dataset's species;
//   GO        searched online, biological processes in the dataset's species;
//   Mine      My Pathways: typed lists, customized Hallmarks, saved pathways.
// Choosing a pathway shows its genes as chips — measured, measured under an
// older name, or not on this panel — and fills the gene box; Score runs the
// scanpy-style _computeModuleScore + icefire _renderPathway below, with
// VIEWER.pathway as the shared result. The Pathway Gallery
// (pathwayGallery.js) drives THIS tab's _computeModuleScore/_pwState.
// =========================================================================
TABS.register({
  id: "pathways", icon: "schema", label: "Pathways",
  // Placed immediately after Genes (priority 30) so it sits next to Gene
  // expression in the sidebar, before Obsm (40)/Cats (50)/etc.
  priority: 31,
  // Same capability check the Genes tab uses: pathway scoring needs a gene
  // index and nothing more (a typed list works without any library). Fails
  // closed on gene-less datasets (tab hidden), and _computeModuleScore itself
  // returns a zero-filled result if the gene index has not finished loading —
  // so the UI can render before data is ready.
  visible(meta) { return meta.genes && meta.genes.n_genes > 0; },

  build(panel, ctx) {
    const lib = (typeof window !== "undefined" && window.PATHWAY_HALLMARKS) || null;
    const PH = globalThis.PARAM_HELP || null;
    const dsKey = () => (VIEWER.meta && VIEWER.meta.name) || null;
    const species = () => pathwaySpecies();
    const SRC_NAME = { hallmark: "Hallmark", reactome: "Reactome", go: "GO", mine: "My Pathways" };
    const PLACEHOLDER = {
      hallmark: "Search the Hallmarks or a gene…",
      reactome: "Search Reactome, e.g. Wnt…",
      go: "Search GO, e.g. hypoxia…",
      mine: "Search my pathways or a gene…",
    };
    const SOURCE_HELP = {
      hallmark: `The 50 MSigDB Hallmark gene sets${lib ? ` (release ${lib.release})` : ""}, built into the app, so no internet is needed. Each one sums up a well-defined biological state or process; they are grouped by the process categories of Liberzon et al. 2015. Mouse data uses MSigDB's own mouse lists. Licence CC BY 4.0.`,
      reactome: "Searches Reactome's expert-curated human pathways (reactome.org), so it needs an internet connection. Search by name or by ID (R-HSA-…). For mouse data, each gene becomes its mouse orthologs. Free to use (CC0).",
      go: "Searches Gene Ontology biological processes through QuickGO (EMBL-EBI), so it needs an internet connection. Search by name or by ID (GO:…). A term's genes include those of its more specific terms, in the chosen species. Licence CC BY 4.0.",
      mine: "Your own gene sets for this dataset, kept in this browser: lists you typed, Hallmarks you customized, and Reactome or GO pathways you saved. They appear in the Pathway Gallery too.",
    };
    const CURATED_HELP = "On: genes with experimental or curator-reviewed evidence only, as in MSigDB's GO sets. Off: also genes annotated by computer prediction, so more genes but less certain ones.";

    panel.innerHTML = `
      ${panelHead("Pathway analysis", "module scores")}
      <div class="panel-section pathway-mode">
        <button type="button" class="btn-mini pathway-gallery-open" style="width:100%; margin-bottom:8px" aria-pressed="false">Open Pathway Gallery</button>
        <div class="pp-species">
          <span class="pp-label">Species</span>
          <div class="pv-seg pp-species-seg" role="radiogroup" aria-label="Species">
            <button type="button" class="pv-seg-btn" data-species="mouse" role="radio" aria-checked="false">Mouse</button>
            <button type="button" class="pv-seg-btn" data-species="human" role="radio" aria-checked="false">Human</button>
          </div>
          <span class="pp-help-slot" data-help="species"></span>
        </div>
        <div class="pv-seg pp-sources" role="tablist" aria-label="Where the pathways come from">
          <button type="button" class="pv-seg-btn" data-src="hallmark" role="tab" aria-selected="false">Hallmark</button>
          <button type="button" class="pv-seg-btn" data-src="reactome" role="tab" aria-selected="false">Reactome</button>
          <button type="button" class="pv-seg-btn" data-src="go" role="tab" aria-selected="false">GO</button>
          <button type="button" class="pv-seg-btn" data-src="mine" role="tab" aria-selected="false">Mine</button>
        </div>
        <div class="pp-pane" role="tabpanel">
          <div class="pp-searchrow">
            <input class="input pp-search" type="search" autocomplete="off" spellcheck="false" aria-label="Search">
            <span class="pp-help-slot" data-help="source"></span>
          </div>
          <label class="pp-curated" hidden>
            <input type="checkbox" class="pp-curated-box">
            <span>Curated annotations only</span>
            <span class="pp-help-slot" data-help="curated"></span>
          </label>
          <div class="pp-counter muted" role="status" aria-live="polite"></div>
          <div class="pp-results"></div>
        </div>
        <div class="pp-selected" hidden></div>
        <div class="pp-quickscore">
          <div class="pp-quickscore-label muted pv-help-row">Quick score (not saved)${helpTip("Quick score", "The selected pathway's genes, or paste a gene list of your own to score it without adding it to My Pathways.")}</div>
          <textarea class="input pathway-textarea" placeholder="Paste comma / space / newline-separated genes…"></textarea>
          <div class="panel-actions">
            <button class="btn btn-primary pathway-run">Score</button>
            <button class="btn pathway-clear">Clear</button>
            <button type="button" class="btn-mini pathway-export" aria-label="Add this score to the export"><span class="material-symbols-outlined" aria-hidden="true">library_add</span></button>
          </div>
        </div>
        <div class="pathway-status"></div>
        <div class="pp-scale">
          <span class="pp-label">Colour scale</span>
          <div class="pv-seg pp-scale-seg" role="radiogroup" aria-label="Colour scale">
            <button type="button" class="pv-seg-btn" data-scale="fixed" role="radio" aria-checked="false">${PATHWAY_COLOR.LABELS.fixed}</button>
            <button type="button" class="pv-seg-btn" data-scale="auto" role="radio" aria-checked="false">${PATHWAY_COLOR.LABELS.auto}</button>
          </div>
          ${helpTip("Colour scale", PATHWAY_COLOR.HELP, { cls: "pv-help-flush" })}
        </div>
        <div class="cb-host" style="display:none"></div>
      </div>
    `;

    const ta = panel.querySelector(".pathway-textarea");
    const resultsEl = panel.querySelector(".pp-results");
    const searchEl = panel.querySelector(".pp-search");
    const counterEl = panel.querySelector(".pp-counter");
    const statusEl = panel.querySelector(".pathway-status");
    const selEl = panel.querySelector(".pp-selected");
    const curatedEl = panel.querySelector(".pp-curated");
    const curatedBox = panel.querySelector(".pp-curated-box");

    // The "?" buttons whose text depends on the state (species, source tab).
    const helpBtn = {};
    for (const slot of panel.querySelectorAll(".pp-help-slot")) {
      const which = slot.dataset.help;
      const text = which === "species" ? "Species" : which === "curated" ? CURATED_HELP : SOURCE_HELP.hallmark;
      const about = which === "species" ? "Species" : which === "curated" ? "Curated annotations only" : "Pathway source";
      const b = PH ? PH.button(about, text, { cls: "pv-help-flush" }) : null;
      if (b) { slot.replaceWith(b); helpBtn[which] = b; } else slot.remove();
    }
    const setHelp = (which, text) => { if (helpBtn[which] && PH) PH.set(helpBtn[which], text); };

    // Picker state lives on `this` so tab switches and the gallery keep it; a
    // new dataset starts afresh (an open editor or a selection never crosses).
    if (this._pwDatasetKey !== dsKey()) { this._pwDatasetKey = dsKey(); this._editor = null; this._pwState = null; }
    if (!this._pwState) {
      this._pwState = {
        source: "hallmark", activeId: null, selected: null, curated: true,
        query: { hallmark: "", reactome: "", go: "", mine: "" },
        results: { reactome: null, go: null },
      };
    }
    if (this._editor === undefined) this._editor = null;
    const st = this._pwState;

    const _matchesQuery = (p, q) => {
      if (!q) return true;
      if (p.name.toLowerCase().includes(q)) return true;
      if (p.id && p.id.toLowerCase().includes(q)) return true;
      for (const g of (p.genes || [])) if (g.toLowerCase().includes(q)) return true;
      return false;
    };
    const measured = (genes) => {
      const gi = ctx.geneIndex;
      if (!gi) return null;
      let n = 0;
      for (const g of genes || []) if (_lookupGene(g, gi)) n++;
      return n;
    };
    const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : (many || one + "s")}`;
    const findHallmark = (id) => {
      const groups = hallmarkGroups(species());
      for (const c of Object.keys(groups)) { const hit = groups[c].find(p => p.id === id); if (hit) return hit; }
      return null;
    };

    // ---- selection --------------------------------------------------------
    // A built-in or saved pathway: fill the gene box, mark the row, show the
    // card. Scoring stays on the Score button (and the gallery's click).
    const selectDescriptor = (p) => {
      st.activeId = p.id;
      st.selected = p;
      ta.value = (p.genes || []).join(", ");
      this._pwScoreToken = (this._pwScoreToken || 0) + 1;
      renderList();
      renderSelected();
    };
    // A Reactome or GO pathway: its genes are fetched in the current species
    // (and, for GO, the evidence setting) when it is chosen.
    const selectOnline = async (source, item) => {
      const sp = species();
      const evidence = source === "go" ? (st.curated ? "curated" : "all") : null;
      const id = `${source}:${item.id}`;
      st.activeId = id;
      st.selected = { id, source, ref: item.id, name: item.name, loading: true };
      renderList();
      renderSelected();
      try {
        const g = await PATHWAY_SOURCES.genes(source, item.id, sp, evidence);
        if (st.activeId !== id) return;                          // a newer choice
        st.selected = {
          id, source, ref: g.id, name: g.name, description: g.description, url: g.url,
          release: g.release, species: g.species, evidence: g.evidence, genes: g.genes,
          mapped: g.mapped || [], unmapped: g.unmapped || [], broad: !!g.broad,
          truncated: !!g.truncated, nSource: g.n_source,
        };
        ta.value = g.genes.join(", ");
        this._pwScoreToken = (this._pwScoreToken || 0) + 1;
      } catch (e) {
        if (st.activeId !== id) return;
        st.selected = { id, source, ref: item.id, name: item.name, error: (e && e.message) || String(e), code: e && e.code };
      }
      renderList();
      renderSelected();
    };
    // Leaving a source drops the pathway chosen there: its card, its row
    // highlight and an answer still on its way. The gene box empties too —
    // unless it was edited, so a list the person typed is never lost.
    const clearSelection = () => {
      const s = st.selected;
      if (!s) return;
      if (s.genes && ta.value === s.genes.join(", ")) ta.value = "";
      st.selected = null;
      st.activeId = null;
    };
    const switchSource = (src) => {
      if (st.source !== src) {
        st.source = src;
        const s = st.selected;
        if (s && (s.mine ? "mine" : s.source) !== src) clearSelection();
      }
      renderList();
      renderSelected();
    };
    // A saved copy of this online pathway, if there is one (same database,
    // ID, species and evidence).
    const savedCopy = (s) => PATHWAY_STORE.list(dsKey()).find(p => p.ref && p.ref.db === s.source
      && p.ref.id === s.ref && p.ref.species === s.species && (p.ref.evidence || null) === (s.evidence || null)) || null;
    const saveOnline = () => {
      const s = st.selected;
      if (!s || !s.genes || !s.genes.length || !dsKey()) return;
      const dup = savedCopy(s);
      if (dup) { st.source = "mine"; selectDescriptor(Object.assign({}, dup, { mine: true })); return; }
      const others = PATHWAY_STORE.list(dsKey());
      const base = s.name.slice(0, PATHWAY_NAME_MAXLEN);
      let name = base, n = 2;
      while (others.some(p => p.name.toLowerCase() === name.toLowerCase())) name = `${s.name.slice(0, PATHWAY_NAME_MAXLEN - 6)} (${n++})`;
      const now = PATHWAY_STORE.nowISO();
      PATHWAY_STORE.upsert(dsKey(), {
        id: PATHWAY_STORE.newId(), name, genes: s.genes.slice(), source: s.source,
        ref: { db: s.source, id: s.ref, release: s.release || null, species: s.species,
               evidence: s.evidence || null, url: s.url || null,
               description: String(s.description || "").slice(0, 1500) },
        derivedFrom: null, createdAt: now, updatedAt: now,
      });
      if (typeof toast === "function") toast(`Saved “${name}” to My Pathways`, "ok");
      renderSelected();
    };

    // ---- the selected pathway's card --------------------------------------
    const clip = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s; };
    const metaLine = (s) => {
      if (s.mine) {
        if (s.ref) return `My Pathways · ${s.ref.db === "reactome" ? `Reactome ${s.ref.id}` : s.ref.id} · ${s.ref.species} genes`;
        if (s.source === "modified_builtin") return `My Pathways · modified${s.derivedFrom ? ` from ${s.derivedFrom.name}` : ""}`;
        return "My Pathways · your own list";
      }
      if (s.source === "hallmark") return `MSigDB Hallmark ${lib ? lib.release : ""} · ${s.category} · ${species()} genes`;
      const id = s.source === "reactome" ? `Reactome ${s.ref}` : s.ref;      // a GO ID says GO itself
      const rel = s.release ? ` · release ${s.release}` : "";
      const ev = s.source === "go" && s.evidence ? ` · ${s.evidence === "all" ? "all evidence" : "curated"}` : "";
      return `${id}${rel}${ev}${s.species ? ` · ${s.species} genes` : ""}`;
    };
    const selHelp = (s) => {
      if (s.mine) {
        const r = s.ref;
        const when = s.updatedAt ? `Saved ${String(s.updatedAt).slice(0, 10)}.` : "";
        if (r) return [clip(r.description, 600), `${r.db === "reactome" ? "Reactome" : "Gene Ontology"} ${r.id}${r.release ? `, release ${r.release}` : ""}; ${r.species} genes${r.evidence ? `, ${r.evidence === "all" ? "all evidence" : "curated evidence"}` : ""}. ${when}`].filter(Boolean).join("\n\n");
        return `${s.derivedFrom ? `A modified copy of “${s.derivedFrom.name}”. ` : "A list you made. "}${when}`;
      }
      if (s.source === "hallmark") {
        const mouse = species() === "mouse" && lib ? `\nMouse genes: ${lib.mouseCitation}` : "";
        return `${s.description}\n\nMSigDB Hallmark${lib ? ` ${lib.release}, ${lib.license}. ${lib.citation}` : ""}${mouse}`;
      }
      if (s.source === "reactome") {
        return `${clip(s.description, 700)}\n\nReactome ${s.ref}${s.release ? `, release ${s.release}` : ""} (CC0).`
          + (s.species === "mouse" ? " The mouse genes are the orthologs of the human pathway's genes (HGNC HCOP)." : "");
      }
      return `${clip(s.description, 700)}\n\nGene Ontology ${s.ref}${s.release ? `, release ${s.release}` : ""} (CC BY 4.0), through QuickGO (EMBL-EBI). Includes the genes of its more specific terms; ${s.evidence === "all" ? "all evidence, computer predictions included" : "curated evidence only"}.`;
    };
    const renderSelected = () => {
      const s = st.selected;
      if (!s) { selEl.hidden = true; selEl.innerHTML = ""; return; }
      selEl.hidden = false;
      const head = `<div class="pp-sel-head"><span class="pp-sel-name">${escapeHtml(s.name || s.ref || "")}</span><span class="pp-sel-help"></span></div>`;
      if (s.loading) {
        selEl.innerHTML = `${head}<div class="pp-sel-meta">${escapeHtml(SRC_NAME[s.source])} ${escapeHtml(s.ref)}</div><div class="pp-sel-sum pp-sel-busy">Fetching genes…</div>`;
        return;
      }
      if (s.error) {
        selEl.innerHTML = `${head}<div class="pp-error" role="alert"><span class="material-symbols-outlined" aria-hidden="true">${s.code === "offline" ? "wifi_off" : "error"}</span><span class="pp-error-msg"></span><button type="button" class="btn-mini pp-retry">Retry</button></div>`;
        selEl.querySelector(".pp-error-msg").textContent = s.error;
        selEl.querySelector(".pp-retry").onclick = () => selectOnline(s.source, { id: s.ref, name: s.name });
        return;
      }
      const gi = ctx.geneIndex;
      const fromHuman = new Map();
      for (const m of s.mapped || []) if (!fromHuman.has(m.to)) fromHuman.set(m.to, m.from);
      const chips = (s.genes || []).map(g => {
        const hit = gi ? _lookupGene(g, gi) : null;
        const renamed = !!hit && hit.name.toLowerCase() !== String(g).toLowerCase();
        return { g, hit, renamed, from: fromHuman.get(g) || null };
      });
      chips.sort((a, b) => (!a.hit) - (!b.hit) || a.g.localeCompare(b.g));
      const n = chips.length, ok = chips.filter(c => c.hit).length, rn = chips.filter(c => c.renamed).length;
      const bits = [gi ? `${ok.toLocaleString()} of ${plural(n, "gene")} measured` : plural(n, "gene")];
      if (rn) bits.push(`${rn} under an older name`);
      const unmapped = s.unmapped || [];
      const LIMIT = 400;
      const chipHtml = chips.slice(0, LIMIT).map(c => {
        const tip = (!c.hit ? "Not measured in this dataset" : c.renamed ? `Measured here as ${c.hit.name}` : "Measured")
          + (c.from ? ` · the mouse ortholog of human ${c.from}` : "");
        const cls = "pp-chip" + (!c.hit ? " is-missing" : c.renamed ? " is-renamed" : "");
        return `<span class="${cls}" title="${escapeHtml(tip)}">${escapeHtml(c.g)}${c.renamed ? `<span class="pp-chip-alt">${escapeHtml(c.hit.name)}</span>` : ""}</span>`;
      }).join("") + (n > LIMIT ? `<span class="pp-chips-more">+${(n - LIMIT).toLocaleString()} more in the gene box</span>` : "");
      const notes = [];
      if (unmapped.length) notes.push(`<span class="pp-note" title="${escapeHtml(unmapped.join(", "))}">${plural(unmapped.length, "human gene")} without a mouse ortholog</span>`);
      if (s.truncated) notes.push(`<span class="pp-note">GO's list stops at 50,000 annotations</span>`);
      else if (s.broad) notes.push(`<span class="pp-note">A broad set: a score over this many genes says little</span>`);
      let actions = "";
      if (s.mine) {
        actions = `<button type="button" class="btn-mini pp-edit">Edit</button>`;
      } else if (s.source === "hallmark") {
        actions = `<button type="button" class="btn-mini pp-customize">Customize</button>`;
      } else {
        const dup = savedCopy(s);
        actions = dup ? `<button type="button" class="btn-mini pp-open-saved">Saved · open in Mine</button>`
          : `<button type="button" class="btn-mini pp-save">Save to My Pathways</button>`;
      }
      const url = s.mine ? (s.ref && s.ref.url) : s.url;
      const site = url ? (url.includes("reactome") ? "Reactome" : url.includes("QuickGO") ? "QuickGO" : "MSigDB") : "";
      if (url && /^https:\/\//.test(url)) actions += `<a class="pp-link" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${site} <span aria-hidden="true">↗</span></a>`;
      selEl.innerHTML = `${head}
        <div class="pp-sel-meta">${escapeHtml(metaLine(s))}</div>
        <div class="pp-sel-sum">${bits.join(" · ")}</div>
        <div class="pp-chips" aria-label="Genes of ${escapeHtml(s.name || "")}">${chipHtml}</div>
        ${notes.length ? `<div class="pp-notes">${notes.join("")}</div>` : ""}
        <div class="pp-sel-actions">${actions}</div>`;
      const hb = PH ? PH.button(s.name || "this pathway", selHelp(s), { cls: "pv-help-flush" }) : null;
      const slot = selEl.querySelector(".pp-sel-help");
      if (hb) slot.replaceWith(hb); else slot.remove();
      selEl.querySelector(".pp-save")?.addEventListener("click", saveOnline);
      selEl.querySelector(".pp-open-saved")?.addEventListener("click", saveOnline);
      selEl.querySelector(".pp-customize")?.addEventListener("click", () => openEditor("customize", s));
      selEl.querySelector(".pp-edit")?.addEventListener("click", () => {
        const p = PATHWAY_STORE.findById(dsKey(), s.id);
        if (p) openEditor("edit", p);
      });
    };

    // ---- inline editor (create / customize a Hallmark / edit my own) -------
    const announce = (msg) => { const v = panel.querySelector(".ppe-validation"); if (v) v.textContent = msg; };
    // THE single gene tokenizer + resolver for the whole editor. Accepts a
    // string OR an array; splits every item on commas / whitespace / newlines
    // (so "Cd3e, Cd4 Cd8a\nFoxp3" and mixed separators all work), trims, skips
    // empties, resolves each token to its canonical dataset name via the shared
    // _resolveGene (case-folded, then aliases), and dedupes case-insensitively.
    // Returns the resolved canonical names (`valid`) and the unresolved raw
    // tokens (`bad`). Used by Enter, the Add button, paste, autocomplete
    // selection AND the customize/edit prefill — one path, never a second parser.
    const splitGenes = (raw) => {
      const gi = ctx.geneIndex;
      const tokens = (Array.isArray(raw) ? raw : [raw])
        .flatMap(x => String(x).split(/[\s,]+/))
        .map(s => s.trim()).filter(Boolean);
      const seen = new Set(), seenBad = new Set(), valid = [], bad = [];
      for (const t of tokens) {
        const canon = _resolveGene(t, gi);
        if (!canon) { const lb = t.toLowerCase(); if (!seenBad.has(lb)) { seenBad.add(lb); bad.push(t); } continue; }
        const lc = canon.toLowerCase();
        if (!seen.has(lc)) { seen.add(lc); valid.push(canon); }
      }
      return { valid, bad };
    };
    // Merge parsed input into the current editor draft (dedup vs what's already
    // there). The ONE entry point every add gesture funnels through.
    const addGenesFromInput = (raw) => {
      const ed = this._editor; if (!ed) return { added: 0, badAdded: 0 };
      const { valid, bad } = splitGenes(raw);
      const have = new Set(ed.genes.map(g => g.toLowerCase()));
      const haveBad = new Set(ed.bad.map(g => g.toLowerCase()));
      let added = 0, badAdded = 0;
      for (const g of valid) { const lc = g.toLowerCase(); if (!have.has(lc)) { ed.genes.push(g); have.add(lc); added++; } }
      for (const g of bad) { const lc = g.toLowerCase(); if (!haveBad.has(lc)) { ed.bad.push(g); haveBad.add(lc); badAdded++; } }
      if (added || badAdded) ed.dirty = true;
      renderEditorGenes();
      return { added, badAdded };
    };
    const openEditor = (mode, src) => {
      let name = "", genes = [], bad = [], derivedFrom = null, id = null, source = "manual", ref = null;
      if (mode === "customize") {
        name = src.name;
        ({ valid: genes, bad } = splitGenes(src.genes || []));
        derivedFrom = { id: src.id, name: src.name, source: src.source || null };
        source = "modified_builtin";
      } else if (mode === "edit") {
        name = src.name; id = src.id; source = src.source || "manual";
        derivedFrom = src.derivedFrom || null; ref = src.ref || null;
        ({ valid: genes, bad } = splitGenes(src.genes || []));
      }
      this._editor = { open: true, mode, id, name, genes, bad, derivedFrom, source, ref, dirty: false };
      switchSource("mine");
      panel.querySelector(".ppe-name")?.focus();
    };
    const closeEditor = () => { this._editor = null; };
    // Refresh ONLY the editor's chips + validation (keeps the name/gene inputs
    // and their focus intact — a full list render would rebuild them).
    const renderEditorGenes = () => {
      const ed = this._editor; if (!ed) return;
      const chipsEl = panel.querySelector(".ppe-genes");
      const valEl = panel.querySelector(".ppe-validation");
      if (!chipsEl) return;
      chipsEl.innerHTML = "";
      ed.genes.forEach((g) => {
        const chip = document.createElement("span");
        chip.className = "ppe-chip";
        chip.innerHTML = `<span class="ppe-chip-name">${escapeHtml(g)}</span><button type="button" class="ppe-chip-x" aria-label="Remove ${escapeHtml(g)}">×</button>`;
        chip.querySelector(".ppe-chip-x").onclick = () => { ed.genes = ed.genes.filter(x => x !== g); ed.dirty = true; renderEditorGenes(); };
        chipsEl.appendChild(chip);
      });
      ed.bad.forEach((g) => {
        const chip = document.createElement("span");
        chip.className = "ppe-chip ppe-chip-bad";
        chip.innerHTML = `<span class="ppe-chip-name">${escapeHtml(g)}</span><span class="ppe-chip-tag">unavailable</span><button type="button" class="ppe-chip-x" aria-label="Remove ${escapeHtml(g)}">×</button>`;
        chip.querySelector(".ppe-chip-x").onclick = () => { ed.bad = ed.bad.filter(x => x !== g); ed.dirty = true; renderEditorGenes(); };
        chipsEl.appendChild(chip);
      });
      if (valEl) valEl.textContent = `${ed.genes.length} valid gene${ed.genes.length === 1 ? "" : "s"}`
        + (ed.bad.length ? ` · ${ed.bad.length} unavailable in this dataset` : "");
    };
    const doSave = () => {
      const ed = this._editor; if (!ed) return;
      const nameRaw = (panel.querySelector(".ppe-name")?.value || "").trim().slice(0, PATHWAY_NAME_MAXLEN);
      if (!nameRaw) { announce("Enter a pathway name."); panel.querySelector(".ppe-name")?.focus(); return; }
      // Require at least one VALID gene; unavailable genes do not block —
      // they are excluded (never silently) after an explicit confirmation below.
      if (!ed.genes.length) { announce("Add at least one gene that exists in this dataset before saving."); return; }
      const others = PATHWAY_STORE.list(dsKey()).filter(p => p.id !== ed.id);
      if (others.some(p => p.name.toLowerCase() === nameRaw.toLowerCase())) {
        // Do not silently overwrite — suggest a deterministic suffix and let the
        // user confirm with a second Save (name box is pre-filled with it).
        let n = 2; while (others.some(p => p.name.toLowerCase() === `${nameRaw} (${n})`.toLowerCase())) n++;
        const suggestion = `${nameRaw} (${n})`;
        panel.querySelector(".ppe-name").value = suggestion;
        ed.name = suggestion;
        announce(`A pathway named "${nameRaw}" already exists. Suggested "${suggestion}" — press Save to confirm.`);
        panel.querySelector(".ppe-name")?.focus();
        return;
      }
      // Save the valid subset, but never silently drop the unavailable ones:
      // report exactly which genes are excluded and require confirmation.
      if (ed.bad.length) {
        const excl = ed.bad.join(", ");
        if (!confirm(`${ed.bad.length} gene${ed.bad.length === 1 ? " is" : "s are"} not in this dataset and will be excluded:\n${excl}\n\nSave "${nameRaw}" with the ${ed.genes.length} valid gene${ed.genes.length === 1 ? "" : "s"}?`)) return;
      }
      const now = PATHWAY_STORE.nowISO();
      const id = ed.id || PATHWAY_STORE.newId();
      const prev = ed.id ? PATHWAY_STORE.findById(dsKey(), ed.id) : null;
      // An edited Reactome / GO pathway is no longer the database's list: it
      // keeps where it came from (derivedFrom), not the claim to BE it (ref).
      const edited = prev && prev.ref && (prev.genes.join("\n") !== ed.genes.join("\n"));
      const saved = PATHWAY_STORE.upsert(dsKey(), {
        id, name: nameRaw, genes: ed.genes.slice(),
        source: edited ? "modified_builtin" : ed.source,
        derivedFrom: edited ? { id: prev.ref.id, name: prev.name, source: prev.ref.db } : (ed.derivedFrom || null),
        ref: edited ? null : (ed.ref || null),
        createdAt: (prev && prev.createdAt) || now, updatedAt: now,
      });
      closeEditor();
      st.source = "mine";
      selectDescriptor(Object.assign({}, saved, { mine: true }));
      // Move focus to the saved row.
      resultsEl.querySelector(`.pp-preset[data-pw-id="${id}"] .pp-row-main`)?.focus?.();
    };
    const cancelEditor = () => {
      const ed = this._editor;
      if (ed && ed.dirty && !confirm("Discard unsaved changes to this pathway?")) return;
      closeEditor();
      renderList();
    };
    const duplicateManual = (p) => {
      const now = PATHWAY_STORE.nowISO();
      const others = PATHWAY_STORE.list(dsKey());
      let base = `${p.name} (copy)`, n = 1, name = base;
      while (others.some(x => x.name.toLowerCase() === name.toLowerCase())) { n++; name = `${p.name} (copy ${n})`; }
      const id = PATHWAY_STORE.newId();
      const copy = PATHWAY_STORE.upsert(dsKey(), { id, name, genes: (p.genes || []).slice(),
        source: p.source || "manual", derivedFrom: p.derivedFrom || null, ref: p.ref || null,
        createdAt: now, updatedAt: now });
      selectDescriptor(Object.assign({}, copy, { mine: true }));
    };
    const deleteManual = (p) => {
      if (!confirm(`Delete the pathway "${p.name}"? This cannot be undone.`)) return;
      PATHWAY_STORE.remove(dsKey(), p.id);
      // If the deleted pathway was the active selection/result, clear it safely
      // and invalidate any pending score so a stale result can't repaint.
      if (st.activeId === p.id) {
        st.activeId = null;
        st.selected = null;
        this._pwScoreToken = (this._pwScoreToken || 0) + 1;
        if (VIEWER.pathway) {
          VIEWER.pathway = null;
          const cb = panel.querySelector(".pathway-mode .cb-host"); if (cb) cb.style.display = "none";
          if (statusEl) statusEl.textContent = "";
          VIEWER.setPaint(this.id, this._neutralFn());
        }
      }
      if (this._editor && this._editor.id === p.id) closeEditor();
      renderList();
      renderSelected();
    };

    // Wire the editor's searchable gene input (reuses the dot-plot suggest
    // pattern). Called once per list render while the editor is open.
    const wireGeneInput = () => {
      const ed = this._editor; if (!ed) return;
      const search = panel.querySelector(".ppe-gene-search");
      const suggest = panel.querySelector(".ppe-suggest");
      const nameInput = panel.querySelector(".ppe-name");
      if (nameInput) nameInput.oninput = () => { ed.name = nameInput.value; ed.dirty = true; };
      if (!search || !suggest) return;
      let matches = [], active = -1;
      const draw = (qraw) => {
        const gi = ctx.geneIndex; const q = (qraw || "").trim().toLowerCase();
        if (!gi || !q) { suggest.classList.remove("visible"); return; }
        const have = new Set(ed.genes.map(g => g.toLowerCase()));
        const out = [];
        for (let i = 0; i < gi.genes.length; i++) {
          if (gi.genes[i].toLowerCase().includes(q)) { out.push({ name: gi.genes[i], nnz: gi.nnz[i] }); if (out.length >= 60) break; }
        }
        out.sort((a, b) => b.nnz - a.nnz);
        matches = out.slice(0, 12); active = matches.length ? 0 : -1;
        if (!matches.length) { suggest.classList.remove("visible"); return; }
        suggest.innerHTML = matches.map((m, i) => {
          const taken = have.has(m.name.toLowerCase());
          return `<li class="${taken ? "disabled" : ""} ${i === active ? "active" : ""}" data-name="${escapeHtml(m.name)}"><span>${escapeHtml(m.name)}</span><span class="axis-suggest-nnz">${fmtCells(m.nnz)}${taken ? " · added" : ""}</span></li>`;
        }).join("");
        suggest.classList.add("visible");
      };
      const addBtn = panel.querySelector(".ppe-gene-add");
      const commit = (raw) => {
        // ONE shared path — parse (multi-gene, mixed separators), resolve,
        // dedupe, add valid to chips + unresolved to "unavailable", clear input.
        addGenesFromInput(raw);
        search.value = ""; suggest.classList.remove("visible");
      };
      search.oninput = () => draw(search.value);
      search.onfocus = () => { if (search.value.trim()) draw(search.value); };
      search.onblur = () => setTimeout(() => suggest.classList.remove("visible"), 150);
      search.onkeydown = (e) => {
        if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(matches.length - 1, active + 1); draw(search.value); }
        else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); draw(search.value); }
        else if (e.key === "Enter") {
          e.preventDefault();
          const v = search.value;
          const hasList = /[\s,]/.test(v.trim());
          // Single token with a highlighted suggestion -> accept the autocomplete
          // match; a list (or no suggestion) -> parse the whole input.
          if (!hasList && matches[active]) commit(matches[active].name);
          else commit(v);
        } else if (e.key === "Escape") { suggest.classList.remove("visible"); }
      };
      // Multi-token paste -> process the whole list at once (single-token paste
      // falls through to normal typing + autocomplete).
      search.onpaste = (e) => {
        const text = (e.clipboardData || window.clipboardData)?.getData("text") || "";
        if (/[\s,\n]/.test(text)) { e.preventDefault(); commit(text); }
      };
      if (addBtn) addBtn.onclick = () => { commit(search.value); search.focus(); };
      suggest.onmousedown = (e) => {
        const li = e.target.closest("li"); if (!li || li.classList.contains("disabled")) return;
        e.preventDefault(); commit(li.dataset.name);
      };
    };

    // The inline editor's DOM, inside the Mine list.
    const editorHtml = () => {
      const ed = this._editor;
      const title = ed.mode === "create" ? "New pathway"
        : ed.mode === "customize" ? `Customize "${escapeHtml(ed.name)}"` : "Edit pathway";
      const derived = ed.derivedFrom ? `<div class="ppe-derived muted">A copy of “${escapeHtml(ed.derivedFrom.name)}”${ed.derivedFrom.source === "hallmark" ? " (MSigDB Hallmark)" : ""}</div>` : "";
      return `
        <div class="pp-editor" role="group" aria-label="${title}">
          <div class="ppe-title">${title}</div>
          ${derived}
          <label class="ppe-label" for="ppe-name-input">Pathway name</label>
          <input id="ppe-name-input" class="input ppe-name" maxlength="${PATHWAY_NAME_MAXLEN}" placeholder="My pathway" value="${escapeHtml(ed.name || "")}">
          <label class="ppe-label" for="ppe-gene-input">Genes</label>
          <div class="ppe-gene-input-wrap">
            <div class="ppe-gene-row">
              <input id="ppe-gene-input" class="input ppe-gene-search" placeholder="Type or paste genes (comma / space / newline)…" autocomplete="off" spellcheck="false">
              <button type="button" class="btn-mini ppe-gene-add">Add</button>
            </div>
            <ul class="dotplot-suggest ppe-suggest"></ul>
          </div>
          <div class="ppe-genes"></div>
          <div class="ppe-validation" role="status" aria-live="polite"></div>
          <div class="panel-actions ppe-actions">
            <button type="button" class="btn btn-primary ppe-save">Save pathway</button>
            <button type="button" class="btn ppe-cancel">Cancel</button>
            ${ed.mode === "edit" ? '<button type="button" class="btn ppe-delete">Delete</button>' : ""}
          </div>
        </div>`;
    };

    // ---- the list of the current source -------------------------------------
    // A row = a clickable main area (.pp-row-main) + hover actions. Names are
    // ALWAYS escaped.
    const baseRow = (id, name, metaHtml, actionsHtml) => {
      const li = document.createElement("li");
      const active = id === st.activeId;
      li.className = "pp-preset" + (active ? " active" : "");
      li.dataset.pwId = id;
      li.setAttribute("aria-selected", String(active));
      li.innerHTML = `
        <button type="button" class="pp-row-main">
          <span class="pp-name" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
          <span class="pp-meta">${metaHtml}</span>
        </button>
        ${actionsHtml ? `<span class="pp-row-actions">${actionsHtml}</span>` : ""}`;
      return li;
    };
    const countBadge = (genes) => {
      const n = (genes || []).length, m = measured(genes);
      return m == null ? `<span class="pp-count">${n}</span>`
        : `<span class="pp-count" title="${m} of ${n} genes measured in this dataset">${m}/${n}</span>`;
    };
    // A Hallmark row is the name and its measured/defined count; Customize is
    // on the card, so the list stays one clean column.
    const hallmarkRow = (p) => {
      const li = baseRow(p.id, p.name, countBadge(p.genes), "");
      li.querySelector(".pp-row-main").onclick = () => selectDescriptor(p);
      return li;
    };
    const MINE_TAG = { manual: "Custom", modified_builtin: "Modified", reactome: "Reactome", go: "GO" };
    const mineRow = (p) => {
      const tag = MINE_TAG[p.source] || "Custom";
      const li = baseRow(p.id, p.name, `${countBadge(p.genes)}<span class="pp-src pp-src-mine">${tag}</span>`, `
        <button type="button" class="pp-act pp-act-edit" title="Edit" aria-label="Edit ${escapeHtml(p.name)}"><span class="material-symbols-outlined">edit</span></button>
        <button type="button" class="pp-act pp-act-dup" title="Duplicate" aria-label="Duplicate ${escapeHtml(p.name)}"><span class="material-symbols-outlined">content_copy</span></button>
        <button type="button" class="pp-act pp-act-del" title="Delete" aria-label="Delete ${escapeHtml(p.name)}"><span class="material-symbols-outlined">delete</span></button>`);
      li.querySelector(".pp-row-main").onclick = () => selectDescriptor(Object.assign({}, p, { mine: true }));
      li.querySelector(".pp-act-edit").onclick = (e) => { e.stopPropagation(); openEditor("edit", p); };
      li.querySelector(".pp-act-dup").onclick = (e) => { e.stopPropagation(); duplicateManual(p); };
      li.querySelector(".pp-act-del").onclick = (e) => { e.stopPropagation(); deleteManual(p); };
      return li;
    };
    const onlineRow = (source, item) => {
      const li = baseRow(`${source}:${item.id}`, item.name, `<span class="pp-src pp-id">${escapeHtml(item.id)}</span>`, "");
      li.querySelector(".pp-row-main").onclick = () => selectOnline(source, item);
      return li;
    };
    const emptyNote = (text) => { const p = document.createElement("p"); p.className = "pp-empty muted"; p.textContent = text; return p; };

    const renderHallmarks = (q) => {
      const groups = hallmarkGroups(species());
      let shown = 0, total = 0;
      for (const cat of Object.keys(groups)) {
        const all = groups[cat];
        total += all.length;
        const items = q ? all.filter(p => _matchesQuery(p, q)) : all;
        if (!items.length) continue;
        shown += items.length;
        const h = document.createElement("div");
        h.className = "pp-cat";
        h.textContent = cat;
        const ul = document.createElement("ul");
        ul.className = "pp-list";
        ul.setAttribute("aria-label", cat);
        for (const p of items) ul.appendChild(hallmarkRow(p));
        resultsEl.append(h, ul);
      }
      counterEl.textContent = q ? `${shown} of ${plural(total, "gene set")} match` : plural(total, "gene set");
      if (!total) resultsEl.appendChild(emptyNote("The Hallmark library did not load."));
      else if (!shown) resultsEl.appendChild(emptyNote(`No Hallmark matches “${st.query.hallmark.trim()}”.`));
    };
    const renderMine = (q) => {
      const all = PATHWAY_STORE.list(dsKey());
      const items = q ? all.filter(p => _matchesQuery(p, q)) : all;
      counterEl.textContent = q ? `${items.length} of ${plural(all.length, "saved pathway")} match` : plural(all.length, "saved pathway");
      const ul = document.createElement("ul");
      ul.className = "pp-list";
      for (const p of items) ul.appendChild(mineRow(p));
      if (items.length) resultsEl.appendChild(ul);
      else if (!(this._editor && this._editor.open)) resultsEl.appendChild(emptyNote(q ? `Nothing saved matches “${st.query.mine.trim()}”.` : "Nothing saved yet."));
      if (this._editor && this._editor.open) {
        const wrap = document.createElement("div");
        wrap.innerHTML = editorHtml();
        resultsEl.appendChild(wrap.firstElementChild);
        wireGeneInput();
        renderEditorGenes();
        panel.querySelector(".ppe-save").onclick = doSave;
        panel.querySelector(".ppe-cancel").onclick = cancelEditor;
        panel.querySelector(".ppe-delete")?.addEventListener("click", () => {
          const p = PATHWAY_STORE.findById(dsKey(), this._editor.id);
          if (p) deleteManual(p);
        });
      } else {
        const newBtn = document.createElement("button");
        newBtn.type = "button";
        newBtn.className = "btn-mini pp-new-pathway";
        newBtn.innerHTML = `<span class="material-symbols-outlined">add</span> New pathway`;
        newBtn.onclick = () => openEditor("create", null);
        resultsEl.appendChild(newBtn);
      }
    };
    const renderOnline = (source) => {
      const r = st.results[source];
      const name = SRC_NAME[source];
      if (!r) { counterEl.textContent = ""; return; }
      if (r.loading) { counterEl.textContent = `Searching ${name}…`; return; }
      if (r.error) {
        counterEl.textContent = "";
        const box = document.createElement("div");
        box.className = "pp-error";
        box.setAttribute("role", "alert");
        box.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${r.code === "offline" ? "wifi_off" : "error"}</span><span class="pp-error-msg"></span><button type="button" class="btn-mini pp-retry">Retry</button>`;
        box.querySelector(".pp-error-msg").textContent = r.error;
        box.querySelector(".pp-retry").onclick = () => runSearch(source, r.query);
        resultsEl.appendChild(box);
        return;
      }
      const rel = r.release ? ` · release ${r.release}` : "";
      const unit = source === "go" ? "term" : "pathway";
      counterEl.textContent = `${plural(r.items.length, unit)}${rel}`;
      if (!r.items.length) { resultsEl.appendChild(emptyNote(`No ${name} ${unit} matches “${r.query}”.`)); return; }
      const ul = document.createElement("ul");
      ul.className = "pp-list";
      for (const it of r.items) ul.appendChild(onlineRow(source, it));
      resultsEl.appendChild(ul);
    };

    // THE single list render: the source tabs, the search box and the list.
    const renderList = () => {
      const src = st.source;
      for (const b of panel.querySelectorAll(".pp-sources [data-src]")) {
        const on = b.dataset.src === src;
        b.classList.toggle("active", on);
        b.setAttribute("aria-selected", String(on));
        b.tabIndex = on ? 0 : -1;
      }
      searchEl.placeholder = PLACEHOLDER[src];
      searchEl.setAttribute("aria-label", PLACEHOLDER[src].replace(/…$/, ""));
      if (searchEl.value !== st.query[src]) searchEl.value = st.query[src];
      setHelp("source", SOURCE_HELP[src]);
      curatedEl.hidden = src !== "go";
      curatedBox.checked = !!st.curated;
      const keep = resultsEl.scrollTop;
      resultsEl.innerHTML = "";
      const q = st.query[src].trim().toLowerCase();
      if (src === "hallmark") renderHallmarks(q);
      else if (src === "mine") renderMine(q);
      else renderOnline(src);
      resultsEl.scrollTop = keep;
    };

    // ---- online search --------------------------------------------------------
    let searchSeq = 0, searchAbort = null, debounce = 0;
    const runSearch = async (source, query) => {
      const q = String(query || "").trim();
      if (!q) { st.results[source] = null; renderList(); return; }
      if (searchAbort) searchAbort.abort();
      const ctrl = searchAbort = new AbortController();
      const seq = ++searchSeq;
      st.results[source] = { query: q, loading: true };
      if (st.source === source) renderList();
      try {
        const r = await PATHWAY_SOURCES.search(source, q, ctrl.signal);
        if (seq !== searchSeq) return;
        st.results[source] = { query: q, items: r.results || [], release: r.release || null };
      } catch (e) {
        if ((e && e.name === "AbortError") || seq !== searchSeq) return;
        st.results[source] = { query: q, error: (e && e.message) || String(e), code: e && e.code };
      }
      if (st.source === source) renderList();
    };
    searchEl.oninput = () => {
      const src = st.source;
      st.query[src] = searchEl.value;
      if (src === "hallmark" || src === "mine") { renderList(); return; }
      clearTimeout(debounce);
      const v = searchEl.value.trim();
      if (!v) { st.results[src] = null; renderList(); return; }
      if (v.length >= 2) debounce = setTimeout(() => runSearch(src, v), 450);
    };
    searchEl.onkeydown = (e) => {
      if (e.key !== "Enter" || (st.source !== "reactome" && st.source !== "go")) return;
      e.preventDefault();
      clearTimeout(debounce);
      const v = searchEl.value.trim();
      if (v) runSearch(st.source, v);
    };

    // ---- source tabs, GO evidence, species --------------------------------------
    const tabs = Array.from(panel.querySelectorAll(".pp-sources [data-src]"));
    tabs.forEach((b, i) => {
      b.onclick = () => switchSource(b.dataset.src);
      b.onkeydown = (e) => {
        const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        const next = tabs[(i + step + tabs.length) % tabs.length];
        switchSource(next.dataset.src);
        next.focus();
      };
    });
    curatedBox.onchange = () => {
      st.curated = curatedBox.checked;
      const s = st.selected;
      if (s && s.source === "go" && !s.mine) selectOnline("go", { id: s.ref, name: s.name });
    };
    const speciesHelp = () => {
      const r = PATHWAY_SOURCES.resolve(VIEWER.meta, ctx.geneIndex && ctx.geneIndex.genes);
      const org = VIEWER.meta && VIEWER.meta.provenance && VIEWER.meta.provenance.organism;
      const why = r.from === "chosen" ? "You chose it for this dataset."
        : r.from === "organism" ? `Taken from the dataset's organism (${org}).`
        : "Read from the gene names: mouse symbols are written Hif1a, human ones HIF1A.";
      return `Pathway genes are matched to this dataset as ${r.species} genes. ${why}\n\n`
        + `Hallmark uses MSigDB's own ${r.species} lists and GO the ${r.species} annotations. Reactome curates human pathways`
        + (r.species === "mouse" ? ", so each gene becomes its mouse orthologs (HGNC HCOP)." : ".")
        + (r.species === "mouse"
          ? "\n\nA gene the panel names by an older symbol still counts: Sting1 finds Tmem173."
          : "\n\nA gene the panel names by an older symbol still counts: BMAL1 finds ARNTL.");
    };
    const syncSpecies = () => {
      const s = species();
      for (const b of panel.querySelectorAll(".pp-species-seg [data-species]")) {
        const on = b.dataset.species === s;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
      }
      setHelp("species", speciesHelp());
    };
    const setSpecies = async (s) => {
      if (s === species() || !PATHWAY_SOURCES.SPECIES.includes(s)) return;
      PATHWAY_SOURCES.choose(VIEWER.meta, ctx.geneIndex && ctx.geneIndex.genes, s);
      syncSpecies();
      // Every score so far was computed with the other species' gene lists.
      if (typeof PATHWAY_SCORES !== "undefined") PATHWAY_SCORES.clear();
      await PATHWAY_SOURCES.ensureAliases(ctx, s);
      const sel = st.selected;
      if (sel && !sel.mine && sel.source === "hallmark") {
        const p = findHallmark(sel.id);
        if (p) { selectDescriptor(p); return; }
      } else if (sel && !sel.mine && (sel.source === "reactome" || sel.source === "go")) {
        selectOnline(sel.source, { id: sel.ref, name: sel.name });
        return;
      }
      renderList();
      renderSelected();
    };
    for (const b of panel.querySelectorAll(".pp-species-seg [data-species]")) b.onclick = () => setSpecies(b.dataset.species);

    // The gallery hands a pathway over through here (pathwayGallery.js).
    this._showPathway = (p, mine) => {
      st.source = mine ? "mine" : "hallmark";
      selectDescriptor(mine ? Object.assign({}, p, { mine: true }) : p);
    };
    this._renderPicker = () => { syncSpecies(); renderList(); renderSelected(); };

    this._renderPicker();
    // The dataset's names against current symbols, for counts and chips.
    PATHWAY_SOURCES.ensureAliases(ctx, species()).then(() => {
      if (this._pwState === st) { renderList(); renderSelected(); }
    });

    panel.querySelector(".pathway-run").onclick = async () => {
      const status = panel.querySelector(".pathway-status");
      const rawNames = ta.value.split(/[,\s\n]+/).map(s => s.trim()).filter(Boolean);
      if (!rawNames.length) { status.textContent = "No genes entered."; return; }
      // Async guard: a newer selection / delete / re-score bumps _pwScoreToken,
      // so a stale in-flight score can never repaint over the current pathway.
      const token = this._pwScoreToken = (this._pwScoreToken || 0) + 1;
      status.textContent = "Scoring…";
      // First score of a dataset streams the whole expression matrix into
      // PATHWAY_GENES; on a slow link that download IS the wait, so report it
      // instead of showing a motionless "Scoring…".
      const unsub = (typeof PATHWAY_GENES !== "undefined" && !PATHWAY_GENES.isWarm())
        ? PATHWAY_GENES.onProgress(p => {
            if (token !== this._pwScoreToken || !p || !p.total) return;
            status.textContent = `Loading expression matrix — ${Math.min(100, Math.round(100 * p.loaded / p.total))}%`;
          })
        : null;
      let result;
      try { result = await this._computeModuleScore(rawNames, ctx); }
      catch (e) {
        // A gene that could not be downloaded, even after its retries
        // (PATHWAY_GENES.ensure): no score rather than one without that gene.
        // Said where the score would have shown, and in a toast; the next Run
        // tries again. A superseded score, or one whose dataset is gone, is
        // dropped without a word.
        if (token !== this._pwScoreToken || VIEWER.geneIndex !== ctx.geneIndex) return;
        const msg = (e && e.message) || String(e);
        status.textContent = `Not scored — ${msg}`;
        status.title = msg;
        if (typeof toast === "function") toast(`Pathway score failed: ${msg}`, "err");
        return;
      }
      finally { if (unsub) unsub(); }
      // Superseded by a newer score, or the dataset (or the atlas composition)
      // changed while it ran: discard.
      if (token !== this._pwScoreToken || VIEWER.geneIndex !== ctx.geneIndex) return;
      VIEWER.pathway = result;
      // Publish to the shared register so the export and the pathway report can
      // use a score computed HERE, without the Pathway Gallery ever being
      // opened. Guarded by an identity check: this textarea is pre-filled from
      // the selected pathway but stays editable, and a result computed from an
      // edited gene list must not be filed under that pathway's id. A free
      // gene list, or a Reactome / GO pathway not saved yet, registers nothing.
      this._registerScore(rawNames, result);
      const nm = (result.unmeasured || []).length;
      status.textContent = `${result.used.length} used, ${result.missing.length} missing · ${result.ctrlSize} controls`
        + (nm ? ` · ${nm} left out: not measured in every section` : "");
      // On an atlas, what the controls are drawn against: the genes' means
      // over every cell of the shown sections, the same at any Detail.
      const where = typeof ATLAS !== "undefined" && ATLAS.active ? ATLAS.scopeText() : "";
      const bins = where ? `Controls are drawn from bins of each gene's mean log1p(CP10K) over every cell of ${where}`
        + (Number.isFinite(result.binCells) ? ` (${fmtCells(result.binCells)} cells)` : "") + "." : "";
      status.title = [nm ? `Not measured in every section: ${result.unmeasured.join(", ")}` : "", bins]
        .filter(Boolean).join("\n");
      this._renderPathway(ctx);
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    };
    // "+" — the score on screen into the active export folder (exportAdd.js).
    // Registered under the selected pathway's identity when it has one (so the
    // frozen column is named after the pathway); a free gene list is frozen as
    // the plain score it is.
    if (typeof EXPORT_ADD !== "undefined") {
      EXPORT_ADD.attach(panel.querySelector(".pathway-export"), {
        provider: "cells.pathway_scores",
        label: "this pathway score",
        key: () => {
          const p = VIEWER.pathway;
          return p ? `pathway:${(p.used || []).join(",")}` : null;
        },
        // With several pathways already calculated (the Pathways tab and the
        // Gallery both register into PATHWAY_SCORES), the button offers them:
        // this score, any one of them, or all at once as one item.
        menu: ({ inFolder, item }) => {
          const S = (typeof PATHWAY_SCORES !== "undefined") ? PATHWAY_SCORES : null;
          const all = S ? S.list() : [];
          if (all.length < 2 && !(all.length === 1 && !VIEWER.pathway)) return null;   // nothing to choose between
          const keyOf = (e) => `pathway:${(e.usedGenes || []).join(",")}`;
          const has = (k) => EXPORT_FOLDERS.items().some(it => it.meta && it.meta.source_key === k);
          const one = (e) => EXPORT_ADD.add({
            kind: "result", title: e.name || e.id, provider: "cells.pathway_scores",
            providers: [{ id: "cells.pathway_scores", subIds: [e.id] }], sourceKey: keyOf(e),
            recipe: { module: "pathways", pathwayId: e.id, genes: (e.definedGenes || e.usedGenes || []).slice(),
                      used: (e.usedGenes || []).slice(), missing: (e.missingGenes || []).slice(), maxAbs: e.maxAbs, ctrlSize: null },
            meta: { params: { genes_used: (e.usedGenes || []).length, genes_missing: (e.missingGenes || []).length } },
          });
          const entries = [];
          if (VIEWER.pathway) {
            entries.push(inFolder
              ? { label: "Remove this score", icon: "library_add_check", sub: "it is in the folder", run: () => EXPORT_SHEET._remove(item.id) }
              : { label: "Add this score", icon: "library_add", sub: "what is painted now", run: () => EXPORT_ADD.add(EXPORT_ADD.specFor("cells.pathway_scores")) });
            entries.push({ sep: true });
          }
          entries.push({ heading: `Calculated pathways (${all.length})` });
          for (const e of all) {
            const k = keyOf(e), got = has(k);
            entries.push({ label: e.name || e.id, icon: got ? "library_add_check" : "library_add",
                           sub: `${(e.usedGenes || []).length} genes${got ? " · in the folder" : ""}`,
                           disabled: got, run: () => one(e) });
          }
          const missing = all.filter(e => !has(keyOf(e)));
          entries.push({ sep: true });
          entries.push({ label: `Add all ${missing.length} as one item`, icon: "playlist_add", disabled: !missing.length,
                         sub: "one column per pathway",
                         run: () => EXPORT_ADD.add({
                           kind: "result", title: `Pathway scores (${missing.length})`, provider: "cells.pathway_scores",
                           providers: [{ id: "cells.pathway_scores", subIds: missing.map(e => e.id) }],
                           sourceKey: `pathways:${missing.map(e => e.id).sort().join(",")}`,
                           recipe: { module: "pathways", pathwayId: missing[0].id, pathwayIds: missing.map(e => e.id),
                                     genes: (missing[0].definedGenes || missing[0].usedGenes || []).slice(),
                                     used: (missing[0].usedGenes || []).slice(), missing: (missing[0].missingGenes || []).slice(), maxAbs: missing[0].maxAbs },
                           meta: { params: { pathways: missing.length } },
                         }) });
          return entries;
        },
        spec: () => {
          const p = VIEWER.pathway;
          const id = this._pwState && this._pwState.activeId;
          const reg = (id && typeof PATHWAY_SCORES !== "undefined") ? PATHWAY_SCORES.get(id) : null;
          const meta = { params: { genes_used: p.used.length, genes_missing: p.missing.length, controls: p.ctrlSize } };
          const key = `pathway:${(p.used || []).join(",")}`;
          const ta = panel.querySelector(".pathway-textarea");
          const genes = String(ta && ta.value || "").split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
          // The recipe: the gene list and the pathway's identity, so the frame
          // can show this score again without computing it.
          const recipe = { module: "pathways", pathwayId: (reg && reg.values === p.values) ? id : null,
                           genes: genes.length ? genes : (p.used || []).concat(p.missing || []),
                           used: (p.used || []).slice(), missing: (p.missing || []).slice(),
                           maxAbs: p.maxAbs, ctrlSize: p.ctrlSize };
          if (reg && reg.values === p.values) {
            return { kind: "result", title: reg.name || id, provider: "cells.pathway_scores",
                     providers: [{ id: "cells.pathway_scores", subIds: [id] }], sourceKey: key, meta, recipe };
          }
          return { kind: "result", title: `Pathway score (${p.used.length} genes)`, provider: "cells.pathway_scores",
                   columns: [{ name: "pathway_score", type: "float", values: p.values }], sourceKey: key,
                   meta: Object.assign(meta, { genes: p.used.slice() }), recipe };
        },
      });
    }
    panel.querySelector(".pathway-clear").onclick = () => {
      VIEWER.pathway = null;
      panel.querySelector(".pathway-mode .cb-host").style.display = "none";
      panel.querySelector(".pathway-status").textContent = "";
      VIEWER.setPaint(this.id, this._neutralFn());
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    };
    // The colour scale (PATHWAY_COLOR): ±1 or Auto. A viewing setting, shared
    // with the gallery and the report; a change repaints the map only when
    // this tab is the one painting it.
    const syncScale = () => {
      for (const b of panel.querySelectorAll(".pp-scale-seg [data-scale]")) {
        const on = b.dataset.scale === PATHWAY_COLOR.mode();
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
      }
    };
    for (const b of panel.querySelectorAll(".pp-scale-seg [data-scale]")) b.onclick = () => PATHWAY_COLOR.set(b.dataset.scale);
    if (this._unsubColor) this._unsubColor();
    this._unsubColor = PATHWAY_COLOR.onChange(() => {
      syncScale();
      if (VIEWER.pathway && VIEWER.paintTabId === this.id && panel.isConnected) this._renderPathway(ctx);
    });
    syncScale();
    // "Open Pathway Gallery" — always available (never hidden/disabled just
    // because some pathways may be missing genes; each preview reports its
    // own unavailability individually). Reuses this SAME tab's
    // _computeModuleScore/_renderPathway pathway; see pathwayGallery.js.
    panel.querySelector(".pathway-gallery-open")?.addEventListener("click", () => {
      if (typeof PATHWAY_GALLERY !== "undefined") PATHWAY_GALLERY.open(ctx);
    });
  },

  onActivate(ctx) {
    // Reflect the picker state (species, source tab, selected pathway) whenever
    // the tab becomes active — e.g. after the Pathway Gallery handed a pathway
    // over while this tab was already built. Idempotent.
    if (this._renderPicker) this._renderPicker();
    // Re-affirm the pathway paint if a score has already been computed for this
    // dataset (VIEWER.pathway persists across tab switches — that's the useful
    // shared result); otherwise show a neutral field.
    if (VIEWER.pathway) this._renderPathway(ctx);
    else VIEWER.setPaint(this.id, this._neutralFn());
  },

  hover(i) {
    if (VIEWER.pathway) {
      const v = VIEWER.pathway.values[i];
      return `<span class="muted">pathway score:</span> ${v.toFixed(3)}`;
    }
    return "";
  },

  // Optional hook read by VIEWER.describePaint(). The scored gene set is not
  // kept under a pathway name here (a quick score has none), so the honest
  // label is the score itself plus how many genes went into it.
  paintDescription() {
    const p = VIEWER.pathway;
    if (!p) return "Pathways";
    const used = (p.used || []).length;
    return used ? `Pathway score (${used} genes)` : "Pathway score";
  },

  _neutralFn() { return (i) => [110, 120, 140, 160]; },

  // Register a finished score under the SELECTED pathway's identity, or not at
  // all. Never throws: a failure here must not break scoring, which is the
  // thing the user actually asked for.
  _registerScore(geneList, result) {
    try {
      if (typeof PATHWAY_SCORES === "undefined") return false;
      const id = this._pwState && this._pwState.activeId;
      if (!id) return false;                       // free gene list — no stable identity
      const dsKey = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta.name : null;
      const groups = (typeof getPathwayGroups === "function") ? getPathwayGroups(dsKey) : {};
      let def = null, group = null;
      for (const g of Object.keys(groups)) {
        const hit = (groups[g] || []).find(p => p && p.id === id);
        if (hit) { def = hit; group = g; break; }
      }
      if (!def) return false;                      // selection no longer exists
      // The decisive check: is this still the pathway's own gene list?
      if (!PATHWAY_SCORES.matchesDefinition(geneList, def.genes)) return false;
      return PATHWAY_SCORES.register({
        id, name: def.name || id, source: def.source || group || null,
        definedGenes: def.genes || null,
        // Left out because some section did not measure them counts as
        // missing from the score too: used + missing = the defined set.
        usedGenes: result.used, missingGenes: result.missing.concat(result.unmeasured || []),
        values: result.values, maxAbs: result.maxAbs,
        origin: PATHWAY_SCORES.ORIGIN_TAB,
      });
    } catch (_) { return false; }
  },

  _renderPathway(ctx) {
    const p = VIEWER.pathway;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const cbHost = panel.querySelector(".pathway-mode .cb-host");
    cbHost.style.display = "";
    // The colour scale is a viewing setting (PATHWAY_COLOR): ±1 for every
    // map by default, or this score's own 99th percentile of |score|.
    const range = PATHWAY_COLOR.range(p);
    const lab = PATHWAY_COLOR.label(range);
    cbHost.innerHTML = colorbarHTML("icefire", `−${lab}`, `+${lab}`, "signature − control");
    const fn = (i) => {
      const v = p.values[i];
      const t = Math.max(-1, Math.min(1, v / range));      // [-1, 1]
      const c = icefire((t + 1) / 2);                       // [0, 1]
      return [c[0], c[1], c[2], 220];
    };
    VIEWER.tagPaintValues(fn, {
      key: `pathway:${(p.used || []).join(",")}:${PATHWAY_COLOR.mode()}`, label: this.paintDescription(), unit: "score",
      source: "pathway", values: p.values, lo: -range, hi: range, scale: "linear",
      ramp: (t) => icefire(t),
    });
    VIEWER.setPaint(this.id, fn);
  },

  // Scanpy's score_genes (Satija et al. 2015's module score, as Scanpy 1.10+
  // computes it), on the data as Scanpy would hold it after
  // normalize_total(target_sum=1e4) and log1p:
  //   1. every gene ranked by its mean log1p(CP10K) over the cells and cut
  //      into 25 bins (PATHWAY_GENES.bins: pandas rank "min", every
  //      round(n / 24) ranks);
  //   2. for each bin holding a pathway gene, 50 of the bin's genes drawn
  //      without replacement — pathway genes included in the draw, then
  //      removed (ctrl_as_ref) — their union the control set;
  //   3. each cell's score = mean of log1p(CP10K) over the pathway genes minus
  //      the same mean over the control genes.
  // The draw uses a seed hashed from the gene list, so re-scoring a list gives
  // the same controls; it is not numpy's generator, so the controls (and the
  // last digits) differ from a Scanpy run's while the method is the same.
  // The normalisation comes from the server once per dataset (PATHWAY_GENES.
  // norm): each cell's scale for the cells drawn, and the means the bins are
  // cut from over every cell of the shown sections, so the controls — and a
  // cell's score — do not change with Detail. Every gene is read out of the
  // store, which holds the matrix resident after the first score (one GET),
  // or pools genes for a composition too large for that.
  async _computeModuleScore(geneList, ctx) {
    const idx = ctx.geneIndex;
    if (!idx) return { values: new Float32Array(ctx.meta.n_cells), used: [], missing: geneList, maxAbs: 0, ctrlSize: 0 };
    const n = ctx.meta.n_cells;
    // Every symbol goes through THE matcher (_lookupGene): case-folded, then
    // the dataset's aliases for the pathway species — loaded once per dataset
    // and species, and awaited here so a score never misses a gene the panel
    // names the old way (Sting1 -> Tmem173). Canonical names come from
    // idx.genes, so the store lookups below match the on-disk index.
    if (typeof PATHWAY_SOURCES !== "undefined") await PATHWAY_SOURCES.ensureAliases(ctx, pathwaySpecies());
    // Sections of different gene panels: a gene some section of the view did
    // not measure is left out of the signature AND of the control pool, so the
    // score is the same gene set in every section — a cell is never scored as
    // if it held zeros for genes its section had no reading of. Reported as
    // `unmeasured`, apart from genes the panel lacks altogether (`missing`).
    const partial = typeof VIEWER !== "undefined" ? VIEWER.genePartialMask() : null;
    const found = [], missing = [], unmeasured = [], seenI = new Set();
    for (const g of geneList) {
      const hit = _lookupGene(g, idx);
      if (!hit) { missing.push(g); continue; }
      if (seenI.has(hit.i)) continue;               // one gene named twice (Sting1 and Tmem173)
      seenI.add(hit.i);
      if (partial && partial[hit.i]) unmeasured.push(hit.name);
      else found.push({ name: hit.name, i: hit.i });
    }
    if (!found.length) return { values: new Float32Array(n), used: [], missing, unmeasured, maxAbs: 0, ctrlSize: 0 };
    // Scanpy's normalisation (each cell's CP10K scale, each gene's mean) and
    // its bins — both ONCE per dataset, shared by every score.
    const norm = await PATHWAY_GENES.norm(ctx);
    const { cut, members } = PATHWAY_GENES.bins(ctx, norm);
    // The control set, bin by bin (score_genes with ctrl_as_ref): a bin's
    // genes, 50 of them drawn when it holds more, minus the pathway genes.
    const CTRL_SIZE = 50;
    const signatureI = new Set(found.map(f => f.i));
    let seed = 1;
    for (const g of found) for (const ch of g.name) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
    const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xFFFFFFFF; };
    const binsUsed = Array.from(new Set(found.map(f => cut[f.i]).filter(c => c >= 0))).sort((a, b) => a - b);
    const ctrlSet = new Set();
    for (const c of binsUsed) {
      let drawn = members.get(c) || [];
      if (CTRL_SIZE < drawn.length) {
        // A partial Fisher-Yates shuffle: CTRL_SIZE distinct genes of the bin.
        const a = drawn.slice();
        for (let t = 0; t < CTRL_SIZE; t++) {
          const j = t + Math.floor(rng() * (a.length - t));
          const tmp = a[t]; a[t] = a[j]; a[j] = tmp;
        }
        drawn = a.slice(0, CTRL_SIZE);
      }
      for (const i of drawn) if (!signatureI.has(i)) ctrlSet.add(i);
    }
    const ctrlNames = Array.from(ctrlSet).sort((a, b) => a - b).map(i => idx.genes[i]);
    // ONE await for the whole pathway: load whatever is not resident yet.
    // First call per dataset streams the matrix; every later call returns
    // immediately and the rest of this function is pure CPU.
    // The store hands back a SNAPSHOT of the working set. Reading through it —
    // rather than calling PATHWAY_GENES.vector() per gene afterwards — is what
    // keeps a concurrently-running score from evicting these vectors out from
    // under this one on the pooled path (see pathwayGenes.js ensure()).
    const resident = await PATHWAY_GENES.ensure(found.map(f => f.name).concat(ctrlNames), ctx);
    // Per cell, the sum of log1p(CP10K) over each gene set. The loop lives in
    // the store (addNormLog) because the resident matrix is held PACKED there
    // and is decoded on the fly.
    const sigSum = new Float32Array(n);
    const ctrlSum = new Float32Array(n);
    const accumulate = (names, target) => {
      let m = 0;
      for (const name of names) {
        const vec = resident.get(name);
        if (!vec) continue;
        PATHWAY_GENES.addNormLog(vec, target, norm.scale);
        m++;
      }
      return m;
    };
    // No yield between the passes: off a warm store the whole accumulation
    // is short, while a setTimeout hop here hands the thread to whatever else
    // is queued — which can be a long deck.gl repaint. The gallery paces ITS
    // queue between cards instead.
    const sigDiv = Math.max(1, accumulate(found.map(f => f.name), sigSum));
    const ctrlN = accumulate(ctrlNames, ctrlSum);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) out[i] = (sigSum[i] / sigDiv) - (ctrlN ? ctrlSum[i] / ctrlN : 0);
    // 99th percentile of |out|, for the Auto colour scale (PATHWAY_COLOR): one
    // order statistic, SELECTED in place rather than read off a sort of all n
    // values (PATHWAY_GENES.kthSmallest).
    const abs = new Float32Array(n);
    for (let i = 0; i < n; i++) abs[i] = Math.abs(out[i]);
    const maxAbs = PATHWAY_GENES.kthSmallest(abs, Math.floor(0.99 * n)) || 1;
    return { values: out, used: found.map(f => f.name), missing, unmeasured, maxAbs,
             ctrlSize: ctrlNames.length, controls: ctrlNames, binCells: norm.meansCells };
  },
});

// =========================================================================
// TAB: obsm matrices (any numeric per-cell channels; one tab, one matrix picker)
// =========================================================================
// =========================================================================
// TAB: Expression Landscape (2.5D) — 2D datasets only. Categorical color ×
// gene-expression height, rendered as GPU-instanced ColumnLayer prisms in an
// OrbitView. This tab owns ONLY presentation UI + wiring; the view/camera,
// height buffer and column layer live in VIEWER (enterLandscape/exitLandscape/
// setLandscapeGene). Color reuses the shared categorical descriptors + the
// normal paint pipeline (VIEWER.setPaint), so focus/visibility carry over.
// =========================================================================
TABS.register({
  id: "landscape", icon: "landscape", label: "Landscape",
  priority: 32,             // right after Genes (30) / Pathways (31)
  _colorKey: null, _colorDesc: null,
  _geneNavActive: false,
  _geneNavPendingName: null,
  _geneNavKeydownWired: false,
  // Visible ONLY for a genuine 2D dataset WITH genes AND at least one usable
  // categorical field actually LOADED in ctx.fields with the right length —
  // do not trust metadata alone; fail closed if the field
  // array is missing or mis-sized.
  visible(meta, ctx) {
    if (!meta || meta.spatial?.mode !== "2d") return false;
    if (!(meta.genes && meta.genes.n_genes > 0)) return false;
    const fields = (ctx && ctx.fields) || (typeof VIEWER !== "undefined" && VIEWER.fields) || null;
    if (!fields || !fields.x || !fields.y) return false;
    const n = meta.n_cells;
    const descs = (typeof getCategoricalDescriptors === "function")
      ? (getCategoricalDescriptors(meta, fields) || []) : [];
    return descs.some(d => { const a = fields[d.field]; return a && a.length === n; });
  },

  _defaultGene() {
    const genesTab = (typeof TABS !== "undefined" && TABS.built)
      ? TABS.built.find(t => t.id === "genes") : null;
    return (genesTab && genesTab.mod && genesTab.mod._current) || null;
  },
  _descriptors(ctx) {
    return (typeof getCategoricalDescriptors === "function")
      ? (getCategoricalDescriptors(ctx.meta, ctx.fields) || []) : [];
  },
  // Apply the selected categorical field as the column color via the SAME paint
  // pipeline the categorical tabs use (setPaint → _buildColors → focus/visibility).
  _applyColor(ctx) {
    const descs = this._descriptors(ctx);
    if (!this._colorKey || !descs.some(d => d.key === this._colorKey)) {
      this._colorKey = (descs.find(d => d.field === "cell_type_idx") || descs[0])?.key || null;
    }
    const desc = descs.find(d => d.key === this._colorKey) || null;
    this._colorDesc = desc;
    if (!desc) { VIEWER.setPaint("landscape", () => [110, 120, 140, 200]); return; }
    const arr = VIEWER.fields[desc.field];
    const palette = desc.levels.map(l => (desc.colors && desc.colors[l]) ? hexToRgb(desc.colors[l]) : [136, 136, 136]);
    const missing = desc.missingValue ?? 255;
    const fn = (i) => {
      const v = arr[i];
      if (v === missing || v >= palette.length) return [70, 70, 82, 180];
      const c = palette[v];
      return [c[0], c[1], c[2], 230];
    };
    VIEWER.setPaint("landscape", fn);
  },

  _geneSequence(ctx, filter) {
    return geneSearchSequence(ctx, filter);
  },

  // Same bounded DOM window as Genes: the complete filtered sequence drives
  // navigation, while at most 200 rows are mounted. Arrow navigation can
  // re-center that window around a selected gene far below the initial 200.
  _renderGeneList(ctx, filter, centerOn) {
    const panel = document.getElementById(`tab-panel-${this.id}`);
    const list = panel?.querySelector(".ls-gene-list");
    if (!list) return;
    const full = this._geneSequence(ctx, filter);
    if (!ctx.geneIndex) { list.innerHTML = "<li class='muted'>No gene index loaded.</li>"; return; }
    let windowed = full.slice(0, 200);
    if (centerOn && !windowed.some(o => o.name === centerOn)) {
      const pos = full.findIndex(o => o.name === centerOn);
      if (pos >= 0) {
        const start = Math.max(0, Math.min(Math.max(0, full.length - 200), pos - 100));
        windowed = full.slice(start, start + 200);
      }
    }
    // Same hand-off as the Genes list: this tab has its own window-level
    // ArrowUp/Down handler that selects genes once _geneNavActive is armed.
    pvListbox(list, { label: "Genes (column height)", arrowNav: () => !this._geneNavActive });
    const hadFocus = list.contains(document.activeElement);
    list.innerHTML = "";
    const selectedName = centerOn != null ? centerOn : VIEWER.landscape.gene;
    const differ = VIEWER.genePanelsDiffer();
    for (const o of windowed) {
      const li = document.createElement("li");
      li.innerHTML = `<span class="label">${o.name}</span>${geneCoverageHTML(o.i, differ)}<span class="count">${fmtCells(o.nnz)}</span>`;
      if (selectedName === o.name) li.classList.add("selected");
      // setLandscapeGene commits L.gene and refreshes the UI BEFORE its await
      // (viewer.js) — the same pattern as _pickGene — and this
      // very function is what that refresh calls, so the row is already marked
      // selected by the time the fetch starts. No optimistic call needed here.
      li.onclick = () => {
        this._geneNavActive = true;
        this._geneNavPendingName = o.name;
        VIEWER.setLandscapeGene(o.name);
      };
      pvListRow(li);
      // The tab's status line already says "Loading gene…"; put it on the row
      // as well so the answer to "did my click land?" is where the click was.
      if (selectedName === o.name && VIEWER.landscape.status === "loading") {
        pvSetRowBusy(li, true);
      }
      list.appendChild(li);
    }
    pvSyncRoving(list);
    if (centerOn) {
      const li = [...list.children].find(el => el.querySelector(".label")?.textContent === centerOn);
      li?.scrollIntoView({ block: "nearest" });
      if (hadFocus) li?.focus({ preventScroll: true });
    }
  },

  // Mirrors Genes' post-click ArrowUp/ArrowDown contract. It deliberately
  // ignores text inputs and deactivates when Landscape is left, so it never
  // competes with sliders, selects or another tab's keyboard controls.
  _handleGeneNavKeydown(e) {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    if (e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (TABS.activeId !== "landscape" || !this._geneNavActive) return;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    if (!panel) return;
    const basisName = this._geneNavPendingName != null
      ? this._geneNavPendingName : VIEWER.landscape.gene;
    if (!basisName) return;
    const ctx = VIEWER._ctx();
    const searchIn = panel.querySelector(".ls-gene-search");
    const filter = searchIn ? searchIn.value : "";
    const seq = this._geneSequence(ctx, filter);
    const pos = seq.findIndex(o => o.name === basisName);
    if (pos < 0) return;
    const nextPos = pos + (e.key === "ArrowDown" ? 1 : -1);
    if (nextPos < 0 || nextPos >= seq.length) return;
    e.preventDefault();
    const nextName = seq[nextPos].name;
    this._geneNavPendingName = nextName;
    VIEWER.setLandscapeGene(nextName);
  },

  build(panel, ctx) {
    const N = 1000;
    panel.innerHTML = `
      ${panelHead("Expression Landscape", "categorical color × gene height",
        "A 2.5D view of this 2D dataset: spatial position stays flat; the chosen gene's expression is drawn as height.")}
      <div class="panel-section ls-panel">
        <div class="pv-help-row"><label class="ls-label" id="ls-mode-label">View</label>${
          helpTip("View", "Cells: one column per expression-positive cell, at its original coordinate. "
            + "Zero-expression cells appear as baseline points. Exact per-cell values.\n"
            + "Smooth Landscape: local Gaussian-weighted mean expression on a regular grid. "
            + "An estimate, not raw per-cell expression.")}</div>
        <div class="pv-seg" role="radiogroup" aria-labelledby="ls-mode-label">
          <button type="button" class="pv-seg-btn active" data-mode="cells" role="radio" aria-checked="true">Cells</button>
          <button type="button" class="pv-seg-btn" data-mode="smooth" role="radio" aria-checked="false">Smooth Landscape</button>
        </div>
        <div class="ls-mode-note muted" style="font-size:var(--fs-11); margin:2px 0 0"></div>

        <label class="ls-label" for="ls-color">Color by</label>
        <select class="input ls-color pv-flat-select" id="ls-color"></select>

        <label class="ls-label" for="ls-gene">Height by</label>
        <div class="ls-gene-current" hidden><span class="ls-gene-name"></span><button type="button" class="ls-gene-clear" aria-label="Clear gene (return to neutral landscape)">×</button></div>
        <div class="ls-status muted" role="status" aria-live="polite"></div>
        <input class="input ls-gene-search" id="ls-gene" placeholder="Search gene…" autocomplete="off" spellcheck="false">
        <p class="muted gene-nav-hint" style="font-size:var(--fs-11); margin:2px 0 4px">Select a gene, or use ↑ and ↓ to browse genes.</p>
        <ul class="legend gene-list ls-gene-list"></ul>

        <label class="ls-label ls-scale-label">Height scale</label>
        <div class="slab-row"><span>×</span><input type="range" class="ls-scale" min="30" max="1000" value="200" aria-label="Height scale"><span class="ls-scale-val">2.0×</span></div>

        <label class="ls-label">Scaling</label>
        <div class="panel-actions" style="gap:4px">
          <button type="button" class="btn-mini ls-scaling active" data-scaling="log1p" aria-pressed="true">Log1p</button>
          <button type="button" class="btn-mini ls-scaling" data-scaling="linear" aria-pressed="false">Linear</button>
        </div>

        <div class="pv-help-row"><label class="ls-label" for="ls-range">Height range</label>${
          helpTip("Height range", "Visual height only — clamps outliers at the 99th percentile.")}</div>
        <select class="input ls-range pv-flat-select" id="ls-range"><option value="p99">Auto: 0–P99</option></select>

        <div class="ls-smooth-only" hidden>
          <div class="pv-help-row"><label class="ls-label">Smoothness</label>${
            helpTip("Smoothness", "Gaussian sigma in grid cells. Unsupported regions stay empty — gaps are never bridged.")}</div>
          <div class="slab-row"><span>σ</span><input type="range" class="ls-sigma" min="4" max="30" value="10" aria-label="Smoothness"><span class="ls-sigma-val">1.0</span></div>
        </div>

        <div class="ls-cells-only">
          <label class="ls-label">Column width</label>
          <div class="slab-row"><input type="range" class="ls-width" min="30" max="260" value="100" aria-label="Column width"></div>
        </div>

        <button type="button" class="btn btn-mini ls-reset-cam" style="margin-top:12px">Reset camera</button>
      </div>`;

    const self = this;
    // "+" (EXPORT_ADD.plot): the landscape as a picture of the stage with the
    // per-cell height as a column; gene, view, scale, colouring and camera
    // are what Open puts back.
    if (typeof EXPORT_ADD !== "undefined") {
      const head = panel.querySelector(".panel-head");
      if (head && !head.querySelector("[data-pv-plot-actions]")) {
        const slot = document.createElement("span"); slot.className = "pv-head-actions"; slot.setAttribute("data-pv-plot-actions", "");
        head.appendChild(slot);
      }
      const self = this;
      EXPORT_ADD.plot(panel, {
        id: "landscape.view", tab: "landscape", label: "this landscape",
        key: () => { const L = VIEWER.landscape; return (L && L.active && L.status === "ready" && L.gene)
          ? `ls:${VIEWER.meta ? VIEWER.meta.name : ""}:${L.gene}:${L.mode}:${L.multiplier}:${self._colorKey || ""}` : null; },
        title: () => `Landscape · ${VIEWER.landscape.gene}${VIEWER.landscape.mode === "smooth" ? " · smooth" : ""}`,
        data: () => { const L = VIEWER.landscape; return L.heights ? { columns: [{ name: `landscape_height_${String(L.gene).replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}`, type: "float", values: L.heights, unit: "relative height" }] } : {}; },
        picture: () => "stage",
        params: () => { const L = VIEWER.landscape; return { gene: L.gene, view: L.mode, height_scale: L.multiplier, scaling: L.scaling, colour_by: self._colorDesc ? (self._colorDesc.fieldLabel || self._colorDesc.field) : null }; },
        state: () => { const L = VIEWER.landscape; return { gene: L.gene, mode: L.mode, multiplier: L.multiplier, colorKey: self._colorKey || null, camera: EXPORT_ADD._cameraRecipe() }; },
        restore: async (st) => {
          const c = VIEWER._ctx();
          self.openFromTools(c, { mode: st.mode });
          if (st.colorKey) { self._colorKey = st.colorKey; const sel = panel.querySelector(".ls-color"); if (sel) sel.value = st.colorKey; self._applyColor(c); }
          if (Number.isFinite(st.multiplier)) VIEWER.setLandscapeMultiplier(st.multiplier);
          if (st.gene) await VIEWER.setLandscapeGene(st.gene);
          if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
        },
      });
    }
    const colorSel = panel.querySelector(".ls-color");
    const geneSearch = panel.querySelector(".ls-gene-search");
    const statusEl = panel.querySelector(".ls-status");
    const scale = panel.querySelector(".ls-scale");
    const scaleVal = panel.querySelector(".ls-scale-val");
    const width = panel.querySelector(".ls-width");

    // Color-by options (Cell Types default).
    const descs = this._descriptors(ctx);
    colorSel.innerHTML = descs.map(d => `<option value="${escapeHtml(d.key)}">${escapeHtml(d.fieldLabel)}</option>`).join("");
    if (!this._colorKey || !descs.some(d => d.key === this._colorKey)) {
      this._colorKey = (descs.find(d => d.field === "cell_type_idx") || descs[0])?.key || null;
    }
    if (this._colorKey) colorSel.value = this._colorKey;
    colorSel.onchange = () => { this._colorKey = colorSel.value; this._applyColor(ctx); };

    const geneCurrent = panel.querySelector(".ls-gene-current");
    const geneName = panel.querySelector(".ls-gene-name");
    const scaleLabel = panel.querySelector(".ls-scale-label");
    // Reflect the two states: NEUTRAL (no gene) vs EXPRESSION (gene ready). The
    // Height Scale is DISABLED until a gene is selected so it never implies
    // expression is already shown; the status/clear controls make the state
    // explicit.
    const refreshStatus = () => {
      const L = VIEWER.landscape;
      const ready = L.status === "ready" && !!L.gene;
      const lg = ready && VIEWER.geneCache ? VIEWER.geneCache.get(L.gene) : null;
      statusEl.textContent =
        L.status === "loading" ? "Loading gene…" :
        ready                  ? `Height: ${L.gene} (${L.scaling === "log1p"
                                   ? ((lg && lg.logUnit) || "log1p") : ((lg && lg.linearUnit) || "linear")}, 0–P99)` :
        L.status === "error"   ? "Gene unavailable in this dataset — showing neutral heights." :
        "Select a gene to map expression to column height.";
      // Current-gene pill + clear affordance.
      if (L.gene) { geneName.textContent = L.gene; geneCurrent.hidden = false; }
      else { geneCurrent.hidden = true; }
      // Height Scale controls the expression baseline only — disabled in neutral.
      scale.disabled = !ready;
      if (scaleLabel) scaleLabel.classList.toggle("ls-disabled", !ready);
      scale.closest(".slab-row")?.classList.toggle("ls-disabled", !ready);
    };
    VIEWER._landscapeUIRefresh = () => {
      refreshStatus();
      self._syncMode?.();
      self._renderGeneList(ctx, geneSearch.value, VIEWER.landscape.gene || null);
      if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();   // the landscape's "+"
    };
    panel.querySelector(".ls-gene-clear").onclick = () => {
      this._geneNavActive = false;
      this._geneNavPendingName = null;
      geneSearch.value = "";
      VIEWER.setLandscapeGene(null);
    };

    // Persistent searchable list — same sequence/order/200-row window as
    // Genes, but selection remains Landscape-specific (height only).
    this._geneNavActive = false;
    this._geneNavPendingName = null;
    geneSearch.oninput = () => this._renderGeneList(ctx, geneSearch.value);
    this._renderGeneList(ctx, "");
    if (!this._geneNavKeydownWired) {
      this._geneNavKeydownWired = true;
      window.addEventListener("keydown", (e) => this._handleGeneNavKeydown(e));
    }

    // Height scale (0.3×–10.0×, default 2.0×). The final uniform multiplier on
    // display height — relative differences between cells are untouched.
    const applyScale = () => {
      const m = VIEWER.setLandscapeMultiplier((+scale.value) / 100);
      scaleVal.textContent = m.toFixed(1) + "×";
    };
    scale.oninput = applyScale;
    const syncScale = () => {
      scale.value = String(Math.round((VIEWER.landscape.multiplier || VIEWER.LS_DEFAULT_MULTIPLIER) * 100));
      scaleVal.textContent = (VIEWER.landscape.multiplier || VIEWER.LS_DEFAULT_MULTIPLIER).toFixed(1) + "×";
    };

    // Scaling (Log1p / Linear) — recomputes heights from the cached gene.
    panel.querySelectorAll(".ls-scaling").forEach(btn => btn.onclick = () => {
      const mode = btn.dataset.scaling;
      panel.querySelectorAll(".ls-scaling").forEach(b => { const on = b === btn; b.classList.toggle("active", on); b.setAttribute("aria-pressed", String(on)); });
      VIEWER.landscape.scaling = mode;
      VIEWER.recomputeLandscapeHeights();
      refreshStatus();
    });

    // Column width — relative to the dataset's auto default.
    const applyWidth = () => {
      const base = VIEWER._landscapeDefaultWidth();
      VIEWER.landscape.columnWidth = base * ((+width.value) / 100);
      if (VIEWER.landscape.active) VIEWER.repaint();
    };
    width.oninput = applyWidth;

    // Reset returns the Height scale to its default AND refits the camera to
    // that height, so the tallest columns/surface are framed, not clipped.
    panel.querySelector(".ls-reset-cam").onclick = () => {
      VIEWER.setLandscapeMultiplier(VIEWER.LS_DEFAULT_MULTIPLIER);
      syncScale();
      VIEWER.resetLandscapeCamera();
    };

    // ---- View mode ------------------------------------------------------
    // Presentation only. Switching touches NOTHING else: gene, categorical
    // field, camera, filters, selection, focus, visibility and every control
    // value above are left exactly as they are, and the gene buffer is reused.
    const segBtns = [...panel.querySelectorAll(".pv-seg-btn")];
    const modeNote = panel.querySelector(".ls-mode-note");
    const smoothOnly = panel.querySelector(".ls-smooth-only");
    const cellsOnly = panel.querySelector(".ls-cells-only");
    const syncMode = () => {
      const m = VIEWER.landscape.mode || "cells";
      segBtns.forEach(b => { const on = b.dataset.mode === m;
        b.classList.toggle("active", on); b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1; });
      if (smoothOnly) smoothOnly.hidden = (m !== "smooth");
      if (cellsOnly) cellsOnly.hidden = (m === "smooth");
      const c = VIEWER.landscape._counts;
      // What each view draws is the View "?"; only the counts stay on screen.
      modeNote.textContent = (m !== "smooth" && c)
        ? `${fmtNum(c.pos)} columns · ${fmtNum(c.zero)} baseline points` : "";
    };
    segBtns.forEach((b, i) => {
      b.onclick = () => { VIEWER.setLandscapeMode(b.dataset.mode); syncMode(); };
      // Roving-tabindex arrow navigation, the standard radiogroup pattern.
      b.onkeydown = (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const next = segBtns[(i + (e.key === "ArrowRight" ? 1 : segBtns.length - 1)) % segBtns.length];
        next.focus(); next.click();
      };
    });
    self._syncMode = syncMode;

    // ---- Smoothness (Smooth Landscape only) -----------------------------
    const sigma = panel.querySelector(".ls-sigma");
    const sigmaVal = panel.querySelector(".ls-sigma-val");
    const applySigma = () => {
      const sg = (+sigma.value) / 10;
      sigmaVal.textContent = sg.toFixed(1);
      VIEWER.setLandscapeSigma(sg);
    };
    sigma.oninput = applySigma;
    sigma.value = String(Math.round((VIEWER.landscape.smoothSigma || 1) * 10));
    sigmaVal.textContent = (VIEWER.landscape.smoothSigma || 1).toFixed(1);

    syncScale();          // reflect the current multiplier into slider + label
    syncMode();
  },

  // Public entry point for the Tools-tab launcher. Resolves ONE thing — the
  // gene to start on — and then hands off to the tab's own normal activation,
  // so every other control (Color by, height scale, scaling, range, width,
  // camera) initializes from its established defaults. Nothing about the
  // landscape's state or calculations is reproduced here.
  //
  // Gene resolution, in order:
  //   1. the Genes tab's current selection (_defaultGene, the same accessor
  //      onActivate already uses), validated against THIS dataset's index via
  //      the shared _resolveGene — so a stale name from a previous dataset is
  //      rejected rather than carried over;
  //   2. otherwise the first entry of ctx.geneIndex.genes — the same ordered
  //      list the Genes tab lists from, so the fallback is deterministic and
  //      never fabricated or random.
  openFromTools(ctx, opts) {
    const c = ctx || (typeof VIEWER !== "undefined" ? VIEWER._ctx() : null);
    if (!c) return null;
    const gi = c.geneIndex;
    const sel = this._defaultGene();
    let gene = sel ? _resolveGene(sel, gi) : null;
    if (!gene && gi && Array.isArray(gi.genes) && gi.genes.length) gene = gi.genes[0];
    // `opts.mode` is OPTIONAL and is the one thing a caller may decide: which
    // of the two views the tab opens on. Applied through the tool's OWN
    // setter, so there is no second switching path, and applied BEFORE
    // activation so enterLandscape() builds the chosen view straight away
    // rather than showing the other one for a frame. Anything but the two
    // known ids is ignored by setLandscapeMode itself.
    if (opts && (opts.mode === "cells" || opts.mode === "smooth")
        && typeof VIEWER !== "undefined") {
      VIEWER.setLandscapeMode(opts.mode);
    }
    TABS.activate("landscape", c);
    // onActivate() already applies VIEWER.landscape.gene || _defaultGene(); set
    // the resolved gene explicitly so the fallback case lands too.
    if (gene && VIEWER.landscape && VIEWER.landscape.active) VIEWER.setLandscapeGene(gene);
    return gene;
  },

  onActivate(ctx) {
    VIEWER.enterLandscape();
    if (!VIEWER.landscape.active) return;   // not 2D / no deck — fail closed
    this._applyColor(ctx);
    // Default Height-by to the last gene chosen in the Genes tab (if any).
    const g = VIEWER.landscape.gene || this._defaultGene();
    if (g) VIEWER.setLandscapeGene(g);
    else { VIEWER.landscape.status = "empty"; VIEWER.landscape.heights = null; VIEWER.landscape._geneHash++; VIEWER.repaint(); }
    VIEWER._landscapeUIRefresh?.();
  },

  hover(i, ctx) {
    const parts = [];
    const d = this._colorDesc;
    if (d) {
      const v = ctx.fields[d.field] ? ctx.fields[d.field][i] : undefined;
      const name = (v != null && d.levels && v < d.levels.length && v !== (d.missingValue ?? 255)) ? d.levels[v] : "—";
      parts.push(`<span class="muted">${d.fieldLabel}:</span> ${name}`);
    }
    const L = VIEWER.landscape;
    if (L.gene && L.status === "ready") {
      const raw = VIEWER.landscapeRawValue(i);
      const lg = VIEWER.geneCache ? VIEWER.geneCache.get(L.gene) : null;
      parts.push(`<span class="muted">${(lg && lg.valueLabel) || L.gene}:</span> ${
        raw !== raw ? "not measured" : (raw != null ? (lg && lg.fmt ? lg.fmt(raw) : raw) : 0)}`);   // NaN: its section lacks the gene
    } else {
      // No gene → do NOT fabricate an expression value.
      parts.push(`<span class="muted">no gene selected</span>`);
    }
    return parts.join("&nbsp; · &nbsp;");
  },
});

TABS.register({
  id: "obsm", icon: "science", label: "Obsm",
  priority: 40,
  _matrix: null, _channel: null,
  // Optional hook read by VIEWER.describePaint(). "Obsm" alone names neither
  // the matrix nor the channel, and a dataset can carry several of each. The
  // matrix goes by its display label ("Multi-dimensional", not its key).
  paintDescription() {
    if (!this._channel) return "Obsm";
    return this._matrix
      ? `${obsmMatrixLabel(VIEWER.meta, this._matrix)} · ${this._channel}` : this._channel;
  },
  _pickReqToken: 0,          // bumped per _pick call so a stale fetch can't overwrite a newer pick
  // The colour range under the colorbar (colorRange.js): {key, lo, hi}, the
  // window of the channel on screen the plasma ramp spreads over, or null for
  // the default, the channel's 1st to 99th percentile. It holds for one channel
  // of one matrix of one dataset (key); another channel starts at the default.
  _obsmRange: null,
  _obsmRangeCtl: null,       // the COLOR_RANGE controller under the colorbar
  _obsmShown: null,          // {key, matrix, result, ctx, defaults, domain}: the channel painted
  visible(meta) { return (meta.obsm_matrices || []).length > 0; },
  build(panel, ctx) {
    panel.innerHTML = `${panelHead("Dense obsm", "matrix · channel")}
      <select class="input matrix-pick pv-flat-select"></select>
      <input class="input ch-filter" placeholder="Search channels…">
      <div class="cb-host" style="display:none"></div>
      <div class="cr-host" hidden></div>
      <p class="muted ch-list-note" style="font-size:var(--fs-11); margin:2px 0 4px" hidden></p>
      <ul class="legend ch-list"></ul>`;
    const matSel = panel.querySelector(".matrix-pick");
    const filt = panel.querySelector(".ch-filter");
    const list = panel.querySelector(".ch-list");
    const note = panel.querySelector(".ch-list-note");
    const cbHost = panel.querySelector(".cb-host");
    this._obsmRange = null;
    this._obsmShown = null;
    this._obsmRangeCtl = typeof COLOR_RANGE !== "undefined"
      ? COLOR_RANGE.mount(panel.querySelector(".cr-host"), {
          onChange: (lo, hi, info) => this._onObsmRange(lo, hi, info),
        })
      : null;
    // A matrix the current selection does not list (an atlas's per-section
    // matrix while several sections are shown) is forgotten with its channel.
    if (this._matrix && !(ctx.meta.obsm_matrices || []).some(m => m.name === this._matrix)) {
      this._matrix = null; this._channel = null;
    }
    (ctx.meta.obsm_matrices || []).forEach(m => { const o = document.createElement("option"); o.value = m.name; o.textContent = obsmMatrixLabel(ctx.meta, m.name); matSel.appendChild(o); });
    const self = this;
    pvListbox(list, { label: "Obsm channels" });
    const showChannels = () => {
      const idx = ctx.obsmIndices.get(matSel.value);
      self._matrix = matSel.value;
      list.innerHTML = "";
      note.hidden = true;
      if (!idx) return;
      const fl = (filt.value || "").toLowerCase();
      const hits = [];
      idx.channels.forEach((ch, i) => { if (!fl || ch.toLowerCase().includes(fl)) hits.push(i); });
      // A matrix can hold 32,768 channels. Above 2,048 (where Gating leaves its
      // <select> too), the same bounded DOM window as the Genes list, since
      // mounting every row would be slow. It centres on the selected channel
      // when that is far down; the search finds all the rest.
      const rowsShown = idx.channels.length > 2048 ? 200 : hits.length;
      const sel = self._channel == null ? -1 : hits.findIndex(i => idx.channels[i] === self._channel);
      const start = sel < rowsShown ? 0 : Math.min(hits.length - rowsShown, sel - (rowsShown >> 1));
      if (hits.length > rowsShown) {
        note.textContent = `${fmtNum(rowsShown)} of ${fmtNum(hits.length)} · search finds the rest`;
        note.hidden = false;
      }
      hits.slice(start, start + rowsShown).forEach(i => {
        const ch = idx.channels[i];
        const li = document.createElement("li");
        // Channel names come from the file (a stain panel), so escaped.
        li.innerHTML = `
          <span class="label">${escapeHtml(ch)}</span>
          <span class="edit-pencil" title="Rename"><span class="material-symbols-outlined">edit</span></span>
          <span class="count">${idx.p99[i].toFixed(1)}</span>`;
        const labelEl = li.querySelector(".label");
        const pencil = li.querySelector(".edit-pencil");
        if (ch === self._channel) li.classList.add("selected");
        li.onclick = (e) => {
          if (e.target.closest(".edit-pencil") || e.target.closest(".pv-row-undo") ||
              e.target.tagName === "INPUT") return;
          self._pick(matSel.value, ch, ctx);
        };
        pencil.onclick = (e) => {
          e.stopPropagation();
          const matrixName = matSel.value;
          const oldName = ch;
          // Same shape as the categorical legend's rename: one local applier
          // used in both directions, so the undo cannot forget a step the
          // commit performed. Mutates the in-memory index + the cached-values
          // key, which is the only state the server rename does not own.
          const applyRenameLocally = (from, to) => {
            const ci = idx.channels.indexOf(from);
            if (ci >= 0) idx.channels[ci] = to;
            const fromKey = `${matrixName}|${from}`;
            const toKey   = `${matrixName}|${to}`;
            if (VIEWER.obsmCache.has(fromKey)) {
              VIEWER.obsmCache.set(toKey, VIEWER.obsmCache.get(fromKey));
              VIEWER.obsmCache.delete(fromKey);
            }
            if (self._channel === from) self._channel = to;
            labelEl.textContent = to;
          };
          beginRename(li, labelEl, oldName, async (newName) => {
            if (!newName || newName === oldName) { labelEl.textContent = oldName; return; }
            const ok = await persistObsmChannelRename(matrixName, oldName, newName);
            if (!ok) { labelEl.textContent = oldName; return; }
            applyRenameLocally(oldName, newName);
            showChannels();
            // showChannels() rebuilt every row, so hang the undo off the NEW
            // row for this channel rather than the detached one we started on.
            const fresh = [...list.querySelectorAll("li")]
              .find(el => el.querySelector(".label")?.textContent === newName);
            if (fresh) {
              pvOfferRowUndo(fresh, fresh.querySelector(".label"),
                `Undo rename of “${oldName}” to “${newName}”`,
                async () => {
                  const back = await persistObsmChannelRename(
                    matrixName, newName, oldName, "Rename undone");
                  if (!back) return;
                  applyRenameLocally(newName, oldName);
                  showChannels();
                });
            }
          });
        };
        pvListRow(li);
        list.appendChild(li);
      });
      pvSyncRoving(list);
      if (start) list.querySelector("li.selected")?.scrollIntoView({ block: "nearest" });
    };
    matSel.onchange = showChannels;
    filt.oninput = showChannels;
    // A panel rebuilt while one of its matrices is painted (an atlas's
    // recomposition) opens on that matrix.
    if (this._matrix) matSel.value = this._matrix;
    showChannels();
  },
  onActivate() {
    if (!this._matrix || !this._channel) return;
    // An atlas lists only the matrices of the current selection: a per-section
    // matrix painted while one section was shown is dropped once several are.
    // The paint the tab strip was rebuilt with stays, and its tab is marked
    // as painting once the caller's own marking has run.
    if (!(VIEWER.meta?.obsm_matrices || []).some(m => m.name === this._matrix)) {
      this._matrix = null; this._channel = null;
      queueMicrotask(() => { if (VIEWER.paintTabId) TABS.markPainting(VIEWER.paintTabId); });
      return;
    }
    this._pick(this._matrix, this._channel, VIEWER._ctx());
  },
  hover(i, ctx) {
    if (!this._matrix || !this._channel) return "";
    const cache = VIEWER.obsmCache.get(`${this._matrix}|${this._channel}`);
    if (!cache) return "";
    const v = cache[i];
    return `<span class="muted">${escapeHtml(this._channel)}:</span> ${Number.isFinite(v) ? v.toFixed(2) : "—"}`;
  },
  // Mirror of the Genes tab's _markGeneRow — see there for why one pass over
  // the rows is what makes the optimistic highlight safe under the token guard.
  _markChannelRow(panel, channel, busy) {
    if (!panel) return;
    panel.querySelectorAll(".ch-list li").forEach(li => {
      const hit = li.querySelector(".label")?.textContent === channel;
      pvSetRowSelected(li, hit);
      pvSetRowBusy(li, hit && busy);
    });
    pvSyncRoving(panel.querySelector(".ch-list"));
  },

  async _pick(matrix, channel, ctx) {
    const myToken = ++this._pickReqToken;
    const panel = document.getElementById(`tab-panel-${this.id}`);
    // As in _pickGene: mark the row before fetchObsmChannel resolves, so the
    // click is acknowledged at once.
    this._markChannelRow(panel, channel, true);
    // Same two rules as _pickGene: a rejecting fetch must
    // not strand the busy mark, and a failure must revert the highlight to the
    // channel that is actually painted rather than leaving it on the one that
    // failed.
    let result = null;
    try {
      result = await VIEWER.fetchObsmChannel(matrix, channel);
    } catch (err) {
      console.error("fetchObsmChannel failed for", matrix, channel, err);
    }
    // Superseded: the newer pick already owns the highlight. Do not touch it.
    if (myToken !== this._pickReqToken) return;
    if (!result) { this._markChannelRow(panel, this._channel, false); return; }
    this._matrix = matrix; this._channel = channel;
    this._paintChannel(panel, matrix, channel, result, ctx);
    // Re-affirm and clear the in-flight mark (the row is already highlighted).
    this._markChannelRow(panel, channel, false);
  },

  // Paints a fetched channel over its colour range: the user's window when one
  // was set for this channel, else the 1st to 99th percentile. A value below
  // the window takes the ramp's first colour, one above it the last, and a
  // cell with no value is not painted. The slider runs over the channel's
  // whole extent, minimum to maximum.
  _paintChannel(panel, matrix, channel, result, ctx) {
    const cbHost = panel.querySelector(".cb-host");
    const { vals, index, ci } = result;
    const p1 = index.p1[ci], p99 = index.p99[ci];
    let a = Array.isArray(index.min) ? index.min[ci] : NaN;
    let b = Array.isArray(index.max) ? index.max[ci] : NaN;
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      a = Infinity; b = -Infinity;
      for (let i = 0; i < vals.length; i++) {
        const v = vals[i];
        if (!Number.isFinite(v)) continue;
        if (v < a) a = v;
        if (v > b) b = v;
      }
    }
    a = Math.min(a, p1); b = Math.max(b, p99);
    const key = `${VIEWER.meta?.name || ""}\u0001${matrix}\u0001${ci}`;
    const r = this._obsmRange;
    const set = !!(r && r.key === key && b > a && typeof COLOR_RANGE !== "undefined");
    let lo = p1, hi = p99;
    if (set) [lo, hi] = COLOR_RANGE.clampWindow(r.lo, r.hi, a, b);
    else this._obsmRange = null;
    // The default ends to two decimals; a chosen window as its number fields
    // print it.
    const lab = (x) => (set ? COLOR_RANGE.fmt(x) : x.toFixed(2));
    cbHost.style.display = "";
    // The bar's title is set in capitals: capsSafeHTML keeps β3-Tubulin's β.
    cbHost.innerHTML = colorbarHTML("plasma", lab(lo), lab(hi), capsSafeHTML(channel));
    const span = (hi - lo) || 1;
    const fn = (i) => {
      const v = vals[i];
      if (!Number.isFinite(v)) return null;
      const t = Math.max(0, Math.min(1, (v - lo) / span));
      const c = plasma(t);
      return [c[0], c[1], c[2], 200];
    };
    VIEWER.tagPaintValues(fn, {
      key: `obsm:${matrix}|${channel}`, label: channel, unit: obsmMatrixLabel(ctx.meta, matrix),
      source: "obsm", values: vals, lo, hi, scale: "linear", ramp: (t) => plasma(t),
    });
    VIEWER.setPaint(this.id, fn);
    this._obsmShown = { key, matrix, result, ctx, defaults: [p1, p99], domain: [a, b] };
    const ctl = this._obsmRangeCtl;
    if (ctl) {
      // A constant channel has no range to choose from.
      if (b > a) ctl.set({ domain: [a, b], window: [lo, hi], defaults: [p1, p99] });
      ctl.show(b > a);
    }
  },

  // The user moved the window: repaint the channel and its colorbar with it.
  // A window back at the default is no window. The channel goes by its current
  // name (a rename keeps its values and its key).
  _onObsmRange(lo, hi, info) {
    const s = this._obsmShown;
    if (!s || s.matrix !== this._matrix || this._channel == null) return;
    const [a, b] = s.domain;
    const dflt = (info && info.reset) || COLOR_RANGE.isDefault(lo, hi, s.defaults[0], s.defaults[1], a, b);
    this._obsmRange = dflt ? null : { key: s.key, lo, hi };
    const panel = document.getElementById(`tab-panel-${this.id}`);
    if (panel) this._paintChannel(panel, s.matrix, this._channel, s.result, s.ctx);
  },
});

// =========================================================================
// TAB: Stats
// =========================================================================
TABS.register({
  id: "stats", icon: "bar_chart", label: "Stats",
  priority: 70,
  visible(meta) { return meta.n_cells > 0; },
  // Availability decision for BOTH the Stats host below and the Tools launcher
  // gate. The rule itself belongs to the panel that has to draw the result, so
  // this delegates rather than keeping a second copy in step with it.
  hasCellTypeDistribution(ctx) {
    return typeof CELL_TYPE_DISTRIBUTION !== "undefined"
      && CELL_TYPE_DISTRIBUTION.isAvailable(ctx);
  },
  // Shared capability rule for both the canonical Stats block and its Tools
  // launcher. This deliberately follows the endpoint's fallback
  // to the first non-trivial extra categorical field when no dedicated Cell
  // Types field exists.
  hasColocalization(ctx) {
    return !!(ctx && ctx.meta && (
      (ctx.meta.cell_types || []).length > 0 ||
      (ctx.meta.extra_categorical || []).some(c => (c.levels || []).length > 0)
    ));
  },
  build(panel, ctx) {
    const multiSection = (ctx.meta.sections || []).length > 1;
    const hasCellTypes = this.hasColocalization(ctx);
    // Everything in this tab counts the cells that are LOADED, which for an
    // atlas under level-of-detail is a subsample of a subset of the cohort.
    // That is the right scope for a tab about the current view, but it is one
    // click away from the Atlas tab's cohort-wide numbers, so say which is which
    // rather than let two different totals sit side by side unexplained.
    const sampled = !!(ctx.meta.atlas &&
      ((ctx.meta.atlas_lod_fraction || 1) < 1 ||
       ctx.meta.n_sections < ctx.meta.atlas_n_sections));
    const atlasOn = typeof ATLAS !== "undefined" && ATLAS.active;
    const sampleNote = atlasOn ? ATLAS.sampleText() : "";
    panel.innerHTML = `${panelHead("Statistics", "")}
      ${sampled ? `<p class="muted stats-scope-note" style="font-size:var(--fs-11); margin:0">
        Cell counts here are of the ${fmtCells(ctx.meta.n_cells)} cells loaded
        (${atlasOn ? ATLAS.scopeText() : `${ctx.meta.n_sections} of ${ctx.meta.atlas_n_sections} sections`}${
          sampleNote ? `, ${sampleNote}` : ""}).
        The <b>Atlas</b> tab reports the whole cohort, every cell.</p>` : ""}
      <div class="stats-block">
        <!-- Cell-Type Distribution — built entirely by
             CELL_TYPE_DISTRIBUTION.mount() (see
             frontend/js/celltypedistribution.js); this placeholder just
             reserves the position. Emitted unconditionally: the module owns
             the empty state for a dataset without cell types too. -->
        <div class="celltype-distribution-block"></div>
        <h4 style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-primary); margin:14px 0 4px">Sections</h4>
        <div class="sec-bars"></div>
        ${multiSection ? `<div class="section-comparison">
          <h4 style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:14px 0 4px">Section comparison ${
            helpTip("Section comparison", "Pick 2 or more sections and a feature to see per-section breakdowns.")}</h4>
          <label class="cmp-sub-lbl">Feature</label>
          <select class="input cmp-feature"></select>
          <label class="cmp-sub-lbl" style="margin-top:8px">Sections</label>
          <div class="cmp-sections"></div>
          <div class="cmp-result"></div>
        </div>` : ""}
        <!-- Inline Alluvial Plot — built entirely by ALLUVIAL.mount() (see
             frontend/js/alluvial.js); this placeholder just reserves the
             correct position (after Sections, before Colocalization). -->
        <div class="alluvial-block"></div>
        <!-- Inline Colocalization Matrix — built entirely by
             COLOCALIZATION.mount() (see frontend/js/colocalization.js); this
             placeholder just reserves the position and carries the block's
             own styling hook. Emitted only when the dataset actually has a
             cell-type or non-trivial categorical column (hasColocalization),
             so the Tools launcher and this host share one availability rule. -->
        ${hasCellTypes ? `<div class="colocalization-block"></div>` : ""}
      </div>`;
    const secHost = panel.querySelector(".sec-bars");
    // Cell-Type Distribution — a dedicated module (see the placeholder above)
    // owning its state, markup, counting, renderer and controls. Mounted
    // unconditionally so it can also own the "no cell types" empty state.
    if (typeof CELL_TYPE_DISTRIBUTION !== "undefined") {
      CELL_TYPE_DISTRIBUTION.mount(panel.querySelector(".celltype-distribution-block"), ctx);
    }
    // Sections
    const secs = ctx.meta.sections || [];
    if (secs.length > 1) {
      const max = Math.max(...secs.map(s => s.n_cells));
      secHost.innerHTML = secs.map(s => `
        <div class="stats-bar">
          <div class="lbl">${s.section_id}</div>
          <div class="v">${fmtCells(s.n_cells)}</div>
          <div class="bar" style="grid-column:1/-1; background:var(--bg-card); height:6px; border-radius:1px; overflow:hidden"><div style="width:${s.n_cells/max*100}%;height:100%;background:var(--accent)"></div></div>
        </div>`).join("");
    } else secHost.innerHTML = `<p class='muted'>${secs.length === 1 ? `Single section · ${fmtCells(secs[0].n_cells)} cells` : "No section info."}</p>`;

    // Section comparison block — multi-section only.
    if (multiSection) this._buildSectionComparison(panel, ctx);
    // Inline Alluvial Plot ("Categorical relationships") — a dedicated
    // module (frontend/js/alluvial.js), not folded into tabs.js, since its
    // cross-table calculation/SVG rendering/interaction logic would
    // otherwise make this file substantially larger. Always mounted (its
    // own empty state handles "fewer than two categorical fields").
    if (typeof ALLUVIAL !== "undefined") ALLUVIAL.mount(panel.querySelector(".alluvial-block"), ctx);
    // Colocalization block — a dedicated module
    // (frontend/js/colocalization.js) owning its markup, controls, the
    // /api/colocalize request and the heatmap. Mounted only when a cell-type
    // or non-trivial categorical column exists (otherwise the backend has
    // nothing to colocalize on) — i.e. only when the host above was emitted.
    const colocHost = panel.querySelector(".colocalization-block");
    if (colocHost && typeof COLOCALIZATION !== "undefined") COLOCALIZATION.mount(colocHost, ctx);
  },
  // Doesn't change the active paint mode/function — just a plain repaint so
  // the Colocalization neighborhood outline/radius-indicator (hidden while
  // away from Stats — see VIEWER._buildColors()'s TABS.activeId check)
  // reappears immediately on return, using whatever reference cell/mode/
  // radius were already set. A no-op-looking repaint for every other tab.
  onActivate() { VIEWER.repaint(); },

  // Builds the Section-comparison sub-block: feature picker + multi-select
  // of sections + grouped bar visualization. One palette entry per section
  // is shared with the Layout popover (both use paletteForN).
  _buildSectionComparison(panel, ctx) {
    const block = panel.querySelector(".section-comparison");
    if (!block) return;
    const featSel = block.querySelector(".cmp-feature");
    const secHost = block.querySelector(".cmp-sections");
    const resultHost = block.querySelector(".cmp-result");

    const meta = ctx.meta;
    // Feature options: cell types (if present), every non-celltype
    // categorical (niches show up here), every continuous obs column.
    const opts = [];
    if ((meta.cell_types || []).length && ctx.fields.cell_type_idx) {
      opts.push({ kind: "celltype", id: "__celltype__", label: "Cell types" });
    }
    for (const c of (meta.extra_categorical || [])) {
      if (c.name === "cell_type_idx") continue;
      opts.push({
        kind: "cat",
        id: c.name,
        label: c.source_obs || c.name,
        levels: c.levels,
        missing: c.missing_idx ?? 255,
      });
    }
    for (const c of (meta.extra_continuous || [])) {
      opts.push({ kind: "cont", id: c.name, label: `${c.source_obs || c.name} (mean)` });
    }
    if (!opts.length) {
      block.querySelector(".cmp-feature").remove();
      block.querySelector(".cmp-sections").remove();
      resultHost.innerHTML = `<p class="muted" style="font-size:var(--fs-11)">No comparable features in this dataset.</p>`;
      return;
    }
    featSel.innerHTML = opts.map((o, i) =>
      `<option value="${i}">${o.label}</option>`).join("");

    // Section multi-select using the cb-row pattern. Defaults to ALL
    // sections checked so the first render shows something.
    const sections = meta.sections || [];
    const sectionColors = paletteForN(sections.length);
    const checked = new Set(sections.map((_, i) => i));
    const renderSecList = () => {
      secHost.innerHTML = sections.map((s, i) => `
        <label class="cb-row cmp-sec-row ${checked.has(i) ? "checked" : ""}">
          <input type="checkbox" data-i="${i}" ${checked.has(i) ? "checked" : ""}>
          <span class="cmp-sec-swatch" style="background:${sectionColors[i]}"></span>
          <span class="cb-name">${s.section_id}</span>
          <span class="cb-meta">${fmtCells(s.n_cells)}</span>
        </label>`).join("");
      secHost.querySelectorAll("input[type='checkbox']").forEach(cb => {
        cb.addEventListener("change", () => {
          const i = parseInt(cb.dataset.i, 10);
          if (cb.checked) checked.add(i); else checked.delete(i);
          cb.closest(".cb-row").classList.toggle("checked", cb.checked);
          renderResult();
        });
      });
    };

    const renderResult = () => {
      const sel = parseInt(featSel.value, 10);
      const o = opts[sel];
      const picked = Array.from(checked).sort((a, b) => a - b);
      if (picked.length < 2) {
        resultHost.innerHTML = `<p class="muted" style="font-size:var(--fs-11); margin-top:8px">Pick ≥ 2 sections to compare.</p>`;
        return;
      }
      const sa = ctx.fields.section_idx;
      if (!sa) {
        resultHost.innerHTML = `<p class="muted" style="font-size:var(--fs-11)">Section index field missing.</p>`;
        return;
      }
      let categories, perSectionVals;
      if (o.kind === "celltype" || o.kind === "cat") {
        const fkey = (o.kind === "celltype") ? "cell_type_idx" : o.id;
        const levels = (o.kind === "celltype") ? meta.cell_types : o.levels;
        const missing = (o.kind === "celltype")
          ? (meta.cell_type_missing_idx ?? 255)
          : (o.missing ?? 255);
        const arr = ctx.fields[fkey];
        if (!arr || !levels?.length) {
          resultHost.innerHTML = `<p class="muted" style="font-size:var(--fs-11)">Feature not loaded.</p>`;
          return;
        }
        // counts[sIdx][catIdx]
        const counts = picked.map(() => new Uint32Array(levels.length));
        for (let i = 0; i < sa.length; i++) {
          const v = arr[i];
          if (v === missing || v >= levels.length) continue;
          const sIdx = picked.indexOf(sa[i]);
          if (sIdx < 0) continue;
          counts[sIdx][v]++;
        }
        // Convert to fractions (within each section) for fair comparison.
        const fractions = counts.map(c => {
          const sum = c.reduce((a, b) => a + b, 0) || 1;
          return Array.from(c, x => x / sum);
        });
        // Rank categories by combined incidence across picked sections.
        const totals = new Float32Array(levels.length);
        for (const f of fractions) for (let i = 0; i < f.length; i++) totals[i] += f[i];
        const order = Array.from({ length: levels.length }, (_, i) => i)
          .sort((a, b) => totals[b] - totals[a])
          .filter(i => totals[i] > 0)
          .slice(0, 20);
        categories = order.map(i => levels[i]);
        perSectionVals = fractions.map(f => order.map(i => f[i]));
      } else {
        // Continuous feature → per-section mean
        const arr = ctx.fields[o.id];
        if (!arr) {
          resultHost.innerHTML = `<p class="muted" style="font-size:var(--fs-11)">Feature not loaded.</p>`;
          return;
        }
        const sums = new Float64Array(picked.length);
        const counts = new Uint32Array(picked.length);
        for (let i = 0; i < sa.length; i++) {
          const sIdx = picked.indexOf(sa[i]);
          if (sIdx < 0) continue;
          const v = arr[i];
          if (!Number.isFinite(v)) continue;
          sums[sIdx] += v;
          counts[sIdx]++;
        }
        const means = picked.map((_, k) => counts[k] ? sums[k] / counts[k] : 0);
        categories = ["mean"];
        perSectionVals = means.map(m => [m]);
      }

      // Normalize bar widths against the overall max for the picked range.
      let maxV = 0;
      for (const row of perSectionVals) for (const v of row) if (v > maxV) maxV = v;
      maxV = maxV || 1;

      // Render as grouped horizontal bars — one block per category, inside
      // each block one bar per picked section colored by the section palette.
      const legendHtml = picked.map(i => `
        <span class="cmp-legend-item">
          <span class="cmp-legend-badge" style="background:${sectionColors[i]}"></span>
          ${sections[i].section_id}
        </span>`).join("");
      const rowsHtml = categories.map((cat, ci) => `
        <div class="cmp-grouped-row">
          <div class="cmp-grouped-label" title="${cat}">${cat}</div>
          <div class="cmp-grouped-bars">
            ${picked.map((pi, k) => {
              const v = perSectionVals[k][ci];
              const pct = (v / maxV) * 100;
              const display = (o.kind === "cont")
                ? v.toFixed(2)
                : (v * 100).toFixed(1) + "%";
              return `<div class="cmp-grouped-bar" title="${sections[pi].section_id}: ${display}">
                <div class="cmp-grouped-fill" style="width:${pct}%; background:${sectionColors[pi]}"></div>
                <span class="cmp-grouped-v">${display}</span>
              </div>`;
            }).join("")}
          </div>
        </div>`).join("");
      resultHost.innerHTML = `
        <div class="cmp-grouped-legend">${legendHtml}</div>
        <div class="cmp-grouped-rows">${rowsHtml || `<p class="muted">No data.</p>`}</div>`;
    };

    featSel.onchange = renderResult;
    renderSecList();
    renderResult();
  },
});

// =========================================================================
// TAB: 3D X/Y/Z slab (only for 3D datasets)
// One section per SLAB_AXES entry (X, Y, Z, in that order) generated from
// the same shared markup/wiring — never three hand-duplicated blocks — plus
// a single "Reset all slabs" action at the bottom.
// =========================================================================
TABS.register({
  id: "slab", icon: "view_in_ar", label: "Slab",
  priority: 90,
  visible(meta) { return meta.spatial?.mode === "3d"; },
  build(panel, ctx) {
    const N = 1000;
    const sectionsHtml = SLAB_AXES.map((axis, idx) => `
      <h4 class="slab-axis-title" style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:${idx === 0 ? "8px" : "14px"} 0 4px">${axis.label}</h4>
      <div class="slab-axis-section" data-axis="${axis.key}">
        <div class="slab-row"><span>min</span><input type="range" class="slab-min" min="0" max="${N}"><span class="lo">—</span></div>
        <div class="slab-row"><span>max</span><input type="range" class="slab-max" min="0" max="${N}"><span class="hi">—</span></div>
        <p class="slab-info"></p>
        <button class="btn btn-mini reset">Reset ${axis.key.toUpperCase()}</button>
      </div>`).join("");
    // Selection-shape toggle — Box (the existing X/Y/Z clip box) vs Depth from
    // Surface. Real buttons, existing .btn-mini.active persistent-blue style,
    // aria-pressed. Both are always shown here because the whole Slab tab is
    // 3D-only (visible() gates on spatial.mode === "3d").
    panel.innerHTML = `${panelHead("Slab", "filter the volume")}
      <!-- Region-B banner. Genuinely ABOVE the selection-shape row and every
           slider, because it changes what all of them mean. Shown only while
           COMPARE.slabPhase === "drawing-b". -->
      <div class="slab-compare-banner" hidden role="status">
        <p class="slab-compare-title">Setting Region B</p>
        <p class="muted slab-compare-note">Adjust the slab until the cells you
          want to compare are visible. Only the currently shown cells will
          become Region B.</p>
        <p class="slab-compare-count"></p>
      </div>
      <div class="slab-mode-row" role="group" aria-label="Selection shape">
        <span class="slab-mode-lbl">Selection shape</span>
        <div class="slab-mode-btns">
          <button type="button" class="btn-mini slab-mode-btn" data-mode="box" aria-pressed="true">Box</button>
          <button type="button" class="btn-mini slab-mode-btn" data-mode="surface" aria-pressed="false">Depth from Surface</button>
        </div>
      </div>
      <div class="slab-box-panel">
        ${sectionsHtml}
        <button class="btn btn-mini reset-all-slabs" style="margin-top:14px">Reset all slabs</button>
      </div>
      <div class="slab-surface-panel" hidden>
        <h4 class="slab-axis-title pv-add-h" style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:8px 0 4px">Depth from Surface ${
          helpTip("Depth from Surface", "Filter cells by their estimated inward distance from the tissue surface.")}<span class="pv-head-actions sd-add-slot" data-pv-plot-actions></span></h4>
        <div class="sd-status muted" style="font-size:var(--fs-11)"></div>
        <div class="sd-controls" hidden>
          <div class="slab-row"><span>min</span><input type="range" class="sd-min" min="0" max="1000" aria-label="Minimum surface depth"><span class="sd-min-lbl">—</span></div>
          <div class="slab-row"><span>max</span><input type="range" class="sd-max" min="0" max="1000" aria-label="Maximum surface depth"><span class="sd-max-lbl">—</span></div>
          <button type="button" class="btn btn-mini sd-reset" style="margin-top:10px">Reset surface depth</button>
        </div>
      </div>
      <!-- Common to BOTH selection shapes, so it sits outside the two
           mode-specific panels. It publishes the cells inside whatever the
           active volume currently is through the same path a finished Lasso
           uses (POLYGON.publishSelection), so the region summary, its
           reference population and the Region-Comparison CTA are the existing
           ones, not a second implementation. -->
      <div class="slab-analyze-block">
        <div class="slab-analyze-row">
          <button type="button" class="btn btn-mini slab-analyze" style="flex:1 1 auto"
                  title="Open a region summary for the cells inside the current slab.">
            Analyze active volume</button>
          <span class="slab-add-slot" data-pv-plot-actions></span>
        </div>
        <p class="status slab-analyze-msg" hidden></p>
      </div>
      <!-- Confirmation is EXPLICIT: releasing a slider never commits Region B.
           Sticky to the bottom of the scrolling tab so it stays reachable
           however far the axis controls push the content down. -->
      <div class="slab-compare-actions" hidden>
        <button type="button" class="btn btn-mini slab-compare-cancel">Cancel</button>
        <button type="button" class="btn btn-mini btn-primary slab-compare-confirm">
          Compare A with shown cells</button>
      </div>`;

    const axisEls = {};
    for (const axis of SLAB_AXES) {
      const slab = VIEWER.getSlab(axis.key);
      if (!slab) continue; // shouldn't happen for a real 3D dataset, but guard anyway
      const { full } = slab;
      const section = panel.querySelector(`.slab-axis-section[data-axis="${axis.key}"]`);
      const lo = section.querySelector(".slab-min");
      const hi = section.querySelector(".slab-max");
      const loLbl = section.querySelector(".lo");
      const hiLbl = section.querySelector(".hi");
      const info = section.querySelector(".slab-info");
      lo.value = 0; hi.value = N;
      axisEls[axis.key] = { lo, hi, loLbl, hiLbl, info, full };
      // Both setSlabRange (below) and VIEWER.resetSlab (the Reset button)
      // funnel through the ONE shared entry point in viewer.js, which
      // itself calls _slabUIRefreshAll() (defined further down) — so
      // neither handler here needs to touch its own slider/label DOM
      // directly, and the exact same refresh also fires when the 3D Box
      // drags this same axis from the viewport.
      const onSliderInput = () => {
        const a = parseInt(lo.value), b = parseInt(hi.value);
        const t1 = Math.min(a, b) / N, t2 = Math.max(a, b) / N;
        const min = full[0] + (full[1] - full[0]) * t1;
        const max = full[0] + (full[1] - full[0]) * t2;
        VIEWER.setSlabRange(axis.key, min, max);
      };
      lo.oninput = onSliderInput; hi.oninput = onSliderInput;
      section.querySelector(".reset").onclick = () => VIEWER.resetSlab(axis.key);
    }

    panel.querySelector(".reset-all-slabs").onclick = () => VIEWER.resetAllSlabs();

    // Reflects current VIEWER.getSlab() state into every axis's slider
    // position + labels — the tab's own initial paint, every reset button
    // above, AND any external slab mutation (dragging a 3D Box face in the
    // viewport) all funnel through this one function via
    // VIEWER._slabUIRefreshAll. A slider the user currently has focused
    // (mid native drag) is left alone so an external refresh can never
    // fight that drag.
    const refreshAllAxesUI = () => {
      for (const axis of SLAB_AXES) {
        const els = axisEls[axis.key];
        const s = VIEWER.getSlab(axis.key);
        if (!els || !s) continue;
        const { full } = els;
        const extent = full[1] - full[0];
        if (document.activeElement !== els.lo) {
          els.lo.value = extent > 0 ? Math.round((s.min - full[0]) / extent * N) : 0;
        }
        if (document.activeElement !== els.hi) {
          els.hi.value = extent > 0 ? Math.round((s.max - full[0]) / extent * N) : N;
        }
        els.loLbl.textContent = s.min.toFixed(1);
        els.hiLbl.textContent = s.max.toFixed(1);
        els.info.textContent = `${axis.key.toUpperCase()} ∈ [${s.min.toFixed(1)}, ${s.max.toFixed(1)}]  (full ${full[0].toFixed(1)} – ${full[1].toFixed(1)})`;
      }
    };
    VIEWER._slabUIRefreshAll = refreshAllAxesUI;
    refreshAllAxesUI();

    // ---- Selection-shape mode toggle + Surface Depth panel ----------------
    const SD_N = 1000;
    const boxPanel = panel.querySelector(".slab-box-panel");
    const surfPanel = panel.querySelector(".slab-surface-panel");
    const modeBtns = panel.querySelectorAll(".slab-mode-btn");
    const sdStatus = panel.querySelector(".sd-status");
    const sdControls = panel.querySelector(".sd-controls");
    const sdMin = panel.querySelector(".sd-min");
    const sdMax = panel.querySelector(".sd-max");
    const sdMinLbl = panel.querySelector(".sd-min-lbl");
    const sdMaxLbl = panel.querySelector(".sd-max-lbl");

    modeBtns.forEach(btn => btn.addEventListener("click", () => {
      VIEWER.setSlabSelectionMode(btn.dataset.mode);
    }));
    panel.querySelector(".sd-reset").onclick = () => SURFACE_DEPTH.reset();
    const sdSliderInput = () => {
      const sd = SURFACE_DEPTH;
      if (sd.status !== "ready") return;
      const span = sd.full[1] - sd.full[0];
      const a = parseInt(sdMin.value) / SD_N, b = parseInt(sdMax.value) / SD_N;
      sd.setRange(sd.full[0] + span * a, sd.full[0] + span * b);
    };
    sdMin.oninput = sdSliderInput; sdMax.oninput = sdSliderInput;

    // ONE function reflects both the active mode and the current Surface Depth
    // state into every control — mode buttons, which panel shows, and the
    // surface sliders/labels/legend. Registered on VIEWER so that a 3D handle
    // drag or a programmatic mode/range change refreshes the exact same DOM
    // (single source of truth, no drift).
    const refreshModeUI = () => {
      const mode = VIEWER.slabSelectionMode;
      modeBtns.forEach(b => {
        const on = b.dataset.mode === mode;
        b.classList.toggle("active", on);
        b.setAttribute("aria-pressed", String(on));
      });
      if (boxPanel) boxPanel.hidden = mode !== "box";
      if (surfPanel) surfPanel.hidden = mode !== "surface";
      const sd = SURFACE_DEPTH;
      if (sd.status === "loading") { sdStatus.textContent = "Estimating tissue surface and cell depths…"; sdControls.hidden = true; }
      else if (sd.status === "error") { sdStatus.textContent = sd.error || "Surface depth unavailable."; sdControls.hidden = true; }
      else if (sd.status === "ready") {
        const unitLabel = /^(micron|microns|um|µm)$/i.test(String(sd.units)) ? "µm" : sd.units;
        sdStatus.textContent = `Maximum depth: ${sd.full[1].toFixed(1)} ${unitLabel}`;
        sdControls.hidden = false;
        const span = sd.full[1] - sd.full[0] || 1;
        if (document.activeElement !== sdMin) sdMin.value = Math.round((sd.min - sd.full[0]) / span * SD_N);
        if (document.activeElement !== sdMax) sdMax.value = Math.round((sd.max - sd.full[0]) / span * SD_N);
        sdMinLbl.textContent = `${sd.min.toFixed(1)} ${unitLabel}`;
        sdMaxLbl.textContent = `${sd.max.toFixed(1)} ${unitLabel}`;
      } else { sdStatus.textContent = "Select Depth from Surface to estimate cell depths."; sdControls.hidden = true; }
    };
    VIEWER._slabModeRefresh = refreshModeUI;
    refreshModeUI();

    // "+" (exportAdd.js): each cell's depth from the tissue surface as one
    // column (NaN where a cell has none), the stage as the picture; the depth
    // range shown and the camera are what Open puts back.
    if (typeof EXPORT_ADD !== "undefined" && surfPanel) {
      const r2 = (v) => (Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
      EXPORT_ADD.plot(surfPanel, {
        id: "slab.surface_depth", tab: "slab", label: "these surface depths", slot: ".sd-add-slot",
        key: () => {
          const sd = SURFACE_DEPTH;
          return (VIEWER.slabSelectionMode === "surface" && sd.status === "ready" && sd.values)
            ? `sd:${VIEWER.meta ? VIEWER.meta.name : ""}:${sd.method || ""}:${sd.full[1]}` : null;
        },
        title: () => "Depth from surface",
        data: () => ({ providers: [{ id: "cells.surface_depth" }] }),
        picture: () => "stage",
        params: () => {
          const sd = SURFACE_DEPTH;
          return { method: sd.method || null, units: sd.units || null, max_depth: r2(sd.full[1]),
                   shown_from: r2(sd.min), shown_to: r2(sd.max) };
        },
        state: () => ({ min: SURFACE_DEPTH.min, max: SURFACE_DEPTH.max, camera: EXPORT_ADD._cameraRecipe() }),
        restore: async (st) => {
          if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
          if (VIEWER.slabSelectionMode !== "surface") VIEWER.setSlabSelectionMode("surface");
          else SURFACE_DEPTH.ensureComputed();
          for (let t = 0; t < 60000 && SURFACE_DEPTH.status === "loading"; t += 200) await new Promise(r => setTimeout(r, 200));
          if (SURFACE_DEPTH.status !== "ready") throw new Error(SURFACE_DEPTH.error || "the surface depths could not be estimated");
          if (Number.isFinite(st.min) && Number.isFinite(st.max)) SURFACE_DEPTH.setRange(st.min, st.max);
        },
        // Leaving an Open that started on the Box shape returns to it.
        leave: () => VIEWER.setSlabSelectionMode("box"),
      });
      // The "+" follows the estimate: it turns on once the depths arrive.
      VIEWER._slabModeRefresh = () => { refreshModeUI(); EXPORT_ADD.sync(); };
    }

    // ---- Region B (comparison) -------------------------------------------
    // The tab renders the phase; COMPARE owns it. One refresh function,
    // registered on VIEWER exactly like the other slab refreshers, so any
    // phase change reaches this DOM through the same single hook.
    const cmpBanner = panel.querySelector(".slab-compare-banner");
    const cmpCount = panel.querySelector(".slab-compare-count");
    const cmpConfirm = panel.querySelector(".slab-compare-confirm");
    const cmpCancel = panel.querySelector(".slab-compare-cancel");
    const analyzeBlock = panel.querySelector(".slab-analyze-block");

    const cmpActions = panel.querySelector(".slab-compare-actions");
    // Mirrored from the existing comparison floor (backend/diffexp.py's
    // MIN_GROUP_CELLS, already mirrored in DIFFEXP.MIN_GROUP_CELLS). No new
    // arbitrary threshold is invented here.
    const MIN_B = (typeof DIFFEXP !== "undefined" && DIFFEXP.MIN_GROUP_CELLS) || 3;

    const refreshSlabCompare = () => {
      const phase = (typeof COMPARE !== "undefined") ? COMPARE.slabPhase : "idle";
      const drawing = phase === "drawing-b";
      const open = phase === "open";
      if (cmpBanner) cmpBanner.hidden = !drawing;
      if (cmpActions) cmpActions.hidden = !drawing;
      // Belt and braces: outside "drawing-b" the two actions are also
      // DISABLED, not merely hidden. A disabled button cannot be clicked and
      // drops out of the tab order, so neither the pointer nor the keyboard
      // can reach an action that does not belong to the current phase — even
      // if a styling rule were ever to defeat `hidden`.
      if (cmpCancel) cmpCancel.disabled = !drawing;
      // Analyzing a volume while defining Region B would publish a third
      // region over the comparison, so that action steps aside for the phase.
      if (analyzeBlock) analyzeBlock.hidden = drawing;
      const n = (typeof COMPARE !== "undefined" && COMPARE._slabPreviewCount) || 0;
      if (drawing && cmpCount) {
        cmpCount.textContent = `${n.toLocaleString("en-US")} cells currently shown`;
      }
      if (cmpConfirm) {
        const busy = !!(typeof COMPARE !== "undefined" && COMPARE._slabConfirming);
        cmpConfirm.textContent = busy
          ? "Preparing comparison…"
          : `Compare A with shown cells · ${n.toLocaleString("en-US")}`;
        cmpConfirm.disabled = !drawing || busy || n < MIN_B;
        cmpConfirm.title = (!busy && n < MIN_B)
          ? `At least ${MIN_B} cells are needed to compare.`
          : "";
      }
      // Frozen while the comparison window is open: the sliders and the 3D box
      // must not redefine B underneath it. VIEWER._slabEditingLocked() is the
      // functional guard; disabling the inputs is the visible half of it.
      panel.querySelectorAll(".slab-min, .slab-max, .sd-min, .sd-max, .reset, .reset-all-slabs, .sd-reset, .slab-mode-btn")
        .forEach(el => { el.disabled = open; });
    };
    VIEWER._slabCompareRefresh = refreshSlabCompare;

    if (cmpConfirm) cmpConfirm.onclick = () => COMPARE?.confirmSlabRegionB?.();
    if (cmpCancel) cmpCancel.onclick = () => COMPARE?.cancelSlabRegionB?.();

    // ---- Analyze active volume -------------------------------------------
    const analyzeBtn = panel.querySelector(".slab-analyze");
    const analyzeMsg = panel.querySelector(".slab-analyze-msg");

    // Enabled only while the volume is genuinely restricted. With everything
    // reset the "region" would be the whole dataset and the reference
    // population would be empty, which is not a comparison worth offering.
    const refreshAnalyze = () => {
      if (!analyzeBtn) return;
      const active = VIEWER._anyActiveSlabSelection?.();
      analyzeBtn.disabled = !active;
      analyzeBtn.title = active
        ? "Open a region summary for the cells inside the current slab."
        : "Restrict the volume first — with no active slab this would select every cell.";
      if (!active && analyzeMsg) analyzeMsg.hidden = true;
    };
    // Registered on VIEWER so the ONE slab-change notification refreshes it,
    // whatever moved the bounds — slider, axis reset, Reset all, a 3D box face
    // drag, the mode switch or the depth slider.
    VIEWER._slabAnalyzeRefresh = refreshAnalyze;
    refreshAnalyze();
    refreshSlabCompare();
    // "+" (exportAdd.js): the cells inside the current slab as a selection
    // item — a 1/0 column plus the slab's bounds, mode and depth in the
    // recipe, so Open puts the slab itself back. Same membership rule as
    // Analyze (VIEWER.isCellInsideActiveSlabSelection), nothing published.
    if (typeof EXPORT_ADD !== "undefined") {
      const slot = panel.querySelector(".slab-add-slot");
      const slabCells = () => {
        const n = VIEWER.meta?.n_cells || 0, idx = [];
        for (let i = 0; i < n; i++) if (VIEWER.isCellInsideActiveSlabSelection(i)) idx.push(i);
        return Uint32Array.from(idx);
      };
      const btn = EXPORT_ADD.create({
        provider: "selection.region", label: "the cells inside the slab",
        key: () => {
          if (!VIEWER._anyActiveSlabSelection?.()) return null;
          const idx = slabCells();
          return idx.length ? `region:slab:${idx.length}:${EXPORT_ADD._digestIndices(idx)}` : null;
        },
        spec: () => EXPORT_ADD.selectionSpec(slabCells(), "slab"),
      });
      btn.dataset.plot = "slab.cells";
      if (slot) slot.appendChild(btn);
      const refresh0 = VIEWER._slabAnalyzeRefresh;
      VIEWER._slabAnalyzeRefresh = () => { refresh0(); EXPORT_ADD.sync(); };
    }

    if (analyzeBtn) analyzeBtn.onclick = () => {
      if (!VIEWER._anyActiveSlabSelection?.()) return;
      const n = VIEWER.meta?.n_cells || 0;
      // Snapshot, taken once, right here. VIEWER.isCellInsideActiveSlabSelection
      // is the ONLY membership definition consulted — it already dispatches on
      // Box vs Depth from Surface, so neither geometry is reimplemented and the
      // cells analysed are exactly the cells on screen.
      const idx = [];
      for (let i = 0; i < n; i++) {
        if (VIEWER.isCellInsideActiveSlabSelection(i)) idx.push(i);
      }
      if (!idx.length) {
        // Nothing to analyse: do not open an empty summary and do not disturb
        // whatever region is already published.
        if (analyzeMsg) {
          analyzeMsg.textContent = "No cells in active volume.";
          analyzeMsg.hidden = false;
        }
        return;
      }
      if (analyzeMsg) analyzeMsg.hidden = true;
      POLYGON.publishSelection(new Uint32Array(idx), { source: "slab" });
    };
  },
  onActivate() {
    // Show the last selected shape mode's overlay for this dataset on entry.
    VIEWER._renderClipBoxOverlay?.();
    if (typeof SURFACE_DEPTH !== "undefined") SURFACE_DEPTH._renderOverlay();
    // The volume may have moved from the 3D box while this tab was not shown.
    VIEWER._slabAnalyzeRefresh?.();
    VIEWER._slabCompareRefresh?.();
  },
});

// =========================================================================
// TAB: Sections (only for 3D datasets) — an arbitrarily oriented Section
// Plane through the cell cloud, generating a complete parallel 2D section
// series in one operation. All plane state/math/generation/rendering lives
// in SECTIONS (sections.js); this build() only wires the control panel to
// it, mirroring how the Slab tab above only wires sliders to VIEWER.slabs.
// =========================================================================
TABS.register({
  id: "sections", icon: "stacks", label: "Sections",
  priority: 91,
  visible(meta) { return meta.spatial?.mode === "3d"; },
  build(panel, ctx) {
    panel.innerHTML = `${panelHead("Sections", "", "Create parallel 2D sections through the 3D cell cloud.")}
      <h4 style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:8px 0 6px">Plane orientation</h4>
      <button class="btn btn-mini sec-use-view" style="width:100%; margin-bottom:8px">Use current view</button>
      <div class="sections-row"><span>Azimuth</span><input type="range" class="sec-az" min="-180" max="180" step="1"><span class="sec-az-val">—</span></div>
      <div class="sections-row"><span>Elevation</span><input type="range" class="sec-el" min="-90" max="90" step="1"><span class="sec-el-val">—</span></div>
      <div class="sections-row"><span>Roll</span><input type="range" class="sec-roll" min="-180" max="180" step="1"><span class="sec-roll-val">—</span></div>
      <div style="display:flex; gap:6px; margin:8px 0 14px">
        <button class="btn btn-mini sec-reverse" style="flex:1">Reverse direction</button>
        <button class="btn btn-mini sec-reset-plane" style="flex:1">Reset plane</button>
      </div>
      <h4 style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:14px 0 6px">Section series</h4>
      <div class="sections-row"><span>Count</span><input type="number" class="sec-n" min="2" max="100" step="1" value="10"><span></span></div>
      <div class="sections-row"><span>Thickness</span><input type="number" class="sec-thickness" step="any"><span></span></div>
      <button class="btn btn-mini btn-primary sec-generate" style="width:100%; margin:10px 0">Generate sections</button>
      <button class="btn btn-mini sec-open-series" style="width:100%; display:none; margin-bottom:10px">Open section series</button>
      <h4 style="font-family:var(--font-mono); font-size:var(--fs-10); letter-spacing:var(--tracking-cap); text-transform:uppercase; color:var(--text-muted); margin:14px 0 6px">Status</h4>
      <div id="sections-status" class="slab-info" style="line-height:1.7"></div>`;

    if (!SECTIONS.plane || SECTIONS._datasetName !== VIEWER.meta.name) {
      SECTIONS.plane = SECTIONS._defaultPlane();
      SECTIONS._datasetName = VIEWER.meta.name;
      // Analyze-by descriptors (Cell Types / Niches / Cats) are dataset-
      // specific — rebuild them here, the same guarded spot the plane
      // itself is (re)initialized, so a fresh dataset never keeps a
      // descriptor (or its Analyze-by button) from the previous one.
      SECTIONS._rebuildDescriptors();
      // Same reasoning for the Analysis Type switch itself and the Gene
      // Expression sub-state — a gene name/profile from the previous
      // dataset must never leak in, and Categorical composition is always
      // the safe default for a freshly opened dataset.
      SECTIONS._resetAnalysisTypeForDataset();
    }

    const az = panel.querySelector(".sec-az"), azVal = panel.querySelector(".sec-az-val");
    const el = panel.querySelector(".sec-el"), elVal = panel.querySelector(".sec-el-val");
    const roll = panel.querySelector(".sec-roll"), rollVal = panel.querySelector(".sec-roll-val");
    const nInput = panel.querySelector(".sec-n");
    const thicknessInput = panel.querySelector(".sec-thickness");
    const generateBtn = panel.querySelector(".sec-generate");
    const openSeriesBtn = panel.querySelector(".sec-open-series");

    const refreshSliders = () => {
      const p = SECTIONS.plane;
      az.value = Math.round(p.azimuth); azVal.textContent = Math.round(p.azimuth) + "°";
      el.value = Math.round(p.elevation); elVal.textContent = Math.round(p.elevation) + "°";
      roll.value = Math.round(p.roll); rollVal.textContent = Math.round(p.roll) + "°";
    };
    const refreshThicknessDefault = () => {
      if (thicknessInput.dataset.userSet !== "1") {
        thicknessInput.value = SECTIONS._estimateDefaultThickness(parseInt(nInput.value, 10) || 10).toFixed(2);
      }
    };
    refreshSliders();
    refreshThicknessDefault();
    SECTIONS._updateStatusUI();
    SECTIONS._renderPlaneOverlay();

    const onAngleInput = () => {
      SECTIONS.setAngles(parseFloat(az.value), parseFloat(el.value), parseFloat(roll.value));
      azVal.textContent = az.value + "°"; elVal.textContent = el.value + "°"; rollVal.textContent = roll.value + "°";
      refreshThicknessDefault();
    };
    az.oninput = onAngleInput; el.oninput = onAngleInput; roll.oninput = onAngleInput;

    panel.querySelector(".sec-use-view").onclick = () => { SECTIONS.useCurrentView(); refreshSliders(); refreshThicknessDefault(); };
    panel.querySelector(".sec-reverse").onclick = () => { SECTIONS.reverseDirection(); refreshSliders(); refreshThicknessDefault(); };
    panel.querySelector(".sec-reset-plane").onclick = () => { SECTIONS.resetPlane(); refreshSliders(); refreshThicknessDefault(); };

    nInput.oninput = refreshThicknessDefault;
    thicknessInput.oninput = () => { thicknessInput.dataset.userSet = "1"; };

    generateBtn.onclick = () => {
      const n = Math.max(2, Math.min(100, parseInt(nInput.value, 10) || 10));
      const thickness = Math.max(1e-9, parseFloat(thicknessInput.value) || SECTIONS._estimateDefaultThickness(n));
      nInput.value = n; thicknessInput.value = thickness.toFixed(2);
      SECTIONS.generate(n, thickness);
    };
    openSeriesBtn.onclick = () => SECTIONS.openSeriesPopup();

    SECTIONS._tabRefs = { generateBtn, openSeriesBtn };
    if (SECTIONS.series) openSeriesBtn.style.display = "";
  },
  onActivate() {
    SECTIONS._syncUI?.();
    if (SECTIONS._tabRefs && SECTIONS._tabRefs.openSeriesBtn) {
      SECTIONS._tabRefs.openSeriesBtn.style.display = SECTIONS.series ? "" : "none";
    }
  },
  // Tools-tab launcher: use the canonical Sections controls and the ONE
  // existing 3D Section Series popup. Reopen a cached series unchanged; on a
  // fresh dataset invoke the visible Generate action once, which preserves
  // its established defaults (10 parallel sections, estimated thickness,
  // Cell Types → first Niche → first Cats descriptor priority).
  openComparisonFromTools() {
    if (!VIEWER.view3D || !SECTIONS || !SECTIONS._tabRefs) return false;
    if (SECTIONS.series) {
      SECTIONS.openSeriesPopup();
      return true;
    }
    const generateBtn = SECTIONS._tabRefs.generateBtn;
    if (!generateBtn || generateBtn.disabled) return false;
    generateBtn.click();
    return true;
  },
  // Tools-tab launcher for the second, Gene Expression view of the SAME
  // Section Series popup. It reuses the remembered/selected gene prepared
  // by the caller and the canonical Generate action when no series exists.
  openGeneComparisonFromTools(gene) {
    if (!VIEWER.view3D || !SECTIONS || !SECTIONS._tabRefs) return false;
    if (!SECTIONS.prepareGeneComparisonFromTools(gene)) return false;
    if (SECTIONS.series) return true;
    const generateBtn = SECTIONS._tabRefs.generateBtn;
    if (!generateBtn || generateBtn.disabled) return false;
    generateBtn.click();
    return true;
  },
});

// =========================================================================
// TAB: Embeddings (UMAP/etc) — placeholder: shows a grid per section
// =========================================================================
TABS.register({
  id: "embed", icon: "scatter_plot", label: "Embed",
  priority: 80,
  // An atlas offers a shared embedding for any selection of sections and a
  // per-section one only while exactly one section is composed — see
  // `embeddingIsMeaningful` (util.js) for why per-section fits put together are
  // not a UMAP of anything. ATLAS.recompose rebuilds the tab strip on every
  // selection change, so a per-section embedding appears the moment the user
  // isolates a section and disappears the moment they add a second.
  visible(meta) { return embeddingIsMeaningful(meta); },
  build(panel, ctx) {
    const embs = ctx.meta.embeddings || [];
    panel.innerHTML = `${panelHead("Embeddings", "UMAP / 2D obsm")}
      <label class="embed-pick-lbl">Embedding
        <select class="input embed-pick pv-flat-select"></select>
      </label>
      <div class="panel-actions" style="gap:6px; margin:8px 0">
        <button type="button" class="btn btn-primary embed-show">
          <span class="material-symbols-outlined" style="font-size:var(--fs-14)">scatter_plot</span>
          <span class="embed-show-lbl">Show on UMAP</span>
        </button>
      </div>
      <!-- VIEW SETUP — which coordinates each of the two views draws. The Main
           View row is a second face on the existing geometry switch above (one
           geometry, VIEWER.geometryMode, two controls that must agree); the
           MiniMap row drives the overview inset's own layout. Colouring is NOT
           chosen here: that stays entirely with the normal colouring tabs. -->
      <div class="panel-section embed-viewsetup">
        <h4 class="embed-color-h">View setup</h4>
        <div class="ev-row">
          <span class="ev-lbl" id="ev-main-lbl">Main view</span>
          <div class="panel-actions ev-btns" role="group" aria-labelledby="ev-main-lbl">
            <button type="button" class="btn-mini ev-main-spatial" data-layout="spatial"
              aria-pressed="false">Spatial</button>
            <button type="button" class="btn-mini ev-main-embed" data-layout="embedding"
              aria-pressed="false">UMAP</button>
          </div>
        </div>
        <div class="ev-row">
          <span class="ev-lbl"><span id="ev-mini-lbl">MiniMap</span>${helpTip("MiniMap",
            "The MiniMap follows the Main View colouring until you pin one on it.")}</span>
          <div class="panel-actions ev-btns" role="group" aria-labelledby="ev-mini-lbl">
            <button type="button" class="btn-mini ev-mini-spatial" data-layout="spatial"
              aria-pressed="false">Spatial</button>
            <button type="button" class="btn-mini ev-mini-embed" data-layout="embedding"
              aria-pressed="false">UMAP</button>
          </div>
        </div>
      </div>`;

    const sel = panel.querySelector(".embed-pick");
    embs.forEach(e => {
      const o = document.createElement("option");
      o.value = e.name; o.textContent = e.name;
      sel.appendChild(o);
    });

    const showBtn = panel.querySelector(".embed-show");
    const showLbl = panel.querySelector(".embed-show-lbl");
    const refreshShowBtn = () => {
      const inEmbed = VIEWER.geometryMode === "embedding" && VIEWER.embedName === sel.value;
      showLbl.textContent = inEmbed ? "Back to spatial" : `Show on ${sel.value}`;
      showBtn.classList.toggle("active", inEmbed);
      // The Main View row of VIEW SETUP reads the SAME geometry and must never
      // disagree with this button.
      if (this._syncViewSetup) this._syncViewSetup();
    };
    // ---- VIEW SETUP -------------------------------------------------------
    // Two rows, one rule each. The Main View row is not a second geometry
    // state: it reads VIEWER.geometryMode and drives the SAME setGeometry()
    // the button above uses, so the two can never disagree. The MiniMap row
    // owns EMBEDINSET.layout, which is independent of it — that independence
    // is the whole feature.
    const evMain = {
      spatial: panel.querySelector(".ev-main-spatial"),
      embedding: panel.querySelector(".ev-main-embed"),
    };
    const evMini = {
      spatial: panel.querySelector(".ev-mini-spatial"),
      embedding: panel.querySelector(".ev-mini-embed"),
    };
    const syncViewSetup = () => {
      const mainMode = VIEWER.geometryMode === "embedding" ? "embedding" : "spatial";
      for (const mode of ["spatial", "embedding"]) {
        const on = mode === mainMode;
        evMain[mode].classList.toggle("active", on);
        evMain[mode].setAttribute("aria-pressed", on ? "true" : "false");
      }
      const inset = (typeof EMBEDINSET !== "undefined") ? EMBEDINSET : null;
      const miniMode = inset ? inset._effectiveLayout() : "embedding";
      for (const mode of ["spatial", "embedding"]) {
        const on = mode === miniMode;
        evMini[mode].classList.toggle("active", on);
        evMini[mode].setAttribute("aria-pressed", on ? "true" : "false");
        // A layout the inset cannot draw (no embedding, or an atlas showing
        // several independently fitted ones) is offered as disabled with the
        // reason, rather than silently doing nothing when clicked.
        const can = inset ? inset.canShowLayout(mode) : true;
        evMini[mode].disabled = !can;
        evMini[mode].title = can ? ""
          : "This dataset has no embedding the MiniMap can draw on its own.";
      }
    };

    for (const mode of ["spatial", "embedding"]) {
      evMain[mode].addEventListener("click", async () => {
        if (VIEWER.geometryMode === mode) return;
        if (mode === "embedding") await VIEWER.setGeometry("embedding", sel.value);
        else await VIEWER.setGeometry("spatial");
        refreshShowBtn();
      });
      evMini[mode].addEventListener("click", async () => {
        if (typeof EMBEDINSET === "undefined") return;
        await EMBEDINSET.setLayout(mode);
        syncViewSetup();
      });
    }

    // Published BEFORE the first refresh: refreshShowBtn() calls through
    // this._syncViewSetup, so the very first paint of the rail would otherwise
    // leave the VIEW SETUP rows with no pressed state.
    this._syncViewSetup = syncViewSetup;
    refreshShowBtn();

    showBtn.addEventListener("click", async () => {
      if (VIEWER.geometryMode === "embedding") {
        await VIEWER.setGeometry("spatial");
      } else {
        await VIEWER.setGeometry("embedding", sel.value);
        // Default: if a cell-type column exists and no paint is active,
        // auto-activate Types so the embedding renders colored.
        if (!VIEWER.paintFn && ctx.meta.cell_types?.length) {
          const types = TABS.built.find(t => t.id === "types");
          if (types) TABS.activate("types", VIEWER._ctx());
        }
      }
      refreshShowBtn();
    });

    sel.addEventListener("change", async () => {
      if (VIEWER.geometryMode === "embedding") {
        await VIEWER.setGeometry("embedding", sel.value);
      }
      refreshShowBtn();
    });
  },
  onActivate() {
    // No paint change on activate — geometry switch is explicit via button.
    const panel = document.getElementById(`tab-panel-${this.id}`);
    if (!panel) return;
    const sel = panel.querySelector(".embed-pick");
    const showLbl = panel.querySelector(".embed-show-lbl");
    if (sel && showLbl) {
      const inEmbed = VIEWER.geometryMode === "embedding" && VIEWER.embedName === sel.value;
      showLbl.textContent = inEmbed ? "Back to spatial" : `Show on ${sel.value}`;
    }
    // The geometry and the MiniMap layout can both have moved while the user
    // was on another tab, so VIEW SETUP is re-read from the live state rather
    // than trusted.
    if (this._syncViewSetup) this._syncViewSetup();
  },
});

// ============================================================================
// TOOLS — discoverable launchers for analyses that live elsewhere
// ============================================================================
TABS.register({
  id: "tools",
  icon: "construction",
  label: "Tools",
  priority: 100,
  visible: () => true,
  build(panel, ctx) {
    const descriptors = (typeof getAlluvialDescriptors === "function")
      ? getAlluvialDescriptors(ctx.meta, ctx.fields)
      : [];
    const hasAlluvial = descriptors.length >= 2;
    const hasViolin = !!(ctx.geneIndex && ctx.geneIndex.genes && ctx.geneIndex.genes.length)
      && typeof VIOLIN !== "undefined"
      && VIOLIN.hasAnyGrouping(ctx);
    const typesTab = TABS.built && TABS.built.find(t => t.id === "types");
    const hasMarkerDotPlot = !!(typesTab && typesTab.mod.hasMarkerDotPlot
      && typesTab.mod.hasMarkerDotPlot(ctx));
    const statsTab = TABS.built && TABS.built.find(t => t.id === "stats");
    const hasColocalization = !!(statsTab && statsTab.mod.hasColocalization
      && statsTab.mod.hasColocalization(ctx));
    const hasDistanceGradient = typeof GRADIENT !== "undefined"
      && GRADIENT.isAvailable
      && GRADIENT.isAvailable(ctx);
    const hasLassoRegionComparison = typeof COMPARE !== "undefined"
      && COMPARE.isAvailable
      && COMPARE.isAvailable(ctx);
    const hasCellTypeDistribution = !!(statsTab && statsTab.mod.hasCellTypeDistribution
      && statsTab.mod.hasCellTypeDistribution(ctx));
    const pathwaysTab = TABS.built && TABS.built.find(t => t.id === "pathways");
    const hasPathwayGallery = !!(pathwaysTab
      && typeof PATHWAY_GALLERY !== "undefined"
      && PATHWAY_GALLERY.isAvailable
      && PATHWAY_GALLERY.isAvailable(ctx));
    // Exactly the same availability as the primary Sections tab: it is built
    // only for a true 3D dataset (meta.spatial.mode === "3d").
    const sectionsTab = TABS.built && TABS.built.find(t => t.id === "sections");
    const hasSectionComparison = !!sectionsTab;
    const hasGeneSectionComparison = hasSectionComparison
      && !!(ctx.geneIndex && Array.isArray(ctx.geneIndex.genes) && ctx.geneIndex.genes.length);
    // Expression Landscape: the tab is built only when the registry's own
    // landscape.visible() accepted the dataset (2D spatial mode + loaded x/y
    // + genes + a usable categorical field), so its presence IS the
    // availability check — no parallel logic. The extra guard is the same one
    // the other gene-driven launchers use: a gene list actually loaded, so
    // the launcher always has something valid to open with.
    const landscapeTab = TABS.built && TABS.built.find(t => t.id === "landscape");
    const hasExpressionLandscape = !!landscapeTab
      && !!(ctx.geneIndex && Array.isArray(ctx.geneIndex.genes) && ctx.geneIndex.genes.length);
    const nichesTab = TABS.built && TABS.built.find(t => t.id === "niches");
    const hasNicheEnrichment = !!(nichesTab && nichesTab.mod.hasEnrichment
      && nichesTab.mod.hasEnrichment(ctx));
    // Delegated to the Continuous tab's own rule — the plot decides when it is
    // usable, never the launcher.
    const contsTab = TABS.built && TABS.built.find(t => t.id === "conts");
    const hasRidgelinePlot = !!(contsTab && contsTab.mod.hasRidgeline
      && contsTab.mod.hasRidgeline(ctx));
    // Differential Analysis: delegated to diffexp.js' own rule, which names the
    // conditions backend/diffexp.py refuses on. No second availability logic
    // here.
    const hasSplitViolin = typeof DIFFEXP !== "undefined"
      && DIFFEXP.isAvailable
      && DIFFEXP.isAvailable(ctx);
    // Spatial Gene Patterns: delegated to moran.js' own rule, which names the
    // three conditions backend/moran.py actually refuses on. No second
    // availability logic here.
    const hasSpatialGenePatterns = typeof MORAN !== "undefined"
      && MORAN.isAvailable
      && MORAN.isAvailable(ctx);
    // Gating: delegated to gating.js' own rule (two gateable channels across
    // obsm matrices, genes and continuous obs) — the same one that enables
    // its header button.
    const hasGating = typeof GATING !== "undefined" && GATING.isAvailable
      && GATING.isAvailable(ctx);
    // Multi-omics Analysis: delegated to multiomics.js' own rule (two
    // modalities on one cell order), the same one that shows its tab.
    const hasMultiomicsAnalysis = typeof MULTIOMICS !== "undefined" && MULTIOMICS.isAvailable
      && MULTIOMICS.isAvailable(ctx);
    const hasMultiomicsView = hasMultiomicsAnalysis;
    // Annotation Match compares a gene's hotspot with the levels of the
    // dataset's annotations, the same set getCategoricalDescriptors() offers
    // (backend/annotation_match.py reads that set too), so it needs one with
    // at least two levels on top of what Spatial Gene Patterns needs.
    const annotations = (typeof getCategoricalDescriptors === "function")
      ? (getCategoricalDescriptors(ctx.meta, ctx.fields) || []) : [];
    const hasAnnotation = annotations.some(d => (d.levels || []).length >= 2);
    const hasAnnotationMatch = hasSpatialGenePatterns && hasAnnotation;
    // Similar Spatial Genes is drawn under a successful annotation match, so
    // it needs the same annotation.
    const hasSimilarSpatialGenes = hasAnnotationMatch;
    // Each of these follows the tab or module that owns the tool: a card
    // exists exactly when its destination does.
    const slabTab = TABS.built && TABS.built.find(t => t.id === "slab");
    const hasDepthFromSurface = !!slabTab && typeof VIEWER !== "undefined"
      && typeof VIEWER.setSlabSelectionMode === "function";
    const hasCellCommunication = !!(TABS.built && TABS.built.some(t => t.id === "lr"));
    const hasPathwayScores = !!pathwaysTab;
    const hasUnderTheLens = typeof LENS !== "undefined";
    const hasStatsSectionComparison = !!statsTab && (ctx.meta.sections || []).length > 1;
    const atlasTab = TABS.built && TABS.built.find(t => t.id === "atlas");
    const atlasTyped = !!atlasTab && (ctx.meta.cell_types || []).length > 0;
    const hasAtlasComposition = atlasTyped;
    const hasAtlasDifferentialAbundance = atlasTyped
      && (ctx.meta.section_covariates || []).some(c => c && c.is_grouping);
    // The QC page answers for every dataset (app.js computes qc.json on
    // demand), so its card follows the page's own module.
    const hasQcPage = typeof openQualityControl === "function" && !!ctx.meta.name;
    const hasQcByAnnotation = hasQcPage && typeof QCVIOLIN !== "undefined" && hasAnnotation;
    const hasDepthReplay = typeof DEPTH_REPLAY !== "undefined"
      && !!(TABS.built && TABS.built.some(t => t.id === "transcripts"));
    const hasTools = hasAlluvial || hasViolin || hasMarkerDotPlot || hasExpressionLandscape
      || hasColocalization || hasDistanceGradient || hasLassoRegionComparison
      || hasSectionComparison
      || hasGeneSectionComparison || hasNicheEnrichment
      || hasCellTypeDistribution || hasPathwayGallery || hasRidgelinePlot
      || hasSpatialGenePatterns || hasSplitViolin || hasGating || hasMultiomicsAnalysis
      || hasMultiomicsView || hasAnnotationMatch || hasSimilarSpatialGenes
      || hasDepthFromSurface || hasCellCommunication || hasPathwayScores
      || hasUnderTheLens || hasStatsSectionComparison || hasAtlasComposition
      || hasAtlasDifferentialAbundance || hasQcByAnnotation
      || hasDepthReplay;

    panel.innerHTML = `
      ${typeof TOOLS_GALLERY !== "undefined"
        ? TOOLS_GALLERY.head()
        : panelHead("Tools", "Analysis launchers")}
      <div class="tools-launcher-list">
        ${hasAlluvial ? `
          <button type="button" class="tool-launcher-card tool-launcher-alluvial"
                  aria-label="Open Alluvial Plot with recommended categorical fields">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Alluvial Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Two annotations of the same cells.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>One ribbon per combination, its width the number of cells.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasViolin ? `
          <button type="button" class="tool-launcher-card tool-launcher-violin"
                  aria-label="Open Violin Plot for the selected gene across cell groups">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Violin Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>One gene across annotation groups.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A distribution per group, with median and interquartile box.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasSplitViolin ? `
          <button type="button" class="tool-launcher-card tool-launcher-split-violin-plot"
                  aria-label="Differential Analysis of gene expression between two cell groups">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Differential Analysis</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Two groups of one annotation.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Genes ranked by differential expression, with split violins.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasExpressionLandscape ? `
          <button type="button" class="tool-launcher-card tool-launcher-landscape"
                  aria-label="Open Expression Landscape for the selected gene over spatial position">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Expression Landscape</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A gene against spatial position.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A surface whose height is expression and colour a category.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasMarkerDotPlot ? `
          <button type="button" class="tool-launcher-card tool-launcher-marker-dotplot"
                  aria-label="Open Marker Dot Plot with top genes across cell groups">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Marker Dot Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Marker genes across cell types.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Dot colour for mean expression, dot size for the fraction expressing.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasRidgelinePlot ? `
          <button type="button" class="tool-launcher-card tool-launcher-ridgeline-plot"
                  aria-label="Ridgeline Plot of continuous-feature distributions across cell groups">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Ridgeline Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>One measurement across cell groups.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Stacked density curves, so position, spread and shape line up.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasGating ? `
          <button type="button" class="tool-launcher-card tool-launcher-gating"
                  aria-label="Open Gating: gate cells on two channels">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Gating</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Two channels vs cell types.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Gated cells, live on the tissue.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasColocalization ? `
          <button type="button" class="tool-launcher-card tool-launcher-colocalization"
                  aria-label="Open Colocalization Plot for reference and neighboring cell types">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Colocalization Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Every cell type against every other.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>How often a type has another one nearby, as a matrix.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasDistanceGradient ? `
          <button type="button" class="tool-launcher-card tool-launcher-distance-gradient"
                  aria-label="Open Distance Gradient for a gene, cell type or value along a spatial path">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Distance Gradient</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A cell type, gene or value along a path you draw.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A profile of its mean, or of its share of cells, along the path.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasMultiomicsAnalysis ? `
          <button type="button" class="tool-launcher-card tool-launcher-multiomics-analysis"
                  aria-label="Multi-omics Analysis: compare two modalities measured on the same spots">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Multi-omics Analysis</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Two modalities measured on the same spots.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Genes ranked by coupling, joint states and lead–lag.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasSpatialGenePatterns ? `
          <button type="button" class="tool-launcher-card tool-launcher-spatial-gene-patterns"
                  aria-label="Spatial Gene Patterns: spatial autocorrelation of gene expression across neighboring cells">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Spatial Gene Patterns</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A gene against where its cells sit.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Genes ranked by spatial structure, and where each gene's hotspot lies.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasLassoRegionComparison ? `
          <button type="button" class="tool-launcher-card tool-launcher-lasso-comparison"
                  aria-label="Region Summary and Comparison: start with a Lasso selection">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title-stack">
                <span class="tool-launcher-title">Region Summary &amp; Comparison</span>
                <span class="tool-launcher-subtitle">Starts the Lasso</span>
              </span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A region you outline against the tissue, then against a second region.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>What the region holds, and how two regions differ in composition and expression.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasSectionComparison ? `
          <button type="button" class="tool-launcher-card tool-launcher-section-comparison"
                  aria-label="Open Section Comparison for cell populations across tissue sections">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title-stack">
                <span class="tool-launcher-title">Section Comparison</span>
                <span class="tool-launcher-subtitle">Composition</span>
              </span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Composition across tissue sections.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>One stacked bar per section, as a share or a count.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasGeneSectionComparison ? `
          <button type="button" class="tool-launcher-card tool-launcher-section-gene-comparison"
                  aria-label="Open Section Comparison for gene expression across tissue sections">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title-stack">
                <span class="tool-launcher-title">Section Comparison</span>
                <span class="tool-launcher-subtitle">Gene Expression</span>
              </span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>One gene across tissue sections.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Mean, median and the share of expressing cells per section.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasNicheEnrichment ? `
          <button type="button" class="tool-launcher-card tool-launcher-niche-enrichment"
                  aria-label="Open Niche Enrichment Plot for cell types across spatial niches">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Niche Enrichment Plot</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Cell types against spatial niches.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>How much more, or less, of a type a niche holds than chance.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasCellTypeDistribution ? `
          <button type="button" class="tool-launcher-card tool-launcher-celltype-distribution"
                  aria-label="Open Cell-Type Distributions within the sample">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Cell-Type Distribution</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>The cell types making up the sample.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>How many cells of each type there are, and what share.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasPathwayGallery ? `
          <button type="button" class="tool-launcher-card tool-launcher-pathway-gallery"
                  aria-label="Open Pathway Gallery for the currently visible cells">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Pathway Gallery</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Pathway activity across the tissue.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A separate spatial activity map for each pathway.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasAnnotationMatch ? `
          <button type="button" class="tool-launcher-card tool-launcher-annotation-match"
                  aria-label="Annotation Match: which annotation best explains a gene's spatial hotspot">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Annotation Match</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A gene's hotspot against every annotation level.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>The levels that overlap it most, each with its own test.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasSimilarSpatialGenes ? `
          <button type="button" class="tool-launcher-card tool-launcher-similar-spatial-genes"
                  aria-label="Similar Spatial Genes: genes whose hotspots sit in the same places">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Similar Spatial Genes</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>One gene's hotspot against those of other spatial genes.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>The genes whose hotspots overlap it, and where the two agree.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasDepthFromSurface ? `
          <button type="button" class="tool-launcher-card tool-launcher-depth-from-surface"
                  aria-label="Depth from Surface: each cell's distance in from the tissue surface">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Depth from Surface</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Every cell against the surface of the 3D tissue.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Each cell's depth below the surface, as a filter on the volume.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasCellCommunication ? `
          <button type="button" class="tool-launcher-card tool-launcher-cell-communication"
                  aria-label="Cell Communication: ligand-receptor pairs between neighbouring cells">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Cell Communication</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Ligand and receptor expression in neighbouring cells.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Ranked ligand–receptor pairs, their co-variation and their proximity.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasPathwayScores ? `
          <button type="button" class="tool-launcher-card tool-launcher-pathway-scores"
                  aria-label="Pathway Scores: score a gene set on every cell">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Pathway Scores</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A pathway's genes against matched control genes, cell by cell.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A score map for Hallmark, Reactome, GO or your own gene sets.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasUnderTheLens ? `
          <button type="button" class="tool-launcher-card tool-launcher-under-the-lens"
                  aria-label="Under the Lens: a live readout of the cells in view">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Under the Lens</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>The cells in view against the whole tissue.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A live composition and value readout that follows the camera.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasStatsSectionComparison ? `
          <button type="button" class="tool-launcher-card tool-launcher-stats-section-comparison"
                  aria-label="Section Comparison: composition or a measurement across the sections of this dataset">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title-stack">
                <span class="tool-launcher-title">Section Comparison</span>
                <span class="tool-launcher-subtitle">Per Section</span>
              </span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Two or more sections of the dataset.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>The share of each category, or a measurement's mean, per section.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasAtlasComposition ? `
          <button type="button" class="tool-launcher-card tool-launcher-atlas-composition"
                  aria-label="Atlas Composition: cell-type shares per section or per condition">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Atlas Composition</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Cell-type shares across the sections of a cohort.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>One stacked bar per section, or per condition, counted over every cell.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasAtlasDifferentialAbundance ? `
          <button type="button" class="tool-launcher-card tool-launcher-atlas-differential-abundance"
                  aria-label="Differential Abundance: cell types whose share changes between conditions">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Differential Abundance</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>Cell-type shares between two conditions, with sections as replicates.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>A volcano plot and a table of the types that change.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasMultiomicsView ? `
          <button type="button" class="tool-launcher-card tool-launcher-multiomics-view"
                  aria-label="Multi-omics View: one feature across the modalities of the same spots">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Multi-omics View</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>One feature across the modalities of the same spots.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>The modalities side by side, blended or split, with how they correlate.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasQcByAnnotation ? `
          <button type="button" class="tool-launcher-card tool-launcher-qc-by-annotation"
                  aria-label="QC by Annotation: a per-cell quality metric across annotation groups">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">QC by Annotation</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>A per-cell quality metric across annotation groups.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>One violin per group, with its median and interquartile range.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
        ${hasDepthReplay ? `
          <button type="button" class="tool-launcher-card tool-launcher-depth-replay"
                  aria-label="Depth Replay: replay sequencing depth from 1 to 100 percent">
            <span class="tool-launcher-title-row">
              <span class="tool-launcher-title">Depth Replay</span>
              <span class="tool-launcher-open">Open <span aria-hidden="true">→</span></span>
            </span>
            <span class="tool-launcher-content">
              <span class="tool-launcher-preview" aria-hidden="true"></span>
              <span class="tool-launcher-meta">
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Compares</span>
                  <span>The data at lower sequencing depths against full depth.</span>
                </span>
                <span class="tool-launcher-fact">
                  <span class="tool-launcher-kicker">Shows</span>
                  <span>Molecules thinned on the tissue, with saturation curves per gene.</span>
                </span>
              </span>
            </span>
          </button>` : ""}
      </div>
      ${hasTools ? "" : `<p class="muted tools-empty">No analysis tools are available for this dataset.</p>`}
      <!-- THE DETAIL PANE'S SHELL, emitted here and filled by
           TOOLS_GALLERY.detail. It is in the markup rather than created on
           first selection for one reason, and it is the prev/next arrows:
           they used to sit in the sticky header, they step the SELECTION, and
           the thing they step now lives in this pane. mount() wires them with
           panel.querySelectorAll(".tools-workspace-nav-btn") once, at build
           time, so the node they are attached to has to exist by then and has
           to survive every render. detail.render() MOVES this node into the
           pane's head and detail.detach() moves it back out and empties
           everything else, so the listener is attached exactly once to a node
           that is never rebuilt.
           The arrows stay outside every card for the reason they always did:
           a launcher card IS a <button>, and a <button> may not contain
           another one — so there is no propagation path from an arrow to a
           card handler at all. -->
      <section class="tools-detail" id="tools-detail"
               aria-labelledby="tools-detail-title" tabindex="-1" hidden>
        <div class="tools-workspace-nav" role="group" aria-label="Step through tool details" hidden>
          <button type="button" class="btn-mini tools-workspace-nav-btn" data-tools-step="-1"
                  aria-label="Previous tool">
            <span class="material-symbols-outlined" aria-hidden="true">chevron_left</span>
          </button>
          <button type="button" class="btn-mini tools-workspace-nav-btn" data-tools-step="1"
                  aria-label="Next tool">
            <span class="material-symbols-outlined" aria-hidden="true">chevron_right</span>
          </button>
        </div>
      </section>`;

    // Organize the launchers by task while preserving each card as the exact
    // same DOM node (and therefore the same listener/preview target below).
    // Empty groups are never appended, so dataset-specific availability can
    // neither leave an orphan heading nor create blank vertical space.
    const launcherList = panel.querySelector(".tools-launcher-list");
    if (launcherList) {
      // ONE AXIS: THE QUESTION A USER IS ASKING. Each group stands for one
      // question, and a card sits in the group whose question it answers,
      // whatever its output looks like. Community tools are not placed here:
      // PLUGINS appends their own group after these.
      //
      // A card exists only when its tool can run on this dataset, and a group
      // with no card is left out, so the groups shown describe the data: a 2D
      // section has no Depth from Surface, a single section no Sections &
      // Cohorts beyond what it can compare.
      //
      // One selector string per line with its trailing comma, which is what
      // the card tests match on.
      const groupSpecs = [
        {
          id: "composition", label: "Composition",
          selectors: [
            ".tool-launcher-celltype-distribution",
            ".tool-launcher-alluvial",
            ".tool-launcher-niche-enrichment",
          ],
        },
        {
          id: "expression", label: "Markers & Expression",
          selectors: [
            ".tool-launcher-marker-dotplot",
            ".tool-launcher-violin",
            ".tool-launcher-ridgeline-plot",
            ".tool-launcher-split-violin-plot",
          ],
        },
        {
          id: "patterns", label: "Spatial Patterns",
          selectors: [
            ".tool-launcher-spatial-gene-patterns",
            ".tool-launcher-annotation-match",
            ".tool-launcher-similar-spatial-genes",
            ".tool-launcher-landscape",
            ".tool-launcher-distance-gradient",
            ".tool-launcher-depth-from-surface",
          ],
        },
        {
          id: "neighbourhoods", label: "Neighbourhoods & Communication",
          selectors: [
            ".tool-launcher-colocalization",
            ".tool-launcher-cell-communication",
          ],
        },
        {
          id: "pathways", label: "Pathways",
          selectors: [
            ".tool-launcher-pathway-scores",
            ".tool-launcher-pathway-gallery",
          ],
        },
        {
          id: "regions", label: "Regions & Populations",
          selectors: [
            ".tool-launcher-lasso-comparison",
            ".tool-launcher-under-the-lens",
            ".tool-launcher-gating",
          ],
        },
        {
          id: "sections", label: "Sections & Cohorts",
          selectors: [
            ".tool-launcher-section-comparison",
            ".tool-launcher-section-gene-comparison",
            ".tool-launcher-stats-section-comparison",
            ".tool-launcher-atlas-composition",
            ".tool-launcher-atlas-differential-abundance",
          ],
        },
        {
          id: "modalities", label: "Modalities",
          selectors: [
            ".tool-launcher-multiomics-analysis",
            ".tool-launcher-multiomics-view",
          ],
        },
        {
          id: "quality", label: "Data Quality",
          selectors: [
            ".tool-launcher-qc-by-annotation",
            ".tool-launcher-depth-replay",
          ],
        },
      ];
      const grouped = document.createDocumentFragment();
      for (const spec of groupSpecs) {
        const cards = spec.selectors.map(s => launcherList.querySelector(s)).filter(Boolean);
        if (!cards.length) continue;
        const section = document.createElement("section");
        section.className = "tools-launcher-group";
        section.setAttribute("aria-labelledby", `tools-group-${spec.id}`);
        const heading = document.createElement("h3");
        heading.className = "tools-launcher-group-title";
        heading.id = `tools-group-${spec.id}`;
        heading.textContent = spec.label;
        // THE COUNT IS STATIC, AND THAT IS NOT AN OVERSIGHT. Writing it from
        // applyFilter() would make it a live "3 of 5" — and the late-cards
        // MutationObserver watches {childList, subtree} over this panel and
        // re-runs applyFilter from its callback, so a textContent write here is
        // a childList mutation that re-enters the filter that wrote it. (Not
        // even an identical string is safe: textContent replaces all children
        // and emits a childList record regardless of the value.) The header's
        // existing role="status" "N of M tools" is the only live readout.
        // The two CAN disagree — a static "5" over one visible card is exactly
        // the state a live query produces — so the disagreement is resolved
        // where it costs nothing: toolsgallery.css hides this pill for as long
        // as the header's count line is non-empty, i.e. for as long as a query
        // is running. Presentation, no second writer, no re-entry.
        // aria-hidden because the heading already names the group and a screen
        // reader counting the list itself is better than a number read twice.
        const count = document.createElement("span");
        count.className = "tools-group-count";
        count.setAttribute("aria-hidden", "true");
        count.textContent = String(cards.length);
        // aria-labelledby on the <section> still points at the <h3> ALONE, so
        // the group's accessible name is the label and not the label plus a
        // count. The head is a presentation wrapper; it takes no role.
        const head = document.createElement("div");
        head.className = "tools-launcher-group-head";
        head.append(heading, count);
        const cardsHost = document.createElement("div");
        cardsHost.className = "tools-launcher-group-list";
        // A MOVE, NEVER A CLONE: slotFor() appendChild()s the identical
        // node it was handed, so the listener attached below by class lookup is
        // the listener on the card the user clicks. The guard is for the test
        // harnesses that load this file without toolsGallery.js; the cards then
        // land bare, without the slot.
        cards.forEach(card => cardsHost.appendChild(
          (typeof TOOLS_GALLERY !== "undefined" && TOOLS_GALLERY.slotFor)
            ? TOOLS_GALLERY.slotFor(card) : card));
        section.append(head, cardsHost);
        grouped.appendChild(section);
      }
      launcherList.replaceChildren(grouped);
    }

    // Schematic, decorative previews for each launcher's empty preview box.
    // Colours come from each real tool's own palette (see toolpreviews.js);
    // nothing here is data-driven and no listener is attached.
    if (typeof TOOL_PREVIEWS !== "undefined") TOOL_PREVIEWS.mount(panel);

    const alluvialCard = panel.querySelector(".tool-launcher-alluvial");
    if (alluvialCard) alluvialCard.addEventListener("click", () => {
      const statsTab = TABS.built && TABS.built.find(t => t.id === "stats");
      if (!statsTab) return;
      // Activating Stats synchronously builds/mounts the canonical Alluvial
      // panel when it has not been visited yet. The launcher then reparents
      // that exact instance into the viewer as a floating window.
      TABS.activate("stats", VIEWER._ctx());
      if (typeof ALLUVIAL !== "undefined") {
        // The two FIELDS the card's details pane was showing when the launch
        // came from it, or null for a plain click on the card. ALLUVIAL
        // ignores a key this dataset does not have.
        ALLUVIAL.openFromTools((typeof TOOLS_GALLERY !== "undefined")
          ? TOOLS_GALLERY.alluvialPreview.launchOptions() : null);
      }
    });

    const violinCard = panel.querySelector(".tool-launcher-violin");
    if (violinCard) violinCard.addEventListener("click", () => {
      const genesTab = TABS.built && TABS.built.find(t => t.id === "genes");
      if (!genesTab) return;
      // Genes owns the canonical selected-gene state. Activating it first
      // guarantees its search/list DOM exists; the existing popup is then
      // opened with that gene or a clear choose-a-gene empty state.
      TABS.activate("genes", VIEWER._ctx());
      if (typeof VIOLIN !== "undefined") {
        // The grouping the card's details pane was showing when the launch
        // came from it, or null for a plain click on the card. The gene
        // argument is unchanged — the Genes tab still owns which gene, or none.
        const opts = (typeof TOOLS_GALLERY !== "undefined")
          ? TOOLS_GALLERY.violinPreview.launchOptions() : null;
        VIOLIN.openFromTools(VIEWER._ctx(), genesTab.mod._current || null, opts);
      }
    });

    // The card is a <button>, so mouse, touch, Enter and Space all fire click;
    // no extra key handling is needed and focus styling is the shared one.
    const landscapeCard = panel.querySelector(".tool-launcher-landscape");
    if (landscapeCard) landscapeCard.addEventListener("click", () => {
      const lt = TABS.built && TABS.built.find(t => t.id === "landscape");
      // Resolved against the CURRENTLY active dataset on every click.
      const lsOpts = (typeof TOOLS_GALLERY !== "undefined" && TOOLS_GALLERY.landscapePreview)
        ? TOOLS_GALLERY.landscapePreview.launchOptions() : null;
      if (lt && lt.mod && typeof lt.mod.openFromTools === "function") lt.mod.openFromTools(VIEWER._ctx(), lsOpts);
    });

    const markerCard = panel.querySelector(".tool-launcher-marker-dotplot");
    if (markerCard) markerCard.addEventListener("click", () => {
      // Types is the canonical mount path: activating it runs the tab's own
      // build(), which is what creates the ONE dot-plot panel instance. Once
      // the panel already floats it is visible on its own, so the sidebar is
      // left on whatever tab the user was using and the module merely reveals,
      // raises and focuses it.
      const target = TABS.built && TABS.built.find(t => t.id === "types");
      if (!target || typeof MARKER_DOTPLOT === "undefined") return;
      if (!MARKER_DOTPLOT.isFloating()) TABS.activate("types", VIEWER._ctx());
      MARKER_DOTPLOT.openFromTools(VIEWER._ctx());
    });

    const colocalizationCard = panel.querySelector(".tool-launcher-colocalization");
    if (colocalizationCard) colocalizationCard.addEventListener("click", () => {
      // Stats is the canonical mount path: activating it runs the tab's own
      // build(), which is what creates the ONE Colocalization panel instance
      // the first time. Once the panel already floats it is visible on its
      // own, so the sidebar is left on whatever tab the user was using and the
      // module merely raises and focuses it.
      const target = TABS.built && TABS.built.find(t => t.id === "stats");
      if (!target || typeof COLOCALIZATION === "undefined") return;
      if (!COLOCALIZATION.isFloating()) TABS.activate("stats", VIEWER._ctx());
      COLOCALIZATION.openFromTools(VIEWER._ctx());
    });

    // Ridgeline Plot. Same contract as the Marker Dot Plot: the Continuous
    // tab is the canonical mount path, so activating it runs the tab's build()
    // — that is what creates the ONE panel instance and registers the
    // continuous painter under the tab's own id. Once the panel already floats
    // it is visible on its own, so the sidebar is left on whatever tab the user
    // was on and the module merely reveals, raises and focuses it.
    const ridgelinePlotCard = panel.querySelector(".tool-launcher-ridgeline-plot");
    if (ridgelinePlotCard) ridgelinePlotCard.addEventListener("click", () => {
      const target = TABS.built && TABS.built.find(t => t.id === "conts");
      if (!target || typeof RIDGELINE === "undefined") return;
      if (!RIDGELINE.isFloating()) TABS.activate("conts", VIEWER._ctx());
      // The two FIELDS the card's details pane was showing when the launch
      // came from it, or null for a plain click on the card. RIDGELINE ignores
      // anything that does not belong to this dataset.
      RIDGELINE.openFromTools((typeof TOOLS_GALLERY !== "undefined")
        ? TOOLS_GALLERY.ridgelinePreview.launchOptions() : null);
    });

    const distanceGradientCard = panel.querySelector(".tool-launcher-distance-gradient");
    if (distanceGradientCard) distanceGradientCard.addEventListener("click", () => {
      if (typeof GRADIENT !== "undefined") GRADIENT.openFromTools(VIEWER._ctx());
    });

    const lassoComparisonCard = panel.querySelector(".tool-launcher-lasso-comparison");
    if (lassoComparisonCard) lassoComparisonCard.addEventListener("click", (event) => {
      // app.js closes the shape menu on any document-level click outside
      // #btn-polygon/#lasso-shape-menu. This launcher intentionally opens
      // that menu, so keep its originating click from immediately closing it
      // again during the same bubbling event.
      event.stopPropagation();
      if (typeof COMPARE !== "undefined") COMPARE.openFromTools(VIEWER._ctx());
    });

    const sectionComparisonCard = panel.querySelector(".tool-launcher-section-comparison");
    if (sectionComparisonCard) sectionComparisonCard.addEventListener("click", () => {
      const target = TABS.built && TABS.built.find(t => t.id === "sections");
      if (!target || !target.mod.openComparisonFromTools) return;
      TABS.activate("sections", VIEWER._ctx());
      target.mod.openComparisonFromTools();
    });

    const sectionGeneComparisonCard = panel.querySelector(".tool-launcher-section-gene-comparison");
    if (sectionGeneComparisonCard) sectionGeneComparisonCard.addEventListener("click", async () => {
      const target = TABS.built && TABS.built.find(t => t.id === "sections");
      const genesTab = TABS.built && TABS.built.find(t => t.id === "genes");
      const genes = ctx.geneIndex && ctx.geneIndex.genes;
      if (!target || !genesTab || !target.mod.openGeneComparisonFromTools || !genes || !genes.length) return;
      const remembered = genesTab.mod._current || SECTIONS.geneState.gene;
      const gene = remembered && genes.includes(remembered) ? remembered : genes[0];
      // Mount the canonical Genes DOM before using its existing picker;
      // `_pickGene` owns the selected-gene state and assumes that panel is
      // present. Return to Sections immediately after the async fetch.
      TABS.activate("genes", VIEWER._ctx());
      await genesTab.mod._pickGene(gene, VIEWER._ctx());
      TABS.activate("sections", VIEWER._ctx());
      target.mod.openGeneComparisonFromTools(gene);
    });

    const nicheEnrichmentCard = panel.querySelector(".tool-launcher-niche-enrichment");
    if (nicheEnrichmentCard) nicheEnrichmentCard.addEventListener("click", () => {
      // Niches is the canonical mount path: activating it runs the tab's own
      // build(), which is what creates the ONE enrichment panel instance. Once
      // the panel already floats it is visible on its own, so the sidebar is
      // left on whatever tab the user was using and the module merely reveals,
      // raises and focuses it.
      const target = TABS.built && TABS.built.find(t => t.id === "niches");
      if (!target || !target.mod.openEnrichmentFromTools) return;
      const floating = typeof NICHE_ENRICHMENT !== "undefined" && NICHE_ENRICHMENT.isFloating();
      if (!floating) TABS.activate("niches", VIEWER._ctx());
      target.mod.openEnrichmentFromTools(VIEWER._ctx());
    });

    // Cell-Type Distribution's Tools contract is DELIBERATELY unlike the
    // Colocalization / Marker Dot Plot / Niche Enrichment cards above: it must
    // never open a floating panel. Activating Stats mounts the panel where it
    // belongs, and openInStats() docks a floating panel back into Stats, then
    // scrolls to it and focuses it — undocking stays a manual act through the
    // panel's own controls.
    const cellTypeDistributionCard = panel.querySelector(".tool-launcher-celltype-distribution");
    if (cellTypeDistributionCard) cellTypeDistributionCard.addEventListener("click", () => {
      if (typeof CELL_TYPE_DISTRIBUTION === "undefined") return;
      if (!TABS.built || !TABS.built.some(t => t.id === "stats")) return;
      TABS.activate("stats", VIEWER._ctx());
      CELL_TYPE_DISTRIBUTION.openInStats(VIEWER._ctx());
    });

    // Differential Analysis. This tab does three things and no more: get the
    // dataset context, make sure Genes -> Analysis exists — TABS.activate()
    // builds and mounts it synchronously when it has never been visited — and
    // hand over. The selection defaults, the docking and both requests all
    // belong to diffexp.js.
    const splitViolinCard = panel.querySelector(".tool-launcher-split-violin-plot");
    if (splitViolinCard) splitViolinCard.addEventListener("click", () => {
      if (typeof DIFFEXP === "undefined") return;
      const genesTab = TABS.built && TABS.built.find(t => t.id === "genes");
      if (!genesTab) return;
      const ctx = VIEWER._ctx();
      TABS.activate("genes", ctx);
      // The category the card's details pane was showing when the launch came
      // from it, or null for a plain click on the card. Either way DIFFEXP
      // decides what to do with it — see openFromTools.
      const opts = (typeof TOOLS_GALLERY !== "undefined")
        ? TOOLS_GALLERY.splitPreview.launchOptions() : null;
      genesTab.mod.openSplitViolinFromTools(ctx, opts);
    });

    // Multi-omics Analysis opens the Multi-omics tab on its Analysis sub-tab.
    // TABS.activate() builds and mounts the tab synchronously when it has not
    // been visited yet, so the sub-tab exists by the time it is asked for.
    const multiomicsCard = panel.querySelector(".tool-launcher-multiomics-analysis");
    if (multiomicsCard) multiomicsCard.addEventListener("click", () => {
      if (typeof MULTIOMICS === "undefined") return;
      if (!TABS.built || !TABS.built.some(t => t.id === "multiomics")) return;
      TABS.activate("multiomics", VIEWER._ctx());
      MULTIOMICS.openAnalysisFromTools();
    });

    // Spatial Gene Patterns stays an ordinary section in Genes -> Analysis ->
    // Spatial Analysis:
    // no floating panel, no dock controller, no placeholder, no right lane.
    // The card takes the user there AND starts the analysis, so Calculate does
    // not have to be pressed as a second step. TABS.activate() builds and
    // mounts the Genes tab synchronously when it has not been visited yet, so
    // the entry point below always has a section to work with.
    const spatialGenePatternsCard = panel.querySelector(".tool-launcher-spatial-gene-patterns");
    if (spatialGenePatternsCard) spatialGenePatternsCard.addEventListener("click", () => {
      const genesTab = TABS.built && TABS.built.find(t => t.id === "genes");
      if (!genesTab) return;
      TABS.activate("genes", VIEWER._ctx());
      genesTab.mod.openSpatialGenePatternsFromTools(VIEWER._ctx());
    });

    const pathwayGalleryCard = panel.querySelector(".tool-launcher-pathway-gallery");
    if (pathwayGalleryCard) pathwayGalleryCard.addEventListener("click", () => {
      if (typeof PATHWAY_GALLERY !== "undefined") {
        // The population the card's details pane was showing when the launch
        // came from it, or null for a plain click on the card — in which case
        // the gallery keeps its own "Current visible cells" default.
        PATHWAY_GALLERY.openFromTools(VIEWER._ctx(),
          (typeof TOOLS_GALLERY !== "undefined")
            ? TOOLS_GALLERY.pathwayPreview.launchOptions() : null);
      }
    });

    // Gating opens its own floating panel, exactly like its header button:
    // no tab owns it, so no tab is activated first — the gallery's own
    // leave-on-launch returns the rail to the tab the user came from.
    const gatingCard = panel.querySelector(".tool-launcher-gating");
    if (gatingCard) gatingCard.addEventListener("click", () => {
      if (typeof GATING !== "undefined") GATING.openFromTools(VIEWER._ctx());
    });

    // Cards whose tool is a block inside a tab: the tab is activated, then the
    // block is scrolled to the top of the tab's own scroll container and takes
    // focus, so the user lands on the tool rather than on the tab's first line.
    const revealIn = (tabId, selector) => {
      const target = document.querySelector(`#tab-panel-${tabId} ${selector}`);
      if (!target) return false;
      const host = target.closest(".tab-panel");
      if (host) {
        const top = host.scrollTop + target.getBoundingClientRect().top
          - host.getBoundingClientRect().top - 8;
        host.scrollTo({ top: Math.max(0, top), behavior: "auto" });
      } else {
        target.scrollIntoView({ block: "start", behavior: "auto" });
      }
      if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
      try { target.focus({ preventScroll: true }); } catch (e) { /* not focusable */ }
      return true;
    };

    // Annotation Match and Similar Spatial Genes are parts of Genes > Analysis
    // > Spatial Analysis. The Genes tab's own entry point opens that view, as
    // for the Spatial Gene Patterns card, and brings the part into view.
    const openSpatialPart = (part) => {
      const genesTab = TABS.built && TABS.built.find(t => t.id === "genes");
      if (!genesTab) return;
      TABS.activate("genes", VIEWER._ctx());
      genesTab.mod.openSpatialPartFromTools(VIEWER._ctx(), part);
    };
    const annotationMatchCard = panel.querySelector(".tool-launcher-annotation-match");
    if (annotationMatchCard) annotationMatchCard.addEventListener("click", () => openSpatialPart("match"));
    const similarGenesCard = panel.querySelector(".tool-launcher-similar-spatial-genes");
    if (similarGenesCard) similarGenesCard.addEventListener("click", () => openSpatialPart("similar"));

    // Depth from Surface is the Slab tab's second selection shape.
    const depthFromSurfaceCard = panel.querySelector(".tool-launcher-depth-from-surface");
    if (depthFromSurfaceCard) depthFromSurfaceCard.addEventListener("click", () => {
      if (!TABS.built || !TABS.built.some(t => t.id === "slab")) return;
      TABS.activate("slab", VIEWER._ctx());
      VIEWER.setSlabSelectionMode("surface");
    });

    // Cell Communication and Pathway Scores are whole tabs.
    const cellCommunicationCard = panel.querySelector(".tool-launcher-cell-communication");
    if (cellCommunicationCard) cellCommunicationCard.addEventListener("click", () => {
      if (TABS.built && TABS.built.some(t => t.id === "lr")) TABS.activate("lr", VIEWER._ctx());
    });
    const pathwayScoresCard = panel.querySelector(".tool-launcher-pathway-scores");
    if (pathwayScoresCard) pathwayScoresCard.addEventListener("click", () => {
      if (TABS.built && TABS.built.some(t => t.id === "pathways")) TABS.activate("pathways", VIEWER._ctx());
    });

    // The Lens is a floating panel of its own, like its header button; the
    // gallery's leave-on-launch returns the rail to the tab the user came from.
    const underTheLensCard = panel.querySelector(".tool-launcher-under-the-lens");
    if (underTheLensCard) underTheLensCard.addEventListener("click", () => {
      if (typeof LENS !== "undefined") LENS.setActive(true);
    });

    const statsSectionComparisonCard = panel.querySelector(".tool-launcher-stats-section-comparison");
    if (statsSectionComparisonCard) statsSectionComparisonCard.addEventListener("click", () => {
      if (!TABS.built || !TABS.built.some(t => t.id === "stats")) return;
      TABS.activate("stats", VIEWER._ctx());
      revealIn("stats", ".section-comparison");
    });

    const atlasCompositionCard = panel.querySelector(".tool-launcher-atlas-composition");
    if (atlasCompositionCard) atlasCompositionCard.addEventListener("click", () => {
      if (!TABS.built || !TABS.built.some(t => t.id === "atlas")) return;
      TABS.activate("atlas", VIEWER._ctx());
      revealIn("atlas", "#atlas-comp-head");
    });
    const atlasDaCard = panel.querySelector(".tool-launcher-atlas-differential-abundance");
    if (atlasDaCard) atlasDaCard.addEventListener("click", () => {
      if (!TABS.built || !TABS.built.some(t => t.id === "atlas")) return;
      TABS.activate("atlas", VIEWER._ctx());
      revealIn("atlas", "#atlas-da-head");
    });

    const multiomicsViewCard = panel.querySelector(".tool-launcher-multiomics-view");
    if (multiomicsViewCard) multiomicsViewCard.addEventListener("click", () => {
      if (typeof MULTIOMICS === "undefined") return;
      if (!TABS.built || !TABS.built.some(t => t.id === "multiomics")) return;
      TABS.activate("multiomics", VIEWER._ctx());
      MULTIOMICS.openViewFromTools();
    });

    // The QC page is a page of its own (app.js openQualityControl): the card
    // opens it for this dataset, without the close button to Home (EXPLORE
    // TISSUE leads back), and scrolls to the tool's section as soon as
    // that section's module has put it on the page. While the page above it
    // settles the section is kept in view, until the user scrolls, clicks or
    // types, or a few seconds pass.
    const openQcSection = async (selector) => {
      const name = VIEWER._ctx().meta.name;
      if (!name || typeof openQualityControl !== "function") return;
      const shown = await openQualityControl(name, { fromTools: true });
      if (shown === false) return;
      const view = document.getElementById("view-qc");
      if (!view) return;
      let halted = false;
      const halt = () => { halted = true; };
      const events = ["wheel", "pointerdown", "keydown", "touchstart"];
      events.forEach(t => view.addEventListener(t, halt, { capture: true, passive: true }));
      const until = Date.now() + 4000;
      let lastTop = null;
      const follow = () => {
        if (halted || Date.now() > until || (typeof QC !== "undefined" && QC.name !== name)) {
          events.forEach(t => view.removeEventListener(t, halt, { capture: true }));
          return;
        }
        const target = view.querySelector(selector);
        if (target) {
          const top = Math.round(target.getBoundingClientRect().top);
          if (lastTop === null || Math.abs(top - lastTop) > 2) {
            target.scrollIntoView({ block: "start", behavior: "auto" });
            lastTop = Math.round(target.getBoundingClientRect().top);
          }
        }
        requestAnimationFrame(follow);
      };
      requestAnimationFrame(follow);
    };
    const qcByAnnotationCard = panel.querySelector(".tool-launcher-qc-by-annotation");
    if (qcByAnnotationCard) qcByAnnotationCard.addEventListener("click", () => openQcSection(".qcv-section"));

    // Depth Replay plays over the Transcripts tab's molecules, so that tab is
    // activated first; the player is a floating panel of its own.
    const depthReplayCard = panel.querySelector(".tool-launcher-depth-replay");
    if (depthReplayCard) depthReplayCard.addEventListener("click", () => {
      if (typeof DEPTH_REPLAY === "undefined") return;
      if (!TABS.built || !TABS.built.some(t => t.id === "transcripts")) return;
      TABS.activate("transcripts", VIEWER._ctx());
      if (!DEPTH_REPLAY.isOpen()) DEPTH_REPLAY.open();
    });

    // Community Tools — its own group, appended AFTER the built-in groups
    // above have been laid out, so installed tools always sit below the
    // built-ins rather than being interleaved with them. Everything under that
    // heading (the installed cards, the Tool Store part under them, the
    // availability rule, the per-tool form, the run and the result) belongs to
    // PLUGINS; this tab owns only the invitation to build it. No availability
    // check here either: the server answers `available` and `reason` per tool
    // per dataset, and there is no second copy of that rule in JavaScript.
    if (typeof PLUGINS !== "undefined") PLUGINS.mountToolsGroup(panel, ctx);

    // LAST, deliberately: the workspace chrome wires the Back control, the
    // search field and the leave-on-launch handler over the cards that are
    // already on the page — including the Community Tools group appended on
    // the line above. It adds no card, no tool action and no listener to any
    // card; every launcher above still owns its own click.
    if (typeof TOOLS_GALLERY !== "undefined") TOOLS_GALLERY.mount(panel);
  },
  // A community tool's per-cell map is registered under THIS tab's id (see
  // plugins.js PAINT_KEY), so returning to Tools re-applies it — the same
  // contract the Continuous and Cell Communication tabs keep. It never seizes the
  // colouring from whichever tab owns it.
  onActivate() {
    if (typeof PLUGINS !== "undefined") PLUGINS.applyPaintIfOwned();
    // The Community Tools group's store part is live: a listing older than
    // the server's own cache is read again on the way in.
    if (typeof PLUGINS !== "undefined") PLUGINS.syncStore();
    // Runs after build(), so the workspace container exists. Tools is only
    // ever activated by a human (nothing in the app calls TABS.activate with
    // this id), which is what makes moving focus here correct rather than
    // intrusive.
    if (typeof TOOLS_GALLERY !== "undefined") TOOLS_GALLERY.focusWorkspace();
  },
  // And the same id is what lets TABS.hoverInfo route the readout here while a
  // tool's map is on the canvas.
  hover(i) {
    return (typeof PLUGINS !== "undefined") ? PLUGINS.hoverText(i) : "";
  },
});

// ---------------------------------------------------------------------------
// Atlas — cohort-level analysis for sharded multi-section datasets.
//
// Everything here reads `meta.section_stats`, the per-section summaries
// backend/atlas.py computes at import time over EVERY cell in the section.
// That matters: composition and differential abundance therefore reflect the
// full cohort even when the canvas is showing a level-of-detail subsample, so
// changing Detail never changes a statistic.
// ---------------------------------------------------------------------------

// Lanczos coefficients (g = 7, n = 9) for _lnGamma.
const _LANCZOS = [0.99999999999980993, 676.5203681218851, -1259.1392167224028,
  771.32342877765313, -176.61502916214059, 12.507343278686905,
  -0.13857109526572012, 9.9843695780195716e-6, 1.5056327351493116e-7];

/** ln Γ(x) for x > 0 (Lanczos, about 15 significant digits). */
function _lnGamma(x) {
  if (x < 0.5) return Math.log(Math.PI / Math.abs(Math.sin(Math.PI * x))) - _lnGamma(1 - x);
  x -= 1;
  let s = _LANCZOS[0];
  for (let i = 1; i < 9; i++) s += _LANCZOS[i] / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(s);
}

/**
 * ln I_x(a, b), the regularized incomplete beta, from its continued fraction
 * (modified Lentz). Only where that converges fast, x < (a + 1) / (a + b + 2);
 * y = 1 − x is passed in, computed without cancellation by the caller. In log
 * space so a p-value far below 1e-308 keeps a finite −log10 p.
 */
function _lnBetaRegCF(x, y, a, b) {
  const TINY = 1e-300;
  const qab = a + b, qap = a + 1, qam = a - 1;
  let c = 1, d = 1 - qab * x / qap;
  if (Math.abs(d) < TINY) d = TINY;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 500; m++) {
    const m2 = 2 * m;
    let aa = m * (b - m) * x / ((qam + m2) * (a + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d; h *= d * c;
    aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
    d = 1 + aa * d; if (Math.abs(d) < TINY) d = TINY;
    c = 1 + aa / c; if (Math.abs(c) < TINY) c = TINY;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 1e-15) break;
  }
  const lnBeta = _lnGamma(a) + _lnGamma(b) - _lnGamma(a + b);
  return a * Math.log(x) + b * Math.log(y) - lnBeta - Math.log(a) + Math.log(h);
}

/**
 * Two-sided Student t tail, P(|T| ≥ |t|) on df degrees of freedom (df may be
 * fractional, as Welch's is), as { p, nlp } with nlp = −log10 p:
 *   p = I_{df/(df+t²)}(df/2, 1/2).
 * nlp stays finite where p underflows to 0, so the volcano never has to
 * rebuild a height from an underflowed p; an infinite t is p 0, nlp Infinity.
 */
function _tTwoSided(t, df) {
  if (Number.isNaN(t) || !(df > 0)) return { p: NaN, nlp: NaN };
  const t2 = t * t;
  if (t2 === 0) return { p: 1, nlp: 0 };
  if (!Number.isFinite(t2)) return { p: 0, nlp: Infinity };
  const x = df / (df + t2), y = t2 / (df + t2), a = df / 2, b = 0.5;
  if (x < (a + 1) / (a + b + 2)) {
    const lnP = _lnBetaRegCF(x, y, a, b);
    return { p: Math.exp(lnP), nlp: -lnP / Math.LN10 };
  }
  // Near the centre: p = 1 − I_y(1/2, df/2), which is far from 0 here.
  const p = Math.min(1, Math.max(0, 1 - Math.exp(_lnBetaRegCF(y, x, b, a))));
  return { p, nlp: p > 0 ? -Math.log10(p) : Infinity };
}

/**
 * Welch's two-sample t-test (unequal variances), two-sided, as
 * { t, df, p, nlp }. Fewer than 2 values in either group is NaN. With no
 * spread in either group, equal means are p 1 and any difference is p 0.
 */
function _welchT(a, b) {
  const na = a.length, nb = b.length;
  if (na < 2 || nb < 2) return { t: NaN, df: NaN, p: NaN, nlp: NaN };
  const mean = (v) => v.reduce((s, x) => s + x, 0) / v.length;
  const ma = mean(a), mb = mean(b);
  const sa = a.reduce((s, x) => s + (x - ma) * (x - ma), 0) / (na - 1) / na;
  const sb = b.reduce((s, x) => s + (x - mb) * (x - mb), 0) / (nb - 1) / nb;
  const se2 = sa + sb, diff = ma - mb;
  if (!(se2 > 0)) {
    return diff === 0 ? { t: 0, df: NaN, p: 1, nlp: 0 }
      : { t: diff > 0 ? Infinity : -Infinity, df: NaN, p: 0, nlp: Infinity };
  }
  const t = diff / Math.sqrt(se2);
  const df = se2 * se2 / (sa * sa / (na - 1) + sb * sb / (nb - 1));
  return { t, df, ..._tTwoSided(t, df) };
}

/**
 * p-value for a narrow mono column: 3 decimals, exponent only when needed.
 * 0 is a p that underflowed a double, so it reads as a bound, not as "0e+0".
 */
function _fmtP(p) {
  if (!Number.isFinite(p)) return "—";
  if (p <= 0) return "<1e-300";
  if (p < 0.001) return p.toExponential(0);
  return p.toFixed(3);
}

TABS.register({
  id: "atlas",
  icon: "grid_view",
  label: "Atlas",
  // 11, i.e. immediately after Types (10) rather than before it. TABS.build
  // auto-activates the FIRST visible tab, and the Atlas tab paints nothing —
  // opening an atlas on it would show an unpainted grey montage instead of
  // the cell-type colouring that makes the cohort readable at a glance.
  priority: 11,
  _level: null,         // the cell-type level counted (_typeSpace): a level's field, or null
  visible(meta) { return !!(meta && meta.atlas); },

  build(panel, ctx) {
    this._ctx = ctx;
    // classList.add, NOT `panel.className = ...`: TABS.activate sets `.active`
    // on the panel BEFORE calling build(), so overwriting className on first
    // mount would drop the very class that makes the panel visible.
    panel.classList.add("atlas-panel");
    panel.innerHTML =
      panelHead("Atlas", "cohort-level comparison") +
      `<div id="atlas-overview"></div>
       <div class="panel-sep"></div>
       <label class="tab-field"><span>Statistics over</span>
         <select id="atlas-scope" class="sel"></select></label>
       <label class="tab-field" id="atlas-level-field" style="display:none"><span>Cell types</span>
         <select id="atlas-level" class="sel" aria-label="Cell-type level of the composition and the abundance test"></select></label>
       <div class="panel-sep"></div>
       <div class="panel-head" id="atlas-comp-head"><span class="title">Composition</span><span class="pv-head-actions" id="atlas-comp-actions" data-pv-plot-actions></span></div>
       <label class="tab-field" id="atlas-comp-group-field"><span>Group rows by</span>
         <select id="atlas-comp-group" class="sel"></select></label>
       <div id="atlas-composition"></div>
       <div class="panel-sep"></div>
       <div class="panel-head" id="atlas-da-head"><span class="title">Differential abundance</span><span class="pv-head-actions" id="atlas-da-actions" data-pv-plot-actions></span></div>
       <label class="tab-field" id="atlas-da-cov-field"><span>Covariate</span>
         <select id="atlas-da-cov" class="sel"></select></label>
       <div class="tab-row-2" id="atlas-da-groups">
         <label class="tab-field"><span>Group A</span>
           <select id="atlas-da-a" class="sel"></select></label>
         <label class="tab-field"><span>Group B</span>
           <select id="atlas-da-b" class="sel"></select></label>
       </div>
       <div id="atlas-da"></div>`;

    const meta = ctx.meta;
    const covs = (meta.section_covariates || []).filter(c => c.is_grouping);

    // Cell types: the cell types themselves, or a coarser level of their
    // hierarchy (coarse -> fine, the cell types last, as Color by lists them);
    // composition and abundance then count that level's groups.
    const lSel = panel.querySelector("#atlas-level");
    const levels = typeof HIERARCHY !== "undefined" ? HIERARCHY.cellTypeLevels(meta) : [];
    if (lSel && levels.length) {
      const model = HIERARCHY.model(meta, "cell_types");
      lSel.innerHTML = levels.map(L =>
        `<option value="${escapeHtml(L.field)}">${escapeHtml(L.name)}</option>`).join("")
        + `<option value="">${escapeHtml(HIERARCHY.levelName(model, model.depth))}</option>`;
      if (!levels.some(L => L.field === this._level)) this._level = null;
      lSel.value = this._level || "";
      panel.querySelector("#atlas-level-field").style.display = "";
      lSel.onchange = () => { this._level = lSel.value || null; this._renderAll(panel, ctx); };
    } else {
      this._level = null;
    }

    this._syncScope(panel, ctx);
    panel.querySelector("#atlas-scope").onchange = (e) => {
      this._scope = e.target.value === "shown" ? "shown" : "all";
      this._renderAll(panel, ctx);
    };

    const gSel = panel.querySelector("#atlas-comp-group");
    gSel.innerHTML = `<option value="">Section</option>` +
      covs.map(c => `<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}</option>`).join("");
    gSel.onchange = () => this._renderComposition(panel, ctx);

    const cSel = panel.querySelector("#atlas-da-cov");
    cSel.innerHTML = covs.map(c =>
      `<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}</option>`).join("")
      || `<option value="">(none available)</option>`;
    cSel.onchange = () => { this._syncDaGroups(panel, ctx); this._renderDA(panel, ctx); };

    panel.querySelector("#atlas-da-a").onchange = () => this._renderDA(panel, ctx);
    panel.querySelector("#atlas-da-b").onchange = () => this._renderDA(panel, ctx);

    this._renderAll(panel, ctx);
  },

  onActivate(ctx) {
    const panel = document.getElementById("tab-panel-atlas");
    if (panel && ctx) { this._syncScope(panel, ctx); this._renderAll(panel, ctx); }
  },

  _renderAll(panel, ctx) {
    this._renderOverview(panel, ctx);
    this._renderComposition(panel, ctx);
    this._syncDaGroups(panel, ctx);
    this._renderDA(panel, ctx);
    this._mountAdd(panel, ctx);
  },

  // "+" (EXPORT_ADD.plot) for the two charts of this tab: the composition
  // bars (a table section × group, the bars as a picture) and the differential
  // abundance volcano (a table group / means / log2 / p / p adj, the SVG). The
  // scope, the cell-type level, the grouping and the two groups compared are
  // what Open puts back.
  _mountAdd(panel, ctx) {
    if (typeof EXPORT_ADD === "undefined") return;
    const val = (id) => panel.querySelector(`#${id}`)?.value || "";
    const state = () => ({ scope: this._scope, level: this._level || "", group: val("atlas-comp-group"), cov: val("atlas-da-cov"), a: val("atlas-da-a"), b: val("atlas-da-b") });
    const restore = (st) => {
      const set = (id, v) => { const el = panel.querySelector(`#${id}`); if (el && v != null && Array.from(el.options).some(o => o.value === v)) el.value = v; };
      if (st.scope === "all" || st.scope === "shown") { this._scope = st.scope; set("atlas-scope", st.scope); }
      if (st.level != null) { set("atlas-level", st.level); this._level = val("atlas-level") || null; }
      set("atlas-comp-group", st.group);
      set("atlas-da-cov", st.cov);
      this._renderOverview(panel, ctx);
      this._renderComposition(panel, ctx);
      this._syncDaGroups(panel, ctx);
      set("atlas-da-a", st.a); set("atlas-da-b", st.b);
      this._renderDA(panel, ctx);
      this._mountAdd(panel, ctx);
    };
    const comp = () => this._compRows;
    EXPORT_ADD.plot(panel, {
      id: "atlas.composition", tab: "atlas", label: "this composition", slot: "#atlas-comp-actions",
      key: () => comp() && comp().rows.length ? `atlas.comp:${ctx.meta.name}:${this._scope}:${this._level || ""}:${val("atlas-comp-group")}` : null,
      title: () => `Atlas composition${val("atlas-comp-group") ? ` · by ${val("atlas-comp-group")}` : ""}`,
      data: () => {
        const names = this._typeSpace(ctx).names;
        const rows = [];
        for (const r of (comp() ? comp().rows : [])) for (let t = 0; t < names.length; t++) {
          if (!r.counts[t]) continue;
          rows.push([r.sec.label || r.sec.section_id, names[t], r.counts[t], r.total ? r.counts[t] / r.total : null]);
        }
        return { tables: [{ name: "atlas_composition", columns: ["section", "cell_type", "cells", "fraction"], rows }] };
      },
      picture: () => panel.querySelector("#atlas-composition"),
      params: () => ({ scope: this._scope, cell_types: this._typeSpace(ctx).many, group_by: val("atlas-comp-group") || null, sections: comp() ? comp().rows.length : 0 }),
      state, restore,
    });
    const da = () => this._daRows;
    EXPORT_ADD.plot(panel, {
      id: "atlas.da", tab: "atlas", label: "this differential abundance", slot: "#atlas-da-actions",
      key: () => da() && da().rows.length ? `atlas.da:${ctx.meta.name}:${this._scope}:${this._level || ""}:${da().cov}:${da().gA}:${da().gB}` : null,
      title: () => da() ? `Differential abundance · ${da().gA} vs ${da().gB}` : "Differential abundance",
      data: () => ({ tables: [{ name: "atlas_differential_abundance",
        columns: ["cell_type", `mean_${da().gA}`, `mean_${da().gB}`, "log2_a_b", "p", "p_adj"],
        rows: da().rows.map(r => [r.nm, r.ma, r.mb, r.lfc, Number.isFinite(r.p) ? r.p : null, Number.isFinite(r.padj) ? r.padj : null]) }] }),
      // The volcano is the picture; the ranked table under it goes to uns only.
      picture: () => panel.querySelector("#atlas-da svg"),
      params: () => { const d = da(); return d ? { scope: this._scope, cell_types: this._typeSpace(ctx).many, covariate: d.cov, group_a: d.gA, group_b: d.gB, n_a: d.nA, n_b: d.nB, p_adj_cut: this.PADJ_CUT } : null; },
      state, restore,
    });
  },

  // ---- scope --------------------------------------------------------------
  //
  // Every statistic in this tab is computed from `section_stats`, the
  // import-time summaries backend/atlas.py writes over EVERY cell of EVERY
  // section — never from the composed per-cell arrays on the canvas, which are
  // a level-of-detail subsample. The remaining choice is which SECTIONS to
  // include, and the answer is the whole atlas: `ctx.meta.sections` lists only
  // the sections currently composed, so using it would silently turn
  // "differential abundance across the cohort" into "…across the two sections
  // I happen to be looking at", and drop most groups below the 2-replicate
  // minimum.
  // "Currently shown" stays available as an explicit, labelled choice.
  _scope: "all",

  _cohort(ctx) {
    const am = (typeof ATLAS !== "undefined" && ATLAS.active) ? ATLAS.atlasMeta : null;
    const all = (am && am.sections) || ctx.meta.sections || [];
    if (this._scope !== "shown") return all;
    const shown = new Set((ctx.meta.sections || []).map(s => s.section_id));
    return all.filter(s => shown.has(s.section_id));
  },

  /** Section ids currently on the canvas — used to mark composition rows. */
  _shownIds(ctx) {
    return new Set((ctx.meta.sections || []).map(s => s.section_id));
  },

  _syncScope(panel, ctx) {
    const sel = panel.querySelector("#atlas-scope");
    if (!sel) return;
    const nAll = ctx.meta.atlas_n_sections ?? (ctx.meta.sections || []).length;
    const nShown = (ctx.meta.sections || []).length;
    sel.innerHTML =
      `<option value="all">All sections in the atlas (${nAll})</option>` +
      `<option value="shown">Only the sections shown (${nShown})</option>`;
    sel.value = this._scope;
  },

  // ---- overview -----------------------------------------------------------
  _renderOverview(panel, ctx) {
    const m = ctx.meta;
    const host = panel.querySelector("#atlas-overview");
    if (!host) return;
    const frac = m.atlas_lod_fraction || 1;
    const cap = m.atlas_capped;
    const row = (k, v, cls, help) =>
      `<div class="atlas-metric"><span class="k${help ? " pv-help-row" : ""}">${k}${help || ""}</span>` +
      `<span class="v${cls ? " " + cls : ""}">${v}</span></div>`;
    // What a sample means for the numbers below, behind the Detail row's "?"
    // (PARAM_HELP: a description is read only through a "?"), while the canvas
    // shows one.
    const detailHelp = frac < 1 && typeof PARAM_HELP !== "undefined"
      ? PARAM_HELP.html("Detail", "The canvas shows a uniform random subsample. " +
          "Every number below is computed from all cells of every section it " +
          "covers, so it does not change with Detail.")
      : "";
    host.innerHTML =
      row("Sections shown", `${m.n_sections} / ${m.atlas_n_sections}`) +
      row("Cells shown", `${fmtCells(m.n_cells)} / ${fmtCells(m.atlas_total_cells)}`) +
      row("Detail", frac >= 1 ? "full"
        : `${(frac * 100).toFixed(frac < 0.1 ? 1 : 0)}% sample`,
        cap ? "warn" : "", detailHelp) +
      row("Genes", m.genes ? fmtNum(m.genes.n_genes) : "—") +
      row("Cell types", (m.cell_types || []).length) +
      (cap
        ? `<p class="atlas-note warn">Capped for rendering:
             ${fmtNum(cap.shown)} of the ${fmtNum(cap.asked)} cells this Detail
             asks for. ${fmtNum(m.atlas_max_cells)} is the most this viewer draws
             at once — select fewer sections to see them at full detail.</p>`
        : "");
  },

  /**
   * The groups composition and abundance count: the cell types, or the chosen
   * coarser level of their hierarchy (this._level, a cell_type_level_<k>
   * field). `fold` turns a section's per-cell-type counts into counts of
   * those groups (a level's group sums its cell types); `one` / `many` name a
   * group in the text.
   */
  _typeSpace(ctx) {
    const m = ctx.meta;
    const L = this._level && typeof HIERARCHY !== "undefined"
      ? HIERARCHY.cellTypeLevels(m).find(l => l.field === this._level) : null;
    if (!L) {
      const nT = (m.cell_types || []).length;
      return {
        names: m.cell_types || [], colors: m.cell_type_colors || {},
        one: "cell type", many: "cell types",
        fold: (c) => {
          const v = new Float64Array(nT);
          if (c) for (let i = 0; i < Math.min(nT, c.length); i++) v[i] = c[i];
          return v;
        },
      };
    }
    const par = L.parents, nG = L.labels.length;
    return {
      names: L.labels, colors: L.colors,
      one: `${L.name} group`, many: `${L.name} groups`,
      fold: (c) => {
        const v = new Float64Array(nG);
        if (c) for (let i = 0; i < Math.min(par.length, c.length); i++) v[par[i]] += c[i];
        return v;
      },
    };
  },

  /** Per-section count vectors of the counted groups (_typeSpace), from the
   *  import-time summaries. */
  _counts(ctx) {
    const m = ctx.meta;
    const stats = m.section_stats || {};
    const space = this._typeSpace(ctx);
    return this._cohort(ctx).map(s => {
      const v = space.fold(stats[s.section_id]?.cell_type_counts);
      return { sec: s, counts: v, total: v.reduce((a, b) => a + b, 0) };
    });
  },

  /** The counted groups ordered by total abundance, capped so the bar stays readable. */
  _topTypes(rows, ctx, cap = 12) {
    const nT = this._typeSpace(ctx).names.length;
    const tot = new Float64Array(nT);
    for (const r of rows) for (let i = 0; i < nT; i++) tot[i] += r.counts[i];
    return Array.from({ length: nT }, (_, i) => i)
      .sort((a, b) => tot[b] - tot[a]).slice(0, cap);
  },

  // ---- composition --------------------------------------------------------
  _renderComposition(panel, ctx) {
    const host = panel.querySelector("#atlas-composition");
    if (!host) return;
    const m = ctx.meta;
    const groupBy = panel.querySelector("#atlas-comp-group")?.value || "";
    const head = panel.querySelector("#atlas-comp-head");
    const groupField = panel.querySelector("#atlas-comp-group-field");
    // The heading's "?" says how to read the bars; it is set below, and only
    // when there are bars to read.
    // The "+" slot (#atlas-comp-actions) and the button in it outlive the rewrite.
    const setHead = (help) => {
      if (!head) return;
      const slot = head.querySelector("#atlas-comp-actions");
      head.innerHTML = `<span class="title">Composition</span>` +
        (help ? helpTip("Composition", help, { id: "atlas-comp-help" }) : "");
      if (slot) head.appendChild(slot);
    };
    let rows = this._counts(ctx);
    if (!rows.length) {
      setHead("");
      host.innerHTML = `<p class="atlas-note">No sections composed.</p>`;
      return;
    }

    const top = this._topTypes(rows, ctx);
    const space = this._typeSpace(ctx);
    const colors = space.colors;
    const names = space.names;
    const shown = this._shownIds(ctx);
    // An atlas imported without a cell-type column (or whose sections carry no
    // counts of it) has no composition to draw: say so, and drop the grouping
    // control and the "?", which would only describe bars that are not there.
    const typed = names.length > 0 && rows.some(r => r.total > 0);
    if (groupField) groupField.style.display = typed ? "" : "none";
    if (!typed) {
      setHead("");
      host.innerHTML = `<p class="atlas-note">${names.length
        ? "The sections carry no cell-type counts." : "This atlas has no cell types."}</p>`;
      return;
    }
    setHead((top.length < names.length
      ? `Top ${top.length} of ${names.length} ${space.many} by cohort abundance; the remainder is pooled as “Other”.`
      : `All ${names.length} ${names.length === 1 ? space.one : space.many}, by cohort abundance.`) +
      " Hover a segment for its fraction." +
      (groupBy ? "" : " A phosphor rule marks the sections currently on the canvas."));

    if (groupBy) {
      const byLevel = new Map();
      for (const r of rows) {
        const k = String(r.sec.covariates?.[groupBy] ?? "—");
        if (!byLevel.has(k)) byLevel.set(k, { counts: new Float64Array(names.length), total: 0, n: 0 });
        const g = byLevel.get(k);
        for (let i = 0; i < names.length; i++) g.counts[i] += r.counts[i];
        g.total += r.total; g.n++;
      }
      rows = [...byLevel.entries()].map(([k, g]) =>
        ({ sec: { label: `${k}  (${g.n})`, section_id: k }, counts: g.counts, total: g.total }));
    }

    this._compRows = { rows, top };
    host.innerHTML = rows.map(r => {
      if (!r.total) return "";
      let acc = 0;
      const segs = top.map(t => {
        const f = r.counts[t] / r.total;
        acc += f;
        return `<span class="atlas-bar-seg" style="width:${(f * 100).toFixed(2)}%;` +
          `background:${colors[names[t]] || "#888"}" title="${escapeHtml(names[t])} · ${(f * 100).toFixed(1)}%"></span>`;
      }).join("");
      const other = Math.max(0, 1 - acc);
      const otherSeg = other > 0.0005
        ? `<span class="atlas-bar-seg" style="width:${(other * 100).toFixed(2)}%;background:var(--text-muted)" title="Other · ${(other * 100).toFixed(1)}%"></span>`
        : "";
      // A row for a section that is not on the canvas is still a real,
      // fully-counted row — mark which ones are currently composed rather than
      // hiding the rest, so "on screen" and "in the statistics" stay visibly
      // separate concerns.
      const isShown = !groupBy && shown.has(r.sec.section_id);
      return `<div class="atlas-bar-row${isShown ? " is-shown" : ""}" data-sid="${escapeHtml(r.sec.section_id)}">
          <span class="atlas-bar-label" title="${escapeHtml(r.sec.label)}">${escapeHtml(r.sec.label)}</span>
          <span class="atlas-bar-track">${segs}${otherSeg}</span>
          <span class="atlas-bar-val">${fmtCells(r.total)}</span>
        </div>`;
    }).join("");

    // Clicking a per-section row isolates that section on the canvas.
    if (!groupBy && typeof ATLAS !== "undefined" && ATLAS.active) {
      host.querySelectorAll(".atlas-bar-row").forEach(el => {
        el.style.cursor = "pointer";
        el.title = "Show only this section";
        el.onclick = () => {
          const i = ATLAS.atlasMeta.sections.findIndex(s => s.section_id === el.dataset.sid);
          if (i >= 0) ATLAS.only(i);
        };
      });
    }
  },

  // ---- differential abundance --------------------------------------------
  _syncDaGroups(panel, ctx) {
    const cov = panel.querySelector("#atlas-da-cov")?.value;
    const meta = ctx.meta;
    const spec = (meta.section_covariates || []).find(c => c.name === cov);
    const a = panel.querySelector("#atlas-da-a"), b = panel.querySelector("#atlas-da-b");
    if (!spec) { a.innerHTML = b.innerHTML = ""; return; }
    // Replicate counts come from the SCOPE (all sections in the atlas by
    // default), not from the composition, and count exactly the sections the
    // test takes (_daReplicates) — the numbers in these labels are the n the
    // test will actually run on.
    const opts = spec.levels
      .map(l => ({ l, n: this._daReplicates(ctx, cov, l).length }))
      .filter(o => o.n > 0);
    const prevA = a.value, prevB = b.value;
    const html = opts.map(o =>
      `<option value="${escapeHtml(o.l)}">${escapeHtml(o.l)} (${o.n})</option>`).join("");
    a.innerHTML = html; b.innerHTML = html;
    // Keep the user's pair across a scope/selection change when both survive.
    const has = (v) => opts.some(o => String(o.l) === String(v));
    if (has(prevA) && has(prevB) && prevA !== prevB) { a.value = prevA; b.value = prevB; }
    else if (opts.length > 1) { a.value = opts[0].l; b.value = opts[1].l; }
  },

  _renderDA(panel, ctx) {
    const host = panel.querySelector("#atlas-da");
    if (!host) return;
    // The heading's "?" says how to read a result: the test, n, the correction
    // and how many types reach the cut. Set below once there is a result,
    // cleared on every other path.
    const head = panel.querySelector("#atlas-da-head");
    const setHead = (help) => {
      if (!head) return;
      const slot = head.querySelector("#atlas-da-actions");
      head.innerHTML = `<span class="title">Differential abundance</span>` +
        (help ? helpTip("Differential abundance", help, { id: "atlas-da-help" }) : "");
      if (slot) head.appendChild(slot);
    };
    setHead("");
    this._daRows = null;
    const meta = ctx.meta;
    // No cell types, no abundances to compare: one line, as Composition says
    // it, and no covariate or group controls that could only lead to it.
    const typed = (meta.cell_types || []).length > 0;
    for (const sel of ["#atlas-da-cov-field", "#atlas-da-groups"]) {
      const el = panel.querySelector(sel);
      if (el) el.style.display = typed ? "" : "none";
    }
    if (!typed) {
      host.innerHTML = `<p class="atlas-note">This atlas has no cell types.</p>`;
      return;
    }
    const cov = panel.querySelector("#atlas-da-cov")?.value;
    const gA = panel.querySelector("#atlas-da-a")?.value;
    const gB = panel.querySelector("#atlas-da-b")?.value;
    // A narrowed scope can leave the covariate with a single level present, in
    // which case there is no comparison to make — say that, rather than ask the
    // user to pick a second group the dropdown does not contain.
    const nGroups = panel.querySelectorAll("#atlas-da-a option").length;
    const covLabel = (meta.section_covariates || [])
      .find(c => c.name === cov)?.label || cov;
    if (cov && nGroups < 2) {
      host.innerHTML = `<p class="atlas-note">Only one ${escapeHtml(covLabel)} group
        is present in ${this._scope === "shown"
          ? `the ${meta.n_sections} section${meta.n_sections === 1 ? "" : "s"} currently shown`
          : "this atlas"} — there is nothing to compare it against.${
        this._scope === "shown"
          ? ` Switch “Statistics over” back to all ${meta.atlas_n_sections} sections.`
          : ""}</p>`;
      return;
    }
    if (!cov || !gA || !gB || gA === gB) {
      host.innerHTML = `<p class="atlas-note">Pick two different groups to compare.</p>`;
      return;
    }

    // Section-level replicates: each section's cell-type counts, so the test is
    // over replicates rather than over cells (which would be
    // pseudo-replication and produce meaningless p-values). Counts come from
    // the import-time per-section summaries over EVERY cell — never from the
    // composed canvas arrays, which are a level-of-detail subsample. A section
    // with no counted cell has no shares and is left out.
    const space = this._typeSpace(ctx);
    const names = space.names;
    const colors = space.colors;
    const A = this._daReplicates(ctx, cov, gA), B = this._daReplicates(ctx, cov, gB);
    if (A.length < 2 || B.length < 2) {
      host.innerHTML = `<p class="atlas-note">Need at least 2 sections per group
        (have ${A.length} and ${B.length}).${this._scope === "shown"
          ? ` Switch “Statistics over” back to all ${meta.atlas_n_sections} sections,
              or select more sections.`
          : " Compare groups with more replicates."}</p>`;
      return;
    }

    // Per cell type: the effect is log2 of the mean shares (A / B); the test is
    // Welch's t on each section's share on the logit scale, with 0.5 added to
    // every count (the empirical logit) so a type absent from a section stays
    // finite. Then Benjamini–Hochberg over the cell types shown.
    const mean = (v) => v.reduce((x, y) => x + y, 0) / v.length;
    const rows = names.map((nm, t) => {
      const k = (s) => s.counts[t] ?? 0;
      const ma = mean(A.map(s => k(s) / s.total)), mb = mean(B.map(s => k(s) / s.total));
      const eps = 1e-6;
      const lfc = Math.log2((ma + eps) / (mb + eps));
      const logit = (s) => Math.log((k(s) + 0.5) / (s.total - k(s) + 0.5));
      // nlp travels with p: past ~1e-308 p is 0 but nlp still has the height.
      const { p, nlp } = _welchT(A.map(logit), B.map(logit));
      return { t, nm, ma, mb, lfc, p, nlp, color: colors[nm] || "#888" };
    }).filter(r => r.ma > 0.001 || r.mb > 0.001);
    const adj = bhAdjustNegLog10(rows.map(r => r.nlp));
    rows.forEach((r, i) => { r.nlpAdj = adj[i]; r.padj = Math.pow(10, -adj[i]); });

    rows.sort((x, y) => Math.abs(y.lfc) - Math.abs(x.lfc));
    this._daRows = { rows, cov, gA, gB, nA: A.length, nB: B.length };
    const nSig = rows.filter(r => r.padj < this.PADJ_CUT).length;

    host.innerHTML =
      this._volcanoHTML(rows, { gA, gB, nA: A.length, nB: B.length }) +
      `<div class="atlas-da-row head">
         <span>${escapeHtml(space.one.charAt(0).toUpperCase() + space.one.slice(1))}</span><span class="atlas-da-lfc">log2 A/B</span><span class="atlas-da-p">p adj</span>
       </div>` +
      rows.slice(0, this.DA_TABLE_ROWS).map(r => `
        <div class="atlas-da-row" title="${escapeHtml(r.nm)}
${escapeHtml(gA)}: ${(r.ma * 100).toFixed(2)}%   ${escapeHtml(gB)}: ${(r.mb * 100).toFixed(2)}%
p ${_fmtP(r.p)}   p adj ${_fmtP(r.padj)}">
          <span class="atlas-da-name">
            <span class="atlas-da-dot" style="background:${r.color}"></span>
            ${escapeHtml(r.nm)}
          </span>
          <span class="atlas-da-lfc ${r.lfc > 0 ? "up" : "down"}">${r.lfc >= 0 ? "+" : ""}${r.lfc.toFixed(2)}</span>
          <span class="atlas-da-p ${r.padj < this.PADJ_CUT ? "sig" : ""}">${_fmtP(r.padj)}</span>
        </div>`).join("");
    setHead([
      `Welch's t-test on each section's share of a ${space.one}, on the logit scale ` +
        `(0.5 added to every count, so a type absent from a section stays finite); ` +
        `n = ${A.length} vs ${B.length} sections.`,
      `p adj: Benjamini–Hochberg over the ${rows.length} ${space.many} shown; ` +
        `${nSig} reach p adj < ${this.PADJ_CUT}.`,
      "log2 A/B: the ratio of the two groups' mean shares.",
      ...(rows.length > this.DA_TABLE_ROWS
        ? [`The table lists the ${this.DA_TABLE_ROWS} largest changes of ${rows.length}; ` +
           "the plot shows every one."] : []),
      "Each section counts as one replicate: several sections from one animal " +
        "are not independent, and make p too small.",
    ].join("\n"));

    this._wireVolcano(host, rows, { gA, gB });
  },

  // The replicates of group `g` of covariate `cov`: each section of the scope
  // in that group with counted cells, as its counts of the counted groups
  // (_typeSpace) and their total. A section with no counted cell has no shares
  // and is left out. The group dropdowns count these, and the test takes them.
  _daReplicates(ctx, cov, g) {
    const stats = ctx.meta.section_stats || {};
    const space = this._typeSpace(ctx);
    return this._cohort(ctx)
      .filter(s => String(s.covariates?.[cov] ?? "") === String(g))
      .map(s => {
        const raw = stats[s.section_id]?.cell_type_counts;
        if (!raw) return null;
        const counts = space.fold(raw);
        const total = counts.reduce((x, y) => x + y, 0);
        return total > 0 ? { counts, total } : null;
      })
      .filter(Boolean);
  },

  // The cut on the Benjamini–Hochberg adjusted p: the volcano's reference
  // line, its colours and the table's highlight. One constant, so the plot and
  // the table can never disagree.
  PADJ_CUT: 0.05,
  // The plot carries every cell type; the table ranks them and stops here so a
  // large taxonomy does not bury the rest of the panel. The note says so —
  // a truncated list that does not admit it reads as a complete one.
  DA_TABLE_ROWS: 25,

  /**
   * Volcano plot — effect size against evidence, the standard reading of a
   * differential-abundance result and the reason it is a plot rather than a
   * longer table: the table ranks, but only the plot shows that (say) three
   * types moved a lot with no support while one moved less with strong support.
   *
   * x = log2 fold change (A/B) · y = −log10 p adj · colour = direction (a
   * diverging pair: warm for A, cool for B, neutral at p adj ≥ the cut). The
   * ranked table underneath is the required non-visual reading of the same
   * numbers.
   */
  _volcanoHTML(rows, o) {
    const W = 300, H = 208;
    const CH = 6.2;                    // one 10px mono glyph (6.0) plus slack
    const f = (v) => v.toFixed(1);
    // −log10 p adj of a row: the nlpAdj it carries from the test and the
    // correction (exact even where p adj underflowed to 0), else rebuilt from
    // padj. +Infinity, a p adj of 0 with no finite height, is pinned to the
    // top edge and never sizes the axis.
    const nlpOf = (r) => Number.isFinite(r.nlpAdj) ? Math.max(0, r.nlpAdj)
      : r.padj > 0 ? Math.max(0, -Math.log10(r.padj))
      : r.padj === 0 ? Infinity : NaN;
    const pts = rows.filter(r => Number.isFinite(r.lfc) && !Number.isNaN(nlpOf(r)));
    if (!pts.length) return "";
    const pinned = (r) => nlpOf(r) === Infinity;
    const anyPinned = pts.some(pinned);
    const nlpCut = -Math.log10(this.PADJ_CUT);
    const sig = (r) => Number.isFinite(r.padj) ? r.padj < this.PADJ_CUT : nlpOf(r) > nlpCut;
    const cls = (r) => !sig(r) ? "ns" : (r.lfc > 0 ? "up" : "down");
    const R_SIG = 3.6, R_NS = 2.4, R_PIN = 5;

    // y: from 0 to a labelled tick. 0 sits PAD_B above the x axis line, so the
    // marks at p ≈ 1 clear it; the top tick leaves at least HEAD px over the
    // highest mark, room for a label centred on it and for the pinned row if
    // any. The floor at 1.35 × the cut keeps the p 0.05 line inside a quiet plot.
    const M = { t: 12, r: 12, b: 30, l: 36 };
    const ih = H - M.t - M.b;
    const PAD_B = 6, yh = ih - PAD_B;
    const HEAD = anyPinned ? 17 : 8;
    const yTop = Math.max(0, ...pts.filter(r => !pinned(r)).map(nlpOf));
    const ya = niceAxis(0, Math.max(nlpCut * 1.35, yTop / (1 - HEAD / yh)), 5);
    const yLab = ya.ticks.map(v => ya.label(v));
    // A y label longer than three glyphs would run into the rotated title.
    M.l += Math.ceil(Math.max(0, ...yLab.map(s => s.length - 3)) * CH);

    // x: symmetric about 0, which is always a tick; at least ±1; every mark
    // PAD_X px inside the ends. Nothing is clipped, so a type missing from one
    // group (log2 ±13…±20 through the pseudo-fraction) widens the axis.
    const PAD_X = 6;
    const xTop = Math.max(0, ...pts.map(r => Math.abs(r.lfc)));
    let xa, iw;
    for (let pass = 0; pass < 3; pass++) {
      iw = W - M.l - M.r;
      const need = Math.max(1, xTop / (1 - 2 * PAD_X / iw));
      xa = niceAxis(-need, need, 6);
      // The end tick's label is centred on the end of the axis: keep it in.
      const half = Math.ceil(xa.label(xa.hi).length * CH / 2 + 1);
      if (half <= M.r) break;
      M.r = half;
    }
    const X = (v) => M.l + (v - xa.lo) / (xa.hi - xa.lo) * iw;
    const Y = (v) => M.t + yh * (1 - v / ya.hi);
    const yPin = M.t + 2 + R_PIN;      // apex 2px under the edge, its mitre inside
    const at = new Map(pts.map(r => [r, { x: X(r.lfc), y: pinned(r) ? yPin : Y(nlpOf(r)) }]));

    const dots = pts.map((r) => {
      const c = cls(r), { x, y } = at.get(r);
      const attrs = `class="avl-dot ${c}${pinned(r) ? " avl-pin" : ""}" data-i="${rows.indexOf(r)}" tabindex="-1"`;
      const title = `<title>${escapeHtml(r.nm)} — log2 ${r.lfc >= 0 ? "+" : ""}${r.lfc.toFixed(2)}, ${
        pinned(r) ? "p adj < 1e-300, below what can be represented (drawn at the top)"
                  : `p adj ${_fmtP(r.padj)}`}</title>`;
      if (!pinned(r)) {
        return `<circle ${attrs} cx="${f(x)}" cy="${f(y)}" r="${c === "ns" ? R_NS : R_SIG}">${title}</circle>`;
      }
      // Upward triangle: the usual mark for a value off the top of the scale.
      const h = R_PIN * Math.sqrt(3) / 2;
      return `<polygon ${attrs} points="${f(x)},${f(y - R_PIN)} ${f(x + h)},${f(y + R_PIN / 2)} ` +
        `${f(x - h)},${f(y + R_PIN / 2)}">${title}</polygon>`;
    }).join("");

    // Direct labels for the few marks worth naming — never one per point.
    // Ranked by the product of evidence and effect, which is what a reader
    // scans a volcano for; sorting by p alone would spend all four labels on a
    // cluster of ties at the top and name none of the big movers.
    const interest = (r) => (pinned(r) ? ya.hi : nlpOf(r)) * Math.abs(r.lfc);
    const ranked = pts.slice().sort((a, b) => interest(b) - interest(a));
    const hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
    const dotBoxes = pts.map(r => {
      const { x, y } = at.get(r), e = pinned(r) ? 5.5 : 4.5;
      return { x0: x - e, x1: x + e, y0: y - e, y1: y + e };
    });
    // The cut line's label goes to the first end of the line, above it or
    // below, where it covers no mark; failing both ends, to the first clear
    // place along the line (above, then below); failing that, the same one
    // text line further out. A crowded plot still finds it a place. Direct
    // labels then keep off it too.
    const cutY = Y(nlpCut);
    const pcLabel = `p adj ${this.PADJ_CUT}`;
    const pcW = pcLabel.length * CH;
    const spot = (x0, dy, end) => ({
      x: end ? x0 + pcW : x0, y: cutY + dy, anchor: end ? "end" : "start",
      b: { x0, x1: x0 + pcW, y0: cutY + dy - 8, y1: cutY + dy + 2.5 },
    });
    const xR = M.l + iw - pcW, xL = M.l + 3;
    const along = [];
    for (let x0 = xR - 8; x0 > xL; x0 -= 8) along.push(x0);
    const pcSpots = [
      spot(xR, -4, true), spot(xL, -4), spot(xR, 11, true), spot(xL, 11),
      ...along.map(x0 => spot(x0, -4)), ...along.map(x0 => spot(x0, 11)),
      ...[-14, 21].flatMap(dy => [spot(xR, dy, true), spot(xL, dy), ...along.map(x0 => spot(x0, dy))]),
    ].filter(s => s.b.y0 > M.t && s.b.y1 < M.t + ih - 1);
    const pc = pcSpots.find(s => !dotBoxes.some(q => hit(q, s.b))) || pcSpots[0];
    const boxes = [pc.b];
    const labels = [];
    for (const r of ranked) {
      if (labels.length >= 4) break;
      if (!sig(r) && labels.length >= 2) break;
      const x = at.get(r).x;
      // Centred on its mark, but never across the top or the bottom edge.
      const y = Math.min(M.t + ih - 5.5, Math.max(M.t + 5.5, at.get(r).y));
      const txt = r.nm.length > 16 ? r.nm.slice(0, 15) + "…" : r.nm;
      const w = txt.length * CH + 3;                       // .avl-lbl is 10px mono
      // Prefer the side that points away from the axis. A name never covers a
      // mark (every point stays visible; the tooltip and the table name them
      // all) nor another name, so a mark with no free side stays unnamed.
      const sides = x < M.l + iw / 2 ? [true, false] : [false, true];
      let put = null;
      for (const right of sides) {
        const bx0 = right ? x + 6 : x - 6 - w;
        const b = { x0: bx0, x1: bx0 + w, y0: y - 5.5, y1: y + 5.5 };
        if (b.x0 < M.l - 4 || b.x1 > M.l + iw + 4) continue;
        if (boxes.some(q => hit(q, b)) || dotBoxes.some(q => hit(q, b))) continue;
        put = { b, right };
        break;
      }
      if (!put) continue;
      boxes.push(put.b);
      labels.push(
        `<text class="avl-lbl" x="${f(x + (put.right ? 6 : -6))}" ` +
        `y="${f(y + 3)}" text-anchor="${put.right ? "start" : "end"}">` +
        `${escapeHtml(txt)}</text>`);
    }

    // Grid, reference lines and axes first, marks over them. No grid line at
    // 0: it would double the x axis line PAD_B px below it.
    return `<div class="atlas-chart atlas-volcano">
      <svg viewBox="0 0 ${W} ${H}" role="img"
           aria-label="Volcano plot: log2 fold change against −log10 adjusted p for each cell type. The ranked table below lists the same values.">
        ${ya.ticks.filter(v => v > 0).map(v => `<line class="avl-grid" x1="${M.l}" x2="${M.l + iw}" y1="${f(Y(v))}" y2="${f(Y(v))}"/>`).join("")}
        <line class="avl-ref zero" x1="${f(X(0))}" x2="${f(X(0))}" y1="${M.t}" y2="${M.t + ih}"/>
        <line class="avl-ref cut" x1="${M.l}" x2="${M.l + iw}" y1="${f(cutY)}" y2="${f(cutY)}"/>
        <text class="avl-tick cut" x="${pc.x}" y="${f(pc.y)}" text-anchor="${pc.anchor}">${pcLabel}</text>
        <line class="avl-axis" x1="${M.l}" x2="${M.l + iw}" y1="${M.t + ih}" y2="${M.t + ih}"/>
        <line class="avl-axis" x1="${M.l}" x2="${M.l}" y1="${M.t}" y2="${M.t + ih}"/>
        ${dots}
        ${labels.join("")}
        ${xa.ticks.map(v => `<text class="avl-tick x" x="${f(X(v))}" y="${M.t + ih + 11}" text-anchor="middle">${xa.label(v)}</text>`).join("")}
        ${ya.ticks.map((v, i) => `<text class="avl-tick y" x="${M.l - 5}" y="${f(Y(v) + 3)}" text-anchor="end">${yLab[i]}</text>`).join("")}
        <text class="avl-axis-title" x="${f(M.l + iw / 2)}" y="${H - 3}" text-anchor="middle">log2 fold change (A / B)</text>
        <text class="avl-axis-title" x="${-(M.t + ih / 2)}" y="9" transform="rotate(-90)" text-anchor="middle">−log10 p adj</text>
      </svg>
      <div class="avl-legend">
        <span><i class="avl-key up"></i>higher in ${escapeHtml(o.gA)} (n=${o.nA})</span>
        <span><i class="avl-key down"></i>higher in ${escapeHtml(o.gB)} (n=${o.nB})</span>
        <span><i class="avl-key ns"></i>p adj ≥ ${this.PADJ_CUT}</span>
      </div>
      <div class="avl-tip" hidden></div>
    </div>`;
  },

  /** Per-mark hover readout — the plot is interactive, so it gets a tooltip. */
  _wireVolcano(host, rows, o) {
    const wrap = host.querySelector(".atlas-volcano");
    if (!wrap) return;
    const tip = wrap.querySelector(".avl-tip");
    const svg = wrap.querySelector("svg");
    const show = (e) => {
      const dot = e.target.closest(".avl-dot");
      if (!dot) return;
      const r = rows[+dot.dataset.i];
      if (!r) return;
      tip.innerHTML =
        `<b>${escapeHtml(r.nm)}</b>` +
        `<span>${escapeHtml(o.gA)} ${(r.ma * 100).toFixed(2)}% · ` +
        `${escapeHtml(o.gB)} ${(r.mb * 100).toFixed(2)}%</span>` +
        `<span>log2 ${r.lfc >= 0 ? "+" : ""}${r.lfc.toFixed(2)}</span>` +
        `<span>p ${_fmtP(r.p)} · p adj ${_fmtP(r.padj)}</span>`;
      tip.hidden = false;
      const wb = wrap.getBoundingClientRect(), db = dot.getBoundingClientRect();
      // Clamp inside the panel — the sidebar is narrow and a tooltip that
      // overflows it is clipped by the panel's own overflow-x:hidden.
      const x = Math.max(0, Math.min(wb.width - tip.offsetWidth,
        db.left - wb.left + db.width / 2 - tip.offsetWidth / 2));
      tip.style.left = `${x}px`;
      // Above the mark; below it when there is no room above (a mark at the
      // top, a pinned one always), so the readout never covers its own mark.
      const above = db.top - wb.top - tip.offsetHeight - 6;
      tip.style.top = `${above >= 0 ? above : db.bottom - wb.top + 6}px`;
    };
    svg.addEventListener("pointerover", show);
    svg.addEventListener("pointermove", show);
    svg.addEventListener("pointerleave", () => { tip.hidden = true; });
  },
});
