// Wizard · AnnData preview — the second pane of the Your file drawer.
//
// Clicking an AnnData path in the "Your file" list (obs["cell_type"],
// obs_names, X, layers["counts"], …) opens a bounded preview of exactly that
// entry here. One card, its content replaced per selection; explicit Close.
//
// Data: POST /api/wizard/adata_preview with the wizard's own source
// reference (the server path the wizard was given — the same reference
// /api/introspect used) and an explicit {category, key}
// descriptor from the overview model (never parsed from rendered text). The
// server validates both against the live file and clamps every read (see
// backend/adata_model.get_wizard_preview). Image / segmentation candidates are
// not read at all: their structural metadata from the file analysis is shown,
// clearly marked as such.
//
// Rendering: ADATA_PREVIEW (adataPreviewRender.js), shared with Sample
// Quality Control → AnnData Contents — one format for both.
//
// Async: every selection gets a new token and aborts the previous request; a
// response only renders if its token is still current, so a slow earlier
// request can never overwrite a newer selection, and Close / a new file /
// reset invalidate anything still in flight.

const WIZ_ADATA_PREVIEW = {
  _sel: null,        // { path, preview } of the open entry, or null
  _token: 0,
  _abort: null,
  _failed: false,    // the open preview ended in an error / unavailable message

  _el(id) { return document.getElementById(id); },
  selectedPath() { return this._sel ? this._sel.path : null; },
  _reducedMotion() {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  },

  init() {
    const close = this._el("wiz-adprev-close");
    if (close && !close.dataset.wired) {
      close.dataset.wired = "1";
      close.addEventListener("click", () => this.close());
    }
  },

  // The active source: the same file the mapping (and the interpretation
  // table) is based on — for a multi-section upload, the first section.
  _source() {
    const up = (typeof WIZARD !== "undefined" && WIZARD.upload) || null;
    if (!up) return null;
    const ref = up.path ? { h5ad_path: up.path } : null;
    if (!ref) return null;
    const n = (WIZARD.sections || []).length;
    return { ref, filename: up.filename || (up.path || "").split("/").pop(), sections: n };
  },

  open(path, preview) {
    const card = this._el("wiz-adprev");
    if (!card || !preview) return;
    // The same entry again keeps the card — unless it ended in an error or
    // "unavailable" message, where a second click is a retry.
    const already = this._sel && this._sel.path === path && !card.hidden && !this._failed;
    this._sel = { path, preview };
    this._markRows();
    if (already) { this._reveal(card); return; }     // same entry: keep it, just bring it into view
    const token = ++this._token;
    if (this._abort) { this._abort.abort(); this._abort = null; }
    this._failed = false;

    const src = this._source();
    this._el("wiz-adprev-path").textContent = path;
    this._el("wiz-adprev-file").textContent = src
      ? `${src.filename}${src.sections > 1 ? ` · section 1 of ${src.sections} (the file the mapping uses)` : ""}`
      : "";
    const body = this._el("wiz-adprev-body");
    body.setAttribute("aria-busy", "true");
    body.innerHTML = `<p class="adm-preview-loading">Loading preview…</p>`;
    this._reveal(card);

    const structural = this._structuralHtml(path, preview);
    if (structural != null) { this._render(token, structural); return; }
    if (!src) { this._render(token, this._msg("No source file is loaded."), false); return; }
    this._fetch(token, src.ref, path, preview);
  },

  close() {
    ++this._token;                                   // late responses are discarded
    if (this._abort) { this._abort.abort(); this._abort = null; }
    const card = this._el("wiz-adprev");
    // Closing from inside the card (its Close button) must not drop keyboard
    // focus to <body>: it returns to the path that opened the preview.
    const path = this._sel && this._sel.path;
    const hadFocus = !!(card && card.contains(document.activeElement));
    this._sel = null;
    this._failed = false;
    if (card) {
      card.hidden = true;
      card.classList.remove("is-open");
      delete card.dataset.band;
      const body = this._el("wiz-adprev-body");
      if (body) { body.innerHTML = ""; body.removeAttribute("aria-busy"); }
    }
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.onPreviewChange(false);
    this._markRows();
    if (typeof WIZ_MAP_WIRES !== "undefined") WIZ_MAP_WIRES.previewClosed(path, hadFocus);
    if (hadFocus && path != null) {
      const tr = Array.from(document.querySelectorAll("#wiz-main tr[data-ov-path]")).find(r => r.dataset.ovPath === path);
      const btn = tr && tr.querySelector(".wiz-ov-field");
      if (btn) btn.focus({ preventScroll: true });
    }
  },

  // A new file, reset or cancel: nothing selected, nothing pending.
  reset() { this.close(); },

  async _fetch(token, ref, path, preview) {
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    this._abort = ctl;
    const body = { ...ref, category: preview.category, limit: 10 };
    if (preview.key != null) body.key = preview.key;
    let res, payload = null;
    try {
      res = await fetch("/api/wizard/adata_preview", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body), signal: ctl ? ctl.signal : undefined,
      });
      try { payload = await res.json(); } catch (_) { payload = null; }
    } catch (e) {
      if (e && e.name === "AbortError") return;      // superseded or closed
      return this._render(token, this._msg(`Preview unavailable — ${e && e.message ? e.message : "network error"}.`), false);
    }
    if (!res.ok) {
      return this._render(token, this._msg(`Preview unavailable — ${(payload && payload.error) || `HTTP ${res.status}`}.`), false);
    }
    if (!payload || payload.available === false) {
      const reason = payload && payload.reason;
      const text = reason === "source_missing"
        ? "The source file is no longer available on the server — upload it again to preview it."
        : reason === "open_failed" ? "The source file could not be read." : "No preview is available for this entry.";
      return this._render(token, this._msg(text), false);
    }
    this._render(token, this._dataHtml(path, payload, preview));
  },

  _render(token, html, ok = true) {
    if (token !== this._token) return;               // a newer selection (or Close) won
    this._failed = !ok;
    const body = this._el("wiz-adprev-body");
    if (!body) return;
    body.innerHTML = html;
    body.removeAttribute("aria-busy");
  },

  _msg(text) { return `<p class="adm-unavailable">${escapeHtml(text)}</p>`; },

  // Backend response → the shared AnnData Contents rendering. Every .uns
  // entry goes to unsHtml, including kind "array" (shape + dtype under
  // `preview`, never values) — the matrix renderer only understands the
  // top-level shape/dtype of X, layers and obsm.
  _dataHtml(path, d, preview) {
    const A = ADATA_PREVIEW, titleHtml = escapeHtml(path);
    if (preview && preview.category === "uns") return A.unsHtml(d, { titleHtml });
    if (d.kind === "index") return A.indexHtml(d, { titleHtml });
    if (d.kind === "column") return A.columnHtml(d, { titleHtml });
    if (d.kind === "matrix" || d.kind === "array") return A.matrixHtml(d, { titleHtml });
    if (d.kind === "structure") {
      const shape = (d.shape || []).map(v => A.fmtInt(v)).join(" × ");
      return A.structureHtml({
        titleHtml, subHtml: `${shape} · ${escapeHtml(d.dtype || "")}${d.sparse ? " · sparse" : ""}`,
        facts: [["shape", shape], ["dtype", d.dtype],
                ["storage", d.storage || (d.sparse ? (d.sparse_format || "sparse") : "dense")],
                ["nnz", d.nnz != null ? A.fmtInt(d.nnz) : null],
                ["columns", Array.isArray(d.columns) && d.columns.length
                  ? d.columns.join(", ") + (d.n_columns > d.columns.length ? ` … (+${A.fmtInt(d.n_columns - d.columns.length)})` : "")
                  : null]],
        note: d.note,
      });
    }
    return A.unsHtml(d, { titleHtml });
  },

  // Image / segmentation candidates: NOT read from the file — the structural
  // facts the analysis already reported, explicitly labelled as such.
  _structuralHtml(path, preview) {
    if (!["image", "polygons", "boundaries"].includes(preview.category)) return null;
    const intro = (typeof WIZARD !== "undefined" && WIZARD.introspection) || {};
    const A = ADATA_PREVIEW, titleHtml = escapeHtml(path);
    const list = preview.category === "image" ? intro.images_candidates
      : preview.category === "polygons" ? intro.polygon_candidates : intro.boundaries_candidates;
    const srcOf = preview.category === "image" ? WIZ_OVERVIEW.imageSource
      : preview.category === "polygons" ? WIZ_OVERVIEW.polygonSource : WIZ_OVERVIEW.boundarySource;
    const c = (list || []).find(x => srcOf(x) === preview.key);
    if (!c) return this._msg("No structural information is available for this entry.");
    const shape = Array.isArray(c.shape) ? c.shape.map(v => A.fmtInt(v)).join(" × ") : null;
    const facts = preview.category === "image"
      ? [["shape", shape], ["dtype", c.dtype], ["section", c.section_id], ["scale factor", c.scalef]]
      : preview.category === "polygons"
        ? [["polygons", c.n_rows != null ? A.fmtInt(c.n_rows) : null], ["vertices", c.n_vertices != null ? A.fmtInt(c.n_vertices) : null],
           ["empty", c.n_empty != null ? A.fmtInt(c.n_empty) : null]]
        : [["polygons", c.n_polys_total != null ? A.fmtInt(c.n_polys_total) : null],
           ["sections", c.n_sections_with_boundaries != null ? A.fmtInt(c.n_sections_with_boundaries) : null]];
    return A.structureHtml({
      titleHtml, subHtml: escapeHtml(String(c.source || preview.key)), facts,
      note: "Structural metadata from the file analysis — no image or polygon data is read for this preview.",
    });
  },

  // Highlights the previewed row in the interpretation table (the table
  // also re-applies this on every re-render via selectedPath()).
  _markRows() {
    const p = this.selectedPath();
    document.querySelectorAll("#wiz-main tr[data-ov-path]").forEach(tr => {
      const on = !!p && tr.dataset.ovPath === p && !!tr.querySelector(".wiz-ov-field");
      tr.classList.toggle("is-previewed", on);
      const b = tr.querySelector(".wiz-ov-field");
      if (b) b.setAttribute("aria-pressed", String(on));
    });
    if (typeof WIZ_MAP_WIRES !== "undefined") WIZ_MAP_WIRES.markPreview();
  },

  // Restrained reveal (CSS: .wiz-adprev.is-open) + bring the card into view. The
  // drawer opens, if it was closed, and widens to hold the pane.
  _reveal(card) {
    // In the Wires view the left column is the file: the card unfolds under its row there.
    if (typeof WIZ_MAP_WIRES !== "undefined" && WIZ_MAP_WIRES.isOn()) {
      const opening = card.hidden;
      card.hidden = false;
      WIZ_MAP_WIRES.placePreview();
      if (opening) { card.classList.remove("is-open"); void card.offsetWidth; }
      card.classList.add("is-open");
      if (typeof card.scrollIntoView === "function") card.scrollIntoView({ behavior: this._reducedMotion() ? "auto" : "smooth", block: "nearest" });
      return;
    }
    const p = this.selectedPath();
    const tr = p != null && Array.from(document.querySelectorAll("#wiz-main tr[data-ov-path]")).find(r => r.dataset.ovPath === p);
    const cell = tr && tr.closest("[data-ov-band]");
    if (cell) card.dataset.band = cell.dataset.ovBand;
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.onPreviewChange(true);
    const first = card.hidden;
    card.hidden = false;
    if (first) {
      card.classList.remove("is-open");
      void card.offsetWidth;
    }
    card.classList.add("is-open");
    if (typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ behavior: this._reducedMotion() ? "auto" : "smooth", block: "start" });
    }
  },
};

function initWizardAdataPreview() { WIZ_ADATA_PREVIEW.init(); }
