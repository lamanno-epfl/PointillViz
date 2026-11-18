// PointillViz — export folders: the store behind the Export sheet.
//
// A FOLDER is what someone packs over a session and exports once. It holds
// ITEMS — a kept view, a lasso, a per-cell result, a plot, a figure, a
// document — plus the folder's own settings: which cells (scope), which
// dataset columns, which format. Folders belong to ONE dataset and are kept
// on the server next to it (backend/export_folders.py), so they survive a
// reload, a cleared cache and a different machine.
//
// THIS FILE IS THE MODEL. It knows nothing about the DOM: the sheet
// (exportSheet.js) renders it, the "+" buttons in the tabs add to it, and the
// h5ad writer reads it on the server. Every mutation goes through one of the
// methods below, marks the document dirty, notifies listeners and schedules
// one debounced save — so the sheet, the toolbar badge and the server can
// never disagree about what a folder holds.
//
// ITEM SHAPE
//   { id, kind, title, titled, dataset, created, modified, status,
//     recipe,   // the state to restore when the item is opened (may be null:
//               // a FROZEN item cannot be reopened, only exported)
//     payload,  // small inline data (counts, parameters); anything big is
//     assets,   // an ASSET: {image: {id, ext}, data: {id, ext}, …} stored
//               // under exports/assets/ and read by the writer from disk
//     meta }    // what the sheet shows: cells shown, where it goes, …
//   kind ∈ KINDS; status ∈ "fresh" | "stale" | "editing".
//
// ASSETS ARE IMMUTABLE AND SHARED. A copied item points at the same asset ids
// as its original; nothing here deletes an asset when an item goes, because
// the sheet offers Undo on every removal. Unreferenced assets are swept by
// gc(), which the sheet calls once an Undo offer has expired.
//
// SAVING. Mutations are coalesced into one POST per SAVE_DELAY_MS. The
// document carries the server's `version`; a save that lost a race with
// another browser is refused (409), the server's copy is reloaded, and
// listeners hear "conflict" so the sheet can say so. Nothing is retried in a
// loop: the next mutation saves again.
const EXPORT_FOLDERS = {
  SCHEMA: "pointillviz.export-folders",
  SCHEMA_VERSION: 1,
  KINDS: ["view", "selection", "result", "plot", "figure", "document"],
  FORMATS: ["anndata", "spatialdata"],
  SAVE_DELAY_MS: 400,
  PREFS_KEY: "pv.export.prefs",
  PREF_DEFAULTS: { openOnAdd: true, askTitle: true, createdBy: "" },

  _doc: null,
  _dataset: null,
  _title: null,
  _loadToken: 0,
  _listeners: [],
  _saveTimer: 0,
  _saving: null,
  _dirty: false,
  _fetch: null,            // injected in tests; window.fetch otherwise
  _seq: 0,

  // ---- wiring ---------------------------------------------------------------
  configure(opts) {
    if (opts && typeof opts.fetch === "function") this._fetch = opts.fetch;
    return this;
  },
  _f() {
    return this._fetch || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  },
  _api(path) { return `/api/datasets/${encodeURIComponent(this._dataset)}/exports${path || ""}`; },

  onChange(fn) {
    this._listeners.push(fn);
    return () => { this._listeners = this._listeners.filter(f => f !== fn); };
  },
  _emit(type, detail) {
    for (const fn of this._listeners.slice()) {
      try { fn(type, detail || {}); } catch (e) { console.error("[export-folders] listener failed", e); }
    }
  },

  // ---- identity --------------------------------------------------------------
  // Ids are safe for a file name on the server (export_folders.ASSET_ID_RE) and
  // unique across browsers with overwhelming likelihood: time, a counter and
  // 40 bits of randomness.
  newId(prefix) {
    const t = Date.now().toString(36);
    const r = Math.floor(Math.random() * 0x10000000000).toString(36).padStart(8, "0");
    return `${prefix || "x"}-${t}-${(++this._seq).toString(36)}-${r}`;
  },
  now() { return new Date().toISOString(); },

  // ---- loading ---------------------------------------------------------------
  isLoaded() { return !!this._doc; },
  dataset() { return this._dataset; },
  version() { return this._doc ? (this._doc.version || 0) : 0; },
  doc() { return this._doc; },

  // Load the folders of `datasetName`. `title` is the dataset's display title,
  // used for the default folder's name. Resolves with the document; a store
  // the server cannot read is surfaced as an error, never replaced.
  async load(datasetName, title) {
    await this.flush();
    const token = ++this._loadToken;
    this._dataset = datasetName;
    this._title = title || datasetName;
    this._doc = null;
    this._dirty = false;
    const f = this._f();
    let doc;
    if (!f) {
      doc = this._emptyDoc();
    } else {
      const res = await f(this._api(), { method: "GET", headers: { Accept: "application/json" } });
      if (token !== this._loadToken) return null;          // superseded by a later load
      if (!res.ok) {
        let msg = `HTTP ${res.status}`;
        try { msg = (await res.json()).error || msg; } catch (_) {}
        this._emit("error", { message: `Could not read the export folders: ${msg}` });
        throw new Error(msg);
      }
      doc = await res.json();
      if (token !== this._loadToken) return null;
    }
    this._doc = this._normalise(doc);
    if (!this._doc.folders.length) {
      // The default folder lives in memory until something is put into it:
      // merely opening a dataset must not write a file next to it.
      const fo = this._makeFolder(this.defaultName());
      this._doc.folders.push(fo);
      this._doc.active = fo.id;
    }
    if (!this._doc.active || !this.folder(this._doc.active)) {
      this._doc.active = this._doc.folders[this._doc.folders.length - 1].id;
    }
    this._emit("load", { dataset: datasetName });
    return this._doc;
  },

  async unload() {
    await this.flush();
    this._loadToken++;
    this._doc = null;
    this._dataset = null;
    this._title = null;
    this._dirty = false;
    this._emit("unload", {});
  },

  _emptyDoc() {
    return { schema: this.SCHEMA, schema_version: this.SCHEMA_VERSION, version: 0,
             saved_at: null, active: null, folders: [] };
  },
  _normalise(doc) {
    const out = Object.assign(this._emptyDoc(), doc || {});
    if (!Array.isArray(out.folders)) out.folders = [];
    out.folders = out.folders.map(fo => this._normaliseFolder(fo));
    return out;
  },
  _normaliseFolder(fo) {
    const f = Object.assign(this._makeFolder(fo.name || "Export"), fo);
    if (!Array.isArray(f.items)) f.items = [];
    if (!this.FORMATS.includes(f.format)) f.format = "anndata";
    if (!f.scope || typeof f.scope !== "object") f.scope = { mode: "all" };
    f.items = f.items.map(it => Object.assign(this._blankItem(it.kind), it));
    return f;
  },

  // ---- folders ---------------------------------------------------------------
  folders() { return this._doc ? this._doc.folders : []; },
  folder(id) { return this.folders().find(fo => fo.id === id) || null; },
  activeId() { return this._doc ? this._doc.active : null; },
  active() { return this.folder(this.activeId()); },

  setActive(id) {
    if (!this._doc || !this.folder(id) || this._doc.active === id) return false;
    this._doc.active = id;
    this._touch("active", { id });
    return true;
  },

  _makeFolder(name) {
    return {
      id: this.newId("f"),
      name,
      created: this.now(),
      modified: this.now(),
      created_by: this.pref("createdBy") || "",
      format: "anndata",
      scope: { mode: "all" },
      columns: null,            // null = every dataset column, in dataset order
      include_x: true,
      exported_at: null,
      items: [],
    };
  },

  // "<dataset> · 26 Oct", and "· 2", "· 3" when that name is taken.
  defaultName(title, date) {
    return this._uniqueName(this._defaultBase(title, date));
  },
  _defaultBase(title, date) {
    const t = String(title || this._title || this._dataset || "Export").trim();
    const d = date || new Date();
    const day = `${d.getDate()} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]}`;
    return `${t} · ${day}`;
  },
  // `exceptId` is the folder being renamed: its own current name is not in
  // its way.
  _uniqueName(base, exceptId) {
    const taken = new Set(this.folders().filter(fo => fo.id !== exceptId).map(fo => fo.name));
    if (!taken.has(base)) return base;
    for (let n = 2; ; n++) {
      const cand = `${base} · ${n}`;
      if (!taken.has(cand)) return cand;
    }
  },

  createFolder(name) {
    if (!this._doc) return null;
    const fo = this._makeFolder(this._uniqueName(String(name || "").trim() || this.defaultName()));
    this._doc.folders.push(fo);
    this._doc.active = fo.id;
    this._touch("folder", { id: fo.id, action: "create" });
    return fo;
  },

  renameFolder(id, name) {
    const fo = this.folder(id);
    const clean = String(name || "").trim();
    if (!fo || !clean || fo.name === clean) return false;
    fo.name = this._uniqueName(clean, id);
    fo.modified = this.now();
    this._touch("folder", { id, action: "rename" });
    return true;
  },

  // Removes the folder and returns what is needed to put it back. The last
  // folder may go too: a fresh default takes its place.
  deleteFolder(id) {
    if (!this._doc) return null;
    const index = this.folders().findIndex(fo => fo.id === id);
    if (index < 0) return null;
    const [folder] = this._doc.folders.splice(index, 1);
    if (!this._doc.folders.length) {
      const fresh = this._makeFolder(this.defaultName());
      this._doc.folders.push(fresh);
    }
    if (this._doc.active === id) {
      const next = this._doc.folders[Math.min(index, this._doc.folders.length - 1)];
      this._doc.active = next.id;
    }
    this._touch("folder", { id, action: "delete" });
    return { folder, index };
  },

  restoreFolder(folder, index) {
    if (!this._doc || !folder || this.folder(folder.id)) return false;
    // The placeholder created for an emptied store is dropped again if it is
    // still untouched, so an Undo leaves exactly what was there before.
    const only = this._doc.folders.length === 1 ? this._doc.folders[0] : null;
    if (only && !only.items.length && only.name === this._defaultBase()) this._doc.folders.length = 0;
    folder.name = this._uniqueName(folder.name);
    this._doc.folders.splice(Math.min(index, this._doc.folders.length), 0, folder);
    this._doc.active = folder.id;
    this._touch("folder", { id: folder.id, action: "restore" });
    return true;
  },

  // Settings that belong to the folder as a whole (scope, format, columns,
  // include_x, created_by). Items are never patched this way.
  setFolderProps(id, patch) {
    const fo = this.folder(id);
    if (!fo || !patch) return false;
    const allowed = ["scope", "format", "columns", "include_x", "created_by", "name"];
    let changed = false;
    for (const k of allowed) {
      if (!(k in patch)) continue;
      if (k === "format" && !this.FORMATS.includes(patch[k])) continue;
      if (k === "name") { changed = this.renameFolder(id, patch[k]) || changed; continue; }
      fo[k] = patch[k];
      changed = true;
    }
    if (changed) { fo.modified = this.now(); this._touch("folder", { id, action: "props" }); }
    return changed;
  },

  markExported(id, info) {
    const fo = this.folder(id);
    if (!fo) return false;
    fo.exported_at = this.now();
    fo.last_export = info || null;
    // Items added after this stamp are "new since export".
    for (const it of fo.items) it.exported = true;
    this._touch("folder", { id, action: "exported" });
    return true;
  },

  // ---- items -----------------------------------------------------------------
  _blankItem(kind) {
    return { id: null, kind, title: "", titled: false, dataset: this._dataset,
             created: null, modified: null, status: "fresh", recipe: null,
             payload: null, assets: {}, meta: {}, exported: false };
  },

  items(folderId) {
    const fo = this.folder(folderId == null ? this.activeId() : folderId);
    return fo ? fo.items : [];
  },
  count(folderId) { return this.items(folderId).length; },

  findItem(itemId) {
    for (const fo of this.folders()) {
      const index = fo.items.findIndex(it => it.id === itemId);
      if (index >= 0) return { folder: fo, item: fo.items[index], index };
    }
    return null;
  },

  // Put a new item into a folder (the active one when `folderId` is null).
  // `spec` must carry `kind`; everything else is optional and is kept
  // verbatim beside the defaults.
  addItem(folderId, spec) {
    const fo = this.folder(folderId == null ? this.activeId() : folderId);
    if (!fo || !spec || !this.KINDS.includes(spec.kind)) return null;
    const item = Object.assign(this._blankItem(spec.kind), spec);
    item.id = item.id || this.newId("i");
    item.created = item.created || this.now();
    item.modified = item.created;
    item.dataset = item.dataset || this._dataset;
    item.title = String(item.title || this.defaultTitle(item)).trim();
    item.titled = !!spec.titled;
    item.exported = false;
    fo.items.push(item);
    fo.modified = this.now();
    this._touch("item", { id: item.id, folderId: fo.id, action: "add" });
    return item;
  },

  defaultTitle(item) {
    const kind = item && item.kind;
    return kind === "view" ? "View"
         : kind === "selection" ? "Selection"
         : kind === "result" ? "Result"
         : kind === "plot" ? "Plot"
         : kind === "figure" ? "Figure"
         : kind === "document" ? "Document" : "Item";
  },

  updateItem(itemId, patch) {
    const hit = this.findItem(itemId);
    if (!hit || !patch) return false;
    const it = hit.item;
    for (const k of Object.keys(patch)) {
      if (k === "id" || k === "created") continue;
      it[k] = patch[k];
    }
    if ("title" in patch) { it.title = String(patch.title || "").trim() || this.defaultTitle(it); }
    it.modified = this.now();
    hit.folder.modified = it.modified;
    this._touch("item", { id: itemId, folderId: hit.folder.id, action: "update" });
    return true;
  },

  retitle(itemId, title) {
    const hit = this.findItem(itemId);
    if (!hit) return false;
    const clean = String(title || "").trim();
    if (!clean || clean === hit.item.title) return false;
    return this.updateItem(itemId, { title: clean, titled: true });
  },

  setStatus(itemId, status) {
    const hit = this.findItem(itemId);
    if (!hit || !["fresh", "stale", "editing"].includes(status) || hit.item.status === status) return false;
    hit.item.status = status;
    this._touch("item", { id: itemId, folderId: hit.folder.id, action: "status" });
    return true;
  },

  removeItem(itemId) {
    const hit = this.findItem(itemId);
    if (!hit) return null;
    hit.folder.items.splice(hit.index, 1);
    hit.folder.modified = this.now();
    this._touch("item", { id: itemId, folderId: hit.folder.id, action: "remove" });
    return { folderId: hit.folder.id, index: hit.index, item: hit.item };
  },

  restoreItem(folderId, index, item) {
    if (!item || this.findItem(item.id)) return false;
    const fo = this.folder(folderId) || this.active();
    if (!fo) return false;
    fo.items.splice(Math.min(index, fo.items.length), 0, item);
    fo.modified = this.now();
    this._touch("item", { id: item.id, folderId: fo.id, action: "restore" });
    return true;
  },

  moveItem(itemId, toFolderId, index) {
    const hit = this.findItem(itemId);
    const to = this.folder(toFolderId);
    if (!hit || !to) return false;
    hit.folder.items.splice(hit.index, 1);
    const at = (index == null) ? to.items.length : Math.max(0, Math.min(index, to.items.length));
    to.items.splice(at, 0, hit.item);
    hit.folder.modified = to.modified = this.now();
    this._touch("item", { id: itemId, folderId: to.id, from: hit.folder.id, action: "move" });
    return true;
  },

  copyItem(itemId, toFolderId) {
    const hit = this.findItem(itemId);
    const to = this.folder(toFolderId == null ? this.activeId() : toFolderId);
    if (!hit || !to) return null;
    const copy = JSON.parse(JSON.stringify(hit.item));
    copy.id = this.newId("i");
    copy.created = copy.modified = this.now();
    copy.exported = false;
    if (to.id === hit.folder.id) copy.title = this._copyTitle(to, copy.title);
    to.items.push(copy);
    to.modified = this.now();
    this._touch("item", { id: copy.id, folderId: to.id, action: "copy", from: itemId });
    return copy;
  },
  _copyTitle(fo, title) {
    const taken = new Set(fo.items.map(it => it.title));
    let cand = `${title} copy`;
    for (let n = 2; taken.has(cand); n++) cand = `${title} copy ${n}`;
    return cand;
  },

  reorderItem(itemId, newIndex) {
    const hit = this.findItem(itemId);
    if (!hit) return false;
    const list = hit.folder.items;
    const j = Math.max(0, Math.min(list.length - 1, newIndex));
    if (j === hit.index) return false;
    list.splice(hit.index, 1);
    list.splice(j, 0, hit.item);
    hit.folder.modified = this.now();
    this._touch("item", { id: itemId, folderId: hit.folder.id, action: "reorder" });
    return true;
  },

  // ---- saving ----------------------------------------------------------------
  _touch(type, detail) {
    if (!this._doc) return;
    this._dirty = true;
    this._emit(type, detail);
    this.save();
  },

  isDirty() { return this._dirty; },
  isSaving() { return !!this._saving; },

  save() {
    if (!this._doc || this._saveTimer) return;
    this._saveTimer = setTimeout(() => { this._saveTimer = 0; this._doSave(); }, this.SAVE_DELAY_MS);
  },

  // Save now and wait for it. Used before a dataset switch and before an
  // export, so the server builds from what the sheet shows.
  async flush() {
    if (this._saveTimer) { clearTimeout(this._saveTimer); this._saveTimer = 0; }
    if (this._saving) await this._saving;
    if (this._dirty) await this._doSave();
  },

  async _doSave() {
    if (!this._doc || !this._dirty) return;
    if (this._saving) return this._saving;
    const f = this._f();
    if (!f) { this._dirty = false; return; }
    const token = this._loadToken;
    const dataset = this._dataset;
    const body = JSON.stringify({ doc: this._doc, base_version: this._doc.version || 0 });
    this._dirty = false;
    this._saving = (async () => {
      try {
        const res = await f(`/api/datasets/${encodeURIComponent(dataset)}/exports`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body,
        });
        if (token !== this._loadToken) return;
        if (res.status === 409) {
          // Someone else saved first. Their copy wins; ours is dropped, and the
          // sheet says so rather than silently overwriting theirs.
          await this._reloadAfterConflict();
          return;
        }
        if (!res.ok) {
          let msg = `HTTP ${res.status}`;
          try { msg = (await res.json()).error || msg; } catch (_) {}
          this._dirty = true;
          this._emit("error", { message: `The export folders could not be saved: ${msg}` });
          return;
        }
        const r = await res.json();
        if (token !== this._loadToken) return;
        this._doc.version = r.version;
        this._doc.saved_at = r.saved_at;
        this._emit("saved", { version: r.version });
        // Edits made while the request was in flight go out in the next save.
        if (this._dirty) this.save();
      } catch (e) {
        if (token !== this._loadToken) return;
        this._dirty = true;
        this._emit("error", { message: `The export folders could not be saved: ${e && e.message || e}` });
      } finally {
        this._saving = null;
      }
    })();
    return this._saving;
  },

  async _reloadAfterConflict() {
    const f = this._f();
    const token = this._loadToken;
    try {
      const res = await f(this._api(), { method: "GET", headers: { Accept: "application/json" } });
      if (token !== this._loadToken || !res.ok) return;
      const doc = await res.json();
      if (token !== this._loadToken) return;
      this._doc = this._normalise(doc);
      if (!this._doc.active || !this.folder(this._doc.active)) {
        this._doc.active = this._doc.folders.length ? this._doc.folders[this._doc.folders.length - 1].id : null;
      }
      this._dirty = false;
      this._emit("conflict", { message: "These folders were changed in another window. Showing that version." });
    } catch (_) { /* the next mutation tries again */ }
  },

  // ---- assets ----------------------------------------------------------------
  // Store one frozen payload. `body` is a Blob, an ArrayBuffer, a typed array
  // or a string; `contentType` picks the extension on the server. Resolves
  // with the asset ref {id, ext} an item keeps in `assets`.
  async putAsset(body, contentType, id) {
    const f = this._f();
    if (!f || !this._dataset) throw new Error("no dataset is open");
    const assetId = id || this.newId("a");
    const payload = (typeof body === "string") ? new TextEncoder().encode(body) : body;
    const res = await f(this._api(`/assets/${encodeURIComponent(assetId)}`), {
      method: "POST", headers: { "Content-Type": contentType }, body: payload,
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch (_) {}
      throw new Error(`The item could not be stored: ${msg}`);
    }
    const r = await res.json();
    return { id: r.id, ext: r.ext, bytes: r.bytes };
  },

  assetUrl(ref, dataset) {
    if (!ref || !ref.id || !ref.ext) return null;
    const ds = dataset || this._dataset;
    return `/datasets/${encodeURIComponent(ds)}/exports/assets/${encodeURIComponent(ref.id)}.${ref.ext}`;
  },

  async deleteAsset(id) {
    const f = this._f();
    if (!f || !this._dataset) return 0;
    const res = await f(this._api(`/assets/${encodeURIComponent(id)}`), { method: "DELETE" });
    if (!res.ok) return 0;
    try { return (await res.json()).removed || 0; } catch (_) { return 0; }
  },

  // Sweep assets no item refers to. Called by the sheet once an Undo offer
  // has expired, after the document itself is saved.
  async gc() {
    await this.flush();
    const f = this._f();
    if (!f || !this._dataset) return [];
    const res = await f(this._api("/gc"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (!res.ok) return [];
    try { return (await res.json()).removed || []; } catch (_) { return []; }
  },

  // ---- preferences (per browser, a convenience, never state) ----------------
  _prefs: null,
  prefs() {
    if (this._prefs) return this._prefs;
    let stored = null;
    try { stored = JSON.parse((typeof localStorage !== "undefined" && localStorage.getItem(this.PREFS_KEY)) || "null"); } catch (_) {}
    this._prefs = Object.assign({}, this.PREF_DEFAULTS, stored && typeof stored === "object" ? stored : {});
    return this._prefs;
  },
  pref(key) { return this.prefs()[key]; },
  setPref(key, value) {
    const p = this.prefs();
    p[key] = value;
    try { if (typeof localStorage !== "undefined") localStorage.setItem(this.PREFS_KEY, JSON.stringify(p)); } catch (_) {}
    this._emit("prefs", { key, value });
    return value;
  },
};

if (typeof window !== "undefined") window.EXPORT_FOLDERS = EXPORT_FOLDERS;
if (typeof module !== "undefined" && module.exports) module.exports = EXPORT_FOLDERS;
