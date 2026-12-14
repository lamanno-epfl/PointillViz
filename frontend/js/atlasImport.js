// PointillViz — Atlas import: turn a server-side DIRECTORY of harmonized
// .h5ad sections into one sharded atlas dataset.
//
// Deliberately NOT a browser upload. The cohorts this exists for are tens of
// gigabytes across dozens of files; POSTing them through the wizard's
// multipart path would copy every byte twice through a temp file. Instead the
// user names a directory the SERVER can see, the server scans it
// (metadata only — fast), shows what harmonizes and what does not, and then
// runs the conversion as a background job the page polls.
//
// Layout: the folder browser is the Folder face of the tray (index.html); the
// report is its own view, a small bench of tiles with an action bar
// (wizardStep1.css, .bn1-at-*). Every id buildSchema() reads exists in this
// layout. Its Wires view (atlasWires.js) shows the same form as a board, and
// reads and writes these same controls.

const ATLAS_IMPORT = {
  report: null,
  jobId: null,
  _poll: null,
  // Bytes per non-zero of gene_counts.bin, for the size hint (see its use).
  GENE_BYTES_PER_NNZ: { u16: 2.1, f32: 5 },

  init() {
    const go = document.getElementById("atlas-scan-go");
    if (!go || go._wired) return;
    go._wired = true;
    go.onclick = () => this.scan();
    const input = document.getElementById("atlas-dir");
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); this.scan(); }
      else if (e.key === "Escape") {
        e.stopPropagation();
        input.value = this._here || "";
        input.blur();
        this._syncScan();
      }
    });
    input.addEventListener("input", () => { this._syncScan(); BENCH_TRAY.clearMsg(); });
    input.addEventListener("blur", () => {
      // Clicked away with nothing changed: the breadcrumb comes back at its own end.
      input.scrollLeft = 0;
    });
    const block = document.getElementById("atlas-import-block");
    // An empty path requests the server's start folder.
    block?.addEventListener("toggle", () => {
      if (block.open && !this._browsed) { this._browsed = true; this.browse(""); }
    });
    document.getElementById("atlas-browse")?.addEventListener("keydown", (e) => this._listKeys(e));
    document.getElementById("bn1-up")?.addEventListener("click", () => { if (this._parent) this.browse(this._parent); });
    if (typeof ResizeObserver === "function") {
      const crumbs = document.getElementById("bn1-crumbs");
      if (crumbs) new ResizeObserver(() => this._fitCrumbs()).observe(crumbs);
    }
  },

  _status(msg, cls) {
    const el = document.getElementById("atlas-scan-status");
    if (el) { el.className = "status" + (cls ? " " + cls : ""); el.textContent = msg || ""; }
    // The record above is what happened; this is what a person sees, beside the list.
    if (msg && cls === "err") BENCH_TRAY.showMsg(msg, "folder");
    else BENCH_TRAY.clearMsg();
  },

  // Scan answers for what is typed, or for the folder on show. Nothing to scan, no Scan.
  _syncScan() {
    const input = document.getElementById("atlas-dir");
    const go = document.getElementById("atlas-scan-go");
    const typed = (input.value || "").trim();
    go.disabled = !typed || (typed === this._here && !this._hereN);
    // Something typed and not yet opened stays readable after the cursor leaves it.
    input.closest(".bn1-addr")?.classList.toggle("is-typed", !!this._here && typed !== this._here);
  },

  // ---- server-side directory browser -------------------------------------

  async browse(path) {
    const host = document.getElementById("atlas-browse");
    if (!host) return null;
    host.classList.add("is-listing");
    let data;
    try {
      data = await apiGET(`/api/atlas/browse?path=${encodeURIComponent(path)}`);
    } catch (e) {
      host.classList.remove("is-listing");
      this._status(String(e.message || e), "err");
      return null;
    }
    host.classList.remove("is-listing");
    if (data.error) {
      this._status(data.error, "err");
      return null;
    }
    this._status("");
    this._here = data.path;
    this._hereN = data.n_h5ad;
    this._parent = data.parent || null;
    this._root = data.root || null;
    this._picked = null;
    const up = document.getElementById("bn1-up");
    if (up) {
      up.disabled = !this._parent;
      up.title = this._parent ? "Up one folder"
        : this._root ? `${this._root} is the top folder PointillViz opens files from` : "The top of the disk";
    }
    const input = document.getElementById("atlas-dir");
    input.value = data.path;
    const hadFocus = host.contains(document.activeElement);
    // Subfolders open; the folder's own .h5ad files and SpatialData stores are
    // chosen, each to be imported on its own and split into sections by an .obs
    // column (Scan with one chosen), or all together, one section each (Scan
    // with none chosen).
    const files = data.files || [];
    const dirRows = data.dirs.map(d =>
        `<button type="button" class="bn-row bn1-dir${d.n_h5ad ? " has-h5ad" : ""}" data-path="${escapeAttr(d.path)}" data-name="${escapeAttr(d.name)}" title="${escapeAttr(d.name)}">
           <span class="bn-row-name"><span class="material-symbols-outlined" aria-hidden="true">folder</span><span class="bn1-dir-name">${escapeHtml(d.name)}</span></span>
           <span class="bn-row-n">${d.n_h5ad || ""}</span>
         </button>`).join("");
    const fileRows = files.map(f =>
        `<button type="button" class="bn-row bn1-dir bn1-file" data-file="${escapeAttr(f.path)}" data-kind="${escapeAttr(f.kind)}" aria-pressed="false" title="${escapeAttr(f.name)}">
           <span class="bn-row-name"><span class="material-symbols-outlined" aria-hidden="true">${f.kind === "store" ? "deployed_code" : "description"}</span><span class="bn1-dir-name">${escapeHtml(f.name)}</span></span>
           <span class="bn-row-n">${f.kind === "store" ? "store" : ""}</span>
         </button>`).join("");
    host.innerHTML = dirRows + fileRows
      || `<div class="bn1-dirs-none"><span class="material-symbols-outlined" aria-hidden="true">folder_off</span></div>`;
    host.scrollTop = 0;
    host.querySelectorAll(".bn1-dir").forEach(b => {
      b.onclick = () => (b.dataset.file ? this.pick(b.dataset.file, b.dataset.kind) : this.browse(b.dataset.path));
    });
    if (hadFocus) host.querySelector(".bn1-dir")?.focus({ preventScroll: true });
    this._paintCrumbs(data.path);
    // Nothing further down and nothing to choose: the sections take the whole tile.
    host.closest(".bn1-folder-body")?.classList.toggle("is-leaf", !data.dirs.length && !files.length);
    this._showCount();
    this._syncScan();
    BENCH_TRAY.folderShown(data.n_h5ad);
    return data;
  },

  // Choose one file or store of the folder (or, chosen again, go back to the
  // whole folder). Scan then imports it on its own, its sections being the
  // values of an .obs column chosen in the report.
  pick(path, kind) {
    const same = this._picked && this._picked.path === path;
    this._picked = same ? null : { path, kind };
    document.querySelectorAll("#atlas-browse .bn1-file").forEach(b => {
      const on = !same && b.dataset.file === path;
      b.classList.toggle("is-picked", on);
      b.setAttribute("aria-pressed", String(on));
    });
    document.getElementById("atlas-dir").value = this._picked ? path : (this._here || "");
    this._showCount();
    this._syncScan();
  },

  // The number beside Scan: the folder's files (a store counts as one), or the
  // one chosen. A file can hold several sections; Scan reports them.
  _showCount() {
    const n = document.getElementById("bn1-folder-n");
    const unit = document.getElementById("bn1-folder-unit");
    if (this._picked) {
      n.textContent = "1";
      unit.textContent = this._picked.kind === "store" ? "Store" : "File";
    } else {
      n.textContent = String(this._hereN || 0);
      unit.textContent = this._hereN === 1 ? "File" : "Files";
    }
  },

  // Up, Down between the rows; Left goes up a folder, Right opens the row.
  _listKeys(e) {
    const host = document.getElementById("atlas-browse");
    const rows = Array.from(host.querySelectorAll(".bn1-dir"));
    const at = rows.indexOf(document.activeElement);
    if (e.key === "ArrowDown" && rows.length) { e.preventDefault(); rows[Math.min(rows.length - 1, at + 1)].focus(); }
    else if (e.key === "ArrowUp" && at > 0) { e.preventDefault(); rows[at - 1].focus(); }
    else if (e.key === "ArrowRight" && at >= 0) { e.preventDefault(); rows[at].click(); }
    else if ((e.key === "ArrowLeft" || e.key === "Backspace") && this._parent) {
      e.preventDefault();
      this.browse(this._parent);
    }
  },

  // Start breadcrumbs at the configured root.
  _paintCrumbs(path) {
    const host = document.getElementById("bn1-crumbs");
    if (!host) return;
    const base = (this._root || "").replace(/\/+$/, "");
    const under = !!this._root && (path === this._root || path.startsWith(base + "/"));
    const parts = (under ? path.slice(base.length) : path).split("/").filter(Boolean);
    const crumbs = under ? [{ label: this._root, path: this._root, last: !parts.length }] : [];
    let acc = under ? base : "";
    parts.forEach((p, i) => {
      acc += "/" + p;
      const label = crumbs.length ? p : acc;
      crumbs.push({ label, path: acc, last: i === parts.length - 1 });
    });
    if (!crumbs.length) crumbs.push({ label: path, path, last: true });
    const crumbHTML = (c, i) => `<span class="bn1-crumb-wrap" data-i="${i}">${i ? `<span class="bn1-crumb-sep" aria-hidden="true">/</span>` : ""}<button type="button" class="bn1-crumb"${c.last ? ' aria-current="location"' : ""} data-path="${escapeAttr(c.path)}" title="${escapeAttr(c.path)}">${escapeHtml(c.label)}</button></span>`;
    host.innerHTML = crumbHTML(crumbs[0], 0)
      + `<span class="bn1-crumb-wrap bn1-crumb-more" hidden><span class="bn1-crumb-sep" aria-hidden="true">/</span><button type="button" class="bn1-crumb" aria-label="Folders above" aria-haspopup="listbox" aria-expanded="false">…</button></span>`
      + crumbs.slice(1).map((c, i) => crumbHTML(c, i + 1)).join("");
    host.querySelectorAll(".bn1-crumb[data-path]").forEach(b => {
      b.onclick = () => {
        if (b.hasAttribute("aria-current")) { document.getElementById("atlas-dir").focus(); return; }
        this.browse(b.dataset.path);
      };
    });
    host.querySelector(".bn1-crumb-more button").onclick = (e) => {
      const hidden = Array.from(host.querySelectorAll(".bn1-crumb-wrap[hidden] .bn1-crumb[data-path]"));
      BENCH_TRAY.openPicker(e.currentTarget, {
        label: "Folders above", placeholder: "Search",
        items: hidden.map(b => ({ value: b.dataset.path, name: b.textContent })),
        onPick: (v) => this.browse(v),
      });
    };
    this._fitCrumbs();
  },

  // Too long for the bar: the middle folds into "…", the first and the last stay.
  _fitCrumbs() {
    const host = document.getElementById("bn1-crumbs");
    if (!host || !host.clientWidth) return;
    const wraps = Array.from(host.querySelectorAll(".bn1-crumb-wrap[data-i]"));
    const more = host.querySelector(".bn1-crumb-more");
    if (!more) return;
    wraps.forEach(w => { w.hidden = false; });
    more.hidden = true;
    let h = 1;
    while (host.scrollWidth > host.clientWidth && h < wraps.length - 1) {
      wraps[h].hidden = true;
      more.hidden = false;
      h++;
    }
  },

  // ---- scan ---------------------------------------------------------------

  // Scan the folder, or the one .h5ad file or SpatialData store chosen (or
  // typed). `again` asks once more from the report, with another section
  // column, table or coordinate system: {split_obs}, {table}, {coordinate_system}.
  async scan(again) {
    let body;
    if (again && this._scanBody) {
      body = { ...this._scanBody, ...again };
    } else {
      const typed = (document.getElementById("atlas-dir").value || "").trim();
      if (!typed) { this._status("Enter a directory path.", "err"); return; }
      const one = (this._picked && this._picked.path === typed) || /\.(h5ad|zarr)\/?$/i.test(typed);
      body = one ? { source_file: typed } : { source_dir: typed };
    }
    const target = body.source_file || body.source_dir;
    const name = target.replace(/\/+$/, "").split("/").pop() || target;
    const grid = document.querySelector(".bn1-at-grid");
    if (again) {
      grid?.classList.add("is-rescanning");
      this._splitMsg("");
    } else {
      this._status("Scanning… (metadata only; a few seconds per 10 files)");
      document.getElementById("atlas-scan-report").innerHTML = "";
      BENCH_TRAY.reading(name, { phase: "Scanning",
        k: body.source_file ? 1 : (target === this._here ? this._hereN : 1), way: "folder" });
    }
    let res;
    try {
      res = await apiJSON("/api/atlas/scan", body);
    } catch (e) {
      res = { error: String(e.message || e) };
    }
    if (!again) BENCH_TRAY.endReading();
    if (res.error) {
      if (again) { grid?.classList.remove("is-rescanning"); this._splitMsg(res.error); }
      else this._status(res.error, "err");
      return;
    }
    this._scanBody = body;
    this.report = res.report;
    this._status("");
    this._renderReport();
    if (!again) BENCH_TRAY.setView("atlas");
    // Scan has gone: Tab goes on from the top of the report.
    (this._wires()?.focusTarget() || document.querySelector(".bn1-at-grid"))?.focus({ preventScroll: true });
  },

  // A problem with the section column, table or coordinate system, beside them.
  _splitMsg(text) {
    const el = document.getElementById("atlas-split-msg");
    if (!el) return;
    el.hidden = !text;
    el.innerHTML = text ? `<span class="material-symbols-outlined" aria-hidden="true">error</span>
      <span class="bn-msg-text">${escapeHtml(text)}</span>` : "";
  },

  // ---- report: a mini mapping, in tiles -------------------------------------

  _sectionLabel(f, covs) {
    // A section split from one file is named by its value, which is short and
    // is what tells the sections apart; its groups follow it.
    if (f.split) {
      return [f.split.value, ...covs.slice(0, 2).map(c => f.covariates?.[c])]
        .filter(v => v != null && v !== "").join(" · ");
    }
    // Section ids come from filenames and are long; a label built from the
    // grouping covariates reads far better on a 116 px rail tile.
    return covs.length
      ? covs.slice(0, 2).map(c => f.covariates?.[c]).filter(Boolean).join(" · ") || f.section_id
      : f.section_id;
  },

  // A categorical's levels and counts as the preview BENCH draws. The scan orders levels
  // by count, as the import will, so rank i here is the colour the viewer will paint.
  _catPreview(v) {
    if (!v || !v.levels || !v.counts || v.counts.length !== v.levels.length) return null;
    return { kind: "categories", top: v.levels.map((l, i) => [l, v.counts[i]]), n_categories: v.n_levels };
  },

  _toggles(id, items) {
    const host = document.getElementById(id);
    if (!host) return;
    host.innerHTML = items.map(it => `<label class="bn-tog${it.off ? " is-off" : ""}" title="${escapeAttr(it.title || it.value)}">
        <input type="checkbox" value="${escapeAttr(it.value)}"${it.checked ? " checked" : ""}${it.off ? " disabled" : ""}>
        <span class="bn1-tog-name">${escapeHtml(it.label ?? it.value)}</span>
        ${it.n != null ? `<span class="bn1-tog-n">${escapeHtml(String(it.n))}</span>` : ""}
      </label>`).join("") || `<span class="bn-cap bn1-at-none">None</span>`;
  },

  // Toggles whose rows also carry a scope: Shared (one fit over every section,
  // shown for any selection of sections) or Per section (fitted on each section
  // alone, shown while one section is). The scope pill sits above the chip's
  // checkbox, so a click on it changes the scope and leaves the tick alone.
  _scopedToggles(id, items) {
    const host = document.getElementById(id);
    if (!host) return;
    const pill = (shared) => `<button type="button" class="bn1-tog-scope" data-shared="${shared ? 1 : 0}" title="${
      escapeAttr(this.SCOPE_TITLE[shared ? 1 : 0])}">${shared ? "Shared" : "Per section"}</button>`;
    host.innerHTML = items.map(it => `<label class="bn-tog bn1-tog-scoped" title="${escapeAttr(it.title || it.value)}">
        <input type="checkbox" value="${escapeAttr(it.value)}"${it.checked ? " checked" : ""}>
        <span class="bn1-tog-name">${escapeHtml(it.label ?? it.value)}</span>
        ${it.n != null ? `<span class="bn1-tog-n">${escapeHtml(String(it.n))}</span>` : ""}
        ${pill(!!it.shared)}
      </label>`).join("") || `<span class="bn-cap bn1-at-none">None</span>`;
    host.onclick = (e) => {
      const b = e.target.closest(".bn1-tog-scope");
      if (!b || !host.contains(b)) return;
      e.preventDefault();
      e.stopPropagation();
      const shared = b.dataset.shared !== "1";
      b.dataset.shared = shared ? "1" : "0";
      b.textContent = shared ? "Shared" : "Per section";
      b.title = this.SCOPE_TITLE[shared ? 1 : 0];
    };
  },
  SCOPE_TITLE: [
    "Per section: fitted on each section alone; shown while one section is shown. Click for shared.",
    "Shared: one fit over every section; shown for any selection of sections. Click for per section.",
  ],

  // The ticked rows of a scoped list: [{value, shared}].
  _scopedValues(id) {
    return Array.from(document.querySelectorAll(`#${id} input[type="checkbox"]:checked`)).map(i => ({
      value: i.value,
      shared: i.closest("label")?.querySelector(".bn1-tog-scope")?.dataset.shared === "1",
    }));
  },

  _renderReport() {
    const r = this.report;
    const host = document.getElementById("atlas-scan-report");
    const cats = Object.entries(r.categoricals).filter(([, v]) => !v.too_many);
    const skipped = Object.entries(r.categoricals).filter(([, v]) => v.too_many);
    // The section column itself is the sections' name, not a grouping of them.
    const covs = Object.entries(r.section_covariates)
      .filter(([k, v]) => v.n_levels > 1 && k !== r.split?.obs);
    const nums = r.numeric_obs;
    const emb = Object.entries(r.obsm).filter(([k, v]) => v.n_dims === 2 && !/spatial/i.test(k));
    // Space: positions in 2 or 3 dimensions, an entry named like spatial first
    // (spatial, X_spatial, …); wider entries are channel matrices, below.
    let spatialKeys = Object.keys(r.obsm).filter(k => r.obsm[k].n_dims === 2 || r.obsm[k].n_dims === 3);
    if (!spatialKeys.length) spatialKeys = Object.keys(r.obsm).filter(k => r.obsm[k].n_dims >= 2);
    const spatialGuess = spatialKeys.find(k => k === "spatial")
      || spatialKeys.find(k => /spatial/i.test(k))
      || spatialKeys.find(k => /coord|centroid|^xy/i.test(k))
      || spatialKeys.find(k => !/umap|tsne|pca|scvi|phate|diffmap|draw_graph/i.test(k))
      || spatialKeys[0];
    // Channel matrices: dense .obsm entries of 3 or more columns (a stain panel,
    // a latent space), the same width in every section; 2-D ones are embeddings.
    const mats = Object.entries(r.obsm).filter(([k, v]) => v.consistent !== false
      && v.n_dims >= 3 && v.n_dims <= 32768 && !/spatial/i.test(k));
    // Shared or per section, by default from the source: one file holds one fit
    // over all its cells; the files of a folder were fitted one by one.
    const sharedDefault = r.default_shared === true;
    const expr = r.expression || { sources: [], default: "X" };

    const opt = (v, label, sel) =>
      `<option value="${escapeAttr(v)}"${sel ? " selected" : ""}>${escapeHtml(label ?? v)}</option>`;
    // A setting's description: the "?" beside its label (paramHelp.js).
    const help = (about, text, opts) => globalThis.PARAM_HELP?.html(about, text, opts) ?? "";
    const icon = (name, cls) => `<span class="material-symbols-outlined ${cls || "bn-tile-icon"}" aria-hidden="true">${name}</span>`;
    const head = (ic, label, end, meta) => `<div class="bn-tile-head">${icon(ic)}<span class="bn-tile-label">${label}</span>${
      meta ? `<span class="bn-tile-meta"${meta.id ? ` id="${meta.id}"` : ""}>${meta.text || ""}</span>` : ""}<span class="bn-tile-end">${end || ""}</span></div>`;
    const source = r.source_file || r.source_dir;
    const sourceName = source.split("/").filter(Boolean).pop() || source;
    const guessName = (r.source_file ? sourceName.replace(/\.(h5ad|zarr)$/i, "") : sourceName) || "atlas";
    // One file or store, split into sections by a column; and the stores' table
    // and coordinate system, when they offer a choice. Each asks the scan again.
    const split = r.split || null;
    const st = r.stores || null;
    const chooser = (id, label, about, options) => `<div class="bn1-at-choose">
        <span class="bn-cap">${label}</span>
        <button type="button" class="bn-chip" id="${id}-chip" aria-haspopup="listbox" aria-expanded="false">
          <span class="bn-chip-val"></span><span class="bn-chip-n"></span>
          ${icon("unfold_more", "bn-chip-caret")}
        </button>
        <select id="${id}" class="bn-sr" tabindex="-1" aria-hidden="true">${options}</select>
        ${help(label, about, { cls: "pv-help-flush" })}
      </div>`;
    const choosers = [
      split ? chooser("atlas-split", "Sections from",
        "The .obs column whose values are the sections: each value becomes one section, "
        + "named after it, and a column with one value per section becomes a Group. "
        + "None keeps the file as one section.",
        opt("", "None", !split.obs) + split.candidates.map(c => opt(c.obs, c.obs, c.obs === split.obs)).join("")) : "",
      st && st.tables.length > 1 ? chooser("atlas-table", "Table",
        "The table of each store whose cells are imported.",
        st.tables.map(t => opt(t, t, t === st.table)).join("")) : "",
      st && st.coordinate_systems.length > 1 ? chooser("atlas-cs", "Coordinate system",
        "The coordinate system each store's cells are placed in.",
        st.coordinate_systems.map(c => opt(c, c, c === st.coordinate_system)).join("")) : "",
      expr.sources.length > 1 ? chooser("atlas-expr", "Expression from",
        "Where each cell's gene expression is read: X or a layer. A source of whole numbers "
        + "holds counts, which every statistic expects; it is chosen when there is one.",
        expr.sources.map(e => opt(e.source, e.source, e.source === expr.default)).join("")) : "",
    ].join("");
    // A near-harmonized annotation with a moderate level count is the most
    // likely cell-type column; prefer it over a bare Leiden id.
    const ctGuess = cats.map(([k, v]) => [k, v])
      .sort((a, b) => (/(type|annot|ident|class|label)/i.test(b[0]) ? 1 : 0)
        - (/(type|annot|ident|class|label)/i.test(a[0]) ? 1 : 0)
        || a[1].n_levels - b[1].n_levels)[0]?.[0] || "";

    // Genes: the atlas keeps the UNION of every file's panel (backend/atlas.py),
    // so both counts are reported, and each file's own panel when they differ.
    const nUnion = r.genes.n_union ?? r.genes.n_common;
    const panelsDiffer = nUnion !== r.genes.n_common;
    const fmt = BENCH.fmt;

    // One dot stands for a round number of cells, so the largest section is about 44 dots.
    const maxCells = Math.max(1, ...r.files.map(f => f.n_cells || 0));
    const niceUnit = (x) => {
      const e = Math.pow(10, Math.floor(Math.log10(Math.max(x, 1))));
      for (const m of [1, 2, 2.5, 5, 10]) if (m * e >= x) return m * e;
      return 10 * e;
    };
    const unit = niceUnit(maxCells / 44);
    const covsOn = covs.filter(([, v]) => v.n_levels < r.n_ok).map(([k]) => k);
    const rows = r.files.map(f => `<div class="bn1-at-row" data-sid="${escapeAttr(f.section_id)}" title="${escapeAttr(f.file)}">
        <span class="bn1-at-row-name">${escapeHtml(this._sectionLabel(f, covsOn))}</span>
        <span class="bn1-at-dots" style="--d:${Math.max(1, Math.round((f.n_cells || 0) / unit))}" aria-hidden="true"></span>
        <span class="bn1-at-row-n">${fmt(f.n_cells || 0)}</span>
        ${panelsDiffer ? `<span class="bn1-at-row-n bn1-at-row-g" title="${f.n_genes_unmeasured ? `${fmtNum(f.n_genes_unmeasured)} not measured` : ""}">${f.n_genes_unmeasured ? `<i class="bn-dot bn-dot--warn" aria-hidden="true"></i>` : ""}${fmt(f.n_genes ?? 0)}</span>` : ""}
      </div>`).join("");

    const failed = r.errors || [];
    const hintMin = Math.max(1, Math.round(r.total_cells / 2.5e6));
    // gene_counts.bin is in the packed layout (genecodec.js): a one-byte gap and
    // a one-byte count per non-zero, plus the rare escape — about 2.1 B for the
    // u16 counts buildSchema asks for (about 5 B were they f32: the gap and the
    // four-byte value). A cell's record is about 28 B.
    const hintBase = Math.round(r.total_nnz * this.GENE_BYTES_PER_NNZ.u16 + r.total_cells * 28);
    const hintBytes = fmtBytes(hintBase);

    host.innerHTML = `
      <div class="bn-page-body bn1-at">
       <div class="bn1-at-grid" tabindex="-1">
        <section class="bn-tile bn1-at-sections" id="atlas-tile-sections">
          <div class="bn-tile-head">
            ${icon(r.source_file ? (st ? "deployed_code" : "description") : "folder_open")}
            <span class="bn-mono" title="${escapeAttr(source)}">${escapeHtml(sourceName)}</span>
            <span class="bn-tile-end">
              <span class="bn-tile-meta bn1-at-unit"><i aria-hidden="true"></i>${fmt(unit)}</span>
              ${help("the sections", `Each row is one section; one dot stands for ${fmtNum(unit)} cells. A row turns mint once its section is imported.\n${r.source_file ? "The file" : "The folder"}: ${source}`)}
            </span>
          </div>
          <div class="bn-tile-body">
            <div class="bn-stats">
              <div class="bn-stat"><span class="bn-num bn-num--xl">${r.n_ok}</span><span class="bn-unit">Sections</span></div>
              <div class="bn-stat"><span class="bn-num bn-num--xl">${fmtCells(r.total_cells)}</span><span class="bn-unit">Cells</span></div>
              <div class="bn-stat"><span class="bn-num bn-num--xl">${fmt(nUnion)}</span><span class="bn-unit">Genes${panelsDiffer ? ` · ${fmt(r.genes.n_common)} in all` : ""}</span></div>
            </div>
            ${choosers ? `<div class="bn1-at-chooses">${choosers}</div>` : ""}
            <div class="bn-msg bn-msg--err" id="atlas-split-msg" role="alert" hidden></div>
            ${split && split.obs && split.n_missing ? `<div class="bn-msg bn-msg--warn" role="status">${icon("warning", "")}<span class="bn-msg-text">${fmtNum(split.n_missing)} cells have no ${escapeHtml(split.obs)}, so they are left out</span></div>` : ""}
            ${failed.length ? `<div class="bn-msg bn-msg--err" role="status">${icon("error", "")}<span class="bn-msg-text">${failed.length} file${failed.length > 1 ? "s" : ""} failed to scan</span>${help("the files that failed", failed.map(e => `${e.file}: ${e.error}`).join("\n"))}</div>` : ""}
            ${panelsDiffer ? `<div class="bn-msg bn-msg--warn" role="status">${icon("warning", "")}<span class="bn-msg-text">Gene panels differ</span>${help("Gene panels",
              "The sections were measured on different gene panels. The atlas keeps every gene; "
              + "a gene a section did not measure is shown as “Not measured” there, never as zero.")}</div>` : ""}
            <div class="bn1-at-rows${panelsDiffer ? " has-panels" : ""}" id="atlas-section-rows">${rows}</div>
          </div>
        </section>

        <section class="bn-tile bn1-at-card" id="atlas-tile-card">
          ${head(BENCH.ICONS.card, "Home card", help("Home card", "The title is what the home card shows. The name below it is the folder under datasets/."))}
          <div class="bn-tile-body">
            <input type="text" id="atlas-title" class="bn-input bn-input--bare bn1-at-title" aria-label="Title" spellcheck="false" value="${escapeAttr(guessName)}">
            <input type="text" id="atlas-name" class="bn-input bn-input--bare bn-input--mono" aria-label="Dataset name" spellcheck="false" value="${escapeAttr(sanitizeName(guessName))}">
          </div>
        </section>

        <section class="bn-tile bn1-at-space is-on" id="atlas-tile-space">
          ${head(BENCH.ICONS.space, "Space", help("Space", "The .obsm entry that holds each cell's position, and the unit of those coordinates."))}
          <div class="bn-tile-foot">
            <button type="button" class="bn-chip" id="atlas-spatial-chip" aria-haspopup="listbox" aria-expanded="false">
              <span class="bn-chip-val"></span><span class="bn-chip-n"></span>
              ${icon("unfold_more", "bn-chip-caret")}
            </button>
            <select id="atlas-spatial" class="bn-sr" tabindex="-1" aria-hidden="true">${
              spatialKeys.map(k => opt(k, `${k} (${r.obsm[k].n_dims}D)`, k === spatialGuess)).join("")}</select>
            <input type="text" id="atlas-units" class="bn-input bn-input--mono" aria-label="Units" value="µm">
          </div>
        </section>

        <section class="bn-tile bn1-at-types" id="atlas-tile-types">
          ${head(BENCH.ICONS.types, "Cell types",
            help("Cell types", "The column that colours the Types tab. Its levels are the union over every section; a range after the column means the sections do not all hold every level."),
            { id: "atlas-ct-n" })}
          <div class="bn-tile-body">
            <div class="bn1-at-types-pic">
              <div id="atlas-ct-sw"></div>
              <div id="atlas-ct-strip"></div>
            </div>
          </div>
          <div class="bn-tile-foot">
            <button type="button" class="bn-chip" id="atlas-ct-chip" aria-haspopup="listbox" aria-expanded="false">
              <span class="bn-chip-val"></span><span class="bn-chip-n"></span>
              ${icon("unfold_more", "bn-chip-caret")}
            </button>
            <select id="atlas-celltype" class="bn-sr" tabindex="-1" aria-hidden="true">${opt("", "None")}${
              cats.map(([k, v]) => opt(k, `${k} (${v.n_levels})`, k === ctGuess)).join("")}</select>
            <span class="bn-cap bn1-at-note" id="atlas-ct-note"></span>
          </div>
          <div class="bn1-at-sub">${icon(BENCH.ICONS.hierarchy, "")}<span>Cell Type Hierarchy</span>${help("Cell Type Hierarchy",
            "Optional. Tick up to 4 coarser annotations that group the cell types; they are "
            + "ordered coarse → fine, and every type must belong to exactly one group of each — "
            + "checked across every section. A type found in more than one group, such as an "
            + "'Unspecified' subtype under several types, is split into one type per group, "
            + "or its cells are dropped: your choice under the list.", { cls: "pv-help-flush" })}</div>
          <div id="atlas-ct-hier" class="bn1-togs"></div>
          <div id="atlas-ct-hier-report" role="status" aria-live="polite" hidden></div>
        </section>

        <div class="bn1-at-duo">
        <section class="bn-tile bn1-at-conts" id="atlas-tile-conts">
          ${head(BENCH.ICONS.cont, "Overlays", help("Per-cell numbers", "Numbers per cell. Each ticked one becomes an overlay in the Cont. tab."), { text: String(nums.length) })}
          <div class="bn-tile-body"><div id="atlas-conts" class="bn1-togs"></div></div>
        </section>

        <section class="bn-tile bn1-at-mats" id="atlas-tile-mats">
          ${head(BENCH.ICONS.obsm, "Matrices", help("Channel matrices",
            "Dense .obsm entries with 3 or more columns, such as a protein panel or a latent space. "
            + "Each ticked one becomes a matrix in the Obsm tab, one channel per column.\n"
            + "Shared: comparable across sections (measured values, or one fit over every section); "
            + "shown for any selection. Per section: fitted on each section alone; shown while one "
            + "section is shown.\n≠ marks channel names that differ between sections."),
            { text: String(mats.length) })}
          <div class="bn-tile-body"><div id="atlas-mats" class="bn1-togs"></div></div>
        </section>
        </div>

        <div class="bn1-at-trio">
        <section class="bn-tile bn1-at-cats" id="atlas-tile-cats">
          ${head(BENCH.ICONS.cats, "Categories", help("Other per-cell annotations",
            "Other annotations per cell. Each ticked one becomes a colouring in the Cats tab.\n"
            + "∪ marks a column whose levels differ between sections; they are unioned."
            + (skipped.length ? "\nGreyed out: identifiers, with too many levels to be a colouring." : "")),
            { text: String(cats.length) })}
          <div class="bn-tile-body"><div id="atlas-cats" class="bn1-togs"></div></div>
        </section>

        <section class="bn-tile bn1-at-covs" id="atlas-tile-covs">
          ${head(BENCH.ICONS.section, "Groups", help("Section metadata",
            "One value per section. These become the strip's grouping options and the Atlas tab's comparison groups, and the first two name the sections on the left."),
            { text: String(covs.length) })}
          <div class="bn-tile-body"><div id="atlas-covs" class="bn1-togs"></div></div>
        </section>

        <section class="bn-tile bn1-at-embs" id="atlas-tile-embs">
          ${head(BENCH.ICONS.embed, "Embedding", help("Embedding",
            "2D .obsm entries. Each ticked one becomes an embedding in the viewer.\n"
            + "Shared: one fit over every section, such as a UMAP computed on all cells together; "
            + "shown for any selection of sections. Per section: fitted on each section alone; "
            + "shown while one section is shown."), { text: String(emb.length) })}
          <div class="bn-tile-body"><div id="atlas-embs" class="bn1-togs"></div></div>
        </section>
        </div>
       </div>
      </div>
      <div class="bn-actionbar bn1-at-bar">
        <button type="button" id="atlas-back" class="bn-btn bn-btn--ghost">${icon("arrow_back", "")}Back</button>
        <div class="bn-actionbar-mid">
          <span class="bn-cap" id="atlas-build-hint" title="Rough estimate">~${hintMin} min · ~${hintBytes}</span>
          <div id="atlas-build-progress" class="bn1-prog" hidden>
            <span class="bn1-prog-track"><span class="progress-bar"></span></span>
            <span class="bn1-prog-label"></span>
          </div>
          <div class="bn-msg bn-msg--err bn1-at-fail" id="atlas-build-fail" role="alert" hidden></div>
          <button type="button" id="atlas-build-log-btn" class="bn-btn bn-btn--ghost bn-btn--sm" aria-expanded="false" hidden>Log</button>
        </div>
        <button type="button" id="atlas-build-go" class="bn-btn bn-btn--go">Import atlas</button>
        <button type="button" id="atlas-open" class="bn-btn bn-btn--go" hidden>Open atlas${icon("arrow_forward", "")}</button>
        <pre id="atlas-build-log" class="bn1-at-log" hidden></pre>
      </div>`;

    this._toggles("atlas-cats", cats.map(([k, v]) => ({
      value: k, n: `${v.n_levels}${v.identical_across_sections ? "" : " ∪"}`,
      checked: k !== ctGuess && v.n_levels <= 200,
    })).concat(skipped.map(([k, v]) => ({
      value: k, n: fmt(v.n_levels), off: true,
    }))));
    this._toggles("atlas-conts", nums.map(k => ({
      value: k,
      checked: /^(n_counts|n_genes|cell_area|total_counts|transcript_counts)$/i.test(k),
    })));
    this._toggles("atlas-covs", covs.map(([k, v]) => ({
      value: k, n: v.n_levels,
      checked: v.n_levels < r.n_ok,     // one value per section ⇒ an identifier
    })));
    this._scopedToggles("atlas-embs", emb.map(([k]) => ({
      value: k, checked: /umap|tsne/i.test(k), shared: sharedDefault,
    })));
    this._scopedToggles("atlas-mats", mats.map(([k, v]) => {
      const names = v.channel_names || [];
      const shown = names.slice(0, 6).join(", ") + (names.length > 6 ? ", …" : "");
      return {
        value: k, n: `${v.n_dims}${v.names_differ ? " ≠" : ""}`,
        // Ticked as for a single dataset (4 to 2048 channels), unless the
        // sections disagree on what the channels are.
        checked: v.n_dims >= 4 && v.n_dims <= 2048 && !v.names_differ,
        shared: sharedDefault,
        title: `${k}: ${v.n_dims} channels`
          + (names.length ? ` · names from ${v.names_source}: ${shown}` : " · no channel names (ch_0, ch_1, …)")
          + (v.names_differ ? " · the sections name these channels differently" : ""),
      };
    }));

    // The choosers ask the scan again; the report is drawn anew from its answer.
    const cands = new Map((split?.candidates || []).map(c => [c.obs, c]));
    const bindAgain = (id, label, desc, key) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      BENCH_TRAY.bindSelectChip(document.getElementById(`${id}-chip`), sel, desc, label);
      sel.addEventListener("change", () => this.scan({ [key]: sel.value }));
    };
    bindAgain("atlas-split", "Sections from",
      (k) => (k && cands.get(k) ? { name: k, n: String(cands.get(k).n_sections) } : { name: "None", n: "1" }),
      "split_obs");
    bindAgain("atlas-table", "Table", (k) => ({ name: k }), "table");
    bindAgain("atlas-cs", "Coordinate system", (k) => ({ name: k }), "coordinate_system");

    const exprSel = document.getElementById("atlas-expr");
    if (exprSel) {
      const bySource = new Map(expr.sources.map(e => [e.source, e]));
      BENCH_TRAY.bindSelectChip(document.getElementById("atlas-expr-chip"), exprSel,
        (k) => ({ name: k, n: bySource.get(k)?.integer ? "counts" : "values" }), "Expression from");
    }

    const spatialSel = document.getElementById("atlas-spatial");
    const spatialDesc = (k) => ({ name: k, n: r.obsm[k] ? `${r.obsm[k].n_dims}D` : null });
    BENCH_TRAY.bindSelectChip(document.getElementById("atlas-spatial-chip"), spatialSel, spatialDesc, "Space");

    const ctSel = document.getElementById("atlas-celltype");
    const ctDesc = (k) => {
      const v = r.categoricals[k];
      return !v ? { name: "None" } : { name: k, n: String(v.n_levels), preview: this._catPreview(v), total: r.total_cells };
    };
    BENCH_TRAY.bindSelectChip(document.getElementById("atlas-ct-chip"), ctSel, ctDesc, "Cell types");
    const note = document.getElementById("atlas-ct-note");
    const syncNote = () => {
      const v = this.report.categoricals[ctSel.value];
      note.textContent = !v || v.identical_across_sections ? ""
        : `${Math.min(...v.per_file_n_levels)}–${Math.max(...v.per_file_n_levels)} per section`;
      document.getElementById("atlas-ct-n").textContent = v ? String(v.n_levels) : "";
      const prev = this._catPreview(v);
      const sw = document.getElementById("atlas-ct-sw"), strip = document.getElementById("atlas-ct-strip");
      if (prev) {
        BENCH.swatches(sw, prev, { max: 16 });
        BENCH.strip(strip, prev, { total: r.total_cells, max: 16 });
      } else { sw.innerHTML = ""; strip.innerHTML = ""; }
      document.getElementById("atlas-tile-types").classList.toggle("is-on", !!v);
    };
    ctSel.addEventListener("change", () => { syncNote(); this._fillHierarchy(true); });
    syncNote();
    this._hierShared = { policy: "split", offered: false };
    this._fillHierarchy(false);

    // A tile with something ticked is connected; the section names follow the groups.
    const lit = [["atlas-conts", "atlas-tile-conts"], ["atlas-cats", "atlas-tile-cats"], ["atlas-covs", "atlas-tile-covs"], ["atlas-embs", "atlas-tile-embs"], ["atlas-mats", "atlas-tile-mats"]];
    const syncLit = () => lit.forEach(([list, tile]) => {
      document.getElementById(tile).classList.toggle("is-on", checkboxValues(list).length > 0);
    });
    lit.forEach(([list]) => document.getElementById(list).addEventListener("change", syncLit));
    syncLit();
    // The estimate grows with the ticked matrices (4 bytes per cell and
    // channel) and embeddings (8 bytes per cell).
    const syncHint = () => {
      const ch = this._scopedValues("atlas-mats").reduce((t, m) => t + (r.obsm[m.value]?.n_dims || 0), 0);
      const ne = this._scopedValues("atlas-embs").length;
      const el = document.getElementById("atlas-build-hint");
      if (el) el.textContent = `~${hintMin} min · ~${fmtBytes(hintBase + r.total_cells * (4 * ch + 8 * ne))}`;
    };
    ["atlas-mats", "atlas-embs"].forEach(id => document.getElementById(id).addEventListener("change", syncHint));
    syncHint();
    document.getElementById("atlas-covs").addEventListener("change", () => {
      const on = checkboxValues("atlas-covs");
      document.querySelectorAll("#atlas-section-rows .bn1-at-row").forEach((row, i) => {
        row.querySelector(".bn1-at-row-name").textContent = this._sectionLabel(r.files[i], on);
      });
    });

    document.getElementById("atlas-build-go").onclick = () => this.build();
    document.getElementById("atlas-back").onclick = () => {
      BENCH_TRAY.setView("tray");
      document.getElementById("atlas-scan-go").focus({ preventScroll: true });
    };
    const logBtn = document.getElementById("atlas-build-log-btn");
    logBtn.onclick = () => {
      const log = document.getElementById("atlas-build-log");
      log.hidden = !log.hidden;
      logBtn.setAttribute("aria-expanded", String(!log.hidden));
    };
    // The same form as a board, when the Wires view is chosen.
    this._wires()?.mount();
  },

  // The Wires view (atlasWires.js), where the page has it.
  _wires() {
    return typeof ATLAS_WIRES !== "undefined" ? ATLAS_WIRES : null;
  },

  // ---- cell-type hierarchy (optional; backend/hierarchy.py) ---------------
  // Coarser annotations above the cell-type column: harmonized, with no more
  // levels than it. Ticks survive a change of cell-type column. The verdict
  // comes from /api/validate_hierarchy over EVERY section's labels.
  _fillHierarchy(keepTicks) {
    const r = this.report;
    const host = document.getElementById("atlas-ct-hier");
    if (!host) return;
    const ct = document.getElementById("atlas-celltype").value;
    const was = new Set(keepTicks ? checkboxValues("atlas-ct-hier") : []);
    const leafN = r.categoricals[ct]?.n_levels;
    const cands = Object.entries(r.categoricals)
      .filter(([k, v]) => !v.too_many && k !== ct && (leafN == null || v.n_levels <= leafN))
      .sort((a, b) => a[1].n_levels - b[1].n_levels);
    this._toggles("atlas-ct-hier", cands.map(([k, v]) => ({
      value: k, n: v.n_levels, checked: was.has(k),
    })));
    if (!host._hierWired) {
      host._hierWired = true;
      host.addEventListener("change", (e) => { if (e.target.type === "checkbox") this._onHierarchyChange(); });
    }
    this._onHierarchyChange();
  },

  _onHierarchyChange() {
    const host = document.getElementById("atlas-ct-hier");
    const full = checkboxValues("atlas-ct-hier").length >= HIER_MAX_LEVELS - 1;
    host.querySelectorAll(".bn-tog").forEach(row => {
      const cb = row.querySelector('input[type="checkbox"]');
      cb.disabled = full && !cb.checked;
      row.classList.toggle("is-off", cb.disabled);
    });
    clearTimeout(this._hierTimer);
    this._hierTimer = setTimeout(() => this._checkHierarchy(), 250);
  },

  // The verdict as a value when it holds, and as a short problem when it does not.
  _hierProblem(short, reason) {
    return `<div class="bn-msg bn-msg--warn" role="status">
        <span class="material-symbols-outlined" aria-hidden="true">warning</span>
        <span class="bn-msg-text">${escapeHtml(short)}</span>
        ${reason ? PARAM_HELP.html("this Cell Type Hierarchy", reason) : ""}
      </div>`;
  },

  _hierChain(res, counts, dot = "on") {
    const chain = res.chain.map((c, i) => `<span>${escapeHtml(c)} <small>${counts[i]}</small></span>`).join(`<em>›</em>`);
    return `<div class="bn1-at-chain"><i class="bn-dot bn-dot--${dot}" aria-hidden="true"></i>${chain}</div>`;
  },

  // A category under more than one parent is repaired as chosen here (split by
  // parent, or its cells dropped), and the chain shows the counts that follow.
  _hierVerdict(res) {
    if (res.ok) return this._hierChain(res, res.n_categories);
    if (hierarchySharedFixable(res)) {
      const policy = this._hierShared.policy;
      return this._hierChain(res, res.fix[policy].n_categories, "warn")
        + hierarchySharedHTML(res, policy, "atlas-ct-hier-shared");
    }
    return this._hierProblem("Does not nest",
      "Not a Cell Type Hierarchy, so it will be ignored on import.\n" + (res.errors || []).join("\n"));
  },

  async _checkHierarchy() {
    const out = document.getElementById("atlas-ct-hier-report");
    const columns = checkboxValues("atlas-ct-hier");
    const leaf = document.getElementById("atlas-celltype").value || null;
    const token = this._hierToken = (this._hierToken || 0) + 1;
    if (!columns.length || !leaf) this._hierShared.offered = false;
    if (!columns.length) { out.hidden = true; out.innerHTML = ""; return; }
    out.hidden = false;
    if (!leaf) { out.innerHTML = this._hierProblem("Pick cell types first", "The cell-type column is the finest level of the hierarchy."); return; }
    out.innerHTML = `<div class="bn1-at-chain"><span class="bn-working" role="status" aria-label="Checking across ${this.report.files.length} sections"><i></i><i></i><i></i><i></i><i></i></span></div>`;
    let res;
    try {
      // Each file once: the sections of one file share its labels.
      res = await apiJSON("/api/validate_hierarchy",
                          { h5ad_paths: [...new Set(this.report.files.map(f => f.path))], leaf, columns });
    } catch (e) {
      if (token === this._hierToken) {
        out.innerHTML = this._hierProblem("Could not check it", String(e.message || e));
      }
      return;
    }
    if (token !== this._hierToken) return;
    const shared = this._hierShared;
    shared.offered = hierarchySharedFixable(res);
    if (shared.offered && shared.policy === "drop" && !res.fix.drop.possible) shared.policy = "split";
    out.innerHTML = this._hierVerdict(res);
    if (shared.offered) {
      wireHierarchyShared(out, res, (policy) => {
        shared.policy = policy;
        out.querySelector(".bn1-at-chain").outerHTML = this._hierChain(res, res.fix[policy].n_categories, "warn");
      });
    }
  },

  // ---- build --------------------------------------------------------------

  buildSchema() {
    const r = this.report;
    const val = (id) => document.getElementById(id).value;
    const covs = checkboxValues("atlas-covs");
    const exprSel = document.getElementById("atlas-expr");
    // An embedding is named by its key without "X_" and anything after the
    // next "_" (X_umap -> UMAP); keys that would share a name keep the rest
    // (X_umap_pre -> UMAP_PRE).
    const embs = this._scopedValues("atlas-embs");
    const short = embs.map(e => e.value.replace(/^X_/, "").replace(/_.*$/, "").toUpperCase() || e.value);
    const embName = (i) => (short.indexOf(short[i]) === short.lastIndexOf(short[i]) ? short[i]
      : (embs[i].value.replace(/^X_/, "").toUpperCase() || embs[i].value));
    // One file or store split by a column, or a folder; a store's sections are
    // read in the table and coordinate system the scan used.
    const from = r.source_file
      ? { source_file: r.source_file, split_obs: r.split?.obs || null }
      : { source_dir: r.source_dir, pattern: r.pattern };
    const store = r.stores
      ? { table: r.stores.table || null, coordinate_system: r.stores.coordinate_system || null } : {};
    return {
      name: sanitizeName(val("atlas-name")),
      title: val("atlas-title") || val("atlas-name"),
      ...from,
      ...store,
      files: r.files.map(f => ({
        path: f.path,
        section_id: f.section_id,
        label: this._sectionLabel(f, covs),
        covariates: f.covariates,
        ...(f.split ? { split: f.split } : {}),
        ...(f.store ? { store: f.store } : {}),
      })),
      spatial: { mode: "2d", obsm_key: val("atlas-spatial"), units: val("atlas-units") },
      celltype_obs: val("atlas-celltype") || null,
      // Only when used: an atlas without one has no celltype_hierarchy_obs.
      ...(val("atlas-celltype") && checkboxValues("atlas-ct-hier").length
        ? { celltype_hierarchy_obs: checkboxValues("atlas-ct-hier"),
            ...(this._hierShared.offered ? { celltype_hierarchy_shared: this._hierShared.policy } : {}) }
        : {}),
      extra_categorical_obs: checkboxValues("atlas-cats"),
      extra_continuous_obs: checkboxValues("atlas-conts"),
      section_covariate_obs: covs,
      genes: { enabled: true, source: (exprSel && exprSel.value) || r.expression?.default || "X",
               value_dtype: "u16" },
      embeddings: embs.map((e, i) => ({ name: embName(i), obsm_key: e.value, shared: e.shared })),
      obsm_matrices: this._scopedValues("atlas-mats")
        .filter(m => m.value !== val("atlas-spatial"))
        .map(m => ({
          name: m.value, shared: m.shared,
          ...(r.obsm[m.value]?.channel_names ? { channel_names: r.obsm[m.value].channel_names } : {}),
        })),
      provenance: r.source_file ? { source_file: r.source_file } : { source_dir: r.source_dir },
    };
  },

  // The job's own log says which section is done: "[3/14] <section>",
  // "[4/14] ERROR <section> — …".
  _tickSections(lines) {
    const rows = document.querySelectorAll("#atlas-section-rows .bn1-at-row");
    if (!rows.length) return;
    const byId = new Map(Array.from(rows).map(r => [r.dataset.sid, r]));
    for (const line of lines || []) {
      const m = /^\[\d+\/\d+\]\s+(ERROR\s+)?(.+?)(?:\s+—.*)?$/.exec(line);
      if (!m) continue;
      const row = byId.get(m[2]);
      if (row) row.classList.add(m[1] ? "is-fail" : "is-done");
    }
  },

  _buildFail(msg) {
    const el = document.getElementById("atlas-build-fail");
    const text = String(msg || "Import failed");
    el.hidden = false;
    el.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">error</span>
      <span class="bn-msg-text">Import failed</span>${PARAM_HELP.html("this problem", text)}`;
    document.getElementById("atlas-build-go").disabled = false;
    document.getElementById("atlas-back").disabled = false;
    this._wires()?.onImport("failed", { message: text });
  },

  // ---- the Convert step ------------------------------------------------------
  // The import runs on the single-file wizard's Convert step (wizardStep3.js), from
  // either view: this report's entries on the left, the tabs they feed, the
  // sections' tissue at the end, the job's own progress under the clock, and each
  // tab ticking once the atlas is written. The report keeps its own record of the
  // job behind it ("Back to mapping"). Returns what the job's poll reports to, or
  // null where the page has no Convert step.
  async _convertPage(schema, since) {
    if (typeof WIZ_STEP3 === "undefined" || typeof setWizardStep !== "function") return null;
    const r = this.report;
    const keys = [schema.spatial && schema.spatial.obsm_key, ...(schema.embeddings || []).map(e => e.obsm_key)];
    const pts = await this._previewPoints(schema, keys.filter(Boolean));
    // The board reads a single file's schema: the column the sections come from
    // is its section column.
    const board = { ...schema, section_obs: schema.split_obs || null };
    setWizardStep("convert");
    const s3 = WIZ_STEP3.run({ back: { label: "Back to mapping", onClick: () => setWizardStep("upload") } });
    const go = document.getElementById("convert-open");
    go.style.display = "none";
    go.onclick = null;
    const log = document.getElementById("convert-log");
    const head = `▸ ${schema.name}\n` + JSON.stringify(schema, null, 2) + "\n\n";
    log.textContent = head;
    s3.begin(board, {
      introspection: this._introOf(r, board, pts.points || {}),
      sections: board.section_obs ? null
        : r.files.map((f, i) => ({ name: f.section_id, preview: (pts.sections || [])[i] || null })),
      since,
    });
    const jobLog = (job) => head + (job.log || []).join("\n");
    return {
      progress(job) {
        log.textContent = jobLog(job);
        s3.progress((job.pct || 0) / 100, job.msg || "");
      },
      done(job) {
        const res = job.result || {};
        // What the board marks: a hierarchy not kept, a section not written.
        const warnings = [
          ...(res.hierarchy_warning ? [res.hierarchy_warning] : []),
          ...(res.failed || []).map(f => `Section ${f.section_id} was not imported: ${f.error}`),
        ];
        const reply = { status: "ok", result: res, warnings };
        const dt = ((Date.now() - since) / 1000).toFixed(1);
        log.textContent = jobLog(job) + "\n\n" + convertReport(board, reply, dt).join("\n") + "\n";
        const name = String(res.out_dir || "").split("/").filter(Boolean).pop() || schema.name;
        go.style.display = "";
        go.textContent = "Choose view →";
        go.onclick = () => { if (typeof openViewChooser === "function") openViewChooser(name); };
        s3.reply(board, reply, dt);
      },
      failed(message) {
        log.textContent += `\n[ERROR] ${message}\n`;
        s3.failed({ status: 500, message, payload: { error: message } });
      },
    };
  },

  // A few points of each section for the Convert step's picture, or none: it is
  // asked for once and not waited on for more than a few seconds.
  async _previewPoints(schema, keys) {
    if (!keys.length) return {};
    try {
      const reply = await Promise.race([
        apiJSON("/api/atlas/preview_points", { schema, keys }),
        new Promise(resolve => setTimeout(() => resolve(null), 4000)),
      ]);
      return reply && !reply.error ? reply : {};
    } catch (_) {
      return {};
    }
  },

  // The report as the Convert step reads a file's introspection
  // (backend/introspect.py): the columns with the levels the scan counted, the
  // section column by its sections' sizes, the matrices by their widths, and the
  // sampled keys by their points.
  _introOf(r, board, points) {
    const obs = [];
    const seen = new Set();
    for (const [name, v] of Object.entries(r.categoricals || {})) {
      seen.add(name);
      obs.push({ name, cardinality: v.n_levels, preview: this._catPreview(v) });
    }
    for (const name of r.numeric_obs || []) {
      if (!seen.has(name)) { seen.add(name); obs.push({ name, preview: null }); }
    }
    const sec = board.section_obs;
    if (sec) {
      const at = obs.findIndex(o => o.name === sec);
      const entry = {
        name: sec, cardinality: r.files.length,
        preview: { kind: "categories", top: r.files.map(f => [f.section_id, f.n_cells || 0]), n_categories: r.files.length },
      };
      if (at < 0) obs.push(entry); else obs[at] = entry;
    }
    const obsm = Object.entries(r.obsm || {}).map(([name, v]) => ({
      name, shape: [r.total_cells, v.n_dims], preview: points[name] || null,
    }));
    return {
      n_cells: r.total_cells,
      n_genes: r.genes ? (r.genes.n_union != null ? r.genes.n_union : r.genes.n_common) : null,
      obs, obsm,
      dense_matrix_candidates: Object.entries(r.obsm || {})
        .filter(([, v]) => v.n_dims >= 3).map(([k, v]) => ({ obsm_key: k, n_channels: v.n_dims })),
    };
  },

  async build() {
    const schema = this.buildSchema();
    const btn = document.getElementById("atlas-build-go");
    btn.disabled = true;
    const back = document.getElementById("atlas-back");
    back.disabled = true;
    document.getElementById("atlas-build-fail").hidden = true;
    const prog = document.getElementById("atlas-build-progress");
    const log = document.getElementById("atlas-build-log");
    document.getElementById("atlas-build-hint").hidden = true;
    prog.hidden = false;
    document.getElementById("atlas-build-log-btn").hidden = false;
    // A real percentage: the job reports it, section by section.
    const setProg = (pct, msg) => {
      prog.querySelector(".progress-bar").style.width = `${pct}%`;
      const label = prog.querySelector(".bn1-prog-label");
      label.textContent = `${pct}% · ${msg}`;
      label.title = msg;
    };
    setProg(0, "Starting");
    this._wires()?.onImport("start", { schema });
    const since = Date.now();

    let res;
    try {
      res = await apiJSON("/api/atlas/build", { schema, workers: 8 });
    } catch (e) {
      this._buildFail(e.message || e);
      return;
    }
    if (res.error) { this._buildFail(res.error); return; }
    this.jobId = res.job_id;
    // The job runs on the Convert step, as a single file's conversion does.
    const page = await this._convertPage(schema, since);

    clearInterval(this._poll);
    this._poll = setInterval(async () => {
      let job;
      try { job = await apiGET(`/api/atlas/job?id=${this.jobId}`); }
      catch (_) { return; }
      setProg(job.pct || 0, job.msg || "");
      log.textContent = (job.log || []).slice(-14).join("\n");
      log.scrollTop = log.scrollHeight;
      this._tickSections(job.log);
      this._wires()?.onImport("progress", { job });
      if (job.status === "done") page?.done(job);
      else if (job.status === "error") page?.failed(job.error || "Import failed");
      else page?.progress(job);
      if (job.status === "done") {
        clearInterval(this._poll);
        btn.disabled = false;
        back.disabled = false;
        setProg(100, "Done");
        const name = schema.name;
        log.textContent += `\n\n${job.result?.n_sections} sections · ` +
          `${fmtCells(job.result?.n_cells || 0)} cells imported.`;
        const ch = job.result?.hierarchies?.cell_types;
        if (ch) {
          log.textContent += `\nCell Type Hierarchy: ` +
            ch.chain.map((c, i) => `${c} (${ch.n_categories[i]})`).join(" › ")
            + (ch.shared ? ` — ${hierarchySharedLogText(ch.shared)}` : "");
        } else if ((schema.celltype_hierarchy_obs || []).length) {
          log.textContent += `\nThe ${job.result?.hierarchy_warning || "Cell Type Hierarchy was not kept."}`;
        }
        if (job.result?.failed?.length) {
          log.textContent += `\n${job.result.failed.length} section(s) failed: ` +
            job.result.failed.map(f => f.section_id).join(", ");
        }
        if (typeof refreshDatasetList === "function") {
          refreshDatasetList({ skeleton: false });
        }
        document.getElementById("atlas-tile-sections")?.classList.add("is-on");
        btn.hidden = true;
        const openBtn = document.getElementById("atlas-open");
        openBtn.hidden = false;
        openBtn.onclick = () => {
          if (typeof openViewChooser === "function") openViewChooser(name);
        };
        openBtn.focus({ preventScroll: true });
        this._wires()?.onImport("done", { job });
      } else if (job.status === "error") {
        clearInterval(this._poll);
        this._buildFail(job.error || "Import failed");
        prog.hidden = true;
        log.textContent += `\n\nERROR: ${job.error}`;
      }
    }, 1000);
  },
};
