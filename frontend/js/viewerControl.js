// PointillViz — applying one assistant-requested change to the LIVE viewer.
//
// The backend already decided this call may run (Off/Ask/Allow — see
// backend.agent.Session.apply_viewer_action) and already bounds-checked its
// numbers (backend/agent_tools.py's set_viewer_camera). What is left here is
// exactly what only the browser can know: does this tab/gene/panel id exist
// RIGHT NOW, for the dataset actually open — and then making the same calls
// a user's own click would make, through the SAME public VIEWER/PVMotion
// entry points the toolbar uses, never a private or invented code path.
//
// Security posture, matching frontend/js/interactiveFigure.js's: `args`
// arrives as validated JSON over the SAME event stream every other assistant
// event does — never HTML, never a script, never a DOM selector chosen by
// the model (`set_viewer_tab`, when it exists, will take a TAB ID checked
// against TABS.built, not a CSS selector). Nothing in this file calls eval,
// Function, or assigns to innerHTML.
const VIEWER_CONTROL = {
  //: tool name -> (args, ctx) => {ok, error, detail?}, or a Promise of one
  //: (see apply()). `ctx` is what only the caller knows: {sessionId}, for
  //: the two actions that use this session's own routes.
  _HANDLERS: {
    set_viewer_camera: (args) => VIEWER_CONTROL._setCamera(args),
    set_viewer_tab: (args) => VIEWER_CONTROL._setTab(args),
    set_viewer_paint: (args) => VIEWER_CONTROL._setPaint(args),
    set_viewer_selection: (args) => VIEWER_CONTROL._setSelection(args),
    capture_view: (args, ctx) => VIEWER_CONTROL._captureView(args, ctx),
    paint_values: (args, ctx) => VIEWER_CONTROL._paintValues(args, ctx),
    set_viewer_sections: (args) => VIEWER_CONTROL._setSections(args),
    focus_on: (args) => VIEWER_CONTROL._focusOn(args),
  },

  /** Apply one `viewer_action` event's `{tool, args}`. `expectedDataset`,
   * when the backend sent one, is the dataset this call was actually made
   * against — checked here, BEFORE any tool-specific handler runs, because
   * this is the one place that can see whether it is still true. On Ask,
   * real time passes between the tool call and a person clicking Allow;
   * the open dataset can change in that window (the user's own doing,
   * unrelated to this call), and applying the action anyway would silently
   * act on the WRONG dataset rather than the one the model was looking at.
   * `expectedDataset` of `null`/`undefined` means the turn never named one
   * — nothing to check, so no refusal on this ground.
   *
   * ASYNC: a paint change may need to fetch real expression data (one gene,
   * or up to three for the RGB overlay) before it is even meaningful to ask
   * "did this take effect" — see `_setPaint`. Every handler may return
   * either a plain `{ok, error}` or a Promise of one; `await`ed here either
   * way, so the camera/tab handlers (genuinely synchronous — nothing they
   * do needs a network round trip) do not have to pretend otherwise.
   *
   * `ctx`, optional, is `{sessionId}` from assistant.js: capture_view
   * uploads its picture to that session and paint_values reads its values
   * from that session's run directory. Callers with two or three arguments
   * (figureLinks.js) omit it.
   *
   * Never throws — every failure becomes `{ok: false, error}` so the
   * caller can always answer the backend's waiting request. */
  async apply(tool, args, expectedDataset, ctx) {
    const handler = this._HANDLERS[tool];
    if (!handler) {
      return { ok: false, error: `${tool} is not a viewer-control action this `
        + `build of PointillViz knows how to apply.` };
    }
    if (typeof VIEWER === "undefined" || !VIEWER.viewState) {
      return { ok: false, error: "No dataset is open in this viewer right now." };
    }
    if (expectedDataset != null) {
      const openName = (VIEWER.meta && VIEWER.meta.name) || null;
      if (openName !== expectedDataset) {
        return { ok: false, error: `This action was requested for dataset "` +
          `${expectedDataset}", but "${openName || "(none)"}" is open now — ` +
          `the dataset changed after the request was made. Nothing was applied.` };
      }
    }
    try {
      return await handler(args || {}, ctx || {});
    } catch (e) {
      return { ok: false, error: `Applying ${tool} failed: ${e.message || e}` };
    }
  },

  _isFiniteNumber(v) {
    return typeof v === "number" && Number.isFinite(v);
  },

  _setCamera(args) {
    if (args.fit === "dataset") {
      if (typeof VIEWER.resetView !== "function") {
        return { ok: false, error: "This viewer build has no reset/fit action." };
      }
      VIEWER.resetView();
      return { ok: true };
    }
    if (args.fit === "selection") {
      return this._fitSelection();
    }
    const view3D = !!VIEWER.view3D;
    const patch = {};
    if (Array.isArray(args.target)) {
      const t = args.target;
      if (t.length < 2 || !t.every((v) => this._isFiniteNumber(v))) {
        return { ok: false, error: "`target` must be finite [x, y] or [x, y, z]." };
      }
      // 2D never carries a z; 3D keeps the CURRENT z when only [x, y] is given
      // — this is a PATCH, so an omitted axis must not silently become 0.
      const curZ = (VIEWER.viewState.target || [0, 0, 0])[2] || 0;
      patch.target = view3D ? [t[0], t[1], t.length > 2 ? t[2] : curZ] : [t[0], t[1], 0];
    }
    if (args.zoom !== undefined) {
      if (!this._isFiniteNumber(args.zoom)) {
        return { ok: false, error: "`zoom` must be a finite number." };
      }
      patch.zoom = args.zoom;
    }
    if (args.rotation_orbit !== undefined) {
      if (!view3D) {
        return { ok: false, error: "`rotation_orbit` only applies in 3D view." };
      }
      if (!this._isFiniteNumber(args.rotation_orbit)) {
        return { ok: false, error: "`rotation_orbit` must be a finite number." };
      }
      patch.rotationOrbit = args.rotation_orbit;
    }
    if (args.rotation_x !== undefined) {
      if (!view3D) {
        return { ok: false, error: "`rotation_x` only applies in 3D view." };
      }
      if (!this._isFiniteNumber(args.rotation_x)) {
        return { ok: false, error: "`rotation_x` must be a finite number." };
      }
      patch.rotationX = args.rotation_x;
    }
    let rotation2DApplied = false;
    if (args.rotation_2d !== undefined) {
      if (view3D) {
        return { ok: false, error: "`rotation_2d` only applies in 2D view." };
      }
      if (![0, 90, 180, 270].includes(args.rotation_2d)) {
        return { ok: false, error: "`rotation_2d` must be 0, 90, 180 or 270." };
      }
      if (typeof VIEWER.setRotation2D !== "function") {
        return { ok: false, error: "This viewer build cannot rotate the 2D view." };
      }
      VIEWER.setRotation2D(args.rotation_2d, { keepTarget: !!patch.target });
      rotation2DApplied = true;
    }
    if (Object.keys(patch).length) {
      if (typeof PVMotion === "undefined" || typeof PVMotion.cameraTo !== "function") {
        return { ok: false, error: "This viewer build cannot move the camera." };
      }
      PVMotion.cameraTo(patch);
    } else if (!rotation2DApplied) {
      return { ok: false, error: "Nothing to apply — no recognised camera field was given." };
    }
    return { ok: true };
  },

  _fitSelection() {
    // POLYGON.selectedIndices is a Uint32Array, never a plain Array (see
    // polygon.js's own publishSelection) — an `Array.isArray` guard here
    // would always be false for a real selection, and `fit: "selection"`
    // would refuse outright even with cells actually selected.
    if (typeof POLYGON === "undefined" || !POLYGON.selectedIndices
        || !POLYGON.selectedIndices.length) {
      return { ok: false, error: "There is no current selection to fit to." };
    }
    const positions = VIEWER.positions;
    if (!positions || !positions.length) {
      return { ok: false, error: "No cell coordinates are loaded for this dataset." };
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    let z0 = Infinity, z1 = -Infinity;
    for (const i of POLYGON.selectedIndices) {
      const x = positions[i * 3], y = positions[i * 3 + 1], z = positions[i * 3 + 2];
      if (!this._isFiniteNumber(x) || !this._isFiniteNumber(y)) continue;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      const d = this._isFiniteNumber(z) ? z : 0;
      if (d < z0) z0 = d; if (d > z1) z1 = d;
    }
    if (!Number.isFinite(x0)) {
      return { ok: false, error: "The current selection has no valid coordinates." };
    }
    if (typeof PVMotion === "undefined" || typeof PVMotion.cameraTo !== "function") {
      return { ok: false, error: "This viewer build cannot move the camera." };
    }
    // Every selected cell, min to max, framed the way focus_on frames a box
    // (_focusCamera): against the viewport's width AND height, aimed in the
    // rotated coordinates a 90/270 view projects, and at the box's depth in
    // 3D. A 12.5% margin on each side gives an 80% fill.
    PVMotion.cameraTo(this._focusCamera({ x0, y0, x1, y1, z0, z1 }, 0.125));
    return { ok: true };
  },

  _setTab(args) {
    const tabId = args.tab_id;
    if (typeof tabId !== "string" || !tabId) {
      return { ok: false, error: "`tab_id` must be a non-empty string." };
    }
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built)) {
      return { ok: false, error: "No dataset is open, so there are no tabs to activate." };
    }
    // TABS.built holds ONLY tabs already passed through their own visible()
    // filter for the CURRENT dataset (see tabs.js's own build()) — so
    // "exists in built" and "is visible right now" are the same check, not
    // two. A tab id the model saw for a PREVIOUS dataset (or invented) is
    // refused here with the list of what IS actually available, rather than
    // silently doing nothing.
    const entry = TABS.built.find((t) => t.id === tabId);
    if (!entry) {
      const available = TABS.built.map((t) => t.id).join(", ") || "(none)";
      return { ok: false, error: `No visible tab named "${tabId}" for the `
        + `currently open dataset. Available: ${available}.` };
    }
    if (typeof VIEWER._ctx !== "function") {
      return { ok: false, error: "This viewer build cannot activate a tab." };
    }
    // The SAME call the tab strip's own button makes (see tabs.js's
    // `btn.onclick`), synchronous (no `deferBuild`) so the check right
    // after actually reflects what happened rather than racing a deferred
    // build — every OTHER programmatic caller in this codebase
    // (sections.js, pathwayGallery, markerdotplot) already relies on that
    // same synchronous contract.
    TABS.activate(tabId, VIEWER._ctx());
    if (TABS.activeId !== tabId) {
      return { ok: false, error: `Activating "${tabId}" did not take effect.` };
    }
    return { ok: true };
  },

  // ---- set_viewer_paint ----------------------------------------------------
  //
  // Every kind below goes through the SAME production functions a real
  // click reaches — never a parallel "assistant paint" state — because
  // VIEWER.paintTabId/paintFn IS the paint state; a second copy of it would
  // drift from what the canvas actually shows the moment either one changed
  // without the other. Concretely: tabs.js's Genes module owns single-gene
  // and multi-gene RGB painting (`_pickGene`, `_showMode`, `VIEWER.
  // multiGene`); the Types/Cats tabs own cell-type and categorical-field
  // painting through `makeCategoricalTab`'s own `VIEWER.setPaint()` call,
  // reached here by driving the SAME <select> a click would change.
  //
  // Race protection reuses what already exists rather than adding a second
  // token: _pickGene's own `_geneReqToken` (tabs.js) is what a real gene
  // click already uses to make sure a slower, earlier fetch can never
  // overwrite a faster, later one — awaiting it here inherits that
  // guarantee for free. Acknowledgement itself only ever happens AFTER the
  // await resolves, so "applied" here always means the fetch actually
  // landed, not that it was merely started.

  //: tab id -> the paint-identity prefix VIEWER.paintTabId carries once that
  //: tab's own paint takes effect (a bare id for most tabs, "id:" for the
  //: cats sub-tabs whose real id is "cats:<field>" — see makeCategoricalTab).
  _paintOwnedBy(tabId, expected) {
    const id = VIEWER.paintTabId;
    return id === expected || String(id).split(":")[0] === tabId;
  },

  async _setPaint(args) {
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built)) {
      return { ok: false, error: "No dataset is open, so there is nothing to paint." };
    }
    const findMod = (id) => {
      const e = TABS.built.find((t) => t.id === id);
      return e ? e.mod : null;
    };
    // NO "restore the previous tab afterward" here — in THIS app, there is
    // no such thing as "paint via the Genes/Cats tab while staying on a
    // different one": TABS.activate(id) for ANY tab is itself what makes
    // that tab's own build()/onActivate() reassert `VIEWER.setPaint(id, ...)`
    // (see makeCategoricalTab's `VIEWER.setPaint(id, fn)` call, and the
    // "most [tabs] trigger a repaint via VIEWER.setPaint" comment on
    // TABS._afterActivate). Switching BACK to whatever was active before
    // would silently UNDO the very paint just set, because reactivating the
    // previous tab reasserts ITS OWN paint over it. A real user's click has
    // exactly the same constraint — you cannot see a gene painted without
    // the Genes tab itself being the one you clicked — so leaving the
    // activated tab visible is not a shortcut, it is what "the same function
    // a real click reaches" actually means here.
    if (args.kind === "none") {
      if (typeof VIEWER.setPaint !== "function") {
        return { ok: false, error: "This viewer build cannot reset the paint layer." };
      }
      // The exact flat-gray function every tab's own `_neutralFn()` already
      // returns (tabs.js) — not invented here, just not tied to any one
      // tab's identity, since "none" is not any particular tab's paint.
      VIEWER.setPaint("assistant_neutral", () => [110, 120, 140, 160]);
      return { ok: true };
    }

    if (args.kind === "cell_type") {
      if (!findMod("types")) {
        return { ok: false, error: "This dataset has no Cell Types tab." };
      }
      TABS.activate("types", VIEWER._ctx());
      // Painting by cell type means the types' own colours: Density, which
      // draws a heatmap in their place, gives way to Cells.
      const types = findMod("types");
      if (types._mode === "density" && typeof types._showMode === "function") types._showMode("cells");
      const ok = this._paintOwnedBy("types", "types");
      return ok ? { ok: true }
        : { ok: false, error: "Activating Cell Types did not take effect." };
    }

    if (args.kind === "gene" || args.kind === "gene_density") {
      const mod = findMod("genes");
      if (!mod) return { ok: false, error: "This dataset has no Genes tab." };
      TABS.activate("genes", VIEWER._ctx());       // ensures the tab is built
      const wantMode = args.kind === "gene_density" ? "density" : "raw";
      if (mod._mode !== wantMode) {
        if (typeof mod._showMode !== "function") {
          return { ok: false, error: "This viewer build cannot switch gene mode." };
        }
        mod._showMode(wantMode);
      }
      if (typeof mod._pickGene !== "function") {
        return { ok: false, error: "This viewer build cannot select a gene." };
      }
      await mod._pickGene(args.gene, VIEWER._ctx());
      const activeGene = typeof mod.activeGene === "function" ? mod.activeGene() : null;
      const ok = this._paintOwnedBy("genes", "genes") && activeGene === args.gene;
      if (!ok) {
        return { ok: false, error: `Setting gene "${args.gene}" did not take effect ` +
          `— it may have failed to load, or a later paint action superseded it.` };
      }
      // GENE_CMAP (colors.js) IS the production colormap control — the same
      // module the Genes tab's own "Colormap" <select> drives (tabs.js:
      // `cmapSel.onchange`), shared by raw AND density mode, and the single
      // source both the spatial viewer's per-cell colors and the colorbar
      // legend read from. Applying it here, after the gene is confirmed
      // active, is exactly what picking a map from that dropdown does —
      // never a parallel color path.
      if (args.colormap) {
        if (typeof GENE_CMAP === "undefined" || typeof GENE_CMAP.set !== "function") {
          return { ok: false, error: "This viewer build cannot change the gene colormap." };
        }
        GENE_CMAP.set(args.colormap);
        if (GENE_CMAP.id !== args.colormap) {
          return { ok: false, error: `"${args.colormap}" is not a colormap this viewer ` +
            `build recognises.` };
        }
        if (typeof mod._refreshGeneColors === "function") mod._refreshGeneColors();
      }
      return { ok: true };
    }

    if (args.kind === "multi_gene") {
      const mod = findMod("genes");
      if (!mod) return { ok: false, error: "This dataset has no Genes tab." };
      if (typeof VIEWER.fetchGene !== "function") {
        return { ok: false, error: "This viewer build cannot load gene data." };
      }
      TABS.activate("genes", VIEWER._ctx());
      const slots = [null, null, null];
      for (let i = 0; i < args.genes.length; i++) {
        try {
          slots[i] = await VIEWER.fetchGene(args.genes[i]);
        } catch (e) {
          return { ok: false, error: `Could not load gene "${args.genes[i]}": ` +
            `${e.message || e}` };
        }
      }
      VIEWER.multiGene.slots = slots;
      VIEWER.multiGene.active = true;
      if (typeof mod._showMode === "function") mod._showMode("multi");
      else if (typeof mod._renderMulti === "function") mod._renderMulti(VIEWER._ctx());
      const gotNames = VIEWER.multiGene.slots.filter(Boolean).map((s) => s.name);
      const wantNames = args.genes;
      const ok = VIEWER.multiGene.active &&
        gotNames.length === wantNames.length &&
        gotNames.every((n, i) => n === wantNames[i]);
      return ok ? { ok: true }
        : { ok: false, error: "Multi-gene RGB did not take effect as requested." };
    }

    // A coarser cell-type level (getCategoricalDescriptors' cell_type_level_<k>)
    // is painted by the Types tab at that level, as its Color by does.
    if (args.kind === "categorical" && typeof HIERARCHY !== "undefined"
        && String(args.field || "").startsWith(HIERARCHY.LEVEL_FIELD_PREFIX)) {
      const types = findMod("types");
      const L = HIERARCHY.cellTypeLevels(VIEWER.meta).find((l) => l.field === args.field);
      if (!types || !L) return { ok: false, error: `"${args.field}" is not a cell-type level of this dataset.` };
      TABS.activate("types", VIEWER._ctx());
      if (types._mode === "density" && typeof types._showMode === "function") types._showMode("cells");
      if (!types.setPaintLevel(L.k) || types.paintLevel() !== L.k) {
        return { ok: false, error: `Painting by ${L.name} did not take effect.` };
      }
      return this._paintOwnedBy("types", "types") ? { ok: true }
        : { ok: false, error: `Painting by ${L.name} did not take effect.` };
    }

    if (args.kind === "categorical") {
      const mod = findMod("cats");
      if (!mod) return { ok: false, error: "This dataset has no Categoricals tab." };
      TABS.activate("cats", VIEWER._ctx());
      const panel = document.getElementById("tab-panel-cats");
      const sel = panel ? panel.querySelector(".pick") : null;
      if (!sel) {
        return { ok: false, error: "This viewer build cannot select a categorical field." };
      }
      const hasOption = Array.from(sel.options).some((o) => o.value === args.field);
      if (!hasOption) {
        const avail = Array.from(sel.options).map((o) => o.value).join(", ") || "(none)";
        return { ok: false, error: `"${args.field}" is not offered by this ` +
          `dataset's Categoricals tab. Available: ${avail}.` };
      }
      sel.value = args.field;
      // The dropdown's own onchange IS what rebuilds the inner categorical
      // sub-tab and paints it (tabs.js's "cats" module) — a plain function
      // property, not an event-listener chain, so calling it directly is
      // exactly what the browser does when a user picks an option.
      if (typeof sel.onchange === "function") sel.onchange();
      const ok = this._paintOwnedBy("cats", `cats:${args.field}`);
      return ok ? { ok: true }
        : { ok: false, error: `Setting field "${args.field}" did not take effect.` };
    }

    if (args.kind === "continuous") {
      if (!findMod("conts")) {
        return { ok: false, error: "This dataset has no Continuous tab." };
      }
      if (typeof RIDGELINE === "undefined"
          || typeof RIDGELINE.selectContinuousField !== "function") {
        return { ok: false, error: "This viewer build cannot paint by a "
          + "continuous field." };
      }
      TABS.activate("conts", VIEWER._ctx());   // ensures the panel is mounted
      // The SAME public entry point RIDGELINE exposes for exactly this —
      // drives its Value <select> the way a click does, never its private
      // DOM structure directly. See ridgeline.js's own note on this entry
      // point.
      const applied = RIDGELINE.selectContinuousField(args.field);
      if (!applied) {
        return { ok: false, error: `"${args.field}" is not offered by this ` +
          `dataset's Continuous tab.` };
      }
      const ok = this._paintOwnedBy("conts", "conts");
      return ok ? { ok: true }
        : { ok: false, error: `Setting continuous field "${args.field}" did ` +
          `not take effect.` };
    }

    return { ok: false, error: `set_viewer_paint kind "${args.kind}" is not ` +
      `implemented in this build.` };
  },

  // ---- set_viewer_selection -------------------------------------------------
  //
  // Every op goes through POLYGON.publishSelection() — the SAME choke point
  // the real Lasso, Rectangle and Slab-Analyze button already funnel
  // through (region panel, visibility mask/highlight, region-summary
  // request, Region-Comparison CTA — all of it, never reimplemented here).
  // 2D regions (cells/polygon/rect) use POLYGON.selectByDataPolygon()
  // (polygon.js) — the SAME pointInPolygon() test the real 2D Lasso uses,
  // just taking clean parameters instead of reading `this.vertices` as a
  // mouse-drag side channel. 3D boxes use the SAME slab machinery (VIEWER.
  // setSlabRange/isCellInsideSlabs) the Slab tab's own "Analyze active
  // volume" button already uses — moving the same visible clip box a real
  // Slab drag would.
  //
  // `add`/`remove` combine the region's own membership with whatever
  // POLYGON.selectedIndices ALREADY holds via plain Set union/difference —
  // the EXISTING selection is never re-validated or re-fetched, because it
  // already lives, correctly, in the browser's own memory (a stale one
  // would already have been cleared by ATLAS's own recompose handling —
  // see atlas.js's `POLYGON.closeSession()` call).
  _setSelection(args) {
    if (typeof POLYGON === "undefined" || typeof VIEWER === "undefined" || !VIEWER.meta) {
      return { ok: false, error: "No dataset is open, so there is nothing to select." };
    }

    const isAtlas = !!VIEWER.meta.atlas;
    // The browser's own LIVE atlas-composition check — the backend already
    // verified the composition claim is self-consistent and agreed with
    // the same message's view_context; this is the one thing only the
    // browser can know: is it STILL the current composition right now, at
    // the moment this actually applies (real time can pass on Ask, exactly
    // the same reasoning set_viewer_paint's dataset-drift check already
    // covers at the dataset level — this is the atlas-composition
    // equivalent).
    if (isAtlas && args.op !== "clear") {
      if (typeof ATLAS === "undefined") {
        return { ok: false, error: "This viewer build has no atlas support loaded." };
      }
      const wantVersion = args.atlas && args.atlas.composition_version;
      if (wantVersion == null || ATLAS.version !== wantVersion) {
        return { ok: false, error: "The atlas composition changed since this " +
          "selection was requested — nothing was applied. Call get_view_context " +
          "again and retry." };
      }
    }

    const before = (POLYGON.selectedIndices && POLYGON.selectedIndices.length) || 0;

    if (args.op === "clear") {
      POLYGON.clear();
      return { ok: true, detail: { before, after: 0, changed: before,
        fingerprint: null, applied_to_view: true } };
    }

    let delta = null;
    let source = "lasso";

    if (args.cells) {
      const n = VIEWER.meta.n_cells;
      const bad = args.cells.filter((c) => !(c >= 0 && c < n));
      if (bad.length) {
        return { ok: false, error: `${bad.length} of the given cell id(s) are ` +
          `out of range for this dataset (0..${n - 1}).` };
      }
      delta = new Uint32Array(args.cells);
    } else if (args.polygon) {
      if (typeof POLYGON.selectByDataPolygon !== "function") {
        return { ok: false, error: "This viewer build cannot evaluate a polygon selection." };
      }
      delta = POLYGON.selectByDataPolygon(args.polygon);
      if (!delta) {
        return { ok: false, error: "The polygon could not be evaluated against the " +
          "current dataset." };
      }
    } else if (args.rect) {
      if (typeof POLYGON.selectByDataPolygon !== "function") {
        return { ok: false, error: "This viewer build cannot evaluate a rectangle selection." };
      }
      const [xmin, ymin, xmax, ymax] = args.rect;
      delta = POLYGON.selectByDataPolygon(
        [[xmin, ymin], [xmax, ymin], [xmax, ymax], [xmin, ymax]]);
      if (!delta) {
        return { ok: false, error: "The rectangle could not be evaluated against the " +
          "current dataset." };
      }
    } else if (args.box3d) {
      if (!VIEWER.view3D || !VIEWER.slabs) {
        return { ok: false, error: "This dataset has no 3D volume to select from." };
      }
      if (typeof COMPARE !== "undefined" && COMPARE.slabPhase === "open") {
        return { ok: false, error: "Cannot adjust the 3D volume while a Region " +
          "Comparison drag is in progress." };
      }
      if (typeof VIEWER.setSlabRange !== "function" || typeof VIEWER.resetSlab !== "function") {
        return { ok: false, error: "This viewer build cannot adjust the 3D volume." };
      }
      for (const axis of ["x", "y", "z"]) {
        if (args.box3d[axis]) {
          VIEWER.setSlabRange(axis, args.box3d[axis][0], args.box3d[axis][1]);
        } else {
          VIEWER.resetSlab(axis);
        }
      }
      if (typeof VIEWER.setSlabSelectionMode === "function") VIEWER.setSlabSelectionMode("box");
      const n = VIEWER.meta.n_cells;
      const idx = [];
      for (let i = 0; i < n; i++) {
        if (VIEWER.isCellInsideSlabs(i)) idx.push(i);
      }
      delta = new Uint32Array(idx);
      source = "slab";
    } else {
      return { ok: false, error: "No cells/polygon/rect/box3d given." };
    }

    let finalIdx;
    if (args.op === "replace") {
      finalIdx = delta;
    } else {
      const existing = new Set(
        POLYGON.selectedIndices ? Array.from(POLYGON.selectedIndices) : []);
      if (args.op === "add") {
        for (const i of delta) existing.add(i);
      } else {   // remove
        for (const i of delta) existing.delete(i);
      }
      finalIdx = new Uint32Array(existing);
    }

    POLYGON.publishSelection(finalIdx, { source });
    const after = POLYGON.selectedIndices.length;
    return {
      ok: true,
      detail: {
        before, after, changed: Math.abs(after - before),
        fingerprint: (args.atlas && args.atlas.fingerprint) || null,
        applied_to_view: true,
      },
    };
  },

  // ---- shared by the four actions below -------------------------------------

  //: backend/serve.py keeps `detail` only while json.dumps of it fits in 4096
  //: bytes. json.dumps writes ", " and ": " and escapes every non-ASCII
  //: character as \uXXXX, so a JS string length undercounts; this counts the
  //: way Python will (separators inside strings are counted too, which only
  //: errs on the safe side).
  _DETAIL_BUDGET: 3800,
  _detailBytes(obj) {
    const s = JSON.stringify(obj);
    let n = s.length;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 44 || c === 58) n += 1;
      else if (c > 127) n += 5;
    }
    return n;
  },

  //: A list for an error sentence: the first `max` items, then how many more.
  _listForError(items, max = 25) {
    const shown = items.slice(0, max).join(", ");
    if (!shown) return "(none)";
    return items.length > max ? `${shown}, … (${items.length - max} more)` : shown;
  },

  //: One animation frame, or `maxMs` if frames are not being drawn (a tab
  //: in the background gets none, and a waiting action must still finish).
  _nextFrame(maxMs = 100) {
    return new Promise((resolve) => {
      let done = false;
      const fin = () => { if (!done) { done = true; resolve(); } };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(fin);
      setTimeout(fin, maxMs);
    });
  },

  //: On an atlas the cell order is the current composition's, so anything
  //: indexed by cell (paint_values' values) was computed for one composition
  //: and lands on other cells in any other. null when it still applies.
  _staleComposition(version) {
    if (!(VIEWER.meta && VIEWER.meta.atlas)) return null;
    if (typeof ATLAS === "undefined") return "This viewer build has no atlas support loaded.";
    if (version == null || ATLAS.version !== version) {
      return "The atlas sections loaded in the viewer changed since these values were " +
        "computed, so they would land on other cells. Nothing was painted; call " +
        "get_view_context and compute them again for what is loaded now.";
    }
    return null;
  },

  // ---- capture_view -----------------------------------------------------------
  //
  // A picture of the Cell View for the model: SCREENSHOT's own capture, the
  // one "Attach view" and the dataset thumbnail use (contain-fitted, blank
  // and black frames rejected), at 640x400 or 1280x800, uploaded to the same
  // session route Attach view posts to. `detail` is that route's own reply,
  // {ref, width, height, captured_at}. Nothing is shown to the user on this
  // path: every failure is a sentence for the model.
  _CAPTURE_SIZES: { small: [640, 400], large: [1280, 800] },

  async _captureView(args, ctx) {
    const size = Object.prototype.hasOwnProperty.call(this._CAPTURE_SIZES, args.size)
      ? this._CAPTURE_SIZES[args.size] : null;
    if (!size) return { ok: false, error: "`size` must be \"small\" or \"large\"." };
    const sid = ctx && ctx.sessionId;
    if (!sid) {
      return { ok: false, error: "There is no Assistant session in this browser tab to " +
        "store the picture in." };
    }
    if (typeof SCREENSHOT === "undefined" || typeof SCREENSHOT._captureThumbnail !== "function") {
      return { ok: false, error: "This viewer build cannot capture the Cell View." };
    }
    if (typeof isViewerActive === "function" && !isViewerActive()) {
      return { ok: false, error: "The Cell View is not on screen (the user is on another " +
        "page of the app), so there is nothing to capture." };
    }
    await this._settleView();
    let blob;
    try {
      blob = await SCREENSHOT._captureThumbnail(size[0], size[1]);
    } catch (e) {
      if (e && e.code === "blank-capture") {
        return { ok: false, error: "The Cell View shows nothing right now: the capture " +
          "came out blank, so no picture was taken. Check what is painted, which " +
          "sections are visible and where the camera points (get_view_context), " +
          "then capture again." };
      }
      return { ok: false, error: `The Cell View could not be captured: ${(e && e.message) || e}` };
    }
    let r, data;
    try {
      r = await fetch(`/api/agent/sessions/${encodeURIComponent(sid)}/screenshot`, {
        method: "POST", headers: { "Content-Type": "image/png" }, body: blob,
      });
      data = await r.json().catch(() => ({}));
    } catch (e) {
      return { ok: false, error: "The picture was taken but not stored: the server did " +
        "not answer." };
    }
    if (!r.ok) {
      return { ok: false, error: "The picture was taken but the server refused it: " +
        `${(data && data.error) || `HTTP ${r.status}`}.` };
    }
    return { ok: true, detail: data };
  },

  // Waits, within a bound, for what is still moving to stop: a camera flight
  // (PVMotion's spring keeps running after focus_on has answered), an atlas
  // recompose, image or polygon tiles. Then two frames, so the canvas holds
  // the settled picture and not the one before it.
  async _settleView(timeoutMs = 6000) {
    const deadline = Date.now() + timeoutMs;
    const moving = () => {
      const tw = (typeof PVMotion !== "undefined") ? PVMotion._camTween : null;
      if (tw && typeof tw.isActive === "function" && tw.isActive()) return true;
      return typeof ATLAS !== "undefined" && ATLAS.active
        && !!(ATLAS._loading || ATLAS._commitTimer);
    };
    while (moving() && Date.now() < deadline) await this._nextFrame();
    if (typeof VIEWER._waitForTilesIdle === "function") {
      await VIEWER._waitForTilesIdle(Math.max(500, deadline - Date.now()));
    }
    await this._nextFrame();
    await this._nextFrame();
  },

  // ---- paint_values -----------------------------------------------------------
  //
  // The model's own per-cell result as a colour layer. The backend writes
  // one value per LOADED cell, in the browser's current cell order (an atlas
  // composition already mapped on the server), as little-endian float32 into
  // this session's run directory, and sends `ref` to it. Painted the way
  // FIGURE_LINKS.paintLayer paints a figure's layer: colours computed once,
  // VIEWER.setPaint under this action's own key, cells without a value in
  // the same dim grey, a continuous layer tagged with its values
  // (VIEWER.tagPaintValues) for the readouts that read them, and the paint it
  // replaced remembered. The next paint change, a tab click or
  // set_viewer_paint, replaces it through setPaint like any other paint.
  VALUES_PAINT_KEY: "assistant:values",
  //: FIGURE_LINKS.paintLayer's alpha for a painted cell.
  _VALUE_ALPHA: 235,
  //: backend/figure_core.py ALL_COLORMAPS; FIGURE_CHARTS.cmapColor draws each.
  _VALUE_COLORMAPS: ["viridis", "plasma", "inferno", "magma", "cividis", "icefire"],
  //: {fn, tabId, label, dataset}: what painted before the values layer.
  _valuesPrev: null,

  async _paintValues(args, ctx) {
    const meta = VIEWER.meta;
    if (!meta || !VIEWER.fields || typeof VIEWER.setPaint !== "function") {
      return { ok: false, error: "No dataset is open, so there is nothing to paint." };
    }
    const n = meta.n_cells;
    if (!Number.isInteger(args.n_cells)) {
      return { ok: false, error: "`n_cells` must be the number of values in the file." };
    }
    if (args.n_cells !== n) {
      return { ok: false, error: `These values are for ${args.n_cells} cells, but the ` +
        `viewer has ${n} loaded now: the loaded cells changed since they were ` +
        "computed. Nothing was painted; call get_view_context and compute them " +
        "again for what is loaded." };
    }
    const stale = this._staleComposition(args.composition_version);
    if (stale) return { ok: false, error: stale };
    const sid = ctx && ctx.sessionId;
    if (!sid) {
      return { ok: false, error: "There is no Assistant session in this browser tab to " +
        "read the values from." };
    }
    const ref = typeof args.ref === "string" ? args.ref : "";
    if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)*$/.test(ref) || ref.split("/").includes("..")) {
      return { ok: false, error: "`ref` must be a relative path inside this session's " +
        "run directory." };
    }
    const spec = this._valuesSpec(args);
    if (spec.error) return { ok: false, error: spec.error };

    let buf;
    try {
      const url = `/api/agent/artifact/${encodeURIComponent(sid)}/` +
        ref.split("/").map(encodeURIComponent).join("/");
      const r = await fetch(url, { cache: "no-store" });
      if (!r.ok) {
        return { ok: false, error: `The values file ${ref} could not be read ` +
          `(HTTP ${r.status}).` };
      }
      buf = await r.arrayBuffer();
    } catch (e) {
      return { ok: false, error: `The values file ${ref} could not be read: the server ` +
        "did not answer." };
    }
    // The fetch took real time, and the values index the cells loaded when
    // the request was made: the dataset or the atlas sections may have moved.
    const now = VIEWER.meta;
    if (!now || now.name !== meta.name || now.n_cells !== n) {
      return { ok: false, error: "The loaded cells changed while the values were " +
        "loading. Nothing was painted; call get_view_context and try again." };
    }
    const staleNow = this._staleComposition(args.composition_version);
    if (staleNow) return { ok: false, error: staleNow };
    if (buf.byteLength !== n * 4) {
      return { ok: false, error: `The values file holds ${Math.floor(buf.byteLength / 4)} ` +
        `values; ${n} were expected, one float32 per loaded cell.` };
    }
    const values = this._float32LE(buf);
    const out = spec.kind === "continuous"
      ? this._continuousColors(values, spec) : this._categoricalColors(values, spec);
    if (out.error) return { ok: false, error: out.error };

    const rgba = out.rgba;
    const fn = (i) => (rgba[i * 4 + 3]
      ? [rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]]
      : [70, 74, 86, 60]);
    if (spec.kind === "continuous" && typeof VIEWER.tagPaintValues === "function") {
      VIEWER.tagPaintValues(fn, {
        key: this.VALUES_PAINT_KEY, label: spec.label, unit: "", values,
        lo: out.domain[0], hi: out.domain[1], scale: "linear", ramp: out.ramp,
      });
    }
    if (VIEWER.paintTabId !== this.VALUES_PAINT_KEY) {
      this._valuesPrev = { fn: VIEWER.paintFn, tabId: VIEWER.paintTabId,
                           label: VIEWER.paintLabel || null, dataset: meta.name };
    }
    // Density (Genes or Types) draws its own heatmap layer in place of the
    // points, so a paint would not show under it. Leaving the tab turns it off
    // through this hook (TABS.activate); a paint taking over does the same.
    if (VIEWER.density && typeof TABS !== "undefined" && Array.isArray(TABS.built)) {
      for (const t of TABS.built) {
        if (t.mod && typeof t.mod._deactivateViewMode === "function") t.mod._deactivateViewMode();
      }
    }
    VIEWER.setPaint(this.VALUES_PAINT_KEY, fn, `Assistant: ${spec.label}`);
    if (VIEWER.paintTabId !== this.VALUES_PAINT_KEY || VIEWER.paintFn !== fn) {
      return { ok: false, error: "Painting the values did not take effect." };
    }
    const legend = spec.kind === "continuous"
      ? { kind: "continuous", label: spec.label, colormap: spec.colormap,
          domain: out.domain.slice(), n_painted: out.painted, n_cells: n }
      : { kind: "categorical", label: spec.label, n_painted: out.painted, n_cells: n,
          categories: spec.categories.map((name, k) => (
            { name, color: spec.colors[k], count: out.counts[k] })) };
    return { ok: true, detail: { n_painted: out.painted, n_cells: n }, legend };
  },

  /** Put back what painted before the values layer, as FIGURE_LINKS.
   * restorePaint does for a figure's layer. False when the values layer is
   * not what paints now. */
  restoreValuesPaint() {
    if (typeof VIEWER === "undefined" || VIEWER.paintTabId !== this.VALUES_PAINT_KEY) return false;
    const prev = this._valuesPrev;
    this._valuesPrev = null;
    if (prev && prev.tabId && VIEWER.meta && prev.dataset === VIEWER.meta.name) {
      VIEWER.paintFn = prev.fn;
      VIEWER.paintTabId = prev.tabId;
      VIEWER.paintLabel = prev.label;
      VIEWER.paintHash++;
      VIEWER.repaint();
      if (typeof TABS !== "undefined" && TABS.markPainting) TABS.markPainting(prev.tabId);
    } else if (typeof TABS !== "undefined" && TABS.activeId && VIEWER._ctx) {
      TABS.activate(TABS.activeId, VIEWER._ctx());
    }
    return true;
  },

  //: args checked for one kind; {error} when they do not hold together.
  _valuesSpec(args) {
    const label = (typeof args.label === "string" && args.label.trim())
      ? args.label.trim() : "Assistant values";
    if (args.kind === "continuous") {
      const colormap = args.colormap == null ? "viridis" : args.colormap;
      if (!this._VALUE_COLORMAPS.includes(colormap)) {
        return { error: `\`colormap\` must be one of ${this._VALUE_COLORMAPS.join(", ")}.` };
      }
      let domain = null;
      if (args.domain != null) {
        const d = args.domain;
        if (!Array.isArray(d) || d.length !== 2 || !d.every((v) => this._isFiniteNumber(v))
            || !(d[0] < d[1])) {
          return { error: "`domain` must be [lo, hi], both finite, with lo < hi." };
        }
        domain = [d[0], d[1]];
      }
      return { kind: "continuous", label, colormap, domain };
    }
    if (args.kind === "categorical") {
      const cats = args.categories;
      if (!Array.isArray(cats) || !cats.length || !cats.every((c) => typeof c === "string")) {
        return { error: "`categories` must name every category, one string per code." };
      }
      let colors;
      if (args.colors != null) {
        if (!Array.isArray(args.colors) || args.colors.length !== cats.length
            || !args.colors.every((c) => typeof c === "string" && /^#[0-9a-fA-F]{6}$/.test(c))) {
          return { error: "`colors` must be one #rrggbb per category." };
        }
        colors = args.colors.slice();
      } else {
        // The app's categorical palette, as an assistant figure's layer uses.
        const palette = (typeof paletteForN === "function") ? paletteForN(cats.length) : [];
        colors = cats.map((_, k) => palette[k] || "#888888");
      }
      return { kind: "categorical", label, categories: cats.slice(), colors };
    }
    return { error: "`kind` must be \"continuous\" or \"categorical\"." };
  },

  //: Little-endian float32 off the wire, whatever this machine's byte order.
  _float32LE(buf) {
    if (new Uint8Array(new Uint16Array([1]).buffer)[0] === 1) return new Float32Array(buf);
    const dv = new DataView(buf), out = new Float32Array(buf.byteLength / 4);
    for (let i = 0; i < out.length; i++) out[i] = dv.getFloat32(i * 4, true);
    return out;
  },

  // A continuous layer's colours, through the colorer the interactive figures
  // use (FIGURE_CHARTS.domainOf / cmapColor, icefire included) sampled once
  // into a 256-entry table. NaN leaves alpha 0: the "no value" grey.
  _continuousColors(values, spec) {
    const n = values.length;
    let painted = 0;
    for (let i = 0; i < n; i++) if (Number.isFinite(values[i])) painted++;
    if (!painted) {
      return { error: "No value is a finite number (every one is NaN), so there is " +
        "nothing to paint." };
    }
    const charts = (typeof FIGURE_CHARTS !== "undefined") ? FIGURE_CHARTS : null;
    if (!charts) return { error: "This viewer build has no colormaps loaded." };
    const domain = spec.domain || charts.domainOf(values, spec.colormap, null);
    const lo = domain[0], span = (domain[1] - domain[0]) || 1;
    const ramp = (t) => charts.cmapColor(spec.colormap, t);
    const lut = new Uint8Array(256 * 3);
    for (let k = 0; k < 256; k++) {
      const c = ramp(k / 255);
      lut[k * 3] = c[0]; lut[k * 3 + 1] = c[1]; lut[k * 3 + 2] = c[2];
    }
    const rgba = new Uint8Array(n * 4);
    const alpha = this._VALUE_ALPHA;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (!Number.isFinite(v)) continue;
      let t = (v - lo) / span;
      t = t < 0 ? 0 : (t > 1 ? 1 : t);
      const k = Math.round(t * 255) * 3;
      rgba[i * 4] = lut[k]; rgba[i * 4 + 1] = lut[k + 1]; rgba[i * 4 + 2] = lut[k + 2];
      rgba[i * 4 + 3] = alpha;
    }
    return { rgba, painted, domain: [domain[0], domain[1]], ramp };
  },

  // A categorical layer's colours. A value is a category code 0..k-1; NaN
  // or a negative value means none. Any other value is refused rather than
  // painted grey, so a wrongly coded layer never passes for a correct one.
  _categoricalColors(values, spec) {
    const n = values.length, k = spec.categories.length;
    const toRgb = (hex) => (typeof hexToRgb === "function") ? hexToRgb(hex)
      : [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
    const rgb = spec.colors.map(toRgb);
    const counts = new Array(k).fill(0);
    const rgba = new Uint8Array(n * 4);
    const alpha = this._VALUE_ALPHA;
    let painted = 0;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (!(v >= 0)) continue;
      if (v !== Math.floor(v) || v >= k) {
        return { error: `Cell ${i} has the value ${v}, but categorical values must be ` +
          `codes 0..${k - 1} for the ${k} categories given (NaN or negative for none).` };
      }
      const c = rgb[v];
      rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2];
      rgba[i * 4 + 3] = alpha;
      counts[v]++;
      painted++;
    }
    if (!painted) {
      return { error: "No cell has a category code (every value is NaN or negative), " +
        "so there is nothing to paint." };
    }
    return { rgba, painted, counts };
  },

  // ---- set_viewer_sections ------------------------------------------------------
  //
  // The section controls a user has. On a flat multi-section dataset: the
  // Layout popover's, VIEWER.setSectionVisibility (its checkbox) and
  // VIEWER.setSectionFocus (clicking a name: the focused section stays, the
  // others dim to 30%). On an atlas, which sections are there at all is the
  // composition, the section strip's choice (ATLAS.setSelection, the call a
  // strip click and All make), so show / hide / only / all change it there,
  // re-flowing the montage; focus and unfocus work within it as on a flat
  // dataset. Ids are section_ids: meta.section_levels on a flat dataset,
  // every atlas section's section_id on an atlas, as describe_sections lists
  // them. `detail` is what is visible afterwards (see _sectionsDetail).
  _SECTION_OPS: ["show", "hide", "only", "all", "focus", "unfocus"],

  async _setSections(args) {
    const op = args.op;
    if (!this._SECTION_OPS.includes(op)) {
      return { ok: false, error: "`op` must be show, hide, only, all, focus or unfocus." };
    }
    const meta = VIEWER.meta;
    if (!meta) return { ok: false, error: "No dataset is open." };
    const isAtlas = !!meta.atlas;
    if (isAtlas && (typeof ATLAS === "undefined" || !ATLAS.active || !ATLAS.atlasMeta)) {
      return { ok: false, error: "This viewer build has no atlas support loaded." };
    }
    const allIds = isAtlas
      ? ATLAS.atlasMeta.sections.map((s) => String(s.section_id))
      : (meta.section_levels || []).map(String);
    if (allIds.length < 2 || !VIEWER.sectionVisibility) {
      return { ok: false, error: "This dataset has a single section; there is nothing " +
        "to show, hide or focus." };
    }
    const ids = [];
    if (op !== "all" && op !== "unfocus") {
      if (!Array.isArray(args.sections) || !args.sections.length) {
        return { ok: false, error: `op "${op}" needs \`sections\`.` };
      }
      const unknown = [];
      for (const s of args.sections) {
        const id = String(s);
        if (!allIds.includes(id)) unknown.push(id);
        else if (!ids.includes(id)) ids.push(id);
      }
      if (unknown.length) {
        return { ok: false, error: `Not a section of this dataset: ` +
          `${this._listForError(unknown, 10)}. Its sections are: ` +
          `${this._listForError(allIds, 60)}.` };
      }
      if (op === "focus" && ids.length !== 1) {
        return { ok: false, error: "op \"focus\" takes exactly one section." };
      }
    }
    const error = isAtlas ? await this._setAtlasSections(op, ids, allIds)
      : this._setFlatSections(op, ids, allIds);
    if (error) return { ok: false, error };
    return { ok: true, detail: this._sectionsDetail() };
  },

  // Visibility and focus over the sections the viewer has (all of a flat
  // dataset's, or the loaded ones of an atlas), through the popover's own
  // two calls, repainted once. Returns an error sentence, or null.
  _setFlatSections(op, ids, levels) {
    const V = VIEWER;
    const vis = V.sectionVisibility;
    const idx = ids.map((id) => levels.indexOf(id));
    const next = Uint8Array.from(vis);
    if (op === "show" || op === "focus") for (const k of idx) next[k] = 1;
    else if (op === "hide") for (const k of idx) next[k] = 0;
    else if (op === "only") { next.fill(0); for (const k of idx) next[k] = 1; }
    else if (op === "all") next.fill(1);
    if (!next.some((v) => v === 1)) {
      return "That would hide every section; at least one has to stay visible.";
    }
    const was = (V.sectionFocus === undefined) ? null : V.sectionFocus;
    let focus = was;
    if (op === "focus") focus = idx[0];
    else if (op === "unfocus") focus = null;
    // A hidden section cannot stay the focused one: everything else would
    // dim around a section that is not drawn.
    if (focus !== null && !next[focus]) focus = null;
    const hold = typeof V.holdRepaints === "function" && typeof V.releaseRepaints === "function";
    if (hold) V.holdRepaints();
    try {
      for (let k = 0; k < next.length; k++) {
        if (next[k] !== vis[k]) V.setSectionVisibility(k, next[k] === 1);
      }
      if (focus !== was) V.setSectionFocus(focus);
    } finally {
      if (hold) V.releaseRepaints(true);
    }
    const now = V.sectionVisibility;
    for (let k = 0; k < next.length; k++) {
      if (now[k] !== next[k]) return "Changing which sections are visible did not take effect.";
    }
    if ((V.sectionFocus === undefined ? null : V.sectionFocus) !== focus) {
      return "Changing the focused section did not take effect.";
    }
    return null;
  },

  // An atlas: first the composition (a recompose, as a strip click makes,
  // which also makes every loaded section visible and clears focus), then
  // visibility and focus within it. Returns an error sentence, or null.
  async _setAtlasSections(op, ids, allIds) {
    const want = ids.map((id) => allIds.indexOf(id));
    const cur = ATLAS.selected.slice();
    let next = null;
    if (op === "show" || op === "focus") {
      const add = want.filter((i) => !cur.includes(i));
      if (add.length) next = cur.concat(add);
    } else if (op === "hide") {
      const keep = cur.filter((i) => !want.includes(i));
      if (!keep.length) return "That would hide every section; at least one has to stay loaded.";
      if (keep.length !== cur.length) next = keep;
    } else if (op === "only") {
      const same = want.length === cur.length && want.every((i) => cur.includes(i));
      if (!same) next = want.slice();
    } else if (op === "all") {
      if (cur.length !== allIds.length) next = allIds.map((_, i) => i);
    }
    if (next) {
      await ATLAS.setSelection(next);
      const got = new Set(ATLAS.selected);
      const loaded = new Set(((VIEWER.meta && VIEWER.meta.section_levels) || []).map(String));
      const nextSet = new Set(next);
      if (got.size !== nextSet.size || next.some((i) => !got.has(i) || !loaded.has(allIds[i]))) {
        return "Changing the atlas sections in the viewer did not take effect (it may " +
          "have been superseded by another change, or a section failed to load).";
      }
    }
    const levels = ((VIEWER.meta && VIEWER.meta.section_levels) || []).map(String);
    if (op === "hide") return null;
    if (op === "only" || op === "all") return this._setFlatSections("all", [], levels);
    return this._setFlatSections(op, ids, levels);
  },

  // {visible, n_visible, focus}: the section_ids drawn now, in the viewer's
  // order, and the focused one. When the ids do not fit the backend's detail
  // budget, the first ones that do, with `truncated: true`; n_visible stays
  // the full count.
  _sectionsDetail() {
    const V = VIEWER;
    const levels = ((V.meta && V.meta.section_levels) || []).map(String);
    const vis = V.sectionVisibility;
    const visible = levels.filter((_, k) => !vis || vis[k] !== 0);
    const f = V.sectionFocus;
    const focus = (f === null || f === undefined) ? null : (levels[f] ?? null);
    let detail = { visible, n_visible: visible.length, focus };
    let keep = visible.length;
    while (this._detailBytes(detail) > this._DETAIL_BUDGET && keep > 0) {
      keep = Math.floor(keep * 0.75);
      detail = { visible: visible.slice(0, keep), n_visible: visible.length,
                 truncated: true, focus };
    }
    return detail;
  },

  // ---- focus_on -----------------------------------------------------------------
  //
  // Frames a group of cells: the loaded, visible cells of a cell type, of a
  // categorical level, of a section, inside a rectangle, or the current
  // selection, read from the arrays the Types / Categoricals tabs paint from
  // (getCategoricalDescriptors) and fields.section_idx. The camera moves with
  // PVMotion.cameraTo, as _fitSelection's does, but the box's width AND
  // height are fitted to the canvas with `padding` (a fraction of the box's
  // size, added on every side), the box is the 1st-99th percentile per axis
  // (exact min/max under _FOCUS_ROBUST_MIN cells) so a few stray cells do
  // not zoom out to everything, and a 2D rotation is followed. In 3D the
  // camera aims at the box's centre and keeps its orbit.
  _FOCUS_KEYS: ["cell_type", "category", "section", "bounds", "selection"],
  _FOCUS_ROBUST_MIN: 200,
  //: Percentiles are read from at most this many cells, evenly strided.
  _FOCUS_SAMPLE: 200000,

  _focusOn(args) {
    const given = this._FOCUS_KEYS.filter((k) =>
      args[k] !== undefined && args[k] !== null && args[k] !== false);
    if (given.length !== 1) {
      return { ok: false, error: "Give exactly one of cell_type, category, section, " +
        "bounds or selection." };
    }
    const kind = given[0];
    let pad = 0.08;
    if (args.padding !== undefined && args.padding !== null) {
      if (!this._isFiniteNumber(args.padding) || args.padding < 0 || args.padding > 1) {
        return { ok: false, error: "`padding` must be a number from 0 to 1." };
      }
      pad = args.padding;
    }
    const V = VIEWER;
    if (!V.meta || !V.fields || !V.positions || !V.positions.length) {
      return { ok: false, error: "No cell coordinates are loaded for this dataset." };
    }
    if (!V.deck || typeof PVMotion === "undefined" || typeof PVMotion.cameraTo !== "function") {
      return { ok: false, error: "This viewer build cannot move the camera." };
    }
    if (kind === "bounds") {
      const b = args.bounds;
      if (!Array.isArray(b) || b.length !== 4 || !b.every((v) => this._isFiniteNumber(v))
          || !(b[0] < b[2]) || !(b[1] < b[3])) {
        return { ok: false, error: "`bounds` must be [xmin, ymin, xmax, ymax], finite, " +
          "with xmin < xmax and ymin < ymax." };
      }
    }
    const found = this._focusCells(kind, args);
    if (found.error) return { ok: false, error: found.error };
    const box = this._focusBox(found.idx, kind === "bounds" ? args.bounds : null);
    if (!box) return { ok: false, error: "The matching cells have no valid coordinates." };
    PVMotion.cameraTo(this._focusCamera(box, pad));
    const r = (v) => Number(v.toPrecision(7));
    const detail = { n_cells: found.idx.length, bounds: [box.x0, box.y0, box.x1, box.y1].map(r) };
    if (V.view3D) detail.z_bounds = [box.z0, box.z1].map(r);
    // An embedding is drawn instead of the tissue: the box is in its units.
    if (V.geometryMode === "embedding") detail.coordinates = "embedding";
    return { ok: true, detail };
  },

  // The cells to frame, as {idx: Uint32Array} or {error}. Only cells the
  // viewer draws count: a hidden section's, or a 3D cell outside the active
  // slab, would frame empty space.
  _focusCells(kind, args) {
    const V = VIEWER, meta = V.meta, f = V.fields, n = meta.n_cells;
    const shown = this._shownTest();
    const collect = (test) => {
      const out = new Uint32Array(n);
      let m = 0;
      for (let i = 0; i < n; i++) if (test(i) && (!shown || shown(i))) out[m++] = i;
      return out.slice(0, m);
    };
    const where = this._loadedHint();

    if (kind === "selection") {
      const sel = (typeof POLYGON !== "undefined") ? POLYGON.selectedIndices : null;
      if (!sel || !sel.length) return { error: "There is no current selection to focus on." };
      const out = [];
      for (const i of sel) if (i < n && (!shown || shown(i))) out.push(i);
      if (!out.length) {
        return { error: "None of the selected cells is drawn right now (their sections " +
          "are hidden)." };
      }
      return { idx: Uint32Array.from(out) };
    }

    if (kind === "cell_type") {
      const name = String(args.cell_type);
      const d = this._categoricalArray("cell_type_idx");
      if (!d) return { error: "This dataset has no cell-type annotation; use `category`." };
      const k = d.levels.indexOf(name);
      if (k < 0) return { error: `"${name}" is not a cell type of the open dataset.` };
      const arr = d.arr;
      const idx = collect((i) => arr[i] === k);
      if (!idx.length) return { error: `No cell of type "${name}" is drawn right now${where}.` };
      return { idx };
    }

    if (kind === "category") {
      const c = (args.category && typeof args.category === "object") ? args.category : {};
      const field = String(c.field), value = String(c.value);
      const d = this._categoricalArray(field);
      if (!d) {
        return { error: `"${field}" is not a categorical field of the open dataset. ` +
          `Fields: ${this._listForError(this._categoricalFieldIds(), 40)}.` };
      }
      const k = d.levels.indexOf(value);
      if (k < 0) {
        return { error: `"${value}" is not a level of "${field}". Levels: ` +
          `${this._listForError(d.levels.map(String), 30)}.` };
      }
      const arr = d.arr;
      const idx = collect((i) => arr[i] === k);
      if (!idx.length) {
        return { error: `No cell with ${field} = "${value}" is drawn right now${where}.` };
      }
      return { idx };
    }

    if (kind === "section") {
      const id = String(args.section);
      const levels = (meta.section_levels || []).map(String);
      const k = levels.indexOf(id);
      if (k < 0) {
        const atlasIds = (meta.atlas && typeof ATLAS !== "undefined" && ATLAS.atlasMeta)
          ? ATLAS.atlasMeta.sections.map((s) => String(s.section_id)) : [];
        if (atlasIds.includes(id)) {
          return { error: `Section "${id}" is not loaded in the viewer (loaded: ` +
            `${this._listForError(levels, 30)}). Show it first with set_viewer_sections ` +
            "op \"show\"." };
        }
        return { error: `"${id}" is not a section of the open dataset. Sections: ` +
          `${this._listForError(atlasIds.length ? atlasIds : levels, 60)}.` };
      }
      const vis = V.sectionVisibility;
      if (levels.length > 1 && vis && vis[k] === 0) {
        return { error: `Section "${id}" is hidden in the viewer. Show it first with ` +
          "set_viewer_sections op \"show\"." };
      }
      const arr = f.section_idx;
      const idx = (levels.length > 1 && arr) ? collect((i) => arr[i] === k) : collect(() => true);
      if (!idx.length) return { error: `Section "${id}" has no cells drawn right now.` };
      return { idx };
    }

    // bounds: a rectangle in the viewer's data coordinates, the space
    // set_viewer_selection's rect and polygon use (fields.x / fields.y).
    const [x0, y0, x1, y1] = args.bounds;
    const xs = f.x, ys = f.y;
    const idx = collect((i) => xs[i] >= x0 && xs[i] <= x1 && ys[i] >= y0 && ys[i] <= y1);
    if (!idx.length) {
      return { error: `No cell is drawn inside [${x0}, ${y0}, ${x1}, ${y1}]${where}.` };
    }
    return { idx };
  },

  //: (i) => is cell i drawn, as far as sections and the 3D slab decide; null
  //: when every loaded cell is.
  _shownTest() {
    const V = VIEWER;
    const sec = V.fields && V.fields.section_idx, vis = V.sectionVisibility;
    const bySection = !!(sec && vis && (V.meta.section_levels || []).length > 1
      && Array.prototype.some.call(vis, (v) => v === 0));
    const bySlab = typeof V._anyActiveSlabSelection === "function" && V._anyActiveSlabSelection()
      && typeof V.isCellInsideActiveSlabSelection === "function";
    if (!bySection && !bySlab) return null;
    return (i) => (!bySection || vis[sec[i]] !== 0)
      && (!bySlab || V.isCellInsideActiveSlabSelection(i));
  },

  //: On an atlas, which sections the answer covered: " in the loaded
  //: sections (S1, S2)". Empty elsewhere.
  _loadedHint() {
    const meta = VIEWER.meta;
    if (!meta || !meta.atlas) return "";
    const levels = (meta.section_levels || []).map(String);
    return ` in the loaded sections (${this._listForError(levels, 12)}); other sections ` +
      "can be shown with set_viewer_sections";
  },

  // A categorical field's {levels, arr} in the open dataset: the lookup the
  // Types / Niches / Cats tabs make (getCategoricalDescriptors), then
  // fields.section_idx and any other meta.extra_categorical column, the same
  // order FIGURE_LINKS resolves a figure's field link in. null when absent.
  _categoricalArray(field) {
    const meta = VIEWER.meta, fields = VIEWER.fields;
    if (!meta || !fields) return null;
    if (field === "section_idx") {
      const levels = meta.section_levels || [];
      return (levels.length && fields.section_idx) ? { levels, arr: fields.section_idx } : null;
    }
    if (typeof getCategoricalDescriptors === "function") {
      const d = (getCategoricalDescriptors(meta, fields) || []).find((x) => x.field === field);
      if (d && fields[field]) return { levels: d.levels, arr: fields[field] };
    }
    const ec = (meta.extra_categorical || []).find((c) => c.name === field);
    if (ec && ec.levels && fields[field]) return { levels: ec.levels, arr: fields[field] };
    return null;
  },

  _categoricalFieldIds() {
    const meta = VIEWER.meta, fields = VIEWER.fields;
    const ids = [];
    if (typeof getCategoricalDescriptors === "function") {
      for (const d of (getCategoricalDescriptors(meta, fields) || [])) ids.push(d.field);
    }
    for (const c of (meta.extra_categorical || [])) {
      if (c.levels && fields[c.name] && !ids.includes(c.name)) ids.push(c.name);
    }
    return ids;
  },

  // The box to frame, in the coordinates the canvas draws (VIEWER.positions:
  // the tissue, or an embedding while one is shown). `rect`, when given and
  // the tissue is drawn, is framed exactly as asked; the cells inside it
  // only supply its depth in 3D.
  _focusBox(idx, rect) {
    const P = VIEWER.positions;
    const m = idx.length;
    const stride = Math.max(1, Math.ceil(m / this._FOCUS_SAMPLE));
    const cap = Math.ceil(m / stride);
    const X = new Float32Array(cap), Y = new Float32Array(cap), Z = new Float32Array(cap);
    let c = 0;
    for (let j = 0; j < m; j += stride) {
      const i = idx[j];
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      X[c] = x; Y[c] = y; Z[c] = Number.isFinite(z) ? z : 0;
      c++;
    }
    if (!c) return null;
    const robust = m >= this._FOCUS_ROBUST_MIN;
    const [x0, x1] = this._axisRange(X.subarray(0, c), robust);
    const [y0, y1] = this._axisRange(Y.subarray(0, c), robust);
    const [z0, z1] = this._axisRange(Z.subarray(0, c), robust);
    if (rect && VIEWER.geometryMode !== "embedding") {
      return { x0: rect[0], y0: rect[1], x1: rect[2], y1: rect[3], z0, z1 };
    }
    return { x0, y0, x1, y1, z0, z1 };
  },

  //: [min, max], or the 1st and 99th percentiles when `robust`.
  _axisRange(a, robust) {
    if (!robust) {
      let lo = Infinity, hi = -Infinity;
      for (let i = 0; i < a.length; i++) { const v = a[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      return [lo, hi];
    }
    const s = Float32Array.from(a).sort();
    const q = (p) => s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
    return [q(0.01), q(0.99)];
  },

  // The camera for a box: a cameraTo patch of target and zoom only, so 3D
  // keeps its orbit. 2D projects ROTATED data coordinates (VIEWER.
  // projectToScreen: screen = (rot(x, y) - target) * 2^zoom + centre), so the
  // box's corners are rotated first and at 90/270 its width and height trade
  // places. A box narrower than 1% of the data never zooms in past that.
  _focusCamera(box, pad) {
    const V = VIEWER;
    const wrap = (typeof document !== "undefined") ? document.getElementById("viewer-canvas-wrap") : null;
    const cw = Math.max(1, (wrap && wrap.clientWidth) || (V.deck && V.deck.width) || 800);
    const ch = Math.max(1, (wrap && wrap.clientHeight) || (V.deck && V.deck.height) || 600);
    const vs = V.viewState || {};
    const r = typeof V._dataRange === "function" ? V._dataRange() : null;
    const floor = r ? Math.max(1e-6, 0.01 * Math.max(r.x[1] - r.x[0], r.y[1] - r.y[0],
                                                    V.view3D ? r.z[1] - r.z[0] : 0)) : 1e-6;
    const grow = 1 + 2 * pad;
    const clamp = (z, lo, hi) => Math.max(lo, Math.min(hi, z));
    // 3D, and the Expression Landscape's tilted orbit: aim and scale only.
    if (V.view3D || (V.landscape && V.landscape.active)) {
      const cz = V.view3D ? (box.z0 + box.z1) / 2 : ((vs.target || [0, 0, 0])[2] || 0);
      const extent = Math.max(box.x1 - box.x0, box.y1 - box.y0,
                              V.view3D ? box.z1 - box.z0 : 0, floor);
      const zoom = Math.log2(Math.min(cw, ch) / (extent * grow));
      return { target: [(box.x0 + box.x1) / 2, (box.y0 + box.y1) / 2, cz],
               zoom: clamp(zoom, vs.minZoom ?? -10, vs.maxZoom ?? 10) };
    }
    const rot = (x, y) => (V.rotation2D && typeof V._rot === "function") ? V._rot(x, y) : [x, y];
    let rx0 = Infinity, rx1 = -Infinity, ry0 = Infinity, ry1 = -Infinity;
    for (const [x, y] of [[box.x0, box.y0], [box.x1, box.y0], [box.x0, box.y1], [box.x1, box.y1]]) {
      const p = rot(x, y);
      if (p[0] < rx0) rx0 = p[0]; if (p[0] > rx1) rx1 = p[0];
      if (p[1] < ry0) ry0 = p[1]; if (p[1] > ry1) ry1 = p[1];
    }
    const w = Math.max(rx1 - rx0, floor), h = Math.max(ry1 - ry0, floor);
    const zoom = Math.min(Math.log2(cw / (w * grow)), Math.log2(ch / (h * grow)));
    return { target: [(rx0 + rx1) / 2, (ry0 + ry1) / 2, 0],
             zoom: clamp(zoom, vs.minZoom ?? -8, vs.maxZoom ?? 10) };
  },
};
