// PointillViz — region A vs B comparison.
// Triggered from the existing region panel via "Draw region B to compare".
// Renders:
//   - Cell-type bar chart (A vs B, ranked by |pctA-pctB|)
//   - Niche bar chart (dropdown to pick the niche column)
//   - Differential genes: the per-cell Wilcoxon rank-sum of Differential
//     Analysis on log1p(CP10K), BH-adjusted, over every gene detected in A or
//     B, + interactive volcano plot
//   - Obsm channel means (A vs B z-scores)
//   - Continuous obs (A vs B mean)
// The cell-type, niche and continuous bars and the genes come from the server
// (POST /api/region_compare, backend/region.py): the regions' cell indices,
// each with its shape when it has one, so an atlas comparison reads every cell
// of the regions whatever the level of detail drawn. A cell in both regions is
// counted in both. The obsm means are read in the browser.

// A/B series colour — read from the SAME tokens the CSS bars use
// (--cmp-a / --cmp-b in tokens.css), so a legend badge, a bar fill and a
// volcano point for one region can never be three different colours. Both
// tokens are deliberately theme-invariant: an encoding that changes hue with
// the theme is not an encoding. Pattern matches alluvial.js:1603 / sections.js.
const CMP_FALLBACK = { a: "#5B7BFF", b: "#ff7043" };

function cmpColor(which, alpha) {
  let hex = "";
  try {
    hex = getComputedStyle(document.body)
      .getPropertyValue(which === "a" ? "--cmp-a" : "--cmp-b").trim();
  } catch (_) { /* pre-boot */ }
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
    // Not a plain hex (unresolved, or an unexpected colour syntax): hand the
    // value straight back when it looks usable, else fall back.
    if (hex && alpha == null) return hex;
    hex = CMP_FALLBACK[which];
  }
  if (alpha == null) return hex;
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

// Volcano point colours — the single definition, shared with the Tools-tab
// launcher preview (frontend/js/toolpreviews.js) so the two never drift.
// upA/upB are ACCESSORS, not literals: they must resolve against the live
// tokens at paint time, not against whatever was in the sheet at script-parse
// time. toolpreviews.js reads them as plain properties and is unaffected.
const VOLCANO_COLORS = {
  neutralDark:  "rgba(100,100,120,0.5)",
  neutralLight: "rgba(160,160,175,0.5)",
  get upA() { return cmpColor("a", 0.85); },   // enriched in region A
  get upB() { return cmpColor("b", 0.85); },   // enriched in region B
};

// Match polygon.js: a rectangle/circle drag shorter than this is an
// accidental click, not a completed Region-II selection.
const MIN_COMPARE_SHAPE_DRAG_PX = 6;

