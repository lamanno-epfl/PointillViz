// PointillViz — browsing a written export: the .h5ad as it is on disk.
//
// After an export the bundle's .h5ad stays next to the dataset
// (datasets/<name>/exports/). This module shows it the way Sample Quality
// Control shows the dataset's original file — the same three bounded
// server reads (backend/adata_model.py: structure from HDF5 headers, a
// .head()-like preview of one entry, statistics of one field only when
// asked) through the same routes, with `export_file` naming the written
// file — and the same renderer (adataPreviewRender.js), so a written file
// and its source are read in one format.
//
// Nothing here loads the file whole: listing is header reads, a preview is
// `limit` rows of one entry, statistics are one explicit click per field.
const EXPORT_FILE_BROWSER = {
  CATS: [
    ["obs", "obs", "one row per cell"],
    ["var", "var", "one row per gene"],
    ["X", "X", "the expression matrix"],
    ["obsm", "obsm", "per-cell matrices: coordinates, embeddings"],
    ["layers", "layers", "matrices shaped like X"],
    ["uns", "uns", "everything else: tables, geometry, the manifest"],
  ],
  _token: 0,
  _open: new Set(),        // "cat" or "cat/key" rows that are expanded
  _origOpen: new Set(),    // categories whose source entries are laid out (View)
  _cache: new Map(),       // "cat/key" → preview response

  // Render the browser for `file` (a row of /exports/files) into `host`.
  async render(host, dataset, file) {
    const token = ++this._token;
    this._cache.clear();
    host.innerHTML = "";
    const head = document.createElement("div");
    head.className = "xsf-head";
    head.innerHTML = `<span class="xsf-name"></span><span class="xsf-sub"></span>`;
    head.querySelector(".xsf-name").textContent = file.h5ad;
    head.querySelector(".xsf-sub").textContent = "Reading the file's structure…";
    host.appendChild(head);
    if (file.dir) {
      // Where the file is on this computer, and the bundle that holds it with
      // its figures and manifest.
      const where = document.createElement("span");
      where.className = "xsf-where";
      where.textContent = `Saved in ${file.dir}` + (file.zip ? ` · bundle: ${file.zip} (${this._size(file.zip_bytes || 0)})` : "");
      head.appendChild(where);
    }
    let st;
    try {
      st = await apiJSON("/api/qc/adata_structure", { dataset, export_file: file.h5ad });
    } catch (e) {
      if (token !== this._token) return;
      head.querySelector(".xsf-sub").textContent = "The file could not be read: " + ((e && e.payload && e.payload.error) || (e && e.message) || e);
      return;
    }
    if (token !== this._token) return;
    if (st.available === false) {
      head.querySelector(".xsf-sub").textContent = st.reason === "export_missing" ? "This file is no longer on the server." : `The file could not be opened (${st.reason}).`;
      return;
    }
    head.querySelector(".xsf-sub").textContent =
      `${this._int(st.n_cells)} cells × ${this._int(st.n_genes)} genes · ${this._size(file.bytes)} · written ${this._when(file.modified)}`;

    const tree = document.createElement("div");
    tree.className = "xsf-tree";
    host.appendChild(tree);
    const cats = st.categories || {};
    for (const [cat, label, hint] of this.CATS) {
      const c = cats[cat];
      if (!c) continue;
      tree.appendChild(this._category(dataset, file, cat, label, hint, c, token));
    }
    const rest = ["varm", "obsp", "varp"].filter(k => cats[k] && cats[k].count);
    if (rest.length) {
      const p = document.createElement("p");
      p.className = "xsf-note";
      p.textContent = "Also in the file: " + rest.map(k => `${k} (${cats[k].count})`).join(", ") + " — structure only.";
      tree.appendChild(p);
    }
  },

  _category(dataset, file, cat, label, hint, c, token) {
    const sec = document.createElement("section");
    sec.className = "xsf-cat";
    const h = document.createElement("button");
    h.type = "button";
    h.className = "xsf-cat-h";
    const entries = cat === "X" ? (c.available ? [{ name: "X", shape: c.shape, dtype: c.dtype, sparse: c.sparse, nnz: c.nnz }] : []) : (c.entries || []);
    const count = cat === "X" ? (c.available ? (c.shape || []).map(v => this._int(v)).join(" × ") + (c.sparse ? " · sparse" : "") : "absent")
                : `${this._int(c.count != null ? c.count : entries.length)}${c.truncated ? "+" : ""}`;
    h.innerHTML = `<span class="material-symbols-outlined xsf-chev" aria-hidden="true">chevron_right</span><span class="xsf-cat-key"></span><span class="xsf-cat-count"></span><span class="xsf-cat-hint"></span>`;
    h.querySelector(".xsf-cat-key").textContent = label;
    h.querySelector(".xsf-cat-count").textContent = count;
    h.querySelector(".xsf-cat-hint").textContent = hint;
    const body = document.createElement("div");
    body.className = "xsf-cat-body";
    const open = this._open.has(cat) || cat === "obs";
    sec.classList.toggle("is-open", open);
    body.hidden = !open;
    h.setAttribute("aria-expanded", String(open));
    h.onclick = () => {
      const now = !sec.classList.contains("is-open");
      sec.classList.toggle("is-open", now);
      body.hidden = !now;
      h.setAttribute("aria-expanded", String(now));
      if (now) this._open.add(cat); else this._open.delete(cat);
    };
    sec.append(h, body);
    if (!entries.length) {
      const p = document.createElement("p"); p.className = "xsf-note"; p.textContent = cat === "X" ? "no expression matrix in this file" : "empty"; body.appendChild(p);
      return sec;
    }
    // The source's own entries fold into one row where the first of them
    // stands; what the export added (pv_…, the pointillviz manifest) stays in
    // sight. View lays them out one per row.
    const own = (e) => cat !== "X" && !(e.name && (/^pv_/.test(e.name) || (cat === "uns" && e.name === "pointillviz")));
    const first = entries.find(own), ownRows = [];
    for (const e of entries) {
      if (e === first) body.appendChild(this._origRow(cat, entries.filter(own).length, ownRows));
      const row = this._entry(dataset, file, cat, e, token);
      if (own(e)) { row.hidden = !this._origOpen.has(cat); ownRows.push(row); }
      body.appendChild(row);
    }
    return sec;
  },

  // "Original data and metadata": one row standing for the source's entries.
  _origRow(cat, n, rows) {
    const row = document.createElement("div");
    row.className = "xsf-orig";
    row.innerHTML = `<span class="xsf-orig-name">Original data and metadata</span><span class="xsf-entry-badge"></span>`
                  + `<button type="button" class="btn-mini xsf-orig-view"><span class="material-symbols-outlined" aria-hidden="true"></span><span></span></button>`;
    const [one, many] = { obs: ["column", "columns"], var: ["column", "columns"], obsm: ["matrix", "matrices"], layers: ["layer", "layers"] }[cat] || ["entry", "entries"];
    row.querySelector(".xsf-entry-badge").textContent = `${this._int(n)} ${n === 1 ? one : many}`;
    const b = row.querySelector(".xsf-orig-view");
    const show = (open) => {
      row.classList.toggle("is-open", open);
      b.setAttribute("aria-expanded", String(open));
      b.querySelector(".material-symbols-outlined").textContent = open ? "visibility_off" : "visibility";
      b.querySelector("span:last-child").textContent = open ? "Hide" : "View";
      for (const r of rows) r.hidden = !open;
    };
    b.onclick = () => {
      const open = !this._origOpen.has(cat);
      if (open) this._origOpen.add(cat); else this._origOpen.delete(cat);
      show(open);
    };
    show(this._origOpen.has(cat));
    return row;
  },

  _entry(dataset, file, cat, e, token) {
    const row = document.createElement("div");
    row.className = "xsf-entry" + (e.name && /^pv_/.test(e.name) ? " is-pv" : "");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "xsf-entry-h";
    btn.innerHTML = `<span class="material-symbols-outlined xsf-chev" aria-hidden="true">chevron_right</span><span class="xsf-entry-name"></span><span class="xsf-entry-badge"></span>`;
    btn.querySelector(".xsf-entry-name").textContent = cat === "X" ? "X" : e.name;
    btn.querySelector(".xsf-entry-badge").textContent = this._badge(cat, e);
    const pane = document.createElement("div");
    pane.className = "xsf-entry-pane";
    pane.hidden = true;
    btn.setAttribute("aria-expanded", "false");
    btn.onclick = async () => {
      const now = pane.hidden;
      pane.hidden = !now;
      btn.setAttribute("aria-expanded", String(now));
      row.classList.toggle("is-open", now);
      if (now && !pane.dataset.loaded) await this._preview(dataset, file, cat, e, pane, token);
    };
    row.append(btn, pane);
    return row;
  },

  _badge(cat, e) {
    if (e.error) return "unavailable";
    if (cat === "obs" || cat === "var") {
      if (e.is_categorical_like) return `category · ${this._int(e.cardinality)} levels`;
      return e.dtype || "";
    }
    if (e.shape) return (e.shape || []).map(v => this._int(v)).join(" × ") + (e.sparse ? " · sparse" : "") + (e.dtype ? ` · ${e.dtype}` : "");
    if (cat === "uns") return e.kind || e.dtype || "";
    return e.dtype || "";
  },

  async _preview(dataset, file, cat, e, pane, token) {
    const key = cat === "X" ? null : e.name;
    const ck = `${cat}/${key || ""}`;
    pane.innerHTML = `<p class="adm-preview-note">Reading…</p>`;
    let d = this._cache.get(ck);
    if (!d) {
      try {
        d = await apiJSON("/api/qc/adata_preview", { dataset, export_file: file.h5ad, category: cat, key, limit: 10 });
      } catch (err) {
        if (token !== this._token) return;
        pane.innerHTML = `<p class="adm-stats-error">Preview unavailable — ${escapeHtml((err && err.payload && err.payload.error) || String(err))}</p>`;
        return;
      }
      if (token !== this._token) return;
      this._cache.set(ck, d);
    }
    if (d.available === false) { pane.innerHTML = `<p class="adm-preview-note">not available (${escapeHtml(d.reason || "")})</p>`; return; }
    const title = escapeHtml(cat === "X" ? "X" : `${cat}['${e.name}']`);
    const statsBtn = (cat === "uns") ? "" : this._statsCell(cat, key, !!d.cardinality);
    let html;
    if (d.kind === "column") html = ADATA_PREVIEW.columnHtml(d, { titleHtml: title, extraStatsHtml: statsBtn });
    else if (d.kind === "matrix") html = ADATA_PREVIEW.matrixHtml(d, { titleHtml: title, extraStatsHtml: statsBtn });
    else if (d.kind === "index") html = ADATA_PREVIEW.indexHtml(d, { titleHtml: title });
    else if (cat === "uns") html = ADATA_PREVIEW.unsHtml(d, { titleHtml: title });
    else html = ADATA_PREVIEW.structureHtml({ titleHtml: title, facts: [["dtype", d.dtype], ["shape", (d.shape || []).join(" × ")]] });
    pane.innerHTML = html;
    pane.dataset.loaded = "1";
    const sb = pane.querySelector(".adm-stats-btn");
    if (sb) sb.onclick = () => this._stats(dataset, file, cat, key, sb, token);
  },

  _statsCell(cat, key, skipDistinct) {
    return `<button type="button" class="adm-stat-cell adm-stats-btn" data-category="${escapeHtml(cat)}"${key ? ` data-key="${escapeHtml(key)}"` : ""}${skipDistinct ? ' data-skip-distinct="1"' : ""}
              title="Scans the entire field — may take a moment for large data."><b>Calculate</b><i>statistics</i></button>`;
  },

  async _stats(dataset, file, cat, key, btn, token) {
    const grid = btn.closest(".adm-stat-grid");
    if (!grid) return;
    btn.disabled = true;
    btn.innerHTML = `<b>Calculating…</b><i>please wait</i>`;
    let d;
    try {
      d = await apiJSON("/api/qc/adata_stats", { dataset, export_file: file.h5ad, category: cat, key });
    } catch (err) {
      if (token !== this._token) return;
      btn.disabled = false;
      btn.innerHTML = `<b>Calculate</b><i>statistics</i>`;
      grid.insertAdjacentHTML("afterend", `<p class="adm-stats-error">Statistics unavailable — ${escapeHtml((err && err.payload && err.payload.error) || String(err))}</p>`);
      return;
    }
    if (token !== this._token || !btn.isConnected) return;
    const skipDistinct = btn.dataset.skipDistinct === "1";
    btn.insertAdjacentHTML("afterend", this._statsCells(d, skipDistinct));
    btn.remove();
    if (d.kind === "categorical_column" && d.top_values && d.top_values.some(([, n]) => n > 1)) {
      const rows = d.top_values.map(([label, n]) => `<tr><td class="adm-stats-top-value" title="${escapeHtml(String(label))}">${escapeHtml(String(label))}</td><td>${this._int(n)}</td></tr>`).join("");
      grid.insertAdjacentHTML("afterend", `<div class="adm-stats-top"><p class="adm-section-title">Most frequent values</p>
        <table class="adm-preview-table adm-stats-top-table"><thead><tr><th>Value</th><th>Count</th></tr></thead><tbody>${rows}</tbody></table></div>`);
    }
  },

  // The same cells Sample Quality Control shows (qcadatamodel.js), so a
  // written file and its source read alike.
  _statsCells(d, skipDistinct) {
    const P = ADATA_PREVIEW;
    if (!d) return "";
    if (d.kind === "numeric_column") {
      return [P.statRow("missing", P.fmtInt(d.n_missing)),
              P.statRow("min", d.min != null ? P.fmtFloat(d.min, 2) : null),
              P.statRow("max", d.max != null ? P.fmtFloat(d.max, 2) : null),
              P.statRow("mean", d.mean != null ? P.fmtFloat(d.mean, 2) : null)].join("");
    }
    if (d.kind === "categorical_column") {
      return [P.statRow("missing", P.fmtInt(d.n_missing)), skipDistinct ? "" : P.statRow("distinct", P.fmtInt(d.n_distinct))].join("");
    }
    return [P.statRow("non-zero", d.n_nonzero != null ? P.fmtInt(d.n_nonzero) : null),
            P.statRow("% non-zero", d.frac_nonzero != null ? P.fmtFloat(d.frac_nonzero * 100, 1) + "%" : null),
            P.statRow("min", d.min != null ? P.fmtFloat(d.min, 2) : null),
            P.statRow("max", d.max != null ? P.fmtFloat(d.max, 2) : null),
            P.statRow("mean", d.mean != null ? P.fmtFloat(d.mean, 2) : null)].join("");
  },

  _int(n) { return (typeof ADATA_PREVIEW !== "undefined") ? ADATA_PREVIEW.fmtInt(n) : String(n); },
  _size(bytes) {
    const mb = bytes / (1024 * 1024);
    if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
    if (mb >= 1) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  },
  _when(iso) {
    const d = new Date(iso);
    if (isNaN(d)) return "";
    const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    return d.toDateString() === new Date().toDateString() ? `today ${hm}`
      : `${d.getDate()} ${["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"][d.getMonth()]} ${hm}`;
  },
};

if (typeof window !== "undefined") window.EXPORT_FILE_BROWSER = EXPORT_FILE_BROWSER;
