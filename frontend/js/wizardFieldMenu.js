// Wizard · "PointillViz fields" (step 2 · Map fields).
//
// The second view of the Your file drawer: one row per mapping field PointillViz
// knows, per container band (FIELD_REGISTRY, grouped by sectionLabel), whether or
// not the uploaded file has anything for it.
//   name     click: go to the field on the bench (never opens its "?")
//   status   Required / Assigned / Empty / Off / Not in your data
//   toggle   Remove takes a field off the bench AND resets it (so nothing hidden
//            is still imported); Add brings it back with the values it had.
//            Fields the import cannot do without carry a lock.
// A tile's own remove button and the tray's "+" chips (WIZ_BENCH) call the same
// add() and remove().
// Nothing here is a source of truth: the workspace controls are. This module
// only reads them, and writes back through real "change" events.

const WIZ_FIELD_MENU = {
  // sectionLabel (wizardFieldRegistry.js) → band key (index.html data-wiz-band)
  BANDS: {
    "Dataset information": "dataset",
    "Cell annotations": "cells",
    "Coordinates and views": "coordinates",
    "Expression and features": "genes",
    "Images and boundaries": "files",
    "Transcripts": "transcripts",
  },
  // Always part of the workspace: the dataset's identity, where the cells
  // are, and the expression matrix with its transforms. Transcripts and image
  // files have their own Remove buttons.
  LOCKED: new Set(["map-title", "map-general-metadata", "map-coordinate-system", "map-genes-source", "map-genes-values", "map-genes-transform", "transcripts", "image-files"]),
  // Optional, but always shown even when empty: Units goes with the
  // coordinates, and the cell type is the field most datasets are about. Cell
  // Boundaries and Multi-omics are a tile or a chip by what is ticked or attached.
  AUTO_KEEP: new Set(["map-spatial-units", "map-celltype", "cell-boundaries", "modalities-list"]),
  // Start every other optional field PointillViz could not fill outside the
  // workspace (autoOff); tests that measure every row turn this off.
  autoOffOnLoad: true,
  STATUS: {
    required: { label: "Required",        icon: "error" },
    assigned: { label: "Assigned",        icon: "check_circle" },
    empty:    { label: "Empty",           icon: "radio_button_unchecked" },
    off:      { label: "Not added",       icon: "add_circle" },
    absent:   { label: "Not in your data", icon: "do_not_disturb_on" },
  },
  _removed: new Set(),
  _snap: new Map(),

  // A new file: everything back in the workspace.
  reset() {
    for (const id of this._removed) { const r = this._row(id); if (r) r.hidden = false; }
    this._removed.clear(); this._snap.clear(); this._masks = null;
  },
  isRemoved(id) { return this._removed.has(id); },

  _row(id) { return document.querySelector(`#wiz-main [data-wiz-field="${id}"]`); },
  // The fields of this list: a registry entry with partOf is a source or a part of
  // another field, with its own "?" but no row, Add or Remove of its own.
  _defs() { return (typeof FIELD_REGISTRY !== "undefined" ? FIELD_REGISTRY : []).filter(d => !d.partOf); },
  // The field's own controls (not the per-row colour pickers or list filters, nor the
  // inputs of an attached mask, which that mask's row holds).
  _controls(row) {
    return Array.from(row.querySelectorAll("input, select, textarea"))
      .filter(c => c.type !== "hidden" && !c.classList.contains("cb-color") && !c.classList.contains("cb-filter") && !c.closest(".wiz-fd, .wf-row"));
  },
  // A list counts by its ticks: the text beside a row (a label, a modality's name) is
  // there whether or not the row is imported. Files attached by path count too.
  _filled(row) {
    const attached = typeof WIZ_FILES === "undefined" ? null : { "cell-boundaries": WIZ_FILES.masks, "image-files": WIZ_FILES.images }[row.dataset.wizField];
    if (attached && attached.length) return true;
    const controls = this._controls(row);
    const boxes = controls.filter(c => c.type === "checkbox" || c.type === "radio");
    if (boxes.length) return boxes.some(c => c.checked);
    return controls.some(c => c.type !== "file" && String(c.value || "").trim() !== "");
  },

  // Which fields a Required row of the file list points at.
  _required(model) {
    const out = new Set();
    for (const r of (model && model.groups || []).flatMap(g => g.rows)) {
      if (r.action !== "required") continue;
      for (const t of (r.targets && r.targets.length ? r.targets : (r.target ? [r.target] : []))) {
        let el = null;
        try { el = document.querySelector(t.sel); } catch { el = null; }
        const f = el && el.closest("[data-wiz-field]");
        if (f) out.add(f.dataset.wizField);
      }
    }
    return out;
  },

  status(def, required) {
    const row = this._row(def.id);
    if (!row) return "absent";
    if (this._removed.has(def.id)) return "off";
    if (row.hidden) return "absent";
    if (required && required.has(def.id)) return "required";
    return this._filled(row) ? "assigned" : "empty";
  },

  render(model) {
    const main = document.getElementById("wiz-main");
    if (!main) return;
    const esc = (s) => String(s).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const required = this._required(model);
    // In workspace order (the order of the field rows on the page), so the
    // list reads like the cell beside it.
    const order = new Map(Array.from(main.querySelectorAll("[data-wiz-field]")).map((r, i) => [r.dataset.wizField, i]));
    const defs = this._defs().slice().sort((a, b) => (order.has(a.id) ? order.get(a.id) : 1e9) - (order.has(b.id) ? order.get(b.id) : 1e9));
    const byBand = new Map();
    for (const def of defs) {
      const band = this.BANDS[def.sectionLabel];
      if (!band) continue;
      if (!byBand.has(band)) byBand.set(band, []);
      byBand.get(band).push(def);
    }
    main.querySelectorAll("[data-fields-band]").forEach(cell => {
      Array.from(cell.querySelectorAll(".wiz-fm-list, .wiz-fm-empty")).forEach(e => e.remove());
      const defs = byBand.get(cell.dataset.fieldsBand) || [];
      if (!defs.length) {
        if (cell.dataset.fieldsBand === "other") {
          const p = document.createElement("p");
          p.className = "wiz-fm-empty"; p.textContent = "Nothing to map.";
          cell.appendChild(p);
        }
        return;
      }
      // Assigned fields first, then the rest; each group in workspace order.
      const rows = defs.map(def => ({ def, st: this.status(def, required) }));
      rows.sort((a, b) => (a.st === "assigned" ? 0 : 1) - (b.st === "assigned" ? 0 : 1));
      const list = document.createElement("ul");
      list.className = "wiz-fm-list";
      list.setAttribute("aria-label", "PointillViz fields");
      list.innerHTML = rows.map(({ def, st }) => {
        const S = this.STATUS[st];
        const locked = this.LOCKED.has(def.id);
        const name = st === "absent"
          ? `<span class="wiz-fm-name wiz-fm-name--static">${esc(def.label)}</span>`
          : `<button type="button" class="wiz-fm-name" aria-label="Go to ${esc(def.label)} in the workspace">${esc(def.label)}</button>`;
        let toggle = "";
        if (locked) toggle = `<span class="wiz-fm-lock material-symbols-outlined" title="Always part of the workspace" aria-label="Always part of the workspace" role="img">lock</span>`;
        else if (st === "off") toggle = `<button type="button" class="wiz-fm-toggle wiz-fm-toggle--add" data-fm-add aria-label="Add ${esc(def.label)} to the workspace"><span class="material-symbols-outlined" aria-hidden="true">add</span>Add</button>`;
        else if (st !== "absent") toggle = `<button type="button" class="wiz-fm-toggle wiz-fm-toggle--remove" data-fm-remove aria-label="Remove ${esc(def.label)} from the workspace"><span class="material-symbols-outlined" aria-hidden="true">remove</span>Remove</button>`;
        return `<li class="wiz-fm-row wiz-fm-row--${st}" data-fm-field="${esc(def.id)}" data-fm-status="${st}">
          ${name}
          <span class="wiz-fm-status"><span class="material-symbols-outlined" aria-hidden="true">${S.icon}</span>${S.label}</span>
          ${toggle}</li>`;
      }).join("");
      cell.appendChild(list);
      list.querySelectorAll(".wiz-fm-row").forEach(li => {
        const id = li.dataset.fmField;
        const nameBtn = li.querySelector("button.wiz-fm-name");
        if (nameBtn) nameBtn.addEventListener("click", () => this.goTo(id));
        const add = li.querySelector("[data-fm-add]");
        if (add) add.addEventListener("click", () => this.add(id));
        const rem = li.querySelector("[data-fm-remove]");
        if (rem) rem.addEventListener("click", () => this.remove(id));
      });
    });
  },

  // Scroll to the field and focus its first control — the "?" stays closed. A
  // control in a closed sheet or <details> is revealed first.
  goTo(id) {
    const row = this._row(id);
    if (!row || row.hidden) return;
    const el = this._controls(row)[0] || row;
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.reveal(el);
    for (let d = row.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
    const reduce = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    if (el !== row && typeof el.focus === "function") el.focus({ preventScroll: true });
    row.classList.remove("wiz-ov-flash");
    void row.offsetWidth;
    row.classList.add("wiz-ov-flash");
    setTimeout(() => row.classList.remove("wiz-ov-flash"), 1700);
  },

  _change(el) {
    const type = (el.type === "text" || el.type === "number" || el.tagName === "TEXTAREA") ? "input" : "change";
    el.dispatchEvent(new Event(type, { bubbles: true }));
  },

  // A newly loaded file: every optional field that is still empty (nothing
  // detected, nothing ticked) leaves the workspace — nothing to reset, Add
  // brings it back as it is.
  autoOff() {
    for (const def of this._defs()) {
      if (this.LOCKED.has(def.id) || this.AUTO_KEEP.has(def.id)) continue;
      const row = this._row(def.id);
      if (!row || row.hidden || this._filled(row)) continue;
      this._removed.add(def.id);
      this._snap.set(def.id, []);
      row.hidden = true;
    }
  },

  // Out of the workspace AND reset, so a hidden field never imports anything.
  remove(id) {
    if (this.LOCKED.has(id)) return;
    const row = this._row(id);
    if (!row || row.hidden) return;
    if (typeof WIZ_FIELD_DETAILS !== "undefined" && WIZ_FIELD_DETAILS.openId === id) WIZ_FIELD_DETAILS._closeNow();
    const snap = [];
    // Units: its pixel size first, which hands back the Units it had locked.
    const controls = id === "map-spatial-units" ? this._controls(row).reverse() : this._controls(row);
    for (const c of controls) {
      const was = c.type === "checkbox" ? c.checked : c.value;
      snap.push({ el: c, value: was });
      let changed = false;
      if (c.type === "checkbox") { if (c.checked) { c.checked = false; changed = true; } }
      else if (c.tagName === "SELECT") {
        const blank = Array.from(c.options).find(o => o.value === "");
        const next = blank ? "" : (c.options[0] ? c.options[0].value : "");
        if (c.value !== next) { c.value = next; changed = true; }
      } else if (c.type !== "file") { if (c.value !== "") { c.value = ""; changed = true; } }
      if (changed) this._change(c);
    }
    // Attached masks go with Cell Boundaries, and come back with it.
    if (id === "cell-boundaries" && typeof WIZ_FILES !== "undefined" && WIZ_FILES.masks.length) {
      this._masks = WIZ_FILES.masks;
      WIZ_FILES.masks = [];
      WIZ_FILES.render();
    }
    this._snap.set(id, snap);
    this._removed.add(id);
    row.hidden = true;
    this._afterToggle();
  },

  // Back into the workspace with the values it had when it was removed. quiet: no
  // jump to the field (the caller opens it itself).
  add(id, opts) {
    const row = this._row(id);
    if (!row || !this._removed.has(id)) return;
    this._removed.delete(id);
    row.hidden = false;
    for (const { el, value } of (this._snap.get(id) || [])) {
      if (!el.isConnected) continue;
      if (el.type === "checkbox") { if (el.checked !== value) { el.checked = value; this._change(el); } }
      else if (el.value !== value) { el.value = value; this._change(el); }
    }
    this._snap.delete(id);
    if (id === "cell-boundaries" && this._masks && typeof WIZ_FILES !== "undefined") {
      WIZ_FILES.masks = this._masks;
      this._masks = null;
      WIZ_FILES.render();
    }
    this._afterToggle();
    if (!(opts && opts.quiet)) this.goTo(id);
  },

  _afterToggle() {
    if (typeof WIZARD !== "undefined") {
      if (typeof WIZARD.syncBands === "function") WIZARD.syncBands();
      if (typeof WIZARD.updateOverview === "function") WIZARD.updateOverview();
    }
  },
};