const COMPARE = {
  active: false,
  // Region B drawing state mirrors POLYGON but writes to its own buffers
  drawingB: false,
  verticesB: [],          // data coords
  shapeModeB: "freehand", // snapshot of POLYGON.shapeMode for the active B drag
  _dragAnchorB: null,     // {sx, sy} screen-pixel anchor for rectangle/circle
  selectedB: null,        // Uint32Array
  selectedA: null,        // snapshot of POLYGON.selectedIndices at startDrawB
  _sourceA: null,         // "lasso" | "slab" — how Region A was produced

  // ---- Slab Region-B workflow ---------------------------------------------
  // An EXPLICIT phase, not a set of booleans, so it is always unambiguous
  // whether the slab sliders are editing Region A or Region B:
  //
  //   "idle"       normal slab behaviour; the sliders own the real volume.
  //   "drawing-b"  Region A is frozen in _slabA and the LIVE slab is Region
  //                B's working copy — every slider, axis reset, Reset-all and
  //                3D box drag edits B and only B.
  //   "open"       B is confirmed and the comparison panel is up; the slab is
  //                still suspended so A ∪ B stays visible.
  //
  // Leaving any non-idle phase runs exactly one restore (_restoreSlabA).
  slabPhase: "idle",
  _slabA: null,           // VIEWER.captureSlabState() taken before B begins
  _slabAIndices: null,    // Region A's canonical cells (same array as selectedA)
  _slabAOutline: null,    // the selection published before the comparison began
  _slabPreviewCount: 0,   // cells currently inside B, for the live readout
  _slabCountRaf: 0,       // coalesces the preview count to one frame
  // Survives _restoreSlabA() so close() can still tell a slab comparison
  // from a lasso one AFTER the restore has run. Cleared by close() itself.
  _slabSourceWasSlab: false,
  _slabConfirming: false, // between the confirm click and the panel opening

  // ---- Volume Region-B workflow -------------------------------------------
  // The same three phases as the slab workflow, for a Region A produced by the
  // 3D Volume tool. Kept as its own phase rather than folded into slabPhase
  // because the two are driven by different geometry (a star-shaped radial
  // volume vs. axis-aligned slab bounds) and must never be confused:
  //
  //   "idle"       normal 3D Volume behaviour; the one volume IS Region A.
  //   "drawing-b"  A is frozen (geometry + canonical indices) and VOLSEL is in
  //                its "placing-b" phase: exactly one free drag creates B, and
  //                every subsequent handle drag edits B and only B.
  //   "open"       B is confirmed and the comparison panel is up; both shapes
  //                are frozen (VOLSEL phase "locked").
  //
  // Leaving any non-idle phase runs exactly one restore (_restoreVolA).
  volPhase: "idle",
  _volAIndices: null,     // Region A's canonical cells (same array as selectedA)
  _volAOutline: null,     // the selection published before B began
  _volPreviewCount: 0,    // cells currently inside B, for the live readout
  // Survives _restoreVolA() so close() can still tell a volume comparison from
  // a lasso one AFTER the restore has run. Cleared by close() itself.
  _volSourceWasVolume: false,
  _volConfirming: false,  // between the confirm click and the panel opening
  // ---- the internal shape clipboard --------------------------------------
  // A PointillViz-private copy of a region's GEOMETRY. Nothing is written to
  // the system clipboard and navigator.clipboard is never touched — the
  // familiar shortcuts are only the trigger.
  _shapeClipboard: null,
  PASTE_OFFSET_PX: 26,      // visible nudge so a paste is obviously a paste

  // Which geometry owns Region B: "volume" (VOLSEL) or "projection" (POLYGON).
  // The phase, the action bar and the comparison itself are shared; only the
  // three calls that touch geometry branch on this.
  _volKind: null,
  // Each region's 2D shape ({kind: "polygon", points} in viewer coordinates),
  // or null when it has none (a slab, a volume, a 3D projection). Sent with the
  // indices so the server can read an atlas region at full detail.
  _geomA: null,
  _geomB: null,
  // The server's "groups" answer for the open comparison: each region's cells,
  // level counts and continuous means.
  _groups: null,
  // AbortControllers of the requests in flight, all cancelled together.
  _requests: new Set(),
  // The full gene table for the volcano, and the top genes of each side.
  _degAllResults: null,
  _degCache: new Map(),   // key "genes" → the top genes of each side
  _degSummary: null,      // the server's summary of the test
  // Bumped when a comparison opens or closes: an answer still on its way for an
  // earlier one finds it changed and leaves the cache and the panel alone.
  _degRun: 0,
  _degInFlight: null,     // the _degRun whose gene test is on its way
  _degNotMeasured: 0,     // genes neither region's sections measured
  // view: what is drawn; home: the view that holds every point, for the current
  // canvas size; atHome: no zoom or pan since then; size/box: the canvas's CSS
  // size and the wrap measurement it was fitted to (see _fitVolcano).
  _volcano: { view: null, home: null, atHome: true, data: null, drag: null, size: null, box: null },

  // Region comparison follows the canonical Lasso capability: data-space
  // point-in-polygon in 2D, current-camera screen projection in 3D.
  isAvailable(ctx) {
    const meta = ctx?.meta || VIEWER.meta;
    const fields = ctx?.fields || VIEWER.fields;
    const n = meta?.n_cells || 0;
    const mode = meta?.spatial?.mode;
    const hasXY = !!(n && fields?.x && fields?.y
      && fields.x.length === n && fields.y.length === n);
    if (!hasXY) return false;
    if (mode === "2d") return true;
    return !!(mode === "3d" && fields?.z && fields.z.length === n);
  },

  // Tools-tab entry point. Start the canonical Region-A Lasso workflow;
  // after A is completed, polygon.js injects the existing "Draw region B to
  // compare" action. No selection or comparison logic is duplicated here.
  openFromTools(ctx) {
    if (!this.isAvailable(ctx) || typeof POLYGON === "undefined") return false;
    // A completed old session cannot accept a new shape. Starting from the
    // launcher means beginning a fresh A/B comparison, so close that stale
    // result first; an already-armed session is simply brought forward.
    if (POLYGON.sessionActive && !POLYGON.drawingArmed) POLYGON.closeSession();
    if (!POLYGON.sessionActive) POLYGON.setActive(true);
    else POLYGON.openShapeMenu();
    return !!(POLYGON.sessionActive && POLYGON.drawingArmed);
  },

  init() {
    if (this._inited) return; this._inited = true;
    document.querySelector(".compare-close")?.addEventListener("click", () => this.close());
    document.querySelectorAll(".cmp-tab").forEach(t => {
      t.addEventListener("click", () => this.switchTab(t.dataset.ctab));
    });
    // Cmd/Ctrl+C and Cmd/Ctrl+V for a finished Region A. Its own listener
    // rather than a branch in the global shortcut handler, so preventDefault()
    // can be called ONLY when the key was actually consumed here — ordinary
    // text copy/paste anywhere in the UI is never disturbed.
    window.addEventListener("keydown", (e) => this._onCopyPasteKey(e));

    // Mouse handlers for region-B drawing
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (wrap) {
      wrap.addEventListener("mousedown", e => this._onMouseDown(e));
      window.addEventListener("mousemove", e => this._onMouseMove(e));
      window.addEventListener("mouseup",   e => this._onMouseUp(e));
    }
  },

  // Is the keyboard currently being used to edit text? Then the shortcut is
  // none of our business — including a plain selection inside a normal element,
  // which the user may well be about to copy.
  _isTextEditingTarget(e) {
    const t = e.target;
    if (t) {
      const tag = (t.tagName || "").toUpperCase();
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
      if (t.isContentEditable) return true;
      if (typeof t.closest === "function" && t.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']")) return true;
    }
    const sel = typeof window.getSelection === "function" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && String(sel).length) return true;
    return false;
  },

  _onCopyPasteKey(e) {
    // Key repeat must not produce a second copy or a second paste.
    if (e.repeat) return;
    // macOS uses Meta, Windows/Linux use Ctrl. Alt / AltGraph combinations are
    // somebody else's shortcut, never ours.
    const mod = e.metaKey || e.ctrlKey;
    if (!mod || e.altKey || e.getModifierState?.("AltGraph")) return;
    const k = (e.key || "").toLowerCase();
    if (k !== "c" && k !== "v") return;
    if (this._isTextEditingTarget(e)) return;
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    // preventDefault ONLY on the paths that really handled the key, so an
    // ignored shortcut still falls through to the browser untouched.
    if (k === "c") {
      if (this.copyRegionA()) e.preventDefault();
    } else if (this.pasteRegionB()) {
      e.preventDefault();
    }
  },

  // Called by polygon.js after region A is selected — injects a CTA button
  injectCompareCTA() {
    const region = document.getElementById("region-panel");
    if (!region) return;
    if (region.querySelector(".region-compare-cta")) return;
    const cta = document.createElement("button");
    cta.className = "region-compare-cta";
    cta.innerHTML = `<span class="material-symbols-outlined">compare</span><span>Draw region B to compare</span>`;
    // Bind on the dynamic button itself so this click can stop before app.js's
    // document-level outside-click handler. Otherwise startDrawB() opens the
    // shape menu and the SAME bubbling click immediately closes it again.
    cta.addEventListener("click", (event) => {
      event.stopPropagation();
      // A slab-derived Region A is compared by setting a SECOND volume with
      // the same sliders, not by drawing a polygon. Anything else keeps the
      // Lasso path.
      const src = (typeof POLYGON !== "undefined") ? POLYGON.selectionSource : null;
      if (src === "slab") {
        this.startSlabRegionB();
      } else if (src === "lasso" && typeof POLYGON !== "undefined" && POLYGON.shape) {
        // An editable projection shape follows the SAME frozen-A workflow as
        // the 3D volume: A is frozen, one drawing gesture makes B, and B stays
        // editable until confirmed.
        this.startProjectionRegionB();
      } else if (src === "volume") {
        // A 3D volume is compared against a SECOND 3D volume. Falling through
        // to the Lasso here would ask for a flat polygon against a region the
        // user selected as a solid, which does not match what is on screen.
        this.startVolumeRegionB();
      } else {
        this.startDrawB();
      }
    });
    // Appended: the CTA is the region panel's last child, after `#region-body`.
    region.appendChild(cta);
  },

  startDrawB() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    if (!POLYGON.selectedIndices || POLYGON.selectedIndices.length === 0) {
      // The app's own status surface, not window.alert(). This is a precondition
      // the user can satisfy in one step, so it takes the "warn" rail rather
      // than "err" — nothing failed, the second region simply has nothing to be
      // compared against yet.
      toast("Draw region A first (Lasso tool).", "warn");
      return;
    }
    // Snapshot A BEFORE we deactivate the lasso. POLYGON.setActive(false)
    // calls clear() which wipes BOTH selectedIndices AND vertices, so the
    // region-A polygon would otherwise vanish from screen.
    this.selectedA = POLYGON.selectedIndices;
    this._geomA = this._shapeOfA();
    this._geomB = null;
    const snapVerts = (POLYGON.vertices || []).map(v => v.slice());
    POLYGON.setActive(false);
    // Restore A's selection + vertices so the user keeps seeing region A
    // while drawing region B (orange) on top.
    POLYGON.selectedIndices = this.selectedA;
    POLYGON.vertices = snapVerts;
    POLYGON._renderSVG?.();
    // Region II must be drawn against the complete population. Temporarily
    // suspend the Region-I visibility mask; selectedA remains the authoritative
    // scientific membership and is combined with B after the second draw.
    VIEWER.setSelectionOutline?.(null);
    VIEWER._setActiveTool?.("compare");
    this.active = true;
    this.drawingB = false;
    this.verticesB = [];
    this.shapeModeB = POLYGON.shapeMode || "freehand";
    this._dragAnchorB = null;
    this.selectedB = null;
    // Disable deck pointer events, keep lasso button visually "off" so user
    // knows they're drawing region B instead of A.
    const c = document.getElementById("deck-canvas"); if (c) c.style.pointerEvents = "none";
    document.getElementById("btn-polygon")?.classList.remove("btn-primary");
    // Hide region A panel while drawing B
    document.getElementById("region-panel").style.display = "none";
    this._showB(""); // clear svg
    // Region II is a genuinely independent selection. Re-open the same
    // three-option menu used for Region I; its existing handlers update the
    // central POLYGON.shapeMode, which _onMouseDown snapshots for this B drag.
    POLYGON.openShapeMenu();
  },

  // ==========================================================================
  // Slab Region B — the same comparison, driven by the slab sliders.
  // ==========================================================================

  // Enter "drawing-b". Region A is frozen here and never written again until
  // the restore.
  startSlabRegionB() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (this.slabPhase !== "idle") return false;
    const a = POLYGON.selectedIndices;
    if (!a || !a.length) {
      toast("Analyze a volume first (Slab tab).", "warn");
      return false;
    }
    // --- the complete Region-A snapshot ------------------------------------
    this.selectedA = a;                       // canonical indices, shared array
    this._geomA = this._shapeOfA();
    this._geomB = null;                       // a slab has no 2D shape
    this._slabAIndices = a;
    this._sourceA = "slab";
    // Sticky: _restoreSlabA() clears _sourceA, but close() still has to know
    // afterwards that this was a SLAB comparison so it can skip the Lasso
    // teardown that would delete the freshly restored Region A. Cleared by
    // close() itself, once it has branched.
    this._slabSourceWasSlab = true;
    this._slabA = VIEWER.captureSlabState();  // bounds, extents, mode, depth
    this._slabAOutline = a;                   // what was published before B
    this.selectedB = null;
    this._slabPreviewCount = 0;
    this.slabPhase = "drawing-b";
    this.active = true;                       // keeps the suspension honoured

    // --- the slab now describes B, and really filters ----------------------
    // Deliberately NOT suspended. Region B is defined as "the cells currently
    // shown", so the slab has to keep working as a genuine visibility filter:
    // narrowing it must actually remove cells from the view, and the viewer's
    // existing hard-visibility path then keeps those cells out of the deck.gl
    // layer entirely rather than leaving transparent geometry behind.
    // Starting fully open means everything is visible at entry — A coloured,
    // the rest grey. B is never intersected with A: A's bounds live only in
    // the snapshot and take part in no test from here on.
    VIEWER.openSlabToFullExtent?.();
    // Region A stays visible as a coloured REFERENCE only. The shared spatial
    // selection path already draws exactly this: A keeps the RGB of whatever
    // paint is active, every other cell keeps a visible alpha and only its RGB
    // becomes NEUTRAL_CONTEXT_RGB (_lassoGreysUnselected in viewer.js). No
    // second colour logic, and VIEWER.paintFn is never touched.
    VIEWER.setSelectionOutline?.(this.selectedA);
    // The region summary belongs to A and would be misread as B's.
    const rp = document.getElementById("region-panel");
    if (rp) rp.style.display = "none";
    // Counted once, NOW, so the banner shows the real number the moment the
    // mode opens instead of 0 until the first slider move.
    this._slabPreviewCount = this._countInsideConfiguredSlab();
    this._refreshSlabCompareUI();
    return true;
  },

  // Live, cheap preview while the sliders move: a COUNT only. No summary, no
  // differential expression, no request — those wait for the confirmation.
  // Coalesced to ONE animation frame. A slider drag or a 3D box-handle drag
  // fires many events per frame; the O(n) count therefore runs at most once
  // per frame, and no summary, differential expression or request runs at all.
  onSlabRegionBChanged() {
    if (this.slabPhase !== "drawing-b") return;
    if (this._slabCountRaf) return;
    this._slabCountRaf = requestAnimationFrame(() => {
      this._slabCountRaf = 0;
      if (this.slabPhase !== "drawing-b") return;
      this._slabPreviewCount = this._countInsideConfiguredSlab();
      this._refreshSlabCompareUI();
    });
  },

  _countInsideConfiguredSlab() {
    const n = VIEWER.meta?.n_cells || 0;
    let c = 0;
    for (let i = 0; i < n; i++) if (VIEWER._cellInsideConfiguredSlab(i)) c++;
    return c;
  },

  // Confirm B: resolve its canonical cells and hand A and B to the EXISTING
  // comparison path — same panel, same tabs, same statistics.
  confirmSlabRegionB() {
    if (this.slabPhase !== "drawing-b") return false;
    const n = VIEWER.meta?.n_cells || 0;
    const sel = [];
    // The configured-bounds test, NOT the suspended one: the specimen is
    // deliberately unclipped right now, and B is the volume the sliders
    // describe. Region A's bounds are in the snapshot and play no part, so B
    // is never intersected with A.
    for (let i = 0; i < n; i++) if (VIEWER._cellInsideConfiguredSlab(i)) sel.push(i);
    if (!sel.length) {
      // An empty B must not destroy A — stay in "drawing-b" so the user can
      // widen the volume or cancel.
      toast("Region B is empty. Widen the volume or cancel.", "warn");
      return false;
    }
    this.selectedB = new Uint32Array(sel);
    this._geomB = null;                       // a slab has no 2D shape
    // "open" is what locks the sliders and the 3D box (VIEWER._slabEditingLocked),
    // so B is frozen from this point on.
    this.slabPhase = "open";
    this._slabConfirming = true;
    this._refreshSlabCompareUI();            // shows "Preparing comparison…"

    // Display A ∪ B through the existing union path; overlap is deduplicated
    // for DISPLAY only, exactly as the Lasso path does. The statistics keep
    // the established convention: selectedA and selectedB are passed to the
    // panels as they are, so a cell in both is counted in both.
    const unionMask = new Uint8Array(n);
    let unionCount = 0;
    for (const group of [this.selectedA, this.selectedB]) {
      if (!group) continue;
      for (let k = 0; k < group.length; k++) {
        const idx = group[k];
        if (idx < n && !unionMask[idx]) { unionMask[idx] = 1; unionCount++; }
      }
    }
    const union = new Uint32Array(unionCount);
    for (let i = 0, k = 0; i < n; i++) if (unionMask[i]) union[k++] = i;
    VIEWER.setSelectionOutline?.(union);

    try {
      this._openCompare();
    } catch (err) {
      console.error("Region B comparison failed", err);
      this._slabConfirming = false;
      this.cancelSlabRegionB();
      if (typeof toast === "function") {
        toast("The comparison could not be computed. Region A was restored.", "err");
      }
      return false;
    }
    this._slabConfirming = false;
    this._refreshSlabCompareUI();
    return true;
  },

  // Cancel from "drawing-b" — restore A and stay where the user was.
  //
  // Scoped to that ONE phase on purpose. Once the comparison window is open the
  // regions are confirmed and frozen, and ending the workflow is close()'s job;
  // cancelling from here would restore Region A underneath a panel still
  // showing the A/B result. Guarding the action as well as hiding the button
  // keeps the two from disagreeing if either ever gets out of step.
  cancelSlabRegionB() {
    if (this.slabPhase !== "drawing-b") return false;
    this._restoreSlabA();
    return true;
  },

  // THE restore. Idempotent by construction: it early-returns once the phase
  // is back to idle, so however many close/teardown paths fire, the state can
  // only be rebuilt once.
  _restoreSlabA() {
    if (this.slabPhase === "idle") return;
    const snap = this._slabA;
    const outline = this._slabAOutline;
    // Phase first: everything below is now plain restoration, and a re-entrant
    // call from any of it is a no-op.
    this.slabPhase = "idle";
    this.active = false;
    this.selectedB = null;
    this._slabPreviewCount = 0;
    this._slabConfirming = false;
    if (this._slabCountRaf) { cancelAnimationFrame(this._slabCountRaf); this._slabCountRaf = 0; }
    this._sourceA = null;
    this._slabA = null;
    this._slabAIndices = null;
    this._slabAOutline = null;

    // applySlabState refuses a snapshot from a different dataset, which is what
    // makes a dataset switch or an atlas recomposition safe here.
    VIEWER.applySlabState?.(snap);
    // Region A's publication as it was before the comparison began.
    if (outline) VIEWER.setSelectionOutline?.(outline);
    // Region A never moved; clear any stale notice as part of the restore so
    // A never comes back wearing a false "Analyze again".
    if (typeof POLYGON !== "undefined") POLYGON.setRegionStale?.(false);
    const rp = document.getElementById("region-panel");
    if (rp && outline) rp.style.display = "";
    this._refreshSlabCompareUI();
  },

  // One hook the Slab tab registers, so the banner, the live count and the
  // Confirm/Cancel buttons all reflect the phase without this module reaching
  // into that tab's DOM.
  _refreshSlabCompareUI() {
    if (typeof VIEWER !== "undefined") VIEWER._slabCompareRefresh?.();
  },

  // ==========================================================================
  // Volume Region B — the same comparison, driven by a second 3D volume.
  // ==========================================================================
  // VOLSEL owns both shapes and the placement phase; this module owns the
  // comparison. No selection maths, no statistics and no panel are duplicated
  // here: B's canonical indices arrive from VOLSEL and go into the SAME
  // _openCompare() path the Lasso and Slab workflows use.

  // Enter "drawing-b". Region A is frozen here — geometry, deformations and
  // canonical indices — and never written again until the restore.
  startVolumeRegionB() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (this.volPhase !== "idle") return false;
    if (typeof VOLSEL === "undefined") return false;
    const a = POLYGON.selectedIndices;
    if (!a || !a.length) {
      toast("Select a volume first (3D Volume tool).", "warn");
      return false;
    }
    // VOLSEL refuses if there is no live volume to freeze, which keeps the
    // published indices and the shape on screen from drifting apart.
    if (!VOLSEL.beginRegionB()) {
      toast("Region A's volume is no longer available.", "warn");
      return false;
    }
    // --- the complete Region-A snapshot ------------------------------------
    this.selectedA = a;                       // canonical indices, shared array
    this._geomA = this._shapeOfA();
    this._geomB = null;
    this._volAIndices = a;
    this._volAOutline = a;                    // what was published before B
    this._sourceA = "volume";
    this._volKind = "volume";
    this._volSourceWasVolume = true;          // sticky; see close()
    this.selectedB = null;
    this._volPreviewCount = 0;
    this._volConfirming = false;
    this.volPhase = "drawing-b";
    this.active = true;

    // Region A stays visible as a coloured REFERENCE only, through the same
    // shared spatial selection path the slab workflow uses: A keeps the RGB of
    // whatever paint is active and every other cell keeps a visible alpha with
    // a neutral RGB. No second colour logic, and VIEWER.paintFn is untouched.
    VIEWER.setSelectionOutline?.(this.selectedA);
    // The region summary belongs to A and would be misread as B's.
    const rp = document.getElementById("region-panel");
    if (rp) rp.style.display = "none";
    this._refreshVolCompareUI();
    return true;
  },

  // Called by VOLSEL._commit() on POINTERUP only — after B is first dragged
  // out and after each move / radius / axis / sculpt edit. Never from
  // pointermove, so no membership pass and no analysis runs during a drag.
  // Updates the preview count and nothing else; the comparison window is not
  // opened or reopened here.
  onVolumeRegionBChanged(indices) {
    if (this.volPhase !== "drawing-b") return;
    this.selectedB = (indices && indices.length) ? indices : null;
    this._volPreviewCount = indices ? indices.length : 0;
    this._refreshVolCompareUI();
  },

  // Confirm B: freeze it and hand A and B to the EXISTING comparison path —
  // same panel, same tabs, same statistics.
  confirmVolumeRegionB() {
    if (this.volPhase !== "drawing-b") return false;
    if (this._volKind !== "projection" && typeof VOLSEL === "undefined") return false;
    // Resolved from the live shape rather than trusted from the cached preview,
    // so what is confirmed is exactly what is on screen. Region A plays no part
    // in the test, so B is never intersected with A.
    const sel = (this._volKind === "projection")
      ? (POLYGON.shape ? POLYGON._selectIndices() : null)
      : (VOLSEL.vol ? VOLSEL.membership() : null);
    if (!sel || !sel.length) {
      // An empty B must not destroy A — stay in "drawing-b" so the user can
      // widen the volume, move it, or cancel.
      toast("Region B is empty. Move or widen the volume, or cancel.", "warn");
      return false;
    }
    this.selectedB = sel;
    // B's shape: the live projection contour _selectIndices() just tested; a
    // 3D volume has none.
    this._geomB = (this._volKind === "projection" && typeof POLYGON.geometryOf === "function")
      ? POLYGON.geometryOf(POLYGON.vertices) : null;
    this.volPhase = "open";
    // Freeze whichever geometry produced B: no handles, no second shape.
    if (this._volKind === "projection") POLYGON.freezeForComparison();
    else VOLSEL.freezeForComparison();
    this._volConfirming = true;
    this._refreshVolCompareUI();              // shows "Preparing comparison…"

    // Display A ∪ B through the existing union path; overlap is deduplicated
    // for DISPLAY only, exactly as the Lasso and Slab paths do. The statistics
    // keep the established convention: selectedA and selectedB are passed to
    // the panels as they are, so a cell in both is counted in both.
    const n = VIEWER.meta?.n_cells || 0;
    const unionMask = new Uint8Array(n);
    let unionCount = 0;
    for (const group of [this.selectedA, this.selectedB]) {
      if (!group) continue;
      for (let k = 0; k < group.length; k++) {
        const idx = group[k];
        if (idx < n && !unionMask[idx]) { unionMask[idx] = 1; unionCount++; }
      }
    }
    const union = new Uint32Array(unionCount);
    for (let i = 0, k = 0; i < n; i++) if (unionMask[i]) union[k++] = i;
    VIEWER.setSelectionOutline?.(union);

    try {
      this._openCompare();
    } catch (err) {
      console.error("Region B comparison failed", err);
      this._volConfirming = false;
      this._restoreVolA();
      if (typeof toast === "function") {
        toast("The comparison could not be computed. Region A was restored.", "err");
      }
      return false;
    }
    this._volConfirming = false;
    this._refreshVolCompareUI();
    return true;
  },

  // Cancel from "drawing-b" — discard ONLY B and stay where the user was.
  // Scoped to that one phase for the same reason as the slab workflow: once
  // the comparison window is open the regions are confirmed and ending the
  // workflow is close()'s job.
  cancelVolumeRegionB() {
    if (this.volPhase !== "drawing-b") return false;
    this._restoreVolA();
    return true;
  },

  // THE restore. Idempotent by construction: it early-returns once the phase
  // is back to idle, so however many teardown paths fire, the state can only
  // be rebuilt once. Region A was never mutated while B existed, so this puts
  // back the identical shape, membership and summary.
  _restoreVolA() {
    if (this.volPhase === "idle") return;
    const outline = this._volAOutline;
    // Phase first: everything below is now plain restoration, and a re-entrant
    // call from any of it is a no-op.
    this.volPhase = "idle";
    this.active = false;
    this.selectedB = null;
    this._volPreviewCount = 0;
    this._volConfirming = false;
    this._sourceA = null;
    this._volAIndices = null;
    this._volAOutline = null;

    // Give the geometry back to VOLSEL. The two calls cover the two phases this
    // restore can be reached from and each is a no-op in the other's case:
    // endComparison() unlocks after "open", cancelRegionB() drops a Region B
    // that was still being drawn. Either way A becomes the live volume again.
    if (this._volKind === "projection") {
      if (typeof POLYGON !== "undefined") {
        POLYGON.endComparison?.();
        POLYGON.cancelRegionB?.();
      }
    } else if (typeof VOLSEL !== "undefined") {
      VOLSEL.endComparison?.();
      VOLSEL.cancelRegionB?.();
    }
    this._volKind = null;
    // Region A's publication as it was before the comparison began.
    if (outline) VIEWER.setSelectionOutline?.(outline);
    // A never moved; clear any stale notice so it cannot come back wearing a
    // false "Analyze again".
    if (typeof POLYGON !== "undefined") POLYGON.setRegionStale?.(false);
    const rp = document.getElementById("region-panel");
    if (rp && outline) rp.style.display = "";
    this._refreshVolCompareUI();
  },

  // ==========================================================================
  // Projection Region B — the same comparison, driven by a second drawn shape.
  // ==========================================================================
  // Shares every piece of the volume workflow: the same phase, the same action
  // bar, the same _openCompare(). Only who owns the geometry differs, so this
  // adds no second comparison implementation and no second statistic.

  startProjectionRegionB() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (this.volPhase !== "idle") return false;
    if (typeof POLYGON === "undefined") return false;
    const a = POLYGON.selectedIndices;
    if (!a || !a.length) { toast("Draw region A first (Lasso tool).", "warn"); return false; }
    // A's shape is read before beginRegionB() makes the live contour B's.
    const geomA = this._shapeOfA();
    if (!POLYGON.beginRegionB()) { toast("Region A is no longer available.", "warn"); return false; }
    this.selectedA = a;
    this._geomA = geomA;
    this._geomB = null;
    this._volAIndices = a;
    this._volAOutline = a;
    this._sourceA = "lasso";
    this._volSourceWasVolume = true;      // sticky: close() must not tear A down
    this._volKind = "projection";
    this.selectedB = null;
    this._volPreviewCount = 0;
    this._volConfirming = false;
    this.volPhase = "drawing-b";
    this.active = true;
    // Region A stays visible as a coloured reference through the shared path.
    VIEWER.setSelectionOutline?.(this.selectedA);
    const rp = document.getElementById("region-panel");
    if (rp) rp.style.display = "none";
    this._refreshVolCompareUI();
    return true;
  },

  // Called by POLYGON on POINTER-UP only — after B is first drawn and after
  // each move / resize / corner / deform edit. Never during a drag.
  onProjectionRegionBChanged(indices) { this.onVolumeRegionBChanged(indices); },

  // Dataset switch / atlas recomposition. Both volumes and B's cell indices
  // address a universe that no longer exists, so the draft is DISCARDED rather
  // than restored: re-publishing A's stale indices here is exactly what must
  // not happen. The selection teardown belongs to the dataset switch itself
  // (POLYGON.closeSession), and VOLSEL drops the geometry in its own reset.
  discardVolumeRegionB() {
    if (this.volPhase === "idle") { this._refreshVolCompareUI(); return; }
    this.volPhase = "idle";
    this.active = false;
    this.selectedB = null;
    this._volPreviewCount = 0;
    this._volConfirming = false;
    this._sourceA = null;
    this._volAIndices = null;
    this._volAOutline = null;
    this._volSourceWasVolume = false;
    this._volKind = null;
    this._shapeClipboard = null;          // belongs to the old dataset
    this._refreshVolCompareUI();          // removes the bar
  },

  // ==========================================================================
  // Copy / paste a finished Region A
  // ==========================================================================
  // Purely a shortcut onto the EXISTING workflow: paste calls the same
  // startProjectionRegionB / startVolumeRegionB that "Draw region B to
  // compare" calls, so freezing A, registering B, the action bar, the counts,
  // Compare, Cancel and the teardown are all the ones already in place.

  // Copy is offered only for a genuinely finished Region A.
  copyRegionA() {
    if (this.volPhase !== "idle") return false;
    const src = (typeof POLYGON !== "undefined") ? POLYGON.selectionSource : null;
    let copy = null;
    if (src === "volume" && typeof VOLSEL !== "undefined") copy = VOLSEL.getShapeCopy?.();
    else if (src === "lasso" && typeof POLYGON !== "undefined") copy = POLYGON.getShapeCopy?.();
    if (!copy) return false;
    if (!POLYGON.selectedIndices || !POLYGON.selectedIndices.length) return false;
    // Tagged with the dataset it came from, so a copy can never be pasted into
    // a different cell universe (see _clipboardUsable).
    copy.datasetKey = VIEWER.meta?.name || null;
    this._shapeClipboard = copy;
    if (typeof toast === "function") toast("Region A copied", "ok");
    return true;
  },

  _clipboardUsable() {
    const c = this._shapeClipboard;
    if (!c) return false;
    if (c.datasetKey !== (VIEWER.meta?.name || null)) return false;
    const src = (typeof POLYGON !== "undefined") ? POLYGON.selectionSource : null;
    // The copy has to match the geometry the current Region A is made of;
    // pasting a sphere into a projection session (or the reverse) is refused.
    if (c.source !== src) return false;
    if (!POLYGON.selectedIndices || !POLYGON.selectedIndices.length) return false;
    return true;
  },

  // Where to put the pasted region: a small screen-space nudge, flipped or
  // shrunk if the preferred direction would drop it off the edge of the
  // viewer, so its centre and handles always stay reachable.
  _pasteOffsetFor(centreScreen) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const w = wrap?.clientWidth || 800, h = wrap?.clientHeight || 600;
    const M = 48, D = this.PASTE_OFFSET_PX;
    for (const [dx, dy] of [[D, D], [-D, D], [D, -D], [-D, -D]]) {
      const x = centreScreen[0] + dx, y = centreScreen[1] + dy;
      if (x >= M && x <= w - M && y >= M && y <= h - M) return [dx, dy];
    }
    return [D * 0.5, D * 0.5];
  },

  // Paste. Starts the ORDINARY Region-B mode, then installs the copied
  // geometry instead of waiting for a drawing gesture. It deliberately does
  // NOT open the comparison — that stays the "Compare regions" button's job.
  pasteRegionB() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    // A Region B that already exists is never silently replaced, and a second
    // paste can never produce a third region.
    if (this.volPhase !== "idle") {
      if (typeof toast === "function") toast("Region B already exists", "warn");
      return false;
    }
    if (!this._clipboardUsable()) return false;
    const c = this._shapeClipboard;

    // Where is the copy on screen right now? Needed before B mode starts,
    // while the geometry modules still hold Region A.
    let centreScreen = null;
    if (c.source === "volume") {
      centreScreen = VOLSEL._proj?.(c.vol.centre);
    } else {
      const sh = c.shape;
      const cen = POLYGON._centroid(sh.kind === "circle" ? [sh.c] : sh.pts);
      centreScreen = POLYGON._proj(cen);
    }
    if (!centreScreen || !centreScreen.every(Number.isFinite)) return false;
    const [dx, dy] = this._pasteOffsetFor(centreScreen);

    // THE canonical entry point — the same one the CTA button uses.
    const started = (c.source === "volume")
      ? this.startVolumeRegionB()
      : this.startProjectionRegionB();
    if (!started) return false;

    const owner = (c.source === "volume") ? VOLSEL : POLYGON;
    if (!owner.pasteRegionB(c, dx, dy)) {
      // Could not place it: unwind through the existing restore so Region A
      // comes back exactly, rather than leaving a half-entered B mode.
      this._restoreVolA();
      return false;
    }
    // The existing membership / count path, exactly as a drawn B uses.
    const idx = (c.source === "volume") ? VOLSEL.membership() : POLYGON._selectIndices();
    this.onVolumeRegionBChanged(idx);
    if (typeof toast === "function") {
      toast("Region B pasted — move or edit it, then compare regions.", "ok");
    }
    return true;
  },

  // A copy describes geometry in one dataset's coordinate space and cell
  // universe; a dataset switch or an atlas recomposition invalidates it.
  clearShapeClipboard() { this._shapeClipboard = null; },

  // ---- the Region-B action bar -------------------------------------------
  // Built lazily over the viewer, next to where the drawing happens, so it is
  // unmistakable that Region B is what is being created. Created and torn down
  // here alone; nothing else writes to it.
  _refreshVolCompareUI() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return;
    let bar = document.getElementById("volsel-compare-bar");
    if (this.volPhase !== "drawing-b") { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement("div");
      bar.id = "volsel-compare-bar";
      bar.innerHTML =
        `<div class="volsel-cmp-title">` +
          `<span class="material-symbols-outlined">compare</span>` +
          `<span>Drawing <b>Region B</b> — Region A is frozen</span>` +
        `</div>` +
        `<div class="volsel-cmp-hint"></div>` +
        `<div class="volsel-cmp-actions">` +
          `<button type="button" class="btn btn-primary volsel-cmp-confirm">Compare regions</button>` +
          `<button type="button" class="btn volsel-cmp-cancel">Cancel</button>` +
        `</div>`;
      bar.querySelector(".volsel-cmp-confirm").addEventListener("click", (e) => {
        e.stopPropagation();
        this.confirmVolumeRegionB();
      });
      bar.querySelector(".volsel-cmp-cancel").addEventListener("click", (e) => {
        e.stopPropagation();
        this.cancelVolumeRegionB();
      });
      wrap.appendChild(bar);
    }
    const hint = bar.querySelector(".volsel-cmp-hint");
    const confirm = bar.querySelector(".volsel-cmp-confirm");
    if (!hint || !confirm) return;
    const n = this._volPreviewCount;
    const aN = this.selectedA ? this.selectedA.length : 0;
    if (this._volConfirming) {
      hint.textContent = "Preparing comparison…";
    } else if (!n) {
      hint.textContent = "Drag anywhere in the view to place Region B’s volume.";
    } else {
      hint.textContent = `Region A: ${aN.toLocaleString()} cells · Region B: ${n.toLocaleString()} cells`;
    }
    confirm.disabled = !n || this._volConfirming;
  },

  cancelDrawB() {
    // The slab workflow shares this exit: the tool mutex (viewer.js) and any
    // other caller that cancels a comparison in progress lands here, and a
    // slab-phase comparison must restore Region A just the same.
    if (this.slabPhase !== "idle") { this._restoreSlabA(); return; }
    // Same for the volume workflow: the tool mutex and every other caller that
    // cancels a comparison in progress lands here, and a volume-phase
    // comparison must restore Region A just the same.
    if (this.volPhase !== "idle") { this._restoreVolA(); return; }
    if (!this.active && !this.drawingB) return;
    this.active = false;
    this.drawingB = false;
    this.verticesB = [];
    this._dragAnchorB = null;
    this.selectedB = null;
    POLYGON.closeShapeMenu(false);
    const c = document.getElementById("deck-canvas"); if (c) c.style.pointerEvents = "";
    this._showB("");
    // Cancelling Region II returns to the completed Region-I state.
    VIEWER.setSelectionOutline?.(this.selectedA);
    if (VIEWER._activeTool === "compare") VIEWER._activeTool = null;
  },

  close() {
    const popup = document.getElementById("compare-popup");
    if (popup) popup.style.display = "none";
    this.active = false;
    this._unobserveVolcano();
    // Closing the comparison window is the end of the workflow, so Region A's
    // volume comes back exactly. Docking, undocking or dragging the panel does
    // NOT reach here — those are PANEL_INTERACTIONS/DOCKABLE_PANELS moves that
    // never call close() — so A is not restored early.
    // Branch BEFORE the restore clears the marker: a slab comparison must keep
    // the Region A it is about to restore, a lasso comparison keeps its
    // existing full teardown.
    const wasSlab = this._slabSourceWasSlab;
    const wasVolume = this._volSourceWasVolume;
    this._restoreSlabA();
    this._restoreVolA();
    this._slabSourceWasSlab = false;
    this._volSourceWasVolume = false;
    this.drawingB = false;
    this.selectedA = null;
    this.selectedB = null;
    this._geomA = null;
    this._geomB = null;
    this.verticesB = [];
    this._dragAnchorB = null;
    POLYGON.closeShapeMenu(false);
    this._abortRequests();
    this._groups = null;
    this._degAllResults = null;
    this._degSummary = null;
    this._degCache.clear();
    this._degRun++;
    this._showB("");
    const c = document.getElementById("deck-canvas");
    if (c) c.style.pointerEvents = "";
    if (VIEWER._activeTool === "compare") VIEWER._activeTool = null;
    // Closing the comparison window ends the complete A/B workflow.
    //
    // For a LASSO comparison Region A is owned by POLYGON, so its canonical
    // session teardown removes the first outline, the selected-cell highlight
    // and the region summary.
    //
    // For a SLAB comparison that teardown would delete the Region A that
    // _restoreSlabA() has just put back, leaving the user with a restored
    // volume and no selection in it. The whole point of closing a slab
    // comparison is to RETURN to Region A, so the teardown is skipped and the
    // restored publication stands.
    // A VOLUME comparison is the same case as a slab one: _restoreVolA() has
    // just put Region A's volume and its publication back, and the Lasso
    // teardown would delete exactly that.
    if (!wasSlab && !wasVolume) POLYGON.closeSession();
  },

  switchTab(name) {
    // A tab this dataset does not offer is never activated — otherwise the
    // popup could end up showing an "active" panel that the stylesheet keeps
    // hidden, i.e. an empty window. Falls back to the first tab on offer.
    const target = document.querySelector(`.cmp-tab[data-ctab="${name}"]`);
    if (target && target.hidden) {
      const fallback = this._firstVisibleTab();
      if (!fallback || fallback === name) return;
      name = fallback;
    }
    document.querySelectorAll(".cmp-tab").forEach(t => t.classList.toggle("active", t.dataset.ctab === name));
    document.querySelectorAll(".cmp-panel").forEach(p => p.classList.toggle("active", p.id === `cmp-panel-${name}`));
    if (name === "diffgenes") this._renderDiffGenes();
  },

  // ---- mouse handlers for region B drawing ---------------------------------
  _onMouseDown(e) {
    if (!this.active || VIEWER._activeTool !== "compare") return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    const mode = POLYGON.shapeMode;
    this.shapeModeB = ["freehand", "rectangle", "circle"].includes(mode) ? mode : "freehand";
    this.drawingB = true;
    if (this.shapeModeB === "freehand") {
      const p = VIEWER.unprojectToData(sx, sy);
      if (!p) { this.drawingB = false; return; }
      this.verticesB = [[p[0], p[1]]];
    } else {
      this._dragAnchorB = { sx, sy };
      this.verticesB = [];
    }
    POLYGON.closeShapeMenu(false);
    e.preventDefault(); e.stopPropagation();
  },
  _onMouseMove(e) {
    if (!this.drawingB || VIEWER._activeTool !== "compare") return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (this.shapeModeB === "freehand") {
      const last = this.verticesB[this.verticesB.length - 1];
      const lastScreen = VIEWER.projectToScreen(last[0], last[1]);
      if (lastScreen && Math.hypot(sx - lastScreen[0], sy - lastScreen[1]) < 4) return;
      const p = VIEWER.unprojectToData(sx, sy);
      if (!p) return;
      this.verticesB.push([p[0], p[1]]);
      this._renderBSVG();
    } else {
      this._updateShapeDragB(sx, sy);
    }
  },
  _onMouseUp(e) {
    if (!this.drawingB || VIEWER._activeTool !== "compare") return;
    this.drawingB = false;
    if (this.shapeModeB !== "freehand") {
      const wrap = document.getElementById("viewer-canvas-wrap");
      const r = wrap.getBoundingClientRect();
      const sx = e.clientX - r.left, sy = e.clientY - r.top;
      // Rebuild once at the exact release point so even a fast down→up
      // produces the intended final rectangle/circle.
      this._updateShapeDragB(sx, sy);
      const a = this._dragAnchorB;
      const dragPx = a ? Math.hypot(sx - a.sx, sy - a.sy) : 0;
      this._dragAnchorB = null;
      if (dragPx < MIN_COMPARE_SHAPE_DRAG_PX) {
        this.verticesB = [];
        this._renderBSVG();
        return;
      }
    }
    if (this.verticesB.length < 3) { this.verticesB = []; this._renderBSVG(); return; }
    this._renderBSVG();
    // A throw anywhere in here would otherwise leave the workflow half-open
    // with the slab still suspended. Ending it through the ordinary Cancel
    // path restores the configured volume and Region A.
    try {
      this._selectB();
      this._openCompare();
    } catch (err) {
      console.error("Region B selection failed", err);
      this.cancelDrawB();
      if (typeof toast === "function") {
        toast("Region B could not be computed. The previous view was restored.", "err");
      }
    }
  },
  _renderBSVG() {
    const line = document.getElementById("lasso-line-b");
    const poly = document.getElementById("lasso-poly-b");
    if (!line || !poly) return;
    const pts = this.verticesB.map(([x, y]) => {
      const s = VIEWER.projectToScreen(x, y);
      return s ? [s[0], s[1]] : [0, 0];
    });
    const ptStr = pts.map(p => `${p[0]},${p[1]}`).join(" ");
    if (this.drawingB && this.shapeModeB === "freehand") {
      line.setAttribute("points", ptStr); poly.setAttribute("points", "");
    } else if (pts.length >= 3) {
      line.setAttribute("points", ""); poly.setAttribute("points", ptStr);
    } else {
      line.setAttribute("points", ""); poly.setAttribute("points", "");
    }
  },
  // Region-II counterpart of POLYGON._updateShapeDrag. Geometry is created in
  // screen space so a rectangle stays screen-aligned and a circle stays round,
  // then stored in data coordinates so it remains aligned after resize/zoom.
  _updateShapeDragB(sx, sy) {
    const a = this._dragAnchorB;
    if (!a) return;
    let screenPts;
    if (this.shapeModeB === "rectangle") {
      screenPts = [[a.sx, a.sy], [sx, a.sy], [sx, sy], [a.sx, sy]];
    } else if (this.shapeModeB === "circle") {
      const radius = Math.hypot(sx - a.sx, sy - a.sy);
      const n = Math.max(24, Math.min(64, Math.round((2 * Math.PI * radius) / 8)));
      screenPts = [];
      for (let i = 0; i < n; i++) {
        const angle = (i / n) * 2 * Math.PI;
        screenPts.push([
          a.sx + radius * Math.cos(angle),
          a.sy + radius * Math.sin(angle),
        ]);
      }
    } else {
      return;
    }
    this.verticesB = screenPts.map(([px, py]) => {
      const p = VIEWER.unprojectToData(px, py);
      return [p[0], p[1]];
    });
    this._renderBSVG();
  },
  _showB(text) {
    document.getElementById("lasso-line-b")?.setAttribute("points", "");
    document.getElementById("lasso-poly-b")?.setAttribute("points", "");
  },
  _selectB() {
    const n = VIEWER.meta.n_cells;
    const sel = [];
    const verts = this.verticesB;
    if (VIEWER.view3D) {
      // Match POLYGON._select exactly: the Region-II outline lives on the
      // Z=0 drawing plane, but membership is evaluated in the current screen
      // projection. This intentionally selects every visible-depth cell whose
      // projected centre lies inside the outline; it is not a 3D volume ROI.
      const screenPts = verts.map(([x, y]) => {
        const s = VIEWER.projectToScreen(x, y);
        return s ? [s[0], s[1]] : [0, 0];
      });
      const zs = VIEWER.fields.z;
      for (let i = 0; i < n; i++) {
        if (!VIEWER.isCellInsideActiveSlabSelection(i)) continue;
        const s = VIEWER.projectToScreen(
          VIEWER.fields.x[i], VIEWER.fields.y[i], zs ? zs[i] : 0,
        );
        if (s && pointInPolygon(s[0], s[1], screenPts)) sel.push(i);
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (pointInPolygon(VIEWER.fields.x[i], VIEWER.fields.y[i], verts)) sel.push(i);
      }
    }
    this.selectedB = new Uint32Array(sel);
    // B's shape, when the test above was the 2D one on the data plane.
    this._geomB = (typeof POLYGON !== "undefined" && typeof POLYGON.geometryOf === "function")
      ? POLYGON.geometryOf(verts) : null;
    // Display the union A ∪ B after the second selection. Use a compact typed
    // membership pass so overlapping regions never duplicate cell indices.
    const unionMask = new Uint8Array(n);
    let unionCount = 0;
    for (const group of [this.selectedA, this.selectedB]) {
      if (!group) continue;
      for (let k = 0; k < group.length; k++) {
        const idx = group[k];
        if (idx < n && !unionMask[idx]) { unionMask[idx] = 1; unionCount++; }
      }
    }
    const union = new Uint32Array(unionCount);
    for (let i = 0, k = 0; i < n; i++) if (unionMask[i]) union[k++] = i;
    VIEWER.setSelectionOutline?.(union);
  },

  // ---- popup orchestration -------------------------------------------------
  _openCompare() {
    const popup = document.getElementById("compare-popup"); if (!popup) return;
    popup.style.display = "";
    // A new comparison: nothing of an earlier one may be shown for it, and its
    // requests still on their way are cancelled.
    this._abortRequests();
    this._degRun++;
    this._degCache.clear();
    this._degAllResults = null;
    this._degSummary = null;
    this._groups = null;
    const a = this.selectedA || new Uint32Array();
    const b = this.selectedB || new Uint32Array();
    this._setCounts(null);
    // Which tabs this dataset actually offers, decided BEFORE anything renders
    // into them. Recomputed on every open, so the Niches tab tracks whichever
    // dataset is loaded now rather than whichever one was loaded first.
    const avail = this._syncTabAvailability();
    // The cell-type, niche and continuous bars wait for the server's counts;
    // genes run when their tab is opened. A panel this dataset does not offer
    // is skipped outright — _renderObsm() in particular awaits a channel fetch
    // per matrix, which is pure waste for a tab nobody can reach.
    this._loadGroups(avail);
    if (avail.obsm) this._renderObsm(a, b);
    document.getElementById("cmp-panel-diffgenes").innerHTML =
      `<div class="cmp-loading">Click <b>Diff genes</b> tab to run Wilcoxon.</div>`;
    // Auto-select the cell types tab
    this.switchTab("celltypes");
    // Release the compare tool but keep selectedA / selectedB alive so the
    // popup's panels can re-render on tab switch.
    this.active = false;
    const c = document.getElementById("deck-canvas"); if (c) c.style.pointerEvents = "";
    if (VIEWER._activeTool === "compare") VIEWER._activeTool = null;
    this._mountAdd();
  },

  // ---- "+" (EXPORT_ADD.plot) -----------------------------------------------
  // One per panel of the window: the bar charts as tables (A and B per level)
  // with the panel as the picture, the volcano as the per-gene table with its
  // canvas. The two regions, the panel and the volcano's zoom are what Open
  // puts back — the comparison is recomputed from the same cells.
  _cmpRows: {},
  _restoreRegions(st) {
    if (!Array.isArray(st.a) || !Array.isArray(st.b) || !st.a.length || !st.b.length) throw new Error("this comparison kept no cells");
    const n = VIEWER.meta ? VIEWER.meta.n_cells : 0;
    const ok = (i) => Number.isInteger(i) && i >= 0 && i < n;
    this.selectedA = Uint32Array.from(st.a.filter(ok));
    this.selectedB = Uint32Array.from(st.b.filter(ok));
    this._sourceA = st.sourceA || null;
    this._degCache = new Map();
    this._degAllResults = null;
    this._openCompare();
  },
  _mountAdd() {
    if (typeof EXPORT_ADD === "undefined") return;
    const A = () => this.selectedA, B = () => this.selectedB;
    const regions = () => { const a = A(), b = B(); return (a && b && a.length && b.length)
      ? `${EXPORT_ADD._digestIndices(a)}:${EXPORT_ADD._digestIndices(b)}` : null; };
    const state = (ctab) => ({
      a: Array.from(this.selectedA || []), b: Array.from(this.selectedB || []), sourceA: this._sourceA || null, ctab,
    });
    const restore = async (st) => {
      this._restoreRegions(st);
      this.switchTab(st.ctab || "celltypes");
      if (st.ctab === "diffgenes") {
        await this._renderDiffGenes();
        if (st.view && this._volcano && this._volcano.data) { this._volcano.view = { ...st.view }; this._drawVolcano(); }
      }
    };
    // Each region on its own, as a selection: the cells, not just the plots.
    const popup = document.getElementById("compare-popup");
    if (popup) for (const [tag, get, src] of [["B", B, "region_b"], ["A", A, "region_a"]]) {
      const key = () => { const r = get(); return r && r.length ? `region:${src}:${r.length}:${EXPORT_ADD._digestIndices(r)}` : null; };
      const b = EXPORT_ADD.cellsButton(popup, { id: `compare.${src}`, source: src, slot: "#compare-add-slot", label: `region ${tag} as a selection`,
        key, cells: () => get(), extra: () => ({ label: `Region ${tag}`, via: `Region ${tag}`, origin: { region: tag, from: this._sourceA || null } }) });
      if (b && !b.querySelector(".pv-add-tag")) { const t = document.createElement("span"); t.className = "pv-add-tag"; t.textContent = tag; b.appendChild(t); }
    }
    for (const [ctab, label] of [["celltypes", "this cell-type comparison"], ["niches", "this niche comparison"], ["cont", "this comparison"], ["obsm", "this channel comparison"]]) {
      const panel = document.getElementById(`cmp-panel-${ctab}`);
      if (!panel) continue;
      EXPORT_ADD.plot(panel, {
        id: `compare.${ctab}`, tab: null, label,
        key: () => (regions() && this._cmpRows[ctab] && this._cmpRows[ctab].rows.length && document.getElementById("compare-popup").style.display !== "none") ? `cmp:${ctab}:${regions()}:${this._cmpRows[ctab].title}` : null,
        title: () => `Region A vs B · ${this._cmpRows[ctab] ? this._cmpRows[ctab].title : ctab}`,
        data: () => { const t = this._cmpRows[ctab]; return { tables: [{ name: `compare_${ctab}`, columns: t.columns, rows: t.rows }] }; },
        picture: () => panel,
        params: () => ({ cells_a: A() ? A().length : 0, cells_b: B() ? B().length : 0, panel: this._cmpRows[ctab] ? this._cmpRows[ctab].title : ctab }),
        state: () => state(ctab),
        restore,
        leave: () => this.close(),
      });
    }
  },
  _mountVolcanoAdd() {
    if (typeof EXPORT_ADD === "undefined") return;
    const wrap = document.querySelector("#cmp-panel-diffgenes .volcano-wrap");
    if (!wrap) return;
    const A = () => this.selectedA, B = () => this.selectedB;
    EXPORT_ADD.plot(wrap, {
      id: "compare.volcano", tab: null, label: "this volcano plot",
      key: () => { const a = A(), b = B(); return (this._volcano && this._volcano.data && a && b && a.length && b.length && document.getElementById("compare-popup").style.display !== "none")
        ? `cmp:volcano:${EXPORT_ADD._digestIndices(a)}:${EXPORT_ADD._digestIndices(b)}:${this._volcano.data.length}` : null; },
      title: () => `Volcano · region A vs B (${this._volcano.data.length} genes)`,
      data: () => ({ tables: [{ name: "compare_volcano", columns: ["gene", "log2fc", "neg_log10_padj", "padj", "significant"],
        rows: this._volcano.data.map(d => [d.name, d.log2FC, d.negLogP, d.padj == null ? null : d.padj, d.sig ? 1 : 0]) }] }),
      picture: () => document.getElementById("volcano-canvas"),
      params: () => ({ cells_a: A().length, cells_b: B().length, genes: this._volcano.data.length, significant: this._volcano.data.filter(d => d.sig).length, test: "Wilcoxon rank-sum, BH" }),
      state: () => ({ a: Array.from(A()), b: Array.from(B()), sourceA: this._sourceA || null, ctab: "diffgenes", view: this._volcano.view ? { ...this._volcano.view } : null }),
      restore: async (st) => {
        this._restoreRegions(st);
        this.switchTab("diffgenes");
        await this._renderDiffGenes();
        if (st.view && this._volcano && this._volcano.data) { this._volcano.view = { ...st.view }; this._drawVolcano(); }
      },
      leave: () => this.close(),
    });
  },

  // ---- the server ------------------------------------------------------------
  // POST /api/region_compare (backend/region.py compare_regions): both regions'
  // cell indices, in the index space the browser drew them in, each with its
  // 2D shape when it has one, plus the atlas composition. Where both regions
  // have a shape the server reads every cell inside them; otherwise the cells
  // the browser holds, and its answer says when those are a sample.
  _shapeOfA() {
    return (typeof POLYGON !== "undefined" && typeof POLYGON.selectionGeometry === "function")
      ? POLYGON.selectionGeometry() : null;
  },

  _requestBody(part) {
    const body = {
      dataset: VIEWER.meta.name, part,
      a: { cell_indices: Array.from(this.selectedA || []) },
      b: { cell_indices: Array.from(this.selectedB || []) },
    };
    if (this._geomA) body.a.geometry = this._geomA;
    if (this._geomB) body.b.geometry = this._geomB;
    // ATLAS.tag reads `this`, so it is called on the module.
    if (typeof ATLAS !== "undefined") ATLAS.tag(body);
    return body;
  },

  // One request; _abortRequests() (a new comparison, close, a recomposition)
  // and the genes' Cancel button end it. A cancelled one rejects with
  // `aborted` set.
  async _post(part) {
    const ctl = new AbortController();
    ctl.part = part;
    this._requests.add(ctl);
    try {
      const r = await fetch("/api/region_compare", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(this._requestBody(part)), signal: ctl.signal,
      });
      let payload = null;
      try { payload = await r.json(); } catch (_) { /* no body */ }
      if (!r.ok) throw apiError("/api/region_compare", r.status, payload);
      return payload;
    } catch (e) {
      if (ctl.signal.aborted) throw Object.assign(new Error("Cancelled"), { aborted: true });
      throw e;
    } finally {
      this._requests.delete(ctl);
    }
  },

  _abortRequests(part) {
    for (const ctl of [...this._requests]) {
      if (part && ctl.part !== part) continue;
      try { ctl.abort(); } catch (_) { /* already settled */ }
      this._requests.delete(ctl);
    }
  },

  // The sentence a failed request leaves in a panel: the server's own.
  _errorText(err) {
    return (err && err.payload && err.payload.error) || (err && err.message) || "The comparison failed.";
  },

  // "A: 7,062 · B: 572" — the server's count of each region once it has
  // answered, the cells the browser selected until then; a sample says so.
  // The cells in both regions are stated with the gene test.
  _setCounts(g) {
    const el = document.getElementById("compare-counts");
    if (!el) return;
    const nA = g ? g.n_a : (this.selectedA || []).length;
    const nB = g ? g.n_b : (this.selectedB || []).length;
    const parts = [`A: ${fmtNum(nA)} · B: ${fmtNum(nB)}`];
    if (g && g.sampled) parts.push(this._sampleText(g));
    el.textContent = parts.join(" · ");
  },

  _sampleText(g) {
    const t = (typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function") ? ATLAS.sampleText() : "";
    if (t) return t;
    const f = g && Number.isFinite(g.sample_fraction) ? g.sample_fraction : 1;
    return f < 1 ? `${(f * 100).toFixed(f < 0.1 ? 1 : 0)}% sample` : "sample";
  },

  async _loadGroups(avail) {
    const run = this._degRun;
    const ids = ["cmp-panel-celltypes", "cmp-panel-cont"].concat(avail && avail.niches ? ["cmp-panel-niches"] : []);
    const fill = (html) => {
      for (const id of ids) { const p = document.getElementById(id); if (p) p.innerHTML = html; }
    };
    fill('<div class="cmp-loading"><div class="spinner"></div><span>Counting both regions…</span></div>');
    let res;
    try {
      res = await this._post("groups");
    } catch (e) {
      if (e.aborted || run !== this._degRun) return;
      fill(`<div class="cmp-empty">${escapeHtml(this._errorText(e))}</div>`);
      return;
    }
    if (run !== this._degRun) return;
    this._groups = res;
    this._setCounts(res);
    this._renderCellTypes();
    if (avail && avail.niches) this._renderNiches();
    this._renderContinuous();
    this._mountAdd();                // the panels were just rewritten
  },

  // ---- the end of a composition --------------------------------------------
  // ATLAS.recompose: both regions are cell indices of the previous composition,
  // so the comparison ends — requests in flight are cancelled, the popup closes
  // and nothing computed for it is kept.
  onCompositionChanged() {
    this._abortRequests();
    this._degRun++;
    this._degCache.clear();
    this._degAllResults = null;
    this._degSummary = null;
    this._groups = null;
    this.discardVolumeRegionB();
    const popup = document.getElementById("compare-popup");
    if (popup && popup.style.display !== "none") { this.close(); return; }
    if (this.active || this.drawingB) {
      // Region B was being drawn over the previous composition.
      this.active = false;
      this.drawingB = false;
      this.verticesB = [];
      this._dragAnchorB = null;
      this._showB("");
      const c = document.getElementById("deck-canvas"); if (c) c.style.pointerEvents = "";
      if (VIEWER._activeTool === "compare") VIEWER._activeTool = null;
    }
    this.selectedA = null;
    this.selectedB = null;
    this._geomA = null;
    this._geomB = null;
    this.clearShapeClipboard();
  },

  // ---- Cell types ----------------------------------------------------------
  // Each level's share of a region: its cells over all the region's cells,
  // from the server's counts.
  _levelRows(levels, colors, counts, g) {
    const rows = [];
    for (let i = 0; i < levels.length; i++) {
      const kA = counts.a[i] || 0, kB = counts.b[i] || 0;
      if (!kA && !kB) continue;
      const pctA = g.n_a ? kA / g.n_a * 100 : 0;
      const pctB = g.n_b ? kB / g.n_b * 100 : 0;
      rows.push({ name: levels[i], pctA, pctB, diff: Math.abs(pctA - pctB), color: colors[levels[i]] || "#888" });
    }
    rows.sort((a, b) => b.diff - a.diff);
    return rows;
  },

  _renderCellTypes() {
    const panel = document.getElementById("cmp-panel-celltypes");
    const g = this._groups;
    const levels = VIEWER.meta.cell_types;
    const counts = g && g.categorical && g.categorical.cell_type_idx;
    if (!levels || !counts) {
      panel.innerHTML = '<div class="cmp-empty">No cell types in this dataset.</div>'; return;
    }
    const colors = VIEWER.meta.cell_type_colors || {};
    const rows = this._levelRows(levels, colors, counts, g);
    this._cmpRows.celltypes = { title: "Cell types", columns: ["cell_type", "pct_a", "pct_b"], rows: rows.map(r => [r.name, r.pctA, r.pctB]) };
    panel.innerHTML = this._barChartHTML(rows, "Cell types");
  },

  // THE niche source for this window. Deliberately delegates to tabs.js's
  // findNicheCats(meta) — the SAME function the Niches side tab's visible(meta)
  // uses — rather than carrying a second regex here. That matters because the
  // canonical rules are not reproducible by a name test alone:
  //
  //   * is_niche === true marks a niche column explicitly;
  //   * the regex is a fallback, applied only when is_niche is undefined
  //     (a dataset converted without the flag), so a column carrying
  //     is_niche === false — "niche_color" being the obvious case — is never
  //     resurrected by its name;
  //   * cell_type_idx is excluded.
  //
  // On top of discovery, the field has to be USABLE in the dataset that is
  // loaded right now: the encoded array must be present and cell-length, and
  // the level list non-empty — a column the cells carry, which the server
  // counts for this window; an entry failing that would render an empty chart.
  _nicheCats() {
    if (typeof findNicheCats !== "function") return [];
    const meta = VIEWER.meta, fields = VIEWER.fields;
    if (!meta || !fields) return [];
    const n = meta.n_cells || 0;
    return (findNicheCats(meta) || []).filter(c => {
      const arr = fields[c.name];
      return !!(arr && arr.length === n && (c.levels || []).length);
    });
  },

  // THE obsm source for this window. Same base as the Obsm SIDE tab's
  // visible(meta) — meta.obsm_matrices — so an embedding such as UMAP is only
  // ever treated as a dense obsm matrix when it is actually registered there.
  // No separate discovery is introduced here.
  //
  // On top of that base, a matrix has to be USABLE right now. _renderObsm()
  // reads VIEWER.obsmIndices.get(m.name) and silently skips a matrix with no
  // loaded index, so a dataset whose metadata still advertises a matrix whose
  // channel index never arrived would otherwise open an empty, unusable tab.
  // Requiring at least one matrix with at least one channel is exactly the
  // condition under which _renderObsm() can produce a row.
  _obsmMatrices() {
    const mats = (VIEWER.meta && VIEWER.meta.obsm_matrices) || [];
    const indices = VIEWER.obsmIndices;
    if (!indices || typeof indices.get !== "function") return [];
    return mats.filter(m => {
      const idx = indices.get(m.name);
      return !!(idx && (idx.channels || []).length);
    });
  },

  // Which optional tabs this dataset offers. Each entry decides its own
  // availability from the CURRENTLY loaded dataset, independently of the
  // others — a dataset may have only niches, only obsm, both or neither.
  // Nothing is cached between opens, so a switch to a dataset without one of
  // them (or back again) can never leave a stale tab behind.
  OPTIONAL_TABS: [
    { ctab: "niches", has: (self) => self._nicheCats().length > 0 },
    { ctab: "obsm",   has: (self) => self._obsmMatrices().length > 0 },
  ],

  _syncTabAvailability() {
    const avail = {};
    for (const spec of this.OPTIONAL_TABS) {
      const has = !!spec.has(this);
      avail[spec.ctab] = has;
      const tab = document.querySelector(`.cmp-tab[data-ctab="${spec.ctab}"]`);
      const panel = document.getElementById(`cmp-panel-${spec.ctab}`);
      // `hidden` removes the button from the flex row entirely, so the
      // remaining tabs close up and the row's 2px gap leaves no hole. It also
      // takes the button out of the tab order, which is what makes it
      // unreachable by keyboard as well as by mouse.
      if (tab) {
        tab.hidden = !has;
        // An unavailable tab must not stay "active" — that class is what the
        // stylesheet turns back into a visible panel.
        if (!has) tab.classList.remove("active");
      }
      if (panel) {
        panel.hidden = !has;
        if (!has) { panel.classList.remove("active"); panel.innerHTML = ""; }
      }
    }
    // Whatever was active may have just been hidden. Land on a tab that really
    // exists rather than leaving the window with nothing shown. Done here, not
    // only in _openCompare(), so this method is safe to call on its own.
    const activeVisible = Array.from(document.querySelectorAll(".cmp-tab"))
      .some(t => !t.hidden && t.classList.contains("active"));
    if (!activeVisible) {
      const fallback = this._firstVisibleTab();
      if (fallback) this.switchTab(fallback);
    }
    return avail;
  },

  // The first tab that is actually offered, used when a requested tab is not
  // available in this dataset.
  _firstVisibleTab() {
    const tabs = Array.from(document.querySelectorAll(".cmp-tab"));
    const t = tabs.find(x => !x.hidden);
    return t ? t.dataset.ctab : null;
  },

  _renderNiches() {
    const panel = document.getElementById("cmp-panel-niches");
    if (!panel) return;
    const niches = this._nicheCats();
    if (!niches.length) {
      // Unreachable through the UI: _syncTabAvailability() has already hidden
      // the tab and the panel, so there is no empty area and no
      // "No niche columns in this dataset" notice to read. Kept as a guard for
      // any direct caller.
      panel.innerHTML = "";
      return;
    }
    // Picker if multiple niches
    let html = "";
    if (niches.length > 1) {
      html += `<div style="margin-bottom:8px"><label style="font-size:11px;color:var(--text-muted)">Resolution:
        <select id="cmp-niche-pick" class="input compact" style="display:inline-block;width:auto;margin-left:6px">
          ${niches.map((c, i) => `<option value="${c.name}">${escapeHtml(c.source_obs)}</option>`).join("")}
        </select></label></div>`;
    }
    panel.innerHTML = html + `<div id="cmp-niche-host"></div>`;
    const host = panel.querySelector("#cmp-niche-host");
    const render = (cat) => {
      const g = this._groups;
      const counts = g && g.categorical && g.categorical[cat.name];
      if (!counts) { host.innerHTML = '<div class="cmp-empty">This column is not available.</div>'; return; }
      const rows = this._levelRows(cat.levels, cat.colors || {}, counts, g);
      this._cmpRows.niches = { title: cat.source_obs, columns: [cat.source_obs, "pct_a", "pct_b"], rows: rows.map(r => [r.name, r.pctA, r.pctB]) };
      host.innerHTML = this._barChartHTML(rows, cat.source_obs);
    };
    render(niches[0]);
    if (niches.length > 1) {
      panel.querySelector("#cmp-niche-pick").addEventListener("change", e => {
        const c = niches.find(n => n.name === e.target.value);
        if (c) render(c);
      });
    }
  },

  _barChartHTML(rows, title) {
    if (!rows.length) return '<div class="cmp-empty">No matching levels in either region.</div>';
    const maxPct = Math.max(...rows.map(r => Math.max(r.pctA, r.pctB)), 1);
    let html = `<div class="cmp-legend">
        <span><span class="cmp-legend-badge" style="background:${cmpColor('a',0.75)}"></span>Region A</span>
        <span><span class="cmp-legend-badge" style="background:${cmpColor('b',0.75)}"></span>Region B</span>
      </div>`;
    for (const r of rows) {
      const wA = (r.pctA / maxPct * 100).toFixed(1);
      const wB = (r.pctB / maxPct * 100).toFixed(1);
      html += `<div class="cmp-bar-row">
        <span class="cmp-label" title="${escapeHtml(r.name)}">${escapeHtml(r.name)}</span>
        <div class="cmp-bars">
          <div class="cmp-bar-a"><div class="cmp-fill" style="width:${wA}%"></div></div>
          <div class="cmp-bar-b"><div class="cmp-fill" style="width:${wB}%"></div></div>
        </div>
        <span class="cmp-pct">${r.pctA.toFixed(1)}%<br>${r.pctB.toFixed(1)}%</span>
      </div>`;
    }
    return html;
  },

  // ---- Obsm channel means --------------------------------------------------
  OBSM_ROWS_FROM: 2048,        // a matrix wider than this lists...
  OBSM_ROWS_SHOWN: 200,        // ...this many rows; the search finds the rest
  OBSM_READ_BYTES: 64 << 20,   // channels read in one request

  // Each channel's mean over cell groups A and B. obsm_<key>.bin holds the
  // channels side by side, so one Range request covers many of them: one
  // request per channel, up to 32,768 of them, would be slow whatever the
  // matrix's size.
  async _obsmChannelMeans(matrix, idx, idxA, idxB, onProgress) {
    const nCh = idx.channels.length, meansA = new Array(nCh).fill(NaN), meansB = new Array(nCh).fill(NaN);
    const n = VIEWER.meta.n_cells | 0;
    const perRead = Math.max(1, Math.floor(this.OBSM_READ_BYTES / Math.max(1, 4 * n)));
    const safe = matrix.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "dataset";
    const mean = (arr, ids) => {
      let s = 0, c = 0;
      for (let k = 0; k < ids.length; k++) { const v = arr[ids[k]]; if (Number.isFinite(v)) { s += v; c++; } }
      return c > 0 ? s / c : NaN;
    };
    for (let c0 = 0; c0 < nCh; c0 += perRead) {
      const c1 = Math.min(nCh, c0 + perRead);
      const start = idx.offsets[c0], end = idx.offsets[c1 - 1] + idx.lengths[c1 - 1];
      try {
        const r = await fetch(`/datasets/${VIEWER.meta.name}/obsm_${safe}.bin`, { headers: { Range: `bytes=${start}-${end - 1}` } });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const buf = await r.arrayBuffer();
        const all = new Float32Array(buf.byteLength === end - start ? buf : buf.slice(start, end));
        for (let c = c0; c < c1; c++) {
          const off = (idx.offsets[c] - start) / 4;
          const arr = all.subarray(off, off + idx.lengths[c] / 4);
          meansA[c] = mean(arr, idxA);
          meansB[c] = mean(arr, idxB);
        }
      } catch (e) {
        console.warn("[compare] obsm channels could not be read:", matrix, e);
      }
      if (onProgress) onProgress(c1);
    }
    return { meansA, meansB };
  },

  _obsmRowHTML(o, absMax) {
    const va = o.va, vb = o.vb;
    const tA = Number.isFinite(va) ? (va >= 0 ? "+" : "") + va.toFixed(2) : "—";
    const tB = Number.isFinite(vb) ? (vb >= 0 ? "+" : "") + vb.toFixed(2) : "—";
    const wA = Number.isFinite(va) ? Math.min(100, Math.abs(va) / absMax * 100) : 0;
    const wB = Number.isFinite(vb) ? Math.min(100, Math.abs(vb) / absMax * 100) : 0;
    return `<div class="cmp-bar-row">
          <span class="cmp-label" title="${escapeHtml(o.name)}">${escapeHtml(o.name)}</span>
          <div class="cmp-bars">
            <div class="cmp-bar-a"><div class="cmp-fill" style="width:${wA}%"></div></div>
            <div class="cmp-bar-b"><div class="cmp-fill" style="width:${wB}%"></div></div>
          </div>
          <span class="cmp-pct">${tA}<br>${tB}</span>
        </div>`;
  },

  async _renderObsm(idxA, idxB) {
    this._cmpRows.obsm = null;
    const panel = document.getElementById("cmp-panel-obsm");
    // Unreachable through the UI: _syncTabAvailability() has already hidden the
    // tab and the panel when there is nothing usable, so there is no empty area
    // and no "No obsm matrices." notice to read. Kept as a guard for any direct
    // caller.
    const mats = this._obsmMatrices();
    if (!mats.length) { panel.innerHTML = ""; return; }
    // For each obsm matrix, list all channels' mean-A / mean-B
    const tok = this._obsmTok = (this._obsmTok || 0) + 1;
    panel.innerHTML = '<div class="cmp-loading"><div class="spinner"></div><span class="cmp-obsm-progress">Loading obsm channel means…</span></div>';
    const total = mats.reduce((s, m) => s + ((VIEWER.obsmIndices.get(m.name) || {}).channels || []).length, 0);
    const progress = panel.querySelector(".cmp-obsm-progress");
    let html = "", done = 0;
    const rowsShown = this.OBSM_ROWS_SHOWN, wide = new Map();
    for (const m of mats) {
      const idx = VIEWER.obsmIndices.get(m.name);
      if (!idx) continue;
      const channels = idx.channels;
      const { meansA, meansB } = await this._obsmChannelMeans(m.name, idx, idxA, idxB, (n) => {
        if (total > rowsShown && progress) progress.textContent = `Loading obsm channel means… ${fmtNum(done + n)} of ${fmtNum(total)}`;
      });
      if (tok !== this._obsmTok) return;              // a newer comparison took over
      done += channels.length;
      let absMax = 2;
      for (const means of [meansA, meansB]) for (const v of means) if (Number.isFinite(v) && Math.abs(v) > absMax) absMax = Math.abs(v);
      const order = channels.map((name, i) => {
        const dA = Number.isFinite(meansA[i]) ? meansA[i] : 0;
        const dB = Number.isFinite(meansB[i]) ? meansB[i] : 0;
        return { name, va: meansA[i], vb: meansB[i], delta: Math.abs(dA - dB) };
      }).sort((a, b) => b.delta - a.delta);
      if (!this._cmpRows.obsm) this._cmpRows.obsm = { title: "Obsm channels", columns: ["matrix", "channel", "mean_a", "mean_b"], rows: [] };
      for (const o of order) this._cmpRows.obsm.rows.push([m.name, o.name, Number.isFinite(o.va) ? o.va : null, Number.isFinite(o.vb) ? o.vb : null]);
      const matLabel = typeof obsmMatrixLabel === "function" ? obsmMatrixLabel(VIEWER.meta, m.name) : m.name;
      html += `<h4 style="font-family:var(--font-mono);font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:var(--text-muted);margin:6px 0">${escapeHtml(matLabel)}</h4>`;
      // Up to 32,768 channels a matrix: above 2,048 the largest differences, with
      // a search that finds the rest, rather than tens of thousands of rows.
      const capped = order.length > this.OBSM_ROWS_FROM;
      if (capped) {
        wide.set(m.name, { order, absMax });
        html += `<input class="input compact cmp-obsm-filter" data-matrix="${escapeHtml(m.name)}" placeholder="Search channels…" autocomplete="off" spellcheck="false" aria-label="Search ${escapeHtml(matLabel)} channels">`;
        html += `<p class="muted cmp-obsm-note" data-matrix="${escapeHtml(m.name)}" style="font-size:10px;margin:2px 0 4px"></p>`;
      }
      html += `<div class="cmp-legend">
        <span><span class="cmp-legend-badge" style="background:${cmpColor('a',0.75)}"></span>A mean</span>
        <span><span class="cmp-legend-badge" style="background:${cmpColor('b',0.75)}"></span>B mean</span>
      </div>`;
      html += capped ? `<div class="cmp-obsm-rows" data-matrix="${escapeHtml(m.name)}"></div>`
        : order.map(o => this._obsmRowHTML(o, absMax)).join("");
    }
    panel.innerHTML = html || '<div class="cmp-empty">No obsm channels.</div>';
    const byMatrix = (sel, name) => [...panel.querySelectorAll(sel)].find(el => el.dataset.matrix === name);
    wide.forEach(({ order, absMax }, name) => {
      const box = byMatrix(".cmp-obsm-rows", name), note = byMatrix(".cmp-obsm-note", name), filt = byMatrix(".cmp-obsm-filter", name);
      const fill = () => {
        const q = filt.value.trim().toLowerCase();
        const hits = q ? order.filter(o => o.name.toLowerCase().includes(q)) : order;
        box.innerHTML = hits.slice(0, rowsShown).map(o => this._obsmRowHTML(o, absMax)).join("");
        note.textContent = hits.length > rowsShown
          ? `Top ${fmtNum(rowsShown)} of ${fmtNum(hits.length)} by difference · search finds the rest`
          : (q && !hits.length ? "No channel matches." : "");
      };
      filt.oninput = fill;
      fill();
    });
    this._mountAdd();                // the panel was just rewritten
  },

  // ---- Continuous columns --------------------------------------------------
  _renderContinuous() {
    const panel = document.getElementById("cmp-panel-cont");
    const conts = VIEWER.meta.extra_continuous || [];
    if (!conts.length) { panel.innerHTML = '<div class="cmp-empty">No continuous obs columns.</div>'; return; }
    let html = `<div class="cmp-legend">
      <span><span class="cmp-legend-badge" style="background:${cmpColor('a',0.75)}"></span>A mean</span>
      <span><span class="cmp-legend-badge" style="background:${cmpColor('b',0.75)}"></span>B mean</span>
    </div>`;
    const rows = [];
    const means = (this._groups && this._groups.continuous) || {};
    for (const c of conts) {
      const m = means[c.name];
      if (!m) continue;
      // The server's mean over each region's cells with a value; null for none.
      const mA = Number.isFinite(m.a) ? m.a : NaN, mB = Number.isFinite(m.b) ? m.b : NaN;
      rows.push({ name: c.source_obs, va: mA, vb: mB, delta: Math.abs((mA || 0) - (mB || 0)) });
    }
    rows.sort((a, b) => b.delta - a.delta);
    this._cmpRows.cont = { title: "Continuous", columns: ["column", "mean_a", "mean_b"], rows: rows.map(r => [r.name, Number.isFinite(r.va) ? r.va : null, Number.isFinite(r.vb) ? r.vb : null]) };
    const absMax = Math.max(1e-6, ...rows.map(r => Math.max(Math.abs(r.va || 0), Math.abs(r.vb || 0))));
    for (const o of rows) {
      const va = o.va, vb = o.vb;
      const tA = Number.isFinite(va) ? va.toFixed(2) : "—";
      const tB = Number.isFinite(vb) ? vb.toFixed(2) : "—";
      const wA = Number.isFinite(va) ? Math.min(100, Math.abs(va) / absMax * 100) : 0;
      const wB = Number.isFinite(vb) ? Math.min(100, Math.abs(vb) / absMax * 100) : 0;
      html += `<div class="cmp-bar-row">
        <span class="cmp-label" title="${escapeHtml(o.name)}">${escapeHtml(o.name)}</span>
        <div class="cmp-bars">
          <div class="cmp-bar-a"><div class="cmp-fill" style="width:${wA}%"></div></div>
          <div class="cmp-bar-b"><div class="cmp-fill" style="width:${wB}%"></div></div>
        </div>
        <span class="cmp-pct">${tA}<br>${tB}</span>
      </div>`;
    }
    panel.innerHTML = html;
  },

  // ---- Differential genes (Wilcoxon + BH + bar chart + volcano) ------------
  async _renderDiffGenes() {
    const panel = document.getElementById("cmp-panel-diffgenes");
    // Every path below replaces the panel's content, the volcano's wrap with it.
    this._unobserveVolcano();
    if (!VIEWER.geneIndex || !VIEWER.geneIndex.genes?.length) {
      panel.innerHTML = '<div class="cmp-empty">No gene index for this dataset.</div>'; return;
    }
    const idxA = this.selectedA, idxB = this.selectedB;
    if (!idxA || !idxB || idxA.length === 0 || idxB.length === 0) {
      panel.innerHTML = '<div class="cmp-empty">Region A or B is empty.</div>'; return;
    }
    let genes = this._degCache.get("genes");
    if (!genes) {
      const run = this._degRun;
      // Already on its way for this comparison (the tab was left and opened
      // again): its spinner is still in the panel.
      if (this._degInFlight === run) return;
      this._degInFlight = run;
      panel.innerHTML = `<div class="cmp-loading"><div class="spinner"></div>
        <span>Wilcoxon rank-sum on every gene detected in A or B…</span>
        <button type="button" class="btn-mini cmp-cancel">Cancel</button></div>`;
      panel.querySelector?.(".cmp-cancel")?.addEventListener("click", () => this._abortRequests("genes"));
      let res = null, failure = null;
      try { res = await this._post("genes"); } catch (err) { failure = err; }
      if (this._degInFlight === run) this._degInFlight = null;
      // The comparison closed, or another opened, while this one ran.
      if (run !== this._degRun) return;
      if (failure && failure.aborted) {
        panel.innerHTML = `<div class="cmp-empty">Cancelled. <button type="button" class="btn-mini cmp-rerun">Run again</button></div>`;
        panel.querySelector?.(".cmp-rerun")?.addEventListener("click", () => this._renderDiffGenes());
        return;
      }
      // No log1p(CP10K) for this dataset (a matrix of scaled values), too few
      // cells, or the test failed: say so instead of showing anything.
      if (failure) {
        const text = this._errorText(failure);
        panel.innerHTML = `<div class="cmp-empty">${escapeHtml(failure.code === "scaled_values"
          ? `Differential genes are tested on log1p(CP10K). ${text}` : text)}</div>`;
        return;
      }
      genes = this._genesFromServer(res);
      this._degCache.set("genes", genes);
    }
    if (!genes.length) { panel.innerHTML = '<div class="cmp-empty">No differentially expressed genes found.</div>'; return; }
    // Bar lengths on the volcano's compressed fold-change axis (volcanoScale.js),
    // so a large change does not flatten every other bar.
    const maxAbs = Math.max(...genes.filter(g => !VOLCANO_SCALE.onlyIn(g.pctA, g.pctB))
      .map(g => VOLCANO_SCALE.fc(g.absLog2FC)), 0.1);
    let html = `<div class="cmp-legend">
        <span><span class="cmp-legend-badge" style="background:${cmpColor('a',0.7)}"></span>Enriched in A</span>
        <span><span class="cmp-legend-badge" style="background:${cmpColor('b',0.7)}"></span>Enriched in B</span>
      </div>
      <div class="diff-help">Wilcoxon rank-sum on log1p(CP10K), BH-adjusted · *** p<0.001 · **· p<0.005 · ** p<0.01 · * p<0.05</div>
      ${this._testScopeHTML()}${
        this._degNotMeasured ? `<div class="diff-help">${this._degNotMeasured} gene${this._degNotMeasured === 1 ? "" : "s"} left out: not measured in region A or B (its sections lack ${this._degNotMeasured === 1 ? "it" : "them"}). Partly measured genes are compared over the cells that measured them.</div>` : ""}`;
    for (const g of genes) {
      // A gene only one region expresses has no finite fold change (its other
      // mean is the pseudocount): a full bar, read "only A" / "only B", as the
      // volcano's side rails show it.
      const only = VOLCANO_SCALE.onlyIn(g.pctA, g.pctB);
      const barPct = (only ? 48 : VOLCANO_SCALE.fc(g.absLog2FC) / maxAbs * 48).toFixed(1);
      // Three grid columns (A | centre | B): a B bar needs the empty A cell
      // first, or the centre line lands in the A column and the bar in the 2px one.
      const barHTML = g.log2FC >= 0
        ? `<div class="diff-bar-fill-a" style="width:${barPct}%"></div><div class="diff-bar-center"></div>`
        : `<div></div><div class="diff-bar-center"></div><div class="diff-bar-fill-b" style="width:${barPct}%"></div>`;
      const sign = g.log2FC >= 0 ? "+" : "";
      html += `<div class="diff-gene-row">
          <span class="diff-gene-name">${escapeHtml(g.name)}</span>
          <div class="diff-bar-container">${barHTML}</div>
          <span class="diff-score">${only ? `only ${only.toUpperCase()}` : `${sign}${g.log2FC.toFixed(2)}`}</span>
          <span class="diff-sig">${g.sig}</span>
        </div>`;
    }
    // The canvas is sized to the wrap by _fitVolcano; the attributes are only its
    // smallest size until then. margin:0 auto centres it whenever it is narrower
    // than the wrap (a scrollbar came and went: see the loop guard there).
    html += this._volcanoLegendHtml();
    html += `<div class="volcano-wrap" style="margin-top:4px">
      <canvas id="volcano-canvas" width="${this.VOLCANO_SIZE.minW}" height="${this.VOLCANO_SIZE.minH}" style="margin:0 auto"></canvas>
      <div id="volcano-tooltip" class="volcano-tooltip"></div>
    </div>`;
    panel.innerHTML = html;
    if (this._degAllResults?.length) this._renderVolcano();
  },

  // The server's gene table (/api/region_compare part "genes", the payload of
  // /api/diffexp: backend/diffexp.py) as the bars and the volcano read it.
  // Every gene detected in A or B is tested, per cell, on log1p(CP10K); a cell
  // that expresses nothing is in neither region; the fold change is Scanpy's,
  //     log2FC = log2(expm1(meanA) + 1e-9) - log2(expm1(meanB) + 1e-9);
  // the evidence is -log10 of the BH-adjusted p, computed in log space.
  _genesFromServer(res) {
    const s = (res && res.summary) || {};
    this._degSummary = s;
    this._degNotMeasured = s.n_genes_not_measured || 0;
    const raw = ((res && res.genes) || []).map(g => {
      const nlp = Number.isFinite(g.nlfdr) ? g.nlfdr : 0;
      return {
        name: g.gene, pctA: g.pct_a * 100, pctB: g.pct_b * 100, meanA: g.mean_a, meanB: g.mean_b,
        log2FC: g.log2fc, absLog2FC: Math.abs(g.log2fc),
        negLog10Padj: nlp, padj: g.fdr, sig: sigLabel(nlp),
      };
    });
    this._degAllResults = raw;
    // The top genes of each side as the Genes tab's Differential Analysis ranks
    // them: by adjusted p, then by the size of the change.
    const byEvidence = (a, b) => (b.negLog10Padj - a.negLog10Padj) || (b.absLog2FC - a.absLog2FC);
    const aTop = raw.filter(r => r.log2FC > 0).sort(byEvidence).slice(0, 15);
    const bTop = raw.filter(r => r.log2FC < 0).sort(byEvidence).slice(0, 15);
    return [...aTop, ...bTop];
  },

  // What the test ran on: the genes tested and each region's cells (those
  // with any expression), a cell in both regions counted in both; a sample
  // says so.
  _testScopeHTML() {
    const s = this._degSummary;
    if (!s || !Number.isFinite(s.n_cells_a)) return "";
    const parts = [`${fmtNum(s.n_genes_tested || 0)} genes detected in A or B`,
                   `A ${fmtNum(s.n_cells_a)} · B ${fmtNum(s.n_cells_b)} cells`];
    if (s.n_overlap_tested) parts.push(`${fmtNum(s.n_overlap_tested)} in both, counted in both`);
    if (s.sampled) parts.push(this._sampleText(s));
    return `<div class="diff-help cmp-test-scope">${escapeHtml(parts.join(" · "))}</div>`;
  },

  // ---- Volcano plot --------------------------------------------------------
  // Size: the width the wrap offers, 240-640 CSS px, and 0.8 of it as height,
  // 220-360. The backing store is that times devicePixelRatio.
  VOLCANO_SIZE: { minW: 240, maxW: 640, aspect: 0.8, minH: 220, maxH: 360 },
  // Plot geometry in CSS px. `pad` lifts -log10 p = 0 off the x axis, so the
  // genes at p adj = 1 (most of them) are whole dots, not halves cut by the
  // plot's clip. `dot` is the largest dot's radius plus antialiasing, kept clear
  // of every edge of the home view. `gap` is the least room between two tick
  // labels. `yTitle` is the band the rotated y title needs left of the y labels.
  VOLCANO_GEOM: { top: 14, right: 12, bottom: 36, left: 42, pad: 6, dot: 4, gap: 6, yTitle: 22, rail: 11 },
  VOLCANO_TICK_FONT: "9px 'JetBrains Mono', monospace",
  VOLCANO_TITLE_FONT: "11px 'JetBrains Mono', monospace",
  VOLCANO_RAIL_FONT: "8px 'JetBrains Mono', monospace",

  _renderVolcano() {
    // Positions in the DISPLAY units of the compressed axes (volcanoScale.js):
    // tx the fold change on sign·log2(1 + |x|), ty the evidence on
    // log10(1 + v / C). A gene expressed in only one region goes to that
    // side's rail instead of an x position — its fold change is the
    // pseudocount. The home view holds every gene: nothing hits an edge.
    const VS = VOLCANO_SCALE;
    const data = this._degAllResults.map((g, i) => {
      const rail = VS.onlyIn(g.pctA, g.pctB);
      const negLogP = g.negLog10Padj || 0;
      return {
        name: g.name, log2FC: g.log2FC, negLogP,
        padj: g.padj, sig: negLogP > 1.3, enrichA: g.log2FC > 0,
        rail, jit: VS.jitter(i),
        tx: rail ? 0 : VS.fc(g.log2FC), ty: VS.ev(negLogP),
      };
    });
    Object.assign(this._volcano, { data, view: null, home: null, atHome: true, drag: null, size: null, box: null });
    this._fitVolcano(true);
    this._wireVolcano();
    this._observeVolcano();
    this._mountVolcanoAdd();
  },

  // Over the plot: how many genes each colour holds — the share that is NOT
  // significant stated as plainly as the two that are — and the "?" that says
  // how to read the compressed axes and how to move around.
  _volcanoLegendHtml() {
    const all = this._degAllResults || [];
    let a = 0, b = 0;
    for (const g of all) if ((g.negLog10Padj || 0) > 1.3) { if (g.log2FC > 0) a++; else b++; }
    const n = (v) => v.toLocaleString("en-US");
    const help = globalThis.PARAM_HELP?.html("Volcano plot", "Each point is one tested "
      + "gene: to the right of zero it is higher in region A, to the left in region B. "
      + "Coloured points have p adj < 0.05; the shaded band is where a gene does not.\n"
      + "Both axes are compressed, so every gene fits and none sits on an edge: "
      + "-log10 p adj on a log scale above about 1, the fold change on a log scale "
      + "beyond ±1. The ticks read the true values.\n"
      + "A gene expressed in only one region has no real fold change: it sits in that "
      + "region's side rail (only in A on the right, only in B on the left), at its "
      + "true height.\nScroll to zoom, drag to pan, double-click for the whole plot.") ?? "";
    return `<div class="cmp-legend volcano-legend">
        <span><span class="cmp-legend-badge" style="background:${VOLCANO_COLORS.upA}"></span>A ${n(a)}</span>
        <span><span class="cmp-legend-badge" style="background:${VOLCANO_COLORS.upB}"></span>B ${n(b)}</span>
        <span><span class="cmp-legend-badge volcano-legend-ns"></span>p adj ≥ 0.05 ${n(all.length - a - b)}</span>
        ${help}
      </div>`;
  },

  // What the wrap offers: its content width, the width of the panel around it
  // (which a scrollbar coming or going does not change) and the pixel ratio.
  _volcanoBox() {
    const canvas = document.getElementById("volcano-canvas");
    const wrap = canvas && canvas.parentElement;
    if (!wrap) return null;
    let padX = 0;
    try {
      const cs = getComputedStyle(wrap);
      padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
    } catch (_) { /* not laid out */ }
    const panel = typeof wrap.closest === "function" ? wrap.closest(".cmp-panel") : null;
    return {
      avail: Math.floor((wrap.clientWidth || 0) - padX),
      outer: panel ? panel.offsetWidth : 0,
      dpr: window.devicePixelRatio || 1,
    };
  },

  _volcanoSizeFor(avail) {
    const S = this.VOLCANO_SIZE;
    const w = Math.max(S.minW, Math.min(S.maxW, Math.floor(avail)));
    return { w, h: Math.max(S.minH, Math.min(S.maxH, Math.round(w * S.aspect))) };
  },

  // Sizes the canvas to its wrap and draws it. The loop guard: a redraw changes
  // the canvas's height, which can bring the panel's scrollbar in or take it
  // away, which changes the wrap's width by the scrollbar's, which would redraw
  // at another height, and so on. So while the panel's own width and the pixel
  // ratio are unchanged, a narrower wrap still shrinks the canvas (it must not
  // be cut off) but a wider one does not grow it back; only a real resize of
  // the panel does. The width can then only fall, and stops — up to a
  // scrollbar's width short of the wrap until the panel is next resized.
  _fitVolcano(force) {
    const V = this._volcano;
    if (!V.data) return false;
    const box = this._volcanoBox();
    if (!box || !(box.avail > 0)) return false;   // hidden: keep the last drawing
    const size = this._volcanoSizeFor(box.avail);
    const last = V.box, cur = V.size;
    if (!force && last && cur && last.outer === box.outer && last.dpr === box.dpr
        && size.w >= cur.w) return false;
    V.box = box;
    V.size = size;
    this._drawVolcano();
    return true;
  },

  // The ONE ResizeObserver, re-pointed at each new wrap. Its callback only books
  // a frame: drawing inside it would resize the very wrap it reports on, which
  // the browser answers with a "ResizeObserver loop" error.
  _observeVolcano() {
    const canvas = document.getElementById("volcano-canvas");
    const wrap = canvas && canvas.parentElement;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    if (!this._volcanoRO) {
      this._volcanoRO = new ResizeObserver(() => {
        if (this._volcanoRaf) return;
        this._volcanoRaf = requestAnimationFrame(() => {
          this._volcanoRaf = 0;
          const w = this._volcanoWrap;
          if (!w || !w.isConnected) { this._unobserveVolcano(); return; }
          this._fitVolcano(false);
        });
      });
    }
    this._volcanoRO.disconnect();
    this._volcanoWrap = wrap;
    this._volcanoRO.observe(wrap);
  },

  // When the panel re-renders or the window closes.
  _unobserveVolcano() {
    if (this._volcanoRO) this._volcanoRO.disconnect();
    if (this._volcanoRaf) { cancelAnimationFrame(this._volcanoRaf); this._volcanoRaf = 0; }
    this._volcanoWrap = null;
  },

  // One frame's geometry, from the data and the canvas size alone: margins, the
  // rails, the fold-change plot, the home view, the view to draw and the ticks
  // of both axes — all in the DISPLAY units of the compressed axes.
  //
  // Home view: x symmetric about 0, at least ±1, and wide enough that the
  // outermost dot keeps `dot` px from the side; y from `pad` px under 0 to the
  // strongest gene, at least to p adj 0.01, its dot whole under the top.
  //
  // Ticks: from VOLCANO_SCALE's ladder, labelled in the data's own units and
  // kept `gap` px apart (measured with measureText on x), so they never
  // collide whatever the zoom. A rail takes `rail` px at its end of the x axis,
  // only when a gene needs it.
  _volcanoLayout(ctx, W, H) {
    const VS = VOLCANO_SCALE, G = this.VOLCANO_GEOM, V = this._volcano;
    ctx.font = this.VOLCANO_TICK_FONT;
    const textW = (s) => ctx.measureText(s).width;
    const rowPx = (parseFloat(this.VOLCANO_TICK_FONT) || 9) + G.gap;
    let maxTy = 0, maxTx = 0, railA = false, railB = false;
    for (const d of V.data) {
      if (Number.isFinite(d.ty) && d.ty > maxTy) maxTy = d.ty;
      if (d.rail === "a") railA = true;
      else if (d.rail === "b") railB = true;
      else if (Number.isFinite(d.tx) && Math.abs(d.tx) > maxTx) maxTx = Math.abs(d.tx);
    }
    const ph = Math.max(G.pad + G.dot + 40, H - G.top - G.bottom);
    const yTop = Math.max(VS.ev(2), maxTy) * (ph - G.pad) / (ph - G.pad - G.dot);
    const home = { xMin: 0, xMax: 0, yMin: -yTop * G.pad / (ph - G.pad), yMax: yTop };
    const v = !V.atHome && V.view ? V.view : null;
    const yView = v || home;
    const yPx = (t) => G.top + ph - (t - yView.yMin) / (yView.yMax - yView.yMin) * ph;
    const yT = VS.ticks("ev", Math.max(0, yView.yMin), yView.yMax, yPx, rowPx * 1.35);
    const left = Math.max(G.left, Math.ceil(G.yTitle + 5
      + Math.max(0, ...yT.map(k => textW(VS.label(k.v))))));
    const rails = {
      b: railB ? { x: left, w: G.rail } : null,
      a: railA ? { x: W - G.right - G.rail, w: G.rail } : null,
    };
    const mx = left + (railB ? G.rail + G.gap : 0);
    const pw = Math.max(40, W - G.right - mx - (railA ? G.rail + G.gap : 0));
    const xTop = Math.max(1, maxTx) * pw / Math.max(1, pw - 2 * G.dot);
    home.xMin = -xTop; home.xMax = xTop;
    const view = v ? { ...v } : { ...home };
    const xPx = (t) => mx + (t - view.xMin) / (view.xMax - view.xMin) * pw;
    const widest = Math.max(...[-64, -16, -0.25, 64].map(x => textW(VS.label(x))));
    const xT = VS.ticks("fc", view.xMin, view.xMax, xPx, widest + G.gap);
    return {
      margin: { top: G.top, right: G.right, bottom: G.bottom, left },
      mx, pw, ph, home, view, rails,
      // Labels centred on their ticks, the outermost pulled in to stay on the canvas.
      xTicks: xT.map(k => {
        const s = VS.label(k.v), tw = textW(s);
        return { v: k.v, s, w: tw, x: Math.min(W - tw / 2 - 1, Math.max(tw / 2 + 1, xPx(k.t))) };
      }),
      yTicks: yT.map(k => ({ v: k.v, s: VS.label(k.v), y: yPx(k.t) })),
    };
  },
  // Resolved design tokens for canvas chart chrome. Canvas takes no var(), so
  // the values are read off <body> at paint time — which also means the chart
  // follows body.theme-light without a second palette here. Fallbacks are the
  // dark-theme literals.
  _chartInk() {
    const css = getComputedStyle(document.body);
    const tok = (n, fb) => (css.getPropertyValue(n) || "").trim() || fb;
    return {
      bg:   tok("--bg-primary",     "#0c0e14"),
      axis: tok("--text-secondary", "#888"),
      grid: tok("--rule-soft",      "rgba(255,255,255,0.06)"),
      text: tok("--text-primary",   "#ccc"),
      mut:  tok("--text-muted",     "#555"),
    };
  },

  _drawVolcano() {
    const canvas = document.getElementById("volcano-canvas");
    const V = this._volcano;
    if (!canvas || !V.data) return;
    const { w: cssW, h: cssH } = V.size || this._volcanoSizeFor(350);
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(cssW * dpr); canvas.height = Math.round(cssH * dpr);
    canvas.style.width = cssW + "px"; canvas.style.height = cssH + "px";
    const ctx = canvas.getContext("2d"); ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Chart CHROME only — ground, axes, gridlines, labels. The volcano's POINT
    // colours stay in VOLCANO_COLORS, because those encode data and must keep
    // matching the legend badges and the Tools-tab launcher preview.
    //
    // Reading the tokens means one theme switch repaints the chart correctly,
    // and the chart follows the app whenever a surface token changes.
    const { bg, axis, grid, text, mut } = this._chartInk();
    // Needed below: the non-significant POINT colour is a data colour and
    // picks one of two literal greys by theme, deliberately, not from a token.
    const isLight = document.body.classList.contains("theme-light");
    const L = this._volcanoLayout(ctx, cssW, cssH);
    V.home = L.home; V.view = L.view;
    const VS = VOLCANO_SCALE;
    const margin = L.margin, pw = L.pw, ph = L.ph, v = L.view, R = L.rails;
    ctx.fillStyle = bg; ctx.fillRect(0, 0, cssW, cssH);
    const sx = (tx) => L.mx + (tx - v.xMin) / (v.xMax - v.xMin) * pw;
    const sy = (ty) => margin.top + ph - (ty - v.yMin) / (v.yMax - v.yMin) * ph;
    const x0 = margin.left, x1 = cssW - margin.right, y0 = margin.top, y1 = margin.top + ph;
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, y0, x1 - x0, ph); ctx.clip();
    // The rails' own ground, and the band where a gene is not significant
    // (under p adj 0.05, across the rails too).
    ctx.fillStyle = mut;
    ctx.globalAlpha = 0.07;
    for (const r of [R.a, R.b]) if (r) ctx.fillRect(r.x, y0, r.w, ph);
    const cut = sy(VS.ev(-Math.log10(0.05)));
    ctx.globalAlpha = 0.09;
    if (cut < y1) ctx.fillRect(x0, Math.max(y0, cut), x1 - x0, y1 - Math.max(y0, cut));
    ctx.globalAlpha = 1;
    ctx.strokeStyle = grid; ctx.lineWidth = 0.5; ctx.setLineDash([3, 3]);
    for (const p of [0.05, 0.01, 0.001]) {
      const yy = sy(VS.ev(-Math.log10(p)));
      if (yy < y0 || yy > y1) continue;
      ctx.beginPath(); ctx.moveTo(x0, yy); ctx.lineTo(x1, yy); ctx.stroke();
    }
    const z = sx(0);
    if (z >= L.mx && z <= L.mx + pw) {
      ctx.beginPath(); ctx.moveTo(z, y0); ctx.lineTo(z, y1); ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.strokeStyle = grid; ctx.lineWidth = 1;
    for (const ex of [R.b && R.b.x + R.b.w, R.a && R.a.x]) {
      if (!ex) continue;
      ctx.beginPath(); ctx.moveTo(ex + 0.5, y0); ctx.lineTo(ex + 0.5, y1); ctx.stroke();
    }
    const dots = [];
    const sorted = [...V.data].sort((a, b) => (a.sig ? 1 : 0) - (b.sig ? 1 : 0));
    for (const d of sorted) {
      if (!Number.isFinite(d.ty) || (!d.rail && !Number.isFinite(d.tx))) continue;
      const r = d.sig ? 3.5 : 2.5;
      const yy = sy(d.ty);
      let xx;
      if (d.rail) {
        const rail = d.rail === "a" ? R.a : R.b;
        xx = rail.x + rail.w / 2 + d.jit * rail.w * 0.6;
      } else {
        xx = sx(d.tx);
        // A zoomed view leaves the genes beyond its sides out of the fold-change
        // plot; the home view holds every dot whole.
        if (xx < L.mx - r || xx > L.mx + pw + r) continue;
      }
      if (yy < y0 - r || yy > y1 + r) continue;
      const color = !d.sig ? (isLight ? VOLCANO_COLORS.neutralLight : VOLCANO_COLORS.neutralDark)
                  : d.enrichA ? VOLCANO_COLORS.upA : VOLCANO_COLORS.upB;
      ctx.fillStyle = color;
      ctx.beginPath(); ctx.arc(xx, yy, r, 0, Math.PI * 2); ctx.fill();
      if (xx >= x0 && xx <= x1 && yy >= y0 && yy <= y1) dots.push({ x: xx, y: yy, gene: d });
    }
    ctx.restore();
    // Axes
    ctx.strokeStyle = axis; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x0, y1); ctx.lineTo(x1, y1); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x0, y1); ctx.stroke();
    ctx.fillStyle = text; ctx.font = this.VOLCANO_TITLE_FONT;
    // log2FC is log2(A / B): genes higher in A are on the right, as in the
    // Differential Expression and Atlas volcanoes.
    ctx.textAlign = "center"; ctx.fillText("log₂FC (B↑ ← → A↑)", L.mx + pw / 2, cssH - 4);
    ctx.save(); ctx.translate(11, margin.top + ph / 2); ctx.rotate(-Math.PI / 2);
    ctx.fillText("-log₁₀(p adj)", 0, 0); ctx.restore();
    ctx.font = this.VOLCANO_TICK_FONT; ctx.fillStyle = mut;
    ctx.textAlign = "center";
    for (const t of L.xTicks) ctx.fillText(t.s, t.x, y1 + 13);
    ctx.textAlign = "right";
    for (const t of L.yTicks) ctx.fillText(t.s, margin.left - 5, t.y + 3);
    // The rails' names, above them.
    ctx.font = this.VOLCANO_RAIL_FONT;
    if (R.b) { ctx.textAlign = "left"; ctx.fillText("only in B", R.b.x, y0 - 4); }
    if (R.a) { ctx.textAlign = "right"; ctx.fillText("only in A", R.a.x + R.a.w, y0 - 4); }
    canvas._dotPositions = dots;
    canvas._cssW = cssW; canvas._cssH = cssH;
    canvas._volcanoMargin = margin;
    canvas._volcanoLayout = L;
  },

  // Every zoomed or panned view comes through here. -log10 p is never below 0,
  // so 0 always keeps at least `pad` px above the x axis and the dots of genes
  // at p adj = 1 are never cut; with views never wider than home (the wheel's
  // cap), that also keeps yMin at or above the home view's.
  //   keep "span" (pan): slide the view up, its height unchanged;
  //   keep "top" (wheel): raise the bottom, the top unchanged.
  _setVolcanoView(view, keep) {
    const V = this._volcano;
    const canvas = document.getElementById("volcano-canvas");
    const L = canvas && canvas._volcanoLayout;
    if (!L || !V.home) return;
    const pad = this.VOLCANO_GEOM.pad;
    if (keep === "span") {
      const floor = -(view.yMax - view.yMin) * pad / L.ph;
      if (view.yMin < floor) { view.yMax += floor - view.yMin; view.yMin = floor; }
    } else {
      const floor = -view.yMax * pad / (L.ph - pad);
      if (view.yMin < floor) view.yMin = floor;
    }
    const h = V.home;
    V.atHome = view.xMin === h.xMin && view.xMax === h.xMax && view.yMin === h.yMin && view.yMax === h.yMax;
    V.view = view;
    this._drawVolcano();
  },

  // p adj from its -log10, so a value under 1e-308, which 10^-x turns into 0,
  // still reads as a number ("9.12e-350", not "0.00e+0").
  _fmtVolcanoP(nlp) {
    if (!(nlp > 4)) return Math.pow(10, -(nlp || 0)).toFixed(4);
    let e = Math.floor(-nlp), m = Math.pow(10, -nlp - e);
    if (m >= 9.995) { m = 1; e += 1; }
    return `${m.toFixed(2)}e${e}`;
  },

  // Client coordinates -> the canvas's CSS px.
  _volcanoPoint(e, canvas) {
    const rect = canvas.getBoundingClientRect();
    const w = canvas._cssW || rect.width, h = canvas._cssH || rect.height;
    return {
      x: (e.clientX - rect.left) * (w / (rect.width || w || 1)),
      y: (e.clientY - rect.top) * (h / (rect.height || h || 1)),
      sx: w / (rect.width || w || 1), sy: h / (rect.height || h || 1),
    };
  },

  _wireVolcano() {
    const canvas = document.getElementById("volcano-canvas");
    if (!canvas || canvas._wired) return;
    canvas._wired = true;
    const tooltip = document.getElementById("volcano-tooltip");
    const hideTip = () => { if (tooltip) tooltip.style.display = "none"; };
    // Wheel: zoom about the pointer. Never out past the home view (there is
    // nothing out there, and the room below p adj = 1 would fall under a dot's
    // radius) nor in past 1/1000 of it (ticks would need ten decimals).
    canvas.addEventListener("wheel", e => {
      const V = this._volcano, L = canvas._volcanoLayout;
      if (!V.view || !V.home || !L) return;
      e.preventDefault();
      const v = V.view, home = V.home, m = L.margin;
      const pt = this._volcanoPoint(e, canvas);
      const clamp = (a, lo, hi) => Math.max(lo, Math.min(hi, a));
      const fx = clamp(v.xMin + (pt.x - L.mx) / L.pw * (v.xMax - v.xMin), v.xMin, v.xMax);
      const fy = clamp(v.yMin + (m.top + L.ph - pt.y) / L.ph * (v.yMax - v.yMin), v.yMin, v.yMax);
      const k = e.deltaY < 0 ? 0.85 : 1.18;
      let xMin = fx - (fx - v.xMin) * k, xMax = fx + (v.xMax - fx) * k;
      let yMin = fy - (fy - v.yMin) * k, yMax = fy + (v.yMax - fy) * k;
      const hx = home.xMax - home.xMin, hy = home.yMax - home.yMin;
      if (xMax - xMin >= hx) { xMin = home.xMin; xMax = home.xMax; }
      if (yMax - yMin >= hy) { yMin = home.yMin; yMax = home.yMax; }
      if (xMax - xMin < hx * 1e-3 || yMax - yMin < hy * 1e-3) return;
      this._setVolcanoView({ xMin, xMax, yMin, yMax }, "top");
    }, { passive: false });
    canvas.addEventListener("dblclick", () => {
      this._volcano.atHome = true;
      this._drawVolcano();
    });
    // Drag: pan. The window listeners live only for the drag, so a canvas that
    // was re-rendered away leaves none behind.
    canvas.addEventListener("mousedown", e => {
      if (e.button !== 0 || !this._volcano.view) return;
      const start = { x: e.clientX, y: e.clientY, view: { ...this._volcano.view } };
      this._volcano.drag = start;
      hideTip();
      const move = (ev) => {
        const L = canvas._volcanoLayout;
        if (this._volcano.drag !== start || !L) return;
        const pt = this._volcanoPoint(ev, canvas), v = start.view;
        const dx = (ev.clientX - start.x) * pt.sx / L.pw * (v.xMax - v.xMin);
        const dy = (ev.clientY - start.y) * pt.sy / L.ph * (v.yMax - v.yMin);
        if (!dx && !dy) return;
        this._setVolcanoView({ xMin: v.xMin - dx, xMax: v.xMax - dx, yMin: v.yMin + dy, yMax: v.yMax + dy }, "span");
      };
      const up = () => {
        if (this._volcano.drag === start) this._volcano.drag = null;
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
    // Hover: the nearest dot within 8 px.
    canvas.addEventListener("mousemove", e => {
      if (this._volcano.drag || !canvas._dotPositions || !tooltip) return;
      const pt = this._volcanoPoint(e, canvas);
      let nearest = null, nd = 64;
      for (const p of canvas._dotPositions) {
        const d2 = (p.x - pt.x) ** 2 + (p.y - pt.y) ** 2;
        if (d2 < nd) { nd = d2; nearest = p; }
      }
      if (!nearest) { hideTip(); return; }
      const g = nearest.gene;
      const enrich = g.enrichA ? "enriched in A" : "enriched in B";
      tooltip.innerHTML = `<b>${escapeHtml(g.name)}</b><br>log₂FC: ${g.rail ? "—" : g.log2FC.toFixed(2)} <span class="muted">(${enrich})</span><br>p adj: ${this._fmtVolcanoP(g.negLogP)}${
        g.rail ? `<br><span class="muted">expressed only in ${g.rail === "a" ? "A" : "B"}: in the side rail</span>` : ""}`;
      // `.volcano-tooltip` has `display: none` in CSS as the base rule;
      // clearing the inline style would let the CSS rule re-hide it. Set
      // an explicit block override.
      tooltip.style.display = "block";
      // In the wrap's coordinates (it is the positioned parent), and flipped to
      // the pointer's other side rather than run past the wrap's edge, which
      // would give the panel a horizontal scrollbar.
      const wrap = canvas.parentElement;
      const wr = wrap.getBoundingClientRect();
      const cx = e.clientX - wr.left - (wrap.clientLeft || 0);
      const cy = e.clientY - wr.top - (wrap.clientTop || 0);
      const tw = tooltip.offsetWidth || 0, th = tooltip.offsetHeight || 0;
      const left = cx + 8 + tw > wrap.clientWidth ? Math.max(0, cx - 8 - tw) : cx + 8;
      const top = cy + 8 + th > wrap.clientHeight ? Math.max(0, cy - 8 - th) : cy + 8;
      tooltip.style.left = left + "px";
      tooltip.style.top = top + "px";
    });
    canvas.addEventListener("mouseleave", hideTip);
  },
};

// ---- Significance labels ----------------------------------------------------
// The test and its BH correction run on the server (backend/diffexp.py); the
// bar list labels each gene by its -log10 adjusted p.
function sigLabel(negLog10Padj) {
  if (negLog10Padj > 3) return "***";
  if (negLog10Padj > 2.3) return "**·";
  if (negLog10Padj > 2) return "**";
  if (negLog10Padj > 1.3) return "*";
  return "ns";
}
