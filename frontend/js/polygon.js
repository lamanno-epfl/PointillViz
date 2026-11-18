// PointillViz — polygon lasso + region summary.
//
// Vertices are always stored in data/world coordinates — 2D: data x,y; 3D:
// world x,y on the camera-target Z=0 plane — never raw screen pixels. That
// means the committed outline can be re-projected to whatever the CURRENT
// screen looks like (pan, zoom, or a canvas resize from the region panel
// opening/closing) via VIEWER.projectToScreen, exactly like real cell data
// is re-projected every frame.
//
// In 2D, we run a data-coord point-in-polygon test directly against cells.
//
// In 3D, we project each cell's [x,y,z] to screen via the viewport, and
// project the polygon's own vertices to that same current screen space,
// then run point-in-polygon in screen pixels. The active X/Y/Z-Slab
// intersection (VIEWER.isCellInsideSlabs) is honored.

// Screen-pixel drag distance below which a rectangle/circle attempt is
// treated as an accidental click, not a completed selection.
const MIN_SHAPE_DRAG_PX = 6;

const POLYGON = {
  // Two deliberately separate flags — never collapse them back into one:
  //
  // sessionActive: true from the moment the user arms Lasso until the
  // session is explicitly ENDED (cancelling before completing, closing a
  // completed result via the button/Escape/region ×, another tool's mutex
  // claim, or a dataset switch). Controls the button's blue state and
  // whether the region panel may be shown at all. Completing a valid
  // selection does NOT end the session — the button stays blue and the
  // result stays visible until the session is explicitly closed.
  //
  // drawingArmed: true only while pointer gestures are currently being
  // accepted — armed and waiting for the first pointer-down, OR mid-drag
  // (`drawing` also true then). Controls the camera lock. Goes false the
  // instant a selection completes (camera restored, but sessionActive stays
  // true) OR the session is closed. A cell selection can only ever be drawn
  // while sessionActive && drawingArmed both hold.
  sessionActive: false,
  drawingArmed: false,
  drawing: false,
  // Data/world-coord vertices (2D: data x,y; 3D: world x,y on the Z=0
  // plane) — never raw screen pixels. See file header for why.
  vertices: [],
  selectedIndices: null,
  // WHERE the currently published selection came from: "lasso" for a drawn
  // region, "slab" for the Slab tab's "Analyze active volume". Only used for
  // lifecycle decisions that genuinely differ between the two — that is the
  // stale notice, which must never mark a hand-drawn region outdated just
  // because a slab moved. null whenever nothing is published.
  selectionSource: null,
  // The 2D shape of the published selection — {kind: "polygon", points} in
  // viewer coordinates — or null when it has none (a slab, a volume, a 3D
  // projection, a selection combined from several). See selectionGeometry().
  _selGeom: null,
  // The last polygon selectByDataPolygon() evaluated, with the array it
  // returned: published unchanged, that array's shape is this polygon.
  _dataPolygon: null,
  // Generation counter for /api/region_summary. A slow answer belonging to an
  // earlier selection must not paint over a newer one.
  _summaryToken: 0,
  // pointerId captured in _onMouseDown, released once the drag ends (success,
  // invalid attempt, cancel, or pointercancel) — never left dangling.
  _capturedPointerId: null,

  // Central selection-shape state (single source of truth — the menu's
  // visual "checked" state is always derived FROM this, never a separate
  // UI-only flag). "freehand" is the default, so the lasso draws freehand
  // until another shape is picked from the menu.
  shapeMode: "freehand",    // "freehand" | "rectangle" | "circle"
  shapeMenuOpen: false,
  _dragAnchor: null,        // {sx, sy} screen-pixel anchor for rect/circle drags

  // ---- editable projection shapes ---------------------------------------
  // A drawn Freehand / Rectangle / Circle does not freeze into a dead outline:
  // it stays one editable object with handles, exactly as the 3D Volume does.
  // The phase machine is deliberately the same one VOLSEL uses, for the same
  // reason — it is the only thing that decides what a drag on empty space
  // means:
  //
  //   "placing-a"  no Region A yet — the armed lasso draws it
  //   "ready-a"    A exists — free drags belong to the VIEWER (pan/orbit/zoom);
  //                only A's own handles and its interior are grabbable
  //   "placing-b"  the Region-B CTA was pressed — one drawing gesture makes B
  //   "ready-b"    B exists — free drags are the viewer's again
  //   "locked"     the comparison window is open; nothing is editable
  //
  // `shape` is a small parametric description of the live region. `vertices`
  // is the closed data-space contour that _select() tests, so drawn and
  // edited regions share one membership definition; an edit simply rebuilds
  // those vertices and re-runs the same test.
  editPhase: "placing-a",
  shape: null,              // {kind, pts, c?, r?} in DATA coords
  shapeA: null,             // A's frozen description while B is being built
  _verticesA: null,         // A's frozen contour while B is being built
  _edit: null,              // the gesture in flight, or null
  _editMoved: false,
  _editCaptured: null,
  _editCameraHeld: false,

  // Controls ONLY drawingArmed (the camera lock / gesture-acceptance flag)
  // — never touches sessionActive, selectedIndices, or the region panel.
  // setActive(true) also starts a brand-new session (sessionActive=true);
  // it's only ever called for arming from a fully closed session (see
  // toggleActive/the button click handler), so there's nothing previous to
  // preserve. setActive(false) just ends the camera lock/gesture window —
  // this is what runs the instant a valid selection completes (see
  // _onMouseUp), leaving the button blue and the result on screen — as well
  // as what external callers like COMPARE.startDrawB() call purely to make
  // sure Lasso isn't currently mid-gesture before another tool takes pointer
  // ownership (a harmless no-op there, since by the time that's reachable a
  // selection has already completed and drawingArmed is already false).
  setActive(on) {
    const next = !!on;
    if (this.drawingArmed === next) return;
    this.drawingArmed = next;
    if (next) this.sessionActive = true;
    $("#btn-polygon").classList.toggle("btn-primary", this.sessionActive);
    $("#btn-polygon").setAttribute("aria-expanded", "false"); // menu always starts closed on (de)activation
    // Disable deck.gl's OWN controller (not just a visual/CSS trick) so the
    // exact pointer gesture used to draw can't also pan/rotate/zoom the
    // camera underneath the selection. See VIEWER._setCameraInteractive for
    // why simply calling deck.setProps({controller}) isn't enough on its
    // own (the View instances' own `controller: true` overrides it).
    VIEWER._setCameraInteractive?.(!this.drawingArmed);
    // Suppress touch scroll/gesture + text-selection interference while
    // drawing (mouse already covered by e.preventDefault() in _onMouseDown).
    const wrap = $("#viewer-canvas-wrap");
    if (wrap) wrap.style.touchAction = this.drawingArmed ? "none" : "";
    if (next) {
      // Arming: reset only the transient IN-PROGRESS drawing state
      // (never-committed vertices from a stale drag, if any). Reachable
      // only from a fully closed session, so there is no previous
      // selection/region panel to preserve or worry about here.
      this.vertices = [];
      this.drawing = false;
      this._dragAnchor = null;
      VIEWER._setActiveTool?.("lasso");
      this.openShapeMenu();
    } else {
      // Ending the camera lock/gesture window only — sessionActive,
      // selectedIndices, the region panel, and the outline highlight are
      // deliberately left untouched (see the method comment above).
      if (VIEWER._activeTool === "lasso") VIEWER._activeTool = null;
      this.drawing = false;
      this._dragAnchor = null;
      this.closeShapeMenu(false);
    }
  },

  // Toggles the Lasso tool — mirrors "click the Lasso button" semantics,
  // used by both the button's own click handler and the 'p' keyboard
  // shortcut so the two stay in lockstep. Starts a brand-new session if
  // none is active; otherwise fully ends whatever session is currently
  // showing (armed, mid-drag, or a completed result) — see closeSession().
  toggleActive() {
    if (!this.sessionActive) this.setActive(true);
    else this.closeSession();
  },

  // Fully ends the Lasso session, whichever sub-state it's in — armed,
  // mid-drag, or showing a completed result: releases any pointer capture,
  // ends the camera lock (setActive(false)), un-blues the button
  // (sessionActive=false), and clears selectedIndices/vertices/the outline
  // highlight/the region panel (clear()). This is the SINGLE exit used by:
  // clicking the blue Lasso button again (whether mid-draw or after
  // completion — per the "no new selection while results remain open" rule,
  // a new session can only ever start from a fully closed one, so there is
  // no "preserve the old result while re-arming" case to special-case),
  // Escape, another tool's mutex claim, the region panel's ×
  // button, and dataset switch. Safe to call unconditionally/idempotently
  // from any state, including an already-closed one.
  closeSession() {
    this._releaseCapture();
    this.setActive(false);
    this.sessionActive = false;
    // Explicit, unconditional — setActive(false) may have early-returned
    // above if drawingArmed was already false (e.g. closing an already-
    // completed, non-drawing session), in which case its own button-class
    // update would never have run against the sessionActive flip just above.
    $("#btn-polygon").classList.remove("btn-primary");
    // The 3D Volume shape is the one selection tool whose geometry does NOT
    // live in this.vertices and whose overlay is not #lasso-svg — clear()
    // below cannot reach either, so without this the sphere and its handles
    // outlive the session that produced them.
    //
    // Placed BEFORE clear() on purpose: tearing the volume down can cancel an
    // in-flight Region-B comparison, whose existing restore path republishes
    // Region A's outline and reopens the region panel. Running it first lets
    // clear() have the last word, so a full close always ends closed.
    //
    // This is the ONE wiring point. Every existing route into closeSession()
    // — the region panel's ×, re-clicking the active Lasso button, Escape,
    // a dataset switch — therefore gets the complete exit for free, and no
    // second #region-close handler exists to drift out of step.
    if (typeof VOLSEL !== "undefined") VOLSEL.closeSession?.();
    this.clear();
  },

  _releaseCapture() {
    const wrap = $("#viewer-canvas-wrap");
    if (wrap && wrap.releasePointerCapture && this._capturedPointerId != null) {
      try { wrap.releasePointerCapture(this._capturedPointerId); } catch (_) {}
    }
    this._capturedPointerId = null;
  },

  // ---- selection-shape menu -------------------------------------------
  setShapeMode(mode) {
    if (!["freehand", "rectangle", "circle", "volume"].includes(mode)) return;
    // "volume" is a genuine 3D shape, not a screen-space outline. Offered only
    // where it can work; asking for it anywhere else is ignored, so 2D and the
    // UMAP keep the projection shapes.
    if (mode === "volume" && !(typeof VOLSEL !== "undefined" && VOLSEL.available())) return;
    this.shapeMode = mode;
    $$("#lasso-shape-menu [data-shape]").forEach(btn => {
      btn.setAttribute("aria-checked", String(btn.dataset.shape === mode));
    });
    if (typeof VOLSEL !== "undefined") {
      if (mode === "volume") {
        // The 3D tool owns the pointer from here; the projection lasso's own
        // gesture window is closed so the two can never both be armed.
        //
        // drawingArmed is dropped explicitly. It is the flag that keeps the
        // deck controller disabled for a whole armed lasso session, and the 3D
        // volume must NOT hold the camera that way — the user has to orbit
        // freely between edits. VOLSEL takes the camera per gesture instead.
        // sessionActive is deliberately left alone, so the Lasso button stays
        // lit and Escape still closes the session.
        this.drawing = false;
        this._dragAnchor = null;
        this.drawingArmed = false;
        VOLSEL.activate();
      } else {
        // Leaving the volume shape keeps whatever region is already published
        // — switching shapes is not a reason to discard a finished selection.
        // Only when the volume IS the armed tool: deactivating it ends a Region
        // B draft, and a projection Region B picks its shape from this menu.
        if (VOLSEL.active) VOLSEL.deactivate({ keepSelection: true });
        // Hand the camera policy back to the screen-space lasso: while a
        // session is armed it owns the camera for the whole draw, which is the
        // behaviour VOLSEL.activate() undoes on the way in.
        if (this.sessionActive) {
          this.drawingArmed = true;
          VIEWER._setActiveTool?.("lasso");
          VIEWER._setCameraInteractive?.(false);
        }
      }
    }
  },

  // Which level of the shape menu is on screen.
  //
  //   "root"        the two kinds of selection: Projection | 3D Object
  //   "projection"  Freehand | Rectangle | Circle
  //   "object"      the deformable 3D volume
  //
  // Only 3D spatial datasets ever see "root": in 2D and the UMAP there is
  // exactly one kind of selection, so the menu is the flat list of three and
  // this is pinned to "projection".
  shapeMenuLevel: "root",

  // Is this dataset one where the 3D Object branch exists at all? Same single
  // source of truth as the 3D Volume entry.
  _shapeMenuIs3D() {
    return (typeof VOLSEL !== "undefined") && VOLSEL.available();
  },

  // THE one place that decides what the menu shows. Called whenever the menu
  // opens and whenever a level changes, so a dataset switch or a geometry
  // change can never leave a level — or the 3D-only entries — on screen where
  // they cannot work.
  _renderShapeMenu() {
    const menu = $("#lasso-shape-menu");
    if (!menu) return;
    const is3D = this._shapeMenuIs3D();
    // A dataset that lost its third dimension cannot stay on a 3D level, and
    // cannot keep "volume" as the active shape either.
    if (!is3D) {
      this.shapeMenuLevel = "projection";
      if (this.shapeMode === "volume") this.setShapeMode("freehand");
    } else if (this.shapeMenuLevel !== "projection" && this.shapeMenuLevel !== "object") {
      this.shapeMenuLevel = "root";
    }
    const lvl = this.shapeMenuLevel;
    const showCats = is3D && lvl === "root";
    const showProjection = lvl === "projection";
    const showObject = is3D && lvl === "object";

    menu.querySelectorAll(".lasso-cat-opt").forEach(b => { b.hidden = !showCats; });
    const back = menu.querySelector(".lasso-back");
    // Back only exists where there is a level above: never in 2D/UMAP.
    if (back) back.hidden = !(is3D && lvl !== "root");
    menu.querySelectorAll("[data-shape]").forEach(b => {
      b.hidden = (b.dataset.shape === "volume") ? !showObject : !showProjection;
    });
  },

  // An alias of _renderShapeMenu() for callers that only care about the
  // 3D-only entries being correct for the loaded dataset.
  _syncShapeMenuAvailability() { this._renderShapeMenu(); },

  // Move between levels. Focus follows to the first entry that is actually on
  // screen, so keyboard users land somewhere real after every step.
  setShapeMenuLevel(level) {
    if (!this._shapeMenuIs3D()) return;
    this.shapeMenuLevel = level;
    this._renderShapeMenu();
    const items = this._visibleMenuItems();
    const checked = items.find(b => b.getAttribute("aria-checked") === "true");
    (checked || items[0])?.focus();
  },

  // Every entry the user can currently see, in DOM order. Hidden entries are
  // excluded, which is what keeps them out of arrow-key navigation as well as
  // out of the tab order.
  _visibleMenuItems() {
    const menu = $("#lasso-shape-menu");
    if (!menu) return [];
    return Array.from(menu.querySelectorAll(".lasso-shape-opt")).filter(b => !b.hidden);
  },

  // Escape, staged. Inside a sub-level it steps BACK to the first level rather
  // than throwing the whole menu away; at the first level (or in 2D, where
  // there is only one level) it reports false and the caller closes the menu.
  // Returns true when it handled the key.
  escapeShapeMenu() {
    if (!this.shapeMenuOpen) return false;
    if (!this._shapeMenuIs3D() || this.shapeMenuLevel === "root") return false;
    this.setShapeMenuLevel("root");
    return true;
  },

  openShapeMenu() {
    const btn = $("#btn-polygon"), menu = $("#lasso-shape-menu");
    if (!btn || !menu) return;
    // Re-opening always starts at the top in 3D, so the user is never dropped
    // back into whichever branch they happened to leave last time.
    this.shapeMenuLevel = "root";
    this._renderShapeMenu();
    menu.style.display = "flex";
    btn.setAttribute("aria-expanded", "true");
    this.shapeMenuOpen = true;
    // Position after layout so offsetWidth/Height are real; clamp inside the
    // viewport and flip above the button if there's no room below (same
    // pattern as openColorPicker in tabs.js).
    requestAnimationFrame(() => {
      const r = btn.getBoundingClientRect();
      const mw = menu.offsetWidth, mh = menu.offsetHeight;
      let top = r.bottom + 6;
      if (top + mh > window.innerHeight - 8) top = r.top - mh - 6;
      top = Math.max(8, top);
      let left = r.left;
      if (left + mw > window.innerWidth - 8) left = window.innerWidth - mw - 8;
      if (left < 8) left = 8;
      menu.style.top = `${top}px`;
      menu.style.left = `${left}px`;
    });
    const items = this._visibleMenuItems();
    const checked = items.find(b => b.getAttribute("aria-checked") === "true");
    (checked || items[0])?.focus();
  },

  closeShapeMenu(returnFocus) {
    const btn = $("#btn-polygon"), menu = $("#lasso-shape-menu");
    if (!menu || menu.style.display === "none") { this.shapeMenuOpen = false; return; }
    menu.style.display = "none";
    btn?.setAttribute("aria-expanded", "false");
    this.shapeMenuOpen = false;
    if (returnFocus) btn?.focus();
  },

  clear() {
    // A full clear ends any gesture in flight and hands the viewer back, then
    // drops the editable object along with its frozen Region-A copy. Safe to
    // call repeatedly: _endEditGesture and the assignments below are all
    // idempotent, so several close/reset paths in a row cannot resurrect a
    // shape or a selection.
    this._endEditGesture();
    this._releaseEditCamera();
    this.editPhase = "placing-a";
    this.shape = null;
    this.shapeA = null;
    this._verticesA = null;
    this.drawing = false;
    this.vertices = [];
    this.selectedIndices = null;
    this.selectionSource = null;
    this._selGeom = null;
    this._dataPolygon = null;
    // Any summary still in flight belongs to the selection being dropped.
    this._summaryToken++;
    this.setRegionStale(false);
    this._renderSVG();
    VIEWER.setSelectionOutline?.(null);
    $("#region-panel").style.display = "none";
  },

  _renderSVG(_isSettlePass) {
    const line = $("#lasso-line"), poly = $("#lasso-poly");
    // Vertices are data/world coords in both modes; projectToScreen already
    // branches on VIEWER.view3D internally, so this always reflects the
    // CURRENT canvas size and camera — no stale screen pixels.
    const pts = this.vertices.map(([x, y]) => {
      const s = VIEWER.projectToScreen(x, y);
      return s ? [s[0], s[1]] : [0, 0];
    });
    const ptStr = pts.map(p => `${p[0]},${p[1]}`).join(" ");
    // Freehand previews as an open, growing polyline while the pointer is
    // still down. Rectangle/circle are always regenerated as a full closed
    // shape on every move (see _updateShapeDrag), so they preview as the
    // actual closed outline from the first meaningful move onward — reusing
    // the same two SVG elements as freehand/committed, no new markup.
    // While Region B is being built the live contour is B and belongs in the
    // ORANGE pair, with frozen Region A holding the blue pair as a reference.
    // Both element pairs already exist for the comparison workflow, so this
    // needs no new markup and keeps the established A/B colours.
    const editingB = this._editingB();
    const lineB = $("#lasso-line-b"), polyB = $("#lasso-poly-b");
    const target = editingB ? { line: lineB, poly: polyB } : { line, poly };
    const clear = (el) => el?.setAttribute("points", "");
    clear(line); clear(poly); clear(lineB); clear(polyB);
    if (editingB && this._verticesA && this._verticesA.length >= 3) {
      const aPts = this._verticesA.map(([x, y]) => {
        const s = VIEWER.projectToScreen(x, y);
        return s ? `${s[0]},${s[1]}` : "0,0";
      }).join(" ");
      poly.setAttribute("points", aPts);
    }
    if (this.drawing && this.shapeMode === "freehand") {
      target.line.setAttribute("points", ptStr);
    } else if (pts.length >= 3) {
      target.poly.setAttribute("points", ptStr);
    }
    // 3D only: projectToScreen's 3D path reads deck's getViewports()[0],
    // which can still be mid-update at the exact moment this fires
    // synchronously from onViewStateChange's fan-out (deck.gl resolves its
    // own viewport asynchronously) — the same risk this file's 2D math
    // already sidesteps by never touching getViewports() at all. A single
    // rAF-deferred follow-up "settle" pass re-reads the (by-then final)
    // viewport, without recursing further (_isSettlePass gates it to one).
    this._renderEditHandles();
    if (VIEWER.view3D && !_isSettlePass) {
      requestAnimationFrame(() => this._renderSVG(true));
    }
  },

  // Handles live in their own group inside #lasso-svg, created lazily, so
  // they need no markup of their own. They are the only children that take
  // pointer events, and they exist only while the shape is genuinely editable
  // — never while a comparison window is open, and never for a frozen A.
  _renderEditHandles() {
    const svg = $("#lasso-svg");
    if (!svg) return;
    let g = $("#lasso-handles");
    if (!g) {
      g = document.createElementNS("http://www.w3.org/2000/svg", "g");
      g.id = "lasso-handles";
      svg.appendChild(g);
    }
    if (!this._editing() || !this.shape || this.drawing) { g.innerHTML = ""; return; }
    const H = this._editHandles();
    if (!H) { g.innerHTML = ""; return; }
    const f = (v) => v.toFixed(1);
    const R = this.EDIT_HANDLE_R;
    let html = "";
    if (H.corners) {
      H.corners.forEach((c, i) => {
        html += `<circle class="lasso-handle lasso-handle-corner" data-corner="${i}" cx="${f(c[0])}" cy="${f(c[1])}" r="${R}"><title>Drag this corner</title></circle>`;
      });
    }
    if (H.grip) {
      const isCircle = this.shape.kind === "circle";
      html += `<line class="lasso-spoke" x1="${f(H.centre[0])}" y1="${f(H.centre[1])}" x2="${f(H.grip[0])}" y2="${f(H.grip[1])}"/>` +
        `<circle class="lasso-handle lasso-handle-grip" cx="${f(H.grip[0])}" cy="${f(H.grip[1])}" r="${R}">` +
        `<title>${isCircle ? "Change the radius" : "Resize the region"}</title></circle>`;
    }
    html += `<circle class="lasso-handle lasso-handle-centre" cx="${f(H.centre[0])}" cy="${f(H.centre[1])}" r="${R + 1}"><title>Move the region</title></circle>`;
    g.innerHTML = html;
  },

  _onMouseDown(e) {
    // A finished shape is editable, so its handles and its interior get first
    // refusal on the press. _onEditDown returns false when the press missed
    // it, and then this falls through untouched — to the drawing path below
    // if the lasso is armed, otherwise to the viewer's own navigation.
    if (this._onEditDown(e)) return;
    if (!this.drawingArmed || VIEWER._activeTool !== "lasso") return;
    // The 3D Volume shape has its OWN pointer handling (volsel.js). Both live
    // on the same wrap and share the "lasso" tool slot, so the screen-space
    // path must stand down while the volume shape is the armed one.
    if (this.shapeMode === "volume") return;
    const wrap = $("#viewer-canvas-wrap"); const rect = wrap.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    this.drawing = true;
    if (this.shapeMode === "freehand") {
      const p = VIEWER.unprojectToData(sx, sy);
      this.vertices = [[p[0], p[1]]];
    } else {
      // Rectangle/circle: remember the screen-pixel anchor (first corner /
      // center) and rebuild the full closed shape from scratch on every
      // move — see _updateShapeDrag.
      this._dragAnchor = { sx, sy };
      this.vertices = [];
    }
    // The shape menu auto-opens on arm (see setActive) and otherwise has no
    // other trigger to close once drawing actually starts. Left open, a
    // SINGLE Escape press mid-drag would only close this menu (per the
    // "staged Escape" handling in app.js) instead of cancelling the drawing
    // — closing it here the instant a real gesture begins guarantees Escape
    // always cancels drawing in one press once the user is actively drawing.
    this.closeShapeMenu(false);
    // Pointer capture keeps move/up events targeting this element even if
    // the pointer leaves #viewer-canvas-wrap mid-drag (fast drags, trackpad).
    if (wrap.setPointerCapture && e.pointerId != null) {
      try { wrap.setPointerCapture(e.pointerId); this._capturedPointerId = e.pointerId; } catch (_) {}
    }
    e.preventDefault(); e.stopPropagation();
  },

  _onMouseMove(e) {
    if (this._edit) { this._onEditMove(e); return; }
    if (!this.drawing || VIEWER._activeTool !== "lasso") return;
    const wrap = $("#viewer-canvas-wrap"); const rect = wrap.getBoundingClientRect();
    const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
    if (this.shapeMode === "freehand") {
      // throttle: only add if moved > 4 px from last (re-project the last
      // data/world vertex to the current screen to compare in pixel space)
      const last = this.vertices[this.vertices.length - 1];
      const lastS = VIEWER.projectToScreen(last[0], last[1]);
      const lastSx = lastS ? lastS[0] : 0, lastSy = lastS ? lastS[1] : 0;
      if (Math.hypot(sx - lastSx, sy - lastSy) < 4) return;
      const p = VIEWER.unprojectToData(sx, sy);
      this.vertices.push([p[0], p[1]]);
      this._renderSVG();
    } else {
      this._updateShapeDrag(sx, sy);
    }
  },

  _onMouseUp(e) {
    if (this._edit) { this._onEditUp(e); return; }
    if (!this.drawing || VIEWER._activeTool !== "lasso") return;
    this.drawing = false;
    this._releaseCapture();
    if (this.shapeMode !== "freehand") {
      const wrap = $("#viewer-canvas-wrap"); const rect = wrap.getBoundingClientRect();
      const sx = e.clientX - rect.left, sy = e.clientY - rect.top;
      // Recompute once more at the exact release point — guarantees a
      // correct final shape even for a fast down→up with no move events.
      this._updateShapeDrag(sx, sy);
      const a = this._dragAnchor;
      const dragPx = a ? Math.hypot(sx - a.sx, sy - a.sy) : 0;
      this._dragAnchor = null;
      if (dragPx < MIN_SHAPE_DRAG_PX) { this.vertices = []; this._renderSVG(); return; }
    }
    if (this.vertices.length < 3) { this.vertices = []; this._renderSVG(); return; }
    // The drawn contour becomes an editable object rather than a dead line.
    // _captureShape() only DESCRIBES what was drawn — it does not rewrite
    // this.vertices — so this first publication is exactly the drawn contour.
    this._captureShape();
    if (this.editPhase === "placing-b") {
      // Region B's cells belong to the comparison flow, never to the published
      // Region A selection.
      this.editPhase = "ready-b";
      this._renderSVG();
      if (typeof COMPARE !== "undefined") COMPARE.onProjectionRegionBChanged?.(this._selectIndices());
      this.setActive(false);
      return;
    }
    this.editPhase = "ready-a";
    this._renderSVG();
    this._select();
    // A valid selection just completed — end the camera lock/gesture window
    // automatically (restore the camera, release the tool mutex) but leave
    // the SESSION active: the button stays blue and the just-shown region
    // panel/outline highlight stay visible until the session is explicitly
    // closed (button click, Escape, region ×). No further drawing gestures
    // are accepted while sessionActive && !drawingArmed (see _onMouseDown's
    // guard) — this is what enforces "no new selection while results remain
    // open".
    this.setActive(false);
  },

  // Pointer capture guarantees an eventual pointerup/pointercancel, but a
  // cancel (e.g. the OS intercepting a trackpad gesture) must still leave
  // the tool in a clean, non-drawing state rather than a stuck half-shape.
  _onPointerCancel() {
    if (this._edit) { this._abortEditGesture(); return; }
    if (!this.drawing) return;
    this.drawing = false;
    this.vertices = [];
    this._dragAnchor = null;
    this._releaseCapture();
    this._renderSVG();
  },

  // Rebuild the full closed shape in SCREEN space from the drag anchor to
  // (sx, sy), then convert each vertex to data/world coords — so the shape
  // "looks" screen-aligned/circular as it's drawn, but is stored the exact
  // same stable way freehand already is (see file header).
  _updateShapeDrag(sx, sy) {
    const a = this._dragAnchor;
    if (!a) return;
    let screenPts;
    if (this.shapeMode === "rectangle") {
      screenPts = [[a.sx, a.sy], [sx, a.sy], [sx, sy], [a.sx, sy]];
    } else if (this.shapeMode === "circle") {
      const r = Math.hypot(sx - a.sx, sy - a.sy);
      // More segments for a bigger on-screen radius so it stays visually
      // smooth at any size/pixel density; clamped to a sane range.
      const n = Math.max(24, Math.min(64, Math.round((2 * Math.PI * r) / 8)));
      screenPts = [];
      for (let i = 0; i < n; i++) {
        const ang = (i / n) * 2 * Math.PI;
        screenPts.push([a.sx + r * Math.cos(ang), a.sy + r * Math.sin(ang)]);
      }
    } else {
      return;
    }
    this.vertices = screenPts.map(([px, py]) => {
      const p = VIEWER.unprojectToData(px, py);
      return [p[0], p[1]];
    });
    this._renderSVG();
  },

  // =========================================================================
  // Editing a drawn projection shape
  // =========================================================================
  // Geometry only. Nothing here computes membership, publishes a selection or
  // requests a summary — that happens once, on pointer-up, through the very
  // same _select() a freshly drawn shape uses.

  EDIT_HANDLE_R: 7,          // drawn radius of a handle, px
  EDIT_GRAB_PX: 11,          // how close a press must be to grab a handle
  EDIT_EDGE_PX: 12,          // width of the freehand deform band, px
  MIN_EDIT_DRAG_PX: 3,       // below this a press is a click and changes nothing
  EDIT_DEFORM_SPAN: 0.18,    // deform falloff, as a fraction of the contour
  CIRCLE_SEGMENTS: 64,

  _editing() { return this.editPhase === "ready-a" || this.editPhase === "ready-b"; },
  _editingB() { return this.editPhase === "placing-b" || this.editPhase === "ready-b"; },

  // Describe the shape that was just drawn, WITHOUT touching its vertices.
  // The initial publication is therefore exactly the drawn contour; only a
  // deliberate edit rebuilds the contour from this.
  _captureShape() {
    const v = this.vertices;
    if (!v || v.length < 3) { this.shape = null; return; }
    const kind = this.shapeMode;
    if (kind === "circle") {
      let cx = 0, cy = 0;
      for (const [x, y] of v) { cx += x; cy += y; }
      cx /= v.length; cy /= v.length;
      let r = 0;
      for (const [x, y] of v) r += Math.hypot(x - cx, y - cy);
      r /= v.length;
      this.shape = { kind: "circle", c: [cx, cy], r, pts: v.map(p => p.slice()) };
    } else if (kind === "rectangle") {
      this.shape = { kind: "rectangle", pts: v.map(p => p.slice()) };
    } else {
      this.shape = { kind: "freehand", pts: v.map(p => p.slice()) };
    }
  },

  // Rebuild this.vertices from the description. Called only after a real edit.
  //
  // fromParams is for the gestures that genuinely REDEFINE a circle — only the
  // radius drag — where the contour has to be regenerated from centre and
  // radius. A move must NOT take that path: regenerating a data-space circle
  // makes it an ellipse on screen wherever the projection is perspective (the
  // 3D Projection lasso), so a translation would silently reshape it. Moving
  // translates the stored contour instead, exactly as rectangle and freehand
  // do, which is what keeps the circle round and its radius identical.
  _rebuildVertices(fromParams) {
    const sh = this.shape;
    if (!sh) return;
    if (sh.kind === "circle" && fromParams) {
      const n = this.CIRCLE_SEGMENTS, out = [];
      for (let i = 0; i < n; i++) {
        const a = (i / n) * 2 * Math.PI;
        out.push([sh.c[0] + sh.r * Math.cos(a), sh.c[1] + sh.r * Math.sin(a)]);
      }
      sh.pts = out.map(p => p.slice());
      this.vertices = out;
      return;
    }
    this.vertices = sh.pts.map(p => p.slice());
  },

  _proj(p) {
    const s = VIEWER.projectToScreen(p[0], p[1]);
    return (s && Number.isFinite(s[0]) && Number.isFinite(s[1])) ? [s[0], s[1]] : null;
  },
  _screenPts() {
    const out = [];
    for (const p of this.vertices) { const s = this._proj(p); if (s) out.push(s); }
    return out;
  },
  _localXY(e) {
    const wrap = $("#viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  },

  // The handles this shape offers, as screen points. The radius / scale handle
  // is placed on the RIGHTMOST projected point of the contour rather than at a
  // fixed data-space offset, so it always sits on the visible outline and can
  // never collapse onto the centre under some camera angle.
  _editHandles() {
    const sh = this.shape;
    if (!sh) return null;
    const sp = this._screenPts();
    if (sp.length < 3) return null;
    let cx = 0, cy = 0;
    for (const [x, y] of sp) { cx += x; cy += y; }
    cx /= sp.length; cy /= sp.length;
    const out = { centre: [cx, cy], outline: sp, corners: null, grip: null };
    if (sh.kind === "rectangle") {
      out.corners = sh.pts.map(p => this._proj(p)).filter(Boolean);
      if (out.corners.length !== 4) out.corners = null;
    } else {
      let best = null;
      for (const s of sp) if (!best || s[0] > best[0]) best = s;
      out.grip = best;
    }
    return out;
  },

  // Which part of the shape is under (sx, sy)? Returns null when the press
  // belongs to nobody here — which is what hands the gesture to the viewer.
  _editHitTest(sx, sy) {
    const H = this._editHandles();
    if (!H) return null;
    const g = this.EDIT_GRAB_PX;
    if (H.corners) {
      for (let i = 0; i < 4; i++) {
        if (Math.hypot(sx - H.corners[i][0], sy - H.corners[i][1]) <= g) return { part: "corner", index: i };
      }
    }
    if (H.grip && Math.hypot(sx - H.grip[0], sy - H.grip[1]) <= g) {
      return { part: this.shape.kind === "circle" ? "radius" : "scale" };
    }
    if (Math.hypot(sx - H.centre[0], sy - H.centre[1]) <= g) return { part: "move" };
    // Freehand only: grabbing the contour itself deforms it locally.
    if (this.shape.kind === "freehand") {
      const near = this._nearestOutlineVertex(sx, sy, H.outline);
      if (near && near.dist <= this.EDIT_EDGE_PX) return { part: "deform", index: near.index };
    }
    // Anywhere inside the shape moves the whole thing.
    if (pointInPolygon(sx, sy, H.outline)) return { part: "move" };
    return null;
  },

  _nearestOutlineVertex(sx, sy, sp) {
    let bi = -1, bd = Infinity;
    for (let i = 0; i < sp.length; i++) {
      const d = Math.hypot(sx - sp[i][0], sy - sp[i][1]);
      if (d < bd) { bd = d; bi = i; }
    }
    return bi < 0 ? null : { index: bi, dist: bd };
  },

  // ---- the gesture --------------------------------------------------------
  _lockEditCamera() {
    if (this._editCameraHeld) return;
    this._editCameraHeld = true;
    VIEWER._setCameraInteractive?.(false);
  },
  _releaseEditCamera() {
    if (!this._editCameraHeld) return;
    this._editCameraHeld = false;
    VIEWER._setCameraInteractive?.(true);
  },

  _onEditDown(e) {
    // Never while the comparison window is open, never mid-draw, and never
    // before a shape exists.
    if (!this._editing() || !this.shape || this.drawing || e.button !== 0) return false;
    if (VIEWER._activeTool && VIEWER._activeTool !== "lasso") return false;
    const [sx, sy] = this._localXY(e);
    const hit = this._editHitTest(sx, sy);
    // THE ownership decision. A press that missed this shape entirely is the
    // viewer's: we return without preventDefault/stopPropagation so the event
    // reaches the deck canvas and pan / orbit / zoom behave normally, and no
    // second region can be born from it.
    if (!hit) return false;
    const world = VIEWER.unprojectToData(sx, sy);
    if (!world) return false;
    this._edit = {
      part: hit.part,
      index: hit.index,
      startScreen: [sx, sy],
      startWorld: [world[0], world[1]],
      // A deep copy of everything the gesture may touch, so Escape and
      // pointercancel can put the shape back exactly.
      snapshot: JSON.parse(JSON.stringify(this.shape)),
      verticesSnapshot: this.vertices.map(p => p.slice()),
    };
    this._editMoved = false;
    const wrap = $("#viewer-canvas-wrap");
    if (wrap?.setPointerCapture && e.pointerId != null) {
      try { wrap.setPointerCapture(e.pointerId); this._editCaptured = e.pointerId; } catch (_) {}
    }
    // The viewer is taken HERE, for the duration of this one gesture only.
    this._lockEditCamera();
    e.preventDefault(); e.stopPropagation();
    return true;
  },

  _onEditMove(e) {
    const g = this._edit;
    if (!g) return;
    const [sx, sy] = this._localXY(e);
    if (Math.hypot(sx - g.startScreen[0], sy - g.startScreen[1]) >= this.MIN_EDIT_DRAG_PX) {
      this._editMoved = true;
    }
    if (!this._editMoved) return;
    const world = VIEWER.unprojectToData(sx, sy);
    if (!world) return;
    const dx = world[0] - g.startWorld[0], dy = world[1] - g.startWorld[1];
    const snap = g.snapshot;
    const sh = this.shape;
    if (g.part === "move") {
      // Screen-space, from the raw pointer difference in CSS pixels. Nothing
      // here scales, skews or rotates: it is one delta for the whole shape.
      const moved = this._translatedByScreenDelta(
        snap, sx - g.startScreen[0], sy - g.startScreen[1]);
      if (!moved) return;
      if (sh.kind === "circle") { sh.c = moved.c; sh.r = moved.r; }
      sh.pts = moved.pts;
    } else if (g.part === "radius") {
      // Centre fixed, still a circle: only the radius follows the pointer.
      const r = Math.hypot(world[0] - snap.c[0], world[1] - snap.c[1]);
      sh.r = Math.max(r, this._minEditSize());
      sh.c = snap.c.slice();
      this._rebuildVertices(true);            // this gesture redefines the ring
      this._renderSVG();
      e.preventDefault();
      return;
    } else if (g.part === "scale") {
      // Uniform scale about the centroid, so a freehand contour keeps its
      // outline and only changes size.
      const cen = this._centroid(snap.pts);
      const d0 = Math.hypot(g.startWorld[0] - cen[0], g.startWorld[1] - cen[1]);
      const d1 = Math.hypot(world[0] - cen[0], world[1] - cen[1]);
      const k = (d0 > 1e-12) ? Math.max(0.05, d1 / d0) : 1;
      sh.pts = snap.pts.map(([x, y]) => [cen[0] + (x - cen[0]) * k, cen[1] + (y - cen[1]) * k]);
    } else if (g.part === "corner") {
      this._dragRectCorner(snap, g.index, sx, sy);
    } else if (g.part === "deform") {
      this._deformContour(snap, g.index, dx, dy);
    }
    this._rebuildVertices();
    // Shape and overlay only. No membership, no publication, no analysis.
    this._renderSVG();
    e.preventDefault();
  },

  _onEditUp() {
    const g = this._edit;
    if (!g) return;
    const moved = this._editMoved;
    this._endEditGesture();
    // A click with no real movement changes nothing at all.
    if (!moved) { this.shape = g.snapshot; this.vertices = g.verticesSnapshot; this._renderSVG(); return; }
    this._rebuildVertices();
    this._renderSVG();
    // THE commit point, and the only one: re-run the same membership test
    // on the edited contour.
    if (this._editingB()) {
      if (typeof COMPARE !== "undefined") COMPARE.onProjectionRegionBChanged?.(this._selectIndices());
    } else {
      this._select();
    }
  },

  // Escape / pointercancel / focus loss: the gesture did not happen.
  _abortEditGesture() {
    const g = this._edit;
    if (!g) return;
    this.shape = g.snapshot;
    this.vertices = g.verticesSnapshot;
    this._endEditGesture();
    this._renderSVG();
  },

  _endEditGesture() {
    const wrap = $("#viewer-canvas-wrap");
    if (wrap?.releasePointerCapture && this._editCaptured != null) {
      try { wrap.releasePointerCapture(this._editCaptured); } catch (_) {}
    }
    this._editCaptured = null;
    this._edit = null;
    this._editMoved = false;
    this._releaseEditCamera();
  },

  // THE 2D translation, shared by dragging a shape and by pasting one.
  //
  // A projection shape is a SCREEN-space construct, so it must move by a
  // screen-space delta: project each point, add the SAME (dxPx, dyPx), and
  // unproject. Every point goes through one shared delta and one shared depth
  // (unprojectToData resolves the projection lasso on a single plane), so the
  // result is an exact translation — a square stays that square, a rectangle
  // keeps its width, height and orientation, a circle keeps its radius, and a
  // freehand contour keeps its outline.
  //
  // Applying a uniform DATA-space delta instead — the obvious-looking version
  // — is wrong under a perspective camera: the same data offset spans
  // different pixel distances at different screen positions, so the far side
  // of the shape moves by fewer pixels than the near side and the figure
  // shears as it is dragged.
  //
  // Returns null if any point fails to project, so a degenerate view aborts
  // the move cleanly instead of tearing the shape apart.
  _translatedByScreenDelta(src, dxPx, dyPx) {
    const shift = (p) => {
      const s = this._proj(p);
      if (!s) return null;
      const d = VIEWER.unprojectToData(s[0] + dxPx, s[1] + dyPx);
      return (d && Number.isFinite(d[0]) && Number.isFinite(d[1])) ? [d[0], d[1]] : null;
    };
    const out = { kind: src.kind };
    if (src.kind === "circle") {
      // Centre moves, radius is carried over untouched — the circle can never
      // be scaled or turned into an ellipse by a move.
      const c = shift(src.c);
      if (!c) return null;
      out.c = c;
      out.r = src.r;
    }
    const pts = [];
    for (const p of src.pts) {
      const q = shift(p);
      if (!q) return null;
      pts.push(q);
    }
    out.pts = pts;
    return out;
  },

  _centroid(pts) {
    let cx = 0, cy = 0;
    for (const [x, y] of pts) { cx += x; cy += y; }
    return [cx / pts.length, cy / pts.length];
  },

  // A floor in data units, so a shape can never be dragged to zero size and
  // become numerically degenerate or invisible.
  _minEditSize() {
    const b = VIEWER.meta?.bounds;
    if (b && Number.isFinite(b.xmin) && Number.isFinite(b.xmax)) {
      return Math.max((b.xmax - b.xmin) * 0.002, 1e-9);
    }
    const sh = this.shape;
    const ref = (sh && sh.kind === "circle") ? sh.r : 1;
    return Math.max(Math.abs(ref) * 0.02, 1e-9);
  },

  // Drag one rectangle corner in SCREEN space, exactly the space the rectangle
  // was drawn in, with the DIAGONALLY OPPOSITE corner pinned. The two
  // neighbours follow so the figure stays a proper screen-aligned rectangle.
  // The dragged corner is kept a minimum distance away from the fixed one, so
  // crossing over cannot produce a zero-area or inverted shape.
  _dragRectCorner(snap, index, sx, sy) {
    const scr = snap.pts.map(p => this._proj(p));
    if (scr.some(p => !p)) return;
    const opp = scr[(index + 2) % 4];
    const MIN = 4;                                  // px
    let nx = sx, ny = sy;
    if (Math.abs(nx - opp[0]) < MIN) nx = opp[0] + (nx >= opp[0] ? MIN : -MIN);
    if (Math.abs(ny - opp[1]) < MIN) ny = opp[1] + (ny >= opp[1] ? MIN : -MIN);
    // Corner order as drawn: [a, (x,ay), (x,y), (ax,y)] — a screen-aligned box
    // from two opposite corners.
    const x0 = Math.min(nx, opp[0]), x1 = Math.max(nx, opp[0]);
    const y0 = Math.min(ny, opp[1]), y1 = Math.max(ny, opp[1]);
    const box = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
    // Re-key the box so the dragged corner keeps its index; otherwise the
    // handle would jump to a different corner mid-drag.
    const wantX = nx <= opp[0] ? x0 : x1, wantY = ny <= opp[1] ? y0 : y1;
    let k = box.findIndex(p => p[0] === wantX && p[1] === wantY);
    if (k < 0) k = 0;
    const rotated = [];
    for (let i = 0; i < 4; i++) rotated[(index + i) % 4] = box[(k + i) % 4];
    const pts = rotated.map(([px, py]) => {
      const d = VIEWER.unprojectToData(px, py);
      return d ? [d[0], d[1]] : null;
    });
    if (pts.some(p => !p)) return;
    this.shape.pts = pts;
  },

  // Local deformation of a closed freehand contour, in the projection plane.
  // The grabbed vertex follows the pointer fully; its neighbours follow by a
  // raised-cosine weight measured ALONG THE CONTOUR, so the change is local,
  // eases smoothly into the untouched part, and leaves the ring closed. Same
  // idea as the 3D volume's sculpt, restricted to two dimensions.
  _deformContour(snap, index, dx, dy) {
    const n = snap.pts.length;
    if (!n) return;
    const span = Math.max(2, Math.round(n * this.EDIT_DEFORM_SPAN));
    const out = snap.pts.map(p => p.slice());
    for (let k = -span; k <= span; k++) {
      const i = ((index + k) % n + n) % n;
      const w = 0.5 * (1 + Math.cos(Math.PI * (k / span)));   // 1 at the grab, 0 at the edge
      out[i] = [snap.pts[i][0] + dx * w, snap.pts[i][1] + dy * w];
    }
    this.shape.pts = out;
  },

  // ---- Region-B mode, driven entirely by COMPARE -------------------------
  // POLYGON owns the two contours and the phase; COMPARE owns the comparison.
  // Nothing here computes statistics or opens a window.

  // "Draw region B to compare" was pressed. Region A is frozen — its contour,
  // its description and its published indices — and one drawing gesture may
  // now create B. Re-arming also re-opens the shape menu, so B can use
  // whichever projection tool the user wants.
  beginRegionB() {
    if (!this.shape || this.editPhase !== "ready-a") return false;
    this._endEditGesture();
    this.shapeA = this.shape;
    this._verticesA = this.vertices.map(p => p.slice());
    this.shape = null;
    this.vertices = [];
    this.editPhase = "placing-b";
    this.setActive(true);            // arm drawing + offer the shape menu
    this._renderSVG();
    return true;
  },

  // Region B is discarded. A becomes the live, editable region again with the
  // contour, description and membership it had — A was never mutated, so this
  // is a pointer swap, not a rebuild.
  cancelRegionB() {
    if (!this.shapeA) return false;
    this._endEditGesture();
    this.setActive(false);
    this.shape = this.shapeA;
    this.vertices = this._verticesA || [];
    this.shapeA = null;
    this._verticesA = null;
    this.editPhase = "ready-a";
    this._renderSVG();
    return true;
  },

  // ---- internal shape copy ------------------------------------------------
  // A deep, self-contained snapshot of the live contour. Geometry only: the
  // selected cell indices are deliberately NOT part of it, because a pasted
  // region sits somewhere else and must have its membership recomputed there.
  getShapeCopy() {
    if (!this.shape || this.editPhase !== "ready-a") return null;
    return {
      source: "lasso",
      kind: this.shape.kind,
      shape: JSON.parse(JSON.stringify(this.shape)),
      vertices: this.vertices.map(p => p.slice()),
    };
  },

  // Install a copied contour as Region B, shifted by a SCREEN-space offset so
  // it is visibly a second region rather than sitting exactly on top of A.
  // Only reachable from "placing-b", i.e. after the canonical
  // COMPARE.startProjectionRegionB() has already frozen A.
  pasteRegionB(copy, dxPx, dyPx) {
    if (this.editPhase !== "placing-b" || !copy || copy.source !== "lasso") return false;
    // Exactly the same translation the move gesture uses, so the pasted copy
    // is nudged without being resized, skewed or rotated in any way.
    const shape = this._translatedByScreenDelta(
      JSON.parse(JSON.stringify(copy.shape)), dxPx, dyPx);
    if (!shape) return false;
    this._endEditGesture();
    this.setActive(false);          // the pasted region needs no drawing gesture
    this.closeShapeMenu(false);
    this.shape = shape;
    this._rebuildVertices();
    this.editPhase = "ready-b";
    this._renderSVG();
    return true;
  },

  // The comparison window is open: both contours are inert until it closes.
  freezeForComparison() {
    this._endEditGesture();
    this.setActive(false);
    this.editPhase = "locked";
    this._renderSVG();
  },

  // The comparison window closed. B goes, A comes back editable.
  endComparison() {
    if (this.editPhase !== "locked") return;
    if (this.shapeA) {
      this.shape = this.shapeA;
      this.vertices = this._verticesA || [];
      this.shapeA = null;
      this._verticesA = null;
    }
    this.editPhase = this.shape ? "ready-a" : "placing-a";
    this._renderSVG();
  },

  // The same membership test _select() runs, returned instead of published.
  // Used for Region B, whose indices belong to COMPARE, not to this module.
  _selectIndices() {
    const n = VIEWER.meta.n_cells;
    const sel = [];
    if (VIEWER.view3D) {
      const zs = VIEWER.fields.z;
      const screenPts = this.vertices.map(([x, y]) => {
        const s = VIEWER.projectToScreen(x, y);
        return s ? [s[0], s[1]] : [0, 0];
      });
      for (let i = 0; i < n; i++) {
        if (!VIEWER.isCellInsideActiveSlabSelection(i)) continue;
        const z = zs ? zs[i] : 0;
        const s = VIEWER.projectToScreen(VIEWER.fields.x[i], VIEWER.fields.y[i], z);
        if (!s) continue;
        if (pointInPolygon(s[0], s[1], screenPts)) sel.push(i);
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (pointInPolygon(VIEWER.fields.x[i], VIEWER.fields.y[i], this.vertices)) sel.push(i);
      }
    }
    return new Uint32Array(sel);
  },

  // ---- programmatic selection (Assistant selection control) -------------
  // The ONE external "which cells does this 2D region cover" entry point —
  // never a private DOM/mouse-drag detail, never a parallel selection
  // state. `points` is a plain array of `[x, y]` pairs in real DATASET
  // coordinates (never screen/CSS pixels — see the file header). Membership
  // uses the SAME `pointInPolygon()` test `_select()`'s own 2D branch does
  // — not a reimplementation. Deliberately 2D-only (no `VIEWER.view3D`
  // branch): that branch re-projects through the CURRENT camera, which
  // would make an assistant-supplied polygon's meaning depend on wherever
  // the camera happens to be pointed at apply time — the axis-aligned slab
  // path is the supported 3D shape instead (see `set_viewer_selection`'s
  // own docs). Returns indices WITHOUT publishing — same "return instead of
  // publish" contract as `_selectIndices()` — so a caller can combine them
  // with an existing selection (add/remove) before calling
  // `publishSelection()` itself.
  selectByDataPolygon(points) {
    if (!Array.isArray(points) || points.length < 3) return null;
    if (typeof VIEWER === "undefined" || !VIEWER.meta || !VIEWER.fields) return null;
    const xs = VIEWER.fields.x, ys = VIEWER.fields.y;
    if (!xs || !ys) return null;
    const n = VIEWER.meta.n_cells;
    const out = [];
    for (let i = 0; i < n; i++) {
      if (pointInPolygon(xs[i], ys[i], points)) out.push(i);
    }
    const sel = new Uint32Array(out);
    // Kept with its result: if exactly this array is published, its shape is
    // this polygon (publishSelection); a selection added to or cut from
    // another one is a different array and has no single shape.
    this._dataPolygon = { indices: sel, geometry: this._polygonGeometry(points) };
    return sel;
  },

  // ---- the shape of a selection -------------------------------------------
  // {kind: "polygon", points: [[x, y], ...]} in viewer coordinates — the frame
  // of VIEWER.fields.x/y, atlas layout offsets included — for a list of
  // vertices; null unless there are three finite ones.
  _polygonGeometry(points) {
    if (!Array.isArray(points) || points.length < 3) return null;
    const pts = [];
    for (const p of points) {
      const x = Number(p && p[0]), y = Number(p && p[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      pts.push([x, y]);
    }
    return { kind: "polygon", points: pts };
  },

  // The shape a drawn contour selects in the CURRENT view, or null when the
  // view does not select by it on the data plane: in 3D the lasso tests each
  // cell's projection through the camera, and the UMAP's contour is not drawn
  // in the tissue's coordinates. Used for Region A here and Region B in
  // compare.js.
  geometryOf(vertices) {
    if (typeof VIEWER === "undefined" || VIEWER.view3D) return null;
    if (VIEWER.geometryMode && VIEWER.geometryMode !== "spatial") return null;
    return this._polygonGeometry(vertices);
  },

  // The published selection's 2D shape, or null when it has none. The server
  // reads an atlas region at full detail from it (backend/region.py); the
  // indices the browser holds are its cells at the level of detail drawn.
  selectionGeometry() {
    if (!this.selectedIndices || !this._selGeom) return null;
    return { kind: this._selGeom.kind, points: this._selGeom.points.map(p => p.slice()) };
  },

  _select() {
    const meta = VIEWER.meta;
    const n = meta.n_cells;
    const selected = [];
    if (VIEWER.view3D) {
      const zs = VIEWER.fields.z;
      // Vertices are world coords; project them to the CURRENT screen once
      // (this runs immediately on mouseup, before any panel/resize, so it
      // matches exactly what the user just drew) and test candidate cells,
      // also freshly projected, against that screen-space polygon.
      const screenPts = this.vertices.map(([x, y]) => {
        const s = VIEWER.projectToScreen(x, y);
        return s ? [s[0], s[1]] : [0, 0];
      });
      for (let i = 0; i < n; i++) {
        // Active 3D slab selection at the moment the Lasso is completed. The
        // shared interface honours whichever mode is active — X∩Y∩Z clip box
        // in Box mode, the surface-depth interval in Depth-from-Surface mode —
        // so the Lasso "only visible cells" rule stays identical in both.
        if (!VIEWER.isCellInsideActiveSlabSelection(i)) continue;
        const z = zs ? zs[i] : 0;
        const s = VIEWER.projectToScreen(VIEWER.fields.x[i], VIEWER.fields.y[i], z);
        if (!s) continue;
        if (pointInPolygon(s[0], s[1], screenPts)) selected.push(i);
      }
    } else {
      for (let i = 0; i < n; i++) {
        if (pointInPolygon(VIEWER.fields.x[i], VIEWER.fields.y[i], this.vertices)) selected.push(i);
      }
    }
    this.publishSelection(new Uint32Array(selected),
      { source: "lasso", geometry: this.geometryOf(this.vertices) });
  },

  // THE publication step, shared by every producer of a cell selection.
  //
  // Everything downstream of "here is a set of cell indices" lives here and
  // nowhere else: POLYGON.selectedIndices, the viewer's visibility mask, the
  // region panel and its count, the summary request
  // and the Region-Comparison CTA. The Lasso calls it with the cells inside
  // the polygon it just drew; the Slab tab calls it with the cells inside the
  // active volume. There is exactly one region-summary implementation, one
  // reference population (these cells vs. the rest of the dataset) and one
  // panel, whichever produced the indices.
  //
  // Deliberately touches NOTHING about the lasso gesture: not `vertices`, not
  // sessionActive/drawingArmed, not the tool button, not the camera lock. A
  // slab-sourced region therefore draws no outline, blues no button and locks
  // no pointer — it only publishes a population.
  //
  // `opts.geometry` is the selection's 2D shape (selectionGeometry). Without
  // one, an array selectByDataPolygon() returned and nothing changed since
  // carries that polygon; any other selection has no shape.
  publishSelection(indices, opts) {
    const source = (opts && opts.source) || "lasso";
    let geometry = (opts && opts.geometry) || null;
    if (!geometry && this._dataPolygon && this._dataPolygon.indices === indices) {
      geometry = this._dataPolygon.geometry;
    }
    this._dataPolygon = null;
    this.selectedIndices = (indices instanceof Uint32Array)
      ? indices : new Uint32Array(indices);
    this.selectionSource = source;
    this._selGeom = geometry;
    VIEWER.setSelectionOutline?.(this.selectedIndices);
    $("#region-count").textContent = fmtNum(this.selectedIndices.length);
    // A floating analysis panel (PANEL_INTERACTIONS.FLOATING_ANALYSIS): shown
    // by its inline display like the others, which places it at the shared
    // anchor and raises it over the panels already open. Already open, a new
    // region only raises it.
    const panel = $("#region-panel");
    if (panel.style.display === "none") panel.style.display = "";
    else if (typeof PANEL_INTERACTIONS !== "undefined") PANEL_INTERACTIONS.bringToFront(panel);
    // A fresh publication is by definition current again.
    this.setRegionStale(false);
    this._renderSummary();
    // The region panel's "+" (exportAdd.js) follows the published region.
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    // Once region A is finalized, inject the "Draw region B" CTA so the user
    // can launch the A-vs-B comparison popup without leaving the panel.
    if (typeof COMPARE !== "undefined" && COMPARE.injectCompareCTA) {
      COMPARE.injectCompareCTA();
    }
  },

  // The "Active volume changed · Analyze again" line in the region panel.
  // Presentational only — it never re-runs anything, because a re-analysis is
  // an explicit click on the Slab tab's own button.
  setRegionStale(on) {
    const el = $("#region-stale");
    if (el) el.style.display = on ? "" : "none";
  },

  // Called from VIEWER's single slab-change notification. Marks the published
  // region outdated ONLY when it came from the slab: a drawn lasso region is
  // unaffected by a slab move and must not be labelled stale.
  markSlabSelectionStale() {
    if (this.selectionSource !== "slab") return;
    if (!this.selectedIndices || !this.selectedIndices.length) return;
    this.setRegionStale(true);
  },

  async _renderSummary() {
    const body = $("#region-body");
    const token = ++this._summaryToken;
    body.innerHTML = "<p class='muted'>Computing region summary…</p>";
    try {
      // ATLAS.tag adds the section composition so the server rebuilds the
      // same cell index space these indices were produced in (no-op otherwise).
      // It reads `this.active`/`this.slices`, so it must be called ON the
      // module — pulling the method out of ATLAS first strips the receiver and
      // throws before the request is ever sent.
      // The selection's shape, when it has one, lets the server read an atlas
      // region at full detail rather than the cells drawn (backend/region.py).
      const req = {
        dataset: VIEWER.meta.name,
        cell_indices: Array.from(this.selectedIndices),
      };
      const geometry = this.selectionGeometry();
      if (geometry) req.geometry = geometry;
      if (typeof ATLAS !== "undefined") ATLAS.tag(req);
      const summary = await apiJSON("/api/region_summary", req);
      // Superseded while this was in flight — a newer lasso or slab selection
      // (or a dataset switch) already owns the panel.
      if (token !== this._summaryToken) return;
      window._LAST_REGION_SUMMARY = summary;
      // The badge counts the region's cells as the server read them: every
      // cell inside the shape, or the cells drawn when that is a sample.
      if (Number.isFinite(summary.n_cells_selected)) {
        $("#region-count").textContent = fmtNum(summary.n_cells_selected);
      }
      body.innerHTML = this._summaryHTML(summary);
      this._wireTopGenes(body, summary);
    } catch (e) {
      if (token !== this._summaryToken) return;
      body.innerHTML = `<p class='status err'>${e.message}</p>`;
    }
  },

  // The region summary's top genes on the reading chosen (backend/region.py
  // gives both from one scan): log1p(CP10K), the scale every statistic in the
  // app reads, by default; or Raw, the stored values as they are (counts, or
  // CP10K / CPM when the file held them so). Each reading is ranked on its own.
  // A dataset of scaled values has no log1p(CP10K): Raw only, and why.
  _topScale: "log1p_cp10k",
  TOP_SCALE_HELP: "log1p(CP10K): each cell scaled to 10,000 counts, then log1p — the scale "
    + "every statistic in the app uses. μ is the region's mean of it; log₂FC compares the "
    + "region's mean with the rest's on the linear scale, as Scanpy does.\n"
    + "Raw: the values as the dataset stores them ({unit}). μ is their mean; log₂FC is the "
    + "log₂ of the ratio of the two means.",
  _topGenesHTML(s) {
    const hasRaw = Array.isArray(s.top_differential_genes_raw);
    const hasLog = hasRaw && s.top_genes_scale === "log1p_cp10k";
    const which = hasLog && this._topScale === "raw" ? "raw" : (hasLog ? "log1p_cp10k" : "raw");
    const list = (which === "raw" && hasRaw ? s.top_differential_genes_raw : s.top_differential_genes) || [];
    let html = "<div class='rg-genes'>";
    if (!list.length) return html + "</div>";
    html += `<h4>Top genes (log₂FC region vs other)</h4>`;
    if (hasLog) {
      const unit = s.top_genes_raw_unit || "counts";
      const help = globalThis.PARAM_HELP?.html("Expression scale", this.TOP_SCALE_HELP.replace("{unit}", unit)) || "";
      const btn = (v, label) => `<button type="button" class="pv-seg-btn${which === v ? " active" : ""}" `
        + `data-top-scale="${v}" role="radio" aria-checked="${which === v}">${label}</button>`;
      html += `<div class="rg-scale">
          <div class="pv-seg rg-scale-seg" role="radiogroup" aria-label="Expression scale">
            ${btn("log1p_cp10k", "log1p(CP10K)")}${btn("raw", "Raw")}
          </div>${help}
        </div>`;
    } else if (s.top_genes_log_unavailable) {
      html += `<p class='muted'>Stored values: this dataset has no log1p(CP10K) (scaled values).</p>`;
    }
    const maxLog = Math.max(...list.map(g => Math.abs(g.log2fc)), 1e-9);
    for (const g of list.slice(0, 12)) {
      const w = (Math.abs(g.log2fc) / maxLog * 100).toFixed(1);
      html += `<div class='region-bar-row'>
          <div>
            <div style='font-size:11px'>${escapeHtml(g.gene)}  <span class='muted'>μ=${g.mean_region}</span></div>
            <div class='bar'><div style='width:${w}%; background:${g.log2fc > 0 ? "var(--accent)" : "#f06292"}'></div></div>
          </div>
          <div class='v'>${g.log2fc.toFixed(2)}</div>
        </div>`;
    }
    return html + "</div>";
  },

  _wireTopGenes(body, s) {
    body.querySelectorAll(".rg-genes [data-top-scale]").forEach(btn => {
      btn.addEventListener("click", () => {
        const v = btn.dataset.topScale;
        if (v === this._topScale) return;
        this._topScale = v;
        const host = body.querySelector(".rg-genes");
        if (!host) return;
        host.outerHTML = this._topGenesHTML(s);
        this._wireTopGenes(body, s);
        body.querySelector(`.rg-genes [data-top-scale="${v}"]`)?.focus();
      });
    });
  },

  // What the region is compared with, and whether its counts are a sample:
  // "vs its section <name>", "vs the 2 sections it touches", "vs the whole
  // dataset" (backend/region.py `reference`); "· 50% sample" when the server
  // read the cells drawn below full detail.
  _scopeText(s) {
    const parts = [];
    const secs = (s.reference && s.reference.sections) || null;
    if (secs) {
      parts.push(secs.length === 1 ? `vs its section ${secs[0]}`
        : secs.length > 1 ? `vs the ${secs.length} sections it touches` : "vs the whole dataset");
    }
    if (s.sampled) {
      const t = (typeof ATLAS !== "undefined" && typeof ATLAS.sampleText === "function") ? ATLAS.sampleText() : "";
      const f = Number(s.sample_fraction);
      parts.push(t || (f > 0 && f < 1 ? `${(f * 100).toFixed(f < 0.1 ? 1 : 0)}% sample` : "sample"));
    }
    return parts.join(" · ");
  },

  _summaryHTML(s) {
    let html = `<p class='muted'>${fmtNum(s.n_cells_selected)} / ${fmtNum(s.n_cells_total)} cells</p>`;
    const scope = this._scopeText(s);
    if (scope) html += `<p class='muted rg-scope'>${escapeHtml(scope)}</p>`;
    const bbox = s.bbox || {};
    if (bbox.x) html += `<p class='muted'>x [${bbox.x[0].toFixed(1)}, ${bbox.x[1].toFixed(1)}]`;
    if (bbox.y) html += ` · y [${bbox.y[0].toFixed(1)}, ${bbox.y[1].toFixed(1)}]`;
    if (bbox.z) html += ` · z [${bbox.z[0].toFixed(1)}, ${bbox.z[1].toFixed(1)}]`;
    html += `</p>`;

    if (s.cell_type_composition?.length) {
      html += `<h4>Cell-type composition</h4>`;
      const max = s.cell_type_composition[0].frac_region || 1;
      for (const c of s.cell_type_composition.slice(0, 12)) {
        const pct = ((c.frac_region || 0) * 100).toFixed(1);
        html += `<div class='region-bar-row'>
          <div>
            <div style='font-size:11px'>${escapeHtml(c.name)}</div>
            <div class='bar'><div style='width:${(c.frac_region / max * 100).toFixed(1)}%'></div></div>
          </div>
          <div class='v'>${pct}% · ${c.enrichment_log2.toFixed(2)}</div>
        </div>`;
      }
    }

    html += this._topGenesHTML(s);
    // Sections of different gene panels (backend/region.py): genes the region
    // or the rest never measured were not ranked, and the panel says so.
    if (s.top_genes_not_measured) {
      html += `<p class='muted'>${fmtNum(s.top_genes_not_measured)} gene${
        s.top_genes_not_measured === 1 ? "" : "s"} not ranked: not measured in the region or outside it.</p>`;
    }

    if (s.section_breakdown) {
      const ss = Object.entries(s.section_breakdown).sort((a,b) => b[1]-a[1]);
      if (ss.length > 1) {
        html += `<h4>Sections</h4><p class='muted'>${ss.map(([k,v]) => `${k}: ${fmtNum(v)}`).join(" · ")}</p>`;
      }
    }
    return html;
  },

  init() {
    const wrap = $("#viewer-canvas-wrap");
    // Pointer Events (not mouse-only) so trackpad/pen input, setPointerCapture,
    // and pointercancel are all handled uniformly. Capture is acquired on
    // pointerdown (see _onMouseDown); move/up stay on window so the drag
    // still tracks correctly if the pointer leaves the wrap's bounds.
    wrap.addEventListener("pointerdown", e => this._onMouseDown(e));
    window.addEventListener("pointermove", e => this._onMouseMove(e));
    window.addEventListener("pointerup",  e => this._onMouseUp(e));
    window.addEventListener("pointercancel", e => this._onPointerCancel(e));
    // A gesture that loses its input must not leave the shape half-edited or
    // the viewer locked. Same three signals the 3D volume already honours.
    window.addEventListener("blur", () => { if (this._edit) this._abortEditGesture(); });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this._edit) this._abortEditGesture();
    });

    // Main button: activate (+ open the shape menu) if no session is active;
    // clicking it again — whether still armed/drawing OR showing a
    // completed result — fully closes the session (camera restored, button
    // un-blued, result cleared). See closeSession().
    $("#btn-polygon").addEventListener("click", () => this.toggleActive());
    // Picking a concrete tool closes the menu and starts the drawing flow.
    // Only entries that actually name a shape do this.
    $$("#lasso-shape-menu [data-shape]").forEach(btn => {
      btn.addEventListener("click", () => {
        this.setShapeMode(btn.dataset.shape);
        this.closeShapeMenu(true);
      });
    });
    // The first level only navigates: it selects no tool and closes nothing.
    $$("#lasso-shape-menu .lasso-cat-opt").forEach(btn => {
      btn.addEventListener("click", () => {
        this.setShapeMenuLevel(btn.dataset.cat === "object" ? "object" : "projection");
      });
    });
    $("#lasso-shape-menu .lasso-back")?.addEventListener("click", () => {
      this.setShapeMenuLevel("root");
    });
    // Arrow-key roving focus between the 3 options. Enter/Space activates a
    // focused <button> natively (fires "click" above) — no extra handling
    // needed. Escape is handled by the single global keydown in app.js
    // (staged: closes the menu first, only then falls back to deactivating
    // Lasso), since keydown bubbles from the menu up to document anyway.
    $("#lasso-shape-menu").addEventListener("keydown", (e) => {
      // ArrowLeft is the keyboard twin of the Back entry; ArrowRight opens a
      // category, matching how a menu with submenus is normally driven.
      if (e.key === "ArrowLeft") {
        if (this.escapeShapeMenu()) e.preventDefault();
        return;
      }
      if (e.key === "ArrowRight") {
        const cat = document.activeElement?.closest?.(".lasso-cat-opt");
        if (cat) {
          e.preventDefault();
          this.setShapeMenuLevel(cat.dataset.cat === "object" ? "object" : "projection");
        }
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      // Only what is on screen takes part. A hidden entry is neither
      // focusable nor reachable by the arrow keys.
      const opts = this._visibleMenuItems();
      if (!opts.length) return;
      const idx = opts.indexOf(document.activeElement);
      const dir = e.key === "ArrowDown" ? 1 : -1;
      opts[(idx + dir + opts.length) % opts.length]?.focus();
    });

    // Closing the result panel ends the Lasso session entirely (button
    // un-blued, camera restored) — see closeSession().
    $("#region-close").addEventListener("click", () => this.closeSession());

    // The region panel reserves the right lane (VIEWER.RIGHT_LANE_PANELS), so
    // opening/closing it changes the wrap's box size, which resizes deck.gl's
    // canvas and reprojects every cell. Re-render the committed lasso
    // whenever that happens so it stays aligned. Observing the wrap itself
    // (rather than hooking the panel's open/close calls) covers panel open,
    // panel close, plain window resize, and any future layout change through
    // one mechanism.
    if (typeof ResizeObserver !== "undefined") {
      let scheduled = false;
      const ro = new ResizeObserver(() => {
        if (scheduled) return;
        scheduled = true;
        // Double rAF: deck.gl updates its own viewport off the resize in
        // its own tick, which may be ordered independently of our observer
        // callback. Waiting two frames guarantees getViewports() reflects
        // the FINAL post-resize dimensions before we reproject against it.
        requestAnimationFrame(() => requestAnimationFrame(() => {
          scheduled = false;
          this._renderSVG();
        }));
      });
      ro.observe(wrap);
    }
  },
};

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));
}
