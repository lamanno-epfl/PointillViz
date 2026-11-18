// PointillViz — Design: a figure canvas for the pictures of an export folder.
//
// Three columns inside the Design workspace (reportWorkspace.js): the
// folder's pictures on the left, the page in the middle, and the inspector on
// the right — the settings of what is selected, or of the page. The page and
// everything on it is a design (designModel.js) in millimetres; it is drawn
// by designDraw.js, the same display list on screen and in every file Save
// writes, so the canvas shows exactly what is saved.
//
// One set of actions (`act`) serves the buttons, the keyboard and the menus.
// Every change is one step of the history (undo / redo); a design is kept as
// a draft in this browser until it is saved into the folder as a figure item
// (its PNG, an editable SVG, and the design itself, which "Edit design" in
// the Export sheet opens again).
const REPORT_DESIGNER = {
  PAD: 56,                    // px of desk around the page
  PHYS: 96 / 25.4,            // CSS px per mm at 100 %
  HIST_MAX: 120,
  COALESCE_MS: 700,
  DRAFT_KEY: "pv.design.draft::",
  HANDLE: 9,                  // px
  COLORS: ["#000000", "#ffffff", "#7f7f7f", "#d62728", "#1f77b4", "#2ca02c", "#ff7f0e", "#9467bd", "#e5b700"],

  _root: null, _d: null, _sel: [], _tool: "select", _k: null, _fit: true,
  _drag: null, _crop: null, _edit: null, _hist: null, _clip: null, _hover: null,
  _src: new Map(), _measure: null, _folderId: null, _dirty: false, _saving: false,
  _raf: 0, _keysOn: false, _ro: null, _tab: "auto", _openParts: new Set(), _confirmNew: false,
  _draftTimer: 0, _status: "", _saved: null,

  isOpen() { return !!this._root; },
  M() { return DESIGN_MODEL; },
  D() { return DESIGN_DRAW; },

  // ==========================================================================
  // lifecycle
  // ==========================================================================
  mount(root, opts) {
    const o = opts || {};
    this._root = root;
    this._measure = this._measure || DESIGN_DRAW.measurer();
    const F = EXPORT_FOLDERS;
    this._folderId = (o.folderId && F.folder(o.folderId)) ? o.folderId : F.activeId();
    let fresh = false;
    if (!(o.itemId && this._loadItem(o.itemId)) && (!this._d || this._d.dataset !== F.dataset())) {
      const draft = this._readDraft();
      this._d = draft || this._fresh();
      if (!draft) this._dirty = false;
      this._sel = []; this._crop = null;
      fresh = true;
    }
    if (fresh || !this._hist) this._seedHistory();
    this._libSig = null;
    this._build();
    this._wireKeys(true);
    this._ro = new ResizeObserver(() => { if (this._fit) this._fitZoom(); this.paint(); });
    this._ro.observe(this._desk());
    this._fit = true;
    this._fitZoom();
    this.render();
  },
  unmount() {
    this._endEdit(true);
    this._crop = null;
    this._drag = null;
    this._wireKeys(false);
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    cancelAnimationFrame(this._raf); this._raf = 0;
    this._writeDraft(true);
    this._root = null;
  },
  resetForDatasetSwitch() {
    if (this._root && typeof REPORT_WORKSPACE !== "undefined") REPORT_WORKSPACE.close({ toSheet: false });
    this._d = null; this._sel = []; this._hist = null; this._clip = null; this._crop = null; this._edit = null;
    this._src.clear(); this._dirty = false; this._saved = null; this._status = "";
  },
  // Escape unwinds one layer: typing, cropping, a tool, the selection. When
  // nothing is left it says no, and the workspace closes.
  onEscape() {
    if (!this._root) return false;
    if (this._edit) { this._endEdit(true); return true; }
    if (this._crop) { this._crop = null; this.render(); return true; }
    if (this._drag) { this._cancelDrag(); return true; }
    if (this._tool !== "select") { this._tool = "select"; this.render(); return true; }
    if (this._sel.length) { this._sel = []; this.render(); return true; }
    return false;
  },

  _fresh() {
    const F = EXPORT_FOLDERS;
    const n = this._designItems().length + 1;
    return DESIGN_MODEL.create({ name: `Figure ${n}`, dataset: F.dataset(), folderId: this._folderId });
  },
  _loadItem(itemId) {
    const hit = EXPORT_FOLDERS.findItem(itemId);
    if (!hit || !hit.item.recipe || hit.item.recipe.module !== "design") return false;
    const d = DESIGN_MODEL.normalize(hit.item.recipe.design);
    d.itemId = hit.item.id;
    d.folderId = hit.folder.id;
    d.dataset = EXPORT_FOLDERS.dataset();
    d.name = hit.item.title || d.name;
    this._d = d;
    this._folderId = hit.folder.id;
    this._sel = []; this._crop = null; this._dirty = false;
    this._seedHistory();
    return true;
  },
  // Figure items made here, in every folder of this dataset.
  _designItems() {
    const out = [];
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return out;
    for (const fo of EXPORT_FOLDERS.folders()) {
      for (const it of fo.items) if (it.kind === "figure" && it.recipe && it.recipe.module === "design") out.push({ it, fo });
    }
    return out;
  },

  // ---- drafts -----------------------------------------------------------------
  _readDraft() {
    try {
      const raw = localStorage.getItem(this.DRAFT_KEY + EXPORT_FOLDERS.dataset());
      if (!raw) return null;
      const j = JSON.parse(raw);
      const d = DESIGN_MODEL.normalize(j.design);
      d.dataset = EXPORT_FOLDERS.dataset();
      if (d.itemId && !EXPORT_FOLDERS.findItem(d.itemId)) d.itemId = null;
      this._dirty = !!j.dirty;
      return d;
    } catch (_) { return null; }
  },
  _writeDraft(now) {
    clearTimeout(this._draftTimer);
    const go = () => {
      if (!this._d) return;
      try { localStorage.setItem(this.DRAFT_KEY + this._d.dataset, JSON.stringify({ design: this._d, dirty: this._dirty })); } catch (_) {}
    };
    if (now) go(); else this._draftTimer = setTimeout(go, 600);
  },

  // ---- history ------------------------------------------------------------------
  _seedHistory() { this._hist = { stack: [JSON.stringify(this._d)], at: 0, tag: null, t: 0 }; },
  _commit(tag) {
    const h = this._hist;
    const snap = JSON.stringify(this._d);
    if (snap === h.stack[h.at]) return;
    const now = Date.now();
    if (tag && tag === h.tag && now - h.t < this.COALESCE_MS && h.at === h.stack.length - 1 && h.at > 0) {
      h.stack[h.at] = snap;
    } else {
      h.stack = h.stack.slice(0, h.at + 1);
      h.stack.push(snap);
      if (h.stack.length > this.HIST_MAX) h.stack.shift();
      h.at = h.stack.length - 1;
    }
    h.tag = tag || null; h.t = now;
    this._dirty = true;
    this._writeDraft();
  },
  _travel(step) {
    const h = this._hist;
    const at = h.at + step;
    if (at < 0 || at >= h.stack.length) return false;
    h.at = at; h.tag = null;
    const keep = { itemId: this._d.itemId, folderId: this._d.folderId };
    this._d = JSON.parse(h.stack[at]);
    Object.assign(this._d, keep);
    this._sel = this._sel.filter((id) => DESIGN_MODEL.find(this._d, id));
    this._crop = null;
    this._dirty = true;
    this._writeDraft();
    this.render();
    return true;
  },

  // ==========================================================================
  // pictures of the folder
  // ==========================================================================
  _pictureItems(folderId) {
    const F = EXPORT_FOLDERS;
    return F.items(folderId).filter((it) => it.assets && it.assets.image && it.assets.image.id
      && it.kind !== "document" && !(this._d && it.id === this._d.itemId));
  },
  _srcOfItem(it) {
    const p = it.payload || {};
    const img = p.image || {};
    const pxW = img.width || p.pxW || 1, pxH = img.height || p.pxH || 1;
    return {
      item: it.id, kind: it.kind, dataset: it.dataset || EXPORT_FOLDERS.dataset(), asset: it.assets.image,
      pxW, pxH, cssW: p.cssW || pxW, cssH: p.cssH || pxH, title: it.title || "",
      bg: p.bg || null, legend: it.kind === "view" ? (p.legend || null) : null, scale: it.kind === "view" ? (p.scale || null) : null,
    };
  },
  _srcKey(src) { return `${src.dataset}/${src.asset && src.asset.id}`; },
  // What the display list draws for a picture: its pixels once loaded, the
  // background-free copy when that is asked for.
  _source(pic) {
    const key = this._srcKey(pic.src);
    let e = this._src.get(key);
    if (!e) { e = { state: "loading" }; this._src.set(key, e); this._loadSource(pic.src, e); }
    if (e.state !== "ok") return null;
    if (pic.knockout) {
      const ground = pic.src.bg || this._cornerColor(e);
      if (!e.knock || e.knockFor !== ground) { e.knock = DESIGN_DRAW.knockout(e.img, ground); e.knockFor = ground; }
      return { img: e.knock, w: e.knock.width, h: e.knock.height, key: key + "#k" };
    }
    return { img: e.img, w: e.w, h: e.h, key };
  },
  async _loadSource(src, e) {
    const url = EXPORT_FOLDERS.assetUrl(src.asset, src.dataset);
    try {
      const img = new Image();
      img.decoding = "async";
      img.src = url;
      await img.decode();
      Object.assign(e, { state: "ok", img, w: img.naturalWidth, h: img.naturalHeight });
    } catch (_) {
      e.state = "missing";
    }
    this.paint();
  },
  _cornerColor(e) {
    try {
      const c = document.createElement("canvas"); c.width = c.height = 1;
      const x = c.getContext("2d"); x.drawImage(e.img, 0, 0, 1, 1, 0, 0, 1, 1);
      const p = x.getImageData(0, 0, 1, 1).data;
      return DESIGN_MODEL.hex([p[0], p[1], p[2]]);
    } catch (_) { return "#000000"; }
  },
  async _ensureSources() {
    const waits = [];
    for (const el of this._d.elements) {
      if (el.type !== "picture") continue;
      this._source(el);
      const e = this._src.get(this._srcKey(el.src));
      if (e && e.state === "loading") {
        waits.push(new Promise((res) => {
          const t0 = Date.now();
          const tick = () => (e.state !== "loading" || Date.now() - t0 > 20000 ? res() : setTimeout(tick, 60));
          tick();
        }));
      }
    }
    await Promise.all(waits);
  },
  _env(forFile) {
    return {
      measure: this._measure,
      source: (pic) => this._source(pic),
      missing: (pic) => { const e = this._src.get(this._srcKey(pic.src)); return !!e && e.state === "missing"; },
      forFile: !!forFile,
    };
  },

  // ==========================================================================
  // actions — the buttons, the keys and the menus call these
  // ==========================================================================
  act: {
    _: () => REPORT_DESIGNER,
    addItem(itemId, at) {
      const R = this._(), M = R.M(), d = R._d;
      const hit = EXPORT_FOLDERS.findItem(itemId);
      if (!hit) return null;
      const src = R._srcOfItem(hit.item);
      const slot = at || M.nextSlot(d, R._measure);
      const pic = M.picture(d, src, { x: slot.x, y: slot.y, w: slot.w });
      if (at && at.center) { pic.x = at.x - pic.w / 2; pic.y = at.y - pic.h / 2; }
      // One key per colouring: a second picture with the same key shows none.
      if (pic.key.on) {
        const same = JSON.stringify(pic.src.legend);
        if (M.pictures(d).some((p) => p !== pic && p.key.on && JSON.stringify(p.src.legend) === same)) pic.key.on = false;
      }
      R._sel = [pic.id];
      R._commit("add");
      R.render();
      return pic;
    },
    addAll() {
      const R = this._(), M = R.M(), d = R._d;
      const placed = new Set(M.pictures(d).map((p) => p.src.item));
      const items = R._pictureItems(R._folderId).filter((it) => !placed.has(it.id) && !(it.recipe && it.recipe.module === "design"));
      for (const it of items) {
        const src = R._srcOfItem(it);
        const pic = M.picture(d, src, { x: d.page.margin, y: d.page.margin, w: 40 });
        const same = JSON.stringify(pic.src.legend);
        if (pic.key.on && M.pictures(d).some((p) => p !== pic && p.key.on && JSON.stringify(p.src.legend) === same)) pic.key.on = false;
      }
      const all = M.pictures(d).filter((p) => !p.insetOf).map((p) => p.id);
      M.grid(d, all, R._autoCols(all.length), R._measure);
      R._sel = [];
      R._commit("grid");
      R.render();
      return items.length;
    },
    remove() {
      const R = this._();
      if (!R._sel.length) return false;
      if (!R.M().remove(R._d, R._sel)) return false;
      R._sel = []; R._crop = null;
      R._commit("remove"); R.render();
      return true;
    },
    duplicate() {
      const R = this._();
      const ids = R._sel.filter((id) => !R.M().partOf(id));
      if (!ids.length) return false;
      R._sel = R.M().clone(R._d, ids, 4, 4);
      R._commit("duplicate"); R.render();
      return true;
    },
    copy() {
      const R = this._();
      const ids = Array.from(new Set(R._sel.map((id) => id.split("/")[0])));
      if (!ids.length) return false;
      R._clip = JSON.stringify(ids.map((id) => R.M().find(R._d, id)).filter(Boolean));
      return true;
    },
    cut() { return this.copy() && this.remove(); },
    paste() {
      const R = this._(), M = R.M(), d = R._d;
      if (!R._clip) return false;
      const els = JSON.parse(R._clip);
      const map = new Map();
      R._sel = [];
      for (const e of els) {
        const id = M.newId(d);
        map.set(e.id, id);
        e.id = id;
        if (e.type === "shape") { e.x1 += 4; e.x2 += 4; e.y1 += 4; e.y2 += 4; } else { e.x += 4; e.y += 4; }
        if (e.type === "picture" && e.letter) e.letter.text = null;
        d.elements.push(e);
        R._sel.push(id);
      }
      for (const e of els) if (e.insetOf) e.insetOf = map.get(e.insetOf) || (M.find(d, e.insetOf) ? e.insetOf : null);
      R._clip = JSON.stringify(els);
      R._commit("paste"); R.render();
      return true;
    },
    selectAll() { const R = this._(); R._sel = R._d.elements.map((e) => e.id); R.render(); return true; },
    nudge(dx, dy) {
      const R = this._();
      if (R._crop) {
        const p = R.M().find(R._d, R._crop);
        if (p) { R.M().cropPan(p, dx, dy); R._commit("nudge"); R.paint(); R._refreshInspector(); return true; }
      }
      if (!R._sel.length) return false;
      R.M().move(R._d, R._sel, dx, dy);
      R._commit("nudge"); R.paint(); R._refreshInspector();
      return true;
    },
    raise(how) {
      const R = this._();
      if (!R._sel.length || !R.M().raise(R._d, R._sel, how)) return false;
      R._commit("layer"); R.paint();
      return true;
    },
    align(how) { const R = this._(); if (!R.M().align(R._d, R._sel, how, R._measure)) return false; R._commit("align"); R.render(); return true; },
    distribute(axis) { const R = this._(); if (!R.M().distribute(R._d, R._sel, axis, R._measure)) return false; R._commit("align"); R.render(); return true; },
    match(dim) {
      const R = this._(), M = R.M();
      if (!(dim === "scale" ? M.matchScale(R._d, R._sel) : M.matchSize(R._d, R._sel, dim))) return false;
      R._commit("size"); R.render();
      return true;
    },
    grid(cols) {
      const R = this._(), M = R.M();
      let ids = R._sel.filter((id) => !M.partOf(id));
      if (ids.filter((id) => (M.find(R._d, id) || {}).type === "picture").length < 2) ids = M.pictures(R._d).filter((p) => !p.insetOf).map((p) => p.id);
      if (!M.grid(R._d, ids, cols || R._autoCols(ids.length), R._measure)) return false;
      R._commit("grid"); R.render();
      return true;
    },
    inset() {
      const R = this._(), M = R.M(), d = R._d;
      const p = R._primary();
      if (!p || p.type !== "picture") return false;
      const parent = p.insetOf ? M.find(d, p.insetOf) || p : p;
      const pic = M.picture(d, parent.src, { x: parent.x, y: parent.y, w: parent.w * 0.45 });
      const c = parent.crop;
      pic.crop = { x: c.x + c.w * 0.36, y: c.y + c.h * 0.36, w: c.w * 0.28, h: c.h * 0.28 };
      pic.insetOf = parent.id;
      pic.letter.on = false; pic.key.on = false; pic.title.on = false;
      pic.knockout = parent.knockout;
      pic.h = M.heightFor(pic, pic.w);
      const slot = M.insetSlot(d, parent, pic.w, pic.h, R._measure);
      pic.x = slot.x; pic.y = slot.y;
      if (slot.inside) { pic.w = slot.w; pic.h = M.heightFor(pic, pic.w); pic.frame.connect = false; pic.border = 0.25; }
      R._sel = [pic.id + "/region"];
      R._commit("inset"); R.render();
      return true;
    },
    trim() {
      const R = this._(), M = R.M();
      const p = R._primary();
      if (!p || p.type !== "picture") return false;
      const e = R._src.get(R._srcKey(p.src));
      if (!e || e.state !== "ok") return false;
      const box = DESIGN_DRAW.trim(e.img, p.src.bg || R._cornerColor(e));
      if (!box) return false;
      M.setCrop(p, box);
      R._commit("crop"); R.render();
      return true;
    },
    aspect(ratio) {
      const R = this._(), M = R.M();
      const p = R._primary();
      if (!p || p.type !== "picture") return false;
      M.cropToAspect(p, ratio);
      R._commit("crop"); R.render();
      return true;
    },
    tool(name) { const R = this._(); R._tool = name; R._crop = null; R._endEdit(true); R.render(); return true; },
    crop() {
      const R = this._();
      const p = R._primary();
      if (!p || p.type !== "picture") return false;
      R._crop = R._crop === p.id ? null : p.id;
      R.render();
      return true;
    },
    undo() { return this._()._travel(-1); },
    redo() { return this._()._travel(1); },
    zoom(f) {
      const R = this._();
      if (f === "fit") { R._fit = true; R._fitZoom(); }
      else if (f === "100") { R._fit = false; R._k = R.PHYS; }
      else { R._fit = false; R._k = Math.max(0.4, Math.min(40, R._k * f)); }
      R.paint(); R._refreshZoom();
      return true;
    },
    save(asNew) { return this._()._save(!!asNew); },
  },

  _autoCols(n) {
    const w = this._d.page.w;
    const max = w >= 250 ? 4 : w >= 150 ? 3 : w >= 110 ? 2 : 1;
    return Math.max(1, Math.min(max, n <= 2 ? n : n === 4 ? 2 : max));
  },
  _primary() { return this._sel.length ? DESIGN_MODEL.find(this._d, this._sel[0]) : null; },

  // ==========================================================================
  // building the workspace's inside
  // ==========================================================================
  _q(sel) { return this._root ? this._root.querySelector(sel) : null; },
  _desk() { return this._q(".dg-desk"); },
  _build() {
    const r = this._root;
    const tools = [
      ["select", "arrow_selector_tool", "Select and move", "V"],
      ["text", "title", "Text", "T"],
      ["arrow", "north_east", "Arrow", "A"],
      ["line", "horizontal_rule", "Line", "L"],
      ["rect", "rectangle", "Box", "R"],
      ["ellipse", "circle", "Ellipse", "O"],
    ];
    const tb = r.querySelector(".dg-tools");
    tb.innerHTML = tools.map(([id, icon, label, key]) =>
      `<button type="button" class="dg-tool" data-tool="${id}" title="${label} (${key})" aria-label="${label}" aria-pressed="false">`
      + `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span></button>`).join("")
      + `<span class="dg-tsep"></span>`
      + `<button type="button" class="dg-tool dg-inset" title="Zoom inset of the selected picture (I)" aria-label="Zoom inset">`
      + `<span class="material-symbols-outlined" aria-hidden="true">zoom_in</span></button>`
      + `<span class="dg-tsep"></span>`
      + `<button type="button" class="dg-tool dg-undo" title="Undo (${this._mod()}+Z)" aria-label="Undo"><span class="material-symbols-outlined" aria-hidden="true">undo</span></button>`
      + `<button type="button" class="dg-tool dg-redo" title="Redo (${this._mod()}+Shift+Z)" aria-label="Redo"><span class="material-symbols-outlined" aria-hidden="true">redo</span></button>`
      + this._help("Tools", "Select moves and sizes; the other tools draw on the page: drag to place, click for a default size.");
    tb.querySelectorAll("[data-tool]").forEach((b) => { b.onclick = () => this.act.tool(b.dataset.tool); });
    tb.querySelector(".dg-inset").onclick = () => this.act.inset();
    tb.querySelector(".dg-undo").onclick = () => this.act.undo();
    tb.querySelector(".dg-redo").onclick = () => this.act.redo();

    const z = r.querySelector(".dg-zoom");
    z.innerHTML = `<button type="button" class="dg-tool" data-z="out" title="Zoom out (−)" aria-label="Zoom out"><span class="material-symbols-outlined" aria-hidden="true">remove</span></button>`
      + `<button type="button" class="dg-zlabel" data-z="100" title="Actual size" aria-label="Actual size"></button>`
      + `<button type="button" class="dg-tool" data-z="in" title="Zoom in (+)" aria-label="Zoom in"><span class="material-symbols-outlined" aria-hidden="true">add</span></button>`
      + `<button type="button" class="dg-tool" data-z="fit" title="Fit the page (0)" aria-label="Fit the page"><span class="material-symbols-outlined" aria-hidden="true">fit_screen</span></button>`;
    z.querySelectorAll("[data-z]").forEach((b) => {
      b.onclick = () => this.act.zoom(b.dataset.z === "in" ? 1.25 : b.dataset.z === "out" ? 0.8 : b.dataset.z);
    });

    const name = r.querySelector(".dg-name");
    name.onchange = () => { const v = name.value.trim() || "Figure"; if (v !== this._d.name) { this._d.name = v; this._commit("name"); } name.value = this._d.name; };
    name.onkeydown = (e) => { if (e.key === "Enter") name.blur(); if (e.key === "Escape") { name.value = this._d.name; name.blur(); } };
    const designs = r.querySelector(".dg-designs");
    designs.onclick = () => this._designsMenu(designs);
    r.querySelector(".dg-save").onclick = () => this.act.save(false);
    r.querySelector(".dg-save-more").onclick = (e) => this._saveMenu(e.currentTarget);

    const desk = this._desk();
    desk.innerHTML = `<div class="dg-stage"><canvas class="dg-canvas" aria-label="Figure page" role="img"></canvas><div class="dg-overlay"></div></div>`;
    const stage = desk.querySelector(".dg-stage");
    stage.addEventListener("pointerdown", (e) => this._onDown(e));
    stage.addEventListener("dblclick", (e) => this._onDbl(e));
    stage.addEventListener("pointermove", (e) => { if (!this._drag) this._onHover(e); });
    stage.addEventListener("contextmenu", (e) => this._onContext(e));
    desk.addEventListener("wheel", (e) => this._onWheel(e), { passive: false });
    desk.addEventListener("dragover", (e) => { if (Array.from(e.dataTransfer.types || []).includes("application/x-pv-design-item")) { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; } });
    desk.addEventListener("drop", (e) => this._onDrop(e));
  },
  _mod() { try { return /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "Cmd" : "Ctrl"; } catch (_) { return "Ctrl"; } },
  _help(title, text) {
    return (typeof PARAM_HELP !== "undefined" && PARAM_HELP.html) ? PARAM_HELP.html(title, text) : "";
  },

  // ==========================================================================
  // rendering
  // ==========================================================================
  render() {
    if (!this._root) return;
    this._renderHead();
    this._renderLibrary();
    this._renderInspector();
    this._renderFoot();
    this.paint();
  },
  _renderHead() {
    const r = this._root;
    const name = r.querySelector(".dg-name");
    if (document.activeElement !== name) name.value = this._d.name;
    r.querySelectorAll("[data-tool]").forEach((b) => {
      const on = b.dataset.tool === this._tool;
      b.classList.toggle("is-on", on); b.setAttribute("aria-pressed", String(on));
    });
    const p = this._primary();
    r.querySelector(".dg-inset").disabled = !(p && p.type === "picture");
    r.querySelector(".dg-undo").disabled = !(this._hist && this._hist.at > 0);
    r.querySelector(".dg-redo").disabled = !(this._hist && this._hist.at < this._hist.stack.length - 1);
    const save = r.querySelector(".dg-save");
    save.disabled = this._saving || !this._d.elements.length;
    save.querySelector(".dg-save-label").textContent = this._saving ? "Saving…" : "Save";
    this._refreshZoom();
  },
  _refreshZoom() {
    const l = this._q(".dg-zlabel");
    if (l && this._k) l.textContent = `${Math.round((this._k / this.PHYS) * 100)}%`;
  },
  _renderFoot() {
    const st = this._q(".dg-status");
    if (st) { st.textContent = this._status || ""; st.title = this._status || ""; }
    const info = this._q(".dg-info");
    if (info && this._d) {
      const P = this._d.page;
      const n = DESIGN_MODEL.pictures(this._d).length;
      info.textContent = `${this._fmt(P.w)} × ${this._fmt(P.h)} mm · ${n} picture${n === 1 ? "" : "s"} · ${P.dpi} dpi${this._dirty ? " · unsaved" : ""}`;
    }
  },
  _fmt(v) { return String(Math.round(v * 10) / 10); },

  _fitZoom() {
    const desk = this._desk();
    if (!desk || !this._d) return;
    DESIGN_MODEL.fitHeight(this._d, this._measure);
    const W = desk.clientWidth - 2 * this.PAD, H = desk.clientHeight - 2 * this.PAD;
    if (!(W > 40 && H > 40)) return;
    this._k = Math.max(0.4, Math.min(W / this._d.page.w, H / this._d.page.h, 12));
  },

  paint() {
    if (!this._root || this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._paintNow(); });
  },
  _paintNow() {
    if (!this._root || !this._d) return;
    const M = DESIGN_MODEL, d = this._d;
    const before = d.page.h;
    M.fitHeight(d, this._measure);
    if (this._fit && Math.abs(before - d.page.h) > 0.05) this._fitZoom();
    if (!this._k) this._fitZoom();
    const k = this._k || 3;
    const desk = this._desk(), stage = desk.querySelector(".dg-stage");
    const cv = stage.querySelector(".dg-canvas"), ov = stage.querySelector(".dg-overlay");
    const pw = d.page.w * k, ph = d.page.h * k;
    const sw = Math.max(desk.clientWidth, pw + 2 * this.PAD), sh = Math.max(desk.clientHeight, ph + 2 * this.PAD);
    stage.style.width = sw + "px"; stage.style.height = sh + "px";
    const left = Math.round((sw - pw) / 2), top = Math.round((sh - ph) / 2);
    for (const el of [cv, ov]) { el.style.left = left + "px"; el.style.top = top + "px"; el.style.width = pw + "px"; el.style.height = ph + "px"; }
    cv.classList.toggle("is-none", d.page.bg === "none");
    const dpr = Math.min(3, window.devicePixelRatio || 1);
    const W = Math.max(1, Math.round(pw * dpr)), H = Math.max(1, Math.round(ph * dpr));
    if (cv.width !== W) cv.width = W;
    if (cv.height !== H) cv.height = H;
    const ctx = cv.getContext("2d");
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if (d.page.bg !== "none") { ctx.fillStyle = d.page.bg; ctx.fillRect(0, 0, W, H); }
    DESIGN_DRAW.toCanvas(ctx, DESIGN_DRAW.ops(d, this._env(false)), k * dpr, 0, 0);
    if (this._crop) this._paintCropGhost(ctx, k * dpr);
    if (d.page.grid && d.page.gridStep > 0 && this._drag) this._paintGrid(ctx, k * dpr);
    this._overlay(ov, k);
    this._renderFoot();
  },
  // In crop mode the whole source shows faintly around the frame.
  _paintCropGhost(ctx, k) {
    const p = DESIGN_MODEL.find(this._d, this._crop);
    const src = p && this._source(p);
    if (!src) return;
    const s = p.w / (p.crop.w * p.src.pxW);
    const x0 = p.x - p.crop.x * p.src.pxW * s, y0 = p.y - p.crop.y * p.src.pxH * s;
    const W = p.src.pxW * s, H = p.src.pxH * s;
    const toSrc = src.w / (p.src.pxW * s);              // source px per mm
    // Four strips around the frame, each its own part of the source.
    const strips = [
      [x0, y0, W, p.y - y0], [x0, p.y + p.h, W, y0 + H - (p.y + p.h)],
      [x0, p.y, p.x - x0, p.h], [p.x + p.w, p.y, x0 + W - (p.x + p.w), p.h],
    ];
    ctx.save();
    ctx.globalAlpha = 0.38;
    for (const [x, y, w, h] of strips) {
      if (!(w > 0.01 && h > 0.01)) continue;
      ctx.drawImage(src.img, (x - x0) * toSrc, (y - y0) * toSrc, w * toSrc, h * toSrc, x * k, y * k, w * k, h * k);
    }
    ctx.restore();
  },
  _paintGrid(ctx, k) {
    const P = this._d.page, g = P.gridStep;
    ctx.save();
    ctx.fillStyle = "rgba(111,224,189,0.45)";
    for (let x = 0; x <= P.w; x += g) for (let y = 0; y <= P.h; y += g) ctx.fillRect(x * k - 0.75, y * k - 0.75, 1.5, 1.5);
    ctx.restore();
  },

  // The selection, handles, guides and the marquee, as DOM over the canvas.
  _overlay(ov, k) {
    const M = DESIGN_MODEL, d = this._d;
    ov.innerHTML = "";
    const box = (b, cls) => {
      const el = document.createElement("div");
      el.className = cls;
      el.style.left = b.x * k + "px"; el.style.top = b.y * k + "px";
      el.style.width = Math.max(1, b.w * k) + "px"; el.style.height = Math.max(1, b.h * k) + "px";
      ov.appendChild(el);
      return el;
    };
    const order = M.letterOrder(d);
    if (this._hover && !this._sel.includes(this._hover) && !this._drag) {
      const hb = M.box(d, this._hover, this._measure, order);
      if (hb) box(hb, "dg-hover");
    }
    if (this._crop) {
      const p = M.find(d, this._crop);
      if (p) {
        const s = p.w / (p.crop.w * p.src.pxW);
        box({ x: p.x - p.crop.x * p.src.pxW * s, y: p.y - p.crop.y * p.src.pxH * s, w: p.src.pxW * s, h: p.src.pxH * s }, "dg-crop-src");
        const fr = box(p, "dg-sel dg-crop-frame");
        this._handles(fr, ["nw", "n", "ne", "e", "se", "s", "sw", "w"], (h, e) => this._beginCropEdge(e, p, h));
      }
    } else {
      this._sel.forEach((id, i) => {
        const el = M.find(d, id);
        if (!el) return;
        if (el.type === "shape" && (el.shape === "arrow" || el.shape === "line") && !M.partOf(id)) {
          const b = M.shapeBox(el);
          const s = box({ x: b.x - 0.8, y: b.y - 0.8, w: b.w + 1.6, h: b.h + 1.6 }, "dg-sel dg-sel-line");
          if (i === 0 && this._sel.length === 1) this._endHandles(ov, el, k);
          return s;
        }
        const b = M.box(d, id, this._measure, order);
        if (!b) return;
        const s = box(b, "dg-sel" + (i === 0 ? " is-primary" : ""));
        if (i !== 0 || this._sel.length !== 1) return;
        const part = M.partOf(id);
        let hs = [];
        if (!part && el.type === "picture") hs = ["nw", "ne", "se", "sw"];
        else if (!part && el.type === "text") hs = ["w", "e"];
        else if (!part && el.type === "shape") hs = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
        else if (part === "region") hs = ["nw", "ne", "se", "sw"];
        else if (part === "key" && el.src.legend && el.src.legend.kind === "bar") hs = [el.key.orient === "v" ? "s" : "e"];
        if (hs.length) this._handles(s, hs, (h, e) => this._beginResize(e, id, h));
      });
    }
    if (this._drag && this._drag.guides) {
      for (const g of this._drag.guides) {
        const el = document.createElement("div");
        el.className = "dg-guide";
        if (g.x != null) { el.style.left = g.x * k + "px"; el.style.top = 0; el.style.height = "100%"; el.style.width = "1px"; }
        else { el.style.top = g.y * k + "px"; el.style.left = 0; el.style.width = "100%"; el.style.height = "1px"; }
        ov.appendChild(el);
      }
    }
    if (this._drag && this._drag.kind === "marquee" && this._drag.rect) box(this._drag.rect, "dg-marquee");
    if (!d.elements.length) {
      const e = document.createElement("div");
      e.className = "dg-empty";
      e.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">add_photo_alternate</span><span>Drop pictures here</span>`;
      ov.appendChild(e);
    }
    if (this._edit) this._placeEditor();
  },
  _handles(host, list, onDown) {
    for (const h of list) {
      const el = document.createElement("span");
      el.className = "dg-h dg-h-" + h;
      el.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); onDown(h, e); });
      host.appendChild(el);
    }
  },
  _endHandles(ov, el, k) {
    for (const end of ["1", "2"]) {
      const h = document.createElement("span");
      h.className = "dg-h dg-h-end";
      h.style.left = el["x" + end] * k + "px"; h.style.top = el["y" + end] * k + "px";
      h.addEventListener("pointerdown", (e) => { e.stopPropagation(); e.preventDefault(); this._beginEnd(e, el, end); });
      ov.appendChild(h);
    }
  },

  // ==========================================================================
  // the pointer
  // ==========================================================================
  _mm(e) {
    const cv = this._q(".dg-canvas");
    const r = cv.getBoundingClientRect();
    return { x: (e.clientX - r.left) / this._k, y: (e.clientY - r.top) / this._k };
  },
  _tol() { return 5 / (this._k || 3); },
  _onHover(e) {
    const p = this._mm(e);
    const id = DESIGN_MODEL.hit(this._d, p.x, p.y, this._measure, this._tol());
    if (id !== this._hover) { this._hover = id; this.paint(); }
    const stage = this._q(".dg-stage");
    stage.style.cursor = this._tool !== "select" ? "crosshair" : this._crop && id && id.split("/")[0] === this._crop ? "grab" : id ? "move" : "default";
  },
  _onDown(e) {
    if (e.button !== 0) return;
    if (this._edit) { this._endEdit(true); }
    const p = this._mm(e);
    const stage = this._q(".dg-stage");
    try { stage.setPointerCapture(e.pointerId); } catch (_) {}
    this._root.focus({ preventScroll: true });
    if (this._tool !== "select") { this._beginCreate(e, p); return; }
    const M = DESIGN_MODEL, d = this._d;
    if (this._crop) {
      const pic = M.find(d, this._crop);
      if (pic && p.x >= pic.x && p.x <= pic.x + pic.w && p.y >= pic.y && p.y <= pic.y + pic.h) { this._beginCropPan(e, pic, p); return; }
      this._crop = null;
    }
    const id = M.hit(d, p.x, p.y, this._measure, this._tol());
    if (!id) {
      if (!e.shiftKey) this._sel = [];
      this._drag = { kind: "marquee", start: p, base: this._sel.slice(), rect: null, moved: false };
      this._wireDrag();
      this.render();
      return;
    }
    if (e.shiftKey) {
      this._sel = this._sel.includes(id) ? this._sel.filter((x) => x !== id) : [id].concat(this._sel);
      this.render();
      return;
    }
    if (!this._sel.includes(id)) this._sel = [id];
    else this._sel = [id].concat(this._sel.filter((x) => x !== id));
    this._beginMove(e, p);
    this.render();
  },
  _wireDrag() {
    const stage = this._q(".dg-stage");
    const move = (e) => this._onMove(e);
    const up = (e) => { stage.removeEventListener("pointermove", move); stage.removeEventListener("pointerup", up); stage.removeEventListener("pointercancel", up); this._onUp(e); };
    stage.addEventListener("pointermove", move);
    stage.addEventListener("pointerup", up);
    stage.addEventListener("pointercancel", up);
  },
  _beginMove(e, p) {
    this._drag = { kind: "move", start: p, snap: JSON.stringify(this._d), ids: this._sel.slice(), moved: false, guides: null };
    this._wireDrag();
  },
  _onMove(e) {
    const g = this._drag;
    if (!g) return;
    const M = DESIGN_MODEL;
    const p = this._mm(e);
    const dx = p.x - g.start.x, dy = p.y - g.start.y;
    if (!g.moved && Math.hypot(dx, dy) * this._k < 3) return;
    g.moved = true;
    if (g.kind === "marquee") {
      const r = { x: Math.min(p.x, g.start.x), y: Math.min(p.y, g.start.y), w: Math.abs(dx), h: Math.abs(dy) };
      g.rect = r;
      const order = M.letterOrder(this._d);
      const inside = this._d.elements.filter((el) => {
        const b = M.box(this._d, el.id, this._measure, order);
        return b && b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h;
      }).map((el) => el.id);
      this._sel = Array.from(new Set(g.base.concat(inside)));
      this.paint();
      return;
    }
    const keep = { itemId: this._d.itemId, folderId: this._d.folderId };
    this._d = JSON.parse(g.snap);
    Object.assign(this._d, keep);
    const d = this._d;
    if (g.kind === "move") {
      let sx = 0, sy = 0;
      g.guides = null;
      if (d.page.snap && !e.altKey) {
        const order = M.letterOrder(d);
        const boxes = g.ids.map((id) => M.box(d, id, this._measure, order)).filter(Boolean);
        if (boxes.length) {
          const x0 = Math.min(...boxes.map((b) => b.x)) + dx, y0 = Math.min(...boxes.map((b) => b.y)) + dy;
          const x1 = Math.max(...boxes.map((b) => b.x + b.w)) + dx, y1 = Math.max(...boxes.map((b) => b.y + b.h)) + dy;
          const skip = new Set(g.ids.map((id) => id.split("/")[0]));
          const s = M.snap(d, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, skip, this._measure, 6 / this._k);
          sx = s.dx; sy = s.dy; g.guides = s.guides;
        }
      }
      M.move(d, g.ids, dx + sx, dy + sy);
    } else if (g.kind === "resize") this._applyResize(g, p, e);
    else if (g.kind === "end") { const el = M.find(d, g.id); el["x" + g.end] = p.x; el["y" + g.end] = p.y; if (e.shiftKey) this._snap45(el, g.end); }
    else if (g.kind === "crop-edge") { const pic = M.find(d, g.id); M.cropEdge(pic, g.handle, dx, dy); }
    else if (g.kind === "crop-pan") { const pic = M.find(d, g.id); M.cropPan(pic, dx, dy); }
    else if (g.kind === "create") this._applyCreate(g, p, e);
    this.paint();
  },
  _onUp() {
    const g = this._drag;
    this._drag = null;
    if (!g) return;
    if (g.kind === "create") { this._finishCreate(g); return; }
    if (g.moved) this._commit(g.kind === "marquee" ? null : g.kind);
    this.render();
  },
  _cancelDrag() {
    const g = this._drag;
    this._drag = null;
    if (g && g.snap) { const keep = { itemId: this._d.itemId, folderId: this._d.folderId }; this._d = JSON.parse(g.snap); Object.assign(this._d, keep); }
    this.render();
  },
  _snap45(el, end) {
    const o = end === "1" ? "2" : "1";
    const dx = el["x" + end] - el["x" + o], dy = el["y" + end] - el["y" + o];
    const a = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4), L = Math.hypot(dx, dy);
    el["x" + end] = el["x" + o] + Math.cos(a) * L; el["y" + end] = el["y" + o] + Math.sin(a) * L;
  },

  _beginResize(e, id, handle) {
    const M = DESIGN_MODEL;
    const b = M.box(this._d, id, this._measure, M.letterOrder(this._d));
    this._drag = { kind: "resize", id, handle, start: this._mm(e), snap: JSON.stringify(this._d), box: b, moved: false };
    try { this._q(".dg-stage").setPointerCapture(e.pointerId); } catch (_) {}
    this._wireDrag();
  },
  _applyResize(g, p, e) {
    const M = DESIGN_MODEL, d = this._d;
    const el = M.find(d, g.id), part = M.partOf(g.id), h = g.handle, b = g.box;
    let x0 = b.x, y0 = b.y, x1 = b.x + b.w, y1 = b.y + b.h;
    if (h.indexOf("w") >= 0) x0 = p.x; if (h.indexOf("e") >= 0) x1 = p.x;
    if (h.indexOf("n") >= 0) y0 = p.y; if (h.indexOf("s") >= 0) y1 = p.y;
    if (d.page.snap && !e.altKey && !part) {
      const s = M.snap(d, { x: h.indexOf("w") >= 0 ? x0 : x1, y: h.indexOf("n") >= 0 ? y0 : y1, w: 0, h: 0 }, new Set([el.id]), this._measure, 6 / this._k);
      if (h.indexOf("w") >= 0) x0 += s.dx; else if (h.indexOf("e") >= 0) x1 += s.dx;
      if (h.indexOf("n") >= 0) y0 += s.dy; else if (h.indexOf("s") >= 0) y1 += s.dy;
      g.guides = s.guides;
    }
    if (el.type === "picture" && !part) {
      const corner = (h[0] === "n" ? "n" : "s") + (h[1] === "w" ? "w" : "e");
      const anchor = { nw: "nw", ne: "ne", sw: "sw", se: "se" }[corner];
      const w = Math.abs(x1 - x0);
      el.x = b.x; el.y = b.y; el.w = b.w; el.h = b.h;
      M.resizePicture(el, w, anchor);
    } else if (part === "region") {
      M.setRegion(d, el, { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.max(0.5, Math.abs(x1 - x0)), h: Math.max(0.5, Math.abs(y1 - y0)) });
    } else if (part === "key") {
      const L = M.keyLayout(d, el, this._measure);
      el.key.length = el.key.orient === "v" ? Math.max(4, p.y - (b.y + L.titleH + (L.capH || 0))) : Math.max(4, p.x - b.x);
    } else if (el.type === "text") {
      if (h === "w") { el.x = Math.min(x0, b.x + b.w - 4); el.w = Math.max(4, b.x + b.w - el.x); } else el.w = Math.max(4, x1 - b.x);
    } else if (el.type === "shape") {
      el.x1 = Math.min(x0, x1); el.y1 = Math.min(y0, y1); el.x2 = Math.max(x0, x1); el.y2 = Math.max(y0, y1);
      if (e.shiftKey) { const s = Math.max(el.x2 - el.x1, el.y2 - el.y1); el.x2 = el.x1 + s; el.y2 = el.y1 + s; }
    }
  },
  _beginEnd(e, el, end) {
    this._drag = { kind: "end", id: el.id, end, start: this._mm(e), snap: JSON.stringify(this._d), moved: false };
    try { this._q(".dg-stage").setPointerCapture(e.pointerId); } catch (_) {}
    this._wireDrag();
  },
  _beginCropEdge(e, pic, handle) {
    this._drag = { kind: "crop-edge", id: pic.id, handle, start: this._mm(e), snap: JSON.stringify(this._d), moved: false };
    try { this._q(".dg-stage").setPointerCapture(e.pointerId); } catch (_) {}
    this._wireDrag();
  },
  _beginCropPan(e, pic, p) {
    this._drag = { kind: "crop-pan", id: pic.id, start: p, snap: JSON.stringify(this._d), moved: false };
    this._wireDrag();
  },

  // ---- drawing with a tool ---------------------------------------------------------------
  _beginCreate(e, p) {
    this._drag = { kind: "create", tool: this._tool, start: p, snap: JSON.stringify(this._d), moved: false, id: null };
    this._wireDrag();
  },
  _applyCreate(g, p, e) {
    const M = DESIGN_MODEL, d = this._d;
    const a = g.start;
    if (g.tool === "text") {
      const el = M.text(d, { x: Math.min(a.x, p.x), y: a.y, w: Math.max(6, Math.abs(p.x - a.x)) }, "", {});
      g.id = el.id;
      return;
    }
    const kind = g.tool === "arrow" ? "arrow" : g.tool === "line" ? "line" : g.tool === "rect" ? "rect" : "ellipse";
    const b = { x: p.x, y: p.y };
    if (e.shiftKey) {
      if (kind === "arrow" || kind === "line") {
        const tmp = { x1: a.x, y1: a.y, x2: b.x, y2: b.y }; this._snap45(tmp, "2"); b.x = tmp.x2; b.y = tmp.y2;
      } else { const s = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)); b.x = a.x + Math.sign(b.x - a.x || 1) * s; b.y = a.y + Math.sign(b.y - a.y || 1) * s; }
    }
    const el = M.shape(d, kind, a, b, { stroke: this._inkAt(a) });
    g.id = el.id;
  },
  _finishCreate(g) {
    const M = DESIGN_MODEL;
    if (!g.moved) {
      const keep = { itemId: this._d.itemId, folderId: this._d.folderId };
      this._d = JSON.parse(g.snap); Object.assign(this._d, keep);
      const a = g.start, d = this._d;
      let el;
      if (g.tool === "text") el = M.text(d, { x: a.x, y: a.y, w: 40 }, "", {});
      else if (g.tool === "arrow" || g.tool === "line") el = M.shape(d, g.tool, { x: a.x, y: a.y }, { x: a.x + 15, y: a.y }, { stroke: this._inkAt(a) });
      else el = M.shape(d, g.tool, { x: a.x, y: a.y }, { x: a.x + 18, y: a.y + 12 }, { stroke: this._inkAt(a) });
      g.id = el.id;
    }
    this._tool = "select";
    this._sel = g.id ? [g.id] : [];
    this._commit("create");
    this.render();
    const el = g.id && M.find(this._d, g.id);
    if (el && el.type === "text") this._startEdit(el.id);
  },
  // Ink that shows where a mark starts: white over a dark picture, else black.
  _inkAt(pt) {
    const M = DESIGN_MODEL, d = this._d;
    for (let i = d.elements.length - 1; i >= 0; i--) {
      const el = d.elements[i];
      if (el.type === "picture" && pt.x >= el.x && pt.x <= el.x + el.w && pt.y >= el.y && pt.y <= el.y + el.h) {
        return M.isDark(M.groundOf(d, el)) ? "#ffffff" : "#000000";
      }
    }
    return M.isDark(d.page.bg === "none" ? "#ffffff" : d.page.bg) ? "#ffffff" : "#000000";
  },

  _onDbl(e) {
    const p = this._mm(e);
    const M = DESIGN_MODEL;
    const id = M.hit(this._d, p.x, p.y, this._measure, this._tol());
    if (!id) return;
    const el = M.find(this._d, id), part = M.partOf(id);
    if (el.type === "text" || part === "letter" || part === "title") { this._sel = [id]; this._startEdit(id); return; }
    if (el.type === "picture" && !part) { this._sel = [id]; this._crop = id; this.render(); }
  },
  _onWheel(e) {
    if (this._crop && !(e.ctrlKey || e.metaKey)) {
      const pic = DESIGN_MODEL.find(this._d, this._crop);
      const p = this._mm(e);
      if (pic && p.x >= pic.x && p.x <= pic.x + pic.w && p.y >= pic.y && p.y <= pic.y + pic.h) {
        e.preventDefault();
        DESIGN_MODEL.cropZoom(pic, e.deltaY < 0 ? 1.08 : 1 / 1.08, (p.x - pic.x) / pic.w, (p.y - pic.y) / pic.h);
        this._commit("cropzoom");
        this.paint(); this._refreshInspector();
        return;
      }
    }
    if (!(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const desk = this._desk();
    const before = this._mm(e);
    this._fit = false;
    this._k = Math.max(0.4, Math.min(40, this._k * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    this._paintNow();
    const after = this._mm(e);
    desk.scrollLeft += (before.x - after.x) * this._k;
    desk.scrollTop += (before.y - after.y) * this._k;
    this._refreshZoom();
  },
  _onDrop(e) {
    const id = e.dataTransfer.getData("application/x-pv-design-item");
    if (!id) return;
    e.preventDefault();
    const p = this._mm(e);
    const slot = DESIGN_MODEL.nextSlot(this._d, this._measure);
    this.act.addItem(id, { x: p.x, y: p.y, w: slot.w, center: true });
  },
  _onContext(e) {
    e.preventDefault();
    const p = this._mm(e);
    const id = DESIGN_MODEL.hit(this._d, p.x, p.y, this._measure, this._tol());
    if (id && !this._sel.includes(id)) { this._sel = [id]; this.render(); }
    const el = this._primary();
    const K = this._mod();
    const items = [];
    if (el && el.type === "picture" && !DESIGN_MODEL.partOf(this._sel[0])) {
      items.push({ label: "Crop", icon: "crop", run: () => this.act.crop() });
      items.push({ label: "Trim empty margin", icon: "crop_free", run: () => this.act.trim() });
      items.push({ label: "Zoom inset", icon: "zoom_in", run: () => this.act.inset() });
      items.push({ sep: true });
    }
    if (this._sel.length) {
      items.push({ label: "Duplicate", icon: "content_copy", key: `${K}+D`, run: () => this.act.duplicate() });
      items.push({ label: "Bring to front", icon: "flip_to_front", key: `${K}+Shift+]`, run: () => this.act.raise("front") });
      items.push({ label: "Send to back", icon: "flip_to_back", key: `${K}+Shift+[`, run: () => this.act.raise("back") });
      items.push({ sep: true });
      items.push({ label: DESIGN_MODEL.partOf(this._sel[0]) ? "Hide" : "Delete", icon: "delete", key: "Del", run: () => this.act.remove() });
    } else {
      items.push({ label: "Paste", icon: "content_paste", key: `${K}+V`, disabled: !this._clip, run: () => this.act.paste() });
      items.push({ label: "Select all", icon: "select_all", key: `${K}+A`, run: () => this.act.selectAll() });
    }
    this._menu({ x: e.clientX, y: e.clientY }, items);
  },

  // ==========================================================================
  // typing on the page
  // ==========================================================================
  _startEdit(id) {
    const M = DESIGN_MODEL;
    const el = M.find(this._d, id), part = M.partOf(id);
    if (!el) return;
    this._edit = { id, part, before: JSON.stringify(this._d) };
    const multi = el.type === "text";
    const ta = document.createElement(multi ? "textarea" : "input");
    ta.className = "dg-edit";
    ta.spellcheck = false;
    ta.value = el.type === "text" ? el.text : part === "letter" ? (el.letter.text || M.letterFor(this._d, el)) : (el.title.text != null ? el.title.text : el.src.title);
    ta.setAttribute("aria-label", "Text");
    ta.addEventListener("input", () => {
      if (el.type === "text") el.text = ta.value;
      else if (part === "letter") el.letter.text = ta.value.trim() ? ta.value : null;
      else el.title.text = ta.value;
      this.paint();
    });
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") { e.preventDefault(); this._endEdit(true); }
      else if (e.key === "Enter" && (!multi || e.metaKey || e.ctrlKey)) { e.preventDefault(); this._endEdit(true); }
    });
    ta.addEventListener("blur", () => setTimeout(() => { if (this._edit && this._edit.input === ta) this._endEdit(true); }, 0));
    ta.addEventListener("pointerdown", (e) => e.stopPropagation());
    this._edit.input = ta;
    this._q(".dg-stage").appendChild(ta);
    this._placeEditor();
    ta.focus();
    ta.select();
  },
  _placeEditor() {
    const ed = this._edit;
    if (!ed || !ed.input) return;
    const M = DESIGN_MODEL, d = this._d;
    const el = M.find(d, ed.id);
    if (!el) return;
    const b = M.box(d, ed.id, this._measure, M.letterOrder(d)) || { x: el.x, y: el.y, w: 30, h: 6 };
    const cv = this._q(".dg-canvas");
    const k = this._k;
    const pt = el.type === "text" ? (el.size || d.page.textSize) : ed.part === "letter" ? d.page.letterSize : (el.title.size || d.page.textSize);
    const s = ed.input.style;
    s.left = (cv.offsetLeft + b.x * k - 2) + "px";
    s.top = (cv.offsetTop + b.y * k - 2) + "px";
    s.width = Math.max(60, (el.type === "text" ? el.w : Math.max(b.w + 10, 30)) * k + 4) + "px";
    s.height = Math.max(18, b.h * k + 4) + "px";
    s.fontSize = (pt * M.PT_MM * k) + "px";
    s.fontWeight = (el.type === "text" ? el.bold : ed.part === "letter") ? "700" : "400";
    s.fontStyle = el.type === "text" && el.italic ? "italic" : "normal";
    s.textAlign = el.type === "text" ? el.align : "left";
  },
  _endEdit(keep) {
    const ed = this._edit;
    if (!ed) return;
    this._edit = null;
    if (ed.input && ed.input.parentNode) ed.input.parentNode.removeChild(ed.input);
    const M = DESIGN_MODEL;
    const el = M.find(this._d, ed.id);
    if (!keep) { const k = { itemId: this._d.itemId, folderId: this._d.folderId }; this._d = JSON.parse(ed.before); Object.assign(this._d, k); }
    else if (el && el.type === "text" && !String(el.text).trim()) {
      this._d.elements = this._d.elements.filter((e) => e !== el);
      this._sel = [];
    }
    this._commit("text");
    this.render();
  },

  // ==========================================================================
  // the keyboard
  // ==========================================================================
  _wireKeys(on) {
    if (on && !this._keysOn) { this._onKeyBound = (e) => this._onKey(e); window.addEventListener("keydown", this._onKeyBound); this._keysOn = true; }
    if (!on && this._keysOn) { window.removeEventListener("keydown", this._onKeyBound); this._keysOn = false; }
  },
  _typing(t) {
    if (!t) return false;
    const tag = t.tagName;
    return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable;
  },
  _onKey(e) {
    if (!this._root || e.key === "Escape" || this._typing(e.target)) return;
    if (e.target && e.target.closest && e.target.closest(".pv-menu, .dg-menu")) return;
    const mod = e.metaKey || e.ctrlKey, k = e.key;
    let done = false;
    if (mod && (k === "z" || k === "Z")) done = e.shiftKey ? this.act.redo() : this.act.undo();
    else if (mod && (k === "y" || k === "Y")) done = this.act.redo();
    else if (mod && (k === "c" || k === "C")) done = this.act.copy();
    else if (mod && (k === "x" || k === "X")) done = this.act.cut();
    else if (mod && (k === "v" || k === "V")) done = this.act.paste();
    else if (mod && (k === "d" || k === "D")) done = this.act.duplicate();
    else if (mod && (k === "a" || k === "A")) done = this.act.selectAll();
    else if (mod && (k === "s" || k === "S")) { this.act.save(false); done = true; }
    else if (mod && (k === "]" || k === "}")) done = this.act.raise(e.shiftKey ? "front" : "forward");
    else if (mod && (k === "[" || k === "{")) done = this.act.raise(e.shiftKey ? "back" : "backward");
    else if (mod) return;
    else if (k === "Delete" || k === "Backspace") done = this.act.remove();
    else if (k.startsWith("Arrow")) {
      const s = e.shiftKey ? 5 : 0.5;
      done = this.act.nudge(k === "ArrowLeft" ? -s : k === "ArrowRight" ? s : 0, k === "ArrowUp" ? -s : k === "ArrowDown" ? s : 0);
    } else if (k === "+" || k === "=") done = this.act.zoom(1.25);
    else if (k === "-" || k === "_") done = this.act.zoom(0.8);
    else if (k === "0") done = this.act.zoom("fit");
    else if (k === "Enter") {
      const el = this._primary();
      if (el && (el.type === "text" || ["letter", "title"].includes(DESIGN_MODEL.partOf(this._sel[0])))) { this._startEdit(this._sel[0]); done = true; }
      else if (el && el.type === "picture" && !DESIGN_MODEL.partOf(this._sel[0])) done = this.act.crop();
    } else {
      const tools = { v: "select", t: "text", a: "arrow", l: "line", r: "rect", o: "ellipse" };
      const t = tools[k.toLowerCase()];
      if (t) done = this.act.tool(t);
      else if (k === "i" || k === "I") done = this.act.inset();
    }
    if (done) { e.preventDefault(); e.stopPropagation(); }
  },

  // ==========================================================================
  // the library
  // ==========================================================================
  _renderLibrary() {
    const lib = this._q(".dg-lib");
    if (!lib) return;
    const F = EXPORT_FOLDERS;
    const folders = F.folders();
    if (!F.folder(this._folderId)) this._folderId = F.activeId();
    const items = this._pictureItems(this._folderId);
    const used = new Map();
    for (const p of DESIGN_MODEL.pictures(this._d)) used.set(p.src.item, (used.get(p.src.item) || 0) + 1);
    const sig = [this._folderId, folders.length, items.map((it) => `${it.id}:${it.title}:${used.get(it.id) || 0}`).join(",")].join("|");
    if (sig === this._libSig && lib.firstChild) return;
    this._libSig = sig;
    const esc = (s) => (typeof escapeHtml === "function" ? escapeHtml(String(s)) : String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])));
    lib.innerHTML = `
      <div class="dg-lib-head">
        <span class="dg-lbl">Pictures</span>${this._help("Pictures", "The pictures in this export folder: drag one onto the page, or press + to place it.")}
        <span class="dg-grow"></span>
        <button type="button" class="dg-mini dg-addall" title="Place every picture as a grid" ${items.length ? "" : "disabled"}>
          <span class="material-symbols-outlined" aria-hidden="true">grid_view</span><span>Add all</span></button>
      </div>
      ${folders.length > 1 ? `<select class="dg-folder" aria-label="Folder">${folders.map((fo) => `<option value="${esc(fo.id)}"${fo.id === this._folderId ? " selected" : ""}>${esc(fo.name)}</option>`).join("")}</select>` : ""}
      <ul class="dg-thumbs" aria-label="Pictures"></ul>`;
    const ul = lib.querySelector(".dg-thumbs");
    if (!items.length) {
      const li = document.createElement("li");
      li.className = "dg-lib-empty";
      li.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">photo_camera</span><span>No pictures yet</span>`
        + this._help("No pictures yet", "Press C in the viewer to keep a view, or + beside a plot; it lands in this folder.");
      ul.appendChild(li);
    }
    for (const it of items) {
      const li = document.createElement("li");
      li.className = "dg-thumb";
      li.draggable = true;
      li.dataset.item = it.id;
      const kind = it.kind === "view" ? "photo_camera" : it.kind === "figure" ? "grid_view" : "bar_chart";
      const n = used.get(it.id) || 0;
      li.innerHTML = `<span class="dg-thumb-img"><img alt="" loading="lazy" src="${esc(F.assetUrl(it.assets.image, it.dataset))}"></span>`
        + `<span class="dg-thumb-row"><span class="material-symbols-outlined dg-thumb-kind" aria-hidden="true">${kind}</span>`
        + `<span class="dg-thumb-title" title="${esc(it.title)}">${esc(it.title)}</span>`
        + (n ? `<span class="dg-thumb-used" title="On the page">${n}</span>` : "") + `</span>`
        + `<button type="button" class="dg-thumb-add" title="Place on the page" aria-label="Place ${esc(it.title)} on the page"><span class="material-symbols-outlined" aria-hidden="true">add</span></button>`;
      li.addEventListener("dragstart", (e) => { e.dataTransfer.setData("application/x-pv-design-item", it.id); e.dataTransfer.effectAllowed = "copy"; });
      li.querySelector(".dg-thumb-add").onclick = (e) => { e.stopPropagation(); this.act.addItem(it.id); };
      li.addEventListener("dblclick", () => this.act.addItem(it.id));
      ul.appendChild(li);
    }
    const addAll = lib.querySelector(".dg-addall");
    if (addAll) addAll.onclick = () => this.act.addAll();
    const fsel = lib.querySelector(".dg-folder");
    if (fsel) fsel.onchange = () => { this._folderId = fsel.value; this._renderLibrary(); };
  },

  // ==========================================================================
  // the inspector
  // ==========================================================================
  _renderInspector() {
    const box = this._q(".dg-insp");
    if (!box) return;
    const keepScroll = box.scrollTop;
    box.innerHTML = "";
    const hasSel = this._sel.length > 0;
    const tab = this._tab === "page" || !hasSel ? "page" : "sel";
    const tabs = document.createElement("div");
    tabs.className = "dg-tabs";
    tabs.setAttribute("role", "tablist");
    for (const [id, label] of [["sel", "Selection"], ["page", "Page"]]) {
      const b = document.createElement("button");
      b.type = "button"; b.className = "dg-tab" + (tab === id ? " is-on" : ""); b.textContent = label;
      b.setAttribute("role", "tab"); b.setAttribute("aria-selected", String(tab === id));
      if (id === "sel" && !hasSel) b.disabled = true;
      b.onclick = () => { this._tab = id === "page" ? "page" : "auto"; this._renderInspector(); };
      tabs.appendChild(b);
    }
    box.appendChild(tabs);
    const body = document.createElement("div");
    body.className = "dg-insp-body";
    box.appendChild(body);
    if (tab === "page") this._inspPage(body);
    else if (this._sel.length > 1) this._inspMulti(body);
    else {
      const M = DESIGN_MODEL, id = this._sel[0], el = M.find(this._d, id), part = M.partOf(id);
      if (!el) this._inspPage(body);
      else if (part && part !== "region") this._inspPart(body, el, part);
      else if (el.type === "picture") this._inspPicture(body, el, part === "region");
      else if (el.type === "text") this._inspText(body, el);
      else this._inspShape(body, el);
    }
    box.scrollTop = keepScroll;
  },
  _refreshInspector() {
    clearTimeout(this._inspT);
    this._inspT = setTimeout(() => { if (this._root && !this._drag) { const a = document.activeElement; if (!(a && this._q(".dg-insp") && this._q(".dg-insp").contains(a) && this._typing(a))) this._renderInspector(); } }, 120);
  },
  // A change from the inspector: one history step, then everything redrawn.
  _set(fn, tag) {
    fn();
    this._commit(tag || "insp");
    this.render();
  },

  // ---- control builders ----------------------------------------------------------------------
  _sec(host, title, help, opts) {
    const s = document.createElement("section");
    s.className = "dg-sec";
    const h = document.createElement("div");
    h.className = "dg-sec-h";
    h.innerHTML = `<span class="dg-lbl">${title}</span>${help ? this._help(title, help) : ""}`;
    if (opts && opts.action) h.appendChild(opts.action);
    s.appendChild(h);
    host.appendChild(s);
    return s;
  },
  _row(host, label, ctrl, help, wide) {
    const r = document.createElement("div");
    r.className = "dg-row" + (wide ? " dg-row-wide" : "");
    const l = document.createElement("span");
    l.className = "dg-row-l";
    l.innerHTML = `<span>${label}</span>${help ? this._help(label, help) : ""}`;
    r.appendChild(l);
    const c = document.createElement("div");
    c.className = "dg-row-c";
    (Array.isArray(ctrl) ? ctrl : [ctrl]).forEach((x) => x && c.appendChild(x));
    r.appendChild(c);
    host.appendChild(r);
    return r;
  },
  _seg(options, value, onPick, opts) {
    const g = document.createElement("div");
    g.className = "dg-seg";
    g.setAttribute("role", "radiogroup");
    if (opts && opts.label) g.setAttribute("aria-label", opts.label);
    for (const o of options) {
      const b = document.createElement("button");
      b.type = "button";
      const on = o.value === value;
      b.className = "dg-seg-btn" + (on ? " is-on" : "");
      b.setAttribute("role", "radio"); b.setAttribute("aria-checked", String(on));
      b.title = o.title || o.label || "";
      b.innerHTML = o.icon ? `<span class="material-symbols-outlined" aria-hidden="true">${o.icon}</span>${o.label && !o.iconOnly ? `<span>${o.label}</span>` : ""}` : `<span>${o.label}</span>`;
      if (o.icon && o.iconOnly) b.setAttribute("aria-label", o.label);
      b.onclick = () => { if (!on) onPick(o.value); };
      g.appendChild(b);
    }
    return g;
  },
  _num(value, opts, onSet) {
    const o = opts || {};
    const w = document.createElement("label");
    w.className = "dg-num";
    const i = document.createElement("input");
    i.type = "number";
    if (o.min != null) i.min = o.min; if (o.max != null) i.max = o.max;
    i.step = o.step || "any";
    i.value = value == null || value === "" ? "" : String(Math.round(value * 100) / 100);
    if (o.placeholder) i.placeholder = o.placeholder;
    if (o.label) i.setAttribute("aria-label", o.label);
    if (o.disabled) i.disabled = true;
    i.onchange = () => {
      if (i.value === "" && o.allowEmpty) { onSet(null); return; }
      const v = Number(i.value);
      if (!Number.isFinite(v)) return;
      onSet(Math.max(o.min != null ? o.min : -Infinity, Math.min(o.max != null ? o.max : Infinity, v)));
    };
    i.onkeydown = (e) => { if (e.key === "Enter") i.blur(); };
    w.appendChild(i);
    if (o.unit) { const u = document.createElement("span"); u.className = "dg-unit"; u.textContent = o.unit; w.appendChild(u); }
    return w;
  },
  _switch(on, onSet, label) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dg-switch" + (on ? " is-on" : "");
    b.setAttribute("role", "switch");
    b.setAttribute("aria-checked", String(!!on));
    if (label) b.setAttribute("aria-label", label);
    b.innerHTML = `<span class="dg-switch-knob"></span>`;
    b.onclick = () => onSet(!on);
    return b;
  },
  _text(value, onSet, opts) {
    const i = document.createElement("input");
    i.type = "text";
    i.className = "dg-input";
    i.value = value == null ? "" : value;
    if (opts && opts.placeholder) i.placeholder = opts.placeholder;
    if (opts && opts.label) i.setAttribute("aria-label", opts.label);
    i.onchange = () => onSet(i.value);
    i.onkeydown = (e) => { if (e.key === "Enter") i.blur(); };
    return i;
  },
  _colors(value, onPick, opts) {
    const w = document.createElement("div");
    w.className = "dg-colors";
    const list = (opts && opts.none ? [null] : []).concat(this.COLORS);
    for (const c of list) {
      const b = document.createElement("button");
      b.type = "button";
      const on = (c || null) === (value || null);
      b.className = "dg-color" + (on ? " is-on" : "") + (c ? "" : " is-none");
      if (c) b.style.background = c;
      b.title = c ? c : "None";
      b.setAttribute("aria-label", c ? `Colour ${c}` : "No colour");
      b.setAttribute("aria-pressed", String(on));
      b.onclick = () => onPick(c);
      w.appendChild(b);
    }
    const pick = document.createElement("input");
    pick.type = "color";
    pick.className = "dg-color-pick";
    pick.title = "Another colour";
    pick.setAttribute("aria-label", "Another colour");
    pick.value = /^#[0-9a-f]{6}$/i.test(value || "") ? value : "#000000";
    pick.onchange = () => onPick(pick.value);
    w.appendChild(pick);
    return w;
  },
  _btn(icon, label, onClick, opts) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "dg-btn" + (opts && opts.cls ? " " + opts.cls : "");
    b.innerHTML = `${icon ? `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span>` : ""}${label ? `<span>${label}</span>` : ""}`;
    if (opts && opts.title) b.title = opts.title;
    if (!label && opts && opts.title) b.setAttribute("aria-label", opts.title);
    if (opts && opts.disabled) b.disabled = true;
    if (opts && opts.pressed != null) { b.setAttribute("aria-pressed", String(!!opts.pressed)); if (opts.pressed) b.classList.add("is-on"); }
    b.onclick = onClick;
    return b;
  },
  _btns(list) {
    const w = document.createElement("div");
    w.className = "dg-btns";
    for (const b of list) if (b) w.appendChild(b);
    return w;
  },

  // ---- the page -------------------------------------------------------------------------------------
  _inspPage(host) {
    const M = DESIGN_MODEL, d = this._d, P = d.page;
    let s = this._sec(host, "Size", "Journals ask for a column width (Nature: 89 mm for one column, 183 mm for two); with Fit the height follows what is on the page.");
    const sel = document.createElement("select");
    sel.className = "dg-select";
    sel.setAttribute("aria-label", "Page size");
    for (const p of M.PRESETS) {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.w && !p.h ? `${p.label} · ${p.w} mm` : p.label;
      if (p.id === P.preset) o.selected = true;
      sel.appendChild(o);
    }
    sel.onchange = () => this._set(() => {
      const p = M.PRESETS.find((x) => x.id === sel.value);
      P.preset = p.id;
      if (p.w) P.w = p.w;
      if (p.h) { P.h = p.h; P.autoH = false; } else if (p.id !== "custom") P.autoH = true;
      this._fit = true; this._fitZoom();
    }, "page");
    this._row(s, "Format", sel);
    this._row(s, "Width", this._num(P.w, { min: 20, max: M.MAX_PAGE, unit: "mm", label: "Page width" }, (v) => this._set(() => { P.w = v; P.preset = "custom"; this._fit = true; this._fitZoom(); }, "page")));
    this._row(s, "Height", [
      this._num(P.h, { min: 20, max: M.MAX_PAGE, unit: "mm", label: "Page height", disabled: P.autoH }, (v) => this._set(() => { P.h = v; P.autoH = false; this._fit = true; this._fitZoom(); }, "page")),
      this._btn("fit_page_height", "Fit", () => this._set(() => { P.autoH = !P.autoH; this._fit = true; this._fitZoom(); }, "page"), { pressed: P.autoH, title: "Height follows the content" }),
    ]);
    s = this._sec(host, "Background", "The page colour behind everything; None leaves the PNG and SVG transparent.");
    this._row(s, "Page", this._seg([{ value: "#ffffff", label: "White" }, { value: "#000000", label: "Black" }, { value: "none", label: "None" }], P.bg,
      (v) => this._set(() => { P.bg = v; }, "page"), { label: "Page background" }));
    s = this._sec(host, "Layout", "Margin keeps the page edge free, Gap spaces pictures set out as a grid; Snap pulls what you move onto edges, centres and the grid.");
    this._row(s, "Margin", this._num(P.margin, { min: 0, max: 50, step: 0.5, unit: "mm", label: "Margin" }, (v) => this._set(() => { P.margin = v; }, "page")));
    this._row(s, "Gap", this._num(P.gap, { min: 0, max: 50, step: 0.5, unit: "mm", label: "Gap" }, (v) => this._set(() => { P.gap = v; }, "page")));
    this._row(s, "Snap", this._switch(P.snap, (v) => this._set(() => { P.snap = v; }, "page"), "Snap"));
    this._row(s, "Grid", [this._switch(P.grid, (v) => this._set(() => { P.grid = v; }, "page"), "Grid"),
      this._num(P.gridStep, { min: 1, max: 50, step: 0.5, unit: "mm", label: "Grid step", disabled: !P.grid }, (v) => this._set(() => { P.gridStep = v; }, "page"))]);
    s = this._sec(host, "Letters", "Panel letters number the pictures in reading order: rows from the top, each from the left.");
    this._row(s, "Style", this._seg([{ value: "lower", label: "a b c" }, { value: "upper", label: "A B C" }], P.letters, (v) => this._set(() => { P.letters = v; }, "page"), { label: "Letter style" }));
    this._row(s, "Size", this._num(P.letterSize, { min: 4, max: 36, step: 0.5, unit: "pt", label: "Letter size" }, (v) => this._set(() => { P.letterSize = v; }, "page")));
    s = this._sec(host, "Text", "The size of text, titles and keys, in points; journals ask for 5 to 8 pt.");
    this._row(s, "Size", this._num(P.textSize, { min: 4, max: 36, step: 0.5, unit: "pt", label: "Text size" }, (v) => this._set(() => { P.textSize = v; }, "page")));
    s = this._sec(host, "Save", "What Save writes into the dataset's exports folder beside the figure kept in this export folder: PNG at this resolution; PDF and SVG keep text and shapes as vectors.");
    this._row(s, "Resolution", this._seg([{ value: 300, label: "300" }, { value: 600, label: "600" }], P.dpi, (v) => this._set(() => { P.dpi = v; }, "page"), { label: "Resolution, dots per inch" }));
    const fm = this._btns([
      this._btn(null, "PNG", () => this._set(() => { P.formats.png = !P.formats.png; }, "page"), { pressed: P.formats.png, cls: "dg-chip" }),
      this._btn(null, "PDF", () => this._set(() => { P.formats.pdf = !P.formats.pdf; }, "page"), { pressed: P.formats.pdf, cls: "dg-chip" }),
      this._btn(null, "SVG", () => this._set(() => { P.formats.svg = !P.formats.svg; }, "page"), { pressed: P.formats.svg, cls: "dg-chip" }),
    ]);
    this._row(s, "Files", fm);
  },

  // ---- a picture --------------------------------------------------------------------------------
  _inspPicture(host, pic, regionSelected) {
    const M = DESIGN_MODEL, d = this._d;
    const isInset = !!pic.insetOf;
    let s = this._sec(host, isInset ? "Inset" : "Picture",
      isInset ? "An enlarged part of another picture: drag its box on that picture to choose the part, or its corners to change it."
              : "Shape sets the proportions; Crop lets you drag the edges and the image inside them; Trim cuts the empty margin.");
    const name = document.createElement("div");
    name.className = "dg-src-name";
    name.textContent = pic.src.title || "Picture";
    s.appendChild(name);
    const ratios = [{ value: 0, label: "Original" }, { value: 1, label: "1:1" }, { value: 4 / 3, label: "4:3" }, { value: 3 / 4, label: "3:4" }, { value: 16 / 9, label: "16:9" }];
    const cur = M.aspect(pic), orig = pic.src.pxW / pic.src.pxH;
    const curVal = (pic.crop.w === 1 && pic.crop.h === 1) ? 0 : (ratios.find((r) => r.value && Math.abs(r.value - cur) < 0.01) || { value: -1 }).value;
    this._row(s, "Shape", this._seg(ratios, curVal, (v) => { this.act.aspect(v || 0); }, { label: "Shape" }), null, true);
    this._row(s, "Frame", this._btns([
      this._btn("crop", "Crop", () => this.act.crop(), { pressed: this._crop === pic.id, title: "Drag the edges and the image (Enter)" }),
      this._btn("crop_free", "Trim", () => this.act.trim(), { title: "Cut the empty margin" }),
      this._btn("restart_alt", "Reset", () => this._set(() => { M.setCrop(pic, { x: 0, y: 0, w: 1, h: 1 }); }, "crop"), { title: "Show the whole picture" }),
    ]), null, true);
    // Zoom: how much smaller the crop is than the largest crop of its shape.
    const widest = cur >= orig ? 1 : cur / orig;
    const zoom = widest / pic.crop.w;
    this._row(s, "Zoom", this._num(Math.round(zoom * 100) / 100, { min: 1, max: 40, step: 0.1, unit: "×", label: "Zoom" },
      (v) => this._set(() => { M.cropZoom(pic, v / zoom); pic.h = M.heightFor(pic, pic.w); }, "crop")), "Enlarges the picture inside its frame; drag in Crop to choose the part.");
    if (pic.src.bg || pic.src.kind === "view") {
      this._row(s, "Background", this._switch(pic.knockout, (v) => this._set(() => { pic.knockout = v; }, "pic"), "Remove the background"),
        "Removes the viewer's background, so the cells stand on the page colour.");
    }
    this._row(s, "Border", this._seg([{ value: 0, label: "None" }, { value: 0.25, label: "Thin" }, { value: 0.5, label: "Bold" }], pic.border,
      (v) => this._set(() => { pic.border = v; }, "pic"), { label: "Border" }));
    this._row(s, "Corners", this._seg([{ value: 0, label: "Square" }, { value: 1.5, label: "Round" }], pic.radius > 0 ? 1.5 : 0,
      (v) => this._set(() => { pic.radius = v; }, "pic"), { label: "Corners" }));
    if (isInset) {
      s = this._sec(host, "Inset box", "The box on the original picture and the two lines that join it to this inset.");
      this._row(s, "Colour", this._colors(pic.frame.color, (c) => this._set(() => { pic.frame.color = c; }, "pic"), { none: true }));
      this._row(s, "Width", this._num(pic.frame.width, { min: 0.05, max: 3, step: 0.05, unit: "mm", label: "Box width" }, (v) => this._set(() => { pic.frame.width = v; }, "pic")));
      this._row(s, "Lines", this._switch(pic.frame.connect, (v) => this._set(() => { pic.frame.connect = v; }, "pic"), "Lines to the inset"));
    }
    s = this._sec(host, "On the picture", "What goes with this picture; each part can be dragged on the page, and follows the picture when it moves.");
    this._partRow(s, pic, "letter", "Letter", "label");
    this._partRow(s, pic, "title", "Title", "title");
    if (pic.src.legend) this._partRow(s, pic, "key", "Colour key", "palette");
    if (pic.src.scale) this._partRow(s, pic, "scalebar", "Scale bar", "straighten");
    this._arrange(host, pic);
  },
  // One part of a picture: its switch, and its settings one click away.
  _partRow(host, pic, part, label, icon) {
    const row = document.createElement("div");
    row.className = "dg-part" + (this._openParts.has(part) ? " is-open" : "");
    const head = document.createElement("div");
    head.className = "dg-part-h";
    head.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span class="dg-part-l">${label}</span>`;
    const sw = this._switch(pic[part].on, (v) => this._set(() => { pic[part].on = v; if (v) this._openParts.add(part); }, "part"), label);
    head.appendChild(sw);
    const more = this._btn("expand_more", null, () => { if (this._openParts.has(part)) this._openParts.delete(part); else this._openParts.add(part); this._renderInspector(); },
      { title: `${label} settings`, cls: "dg-part-more" });
    more.disabled = !pic[part].on;
    head.appendChild(more);
    row.appendChild(head);
    if (pic[part].on && this._openParts.has(part)) {
      const body = document.createElement("div");
      body.className = "dg-part-b";
      this._partFields(body, pic, part);
      row.appendChild(body);
    }
    host.appendChild(row);
  },
  _partFields(host, pic, part) {
    const M = DESIGN_MODEL, d = this._d;
    const reset = this._btn("recenter", "Back in place", () => this._set(() => { pic[part].dx = 0; pic[part].dy = 0; }, "part"),
      { title: "Undo the dragging of this part", disabled: !(pic[part].dx || pic[part].dy) });
    if (part === "letter") {
      this._row(host, "Letter", this._text(pic.letter.text || "", (v) => this._set(() => { pic.letter.text = v.trim() ? v.trim() : null; }, "part"),
        { placeholder: M.letterFor(d, pic) || "auto", label: "Letter" }), "Leave empty to number the pictures automatically.");
    } else if (part === "title") {
      this._row(host, "Text", this._text(pic.title.text != null ? pic.title.text : pic.src.title, (v) => this._set(() => { pic.title.text = v; }, "part"), { label: "Title" }));
      this._row(host, "Place", this._seg([{ value: false, label: "Above" }, { value: true, label: "Inside" }], !!pic.title.inside,
        (v) => this._set(() => { pic.title.inside = v; pic.title.dx = 0; pic.title.dy = 0; }, "part"), { label: "Title place" }));
      this._row(host, "Size", this._num(pic.title.size, { min: 3, max: 36, step: 0.5, unit: "pt", placeholder: String(d.page.textSize), allowEmpty: true, label: "Title size" },
        (v) => this._set(() => { pic.title.size = v; }, "part")));
      this._row(host, "Style", this._btns([
        this._btn("format_bold", null, () => this._set(() => { pic.title.bold = !pic.title.bold; }, "part"), { pressed: pic.title.bold, title: "Bold" }),
        this._btn("format_italic", null, () => this._set(() => { pic.title.italic = !pic.title.italic; }, "part"), { pressed: pic.title.italic, title: "Italic" }),
      ]));
    } else if (part === "key") {
      const k = pic.key, lg = pic.src.legend;
      this._row(host, "Place", this._seg([{ value: "below", label: "Below" }, { value: "right", label: "Right" }, { value: "inside", label: "Inside" }], k.place,
        (v) => this._set(() => { k.place = v; k.dx = 0; k.dy = 0; }, "part"), { label: "Key place" }));
      this._row(host, "Title", [this._switch(k.showTitle, (v) => this._set(() => { k.showTitle = v; }, "part"), "Key title"),
        this._text(k.titleText != null ? k.titleText : M.keyTitle(Object.assign({}, pic, { key: Object.assign({}, k, { titleText: null }) })),
          (v) => this._set(() => { k.titleText = v; }, "part"), { label: "Key title text" })]);
      this._row(host, "Italic", this._switch(M.keyItalic(pic), (v) => this._set(() => { k.italic = v; }, "part"), "Italic title"), "Gene names are set in italics.");
      this._row(host, "Size", this._num(k.size, { min: 3, max: 24, step: 0.5, unit: "pt", placeholder: String(Math.max(5, d.page.textSize - 1)), allowEmpty: true, label: "Key size" },
        (v) => this._set(() => { k.size = v; }, "part")));
      if (lg.kind === "bar") {
        this._row(host, "Direction", this._seg([{ value: "h", label: "Across", icon: "east" }, { value: "v", label: "Up", icon: "north" }], k.orient,
          (v) => this._set(() => { k.orient = v; k.length = null; }, "part"), { label: "Bar direction" }));
        this._row(host, "Length", this._num(k.length, { min: 4, max: 300, step: 0.5, unit: "mm", placeholder: "auto", allowEmpty: true, label: "Bar length" },
          (v) => this._set(() => { k.length = v; }, "part")));
        this._row(host, "Caption", this._text(M.keyCaption(pic), (v) => this._set(() => { k.caption = v; }, "part"), { label: "Caption" }), "What the colour measures, written under the bar.");
      } else {
        this._row(host, "Columns", this._seg([{ value: 0, label: "Auto" }, { value: 1, label: "1" }, { value: 2, label: "2" }, { value: 3, label: "3" }, { value: 4, label: "4" }], k.cols || 0,
          (v) => this._set(() => { k.cols = v; }, "part"), { label: "Columns" }));
        this._row(host, "Most", this._num(k.max || null, { min: 1, max: 999, step: 1, placeholder: "all", allowEmpty: true, label: "Most types shown" },
          (v) => this._set(() => { k.max = v > 0 ? Math.round(v) : 0; }, "part")), "Shows the first types of the key, the most abundant first; empty shows every one ticked below.");
        const list = document.createElement("div");
        list.className = "dg-cats";
        const hidden = new Set(k.hidden || []);
        const all = this._btns([
          this._btn(null, "All", () => this._set(() => { k.hidden = []; }, "part"), { cls: "dg-mini" }),
          this._btn(null, "None", () => this._set(() => { k.hidden = lg.swatches.map((s) => s.label); }, "part"), { cls: "dg-mini" }),
        ]);
        list.appendChild(all);
        for (const sw of lg.swatches) {
          const lab = document.createElement("label");
          lab.className = "dg-cat";
          const cb = document.createElement("input");
          cb.type = "checkbox";
          cb.checked = !hidden.has(sw.label);
          cb.onchange = () => this._set(() => {
            const h = new Set(k.hidden || []);
            if (cb.checked) h.delete(sw.label); else h.add(sw.label);
            k.hidden = Array.from(h);
          }, "part");
          const dot = document.createElement("span");
          dot.className = "dg-cat-dot"; dot.style.background = sw.color;
          const t = document.createElement("span");
          t.textContent = sw.label;
          lab.append(cb, dot, t);
          list.appendChild(lab);
        }
        this._row(host, "Shown", list, null, true);
      }
    } else if (part === "scalebar") {
      const sb = pic.scalebar, cur = M.scaleBar(pic);
      this._row(host, "Corner", this._seg([
        { value: "bl", label: "Bottom left", icon: "south_west", iconOnly: true }, { value: "br", label: "Bottom right", icon: "south_east", iconOnly: true },
        { value: "tl", label: "Top left", icon: "north_west", iconOnly: true }, { value: "tr", label: "Top right", icon: "north_east", iconOnly: true }],
      sb.corner, (v) => this._set(() => { sb.corner = v; sb.dx = 0; sb.dy = 0; }, "part"), { label: "Corner" }));
      this._row(host, "Length", this._num(sb.units, { min: 0, step: "any", unit: (pic.src.scale && pic.src.scale.unit) || "", placeholder: cur ? String(cur.units) : "auto", allowEmpty: true, label: "Length" },
        (v) => this._set(() => { sb.units = v > 0 ? v : null; }, "part")), "A round length is picked for the picture's size; type a value to fix it.");
      this._row(host, "Colour", this._seg([{ value: "auto", label: "Auto" }, { value: "#000000", label: "Black" }, { value: "#ffffff", label: "White" }], sb.color,
        (v) => this._set(() => { sb.color = v; }, "part"), { label: "Scale bar colour" }));
      this._row(host, "Label", this._switch(sb.label, (v) => this._set(() => { sb.label = v; }, "part"), "Scale bar label"));
      this._row(host, "Thickness", this._num(sb.thick, { min: 0.1, max: 5, step: 0.1, unit: "mm", label: "Thickness" }, (v) => this._set(() => { sb.thick = v; }, "part")));
    }
    host.appendChild(reset);
  },
  _inspPart(host, pic, part) {
    const titles = { letter: "Letter", title: "Title", key: "Colour key", scalebar: "Scale bar" };
    const helps = {
      letter: "This picture's panel letter; leave it empty to number the pictures automatically.",
      title: "A line above the picture; it starts as the view's name.",
      key: "The colour key of this view, as the viewer drew it; drag it anywhere, it follows the picture.",
      scalebar: "A bar of a round length in the dataset's units, recomputed whenever the picture is resized or cropped.",
    };
    const back = this._btn("arrow_upward", "Picture", () => { this._sel = [pic.id]; this.render(); }, { cls: "dg-mini", title: "Select the picture" });
    const s = this._sec(host, titles[part], helps[part], { action: back });
    this._row(s, "Show", this._switch(pic[part].on, (v) => this._set(() => { pic[part].on = v; if (!v) this._sel = [pic.id]; }, "part"), titles[part]));
    this._partFields(s, pic, part);
  },

  // ---- text and shapes ------------------------------------------------------------------------------
  _inspText(host, el) {
    const d = this._d;
    const s = this._sec(host, "Text", "Free text: double-click it on the page to type; Enter starts a new line.");
    const ta = document.createElement("textarea");
    ta.className = "dg-input dg-textarea";
    ta.value = el.text;
    ta.rows = 3;
    ta.setAttribute("aria-label", "Text");
    ta.onchange = () => this._set(() => { el.text = ta.value; }, "text");
    s.appendChild(ta);
    this._row(s, "Size", this._num(el.size, { min: 3, max: 72, step: 0.5, unit: "pt", placeholder: String(d.page.textSize), allowEmpty: true, label: "Size" }, (v) => this._set(() => { el.size = v; }, "text")));
    this._row(s, "Style", this._btns([
      this._btn("format_bold", null, () => this._set(() => { el.bold = !el.bold; }, "text"), { pressed: el.bold, title: "Bold" }),
      this._btn("format_italic", null, () => this._set(() => { el.italic = !el.italic; }, "text"), { pressed: el.italic, title: "Italic" }),
    ]));
    this._row(s, "Align", this._seg([{ value: "left", label: "Left", icon: "format_align_left", iconOnly: true },
      { value: "center", label: "Centre", icon: "format_align_center", iconOnly: true }, { value: "right", label: "Right", icon: "format_align_right", iconOnly: true }],
    el.align, (v) => this._set(() => { el.align = v; }, "text"), { label: "Alignment" }));
    this._row(s, "Colour", this._colors(el.color, (c) => this._set(() => { el.color = c || "#000000"; }, "text")));
    this._arrange(host, el);
  },
  _inspShape(host, el) {
    const s = this._sec(host, "Shape", "Arrows, lines, boxes and ellipses point at or outline structures; Shift keeps angles at 45° and boxes square.");
    this._row(s, "Kind", this._seg([{ value: "arrow", label: "Arrow", icon: "north_east", iconOnly: true }, { value: "line", label: "Line", icon: "horizontal_rule", iconOnly: true },
      { value: "rect", label: "Box", icon: "rectangle", iconOnly: true }, { value: "ellipse", label: "Ellipse", icon: "circle", iconOnly: true }], el.shape,
    (v) => this._set(() => { el.shape = v; if (v === "arrow" && el.head === "none") el.head = "end"; if (v !== "arrow") el.head = "none"; }, "shape"), { label: "Kind" }));
    this._row(s, "Colour", this._colors(el.stroke, (c) => this._set(() => { el.stroke = c || "#000000"; }, "shape")));
    this._row(s, "Width", this._num(el.width, { min: 0.05, max: 5, step: 0.05, unit: "mm", label: "Width" }, (v) => this._set(() => { el.width = v; }, "shape")));
    this._row(s, "Dashed", this._switch(el.dash, (v) => this._set(() => { el.dash = v; }, "shape"), "Dashed"));
    if (el.shape === "arrow") {
      this._row(s, "Heads", this._seg([{ value: "end", label: "One" }, { value: "both", label: "Both" }], el.head, (v) => this._set(() => { el.head = v; }, "shape"), { label: "Heads" }));
    }
    if (el.shape === "rect" || el.shape === "ellipse") {
      this._row(s, "Fill", this._colors(el.fill, (c) => this._set(() => { el.fill = c; }, "shape"), { none: true }));
    }
    this._arrange(host, el);
  },
  // Position, size, layers: the same block under every single element.
  _arrange(host, el) {
    const M = DESIGN_MODEL;
    const s = this._sec(host, "Arrange", "Position and size in millimetres from the page's top-left corner.");
    const b = M.box(this._d, el.id, this._measure, M.letterOrder(this._d));
    const grid = document.createElement("div");
    grid.className = "dg-xywh";
    const set = (k) => (v) => this._set(() => {
      if (k === "x") M.move(this._d, [el.id], v - b.x, 0);
      else if (k === "y") M.move(this._d, [el.id], 0, v - b.y);
      else if (el.type === "picture") M.resizePicture(el, k === "w" ? v : v * M.aspect(el), "se");
      else if (el.type === "text") { if (k === "w") el.w = v; }
      else if (k === "w") { el.x2 = el.x1 + Math.sign(el.x2 - el.x1 || 1) * v; } else { el.y2 = el.y1 + Math.sign(el.y2 - el.y1 || 1) * v; }
    }, "geom");
    for (const k of ["x", "y", "w", "h"]) {
      const lab = document.createElement("span");
      lab.className = "dg-xywh-l";
      lab.textContent = k.toUpperCase();
      grid.appendChild(lab);
      grid.appendChild(this._num(b[k], { step: 0.5, unit: "mm", label: k, disabled: el.type === "text" && k === "h" }, set(k)));
    }
    s.appendChild(grid);
    this._row(s, "Layer", this._btns([
      this._btn("flip_to_front", null, () => this.act.raise("front"), { title: "Bring to front" }),
      this._btn("arrow_upward", null, () => this.act.raise("forward"), { title: "Bring forward" }),
      this._btn("arrow_downward", null, () => this.act.raise("backward"), { title: "Send backward" }),
      this._btn("flip_to_back", null, () => this.act.raise("back"), { title: "Send to back" }),
    ]));
    this._row(s, "", this._btns([
      this._btn("content_copy", "Duplicate", () => this.act.duplicate(), { title: `Duplicate (${this._mod()}+D)` }),
      this._btn("delete", "Delete", () => this.act.remove(), { title: "Delete (Del)", cls: "dg-danger" }),
    ]), null, true);
  },
  _inspMulti(host) {
    const M = DESIGN_MODEL;
    const n = this._sel.length;
    let s = this._sec(host, `${n} selected`, "Align or space what is selected; Grid sets the selected pictures out in rows of equal width.");
    const al = (how, icon, title) => this._btn(icon, null, () => this.act.align(how), { title });
    this._row(s, "Align", this._btns([al("left", "align_horizontal_left", "Left edges"), al("hcenter", "align_horizontal_center", "Centres"), al("right", "align_horizontal_right", "Right edges")]));
    this._row(s, "", this._btns([al("top", "align_vertical_top", "Top edges"), al("vcenter", "align_vertical_center", "Middles"), al("bottom", "align_vertical_bottom", "Bottom edges")]));
    this._row(s, "Space", this._btns([
      this._btn("horizontal_distribute", null, () => this.act.distribute("h"), { title: "Equal gaps across", disabled: n < 3 }),
      this._btn("vertical_distribute", null, () => this.act.distribute("v"), { title: "Equal gaps down", disabled: n < 3 }),
    ]));
    const pics = this._sel.filter((id) => !M.partOf(id)).map((id) => M.find(this._d, id)).filter((e) => e && e.type === "picture");
    if (pics.length >= 2) {
      const scaled = pics.filter((p) => M.mmPerUnit(p)).length;
      this._row(s, "Size", this._btns([
        this._btn("width", "Width", () => this.act.match("w"), { title: "Same width as the first selected" }),
        this._btn("height", "Height", () => this.act.match("h"), { title: "Same height as the first selected" }),
        this._btn("straighten", "Scale", () => this.act.match("scale"), { title: "Same scale as the first selected", disabled: scaled < 2 }),
      ]), "Scale gives every picture the first one's scale, so equal lengths in the tissue are equal on the page.");
      s = this._sec(host, "Grid", "Columns of equal width across the page, rows as tall as their tallest picture.");
      this._row(s, "Columns", this._seg([1, 2, 3, 4].map((c) => ({ value: c, label: String(c), title: `${c} column${c === 1 ? "" : "s"}` })), null, (v) => this.act.grid(v), { label: "Columns" }));
    }
    s = this._sec(host, "Selection", null);
    this._row(s, "", this._btns([
      this._btn("content_copy", "Duplicate", () => this.act.duplicate(), { title: `Duplicate (${this._mod()}+D)` }),
      this._btn("delete", "Delete", () => this.act.remove(), { title: "Delete (Del)", cls: "dg-danger" }),
    ]), null, true);
  },

  // ==========================================================================
  // menus
  // ==========================================================================
  _menu(at, items) {
    this._closeMenu();
    const m = document.createElement("div");
    m.className = "dg-menu";
    m.setAttribute("role", "menu");
    for (const it of items) {
      if (it.sep) { const s = document.createElement("div"); s.className = "dg-menu-sep"; m.appendChild(s); continue; }
      if (it.heading) { const h = document.createElement("div"); h.className = "dg-menu-head"; h.textContent = it.heading; m.appendChild(h); continue; }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "dg-menu-item" + (it.on ? " is-on" : "");
      b.setAttribute("role", "menuitem");
      b.disabled = !!it.disabled;
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${it.icon || ""}</span><span class="dg-menu-l"></span>${it.key ? `<kbd>${it.key}</kbd>` : ""}`;
      b.querySelector(".dg-menu-l").textContent = it.label;
      if (it.sub) { const sub = document.createElement("span"); sub.className = "dg-menu-sub"; sub.textContent = it.sub; b.querySelector(".dg-menu-l").appendChild(sub); }
      b.onclick = () => { this._closeMenu(); it.run(); };
      m.appendChild(b);
    }
    document.body.appendChild(m);
    const r = m.getBoundingClientRect();
    const x = Math.min(at.x, window.innerWidth - r.width - 8), y = Math.min(at.y, window.innerHeight - r.height - 8);
    m.style.left = Math.max(8, x) + "px"; m.style.top = Math.max(8, y) + "px";
    this._menuEl = m;
    const first = m.querySelector(".dg-menu-item:not(:disabled)");
    if (first) first.focus();
    this._menuAway = (e) => { if (!m.contains(e.target)) this._closeMenu(); };
    this._menuKey = (e) => {
      if (e.key === "Escape") { e.stopPropagation(); e.preventDefault(); this._closeMenu(); }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        const list = Array.from(m.querySelectorAll(".dg-menu-item:not(:disabled)"));
        const i = list.indexOf(document.activeElement);
        const j = (i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length;
        if (list[j]) list[j].focus();
        e.preventDefault();
      }
    };
    setTimeout(() => { document.addEventListener("pointerdown", this._menuAway, true); }, 0);
    m.addEventListener("keydown", this._menuKey);
  },
  _closeMenu() {
    if (this._menuEl) { this._menuEl.remove(); this._menuEl = null; }
    if (this._menuAway) { document.removeEventListener("pointerdown", this._menuAway, true); this._menuAway = null; }
  },
  _designsMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    const items = [];
    const list = this._designItems();
    // A new figure over unsaved changes asks once, in the menu itself.
    items.push({
      label: this._confirmNew ? "Discard the unsaved changes" : "New figure", icon: this._confirmNew ? "warning" : "note_add",
      run: () => {
        if (this._dirty && this._d.elements.length && !this._confirmNew) { this._confirmNew = true; this._designsMenu(anchor); return; }
        this._confirmNew = false;
        this._d = this._fresh(); this._sel = []; this._crop = null; this._dirty = false; this._seedHistory(); this._writeDraft(true);
        this._fit = true; this._fitZoom(); this.render();
      },
    });
    if (list.length) items.push({ sep: true }, { heading: "Saved in this export" });
    for (const { it, fo } of list) {
      items.push({
        label: it.title, sub: fo.name, icon: "grid_view", on: this._d.itemId === it.id,
        run: () => { this._loadItem(it.id); this._fit = true; this._fitZoom(); this._writeDraft(true); this.render(); },
      });
    }
    this._menu({ x: r.left, y: r.bottom + 6 }, items);
    if (this._confirmNew) { clearTimeout(this._confirmT); this._confirmT = setTimeout(() => { this._confirmNew = false; }, 5000); }
  },
  _saveMenu(anchor) {
    const r = anchor.getBoundingClientRect();
    this._menu({ x: r.left - 160, y: r.bottom + 6 }, [
      { label: "Save", icon: "save", key: `${this._mod()}+S`, run: () => this.act.save(false), disabled: !this._d.elements.length },
      { label: "Save as a new figure", icon: "library_add", run: () => this.act.save(true), disabled: !this._d.elements.length },
      { sep: true },
      { label: "Copy as picture", icon: "content_copy", run: () => this._copyPicture(), disabled: !this._d.elements.length || !(navigator.clipboard && window.ClipboardItem) },
    ]);
  },

  // ==========================================================================
  // saving
  // ==========================================================================
  _say(msg, kind) { if (typeof VIEWER !== "undefined" && typeof VIEWER.toast === "function") VIEWER.toast(msg, kind || "ok", 2600); },
  _setStatus(msg) { this._status = msg || ""; this._renderFoot(); },
  _slug(s) { return (String(s || "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[^A-Za-z0-9]+/, "").replace(/_+$/, "") || "Figure").slice(0, 100); },
  async _write(name, blob) {
    const F = EXPORT_FOLDERS;
    const res = await fetch(F._api(`/save?name=${encodeURIComponent(name)}`), { method: "POST", headers: { "Content-Type": blob.type || "application/octet-stream" }, body: blob });
    let j = null;
    try { j = await res.json(); } catch (_) {}
    if (!res.ok) throw new Error((j && j.error) || `HTTP ${res.status}`);
    return j;
  },
  // The page as a PNG on the clipboard, to paste into slides or a message.
  async _copyPicture() {
    try {
      await this._ensureSources();
      DESIGN_MODEL.fitHeight(this._d, this._measure);
      const png = DESIGN_DRAW.renderPNG(this._d, this._env(true), this._d.page.dpi);
      const blob = await new Promise((res) => png.toBlob(res, "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      this._setStatus(`Copied “${this._d.name}” as a picture`);
      return true;
    } catch (e) {
      this._setStatus("Could not copy: " + ((e && e.message) || e));
      return false;
    }
  },
  async _save(asNew) {
    if (this._saving || !this._d.elements.length) return false;
    const F = EXPORT_FOLDERS, D = DESIGN_DRAW, d = this._d;
    this._endEdit(true);
    this._crop = null;
    this._saving = true;
    this._renderHead();
    this._setStatus("Saving…");
    try {
      await this._ensureSources();
      DESIGN_MODEL.fitHeight(d, this._measure);
      const env = this._env(true);
      const list = D.ops(d, env);
      const png = D.renderPNG(d, env, d.page.dpi);
      const svg = D.toSVG(d, list, d.page.dpi, this._measure);
      const design = JSON.parse(JSON.stringify(d));
      delete design.itemId;
      const spec = {
        kind: "figure", title: d.name, titled: true, image: png, vector: svg,
        recipe: { module: "design", version: DESIGN_MODEL.VERSION, design },
        meta: { size: `${this._fmt(d.page.w)} × ${this._fmt(d.page.h)} mm`, dpi: d.page.dpi, panels: DESIGN_MODEL.pictures(d).length },
        payload: { page: { w: d.page.w, h: d.page.h }, pictures: DESIGN_MODEL.pictures(d).map((p) => ({ item: p.src.item, title: p.src.title })) },
      };
      const built = await EXPORT_ADD.build(spec);
      const folderId = F.folder(d.folderId) ? d.folderId : (F.folder(this._folderId) ? this._folderId : F.activeId());
      if (!asNew && d.itemId && F.findItem(d.itemId)) F.updateItem(d.itemId, built);
      else { const it = F.addItem(folderId, built); if (!it) throw new Error("the export folder is gone"); d.itemId = it.id; d.folderId = folderId; }
      const base = this._slug(d.name);
      const wrote = [];
      let dir = "";
      const P = d.page;
      if (P.formats.png) { const b = await new Promise((res) => png.toBlob(res, "image/png")); const r = await this._write(`${base}.png`, b); wrote.push(r.file); dir = r.dir; }
      if (P.formats.pdf) { const bytes = D.toPDF(d, list, P.dpi, this._measure); const r = await this._write(`${base}.pdf`, new Blob([bytes], { type: "application/pdf" })); wrote.push(r.file); dir = r.dir; }
      if (P.formats.svg) { const r = await this._write(`${base}.svg`, new Blob([svg], { type: "image/svg+xml" })); wrote.push(r.file); dir = r.dir; }
      this._dirty = false;
      this._writeDraft(true);
      const when = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
      this._saved = { files: wrote, dir, when };
      const names = wrote.length > 1 ? `${wrote.slice(0, -1).join(", ")} and ${wrote[wrote.length - 1]}` : wrote[0];
      this._setStatus(wrote.length ? `Saved as ${names} in ${dir} · ${when}` : `Kept in the export as “${d.name}” · ${when}`);
      return true;
    } catch (e) {
      this._setStatus("Could not save: " + ((e && e.message) || e));
      return false;
    } finally {
      this._saving = false;
      if (this._root) this._renderHead();
    }
  },
};
