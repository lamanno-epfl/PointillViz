// PointillViz — 3D Volume selection.
//
// A fourth SELECTION SHAPE for the existing toolbar Lasso, not a second
// selection system. Everything scientific is delegated to what already
// exists:
//   * eligibility        VIEWER.isCellInsideActiveSlabSelection(i)
//   * final publication  POLYGON.publishSelection(indices, {source})
//                        — the SAME call a finished projection lasso makes,
//                        so selectedIndices, the visibility mask, the region
//                        count/panel, the summary and the Region-Comparison
//                        CTA all come along unchanged
//   * pointer mutex      VIEWER._setActiveTool("lasso")
//   * projection         VIEWER.projectToScreen / _unprojectOntoZPlane
// There is no parallel selected-cell state and no second point-to-cell map.
//
// WORLD COORDINATES, not screen. The centre and radius are stored in dataset
// units, which is what welds the volume to the specimen while the camera
// orbits — the projection lasso is screen-space by design and keeps that.
//
// ---------------------------------------------------------------------------
// Layering, so another volume tool can be added without a rewrite
// ---------------------------------------------------------------------------
//   TOOLS[kind]        geometry + membership ONLY. create/contains/handles.
//   _gesture / pointer lifecycle and pointer ownership. Tool-agnostic.
//   _renderOverlay     drawing. Reads geometry, writes no state.
//   _commit            publication. The single downstream entry point.
// A second tool is a new TOOLS entry plus its handle hit-test; none of the
// lifecycle, overlay plumbing or publication needs to change.
//
// PERFORMANCE CONTRACT: membership is O(n) over the cells and is evaluated at
// COMMIT POINTS ONLY — never on pointermove. Dragging updates geometry and the
// SVG overlay and nothing else.
// ---------------------------------------------------------------------------

