// PointillViz — "+": putting what a module holds into the active export folder.
//
// THE ONE BUTTON. Beside a plot, a result or a selection sits the same small
// button everywhere (library_add; filled with a tick while the current result
// is already in the active folder). It is built here, so no module invents its
// own; a module only says what it has — a provider id, a title, the canvas it
// drew — and when that changes (a key). Click puts the thing into the active
// folder as an ITEM and opens the Export sheet on it (per the user's
// preferences); click again takes it out.
//
// FROZEN ON THE WAY IN. An item carries its numbers and pixels itself, as
// assets on the server (exportFolders.js), so the export never reaches back
// into a module and never recomputes. Per-cell columns are written as typed
// arrays (one asset each), tables and geometry as JSON, pictures as PNG. The
// item's `payload` describes every asset — name, dtype, length, categories —
// and that is what the writer on the server reads.
//
// RECIPES. An item carries the `recipe` its module hands over, which the
// frame uses to reopen it; an item without one is kept as it was made and
// cannot be reopened.
//
// STALE. sync() compares every button's current key with the items of that
// provider: an item whose key no longer matches is marked stale ("the result
// this was taken from has changed"), one that matches again is fresh.
const EXPORT_ADD = {
  _buttons: new Set(),
  _syncing: false,
  _busy: new WeakSet(),

  // ---- the button --------------------------------------------------------------
  // spec: {
  //   provider   registry provider id this button speaks for (stale marking)
  //   key()      a string naming the CURRENT result, or null when there is none
  //   spec()     the build spec (see build) for what is on screen now — with
  //              its `recipe`, so the item can be reopened in the frame
  //   add()      optional: builds and adds the item itself instead of spec()
  //   label      tooltip
  //   compact    icon only (default); false adds the word "Export"
  // }
  create(spec) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "btn-mini pv-add-btn";
    el.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">library_add</span>`
                 + (spec.compact === false ? `<span class="pv-add-label">Export</span>` : "");
    return this.attach(el, spec);
  },

  attach(el, spec) {
    if (!el) return null;
    el.classList.add("pv-add-btn");
    const entry = { el, spec };
    el.onclick = (e) => { e.preventDefault(); e.stopPropagation(); this._click(entry); };
    // A "+" often sits in a panel's title bar, which starts a drag on
    // pointerdown and captures the pointer — the click would then land on the
    // title bar, never on the button. Pressing the "+" is never a drag.
    if (!el._pvAddGuard) {
      el._pvAddGuard = true;
      for (const t of ["pointerdown", "mousedown", "touchstart"]) el.addEventListener(t, (e) => e.stopPropagation());
    }
    this._buttons.add(entry);
    this._syncOne(entry);
    return el;
  },

  async _click(entry) {
    const { el, spec } = entry;
    if (this._busy.has(el)) return;
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) {
      this._say("Open a dataset first.", "warn");
      return;
    }
    // While the frame edits an item of this very module, "+" means "this is
    // the item now" — the same thing Done does.
    if (typeof EXPORT_FRAME !== "undefined" && EXPORT_FRAME.isOpen()) {
      const editing = EXPORT_FRAME.item();
      if (editing && editing.meta && spec.provider && editing.meta.provider === spec.provider) {
        await EXPORT_FRAME.done();
        return;
      }
    }
    const key = this._key(spec);
    const hit = key ? this._itemFor(key) : null;
    // A button with choices (which pathways, say) opens them instead of
    // adding straight away; each entry adds on its own.
    if (typeof spec.menu === "function") {
      const entries = spec.menu({ inFolder: !!hit, item: hit });
      if (entries && entries.length) { this.menu(el, entries); return; }
    }
    if (hit) {
      // In the folder already: the second click takes it out, with Undo.
      if (typeof EXPORT_SHEET !== "undefined") EXPORT_SHEET._remove(hit.id);
      else EXPORT_FOLDERS.removeItem(hit.id);
      return;
    }
    this._busy.add(el);
    el.classList.add("is-busy");
    try {
      if (typeof spec.add === "function") await spec.add();
      else await this.add(await spec.spec());
    } catch (e) {
      console.error("[export] add failed", e);
      this._say("Could not add this to the export: " + ((e && e.message) || e), "err");
    } finally {
      this._busy.delete(el);
      el.classList.remove("is-busy");
      this.sync();
    }
  },

  _key(spec) {
    try { return spec.key ? (spec.key() || null) : null; } catch (_) { return null; }
  },

  // ---- a small anchored menu, for buttons with choices ----------------------------
  // entries: [{ label, sub, icon, disabled, run }] or { sep: true } / { heading }.
  _menuEl: null,
  menu(anchor, entries) {
    this.closeMenu();
    const pop = document.createElement("div");
    pop.className = "pv-add-menu glass-panel";
    pop.setAttribute("role", "menu");
    for (const e of entries) {
      if (e.sep) { const s = document.createElement("div"); s.className = "pv-add-menu-sep"; pop.appendChild(s); continue; }
      if (e.heading) { const h = document.createElement("div"); h.className = "pv-add-menu-heading"; h.textContent = e.heading; pop.appendChild(h); continue; }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "pv-add-menu-opt";
      b.setAttribute("role", "menuitem");
      b.disabled = !!e.disabled;
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true"></span><span class="pv-add-menu-label"></span><span class="pv-add-menu-sub"></span>`;
      b.querySelector(".material-symbols-outlined").textContent = e.icon || "";
      b.querySelector(".pv-add-menu-label").textContent = e.label;
      b.querySelector(".pv-add-menu-sub").textContent = e.sub || "";
      b.onclick = async () => {
        this.closeMenu();
        try { await e.run(); } catch (err) { this._say("Could not add this to the export: " + ((err && err.message) || err), "err"); }
        this.sync();
      };
      pop.appendChild(b);
    }
    document.body.appendChild(pop);
    const r = anchor.getBoundingClientRect();
    pop.style.top = `${Math.min(r.bottom + 4, innerHeight - pop.offsetHeight - 8)}px`;
    pop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - pop.offsetWidth - 8))}px`;
    const onDoc = (ev) => { if (!pop.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) this.closeMenu(); };
    const onKey = (ev) => { if (ev.key === "Escape") { ev.stopPropagation(); this.closeMenu(); } };
    setTimeout(() => { document.addEventListener("pointerdown", onDoc, true); document.addEventListener("keydown", onKey, true); }, 0);
    this._menuEl = { el: pop, close: () => { document.removeEventListener("pointerdown", onDoc, true); document.removeEventListener("keydown", onKey, true); } };
    anchor.setAttribute("aria-expanded", "true");
    const first = pop.querySelector(".pv-add-menu-opt:not(:disabled)");
    if (first) first.focus();
  },
  closeMenu() {
    if (!this._menuEl) return;
    const m = this._menuEl;
    this._menuEl = null;
    m.close();
    m.el.remove();
    document.querySelectorAll('.pv-add-btn[aria-expanded="true"]').forEach(b => b.setAttribute("aria-expanded", "false"));
  },

  _itemFor(key) {
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return null;
    return EXPORT_FOLDERS.items().find(it => it.meta && it.meta.source_key === key) || null;
  },

  // The build spec for what a module shows NOW, by provider — what the frame
  // re-freezes on Done. Null when that module has no result on screen.
  specFor(provider) {
    for (const entry of this._buttons) {
      if (!entry.el.isConnected || entry.spec.provider !== provider || typeof entry.spec.spec !== "function") continue;
      if (!this._key(entry.spec)) return null;
      try { return entry.spec.spec(); } catch (_) { return null; }
    }
    if (provider === "selection.region") return this._key({ key: () => this._regionKey() }) ? this.selectionSpec() : null;
    return null;
  },

  // Buttons follow the folder: after an add, a removal, a folder switch, or a
  // module computing anew. Also marks items stale or fresh against the keys.
  sync() {
    if (this._syncing) return;
    this._syncing = true;
    try {
      for (const entry of Array.from(this._buttons)) {
        if (!entry.el.isConnected) { this._buttons.delete(entry); continue; }
        this._syncOne(entry);
      }
    } finally { this._syncing = false; }
  },

  _syncOne(entry) {
    const { el, spec } = entry;
    const loaded = typeof EXPORT_FOLDERS !== "undefined" && EXPORT_FOLDERS.isLoaded();
    const key = this._key(spec);
    const has = !!key;
    el.disabled = !has || !loaded;
    const inFolder = has && loaded && !!this._itemFor(key);
    el.classList.toggle("is-in", inFolder);
    const icon = el.querySelector(".material-symbols-outlined");
    if (icon) icon.textContent = inFolder ? "library_add_check" : "library_add";
    const folder = loaded ? EXPORT_FOLDERS.active() : null;
    const what = spec.label || "this";
    const where = folder ? folder.name : "the export";
    // The tooltip stays within eight words; the label says what and where.
    el.title = !has ? "Nothing to export yet"
             : inFolder ? "In the export folder · click to remove"
             : "Add to the export folder";
    el.setAttribute("aria-pressed", String(inFolder));
    el.setAttribute("aria-label", !has ? `Nothing to export yet: ${what}`
      : inFolder ? `${what} is in ${where}; click to remove it` : `Add ${what} to ${where}`);
    if (has && loaded && spec.provider) this._markStale(spec.provider, key);
  },

  // Stale: the result an item was taken from has changed on screen. A plot
  // item carries its own settings and comes back under them on Open, so it is
  // never stale — the "+" reads filled or hollow, nothing more.
  _markStale(provider, key) {
    for (const fo of EXPORT_FOLDERS.folders()) {
      for (const it of fo.items) {
        if (!it.meta || it.meta.provider !== provider || it.status === "editing") continue;
        const plot = it.kind === "plot" || (it.recipe && it.recipe.module === "plot");
        const want = (it.meta.source_key === key || plot) ? "fresh" : "stale";
        if (it.status !== want) EXPORT_FOLDERS.setStatus(it.id, want);
      }
    }
  },

  // ---- building items ---------------------------------------------------------
  // spec: {
  //   kind        view | selection | result | plot | figure | document
  //   title, titled
  //   provider    registry provider id for stale marking (optional)
  //   providers   [{ id, subIds }] — collected through the registry and frozen
  //   columns     [{ name, type, values, unit, categories }] — frozen directly
  //   objects     { name: plainObject } — frozen as JSON
  //   image       canvas | Blob — frozen as one PNG at its full size
  //   sourceKey   the key the button compares against
  //   meta        what the sheet shows (cells, params, goes_to, …)
  //   payload     extra plain data kept inline
  // }
  async build(spec) {
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) throw new Error("no dataset is open");
    const F = EXPORT_FOLDERS;
    const ctx = (typeof EXPORT_REGISTRY !== "undefined") ? EXPORT_REGISTRY.ctx() : null;
    const assets = {};
    const payload = { columns: [], tables: [], objects: [], provenance: {} };
    const goes = [];

    // Providers: collected fresh (never the preview cache) and frozen.
    if (ctx && Array.isArray(spec.providers)) {
      EXPORT_REGISTRY.invalidate();
      for (const want of spec.providers) {
        const p = EXPORT_REGISTRY.providers().find(x => x.id === want.id);
        if (!p) throw new Error(`unknown export provider ${want.id}`);
        const avail = EXPORT_REGISTRY.availability(p, ctx);
        if (!avail.ok) throw new Error(`${p.label}: ${avail.reason}`);
        const data = p.collect(ctx, { subIds: want.subIds || null });
        if (!data) throw new Error(`${p.label} returned nothing`);
        if (data.provenance) payload.provenance[p.id] = data.provenance;
        if (p.kind === "cells") {
          for (const col of (data.columns || [])) {
            const rec = await this._freezeColumn(col, ctx.nCells, p.id);
            payload.columns.push(rec);
            assets[`col:${rec.name}`] = rec.asset;
            goes.push(`obs['${this.PREFIX}${rec.name}']`);
          }
        } else if (p.kind === "table") {
          const rec = await this._freezeTable(p, data);
          payload.tables.push(rec);
          assets[`table:${rec.name}`] = rec.asset;
          goes.push(`uns['${rec.name}']`);
        } else if (p.kind === "object") {
          const rec = await this._freezeObject(this._slug(p.id), data);
          payload.objects.push(rec);
          assets[`object:${rec.name}`] = rec.asset;
          goes.push(`uns['${rec.name}']`);
        } else if (p.kind === "file") {
          const ref = await F.putAsset(data.bytes, p.ext === "pdf" ? "application/pdf" : "application/octet-stream");
          assets.file = ref;
          goes.push(`figures/${this._slug(p.id)}.${ref.ext}`);
        }
      }
    }
    // Columns handed over directly (a module's own arrays).
    for (const col of (spec.columns || [])) {
      const n = (ctx && ctx.nCells) || (col.values && col.values.length) || 0;
      const rec = await this._freezeColumn(col, n, spec.provider || null);
      payload.columns.push(rec);
      assets[`col:${rec.name}`] = rec.asset;
      goes.push(`obs['${this.PREFIX}${rec.name}']`);
    }
    for (const name of Object.keys(spec.objects || {})) {
      const rec = await this._freezeObject(name, spec.objects[name]);
      payload.objects.push(rec);
      assets[`object:${rec.name}`] = rec.asset;
      goes.push(`uns['${rec.name}']`);
    }
    // Tables handed over directly (what a plot draws): [{ name, columns, rows }].
    for (const t of (spec.tables || [])) {
      const rec = await this._freezeTable({ id: `table.${t.name}`, label: t.label || t.name }, { columns: t.columns, rows: t.rows, provenance: t.provenance || null });
      payload.tables.push(rec);
      assets[`table:${rec.name}`] = rec.asset;
      goes.push(`uns['${this.PREFIX}${rec.name}']`);
    }
    // Only a stand-in for the list (a selection: the stage as it was drawn on),
    // so it does not become a figure of the file.
    if (spec.thumbImage && !spec.image) {
      try {
        const got = await this.pictureOf(spec.thumbImage);
        if (got && got.canvas) assets.thumb = (await this._freezeImage(got.canvas)).image;
      } catch (e) { console.warn("[export] no picture for the list", e); }
    }
    // The picture: one PNG at its full size, which the list shows scaled down.
    if (spec.image) {
      const img = await this._freezeImage(spec.image);
      assets.image = img.image;
      payload.image = { width: img.width, height: img.height };
      goes.push(`figures/<n>_${this._slug(spec.title || spec.kind)}.png`);
    }
    // A vector version of the same picture (an SVG plot), kept beside the PNG.
    if (spec.vector) {
      assets.vector = await F.putAsset(spec.vector, "image/svg+xml");
      goes.push(`figures/<n>_${this._slug(spec.title || spec.kind)}.svg`);
    }
    Object.assign(payload, spec.payload || {});

    const meta = Object.assign({}, spec.meta || {});
    if (spec.sourceKey) meta.source_key = spec.sourceKey;
    if (spec.provider) meta.provider = spec.provider;
    if (!meta.goes_to && goes.length) meta.goes_to = goes.join(" · ");
    return {
      kind: spec.kind, title: spec.title, titled: !!spec.titled,
      recipe: spec.recipe || null, payload, assets, meta,
    };
  },

  // Build and put it into the active folder; opens the sheet per preferences.
  async add(spec, opts) {
    const item = await this.build(spec);
    if (typeof EXPORT_SHEET !== "undefined") return EXPORT_SHEET.add(item, opts);
    return EXPORT_FOLDERS.addItem(null, item);
  },

  PREFIX: "pv_",

  // ---- freezing ---------------------------------------------------------------
  // A per-cell column as one typed-array asset. Category columns are
  // RE-ENCODED through the provider's own format(i): the stored codes and
  // their sentinel differ per provider (255, 65535, a noise label, zero), and
  // the one rule the writer needs is "a code >= the number of categories is
  // missing". Floats keep their own precision; booleans become uint8. The
  // categories are listed in the order they first occur, or, for a column
  // with `keepOrder`, as its own `categories` list (every one, used or not).
  async _freezeColumn(col, n, providerId) {
    const F = EXPORT_FOLDERS;
    const name = this._colName(col.name);
    const len = (col.values && col.values.length) || n;
    let bytes, dtype, categories = null, type = col.type || "float";
    if (type === "category") {
      const cats = [];
      const codeOf = new Map();
      if (col.keepOrder && Array.isArray(col.categories)) {
        for (const c of col.categories) { const s = String(c); if (!codeOf.has(s)) { codeOf.set(s, cats.length); cats.push(s); } }
      }
      const codes = new Uint32Array(len);
      let maxCode = 0;
      const fmt = typeof col.format === "function" ? col.format
        : (i) => { const v = col.values[i]; return (col.categories && col.categories[v] != null) ? col.categories[v] : (v == null ? "" : String(v)); };
      for (let i = 0; i < len; i++) {
        let s;
        try { s = fmt(i); } catch (_) { s = ""; }
        if (s === "" || s == null) { codes[i] = 0xFFFFFFFF; continue; }
        let c = codeOf.get(s);
        if (c === undefined) { c = cats.length; cats.push(String(s)); codeOf.set(s, c); }
        codes[i] = c;
        if (c > maxCode) maxCode = c;
      }
      categories = cats;
      const missing = cats.length;
      if (missing < 255) { dtype = "uint8"; bytes = new Uint8Array(len); }
      else if (missing < 65535) { dtype = "uint16"; bytes = new Uint16Array(len); }
      else { dtype = "uint32"; bytes = new Uint32Array(len); }
      for (let i = 0; i < len; i++) bytes[i] = codes[i] === 0xFFFFFFFF ? missing : codes[i];
    } else if (type === "bool") {
      dtype = "uint8";
      bytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) bytes[i] = col.values[i] ? 1 : 0;
    } else {
      const v = col.values;
      if (v instanceof Float32Array) { dtype = "float32"; bytes = v; }
      else if (v instanceof Float64Array) { dtype = "float64"; bytes = v; }
      else if (v instanceof Int32Array) { dtype = "int32"; bytes = v; }
      else if (v instanceof Int16Array) { dtype = "int16"; bytes = v; }
      else if (v instanceof Uint32Array) { dtype = "uint32"; bytes = v; }
      else if (v instanceof Uint16Array) { dtype = "uint16"; bytes = v; }
      else if (v instanceof Uint8Array) { dtype = "uint8"; bytes = v; }
      else {
        dtype = "float64";
        bytes = new Float64Array(len);
        for (let i = 0; i < len; i++) { const x = Number(v[i]); bytes[i] = Number.isFinite(x) ? x : NaN; }
      }
      type = (type === "int") ? "int" : "float";
    }
    const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const asset = await F.putAsset(view, "application/octet-stream");
    // A glimpse for the file view: the first values as they will read, and
    // what the column holds overall. Computed once here; the sheet never
    // reads the asset back for a preview.
    const { sample, stats } = this._glimpse(col, bytes, len, type, categories);
    return { name, type, dtype, length: len, unit: col.unit || null, categories,
             missing: categories ? "code >= n_categories" : "NaN",
             provider: providerId, original_name: col.name, asset, sample, stats };
  },

  SAMPLE_N: 20,
  _glimpse(col, bytes, len, type, categories) {
    const sample = [];
    let missing = 0, min = Infinity, max = -Infinity, ones = 0;
    const n = Math.min(len, this.SAMPLE_N);
    if (type === "category") {
      const miss = categories.length;
      for (let i = 0; i < len; i++) {
        const c = bytes[i];
        if (c >= miss) missing++;
        if (i < n) sample.push(c >= miss ? null : categories[c]);
      }
      return { sample, stats: { missing, levels: categories.length } };
    }
    if (type === "bool") {
      for (let i = 0; i < len; i++) { if (bytes[i]) ones++; if (i < n) sample.push(bytes[i] ? 1 : 0); }
      return { sample, stats: { ones, zeros: len - ones } };
    }
    for (let i = 0; i < len; i++) {
      const v = bytes[i];
      if (!Number.isFinite(v)) { missing++; if (i < n) sample.push(null); continue; }
      if (v < min) min = v;
      if (v > max) max = v;
      if (i < n) sample.push(Number.isInteger(v) ? v : Number(v.toPrecision(4)));
    }
    return { sample, stats: { missing, min: Number.isFinite(min) ? Number(min.toPrecision(4)) : null, max: Number.isFinite(max) ? Number(max.toPrecision(4)) : null } };
  },

  async _freezeTable(p, data) {
    const name = this._slug(p.id.replace(/^table\./, ""));
    const body = JSON.stringify({ columns: (data.columns || []).map(String), rows: data.rows || [],
                                  provenance: data.provenance || null });
    const asset = await EXPORT_FOLDERS.putAsset(body, "application/json");
    return { name, provider: p.id, label: p.label, n_rows: (data.rows || []).length,
             columns: (data.columns || []).map(String), asset };
  },

  async _freezeObject(name, obj) {
    const asset = await EXPORT_FOLDERS.putAsset(JSON.stringify(obj), "application/json");
    return { name: this._slug(name), asset };
  },

  async _freezeImage(src) {
    let blob = src, width = 0, height = 0;
    if (typeof HTMLCanvasElement !== "undefined" && src instanceof HTMLCanvasElement) {
      width = src.width; height = src.height;
      blob = await new Promise((res, rej) => src.toBlob(b => b ? res(b) : rej(new Error("the browser could not encode the image")), "image/png"));
    }
    const image = await EXPORT_FOLDERS.putAsset(blob, "image/png");
    return { image, width, height };
  },

  // ---- a plot: the same "+" for every chart in the app --------------------------------
  // ONE call per plot, pasted at the end of its render:
  //
  //   EXPORT_ADD.plot(panelEl, {
  //     id:      "coloc.heatmap",                   // stable, unique
  //     tab:     "stats",                           // the tab that hosts it
  //     title:   () => "Colocalization · k = 10",
  //     key:     () => L ? `${L.key}:${rung}` : null,   // "the result now"; null = nothing yet
  //     data:    () => ({ tables: [{ name: "colocalization", columns, rows }] }),
  //     picture: () => hm.canvas,                   // canvas | <svg> | element | "stage"
  //     params:  () => ({ mode, k }),               // what the sheet shows
  //     state:   () => ({ mode, k, rung }),         // what Open puts back
  //     restore: (state) => { … },                  // puts it back, in the tab
  //   });
  //
  // What the call does: builds the button and puts it into the panel's
  // action row (`.pv-panel-actions`, or `slot`), or — when the plot has no
  // header — as a small corner on the plot itself; freezes the numbers the
  // plot draws (columns / tables / objects) and its picture (a canvas as PNG,
  // an SVG as vector AND PNG, a DOM block through DOMCAPTURE, "stage" as the
  // main canvas); records the parameters; and registers `restore`, so the
  // frame can bring the plot back under the settings of the moment.
  _plots: new Map(),

  plot(hostEl, spec) {
    if (!hostEl || !spec || !spec.id) return null;
    const provider = spec.provider || `plot:${spec.id}`;
    spec._host = hostEl;
    this._plots.set(spec.id, spec);
    const btnSpec = {
      provider,
      label: spec.label || "this plot",
      key: () => this._key(spec),
      spec: () => this.plotSpec(spec),
      menu: spec.menu || undefined,
    };
    let slot = spec.slot ? hostEl.querySelector(spec.slot) : null;
    if (!slot) slot = hostEl.querySelector(".pv-panel-actions, [data-pv-plot-actions]");
    const existing = (slot || hostEl).querySelector(`.pv-add-btn[data-plot="${CSS.escape(spec.id)}"]`);
    if (existing) {
      // The plot drew again into the same slot. Its button may have left the
      // tracked set while it was out of the page (sync() drops a detached
      // button); then it is attached anew.
      const entry = [...this._buttons].find(e => e.el === existing);
      if (entry) { entry.spec = btnSpec; this._syncOne(entry); }
      else this.attach(existing, btnSpec);
      return existing;
    }
    const btn = this.create(btnSpec);
    btn.dataset.plot = spec.id;
    if (slot) {
      slot.insertBefore(btn, slot.firstChild);
    } else {
      btn.classList.add("pv-add-corner");
      hostEl.classList.add("pv-plot-host");
      hostEl.appendChild(btn);
    }
    return btn;
  },

  // The build spec for a plot, from what it draws now.
  async plotSpec(spec) {
    const data = (typeof spec.data === "function" ? spec.data() : spec.data) || {};
    const out = {
      kind: spec.kind || "plot",
      title: typeof spec.title === "function" ? spec.title() : (spec.title || spec.id),
      provider: spec.provider || `plot:${spec.id}`,
      sourceKey: this._key(spec),
      columns: data.columns || [],
      tables: data.tables || [],
      objects: data.objects || {},
      providers: data.providers || [],
      meta: { plot: spec.id, tab: spec.tab || null, params: (typeof spec.params === "function" ? spec.params() : spec.params) || null },
      payload: data.payload || {},
    };
    if (typeof spec.state === "function" || typeof spec.restore === "function") {
      out.recipe = { module: "plot", plot: spec.id, tab: spec.tab || null,
                     state: (typeof spec.state === "function" ? spec.state() : null) };
    }
    const pic = await (typeof spec.picture === "function" ? spec.picture() : spec.picture);
    if (pic) {
      const got = await this.pictureOf(pic);
      if (got) { out.image = got.canvas; if (got.svg) out.vector = got.svg; }
    }
    return out;
  },

  // Opening a plot item from the frame: back to its tab, then the module's
  // own restore with the state of the moment.
  // ---- a plot that is not on the page yet ("cold" Open) ------------------------------
  // Items outlive the page: after a reload most plots have not been drawn, so
  // their hook (which registers when the panel draws) does not exist yet. A
  // module that can bring its plot back from an item's state registers an
  // opener once, at load:
  //   EXPORT_ADD.opener(id, async (state, ctx) => { …open/draw the plot… },
  //                     { tab, window: "dock" | "fields" })
  // `tab` is where the plot lives (activated first — building a tab mounts its
  // panels), `window` says its parameters can be edited once it is back (so
  // the sheet can offer to change them before the plot exists).
  // The opener only has to make the plot draw; the plot's own restore() then
  // puts the settings back as for any warm Open.
  _openers: new Map(),
  opener(id, fn, caps) { this._openers.set(id, Object.assign({ open: fn }, caps || {})); },
  // exact id first, then the part before the first ":" (a family: pathways.gallery:<id>, plugin:<tool>:<kind>)
  openerOf(id) { return this._openers.get(id) || this._openers.get(String(id).split(":")[0]) || null; },
  // Make `id` exist. Resolves true when its hook is registered. With
  // opts.noTab the tab that was showing is put back afterwards.
  async ensurePlot(id, state, opts) {
    if (this._plots.has(id)) return true;
    const op = this.openerOf(id);
    const ctx = (typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") ? VIEWER._ctx() : null;
    const tab = (op && op.tab) || (opts && opts.tab) || null;
    const prev = (typeof TABS !== "undefined") ? TABS.activeId : null;
    if (tab && typeof TABS !== "undefined" && TABS.activeId !== tab && (TABS.built || []).some(t => t.id === tab)) TABS.activate(tab, ctx);
    if (!this._plots.has(id) && op && typeof op.open === "function") {
      try { await op.open(state || {}, ctx); } catch (e) { console.warn(`[export] opening “${id}” failed`, e); }
    }
    for (let i = 0; i < 150 && !this._plots.has(id); i++) await new Promise(r => setTimeout(r, 200));
    if (opts && opts.noTab && prev && typeof TABS !== "undefined" && TABS.activeId !== prev) TABS.activate(prev, ctx);
    return this._plots.has(id);
  },

  async restorePlot(id, state, opts) {
    if (!this._plots.has(id)) await this.ensurePlot(id, state, opts);
    let spec = this._plots.get(id);
    if (!spec) throw new Error(`this plot could not be brought back — open its tab or tool once (${id})`);
    if (spec.tab && !(opts && opts.noTab) && typeof TABS !== "undefined" && TABS.activeId !== spec.tab) {
      const ctx = (typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") ? VIEWER._ctx() : null;
      TABS.activate(spec.tab, ctx);
      // Activating a tab can build its panel, and a rebuilt panel registers
      // the plot again: work with the live one, not the detached original.
      spec = this._plots.get(id) || spec;
    }
    if (typeof spec.restore === "function") await spec.restore(state || {});
    spec = this._plots.get(id) || spec;
    // Open shows where it landed: the plot's block scrolls into view and the
    // controls that now carry the item's settings light up for a moment.
    if (!(opts && opts.quiet)) {
      const host = (spec._host && spec._host.isConnected) ? spec._host : null;
      let controls = null;
      try { controls = typeof spec.controls === "function" ? spec.controls() : null; } catch (_) { controls = null; }
      this.flash(host, controls);
    }
    return true;
  },
  hasPlot(id) { return this._plots.has(id); },

  // A short pulse on a block and its controls (after Open put settings into
  // them). With no explicit list, the block's own inputs, selects and
  // pressed buttons pulse — the things a setting lives in.
  FLASH_MS: 1800,
  flash(host, controls) {
    if (!host || !host.isConnected) return;
    try { host.scrollIntoView({ block: "nearest", inline: "nearest" }); } catch (_) {}
    const els = Array.isArray(controls) && controls.length ? controls.filter(Boolean)
      : Array.from(host.querySelectorAll("input:not([type=hidden]), select, textarea, button[aria-pressed=\"true\"], .pv-seg-btn.active, .btn-mini.active")).slice(0, 24);
    host.classList.remove("pv-flash"); void host.offsetWidth; host.classList.add("pv-flash");
    for (const el of els) { el.classList.remove("pv-flash-ctl"); void el.offsetWidth; el.classList.add("pv-flash-ctl"); }
    setTimeout(() => { host.classList.remove("pv-flash"); for (const el of els) el.classList.remove("pv-flash-ctl"); }, this.FLASH_MS);
  },

  // A picture of anything a plot draws with. Returns { canvas, svg? }.
  async pictureOf(src) {
    if (!src) return null;
    if (src === "stage") {
      if (typeof SCREENSHOT === "undefined") return null;
      return { canvas: await SCREENSHOT._captureToCanvas(1) };
    }
    if (typeof HTMLCanvasElement !== "undefined" && src instanceof HTMLCanvasElement) return { canvas: src };
    if (typeof SVGSVGElement !== "undefined" && src instanceof SVGSVGElement) return this._pictureOfSvg(src);
    if (typeof HTMLElement !== "undefined" && src instanceof HTMLElement) {
      const inner = src.matches("canvas") ? src : null;
      if (inner) return { canvas: inner };
      // A block with one canvas and nothing else worth keeping: the canvas.
      const cvs = src.querySelectorAll("canvas");
      const svgs = src.querySelectorAll("svg");
      if (cvs.length === 1 && !svgs.length && src.textContent.trim() === "") return { canvas: cvs[0] };
      if (svgs.length === 1 && !cvs.length && src.textContent.trim() === svgs[0].textContent.trim()) return this._pictureOfSvg(svgs[0]);
      return this._pictureOfDom(src);
    }
    return null;
  },

  // An SVG as a standalone file (styles inlined, since the page's CSS does
  // not travel with it) and rasterised at 2× for the PNG.
  async _pictureOfSvg(svg) {
    const clone = svg.cloneNode(true);
    const PROPS = ["fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray", "stroke-linecap",
                   "opacity", "font-family", "font-size", "font-weight", "letter-spacing", "text-anchor", "dominant-baseline", "visibility"];
    const walk = (a, b) => {
      if (a.nodeType === 1) {
        const cs = getComputedStyle(a);
        const parts = [];
        for (const p of PROPS) { const v = cs.getPropertyValue(p); if (v) parts.push(`${p}:${v}`); }
        if (parts.length) b.setAttribute("style", parts.join(";"));
        if (a.tagName.toLowerCase() === "text" && cs.getPropertyValue("display") === "none") b.remove();
      }
      const ac = a.childNodes, bc = b.childNodes;
      for (let i = 0; i < ac.length && i < bc.length; i++) walk(ac[i], bc[i]);
    };
    walk(svg, clone);
    const r = svg.getBoundingClientRect();
    const w = Math.max(1, Math.round(r.width || svg.clientWidth || 600)), h = Math.max(1, Math.round(r.height || svg.clientHeight || 400));
    if (!clone.getAttribute("viewBox")) clone.setAttribute("viewBox", `0 0 ${w} ${h}`);
    clone.setAttribute("width", String(w)); clone.setAttribute("height", String(h));
    clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    const bg = this._groundOf(svg);
    if (bg) { const rect = clone.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "rect"); rect.setAttribute("width", "100%"); rect.setAttribute("height", "100%"); rect.setAttribute("fill", bg); clone.insertBefore(rect, clone.firstChild); }
    const text = new XMLSerializer().serializeToString(clone);
    const canvas = await this._rasterSvg(text, w, h, 2).catch(() => null);
    return { canvas, svg: text };
  },

  _rasterSvg(text, w, h, scale) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      const url = URL.createObjectURL(new Blob([text], { type: "image/svg+xml;charset=utf-8" }));
      img.onload = () => {
        try {
          const c = document.createElement("canvas");
          c.width = Math.round(w * scale); c.height = Math.round(h * scale);
          const g = c.getContext("2d");
          g.drawImage(img, 0, 0, c.width, c.height);
          resolve(c);
        } catch (e) { reject(e); } finally { URL.revokeObjectURL(url); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("the SVG could not be drawn")); };
      img.src = url;
    });
  },

  // A DOM block (bars, a table) through html2canvas, on this very page.
  async _pictureOfDom(el) {
    if (typeof DOMCAPTURE === "undefined" || typeof html2canvas !== "function") return null;
    const r = el.getBoundingClientRect();
    const w = Math.round(r.width), h = Math.round(r.height);
    if (!w || !h) return null;
    try {
      const canvas = await DOMCAPTURE.capture(el, { width: w, height: h, backgroundColor: this._groundOf(el) || null });
      return { canvas };
    } catch (e) { console.warn("[export] DOM picture failed", e); return null; }
  },

  // The first opaque background behind an element — the ground a plot sits on.
  _groundOf(el) {
    let e = el;
    while (e && e !== document.documentElement) {
      const bg = getComputedStyle(e).backgroundColor;
      if (bg && bg !== "transparent" && !/rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*0\s*\)/.test(bg)) return bg;
      e = e.parentElement;
    }
    return getComputedStyle(document.body).backgroundColor || null;
  },

  // ---- the kept view (captures.js) ------------------------------------------------
  // A view kept with C lands in the active folder as a view item: its pixels,
  // and what is needed to annotate it later without the viewer — legend,
  // scale, ground colour — plus where the camera stood.
  async addView(v) {
    if (!v || typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return null;
    const spec = this.viewSpec(v);
    return spec ? this.add(spec, { open: false }) : null;
  },

  // The spec for a kept view `v` (a PVCaptures snapshot). Its recipe is the
  // camera and the colouring, which the frame can put back.
  viewSpec(v) {
    const src = v.canvas || v.thumb;
    if (!src) return null;
    const camera = this._cameraRecipe(), paint = this._paintRecipe();
    let describe = null;
    try { describe = (typeof VIEWER.describePaint === "function") ? String(VIEWER.describePaint() || "") : null; } catch (_) {}
    const cells = this._visibleCount();
    return {
      kind: "view",
      title: v.title || "View",
      titled: !!v.titled,
      image: src,
      sourceKey: `capture:${v.id}:${v.time || Date.now()}`,
      recipe: { module: "view", camera, paint, hidden: this._hiddenRecipe(), transcripts: this._transcriptsRecipe(), transcripts: this._transcriptsRecipe(),
                geometryMode: (typeof VIEWER !== "undefined" && VIEWER.geometryMode) || null,
                embedding: (typeof VIEWER !== "undefined" && VIEWER.embedName) || null },
      meta: { cells, scope: cells != null && cells < this._nCells() ? "visible" : "all",
              specimen: v.specimen || "", paint: describe },
      payload: { legend: v.legend || null, scale: v.scale || null, bg: v.bg || null,
                 cssW: v.cssW, cssH: v.cssH, pxW: v.pxW, pxH: v.pxH, specimen: v.specimen || "" },
    };
  },

  // ---- the region panel's button ------------------------------------------------------
  // Mounted once into #region-panel's header; the published region (a lasso,
  // a slab, a 3D volume) becomes a selection item: a 1/0 column over every
  // cell, and the geometry that produced it.
  mount() {
    const head = document.querySelector("#region-panel header");
    if (!head || head.querySelector(".pv-add-btn")) return;
    const btn = this.create({
      provider: "selection.region",
      label: "the selected cells",
      key: () => this._regionKey(),
      spec: () => this.selectionSpec(),
    });
    const close = head.querySelector("#region-close");
    head.insertBefore(btn, close || null);
  },

  _regionKey() {
    const P = (typeof POLYGON !== "undefined") ? POLYGON : null;
    const idx = P && P.selectedIndices;
    if (!idx || !idx.length) return null;
    return `region:${P.selectionSource || "lasso"}:${idx.length}:${this._digestIndices(idx)}`;
  },

  async addSelection() { return this.add(this.selectionSpec()); },

  // The published region as a selection item: a 1/0 column over every cell,
  // the geometry that produced it, and a recipe (contour, source, camera)
  // the frame can put back.
  // With `cells` and `sourceOverride` the spec is built for a set of cells that
  // is not (yet) the published region — the slab tab's "+" hands over the
  // cells inside the current slab this way.
  // How each way of selecting cells reads in a title and a column name.
  VIA: { lasso: "Lasso", slab: "Slab", volume: "3D volume", lens: "Lens", gate: "Gate", types: "Categories",
         community: "Community", region_a: "Region A", region_b: "Region B", hotspots: "Hotspots" },

  // extra (optional): { via, label, sourceKey, origin, tables, objects } for a
  // selection that is not the lasso on screen (a gate, the shown categories,
  // a community, region A or B): `origin` is what produced it, kept in the recipe.
  selectionSpec(cells, sourceOverride, extra) {
    const P = (typeof POLYGON !== "undefined") ? POLYGON : null;
    const idx = cells || (P && P.selectedIndices);
    if (!idx || !idx.length) throw new Error("no region is selected");
    const n = this._nCells();
    const inside = new Uint8Array(n);
    for (let k = 0; k < idx.length; k++) { const i = idx[k]; if (i >= 0 && i < n) inside[i] = 1; }
    const source = sourceOverride || (P && P.selectionSource) || "lasso";
    const via = (extra && extra.via) || this.VIA[source] || "Lasso";
    const slug = this._slug(via);
    // The second lasso of a folder is in_lasso_2 from the start (and reads
    // "Lasso 2 · …"), so nothing has to be renamed before the file is written.
    const colName = this._freeColumnName(`in_${slug}`);
    const nth = colName === `in_${slug}` ? "" : " " + colName.slice(`in_${slug}_`.length);
    const own = !cells || (P && cells === P.selectedIndices);   // the region on screen, not a set handed in
    const providers = [];
    if (typeof EXPORT_REGISTRY !== "undefined") {
      const ctx = EXPORT_REGISTRY.ctx();
      const geo = EXPORT_REGISTRY.providers().find(p => p.id === "region.geometry");
      if (geo && ctx && EXPORT_REGISTRY.availability(geo, ctx).ok) providers.push({ id: "region.geometry" });
    }
    // The recipe is the whole moment: the lasso's own shape and kind, plus
    // the camera and colouring it was drawn under, so Open puts all of it
    // back — not whichever lasso kind or region came later.
    const recipe = { module: "selection", source, origin: (extra && extra.origin) || null, hidden: this._hiddenRecipe(), transcripts: this._transcriptsRecipe(), camera: this._cameraRecipe(), paint: this._paintRecipe(),
                     shapeMode: (source === "lasso" && P.shapeMode) || null,
                     shape: (source === "lasso" && P.shape) ? JSON.parse(JSON.stringify(P.shape)) : null,
                     vertices: (source === "lasso" && Array.isArray(P.vertices)) ? P.vertices.map(p => p.slice()) : null,
                     geometryMode: (typeof VIEWER !== "undefined" && VIEWER.geometryMode) || null,
                     embedding: (typeof VIEWER !== "undefined" && VIEWER.embedName) || null };
    // A slab: the bounds, mode and depth it was cut with, so Open puts the
    // slab itself back (VIEWER.applySlabState), not only its cells.
    if (source === "slab" && typeof VIEWER !== "undefined" && typeof VIEWER.captureSlabState === "function") {
      try { recipe.slab = JSON.parse(JSON.stringify(VIEWER.captureSlabState())); } catch (_) { recipe.slab = null; }
    }
    // The region panel's numbers (composition, top genes, sections) travel
    // with the selection when they belong to these very cells.
    const tables = ((extra && extra.tables) || []).slice();
    if (own) tables.push(...this._summaryTables(colName, idx.length));
    return {
      kind: "selection",
      title: `${(extra && extra.label) || (via + nth)} · ${idx.length.toLocaleString()} cells`,
      provider: (extra && extra.provider) || "selection.region",
      providers,
      columns: [{ name: colName, type: "bool", values: inside }],
      tables,
      objects: (extra && extra.objects) || {},
      sourceKey: (extra && extra.sourceKey) || `region:${source}:${idx.length}:${this._digestIndices(idx)}`,
      recipe,
      meta: { cells: idx.length, source: via, goes_to: `obs['${this.PREFIX}${colName}'] (1 inside, 0 outside)` },
      payload: { n_cells: n, n_selected: idx.length, source },
      thumbImage: "stage",
    };
  },

  // The region summary the panel shows, as tables: only when it is the
  // summary of exactly this many cells.
  _summaryTables(colName, n) {
    const s = (typeof window !== "undefined") ? window._LAST_REGION_SUMMARY : null;
    if (!s || s.n_cells_selected !== n) return [];
    const out = [];
    const rows = (name, arr) => {
      if (!Array.isArray(arr) || !arr.length || typeof arr[0] !== "object") return;
      const columns = Object.keys(arr[0]).filter(k => typeof arr[0][k] !== "object");
      out.push({ name: `${colName}_${name}`, columns, rows: arr.map(r => columns.map(c => (r[c] === undefined ? null : r[c]))) });
    };
    rows("cell_types", s.cell_type_composition);
    rows("top_genes", s.top_differential_genes);
    if (s.section_breakdown && typeof s.section_breakdown === "object") {
      const e = Object.entries(s.section_breakdown);
      if (e.length) out.push({ name: `${colName}_sections`, columns: ["section", "cells"], rows: e.map(([k, v]) => [k, typeof v === "number" ? v : null]) });
    }
    return out;
  },

  // The transcript molecules on the canvas (which genes, all of them, the
  // style, the depth), so a view or selection taken with them shows them
  // again on Open. Null when they are not on show.
  _transcriptsRecipe() {
    try {
      const T = (typeof PVTranscripts !== "undefined") ? PVTranscripts : null;
      if (!T || !T.tx || !T.shown) return null;
      return { genes: T.order.slice(), showAll: !!T.showAll, style: T.style, size: T.size, intensity: T.intensity,
               cells: T.cells, depth: T.depth, qvMin: T.qvMin };
    } catch (_) { return null; }
  },
  _restoreTranscripts(t) {
    try {
      const T = (typeof PVTranscripts !== "undefined") ? PVTranscripts : null;
      if (!T || !T.tx) return;
      if (!t) { if (T.shown) T.setShown(false); return; }
      T.setShown(true);
      T.setStyle(t.style); T.setSize(t.size); T.setIntensity(t.intensity); T.setCells(t.cells);
      T.setShowAll(!!t.showAll);
      T.clearGenes();
      for (const g of (t.genes || [])) T.addGene(g);
      if (t.qvMin != null) T.setQvMin(t.qvMin);
      T.setDepth(t.depth == null ? 1 : t.depth);
    } catch (e) { console.warn("[export] transcripts not restored", e); }
  },

  // Which categories are hidden in each categorical tab right now, so that
  // Open can show the same cells again. Only tabs with something hidden.
  // The categorical legends that are built right now (a tab's own, or the one a
  // wrapper tab such as Types / Niches holds inside).
  _catMods() {
    const out = [], seen = new Set();
    for (const t of (typeof TABS !== "undefined" ? TABS.built || [] : [])) {
      for (const m of [t.mod, t.mod && t.mod._inner]) {
        if (m && typeof m._exportSetVisible === "function" && !seen.has(m)) { seen.add(m); out.push(m); }
      }
    }
    return out;
  },
  _hiddenRecipe() {
    const out = {};
    try {
      for (const m of this._catMods()) {
        const set = VIEWER.visibleSets && VIEWER.visibleSets[m.id];
        const total = m.levels ? m.levels.length : 0;
        if (set && total && set.size < total) out[m.id] = { total, shown: Array.from(set).sort((x, y) => x - y) };
      }
    } catch (_) {}
    return Object.keys(out).length ? out : null;
  },
  // Puts the visibility of _hiddenRecipe() back (every legend: what was not
  // recorded is shown).
  _restoreHidden(h) {
    try {
      for (const m of this._catMods()) {
        const rec = h && h[m.id];
        const set = VIEWER.visibleSets[m.id];
        const total = m.levels ? m.levels.length : 0;
        if (rec) m._exportSetVisible(rec.shown);
        else if (set && set.size < total) m._exportSetVisible(Array.from({ length: total }, (_, i) => i));
      }
    } catch (_) {}
  },

  // A "+" that adds a SET OF CELLS as a selection item (a gate, the shown
  // categories, a community, region A / B). o: { id, source, label, key(),
  // cells(), extra?(), provider?, slot? }. key() is null while there is none.
  cellsButton(hostEl, o) {
    if (!hostEl || !o || !o.id) return null;
    const existing = hostEl.querySelector(`.pv-add-btn[data-plot="${CSS.escape(o.id)}"]`);
    const spec = {
      provider: o.provider || `selection.${o.source}`,
      label: o.label || "these cells",
      key: () => { try { return o.key() || null; } catch (_) { return null; } },
      spec: () => {
        const ex = Object.assign({ provider: o.provider || `selection.${o.source}`, sourceKey: o.key() }, (o.extra && o.extra()) || {});
        return this.selectionSpec(o.cells(), o.source, ex);
      },
    };
    if (existing) { const e = [...this._buttons].find(x => x.el === existing); if (e) { e.spec = spec; this._syncOne(e); } return existing; }
    const btn = this.create(spec);
    btn.dataset.plot = o.id;
    let slot = o.slot ? hostEl.querySelector(o.slot) : null;
    if (!slot) slot = hostEl.querySelector(".pv-panel-actions, [data-pv-plot-actions]");
    if (slot) slot.insertBefore(btn, slot.firstChild);
    else if (o.append) hostEl.appendChild(btn);
    else { btn.classList.add("pv-add-corner", "pv-add-corner-2"); hostEl.classList.add("pv-plot-host"); hostEl.appendChild(btn); }
    return btn;
  },

  // A column name no item of the active folder carries yet: base, base_2, base_3 …
  _freeColumnName(base) {
    const F = (typeof EXPORT_FOLDERS !== "undefined") ? EXPORT_FOLDERS : null;
    const fo = F && F.isLoaded() ? F.active() : null;
    const used = new Set();
    for (const it of (fo ? fo.items : [])) for (const c of (((it.payload || {}).columns) || [])) used.add(c.name);
    if (!used.has(base)) return base;
    let k = 2;
    while (used.has(`${base}_${k}`)) k++;
    return `${base}_${k}`;
  },

  // ---- helpers ---------------------------------------------------------------------
  // The camera as the frame can put it back (PVMotion.cameraTo takes a patch).
  _cameraRecipe() {
    try { return JSON.parse(JSON.stringify(VIEWER.viewState || null)); } catch (_) { return null; }
  },
  // The colouring: which tab paints, and the gene it paints when it is one.
  _paintRecipe() {
    try {
      const pv = (typeof VIEWER.paintValues === "function") ? VIEWER.paintValues() : null;
      return { tab: (typeof TABS !== "undefined") ? TABS.paintingId : null,
               label: pv && pv.label != null ? String(pv.label) : null, source: pv && pv.source || null };
    } catch (_) { return null; }
  },
  _colName(s) {
    return String(s || "value").trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "value";
  },
  _slug(s) {
    return String(s || "item").trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "item";
  },
  _nCells() { return (typeof VIEWER !== "undefined" && VIEWER.meta) ? (VIEWER.meta.n_cells || 0) : 0; },
  _visibleCount() {
    const colors = (typeof VIEWER !== "undefined") ? VIEWER._lastColors : null;
    const n = this._nCells();
    if (!colors || !n || colors.length < n * 4) return null;
    let k = 0;
    for (let i = 0; i < n; i++) if (colors[i * 4 + 3] > 0) k++;
    return k;
  },
  // FNV-1a over a sample of the indices: enough to tell two selections apart.
  _digestIndices(idx) {
    let h = 0x811c9dc5;
    const step = Math.max(1, Math.floor(idx.length / 512));
    for (let i = 0; i < idx.length; i += step) {
      h ^= idx[i] & 0xff; h = Math.imul(h, 0x01000193) >>> 0;
      h ^= (idx[i] >>> 8) & 0xff; h = Math.imul(h, 0x01000193) >>> 0;
      h ^= (idx[i] >>> 16) & 0xff; h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16);
  },
  _say(msg, kind) {
    if (typeof VIEWER !== "undefined" && typeof VIEWER.toast === "function") VIEWER.toast(msg, kind || "ok", 2400);
  },
};

if (typeof window !== "undefined") window.EXPORT_ADD = EXPORT_ADD;
