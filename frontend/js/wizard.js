// PointillViz — wizard: upload .h5ad → introspect → map fields → convert.

// Name-matching detection rules, named and shared so the field details
// (wizardFieldRegistry.js) can explain a recommendation using the EXACT same
// rule this module applies — never a second, possibly-drifted copy of it.
const WIZ_NICHE_NAME_RULE = /niche|neighborhood|nbhd|hood/i;
const WIZ_CELLTYPE_NAME_RULE = /^(predicted_cell_type|cell_?type|cluster|leiden)/i;
const WIZ_COUNTS_LAYER_NAME_RULE = /^(raw_counts|counts)$/i;
// Section column suggestion: the first categorical, non-color .obs column
// — never the chosen cell-type column — whose name starts with section,
// slide, sample or library and has 2 … 255 categories (one category splits
// nothing; the converter stores section levels as u8). A multi-file import
// gets none: convert.py replaces section_obs with the per-file section_id
// anyway.
const WIZ_SECTION_NAME_RULE = /^(section|slide|sample|library)/i;
function wizSuggestSectionColumn(intro, nSections, celltype) {
  if (!intro || (nSections || 0) > 1) return "";
  const hit = (intro.obs || []).find(o => o.is_categorical_like && !o.looks_like_colors
    && o.name !== celltype && WIZ_SECTION_NAME_RULE.test(o.name)
    && o.cardinality >= 2 && o.cardinality <= 255);
  return hit ? hit.name : "";
}
// Continuous overlays pre-tick rule: a numeric .obs column is pre-ticked
// when it can be a measurement — more than 20 distinct values or not
// whole-number, not one distinct value per cell (an identifier), present
// for at least half of the cells, and not named like a coordinate or
// index. Names only ever EXCLUDE here; nothing is found by name. Returns
// the ticked names and every exclusion with its reason, so the field
// details can explain both (wizardFieldRegistry.js map-cont-list).
const WIZ_CONT_EXCLUDE_NAME_RULE = /^(x|y|z|index|array_row|array_col|.*_centroid|.*_id)$/i;
function wizContinuousPretick(intro) {
  const out = { ticked: [], excluded: [] };
  const nCells = intro && intro.n_cells;
  for (const o of (intro && intro.obs) || []) {
    if (!o.is_numeric) continue;
    const p = o.preview && o.preview.kind === "values" ? o.preview : null;
    const integral = !!(p && p.looks_integral);
    // Structural reasons first: "only 8 whole-number values" says more about
    // cluster_id than "its name ends in _id" does.
    let reason = "";
    if (integral && o.cardinality <= 20) reason = "few";
    else if (integral && nCells && o.cardinality >= nCells) reason = "id";
    else if ((o.missing_pct || 0) > 50) reason = "missing";
    else if (WIZ_CONT_EXCLUDE_NAME_RULE.test(o.name)) reason = "name";
    if (reason) out.excluded.push({ name: o.name, reason, cardinality: o.cardinality });
    else out.ticked.push(o.name);
  }
  return out;
}

// ---- Coordinate system: shared classification + validity, used by both the
// actual wiring below (which control values end up in buildSchema()) AND the
// field details' explanations/candidates (wizardFieldRegistry.js) — never
// two independently-invented copies of either. The three functions below
// draw on two DIFFERENT sources of truth, kept deliberately distinct:
//   - wizClassifyObsmForCoordinates()/wizRecommendedInterpretationFor() reuse
//     backend/introspect.py's EXISTING candidate classification verbatim
//     (spatial_candidates/embedding_candidates — the name+column-count rule
//     already applied server-side); nothing here re-derives that rule from
//     the raw obsm shape/name.
//   - wizInterpretationValidity() is a FRONTEND compatibility layer with no
//     backend equivalent: it decides which Interpretations are structurally
//     SELECTABLE at all (an exact column-count match), independent of and
//     stricter than what introspect.py classifies or what convert.py would
//     technically tolerate — see its own comment below for why.

// "spatial" | "embedding" | "ambiguous" (genuinely could be either — the
// matrix's name matched neither the spatial-name nor the embedding-name
// pattern, so introspect.py listed it in BOTH candidate lists) | "unsupported"
// (e.g. a >3-column matrix such as a 20-component PCA — introspect.py never
// lists this in either list at all).
function wizClassifyObsmForCoordinates(desc, intro) {
  if (!desc) return "unsupported";
  const isSpatial = (intro.spatial_candidates || []).some(c => c.obsm_key === desc.name);
  const isEmbed = (intro.embedding_candidates || []).some(c => c.obsm_key === desc.name);
  if (isSpatial && isEmbed) return "ambiguous";
  if (isSpatial) return "spatial";
  if (isEmbed) return "embedding";
  return "unsupported";
}

// The single Interpretation this matrix would be recommended for — `null`
// when there is no confident recommendation (ambiguous or unsupported), so
// callers show real uncertainty rather than inventing a pick.
function wizRecommendedInterpretationFor(desc, intro) {
  if (!desc) return null;
  const cls = wizClassifyObsmForCoordinates(desc, intro);
  if (cls === "spatial") return desc.shape[1] >= 3 ? "3d" : "2d";
  if (cls === "embedding") return "none";
  return null;
}

// Which Interpretations are even STRUCTURALLY possible for this matrix —
// independent of whether they are RECOMMENDED (an embedding can still be
// manually forced into 2D/3D; that is a bad idea the "Avoid:" guidance and
// per-candidate warnings call out, not something disabled outright). This is
// a FRONTEND compatibility layer, not a restatement of introspect.py's own
// classification: it requires an EXACT column-count match — 2D only for
// exactly 2 columns, 3D only for exactly 3 — deliberately stricter than what
// backend/convert.py itself would tolerate (it only checks `>= 2`/`>= 3` and
// would silently slice off any extra column, e.g. treating a 3-column
// spatial matrix as 2D by discarding Z). The Wizard must never offer that
// lossy, ambiguous choice, so a 3-column matrix simply never enables 2D
// here (and vice versa) — never a silent, misleading success for a
// combination nothing here actually intends to support. A >3-column matrix
// (e.g. a 20-column PCA) fails both checks outright. Non-spatial has no
// dependency on this matrix at all (see wizRecommendedInterpretationFor's
// caller-side note on the real converter behavior) and is therefore always
// structurally available.
//
// `desc` missing (no real matrix resolved for the current Coordinates
// selection at all — e.g. a genuinely obsm-less file, or called before
// fillMapUI() has populated the control yet) is NOT the same claim as "this
// matrix's shape disqualifies 2D/3D" — there is nothing concrete to
// disqualify against, so nothing is reported invalid in that case; only a
// REAL, resolved descriptor's own column count ever disables an
// Interpretation. This safe-initialization default can never itself reach
// buildSchema() as a serialized combination, since it only applies before
// any real matrix is selected at all.
function wizInterpretationValidity(desc) {
  if (!desc) return { "2d": true, "3d": true, "none": true };
  const k = desc.shape[1];
  return {
    "2d": k === 2,
    "3d": k === 3,
    "none": true,
  };
}

// Step 1's look (wizardStep1.js), absent in the tests that load this file alone.
const stepTray = () => (typeof BENCH_TRAY !== "undefined" ? BENCH_TRAY : null);

// The computer's own file dialog, shown by the server (backend/filedialog.py). A
// browser gives a page a chosen file's contents but never where it is on disk, and
// the import reads files where they are: the dialog answers with absolute paths,
// which then go the way typed paths go. Nothing is copied, whatever the size.
const FILE_DIALOG = {
  _avail: null,        // the promise of GET /api/file_dialog: {available, reason}
  _id: null,           // the dialog open now, else null

  availability() {
    if (!this._avail) {
      this._avail = apiGET("/api/file_dialog")
        .catch(() => ({ available: false, reason: "The server did not answer." }));
    }
    return this._avail;
  },

  get open() { return this._id !== null; },

  // Resolves with the chosen paths, [] when the dialog was cancelled.
  async choose(kind, multiple) {
    const { id } = await apiJSON("/api/file_dialog", { kind, multiple: !!multiple });
    this._id = id;
    try {
      for (;;) {
        // The server answers as soon as the dialog closes, or after 20 s with "open".
        const r = await apiGET(`/api/file_dialog/result?id=${id}&wait=20`);
        if (r.state === "open") continue;
        if (r.state === "done") return r.paths || [];
        if (r.state === "failed") throw new Error(`The file dialog could not open: ${r.error}`);
        return [];
      }
    } finally {
      if (this._id === id) this._id = null;
    }
  },

  cancel() {
    if (this._id === null) return;
    apiJSON("/api/file_dialog/cancel", { id: this._id }).catch(() => {});
  },
};

