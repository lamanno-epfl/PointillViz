// PointillViz — Export: the toolbar's folder button and the dataset hooks.
//
// The button shows the ACTIVE folder — how many items it holds, its name in the tooltip —
// and opens the Export sheet (exportSheet.js). Everything a folder holds lives
// in EXPORT_FOLDERS (exportFolders.js), on the server next to the dataset; this
// file only loads that store when a dataset opens, drops it when the dataset
// changes, and keeps the button in step with it.
//
// The names below are the hooks the rest of the app calls — viewer.js
// (syncAvailability after a load, resetForDatasetSwitch before the next),
// tabs.js (refreshAvailability on activation), the panel registry
// (hideForViewExit on leaving the workspace).
//
// Not to be confused with exportpanel.js (EXPORTPANEL), which draws the legend
// panel beside a SCREENSHOT. That is image export; this is the Export sheet.
const DATA_EXPORT = {
  BUTTON_ID: "btn-data-export",
  _initted: false,
  _loadedFor: null,
  _unsub: null,

  // ---- availability --------------------------------------------------------
  isAvailable() {
    return !!(typeof VIEWER !== "undefined" && VIEWER.meta && VIEWER.fields);
  },

  // Called after a dataset finished loading (viewer.js). Enables the button and
  // loads this dataset's folders; a dataset already loaded is left alone.
  syncAvailability() {
    const ok = this.isAvailable();
    const btn = document.getElementById(this.BUTTON_ID);
    if (btn) btn.disabled = !ok;
    if (!ok) { this._syncButton(); return false; }
    const meta = VIEWER.meta;
    if (typeof EXPORT_FOLDERS !== "undefined" && this._loadedFor !== meta.name) {
      this._loadedFor = meta.name;
      EXPORT_FOLDERS.load(meta.name, meta.title || meta.name).catch((e) => {
        console.warn("[export] folders could not be loaded", e);
        this._loadedFor = null;
      });
    }
    this._syncButton();
    return true;
  },

  // Cheap "session state may have moved" signal from tabs.js. The sheet
  // re-reads what the dataset holds (Columns, Visible count) on its next open;
  // nothing is recomputed here.
  refreshAvailability() {
    if (typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen()) EXPORT_SHEET.render();
  },

  // ---- open / close --------------------------------------------------------
  init() {
    if (this._initted) return;
    this._initted = true;
    document.getElementById(this.BUTTON_ID)?.addEventListener("click", () => this.toggle());
    if (typeof EXPORT_FOLDERS !== "undefined") {
      this._unsub = EXPORT_FOLDERS.onChange(() => {
        this._syncButton();
        // The "+" buttons follow the folder: filled while their result is in
        // the active folder, hollow otherwise.
        if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.sync();
      });
    }
    if (typeof EXPORT_SHEET !== "undefined") EXPORT_SHEET.init();
    if (typeof EXPORT_ADD !== "undefined") EXPORT_ADD.mount();
    this.syncAvailability();
  },

  toggle() { return (typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen()) ? this.close() : this.open(); },
  open(opts) {
    if (!this.isAvailable()) return false;
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (typeof EXPORT_SHEET === "undefined") return false;
    return EXPORT_SHEET.open(opts);
  },
  close() {
    if (typeof EXPORT_SHEET !== "undefined") EXPORT_SHEET.close();
    this._syncButton();
    return true;
  },

  hideForViewExit() {
    if (typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME.hideForViewExit();
    if (typeof COLUMNS_WORKSPACE !== "undefined") COLUMNS_WORKSPACE.hideForViewExit();
    return this.close();
  },

  // A new dataset means another store: the frame and the sheet close, a
  // pending save of the old folders is flushed by the store itself, and the
  // button empties until syncAvailability() loads the next dataset's folders.
  resetForDatasetSwitch() {
    this._loadedFor = null;
    if (typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME.resetForDatasetSwitch();
    if (typeof COLUMNS_WORKSPACE !== "undefined") COLUMNS_WORKSPACE.resetForDatasetSwitch();
    if (typeof EXPORT_SHEET !== "undefined") EXPORT_SHEET.resetForDatasetSwitch();
    if (typeof EXPORT_FOLDERS !== "undefined" && EXPORT_FOLDERS.isLoaded()) EXPORT_FOLDERS.unload();
    this._syncButton();
    return true;
  },

  // ---- the button ----------------------------------------------------------
  // Icon, the active folder's name, and a count badge — filled while the
  // folder holds something, hollow while it is empty.
  _syncButton() {
    const btn = document.getElementById(this.BUTTON_ID);
    if (!btn) return;
    const F = (typeof EXPORT_FOLDERS !== "undefined" && EXPORT_FOLDERS.isLoaded()) ? EXPORT_FOLDERS : null;
    const folder = F ? F.active() : null;
    const n = folder ? folder.items.length : 0;
    const open = typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen();
    btn.classList.toggle("btn-primary", open);
    btn.classList.toggle("is-filled", n > 0);
    btn.setAttribute("aria-expanded", String(open));
    const badge = btn.querySelector(".pv-export-count");
    if (badge) {
      badge.hidden = n === 0; badge.textContent = n ? String(n) : "";
      // The counter grows where it can be seen: one bump per item added to
      // the same folder (not on a folder switch or a reload).
      const key = folder ? folder.id : null;
      if (key && key === this._lastFolder && n > (this._lastCount || 0)) {
        badge.classList.remove("is-bump"); void badge.offsetWidth; badge.classList.add("is-bump");
        btn.classList.remove("is-bump"); void btn.offsetWidth; btn.classList.add("is-bump");
      }
      this._lastFolder = key; this._lastCount = n;
    }
    btn.title = folder ? `Export · ${folder.name}` : "Export views, selections and results";
    btn.setAttribute("aria-label", folder ? `Export, folder ${folder.name}, ${n} item${n === 1 ? "" : "s"}` : "Export");
  },
};
