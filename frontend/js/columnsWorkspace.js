// PointillViz — the obs table workspace: the folder's columns, edited as a table.
//
// On the left, every column the file's obs could carry — the dataset's own
// and the ones the folder's items add — with a tick; on the right, the HEADER
// STRIP, one chip per included column in the file's order (drag or ‹ › to
// move, type to rename a pv_ column, × to remove), the row of removed columns
// with a way back, and the DATA PREVIEW, the first rows under exactly that
// header, which follows every edit at once.
//
// A LAYOUT MODE like the report workspace (reportWorkspace.js): the stage
// steps aside, the tab rail stays operable. Opened from the Export sheet's
// AnnData file view (Edit as table). STATE: open() snapshots the folder's
// `columns`, Apply keeps the edits, Discard puts the snapshot back (asking
// first when something changed), Esc is Discard. Leaving the workspace keeps
// the edits; a dataset switch drops the snapshot.
//
// Every edit goes through the sheet's column helpers (exportSheet.js) and
// lands in the folder's `columns = { excluded, renames, order }`, so the
// workspace, the file view and the writer cannot disagree.
const COLUMNS_WORKSPACE = {
  EL_ID: "columns-workspace",
  MODE_CLASS: "pv-columns-mode",
  PREVIEW_ROWS: 6,

  _el: null,
  _open: false,
  _folderId: null,
  _baseline: null,
  _returnFocus: null,
  _unsub: null,
  _dragKey: null,

  isOpen() { return this._open; },

  isDirty() {
    if (!this._open) return false;
    const fo = EXPORT_FOLDERS.folder(this._folderId);
    return !!fo && JSON.stringify(fo.columns || null) !== JSON.stringify(this._baseline);
  },

  open() {
    if (this._open) return true;
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded() || typeof EXPORT_SHEET === "undefined") return false;
    const folder = EXPORT_FOLDERS.active();
    if (!folder) return false;
    const el = this._ensureEl();
    if (!el) return false;
    if (EXPORT_SHEET.isOpen()) EXPORT_SHEET.close();
    if (typeof REPORT_WORKSPACE !== "undefined" && REPORT_WORKSPACE.isOpen()) REPORT_WORKSPACE.close();
    this._folderId = folder.id;
    this._baseline = JSON.parse(JSON.stringify(folder.columns || null));
    this._open = true;
    this._returnFocus = document.activeElement;
    this._unsub = EXPORT_FOLDERS.onChange((type) => { if (type !== "saved" && type !== "prefs") this.render(); });
    this._setMode(true);
    this.render();
    try { el.focus({ preventScroll: true }); } catch (_) {}
    return true;
  },

  apply() {
    if (!this._open) return false;
    this._baseline = null;
    this._finish();
    return true;
  },

  cancel(opts) {
    if (!this._open) return false;
    const force = !!(opts && opts.force);
    if (!force && this.isDirty()) {
      const go = (typeof confirm === "function") ? confirm("Discard the changes made to the obs table?") : true;
      if (!go) return false;
    }
    if (this._baseline !== undefined && EXPORT_FOLDERS.folder(this._folderId)) {
      EXPORT_FOLDERS.setFolderProps(this._folderId, { columns: this._baseline });
    }
    this._finish();
    return true;
  },

  toggle() { return this._open ? this.apply() : this.open(); },
  onEscape() { return this._open ? this.cancel() : false; },
  hideForViewExit() { if (!this._open) return false; this._baseline = null; this._finish(); return true; },
  resetForDatasetSwitch() { if (!this._open) return false; this._baseline = null; this._finish(); return true; },

  _finish() {
    this._open = false;
    this._baseline = null;
    if (this._unsub) { this._unsub(); this._unsub = null; }
    this._setMode(false);
    const back = this._returnFocus;
    this._returnFocus = null;
    if (back && back.isConnected && typeof back.focus === "function") { try { back.focus({ preventScroll: true }); } catch (_) {} }
  },

  _setMode(on) {
    const body = document.getElementById("viewer-body");
    if (body) body.classList.toggle(this.MODE_CLASS, on);
    document.body.classList.toggle(this.MODE_CLASS, on);
    if (this._el) this._el.setAttribute("aria-hidden", String(!on));
  },

  // ---- rendering -------------------------------------------------------------------
  render() {
    if (!this._el || !this._open) return;
    const S = EXPORT_SHEET;
    const folder = EXPORT_FOLDERS.folder(this._folderId);
    if (!folder) { this.cancel({ force: true }); return; }
    if (S._isTyping() || this._el.querySelector(".xc-chip-input:focus")) return;   // never under a name being typed
    const plan = S._planData(folder);
    const bar = this._el.querySelector(".xc-bar-sub");
    const dirty = this._el.querySelector(".xc-dirty");
    if (dirty) dirty.hidden = !this.isDirty();
    const nav = this._el.querySelector(".xc-nav"), main = this._el.querySelector(".xc-main");
    if (!plan) {
      if (bar) bar.textContent = `${folder.name} · reading the plan…`;
      nav.innerHTML = ""; main.innerHTML = `<p class="xc-empty">Reading the plan…</p>`;
      return;
    }
    const inc = plan.obs.filter(o => o.included), exc = plan.obs.filter(o => !o.included);
    if (bar) bar.textContent = `${folder.name} · ${plan.n_obs.toLocaleString()} rows × ${inc.length} column${inc.length === 1 ? "" : "s"} · from the ${plan.source} ${plan.source === "original" ? "file" : "data"}`;
    const previews = S._datasetPreviews();
    this._renderNav(folder, plan, nav);
    main.innerHTML = "";
    main.appendChild(this._strip(folder, plan, inc));
    if (exc.length) main.appendChild(this._removed(folder, exc));
    main.appendChild(this._preview(plan, inc, previews));
    const errs = this._el.querySelector(".xc-errors");
    errs.innerHTML = "";
    errs.classList.toggle("is-on", (plan.problems || []).length > 0);
    for (const p of plan.problems || []) { const e = document.createElement("p"); e.className = "xc-error"; e.textContent = p; errs.appendChild(e); }
  },

  // The columns the file could carry, grouped by where they come from.
  _renderNav(folder, plan, nav) {
    const S = EXPORT_SHEET;
    nav.innerHTML = "";
    const groups = new Map();
    for (const o of plan.obs) {
      const g = o.origin === "item" ? `from “${o.item_title}”` : o.origin === "derived" ? "Derived by the export" : "Dataset columns";
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(o);
    }
    for (const [label, rows] of groups) {
      const h = document.createElement("h5"); h.className = "xc-lbl"; h.textContent = label; nav.appendChild(h);
      for (const o of rows) {
        const row = document.createElement("label");
        row.className = "xc-item" + (o.included ? "" : " is-out");
        const cb = document.createElement("input");
        cb.type = "checkbox"; cb.className = "xc-check"; cb.checked = !!o.included; cb.disabled = !!o.fixed;
        cb.onchange = () => this._include(folder, o, cb.checked);
        const txt = document.createElement("span"); txt.className = "xc-item-text";
        const t = document.createElement("span"); t.className = "xc-item-title"; t.textContent = o.name;
        const d = document.createElement("span"); d.className = "xc-item-detail";
        const bits = [o.dtype || o.type || ""]; if (o.levels != null) bits.push(`${o.levels} levels`); if (o.collides) bits.push("name taken");
        d.textContent = bits.filter(Boolean).join(" · ");
        txt.append(t, d);
        row.append(cb, txt);
        nav.appendChild(row);
      }
    }
  },

  _include(folder, o, on) {
    EXPORT_SHEET._setColumns(folder, (c) => {
      const ex = new Set(c.excluded);
      const key = EXPORT_SHEET._columnKey(o);
      if (on) ex.delete(key); else ex.add(key);
      c.excluded = Array.from(ex);
    });
  },

  // ---- the header strip ----------------------------------------------------------------
  _strip(folder, plan, inc) {
    const wrap = document.createElement("div");
    wrap.className = "xc-preview";
    const lbl = document.createElement("h5"); lbl.className = "xc-lbl";
    lbl.textContent = "Header — drag to reorder, edit a pv_ name to rename, × to remove";
    wrap.appendChild(lbl);
    const strip = document.createElement("div"); strip.className = "xc-strip";
    const fixed = document.createElement("span");
    fixed.className = "xc-chip xc-chip-fixed";
    fixed.title = "The cell identity: obs_names, always first.";
    fixed.innerHTML = `<span class="material-symbols-outlined xc-chip-lock" aria-hidden="true">lock</span><span class="xc-chip-name">obs_names</span>`;
    strip.appendChild(fixed);
    inc.forEach((o, i) => strip.appendChild(this._chip(folder, o, i, inc)));
    if (!inc.length) { const none = document.createElement("span"); none.className = "xc-strip-empty"; none.textContent = "No columns selected — tick some on the left."; strip.appendChild(none); }
    wrap.appendChild(strip);
    return wrap;
  },

  _chip(folder, o, index, inc) {
    const S = EXPORT_SHEET;
    const chip = document.createElement("span");
    chip.className = "xc-chip" + (o.collides ? " xc-chip-bad" : "") + (o.origin === "item" ? " is-pv" : "");
    chip.dataset.name = o.name;
    chip.draggable = !o.fixed;
    const grip = document.createElement("span"); grip.className = "xc-chip-grip"; grip.setAttribute("aria-hidden", "true"); grip.textContent = "⠿";
    chip.appendChild(grip);
    if (o.origin === "item") {
      const pre = document.createElement("span"); pre.className = "xc-chip-prefix"; pre.textContent = "pv_";
      const input = document.createElement("input");
      input.className = "xc-chip-input";
      input.value = o.name.replace(/^pv_/, "");
      input.size = Math.max(5, input.value.length);
      input.setAttribute("aria-label", `Column name, currently ${o.name}`);
      input.title = `from “${o.item_title}” — type to rename`;
      input.addEventListener("input", () => { input.size = Math.max(5, input.value.length); });
      const commit = () => {
        const v = input.value.trim();
        const cur = o.name.replace(/^pv_/, "");
        if (v === cur) return;
        S._setColumns(folder, (c) => { if (!v || v === o.original) delete c.renames[o.key]; else c.renames[o.key] = v; });
      };
      input.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); input.blur(); } else if (e.key === "Escape") { e.preventDefault(); input.value = o.name.replace(/^pv_/, ""); input.blur(); } });
      input.addEventListener("blur", commit);
      input.addEventListener("pointerdown", (e) => e.stopPropagation());
      chip.append(pre, input);
    } else {
      const n = document.createElement("span"); n.className = "xc-chip-name"; n.textContent = o.name; n.title = "A dataset column keeps its name";
      chip.appendChild(n);
    }
    const mk = (dir, label, glyph) => {
      const b = document.createElement("button"); b.type = "button"; b.className = "xc-chip-move"; b.textContent = glyph; b.title = label;
      b.setAttribute("aria-label", `${label} — ${o.name}`);
      b.disabled = o.fixed || (dir < 0 && index === 0) || (dir > 0 && index === inc.length - 1);
      b.onclick = () => S._moveColumn(folder, inc, index, index + dir);
      return b;
    };
    chip.append(mk(-1, "Move left", "‹"), mk(1, "Move right", "›"));
    if (!o.fixed) {
      const del = document.createElement("button"); del.type = "button"; del.className = "xc-chip-del"; del.textContent = "×";
      del.title = `Remove ${o.name}`; del.setAttribute("aria-label", `Remove column ${o.name}`);
      del.onclick = () => this._include(folder, o, false);
      chip.appendChild(del);
      chip.addEventListener("dragstart", (e) => { this._dragKey = o.name; chip.classList.add("xc-chip-dragging"); try { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", o.name); } catch (_) {} });
      chip.addEventListener("dragend", () => { this._dragKey = null; chip.classList.remove("xc-chip-dragging"); });
      chip.addEventListener("dragover", (e) => { if (!this._dragKey || this._dragKey === o.name) return; e.preventDefault(); chip.classList.add("xc-chip-over"); });
      chip.addEventListener("dragleave", () => chip.classList.remove("xc-chip-over"));
      chip.addEventListener("drop", (e) => {
        e.preventDefault(); chip.classList.remove("xc-chip-over");
        if (!this._dragKey || this._dragKey === o.name) return;
        const from = inc.findIndex(x => x.name === this._dragKey);
        this._dragKey = null;
        if (from >= 0) S._moveColumn(folder, inc, from, index);
      });
    }
    return chip;
  },

  // The way back for removed columns, next to the strip.
  _removed(folder, exc) {
    const row = document.createElement("div");
    row.className = "xc-removed";
    const lbl = document.createElement("span"); lbl.className = "xc-removed-lbl"; lbl.textContent = `Removed (${exc.length})`;
    row.appendChild(lbl);
    for (const o of exc) {
      const b = document.createElement("button"); b.type = "button"; b.className = "btn-mini xc-removed-btn";
      b.textContent = "+ " + o.name; b.title = `Put ${o.name} back`;
      b.onclick = () => this._include(folder, o, true);
      row.appendChild(b);
    }
    return row;
  },

  // ---- the data preview: real values, under exactly that header ------------------------
  _preview(plan, inc, previews) {
    const wrap = document.createElement("div");
    wrap.className = "xc-datapreview";
    const cap = document.createElement("div"); cap.className = "xc-preview-cap";
    const lbl = document.createElement("h5"); lbl.className = "xc-lbl"; lbl.style.margin = "0";
    const n = Math.min(this.PREVIEW_ROWS, plan.n_obs);
    lbl.textContent = `Preview — first ${n} row${n === 1 ? "" : "s"}`;
    const total = document.createElement("span"); total.className = "xc-preview-total";
    total.textContent = `${plan.n_obs.toLocaleString()} rows in the file`;
    cap.append(lbl, total);
    wrap.appendChild(cap);
    if (!inc.length) { const p = document.createElement("p"); p.className = "xc-empty"; p.textContent = "No columns are selected yet."; wrap.appendChild(p); return wrap; }
    const scroller = document.createElement("div"); scroller.className = "xc-table-scroll";
    const table = document.createElement("table"); table.className = "xc-table";
    const thead = document.createElement("thead"); const hr = document.createElement("tr");
    for (const h of ["obs_names"].concat(inc.map(o => o.name))) { const th = document.createElement("th"); th.textContent = h; hr.appendChild(th); }
    thead.appendChild(hr);
    const tbody = document.createElement("tbody");
    for (let i = 0; i < n; i++) {
      const tr = document.createElement("tr");
      const th = document.createElement("td"); th.className = "xc-cell-id"; th.textContent = `cell_${i}`; tr.appendChild(th);
      for (const o of inc) {
        const td = document.createElement("td");
        let vals = Array.isArray(o.sample) ? o.sample : (o.origin === "dataset" ? previews[o.key] : null);
        const v = vals ? vals[i] : undefined;
        if (v == null || v === "") { td.className = "xc-cell-empty"; td.textContent = vals ? "—" : "·"; td.title = vals ? "no value here" : "no preview for this column here; the file view shows it"; }
        else td.textContent = String(v);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
    table.append(thead, tbody);
    scroller.appendChild(table);
    wrap.appendChild(scroller);
    const note = document.createElement("p"); note.className = "xc-note";
    note.textContent = plan.n_obs < plan.n_cells ? `the first rows of the source — the file holds ${plan.n_obs.toLocaleString()} of ${plan.n_cells.toLocaleString()} cells` : "";
    if (note.textContent) wrap.appendChild(note);
    return wrap;
  },

  // ---- the element ------------------------------------------------------------------------
  _ensureEl() {
    if (this._el) return this._el;
    const body = document.getElementById("viewer-body");
    if (!body) return null;
    const el = document.createElement("section");
    el.id = this.EL_ID;
    el.className = "columns-workspace";
    el.tabIndex = -1;
    el.setAttribute("aria-label", "obs table");
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `
      <header class="xc-bar">
        <div class="xc-bar-titles">
          <span class="xc-bar-kicker">Export · AnnData file</span>
          <h2 class="xc-bar-name">obs table</h2>
          <span class="xc-bar-sub"></span>
        </div>
        <span class="xc-dirty" hidden>Unsaved changes</span>
        <div class="xc-bar-actions">
          <button type="button" class="btn xc-cancel"><span class="material-symbols-outlined" aria-hidden="true">close</span><span>Discard</span></button>
          <button type="button" class="btn btn-primary xc-apply"><span class="material-symbols-outlined" aria-hidden="true">check</span><span>Apply</span></button>
        </div>
      </header>
      <div class="xc-body">
        <aside class="xc-nav" aria-label="Columns the file can carry"></aside>
        <section class="xc-main" aria-label="Header and preview"></section>
      </div>
      <div class="xc-errors" role="status" aria-live="polite"></div>`;
    const region = document.getElementById("region-panel");
    if (region && region.parentNode === body) body.insertBefore(el, region); else body.appendChild(el);
    this._el = el;
    el.querySelector(".xc-apply").onclick = () => this.apply();
    el.querySelector(".xc-cancel").onclick = () => this.cancel();
    return el;
  },
};

if (typeof window !== "undefined") window.COLUMNS_WORKSPACE = COLUMNS_WORKSPACE;
