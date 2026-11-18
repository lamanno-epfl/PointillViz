// PointillViz — editing an item of the export ("focus").
//
// Opening an item puts the app back into the state the item was taken from —
// its camera and colouring, its lasso, its pathway, the parameters of its
// plot — and turns the app into an EDIT MODE that cannot be mistaken for
// normal use:
//
//   * a mode bar replaces the toolbar across the whole top: "Editing" with
//     the item's picture, title and folder, one line on what can be changed,
//     and three large ways out — Discard, Save as new, Save changes;
//   * only what changes the item stays usable (the LIVE zones: the stage and
//     the tabs for a view, the stage and the region panel for a selection,
//     the plot's own panel for a plot). Everything else is drained of colour
//     and made inert, so it is plain what the controls are for this moment.
//     No second window: the plot is edited where it lives.
//
// It is a visit. Leaving — whichever way — puts back what was on screen
// before Open (tab, camera, colouring, the module's own state), and when the
// visit started in the Export workspace, the workspace comes back with the
// item selected. Save changes re-freezes the item from what is on screen
// (same title, the previous version kept until the folder is exported); Save
// as new leaves it and adds the new state beside it; Discard (or Esc) leaves
// without touching it.
//
// RECIPES. An item can be opened when it carries `recipe.module` and a
// restorer below knows that module. Any other item stays frozen: exportable,
// not reopenable. Restorers never recompute — a kept result is shown from its
// frozen values, and only a new Run (or a new lasso) produces something Save
// would pick up.
const EXPORT_FRAME = {
  MODE_CLASS: "pv-frame-mode",
  _item: null,          // the item being edited (a live reference into the store)
  _snapshot: null,      // deep copy from before the frame opened
  _before: null,        // what the app showed before Open: put back on leaving
  _bars: null,
  _busy: false,
  _window: false,       // what isWindow() reports; always false
  _from: null,          // "sheet" when the visit started in the Export workspace
  _dimmed: [],          // elements made inert while the item is edited
  _live: [],            // the zones that stay usable

  isOpen() { return !!this._item; },
  item() { return this._item; },

  // ---- open ---------------------------------------------------------------------
  canOpen(item) {
    return !!(item && item.recipe && item.recipe.module && this.RESTORERS[item.recipe.module]);
  },

  async open(itemId, opts) {
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return false;
    const hit = EXPORT_FOLDERS.findItem(itemId);
    if (!hit || !this.canOpen(hit.item)) { this._say("This item was kept as it was made and cannot be reopened.", "warn"); return false; }
    if (hit.item.dataset && hit.item.dataset !== EXPORT_FOLDERS.dataset()) {
      this._say(`This item belongs to “${hit.item.dataset}” — open that dataset to edit it.`, "warn");
      return false;
    }
    if (this._item) {
      // One frame at a time: the open one is kept (Done) before the next opens.
      if (this._item.id === itemId) return true;
      // The next item takes over the visit (and where it returns to).
      const carry = this._from;
      this._from = null;
      await this.done();
      if (carry) opts = Object.assign({}, opts, { from: carry });
    }
    const fromSheet = (opts && opts.from === "sheet") || (typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen());
    if (typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen()) EXPORT_SHEET.close();
    const item = hit.item;
    this._item = item;
    this._window = false;
    this._from = fromSheet ? "sheet" : null;
    this._snapshot = JSON.parse(JSON.stringify(item));
    EXPORT_FOLDERS.setStatus(item.id, "editing");
    document.body.classList.add(this.MODE_CLASS);
    this._renderBars(hit.folder);
    const r = this.RESTORERS[item.recipe.module];
    // The frame is a visit: what is on screen now is remembered first and
    // comes back on Done / Keep both / Discard, whatever was changed meanwhile.
    this._before = await this._captureBefore(item);
    try {
      await r.restore(item.recipe, item);
      this._hint(r.hint ? r.hint(item) : "");
    } catch (e) {
      console.error("[export] restore failed", e);
      this._hint("Could not fully restore this item: " + ((e && e.message) || e), true);
    }
    // Only now is the item's panel on the page: what stays usable is decided
    // after the restore, and the rest is put to sleep.
    if (this._item === item) this._focus(item);
    // Panels that draw late (a gallery building its cards, a chart waiting on
    // data) put their "+" in after this point: check them again shortly.
    if (typeof EXPORT_ADD !== "undefined") for (const ms of [1200, 4000]) setTimeout(() => { if (this._item === item) EXPORT_ADD.sync(); }, ms);
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    return true;
  },

  // ---- before / after ----------------------------------------------------------------
  // The state of the moment before Open: the tab, the camera and colouring,
  // and what the item's module showed (its restorer's before()). Leaving the
  // frame puts all of it back, so the visit leaves no trace in the viewer.
  async _captureBefore(item) {
    const b = { tab: (typeof TABS !== "undefined") ? TABS.activeId : null,
                camera: (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._cameraRecipe() : null,
                paint: (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._paintRecipe() : null,
                hidden: (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._hiddenRecipe() : null,
                transcripts: (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._transcriptsRecipe() : null, module: null };
    const r = this.RESTORERS[item.recipe.module];
    try { if (r && typeof r.before === "function") b.module = await r.before(item); } catch (e) { console.warn("[export] before() failed", e); }
    return b;
  },
  async _restoreBefore(item, wasWindow) {
    const b = this._before;
    this._before = null;
    if (!b) return;
    const r = item && this.RESTORERS[item.recipe.module];
    try { if (r && typeof r.after === "function") await r.after(b.module, item, { window: !!wasWindow }); } catch (e) { console.warn("[export] after() failed", e); }
    if (!wasWindow && b.tab && typeof TABS !== "undefined" && TABS.activeId !== b.tab && (TABS.built || []).some(t => t.id === b.tab)) {
      TABS.activate(b.tab, this._ctx());
    }
    if (!wasWindow && typeof EXPORT_ADD !== "undefined" && JSON.stringify(EXPORT_ADD._hiddenRecipe()) !== JSON.stringify(b.hidden)) EXPORT_ADD._restoreHidden(b.hidden || {});
    if (!wasWindow && typeof EXPORT_ADD !== "undefined" && JSON.stringify(EXPORT_ADD._transcriptsRecipe()) !== JSON.stringify(b.transcripts)) EXPORT_ADD._restoreTranscripts(b.transcripts);
    // Only a colouring that actually changed is put back: re-applying the
    // same one is a round trip through the viewer for nothing.
    const now = (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._paintRecipe() : null;
    if (b.paint && JSON.stringify(now) !== JSON.stringify(b.paint)) await this._paint(b.paint);
    this._camera(b.camera);
  },

  // ---- leaving ---------------------------------------------------------------------
  // Done: the item becomes what is on screen now. The old version stays on
  // the item as `previous` until the folder is exported.
  async done() {
    const item = this._item;
    if (!item || this._busy) return false;
    this._busy = true;
    this._hint("Keeping…");
    try {
      const spec = await this._currentSpec(item);
      if (spec) {
        const built = await EXPORT_ADD.build(Object.assign(spec, { title: item.title, titled: item.titled }));
        const previous = { recipe: this._snapshot.recipe, payload: this._snapshot.payload, assets: this._snapshot.assets, modified: this._snapshot.modified };
        EXPORT_FOLDERS.updateItem(item.id, {
          recipe: built.recipe, payload: built.payload, assets: built.assets,
          meta: Object.assign({}, item.meta, built.meta), status: "fresh", previous,
        });
        this._say(`Updated “${item.title}”`);
      } else {
        EXPORT_FOLDERS.setStatus(item.id, "fresh");
      }
    } catch (e) {
      console.error("[export] done failed", e);
      this._say("Could not update the item: " + ((e && e.message) || e), "err");
      EXPORT_FOLDERS.setStatus(item.id, "fresh");
    } finally {
      this._busy = false;
      await this._close();
    }
    return true;
  },

  // Keep both: the item stays as it was; what is on screen becomes a new one.
  async keepBoth() {
    const item = this._item;
    if (!item || this._busy) return false;
    this._busy = true;
    this._hint("Keeping both…");
    try {
      const spec = await this._currentSpec(item);
      if (spec) {
        const folder = EXPORT_FOLDERS.findItem(item.id);
        const copyTitle = EXPORT_FOLDERS._copyTitle(folder.folder, item.title);
        const built = await EXPORT_ADD.build(Object.assign(spec, { title: copyTitle, titled: item.titled }));
        EXPORT_FOLDERS.setStatus(item.id, "fresh");
        const added = EXPORT_FOLDERS.addItem(folder.folder.id, built);
        this._returnTo = added.id;
        this._say(`Saved as new — “${added.title}” added`);
      } else {
        EXPORT_FOLDERS.setStatus(item.id, "fresh");
      }
    } catch (e) {
      this._say("Could not keep both: " + ((e && e.message) || e), "err");
      EXPORT_FOLDERS.setStatus(item.id, "fresh");
    } finally {
      this._busy = false;
      await this._close();
    }
    return true;
  },

  discard() {
    const item = this._item;
    if (!item) return false;
    EXPORT_FOLDERS.setStatus(item.id, "fresh");
    this._close();
    return true;
  },

  // Esc leaves without changing anything — the safe way out.
  onEscape() { if (!this._item) return false; this.discard(); return true; },
  // Leaving the workspace or switching dataset: the item is left as it was.
  hideForViewExit() { return this.discard(); },
  resetForDatasetSwitch() { return this.discard(); },

  async _close() {
    const item = this._item;
    const from = this._from, back = this._returnTo || (item && item.id);
    this._item = null;
    this._window = false;
    this._from = null;
    this._returnTo = null;
    this._snapshot = null;
    this._unfocus();
    document.body.classList.remove(this.MODE_CLASS);
    if (this._bars) { this._bars.bar.remove(); this._bars = null; }
    await this._restoreBefore(item, false);
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
    // A visit that started in the Export workspace ends there, on the item.
    if (from === "sheet" && typeof EXPORT_SHEET !== "undefined" && EXPORT_FOLDERS.isLoaded()) {
      EXPORT_SHEET.open(back && EXPORT_FOLDERS.findItem(back) ? { select: back } : undefined);
    }
  },
  isWindow() { return !!this._window; },

  async _currentSpec(item) {
    const r = this.RESTORERS[item.recipe.module];
    if (!r || typeof r.current !== "function") return null;
    return r.current(item);
  },

  // ---- the mode bar ------------------------------------------------------------------
  // It lies over the app's toolbar, edge to edge: the toolbar's tools are not
  // the tools of this moment. Picture, title, folder, a hint, and the three
  // ways out, big enough to find without looking for them.
  _renderBars(folder) {
    if (this._bars) this._bars.bar.remove();
    const it = this._item;
    const bar = document.createElement("div");
    bar.className = "xf-mode";
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", `Editing ${it.title}`);
    bar.innerHTML = `
      <span class="xf-badge"><span class="xf-dot" aria-hidden="true"></span><span class="xf-label">Editing</span></span>
      <span class="xf-thumb" aria-hidden="true"></span>
      <span class="xf-what">
        <span class="xf-line1"><b class="xf-title"></b><span class="xf-in">in <span class="xf-folder"></span></span></span>
        <span class="xf-hint" role="status" aria-live="polite"></span>
      </span>
      <span class="xf-tools"></span>
      <span class="xf-acts">
        <button type="button" class="btn xf-discard" title="Leave without changing the item (Esc)">
          <span class="material-symbols-outlined" aria-hidden="true">close</span><span>Discard</span><kbd>Esc</kbd></button>
        <button type="button" class="btn xf-keep" title="Leave the item as it was and add what is on screen as a new item">
          <span class="material-symbols-outlined" aria-hidden="true">library_add</span><span>Save as new</span></button>
        <button type="button" class="btn btn-primary xf-done" title="The item becomes what is on screen now">
          <span class="material-symbols-outlined" aria-hidden="true">check</span><span>Save changes</span></button>
      </span>`;
    bar.querySelector(".xf-title").textContent = it.title;
    bar.querySelector(".xf-folder").textContent = folder ? folder.name : "";
    const thumb = bar.querySelector(".xf-thumb");
    try {
      const ref = it.assets && (it.assets.thumb || it.assets.image);
      if (ref) { const im = document.createElement("img"); im.alt = ""; im.src = EXPORT_FOLDERS.assetUrl(ref, it.dataset); thumb.appendChild(im); }
      else thumb.innerHTML = `<span class="material-symbols-outlined">${it.kind === "selection" ? "gesture_select" : it.kind === "plot" ? "monitoring" : "visibility"}</span>`;
    } catch (_) {}
    bar.querySelector(".xf-discard").onclick = () => this.discard();
    bar.querySelector(".xf-keep").onclick = () => this.keepBoth();
    bar.querySelector(".xf-done").onclick = () => this.done();
    // A selection can be drawn anew from here: the toolbar's lasso sits under the bar.
    if (it.recipe && it.recipe.module === "selection" && typeof POLYGON !== "undefined") {
      const b = document.createElement("button");
      b.type = "button"; b.className = "btn xf-tool";
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">polyline</span><span>Draw a new lasso</span>`;
      b.title = "Throw the kept contour away and draw a new one on the stage";
      b.onclick = () => { try { if (POLYGON.sessionActive || POLYGON.selectedIndices) POLYGON.closeSession(); POLYGON.setActive(true); } catch (e) { console.warn(e); } };
      bar.querySelector(".xf-tools").appendChild(b);
    }
    bar.addEventListener("pointerdown", (e) => e.stopPropagation());
    bar.addEventListener("keydown", (e) => e.stopPropagation());
    const head = document.querySelector("#view-viewer > .viewer-header");
    const r = head ? head.getBoundingClientRect() : { top: 0, left: 0, width: window.innerWidth, height: 54 };
    bar.style.top = `${Math.max(0, r.top)}px`;
    bar.style.height = `${Math.max(48, r.height)}px`;
    document.body.appendChild(bar);
    requestAnimationFrame(() => bar.classList.add("is-in"));
    this._bars = { bar, head: bar, foot: bar };
  },

  _hint(msg, bad) {
    const el = this._bars && this._bars.bar.querySelector(".xf-hint");
    if (!el) return;
    el.textContent = msg || "";
    el.classList.toggle("is-bad", !!bad);
  },

  // ---- focus: what stays usable -----------------------------------------------------
  // The zones that change the item. Everything else on the page is greyed and
  // made inert (the `inert` attribute: no clicks, no focus, no keys), walking
  // down from <body> so that only the branches that lead to a live zone stay
  // awake. What opens later (a menu, a dropdown, a toast) is not touched.
  _liveZones(item) {
    const $ = (id) => document.getElementById(id);
    const wrap = $("viewer-canvas-wrap"), side = $("viewer-sidebar");
    const mod = item.recipe && item.recipe.module;
    const r = this.RESTORERS[mod];
    const out = [];
    const add = (el) => { if (el && el.isConnected && !out.includes(el)) out.push(el); };
    if (mod === "view") { add(wrap); add(side); }
    else if (mod === "selection") {
      add(wrap); add($("region-panel"));
      if (item.recipe.source === "slab") add(side);
    } else if (mod === "plot") {
      const spec = (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._plots.get(item.recipe.plot) : null;
      const host = spec && spec._host;
      if (host && host.isConnected) {
        add(this._zoneOf(host));
        let pic = null;
        try { pic = typeof spec.picture === "function" ? spec.picture() : spec.picture; } catch (_) {}
        // A plot drawn on the stage itself (a gene view):
        // the stage is part of the plot.
        if (pic === "stage" || (wrap && wrap.contains(host))) add(wrap);
      }
    } else {
      // pathways, colocalization, differential expression:
      // their panel lives in a tab and paints the stage.
      add(side); add(wrap);
      if (r && typeof r.host === "function") add(r.host(item));
    }
    if (!out.length) { add(wrap); add(side); }
    return out;
  },
  // The panel a control sits in: a floating panel, a popup, the region panel,
  // a docked analysis panel, or the tab panel.
  _zoneOf(el) {
    return el.closest("#region-panel, .analysis-popup, .pv-panel-chrome, .pv-panel-floating, [id^='tab-panel-']") || el;
  },
  _focus(item) {
    this._unfocus();
    const live = this._liveZones(item).filter(Boolean);
    const path = new Set();
    for (const el of live) {
      el.classList.add("xf-live");
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) path.add(p);
    }
    const keepAwake = (c) => c === (this._bars && this._bars.bar) || /^(SCRIPT|STYLE|LINK|TEMPLATE|DATALIST)$/.test(c.tagName)
      || c.classList.contains("viewer-toast") || c.classList.contains("pv-add-menu") || c.id === "export-sheet";
    const visit = (parent) => {
      for (const c of Array.from(parent.children)) {
        if (live.includes(c) || keepAwake(c)) continue;
        if (path.has(c)) { visit(c); continue; }
        // A live zone never contains a dimmed one; a dimmed one never contains a live one.
        if (live.some((l) => c.contains(l))) { visit(c); continue; }
        if (c.inert || c.hidden) continue;
        c.inert = true;
        c.classList.add("xf-dim");
        this._dimmed.push(c);
      }
    };
    visit(document.body);
    this._live = live;
    document.body.classList.add("pv-focus-mode");
  },
  _unfocus() {
    for (const el of this._dimmed) { el.inert = false; el.classList.remove("xf-dim"); }
    for (const el of this._live) el.classList.remove("xf-live");
    this._dimmed = []; this._live = [];
    document.body.classList.remove("pv-focus-mode");
  },

  _say(msg, kind) {
    if (typeof VIEWER !== "undefined" && typeof VIEWER.toast === "function") VIEWER.toast(msg, kind || "ok", 2600);
  },

  // ---- helpers shared by the restorers ----------------------------------------------
  _ctx() { return (typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") ? VIEWER._ctx() : null; },
  _tab(id) {
    if (typeof TABS === "undefined") return null;
    const t = (TABS.built || []).find(x => x.id === id);
    if (!t) return null;
    if (TABS.activeId !== id) TABS.activate(id, this._ctx());
    return t.mod;
  },
  _camera(camera) {
    if (!camera || typeof PVMotion === "undefined" || typeof PVMotion.cameraTo !== "function") return;
    try { PVMotion.cameraTo(JSON.parse(JSON.stringify(camera))); } catch (_) {}
  },
  async _paint(paint) {
    if (!paint || typeof VIEWER_CONTROL === "undefined") return;
    try {
      if (paint.tab === "types") await VIEWER_CONTROL.apply("set_viewer_paint", { kind: "cell_type" });
      else if (paint.tab === "genes" && paint.label) await VIEWER_CONTROL.apply("set_viewer_paint", { kind: "gene", gene: paint.label });
      else if (paint.tab) this._tab(paint.tab);
    } catch (_) {}
  },
  // The cells of a selection back on screen: a lasso as a LIVE session in
  // its own kind with its contour, a slab with its bounds, anything else as
  // a published set.
  _putSelection(recipe, idx) {
    const source = recipe.source || "lasso";
    const contour = source === "lasso" && Array.isArray(recipe.vertices) && recipe.vertices.length >= 3;
    if (POLYGON.sessionActive || POLYGON.selectedIndices) POLYGON.closeSession();
    if (contour) { this._liveContour(recipe, idx, source); return; }
    if (source === "slab" && recipe.slab && typeof VIEWER.applySlabState === "function") {
      try { VIEWER.applySlabState(JSON.parse(JSON.stringify(recipe.slab))); } catch (_) {}
      if (typeof TABS !== "undefined" && TABS.built && TABS.built.some(t => t.id === "slab")) TABS.activate("slab", this._ctx());
    }
    POLYGON.publishSelection(new Uint32Array(idx), { source });
  },
  _liveContour(recipe, idx, source) {
    const mode = recipe.shapeMode || (recipe.shape && recipe.shape.kind) || "freehand";
    if (mode !== "volume") POLYGON.setShapeMode(mode);
    // Arm a session the way the button does, then hand it the contour as a
    // completed, editable shape — the state a finished drag leaves.
    POLYGON.setActive(true);
    POLYGON.vertices = recipe.vertices.map(p => p.slice());
    POLYGON.shape = recipe.shape ? JSON.parse(JSON.stringify(recipe.shape)) : null;
    if (!POLYGON.shape && typeof POLYGON._captureShape === "function") POLYGON._captureShape();
    POLYGON.editPhase = "ready-a";
    POLYGON.publishSelection(new Uint32Array(idx), { source });
    POLYGON.setActive(false);
    try { POLYGON._renderSVG(); POLYGON._renderEditHandles(); } catch (_) {}
  },
  // A frozen per-cell column, read back from the server.
  async _column(item, name) {
    const col = ((item.payload || {}).columns || []).find(c => c.name === name) || ((item.payload || {}).columns || [])[0];
    if (!col || !col.asset) return null;
    const res = await fetch(EXPORT_FOLDERS.assetUrl(col.asset, item.dataset));
    if (!res.ok) throw new Error("the item's frozen values could not be read");
    const buf = await res.arrayBuffer();
    const T = { float32: Float32Array, float64: Float64Array, uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array,
                int8: Int8Array, int16: Int16Array, int32: Int32Array }[col.dtype] || Uint8Array;
    return { col, values: new T(buf) };
  },

  // ---- the restorers ---------------------------------------------------------------
  // restore(recipe, item): put the app into the item's state, never recompute.
  // current(item):        the EXPORT_ADD spec for what is on screen now.
  // hint(item):           one line for the header.
  RESTORERS: {
    view: {
      async restore(recipe) {
        if (recipe.hidden !== undefined) EXPORT_ADD._restoreHidden(recipe.hidden);
        if (recipe.transcripts !== undefined) EXPORT_ADD._restoreTranscripts(recipe.transcripts);
        await EXPORT_FRAME._paint(recipe.paint);
        EXPORT_FRAME._camera(recipe.camera);
      },
      hint: () => "Move the camera or change the colouring; Save changes keeps the new picture.",
      async current(item) {
        if (typeof PVCaptures === "undefined" || typeof EXPORT_ADD === "undefined") return null;
        const v = await PVCaptures._snapshot();
        v.title = item.title; v.titled = item.titled; v.id = "frame";
        return EXPORT_ADD.viewSpec(v);
      },
    },

    selection: {
      // The moment the selection was taken: colouring, camera, then the
      // lasso itself as a LIVE session — its kind, its contour with handles —
      // whatever kind or region was used since. The cells are the frozen
      // ones, not a re-evaluation of the contour.
      async restore(recipe, item) {
        if (typeof POLYGON === "undefined") throw new Error("no lasso in this build");
        if (recipe.hidden !== undefined) EXPORT_ADD._restoreHidden(recipe.hidden);
        if (recipe.transcripts !== undefined) EXPORT_ADD._restoreTranscripts(recipe.transcripts);
        await EXPORT_FRAME._paint(recipe.paint);
        EXPORT_FRAME._camera(recipe.camera);
        const got = await EXPORT_FRAME._column(item);
        if (!got) throw new Error("the selection holds no membership column");
        const idx = [];
        for (let i = 0; i < got.values.length; i++) if (got.values[i]) idx.push(i);
        EXPORT_FRAME._putSelection(recipe, idx);
      },
      // The lasso or slab on screen before Open, as a recipe plus its cells.
      before() {
        const P = (typeof POLYGON !== "undefined") ? POLYGON : null;
        if (!P) return null;
        const idx = P.selectedIndices ? Array.from(P.selectedIndices) : null;
        const source = P.selectionSource || "lasso";
        const slab = (typeof VIEWER !== "undefined" && typeof VIEWER.captureSlabState === "function") ? JSON.parse(JSON.stringify(VIEWER.captureSlabState() || null)) : null;
        return { idx, recipe: { source, shapeMode: (source === "lasso" && P.shapeMode) || null,
                                shape: (source === "lasso" && P.shape) ? JSON.parse(JSON.stringify(P.shape)) : null,
                                vertices: (source === "lasso" && Array.isArray(P.vertices)) ? P.vertices.map(p => p.slice()) : null, slab },
                 sessionActive: !!P.sessionActive };
      },
      after(b) {
        const P = (typeof POLYGON !== "undefined") ? POLYGON : null;
        if (!P || !b) return;
        if (b.recipe.slab && typeof VIEWER !== "undefined" && typeof VIEWER.applySlabState === "function") {
          try { VIEWER.applySlabState(JSON.parse(JSON.stringify(b.recipe.slab))); } catch (_) {}
        }
        if (b.idx && b.idx.length) EXPORT_FRAME._putSelection(b.recipe, b.idx);
        else if (P.sessionActive || P.selectedIndices) P.closeSession();
      },
      host: () => document.getElementById("region-panel"),
      hint: (item) => (item.recipe && item.recipe.vertices && item.recipe.vertices.length >= 3)
        ? "Move or reshape the lasso, or draw a new one; Save changes keeps the new cells."
        : (item.recipe && item.recipe.source === "slab")
          ? "Move the slab (sliders or the 3D box), then Analyze active volume; Save changes keeps the new cells."
          : "Draw a new lasso (or move the slab) to replace the cells; Save changes keeps the new set.",
      current(item) {
        if (typeof EXPORT_ADD === "undefined") return null;
        const spec = EXPORT_ADD.selectionSpec();
        return spec;
      },
    },

    pathways: {
      async restore(recipe, item) {
        const mod = EXPORT_FRAME._tab("pathways");
        if (!mod) throw new Error("no Pathways tab in this dataset");
        const panel = document.getElementById("tab-panel-pathways");
        const ta = panel && panel.querySelector(".pathway-textarea");
        if (ta && Array.isArray(recipe.genes)) ta.value = recipe.genes.join(", ");
        if (mod._pwState) mod._pwState.activeId = recipe.pathwayId || null;
        const got = await EXPORT_FRAME._column(item);
        if (got && typeof VIEWER !== "undefined") {
          VIEWER.pathway = { values: got.values, used: recipe.used || [], missing: recipe.missing || [],
                             maxAbs: recipe.maxAbs || 1, ctrlSize: recipe.ctrlSize || 0 };
          if (typeof mod._renderPathway === "function") mod._renderPathway(EXPORT_FRAME._ctx());
          const status = panel && panel.querySelector(".pathway-status");
          if (status) status.textContent = `${(recipe.used || []).length} used, ${(recipe.missing || []).length} missing · kept score`;
        }
      },
      hint: () => "Change the gene list and press Score to replace the score; Save changes keeps what is painted.",
      current() { return (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD.specFor("cells.pathway_scores") : null; },
      before() {
        const panel = document.getElementById("tab-panel-pathways");
        const ta = panel && panel.querySelector(".pathway-textarea");
        const mod = (typeof TABS !== "undefined" && TABS.built) ? (TABS.built.find(t => t.id === "pathways") || {}).mod : null;
        return { genes: ta ? ta.value : null, activeId: mod && mod._pwState ? mod._pwState.activeId : null,
                 pathway: (typeof VIEWER !== "undefined") ? VIEWER.pathway || null : null,
                 status: panel && panel.querySelector(".pathway-status") ? panel.querySelector(".pathway-status").textContent : null };
      },
      after(b) {
        if (!b) return;
        const mod = EXPORT_FRAME._tab("pathways");
        const panel = document.getElementById("tab-panel-pathways");
        const ta = panel && panel.querySelector(".pathway-textarea");
        if (ta && b.genes != null) ta.value = b.genes;
        if (mod && mod._pwState) mod._pwState.activeId = b.activeId;
        if (typeof VIEWER !== "undefined") {
          VIEWER.pathway = b.pathway || null;
          if (mod && typeof mod._renderPathway === "function") mod._renderPathway(EXPORT_FRAME._ctx());
        }
        const status = panel && panel.querySelector(".pathway-status");
        if (status && b.status != null) status.textContent = b.status;
      },
      host: () => document.getElementById("tab-panel-pathways"),
    },

    colocalization: {
      async restore(recipe) {
        EXPORT_FRAME._tab("stats");
        const C = (typeof COLOCALIZATION !== "undefined") ? COLOCALIZATION : null;
        if (C && !C._panelEl && typeof C.openFromTools === "function") C.openFromTools(EXPORT_FRAME._ctx());   // a reload: build it
        const panel = C && C._panelEl;
        if (!panel) throw new Error("the Colocalization panel is not open");
        const p = recipe.params || {};
        const mode = panel.querySelector(".coloc-mode");
        if (mode && p.mode && mode.value !== p.mode) { mode.value = p.mode; mode.dispatchEvent(new Event("change", { bubbles: true })); }
        const k = panel.querySelector(".coloc-k"), r = panel.querySelector(".coloc-r");
        if (k && p.k != null) { k.value = p.k; k.dispatchEvent(new Event("input", { bubbles: true })); }
        if (r && p.radius != null) { r.value = p.radius; r.dispatchEvent(new Event("input", { bubbles: true })); }
        if (panel.scrollIntoView) panel.scrollIntoView({ block: "start" });
      },
      hint: () => "The kept matrix stays as it was; press Compute to replace it, then Save changes.",
      current() { return (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD.specFor("table.colocalization") : null; },
      before() {
        const panel = (typeof COLOCALIZATION !== "undefined") && COLOCALIZATION._panelEl;
        if (!panel) return null;
        const v = (sel) => { const el = panel.querySelector(sel); return el ? el.value : null; };
        return { params: { mode: v(".coloc-mode"), k: v(".coloc-k"), radius: v(".coloc-r") } };
      },
      async after(b) { if (b) await this.restore(b); },
      host: () => (typeof COLOCALIZATION !== "undefined") ? COLOCALIZATION._panelEl : null,
    },

    diffexp: {
      async restore(recipe) {
        EXPORT_FRAME._tab("genes");
        const D = (typeof DIFFEXP !== "undefined") ? DIFFEXP : null;
        if (D && !D._state && typeof D.openFromTools === "function") D.openFromTools(EXPORT_FRAME._ctx());   // a reload: build it
        if (!D || !D._state) throw new Error("the Differential expression panel is not open");
        const s = D._state;
        if (recipe.field != null) s.field = recipe.field;
        if (recipe.groupA != null) s.groupA = recipe.groupA;
        if (recipe.groupB != null) s.groupB = recipe.groupB;
        if ("source" in recipe) s.source = recipe.source || null;
        if (typeof D._render === "function") D._render();
        if (D._panelEl && D._panelEl.scrollIntoView) D._panelEl.scrollIntoView({ block: "start" });
      },
      hint: () => "The kept ranking stays as it was; run the comparison again to replace it, then Save changes.",
      current() { return (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD.specFor("table.differential_expression") : null; },
      before() {
        const D = (typeof DIFFEXP !== "undefined") ? DIFFEXP : null;
        if (!D || !D._state) return null;
        const s = D._state;
        return { field: s.field, groupA: s.groupA, groupB: s.groupB, source: s.source ? JSON.parse(JSON.stringify(s.source)) : null };
      },
      async after(b) { if (b) await this.restore(b); },
      host: () => (typeof DIFFEXP !== "undefined") ? DIFFEXP._panelEl : null,
    },

    // Any plot made with EXPORT_ADD.plot(): its own restore, under its tab.
    plot: {
      async restore(recipe, item, opts) {
        if (typeof EXPORT_ADD === "undefined") throw new Error("the export tools are not loaded");
        // After a reload the plot may not exist yet: its opener (if it has one)
        // makes it draw before the settings go back.
        if (!(await EXPORT_ADD.ensurePlot(recipe.plot, recipe.state, { tab: recipe.tab, noTab: !!(opts && opts.window) })))
          throw new Error("this plot could not be brought back — open its tab or tool once, then Open again");
        // In the parameter window the plot is edited where it is: no tab
        // switch, no flash — the window shows the picture.
        await EXPORT_ADD.restorePlot(recipe.plot, recipe.state, opts && opts.window ? { quiet: true, noTab: true } : undefined);
      },
      hint: () => "Change the plot's settings; Save changes keeps the new picture and numbers.",
      current(item) { return (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD.specFor(item.meta && item.meta.provider) : null; },
      // What the plot showed before Open: its own state when it had one
      // (the "+" would have been enabled), else nothing — then leaving closes
      // what Open had to open (the module's leave(), where it has one).
      before(item) {
        const spec = (typeof EXPORT_ADD !== "undefined") ? EXPORT_ADD._plots.get(item.recipe.plot) : null;
        // Not drawn yet (a reload): there is nothing to put back, but whatever
        // Open has to open must close again on leaving.
        if (!spec) return { plot: item.recipe.plot, state: null };
        let state = null;
        // Only a plot that was actually ON SCREEN comes back on leaving: a
        // closed window can still hold a result (its "+" stays enabled), and
        // reopening it afterwards would leave behind something nobody had open.
        const host = spec._host;
        // A plot in a tab that is not showing is still open (the tab keeps it);
        // one in a window, popup or modal that is shut is not.
        const win = host && host.closest(".modal, .analysis-popup, .pv-panel-floating, [id$='-popup'], [id$='-modal']");
        const shown = !!(host && host.isConnected && (!win || win.getClientRects().length));
        try { if (EXPORT_ADD._key(spec) && typeof spec.state === "function") state = JSON.parse(JSON.stringify(spec.state())); } catch (_) { state = null; }
        return { plot: item.recipe.plot, state, shown };
      },
      async after(b, item, opts) {
        if (!b || typeof EXPORT_ADD === "undefined") return;
        const spec = EXPORT_ADD._plots.get(b.plot);
        if (!spec) return;
        // Its settings come back either way; what was shut is shut again.
        if (b.state) await EXPORT_ADD.restorePlot(b.plot, b.state, { quiet: true, noTab: !!(opts && opts.window) });
        if ((!b.state || b.shown === false) && typeof spec.leave === "function") { try { await spec.leave(); } catch (_) {} }
      },
    },
  },
};

if (typeof window !== "undefined") window.EXPORT_FRAME = EXPORT_FRAME;
