// PointillViz — the Export sheet: folders, their items, and the one Export.
//
// ONE SHEET, TWO ENTRANCES. The toolbar's folder button opens it; so does
// every "+" beside a plot, a result or a view, with the new item highlighted
// and its title ready to type. It takes the whole window as a mode of its
// own; Esc or "Back to the viewer" closes it.
//
// WHAT IT SHOWS (left to right)
//   folders    one row per folder; the active one is where "+" puts things
//              and is simply the last one clicked. Rename by clicking the
//              name; a new folder appears from an item's Move to… menu or
//              the button at the bottom.
//   the folder its settings as a header — Cells (scope), Columns, Save as,
//              Design — then its items in export order (drag to reorder;
//              that order numbers the files), then Export.
//   preview    for the selected item: picture or numbers, when it was taken,
//              where it goes in the file, Open / Remove.
//
// THE MODEL IS exportFolders.js. This file renders it and never holds state
// of its own beyond "which item is selected" and "which popover is open".
// Every edit goes through EXPORT_FOLDERS, which saves and notifies; the
// toolbar badge follows the same notifications through dataexport.js.
//
// EXPORT. The AnnData writer lives on the server: Save writes the folder's
// .h5ad into the dataset's exports folder. The folder menu's Save CSV bundle
// writes the registry's CSV bundle beside it, with this folder's Columns
// choice applied.
const EXPORT_SHEET = {
  EL_ID: "export-sheet",
  UNDO_MS: 8000,

  _el: null,
  _open: false,
  _selected: null,         // item id shown in the preview column
  _editing: null,          // item id whose title is being typed
  _pop: null,              // the open popover's {el, anchor, close}
  _multi: new Set(),       // items gathered with Cmd/Ctrl-click (for a figure)
  _view: "item",           // the right column: the selected item, the file as it will be written, or a saved file
  _saved: null,            // {files: [...], pending} — the bundles written so far (/exports/files)
  _csvSaved: null,         // {folderId, file, dir, at}: the CSV bundle saved in this session
  _savedFile: null,        // the saved file shown in the right column
  _plan: null,             // {key, data, pending} — the server's plan of the file
  _fileEditing: null,      // obs name whose rename field is open
  _origOpen: new Set(),    // the parts of the file view whose dataset entries are laid out (View)
  _dragCol: null,          // obs name being dragged in the file view
  _unsub: null,
  _drag: null,
  _busy: false,
  _returnFocus: null,
  _gcTimer: 0,

  // ---- lifecycle -------------------------------------------------------------
  isOpen() { return this._open; },

  init() {
    if (this._unsub || typeof EXPORT_FOLDERS === "undefined") return;
    this._unsub = EXPORT_FOLDERS.onChange((type, d) => this._onStore(type, d));
  },

  // `opts.select` — item id to show in the preview; `opts.edit` — start
  // editing that item's title (the "+" entrance).
  open(opts) {
    this.init();
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return false;
    const el = this._ensureEl();
    if (!el) return false;
    if (typeof REPORT_WORKSPACE !== "undefined" && REPORT_WORKSPACE.isOpen()) REPORT_WORKSPACE.close({ toSheet: false });
    const was = this._open;
    this._open = true;
    if (!was) this._returnFocus = document.activeElement;
    el.hidden = false;
    // Two frames so the opening transition has a "from" state to leave.
    requestAnimationFrame(() => requestAnimationFrame(() => el.classList.add("is-open")));
    // Opened on an item: the Items view, whichever view the sheet was left in.
    if (opts && opts.select) {
      const hit = EXPORT_FOLDERS.findItem(opts.select);
      if (hit) { EXPORT_FOLDERS.setActive(hit.folder.id); this._selected = opts.select; this._view = "item"; }
    }
    this.render();
    if (opts && opts.edit && opts.select) this._editTitle(opts.select);
    else if (!was) { const close = el.querySelector(".xs-close"); if (close) close.focus({ preventScroll: true }); }
    if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT._syncButton();
    return true;
  },

  close() {
    if (!this._open) return false;
    this._closePop();
    this._open = false;
    this._editing = null;
    const el = this._el;
    if (el) {
      el.classList.remove("is-open");
      el.hidden = true;
    }
    const back = this._returnFocus;
    this._returnFocus = null;
    if (back && back.isConnected && typeof back.focus === "function") {
      try { back.focus({ preventScroll: true }); } catch (_) {}
    }
    if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT._syncButton();
    return true;
  },

  toggle(opts) { return this._open ? this.close() : this.open(opts); },

  // Escape unwinds one layer: a popover, a title being typed, then the sheet.
  onEscape() {
    if (!this._open) return false;
    if (this._pop) { this._closePop(); return true; }
    if (this._editing) { this._editing = null; this.render(); return true; }
    this.close();
    return true;
  },

  hideForViewExit() { return this.close(); },
  resetForDatasetSwitch() { this._selected = null; this._editing = null; return this.close(); },

  // ---- the "+" entrance --------------------------------------------------------
  // Put `spec` into the active folder and, per the user's preferences, open the
  // sheet on it with the title ready to type. Returns the item.
  add(spec, opts) {
    this.init();
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return null;
    const item = EXPORT_FOLDERS.addItem(null, spec);
    if (!item) return null;
    const folder = EXPORT_FOLDERS.active();
    const openIt = (opts && "open" in opts) ? !!opts.open : EXPORT_FOLDERS.pref("openOnAdd") !== false;
    const ask = (opts && "ask" in opts) ? !!opts.ask : EXPORT_FOLDERS.pref("askTitle") !== false;
    if (openIt) this.open({ select: item.id, edit: ask });
    else this._say(`Added to ${folder ? folder.name : "the export"} · ${item.title}`);
    return item;
  },

  // ---- store notifications -----------------------------------------------------
  _onStore(type, d) {
    // The store's own messages come and go with its saves; a message about
    // an export (a finished file, a refusal) stays until the next action.
    if (type === "error" || type === "conflict") this._status(d.message, type === "error" ? "err" : "warn", "store");
    else if (type === "saved") { const el = this._el && this._el.querySelector(".xs-status"); if (el && el.dataset.source === "store") this._status(""); }
    if (type === "unload") { this._selected = null; this._editing = null; this._plan = null; this._saved = null; this._savedFile = null; this._csvSaved = null; this._origOpen.clear(); this._view = "item"; this.close(); return; }
    if (!this._open) return;
    // A name being typed must not be re-rendered out from under the caret —
    // the debounced save's own "saved" notification arrives mid-word. The
    // commit that ends the edit renders everything that changed meanwhile.
    if (this._isTyping()) return;
    this.render();
  },

  // ---- rendering ---------------------------------------------------------------
  render() {
    if (!this._el || !this._open) return;
    const F = EXPORT_FOLDERS;
    if (!F.isLoaded()) { this.close(); return; }
    const folder = F.active();
    if (this._selected && !F.findItem(this._selected)) this._selected = null;
    this._renderViews(folder);
    this._renderFolders(folder);
    this._renderSaved();
    this._renderHead(folder);
    this._renderItems(folder);
    this._renderPreview(folder);
    this._renderFoot(folder);
  },

  // ---- the two views of a folder ---------------------------------------------------
  // Items: what was collected, each with when it was taken (the list) and
  // what it is (the inspector). AnnData file: the file those items make, with
  // a wire from every item to where it lands. A written file, when one is
  // picked under "Files written", is a third, temporary view.
  _renderViews(folder) {
    const nav = this._el.querySelector(".xs-views");
    nav.innerHTML = "";
    const tabs = [["item", "Items", "photo_library", String(folder.items.length)], ["file", "AnnData file", "account_tree", ""]];
    if (this._savedFile) tabs.push(["saved", this._savedFile.folder_slug ? this._savedFile.folder_slug.replace(/_/g, " ") + ".h5ad" : "Written file", "description", ""]);
    const cur = this._view === "file" || this._view === "saved" ? this._view : "item";
    for (const [id, label, icon, count] of tabs) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "xs-aside-tab xs-view-tab" + (id === cur ? " is-on" : "");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(id === cur));
      b.dataset.view = id;
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span class="xs-view-label"></span>`
                  + (count ? `<span class="xs-view-count">${count}</span>` : "");
      b.querySelector(".xs-view-label").textContent = label;
      b.onclick = () => { this._view = id; this.render(); };
      nav.appendChild(b);
    }
    const ds = this._el.querySelector(".xs-title-ds");
    ds.textContent = (typeof VIEWER !== "undefined" && VIEWER.meta) ? (VIEWER.meta.title || VIEWER.meta.name || "") : "";
    this._el.querySelector(".xs-work").classList.toggle("is-file", cur !== "item");
    this._el.classList.toggle("is-file-view", cur !== "item");
  },

  // ---- saved files: the bundles written so far ------------------------------------
  // Listed under the folders; clicking one browses its .h5ad in the right
  // column (exportFileBrowser.js) — the written file, not the plan.
  _renderSaved() {
    const F = EXPORT_FOLDERS;
    const host = this._el.querySelector(".xs-saved");
    if (!this._saved) { this._saved = { files: [], pending: true, dataset: F.dataset() }; this._fetchSaved(); }
    const files = this._saved.files || [];
    host.hidden = !files.length;
    const list = host.querySelector(".xs-saved-list");
    list.innerHTML = "";
    for (const f of files) {
      const li = document.createElement("li");
      li.className = "xs-saved-file" + (this._view === "saved" && this._savedFile && this._savedFile.h5ad === f.h5ad ? " is-active" : "");
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.innerHTML = `<span class="material-symbols-outlined xs-saved-icon" aria-hidden="true">description</span><span class="xs-saved-name"></span><span class="xs-saved-sub"></span>`;
      li.querySelector(".xs-saved-name").textContent = f.folder_slug.replace(/_/g, " ") + ".h5ad";
      li.querySelector(".xs-saved-sub").textContent = `${this._when(f.modified)} · ${this._size(f.bytes)}`;
      li.title = f.h5ad;
      const pick = () => { this._savedFile = f; this._view = "saved"; this.render(); };
      li.addEventListener("click", pick);
      li.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); } });
      list.appendChild(li);
    }
  },

  async _fetchSaved() {
    const F = EXPORT_FOLDERS;
    const dataset = F.dataset();
    try {
      const res = await fetch(F._api("/files"), { headers: { Accept: "application/json" } });
      const r = res.ok ? await res.json() : { files: [] };
      if (!F.isLoaded() || F.dataset() !== dataset) return;
      // Each file carries the folder it is in, for the file browser to say.
      this._saved = { files: (r.files || []).map(f => Object.assign({ dir: r.dir || null }, f)), dataset };
      if (this._open && !this._isTyping()) this.render();
    } catch (_) {
      this._saved = { files: [], dataset };
    }
  },
  _refreshSaved() { this._saved = null; if (this._open) this.render(); },

  _renderFolders(active) {
    const F = EXPORT_FOLDERS;
    const list = this._el.querySelector(".xs-folder-list");
    list.innerHTML = "";
    for (const fo of F.folders()) {
      const li = document.createElement("li");
      li.className = "xs-folder" + (fo.id === active.id ? " is-active" : "");
      li.dataset.id = fo.id;
      li.tabIndex = 0;
      li.setAttribute("role", "button");
      li.setAttribute("aria-pressed", String(fo.id === active.id));
      const icon = document.createElement("span");
      icon.className = "material-symbols-outlined xs-folder-icon" + (fo.items.length ? " is-filled" : "");
      icon.textContent = "folder";
      const name = document.createElement("span");
      name.className = "xs-folder-name";
      name.textContent = fo.name;
      name.title = fo.name;
      const n = document.createElement("span");
      n.className = "xs-folder-count";
      n.textContent = fo.items.length ? String(fo.items.length) : "";
      li.append(icon, name, n);
      const pick = () => { if (F.setActive(fo.id)) { this._selected = null; } this.render(); };
      li.addEventListener("click", (e) => {
        // The active folder's name is edited in place; another folder is
        // first made active (Finder: select, then click again to rename).
        if (fo.id === active.id && e.target === name) { this._editFolderName(fo, name); return; }
        pick();
      });
      li.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(); }
        else if (e.key === "F2") { e.preventDefault(); this._editFolderName(fo, name); }
      });
      // Items can be dragged onto another folder.
      li.addEventListener("dragover", (e) => {
        if (!this._drag || fo.id === active.id) return;
        e.preventDefault();
        li.classList.add("is-drop");
      });
      li.addEventListener("dragleave", () => li.classList.remove("is-drop"));
      li.addEventListener("drop", (e) => {
        li.classList.remove("is-drop");
        if (!this._drag) return;
        e.preventDefault();
        const id = this._drag;
        this._dragEnd();
        if (F.moveItem(id, fo.id)) this._say(`Moved to ${fo.name}`);
      });
      const more = document.createElement("button");
      more.type = "button";
      more.className = "btn-mini xs-more";
      more.title = "Folder actions";
      more.setAttribute("aria-label", `Actions for ${fo.name}`);
      more.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">more_horiz</span>';
      more.onclick = (e) => { e.stopPropagation(); this._folderMenu(fo, more); };
      li.appendChild(more);
      list.appendChild(li);
    }
  },

  _renderHead(folder) {
    const F = EXPORT_FOLDERS;
    const el = this._el;
    const name = el.querySelector(".xs-folder-title");
    name.textContent = folder.name;
    name.onclick = () => this._editFolderName(folder, name);
    const by = el.querySelector(".xs-folder-by");
    const bits = [];
    if (folder.created_by) bits.push(folder.created_by);
    bits.push(folder.exported_at ? `exported ${this._clock(folder.exported_at)}` : `created ${this._clock(folder.created)}`);
    by.textContent = bits.join(" · ");

    const scope = el.querySelector(".xs-scope");
    scope.querySelector(".xs-chip-value").textContent = this._scopeLabel(folder);
    scope.onclick = () => this._scopeMenu(folder, scope);

    // Columns: the count from the plan when it is in (every obs column the
    // file will carry), the dataset's own columns until then. Click opens
    // the file view, where order, names and inclusion are edited.
    const cols = el.querySelector(".xs-columns");
    const plan = this._planData(folder);
    if (plan) {
      const inc = plan.obs.filter(o => o.included).length;
      cols.querySelector(".xs-chip-value").textContent = `${inc} of ${plan.obs.length}`;
    } else {
      const all = this._datasetColumns();
      const excluded = new Set((folder.columns && folder.columns.excluded) || []);
      const kept = all.filter(c => !excluded.has(c.key)).length;
      cols.querySelector(".xs-chip-value").textContent = all.length ? `${kept} of ${all.length}` : "—";
    }
    cols.setAttribute("aria-expanded", String(this._view === "file"));
    cols.onclick = () => { this._view = this._view === "file" ? "item" : "file"; this.render(); };

    const fmt = el.querySelector(".xs-format");
    fmt.value = folder.format || "anndata";
    fmt.onchange = () => F.setFolderProps(folder.id, { format: fmt.value });

    const design = el.querySelector(".xs-design");
    design.onclick = () => this._design(folder);
  },

  _renderItems(folder) {
    const list = this._el.querySelector(".xs-items");
    list.innerHTML = "";
    const empty = this._el.querySelector(".xs-empty");
    if (!folder.items.length) {
      empty.hidden = false;
      empty.innerHTML = "Nothing in this folder yet. Press <b>+</b> beside a plot, a result or a selection to put it here, "
                      + "or <kbd>C</kbd> to keep the view on screen.";
      return;
    }
    empty.hidden = true;
    folder.items.forEach((it, i) => list.appendChild(this._row(folder, it, i)));
  },

  _row(folder, it, index) {
    const F = EXPORT_FOLDERS;
    const li = document.createElement("li");
    li.className = "xs-item" + (it.id === this._selected ? " is-selected" : "") + (it.status === "stale" ? " is-stale" : "");
    li.dataset.id = it.id;
    li.tabIndex = 0;
    li.draggable = this._editing !== it.id;

    const num = document.createElement("span");
    num.className = "xs-item-num";
    num.textContent = String(index + 1).padStart(2, "0");

    const thumb = document.createElement("span");
    thumb.className = "xs-item-thumb";
    const img = this._thumbUrl(it);
    if (img) {
      const im = document.createElement("img");
      im.alt = "";
      im.src = img;
      thumb.appendChild(im);
    } else {
      const ic = document.createElement("span");
      ic.className = "material-symbols-outlined";
      ic.textContent = this._kindIcon(this._kindOf(it));
      thumb.appendChild(ic);
    }

    const main = document.createElement("span");
    main.className = "xs-item-main";
    if (this._editing === it.id) {
      const input = document.createElement("input");
      input.className = "input xs-item-input";
      input.value = it.title;
      input.spellcheck = false;
      input.setAttribute("aria-label", "Title of this item");
      let done = false;
      const commit = (keep) => {
        if (done) return;
        done = true;
        this._editing = null;
        if (keep) F.retitle(it.id, input.value);
        this.render();
      };
      input.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Enter") { e.preventDefault(); commit(true); }
        else if (e.key === "Escape") { e.preventDefault(); commit(false); }
      });
      input.addEventListener("blur", () => commit(true));
      main.appendChild(input);
      requestAnimationFrame(() => { input.focus(); input.select(); });
    } else {
      const title = document.createElement("span");
      title.className = "xs-item-title";
      title.textContent = it.title;
      title.title = "Click to rename";
      title.addEventListener("click", (e) => { e.stopPropagation(); this._editTitle(it.id); });
      main.appendChild(title);
    }
    const sub = document.createElement("span");
    sub.className = "xs-item-sub";
    const bits = [this._kindLabel(this._kindOf(it)), this._clock(it.created)];
    if (it.meta && Number.isFinite(it.meta.cells)) bits.push(`${it.meta.cells.toLocaleString()} cells`);
    if (it.dataset && it.dataset !== F.dataset()) bits.push(`from ${it.dataset}`);
    sub.textContent = bits.join(" · ");
    main.appendChild(sub);

    const flags = document.createElement("span");
    flags.className = "xs-item-flags";
    if (it.status === "stale") flags.appendChild(this._flag("stale", "The result this was taken from has changed"));
    if (folder.exported_at && !it.exported) flags.appendChild(this._flag("new", "Added since this folder was last exported"));
    if (!it.recipe) flags.appendChild(this._flag("frozen", "Kept as it was made; cannot be reopened"));

    const more = document.createElement("button");
    more.type = "button";
    more.className = "btn-mini xs-more";
    more.title = "Item actions";
    more.setAttribute("aria-label", `Actions for ${it.title}`);
    more.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">more_horiz</span>';
    more.onclick = (e) => { e.stopPropagation(); this._itemMenu(it, more); };

    if (this._multi.has(it.id)) li.classList.add("is-multi");
    li.append(num, thumb, main, flags, more);
    // Click selects (the preview follows); Cmd/Ctrl-click gathers several —
    // that is how views are combined into a figure.
    li.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey) {
        if (this._selected && !this._multi.has(this._selected)) this._multi.add(this._selected);
        if (this._multi.has(it.id)) this._multi.delete(it.id); else this._multi.add(it.id);
      } else {
        this._multi.clear();
      }
      this._selected = it.id;
      this._view = "item";          // clicking an item shows the item, whatever the column showed
      this.render();
    });
    li.addEventListener("keydown", (e) => this._rowKey(e, it));

    // Drag to reorder, like the capture gallery: the row is the handle.
    li.addEventListener("dragstart", (e) => {
      this._drag = it.id;
      li.classList.add("is-dragging");
      try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", it.id); } catch (_) {}
    });
    li.addEventListener("dragend", () => this._dragEnd());
    li.addEventListener("dragover", (e) => {
      if (!this._drag || this._drag === it.id) return;
      e.preventDefault();
      const r = li.getBoundingClientRect(), after = e.clientY > r.top + r.height / 2;
      li.classList.toggle("drop-after", after);
      li.classList.toggle("drop-before", !after);
    });
    li.addEventListener("dragleave", () => li.classList.remove("drop-before", "drop-after"));
    li.addEventListener("drop", (e) => {
      if (!this._drag) return;
      e.preventDefault();
      const after = li.classList.contains("drop-after");
      const id = this._drag;
      this._dragEnd();
      const from = F.findItem(id);
      if (!from) return;
      if (from.folder.id !== folder.id) { F.moveItem(id, folder.id, index + (after ? 1 : 0)); return; }
      let to = index + (after ? 1 : 0);
      if (from.index < to) to--;
      F.reorderItem(id, to);
    });
    return li;
  },

  _flag(kind, title) {
    const s = document.createElement("span");
    s.className = "xs-flag xs-flag-" + kind;
    s.textContent = kind;
    s.title = title;
    return s;
  },

  _rowKey(e, it) {
    if (e.target !== e.currentTarget) return;
    if (e.key === "Enter") { e.preventDefault(); this._editTitle(it.id); }
    else if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); this._remove(it.id); }
    else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      e.preventDefault();
      const hit = EXPORT_FOLDERS.findItem(it.id);
      if (hit && EXPORT_FOLDERS.reorderItem(it.id, hit.index + (e.key === "ArrowUp" ? -1 : 1))) this._focusRow(it.id);
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      const rows = Array.from(this._el.querySelectorAll(".xs-item"));
      const i = rows.indexOf(e.currentTarget);
      const next = rows[i + (e.key === "ArrowUp" ? -1 : 1)];
      if (next) next.focus();
    }
  },

  _focusRow(id) {
    requestAnimationFrame(() => {
      const li = this._el && this._el.querySelector(`.xs-item[data-id="${CSS.escape(id)}"]`);
      if (li) li.focus();
    });
  },

  _dragEnd() {
    this._drag = null;
    if (!this._el) return;
    this._el.querySelectorAll(".xs-item, .xs-folder").forEach(el => el.classList.remove("is-dragging", "drop-before", "drop-after", "is-drop"));
  },

  _renderPreview(folder) {
    const F = EXPORT_FOLDERS;
    const aside = this._el.querySelector(".xs-preview");
    const hit = this._selected ? F.findItem(this._selected) : null;
    aside.classList.toggle("is-file", this._view === "file" || this._view === "saved");
    if (this._view === "file") { aside.hidden = false; this._renderFile(folder, aside); return; }
    if (this._view === "saved") {
      aside.hidden = false;
      if (!this._savedFile || typeof EXPORT_FILE_BROWSER === "undefined") { this._view = "item"; this.render(); return; }
      // Rendered once per file: the browser keeps its own expanded state and
      // previews; a re-render of the sheet must not fold it shut.
      if (aside.dataset.savedFile !== this._savedFile.h5ad) {
        aside.innerHTML = "";
        const host = document.createElement("div");
        host.className = "xs-saved-browser";
        aside.appendChild(host);
        aside.dataset.savedFile = this._savedFile.h5ad;
        EXPORT_FILE_BROWSER.render(host, F.dataset(), this._savedFile);
      }
      return;
    }
    aside.dataset.savedFile = "";
    if (!hit) { aside.hidden = false; aside.innerHTML = ""; aside.appendChild(this._guide(folder)); return; }
    const it = hit.item;
    aside.hidden = false;
    aside.innerHTML = "";

    const pic = document.createElement("div");
    pic.className = "xs-pv-pic";
    const img = this._imageUrl(it);
    if (img) {
      const im = document.createElement("img");
      im.alt = it.title;
      im.src = img;
      pic.appendChild(im);
    } else if (this._kindOf(it) === "table") {
      pic.classList.add("is-table");
      this._tablePreview(it, pic);
    } else {
      const ic = document.createElement("span");
      ic.className = "material-symbols-outlined";
      ic.textContent = this._kindIcon(this._kindOf(it));
      pic.appendChild(ic);
    }
    aside.appendChild(pic);

    const h = document.createElement("h4");
    h.className = "xs-pv-title";
    h.textContent = it.title;
    aside.appendChild(h);

    const dl = document.createElement("dl");
    dl.className = "xs-pv-facts";
    const row = (k, v) => {
      if (v == null || v === "") return;
      const dt = document.createElement("dt"); dt.textContent = k;
      const dd = document.createElement("dd"); dd.textContent = String(v);
      dl.append(dt, dd);
    };
    row("Kind", this._kindLabel(this._kindOf(it)) + (it.recipe ? "" : " · frozen"));
    row("Taken", this._when(it.created));
    if (it.modified && it.modified !== it.created) row("Changed", this._when(it.modified));
    if (it.dataset && it.dataset !== F.dataset()) row("From", it.dataset);
    const m = it.meta || {};
    if (m.pages) row("Pages", m.pages);
    if (m.size_kb) row("Size", `${m.size_kb} kB`);
    if (Array.isArray(m.pathways) && m.pathways.length) row("Pathways", m.pathways.join(", "));
    if (m.goes_to) row("Goes to", m.goes_to);
    if (it.status === "stale") row("Status", "stale — the result this was taken from has changed");
    aside.appendChild(dl);
    // Saved with this plot: the parameters, under the labels of the plot's
    // declared fields, so what Open can change is what is listed here.
    if (m.params && typeof m.params === "object" && Object.keys(m.params).length) {
      const box = document.createElement("div");
      box.className = "xs-pv-params";
      const hh = document.createElement("h5"); hh.className = "xs-pv-params-h";
      const editable = typeof EXPORT_PARAMS !== "undefined" && EXPORT_PARAMS.canOpen(it);
      hh.textContent = editable ? "Saved with this plot · Open to change" : "Saved with this plot";
      box.appendChild(hh);
      const fields = (typeof EXPORT_PARAMS !== "undefined") ? EXPORT_PARAMS.fieldsOf(it) : [];
      const labelOf = (k) => { const f = fields.find(x => x.key === k || x.param === k); return f ? (f.label || k) : k.replace(/_/g, " "); };
      const pdl = document.createElement("dl");
      for (const [k, v] of Object.entries(m.params)) {
        if (v == null || v === "") continue;
        const dt = document.createElement("dt"); dt.textContent = labelOf(k);
        const dd = document.createElement("dd"); dd.textContent = Array.isArray(v) ? v.join(", ") : (typeof v === "object" ? JSON.stringify(v) : String(v));
        pdl.append(dt, dd);
      }
      box.appendChild(pdl);
      aside.appendChild(box);
    }

    const acts = document.createElement("div");
    acts.className = "xs-pv-actions";
    const mk = (label, icon, fn, opts) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "btn" + (opts && opts.primary ? " btn-primary" : "");
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span>${label}</span>`;
      if (opts && opts.title) b.title = opts.title;
      if (opts && opts.disabled) b.disabled = true;
      b.onclick = fn;
      return b;
    };
    const isPlot = it.recipe && it.recipe.module === "plot";
    const isDesign = it.kind === "figure" && it.recipe && it.recipe.module === "design";
    if (isDesign) {
      acts.appendChild(mk("Edit design", "design_services", () => this._editDesign(it), {
        primary: typeof REPORT_WORKSPACE !== "undefined",
        disabled: typeof REPORT_WORKSPACE === "undefined",
        title: "Open this figure on the Design canvas",
      }));
    } else acts.appendChild(mk(isPlot ? "Open · change its settings" : "Open in the viewer", isPlot ? "tune" : "settings_backup_restore", () => this._openItem(it), {
      primary: this._canOpen(it),
      disabled: !this._canOpen(it),
      title: !this._canOpen(it) ? "This item was kept as it was made and cannot be reopened"
        : "Puts the viewer back the way it was when this was taken. Change it, then save it or save it as new — "
          + "what you were looking at before comes back afterwards.",
    }));
    if (it.kind === "selection") {
      const cmp = mk("Compare with…", "compare_arrows", () => this._compareMenu(it, cmp), {
        title: "Region comparison between these cells and another kept selection (or the one on screen)",
      });
      cmp.setAttribute("aria-haspopup", "menu");
      acts.appendChild(cmp);
    }
    const gathered = this._gatheredViews(it);
    if (gathered.length >= 2) {
      acts.appendChild(mk(`Figure of ${gathered.length}`, "grid_view", () => this._composeFigure(gathered.map(v => v.id)),
                          { title: "Set the gathered views out as the panels of one figure" }));
    }
    const minor = document.createElement("div");
    minor.className = "xs-pv-minor";
    acts.appendChild(minor);
    minor.appendChild(mk("Remove", "delete", () => this._remove(it.id)));
    aside.insertBefore(acts, aside.querySelector(".xs-pv-facts"));
  },

  // ---- the guide: what a folder is for, shown while no item is selected ---------------
  _guide(folder) {
    const box = document.createElement("div");
    box.className = "xs-guide";
    const n = folder.items.length;
    box.innerHTML = `
      <h4 class="xs-guide-h">${n ? "Pick an item to see it" : "This folder is empty"}</h4>
      <ol class="xs-guide-steps">
        <li><span class="material-symbols-outlined" aria-hidden="true">library_add</span>
          <div><b>Collect moments</b><span>Press <kbd>+</kbd> beside a plot, a result or a selection, or <kbd>C</kbd> to keep the view. Every item remembers when it was taken and how the viewer looked.</span></div></li>
        <li><span class="material-symbols-outlined" aria-hidden="true">settings_backup_restore</span>
          <div><b>Go back to any of them</b><span>Open puts the viewer back exactly as it was. Change it, then save it or save it as new — what you were looking at before comes back afterwards.</span></div></li>
        <li><span class="material-symbols-outlined" aria-hidden="true">account_tree</span>
          <div><b>See where it lands</b><span>The AnnData file view shows every column, matrix and table the file will hold, with a line from each item to its place.</span></div></li>
        <li><span class="material-symbols-outlined" aria-hidden="true">save</span>
          <div><b>Save it</b><span>Save one .h5ad with all results into the dataset's exports folder; the footer says which files were written and where.</span></div></li>
      </ol>`;
    return box;
  },

  // ---- comparing two kept selections ---------------------------------------------------
  // A kept selection can be set against another one (or against the cells
  // selected on screen) in the Region comparison, without editing either.
  _compareMenu(it, anchor) {
    const F = EXPORT_FOLDERS;
    const others = F.items().filter(x => x.kind === "selection" && x.id !== it.id);
    const P = (typeof POLYGON !== "undefined") ? POLYGON : null;
    const onScreen = P && P.selectedIndices && P.selectedIndices.length ? P.selectedIndices : null;
    const entries = [{ heading: `${it.title} as region A, against…` }];
    for (const o of others) entries.push({ label: o.title, icon: "gesture_select", sub: this._clock(o.created), run: () => this._compare(it, o) });
    if (onScreen) entries.push({ label: "the cells selected on screen", icon: "polyline", sub: `${onScreen.length.toLocaleString()} cells`,
                                 run: () => this._compare(it, { title: "the selection on screen", cells: Uint32Array.from(onScreen) }) });
    if (entries.length === 1) entries.push({ label: "No other selection kept yet", icon: "info", disabled: true, run: () => {} });
    this._menu(anchor, entries);
  },
  async _compare(a, b) {
    if (typeof COMPARE === "undefined" || typeof EXPORT_FRAME === "undefined") { this._status("The region comparison is not available here.", "err"); return false; }
    const cellsOf = async (x) => {
      if (x.cells) return Array.from(x.cells);
      const got = await EXPORT_FRAME._column(x);
      const out = [];
      if (got) for (let i = 0; i < got.values.length; i++) if (got.values[i]) out.push(i);
      return out;
    };
    try {
      const A = await cellsOf(a), B = await cellsOf(b);
      if (!A.length || !B.length) throw new Error("one of the two selections holds no cells");
      this.close();
      COMPARE.init();
      COMPARE._restoreRegions({ a: A, b: B, sourceA: "lasso" });
      this._say(`Comparing “${a.title}” (A) with “${b.title}” (B)`);
      return true;
    } catch (e) {
      this._status("Could not compare: " + ((e && e.message) || e), "err");
      return false;
    }
  },

  // ---- the file view: the .h5ad as it will be written ---------------------------------
  // Rendered from the server's plan (export_build.plan — the writer's own
  // functions, nothing written), so what is shown is what the file will be.
  // obs rows: tick to include, drag or ▲▼ to order, click a pv_ name to
  // rename, each with the first values and where it comes from.
  _asideTabs(active) {
    const row = document.createElement("div");
    row.className = "xs-aside-tabs";
    row.setAttribute("role", "tablist");
    const tabs = [["item", "Item", "crop_square"], ["file", "File", "account_tree"]];
    if (this._savedFile) tabs.push(["saved", "Saved", "description"]);
    for (const [id, label, icon] of tabs) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "xs-aside-tab" + (id === active ? " is-on" : "");
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(id === active));
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span><span>${label}</span>`;
      b.disabled = id === "item" && !this._selected;
      b.onclick = () => { this._view = id; this.render(); };
      row.appendChild(b);
    }
    return row;
  },

  _renderFile(folder, aside) {
    const plan = this._planData(folder);
    aside.innerHTML = "";
    const head = document.createElement("div");
    head.className = "xs-file-head";
    if (!plan) {
      head.innerHTML = `<span class="xs-file-title">adata</span><span class="xs-file-sub">${this._plan && this._plan.error ? "" : "Reading the plan…"}</span>`;
      aside.appendChild(head);
      if (this._plan && this._plan.error) {
        const p = document.createElement("p"); p.className = "xs-file-problem"; p.textContent = this._plan.error; aside.appendChild(p);
      }
      return;
    }
    head.innerHTML = `<span class="xs-file-title">adata</span><span class="xs-file-sub"></span>`;
    head.querySelector(".xs-file-sub").textContent =
      `${plan.n_obs.toLocaleString()} cells × ${(plan.n_vars || 0).toLocaleString()} genes · from the ${plan.source} ${plan.source === "original" ? "file" : "data"}`;
    aside.appendChild(head);
    for (const msg of plan.problems || []) {
      const p = document.createElement("p"); p.className = "xs-file-problem"; p.textContent = msg; aside.appendChild(p);
    }
    for (const msg of plan.notes || []) {
      const p = document.createElement("p"); p.className = "xs-file-note"; p.textContent = msg; aside.appendChild(p);
    }

    // The board: the folder's items on the left, the file on the right, and a
    // wire from every item to each place it lands (obs columns, uns tables,
    // figures). Hovering either end lights that item's wires.
    const board = document.createElement("div");
    board.className = "xs-board";
    const cards = document.createElement("div");
    cards.className = "xs-board-items";
    const wires = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    wires.setAttribute("class", "xs-wires");
    wires.setAttribute("aria-hidden", "true");
    const tree = document.createElement("div");
    tree.className = "xs-tree";
    board.append(cards, wires, tree);
    aside.appendChild(board);
    this._boardCards(folder, plan, cards);

    // ---- obs ----
    const inc = plan.obs.filter(o => o.included), exc = plan.obs.filter(o => !o.included);
    const obsSec = this._treeSection(tree, "obs", `${inc.length} column${inc.length === 1 ? "" : "s"}`, "drag or ▲▼ to order · tick to include · the pencil renames a pv_ column");
    if (typeof COLUMNS_WORKSPACE !== "undefined") {
      const b = document.createElement("button");
      b.type = "button"; b.className = "btn-mini xs-tree-edit";
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">table_chart</span><span>Edit as table</span>`;
      b.title = "Header, order, names and the first rows, side by side";
      b.onclick = () => { this.close(); COLUMNS_WORKSPACE.open(); };
      obsSec.querySelector(".xs-tree-h").appendChild(b);
    }
    const previews = this._datasetPreviews();
    // The whole table first — the first rows with every included column side
    // by side, in the file's order and under its names.
    {
      const r = this._plainRow("obs as a table", `${inc.length} columns · the first rows`);
      r.classList.add("xs-obs-table-row");
      this._expandable(r, (pane) => this._obsTablePreview(plan, inc, previews, pane));
      obsSec.appendChild(r);
    }
    // The dataset's own columns fold into one row, standing where the first
    // of them stands; View lays them out. What the folder adds stays in sight,
    // in the file's order either way.
    const own = (o) => o.origin === "dataset";
    const ownIn = inc.filter(own), ownOut = exc.filter(own);
    const obsOpen = this._origOpen.has("obs");
    const seen = [];                      // on screen, in the file's order: a column, or null for the folded row
    if (!ownIn.length && ownOut.length) seen.push(null);
    for (const o of inc) {
      if (!own(o)) { seen.push(o); continue; }
      if (o === ownIn[0]) seen.push(null);
      if (obsOpen) seen.push(o);
    }
    // ▲▼ step over what is on screen. Folded, the dataset's columns are one
    // block: a column passes all of them at once. Open, the folded row is a
    // heading and the step is to the next column.
    const step = (k, dir) => {
      for (let j = k + dir; j >= 0 && j < seen.length; j += dir) {
        if (seen[j]) return inc.indexOf(seen[j]);
        if (!obsOpen && ownIn.length) return inc.indexOf(dir < 0 ? ownIn[0] : ownIn[ownIn.length - 1]);
      }
      return -1;
    };
    seen.forEach((o, k) => {
      if (o) { obsSec.appendChild(this._obsRow(folder, o, inc.indexOf(o), inc, previews, { up: step(k, -1), down: step(k, 1) })); return; }
      obsSec.appendChild(this._origRow("obs", this._count(ownIn.length, "column") + (ownOut.length ? ` · ${ownOut.length} not in the file` : "")));
    });
    const out = exc.filter(o => obsOpen || !own(o));
    if (out.length) {
      const h = document.createElement("div");
      h.className = "xs-tree-sub";
      h.textContent = `not in the file (${out.length})`;
      obsSec.appendChild(h);
      out.forEach((o) => obsSec.appendChild(this._obsRow(folder, o, -1, inc, previews)));
    }

    // ---- obsm / var / layers ----
    // Every row opens to the same bounded preview the upload wizard and
    // Sample Quality Control show: the dataset's entries read from the
    // original file (or, for the converted data, from what the viewer holds),
    // the folder's own entries from their frozen assets.
    // obsm, var and layers are the dataset's own: each folds whole into one row.
    const obsmIn = plan.obsm.filter(m => m.included !== false);
    const obsm = this._treeSection(tree, "obsm", `${obsmIn.length} of ${plan.obsm.length}`, "tick to include a matrix");
    if (plan.obsm.length) {
      const left = plan.obsm.length - obsmIn.length;
      obsm.appendChild(this._origRow("obsm", this._count(obsmIn.length, "matrix", "matrices") + (left ? ` · ${left} not in the file` : "")));
      if (this._origOpen.has("obsm")) {
        for (const m of plan.obsm) {
          obsm.appendChild(this._listRow(folder, { field: "excluded_obsm", name: m.name, kind: "obsm", included: m.included !== false,
            sub: m.shape ? m.shape.join(" × ") : "", preview: (pane) => this._srcPreview(plan, "obsm", m.name, pane) }));
        }
      }
    }
    const varSec = this._treeSection(tree, "var", `${(plan.n_vars || 0).toLocaleString()} genes`);
    {
      const rows = (plan.var && plan.var.column_rows) || ((plan.var && plan.var.columns) || []).map(c => ({ name: c, included: true }));
      const names = rows.filter(x => x.included).map(x => x.name);
      const left = rows.length - names.length;
      varSec.appendChild(this._origRow("var", "var_names" + (names.length ? ` · ${this._count(names.length, "column")}` : "") + (left ? ` · ${left} not in the file` : "")));
      if (this._origOpen.has("var")) {
        const r = this._plainRow("var_names", "the gene names");
        this._expandable(r, (pane) => this._srcPreview(plan, "var", null, pane));
        varSec.appendChild(r);
        let outHead = false;
        rows.forEach((x) => {
          if (!x.included && !outHead) { outHead = true; const h = document.createElement("div"); h.className = "xs-tree-sub"; h.textContent = "not in the file"; varSec.appendChild(h); }
          varSec.appendChild(this._listRow(folder, { field: "excluded_var", name: x.name, kind: "var", included: x.included, sub: "column",
            index: names.indexOf(x.name), names, preview: (pane) => this._srcPreview(plan, "var", x.name, pane) }));
        });
        if (!(plan.var && plan.var.columns && plan.var.columns.length) && plan.source === "converted") {
          varSec.appendChild(this._plainRow("—", "no var metadata from the converted data"));
        }
      }
    }
    if (plan.layers && plan.layers.length) {
      const lay = this._treeSection(tree, "layers", `${plan.layers.length}`);
      lay.appendChild(this._origRow("layers", this._count(plan.layers.length, "layer")));
      if (this._origOpen.has("layers")) {
        for (const l of plan.layers) {
          const r = this._plainRow(l.name, l.shape ? l.shape.join(" × ") : "");
          this._expandable(r, (pane) => this._srcPreview(plan, "layers", l.name, pane));
          lay.appendChild(r);
        }
      }
    }

    // ---- uns ----
    // The dataset's own entries fold into one row where the first of them
    // stands; the folder's tables and the manifest stay in sight.
    const uns = this._treeSection(tree, "uns", `${plan.uns.length}`);
    const unsOwn = plan.uns.filter(u => u.origin === "dataset");
    const unsOpen = this._origOpen.has("uns");
    for (const u of plan.uns) {
      if (u.origin === "dataset") {
        if (u === unsOwn[0]) uns.appendChild(this._origRow("uns", this._count(unsOwn.length, "entry", "entries")));
        if (!unsOpen) continue;
      }
      const r = this._plainRow(u.name, u.what || (u.origin === "dataset" ? "from the dataset" : ""));
      if (u.item_id) { this._fromLink(r, u.item_id, u.item_title); r.dataset.item = u.item_id; r.classList.add("is-new"); }
      if (u.origin === "dataset") this._expandable(r, (pane) => this._srcPreview(plan, "uns", u.name, pane));
      else if (u.item_id) this._expandable(r, (pane) => this._itemUnsPreview(u, pane));
      uns.appendChild(r);
    }

    // ---- X ----
    const xSec = this._treeSection(tree, "X", plan.include_x ? "expression matrix" : "left out");
    const xRow = document.createElement("div");
    xRow.className = "xs-tree-row";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = folder.include_x !== false;
    cb.setAttribute("aria-label", "Include the expression matrix");
    cb.onchange = () => EXPORT_FOLDERS.setFolderProps(folder.id, { include_x: cb.checked });
    const xt = document.createElement("span");
    xt.className = "xs-tree-name";
    xt.textContent = plan.X && plan.X.available
      ? `${(plan.X.shape || []).join(" × ")}${plan.X.sparse ? ` · sparse${plan.X.nnz ? ` · ${plan.X.nnz.toLocaleString()} values` : ""}` : ""}`
      : (plan.include_x ? "no matrix in this dataset" : "not included");
    xRow.append(cb, xt);
    if (plan.X && plan.X.available) this._expandable(xRow, (pane) => this._srcPreview(plan, "X", null, pane), { after: cb });
    xSec.appendChild(xRow);

    // ---- figures ----
    const figs = this._treeSection(tree, "figures/", `${plan.figures.length}`);
    for (const f of plan.figures) {
      const r = this._plainRow(f.path.replace(/^figures\//, ""), f.kind);
      this._fromLink(r, f.item_id, f.item_title);
      if (f.item_id) { r.dataset.item = f.item_id; r.classList.add("is-new"); }
      this._expandable(r, (pane) => this._figurePreview(f, pane));
      figs.appendChild(r);
    }
    if (!plan.figures.length) figs.appendChild(this._plainRow("—", "views, figures and documents of this folder"));
    this._wire(board);
  },

  // The left column of the board: one card per item, with what it adds.
  _boardCards(folder, plan, host) {
    const lands = new Map();
    const note = (id, txt) => { if (!id) return; if (!lands.has(id)) lands.set(id, []); lands.get(id).push(txt); };
    for (const o of plan.obs) if (o.item_id) note(o.item_id, `obs · ${o.name}`);
    for (const u of plan.uns) if (u.item_id) note(u.item_id, `uns · ${u.name}`);
    for (const f of plan.figures) if (f.item_id) note(f.item_id, f.path);
    const h = document.createElement("h5");
    h.className = "xs-board-h";
    h.innerHTML = `<span>From this folder</span><span class="xs-board-h-sub">new in the file</span>`;
    host.appendChild(h);
    if (!folder.items.length) {
      const p = document.createElement("p"); p.className = "xs-board-empty";
      p.textContent = "Nothing collected yet — the file holds the dataset as it is.";
      host.appendChild(p);
    }
    for (const it of folder.items) {
      const c = document.createElement("button");
      c.type = "button";
      const where = lands.get(it.id) || [];
      c.className = "xs-board-card" + (where.length ? "" : " is-nowhere");
      c.dataset.item = it.id;
      const img = this._thumbUrl(it);
      c.innerHTML = `<span class="xs-board-thumb">${img ? `<img alt="" src="${img}">` : `<span class="material-symbols-outlined">${this._kindIcon(this._kindOf(it))}</span>`}</span>`
                  + `<span class="xs-board-main"><span class="xs-board-title"></span><span class="xs-board-sub"></span></span>`;
      c.querySelector(".xs-board-title").textContent = it.title;
      c.querySelector(".xs-board-sub").textContent = where.length
        ? (where.length === 1 ? where[0] : `${where.length} places · ${where[0]} …`)
        : "not in the file";
      c.title = where.length ? where.join("\n") : "This item adds nothing to the .h5ad";
      c.onclick = () => { this._selected = it.id; this._view = "item"; this.render(); };
      host.appendChild(c);
    }
  },

  // Draws the wires of a board and keeps them drawn while it scrolls,
  // resizes, or a row opens its preview.
  _wire(board) {
    const svg = board.querySelector(".xs-wires");
    const NS = "http://www.w3.org/2000/svg";
    const draw = () => {
      if (!board.isConnected) return;
      const B = board.getBoundingClientRect();
      svg.setAttribute("width", String(board.scrollWidth));
      svg.setAttribute("height", String(board.scrollHeight));
      svg.innerHTML = "";
      for (const card of board.querySelectorAll(".xs-board-card[data-item]")) {
        const rows = board.querySelectorAll(`.xs-tree [data-item="${CSS.escape(card.dataset.item)}"]`);
        if (!rows.length) continue;
        const a = card.getBoundingClientRect();
        const x1 = a.right - B.left + board.scrollLeft, y1 = a.top + a.height / 2 - B.top + board.scrollTop;
        for (const row of rows) {
          const r = row.getBoundingClientRect();
          if (!r.height) continue;
          const x2 = r.left - B.left + board.scrollLeft - 2, y2 = r.top + Math.min(r.height, 28) / 2 - B.top + board.scrollTop;
          const dx = Math.max(24, (x2 - x1) * 0.55);
          const g = document.createElementNS(NS, "g");
          g.setAttribute("class", "xs-wire");
          g.dataset.item = card.dataset.item;
          const d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`;
          for (const cls of ["xs-wire-halo", "xs-wire-core"]) {
            const p = document.createElementNS(NS, "path");
            p.setAttribute("class", cls); p.setAttribute("d", d);
            g.appendChild(p);
          }
          const dot = document.createElementNS(NS, "circle");
          dot.setAttribute("class", "xs-wire-end"); dot.setAttribute("cx", x2); dot.setAttribute("cy", y2); dot.setAttribute("r", "3");
          g.appendChild(dot);
          svg.appendChild(g);
        }
      }
    };
    let raf = 0;
    const soon = () => { if (!raf) raf = requestAnimationFrame(() => { raf = 0; draw(); }); };
    if (this._boardRO) this._boardRO.disconnect();
    if (typeof ResizeObserver !== "undefined") {
      this._boardRO = new ResizeObserver(soon);
      this._boardRO.observe(board);
      const tree = board.querySelector(".xs-tree"); if (tree) this._boardRO.observe(tree);
    }
    board.addEventListener("scroll", soon, { passive: true });
    const scroller = board.closest(".xs-preview");
    if (scroller) scroller.addEventListener("scroll", soon, { passive: true });
    // Lighting: an item's card, its wires and its rows, from either end.
    const light = (id) => {
      board.classList.toggle("is-lit", !!id);
      for (const el of board.querySelectorAll(".is-lit-item")) el.classList.remove("is-lit-item");
      if (!id) return;
      for (const el of board.querySelectorAll(`[data-item="${CSS.escape(id)}"]`)) el.classList.add("is-lit-item");
    };
    board.addEventListener("pointerover", (e) => {
      const t = e.target.closest && e.target.closest("[data-item]");
      light(t ? t.dataset.item : null);
    });
    board.addEventListener("pointerleave", () => light(null));
    soon();
  },

  // ---- previews inside the file view ----------------------------------------------
  // A row that opens: a chevron at its start, a pane at its end that the
  // loader fills on the first click. Previews are bounded reads — ten rows
  // of one entry — the same discipline as the AnnData-model routes.
  _expandable(row, loader, opts) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xs-tree-chev";
    btn.title = "Preview";
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">chevron_right</span>`;
    const pane = document.createElement("div");
    pane.className = "xs-tree-pane";
    pane.hidden = true;
    btn.onclick = async (e) => {
      e.stopPropagation();
      const open = pane.hidden;
      pane.hidden = !open;
      btn.setAttribute("aria-expanded", String(open));
      row.classList.toggle("is-expanded", open);
      if (open && !pane.dataset.loaded) {
        pane.innerHTML = `<p class="adm-preview-note">Reading…</p>`;
        try { await loader(pane); pane.dataset.loaded = "1"; }
        catch (err) { pane.innerHTML = `<p class="adm-stats-error">Preview unavailable — ${escapeHtml((err && err.payload && err.payload.error) || (err && err.message) || String(err))}</p>`; }
      }
    };
    const anchor = opts && opts.after ? opts.after.nextSibling : row.firstChild;
    row.insertBefore(btn, anchor);
    row.appendChild(pane);
    row.classList.add("is-expandable");
    // The name — the whole row — opens the preview, as an entry does on the
    // Sample Quality Control page. Controls inside the row keep their own
    // job: the tick, the ▲▼, the rename pencil, the "from" link, the pane.
    row.addEventListener("click", (e) => {
      if (e.target.closest("input, button, a, .xs-tree-ctl, .xs-tree-from, .xs-tree-pane, .xs-tree-input")) return;
      btn.click();
    });
    row.classList.add("is-clickable");
    return pane;
  },

  // An entry of the dataset: read from the original .h5ad through the
  // AnnData-model route (bounded, header-first), or — for the converted data
  // — a dataset obs column from what the viewer holds. The rows shown are the
  // source's first rows; the file carries the scope's cells.
  async _srcPreview(plan, category, key, pane) {
    const F = EXPORT_FOLDERS;
    const title = escapeHtml(key ? `${category}['${key}']` : category === "var" ? "var_names" : category);
    if (plan.source === "original") {
      const d = await apiJSON("/api/qc/adata_preview", { dataset: F.dataset(), category, key, limit: 10 });
      if (d.available === false) { pane.innerHTML = `<p class="adm-preview-note">not available (${escapeHtml(d.reason || "")})</p>`; return; }
      let html;
      if (d.kind === "column") html = ADATA_PREVIEW.columnHtml(d, { titleHtml: title });
      else if (d.kind === "matrix") html = ADATA_PREVIEW.matrixHtml(d, { titleHtml: title });
      else if (d.kind === "index") html = ADATA_PREVIEW.indexHtml(d, { titleHtml: title });
      else if (category === "uns") html = ADATA_PREVIEW.unsHtml(d, { titleHtml: title });
      else html = ADATA_PREVIEW.structureHtml({ titleHtml: title, facts: [["dtype", d.dtype], ["shape", (d.shape || []).join(" × ")]] });
      pane.innerHTML = html + this._scopeNote(plan);
      return;
    }
    if (category === "obs" && key) {
      const cols = this._datasetPreviewColumns();
      const col = cols[this._sanitize(key)];
      if (col) {
        const n = Math.min(10, this._nCells());
        const head = [], labels = [];
        for (let i = 0; i < n; i++) { head.push(col.format(i)); labels.push(`cell_${i}`); }
        const numeric = col.type !== "category" && col.type !== "bool";
        pane.innerHTML = ADATA_PREVIEW.columnHtml({ dtype: col.type === "category" ? "category" : (col.type || "float"), n_total: this._nCells(), head, head_row_labels: labels,
                                                    is_numeric: numeric, cardinality: col.categories ? col.categories.length : null }, { titleHtml: title }) + this._scopeNote(plan);
        return;
      }
    }
    pane.innerHTML = `<p class="adm-preview-note">No preview from the converted data for ${title}; the written file can be browsed under Saved files.</p>`;
  },

  // The first rows of obs with every included column: dataset columns from
  // the viewer's own values, the folder's columns from the sample each item
  // froze. Five rows are enough to read the header and the kind of value.
  async _obsTablePreview(plan, inc, previews, pane) {
    const n = 5;
    const cols = inc.map(o => {
      let vals = null;
      if (Array.isArray(o.sample)) vals = o.sample;
      else if (o.origin === "dataset" && previews[o.key]) vals = previews[o.key];
      else if (o.key === "pv_region") vals = null;
      return { name: o.name, vals };
    });
    const head = `<tr><th></th>${cols.map(c => `<th title="${escapeHtml(c.name)}">${escapeHtml(c.name)}</th>`).join("")}</tr>`;
    const rows = [];
    for (let i = 0; i < n; i++) {
      rows.push(`<tr><th>cell_${i}</th>${cols.map(c => {
        const v = c.vals ? c.vals[i] : undefined;
        return `<td>${v == null || v === "" ? "—" : escapeHtml(String(v))}</td>`;
      }).join("")}</tr>`);
    }
    const blind = cols.filter(c => !c.vals).length;
    pane.innerHTML = `<div class="adm-preview-head"><span class="adm-preview-title">obs</span><span class="adm-preview-sub">${plan.n_obs.toLocaleString()} rows × ${cols.length} columns</span></div>
      <p class="adm-section-title">Preview</p>
      <table class="adm-preview-table adm-preview-matrix"><thead>${head}</thead><tbody>${rows.join("")}</tbody></table>
      <p class="adm-preview-note">showing ${n} of ${plan.n_obs.toLocaleString()} rows, in the order and under the names the file will carry${blind ? ` · ${blind} column${blind === 1 ? "" : "s"} without values here (open the row for its preview)` : ""}</p>`;
  },

  _scopeNote(plan) {
    return (plan.n_obs < plan.n_cells)
      ? `<p class="adm-preview-note">the source's first rows — the file holds ${plan.n_obs.toLocaleString()} of ${plan.n_cells.toLocaleString()} cells</p>` : "";
  },

  // The registry's reference columns with their format(), by sanitised name.
  _datasetPreviewColumns() {
    const out = {};
    if (typeof EXPORT_REGISTRY === "undefined") return out;
    const ctx = EXPORT_REGISTRY.ctx();
    if (!ctx) return out;
    for (const p of EXPORT_REGISTRY.providers()) {
      if (p.group !== "reference" || p.kind !== "cells" || !EXPORT_REGISTRY.availability(p, ctx).ok) continue;
      const payload = EXPORT_REGISTRY.outline(p, ctx, null);
      if (!payload || payload.__error) continue;
      for (const col of (payload.columns || [])) out[this._sanitize(col.name)] = col;
    }
    return out;
  },

  // A folder column: its frozen asset, decoded — the first ten values with
  // the item's own statistics beside them.
  async _itemColumnPreview(o, pane) {
    const F = EXPORT_FOLDERS;
    const hit = F.findItem(o.item_id);
    const col = hit && ((hit.item.payload || {}).columns || []).find(c => c.name === o.original);
    if (!col || !col.asset) throw new Error("the column's frozen values are not on this item");
    const res = await fetch(F.assetUrl(col.asset, hit.item.dataset));
    if (!res.ok) throw new Error("the frozen values could not be read");
    const buf = await res.arrayBuffer();
    const T = { float32: Float32Array, float64: Float64Array, uint8: Uint8Array, uint16: Uint16Array, uint32: Uint32Array,
                int8: Int8Array, int16: Int16Array, int32: Int32Array }[col.dtype] || Uint8Array;
    const arr = new T(buf);
    const n = Math.min(10, arr.length);
    const head = [], labels = [];
    for (let i = 0; i < n; i++) {
      labels.push(`cell_${i}`);
      const v = arr[i];
      if (col.type === "category") head.push(col.categories && v < col.categories.length ? col.categories[v] : null);
      else if (col.type === "bool") head.push(v ? "true" : "false");
      else head.push(Number.isFinite(v) ? Number(v.toPrecision(5)) : null);
    }
    const s = col.stats || {};
    const extra = [
      s.min != null ? ADATA_PREVIEW.statRow("min", ADATA_PREVIEW.fmtFloat(s.min, 2)) : "",
      s.max != null ? ADATA_PREVIEW.statRow("max", ADATA_PREVIEW.fmtFloat(s.max, 2)) : "",
      s.missing != null ? ADATA_PREVIEW.statRow("missing", ADATA_PREVIEW.fmtInt(s.missing)) : "",
      s.ones != null ? ADATA_PREVIEW.statRow("inside", ADATA_PREVIEW.fmtInt(s.ones)) : "",
    ].join("");
    pane.innerHTML = ADATA_PREVIEW.columnHtml({
      dtype: col.type === "category" ? "category" : col.type === "bool" ? "bool" : col.dtype, n_total: arr.length,
      head, head_row_labels: labels, is_numeric: col.type !== "category" && col.type !== "bool",
      cardinality: col.categories ? col.categories.length : null,
    }, { titleHtml: escapeHtml(`obs['${o.name}']`), extraStatsHtml: extra })
      + `<p class="adm-preview-note">from “${escapeHtml(o.item_title || "")}” · every cell of the dataset; the file keeps the scope's</p>`;
  },

  // A folder table or geometry in uns: the first rows of the frozen JSON.
  async _itemUnsPreview(u, pane) {
    const F = EXPORT_FOLDERS;
    const hit = F.findItem(u.item_id);
    if (!hit) throw new Error("the item is no longer in this folder");
    const slug = u.name.replace(/^pv_/, "");
    const payload = hit.item.payload || {};
    const table = (payload.tables || []).find(t => this._sanitize(t.name) === slug);
    const obj = (payload.objects || []).find(t => this._sanitize(t.name) === slug);
    const ref = (table || obj || {}).asset;
    if (!ref) throw new Error("no frozen data for this entry");
    const res = await fetch(F.assetUrl(ref, hit.item.dataset));
    if (!res.ok) throw new Error("the frozen data could not be read");
    const data = await res.json();
    const title = escapeHtml(`uns['${u.name}']`);
    if (table) { pane.innerHTML = this._tableHtml(`uns['${u.name}']`, data, 10, { section: true }); return; }
    const keys = Object.keys(data || {});
    pane.innerHTML = `<div class="adm-preview-head"><span class="adm-preview-title">${title}</span><span class="adm-preview-sub">dict</span></div>
      <div class="adm-chips">${keys.map(k => `<span class="adm-chip">${escapeHtml(k)}</span>`).join(" ")}</div><p class="adm-preview-note">${keys.length} keys</p>`;
  },

  // A figure: its picture, as the item holds it.
  async _figurePreview(f, pane) {
    const F = EXPORT_FOLDERS;
    const hit = F.findItem(f.item_id);
    const it = hit && hit.item;
    const url = it && it.assets && (it.assets.thumb || it.assets.image) ? F.assetUrl(it.assets.thumb || it.assets.image, it.dataset) : null;
    if (!url) { pane.innerHTML = `<p class="adm-preview-note">${escapeHtml(f.kind === "document" ? "a document — no picture to show" : "no picture on this item")}</p>`; return; }
    pane.innerHTML = `<img class="xs-tree-img" alt="">`;
    pane.querySelector("img").src = url;
  },

  _treeSection(tree, name, count, hint) {
    const sec = document.createElement("section");
    sec.className = "xs-tree-sec";
    const h = document.createElement("h5");
    h.className = "xs-tree-h";
    h.innerHTML = `<span class="xs-tree-key"></span><span class="xs-tree-count"></span>`;
    h.querySelector(".xs-tree-key").textContent = name;
    h.querySelector(".xs-tree-count").textContent = count || "";
    if (hint) h.title = hint;
    sec.appendChild(h);
    tree.appendChild(sec);
    return sec;
  },

  // "Original data and metadata": the dataset's own entries of one part of
  // the file (obs, obsm, var, layers, uns), folded into one row. View lays
  // them out one per row; the choice holds while the dataset is open.
  _origRow(key, sub) {
    const open = this._origOpen.has(key);
    const r = this._plainRow("Original data and metadata", sub);
    r.classList.add("xs-orig-row", "is-clickable");
    r.classList.toggle("is-open", open);
    r.dataset.orig = key;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn-mini xs-orig-view";
    b.setAttribute("aria-expanded", String(open));
    b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">${open ? "visibility_off" : "visibility"}</span><span>${open ? "Hide" : "View"}</span>`;
    b.title = open ? "Fold them back into one row" : "Show them one per row";
    b.onclick = (e) => {
      e.stopPropagation();
      if (open) this._origOpen.delete(key); else this._origOpen.add(key);
      const sc = this._el && this._el.querySelector(".xs-preview"), top = sc ? sc.scrollTop : 0;
      this.render();
      if (sc) sc.scrollTop = top;
    };
    r.appendChild(b);
    r.addEventListener("click", () => b.click());
    return r;
  },
  _count(n, one, many) { return `${n.toLocaleString()} ${n === 1 ? one : (many || one + "s")}`; },

  _plainRow(name, sub) {
    const r = document.createElement("div");
    r.className = "xs-tree-row";
    r.innerHTML = `<span class="xs-tree-name"></span><span class="xs-tree-sub-text"></span>`;
    r.querySelector(".xs-tree-name").textContent = name;
    r.querySelector(".xs-tree-sub-text").textContent = sub || "";
    return r;
  },

  _fromLink(row, itemId, title) {
    if (!itemId) return;
    const b = document.createElement("button");
    b.type = "button";
    b.className = "xs-tree-from";
    b.textContent = `from “${title}”`;
    b.title = "Show this item";
    b.onclick = () => { this._selected = itemId; this._view = "item"; this.render(); };
    row.appendChild(b);
  },

  // One obs row. `i` is its position among the included columns (-1 when
  // excluded); `nav` the positions ▲ and ▼ move it to (-1: no move), which
  // default to its neighbours in the file.
  _obsRow(folder, o, i, included, previews, nav) {
    const F = EXPORT_FOLDERS;
    const r = document.createElement("div");
    r.className = "xs-tree-row xs-obs-row" + (o.included ? "" : " is-out") + (o.collides ? " is-bad" : "");
    r.dataset.name = o.name;
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !!o.included;
    cb.disabled = !!o.fixed;
    cb.setAttribute("aria-label", `Include obs['${o.name}']`);
    cb.onchange = () => this._setColumns(folder, (c) => {
      const ex = new Set(c.excluded);
      if (cb.checked) ex.delete(this._columnKey(o)); else ex.add(this._columnKey(o));
      c.excluded = Array.from(ex);
    });
    r.appendChild(cb);

    const nameWrap = document.createElement("span");
    nameWrap.className = "xs-tree-name";
    if (this._fileEditing === o.name && o.origin === "item") {
      const input = document.createElement("input");
      input.className = "input xs-tree-input";
      input.value = o.name.replace(/^pv_/, "");
      input.spellcheck = false;
      input.setAttribute("aria-label", `New name for obs['${o.name}']`);
      let done = false;
      const commit = (keep) => {
        if (done) return;
        done = true;
        this._fileEditing = null;
        if (keep) {
          const v = input.value.trim();
          this._setColumns(folder, (c) => {
            if (!v || v === o.original) delete c.renames[o.key]; else c.renames[o.key] = v;
          });
        }
        // Rendered here, not from the store's notification: that one arrives
        // while this field is still in the DOM and rightly holds off.
        this.render();
      };
      input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); commit(true); } else if (e.key === "Escape") { e.preventDefault(); commit(false); } });
      input.addEventListener("blur", () => commit(true));
      const pre = document.createElement("span"); pre.className = "xs-tree-prefix"; pre.textContent = "pv_";
      nameWrap.append(pre, input);
      requestAnimationFrame(() => { input.focus(); input.select(); });
    } else {
      const n = document.createElement("span");
      n.className = "xs-tree-colname";
      n.textContent = o.name;
      nameWrap.appendChild(n);
      if (o.origin === "item") {
        const pen = document.createElement("button");
        pen.type = "button";
        pen.className = "xs-tree-rename";
        pen.title = "Rename";
        pen.setAttribute("aria-label", `Rename obs['${o.name}']`);
        pen.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">edit</span>`;
        pen.onclick = (e) => { e.stopPropagation(); this._fileEditing = o.name; this.render(); };
        nameWrap.appendChild(pen);
      }
    }
    r.appendChild(nameWrap);

    const meta = document.createElement("span");
    meta.className = "xs-tree-meta";
    const bits = [o.dtype || o.type || ""];
    if (o.levels != null) bits.push(`${o.levels} level${o.levels === 1 ? "" : "s"}`);
    if (o.unit) bits.push(o.unit);
    meta.textContent = bits.filter(Boolean).join(" · ");
    r.appendChild(meta);

    const prev = document.createElement("span");
    prev.className = "xs-tree-preview";
    prev.textContent = this._previewText(o, previews);
    prev.title = prev.textContent;
    r.appendChild(prev);

    if (o.item_id) { this._fromLink(r, o.item_id, o.item_title); r.dataset.item = o.item_id; r.classList.add("is-new"); }
    if (o.collides) { const w = document.createElement("span"); w.className = "xs-tree-warn"; w.textContent = "name taken"; r.appendChild(w); }

    if (o.included && !o.fixed) {
      const ctl = document.createElement("span");
      ctl.className = "xs-tree-ctl";
      const to = nav || { up: i - 1, down: i + 1 < included.length ? i + 1 : -1 };
      const mv = (dir, label) => {
        const b = document.createElement("button");
        const j = dir < 0 ? to.up : to.down;
        b.type = "button"; b.className = "xs-tree-move"; b.textContent = dir < 0 ? "▲" : "▼"; b.title = label;
        b.disabled = j < 0;
        b.onclick = () => this._moveColumn(folder, included, i, j);
        return b;
      };
      ctl.append(mv(-1, "Move up"), mv(1, "Move down"));
      r.appendChild(ctl);
      r.draggable = true;
      r.addEventListener("dragstart", (e) => { this._dragCol = o.name; r.classList.add("is-dragging"); try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", o.name); } catch (_) {} });
      r.addEventListener("dragend", () => { this._dragCol = null; this._el.querySelectorAll(".xs-obs-row").forEach(el => el.classList.remove("is-dragging", "drop-before", "drop-after")); });
      r.addEventListener("dragover", (e) => {
        if (!this._dragCol || this._dragCol === o.name) return;
        e.preventDefault();
        const b = r.getBoundingClientRect(), after = e.clientY > b.top + b.height / 2;
        r.classList.toggle("drop-after", after); r.classList.toggle("drop-before", !after);
      });
      r.addEventListener("dragleave", () => r.classList.remove("drop-before", "drop-after"));
      r.addEventListener("drop", (e) => {
        if (!this._dragCol) return;
        e.preventDefault();
        const after = r.classList.contains("drop-after");
        const from = included.findIndex(x => x.name === this._dragCol);
        let to = i + (after ? 1 : 0);
        if (from < to) to--;
        this._dragCol = null;
        if (from >= 0) this._moveColumn(folder, included, from, to);
      });
    }
    const plan = this._planData(folder);
    if (plan && !o.fixed) {
      this._expandable(r, (pane) => o.origin === "item" ? this._itemColumnPreview(o, pane) : this._srcPreview(plan, "obs", o.name, pane), { after: cb });
    }
    return r;
  },

  _previewText(o, previews) {
    let vals = null;
    if (Array.isArray(o.sample)) vals = o.sample;
    else if (o.origin === "dataset" && previews[o.key]) vals = previews[o.key];
    else if (o.key === "pv_region" && Array.isArray(o.categories)) return o.categories.join(", ");
    if (!vals || !vals.length) return "";
    const shown = vals.slice(0, 6).map(v => v == null || v === "" ? "—" : String(v));
    let t = shown.join(", ") + (vals.length > 6 ? ", …" : "");
    const s = o.stats || {};
    if (s.min != null && s.max != null) t += `   (${s.min} … ${s.max}${s.missing ? `, ${s.missing} missing` : ""})`;
    else if (s.ones != null) t += `   (${s.ones.toLocaleString()} inside)`;
    else if (s.missing) t += `   (${s.missing} missing)`;
    return t;
  },

  // The first values of the dataset's own columns, from the registry's
  // reference providers (the same format() the CSV bundle writes with).
  _datasetPreviews() {
    const out = {};
    if (typeof EXPORT_REGISTRY === "undefined") return out;
    const ctx = EXPORT_REGISTRY.ctx();
    if (!ctx) return out;
    const n = Math.min(6, ctx.nCells);
    for (const p of EXPORT_REGISTRY.providers()) {
      if (p.group !== "reference" || p.kind !== "cells" || !EXPORT_REGISTRY.availability(p, ctx).ok) continue;
      const payload = EXPORT_REGISTRY.outline(p, ctx, null);
      if (!payload || payload.__error) continue;
      for (const col of (payload.columns || [])) {
        const key = this._sanitize(col.name);
        const vals = [];
        for (let i = 0; i < n; i++) { try { vals.push(col.format(i)); } catch (_) { vals.push(""); } }
        out[key] = vals;
      }
    }
    return out;
  },
  _sanitize(s) { return String(s || "").trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase(); },

  // The key the folder's `columns.excluded` records for a plan row: an item
  // column's own key, or the registry's recipe key of the dataset column.
  _columnKey(o) {
    if (o.origin === "item") return o.key;
    const hit = this._datasetColumns().find(c => this._sanitize(c.name) === o.key);
    return hit ? hit.key : `dataset\u0000${o.name}`;
  },

  _setColumns(folder, mutate) {
    const c = { excluded: [], renames: {}, order: [], excluded_var: [], order_var: [], excluded_obsm: [], ...(folder.columns || {}) };
    c.excluded = Array.from(c.excluded || []);
    c.renames = Object.assign({}, c.renames || {});
    c.order = Array.from(c.order || []);
    c.excluded_var = Array.from(c.excluded_var || []);
    c.order_var = Array.from(c.order_var || []);
    c.excluded_obsm = Array.from(c.excluded_obsm || []);
    mutate(c);
    const empty = !c.excluded.length && !Object.keys(c.renames).length && !c.order.length
               && !c.excluded_var.length && !c.order_var.length && !c.excluded_obsm.length;
    EXPORT_FOLDERS.setFolderProps(folder.id, { columns: empty ? null : c });
  },

  // A tick on a list the plan carries by name (var columns, obsm matrices).
  _tick(folder, field, name, on) {
    this._setColumns(folder, (c) => {
      const ex = new Set(c[field]);
      if (on) ex.delete(name); else ex.add(name);
      c[field] = Array.from(ex);
    });
  },
  _moveVar(folder, names, from, to) {
    const list = names.slice();
    const j = Math.max(0, Math.min(list.length - 1, to));
    if (from < 0 || from === j) return;
    const [n] = list.splice(from, 1);
    list.splice(j, 0, n);
    this._setColumns(folder, (c) => { c.order_var = list; });
  },
  // One row of a ticked list: a checkbox, the name, what it is, and (for var
  // columns) ▲▼ and drag to order; opens to the same bounded preview.
  _listRow(folder, { field, name, sub, included, index, names, preview, kind }) {
    const r = document.createElement("div");
    r.className = "xs-tree-row xs-list-row" + (included ? "" : " is-out");
    r.dataset.name = name; r.dataset.kind = kind;
    const cb = document.createElement("input");
    cb.type = "checkbox"; cb.checked = included;
    cb.setAttribute("aria-label", `Include ${kind}['${name}']`);
    cb.onchange = () => this._tick(folder, field, name, cb.checked);
    const nm = document.createElement("span"); nm.className = "xs-tree-name";
    const n = document.createElement("span"); n.className = "xs-tree-colname"; n.textContent = name; nm.appendChild(n);
    const meta = document.createElement("span"); meta.className = "xs-tree-meta"; meta.textContent = sub || "";
    r.append(cb, nm, meta);
    if (included && kind === "var" && names) {
      const ctl = document.createElement("span"); ctl.className = "xs-tree-ctl";
      const mv = (dir, label) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "xs-tree-move"; b.textContent = dir < 0 ? "▲" : "▼"; b.title = label;
        b.disabled = (dir < 0 && index <= 0) || (dir > 0 && index >= names.length - 1);
        b.onclick = () => this._moveVar(folder, names, index, index + dir);
        return b;
      };
      ctl.append(mv(-1, "Move up"), mv(1, "Move down"));
      r.appendChild(ctl);
      r.draggable = true;
      r.addEventListener("dragstart", (e) => { this._dragVar = name; r.classList.add("is-dragging"); try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", name); } catch (_) {} });
      r.addEventListener("dragend", () => { this._dragVar = null; this._el.querySelectorAll(".xs-list-row").forEach(el => el.classList.remove("is-dragging", "drop-before", "drop-after")); });
      r.addEventListener("dragover", (e) => {
        if (!this._dragVar || this._dragVar === name) return;
        e.preventDefault();
        const b = r.getBoundingClientRect(), after = e.clientY > b.top + b.height / 2;
        r.classList.toggle("drop-after", after); r.classList.toggle("drop-before", !after);
      });
      r.addEventListener("dragleave", () => r.classList.remove("drop-before", "drop-after"));
      r.addEventListener("drop", (e) => {
        if (!this._dragVar) return;
        e.preventDefault();
        const after = r.classList.contains("drop-after");
        const from = names.indexOf(this._dragVar);
        let to = index + (after ? 1 : 0);
        if (from < to) to--;
        this._dragVar = null;
        if (from >= 0) this._moveVar(folder, names, from, to);
      });
    }
    if (preview) this._expandable(r, preview, { after: cb });
    return r;
  },

  _moveColumn(folder, included, from, to) {
    const names = included.map(o => o.name);
    const j = Math.max(0, Math.min(names.length - 1, to));
    if (from < 0 || from === j) return;
    const [n] = names.splice(from, 1);
    names.splice(j, 0, n);
    this._setColumns(folder, (c) => { c.order = names; });
  },

  // ---- the plan, cached against what changes the file -----------------------------
  _planKey(folder) {
    return JSON.stringify([folder.id, folder.items.map(it => [it.id, it.modified]), folder.scope, folder.columns, folder.include_x !== false]);
  },
  _planData(folder) {
    const key = this._planKey(folder);
    if (this._plan && this._plan.key === key) return this._plan.data;
    if (!this._plan || this._plan.key !== key) {
      const prev = this._plan && this._plan.folderId === folder.id ? this._plan.data : null;
      this._plan = { key, data: prev, folderId: folder.id, pending: true, error: null };
      this._fetchPlan(folder, key);
    }
    return this._plan.data;
  },
  async _fetchPlan(folder, key) {
    const F = EXPORT_FOLDERS;
    try {
      await F.flush();
      if (!this._plan || this._plan.key !== key) return;
      const res = await fetch(F._api("/plan"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder_id: folder.id, include_x: folder.include_x !== false }),
      });
      const r = await res.json().catch(() => null);
      if (!this._plan || this._plan.key !== key) return;
      if (!res.ok || !r || r.error) { this._plan = { key, data: null, folderId: folder.id, error: (r && r.error) || `HTTP ${res.status}` }; }
      else this._plan = { key, data: r, folderId: folder.id };
      // Never out from under a name being typed; the commit renders anyway.
      if (this._open && !this._isTyping()) this.render();
      if (typeof COLUMNS_WORKSPACE !== "undefined" && COLUMNS_WORKSPACE.isOpen()) COLUMNS_WORKSPACE.render();
    } catch (e) {
      if (this._plan && this._plan.key === key) this._plan = { key, data: null, folderId: folder.id, error: String(e && e.message || e) };
    }
  },

  _renderFoot(folder) {
    const btn = this._el.querySelector(".xs-export");
    const cancel = this._el.querySelector(".xs-export-cancel");
    const note = this._el.querySelector(".xs-foot-note");
    const n = folder.items.length;
    const x = this._el.querySelector(".xs-include-x");
    x.checked = folder.include_x !== false;
    x.onchange = () => EXPORT_FOLDERS.setFolderProps(folder.id, { include_x: x.checked });
    const plan = this._planData(folder);
    const blocked = !!(plan && plan.problems && plan.problems.length);
    btn.disabled = this._busy || !this._canExport() || blocked;
    btn.title = blocked ? plan.problems[0] : "";
    btn.hidden = !!this._job;
    cancel.hidden = !this._job;
    cancel.onclick = () => this._cancelExport();
    const est = this._estimateFor(folder);
    btn.querySelector("span:last-child").textContent = this._busy ? "Preparing…"
      : `Save .h5ad${est ? ` · ~${est}` : ""}`;
    const bits = [`${n} item${n === 1 ? "" : "s"}`, this._scopeLabel(folder),
                  folder.include_x === false ? "without the expression matrix" : "with the expression matrix"];
    note.textContent = blocked ? plan.problems[0] : bits.join(" · ");
    note.classList.toggle("is-bad", blocked);
    if (!blocked) {
      for (const text of this._savedLines(folder)) {
        const line = document.createElement("span");
        line.className = "xs-saved-line";
        line.textContent = text;
        note.appendChild(line);
      }
    }
    btn.onclick = () => this._export(folder);
  },

  // Where this folder's files were written: the AnnData bundle of its last
  // export (kept with the folder) and a CSV bundle saved in this session.
  _savedLines(folder) {
    const out = [];
    const e = folder.last_export;
    if (e && e.dir && e.kind === "anndata") {
      const files = [e.h5ad, e.file].filter(Boolean);
      out.push(`Saved as ${files.join(" and ")} in ${e.dir} · ${this._when(folder.exported_at)}`);
    }
    const c = this._csvSaved;
    if (c && c.folderId === folder.id) out.push(`Saved as ${c.file} in ${c.dir} · ${this._when(c.at)}`);
    return out;
  },

  // ---- the size, before anything is written ----------------------------------------
  // Asked of the server once per distinct folder state; the answer is cached
  // against a key of what changes the size (items, scope, the matrix switch).
  _estimateFor(folder) {
    const key = JSON.stringify([folder.id, folder.items.map(it => it.id), folder.scope, folder.include_x !== false, EXPORT_FOLDERS.version()]);
    const c = this._estimateCache;
    if (c && c.key === key) return c.text;
    if (!c || c.key !== key) {
      this._estimateCache = { key, text: c && c.folderId === folder.id ? c.text : "", folderId: folder.id, pending: true };
      this._fetchEstimate(folder, key);
    }
    return this._estimateCache.text;
  },

  async _fetchEstimate(folder, key) {
    const F = EXPORT_FOLDERS;
    try {
      await F.flush();
      if (!this._estimateCache || this._estimateCache.key !== key) return;
      const res = await fetch(F._api("/estimate"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder_id: folder.id, include_x: folder.include_x !== false }),
      });
      const r = res.ok ? await res.json() : null;
      if (!this._estimateCache || this._estimateCache.key !== key) return;
      this._estimateCache = { key, folderId: folder.id, text: (r && Number.isFinite(r.bytes)) ? this._size(r.bytes) : "", source: r && r.source };
      if (this._open && !this._isTyping()) this._renderFoot(F.active());
    } catch (_) { /* no estimate is not an error */ }
  },

  _size(bytes) {
    const mb = bytes / (1024 * 1024);
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
    if (mb >= 1) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  },

  // ---- titles ------------------------------------------------------------------
  _editTitle(itemId) {
    this._closePop();
    this._editing = itemId;
    this._selected = itemId;
    this.render();
    requestAnimationFrame(() => {
      const li = this._el && this._el.querySelector(`.xs-item[data-id="${CSS.escape(itemId)}"]`);
      if (li && li.scrollIntoView) li.scrollIntoView({ block: "nearest" });
    });
  },

  _editFolderName(folder, nameEl) {
    this._closePop();
    const input = document.createElement("input");
    input.className = "input xs-inline-input";
    input.value = folder.name;
    input.spellcheck = false;
    input.setAttribute("aria-label", "Folder name");
    let done = false;
    const commit = (keep) => {
      if (done) return;
      done = true;
      if (keep) EXPORT_FOLDERS.renameFolder(folder.id, input.value);
      this.render();
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") { e.preventDefault(); commit(true); }
      else if (e.key === "Escape") { e.preventDefault(); commit(false); }
    });
    input.addEventListener("click", (e) => e.stopPropagation());
    input.addEventListener("blur", () => commit(true));
    nameEl.replaceWith(input);
    input.focus();
    input.select();
  },

  // ---- removal with Undo ---------------------------------------------------------
  _remove(itemId) {
    const gone = EXPORT_FOLDERS.removeItem(itemId);
    if (!gone) return;
    if (this._selected === itemId) this._selected = null;
    this._undo(`Removed “${gone.item.title}”`, () => EXPORT_FOLDERS.restoreItem(gone.folderId, gone.index, gone.item));
  },

  _deleteFolder(folder) {
    const gone = EXPORT_FOLDERS.deleteFolder(folder.id);
    if (!gone) return;
    this._selected = null;
    const n = gone.folder.items.length;
    this._undo(`Deleted folder “${gone.folder.name}”${n ? ` and its ${n} item${n === 1 ? "" : "s"}` : ""}`,
               () => EXPORT_FOLDERS.restoreFolder(gone.folder, gone.index));
  },

  // One Undo per removal, then the assets nobody refers to any more are swept.
  _undo(msg, restore) {
    let done = false;
    if (typeof toast === "function") {
      toast(msg, undefined, { label: "Undo", timeout: this.UNDO_MS, onClick: () => { if (!done) { done = true; restore(); } } });
    }
    clearTimeout(this._gcTimer);
    this._gcTimer = setTimeout(() => { if (!done) EXPORT_FOLDERS.gc().catch(() => {}); }, this.UNDO_MS + 1000);
  },

  // ---- menus (one popover at a time) --------------------------------------------
  _folderMenu(folder, anchor) {
    this._menu(anchor, [
      { label: "Rename", icon: "edit", run: () => {
          const row = this._el.querySelector(`.xs-folder[data-id="${CSS.escape(folder.id)}"] .xs-folder-name`);
          if (row) { EXPORT_FOLDERS.setActive(folder.id); this.render(); const again = this._el.querySelector(`.xs-folder[data-id="${CSS.escape(folder.id)}"] .xs-folder-name`); if (again) this._editFolderName(folder, again); }
        } },
      { label: "New folder", icon: "create_new_folder", run: () => this._newFolder() },
      { sep: true },
      { label: "Save CSV bundle", icon: "table", sub: "CSV + JSON, beside the .h5ad",
        disabled: this._busy, run: () => this._exportCsv(folder) },
      { sep: true },
      { label: "Delete folder", icon: "delete", danger: true, run: () => this._deleteFolder(folder) },
    ], { wide: true });
  },

  _itemMenu(it, anchor) {
    const F = EXPORT_FOLDERS;
    const others = F.folders().filter(fo => !fo.items.includes(it));
    const entries = [
      { label: "Rename", icon: "edit", run: () => this._editTitle(it.id) },
      { label: "Open", icon: "open_in_new", disabled: !this._canOpen(it), run: () => this._openItem(it) },
    ];
    // Several views gathered with Cmd/Ctrl-click: set them out as one figure.
    const gathered = this._gatheredViews(it);
    if (gathered.length >= 2) {
      entries.push({ label: `Combine ${gathered.length} views into a figure`, icon: "grid_view",
                     sub: "panels a, b, c… with one legend rail", run: () => this._composeFigure(gathered.map(v => v.id)) });
    }
    entries.push({ sep: true }, { heading: "Move to" });
    for (const fo of others) entries.push({ label: fo.name, icon: "folder", run: () => { F.moveItem(it.id, fo.id); this._say(`Moved to ${fo.name}`); } });
    entries.push({ label: "New folder…", icon: "create_new_folder", run: () => {
      const fo = this._newFolder({ silent: true });
      if (fo) { F.moveItem(it.id, fo.id); this._say(`Moved to ${fo.name}`); }
    } });
    entries.push({ sep: true });
    entries.push({ label: "Remove", icon: "delete", danger: true, run: () => this._remove(it.id) });
    this._menu(anchor, entries);
  },

  _newFolder(opts) {
    const fo = EXPORT_FOLDERS.createFolder(EXPORT_FOLDERS.defaultName());
    if (!fo) return null;
    this._selected = null;
    if (!(opts && opts.silent)) {
      this.render();
      const name = this._el.querySelector(`.xs-folder[data-id="${CSS.escape(fo.id)}"] .xs-folder-name`);
      if (name) this._editFolderName(fo, name);
    }
    return fo;
  },

  // Design: the figure canvas, with this folder's pictures.
  _design(folder) {
    if (typeof REPORT_WORKSPACE === "undefined") return false;
    if (!REPORT_WORKSPACE.open({ folderId: folder && folder.id })) {
      this._say("Design needs the viewer and this dataset's export open.", "warn");
      return false;
    }
    return true;
  },
  _editDesign(it) {
    if (typeof REPORT_WORKSPACE === "undefined") return false;
    return REPORT_WORKSPACE.open({ itemId: it.id });
  },

  // Cells: which rows the file will hold. "Visible" is FROZEN the moment it is
  // chosen — the filters on screen an hour later are a different question.
  _scopeMenu(folder, anchor) {
    const F = EXPORT_FOLDERS;
    const n = this._nCells();
    const vis = this._visibleCount();
    const sels = folder.items.filter(it => it.kind === "selection");
    const entries = [
      { label: "All cells", sub: n.toLocaleString(), icon: folder.scope.mode === "all" ? "radio_button_checked" : "radio_button_unchecked",
        run: () => F.setFolderProps(folder.id, { scope: { mode: "all" } }) },
      { label: "Visible now", sub: vis == null ? "nothing on screen" : `${vis.toLocaleString()} of ${n.toLocaleString()} · frozen when chosen`,
        icon: folder.scope.mode === "visible" ? "radio_button_checked" : "radio_button_unchecked",
        disabled: vis == null, run: () => this._freezeVisible(folder) },
      { sep: true },
      { heading: "A selection in this folder" },
    ];
    if (!sels.length) entries.push({ label: "No selections yet", sub: "add a lasso or a slab with +", disabled: true, icon: "radio_button_unchecked" });
    for (const s of sels) {
      const on = folder.scope.mode === "selection" && folder.scope.item === s.id;
      entries.push({ label: s.title, sub: Number.isFinite(s.meta && s.meta.cells) ? `${s.meta.cells.toLocaleString()} cells` : "",
                     icon: on ? "radio_button_checked" : "radio_button_unchecked",
                     run: () => F.setFolderProps(folder.id, { scope: { mode: "selection", item: s.id, count: s.meta && s.meta.cells } }) });
    }
    this._menu(anchor, entries);
  },

  async _freezeVisible(folder) {
    const F = EXPORT_FOLDERS;
    const colors = (typeof VIEWER !== "undefined") ? VIEWER._lastColors : null;
    const n = this._nCells();
    if (!colors || !n) return;
    const idx = [];
    const opacity = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      const a = colors[i * 4 + 3];
      if (a > 0) { idx.push(i); opacity[i] = a; }
    }
    this._status("Freezing the visible cells…");
    try {
      const cells = await F.putAsset(new Uint32Array(idx), "application/octet-stream");
      const op = await F.putAsset(opacity, "application/octet-stream");
      F.setFolderProps(folder.id, { scope: {
        mode: "visible", count: idx.length, total: n, frozen_at: F.now(),
        cells: { id: cells.id, ext: cells.ext, dtype: "uint32", length: idx.length },
        opacity: { id: op.id, ext: op.ext, dtype: "uint8", length: n },
      } });
      this._status("");
    } catch (e) {
      this._status("The visible cells could not be stored: " + (e && e.message || e), "err");
    }
  },

  // The dataset's own columns, as the registry's reference providers describe
  // them — the same names the writer will use.
  _datasetColumns() {
    if (typeof EXPORT_REGISTRY === "undefined") return [];
    const ctx = EXPORT_REGISTRY.ctx();
    if (!ctx) return [];
    const out = [];
    for (const p of EXPORT_REGISTRY.providers()) {
      if (p.group !== "reference" || p.kind !== "cells") continue;
      if (!EXPORT_REGISTRY.availability(p, ctx).ok) continue;
      for (const c of EXPORT_REGISTRY.outlineColumns(p, ctx, null)) {
        out.push({ key: EXPORT_RECIPE.key(p.id, c.name), name: c.name, type: c.type, group: p.label });
      }
    }
    return out;
  },

  _menu(anchor, entries, opts) {
    this._closePop();
    const pop = document.createElement("div");
    pop.className = "xs-pop glass-panel" + (opts && opts.wide ? " xs-pop-wide" : "");
    pop.setAttribute("role", "menu");
    for (const e of entries) {
      if (e.sep) { const s = document.createElement("div"); s.className = "xs-pop-sep"; pop.appendChild(s); continue; }
      if (e.heading) { const h = document.createElement("div"); h.className = "xs-pop-heading" + (e.quiet ? " is-quiet" : ""); h.textContent = e.heading; pop.appendChild(h); continue; }
      const b = document.createElement("button");
      b.type = "button";
      b.className = "xs-pop-opt" + (e.danger ? " is-danger" : "");
      b.setAttribute("role", "menuitem");
      b.disabled = !!e.disabled;
      b.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true"></span><span class="xs-pop-label"></span><span class="xs-pop-sub"></span>`;
      b.querySelector(".material-symbols-outlined").textContent = e.icon || "";
      b.querySelector(".xs-pop-label").textContent = e.label;
      b.querySelector(".xs-pop-sub").textContent = e.sub || "";
      b.onclick = () => {
        if (e.keep) {
          // A checklist stays open: re-render it in place after the change.
          try { e.run(); } finally { this._reopen(anchor, opts); }
        } else { this._closePop(); e.run(); }
      };
      pop.appendChild(b);
    }
    this._el.appendChild(pop);
    this._place(pop, anchor);
    const onDoc = (ev) => { if (!pop.contains(ev.target) && ev.target !== anchor && !anchor.contains(ev.target)) this._closePop(); };
    setTimeout(() => document.addEventListener("pointerdown", onDoc, true), 0);
    pop.onkeydown = (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const opts2 = Array.from(pop.querySelectorAll(".xs-pop-opt:not(:disabled)"));
      const i = opts2.indexOf(document.activeElement);
      opts2[(i + (e.key === "ArrowDown" ? 1 : -1) + opts2.length) % opts2.length]?.focus();
    };
    this._pop = { el: pop, anchor, entries, opts, close: () => document.removeEventListener("pointerdown", onDoc, true) };
    anchor.setAttribute("aria-expanded", "true");
    const first = pop.querySelector(".xs-pop-opt:not(:disabled)");
    if (first) first.focus();
  },

  // A checklist re-rendered after one of its boxes was toggled (no menu here
  // is a checklist; the file view edits columns in place).
  _reopen(anchor, opts) {},

  _place(pop, anchor) {
    const host = this._el.getBoundingClientRect();
    const a = anchor.getBoundingClientRect();
    pop.style.top = `${a.bottom - host.top + 4}px`;
    const left = a.left - host.left;
    const w = pop.offsetWidth || 240;
    pop.style.left = `${Math.max(8, Math.min(left, host.width - w - 8))}px`;
    const maxH = host.height - (a.bottom - host.top) - 16;
    pop.style.maxHeight = `${Math.max(120, maxH)}px`;
  },

  _closePop() {
    if (!this._pop) return;
    const p = this._pop;
    this._pop = null;
    p.close();
    p.el.remove();
    if (p.anchor) p.anchor.setAttribute("aria-expanded", "false");
    // The chips re-read the store on the next render.
    if (this._open) this.render();
  },

  // ---- opening an item (the frame) ---------------------------------------------------
  _canOpen(it) {
    return typeof EXPORT_FRAME !== "undefined" && EXPORT_FRAME.canOpen(it);
  },
  _openItem(it) {
    if (!this._canOpen(it)) return;
    // Every item, a plot included, opens as a visit through the app, which
    // ends back in the sheet.
    this.close();
    EXPORT_FRAME.open(it.id, { from: "sheet" });
  },

  // ---- a figure from several view items ----------------------------------------------
  // The views gathered with Cmd/Ctrl-click, `it` included, in folder order.
  _gatheredViews(it) {
    const ids = new Set(this._multi);
    if (it) ids.add(it.id);
    if (this._selected) ids.add(this._selected);
    return EXPORT_FOLDERS.items().filter(x => ids.has(x.id) && x.kind === "view" && x.assets && x.assets.image);
  },

  // Set view items out as the panels of one figure (captureFigure.js — the
  // same layout the capture dialog draws) and add it as a figure item: its
  // pixels, plus which views and which layout made it.
  async _composeFigure(ids, layout) {
    if (typeof PVFigure === "undefined" || typeof EXPORTPANEL === "undefined" || typeof EXPORT_ADD === "undefined") return null;
    const F = EXPORT_FOLDERS;
    const items = ids.map(id => F.findItem(id)).filter(Boolean).map(h => h.item).filter(it => it.kind === "view" && it.assets.image);
    if (items.length < 2) { this._say("Gather at least two views (Cmd/Ctrl-click) to make a figure.", "warn"); return null; }
    this._status(`Composing ${items.length} views…`);
    const closers = [];
    try {
      const views = [];
      for (const it of items) {
        const res = await fetch(F.assetUrl(it.assets.image, it.dataset));
        if (!res.ok) throw new Error(`the picture of “${it.title}” could not be read`);
        const bmp = await createImageBitmap(await res.blob());
        closers.push(() => { try { bmp.close(); } catch (_) {} });
        const p = it.payload || {};
        views.push({ id: it.id, title: it.title, image: bmp,
                     cssW: p.cssW || bmp.width, cssH: p.cssH || bmp.height, pxW: p.pxW || bmp.width, pxH: p.pxH || bmp.height,
                     bg: p.bg || null, legend: p.legend || null, scale: p.scale || null, dataset: it.dataset, specimen: p.specimen || "" });
      }
      const o = Object.assign({ columns: null, gap: "normal", labels: "lower", titles: true, legend: true, legendSize: "medium", scale: true },
                              layout || {});
      const mctx = document.createElement("canvas").getContext("2d");
      const measure = (text, px) => { mctx.font = `${px}px ${EXPORTPANEL.theme().sans}`; return mctx.measureText(String(text)).width; };
      const L = PVFigure.layout(views, {
        columns: o.columns || PVFigure.autoColumns(views.length), gap: o.gap, labels: o.labels, titles: o.titles,
        legend: o.legend, legendSize: o.legendSize, scale: o.scale, scaleUnits: null, measureText: measure,
      });
      // Every pixel the views hold and no more, capped at 2× when they hold a great deal.
      const factor = Math.min(L.maxFactor || 1, 2);
      const size = PVFigure.outSize(L, factor);
      if (!size.ok) throw new Error("the figure would be larger than this browser can draw");
      const out = document.createElement("canvas");
      out.width = size.w; out.height = size.h;
      PVFigure.draw(out.getContext("2d"), L, views.map(v => v.image), { factor, theme: EXPORTPANEL.theme(L.light) });
      const title = `Figure · ${views.map(v => v.title).join(" · ")}`.slice(0, 80);
      const item = await EXPORT_ADD.add({
        kind: "figure", title, image: out,
        recipe: { module: "figure", views: items.map(it => it.id), layout: { columns: L.cols, gap: o.gap, labels: o.labels, titles: o.titles, legend: o.legend, legendSize: o.legendSize, scale: o.scale } },
        meta: { panels: views.length, grid: `${L.cols} × ${L.rows}`, size: `${size.w} × ${size.h} px` },
        payload: { layout: { columns: L.cols, rows: L.rows, gap: o.gap, labels: o.labels, titles: o.titles }, views: items.map(it => ({ id: it.id, title: it.title })) },
      }, { open: false });
      this._multi.clear();
      if (item) { this._selected = item.id; this._status(`Figure of ${views.length} views added`, "ok"); this.render(); }
      return item;
    } catch (e) {
      this._status("The figure could not be made: " + ((e && e.message) || e), "err");
      return null;
    } finally {
      for (const c of closers) c();
    }
  },

  // ---- export: the AnnData bundle, written on the server ------------------------------
  _canExport() {
    return typeof EXPORT_FOLDERS !== "undefined" && EXPORT_FOLDERS.isLoaded() && !!EXPORT_FOLDERS.active();
  },

  // The server writes the bundle into the dataset's exports/ folder and answers
  // with the files' names and that folder; the footer's saved line names them.
  async _export(folder) {
    if (this._busy || !this._canExport()) return false;
    const F = EXPORT_FOLDERS;
    this._busy = true;
    this.render();
    this._status("Saving the folder…");
    try {
      await F.flush();
      const start = await fetch(F._api("/build"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ folder_id: folder.id, include_x: folder.include_x !== false }),
      });
      const r = await start.json().catch(() => ({}));
      if (!start.ok) throw new Error(r.error || `HTTP ${start.status}`);
      this._job = { id: r.job_id, folderId: folder.id };
      this.render();
      this._status("Starting…");
      const done = await this._pollJob(this._job);
      this._job = null;
      this._busy = false;
      if (done.status === "cancelled") { this._status("Export cancelled."); this.render(); return false; }
      if (done.status !== "done") throw new Error(done.error || "The export failed.");
      const res = done.result || {};
      F.markExported(folder.id, { file: res.file, h5ad: res.h5ad || null, dir: res.dir || null, bytes: res.bytes,
                                  n_cells: res.n_cells, source: res.source, kind: "anndata" });
      this._status("");
      this.render();
      this._refreshSaved();
      this._afterExport(folder);
      if (Array.isArray(res.notes) && res.notes.length) console.info("[export] notes:", res.notes);
      return true;
    } catch (e) {
      // A failed build leaves no file: the server writes the bundle whole,
      // then answers, so there is no half file to mistake.
      this._job = null;
      this._busy = false;
      this.render();
      this._status(e && e.message ? e.message : "The export could not be created.", "err");
      return false;
    }
  },

  async _pollJob(job) {
    const F = EXPORT_FOLDERS;
    for (;;) {
      await new Promise(r => setTimeout(r, 500));
      const res = await fetch(F._api(`/build?job=${encodeURIComponent(job.id)}`), { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(res.status === 404 ? "The export job was lost — try again." : `HTTP ${res.status}`);
      const s = await res.json();
      if (s.status === "running") { this._status(`${s.msg || "Working"}… ${s.pct || 0}%`); continue; }
      return s;
    }
  },

  async _cancelExport() {
    if (!this._job) return;
    try {
      await fetch(EXPORT_FOLDERS._api("/build/cancel"), {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ job_id: this._job.id }),
      });
      this._status("Cancelling…");
    } catch (_) {}
  },

  // ---- the registry's CSV bundle, saved beside the .h5ad ---------------------------
  async _exportCsv(folder) {
    if (this._busy || typeof EXPORT_REGISTRY === "undefined" || !EXPORT_REGISTRY.ctx()) return false;
    const F = EXPORT_FOLDERS;
    const ctx = EXPORT_REGISTRY.ctx();
    this._busy = true;
    this.render();
    this._status("Reading the selected results…");
    try {
      await F.flush();
      const recipe = EXPORT_RECIPE.create(ctx, EXPORT_REGISTRY);
      for (const key of ((folder.columns && folder.columns.excluded) || [])) {
        EXPORT_RECIPE.dropColumn(recipe, EXPORT_RECIPE.CELLS_FILE, key);
      }
      EXPORT_RECIPE.setArchiveName(recipe, EXPORT_ARCHIVE.safeName(`${ctx.meta.name}_${folder.name}`));
      const problems = EXPORT_RECIPE.validate(recipe, ctx, EXPORT_REGISTRY);
      if (problems.length) throw new Error(problems[0].message);
      const { blob, filename, manifest } = await EXPORT_REGISTRY.build(recipe, {
        onProgress: (done, total) => {
          if (total > EXPORT_REGISTRY.YIELD_ROWS) this._status(`Writing rows… ${Math.round((done / total) * 100)}%`);
        },
      });
      this._status("Saving the bundle…");
      // The server takes a bare name: letters, digits, dot, dash, underscore,
      // starting with a letter or digit, ending in .zip.
      const base = String(filename).replace(/\.zip$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_")
        .replace(/^[^A-Za-z0-9]+/, "").slice(0, 120) || "export";
      const res = await fetch(F._api(`/save?name=${encodeURIComponent(`${base}.zip`)}`), {
        method: "POST", headers: { "Content-Type": "application/zip" }, body: blob,
      });
      const r = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
      this._csvSaved = { folderId: folder.id, file: r.file, dir: r.dir, at: new Date().toISOString(),
                         rows: manifest.contents.cells ? manifest.contents.cells.n_rows : null };
      this._busy = false;
      this._status("");
      this.render();
      return true;
    } catch (e) {
      // A failure leaves no file: build() throws before a Blob exists, and the
      // server renames the saved file into place only once it is whole.
      this._busy = false;
      this.render();
      this._status(e && e.message ? e.message : "The export could not be created.", "err");
      return false;
    }
  },

  // Keep or delete? Keep needs no click; Delete is the offer.
  _afterExport(folder) {
    if (typeof toast !== "function") return;
    let done = false;
    toast(`Exported “${folder.name}” — keep the folder?`, undefined, {
      label: "Delete folder", timeout: this.UNDO_MS,
      onClick: () => { if (done) return; done = true; this._deleteFolder(folder); },
    });
  },

  // ---- small helpers -------------------------------------------------------------
  // Is an inline name field (item title, folder name) open inside the sheet?
  _isTyping() {
    return !!(this._editing || this._fileEditing || (this._el && this._el.querySelector(".xs-item-input, .xs-inline-input, .xs-tree-input")));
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
  _scopeLabel(folder) {
    const s = folder.scope || { mode: "all" };
    if (s.mode === "visible") return `Visible · ${(s.count || 0).toLocaleString()} · ${this._clock(s.frozen_at)}`;
    if (s.mode === "selection") {
      const hit = EXPORT_FOLDERS.findItem(s.item);
      return hit ? `Selection “${hit.item.title}”${Number.isFinite(s.count) ? ` · ${s.count.toLocaleString()}` : ""}` : "Selection (gone) — choose again";
    }
    return `All · ${this._nCells().toLocaleString()}`;
  },
  // What an item is, as the sheet names it: a plot that froze tables and no
  // picture is a table (its rows go to uns, nothing to figures/).
  _kindOf(it) {
    const p = (it && it.payload) || {};
    if (it && it.kind === "plot" && !(it.assets && it.assets.image) && (p.tables || []).length) return "table";
    return it ? it.kind : null;
  },
  _kindIcon(kind) {
    return { view: "photo_camera", selection: "lasso_select", result: "grain", plot: "bar_chart", table: "table_chart",
             figure: "grid_view", document: "picture_as_pdf" }[kind] || "draft";
  },
  _kindLabel(kind) {
    return { view: "View", selection: "Selection", result: "Result", plot: "Plot", table: "Table", figure: "Figure", document: "Document" }[kind] || "Item";
  },

  // A table item's preview: the first rows of each of its tables, read from
  // the frozen JSON (kept for the session, so a re-render does not fetch it again).
  TABLE_PREVIEW_ROWS: 12,
  _tableCache: new Map(),
  _tableData(ref, dataset) {
    const key = `${dataset || ""}/${ref.id}`;
    if (!this._tableCache.has(key)) {
      const got = fetch(EXPORT_FOLDERS.assetUrl(ref, dataset)).then((res) => {
        if (!res.ok) throw new Error("the frozen rows could not be read");
        return res.json();
      });
      got.catch(() => this._tableCache.delete(key));
      this._tableCache.set(key, got);
      while (this._tableCache.size > 8) this._tableCache.delete(this._tableCache.keys().next().value);
    }
    return this._tableCache.get(key);
  },
  async _tablePreview(it, host) {
    const tables = ((it.payload || {}).tables || []).filter(t => t && t.asset);
    host.innerHTML = `<p class="adm-preview-note">Reading the table…</p>`;
    try {
      const shown = tables.slice(0, 3);
      const data = await Promise.all(shown.map(t => this._tableData(t.asset, it.dataset)));
      if (!host.isConnected) return;
      host.innerHTML = shown.map((t, i) => this._tableHtml(t.name, data[i], this.TABLE_PREVIEW_ROWS)).join("")
        + (tables.length > shown.length ? `<p class="adm-preview-note">and ${tables.length - shown.length} more</p>` : "");
    } catch (e) {
      if (host.isConnected) host.innerHTML = `<p class="adm-stats-error">Preview unavailable — ${escapeHtml((e && e.message) || String(e))}</p>`;
    }
  },
  // The first `max` rows of a frozen table: a head (name, rows × columns), the
  // table, and how many rows it holds in all. Fractions read to four digits.
  _tableHtml(name, data, max, opts) {
    const cols = ((data && data.columns) || []).map(String), all = (data && data.rows) || [], rows = all.slice(0, max);
    const cell = (v) => {
      if (v == null || v === "") return "—";
      if (typeof v === "number" && Number.isFinite(v) && !Number.isInteger(v)) return String(Number(v.toPrecision(4)));
      return String(v);
    };
    const headHtml = `<tr><th></th>${cols.map(c => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
    const body = rows.map((r, i) => `<tr><th>${i}</th>${cols.map((_, j) => `<td>${escapeHtml(cell(r[j]))}</td>`).join("")}</tr>`).join("");
    return `<div class="adm-preview-head"><span class="adm-preview-title">${escapeHtml(name)}</span><span class="adm-preview-sub">${all.length.toLocaleString()} rows × ${cols.length} columns</span></div>`
      + (opts && opts.section ? `<p class="adm-section-title">Preview</p>` : "")
      + `<table class="adm-preview-table adm-preview-matrix"><thead>${headHtml}</thead><tbody>${body}</tbody></table>`
      + (all.length > rows.length ? `<p class="adm-preview-note">showing ${rows.length} of ${all.length.toLocaleString()}</p>` : "");
  },
  _thumbUrl(it) {
    const a = it.assets || {};
    return (it.thumbUrl) || (a.thumb && EXPORT_FOLDERS.assetUrl(a.thumb, it.dataset)) || (a.image && EXPORT_FOLDERS.assetUrl(a.image, it.dataset)) || null;
  },
  _imageUrl(it) {
    const a = it.assets || {};
    return (a.image && EXPORT_FOLDERS.assetUrl(a.image, it.dataset)) || it.thumbUrl || (a.thumb && EXPORT_FOLDERS.assetUrl(a.thumb, it.dataset)) || null;
  },
  _clock(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  },
  _when(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const today = new Date();
    const sameDay = d.toDateString() === today.toDateString();
    return sameDay ? `today ${this._clock(iso)}` : `${d.getDate()} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]} ${this._clock(iso)}`;
  },
  _say(msg, kind) {
    if (typeof VIEWER !== "undefined" && typeof VIEWER.toast === "function") VIEWER.toast(msg, kind || "ok", 2200);
  },
  _status(msg, kind, source) {
    const el = this._el && this._el.querySelector(".xs-status");
    if (!el) return;
    el.textContent = msg || "";
    el.title = msg || "";
    el.dataset.source = msg ? (source || "sheet") : "";
    el.classList.toggle("is-err", kind === "err");
    el.classList.toggle("is-warn", kind === "warn");
    el.classList.toggle("is-ok", kind === "ok");
  },

  // ---- the element ---------------------------------------------------------------
  _ensureEl() {
    if (this._el) return this._el;
    const host = document.getElementById("view-viewer") || document.body;
    const el = document.createElement("div");
    el.id = this.EL_ID;
    el.className = "xs";
    el.hidden = true;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", "Export");
    el.innerHTML = `
      <div class="xs-backdrop"></div>
      <section class="xs-panel">
        <header class="xs-head">
          <span class="xs-title">
            <span class="xs-mode-badge"><span class="material-symbols-outlined" aria-hidden="true">folder_open</span><span>Export</span></span>
            <span class="xs-title-ds"></span>
          </span>
          <nav class="xs-views" role="tablist" aria-label="What the folder shows"></nav>
          <button type="button" class="btn xs-close" title="Back to the viewer (Esc)" aria-label="Close the export and go back to the viewer">
            <span class="material-symbols-outlined" aria-hidden="true">arrow_back</span><span>Back to the viewer</span><kbd>Esc</kbd>
          </button>
        </header>
        <div class="xs-body">
          <aside class="xs-folders" aria-label="Folders">
            <h5 class="xs-lbl">Folders</h5>
            <ul class="xs-folder-list"></ul>
            <button type="button" class="btn-mini xs-folder-new">
              <span class="material-symbols-outlined" aria-hidden="true">create_new_folder</span><span>New folder</span>
            </button>
            <section class="xs-saved" hidden aria-label="Saved files">
              <h5 class="xs-lbl">Files written</h5>
              <ul class="xs-saved-list"></ul>
            </section>
          </aside>
          <section class="xs-main" aria-label="Folder">
            <div class="xs-folder-head">
              <button type="button" class="xs-folder-title" title="Click to rename"></button>
              <span class="xs-folder-by"></span>
              <span class="xs-grow"></span>
              <button type="button" class="xs-chip xs-design" title="Lay this folder's pictures out as a figure">
                <span class="material-symbols-outlined" aria-hidden="true">design_services</span><span class="xs-chip-key">Design</span>
              </button>
            </div>
            <div class="xs-settings" aria-label="The file">
              <span class="xs-settings-lbl">The file</span>
              <button type="button" class="xs-chip xs-scope" aria-haspopup="menu" aria-expanded="false" title="Which cells the file holds">
                <span class="xs-chip-key">Cells</span><span class="xs-chip-value"></span><span class="material-symbols-outlined" aria-hidden="true">expand_more</span>
              </button>
              <button type="button" class="xs-chip xs-columns" aria-expanded="false" title="Which columns go into obs — opens the AnnData file">
                <span class="xs-chip-key">Columns</span><span class="xs-chip-value"></span><span class="material-symbols-outlined" aria-hidden="true">account_tree</span>
              </button>
              <label class="xs-chip xs-chip-select" title="The file format">
                <span class="xs-chip-key">Save as</span>
                <select class="xs-format" aria-label="File format">
                  <option value="anndata">AnnData (.h5ad)</option>
                  <option value="spatialdata" disabled>SpatialData — soon</option>
                </select>
              </label>
            </div>
            <div class="xs-work">
              <div class="xs-list">
                <ol class="xs-items" aria-label="Items in this folder"></ol>
                <p class="xs-empty" hidden></p>
              </div>
              <aside class="xs-preview" aria-label="Selected item" hidden></aside>
            </div>
            <footer class="xs-foot">
              <div class="xs-foot-text">
                <span class="xs-foot-note"></span>
                <span class="xs-status" role="status" aria-live="polite"></span>
              </div>
              <label class="xs-chip xs-chip-x" title="Include the expression matrix (X, layers) in the .h5ad">
                <input type="checkbox" class="xs-include-x"><span class="xs-chip-key">Expression matrix</span>
              </label>
              <button type="button" class="btn xs-export-cancel" hidden>
                <span class="material-symbols-outlined" aria-hidden="true">close</span><span>Cancel</span>
              </button>
              <button type="button" class="btn btn-primary xs-export" title="Write the .h5ad into the dataset's exports folder">
                <span class="material-symbols-outlined" aria-hidden="true">save</span><span>Save</span>
              </button>
            </footer>
          </section>
        </div>
      </section>`;
    host.appendChild(el);
    this._el = el;
    el.querySelector(".xs-backdrop").addEventListener("click", () => this.close());
    el.querySelector(".xs-close").onclick = () => this.close();
    el.querySelector(".xs-folder-new").onclick = () => this._newFolder();
    // Keys typed inside the sheet are the sheet's: the app's one-letter
    // shortcuts (T, P, F, C, S…) must not fire on the stage behind it.
    el.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.onEscape(); return; }
      e.stopPropagation();
    });
    return el;
  },
};

if (typeof window !== "undefined") window.EXPORT_SHEET = EXPORT_SHEET;
