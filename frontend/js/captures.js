// PointillViz — captures: views kept in memory, and the Export dialog built
// around them.
//
// The camera button has two modes, offered the way the Image and Lasso
// buttons offer theirs — an anchored menu:
//
//   Capture view  (C)  keeps the view on screen: its pixels, exactly as a
//                      screenshot would have saved them, plus what is needed
//                      to annotate it later without the viewer — its legend,
//                      its scale, a title. Nothing is written anywhere; kept
//                      views live in this page until it is reloaded, and
//                      survive opening another dataset, so one figure can
//                      set two specimens side by side.
//   Export…       (S)  opens the dialog screenshot.js owns, with
//                      two panes this file builds around its form: the views
//                      (the one on screen, then every kept one, each ticked in
//                      or out) and a preview of exactly what Save will write.
//
// One view ticked and it is the one on screen: SCREENSHOT saves it, at any
// resolution. Anything else — a kept view, or several —
// is composed here from the kept pixels by captureFigure.js: one view bare,
// several as the panels of a figure.
//
// A kept view is PIXELS, not a recipe for re-rendering. That is what makes it
// trustworthy (it is what was on screen) and what bounds it: a figure cannot
// be sharper than its views were when they were taken, so the Resolution
// choices that would enlarge them are disabled rather than offered.

