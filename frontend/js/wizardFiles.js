// Wizard · Map fields · Images and boundaries: image files and label masks given by
// path. The recipe of the Transcripts field (wizard.js): a server path, Inspect,
// a pre-filled mapping, Remove. Each field holds several, one row per file; a store
// with several label images gives one row per label image.
//
//   image files    POST /api/introspect_image -> schema.image_files
//   label masks    POST /api/introspect_mask  -> schema.polygon_files
//
// Images inside the .h5ad are not here. A label mask is one of the three sources of the
// Cell Boundaries field, beside the polygons and boundaries in the file. A mask's link and alignment are judged by the server
// on a sample of the mask against this .h5ad, so a new .h5ad or another coordinate
// key asks again.

const WIZ_FILES = {
  images: [],          // { path, info }
  masks: [],           // { path, label_image, info }
  pending: { imgf: 0, polyf: 0 },
  _token: 0,           // bumped by reset: a reply still in flight is dropped

  reset() {
    this._token++;
    this.images = [];
    this.masks = [];
    this.pending = { imgf: 0, polyf: 0 };
    for (const f of ["imgf", "polyf"]) {
      const inp = $(`#${f}-path`);
      if (inp) inp.value = "";
      this._status(f, "");
    }
    this.render();
  },

  // Why these cannot be attached to THIS import, or "". Mirrors convert.py, which
  // skips (with a WARN) any layout one coordinate frame cannot describe.
  blocker() {
    const what = "Image files and label masks";
    const nFiles = WIZARD.sections?.length || 0;
    if (nFiles > 1) {
      return `${what} cannot be attached because this import converts ${nFiles} files, while an image or a mask has one coordinate frame. Import that section on its own to attach them.`;
    }
    const mode = $("#map-spatial-mode")?.value;
    if (mode === "none") return `${what} cannot be attached because a non-spatial import has no tissue coordinates to place them on.`;
    if (mode === "3d") return `${what} cannot be attached because PointillViz displays them only in the 2D spatial viewer. Switch the coordinate interpretation to 2D spatial to attach them.`;
    const sec = $("#map-section")?.value;
    const card = sec ? (WIZARD.introspection?.obs || []).find(o => o.name === sec)?.cardinality || 0 : 0;
    if (mode === "2d" && card > 1) {
      return `${what} cannot be attached because the section column ${sec} lays out ${card} sections separately, while an image or a mask has one coordinate frame. Import one section at a time to attach them.`;
    }
    return "";
  },

  _status(field, msg, cls) {
    const st = $(`#${field}-status`);
    if (!st) return;
    st.className = "status tx-status" + (cls ? " " + cls : "");
    st.textContent = msg || "";
  },

  // apiJSON puts the route and the status in front of the server's sentence.
  _plain(e) {
    return String(e.message).replace(/^.*?HTTP \d+:\s*/, "");
  },

  // A hint compares a layer with the cells in the file's own coordinates, so with a
  // pixel size set it gets the units those coordinates had before it locked Units to µm.
  _common() {
    const locked = typeof pixelSizeUm === "function" && pixelSizeUm() != null;
    return { units: (locked ? WIZARD._lastSpatialUnits : $("#map-spatial-units")?.value) || null };
  },

  // The .h5ad a mask is judged against, and the coordinates chosen for it.
  _h5adBody() {
    const u = WIZARD.upload;
    const body = { ...this._common(), spatial_key: $("#map-spatial-key")?.value || null };
    if (u?.path) body.h5ad_path = u.path;
    return body;
  },

  async inspectImage(path) {
    const inp = $("#imgf-path");
    if (!path) return;
    if (this.images.some(r => r.path === path)) {
      this._status("imgf", "This image is already attached. Change its row below, or Remove it first.", "err");
      return;
    }
    const token = this._token;
    const label = path.split("/").filter(Boolean).pop();
    this.pending.imgf++;
    this._status("imgf", `Inspecting ${label}…`);
    try {
      const body = { path, ...this._common() };
      const ext = typeof cellExtentForTranscripts === "function" ? cellExtentForTranscripts() : null;
      if (ext) body.cell_extent = ext;
      const info = await apiJSON("/api/introspect_image", body);
      if (token !== this._token) return;
      this.pending.imgf--;
      if (inp.value.trim() === path) inp.value = "";
      this._status("imgf", this.pending.imgf ? `Inspecting…` : "");
      this.images.push({ path, info, name: this._uniqueName(info.default_name || label) });
    } catch (e) {
      if (token !== this._token) return;
      this.pending.imgf--;
      this._status("imgf", this._plain(e), "err");
    }
    this.render();
  },

  _uniqueName(base) {
    const taken = new Set(this.images.map(r => r.name));
    let name = base, k = 2;
    while (taken.has(name)) name = `${base} ${k++}`;
    return name;
  },

  async inspectMask(path) {
    const inp = $("#polyf-path");
    if (!path) return;
    const token = this._token;
    const label = path.split("/").filter(Boolean).pop();
    this.pending.polyf++;
    this._status("polyf", `Inspecting ${label}…`);
    try {
      const reply = await apiJSON("/api/introspect_mask", { path, ...this._h5adBody() });
      if (token !== this._token) return;
      this.pending.polyf--;
      if (inp.value.trim() === path) inp.value = "";
      this._status("polyf", this.pending.polyf ? `Inspecting…` : "");
      for (const info of reply.masks) {
        const known = this.masks.findIndex(r => r.path === path && r.label_image === (info.label_image || null));
        const row = { path, label_image: info.label_image || null, info, kind: this._freeKind(info.kind_guess), ...this._defaults(info) };
        if (known >= 0) this.masks[known] = { ...row, kind: this.masks[known].kind };
        else this.masks.push(row);
      }
    } catch (e) {
      if (token !== this._token) return;
      this.pending.polyf--;
      this._status("polyf", this._plain(e), "err");
    }
    this.render();
  },

  _defaults(info) {
    return { link: info.link || "", scale: info.scale, offset: info.offset.slice(), stale: false, error: "" };
  },

  // A second mask of a kind already given is more likely the other kind.
  _freeKind(guess) {
    const used = new Set(this.masks.map(r => r.kind));
    if (!used.has(guess)) return guess;
    for (const k of ["cell", "nucleus"]) if (!used.has(k)) return k;
    return guess;
  },

  // Ask again what the sample says about this row's link, scale and offset. Only
  // the latest question of a row may answer.
  async recheck(row) {
    const token = this._token, seq = row.seq = (row.seq || 0) + 1;
    const body = { path: row.path, ...this._h5adBody(), label_image: row.label_image || undefined,
                   scale: Number(row.scale), offset: row.offset.map(Number), link: row.link || undefined };
    row.checking = true;
    this.render();
    try {
      const reply = await apiJSON("/api/introspect_mask", body);
      if (token !== this._token || seq !== row.seq) return;
      row.info = reply.masks[0];
      row.stale = false;
      row.error = "";
    } catch (e) {
      if (token !== this._token || seq !== row.seq) return;
      row.error = this._plain(e);
    }
    row.checking = false;
    this.render();
  },

  // A new .h5ad or another coordinate key changes what a mask is judged against, so
  // its proposal replaces the old link, scale and offset. The kind stays.
  onCellsChanged() {
    for (const row of this.masks) {
      const token = this._token, seq = row.seq = (row.seq || 0) + 1;
      row.checking = true;
      apiJSON("/api/introspect_mask", { path: row.path, ...this._h5adBody(), label_image: row.label_image || undefined })
        .then(reply => {
          if (token !== this._token || seq !== row.seq) return;
          row.info = reply.masks[0];
          Object.assign(row, this._defaults(row.info));
          row.checking = false;
          this.render();
        })
        .catch(e => {
          if (token !== this._token || seq !== row.seq) return;
          row.error = this._plain(e);
          row.checking = false;
          this.render();
        });
    }
    if (this.masks.length) this.render();
  },

  // ---- rendering ---------------------------------------------------------------

  render() {
    const blocked = this.blocker();
    for (const f of ["imgf", "polyf"]) {
      const note = $(`#${f}-blocked`);
      if (note) { note.textContent = blocked; note.hidden = !blocked; }
    }
    // The rows are rebuilt: whoever was typing or choosing in one stays there.
    const act = document.activeElement;
    const inRow = act && act.closest ? act.closest(".wf-row") : null;
    const keep = inRow && { wf: inRow.dataset.wf, i: inRow.dataset.i,
                            cls: Array.from(act.classList).find(c => c.startsWith("wf-")) };
    this._renderImages();
    this._renderMasks();
    if (keep && keep.cls) {
      const again = document.querySelector(`.wf-row[data-wf="${keep.wf}"][data-i="${keep.i}"] .${keep.cls}`);
      if (again) again.focus();
    }
    if (typeof WIZARD !== "undefined" && typeof WIZARD.updateOverview === "function") WIZARD.updateOverview();
  },

  _summary(info, extra) {
    const px = info.pixel_size_um ? ` · ${String(Number(info.pixel_size_um.toPrecision(4)))} µm/px` : "";
    const flavor = { "ome-tiff": "OME-TIFF", "ome-zarr": "OME-Zarr", qptiff: "QPTIFF", imagej: "TIFF", tiff: "TIFF",
                     png: "PNG", jpg: "JPEG", jpeg: "JPEG" }[info.flavor] || String(info.flavor).toUpperCase();
    const file = String(info.path).split("/").filter(Boolean).pop() + (info.label_image ? `/labels/${info.label_image}` : "");
    return `${file} · ${flavor} · ${fmtNum(info.width)} × ${fmtNum(info.height)} px · ${info.dtype}${extra}${px}`;
  },

  _hintHtml(i, info, scale) {
    const s = info.suggested_scale;
    if (s == null || s === 1 || Number(scale) === s) return "";
    const why = info.pixel_size_um && s === info.pixel_size_um
      ? `The file's pixels are ${s} µm, and the cells fit the file at that scale.`
      : `The cells span ${String(Number(info.ratio.toPrecision(2)))}× this file's size. They may use other units.`;
    return `<p class="tx-scale-hint">${escapeHtml(why)} <button type="button" class="btn btn-mini wf-use-scale" data-i="${i}">Use scale ${escapeHtml(String(s))}</button></p>`;
  },

  _renderImages() {
    const host = $("#imgf-list");
    if (!host) return;
    const help = globalThis.PARAM_HELP;
    const q = (about, text) => help ? help.html(about, text) : "";
    host.innerHTML = this.images.map((r, i) => {
      const chs = r.info.channels || [];
      const names = chs.map(c => c.name || `#${c.index}`);
      const nCh = r.info.kind === "brightfield" ? "colour" : `${chs.length} channel${chs.length === 1 ? "" : "s"}`;
      const list = names.length ? `\nThis image has: ${names.join(", ")}.` : "";
      const one = r.info.kind === "brightfield" || chs.length < 2;
      const notes = (r.info.notes || []).map(n => `<p class="muted">${escapeHtml(n.charAt(0).toUpperCase() + n.slice(1))}.</p>`).join("");
      return `<div class="tx-mapping wf-row" data-wf="image" data-i="${i}">
        <p class="tx-summary">${escapeHtml(this._summary(r.info, ` · ${nCh}`))}</p>
        <div class="tx-cols">
          <label>Name <input type="text" class="input wf-name" value="${escapeAttr(r.name)}" spellcheck="false"></label>
          <label>Channels${one ? "" : q("Channels", `Which channels to import, by name or number, separated by commas. Empty imports all of them.${list}`)}
            <input type="text" class="input wf-channels" value="${escapeAttr(r.channels || "")}" placeholder="All" spellcheck="false"${one ? " disabled" : ""}></label>
          <label>Scale${q("Scale", "Cell coordinates per image pixel. 1 means one image pixel is one unit of the cells' coordinates.")} <input type="number" class="input wf-scale" min="0" step="any" value="${escapeAttr(String(r.scale ?? 1))}"></label>
          <label>Offset x${q("Offset", "Where the image's top-left corner sits, in the cells' coordinates.")} <input type="number" class="input wf-ox" step="any" value="${escapeAttr(String(r.ox ?? 0))}"></label>
          <label>Offset y <input type="number" class="input wf-oy" step="any" value="${escapeAttr(String(r.oy ?? 0))}"></label>
        </div>
        <div class="tx-hints">${notes}${this._hintHtml(i, r.info, r.scale ?? 1)}</div>
        <div class="tx-actions"><button type="button" class="btn btn-mini wf-remove">Remove image</button></div>
      </div>`;
    }).join("");
    $$(".wf-row", host).forEach(el => {
      const r = this.images[+el.dataset.i];
      const bind = (sel, key) => el.querySelector(sel).addEventListener("input", e => { r[key] = e.target.value; this._recheckErrors(); });
      bind(".wf-name", "name"); bind(".wf-channels", "channels"); bind(".wf-scale", "scale"); bind(".wf-ox", "ox"); bind(".wf-oy", "oy");
      el.querySelector(".wf-remove").addEventListener("click", () => { this.images.splice(+el.dataset.i, 1); this._status("imgf", ""); this.render(); });
      const use = el.querySelector(".wf-use-scale");
      if (use) use.addEventListener("click", () => { r.scale = r.info.suggested_scale; this.render(); });
    });
  },

  _alignmentText(row) {
    const a = row.info.alignment;
    if (!a || !a.n_cells || row.stale) return "";
    const pct = v => `${Math.round(100 * v)}%`;
    if (a.agree != null) return `Of the ${fmtNum(a.n_on_label)} sampled cells on a label, ${pct(a.agree)} are on their own.`;
    if (a.on_label != null && String(row.link) === "position") return `Of the ${fmtNum(a.n_cells)} sampled cells, ${pct(a.on_label)} fall on a label.`;
    return "";
  },

  _renderMasks() {
    const host = $("#polyf-list");
    if (!host) return;
    const help = globalThis.PARAM_HELP;
    const q = (about, text) => help ? help.html(about, text) : "";
    const pct = v => (v == null ? "" : ` (${Math.round(100 * v)}%)`);
    host.innerHTML = this.masks.map((r, i) => {
      const info = r.info;
      const nL = `${info.n_labels_exact ? "" : "about "}${fmtNum(info.n_labels)} labels`;
      const opts = [...(r.link ? [] : [{ value: "", label: "— choose —" }]),
                    ...info.link_options.map(o => ({ value: o.value, label: `${o.label}${pct(o.agree)}` }))];
      const notes = (info.warnings || []).map(w => `<p class="muted">${escapeHtml(w)}</p>`).join("");
      const fit = info.fitted && !r.stale && (Number(r.scale) !== 1 || r.offset.some(v => Number(v) !== 0))
        ? `<p class="muted">Scale and offset were fitted from the cells this link matches.</p>` : "";
      const al = this._alignmentText(r);
      const sel = opts.map(o => `<option value="${escapeAttr(o.value)}"${o.value === r.link ? " selected" : ""}>${escapeHtml(o.label)}</option>`).join("");
      return `<div class="tx-mapping wf-row" data-wf="mask" data-i="${i}">
        <p class="tx-summary">${escapeHtml(this._summary(info, ` · ${nL}`))}</p>
        <div class="tx-cols">
          <label>Kind${q("Kind", "What these outlines are. Each kind can be shown on its own in the viewer: cell and nucleus, or any name you type.")} <input type="text" class="input wf-kind" list="polyf-kinds" value="${escapeAttr(r.kind)}" spellcheck="false"></label>
          <label>Link cells by${q("Link cells by", "How a label finds its cell. A column: an .obs column holding each cell's label id. Cell position: the label under each cell's coordinates. Row order: the first label is the first cell, and so on; there must be exactly as many labels as cells. The percent is how many of the sampled cells this option puts on the right label.")}
            <select class="input wf-link">${sel}</select></label>
          <label>Scale${q("Scale", "Cell coordinates per mask pixel. 1 means one mask pixel is one unit of the cells' coordinates.")} <input type="number" class="input wf-scale" min="0" step="any" value="${escapeAttr(String(r.scale))}"></label>
          <label>Offset x${q("Offset", "Where the mask's top-left corner sits, in the cells' coordinates.")} <input type="number" class="input wf-ox" step="any" value="${escapeAttr(String(r.offset[0]))}"></label>
          <label>Offset y <input type="number" class="input wf-oy" step="any" value="${escapeAttr(String(r.offset[1]))}"></label>
        </div>
        <div class="tx-hints">
          ${r.error ? `<p class="status err">${escapeHtml(r.error)}</p>` : ""}${r.checking ? `<p class="muted">Checking…</p>` : ""}
          ${al ? `<p class="muted wf-align">${escapeHtml(al)}</p>` : ""}${r.stale ? `<p class="muted">Changed. Check to see how it fits.</p>` : ""}
          ${fit}${notes}${this._hintHtml(i, info, r.scale)}
        </div>
        <div class="tx-actions"><button type="button" class="btn btn-mini wf-check"${r.checking ? " disabled" : ""}>Check</button>
          <button type="button" class="btn btn-mini wf-remove">Remove mask</button></div>
      </div>`;
    }).join("");
    $$(".wf-row", host).forEach(el => {
      const r = this.masks[+el.dataset.i];
      const judged = () => { r.stale = true; const p = el.querySelector(".wf-align"); if (p) p.remove(); this._recheckErrors(); };
      el.querySelector(".wf-kind").addEventListener("input", e => { r.kind = e.target.value; this._recheckErrors(); });
      el.querySelector(".wf-link").addEventListener("change", e => { r.link = e.target.value; this.recheck(r); });
      el.querySelector(".wf-scale").addEventListener("input", e => { r.scale = e.target.value; judged(); });
      el.querySelector(".wf-ox").addEventListener("input", e => { r.offset[0] = e.target.value; judged(); });
      el.querySelector(".wf-oy").addEventListener("input", e => { r.offset[1] = e.target.value; judged(); });
      el.querySelector(".wf-check").addEventListener("click", () => this.recheck(r));
      el.querySelector(".wf-remove").addEventListener("click", () => { this.masks.splice(+el.dataset.i, 1); this._status("polyf", ""); this.render(); });
      const use = el.querySelector(".wf-use-scale");
      if (use) use.addEventListener("click", () => { r.scale = r.info.suggested_scale; this.recheck(r); });
    });
  },

  // ---- schema and the refusals before Convert --------------------------------------

  schema() {
    if (this.blocker()) return {};
    const out = {};
    if (this.images.length) {
      out.image_files = this.images.map(r => {
        const chans = String(r.channels || "").split(",").map(s => s.trim()).filter(Boolean);
        return { path: r.info.path, name: r.name, label: r.name,
                 ...(chans.length ? { channels: chans } : {}),
                 scale: Number(r.scale ?? 1), offset: [Number(r.ox ?? 0), Number(r.oy ?? 0)] };
      });
    }
    if (this.masks.length) {
      out.polygon_files = this.masks.map(r => ({
        path: r.info.path, kind: String(r.kind).trim(),
        ...(r.label_image ? { label_image: r.label_image } : {}),
        link: this._linkSchema(r.link),
        scale: Number(r.scale), offset: r.offset.map(Number),
      }));
    }
    return out;
  },

  _linkSchema(v) {
    return String(v).startsWith("column:") ? { by: "column", column: String(v).slice(7) } : { by: v };
  },

  _fail(field, el, msg) {
    this._status(field, msg, "err");
    if (el && el.matches("select, input")) el.setAttribute("aria-invalid", "true");
    return el;
  },

  // The first control to fix (after showing why), or null. Past Convert these would
  // only be a WARN in the log.
  validate() {
    $$("#imgf-list .input, #polyf-list .input, #imgf-path, #polyf-path").forEach(el => el.removeAttribute("aria-invalid"));
    if (this.blocker()) return null;               // dropped with a notice anyway
    for (const f of ["imgf", "polyf"]) {
      if (this.pending[f]) return this._fail(f, $(`#${f}-path`), "Still inspecting. Wait for it to finish before converting.");
      const typed = $(`#${f}-path`)?.value.trim();
      if (typed) {
        return this._fail(f, $(`#${f}-path`), `The path field names ${typed.split("/").filter(Boolean).pop()}, but that file has not been inspected. Inspect it, or clear the path.`);
      }
    }
    const names = new Set();
    for (let i = 0; i < this.images.length; i++) {
      const r = this.images[i], el = $(`#imgf-list .wf-row[data-i="${i}"]`);
      if (!String(r.name || "").trim()) return this._fail("imgf", el.querySelector(".wf-name"), "Every image needs a name.");
      if (names.has(r.name)) return this._fail("imgf", el.querySelector(".wf-name"), `Two images are called “${r.name}”. The names must differ.`);
      names.add(r.name);
      const sc = Number(r.scale ?? 1);
      if (!(Number.isFinite(sc) && sc > 0)) return this._fail("imgf", el.querySelector(".wf-scale"), "Scale must be a positive number (1 = same units as the cells).");
      for (const [sel, v] of [[".wf-ox", r.ox], [".wf-oy", r.oy]]) {
        if (!Number.isFinite(Number(v ?? 0))) return this._fail("imgf", el.querySelector(sel), "Offset must be a number.");
      }
      const wanted = String(r.channels || "").split(",").map(s => s.trim()).filter(Boolean);
      const chs = r.info.channels || [];
      const missing = wanted.filter(w => !chs.some(c => String(c.index) === w || String(c.name || "").toLowerCase() === w.toLowerCase()));
      if (missing.length) return this._fail("imgf", el.querySelector(".wf-channels"), `${missing[0]} is not a channel of this image.`);
    }
    const kinds = new Set();
    const uns = typeof checkedDescriptors === "function" ? checkedDescriptors("#polygons-list", "polygon").map(d => d.kind) : [];
    for (let i = 0; i < this.masks.length; i++) {
      const r = this.masks[i], el = $(`#polyf-list .wf-row[data-i="${i}"]`);
      const kind = String(r.kind || "").trim();
      if (!kind) return this._fail("polyf", el.querySelector(".wf-kind"), "Every mask needs a kind, such as cell or nucleus.");
      if (kinds.has(kind)) return this._fail("polyf", el.querySelector(".wf-kind"), `Two masks give the “${kind}” polygons. The kinds must differ.`);
      kinds.add(kind);
      if (uns.includes(kind)) return this._fail("polyf", el.querySelector(".wf-kind"), `The ${WIZARD.store ? "store's" : ".h5ad's"} “${kind}” polygons are ticked too, under Polygons in your file. Untick them, or give this mask another kind.`);
      if (!r.link) return this._fail("polyf", el.querySelector(".wf-link"), "Choose how this mask's labels link to the cells.");
      const sc = Number(r.scale);
      if (!(Number.isFinite(sc) && sc > 0)) return this._fail("polyf", el.querySelector(".wf-scale"), "Scale must be a positive number (1 = same units as the cells).");
      for (const [sel, v] of [[".wf-ox", r.offset[0]], [".wf-oy", r.offset[1]]]) {
        if (String(v).trim() === "" || !Number.isFinite(Number(v))) return this._fail("polyf", el.querySelector(sel), "Offset must be a number.");
      }
    }
    this._status("imgf", "");
    this._status("polyf", "");
    return null;
  },

  // After a refused Convert the message clears (or moves on) with the fix.
  _recheckErrors() {
    if ($("#imgf-status")?.classList.contains("err") || $("#polyf-status")?.classList.contains("err")) this.validate();
  },
};

function initWizardFiles() {
  const wire = (f, go) => {
    const inp = $(`#${f}-path`);
    if (!inp) return;
    const run = () => { const p = inp.value.trim(); if (p) go(p); };
    $(`#${f}-inspect`).addEventListener("click", run);
    inp.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); run(); } });
    inp.addEventListener("input", () => WIZ_FILES._recheckErrors());
  };
  wire("imgf", p => WIZ_FILES.inspectImage(p));
  wire("polyf", p => WIZ_FILES.inspectMask(p));
  for (const id of ["map-section", "map-spatial-mode"]) {
    const el = document.getElementById(id);
    if (el) el.addEventListener("change", () => WIZ_FILES.render());
  }
  const key = document.getElementById("map-spatial-key");
  if (key) key.addEventListener("change", () => WIZ_FILES.onCellsChanged());
}
