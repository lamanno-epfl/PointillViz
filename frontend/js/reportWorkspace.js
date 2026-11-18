// PointillViz — the Design workspace: the Export's figure canvas.
//
// Opened from the Export sheet's Design button, or from "Edit design" on a
// figure the canvas made. It takes the whole window, as the sheet does, and
// hosts the canvas (reportDesigner.js) between its bar and its footer. Two
// classes put the app in this mode:
//
//   #viewer-body.pv-report-mode  the viewer's stage stands down;
//   body.pv-report-mode          the floating panels, their rail and the
//                                Assistant stand down (they are not
//                                descendants of #viewer-body).
//
// Leaving it — the bar's Export button or Escape — goes back to the sheet it
// came from; a dataset switch or leaving the viewer just closes it.
const REPORT_WORKSPACE = {
  EL_ID: "report-workspace",
  MODE_CLASS: "pv-report-mode",

  _el: null,
  _open: false,
  _returnFocus: null,
  _fromSheet: false,

  isOpen() { return this._open; },

  // opts: { folderId, itemId } — the folder whose pictures are offered, and a
  // figure item to edit.
  open(opts) {
    const o = opts || {};
    if (this._open) {
      if (o.itemId && REPORT_DESIGNER._loadItem(o.itemId)) REPORT_DESIGNER.render();
      return true;
    }
    if (typeof isViewerActive === "function" && !isViewerActive()) return false;
    if (typeof REPORT_DESIGNER === "undefined" || typeof DESIGN_MODEL === "undefined") return false;
    if (typeof EXPORT_FOLDERS === "undefined" || !EXPORT_FOLDERS.isLoaded()) return false;
    const el = this._ensureEl();
    if (!el) return false;
    this._open = true;
    this._returnFocus = document.activeElement;
    this._fromSheet = typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen();
    if (this._fromSheet) EXPORT_SHEET.close();
    this._setMode(true);
    el.hidden = false;
    REPORT_DESIGNER.mount(el, o);
    try { el.focus({ preventScroll: true }); } catch (_) {}
    return true;
  },

  // opts.toSheet === false closes without going back to the Export sheet.
  close(opts) {
    if (!this._open) return false;
    const o = opts || {};
    const itemId = REPORT_DESIGNER._d && REPORT_DESIGNER._d.itemId;
    REPORT_DESIGNER.unmount();
    this._open = false;
    this._setMode(false);
    if (this._el) this._el.hidden = true;
    const toSheet = o.toSheet !== false && this._fromSheet && typeof EXPORT_SHEET !== "undefined";
    this._fromSheet = false;
    if (toSheet && EXPORT_SHEET.open(itemId && EXPORT_FOLDERS.findItem(itemId) ? { select: itemId } : undefined)) return true;
    const back = this._returnFocus;
    this._returnFocus = null;
    if (back && back.isConnected && typeof back.focus === "function") {
      try { back.focus({ preventScroll: true }); } catch (_) {}
    }
    return true;
  },

  toggle() { return this._open ? this.close() : this.open(); },
  onEscape() { return this._open ? this.close() : false; },
  hideForViewExit() { return this.close({ toSheet: false }); },
  resetForDatasetSwitch() { return this.close({ toSheet: false }); },

  _setMode(on) {
    const body = document.getElementById("viewer-body");
    if (body) body.classList.toggle(this.MODE_CLASS, on);
    document.body.classList.toggle(this.MODE_CLASS, on);
    if (this._el) this._el.setAttribute("aria-hidden", String(!on));
  },

  _ensureEl() {
    if (this._el) return this._el;
    const host = document.getElementById("view-viewer") || document.body;
    const el = document.createElement("section");
    el.id = this.EL_ID;
    el.className = "dg";
    el.tabIndex = -1;
    el.hidden = true;
    el.setAttribute("aria-label", "Design");
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = `
      <header class="dg-head">
        <span class="xs-mode-badge dg-badge"><span class="material-symbols-outlined" aria-hidden="true">design_services</span><span>Design</span></span>
        <div class="dg-title">
          <input type="text" class="dg-name" spellcheck="false" aria-label="Figure name">
          <button type="button" class="dg-designs" title="Your figures" aria-label="Your figures" aria-haspopup="menu">
            <span class="material-symbols-outlined" aria-hidden="true">expand_more</span>
          </button>
        </div>
        <div class="dg-tools" role="toolbar" aria-label="Tools"></div>
        <span class="dg-grow"></span>
        <div class="dg-zoom" role="group" aria-label="Zoom"></div>
        <div class="dg-savegroup">
          <button type="button" class="btn btn-primary dg-save" title="Save (Ctrl/Cmd+S)">
            <span class="material-symbols-outlined" aria-hidden="true">save</span><span class="dg-save-label">Save</span>
          </button>
          <button type="button" class="btn btn-primary dg-save-more" title="More ways to save" aria-label="More ways to save" aria-haspopup="menu">
            <span class="material-symbols-outlined" aria-hidden="true">expand_more</span>
          </button>
        </div>
        <button type="button" class="btn dg-back" title="Back to the export (Esc)" aria-label="Back to the export">
          <span class="material-symbols-outlined" aria-hidden="true">arrow_back</span><span>Export</span><kbd>Esc</kbd>
        </button>
      </header>
      <div class="dg-body">
        <aside class="dg-lib" aria-label="Pictures"></aside>
        <main class="dg-desk" aria-label="Page"></main>
        <aside class="dg-insp" aria-label="Settings"></aside>
      </div>
      <footer class="dg-foot">
        <span class="dg-status" role="status" aria-live="polite"></span>
        <span class="dg-grow"></span>
        <span class="dg-info"></span>
      </footer>`;
    host.appendChild(el);
    el.querySelector(".dg-back").onclick = () => this.close();
    this._el = el;
    return el;
  },
};