const PVCaptures = {
  MAX: 24,              // views kept at once
  THUMB_W: 960,         // a kept view's stand-in in the gallery and the preview
  ready: false,
  items: [],            // kept views, in the order a figure takes them
  live: null,           // the view on screen, for as long as the dialog is open
  liveOn: false,        // is it ticked
  cols: null,           // columns asked for; null follows the number of views
  _seq: 0, _busy: false, _raf: 0, _drag: null, _scaleOf: null, _dpiSet: false,
  _wired: false, _ro: null,

  _dlg() { return document.getElementById("capture-dialog"); },
  isOpen() { const d = this._dlg(); return !!d && d.style.display !== "none"; },
  count() { return this.items.length; },

  // The views Save will write, in order: kept ones as they stand in the
  // gallery, then the one on screen.
  views() {
    const out = this.items.filter((it) => it.on);
    if (this.live && this.liveOn) out.push(this.live);
    return out;
  },
  // Is the export exactly "the view on screen"? Then it is SCREENSHOT's.
  liveOnly() {
    return !this.items.some((it) => it.on) && (this.liveOn || !this.live);
  },

  // ============================================================ keeping ====
  // A legend descriptor as plain data, detached from whatever built it: the
  // tab that made it may be gone by the time the view is exported.
  _cloneLegend(d) {
    if (!d || typeof d !== "object") return null;
    const out = { kind: d.kind, title: d.title == null ? "" : String(d.title) };
    if (d.kind === "swatches") {
      out.swatches = (d.swatches || []).map((s) => ({ label: String(s.label == null ? "" : s.label), color: String(s.color || "#888") }));
      if (!out.swatches.length) return null;
    } else if (d.kind === "bar") {
      out.palette = d.palette || "viridis";
      out.range = (d.range && d.range.length === 2) ? [Number(d.range[0]), Number(d.range[1])] : null;
      if (d.label) out.label = String(d.label);
      if (d.scale) out.scale = String(d.scale);
      if (d.unit) out.unit = String(d.unit);
      if (Array.isArray(d.stops)) out.stops = d.stops.map((c) => [c[0] | 0, c[1] | 0, c[2] | 0]);
    } else return null;
    if (Array.isArray(d.extra)) {
      const extra = d.extra.map((e) => this._cloneLegend(e)).filter(Boolean);
      if (extra.length) out.extra = extra;
    }
    return out;
  },

  // What the view shows, for its title: the colouring, or the specimen when
  // nothing is coloured.
  _titleNow() {
    let t = "";
    try { t = String(VIEWER.describePaint() || ""); } catch (_) {}
    if (!t || t === "No colouring" || t === "Custom colouring") t = (VIEWER.meta && (VIEWER.meta.title || VIEWER.meta.name)) || "View";
    return t;
  },

  // The view on screen as a kept view would hold it (nothing is stored here).
  async _snapshot() {
    const cv = VIEWER.deck && VIEWER.deck.canvas;
    if (!cv || !(cv.width > 0 && cv.height > 0)) throw new Error("there is nothing on the canvas yet");
    const canvas = await SCREENSHOT._captureToCanvas(1);
    const cssW = cv.clientWidth || cv.width, cssH = cv.clientHeight || cv.height;
    let legend = null, scale = null;
    try { legend = this._cloneLegend(SCREENSHOT._legendDescriptor()); } catch (_) {}
    try {
      // CSS px per data unit, from the model the scale bar itself is drawn from.
      const m = SCREENSHOT._scaleModelForCurrentView();
      if (m && m.units > 0 && m.barPx > 0) {
        scale = { pxPerUnit: m.barPx / m.units, unit: (VIEWER.meta.spatial && VIEWER.meta.spatial.units) || "", plane: !!m.plane };
      }
    } catch (_) {}
    const meta = VIEWER.meta || {}, base = this._titleNow();
    return { canvas, cssW, cssH, pxW: canvas.width, pxH: canvas.height, bg: SCREENSHOT._viewerBgColor(),
             legend, scale, base, title: base, titled: false,
             dataset: meta.name || "", specimen: meta.title || meta.name || "", time: Date.now() };
  },

  // A view's title is what it shows — and, once the views on hand come from
  // more than one specimen, which specimen. A title nobody has typed is kept
  // in step with that; a typed one is left exactly as typed.
  _retitle() {
    const all = this.items.concat(this.live ? [this.live] : []);
    const mixed = new Set(all.map((v) => v.dataset)).size > 1;
    for (const v of all) {
      if (!v.titled) v.title = (mixed && v.specimen && v.specimen !== v.base) ? `${v.base} · ${v.specimen}` : v.base;
    }
  },

  _thumb(src) {
    const s = Math.min(1, this.THUMB_W / src.width);
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(src.width * s));
    c.height = Math.max(1, Math.round(src.height * s));
    const x = c.getContext("2d");
    x.imageSmoothingQuality = "high";
    x.drawImage(src, 0, 0, c.width, c.height);
    return c;
  },

  _keep(v) {
    // Its own stand-in, always: a canvas element lives in one place, and the
    // view on screen keeps the one its tile shows.
    const item = Object.assign({}, v, { id: "k" + (++this._seq), on: true, thumb: this._thumb(v.canvas), blob: null });
    // Kept as a PNG, not as a canvas: a canvas costs four bytes a pixel for as
    // long as it lives, and two dozen views at 4K would be a gigabyte.
    const full = item.canvas;
    full.toBlob((b) => { if (b) { item.blob = b; item.canvas = null; } }, "image/png");
    this.items.push(item);
    this._retitle();
    this._syncButton(true);
    return item;
  },

  /** Keep the view on screen. Resolves with the kept view, or null. */
  async capture() {
    if (this._busy) return null;
    if (typeof isViewerActive === "function" && !isViewerActive()) return null;
    if (this.isOpen()) return this.keepLive();
    if (this.items.length >= this.MAX) {
      this._say(`${this.MAX} views are kept already — discard one in Export to keep another`, "err");
      return null;
    }
    this._busy = true;
    try {
      const item = this._keep(await this._snapshot());
      this._flash();
      // The kept view also lands in the active export folder as a view item
      // (exportAdd.js): pixels, legend, scale and where the camera stood.
      if (typeof EXPORT_ADD !== "undefined" && typeof EXPORT_FOLDERS !== "undefined" && EXPORT_FOLDERS.isLoaded()) {
        EXPORT_ADD.addView(item).catch((e) => console.warn("[captures] could not add the view to the export", e));
        const fo = EXPORT_FOLDERS.active();
        this._say(`View ${this.items.length} kept · ${item.title}${fo ? ` · added to ${fo.name}` : ""}`, "ok");
      } else {
        this._say(`View ${this.items.length} kept · ${item.title}`, "ok");
      }
      return item;
    } catch (e) {
      this._say("Could not capture this view: " + ((e && e.message) || e), "err");
      return null;
    } finally {
      this._busy = false;
    }
  },

  // From inside the dialog: the view on screen becomes a kept one, and takes
  // its place in the export.
  keepLive() {
    if (!this.live) return null;
    if (this.items.length >= this.MAX) {
      SCREENSHOT._setStatus(`${this.MAX} views are kept already. Discard one to keep another.`);
      return null;
    }
    const item = this._keep(this.live);
    this.liveOn = false;
    this.refresh();
    this._focusTile(item.id);
    return item;
  },

  discard(id) {
    const i = this.items.findIndex((it) => it.id === id);
    if (i < 0) return;
    const [gone] = this.items.splice(i, 1);
    this._retitle();
    this._syncButton();
    if (this.isOpen()) {
      if (!this.views().length && this.live) this.liveOn = true;
      this.refresh();
      this._focusTile((this.items[Math.min(i, this.items.length - 1)] || { id: "live" }).id);
    }
    this._undo(`Discarded “${gone.title}”`, () => {
      this.items.splice(Math.min(i, this.items.length), 0, gone);
      this._retitle();
      this._syncButton();
      if (this.isOpen()) this.refresh();
    });
  },

  clear() {
    if (!this.items.length) return;
    const all = this.items.slice();
    this.items = [];
    this._retitle();
    this._syncButton();
    if (this.isOpen()) { if (this.live) this.liveOn = true; this.refresh(); }
    this._undo(`Discarded ${all.length} kept view${all.length === 1 ? "" : "s"}`, () => {
      this.items = all.concat(this.items);
      this._retitle();
      this._syncButton();
      if (this.isOpen()) this.refresh();
    });
  },

  // Move a kept view next to another (before it, or after).
  move(id, targetId, after) {
    const from = this.items.findIndex((it) => it.id === id);
    if (from < 0 || id === targetId) return false;
    const [it] = this.items.splice(from, 1);
    let to = this.items.findIndex((x) => x.id === targetId);
    if (to < 0) to = after ? this.items.length - 1 : 0;
    this.items.splice(after ? to + 1 : to, 0, it);
    return true;
  },
  // One place earlier or later (the keyboard's way to reorder).
  nudge(id, dir) {
    const i = this.items.findIndex((it) => it.id === id), j = i + dir;
    if (i < 0 || j < 0 || j >= this.items.length) return false;
    const [it] = this.items.splice(i, 1);
    this.items.splice(j, 0, it);
    return true;
  },

  // ---- feedback -----------------------------------------------------------
  _say(msg, kind) {
    if (typeof VIEWER !== "undefined" && typeof VIEWER.toast === "function") VIEWER.toast(msg, kind || "ok", 2200);
  },
  // An offer to take a discard back. Once only: a toast is still on screen for
  // a moment after its button is pressed, and a second press must not put the
  // view back twice.
  _undo(msg, restore) {
    if (typeof toast !== "function") return;
    let done = false;
    toast(msg, undefined, { label: "Undo", onClick: () => { if (!done) { done = true; restore(); } } });
  },
  _flash() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return;
    wrap.classList.remove("cap-flash");
    void wrap.offsetWidth;                     // restart the animation on a second capture
    wrap.classList.add("cap-flash");
    clearTimeout(this._flashT);
    this._flashT = setTimeout(() => wrap.classList.remove("cap-flash"), 600);
  },

  // ============================================================= button ====
  _syncButton(bump) {
    const btn = document.getElementById("btn-screenshot");
    if (!btn) return;
    const n = this.items.length;
    const badge = btn.querySelector(".cap-count");
    if (badge) {
      badge.hidden = n === 0;
      badge.textContent = n ? String(n) : "";
      if (bump) { badge.classList.remove("bump"); void badge.offsetWidth; badge.classList.add("bump"); }
    }
    btn.title = n
      ? `${n} view${n === 1 ? "" : "s"} kept — capture another (C) or open the export (S)`
      : "Capture views (C) and open the export (S) · Shift+S quick PNG";
    btn.setAttribute("aria-label", n ? `Capture and export, ${n} view${n === 1 ? "" : "s"} kept` : "Capture and export");
    const note = document.querySelector("#capture-menu .pv-menu-note");
    if (note) note.textContent = n ? `${n} kept` : "";
  },

  _wireMenu() {
    const btn = document.getElementById("btn-screenshot"), menu = document.getElementById("capture-menu");
    if (!btn || !menu) return false;
    const canMenu = typeof VIEWER !== "undefined" && typeof VIEWER._toggleHeaderMenu === "function";
    btn.onclick = (e) => {
      e.preventDefault();
      if (canMenu) VIEWER._toggleHeaderMenu("capture-menu", "btn-screenshot"); else SCREENSHOT.open();
    };
    const close = (focus) => { if (canMenu) VIEWER.closeHeaderMenus(focus ? "btn-screenshot" : undefined); };
    menu.querySelector('[data-act="capture"]').onclick = () => { close(true); this.capture(); };
    // The Export sheet (dataexport.js) is where kept views land; the figure
    // dialog this file builds stays reachable for views kept in memory.
    const openExport = menu.querySelector('[data-act="open-export"]');
    if (openExport) openExport.onclick = () => {
      close(false);
      if (typeof DATA_EXPORT !== "undefined" && DATA_EXPORT.open()) return;
      SCREENSHOT.open();
    };
    menu.querySelector('[data-act="export"]').onclick = () => { close(false); SCREENSHOT.open(); };
    if (canMenu && typeof VIEWER._wireMenuKeys === "function") VIEWER._wireMenuKeys(menu);
    return true;
  },

  // ============================================================= dialog ====
  onDialogOpen() {
    this._wireDialog();
    this.live = null;
    this._scaleOf = null;
    const settle = () => {
      if (!this.isOpen()) return;
      // What is ticked on arrival: the kept views if any are, else the view on
      // screen — a plain screenshot.
      this.liveOn = !!this.live && !this.items.some((it) => it.on);
      this.refresh();
    };
    this._snapshot().then((v) => {
      this.live = Object.assign(v, { id: "live", thumb: this._thumb(v.canvas) });
      this._retitle();
      settle();
    }, settle);
  },

  onDialogClose() {
    cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.live = null;                         // its full-size canvas goes with it
    this._retitle();
    const dlg = this._dlg();
    const tiles = dlg && dlg.querySelector(".cap-tiles");
    if (tiles) tiles.textContent = "";
  },

  refresh() {
    this._renderRoll();
    this._syncForm();
    this._schedulePreview();
  },

  // ---- the views ----------------------------------------------------------
  _labelsMode() {
    const d = this._dlg();
    return (d && d.querySelector("[name='capture-labels']:checked") || {}).value || "lower";
  },
  // What each ticked view's tile shows: its letter in the figure (its number
  // when the figure carries no letters), or a tick when it is exported alone.
  _tags() {
    const vs = this.views(), mode = this._labelsMode(), tags = new Map();
    vs.forEach((v, k) => tags.set(v.id, vs.length === 1 ? null
      : PVFigure.labelFor(k, mode === "none" ? "number" : mode)));
    return tags;
  },

  _renderRoll() {
    const dlg = this._dlg(), list = dlg && dlg.querySelector(".cap-tiles");
    if (!list) return;
    list.textContent = "";
    const all = this.items.concat(this.live ? [this.live] : []);
    for (const v of all) list.appendChild(this._tile(v));
    this._syncTiles();
  },

  _tile(v) {
    const live = v.id === "live";
    const li = document.createElement("li");
    li.className = "cap-tile" + (live ? " is-live" : "");
    li.dataset.id = v.id;

    // The picture is the switch. A div with the checkbox role rather than a
    // <button>: it is also what is dragged to reorder, and a button cannot be
    // dragged in every browser. Space and Enter are handled in _tileKey.
    const pick = document.createElement("div");
    pick.className = "cap-tile-pick";
    pick.setAttribute("role", "checkbox");
    pick.tabIndex = 0;
    pick.style.setProperty("--cap-ground", v.bg || "");
    pick.appendChild(v.thumb);
    const tag = document.createElement("span");
    tag.className = "cap-tile-tag";
    tag.setAttribute("aria-hidden", "true");
    pick.appendChild(tag);
    if (live) {
      const now = document.createElement("span");
      now.className = "cap-tile-now";
      now.textContent = "On screen";
      pick.appendChild(now);
    } else {
      pick.draggable = true;
    }
    pick.addEventListener("click", (e) => this._toggle(v.id, e.altKey));
    pick.addEventListener("keydown", (e) => this._tileKey(e, v.id));
    li.appendChild(pick);

    const act = document.createElement("button");
    act.type = "button";
    if (live) {
      act.className = "btn-mini cap-tile-keep";
      act.title = "Keep this view (C)";
      act.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">add_a_photo</span><span>Keep</span>';
      act.addEventListener("click", () => this.keepLive());
    } else {
      act.className = "btn-mini cap-tile-x";
      act.title = "Discard this view";
      act.setAttribute("aria-label", "Discard this view");
      act.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">close</span>';
      act.addEventListener("click", () => this.discard(v.id));
    }
    li.appendChild(act);

    const title = document.createElement("input");
    title.type = "text";
    title.className = "cap-tile-title";
    title.value = v.title;
    title.spellcheck = false;
    title.autocomplete = "off";
    title.setAttribute("aria-label", "Title of this view");
    title.addEventListener("input", () => {
      v.title = title.value;
      v.titled = true;
      this._syncTiles();
      this._syncForm();
      this._schedulePreview();
    });
    // Enter commits the title; it must not reach the dialog's "Enter saves".
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); title.blur(); }
      else if (e.key !== "Escape") e.stopPropagation();
    });
    li.appendChild(title);

    const meta = document.createElement("span");
    meta.className = "cap-tile-meta";
    const t = new Date(v.time);
    const clock = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
    meta.textContent = live ? (v.specimen || "") : `${clock} · ${v.specimen || ""}`;
    meta.title = meta.textContent;
    li.appendChild(meta);

    if (!live) {
      pick.addEventListener("dragstart", (e) => {
        this._drag = v.id;
        li.classList.add("is-dragging");
        try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", v.id); } catch (_) {}
      });
      pick.addEventListener("dragend", () => this._dragEnd());
      li.addEventListener("dragover", (e) => {
        if (!this._drag || this._drag === v.id) return;
        e.preventDefault();
        const r = li.getBoundingClientRect(), after = e.clientX > r.left + r.width / 2;
        li.classList.toggle("drop-after", after);
        li.classList.toggle("drop-before", !after);
      });
      li.addEventListener("dragleave", () => li.classList.remove("drop-before", "drop-after"));
      li.addEventListener("drop", (e) => {
        if (!this._drag) return;
        e.preventDefault();
        const moved = this.move(this._drag, v.id, li.classList.contains("drop-after"));
        const id = this._drag;
        this._dragEnd();
        if (moved) { this.refresh(); this._focusTile(id); }
      });
    }
    return li;
  },

  _dragEnd() {
    this._drag = null;
    const dlg = this._dlg();
    if (dlg) dlg.querySelectorAll(".cap-tile").forEach((el) => el.classList.remove("is-dragging", "drop-before", "drop-after"));
  },

  // Classes, letters and names follow the model without rebuilding a tile —
  // a title being typed keeps its caret.
  _syncTiles() {
    const dlg = this._dlg();
    if (!dlg) return;
    const tags = this._tags();
    for (const li of dlg.querySelectorAll(".cap-tile")) {
      const id = li.dataset.id;
      const v = id === "live" ? this.live : this.items.find((it) => it.id === id);
      if (!v) continue;
      const on = id === "live" ? this.liveOn : v.on;
      li.classList.toggle("is-on", on);
      const pick = li.querySelector(".cap-tile-pick"), tag = li.querySelector(".cap-tile-tag");
      const label = tags.get(id);
      pick.setAttribute("aria-checked", on ? "true" : "false");
      pick.setAttribute("aria-label", `${v.title || "View"}${id === "live" ? ", on screen" : ""} — ${
        !on ? "not in the export" : label ? `panel ${label}` : "in the export"}`);
      if (on && label) tag.textContent = label;
      else if (on) tag.innerHTML = '<span class="material-symbols-outlined">check</span>';
      else tag.textContent = "";
    }
    const total = this.items.length + (this.live ? 1 : 0), n = this.views().length;
    const count = dlg.querySelector(".cap-roll-count");
    if (count) count.textContent = total ? `${n} of ${total}` : "";
    const none = dlg.querySelector(".cap-none"), all = dlg.querySelector(".cap-all"), clear = dlg.querySelector(".cap-clear");
    if (all) all.disabled = n === total;
    if (none) none.disabled = n === 0;
    if (clear) clear.disabled = this.items.length === 0;
    const hint = dlg.querySelector(".cap-roll-hint");
    if (hint) {
      hint.innerHTML = this.items.length
        ? "Drag a view to reorder it. Alt-click one to export it alone. Kept views last until the page is reloaded."
        : "<b>Capture view</b> <kbd>C</kbd> keeps the view on screen. Keep a few, and they are exported together as the panels of one figure.";
    }
  },

  _toggle(id, solo) {
    const set = (vid, on) => { if (vid === "live") this.liveOn = on; else { const it = this.items.find((x) => x.id === vid); if (it) it.on = on; } };
    if (solo) {
      for (const it of this.items) it.on = false;
      this.liveOn = false;
      set(id, true);
    } else {
      const now = id === "live" ? this.liveOn : (this.items.find((x) => x.id === id) || {}).on;
      set(id, !now);
    }
    this._syncTiles();
    this._syncForm();
    this._schedulePreview();
  },

  _tileKey(e, id) {
    // Space or Enter ticks, as on any checkbox (and Enter must not reach the
    // dialog's "Enter saves").
    if ((e.key === " " || e.key === "Enter") && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault(); e.stopPropagation();
      this._toggle(id, false);
      return;
    }
    if (id === "live") return;
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); e.stopPropagation(); this.discard(id); return; }
    if (!e.altKey) return;
    const dir = (e.key === "ArrowLeft" || e.key === "ArrowUp") ? -1 : (e.key === "ArrowRight" || e.key === "ArrowDown") ? 1 : 0;
    if (!dir) return;
    e.preventDefault(); e.stopPropagation();
    if (this.nudge(id, dir)) { this.refresh(); this._focusTile(id); }
  },

  _focusTile(id) {
    const dlg = this._dlg();
    const li = dlg && Array.from(dlg.querySelectorAll(".cap-tile")).find((el) => el.dataset.id === id);
    const pick = li && li.querySelector(".cap-tile-pick");
    if (pick) pick.focus();
  },

  // ---- the form -----------------------------------------------------------
  _columns(n) { return Math.min(n, Math.max(1, this.cols || PVFigure.autoColumns(n))); },

  _measure() {
    if (!this._mctx) this._mctx = document.createElement("canvas").getContext("2d");
    const m = this._mctx, sans = EXPORTPANEL.theme().sans;
    return (text, fontPx) => { m.font = `${fontPx}px ${sans}`; return m.measureText(String(text)).width; };
  },

  // The layout Save would write for what is ticked now.
  _layout(form) {
    const views = this.views();
    if (!views.length) return null;
    const f = form || SCREENSHOT._readForm();
    return PVFigure.layout(views, {
      columns: this._columns(views.length), gap: f.gap, labels: f.labels, titles: f.titles,
      legend: f.legend, legendSize: f.legendSize, scale: f.scale,
      scaleUnits: f.scale ? f.scaleUnits : null, measureText: this._measure(),
    });
  },
  // Output px per logical px at resolution choice `m` (1, 2, 4, 8 or "max").
  // One view: `m` times the density it was taken at — 1× is its own pixels, as
  // for a screenshot. A figure: `m` itself — its grid is PVFigure.FIG_W
  // logical px wide on every screen, so the same figure is the same file
  // wherever it is made. "max" is the most the kept pixels hold.
  _factor(L, views, m) {
    if (m === "max") return L.maxFactor;
    return L.single ? (views[0].pxW / views[0].cssW) * m : m;
  },
  // The largest numeric `m` that enlarges no kept pixel.
  _limit(L) { return L.single ? 1 : L.maxFactor; },
  // Is "Max" worth offering — i.e. is it not one of the numbered choices?
  _maxIsOwn(L) {
    if (L.single) return false;
    return ![1, 2, 4, 8].some((k) => Math.abs(L.maxFactor - k) < 0.02 * k);
  },

  _syncForm() {
    const dlg = this._dlg();
    if (!dlg) return;
    const S = SCREENSHOT, views = this.views(), n = views.length;
    const liveOnly = this.liveOnly(), figure = n >= 2;
    dlg.querySelectorAll(".capture-figure-row").forEach((r) => { r.hidden = !figure; });

    // Columns.
    const cols = figure ? this._columns(n) : 1;
    const out = dlg.querySelector(".cap-cols-value");
    if (out) out.textContent = String(cols);
    const dec = dlg.querySelector(".cap-cols-dec"), inc = dlg.querySelector(".cap-cols-inc");
    if (dec) dec.disabled = cols <= 1;
    if (inc) inc.disabled = cols >= n;

    // Legend and scale bar: offered when a ticked view has one.
    S._setToggle(".capture-legend", liveOnly ? !!S._legendDescriptor() : views.some((v) => PVFigure.legendsOf(v).length > 0));
    S._setToggle(".capture-scalebar", liveOnly ? !!S._canScale() : views.some((v) => !!v.scale));
    const legendRow = dlg.querySelector(".capture-legend-row");
    if (legendRow) legendRow.classList.toggle("disabled", !!dlg.querySelector(".capture-legend").disabled);

    // One view: its bar's length can be typed. A figure gives every panel a
    // round length of its own, so there is no single number to ask for.
    const scaleRow = dlg.querySelector(".capture-scale-row");
    if (scaleRow) scaleRow.classList.toggle("is-per-panel", figure);
    const one = n === 1 ? views[0] : null;
    if ((one ? one.id : null) !== this._scaleOf) {
      this._scaleOf = one ? one.id : null;
      if (one) this._autoScale(one);
    }
    S._syncScaleControlState();

    // Resolution: every choice for the view on screen (it is rendered again);
    // for kept pixels, the ones that do not enlarge them, and "Max" — exactly
    // what they hold — when that is not already one of the numbers.
    const L = n ? this._layout() : null;
    const kept = !liveOnly && !!L;
    const limit = kept ? this._limit(L) * 1.001 : Infinity;
    const radios = Array.from(dlg.querySelectorAll("[name='capture-dpi']"));
    const maxOwn = kept && this._maxIsOwn(L);
    for (const r of radios) {
      const isMax = r.value === "max", lab = r.closest("label");
      const ok = isMax ? maxOwn : +r.value <= limit;
      r.disabled = !ok;
      if (!lab) continue;
      if (isMax) {
        lab.hidden = !ok;
        const text = lab.querySelector(".capture-dpi-max-text");
        if (text && ok) text.textContent = `Max · ${+L.maxFactor.toFixed(2)}×`;
        lab.title = ok ? "Every pixel the kept views hold, and no more" : "";
      } else {
        // With "Max" on the row the limit is stated; the numbers past it would
        // only be greyed-out noise beside it. Without it they stay, disabled,
        // because then they are what says there is a limit.
        lab.hidden = !ok && maxOwn;
        lab.classList.toggle("disabled", !ok);
        lab.title = ok ? "" : "The kept views do not hold this much detail.";
      }
    }
    const usable = radios.filter((r) => !r.disabled);
    const byValue = (v) => usable.find((r) => r.value === String(v));
    let chosen = radios.find((r) => r.checked);
    if (!this._dpiSet && usable.length) {
      // Nobody chose. A screenshot at 1×; a figure at all its views hold, or at
      // 2× when that is a great deal (a dense screen, many columns).
      chosen = !figure ? byValue(1)
        : (byValue("max") && L.maxFactor <= 3) ? byValue("max")
        : (byValue(2) || byValue("max") || byValue(1));
    } else if (!chosen || chosen.disabled) {
      chosen = byValue("max") || usable.filter((r) => r.value !== "max").pop();
    }
    if (chosen) chosen.checked = true;
    const shape = dlg.querySelector(".cap-grid-shape");
    if (shape) shape.textContent = L && !L.single ? `${L.cols} × ${L.rows}` : "";

    // Filename, until the user has typed one.
    const fn = dlg.querySelector(".capture-filename");
    if (fn && !fn.dataset.userEdited) fn.value = liveOnly ? S._defaultFilename() : this._defaultName(views);

    const ok = dlg.querySelector(".capture-ok");
    if (ok) { ok.disabled = n === 0; ok.textContent = figure ? "Save figure" : "Save"; }
  },

  // The length an untouched scale bar would have on this view.
  _autoScale(view) {
    const dlg = this._dlg(), S = SCREENSHOT;
    if (view === this.live) { S._setAutoScaleValue(); return; }
    const input = dlg.querySelector(".capture-scale-value"), unit = dlg.querySelector(".capture-scale-unit");
    const L = PVFigure.layout([view], {});
    const m = L && PVFigure.scaleFor(L.panels[0], 1);
    if (unit) unit.textContent = (view.scale && view.scale.unit) || "";
    if (input) input.value = m ? S._formatScaleInput(m.units) : "";
  },

  _defaultName(views) {
    const sets = Array.from(new Set(views.map((v) => v.dataset).filter(Boolean)));
    const base = sets.length === 1 ? sets[0] : "pointillviz";
    if (views.length !== 1) return `${base}_figure`;
    const slug = String(views[0].title || "").trim().replace(/[^\w.-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
    return slug ? `${base}_${slug}` : base;
  },

  // ---- the preview --------------------------------------------------------
  _schedulePreview() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => { this._raf = 0; this._drawPreview(); });
  },

  _drawPreview() {
    const dlg = this._dlg();
    if (!dlg || !this.isOpen()) return;
    const fig = dlg.querySelector(".cap-preview"), cv = dlg.querySelector(".cap-preview-canvas"), cap = dlg.querySelector(".cap-preview-meta");
    if (!fig || !cv) return;
    const views = this.views();
    const form = SCREENSHOT._readForm();
    const L = views.length ? this._layout(form) : null;
    if (!L) {
      cv.hidden = true;
      if (cap) { cap.textContent = "Nothing is ticked — tick a view to export it"; cap.classList.remove("warn"); }
      return;
    }
    cv.hidden = false;
    // Fit the sheet into the stage: the figure's own shape, never enlarged.
    const cs = getComputedStyle(fig);
    const availW = fig.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - 2;
    const availH = fig.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)
      - (cap ? cap.offsetHeight : 0) - (parseFloat(cs.rowGap) || 0) - 2;
    const s = Math.max(0.02, Math.min(1, availW / L.W, availH / L.H));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const size = PVFigure.outSize(L, s * dpr);
    cv.width = size.w; cv.height = size.h;
    cv.style.width = `${Math.round(size.w / dpr)}px`;
    cv.style.height = `${Math.round(size.h / dpr)}px`;
    PVFigure.draw(cv.getContext("2d"), L, views.map((v) => v.canvas || v.thumb), { factor: s * dpr, theme: EXPORTPANEL.theme(L.light) });

    if (cap) {
      const out = PVFigure.outSize(L, this._factor(L, views, form.dpi));
      const dims = `${out.w.toLocaleString("en-US")} × ${out.h.toLocaleString("en-US")} px`;
      cap.classList.toggle("warn", !out.ok);
      cap.textContent = !out.ok ? `${dims} is more than this browser can draw — choose a lower resolution`
        : L.single ? dims
        : `${L.n} views · ${L.cols} × ${L.rows} · ${dims}`;
    }
  },

  // ============================================================== export ====
  // A kept view's pixels at full size: still a canvas for the first moments
  // after it was taken, a decoded PNG after that.
  async _source(v) {
    if (v.canvas) return { image: v.canvas, close: null };
    if (v.blob && typeof createImageBitmap === "function") {
      const bmp = await createImageBitmap(v.blob);
      return { image: bmp, close: () => { try { bmp.close(); } catch (_) {} } };
    }
    return { image: v.thumb, close: null };
  },

  /** Compose what is ticked and hand SCREENSHOT a URL to download. */
  async run(form, status) {
    const say = status || (() => {});
    const fail = (code, msg) => { const e = new Error(msg); e.code = code; return e; };
    const views = this.views();
    if (!views.length) throw fail("capture-empty", "Tick a view to export it.");
    const L = this._layout(form);
    // A numbered choice past what the views hold cannot be ticked, but a form
    // can still say it (a script, a stale radio): it becomes "max".
    const m = (form.dpi === "max" || !(form.dpi <= this._limit(L) * 1.001)) ? (L.single ? 1 : "max") : form.dpi;
    const factor = this._factor(L, views, m);
    if (L.single && form.scale && views[0].scale) {
      if (!(Number.isFinite(form.scaleUnits) && form.scaleUnits > 0)) throw fail("capture-scale-invalid", "Enter a scale bar length greater than zero.");
      if (!PVFigure.scaleFor(L.panels[0], factor, form.scaleUnits)) {
        throw fail("capture-scale-invalid", `${form.scaleUnits} ${views[0].scale.unit || "units"} does not fit in this view. Use a smaller scale bar length.`);
      }
    }
    const size = PVFigure.outSize(L, factor);
    if (!size.ok) {
      const safe = [8, 4, 2, 1].find((k) => this._factor(L, views, k) < factor && PVFigure.outSize(L, this._factor(L, views, k)).ok);
      throw fail("capture-too-large", `${size.w}×${size.h} px is too large for this browser.${safe ? ` Try ${safe}×.` : ""}`);
    }
    say(L.single ? "Composing…" : `Composing ${L.n} views…`);
    const out = document.createElement("canvas");
    out.width = size.w; out.height = size.h;
    const sources = await Promise.all(views.map((v) => this._source(v)));
    try {
      PVFigure.draw(out.getContext("2d"), L, sources.map((s) => s.image), { factor, theme: EXPORTPANEL.theme(L.light) });
    } finally {
      for (const s of sources) if (s.close) s.close();
    }
    if (form.fmt === "png") {
      const blob = await new Promise((res, rej) => out.toBlob((b) => b ? res(b) : rej(new Error("the browser could not encode the image")), "image/png"));
      return { url: URL.createObjectURL(blob), ext: "png" };
    }
    const composed = out.toDataURL("image/png");
    if (form.fmt === "svg") { say("Encoding SVG…"); return { url: await SCREENSHOT._wrapSVG(composed, {}), ext: "svg" }; }
    if (form.fmt === "pdf") { say("Wrapping PDF…"); return { url: await SCREENSHOT._wrapPDF(composed, { tight: !L.single }), ext: "pdf" }; }
    throw new Error("Unknown format: " + form.fmt);
  },

  // ============================================================== wiring ====
  _wireDialog() {
    const dlg = this._dlg();
    if (!dlg || this._wired) return;
    this._wired = true;
    const on = (sel, ev, fn) => dlg.querySelectorAll(sel).forEach((el) => el.addEventListener(ev, fn));
    const redraw = () => { this._syncTiles(); this._syncForm(); this._schedulePreview(); };

    on(".cap-all", "click", () => { for (const it of this.items) it.on = true; if (this.live) this.liveOn = true; redraw(); });
    on(".cap-none", "click", () => { for (const it of this.items) it.on = false; this.liveOn = false; redraw(); });
    on(".cap-clear", "click", () => this.clear());
    on(".cap-cols-dec", "click", () => { this.cols = Math.max(1, this._columns(this.views().length) - 1); redraw(); });
    on(".cap-cols-inc", "click", () => { const n = this.views().length; this.cols = Math.min(n, this._columns(n) + 1); redraw(); });
    on("[name='capture-dpi']", "change", () => { this._dpiSet = true; });
    // Anything in the form that changes the picture redraws it.
    on(".capture-body input", "change", redraw);
    on(".capture-scale-value", "input", () => this._schedulePreview());
    on(".capture-scale-auto", "click", () => {
      // SCREENSHOT's own handler has just filled in the view on screen's length;
      // a kept view has its own.
      const vs = this.views();
      if (vs.length === 1 && vs[0] !== this.live) this._autoScale(vs[0]);
      this._schedulePreview();
    });
    // C keeps the view on screen from here too (but not while typing).
    dlg.addEventListener("keydown", (e) => {
      if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat
          && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) {
        e.preventDefault(); e.stopPropagation();
        this.keepLive();
      }
    });
    if (typeof ResizeObserver !== "undefined") {
      const fig = dlg.querySelector(".cap-preview");
      if (fig) { this._ro = new ResizeObserver(() => { if (this.isOpen()) this._schedulePreview(); }); this._ro.observe(fig); }
    }
  },

  init() {
    if (this.ready || typeof document === "undefined") return;
    if (typeof SCREENSHOT === "undefined" || typeof PVFigure === "undefined" || typeof EXPORTPANEL === "undefined") return;
    if (!this._wireMenu()) return;
    this.ready = true;
    this._syncButton();
  },
};

PVCaptures.init();
if (typeof window !== "undefined") window.PVCaptures = PVCaptures;
if (typeof module !== "undefined" && module.exports) module.exports = PVCaptures;