const VOLSEL = {
  // ---- tool registry --------------------------------------------------
  TOOLS: {
    sphere: {
      id: "sphere",
      label: "Sphere",
      // A STAR-SHAPED volume: one radial function of direction, stored as a
      // base radius plus a list of local bumps. `bumps` is empty for a plain
      // sphere, so a sphere is exactly a special case of this.
      create: (centre, radius) => ({
        kind: "sphere", centre: centre.slice(), radius, bumps: [],
      }),
      // Inclusive. A point is inside when its distance from the centre is at
      // most the radius IN ITS OWN DIRECTION.
      contains: (v, x, y, z) => {
        const dx = x - v.centre[0], dy = y - v.centre[1], dz = z - v.centre[2];
        const d2 = dx * dx + dy * dy + dz * dz;
        if (!(v.bumps && v.bumps.length)) return d2 <= v.radius * v.radius;
        if (d2 === 0) return true;                       // the centre is always in
        const d = Math.sqrt(d2);
        const r = VOLSEL.radiusAt(v, dx / d, dy / d, dz / d);
        return d <= r;
      },
    },
  },

  // ---- the radial function -------------------------------------------------
  // r(dir) = base + Σ amplitudeᵢ · falloff(angle(dir, dirᵢ), widthᵢ)
  //
  // Star-shaped by construction, which is what buys two guarantees: the
  // surface is a single-valued function of direction, so it can never
  // self-intersect, and clamping the result from below makes a negative or
  // inverted radius impossible however hard the user pulls inward.
  //
  // The falloff is a raised cosine over the angle: 1 at the bump's centre,
  // 0 at its angular edge, with ZERO SLOPE at both ends. That C¹ join is what
  // makes a bulge or a dent blend smoothly into the untouched surface instead
  // of leaving a crease or a spike.
  radiusAt(v, ux, uy, uz) {
    let r = v.radius;
    const bumps = v.bumps;
    if (bumps) {
      for (let i = 0; i < bumps.length; i++) {
        const b = bumps[i];
        // cos of the angle between the query direction and the bump axis;
        // both are unit vectors, so the dot product is the cosine.
        let c = b.dir[0] * ux + b.dir[1] * uy + b.dir[2] * uz;
        if (c > 1) c = 1; else if (c < -1) c = -1;
        // Out-of-range check BEFORE the acos. acos is monotonically decreasing,
        // so acos(c) >= width is exactly c <= cos(width) — the same test, with
        // no transcendental call for the bumps that contribute nothing. At the
        // boundary itself the falloff evaluates to 0.5*(1+cos(pi)) = 0, so even
        // a 1-ulp disagreement there cannot change the result. Membership is
        // unaffected; this only stops the outline sampler paying for 32
        // acos calls per direction when a typical direction is in range of
        // three or four bumps.
        // Memoised on VOLSEL, never on the bump: the bump objects ARE the
        // volume's geometry and must stay exactly what the user made. Every
        // bump shares DEFORM_WIDTH_RAD, so one slot hits every time; a
        // different width simply recomputes.
        if (b.width !== this._cwFor) { this._cwFor = b.width; this._cw = Math.cos(b.width); }
        if (c <= this._cw) continue;
        const ang = Math.acos(c);
        r += b.amp * 0.5 * (1 + Math.cos(Math.PI * ang / b.width));
      }
    }
    // Never let a dent invert the surface through the centre.
    const floor = v.radius * this.MIN_RADIUS_SCALE;
    return r > floor ? r : floor;
  },

  // Floor for the radius, as a fraction of the smallest dataset extent, so a
  // twitchy click cannot produce an invisible degenerate sphere. Derived from
  // the data, never a hard-coded distance.
  MIN_RADIUS_FRAC: 0.004,
  // Below this projected length an axis is edge-on: its screen direction is
  // numerically meaningless, so the stub is hidden and a drag on it refused
  // rather than amplifying pointer noise into a jump.
  AXIS_MIN_PX: 8,
  AXIS_LEN_PX: 46,
  AXES: [
    { id: "x", vec: [1, 0, 0] },
    { id: "y", vec: [0, 1, 0] },
    { id: "z", vec: [0, 0, 1] },
  ],
  // A gesture shorter than this is a click, not a drag: it must leave both the
  // geometry and the published selection exactly as they were.
  MIN_DRAG_PX: 3,
  // Angular half-width of one sculpt bump, in radians (~40°). Wide enough that
  // a pull reads as a soft bulge rather than a spike, narrow enough that the
  // opposite side of the volume is untouched.
  DEFORM_WIDTH_RAD: 0.7,
  // A dent can never take the radius below this fraction of the base radius,
  // so the surface cannot pass through or cross the centre.
  MIN_RADIUS_SCALE: 0.12,
  // Two sculpts closer together than this merge into one bump instead of
  // stacking, which keeps repeated pulls in the same spot smooth and bounds
  // the list.
  DEFORM_MERGE_RAD: 0.25,
  // Hard cap on stored bumps. Membership is O(cells x bumps), evaluated once
  // per commit, so this bounds the worst case.
  MAX_BUMPS: 32,
  // Silhouette sampling for the overlay ring.
  // Outline sampling. OUTLINE_DIRS directions are spread over the WHOLE sphere
  // (not a great circle), so a bulge pointing at or away from the camera is
  // sampled just as densely as one on the rim. OUTLINE_BINS is the angular
  // resolution of the drawn ring: 128 vertices is 2.8 deg apart, whose chord
  // sags ~0.03% of the radius below the arc — invisible.
  //
  // At 2400/128 every selected cell lies inside the ring to within a
  // fraction of a pixel, the ring moves less under a small camera step than
  // the exact silhouette does, and a rebuild of a 32-bump shape stays cheap;
  // higher values gain nothing visible.
  OUTLINE_DIRS: 2400,
  OUTLINE_BINS: 128,

  // ---- state ----------------------------------------------------------
  // PHASE MACHINE. The one thing it decides is what a drag on EMPTY viewer
  // space means, which is the difference between "create a volume" and "let
  // the camera have it":
  //
  //   "placing-a"  no Region A yet — a free drag creates it
  //   "ready-a"    Region A exists — a free drag belongs to the CAMERA; only
  //                its own handles and surface are grabbable
  //   "placing-b"  the Region-B CTA was pressed — ONE free drag creates B
  //   "ready-b"    Region B exists — free drags belong to the camera again
  //   "locked"     the comparison window is open; nothing is editable
  //
  // A free drag is interpreted as "new volume" in exactly two phases, and both
  // are entered by an explicit user action (arming the tool, or pressing "Draw
  // region B to compare"). That is what stops a finished sphere being replaced
  // by the next stray drag.
  phase: "placing-a",
  active: false,          // is the 3D Volume shape the armed selection tool?
  vol: null,              // the volume currently EDITABLE, WORLD coords
  volA: null,             // A's frozen geometry while B is being built
  _gesture: null,         // { mode:"draw"|"move"|"radius"|"axis", ... }
  _wired: false,
  _capturedPointerId: null,
  _datasetKey: null,
  _rafId: 0,
  _moved: false,
  _cameraHeld: false,     // true only between _onDown and _endGesture

  // ---- availability ----------------------------------------------------
  // Genuine 3D spatial datasets only. In 2D and in the UMAP the menu entry is
  // not offered at all.
  available() {
    return !!(typeof VIEWER !== "undefined" && VIEWER.meta && VIEWER.view3D
      && VIEWER.geometryMode === "spatial"
      && VIEWER.fields && VIEWER.fields.x && VIEWER.fields.y && VIEWER.fields.z);
  },

  // Bounds of the ELIGIBLE cells (those the active slab keeps), so the radius
  // floor and the default size are scaled to the tissue actually on screen
  // rather than to a bounding box left over from filtered-out cells.
  _eligibleBounds() {
    const f = VIEWER.fields, n = VIEWER.meta.n_cells;
    let lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity], count = 0;
    for (let i = 0; i < n; i++) {
      if (!VIEWER.isCellInsideActiveSlabSelection(i)) continue;
      const x = f.x[i], y = f.y[i], z = f.z ? f.z[i] : 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (x < lo[0]) lo[0] = x; if (x > hi[0]) hi[0] = x;
      if (y < lo[1]) lo[1] = y; if (y > hi[1]) hi[1] = y;
      if (z < lo[2]) lo[2] = z; if (z > hi[2]) hi[2] = z;
      count++;
    }
    if (!count) {
      const r = VIEWER._dataRange();
      lo = [r.x[0], r.y[0], r.z ? r.z[0] : 0];
      hi = [r.x[1], r.y[1], r.z ? r.z[1] : 0];
    }
    const span = [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]].map(s => (s > 0 ? s : 1));
    return {
      lo, hi, span, count,
      cx: (lo[0] + hi[0]) / 2, cy: (lo[1] + hi[1]) / 2, cz: (lo[2] + hi[2]) / 2,
      minSpan: Math.min(span[0], span[1], span[2]),
    };
  },

  _minRadius() {
    return Math.max(this._eligibleBounds().minSpan * this.MIN_RADIUS_FRAC, 1e-9);
  },

  // ---- lifecycle --------------------------------------------------------
  // Arming the tool draws nothing: the first press places the centre.
  activate() {
    if (!this.available()) return false;
    VIEWER._setActiveTool?.("lasso");
    this._wire();
    this.active = true;
    // A fresh selection session: no region is placed, so the first drag is
    // allowed to create Region A. This is the ONE routine way back into a
    // placing phase — arming the tool again.
    this.phase = "placing-a";
    this.vol = null;
    this.volA = null;
    this._datasetKey = VIEWER.meta.name;
    // CAMERA OWNERSHIP. Arming this tool must NOT hold the camera: the user
    // has to be able to orbit freely to inspect the volume and to reach the
    // far side of it before sculpting there. Only an actual gesture takes the
    // camera, and only for its duration (see _lockCamera/_releaseCamera).
    //
    // Handing it back explicitly is required, not cosmetic: this tool is
    // entered from the ordinary Lasso, whose armed state disabled the deck
    // controller for the whole session (POLYGON.setActive ->
    // _setCameraInteractive(false)). Without this the camera would stay frozen
    // the entire time 3D Volume is selected.
    this._releaseCamera();
    this._renderOverlay();
    return true;
  },

  // Is a free drag on empty space a "create a volume" gesture right now?
  _placing() { return this.phase === "placing-a" || this.phase === "placing-b"; },
  // Is the geometry editable at all? False once the comparison is open.
  _editable() { return this.phase !== "locked"; },
  // Which region do edits and commits belong to?
  _editingB() { return this.phase === "placing-b" || this.phase === "ready-b"; },

  // ---- camera ownership, scoped to one gesture ------------------------------
  // Both go through the viewer's own central path; no deck, canvas or orbit
  // state is touched here. _cameraHeld makes the pair idempotent, so a stray
  // release can never hand the camera back to someone else's gesture.
  _lockCamera() {
    if (this._cameraHeld) return;
    this._cameraHeld = true;
    VIEWER._setCameraInteractive?.(false);
  },
  _releaseCamera() {
    this._cameraHeld = false;
    // Unconditional: this also undoes a lock inherited from the Lasso's armed
    // state, which is exactly what activate() needs.
    VIEWER._setCameraInteractive?.(true);
  },

  // opts.keepSelection — leave whatever is published alone (a tool switch
  // should not silently discard a finished region).
  deactivate(opts) {
    const keep = !!(opts && opts.keepSelection);
    // Leaving the tool while a Region-B comparison draft is open would strand
    // that draft with no geometry behind it. Cancel it FIRST, so A is restored
    // as the live region and its publication is the one that survives below.
    if (typeof COMPARE !== "undefined" && COMPARE.volPhase && COMPARE.volPhase !== "idle") {
      COMPARE.cancelDrawB?.();
    }
    this._endGesture();          // also hands the camera back
    this._releaseCamera();
    this.active = false;
    this.phase = "placing-a";
    this.vol = null;
    this.volA = null;
    this._moved = false;
    this._clearOverlay();
    if (!keep && typeof POLYGON !== "undefined") POLYGON.clear?.();
  },

  // THE volume half of POLYGON.closeSession(), the canonical full exit for a
  // selection session. Rectangle, Circle and Freehand need nothing here: their
  // geometry IS POLYGON.vertices and their overlay is #lasso-svg, so clear()
  // plus _renderSVG() already erases them. A volume keeps its geometry in
  // this.vol / this.volA and paints its own #volsel-svg, neither of which
  // POLYGON can see — without this, closing the region panel would leave a
  // sphere behind, still drawn and still carrying grabbable handles.
  //
  // keepSelection: true is deliberate. The published indices are POLYGON's to
  // drop and closeSession() does so in its own clear() immediately after this
  // returns; asking deactivate() to clear them too would call back into
  // POLYGON mid-teardown for no gain.
  //
  // Idempotent: deactivate() is safe to run repeatedly, and the guard means a
  // session that never used the volume tool skips it entirely, so a Rectangle
  // close does not reach in and touch the camera.
  closeSession() {
    if (this.active || this.vol || this.volA) this.deactivate({ keepSelection: true });
    // Deliberately OUTSIDE the guard, and unconditional. POLYGON.setActive(false)
    // normally releases the tool mutex, but in volume mode drawingArmed is
    // already false so it early-returns before doing so. Leaving it inside the
    // guard would also make the release depend on whether VOLSEL happened to be
    // reset first — a dataset switch does both, and their order is not this
    // method's business.
    if (typeof VIEWER !== "undefined" && VIEWER._activeTool === "lasso") {
      VIEWER._activeTool = null;
    }
  },

  // Dataset switch / atlas recomposition: the volume is in the PREVIOUS
  // dataset's coordinate space and its cell indices address a universe that no
  // longer exists. Everything goes; the published selection is POLYGON's to
  // clear through its own canonical teardown.
  resetForDatasetSwitch() {
    this._endGesture();          // also hands the camera back
    this._releaseCamera();
    this.active = false;
    // Any Region-A/Region-B draft belongs to the old dataset's coordinate
    // space and its old cell universe. Both go, unconditionally.
    this.phase = "placing-a";
    this.vol = null;
    this.volA = null;
    this._datasetKey = null;
    this._moved = false;
    this._clearOverlay();
  },

  // ---- membership + publication ----------------------------------------
  // The ONE O(n) pass. Eligibility first (an out-of-slab cell is not selectable
  // by any tool), then the tool's own containment test.
  membership() {
    const v = this.vol;
    if (!v) return new Uint32Array(0);
    const tool = this.TOOLS[v.kind];
    if (!tool) return new Uint32Array(0);
    const f = VIEWER.fields, n = VIEWER.meta.n_cells;
    const out = [];
    for (let i = 0; i < n; i++) {
      if (!VIEWER.isCellInsideActiveSlabSelection(i)) continue;
      const x = f.x[i], y = f.y[i], z = f.z ? f.z[i] : 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (tool.contains(v, x, y, z)) out.push(i);
    }
    return new Uint32Array(out);
  },

  // THE commit point. Called only from pointerup — after the initial drag that
  // creates the sphere, and after each move / radius / axis edit. Never from
  // pointermove.
  //
  // Publishes through POLYGON.publishSelection, the same helper a finished
  // projection lasso uses, so the region panel, the summary, the visibility
  // mask and the Region-Comparison CTA behave identically. The source is
  // tagged "volume" so lifecycle rules that care which tool produced a region
  // can tell — it is NOT "slab", so the slab-stale notice stays out of it, and
  // it is not "lasso", so nothing assumes a polygon outline exists.
  _commit() {
    if (!this.vol) return 0;
    const idx = this.membership();
    if (this._editingB()) {
      // REGION B. The published selection is frozen Region A and must stay
      // that way, so nothing goes through publishSelection here — the indices
      // are handed to the comparison flow, which owns B. An empty B is
      // reported as a count of 0 rather than being suppressed: it is a legal
      // intermediate state that only blocks the final confirmation, and it
      // must never touch Region A.
      if (typeof COMPARE !== "undefined") COMPARE.onVolumeRegionBChanged?.(idx);
      return idx.length;
    }
    if (!idx.length) {
      // An empty volume must never silently erase a selection that is still
      // valid. Say so and leave the published region untouched.
      if (typeof toast === "function") toast("No cells in this volume.", "warn");
      return 0;
    }
    // The ordinary Region-A path: the one shared publication tail, so an edit
    // to the volume refreshes the region panel, the summary and the CTA
    // exactly as the initial placement did.
    if (typeof POLYGON !== "undefined" && typeof POLYGON.publishSelection === "function") {
      POLYGON.publishSelection(idx, { source: "volume" });
    } else {
      VIEWER.setSelectionOutline?.(idx);
    }
    return idx.length;
  },

  // ---- Region-B mode, driven entirely by COMPARE ------------------------
  // VOLSEL owns the two shapes and the phase; COMPARE owns the comparison.
  // Nothing here computes statistics or opens a window.

  // "Draw region B to compare" was pressed. A is frozen as an immutable
  // snapshot — geometry AND the published cell indices, which stay POLYGON's
  // selection untouched — and exactly one free drag may now create B.
  beginRegionB() {
    if (!this.active || !this.vol) return false;
    this._endGesture();
    this.volA = this.vol;      // frozen: never mutated again while B exists
    this.vol = null;
    this.phase = "placing-b";
    this._renderOverlay();
    return true;
  },

  // Region B is discarded. A becomes the live, editable region again with its
  // geometry, its deformations and its membership exactly as they were —
  // A was never mutated, so this is a pointer swap, not a rebuild.
  cancelRegionB() {
    if (!this.volA) return false;
    this._endGesture();
    this.vol = this.volA;
    this.volA = null;
    this.phase = "ready-a";
    this._renderOverlay();
    return true;
  },

  // ---- internal shape copy ------------------------------------------------
  // A deep snapshot of the volume: base radius AND every bump (axis, amplitude
  // and width), so a dented, bulged surface is reproduced exactly. Geometry
  // only — the selected cells are not copied, because a pasted volume sits
  // somewhere else and must resolve its own membership there.
  getShapeCopy() {
    if (!this.vol || this.phase !== "ready-a") return null;
    return {
      source: "volume",
      datasetKey: this._datasetKey,
      vol: {
        kind: this.vol.kind,
        centre: this.vol.centre.slice(),
        radius: this.vol.radius,
        bumps: (this.vol.bumps || []).map(b => ({
          dir: b.dir.slice(), amp: b.amp, width: b.width,
        })),
      },
    };
  },

  // Install a copied volume as Region B, its CENTRE shifted by a screen-space
  // offset. Size, deformations and orientation are untouched: the offset is
  // resolved in the screen plane AT THE CENTRE'S OWN DEPTH, so the paste
  // produces no unexpected movement in depth and no rotation.
  // Only reachable from "placing-b", i.e. after the canonical
  // COMPARE.startVolumeRegionB() has already frozen A.
  pasteRegionB(copy, dxPx, dyPx) {
    if (this.phase !== "placing-b" || !copy || copy.source !== "volume") return false;
    const src = copy.vol;
    const c0 = this._proj(src.centre);
    if (!c0 || !Number.isFinite(c0[0]) || !Number.isFinite(c0[1])) return false;
    const plane = src.centre[2];
    const w0 = this._screenToWorld(c0[0], c0[1], plane);
    const w1 = this._screenToWorld(c0[0] + dxPx, c0[1] + dyPx, plane);
    // A degenerate projection is refused outright rather than producing a jump.
    if (!w0 || !w1) return false;
    const d = [w1[0] - w0[0], w1[1] - w0[1], w1[2] - w0[2]];
    if (!d.every(Number.isFinite)) return false;
    this._endGesture();
    this.vol = {
      kind: src.kind,
      centre: [src.centre[0] + d[0], src.centre[1] + d[1], src.centre[2] + d[2]],
      radius: src.radius,
      bumps: src.bumps.map(b => ({ dir: b.dir.slice(), amp: b.amp, width: b.width })),
    };
    this.phase = "ready-b";
    this._renderOverlay();
    return true;
  },

  // The comparison window is open: both shapes are inert until it closes.
  freezeForComparison() {
    this._endGesture();
    this.phase = "locked";
    this._renderOverlay();
  },

  // The comparison window closed. B goes, A comes back editable — the same
  // end state the Cancel button produces.
  endComparison() {
    if (this.phase !== "locked") return;
    if (this.volA) { this.vol = this.volA; this.volA = null; }
    this.phase = this.vol ? "ready-a" : "placing-a";
    this._renderOverlay();
  },

  // ---- projection helpers ------------------------------------------------
  _viewport() {
    try { return VIEWER.deck?.getViewports?.()[0] || null; } catch (_) { return null; }
  },
  _proj(p) { return VIEWER.projectToScreen(p[0], p[1], p[2]); },

  // THE placement plane, and the one documented choice in this file.
  //
  // A press need not land on a pickable cell, so the centre cannot come from
  // picking. It is unprojected onto the world plane z = zPlane instead, using
  // the viewer's own camera matrices (_unprojectOntoZPlane), which is exactly
  // how a 3D projection-lasso vertex is already turned into a stable world
  // point.
  //
  // zPlane is the z of the ELIGIBLE cells' centre — the middle of the tissue
  // currently shown, not z=0 and not the middle of an empty bounding box. So a
  // press lands in the specimen rather than on an arbitrary floor, and the
  // result is a genuine world point that stays put when the camera orbits.
  // While EDITING an existing volume the plane through its own centre is used
  // instead, so dragging never teleports the sphere onto a different depth.
  _screenToWorld(sx, sy, zPlane) {
    const vp = this._viewport();
    if (!vp || typeof VIEWER._unprojectOntoZPlane !== "function") return null;
    const z = Number.isFinite(zPlane) ? zPlane : this._eligibleBounds().cz;
    const p = VIEWER._unprojectOntoZPlane(vp, sx, sy, z);
    return (p && p.every(Number.isFinite)) ? p : null;
  },

  // ---- surface picking -----------------------------------------------------
  // WHERE on the volume did the user grab? Cast the camera ray for the screen
  // point through VIEWER._worldRayForScreenPoint (the viewer's own matrices —
  // no second projection maths) and intersect it with the CURRENT surface.
  // A ray that misses falls back to the closest approach, so grabbing slightly
  // outside the silhouette still yields a sensible direction instead of
  // nothing.
  //
  // Returns a UNIT world direction from the centre, or null when the geometry
  // or the projection is degenerate.
  // Where the pointer meets the surface, as a unit WORLD direction from the
  // centre. This is what a sculpt grab deforms, so it has to agree with what
  // is drawn under the cursor.
  //
  // It ray-casts against the ACTUAL deformed surface, not the base sphere.
  // Testing the base sphere would make grabbing a visible bulge return the
  // direction of the undeformed sphere underneath it, so the dent or bump the
  // user aimed at could land somewhere else.
  //
  // Root find on f(t) = |p(t) - centre| - radiusAt(direction of p(t)), which is
  // negative inside the star-shaped body and positive outside. The search is
  // confined to the segment of the ray inside the body's bounding sphere
  // (base radius plus every positive bump amplitude — dents only shrink it),
  // then a coarse march finds the first sign change and a bisection refines it.
  // Runs once per pointer-down, never during a drag.
  _surfaceDirAt(sx, sy) {
    const v = this.vol;
    const vp = this._viewport();
    if (!v || !vp || typeof VIEWER._worldRayForScreenPoint !== "function") return null;
    const ray = VIEWER._worldRayForScreenPoint(vp, sx, sy);
    if (!ray) return null;
    const o = ray.origin, dRaw = ray.dir;
    const dl = Math.hypot(dRaw[0], dRaw[1], dRaw[2]);
    if (!(dl > 0) || !Number.isFinite(dl)) return null;
    const d = [dRaw[0] / dl, dRaw[1] / dl, dRaw[2] / dl];

    let rMax = v.radius;
    if (v.bumps) for (const b of v.bumps) if (b.amp > 0) rMax += b.amp;

    const oc = [o[0] - v.centre[0], o[1] - v.centre[1], o[2] - v.centre[2]];
    const bq = oc[0] * d[0] + oc[1] * d[1] + oc[2] * d[2];
    const cq = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - rMax * rMax;
    const disc = bq * bq - cq;
    let t0, t1;
    if (disc >= 0) {
      const sq = Math.sqrt(disc);
      t0 = -bq - sq; t1 = -bq + sq;
    } else {
      t0 = t1 = -bq;                       // clean miss: closest approach only
    }
    if (t1 < 0) return null;               // the body is entirely behind the eye
    if (t0 < 0) t0 = 0;

    const dirAt = (t) => {
      const u = [o[0] + d[0] * t - v.centre[0],
                 o[1] + d[1] * t - v.centre[1],
                 o[2] + d[2] * t - v.centre[2]];
      const ul = Math.hypot(u[0], u[1], u[2]);
      if (!(ul > 0) || !Number.isFinite(ul)) return null;
      return [u[0] / ul, u[1] / ul, u[2] / ul, ul];
    };
    const f = (t) => {
      const u = dirAt(t);
      if (!u) return -v.radius;            // exactly at the centre: inside
      return u[3] - this.radiusAt(v, u[0], u[1], u[2]);
    };

    const STEPS = 96;
    let tA = t0, fA = f(t0), tHit = -1;
    let bestT = t0, bestAbs = Math.abs(fA);
    for (let k = 1; k <= STEPS; k++) {
      const tB = t0 + (t1 - t0) * (k / STEPS);
      const fB = f(tB);
      // Any sign change is a surface crossing. Taking the FIRST one gives the
      // near side, which is the surface the user can see and is pointing at.
      if ((fA <= 0) !== (fB <= 0)) { tHit = tA; break; }
      const ab = Math.abs(fB);
      if (ab < bestAbs) { bestAbs = ab; bestT = tB; }
      tA = tB; fA = fB;
    }
    let t;
    if (tHit >= 0) {
      let lo = tHit, hi = tHit + (t1 - t0) / STEPS;
      const loInside = f(lo) <= 0;
      for (let i = 0; i < 24; i++) {
        const mid = (lo + hi) * 0.5;
        if ((f(mid) <= 0) === loInside) lo = mid; else hi = mid;
      }
      t = (lo + hi) * 0.5;
    } else {
      // The ray passes beside the body. Use the point that comes CLOSEST TO THE
      // SURFACE rather than closest to the centre, so a grab just off the rim
      // still deforms the part of the surface it was aimed at.
      t = bestT;
    }
    const u = dirAt(t);
    return u ? [u[0], u[1], u[2]] : null;
  },

  // The bump this gesture edits: an existing one if the user grabbed close to
  // where they sculpted before (so repeated pulls in one place deepen smoothly
  // instead of stacking two overlapping kernels), otherwise a fresh one.
  _bumpFor(dir) {
    const v = this.vol;
    if (!v.bumps) v.bumps = [];
    for (const b of v.bumps) {
      let c = b.dir[0] * dir[0] + b.dir[1] * dir[1] + b.dir[2] * dir[2];
      if (c > 1) c = 1; else if (c < -1) c = -1;
      if (Math.acos(c) <= this.DEFORM_MERGE_RAD) return b;
    }
    if (v.bumps.length >= this.MAX_BUMPS) return null;
    const nb = { dir: dir.slice(), amp: 0, width: this.DEFORM_WIDTH_RAD };
    v.bumps.push(nb);
    return nb;
  },

  // Screen-space basis for one world axis at the current centre, or null when
  // that axis is too close to edge-on to be usable. Projecting the axis itself
  // is exact for the live camera and degrades safely.
  _axisScreen(axisVec) {
    const v = this.vol; if (!v) return null;
    const c = this._proj(v.centre); if (!c) return null;
    const k = v.radius;                       // probe one radius along the axis
    const b = this._proj([
      v.centre[0] + axisVec[0] * k,
      v.centre[1] + axisVec[1] * k,
      v.centre[2] + axisVec[2] * k,
    ]);
    if (!b) return null;
    const d = [b[0] - c[0], b[1] - c[1]];
    const len = Math.hypot(d[0], d[1]);
    if (!(len >= this.AXIS_MIN_PX)) return null;   // degenerate: refuse
    return { origin: c, dir: [d[0] / len, d[1] / len], len, k };
  },

  // ---- overlay ------------------------------------------------------------
  _svg() {
    let s = document.getElementById("volsel-svg");
    if (!s) {
      const wrap = document.getElementById("viewer-canvas-wrap");
      if (!wrap) return null;
      s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      s.id = "volsel-svg";
      s.setAttribute("class", "volsel-overlay");
      wrap.appendChild(s);
    }
    return s;
  },
  _clearOverlay() {
    const s = document.getElementById("volsel-svg");
    if (s) { s.innerHTML = ""; s.style.display = "none"; }
  },

  _renderOverlay() {
    const svg = this._svg();
    if (!svg) return;
    if (!this.active || (!this.vol && !this.volA)) { this._clearOverlay(); return; }
    // Region A is blue, Region B orange — the same A/B colour convention the
    // Lasso comparison uses, so the live shape says which region it is.
    svg.classList.toggle("volsel-editing-b", this._editingB());
    // Painted first so the live region draws over it.
    const ghost = this._ghostMarkup(this.volA);
    if (!this.vol) {
      // B has been cancelled or not yet drawn: only frozen A is on screen.
      if (!ghost) { this._clearOverlay(); return; }
      svg.style.display = "";
      svg.style.pointerEvents = "none";
      svg.innerHTML = ghost;
      return;
    }
    // ONE projection path for every shape. A plain sphere is not a special
    // case: it is a volume with no bumps, sampled and projected
    // exactly like a deformed one, so its drawn size follows the camera,
    // the perspective, the zoom and the viewer size correctly.
    const hull = this._projectedHull(this.vol);
    if (!hull) { this._clearOverlay(); return; }
    const c = hull.c;
    const rh = this._radiusHandleScreen(hull);
    const f = (v) => v.toFixed(1);
    let axes = "";
    for (const ax of this.AXES) {
      const S = this._axisScreen(ax.vec);
      if (!S) continue;                       // edge-on: not drawn, not grabbable
      const ex = S.origin[0] + S.dir[0] * this.AXIS_LEN_PX;
      const ey = S.origin[1] + S.dir[1] * this.AXIS_LEN_PX;
      axes +=
        `<line class="volsel-axisline volsel-axis-${ax.id}" x1="${f(S.origin[0])}" y1="${f(S.origin[1])}" x2="${f(ex)}" y2="${f(ey)}"/>` +
        `<circle class="volsel-handle volsel-axis volsel-axis-${ax.id}" data-handle="axis-${ax.id}" cx="${f(ex)}" cy="${f(ey)}" r="6"><title>Move along ${ax.id.toUpperCase()}</title></circle>`;
    }
    svg.style.display = "";
    svg.style.pointerEvents = "none";         // only the handles take pointers
    // The outline is the projected OUTER HULL of the whole 3D body (see
    // _projectedHull), not a slice through it, so a bulge is drawn whichever
    // way it points.
    const ring = this._hullPath(hull);
    if (!ring) { this._clearOverlay(); return; }
    const bodyShape =
      `<path class="volsel-body" d="${ring}"/><path class="volsel-rim" d="${ring}"/>`;
    svg.innerHTML =
      ghost +
      // The body is both the visible surface and the SCULPT surface: grabbing
      // anywhere on it pulls that part of the surface in or out. Moving the
      // whole volume is the small centre handle; a uniform radius change is the
      // radius handle. Those two are deliberately explicit, so an ordinary drag
      // on the body can mean "deform here" without ambiguity.
      `<path class="volsel-hit volsel-hit-body" data-handle="sculpt" d="${ring}"/>` +
      bodyShape +
      `<line class="volsel-spoke" x1="${f(c[0])}" y1="${f(c[1])}" x2="${f(rh[0])}" y2="${f(rh[1])}"/>` +
      axes +
      `<circle class="volsel-handle volsel-centre" data-handle="centre" cx="${f(c[0])}" cy="${f(c[1])}" r="8"><title>Move the volume</title></circle>` +
      `<circle class="volsel-handle volsel-radius" data-handle="radius" cx="${f(rh[0])}" cy="${f(rh[1])}" r="7"><title>Change the radius</title></circle>`;
    // Frozen geometry carries no handles and no hit surface, so it cannot be
    // grabbed and cannot swallow a camera drag.
    if (this._editable()) {
      svg.querySelectorAll(".volsel-handle, .volsel-hit").forEach(h => {
        h.style.pointerEvents = "auto";
      });
    }
  },

  // Region A while Region B is being built (and both once the comparison is
  // open): drawn so the user can see what is being compared against, but inert
  // — no handles, no hit surface, no pointer events at all.
  _ghostMarkup(vol) {
    if (!vol) return "";
    const ring = this._hullPath(this._projectedHull(vol));
    if (!ring) return "";
    return `<path class="volsel-body volsel-ghost" d="${ring}"/>` +
           `<path class="volsel-rim volsel-ghost" d="${ring}"/>`;
  },

  // ---- the projected outer hull -----------------------------------------
  // A FIXED Fibonacci lattice of unit directions, built once and reused for
  // every render. Fixed is the point: a lattice that were re-randomised, or
  // that depended on the camera, would make the outline shimmer as the view
  // moved even though the volume never changed.
  _dirLattice() {
    if (this._lattice) return this._lattice;
    const n = this.OUTLINE_DIRS;
    const ga = Math.PI * (3 - Math.sqrt(5));       // golden angle
    const out = new Float64Array(n * 3);
    for (let i = 0; i < n; i++) {
      const z = 1 - (2 * i + 1) / n;
      const r = Math.sqrt(Math.max(0, 1 - z * z));
      const th = ga * i;
      out[i * 3] = r * Math.cos(th);
      out[i * 3 + 1] = z;
      out[i * 3 + 2] = r * Math.sin(th);
    }
    this._lattice = out;
    return out;
  },

  // THE outline. For every lattice direction take the real surface point
  // centre + dir*radiusAt(dir), project it with the CURRENT viewport, and keep
  // the largest screen radius per angular bin around the projected centre.
  // That maximum-projected-extent-per-screen-direction IS the apparent outline
  // of the solid, so a bulge counts wherever it points — including straight at
  // the camera, where great-circle sampling could not see it at all.
  //
  // Reads geometry only. No membership pass, no publication, no analysis: the
  // volume's centre, radius and bumps are inputs here and are never written.
  _projectedHull(vol) {
    const v = vol || this.vol;
    if (!v) return null;
    const c = this._proj(v.centre);
    if (!c || !Number.isFinite(c[0]) || !Number.isFinite(c[1])) return null;
    const L = this._dirLattice();
    const n = this.OUTLINE_DIRS;
    const B = this.OUTLINE_BINS;
    const TWO_PI = Math.PI * 2;

    // Scratch buffers, allocated once and reused: this runs once per frame
    // during a sculpt drag and per camera move, so per-call allocation would
    // be needless GC churn.
    let S = this._hullBuf;
    if (!S || S.n !== n || S.B !== B) {
      S = this._hullBuf = {
        n, B,
        dx: new Float64Array(n), dy: new Float64Array(n),
        bin: new Int32Array(n),
        count: new Int32Array(B + 1), start: new Int32Array(B + 1),
        order: new Int32Array(n),
        cosT: new Float64Array(B), sinT: new Float64Array(B),
        out: new Float64Array(B),
      };
      for (let b = 0; b < B; b++) {
        const t = (b + 0.5) / B * TWO_PI;
        S.cosT[b] = Math.cos(t); S.sinT[b] = Math.sin(t);
      }
    }
    S.count.fill(0);

    // --- pass 1: project every surface sample -----------------------------
    let hits = 0;
    for (let i = 0; i < n; i++) {
      const ux = L[i * 3], uy = L[i * 3 + 1], uz = L[i * 3 + 2];
      const r = this.radiusAt(v, ux, uy, uz);
      const p = this._proj([v.centre[0] + ux * r, v.centre[1] + uy * r, v.centre[2] + uz * r]);
      // A sample behind the eye does not project; it simply does not vote.
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) { S.bin[i] = -1; continue; }
      const dx = p[0] - c[0], dy = p[1] - c[1];
      let ang = Math.atan2(dy, dx);
      if (ang < 0) ang += TWO_PI;
      let b = (ang / TWO_PI * B) | 0;
      if (b >= B) b = B - 1;
      S.dx[i] = dx; S.dy[i] = dy; S.bin[i] = b;
      S.count[b]++; hits++;
    }
    if (hits < B) return null;                     // too little to trust

    // --- counting sort of the samples into their bins ---------------------
    let acc = 0;
    for (let b = 0; b < B; b++) { S.start[b] = acc; acc += S.count[b]; }
    S.start[B] = acc;
    const cursor = S.count;                        // reused as a write cursor
    for (let b = 0; b < B; b++) cursor[b] = S.start[b];
    for (let i = 0; i < n; i++) {
      const b = S.bin[i];
      if (b >= 0) S.order[cursor[b]++] = i;
    }

    // --- pass 2: the support radius per bin -------------------------------
    // For output direction theta, every nearby sample contributes its own
    // projection onto that direction, which in screen coordinates is simply
    //
    //     rho * cos(theta - phi)  ==  dx*cos(theta) + dy*sin(theta)
    //
    // — a dot product, so no trigonometry per sample. Taking the max over a
    // window of neighbouring bins gives a value that varies CONTINUOUSLY as
    // the camera moves: a sample drifting between bins changes which slot it
    // is stored in, never its contribution, and when one sample overtakes
    // another the two are equal at the crossover. That is what keeps the ring
    // from twitching, which a plain per-bin maximum of radii could not do.
    //
    // The window is what keeps dents: taken over ALL samples this would be the
    // exact convex support function, i.e. the convex hull, which would paper
    // over every concave feature.
    //
    // At theta equal to a sample's own angle the cosine is 1, so a bin can
    // never be drawn inside a sample it owns; the worst case is a sample at
    // the far edge of its own bin, cos(half a bin) = 0.9997 at 128 bins — under
    // a tenth of a pixel at typical radii.
    // The window has to FADE OUT rather than stop. A hard cutoff is itself a
    // discontinuity: a sample that drifts across the window edge would appear
    // or vanish while still contributing cos(15 deg) = 0.97 of its radius,
    // which is exactly the twitching the support form is here to remove. The
    // weight below reaches 0 at the edge and 1 at zero angular offset, and it
    // is computed from the sample's TRUE offset (cos(theta - phi) = val/rho),
    // not from its bin index, so nothing about it is quantised.
    const K = Math.max(3, Math.round(B / 16));     // +/- ~22 degrees of bins
    const COS0 = Math.cos(K * TWO_PI / B);         // weight is 0 at the edge
    const SPAN = 1 - COS0;
    for (let b = 0; b < B; b++) {
      const ct = S.cosT[b], st = S.sinT[b];
      let best = 0;
      for (let k = -K; k <= K; k++) {
        const j = (b + k + B) % B;
        const lo = S.start[j], hi = S.start[j + 1];
        for (let q = lo; q < hi; q++) {
          const i = S.order[q];
          const dx = S.dx[i], dy = S.dy[i];
          const val = dx * ct + dy * st;
          if (val <= best) continue;
          const rho2 = dx * dx + dy * dy;
          if (rho2 <= 0) continue;
          const cosd = val / Math.sqrt(rho2);      // cos(theta - phi)
          if (cosd <= COS0) continue;              // outside the fade window
          // Smoothstep in the angular offset: 1 head-on, 0 at the edge, with
          // zero slope at both ends so the contribution eases in and out.
          const t = (cosd - COS0) / SPAN;
          const w = t * t * (3 - 2 * t);
          const wv = val * w;
          if (wv > best) best = wv;
        }
      }
      S.out[b] = best;
    }
    return { c, r: S.out, bins: B };
  },

  _hullPath(hull) {
    if (!hull) return null;
    const B = hull.bins, TWO_PI = Math.PI * 2;
    let d = "";
    for (let b = 0; b < B; b++) {
      const a = (b + 0.5) / B * TWO_PI;
      const x = hull.c[0] + Math.cos(a) * hull.r[b];
      const y = hull.c[1] + Math.sin(a) * hull.r[b];
      d += (b ? " L " : "M ") + x.toFixed(1) + " " + y.toFixed(1);
    }
    return d + " Z";
  },

  // The radius handle sits ON the drawn outline, at screen angle 0 (to the
  // right of the projected centre), not at a world +X offset, which would let
  // it — and with it the whole drawn circle — collapse to a couple of pixels
  // whenever the camera looked down the world X axis.
  _radiusHandleScreen(hull) {
    if (!hull) return null;
    const a = 0.5 / hull.bins * Math.PI * 2;
    return [hull.c[0] + Math.cos(a) * hull.r[0], hull.c[1] + Math.sin(a) * hull.r[0]];
  },


  // Camera moved: the volume is in world space, so only its projection changes.
  // A camera move or a viewer resize changes only WHERE the volume projects,
  // never the volume: centre, radius and bumps are world coordinates and are
  // not read-modified-written here. _renderOverlay() re-projects and rewrites
  // the SVG, nothing else — no membership pass, no publication, no analysis.
  //
  // The guard matches _renderOverlay()'s own (vol OR volA) rather than testing
  // vol alone. While Region B is being placed, vol is null until the first
  // drag but frozen Region A is on screen as a ghost; the narrower test would
  // leave that ghost projected against the pre-resize viewport.
  onViewChanged() {
    if (this.active && (this.vol || this.volA)) this._renderOverlay();
  },

  // ---- gestures -----------------------------------------------------------
  _wire() {
    if (this._wired) return;
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return;
    this._wired = true;
    wrap.addEventListener("pointerdown", (e) => this._onDown(e), true);
    wrap.addEventListener("pointermove", (e) => this._onMove(e));
    wrap.addEventListener("pointerup", (e) => this._onUp(e));
    wrap.addEventListener("pointercancel", () => this._abortGesture());
    // A drag can be interrupted without ever delivering pointerup: the window
    // loses focus, the tab is hidden, or the OS takes the pointer. Any of
    // those with the camera still locked would leave the viewer frozen with no
    // way back, so they all end the gesture.
    window.addEventListener("blur", () => { if (this._gesture) this._abortGesture(); });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden && this._gesture) this._abortGesture();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this._gesture) this._abortGesture();
    });
  },

  _localXY(e) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    const r = wrap.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  },

  // Which handle, if any, is under the pointer. Priority: the explicit handles
  // first, then the rim band, then the body.
  _hitHandle(e) {
    const t = e.target;
    if (t && t.dataset && t.dataset.handle) return t.dataset.handle;
    return null;
  },

  _onDown(e) {
    if (!this.active || !this.available()) return;
    if (e.button !== 0) return;
    // Frozen while the comparison window is open: no handle is interactive and
    // no volume can be created. The gesture is left entirely alone.
    if (!this._editable()) return;
    const [sx, sy] = this._localXY(e);
    const handle = this._hitHandle(e);

    // THE ownership decision, which keeps a finished sphere from being replaced
    // by the next drag. A press that did not land on this volume's own handles
    // or surface is only ours while a region is genuinely waiting to be
    // placed. Otherwise we return WITHOUT preventDefault/stopPropagation, so
    // the event continues to the deck canvas and orbit/pan/zoom work normally.
    if (!handle && !this._placing()) return;

    if (this.vol && handle) {
      // --- editing an existing volume ------------------------------------
      const plane = this.vol.centre[2];       // stay on the sphere's own depth
      const world = this._screenToWorld(sx, sy, plane);
      if (!world) return;
      let mode = "move", axis = null, bump = null, bumpStart = 0;
      if (handle === "radius") mode = "radius";
      else if (handle === "sculpt") {
        // Deform the surface where it was grabbed. The bump's axis is the
        // world direction of that surface point, so it is welded to the
        // specimen: orbit the camera and the same dent stays where it was.
        const dir = this._surfaceDirAt(sx, sy);
        if (!dir) return;                       // degenerate projection: refuse
        const b = this._bumpFor(dir);
        if (!b) return;                         // bump budget exhausted
        mode = "sculpt"; bump = b; bumpStart = b.amp;
        if (!this._axisScreen(b.dir)) return;   // edge-on: refuse rather than jump
      } else if (handle.startsWith("axis-")) {
        mode = "axis";
        axis = handle.slice(5);
        if (!this._axisScreen(this.AXES.find(a => a.id === axis).vec)) return;  // edge-on
      }
      this._gesture = {
        mode, axis, bump, bumpStart,
        startScreen: [sx, sy],
        startWorld: world,
        startCentre: this.vol.centre.slice(),
        startRadius: this.vol.radius,
        plane,
      };
    } else if (this._placing()) {
      // --- placing a new volume -------------------------------------------
      // Reachable ONLY in "placing-a" / "placing-b" (guarded above), so a
      // second sphere can never appear by accident. The press point becomes
      // the centre, on the documented placement plane.
      const world = this._screenToWorld(sx, sy, undefined);
      if (!world) return;
      this.vol = this.TOOLS.sphere.create(world, this._minRadius());
      this._gesture = {
        mode: "draw",
        startScreen: [sx, sy],
        startCentre: world.slice(),
        plane: world[2],
      };
    } else {
      return;                                   // nothing of ours: camera's
    }
    this._moved = false;
    this._capturePointer(e);
    // The camera is taken HERE, once a gesture is genuinely under way, and
    // given back in _endGesture — never for the lifetime of the tool.
    this._lockCamera();
    e.preventDefault();
    e.stopPropagation();
    this._renderOverlay();
  },

  // GEOMETRY ONLY. No membership, no highlight, no selection, no analysis.
  _onMove(e) {
    const g = this._gesture;
    if (!g || !this.vol) return;
    const [sx, sy] = this._localXY(e);
    if (Math.hypot(sx - g.startScreen[0], sy - g.startScreen[1]) >= this.MIN_DRAG_PX) {
      this._moved = true;
    }
    if (g.mode === "draw" || g.mode === "radius") {
      // Radius from the pointer's WORLD distance to the centre on the volume's
      // own plane, so the sphere tracks the cursor in dataset units rather than
      // in pixels — it therefore keeps its size when the camera zooms.
      const world = this._screenToWorld(sx, sy, g.plane);
      if (!world) return;
      const c = g.startCentre;
      const d = Math.hypot(world[0] - c[0], world[1] - c[1], world[2] - c[2]);
      if (g.mode === "draw") {
        // Placing a new sphere: the pointer distance IS the radius.
        this.vol.radius = Math.max(this._minRadius(), d);
      } else {
        // Editing: RELATIVE to where the grab started. The handle rides the
        // drawn outline, which on a deformed volume sits further out than the
        // base radius, so treating the grab distance as the radius outright
        // would snap the volume the moment the drag began. Moving the pointer
        // out by x world units grows the base radius by x, which keeps this
        // handle exactly what it says it is: a uniform base-radius change.
        const d0 = Math.hypot(g.startWorld[0] - c[0], g.startWorld[1] - c[1], g.startWorld[2] - c[2]);
        this.vol.radius = Math.max(this._minRadius(), g.startRadius + (d - d0));
      }
    } else if (g.mode === "move") {
      const world = this._screenToWorld(sx, sy, g.plane);
      if (!world) return;
      this.vol.centre = [
        g.startCentre[0] + (world[0] - g.startWorld[0]),
        g.startCentre[1] + (world[1] - g.startWorld[1]),
        g.startCentre[2] + (world[2] - g.startWorld[2]),
      ];
    } else if (g.mode === "sculpt") {
      // Exactly the axis-drag algebra, pointed along the SURFACE NORMAL at the
      // grab point instead of a world axis: project that direction, then turn
      // the pointer's screen delta into world units along it. Positive pulls
      // outward into a bulge, negative inward into a dent.
      const S = this._axisScreen(g.bump.dir);
      if (!S) return;                            // became edge-on mid-drag
      const p = [sx - g.startScreen[0], sy - g.startScreen[1]];
      const along = (p[0] * S.dir[0] + p[1] * S.dir[1]) * (S.k / S.len);
      if (!Number.isFinite(along)) return;
      // Clamped so one gesture can neither invert the surface nor blow the
      // volume up without bound; radiusAt() floors the result as well.
      const lim = this.vol.radius * 2;
      g.bump.amp = Math.max(-lim, Math.min(lim, g.bumpStart + along));
    } else if (g.mode === "axis") {
      // Exact for the live camera: project the axis, then convert the pointer's
      // screen delta into world units along it.
      const ax = this.AXES.find(a => a.id === g.axis);
      const S = this._axisScreen(ax.vec);
      if (!S) return;                          // became edge-on mid-drag
      const p = [sx - g.startScreen[0], sy - g.startScreen[1]];
      const along = (p[0] * S.dir[0] + p[1] * S.dir[1]) * (S.k / S.len);
      this.vol.centre = [
        g.startCentre[0] + ax.vec[0] * along,
        g.startCentre[1] + ax.vec[1] * along,
        g.startCentre[2] + ax.vec[2] * along,
      ];
    }
    // Coalesced to one frame: many pointermove events, at most one redraw.
    if (!this._rafId) {
      this._rafId = requestAnimationFrame(() => {
        this._rafId = 0;
        this._renderOverlay();
      });
    }
    e.preventDefault();
  },

  // THE only place membership and the analysis are refreshed.
  _onUp(e) {
    const g = this._gesture;
    if (!g) return;
    this._endGesture();
    if (!this.vol) return;
    this._renderOverlay();
    if (!this._moved) {
      // A click with no movement. For a brand-new press that means no sphere
      // was ever dragged out, so drop the degenerate draft rather than
      // committing a minimum-radius blob nobody asked for; for an edit it
      // means nothing changed. Either way the published selection is untouched,
      // and — for a draw — the phase stays "placing", so the next real drag
      // still gets to create the region.
      if (g.mode === "draw") { this.vol = null; this._clearOverlay(); }
      else if (g.mode === "sculpt" && g.bump) this._dropBumpIfFlat(g.bump);
      return;
    }
    // The region is now placed. From here a free drag is the camera's, until
    // something explicit (a new lasso session, or the Region-B CTA) says
    // otherwise.
    if (g.mode === "draw") this.phase = (this.phase === "placing-b") ? "ready-b" : "ready-a";
    this._commit();
  },

  // A sculpt gesture that ended without moving would otherwise leave a
  // zero-amplitude bump behind, burning one of the MAX_BUMPS slots and
  // perturbing nothing. _bumpFor may have just created it; drop it again.
  _dropBumpIfFlat(bump) {
    if (!this.vol || !this.vol.bumps) return;
    if (Math.abs(bump.amp) > 1e-12) return;
    const i = this.vol.bumps.indexOf(bump);
    if (i >= 0) this.vol.bumps.splice(i, 1);
  },

  _capturePointer(e) {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (wrap && wrap.setPointerCapture) {
      try { wrap.setPointerCapture(e.pointerId); this._capturedPointerId = e.pointerId; }
      catch (_) { /* capture is an optimisation, not a requirement */ }
    }
  },

  // THE single exit for a gesture. Every path that can end one — pointerup,
  // pointercancel, Escape, deactivate, a dataset switch, an atlas
  // recomposition, the window losing focus, the tab being hidden — funnels
  // here, so the camera can never stay locked after the pointer is gone.
  // Escape / pointercancel / focus loss / tab hidden: the gesture did not
  // happen. Put the geometry back exactly as it was before the press, then end
  // the gesture through the single exit below. Nothing is published — the
  // last committed region stays the published one.
  _abortGesture() {
    const g = this._gesture;
    if (!g) return;
    if (this.vol) {
      if (g.mode === "draw") {
        this.vol = null;                       // it never existed
      } else {
        this.vol.centre = g.startCentre.slice();
        this.vol.radius = g.startRadius;
        if (g.mode === "sculpt" && g.bump) {
          g.bump.amp = g.bumpStart;
          this._dropBumpIfFlat(g.bump);
        }
      }
    }
    this._endGesture();
    if (this.vol) this._renderOverlay(); else this._clearOverlay();
  },

  _endGesture() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (wrap && wrap.releasePointerCapture && this._capturedPointerId != null) {
      try { wrap.releasePointerCapture(this._capturedPointerId); } catch (_) {}
    }
    this._capturedPointerId = null;
    this._gesture = null;
    if (this._rafId) { cancelAnimationFrame(this._rafId); this._rafId = 0; }
    this._releaseCamera();
  },
};

window.VOLSEL = VOLSEL;