const WIZARD = {
  upload: null,        // { filename, path }  — first section
  store: null,         // a SpatialData store's summary (backend/spatialstore.py), or null
  introspection: null, // introspect() of first section
  // Multi-section state:
  sections: [],        // [{ path, filename, section_id, tissue_code, intro? }]
  groups: {},          // tissue_code -> [section indices]
  transcripts: null,   // { path, info: /api/introspect_table reply }
  txPending: null,     // status text of the Inspect in flight, else null
  // Remembers the last real (detected or manually entered) spatial unit
  // while Mode is Non-spatial, so returning to 2D/3D restores it instead of
  // leaving the dash behind — see syncSpatialUnitsAvailability().
  _lastSpatialUnits: null,
  // "PointillViz interpretation" (wizardOverview.js): the assignments as
  // proposed by the wizard's own defaulting (fillMapUI) for this file, to tell
  // "Auto" from "Manually" later.
  _overviewBase: null,

  reset() {
    this.upload = null;
    this.store = null;
    renderStoreBar();
    this.introspection = null;
    this._overviewBase = null;
    if (typeof WIZ_ADATA_PREVIEW !== "undefined") WIZ_ADATA_PREVIEW.reset();
    this.updateOverview();
    if (typeof WIZ_FIELD_DETAILS !== "undefined") WIZ_FIELD_DETAILS.onMapFilled();
    this.sections = [];
    this.groups = {};
    if ($("#tx-mapping")) clearTranscripts();
    if (typeof WIZ_FILES !== "undefined") WIZ_FILES.reset();
    const modFs = $("#modalities-fieldset");
    if (modFs) { modFs.hidden = true; $("#modalities-list").innerHTML = ""; }
    $("#convert-log").textContent = "";
    $("#convert-open").style.display = "none";
    if (typeof WIZ_STEP3 !== "undefined") WIZ_STEP3.reset();
    $("#upload-status").textContent = "";
    $("#upload-status").className = "status";
    $("#multi-section-block").style.display = "none";
    setWizardStep("upload");
    stepTray()?.onReset();
  },

  // One file after a multi-file load replaces it: runConvert must not see the old list.
  _dropSections() {
    this.sections = [];
    this.groups = {};
    $("#multi-section-block").style.display = "none";
  },

  // Step 1's Choose files (kind "h5ad", one or more files) and Choose a .zarr store
  // (kind "store", one folder): the computer's own dialog, then the chosen paths go
  // the way typed paths go, shown on the tray's first way.
  async chooseFiles(kind = "h5ad") {
    if (FILE_DIALOG.open) return;
    const status = $("#upload-status");
    let paths;
    stepTray()?.dialog(true, kind);
    try {
      paths = await FILE_DIALOG.choose(kind, kind === "h5ad");
    } catch (e) {
      status.className = "status err";
      status.textContent = "Error: " + e.message;
      return;
    } finally {
      stepTray()?.dialog(false);
    }
    if (paths.length === 1) await this.useServerPath(paths[0], null, { way: "upload" });
    else if (paths.length > 1) await this.useMultiServerPaths(paths, { way: "upload" });
  },

  // `choice` is a store's table and coordinate system, when the wizard picks them.
  // `opts.way` is the tray's way in that shows the reading (default: Path).
  async useServerPath(path, choice, opts) {
    const status = $("#upload-status");
    status.className = "status"; status.textContent = "Introspecting…";
    this._dropSections();
    stepTray()?.reading(path.replace(/\/+$/, "").split("/").pop() || path, { way: opts?.way || "path", path });
    showProgress(20, "Introspecting…");
    try {
      const clean = path.replace(/\/+$/, "") || path;
      const intro = await apiJSON("/api/introspect", { h5ad_path: clean, ...(choice || {}) });
      const hadStore = !!this.store;
      // A store's table is read through the .h5ad the server made of it, so every
      // step after this one reads a plain .h5ad.
      const sd = intro.spatialdata || null;
      this.upload = { filename: clean.split("/").pop(), path: sd ? sd.h5ad_path : clean, size: 0 };
      this.store = sd;
      this.introspection = intro;
      showProgress(100, "Done");
      status.className = "status ok";
      status.textContent = `Loaded ${this.upload.filename} — ${fmtNum(intro.n_cells)} cells × ${fmtNum(intro.n_genes)} genes.`;
      hideProgress();
      if (hadStore) clearTranscripts();
      this.fillMapUI();
      await stepTray()?.arrive();
      setWizardStep("map");
      if (sd && sd.points.length) {
        const pts = sd.points[0];
        inspectTranscripts({ path: pts.path, store: true }, `points/${pts.name}`, beginTxRequest(`Inspecting points/${pts.name}…`));
      }
    } catch (e) {
      status.className = "status err";
      status.textContent = "Error: " + e.message;
      hideProgress();
    }
  },

  // ---- MULTI-SECTION INGEST -------------------------------------------------
  // N server paths, typed or chosen. Introspects them in one batch, shows a
  // grouping table, then on user confirm fills the map step using the first
  // section as the schema template.

  async useMultiServerPaths(paths, opts) {
    const status = $("#upload-status");
    status.className = "status";
    this.store = null;
    this.sections = paths.map(p => ({
      path: p, filename: p.split("/").pop(),
      section_id: p.split("/").pop().replace(/\.h5ad$/i, ""),
      tissue_code: this._guessTissue(p.split("/").pop()),
    }));
    stepTray()?.reading(`${paths.length} files`, { k: paths.length, way: opts?.way || "path" });
    await this._introspectAll(status);
  },

  _guessTissue(filename) {
    // Strip extension, then strip trailing _<digits>... or _rep\d
    const stem = filename.replace(/\.h5ad$/i, "");
    const m = stem.match(/^([A-Za-z][A-Za-z_-]*?)(?:[_\-]?(?:\d|rep))/);
    return (m ? m[1] : stem).replace(/[_-]+$/, "");
  },

  async _introspectAll(status) {
    showProgress(50, "Introspecting…");
    const paths = this.sections.map(s => s.path);
    try {
      const r = await apiJSON("/api/introspect_batch", { paths });
      // A file the server could not read answers with an error, in a 200 reply. Without
      // this it would become a broken row, or a TypeError from fillMapUI.
      const bad = r.results.filter(x => x.error);
      if (bad.length) throw new Error(bad.map(x => `${x.path}: ${x.error}`).join("\n"));
      r.results.forEach((res, i) => { this.sections[i].intro = res; });
      // Use the first section's intro as the schema template
      this.introspection = r.results[0];
      this.upload = this.sections[0];
      showProgress(100, "Done"); hideProgress();
      status.className = "status ok";
      // The import keeps the UNION of the sections' genes (convert.py); a gene
      // a section did not measure reads "Not measured" there. Both counts are
      // reported, and each section's own panel is in the table's Genes column.
      const nUnion = r.union_vars_count ?? r.common_vars_count;
      status.textContent = `${this.sections.length} sections loaded · ${nUnion.toLocaleString()} genes`
        + (nUnion !== r.common_vars_count
          ? ` (${r.common_vars_count.toLocaleString()} measured in every section)` : "");
      stepTray()?.setGenes(nUnion, r.common_vars_count);
      this._renderGroupingTable();
      this.fillMapUI();
    } catch (e) {
      status.className = "status err"; status.textContent = "Error: " + e.message; hideProgress();
    }
  },

  _renderGroupingTable() {
    if (this.sections.length <= 1) {
      $("#multi-section-block").style.display = "none"; return;
    }
    $("#multi-section-block").style.display = "";
    const table = $("#multi-section-table");
    // One tile per dataset, one card per section (wizardStep1.js). Each card holds a
    // .ms-sid and a .ms-tissue; their edits are wired here.
    stepTray()?.renderSections(table, this.sections);
    // Wire edits
    table.querySelectorAll(".ms-sid").forEach(inp => inp.addEventListener("input", e => {
      this.sections[+e.target.dataset.i].section_id = e.target.value.trim();
    }));
    table.querySelectorAll(".ms-tissue").forEach(inp => inp.addEventListener("input", e => {
      this.sections[+e.target.dataset.i].tissue_code = e.target.value.trim();
    }));
  },

  // A field with nothing to choose from is not shown: the optional .uns
  // sources (images, boundaries, polygons) only appear when the file has
  // some. A field the user took out of the workspace (wizardFieldMenu.js)
  // stays out until the next file.
  _hideEmptySourceFields(i) {
    const has = (list) => (i && i[list] || []).length > 0;
    const removed = (id) => typeof WIZ_FIELD_MENU !== "undefined" && WIZ_FIELD_MENU.isRemoved(id);
    for (const [id, list] of [["images-list", "images_candidates"], ["boundaries-list", "boundaries_candidates"],
                              ["polygons-list", "polygon_candidates"]]) {
      const fs = document.querySelector(`[data-wiz-field="${id}"]`);
      if (fs) fs.hidden = !has(list) || removed(id);
    }
    this.syncBands();
  },

  // A container band of the Your file drawer is shown while it has something to
  // show: a visible field on the bench, or an entry of the file (the band of the
  // containers PointillViz does not read has only the latter).
  syncBands() {
    document.querySelectorAll("#wiz-main .wiz-band").forEach(band => {
      const field = document.querySelector(`#wiz-main [data-tile][data-wiz-band="${band.dataset.wizBand}"] [data-wiz-field]:not([hidden])`);
      const entry = band.querySelector("[data-ov-band] tr[data-ov-path]");
      band.hidden = !field && !entry;
    });
  },

  fillMapUI() {
    const i = this.introspection;
    if (typeof WIZ_FIELD_MENU !== "undefined") WIZ_FIELD_MENU.reset();
    this._hideEmptySourceFields(i);

    // Internal dataset name (hidden, schema.name) and the visible Title both
    // start from the filename without its extension; the server adds a
    // suffix if the name is already taken, the Title is never touched.
    const baseName = (this.upload.filename || "dataset").replace(/\.(h5ad|zarr)$/i, "");
    renderStoreBar();
    $("#map-name").value = sanitizeName(baseName);
    $("#map-title").value = baseName;

    // Spatial mode default — follows introspect()'s own recommendation
    // exactly ("2d" | "3d" | "none"), all three real <option> values on this
    // <select>. A non-spatial file lands on "Non-spatial" by default,
    // matching what the wizard field details' own "How was this detected?"
    // explanation for this field claims.
    const spatial = $("#map-spatial-mode");
    spatial.value = i.spatial_mode;

    // obsm key options — Coordinates and Interpretation together make up
    // the single "Coordinate system" field; see syncCoordinateInterpretation()
    // below for how the two stay mutually consistent.
    fillSelect($("#map-spatial-key"), i.obsm.map(m => ({ value: m.name, label: `${m.name}  [${m.shape.join("×")}]` })));
    // Default to first candidate matching the mode
    const cands = i.spatial_candidates;
    if (cands.length) $("#map-spatial-key").value = cands[0].obsm_key;
    // The two server-computed defaults above are USUALLY already mutually
    // consistent, but spatial_mode is computed from ALL spatial_candidates
    // while the key defaults to only the FIRST one in the file's own .obsm
    // order — genuinely different entries when a 2-column candidate happens
    // to appear before a 3-column one. Reconcile once, the same way any
    // later manual Coordinates change does, rather than trusting they agree.
    if (!$("#map-spatial-key").dataset.coordSyncWired) {
      $("#map-spatial-key").dataset.coordSyncWired = "1";
      $("#map-spatial-key").addEventListener("change", () => this.syncCoordinateInterpretation());
    }
    // Defense in depth: a real user can never select a disabled <option>
    // through the native control, but anything that sets Interpretation's
    // value programmatically without going through the Coordinates change
    // above (bypassing that protection) must still never leave an invalid
    // combination standing — re-validate Interpretation against whatever
    // Coordinates already is, the exact same rule, whichever control fired.
    if (!spatial.dataset.coordSyncWired) {
      spatial.dataset.coordSyncWired = "1";
      spatial.addEventListener("change", () => this.syncCoordinateInterpretation());
    }
    this.syncCoordinateInterpretation();

    // Units guess. A new file starts with Units enabled: the previous file
    // may have left it disabled (Non-spatial), and the sync below would then
    // read "disabled" as "returning from Non-spatial" and replace this file's
    // detected unit with the generic default.
    const u = i.uns_scalars || {};
    $("#map-spatial-units").disabled = false;
    $("#map-spatial-units").value = u.spatial_units || "µm";
    const pxEl = $("#map-pixel-size");
    if (pxEl) { pxEl.value = ""; validatePixelSize(true); }
    // A fresh upload has nothing yet to restore; syncSpatialUnitsAvailability()
    // immediately below both disables/dashes it (if the file's own default
    // mode is already Non-spatial) and remembers the value just set above.
    this._lastSpatialUnits = null;
    this.syncSpatialUnitsAvailability();
    if (!spatial.dataset.unitsWired) {
      spatial.dataset.unitsWired = "1";
      spatial.addEventListener("change", () => this.syncSpatialUnitsAvailability());
      if (pxEl) pxEl.addEventListener("input", () => { this.syncSpatialUnitsAvailability(); validatePixelSize(true); });
    }

    // Categorical obs for celltype, section, extras
    const cats = i.obs.filter(o => o.is_categorical_like);
    const conts = i.obs.filter(o => o.is_numeric);
    fillSelect($("#map-celltype"), [{value:"", label:"— none —"}, ...cats.map(c => ({ value: c.name, label: `${c.name}  (${c.cardinality})` }))]);
    fillSelect($("#map-section"), [{value:"", label:"— none —"}, ...cats.map(c => ({ value: c.name, label: `${c.name}  (${c.cardinality})` }))]);

    // Columns that hold colors rather than labels (backend-detected). Used for
    // every color picker, and to keep a column like `niche_color` out of the
    // auto-ticked Niche list — it matches /niche/ by name but is not an
    // annotation.
    COLOR_COLUMNS = i.obs.filter(o => o.looks_like_colors);
    const isColorCol = new Set(COLOR_COLUMNS.map(c => c.name));

    // Niches checkbox list: auto-detect /niche|neighborhood|nbhd|hood/i and
    // pre-tick them. Cells already in cell-type / section pickers are excluded.
    const isNicheLike = (name) => WIZ_NICHE_NAME_RULE.test(name);
    const niches = cats.filter(c => isNicheLike(c.name) && !isColorCol.has(c.name));
    fillCheckboxList(
      "map-niches-list",
      niches.map(c => ({ value: c.name, label: c.name, meta: String(c.cardinality), checked: true })),
      { colorOptions: (name) => colorOptionsFor(name), onColorChange: refreshColorValidation }
    );
    // Continuous checkbox list: measurements are pre-ticked (rule above),
    // coordinates / identifiers / coded categories are listed but not.
    const contPre = new Set(wizContinuousPretick(i).ticked);
    fillCheckboxList(
      "map-cont-list",
      conts.map(c => ({
        value: c.name, label: c.name,
        meta: `${(c.min||0).toFixed(1)}–${(c.max||0).toFixed(1)}`,
        checked: contPre.has(c.name),
      }))
    );
    // Custom-categorical checkbox list (under the collapsed expander):
    // everything that's not a niche, the cell-type column, or the section column.
    const excludeFromCustom = new Set();
    niches.forEach(c => excludeFromCustom.add(c.name));
    fillCheckboxList(
      "map-extra-cat-list",
      cats.filter(c => !excludeFromCustom.has(c.name)).map(c => ({
        value: c.name, label: c.name, meta: String(c.cardinality)
      })),
      { colorOptions: (name) => colorOptionsFor(name), onColorChange: refreshColorValidation }
    );

    // Defaults: prefer 'predicted_cell_type' / 'cell_type' / 'cluster' / 'leiden'
    // A color column is never itself a cell-type candidate.
    const ctDefault = cats.find(c => !isColorCol.has(c.name) &&
      WIZ_CELLTYPE_NAME_RULE.test(c.name));
    if (ctDefault) $("#map-celltype").value = ctDefault.name;
    // Section column suggestion (rule above); "" = — none —.
    $("#map-section").value = wizSuggestSectionColumn(i, (this.sections || []).length, ctDefault ? ctDefault.name : "");

    // Cell-type color picker: rebuilt (and re-suggested) whenever the
    // cell-type column changes, so selecting `cell_type` offers
    // `cell_type_color` automatically.
    const ctColorSel = $("#map-celltype-color");
    this._syncCellTypeColorOptions();
    if (!ctColorSel.dataset.colorWired) {
      ctColorSel.dataset.colorWired = "1";
      $("#map-celltype").addEventListener("change", () => this._syncCellTypeColorOptions());
      ctColorSel.addEventListener("change", refreshColorValidation);
    }
    // A newly (un)ticked niche / custom categorical changes which pairs exist.
    for (const listId of ["map-niches-list", "map-extra-cat-list"]) {
      const host = document.getElementById(listId);
      if (host && !host.dataset.colorWired) {
        host.dataset.colorWired = "1";
        host.addEventListener("change", (e) => {
          if (e.target.type === "checkbox") refreshColorValidation();
        });
      }
    }
    // Optional cell-type / niche hierarchies (checked by the server, below).
    fillHierarchyLists(cats);
    refreshColorValidation();

    // Genes — every expression matrix in the file is offered: .X, .raw.X
    // (when the file has one; backend/convert.py reads it as source "raw")
    // and every layer. .X is the default.
    const looksCounts = i.X.looks_like_counts;
    $("#map-genes-source").value = "X";
    $("#map-genes-dtype").value = "";
    delete $("#map-genes-dtype").dataset.before;
    for (const id of ["map-genes-cp10k", "map-genes-log1p"]) { const b = $(`#${id}`); if (b) b.checked = false; }
    const layerOpts = i.layers.map(l => ({ value: `layers/${l.name}`, label: `layers/${l.name}  [${l.dtype}]` }));
    const rawOpts = (i.raw && i.raw.present)
      ? [{ value: "raw", label: `.raw.X  [${i.raw.dtype || "matrix"}${i.raw.n_vars ? `, ${i.raw.n_vars} genes` : ""}]` }] : [];
    const opts = [
      { value: "", label: "— none —" },           // import no expression matrix
      { value: "X", label: ".X  [" + i.X.dtype + (looksCounts ? " ✓ counts" : "") + "]" },
      ...rawOpts,
      ...layerOpts,
    ];
    fillSelect($("#map-genes-source"), opts);
    $("#map-genes-source").value = "X";           // never start on "— none —"
    // What the chosen matrix holds: filled for it by updateGeneBudget, from the
    // detection introspect() made (value_kind).
    delete $("#map-genes-values").dataset.forSource;
    // The size line and the dtype's availability follow Source / dtype.
    for (const id of ["map-genes-source", "map-genes-values", "map-genes-dtype", "map-genes-cp10k", "map-genes-log1p"]) {
      const el = $(`#${id}`);
      if (el && !el.dataset.budgetWired) { el.dataset.budgetWired = "1"; el.addEventListener("change", updateGeneBudget); }
    }

    // Auto-prefer a layer named 'raw_counts' / 'counts' if X is normalized
    if (!looksCounts) {
      const r = i.layers.find(l => WIZ_COUNTS_LAYER_NAME_RULE.test(l.name));
      if (r) $("#map-genes-source").value = `layers/${r.name}`;
    }
    updateGeneBudget();

    // Multi-dimensional matrices: every numeric 2-D .obsm with 2 to 32,768 columns. The
    // server says which start ticked (`checked`), so a coordinate matrix or a huge one is
    // not imported unasked. A wide one shows what it would take on disk.
    const obsmList = $("#obsm-matrix-list");
    obsmList.innerHTML = "";
    i.dense_matrix_candidates.forEach(d => {
      const row = document.createElement("div");
      row.className = "map-grid-row";
      // Left empty, the names come from the file when it has them (a
      // <key>_stainpanel in uns, say), else ch_0, ch_1, …; the placeholder
      // says which. The label is what the viewer calls the matrix.
      const namesFrom = d.channel_names_source ? `auto, from ${d.channel_names_source}` : "auto";
      const key = escapeAttr(d.obsm_key);
      const size = d.n_channels > 2048 ? ` · ≈ ${fmtBytes(i.n_cells * d.n_channels * 4)}` : "";
      row.innerHTML = `
        <label class="bn2-tick"><input type="checkbox" data-obsm="${key}"${d.checked === false ? "" : " checked"}><span class="bn2-tick-name">${escapeHtml(d.obsm_key)}</span><span class="bn2-tick-n">${escapeHtml(fmtNum(d.n_channels || 0))} channels${escapeHtml(size)}</span></label>
        <div class="bn2-chans" data-bn2-chans="${key}"></div>
        <div class="bn2-matrix-opts">
          <label class="bn2-lab"><span>Label</span><input type="text" class="input obsm-label" data-obsm="${key}" value="${escapeAttr(d.label || "")}" placeholder="${key}"></label>
          <label class="bn2-lab bn2-lab--wide"><span>Channel names</span><input type="text" class="input obsm-channel-names" data-obsm="${key}" placeholder="${escapeAttr(namesFrom)}" spellcheck="false"></label>
          <label class="bn2-tick bn2-z"><input type="checkbox" data-zscore="${key}"><span>z-score</span></label>
        </div>
      `;
      obsmList.appendChild(row);
    });

    fillModalitiesUI(i.modality_candidates || []);

    // Embeddings (2-col obsm not used as spatial)
    const embList = $("#embedding-list");
    embList.innerHTML = "";
    i.embedding_candidates.forEach(e => {
      const row = document.createElement("div");
      row.className = "map-grid-row";
      const key = escapeAttr(e.obsm_key);
      row.innerHTML = `
        <div class="bn-pic bn2-emb-pic" data-bn2-points="${key}" aria-hidden="true"></div>
        <label class="bn2-tick"><input type="checkbox" data-emb="${key}" checked><span class="bn2-tick-name">${escapeHtml(e.obsm_key)}</span></label>
        <label class="bn2-lab"><span>Tab name</span><input type="text" class="input emb-name" data-emb="${key}" value="${escapeAttr(e.obsm_key.replace(/^X_/, "").toUpperCase())}"></label>
      `;
      embList.appendChild(row);
    });

    // Cell boundaries — informational/opt-in checkbox list.
    // Detection is auto-run server-side from the h5ad; this UI lets the user
    // see what was found and toggle individual sources off (the wizard
    // schema's `boundaries` array carries the final selection).
    const bndList = $("#boundaries-list");
    if (bndList) {
      bndList.innerHTML = "";
      const cands = i.boundaries_candidates || [];
      if (cands.length === 0) {
        bndList.innerHTML = `<p class="muted" style="margin:6px 0">No supported cell polygons were found inside this .h5ad. Boundaries stored in separate vendor files are not detected here.</p>`;
      } else {
        cands.forEach(b => {
          const src = b.source || b.obsm_key || "boundaries";
          const row = document.createElement("label");
          row.className = "map-grid-row";
          row.style.display = "flex";
          row.style.gap = "8px";
          row.style.alignItems = "center";
          if (b.todo) {
            // Detected, but the converter cannot read this layout: no checkbox.
            row.innerHTML = `
              <span class="cb-name">obsm/boundaries</span>
              <span class="cb-meta">detected, but this format is not yet supported</span>
            `;
            bndList.appendChild(row);
            return;
          }
          // Real count: the detector reports n_polys_total, not n_polys.
          const parts = [];
          if (b.n_polys_total != null) parts.push(`${fmtNum(b.n_polys_total)} valid polygons`);
          if (b.vertices_per_poly_p50) parts.push(`median ${fmtNum(b.vertices_per_poly_p50)} vertices`);
          row.innerHTML = `
            <input type="checkbox" data-boundary="${escapeAttr(src)}" checked>
            <span class="cb-name">${escapeHtml(src.replace("<section_id>", "<section>"))}</span>
            <span class="cb-meta">${escapeHtml(parts.join(" · "))}</span>
          `;
          // Stash the full descriptor so buildSchema can echo it back.
          row.dataset.descriptor = JSON.stringify(b);
          bndList.appendChild(row);
        });
      }
      syncBoundariesUI();
    }

    // Image pyramid candidates — full-res images found under
    // uns['spatial'][s]['images'] (lowres thumbnails excluded server-side).
    // Same idiom as the boundaries block above, one difference: rows default to
    // CHECKED because the tiled image is the flagship 2D product, and the
    // backend reads schema.images explicitly (an unchecked row really is not
    // built). The host div and the introspect key are both optional — an older
    // backend or a not-yet-updated page must degrade, never throw.
    const imgList = $("#images-list");
    if (imgList) {
      imgList.innerHTML = "";
      const cands = i.images_candidates;
      if (!cands) {
        imgList.innerHTML = `<p class="muted" style="margin:6px 0">Tissue-image detection is not available in this server build.</p>`;
      } else if (cands.length === 0) {
        imgList.innerHTML = `<p class="muted" style="margin:6px 0">No tileable tissue images were found under <code>.uns["spatial"][…]["images"]</code>. The lowres preview is excluded because it normally duplicates a higher-resolution image.</p>`;
      } else {
        cands.forEach(c => {
          const src = c.source || [c.section_id, c.key].filter(Boolean).join(".") || "image";
          const row = document.createElement("label");
          row.className = "map-grid-row";
          row.style.display = "flex";
          row.style.gap = "8px";
          row.style.alignItems = "center";
          row.title = src;
          row.innerHTML = `
            <input type="checkbox" data-image="${escapeAttr(src)}" checked>
            <span class="cb-name">${escapeHtml(c.key || src)}</span>
            <span class="cb-meta">${escapeHtml(imageCandidateMeta(c))}</span>
          `;
          // Stash the full descriptor so buildSchema can echo it back.
          row.dataset.descriptor = JSON.stringify(c);
          imgList.appendChild(row);
        });
      }
      syncImagesUI();
    }

    // Segmentation-polygon candidates — uns['polygons'][kind], the source of
    // the tiled PGB1 boundaries (independent of the `boundaries` list
    // above, which reads uns['spatial'][s]['boundaries']). Also checked by
    // default.
    const polyList = $("#polygons-list");
    if (polyList) {
      polyList.innerHTML = "";
      const cands = i.polygon_candidates;
      if (!cands) {
        polyList.innerHTML = `<p class="muted" style="margin:6px 0">This server build does not report polygon candidates.</p>`;
      } else if (cands.length === 0) {
        polyList.innerHTML = `<p class="muted" style="margin:6px 0">No segmentation polygons detected in <code>adata.uns['polygons']</code>.</p>`;
      } else {
        cands.forEach(c => {
          const src = c.source || (c.kind ? `uns.polygons.${c.kind}` : "polygons");
          const row = document.createElement("label");
          row.className = "map-grid-row";
          row.style.display = "flex";
          row.style.gap = "8px";
          row.style.alignItems = "center";
          row.title = src;
          row.innerHTML = `
            <input type="checkbox" data-polygon="${escapeAttr(src)}"${c.checked === false ? "" : " checked"}>
            <span class="cb-name">${escapeHtml(c.label || c.kind || src)}</span>
            <span class="cb-meta">${escapeHtml(polygonCandidateMeta(c))}</span>
          `;
          // Stash the full descriptor so buildSchema can echo it back.
          row.dataset.descriptor = JSON.stringify(c);
          polyList.appendChild(row);
        });
      }
      // Collapsed line names the kinds found (cell and nucleus, usually).
      const psum = $("#polygons-summary");
      if (psum) {
        const kinds = (i.polygon_candidates || []).map(c => c.kind).filter(Boolean);
        psum.textContent = kinds.length ? [...new Set(kinds)].join(" · ") : "";
      }
      syncBoundariesUI();
    }

    // A table inspected before Back → another .h5ad is kept; only the
    // "will be skipped" notice depends on the new file.
    renderTranscriptsUI();
    // Attached image files and label masks are kept too; a mask is judged again
    // against this file's cells.
    if (typeof WIZ_FILES !== "undefined") { WIZ_FILES.render(); WIZ_FILES.onCellsChanged(); }

    // Organism, tissue and modality start empty on every file: they are the person's
    // to write, whatever the file's .uns says.
    for (const id of ["map-organism", "map-tissue", "map-modality"]) $(`#${id}`).value = "";

    // PointillViz interpretation: what was just proposed is the "Auto"
    // reference for this file.
    this._wireOverview();
    this._overviewBase = this._readOverviewState();
    // Optional fields PointillViz could not fill start outside the workspace,
    // in "PointillViz fields" (right), ready to be added.
    if (typeof WIZ_FIELD_MENU !== "undefined" && WIZ_FIELD_MENU.autoOffOnLoad) WIZ_FIELD_MENU.autoOff();
    this.updateOverview();
    // A newly loaded file starts with no field expanded (wizardFieldDetails.js).
    if (typeof WIZ_FIELD_DETAILS !== "undefined") WIZ_FIELD_DETAILS.onMapFilled();
    // …and with no AnnData preview of the previous file left open.
    if (typeof WIZ_ADATA_PREVIEW !== "undefined") WIZ_ADATA_PREVIEW.reset();
  },

  // ---- PointillViz interpretation (read-only overview) --------------------
  // The live state of the existing mapping controls, in the shape
  // WIZ_OVERVIEW.assignments() expects. Nothing here writes to a control.
  _readOverviewState() {
    const val = (id) => { const el = document.getElementById(id); return el ? el.value : ""; };
    const checkedAttr = (host, attr) => Array.from(document.querySelectorAll(`#${host} input[type=checkbox][data-${attr}]`))
      .filter(cb => cb.checked).map(cb => cb.dataset[attr]);
    const mode = val("map-spatial-mode");
    return {
      mode, spatialKey: val("map-spatial-key"),
      units: mode === "none" ? "" : val("map-spatial-units"),
      celltype: val("map-celltype"), section: val("map-section"),
      colorPairs: selectedColorPairs(),
      niches: checkboxValues("map-niches-list"), extraCats: checkboxValues("map-extra-cat-list"),
      conts: checkboxValues("map-cont-list"),
      genesEnabled: !!val("map-genes-source"), genesSource: val("map-genes-source"),
      embeddings: checkedAttr("embedding-list", "emb"), matrices: checkedAttr("obsm-matrix-list", "obsm"),
      boundaries: mode === "2d" ? checkedAttr("boundaries-list", "boundary") : [], images: mode === "2d" ? checkedAttr("images-list", "image") : [],
      polygons: mode === "2d" ? checkedAttr("polygons-list", "polygon") : [],
      pixelSize: pixelSizeUm(),
      // Exactly what buildSchema() would send for the optional hierarchies
      // and modalities (hierarchySchema / the modalities >= 2 rule).
      ctHier: hierarchySchema().celltype_hierarchy_obs || [],
      nicheHier: hierarchySchema().niche_hierarchy_obs || [],
      modalities: (() => { const m = checkedModalities(); return m.length >= 2 ? m.map(x => ({ source: x.source, name: x.name })) : []; })(),
    };
  },

  updateOverview() {
    const host = document.getElementById("wiz-main");
    if (!host || typeof WIZ_OVERVIEW === "undefined") return;
    const model = this.introspection
      ? WIZ_OVERVIEW.buildModel(this.introspection, this._readOverviewState(), this._overviewBase)
      : { groups: [], counts: { ready: 0, review: 0, required: 0 } };
    // Two separate actions per row: the AnnData path opens the data preview
    // in that band; the Assigned badge jumps to the mapping field (the
    // nth one, for an entry several fields use).
    const preview = typeof WIZ_ADATA_PREVIEW !== "undefined" ? WIZ_ADATA_PREVIEW : null;
    WIZ_OVERVIEW.render(host, model, {
      onJump: (row, nth) => this._focusMappingTarget(row, nth),
      onPreview: (row) => preview && preview.open(row.path, row.preview),
      selectedPath: preview ? preview.selectedPath() : null,
    });
    this._ovModel = model;
    // The right-hand cells ("PointillViz fields") read the same model.
    if (typeof WIZ_FIELD_MENU !== "undefined") WIZ_FIELD_MENU.render(model);
    // The Home card shows the same values.
    if (typeof WIZ_SPECIMEN !== "undefined") WIZ_SPECIMEN.render();
    this.syncBands();
    // The bench is a picture of the controls: it is redrawn from them.
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.render();
    // So are the wires, while they show.
    if (typeof WIZ_MAP_WIRES !== "undefined") WIZ_MAP_WIRES.onModel(model);
  },

  // The overview refreshes on every edit made in the mapping columns — one
  // delegated listener (change for selects/checkboxes, input for text).
  _wireOverview() {
    const main = document.getElementById("wiz-main");
    if (!main || main.dataset.overviewWired) return;
    main.dataset.overviewWired = "1";
    const refresh = () => this.updateOverview();
    main.addEventListener("change", refresh);
    main.addEventListener("input", refresh);
  },

  // Row click (Review / Required only): take the user to the control that
  // would resolve it. Never changes anything itself.
  _focusMappingTarget(row, nth = 0) {
    const list = row && row.targets && row.targets.length ? row.targets : (row && row.target ? [row.target] : []);
    const t = list.length ? list[((nth % list.length) + list.length) % list.length] : null;
    let el = null;
    try { el = t && document.querySelector(t.sel); } catch { el = null; }
    if (!el) return;
    // The field is not in the workspace yet (wizardFieldMenu.js): add it first.
    for (let owner = el.closest("[data-wiz-field]"); owner; owner = owner.parentElement && owner.parentElement.closest("[data-wiz-field]")) {
      if (owner.hidden && typeof WIZ_FIELD_MENU !== "undefined" && WIZ_FIELD_MENU.isRemoved(owner.dataset.wizField)) {
        WIZ_FIELD_MENU.add(owner.dataset.wizField, { quiet: true });
      }
    }
    if (el.disabled) return;
    // The control may sit in a closed sheet or <details>: open it first, or
    // focus() is silently ignored.
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.reveal(el);
    for (let d = el.closest("details"); d; d = d.parentElement && d.parentElement.closest("details")) d.open = true;
    // The field's information is NOT opened: the link only brings the user to
    // the control; the (i) stays theirs to press.
    const reduce = typeof window !== "undefined" && typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", behavior: reduce ? "auto" : "smooth" });
    if (typeof el.focus === "function") el.focus({ preventScroll: true });
    const mark = el.closest(".cb-row, .wiz-field") || el;
    mark.classList.remove("wiz-ov-flash");
    void mark.offsetWidth;
    mark.classList.add("wiz-ov-flash");
    setTimeout(() => mark.classList.remove("wiz-ov-flash"), 1700);
  },

  _syncCellTypeColorOptions() {
    const ctColorSel = $("#map-celltype-color");
    const ct = $("#map-celltype").value;
    fillSelect(ctColorSel, colorOptionsFor(ct).map(o => ({ value: o.value, label: o.label })));
    ctColorSel.value = suggestColorColumn(ct) || "";
    refreshColorValidation();
  },

  // Coordinates (`#map-spatial-key`) and Interpretation (`#map-spatial-mode`)
  // together form the single "Coordinate system" field — this keeps them
  // mutually consistent whenever the SELECTED MATRIX changes, whether that
  // change came from picking a different option directly, or from applying
  // a candidate in the field details (which writes to
  // `#map-spatial-key` the same way and relies on this same listener, never
  // a second copy of this logic). Preserves the user's current Interpretation
  // whenever it is still structurally valid for the newly selected matrix;
  // only replaces it with the best real recommendation when it is not — see
  // wizInterpretationValidity()/wizRecommendedInterpretationFor() (wizard.js
  // top), the SAME classification the field details' own explanations
  // and candidate list read.
  syncCoordinateInterpretation() {
    const modeEl = $("#map-spatial-mode");
    const keyEl = $("#map-spatial-key");
    if (!modeEl || !keyEl || !this.introspection) return;
    const intro = this.introspection;
    const desc = (intro.obsm || []).find(o => o.name === keyEl.value);
    const validity = wizInterpretationValidity(desc);
    this._updateInterpretationOptions(validity);
    if (!validity[modeEl.value]) {
      const rec = wizRecommendedInterpretationFor(desc, intro);
      const next = (rec && validity[rec]) ? rec : (validity["2d"] ? "2d" : validity["3d"] ? "3d" : "none");
      if (modeEl.value !== next) {
        modeEl.value = next;
        // Real "change" so anything else watching Interpretation (Units'
        // own disable/dash logic, the field details' re-render) reacts
        // exactly as if the user had picked it directly.
        modeEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    // The Coordinates control stays visible and selectable even while
    // Interpretation is Non-spatial, but backend/convert.py's own `else:`
    // branch never reads it in that mode (it reads the Embeddings checklist
    // instead — see wizardFieldRegistry.js's usage() text for the field-details
    // side of this same fact; the (i)'s "How will this be used?" says it).
    // Images and polygons are re-checked on every call, using whatever
    // Interpretation value ends up FINAL after the correction above, never
    // the pre-correction one.
    syncImagesUI();      // tissue images follow the final Interpretation
    syncBoundariesUI();  // so do the cell polygons
  },

  // Disables the Interpretations the CURRENTLY selected matrix cannot
  // structurally support (native <option disabled>, so the browser itself
  // refuses to select them) and rewrites each option's own label to name a
  // concise reason inline — never just a hover-only tooltip, since the goal
  // is for the reason to be visible without any extra interaction. Exact
  // column-count match only (2D needs exactly 2, 3D needs exactly 3) — see
  // wizInterpretationValidity()'s own comment for why a 3-column matrix
  // must never be offered as 2D (silently discarding its third column).
  _updateInterpretationOptions(validity) {
    const modeEl = $("#map-spatial-mode");
    if (!modeEl) return;
    const LABELS = { "2d": "2D spatial", "3d": "3D spatial", "none": "Non-spatial (use embedding)" };
    const REASONS = { "2d": "requires exactly 2 columns", "3d": "requires exactly 3 columns" };
    Array.from(modeEl.options).forEach(o => {
      const ok = validity[o.value] !== false;
      o.disabled = !ok;
      o.textContent = ok ? LABELS[o.value] : `${LABELS[o.value]} — ${REASONS[o.value]}`;
      if (!ok) o.title = `Not available for the selected matrix: ${REASONS[o.value]}.`;
      else o.removeAttribute("title");
    });
  },

  // Units only mean anything for a spatial (2D/3D) coordinate matrix — a
  // Non-spatial dataset positions cells from an embedding, which has no
  // physical unit at all (see buildSchema()'s own `units: null` below).
  // While Mode is Non-spatial this disables the control and shows "—" as a
  // display-only placeholder (never a value a user could type themselves —
  // buildSchema() ignores it unconditionally); the real, previously
  // detected or manually entered unit is remembered here and restored the
  // moment Mode returns to 2D/3D, rather than left overwritten by the dash.
  //
  // A pixel size locks it the same way: the coordinates become µm, so Units says µm
  // and is sent as µm, and what it said before comes back when the pixel size goes.
  syncSpatialUnitsAvailability() {
    const unitsEl = $("#map-spatial-units");
    if (!unitsEl) return;
    const mode = $("#map-spatial-mode").value;
    const px = $("#map-pixel-size");
    if (px) px.disabled = mode === "none";
    if (mode === "none") {
      if (!unitsEl.disabled && unitsEl.value && unitsEl.value !== "—") this._lastSpatialUnits = unitsEl.value;
      unitsEl.value = "—";
      unitsEl.disabled = true;
    } else if (pixelSizeUm() != null) {
      if (!unitsEl.disabled) this._lastSpatialUnits = unitsEl.value;
      unitsEl.value = "µm";
      unitsEl.disabled = true;
    } else if (unitsEl.disabled) {
      unitsEl.value = this._lastSpatialUnits || "µm";
      unitsEl.disabled = false;
    }
  },

  buildSchema() {
    // Defense in depth, right before serialization: the live listeners on
    // #map-spatial-key/#map-spatial-mode already keep Interpretation valid
    // for whichever matrix is selected at the moment either one changes,
    // but this guarantees it once more here too — covering any state that
    // reached this point without going through those listeners at all
    // (e.g. a value restored programmatically, or from a stale snapshot).
    // A dimensionally invalid spatial combination (2D with a 3-column
    // matrix, or 3D with a 2-column one) must never be serialized, even in
    // that case.
    this.syncCoordinateInterpretation();
    const obsmMatrices = [];
    $$("input[data-obsm]", $("#obsm-matrix-list")).forEach(cb => {
      if (cb.type !== "checkbox" || !cb.checked) return;
      const key = cb.dataset.obsm;
      const names = $(`.obsm-channel-names[data-obsm="${key}"]`)?.value.trim();
      const zsc = $(`input[data-zscore="${key}"]`)?.checked;
      // Sent as typed, "" included: an emptied field means no label, and the
      // viewer then shows the key.
      const label = $(`.obsm-label[data-obsm="${key}"]`)?.value.trim();
      obsmMatrices.push({
        name: key,
        channel_names: names ? names.split(/\s*,\s*/) : null,
        z_score_per_channel: !!zsc,
        ...(label !== undefined ? { label } : {}),
      });
    });
    const embeddings = [];
    $$("input[data-emb]", $("#embedding-list")).forEach(cb => {
      if (!cb.checked) return;
      const key = cb.dataset.emb;
      const nm = $(`.emb-name[data-emb="${key}"]`)?.value.trim() || key;
      embeddings.push({ name: nm, obsm_key: key });
    });
    // Cell boundaries selection: convert.py honours it (empty = build nothing)
    // and builds polygons only for 2D spatial, so 3D / Non-spatial send none
    // (the ticks stay in the form).
    const boundaries = [];
    const bndList = $("#boundaries-list");
    if (bndList && $("#map-spatial-mode").value === "2d") {
      $$("input[data-boundary]", bndList).forEach(cb => {
        if (!cb.checked) return;
        const row = cb.closest(".map-grid-row");
        let descr = { source: cb.dataset.boundary };
        try {
          if (row && row.dataset.descriptor) {
            descr = JSON.parse(row.dataset.descriptor);
          }
        } catch {}
        boundaries.push(descr);
      });
    }
    // Image pyramid + segmentation-polygon selections. Unlike `boundaries`,
    // these two ARE read by the backend, so an empty array means "build
    // nothing" rather than "fall back to auto-detection".
    // Tissue images are displayed only with 2D spatial coordinates: for 3D and
    // Non-spatial none is sent (the ticks stay in the form for a switch back).
    const images   = $("#map-spatial-mode").value === "2d" ? checkedDescriptors("#images-list", "image") : [];
    // Tiled polygons are displayed only with 2D spatial coordinates (like images).
    const polygons = $("#map-spatial-mode").value === "2d" ? checkedDescriptors("#polygons-list", "polygon") : [];
    const niches   = checkboxValues("map-niches-list");
    const extraCat = checkboxValues("map-extra-cat-list");
    const extraCont = checkboxValues("map-cont-list");
    // One ticked modality is an ordinary import: the key only exists for two
    // or more, so a single-matrix dataset's meta.json stays unchanged.
    const modalities = checkedModalities();
    const transcripts = transcriptsSchema();

    return {
      name: sanitizeName($("#map-name").value || "dataset"),
      title: $("#map-title").value || $("#map-name").value,
      ...(this.store ? { spatialdata: { path: this.store.path, table: this.store.table,
                                        coordinate_system: this.store.coordinate_system } } : {}),
      spatial: {
        mode: $("#map-spatial-mode").value,
        obsm_key: $("#map-spatial-key").value || null,
        // Non-spatial never has a physical unit — the display-only "—"
        // placeholder (see syncSpatialUnitsAvailability()) is never sent.
        // A pixel size makes the coordinates µm (the converter multiplies the whole
        // world by it), so Units follows.
        units: $("#map-spatial-mode").value === "none" ? null
          : pixelSizeUm() != null ? "µm" : ($("#map-spatial-units").value || null),
        ...(pixelSizeUm() != null ? { pixel_size_um: pixelSizeUm() } : {}),
      },
      section_obs:   $("#map-section").value || null,
      celltype_obs:  $("#map-celltype").value || null,
      niche_obs: niches,
      // Optional hierarchies (backend/hierarchy.py). Sent as ticked; the
      // server orders them coarse -> fine, repairs a cell-type category under
      // more than one parent as chosen, and drops one that does not nest.
      ...hierarchySchema(),
      extra_categorical_obs: extraCat,
      extra_continuous_obs:  extraCont,
      // Optional predefined colors, keyed by the CATEGORY column — one block
      // covering Cell Types, Niches and custom categoricals alike.
      color_obs: buildColorObsSchema(),
      // "— none —" under Source = no expression matrix (genes.enabled false).
      genes: {
        enabled: !!$("#map-genes-source").value,
        source:  $("#map-genes-source").value || "X",
        value_dtype: $("#map-genes-dtype").value || null,
        ...(geneValues() ? { values: geneValues() } : {}),
        ...(geneTransform() ? { transform: geneTransform() } : {}),
      },
      obsm_matrices: obsmMatrices,
      embeddings,
      ...(modalities.length >= 2 ? { modalities } : {}),
      boundaries,
      images,
      polygons,
      ...(transcripts ? { transcripts } : {}),
      ...(typeof WIZ_FILES !== "undefined" ? WIZ_FILES.schema() : {}),
      provenance: {
        organism: $("#map-organism").value || null,
        tissue:   $("#map-tissue").value || null,
        modality: $("#map-modality").value || null,
      },
    };
  },

  async runConvert() {
    // Checked while the Map step is still on screen, so the message sits
    // next to the field that needs fixing instead of in the convert log.
    const bad = validateModalities() || validateTranscripts()
      || (typeof WIZ_FILES !== "undefined" ? WIZ_FILES.validate() : null)
      || validatePixelSize();
    if (bad) {
      // It may sit in a closed sheet: open that first, or focus() does nothing.
      if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.reveal(bad);
      bad.focus(); bad.scrollIntoView({ block: "center" });
      return;
    }
    setWizardStep("convert");
    // The picture of this run (wizardStep3.js). Presentation only: the log below is
    // written here alone, and nothing in there can stop what follows.
    const s3 = typeof WIZ_STEP3 !== "undefined" ? WIZ_STEP3.run() : null;
    const log = $("#convert-log");
    log.textContent = "";
    const txSkipped = this.transcripts && transcriptsBlocker();
    if (txSkipped) log.textContent += `▸ Transcripts table skipped. ${txSkipped}\n`;
    if (txSkipped) s3?.skipped("transcripts", txSkipped);
    if (typeof WIZ_FILES !== "undefined" && (WIZ_FILES.images.length || WIZ_FILES.masks.length) && WIZ_FILES.blocker()) {
      log.textContent += `▸ Image files and label masks skipped. ${WIZ_FILES.blocker()}\n`;
      s3?.skipped("files", WIZ_FILES.blocker());
    }
    // Single-section path (no multi list)
    if (!this.sections || this.sections.length <= 1) {
      const schema = this.buildSchema();
      const body = { schema, unique_name: true };
      body.h5ad_path = this.upload?.path || this.sections?.[0]?.path;
      log.textContent += `▸ ${schema.name}\n` + JSON.stringify(schema, null, 2) + "\n";
      s3?.begin(schema);
      try {
        const t0 = performance.now();
        const result = await apiJSON("/api/convert", body);
        const dt = ((performance.now() - t0) / 1000).toFixed(1);
        log.textContent += "\n" + convertReport(schema, result, dt).join("\n") + "\n" +
                           JSON.stringify(result, null, 2);
        const outName = result.result.out_dir.split("/").pop() || schema.name;
        $("#convert-open").style.display = "";
        // Set the label explicitly so a prior multi-run can't leave a stale one.
        $("#convert-open").textContent = "Choose view →";
        $("#convert-open").onclick = () => openViewChooser(outName);
        s3?.reply(schema, result, dt);
      } catch (e) {
        log.textContent += "\n[ERROR] " + e.message;
        s3?.failed(e);
      }
      return;
    }
    // Multi-section: one convert per tissue group
    const tmpl = this.buildSchema();   // schema from first section + map UI
    const groups = {};
    for (const s of this.sections) {
      const key = sanitizeName(s.tissue_code || s.section_id);
      (groups[key] = groups[key] || []).push(s);
    }
    const groupNames = Object.keys(groups);
    log.textContent += `▸ Converting ${groupNames.length} dataset(s) for ${this.sections.length} section(s):\n`;
    for (const g of groupNames) log.textContent += `  · ${g} — ${groups[g].length} section(s)\n`;
    log.textContent += "\n";
    s3?.beginGroups(tmpl, groupNames.map(g => ({ name: g, sections: groups[g] })));
    const outDirs = [];
    for (const g of groupNames) {
      const sections = groups[g];
      const body = {
        schema: { ...tmpl, name: g, title: tmpl.title && groupNames.length === 1 ? tmpl.title : g },
        unique_name: true,
        h5ad_paths: sections.map(s => ({
          path: s.path,
          section_id: s.section_id,
        })),
      };
      log.textContent += `[${g}] POST /api/convert (${sections.length} sections)…\n`;
      s3?.groupStart(g);
      try {
        const t0 = performance.now();
        const result = await apiJSON("/api/convert", body);
        const dt = ((performance.now() - t0) / 1000).toFixed(1);
        const [head, ...rest] = convertReport(body.schema, result, dt);
        log.textContent += `  ${head}  ${result.result?.out_dir || "?"}\n` +
                           rest.map(l => `  ${l}\n`).join("");
        outDirs.push(result.result?.out_dir?.split("/").pop() || g);
        s3?.groupDone(g, body.schema, result, dt, outDirs[outDirs.length - 1]);
      } catch (e) {
        log.textContent += `  [ERROR] ${e.message}\n`;
        s3?.groupFailed(g, e);
      }
    }
    if (outDirs.length) {
      $("#convert-open").style.display = "";
      // The other datasets open from their own rows.
      $("#convert-open").textContent = outDirs.length === 1 ? "Choose view →" : `Choose view · ${outDirs[0]} →`;
      $("#convert-open").onclick = () => openViewChooser(outDirs[0]);
    }
    s3?.finish();
  },
};

// ---- helpers ---------------------------------------------------------------

// Log lines for a 200 from /api/convert. A stage that fails (the transcripts
// build, a modality) only WARNs and the ingest carries on, so "OK" alone
// would hide it: the header counts the reply's WARN lines, and a requested
// table or modality missing from the result is said in plain words.
function convertReport(schema, reply, dt) {
  const res = reply?.result || {};
  const warns = Array.isArray(reply?.warnings) ? reply.warnings : [];
  const lines = [];
  if (schema.transcripts && !res.transcripts) {
    lines.push("▸ Transcripts were not built" + (warns.length ? " (see the warnings below)." : "."));
  }
  const posted = (schema.modalities || []).map(m => m.name);
  const wrote = new Set((res.modalities || []).map(m => m.name));
  const lost = posted.filter(n => !wrote.has(n));
  if (lost.length) {
    lines.push(`▸ Only ${posted.length - lost.length} of ${posted.length} modalities were written; ` +
               `missing: ${lost.join(", ")}.`);
  }
  // A hierarchy that was asked for is either reported with its chain, or
  // said to be missing (its reason is among the WARN lines).
  const info = [];
  for (const [key, kind, what] of [["celltype_hierarchy_obs", "cell_types", "Cell-type"],
                                   ["niche_hierarchy_obs", "niches", "Niche"]]) {
    if (!(schema[key] || []).length) continue;
    const h = (res.hierarchies || {})[kind];
    if (h) info.push(`▸ ${what} hierarchy: ` + h.chain.map((c, i) => `${c} (${h.n_categories[i]})`).join(" › ")
                     + (h.shared ? ` — ${hierarchySharedLogText(h.shared)}` : ""));
    else lines.push(`▸ The ${what.toLowerCase()} hierarchy was not kept` + (warns.length ? " (see the warnings below)." : "."));
  }
  // Image files and label masks: what each one became, or that it did not.
  const groups = new Set(((res.images || {}).groups || []).map(g => g.label));
  for (const f of schema.image_files || []) {
    if (groups.has(f.label)) info.push(`▸ Image ${f.label}: ${String(f.path).split("/").filter(Boolean).pop()}`);
    else lines.push(`▸ Image ${f.label} was not built` + (warns.length ? " (see the warnings below)." : "."));
  }
  const kinds = new Map(((res.polygons || {}).kinds || []).map(k => [k.name, k]));
  for (const f of schema.polygon_files || []) {
    const name = String(f.kind).toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
    const src = (kinds.get(name) || {}).source;
    if (src) {
      info.push(`▸ ${name} polygons from ${src.file}: ${fmtNum(src.n_cells_with_outline)} of ${fmtNum(kinds.get(name).n_polys)} cells have an outline; ` +
                `${fmtNum(src.n_labels_no_cell)} of ${fmtNum(src.n_labels)} labels have no cell.`);
    } else {
      lines.push(`▸ The ${name} polygons were not built` + (warns.length ? " (see the warnings below)." : "."));
    }
  }
  const n = warns.length || lines.length;
  return [n ? `[OK with ${n} warning(s) in ${dt}s]` : `[OK in ${dt}s]`, ...info, ...lines, ...warns.map(w => "  " + w)];
}

function sanitizeName(s) { return (s || "").replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "dataset"; }

function fillSelect(sel, items) {
  sel.innerHTML = "";
  items.forEach(({ value, label }) => {
    const o = document.createElement("option");
    o.value = value; o.textContent = label;
    sel.appendChild(o);
  });
}

// Checkbox-list multi-select: replaces <select multiple>. Renders each item
// as a labeled row with a checkbox, optional `meta` chip (e.g. "card=19").
// `checked: true` pre-ticks the row. The container <div> must already exist
// in the DOM and may carry a `data-empty` attribute for the empty state.
//
// The rows sit in two groups: "Selected" on top, "Available" below, both in
// the order of the items; a tick moves the row across (syncCheckboxGroups),
// and the block's head shows "2 selected · 4 more available".
function fillCheckboxList(containerId, items, opts = {}) {
  const host = document.getElementById(containerId);
  if (!host) return;
  host.innerHTML = "";
  if (items.length) {
    host.insertAdjacentHTML("beforeend",
      `<div class="cb-group cb-group--selected"><div class="cb-group-title">Selected</div><div class="cb-group-rows"></div><p class="cb-group-empty">Nothing selected</p></div>` +
      `<div class="cb-group cb-group--available"><div class="cb-group-title">Available</div><div class="cb-group-rows"></div></div>`);
  }
  if (!host.dataset.groupsWired) {
    host.dataset.groupsWired = "1";
    host.addEventListener("change", (e) => { if (e.target.type === "checkbox") syncCheckboxGroups(host); });
  }
  items.forEach((it, idx) => {
    const row = document.createElement("label");
    row.className = "cb-row" + (it.checked ? " checked" : "");
    row.dataset.value = it.value;
    row.dataset.idx = String(idx);
    // Optional per-row color-column picker (cbColorSelectHTML).
    const colorSel = opts.colorOptions ? cbColorSelectHTML(it, opts.colorOptions(it.value)) : "";
    row.innerHTML = `
      <input type="checkbox" value="${escapeAttr(it.value)}"${it.checked ? " checked" : ""}>
      <span class="cb-name">${escapeHtml(it.label)}</span>
      ${it.meta ? `<span class="cb-meta">${escapeHtml(it.meta)}</span>` : ""}
      ${colorSel}`;
    const cb = row.querySelector("input");
    cb.addEventListener("change", () => row.classList.toggle("checked", cb.checked));
    wireCbColorSelect(row, it, opts);
    host.querySelector(it.checked ? ".cb-group--selected .cb-group-rows" : ".cb-group--available .cb-group-rows").appendChild(row);
  });
  syncCheckboxGroups(host);
}

// A row's color-column picker: the colors of THIS categorical annotation, not
// a new annotation of its own (see COLOR_COLUMNS below).
function cbColorSelectHTML(it, options) {
  return `<span class="bn2-sel bn2-colorsel"><select class="input cb-color" title="Color column for ${escapeAttr(it.label)}"
                 data-color-for="${escapeAttr(it.value)}">
           ${options.map(o =>
             `<option value="${escapeAttr(o.value)}"${o.selected ? " selected" : ""}>${escapeHtml(o.label)}</option>`
           ).join("")}
         </select><span class="bn-chip" aria-hidden="true"></span></span>`;
}

// The picker is a control, not part of the row's label-activates-checkbox
// behaviour — without this, opening it would toggle the row.
function wireCbColorSelect(row, it, opts) {
  const sel = row.querySelector(".cb-color");
  if (!sel) return;
  sel.addEventListener("click", (e) => e.preventDefault());
  sel.addEventListener("change", (e) => {
    e.stopPropagation();
    if (opts.onColorChange) opts.onColorChange(it.value, sel.value);
  });
}

// Put every row of a checkbox list into the group its tick says, in item
// order; refresh the head's count and the "Nothing selected" line. Called
// after every tick (delegated change listener above) and after code ticks a
// box itself. A hierarchy's list is laid out as its chain and chips instead.
function syncCheckboxGroups(host) {
  if (!host) return;
  if (host.classList && host.classList.contains("hier-editor")) { syncHierarchyEditor(host); return; }
  const sel = host.querySelector(".cb-group--selected .cb-group-rows");
  const avail = host.querySelector(".cb-group--available .cb-group-rows");
  const rows = Array.from(host.querySelectorAll(".cb-row")).sort((a, b) => (+a.dataset.idx || 0) - (+b.dataset.idx || 0));
  let nSel = 0, nAvail = 0;
  if (sel && avail) {
    for (const row of rows) {
      const cb = row.querySelector('input[type="checkbox"]');
      const on = !!(cb && cb.checked);
      row.classList.toggle("checked", on);
      (on ? sel : avail).appendChild(row);          // appending in idx order keeps both groups sorted
      if (row.style.display === "none") continue;   // a row hidden by a hierarchy (in use elsewhere)
      if (on) nSel++; else nAvail++;
    }
    host.querySelector(".cb-group-empty").hidden = nSel > 0;
    host.querySelector(".cb-group--available").hidden = nAvail === 0;
  }
  const head = host.parentElement && host.parentElement.querySelector(":scope > .cb-block-head");
  if (head) {
    let count = head.querySelector(".cb-count");
    if (!count) { count = document.createElement("span"); count.className = "cb-count"; head.appendChild(count); }
    count.textContent = rows.length
      ? `${nSel} selected · ${nAvail} more available` : "";
    if (count.dataset) count.dataset.short = rows.length ? `${nSel}/${nSel + nAvail}` : "";   // what the eye gets
  }
}

// ---------------------------------------------------------------------------
// Predefined categorical colors (.obs color columns)
// ---------------------------------------------------------------------------
// Columns that look like they hold colors, discovered by the backend
// (`looks_like_colors`, computed from each column's DISTINCT values).
let COLOR_COLUMNS = [];

// Normalize a column name for matching: case-insensitive, and spaces/hyphens
// treated as underscores so `Cell Type` ↔ `cell-type_color` still pairs up.
function normalizeColName(s) {
  return String(s).toLowerCase().replace(/[\s-]+/g, "_").replace(/_+/g, "_");
}

// Auto-suggest the color column for a category column, in the documented
// priority order: <field>_color, then <field>_colors, then the same two after
// name normalization. Ambiguity is never resolved silently — if more than one
// column is an equally good match at the winning tier, none is suggested and
// the selector stays on "— automatic palette —" for the user to decide.
function suggestColorColumn(categoryCol) {
  if (!categoryCol) return "";
  const base = normalizeColName(categoryCol);
  const tiers = [
    (n) => n === base + "_color",
    (n) => n === base + "_colors",
    (n) => n === base + "color" || n === base + "colors",
  ];
  for (const test of tiers) {
    const hits = COLOR_COLUMNS.filter(c => test(normalizeColName(c.name)));
    if (hits.length === 1) return hits[0].name;
    if (hits.length > 1) return "";      // ambiguous — let the user choose
  }
  return "";
}

// Options for a color-column <select>, excluding the category column itself.
function colorOptionsFor(categoryCol, selectedValue) {
  const chosen = selectedValue !== undefined ? selectedValue : suggestColorColumn(categoryCol);
  return [
    { value: "", label: "— automatic palette —", selected: !chosen },
    ...COLOR_COLUMNS
      .filter(c => c.name !== categoryCol)
      .map(c => ({
        value: c.name,
        label: `colors: ${c.name}` + (c.n_distinct_colors ? `  (${c.n_distinct_colors})` : ""),
        selected: c.name === chosen,
      })),
  ];
}

// Every (category column → color column) pair currently selected anywhere in
// the wizard. One place builds this, so the schema and the validation request
// can never disagree about what was chosen.
function selectedColorPairs() {
  const pairs = [];
  const ct = $("#map-celltype").value;
  const ctColor = $("#map-celltype-color").value;
  if (ct && ctColor) pairs.push({ category: ct, color: ctColor });
  // A cell-type hierarchy level can take its colours from a column too.
  for (const listId of ["map-niches-list", "map-extra-cat-list", "map-ct-hier-list"]) {
    const host = document.getElementById(listId);
    if (!host) continue;
    host.querySelectorAll(".cb-row").forEach(row => {
      const cb = row.querySelector('input[type="checkbox"]');
      const sel = row.querySelector(".cb-color");
      if (cb && cb.checked && sel && sel.value) {
        pairs.push({ category: cb.value, color: sel.value });
      }
    });
  }
  return pairs;
}

// Per-annotation conflict policy chosen by the user in the validation summary.
// Default "fallback" = keep every unambiguous predefined color and auto-fill
// only the conflicting categories.
const COLOR_CONFLICT_POLICY = new Map();

// Build the `color_obs` schema block — one representation covering Cell Types,
// Niches and custom categoricals, keyed by the CATEGORY column name.
function buildColorObsSchema() {
  const out = {};
  for (const p of selectedColorPairs()) {
    out[p.category] = {
      column: p.color,
      on_conflict: COLOR_CONFLICT_POLICY.get(p.category) || "fallback",
    };
  }
  return out;
}

// A column currently supplying COLORS to some annotation is not itself an
// annotation: as a categorical field it would render a legend of hex strings.
// Its rows are therefore hidden (and unticked) from the Niche / custom lists
// for as long as it is in use — and reappear the moment the user switches that
// picker back to the automatic palette, so no column is ever unreachable.
function syncColorSourceRows() {
  const inUse = new Set(selectedColorPairs().map(p => p.color));
  for (const listId of ["map-niches-list", "map-extra-cat-list", "map-ct-hier-list", "map-niche-hier-list"]) {
    const host = document.getElementById(listId);
    if (!host) continue;
    let unticked = false;
    host.querySelectorAll(".cb-row").forEach(row => {
      const used = inUse.has(row.dataset.value);
      row.style.display = used ? "none" : "";
      if (used) {
        const cb = row.querySelector('input[type="checkbox"]');
        if (cb && cb.checked) { cb.checked = false; row.classList.remove("checked"); unticked = true; }
      }
    });
    syncCheckboxGroups(host);
    // A hierarchy that just lost a level needs a fresh verdict.
    const kind = Object.keys(HIER_KINDS).find(k => HIER_KINDS[k].list === listId);
    if (unticked && kind) onHierarchyChange(kind);
  }
}

// Ask the backend to validate the chosen pairings against the real .obs
// columns and render the summary. Reads obs only — no expression matrix — so
// it is safe to run before an expensive conversion.
let _colorValidateToken = 0;
async function refreshColorValidation() {
  const host = document.getElementById("map-color-report");
  if (!host) return;
  syncColorSourceRows();
  const pairs = selectedColorPairs();
  if (!pairs.length) { host.hidden = true; host.innerHTML = ""; return; }
  // Same source resolution the convert call uses (see WIZARD.convert), so the
  // validation always reads the very file that is about to be converted.
  const src = { h5ad_path: WIZARD.upload?.path || WIZARD.sections?.[0]?.path };
  if (!src.h5ad_path) { host.hidden = true; return; }
  // The report speaks only when something is wrong: no "checking…" line, no
  // row for a column that validates cleanly — only errors, conflicts and
  // invalid color values.
  const token = ++_colorValidateToken;
  let res;
  try {
    res = await apiJSON("/api/validate_colors", { ...src, pairs });
  } catch (e) {
    if (token !== _colorValidateToken) return;
    host.hidden = false;
    host.innerHTML = `<p class="status err">Could not validate color columns: ${escapeHtml(e.message)}</p>`;
    return;
  }
  if (token !== _colorValidateToken) return;   // superseded by a later change
  const problems = (res.results || []).filter(r => r.error || r.n_conflicts > 0 || r.n_invalid_values > 0);
  if (!problems.length) { host.hidden = true; host.innerHTML = ""; return; }
  host.hidden = false;
  host.innerHTML = problems.map(r => {
    if (r.error) {
      return `<p class="status err">${escapeHtml(r.category)} → ${escapeHtml(r.color)}: ${escapeHtml(r.error)}</p>`;
    }
    const conflict = r.n_conflicts > 0;
    const policy = COLOR_CONFLICT_POLICY.get(r.category) || "fallback";
    return `
      <div class="color-report-row${conflict ? " has-conflict" : ""}">
        <div class="color-report-head">
          <strong>${escapeHtml(r.category)}</strong>
          <span class="muted">colors from ${escapeHtml(r.color)}</span>
        </div>
        <div class="color-report-stats">
          <span>${r.n_categories} categories</span>
          <span>${r.n_predefined} with a predefined color</span>
          <span>${r.n_fallback} need a fallback color</span>
          <span${conflict ? ' class="err"' : ""}>${r.n_conflicts} conflicting</span>
          <span>${r.n_invalid_values} invalid color values</span>
        </div>
        ${conflict ? `
          <p class="status err" style="margin:4px 0">
            Conflicting colors in: ${escapeHtml(r.conflict_labels.join(", "))}${r.n_conflicts > r.conflict_labels.length ? ", …" : ""}
          </p>
          <div class="color-report-choice" data-for="${escapeAttr(r.category)}">
            <label><input type="radio" name="cc-${escapeAttr(r.category)}" value="fallback"${policy === "fallback" ? " checked" : ""}>
              Keep the valid colors, auto-color only the conflicting categories</label>
            <label><input type="radio" name="cc-${escapeAttr(r.category)}" value="auto"${policy === "auto" ? " checked" : ""}>
              Use the automatic palette for this whole annotation</label>
          </div>` : ""}
      </div>`;
  }).join("");
  host.querySelectorAll(".color-report-choice input").forEach(inp => {
    inp.addEventListener("change", () => {
      const field = inp.closest(".color-report-choice").dataset.for;
      COLOR_CONFLICT_POLICY.set(field, inp.value);
    });
  });
}

// ---------------------------------------------------------------------------
// Hierarchies (optional): cell types and niches
// ---------------------------------------------------------------------------
// Each hierarchy is edited in its sheet as a chain of levels, coarse → fine:
// the chosen columns and, for cell types, the cell-type column, always the
// finest. Under the chain, every other candidate column is a chip that adds
// it; under those, the tree the chain makes. Each candidate is a .cb-row with
// its own checkbox, as in any list of the wizard: a tick moves the row from
// the chips into the chain (syncHierarchyEditor), and everything else (the
// schema, the Wires view, the field details) reads the checkboxes.
//
// The server orders the ticked columns coarse -> fine by their number of
// categories and checks that every category sits in exactly one category of
// the level above (backend/hierarchy.py via /api/validate_hierarchy, obs
// only). Its verdict marks the chain, fills the report under the sheet when
// something is wrong and carries the tree the preview draws; convert() runs
// the same check again and drops a failing hierarchy with a WARN, so a bad
// one never blocks the import. A cell-type category under more than one
// parent is the exception: the verdict offers to split it by parent (the
// default) or to drop its cells, and the choice is sent as
// celltype_hierarchy_shared.
const HIER_MAX_LEVELS = 5;
const HIER_KINDS = {
  // Coarser levels above the cell-type column, which is always the finest.
  ct: { list: "map-ct-hier-list", report: "map-ct-hier-report", tree: "map-ct-hier-tree",
        maxTicks: HIER_MAX_LEVELS - 1, minTicks: 1, leaf: () => $("#map-celltype").value || null },
  // Niche columns; the finest ticked one is the leaf.
  niche: { list: "map-niche-hier-list", report: "map-niche-hier-report", tree: "map-niche-hier-tree",
           maxTicks: HIER_MAX_LEVELS, minTicks: 2, leaf: () => null },
};
let HIER_CATS = [];                          // introspected categoricals, per fillMapUI
// The cell-type choice for categories under more than one parent, and whether
// the last verdict offered it (only then is it sent).
const HIER_SHARED = { policy: "split", offered: false };
// The last verdict of each kind and the ticks it answers (hierarchyKey):
// {key, res, seq} once it is in, {key, error} when it could not be had.
const HIER_VERDICT = { ct: null, niche: null };
let _hierSeq = 0;
const _hierTokens = { ct: 0, niche: 0 };
const _hierTimers = { ct: null, niche: null };

function fillHierarchyLists(cats) {
  HIER_CATS = cats || [];
  HIER_SHARED.policy = "split";
  HIER_SHARED.offered = false;
  HIER_VERDICT.ct = HIER_VERDICT.niche = null;
  fillCtHierarchyList(false);
  fillNicheHierarchyList(false);
  // Both lists leave the cell-type column out (it is the cell-type leaf, and
  // never a niche), so a new one reshapes them. Bound once; reads HIER_CATS.
  const ctSel = $("#map-celltype");
  if (ctSel && !ctSel._hierWired) {
    ctSel._hierWired = true;
    ctSel.addEventListener("change", () => {
      fillCtHierarchyList(true);
      fillNicheHierarchyList(true);
      refreshColorValidation();
    });
  }
}

// Niche candidates: every label column but the cell-type one, niche-like
// names first, then coarsest first.
function fillNicheHierarchyList(keepTicks) {
  const K = HIER_KINDS.niche;
  const was = new Set(keepTicks ? checkboxValues(K.list) : []);
  const isColor = new Set(COLOR_COLUMNS.map(c => c.name));
  const nicheLike = (n) => /niche|neighborhood|nbhd|hood/i.test(n);
  const ct = $("#map-celltype").value;
  const cands = HIER_CATS
    .filter(c => !isColor.has(c.name) && c.name !== ct)
    .sort((a, b) => (nicheLike(b.name) - nicheLike(a.name)) || (a.cardinality - b.cardinality));
  fillHierarchyEditor("niche", cands.map(c => ({
    value: c.name, label: c.name, meta: String(c.cardinality), checked: was.has(c.name) })));
  wireHierarchyList("niche");
  onHierarchyChange("niche");
}

// Candidates for coarser cell-type levels: every other label column with no
// more categories than the cell-type column (one with more cannot sit above
// it), coarsest first. `keepTicks`: a change of cell-type column keeps them; a
// new file starts clean.
function fillCtHierarchyList(keepTicks) {
  const K = HIER_KINDS.ct;
  const was = new Set(keepTicks ? checkboxValues(K.list) : []);
  const ct = $("#map-celltype").value;
  const leafCard = (HIER_CATS.find(c => c.name === ct) || {}).cardinality;
  const isColor = new Set(COLOR_COLUMNS.map(c => c.name));
  const cands = HIER_CATS
    .filter(c => c.name !== ct && !isColor.has(c.name) && (leafCard == null || c.cardinality <= leafCard))
    .sort((a, b) => a.cardinality - b.cardinality);
  fillHierarchyEditor("ct",
    cands.map(c => ({ value: c.name, label: c.name, meta: String(c.cardinality), checked: was.has(c.name) })),
    { colorOptions: (name) => colorOptionsFor(name), onColorChange: refreshColorValidation });
  wireHierarchyList("ct");
  onHierarchyChange("ct");
}

// The editor's frame and one .cb-row per candidate (a label: its name, its
// number of categories, a cell-type level's colour column, its checkbox).
// syncHierarchyEditor puts each row in the chain or among the chips. No
// candidate, no frame: the list's own data-empty line says so.
function fillHierarchyEditor(kind, items, opts = {}) {
  const host = document.getElementById(HIER_KINDS[kind].list);
  if (!host) return;
  host.classList.add("hier-editor");
  host.dataset.kind = kind;
  host._hierOn = null;
  host._hierLeaf = null;
  host._hierGhosts = null;
  host.innerHTML = items.length ? `
    <section class="hier-sec hier-sec--levels">
      <div class="hier-sec-head"><span class="hier-sec-title">Levels</span><span class="hier-sec-aside">coarse → fine</span></div>
      <div class="hier-ladder" role="group" aria-label="Levels, coarse to fine"></div>
    </section>
    <section class="hier-sec hier-sec--add">
      <div class="hier-sec-head"><span class="hier-sec-title">Add a level</span><span class="hier-sec-aside" data-hier-full hidden>${HIER_MAX_LEVELS} levels at most</span></div>
      <div class="hier-cands" role="group" aria-label="Columns to add as a level"></div>
    </section>` : "";
  items.forEach((it, idx) => {
    const row = document.createElement("label");
    row.className = "cb-row hier-row" + (it.checked ? " checked" : "");
    row.dataset.value = it.value;
    row.dataset.idx = String(idx);
    // The label names its checkbox by id: the colour column's <select> comes
    // first in the row, and a label's implicit control would be that.
    const id = `${HIER_KINDS[kind].list}-cb-${idx}`;
    row.htmlFor = id;
    row.innerHTML = `<span class="hier-node" aria-hidden="true"></span>`
      + `<span class="cb-name" title="${escapeAttr(it.label)}">${escapeHtml(it.label)}</span>`
      + `<span class="cb-meta">${escapeHtml(it.meta)}</span>`
      + (opts.colorOptions ? cbColorSelectHTML(it, opts.colorOptions(it.value)) : "")
      + `<input type="checkbox" id="${id}" value="${escapeAttr(it.value)}"${it.checked ? " checked" : ""}>`;
    wireCbColorSelect(row, it, opts);
    host.appendChild(row);
  });
  syncHierarchyEditor(host);
}

function wireHierarchyList(kind) {
  const host = document.getElementById(HIER_KINDS[kind].list);
  if (!host || host._hierWired) return;
  host._hierWired = true;
  host.addEventListener("change", (e) => {
    if (e.target.type !== "checkbox") return;
    // A niche hierarchy level is imported as a niche: say so in the Niche list.
    if (kind === "niche" && e.target.checked) {
      const row = document.querySelector(
        `#map-niches-list .cb-row[data-value="${CSS.escape(e.target.value)}"]`);
      const cb = row && row.querySelector('input[type="checkbox"]');
      if (cb && !cb.checked) { cb.checked = true; row.classList.add("checked"); syncCheckboxGroups(row.closest(".cb-list")); }
    }
    onHierarchyChange(kind);
    if (kind === "ct") refreshColorValidation();
  });
  // A level in the chain is taken out by its own button only: a press
  // anywhere else on it is not a click on its label.
  host.addEventListener("click", (e) => {
    const row = e.target.closest && e.target.closest(".cb-row.checked");
    if (row && !e.target.closest('input[type="checkbox"], select, .bn2-colorsel')) e.preventDefault();
  });
}

// A tick changed (or the list was refilled): the chain follows at once, and
// the server is asked again, debounced: each check reads .obs.
function onHierarchyChange(kind) {
  const host = document.getElementById(HIER_KINDS[kind].list);
  if (!host) return;
  hierarchyChanged(kind);
  clearTimeout(_hierTimers[kind]);
  _hierTimers[kind] = setTimeout(() => refreshHierarchyValidation(kind), 250);
}

// After any change to a hierarchy (a tick, a verdict, a choice): its chain
// and its preview follow; with `bench`, its tile too (a verdict comes in
// with no change event behind it to redraw the bench).
function hierarchyChanged(kind, bench) {
  const host = document.getElementById(HIER_KINDS[kind].list);
  if (host) syncHierarchyEditor(host);
  renderHierarchyPreview(kind);
  if (bench && typeof WIZ_BENCH !== "undefined" && WIZ_BENCH.render) WIZ_BENCH.render();
}

async function refreshHierarchyValidation(kind) {
  const K = HIER_KINDS[kind];
  const host = document.getElementById(K.report);
  if (!host) return;
  const token = ++_hierTokens[kind];
  const columns = checkboxValues(K.list);
  const leaf = K.leaf();
  const key = hierarchyKey(kind);
  const show = (html) => { host.hidden = false; host.innerHTML = html; };
  const done = () => hierarchyChanged(kind, true);
  if (kind === "ct" && (!columns.length || !leaf)) HIER_SHARED.offered = false;
  if (!columns.length) { host.hidden = true; host.innerHTML = ""; return done(); }
  if (kind === "ct" && !leaf) {
    show(hierarchyNoteHTML("warn", "Choose a cell-type column first: it is the finest level."));
    return done();
  }
  if (columns.length < K.minTicks) {
    show(hierarchyNoteHTML("hint", `Add one more level: a hierarchy has at least ${K.minTicks}.`));
    return done();
  }
  // Same source as the convert call: every section of a multi-file import
  // (the check unions their labels), otherwise the one file.
  const src = {};
  const secPaths = (WIZARD.sections || []).map(s => s.path).filter(Boolean);
  if (secPaths.length > 1) src.h5ad_paths = secPaths;
  else src.h5ad_path = WIZARD.upload?.path || WIZARD.sections?.[0]?.path;
  if (!src.h5ad_paths && !src.h5ad_path) {
    host.hidden = true;
    HIER_VERDICT[kind] = { key, error: "" };
    return done();
  }
  let res;
  try {
    res = await apiJSON("/api/validate_hierarchy", { ...src, leaf, columns });
  } catch (e) {
    if (token !== _hierTokens[kind]) return;
    HIER_VERDICT[kind] = { key, error: String(e && e.message || e) };
    show(hierarchyNoteHTML("warn", `Could not check the hierarchy: ${e.message}`));
    return done();
  }
  if (token !== _hierTokens[kind]) return;          // superseded by a later change
  HIER_VERDICT[kind] = { key, res, seq: ++_hierSeq };
  // Text only when something is wrong: a nesting chain is silent here, and
  // drawn in the preview instead.
  const shared = kind === "ct" && hierarchySharedFixable(res);
  if (kind === "ct") HIER_SHARED.offered = shared;
  if (res.ok) { host.hidden = true; host.innerHTML = ""; return done(); }
  if (shared) {
    if (HIER_SHARED.policy === "drop" && !res.fix.drop.possible) HIER_SHARED.policy = "split";
    show(hierarchySharedHTML(res, HIER_SHARED.policy, "map-ct-hier-shared"));
    wireHierarchyShared(host, res, (policy) => { HIER_SHARED.policy = policy; hierarchyChanged(kind); });
    return done();
  }
  show(hierarchyVerdictHTML(res));
  done();
}

// One short line in the report, with its glyph: "warn" for what keeps the
// hierarchy out of the import, "hint" for what it still needs.
function hierarchyNoteHTML(tone, text) {
  return `<div class="bn-msg ${tone === "hint" ? "hier-hint" : "bn-msg--warn"}">`
    + `<span class="material-symbols-outlined" aria-hidden="true">${tone === "hint" ? "add_circle" : "warning"}</span>`
    + `<span class="bn-msg-text">${escapeHtml(text)}</span></div>`;
}

// The server's verdict as markup.
function hierarchyVerdictHTML(res) {
  if (res.ok) {
    const chain = res.chain.map((c, i) =>
      `<b>${escapeHtml(c)}</b> <span class="muted">(${res.n_categories[i]})</span>`).join(" › ");
    return `<p class="status ok hier-chain">✓ ${chain}</p>`;
  }
  return `<div class="bn-msg bn-msg--warn hier-bad">
            <span class="material-symbols-outlined" aria-hidden="true">link_off</span>
            <div class="bn-msg-text"><b>Does not nest</b><span class="hier-bad-then"> · left out of the import</span>
              <ul class="hier-errors">${(res.errors || []).map(e => `<li>${escapeHtml(e)}</li>`).join("")}</ul></div>
          </div>`;
}

// ---- The chain, the chips and the preview --------------------------------

// The ticks the last verdict must answer for it to stand: the leaf and the
// set of columns (the server orders them itself).
function hierarchyKey(kind) {
  const K = HIER_KINDS[kind];
  return JSON.stringify([K.leaf() || "", [...checkboxValues(K.list)].sort()]);
}

// `names` coarse -> fine: as the verdict ordered them when it answers these
// ticks, else by number of categories (the server's own rule), ties in the
// list's order.
function hierarchyOrder(kind, names) {
  const v = HIER_VERDICT[kind];
  const chain = v && v.res && v.key === hierarchyKey(kind) && Array.isArray(v.res.chain) ? v.res.chain : null;
  if (chain && names.every(n => chain.includes(n))) return [...names].sort((a, b) => chain.indexOf(a) - chain.indexOf(b));
  const card = (n) => { const c = HIER_CATS.find(x => x.name === n); return c ? c.cardinality : Infinity; };
  return names.map((n, i) => [n, i]).sort((a, b) => (card(a[0]) - card(b[0])) || (a[1] - b[1])).map(p => p[0]);
}

// What a hierarchy is right now, for its sheet and its tile:
//   status  "empty"     nothing chosen
//           "noleaf"    cell-type levels without a cell-type column
//           "partial"   fewer levels than a hierarchy needs
//           "checking"  waiting for the server
//           "ok"        it nests
//           "shared"    it nests once a category under several parents is
//                       split or dropped, as chosen
//           "bad"       it does not nest, and is left out of the import
//           "error"     the server could not be asked
//   chain   [{name, n, leaf}] coarse → fine, the cell-type column last; n is
//           the number of categories the import will have at that level
//   res     the verdict, when it answers these ticks
//   tree    what the preview draws (the verdict's, or the chosen repair's)
//   seq     the verdict's number, a key for anything drawn from it
function hierarchyView(kind) {
  const K = HIER_KINDS[kind];
  const ticks = checkboxValues(K.list);
  const leaf = K.leaf();
  const v = HIER_VERDICT[kind];
  const fresh = v && v.key === hierarchyKey(kind) ? v : null;
  const res = fresh && fresh.res ? fresh.res : null;
  let status;
  if (!ticks.length) status = "empty";
  else if (kind === "ct" && !leaf) status = "noleaf";
  else if (ticks.length < K.minTicks) status = "partial";
  else if (!fresh) status = "checking";
  else if (!res) status = "error";
  else if (res.ok) status = "ok";
  else if (kind === "ct" && hierarchySharedFixable(res)) status = "shared";
  else status = "bad";
  const policy = HIER_SHARED.policy === "drop" ? "drop" : "split";
  const counts = status === "shared" ? res.fix[policy].n_categories : res ? res.n_categories : null;
  const nOf = (name) => {
    const k = res ? res.chain.indexOf(name) : -1;
    if (k >= 0 && counts && counts[k] != null) return counts[k];
    const c = HIER_CATS.find(x => x.name === name);
    return c ? c.cardinality : null;
  };
  const chain = hierarchyOrder(kind, ticks).map(name => ({ name, n: nOf(name), leaf: false }));
  if (kind === "ct" && leaf) chain.push({ name: leaf, n: nOf(leaf), leaf: true });
  else if (kind === "niche" && chain.length) chain[chain.length - 1].leaf = true;
  const tree = status === "ok" ? res.tree || null
    : status === "shared" ? (res.fix[policy] || {}).tree || null : null;
  return { kind, status, chain, res, tree, policy, seq: fresh ? fresh.seq || 0 : 0,
           error: fresh && !res ? fresh.error : "" };
}

// A container's children become exactly `els`, in order, moving only what
// is out of place (an element in the right place keeps its focus and hover).
function _hierPlace(box, els) {
  els.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
  while (box.children.length > els.length) box.removeChild(box.lastElementChild);
}

// A dotted place in the chain for a level still to come.
function _hierGhost(host, i, text) {
  host._hierGhosts = host._hierGhosts || [];
  let g = host._hierGhosts[i];
  if (!g) {
    g = document.createElement("div");
    g.className = "hier-ghost";
    g.setAttribute("aria-hidden", "true");
    host._hierGhosts[i] = g;
  }
  if (g._text !== text) {
    g._text = text;
    g.innerHTML = `<span class="hier-node"></span><span class="hier-ghost-text">${escapeHtml(text)}</span>`;
  }
  return g;
}

// The cell-type column at the foot of the chain. It is the finest level, and
// it is chosen in the Cell types tile, so here it has a lock, not a remove.
function _hierLeafCard(host, name) {
  let card = host._hierLeaf;
  if (!card) {
    card = document.createElement("div");
    card.className = "hier-leaf";
    host._hierLeaf = card;
    card.addEventListener("click", (e) => {
      if (e.target.closest(".hier-leaf-pick") && typeof WIZ_BENCH !== "undefined") WIZ_BENCH.openField("map-celltype");
    });
  }
  if (card._name === (name || "")) return card;
  card._name = name || "";
  card.dataset.leaf = name || "";
  card.classList.toggle("is-empty", !name);
  const c = name ? HIER_CATS.find(x => x.name === name) : null;
  card.innerHTML = name
    ? `<span class="hier-node" aria-hidden="true"></span>`
      + `<span class="hier-leaf-name"><span class="hier-name" title="${escapeAttr(name)}">${escapeHtml(name)}</span>`
      + `<span class="hier-tag">Cell types</span></span>`
      + `<span class="bn2-rowpic"></span>`
      + `<span class="cb-meta">${c ? escapeHtml(String(c.cardinality)) : ""}</span>`
      + `<span class="material-symbols-outlined hier-lock" title="The finest level: the cell-type column" aria-hidden="true">lock</span>`
    : `<span class="hier-node" aria-hidden="true"></span>`
      + `<span class="hier-leaf-name"><span class="hier-leaf-what">No cell-type column</span></span>`
      + `<button type="button" class="bn-btn bn-btn--sm hier-leaf-pick">Choose</button>`;
  const pic = card.querySelector(".bn2-rowpic");
  const B = typeof window !== "undefined" ? window.BENCH : null;
  if (pic && c && c.preview && c.preview.kind === "categories" && B && B.strip) {
    B.strip(pic, c.preview, { total: WIZARD.introspection ? WIZARD.introspection.n_cells : 0, max: 10 });
  }
  return card;
}

// Puts every row where its tick says (the chain, coarse → fine, or the
// chips, in the list's order), marks each step of the chain with the
// verdict, and keeps the limit: past it the chips are disabled rather than
// silently ignored.
function syncHierarchyEditor(host) {
  const kind = host && host.dataset ? host.dataset.kind : null;
  const K = HIER_KINDS[kind];
  const chainEl = K && host.querySelector(".hier-ladder"), candsEl = K && host.querySelector(".hier-cands");
  if (!chainEl || !candsEl) return;
  const focused = host.contains(document.activeElement) ? document.activeElement : null;
  const box = (r) => r.querySelector('input[type="checkbox"]');
  const rows = Array.from(host.querySelectorAll(".cb-row")).sort((a, b) => (+a.dataset.idx || 0) - (+b.dataset.idx || 0));
  const usable = (r) => r.style.display !== "none";        // not in use as a colour column
  const ticked = rows.filter(r => box(r).checked);
  const order = hierarchyOrder(kind, ticked.map(r => r.dataset.value));
  ticked.sort((a, b) => order.indexOf(a.dataset.value) - order.indexOf(b.dataset.value));
  const chips = rows.filter(r => !box(r).checked);
  const leaf = K.leaf();
  const full = ticked.length >= K.maxTicks;
  const ghosts = kind === "ct" ? (ticked.length ? [] : ["Coarser level"])
    : !ticked.length ? ["Coarse level", "Fine level"] : ticked.length < K.minTicks ? ["One more level"] : [];
  const steps = kind === "ct"
    ? [...ghosts.map((t, i) => _hierGhost(host, i, t)), ...ticked, _hierLeafCard(host, leaf)]
    : [...ticked, ...ghosts.map((t, i) => _hierGhost(host, i, t))];
  _hierPlace(chainEl, steps);
  _hierPlace(candsEl, chips);

  const v = hierarchyView(kind);
  host.dataset.state = v.status;
  const links = v.res && Array.isArray(v.res.links) ? v.res.links : [];
  const tooFine = new Set((v.res && v.res.too_fine) || []);
  const nameOf = (el) => (el.classList.contains("cb-row") ? el.dataset.value : el.classList.contains("hier-leaf") ? el.dataset.leaf : "");
  steps.forEach((el, d) => {
    el.style.setProperty("--d", String(d));
    const name = nameOf(el), up = d ? nameOf(steps[d - 1]) : "";
    const link = d && name && up ? links.find(l => l.parent === up && l.child === name) : null;
    if (link && link.status !== "ok") el.dataset.link = link.status; else delete el.dataset.link;
    el.classList.toggle("is-bad", !!name && tooFine.has(name));
  });
  const first = !host._hierOn;
  for (const r of rows) {
    const cb = box(r), on = cb.checked, blocked = full && !on;
    r.classList.toggle("checked", on);
    cb.disabled = blocked;
    r.classList.toggle("is-disabled", blocked);
    r.title = blocked ? `At most ${HIER_MAX_LEVELS} levels in a hierarchy` : "";
    cb.setAttribute("aria-label", `${on ? "Remove" : "Add"} ${r.dataset.value}`);
    if (!on) { r.style.removeProperty("--d"); delete r.dataset.link; r.classList.remove("is-bad"); }
    // A level that has just joined the chain arrives with a small motion.
    if (on && !first && !host._hierOn.has(r)) {
      r.classList.remove("is-new");
      void r.offsetWidth;
      r.classList.add("is-new");
      setTimeout(() => r.classList.remove("is-new"), 600);
    }
  }
  host._hierOn = new Set(ticked);
  const addSec = candsEl.closest(".hier-sec");
  if (addSec) addSec.hidden = !chips.some(usable);
  const note = host.querySelector("[data-hier-full]");
  if (note) note.hidden = !full;
  // The sheet's head: how many of the five levels are in use.
  const sheet = host.closest(".bn-sheet");
  const head = sheet && sheet.querySelector(".cb-block-head");
  if (head) {
    let count = head.querySelector(".cb-count");
    if (!count) { count = document.createElement("span"); count.className = "cb-count"; head.appendChild(count); }
    const n = ticked.length + (kind === "ct" && leaf ? 1 : 0);
    count.textContent = rows.length ? `${n} of ${HIER_MAX_LEVELS} levels` : "";
    count.dataset.short = rows.length ? `${n}/${HIER_MAX_LEVELS}` : "";
  }
  // A row that moved took the focus out with it: it gets it back, without a
  // ring unless the keyboard is in use.
  if (focused && focused.isConnected && document.activeElement !== focused) {
    const B = typeof window !== "undefined" ? window.BENCH : null;
    if (B && B.quietFocus) B.quietFocus(focused);
    else { try { focused.focus({ preventScroll: true }); } catch (_) { /* not focusable any more */ } }
  }
}

// The model and tree a verdict's tree makes, built once per verdict and choice.
function hierarchyDrawn(kind, view) {
  const H = typeof HIERARCHY !== "undefined" ? HIERARCHY : null;
  const v = HIER_VERDICT[kind];
  if (!H || !view.tree || !v) return null;
  v._drawn = v._drawn || {};
  const k = view.status === "shared" ? view.policy : "as-is";
  if (!(k in v._drawn)) {
    const model = H.fromTree(view.tree);
    v._drawn[k] = model ? { model, tree: H.buildTree(model, view.tree.leaf_counts) } : null;
  }
  return v._drawn[k];
}

// The tree under the chain: drawn from the verdict once it is in, and as the
// dotted shape of one before that or when the levels do not nest. It is drawn
// at the sheet's own width, again whenever that changes (a closed sheet has
// none: it is drawn when it opens).
function renderHierarchyPreview(kind) {
  const K = HIER_KINDS[kind];
  const host = document.getElementById(K.tree);
  if (!host) return;
  const list = document.getElementById(K.list);
  host.hidden = !(list && list.querySelector(".cb-row"));
  if (host.hidden) return;
  if (!host._hierBuilt) {
    host._hierBuilt = true;
    host.innerHTML = `<div class="hier-sec-head"><span class="hier-sec-title">Preview</span><span class="hier-sec-aside" data-hier-aside></span></div>`
      + `<div class="hier-tree" data-hier-tree></div>`
      + `<div class="hier-readout" data-hier-readout aria-hidden="true"></div>`;
    if (typeof ResizeObserver === "function") {
      let w = 0;
      new ResizeObserver(() => {
        const nw = host.clientWidth;
        if (nw === w) return;
        w = nw;
        if (nw) renderHierarchyPreview(kind);
      }).observe(host);
    }
  }
  const v = hierarchyView(kind);
  host.dataset.state = v.status;
  const pic = host.querySelector("[data-hier-tree]");
  const aside = host.querySelector("[data-hier-aside]");
  const readout = host.querySelector("[data-hier-readout]");
  const t = v.tree;
  const asideHTML = v.status === "checking"
    ? `<span class="bn-working" role="status" aria-label="Checking"><i></i><i></i><i></i><i></i><i></i></span>`
    : v.status === "bad" ? "Does not nest"
    : v.status === "error" ? "Not checked"
    : v.status === "empty" ? "No levels yet"
    : v.status === "partial" ? "One more level"
    : v.status === "noleaf" ? "No cell-type column"
    : t ? (v.status === "shared" ? `After the ${v.policy} · ` : "")
      + (t.truncated ? `${fmtNum(t.leaf_labels.length)} of ${fmtNum(t.n_leaves)} shown · ` : "")
      + `${fmtNum(t.n_cells)} cells`
    : "";
  if (aside.innerHTML !== asideHTML) aside.innerHTML = asideHTML;
  const H = typeof HIERARCHY !== "undefined" ? HIERARCHY : null;
  const width = pic.clientWidth;
  const drawn = hierarchyDrawn(kind, v);
  const key = drawn ? `tree|${v.seq}|${v.policy}|${width}` : `ghost|${v.status}|${Math.max(1, v.chain.length - 1)}`;
  if (!width) pic._hierKey = null;           // drawn when it has a width again
  if (!H || !width || pic._hierKey === key) return;
  pic._hierKey = key;
  readout.innerHTML = "";
  pic.classList.toggle("is-ghost", !drawn);
  if (!drawn) { H.renderGhost(pic, Math.max(1, v.chain.length - 1)); return; }
  const byName = new Map(v.chain.map(c => [c.name, c.n]));
  const names = t.chain.map((c) => ({ name: c, n: byName.get(c) == null ? "" : fmtNum(byName.get(c)) }));
  const leafName = t.chain[t.chain.length - 1];
  H.renderPreview(pic, drawn.tree, drawn.model, {
    width, names,
    onHover(h) {
      if (!h) { readout.innerHTML = ""; return; }
      readout.innerHTML = `<span class="hier-path">${h.path.map((p, i) =>
        `<span class="${i === h.path.length - 1 ? "hier-path-last" : ""}">${escapeHtml(p)}</span>`).join('<span class="hier-path-sep">›</span>')}</span>`
        + `<span class="hier-readout-n">${h.level < t.levels.length ? `${fmtNum(h.leaves)} ${escapeHtml(leafName)} · ` : ""}${fmtNum(h.cells)} cells</span>`;
    },
  });
}

// ---- A cell-type category under more than one parent ----------------------
// The verdict's `shared` names such categories per level and `fix` says what
// each choice does (backend/hierarchy.py): "split" makes one category per
// parent, "<category> - <parent>"; "drop" leaves their cells out. The markup
// and texts below serve the wizard and the atlas import alike.
const HIER_SHARED_SHOWN = 3;

function hierarchySharedFixable(res) {
  return !!(res && !res.ok && !(res.errors || []).length && (res.shared || []).length && res.fix);
}

// "a, b and c", or "a, b, c and 4 more" past HIER_SHARED_SHOWN of `total`.
function _hierList(items, total) {
  const q = items.slice(0, HIER_SHARED_SHOWN);
  const more = (total == null ? items.length : total) - q.length;
  if (more > 0) return `${q.join(", ")} and ${more} more`;
  return q.length > 1 ? `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}` : q.join("");
}

function _hierQuote(labels, total) {
  return _hierList(labels.map(l => `'${l}'`), total);
}

function _hierPercent(f) {
  const p = 100 * (f || 0);
  return p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(1)}%`;
}

// One sentence per level whose categories have more than one parent.
function hierarchySharedHead(res) {
  return (res.shared || []).map((e) => {
    const names = e.labels.map(l => l.label);
    const one = e.n_labels === 1;
    const k = res.chain.indexOf(e.child);
    const all = k >= 0 && e.n_labels === res.n_categories[k];
    return `The ${e.parent} → ${e.child} hierarchy is not unique: ${_hierQuote(names, e.n_labels)} `
      + `${one ? "has" : "each have"} more than one ${e.parent}.`
      + (all ? ` That is every ${e.child}, so ${e.parent} may not group them.` : "");
  }).join(" ");
}

// What the chosen policy does, in a sentence or two.
function hierarchySharedDetail(res, policy) {
  if (policy === "drop") {
    const d = res.fix.drop;
    if (!d.possible) return "Dropping their cells would leave no cell with a cell type.";
    const names = _hierList(d.labels.map(l => `'${l.label}' (${fmtNum(l.n_cells)})`), d.labels.length);
    const lost = (d.emptied || []).map(e => `${e.column} loses ${_hierQuote(e.labels, e.n_labels)}`).join("; ");
    return `Drops ${fmtNum(d.n_cells)} cells (${_hierPercent(d.fraction)}): ${names}.`
      + (lost ? ` ${lost}.` : "");
  }
  const s = res.fix.split;
  const parents = [...new Set(s.labels.map(l => l.parent_column))];
  const example = s.labels.length && s.labels[0].into.length ? `, e.g. '${s.labels[0].into[0]}'` : "";
  return `${s.labels.length === 1 ? "It" : "Each"} becomes one category per `
    + `${parents.length === 1 ? parents[0] : "parent"}, ${fmtNum(s.n_new)} in all${example}.`;
}

// The policy as a few words, for a tile that has room for little else.
function hierarchySharedChip(res, policy) {
  if (policy === "drop") return `Drops ${_hierPercent(res.fix.drop.fraction)} of cells`;
  const parents = [...new Set(res.fix.split.labels.map(l => l.parent_column))];
  return `Split by ${parents.length === 1 ? parents[0] : "parent"}`;
}

function hierarchySharedHTML(res, policy, name) {
  const parents = [...new Set(res.fix.split.labels.map(l => l.parent_column))];
  const by = parents.length === 1 ? parents[0] : "parent";
  const opt = (value, label, on, off) =>
    `<label class="bn-seg-opt hier-shared-opt${off ? " is-off" : ""}"${off ? ` title="${escapeAttr(off)}"` : ""}>`
    + `<input type="radio" name="${escapeAttr(name)}" value="${value}"${on ? " checked" : ""}${off ? " disabled" : ""}>`
    + `<span>${escapeHtml(label)}</span></label>`;
  const head = hierarchySharedHead(res), what = hierarchySharedDetail(res, policy);
  return `<div class="hier-shared" data-policy="${policy}" data-chip="${escapeAttr(hierarchySharedChip(res, policy))}"
              data-summary="${escapeAttr(`${head} ${what}`)}">
      <p class="hier-shared-head">${escapeHtml(head)}</p>
      <div class="bn-seg hier-shared-pick" role="radiogroup" aria-label="Categories with more than one parent">
        ${opt("split", `Split by ${by}`, policy !== "drop")}
        ${opt("drop", "Drop these cells", policy === "drop",
              res.fix.drop.possible ? "" : "Every cell with a cell type would be dropped")}
      </div>
      <p class="hier-shared-what">${escapeHtml(what)}</p>
    </div>`;
}

// Radios -> `onPolicy(policy)`, and the detail, chip and summary follow.
function wireHierarchyShared(host, res, onPolicy) {
  const box = host.querySelector(".hier-shared");
  if (!box) return;
  box.addEventListener("change", (e) => {
    if (e.target.type !== "radio" || !e.target.checked) return;
    const policy = e.target.value === "drop" ? "drop" : "split";
    const what = hierarchySharedDetail(res, policy);
    box.dataset.policy = policy;
    box.dataset.chip = hierarchySharedChip(res, policy);
    box.dataset.summary = `${hierarchySharedHead(res)} ${what}`;
    box.querySelector(".hier-shared-what").textContent = what;
    onPolicy(policy);
  });
}

// What a repair did, for the import log: from the reply's hierarchies[kind].shared.
function hierarchySharedLogText(shared) {
  if (!shared) return "";
  const names = _hierQuote((shared.labels || []).map(l => l.label));
  if (shared.policy === "drop") {
    return `${names} dropped: ${fmtNum(shared.n_cells)} cells (${_hierPercent(shared.fraction)})`;
  }
  return `${names} split by parent into ${fmtNum(shared.n_new)} categories`;
}

// Keys only when used, so an import without a hierarchy carries no
// hierarchy keys in the schema_input echoed into meta.json.
function hierarchySchema() {
  const ct = $("#map-celltype").value;
  const ctLevels = ct ? checkboxValues(HIER_KINDS.ct.list) : [];
  const nicheLevels = checkboxValues(HIER_KINDS.niche.list);
  return {
    ...(ctLevels.length ? { celltype_hierarchy_obs: ctLevels } : {}),
    ...(ctLevels.length && HIER_SHARED.offered ? { celltype_hierarchy_shared: HIER_SHARED.policy } : {}),
    ...(nicheLevels.length >= HIER_KINDS.niche.minTicks ? { niche_hierarchy_obs: nicheLevels } : {}),
  };
}

// ---- candidate-list helpers (image pyramid / segmentation polygons) -------

// numpy dtypes reach us either as a name ("uint16") or as a descr ("<u2"):
// the first spells BITS, the second BYTES. Only used for a size estimate, so
// an unknown spelling degrades to 1 byte/element rather than throwing.
function dtypeBytes(dtype) {
  const s = String(dtype == null ? "" : dtype);
  let m = /^[<>|=]?[a-z](\d+)$/i.exec(s);
  if (m) return parseInt(m[1], 10) || 1;
  m = /(\d+)\s*$/.exec(s);
  if (m) return Math.max(1, parseInt(m[1], 10) / 8);
  return 1;
}

// h5py shape is (rows, cols[, channels]) — i.e. (height, width), which is why
// 20800 x 18800 becomes "18,800 x 20,800 px" here and width 18800 in meta.json.
function imageCandidateMeta(c) {
  const sh = Array.isArray(c.shape) ? c.shape.map(Number).filter(n => Number.isFinite(n)) : [];
  const parts = [];
  if (sh.length >= 2) {
    const ch = sh.length > 2 ? sh[2] : 1;
    parts.push(`${fmtNum(sh[1])} × ${fmtNum(sh[0])} px`);
    parts.push(ch === 1 ? "grayscale" : ch === 3 ? "RGB" : `${ch} channels`);
    if (c.dtype) parts.push(String(c.dtype));
    // Uncompressed pixel bytes, not the tiled output: compression varies
    // widely by image, so quoting a pyramid size here would be a guess.
    parts.push(`≈${fmtBytes(sh.reduce((a, b) => a * b, 1) * dtypeBytes(c.dtype)).replace(/\.0(?= )/, "")} uncompressed`);
  } else if (sh.length) {
    parts.push(sh.join(" × "));
    if (c.dtype) parts.push(String(c.dtype));
  } else if (c.dtype) {
    parts.push(String(c.dtype));
  }
  if (Array.isArray(c.display_range) && c.display_range.length === 2) {
    parts.push(`window ${fmtNum(c.display_range[0])}–${fmtNum(c.display_range[1])}`);
  }
  if (c.scalef != null && Number(c.scalef) !== 1) parts.push(`scalef ${c.scalef}`);
  if (c.section_id) parts.push(String(c.section_id));
  return parts.join(" · ");
}

// The collapsed line says how many images were found, and a warning stands
// under the list when ticked images come from several sections: the converter
// builds ONE pyramid, from the section with the most ticked layers
// (backend/convert.py _write_images), and skips the rest.
function syncImagesUI() {
  const sum = $("#images-summary"), warn = $("#images-sections-warn"), host = $("#images-list");
  if (!host) return;
  // Ticking an image changes which sections' images count.
  if (!host.dataset.syncWired) {
    host.dataset.syncWired = "1";
    host.addEventListener("change", (e) => { if (e.target.matches && e.target.matches("input[data-image]")) syncImagesUI(); });
  }
  const cands = (WIZARD.introspection && WIZARD.introspection.images_candidates) || [];
  if (sum) sum.textContent = cands.length ? String(cands.length) : "";
  // Only 2D spatial displays tissue images: otherwise the boxes are disabled
  // (their ticks are kept) and a note says why.
  const modeEl = $("#map-spatial-mode");
  if (modeEl && !modeEl.dataset.imagesWired) {
    modeEl.dataset.imagesWired = "1";
    modeEl.addEventListener("change", syncImagesUI);
  }
  const is2d = !modeEl || modeEl.value === "2d";
  $$("input[data-image]", host).forEach(cb => { cb.disabled = !is2d; });
  const modeNote = $("#images-mode-note");
  if (modeNote) {
    const show = !is2d && cands.length > 0;
    modeNote.textContent = show ? "Tissue images were found, but PointillViz displays them only with 2D spatial coordinates. Switch the coordinate interpretation to 2D spatial to include them." : "";
    modeNote.hidden = !show;
  }
  if (warn && !is2d) { warn.textContent = ""; warn.hidden = true; }
  else if (warn) {
    const sids = new Set($$("input[data-image]", host).filter(cb => cb.checked).map(cb => {
      const c = cands.find(x => (x.source || [x.section_id, x.key].filter(Boolean).join(".") || "image") === cb.dataset.image);
      return c && c.section_id;
    }).filter(Boolean));
    warn.textContent = sids.size > 1
      ? "Images were found for several sections. This PointillViz version imports the section with the most selected image layers and skips the others." : "";
    warn.hidden = sids.size <= 1;
  }
}

// Cell boundaries: the collapsed line, the 2D-only lock (boxes disabled, ticks
// kept, note) and the size warning for the fully loaded format (the
// viewer disables it above 500,000 polygons or 200 MB — viewer.js POLY_CAP /
// SIZE_CAP — and replaces it by the tiled polygons whenever those exist).
function syncBoundariesUI() {
  const host = $("#boundaries-list"); if (!host) return;
  const cands = ((WIZARD.introspection && WIZARD.introspection.boundaries_candidates) || []).filter(c => !c.todo);
  const sum = $("#boundaries-summary");
  if (sum) sum.textContent = cands.length ? String(cands.length) : "";
  const modeEl = $("#map-spatial-mode");
  if (!host.dataset.syncWired) {
    host.dataset.syncWired = "1";
    host.addEventListener("change", syncBoundariesUI);
    if (modeEl) modeEl.addEventListener("change", syncBoundariesUI);
    const pl = $("#polygons-list"); if (pl) pl.addEventListener("change", syncBoundariesUI);
  }
  const is2d = !modeEl || modeEl.value === "2d";
  $$("input[data-boundary]", host).forEach(cb => { cb.disabled = !is2d; });
  const note = $("#boundaries-mode-note");
  if (note) {
    const show = !is2d && cands.length > 0;
    note.textContent = show ? "Boundaries were found, but PointillViz displays them only with 2D spatial coordinates. Switch the coordinate interpretation to 2D spatial to include them." : "";
    note.hidden = !show;
  }
  // Tiled polygons follow the same 2D-only rule.
  $$("input[data-polygon]", $("#polygons-list") || document.createElement("div")).forEach(cb => { cb.disabled = !is2d; });
  const pnote = $("#polygons-mode-note"), pcands = (WIZARD.introspection && WIZARD.introspection.polygon_candidates) || [];
  if (pnote) {
    const showP = !is2d && pcands.length > 0;
    pnote.textContent = showP ? "Polygons were found, but PointillViz displays them only with 2D spatial coordinates. Switch the coordinate interpretation to 2D spatial to include them." : "";
    pnote.hidden = !showP;
  }
  const warn = $("#boundaries-size-warn");
  if (warn) {
    const tiled = $$("input[data-polygon]", $("#polygons-list") || document.createElement("div")).some(cb => cb.checked);
    const ticked = new Set($$("input[data-boundary]", host).filter(cb => cb.checked).map(cb => cb.dataset.boundary));
    let text = "";
    if (is2d && !tiled) {
      for (const c of cands) {
        if (!ticked.has(c.source)) continue;
        const n = c.n_polys_total || 0, v = n * (c.vertices_per_poly_p50 || 0);
        const bytes = 4 + 4 * (n + 1) + 8 * v + 4 * n;          // boundaries.bin layout
        if (n > 500000 || bytes > 200 * 1024 * 1024) {
          text = `This source has ${fmtNum(n)} polygons (about ${fmtBytes(bytes)}). The viewer disables this polygon display above 500,000 polygons or 200 MB, so the import would not be shown. Select polygons in your file instead if it has them.`;
          break;
        }
      }
    }
    warn.textContent = text; warn.hidden = !text;
  }
}

function polygonCandidateMeta(c) {
  const parts = [];
  if (c.detail) parts.push(c.detail);
  if (c.n_rows != null) parts.push(`${fmtNum(c.n_rows)} polygons`);
  if (c.n_vertices != null) parts.push(`${fmtNum(c.n_vertices)} vertices`);
  if (c.verts_per_poly_p50 != null) {
    parts.push(`median ${fmtNum(c.verts_per_poly_p50)} verts` +
               (c.verts_per_poly_max != null ? ` (max ${fmtNum(c.verts_per_poly_max)})` : ""));
  }
  // Empty runs are legitimate (a cell may carry no nucleus contour) and the
  // builder skips them, so surface the count rather than hiding it.
  if (c.n_empty) parts.push(`${fmtNum(c.n_empty)} empty`);
  return parts.join(" · ");
}

// Checked rows of one candidate list, as the descriptors introspect handed us
// (same echo-it-back contract as the boundaries block in fillMapUI).
function checkedDescriptors(hostSel, dataKey) {
  const host = $(hostSel);
  if (!host) return [];
  const out = [];
  $$(`input[data-${dataKey}]`, host).forEach(cb => {
    if (cb.type !== "checkbox" || !cb.checked) return;
    const row = cb.closest(".map-grid-row");
    let descr = { source: cb.dataset[dataKey] };
    try {
      if (row && row.dataset.descriptor) descr = JSON.parse(row.dataset.descriptor);
    } catch {}
    out.push(descr);
  });
  return out;
}

function checkboxValues(containerId) {
  const host = document.getElementById(containerId);
  if (!host) return [];
  const boxes = Array.from(host.querySelectorAll('input[type="checkbox"]:checked'));
  // A hierarchy's rows move between its ladder and its chips; its values keep
  // the list's own order, as every other list's do.
  if (host.classList && host.classList.contains("hier-editor")) {
    const idx = (cb) => { const r = cb.closest(".cb-row"); return r ? +r.dataset.idx || 0 : 0; };
    boxes.sort((a, b) => idx(a) - idx(b));
  }
  return boxes.map(cb => cb.value);
}

// ---- modalities (multi-omics) ----------------------------------------------

// The row's Type. `kind` keeps its behavioural meaning in the viewer; `kindLabel` is the
// word the viewer shows for it. Custom… reveals a free-text input (.mod-kind-custom).
const MODALITY_TYPES = [
  { value: "rna",        label: "RNA",                  kind: "rna",       kindLabel: "RNA" },
  { value: "protein",    label: "Proteins",             kind: "protein",   kindLabel: "Proteins" },
  { value: "chromatin",  label: "Chromatin",            kind: "chromatin", kindLabel: "Chromatin", mark: true },
  { value: "metabolome", label: "Metabolome",           kind: "other",     kindLabel: "Metabolome" },
  { value: "histone",    label: "Histone Modification", kind: "chromatin", kindLabel: "Histone Modification", mark: true },
  { value: "custom",     label: "Custom…",              kind: "other",     kindLabel: null },
];
const modalityType = (v) => MODALITY_TYPES.find(t => t.value === v) || MODALITY_TYPES[MODALITY_TYPES.length - 1];
// Which option a candidate starts on: what the file declares or the name suggests.
function modalityTypeOf(sug) {
  const label = String((sug && sug.kind_label) || "").trim();
  if (label) {
    const same = MODALITY_TYPES.find(t => t.kindLabel && t.kindLabel.toLowerCase() === label.toLowerCase());
    return same ? { value: same.value, custom: "" } : { value: "custom", custom: label };
  }
  const kind = sug && sug.kind;
  return { value: kind === "rna" || kind === "protein" || kind === "chromatin" ? kind : "custom", custom: "" };
}
// The mark only labels chromatin (it turns the States map's classes into
// Active / Repressed / …), so its select is shown only for the types that have one.
const MODALITY_MARKS = [["accessibility", "Accessibility"], ["active", "Active"], ["repressive", "Repressive"], ["", "—"]];

function optionsHtml(pairs, selected) {
  return pairs.map(([v, l]) =>
    `<option value="${escapeAttr(v)}"${v === selected ? " selected" : ""}>${escapeHtml(l)}</option>`).join("");
}

// One row per introspect() modality candidate. Only rows the file declares in
// uns['modalities'] start ticked: an undeclared obsm matrix is as likely a
// probability table as a modality, so the user opts in.
function fillModalitiesUI(cands) {
  const fs = $("#modalities-fieldset"), host = $("#modalities-list");
  if (!fs || !host) return;
  host.innerHTML = "";
  setModalitiesNote("");
  fs.hidden = cands.length < 2;
  if (fs.hidden) return;
  host.insertAdjacentHTML("beforeend",
    `<div class="mod-row mod-head" aria-hidden="true"><span>Matrix</span><span>Modality name</span><span>Type</span><span>Mark</span></div>`);
  cands.forEach((c, n) => {
    const sug = c.suggested || {};
    const type = modalityTypeOf(sug);
    const name = sug.name || (c.source === "X" ? "RNA" : c.source.replace(/^(obsm|layers)\//, "").replace(/^X_/, ""));
    const row = document.createElement("div");
    row.className = "mod-row" + (c.declared ? " checked" : "");
    row.dataset.source = c.source;
    row.innerHTML = `
      <label class="mod-src" for="mod-inc-${n}" title="${escapeAttr(c.source)}">
        <input type="checkbox" id="mod-inc-${n}" class="mod-include"${c.declared ? " checked" : ""}>
        <span class="mod-src-text">
          <span class="mod-src-name">${escapeHtml(modalitySourceLabel(c.source))}</span>
          <span class="cb-meta">${escapeHtml(fmtNum(c.n_features))} features</span>
        </span>
      </label>
      <input type="text" class="input mod-name" value="${escapeAttr(name)}" spellcheck="false"
             aria-label="Name of modality ${escapeAttr(c.source)}">
      <select class="input mod-kind" aria-label="Type of modality ${escapeAttr(c.source)}">${optionsHtml(MODALITY_TYPES.map(t => [t.value, t.label]), type.value)}</select>
      <span class="mod-mark-cell">
        <select class="input mod-mark" aria-label="Chromatin mark of ${escapeAttr(c.source)}"${modalityType(type.value).mark ? "" : " hidden"}>${optionsHtml(MODALITY_MARKS, sug.mark || "")}</select>
        <input type="text" class="input mod-kind-custom" value="${escapeAttr(type.custom)}" placeholder="Type name" spellcheck="false" aria-label="Type name of modality ${escapeAttr(c.source)}"${type.value === "custom" ? "" : " hidden"}>
      </span>`;
    const inc = row.querySelector(".mod-include");
    const kindSel = row.querySelector(".mod-kind");
    inc.addEventListener("change", () => { row.classList.toggle("checked", inc.checked); validateModalities(); });
    kindSel.addEventListener("change", () => {
      const t = modalityType(kindSel.value), custom = row.querySelector(".mod-kind-custom");
      row.querySelector(".mod-mark").hidden = !t.mark;
      custom.hidden = t.value !== "custom";
      if (!custom.hidden && !custom.value) custom.focus();
    });
    row.querySelector(".mod-name").addEventListener("input", () => validateModalities());
    host.appendChild(row);
  });
  validateModalities();
}

// How a modality source is shown in the table: .X and .raw.X like the Source
// dropdown, everything else as the schema path (obsm/ADT, layers/counts).
function modalitySourceLabel(source) {
  return source === "X" ? ".X" : source === "raw" ? ".raw.X" : source;
}

function checkedModalityRows() {
  const fs = $("#modalities-fieldset");
  if (!fs || fs.hidden) return [];
  return $$(".mod-row[data-source]", fs).filter(r => r.querySelector(".mod-include").checked);
}

function checkedModalities() {
  return checkedModalityRows().map(r => {
    const t = modalityType(r.querySelector(".mod-kind").value);
    const typed = r.querySelector(".mod-kind-custom").value.trim();
    return {
      source: r.dataset.source,
      name: r.querySelector(".mod-name").value.trim(),
      kind: t.kind,
      mark: t.mark ? (r.querySelector(".mod-mark").value || null) : null,
      kind_label: t.value === "custom" ? (typed || null) : t.kindLabel,
    };
  });
}

function setModalitiesNote(msg, isError) {
  const note = $("#modalities-note");
  if (!note) return;
  note.textContent = msg;
  note.className = isError ? "status err mod-note" : "muted mod-note";
  note.hidden = !msg;
}

// A ticked matrix without feature names is imported with generated names
// (ch_0, ch_1, …), so matching its features across modalities means nothing:
// one line per such matrix.
function updateModalitiesNamesNote() {
  const note = $("#modalities-names-note");
  if (!note) return;
  const cands = (WIZARD.introspection && WIZARD.introspection.modality_candidates) || [];
  const lines = checkedModalityRows().map(r => cands.find(c => c.source === r.dataset.source))
    .filter(c => c && !c.feature_names_available)
    .map(c => `${modalitySourceLabel(c.source)} has no feature names. PointillViz can import it using generated names such as ch_0, but matching features across modalities will not be meaningful.`);
  note.textContent = lines.join(" ");
  note.hidden = !lines.length;
}

// Names become the modality labels and file keys, so the ticked ones must be
// non-empty and distinct ignoring case ("RNA" vs "rna" would read as one).
// Returns the first offending input (for focus), or null.
function validateModalities() {
  const rows = checkedModalityRows();
  $$("#modalities-list .mod-name").forEach(inp => inp.removeAttribute("aria-invalid"));
  updateModalitiesNamesNote();
  if (rows.length === 1) {
    setModalitiesNote("Only one modality is selected. Select at least two to create the Multi-omics tab; otherwise this selection is ignored here.");
    return null;
  }
  if (rows.length < 2) { setModalitiesNote(""); return null; }
  const seen = new Map();
  let msg = "", first = null;
  for (const r of rows) {
    const inp = r.querySelector(".mod-name");
    const nm = inp.value.trim(), key = nm.toLowerCase();
    let clash = null;
    if (!nm) msg = msg || "Enter a name for every selected modality.";
    else if (seen.has(key)) { clash = seen.get(key); msg = msg || `Two selected modalities are named “${nm}”. Give every modality a unique name.`; }
    else { seen.set(key, inp); continue; }
    inp.setAttribute("aria-invalid", "true");
    if (clash) clash.setAttribute("aria-invalid", "true");
    first = first || inp;
  }
  setModalitiesNote(msg, !!msg);
  return first;
}

// ---- transcripts table -----------------------------------------------------

// The builder reads exactly these three (backend/transcripts.table_format);
// checked here too so another table is refused before the server reads it.
const TX_TABLE_RE = /\.(parquet|csv|csv\.gz)$/i;

function setTxStatus(msg, cls) {
  const st = $("#tx-status");
  if (!st) return;
  st.className = "status tx-status" + (cls ? " " + cls : "");
  st.textContent = msg || "";
}

// Why a transcripts table cannot be attached to THIS import, or "". Mirrors
// convert._write_transcripts, which skips (with a WARN) any layout that one
// world_offset cannot register: several files, or several sections tiled
// side by side in 2D.
function transcriptsBlocker() {
  const nFiles = WIZARD.sections?.length || 0;
  if (nFiles > 1) {
    return `Transcripts cannot be attached because this import converts ${nFiles} files, while one transcripts table can register to only one section. Import that section on its own to attach the table.`;
  }
  const mode = $("#map-spatial-mode")?.value;
  if (mode === "none") return "Transcripts cannot be attached because a non-spatial import has no tissue coordinates on which to place molecules.";
  if (mode === "3d") return "Transcripts cannot be attached because PointillViz displays transcripts only in the 2D spatial viewer. Switch the coordinate interpretation to 2D spatial to attach the table.";
  const sec = $("#map-section")?.value;
  const card = sec ? (WIZARD.introspection?.obs || []).find(o => o.name === sec)?.cardinality || 0 : 0;
  if (mode === "2d" && card > 1) {
    return `Transcripts cannot be attached because the section column ${sec} lays out ${card} sections separately, while one transcripts table has only one coordinate frame. Import one section at a time to attach it.`;
  }
  return "";
}

// The cells' x / y range from the chosen spatial obsm, so the inspector can
// tell a µm table from px cells and suggest a scale.
function cellExtentForTranscripts() {
  const key = $("#map-spatial-key")?.value;
  const m = (WIZARD.introspection?.obsm || []).find(o => o.name === key);
  if (!m || !Array.isArray(m.min) || !Array.isArray(m.max) || m.min.length < 2) return null;
  return { x: [m.min[0], m.max[0]], y: [m.min[1], m.max[1]] };
}

// Every Inspect takes a token and Remove / reset bump it: only the latest
// request may attach its table, whatever order the replies arrive in.
let _txToken = 0;

// Starts an Inspect. The previous table is detached at once, so
// while this one is in flight (or after it fails) nothing stale is posted and
// the mapping never describes a table other than the one being fetched.
function beginTxRequest(msg) {
  WIZARD.transcripts = null;
  WIZARD.txPending = msg;
  setTxStatus(msg);
  renderTranscriptsUI();
  return ++_txToken;
}

async function inspectTranscripts(src, label, token) {
  WIZARD.txPending = `Inspecting ${label}…`;
  setTxStatus(WIZARD.txPending);
  const body = { ...src };
  // A store's points are placed by its own transform: no scale to suggest.
  const ext = src.store ? null : cellExtentForTranscripts();
  if (ext) body.cell_extent = ext;
  try {
    const info = await apiJSON("/api/introspect_table", body);
    if (token !== _txToken) return;  // superseded or removed meanwhile
    WIZARD.transcripts = { ...src, info };
    WIZARD.txPending = null;
    setTxStatus("");                 // the summary line names the file now
    fillTranscriptsMapping(info, label);
  } catch (e) {
    if (token !== _txToken) return;
    WIZARD.transcripts = null;
    WIZARD.txPending = null;
    setTxStatus("Could not read the table: " + e.message, "err");
  }
  renderTranscriptsUI();
}

function useTranscriptsPath(path) {
  if (!TX_TABLE_RE.test(path)) {
    setTxStatus("Only .parquet, .csv or .csv.gz tables are accepted.", "err");
    return;
  }
  const label = path.split("/").pop();
  return inspectTranscripts({ path }, label, beginTxRequest(`Inspecting ${label}…`));
}

// Choose…: the computer's file dialog, then the chosen table is inspected by its
// path, which the path box shows. While the dialog is open the attached table
// stays; an Inspect or Remove meanwhile wins over the dialog's late answer.
async function chooseTranscriptsFile() {
  if (FILE_DIALOG.open) return;
  const token = _txToken;
  const before = $("#tx-status").textContent, beforeCls = $("#tx-status").className;
  txDialog(true);
  setTxStatus("Choose the table in the file dialog.");
  let paths;
  try {
    paths = await FILE_DIALOG.choose("table", false);
  } catch (e) {
    if (token === _txToken) setTxStatus(e.message, "err");
    return;
  } finally {
    txDialog(false);
  }
  if (token !== _txToken) return;
  if (!paths.length) {
    $("#tx-status").className = beforeCls;
    $("#tx-status").textContent = before;
    return;
  }
  $("#tx-path").value = paths[0];
  await useTranscriptsPath(paths[0]);
}

// The Choose… button while the dialog is open: busy, with Cancel beside it.
function txDialog(on) {
  const choose = $("#tx-choose"), cancel = $("#tx-dialog-cancel");
  if (choose) { choose.disabled = on; choose.setAttribute("aria-busy", on ? "true" : "false"); }
  if (cancel) cancel.hidden = !on;
}

// Hides the Choose… buttons on a server that cannot show the dialog to this page.
function applyFileDialogAvailability(a) {
  const choose = $("#tx-choose");
  if (choose) {
    choose.hidden = !a.available;
    if (!a.available) choose.title = a.reason || "";
  }
  stepTray()?.browse(a);
}

// The line above the columns that says this import reads a SpatialData store, with
// a choice of table and coordinate system when the store has more than one.
function renderStoreBar() {
  const bar = $("#wiz-store-bar");
  if (!bar) return;
  const sd = WIZARD.store;
  bar.hidden = !sd;
  if (!sd) { bar.innerHTML = ""; return; }
  // The file name stands beside it in the strip. A choice is a value chip over its
  // native select (wizardStep2.js), and only a store with several has one.
  const pick = (id, label, vals, cur) => vals.length < 2 ? "" :
    `<span class="bn2-store-pick"><span class="bn-cap">${label}</span><label class="bn2-sel"><span class="bn-sr">${label}</span><select id="${id}">${vals.map(v =>
      `<option value="${escapeAttr(v)}"${v === cur ? " selected" : ""}>${escapeHtml(v)}</option>`).join("")}</select><span class="bn-chip" aria-hidden="true"></span></label></span>`;
  bar.innerHTML = `<span class="bn-tag wiz-store-name">SpatialData store</span><span class="bn-tag">Zarr v${escapeHtml(String(sd.zarr_format))}</span>`
    + pick("wiz-store-table", "Table", sd.tables, sd.table)
    + pick("wiz-store-cs", "Coordinate system", sd.coordinate_systems, sd.coordinate_system);
  const again = async () => {
    WIZARD._storeRefusal = null;
    await WIZARD.useServerPath(sd.path, {
      table: $("#wiz-store-table")?.value || sd.table,
      coordinate_system: $("#wiz-store-cs")?.value || sd.coordinate_system,
    });
    if (WIZARD.store !== sd) return;
    // Refused: the store stays as it was, so do the choices, and the reason shows
    // here (#upload-status belongs to the step before).
    WIZARD._storeRefusal = { store: sd, text: $("#upload-status").textContent };
    renderStoreBar();
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.render();
  };
  $("#wiz-store-table")?.addEventListener("change", again);
  $("#wiz-store-cs")?.addEventListener("change", again);
}

function clearTranscripts() {
  _txToken++;                        // a reply still in flight must not re-attach
  FILE_DIALOG.cancel();              // nor a file dialog still open
  WIZARD.transcripts = null;
  WIZARD.txPending = null;
  $("#tx-path").value = "";
  setTxStatus("");
  renderTranscriptsUI();
}

// Reflects WIZARD.transcripts: the column mapping shows once a table has been
// inspected, and the skip notice whenever this import cannot take one. Remove
// also shows while a request is in flight, where it cancels it.
function renderTranscriptsUI() {
  const map = $("#tx-mapping");
  if (!map) return;
  // A store's points are placed by its own transform, so there is no scale to set.
  const fromStore = !!WIZARD.transcripts?.store;
  const scaleLabel = $("#tx-scale")?.closest("label");
  if (scaleLabel) scaleLabel.hidden = fromStore;
  if (fromStore) $("#tx-scale").value = "1";
  const blocked = transcriptsBlocker();
  const note = $("#tx-blocked");
  note.textContent = blocked || "";
  note.hidden = !blocked;
  map.hidden = !WIZARD.transcripts?.info;
  const actions = $("#tx-actions");
  if (actions) actions.hidden = map.hidden && !WIZARD.txPending;
}

const TX_VENDOR_LABELS = { xenium: "Xenium", merscope: "MERSCOPE", cosmx: "CosMx" };

// Column selects pre-selected from the inspector's vendor-name suggestions.
function fillTranscriptsMapping(info, label) {
  const rows = info.n_rows_exact ? fmtNum(info.n_rows) : `~${fmtNum(info.n_rows)}`;
  const vendor = TX_VENDOR_LABELS[info.vendor] ? ` · ${TX_VENDOR_LABELS[info.vendor]} columns` : "";
  $("#tx-summary").textContent = `${label} · ${String(info.format).toUpperCase()} · ${rows} rows · ` +
    `${info.columns.length} columns${vendor} · ${fmtBytes(info.size_bytes || 0)}`;

  const cols = info.columns.map(c => ({ value: c.name, label: `${c.name}  (${c.type})` }));
  const sug = info.suggested || {};
  for (const role of ["x", "y", "gene", "qv", "cell_id"]) {
    const sel = $(`#tx-col-${role}`);
    const optional = role === "qv" || role === "cell_id";
    fillSelect(sel, [{ value: "", label: optional ? "— none —" : "— pick a column —" }, ...cols]);
    sel.value = sug[role] || "";
  }
  $("#tx-scale").value = "1";

  // The inspector's own notes (unrecognised columns, estimated row counts),
  // plus one line with a one-click scale whenever the spans disagree (ratio
  // outside [0.9, 1.1]). The scale offered is suggested_scale when the scaled
  // table lands on the cells (other units); otherwise the inspector keeps 1
  // for what looks like a crop, but it may still be other units, so the span
  // ratio is offered too. The line replaces the inspector's extent
  // note rather than repeating it.
  const s = info.suggested_scale, r = info.ratio;
  const units = s != null && s !== 1;
  const use = units ? s : (r != null && (r < 0.9 || r > 1.1) ? r : null);
  const notes = (info.warnings || []).filter(w => !(use != null && /the cells' extent/.test(w)));
  const hints = $("#tx-hints");
  const sentence = w => w.charAt(0).toUpperCase() + w.slice(1) + (/[.!?]$/.test(w) ? "" : ".");
  hints.innerHTML = notes.map(w => `<p class="muted">${escapeHtml(sentence(w))}</p>`).join("");
  if (use != null) {
    const sig = (v, n) => String(Number(v.toPrecision(n)));
    // Smaller table: a share of the cells' range; a crop is the other reading
    // when the inspector itself keeps scale 1. Larger table: the crop/units text.
    const pct = 100 / use;
    const sentence2 = use > 1
      ? `The table spans about ${pct >= 1 ? Math.round(pct) : sig(pct, 2)}% of the cells’ coordinate range. Its coordinates may use different units.${units ? "" : " It may also be a crop; in that case keep Scale at 1."}`
      : `The table spans ${sig(1 / use, 2)}× the cells’ coordinate range. This may indicate a crop or different units: keep Scale at 1 for a crop, or apply the suggested conversion.`;
    hints.insertAdjacentHTML("beforeend",
      `<p class="tx-scale-hint">${escapeHtml(sentence2)}
         <button type="button" class="btn btn-mini" id="tx-use-scale">Use scale ${escapeHtml(String(use))}</button></p>`);
    $("#tx-use-scale").addEventListener("click", () => {
      $("#tx-scale").value = String(use);
      recheckTranscripts();
    });
  }
}

// The schema block, or null when there is no table or this import skips it.
// qv / cell_id "— none —" are sent as an explicit null: an absent key would
// make the builder auto-detect them again.
function transcriptsSchema() {
  const t = WIZARD.transcripts;
  if (!t?.info || transcriptsBlocker()) return null;
  const col = role => $(`#tx-col-${role}`).value || null;
  return {
    path: t.info.path || t.path,
    format: t.info.format,
    columns: { x: col("x"), y: col("y"), gene: col("gene"), qv: col("qv"), cell_id: col("cell_id") },
    scale: Number($("#tx-scale").value),
  };
}

// Arrow type names (introspect_table's columns[].type) the builder can read
// as a coordinate / QV: it casts x, y and qv to float64.
const TX_NUMERIC_RE = /^(dictionary<)?(u?int(8|16|32|64)|halffloat|float|double|decimal)/;
const TX_ROLE_LABELS = { x: "x", y: "y", gene: "gene", qv: "quality (QV)" };

// Returns the first control to fix (after showing why), or null. Mirrors the
// builder's own refusals (backend/transcripts._resolve_columns, the float64
// cast), which past Convert are only a WARN in the log.
function validateTranscripts() {
  $$("#tx-mapping .input, #tx-path").forEach(el => el.removeAttribute("aria-invalid"));
  if (transcriptsBlocker()) return null;       // dropped with a notice anyway
  const fail = (el, msg) => {
    setTxStatus(msg, "err");
    if (el.matches("select, input")) el.setAttribute("aria-invalid", "true");
    return el;
  };
  if (WIZARD.txPending) {
    return fail($("#tx-remove"), `${WIZARD.txPending} Wait for it to finish before converting, or Remove it.`);
  }
  // The path box and the posted table must agree: a path typed but not
  // inspected, or one whose inspect failed, is not what Convert would send.
  const t = WIZARD.transcripts;
  const typed = $("#tx-path").value.trim();
  if (typed && t?.path !== typed) {
    return fail($("#tx-path"), `The path field names ${typed.split("/").pop()}, but that file has not been inspected. ` +
      `Inspect it, or clear the path to ${t?.info ? "use the attached table shown below" : "convert without transcripts"}.`);
  }
  if (!t?.info) { setTxStatus(""); return null; }
  const picked = {};
  for (const role of ["x", "y", "gene"]) {
    const sel = $(`#tx-col-${role}`);
    if (!sel.value) return fail(sel, `Pick the transcripts table's ${role} column.`);
    const twin = Object.keys(picked).find(k => picked[k] === sel.value);
    if (twin) {
      return fail(sel, `“${sel.value}” is already the ${twin} column: x, y and gene must be three different columns.`);
    }
    picked[role] = sel.value;
  }
  const types = new Map((t.info.columns || []).map(c => [c.name, String(c.type)]));
  for (const role of ["x", "y", "qv"]) {
    const sel = $(`#tx-col-${role}`);
    const type = types.get(sel.value);
    if (sel.value && type && !TX_NUMERIC_RE.test(type)) {
      return fail(sel, `The ${TX_ROLE_LABELS[role]} column “${sel.value}” holds ${type}, not numbers: pick a numeric column.`);
    }
  }
  const sc = Number($("#tx-scale").value);
  if (!(Number.isFinite(sc) && sc > 0)) {
    return fail($("#tx-scale"), "Scale must be a positive number (1 = same units as the cells).");
  }
  setTxStatus("");
  return null;
}

// After a refused Convert, re-check as the mapping is edited, so the message
// clears (or moves on) with the fix instead of lingering.
function recheckTranscripts() {
  if ($("#tx-status")?.classList.contains("err") && !WIZARD.txPending) validateTranscripts();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}
function escapeAttr(s) { return escapeHtml(s); }

function setWizardStep(name) {
  $$("#view-wizard .wizard-step").forEach(s => s.classList.toggle("active", s.id === `wstep-${name}`));
  // The stepper is a class, not an id, in index.html.
  const order = ["upload", "map", "convert"];
  $$(".wizard-stepper .wstep-chip").forEach(s => {
    const here = s.dataset.step === name;
    s.classList.toggle("active", here);
    s.classList.toggle("done", order.indexOf(s.dataset.step) < order.indexOf(name));
    if (here) s.setAttribute("aria-current", "step"); else s.removeAttribute("aria-current");
  });
  const view = document.getElementById("view-wizard");
  if (view) view.dataset.step = name;
  // Dataset name is the wizard's first, most immediately understandable
  // field: land keyboard focus in its input (no field is expanded). Hooked
  // here rather than at the end of fillMapUI() because .focus() on an element
  // inside a still-hidden (display:none) step is a silent no-op — this runs
  // only once #wstep-map has actually become the active, visible step.
  if (typeof WIZ_FIELD_DETAILS !== "undefined") {
    if (name === "map") WIZ_FIELD_DETAILS.onStepShown();
    else WIZ_FIELD_DETAILS.onStepHidden();
  }
  // Wires that were hidden, and PB.on("step") for the Wires view and Step 3.
  if (typeof PB !== "undefined") PB._onStep(name);
}

function showProgress(pct, msg) {
  const wrap = $("#upload-progress"); wrap.style.display = "block";
  wrap.querySelector(".progress-bar").style.width = pct + "%";
  wrap.querySelector("span").textContent = msg || "";
  stepTray()?.phase(msg);
}
function hideProgress() { $("#upload-progress").style.display = "none"; }

function updateGeneBudget() {
  const i = WIZARD.introspection;
  if (!i || !i.X) return;
  // "— none —": nothing is written, so the dtype has nothing to apply to.
  const src = $("#map-genes-source").value, dtype = $("#map-genes-dtype");
  // A new matrix: what it holds, read again (the person's choice was for the old one).
  const vals = $("#map-genes-values");
  if (vals && vals.dataset.forSource !== src) fillGeneValues(i, src);
  if (vals) vals.disabled = !src;
  // CP10K and log1p are for raw counts: off and unavailable for any other kind,
  // which they would normalise twice (the converter refuses that too).
  const counts = !src || !vals || geneValues() == null || geneValues().kind === "counts";
  for (const id of ["map-genes-cp10k", "map-genes-log1p"]) {
    const b = $(`#${id}`);
    if (!b) continue;
    if (!counts) b.checked = false;
    b.disabled = !src || !counts;
  }
  // A transform writes fractions: the dtype shows f32 and is locked while one is on, and
  // what it said before comes back with the transform off.
  const on = !!geneTransform();
  if (on && dtype.dataset.before === undefined) { dtype.dataset.before = dtype.value; dtype.value = "f32"; }
  else if (!on && dtype.dataset.before !== undefined) { dtype.value = dtype.dataset.before; delete dtype.dataset.before; }
  dtype.disabled = !src || on;
  const note = $("#map-genes-transform-note");
  if (note) {
    const notCounts = on && geneSourceLooksLikeCounts(i, src) === false;
    note.textContent = notCounts ? "This matrix does not look like counts. CP10K and log1p are meant for raw counts, so values that are already normalized or logged would be transformed twice. Choose a counts matrix if the file has one." : "";
    note.hidden = !notCounts;
  }
}

// "Values" — what the gene matrix holds (backend/expression.py KINDS), one
// option per kind people meet: kind|target_sum|log_base. A detected kind not
// listed (another target sum) is added for that matrix.
const WIZ_VALUE_KINDS = [
  { value: "counts", label: "Raw counts" },
  { value: "cp10k|10000", label: "CP10K" },
  { value: "cp10k|1000000", label: "CPM" },
  { value: "log1p_cp10k|10000|e", label: "log1p(CP10K)" },
  { value: "log1p_cp10k|1000000|e", label: "log1p(CPM)" },
  { value: "log1p_cp10k|10000|2", label: "log2(CP10K+1)" },
  { value: "log1p_counts||e", label: "log1p(counts)" },
  { value: "scaled", label: "Scaled or residuals" },
];

// The option value of a detection ({kind, target_sum, log_base}).
function valueKindOption(vk) {
  if (!vk || !vk.kind) return null;
  if (vk.kind === "counts" || vk.kind === "scaled") return vk.kind;
  const ts = vk.kind.includes("cp10k") ? String(Math.round(Number(vk.target_sum) || 10000)) : "";
  return vk.kind.startsWith("log1p") ? `${vk.kind}|${ts}|${vk.log_base === 2 || vk.log_base === "2" ? 2 : "e"}` : `${vk.kind}|${ts}`;
}

// The detection for one source: introspect()'s value_kind of that matrix.
function geneSourceValueKind(i, src) {
  if (src === "X") return i.X && i.X.value_kind;
  if (src === "raw") return i.raw && i.raw.value_kind;
  const layer = (i.layers || []).find(l => `layers/${l.name}` === src);
  return layer ? layer.value_kind : undefined;
}

// Fill "Values" for the chosen matrix, selecting what the data look like. The
// detected option says so; a guess (decimals with no common per-cell total, as
// a matrix whose genes were cut after normalising has) says that instead.
function fillGeneValues(i, src) {
  const sel = $("#map-genes-values");
  if (!sel) return;
  sel.dataset.forSource = src;
  const vk = src ? geneSourceValueKind(i, src) : null;
  const found = valueKindOption(vk);
  const opts = WIZ_VALUE_KINDS.map(o => ({ ...o }));
  if (found && !opts.some(o => o.value === found)) {
    const [kind, ts, base] = found.split("|");
    const per = `normalised to ${fmtNum(Number(ts))} per cell`;
    opts.splice(kind === "cp10k" ? 3 : 6, 0, { value: found,
      label: kind === "cp10k" ? `Counts ${per}` : `${base === "2" ? "log2" : "log1p"} of counts ${per}` });
  }
  for (const o of opts) if (o.value === found) o.label += vk.confident === false ? " · best guess" : " · detected";
  fillSelect(sel, opts);
  sel.value = found || "counts";
}

// What buildSchema sends as genes.values: only with a matrix.
function geneValues() {
  const v = $("#map-genes-values")?.value;
  if (!v || !$("#map-genes-source")?.value) return null;
  const [kind, ts, base] = v.split("|");
  const out = { kind };
  if (ts) out.target_sum = Number(ts);
  if (base) out.log_base = base === "2" ? 2 : "e";
  return out;
}

// What buildSchema sends as genes.transform: only when one is on, and only with a matrix.
function geneTransform() {
  const cp = !!$("#map-genes-cp10k")?.checked, lg = !!$("#map-genes-log1p")?.checked;
  return (cp || lg) && $("#map-genes-source")?.value ? { cp10k: cp, log1p: lg } : null;
}

// The sampled check introspect() already made: true, false, or undefined if it says nothing.
function geneSourceLooksLikeCounts(i, src) {
  if (src === "X") return i.X && i.X.looks_like_counts;
  if (src === "raw") return i.raw && i.raw.looks_like_counts;
  const layer = (i.layers || []).find(l => `layers/${l.name}` === src);
  return layer ? layer.looks_like_counts : undefined;
}

// The pixel size in force: a positive number while the import is spatial, else null.
function pixelSizeUm() {
  const el = $("#map-pixel-size");
  if (!el || el.value.trim() === "" || $("#map-spatial-mode")?.value === "none") return null;
  const v = Number(el.value);
  return Number.isFinite(v) && v > 0 ? v : null;
}

// Returns the control to fix (after showing why), or null. `live`: while typing a
// refusal only clears, it never appears. A number input reports nonsense as "", so
// badInput is what tells it from empty.
function validatePixelSize(live) {
  const el = $("#map-pixel-size"), st = $("#map-pixel-size-status");
  if (!el || !st) return null;
  const refused = st.classList.contains("err");
  const bad = !el.disabled && ((el.validity && el.validity.badInput) || (el.value.trim() !== "" && pixelSizeUm() == null));
  if (bad && (!live || refused)) {
    el.setAttribute("aria-invalid", "true");
    st.className = "status tx-status err";
    st.textContent = "Pixel size must be a positive number: how many µm one unit of your coordinates is.";
    return el;
  }
  if (!bad) { el.removeAttribute("aria-invalid"); st.className = "status tx-status"; st.textContent = ""; }
  return null;
}

// ---- wiring ---------------------------------------------------------------

function initWizard() {
  // A file dragged anywhere over this step is caught by the tray (wizardStep1.js).
  stepTray()?.init();
  $("#wizard-choose-store")?.addEventListener("click", () => WIZARD.chooseFiles("store"));
  $("#wizard-dialog-cancel")?.addEventListener("click", () => FILE_DIALOG.cancel());
  FILE_DIALOG.availability().then(applyFileDialogAvailability);
  $("#server-path-go").addEventListener("click", () => {
    const raw = $("#server-paths").value.trim();
    if (!raw) return;
    const paths = raw.split(/\r?\n+/).map(s => s.trim()).filter(Boolean);
    if (paths.length === 1) WIZARD.useServerPath(paths[0]);
    else if (paths.some(p => /\.zarr\/*$/i.test(p))) {
      const st = $("#upload-status");
      st.className = "status err";
      st.textContent = "A SpatialData store is imported on its own. Give one path at a time.";
    } else if (paths.length > 1) WIZARD.useMultiServerPaths(paths);
  });

  $("#wizard-back").addEventListener("click", () => {
    if (typeof WIZ_ADATA_PREVIEW !== "undefined") WIZ_ADATA_PREVIEW.reset();
    if (typeof WIZ_FIELD_DETAILS !== "undefined") WIZ_FIELD_DETAILS.onStepHidden();
    switchView("home");
  });
  $("#map-back").addEventListener("click", () => setWizardStep("upload"));
  $("#map-go").addEventListener("click", () => WIZARD.runConvert());

  // Transcripts table: a server path (Enter or Inspect), or Choose… in the file dialog.
  const txPath = $("#tx-path");
  if (txPath) {
    const go = () => { const p = txPath.value.trim(); if (p) useTranscriptsPath(p); };
    $("#tx-inspect").addEventListener("click", go);
    txPath.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); go(); } });
    txPath.addEventListener("input", recheckTranscripts);   // a refusal clears with the fix
    $("#tx-choose").addEventListener("click", chooseTranscriptsFile);
    $("#tx-dialog-cancel")?.addEventListener("click", () => FILE_DIALOG.cancel());
    $("#tx-remove").addEventListener("click", clearTranscripts);
    for (const role of ["x", "y", "gene", "qv", "cell_id"]) {
      $(`#tx-col-${role}`).addEventListener("change", recheckTranscripts);
    }
    $("#tx-scale").addEventListener("input", recheckTranscripts);
    $("#map-section").addEventListener("change", renderTranscriptsUI);
    $("#map-spatial-mode").addEventListener("change", renderTranscriptsUI);
  }
  if (typeof initWizardFiles === "function") initWizardFiles();
  $("#btn-add").addEventListener("click", () => { WIZARD.reset(); switchView("wizard"); });
}
