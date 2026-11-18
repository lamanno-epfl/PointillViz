// PointillViz — the export registry: identity, providers, manifest, assembly.
//
// READ-ONLY BY CONSTRUCTION. Nothing here computes an analysis, issues a
// request, or writes to any module's state. A provider that cannot answer from
// what the session already holds must report itself unavailable; it must never
// recompute to satisfy an export. That rule is why every provider gets a
// read-only `ctx` and returns plain data.
//
// WHY A REGISTRY
//   The states worth exporting live in a dozen modules (POLYGON, COMPARE,
//   VOLSEL, SURFACE_DEPTH, MORAN, GRADIENT, PATHWAY_GALLERY, PLUGINS,
//   DIFFEXP, …). A single exporter that reached into all of them would
//   have to be edited for every new analysis and would break quietly whenever
//   one of them renamed a field. Instead each contributor registers a provider
//   that owns exactly its own reading; this file never names a module.
//   EXPORT_PROVIDERS is where the built-in ones happen to live today, but it
//   holds no privilege — any module can call EXPORT_REGISTRY.register().
//
// THE THREE SHAPES  (deliberately the same split PLUGINS.md already draws)
//   "cells"  per-cell columns, length n_cells, anchored on cell_index.
//            These are the round-trip-capable part.
//   "object" a user's own construction — a lasso contour, a deformed sphere,
//            a slab. Geometry and parameters, not a cell column.
//   "table"  a result whose rows are not cells (a ranking, a matrix).
//   "file"   a finished document the session already produced — today only the
//            pathway report PDF. It is carried, never generated: the export
//            does not drive the viewer, and a report that was never built is
//            simply unavailable.
//
// CELL IDENTITY
//   `cell_index` is the zero-based ROW NUMBER in the dataset's cells.bin. The
//   conversion keeps no original obs identifier (backend/atlas.py drops any
//   column with more levels than MAX_CATEGORICAL_LEVELS as "an identifier, not
//   an annotation"), so row order is the only identity that exists. It is
//   exact, and it is fragile: it is only meaningful against one specific
//   dataset state. The manifest therefore carries a fingerprint precise enough
//   for a later import to REFUSE anything else, and the stored cell format is
//   not touched.
const EXPORT_REGISTRY = {
  SCHEMA: "pointillviz.derived-export",
  SCHEMA_VERSION: 1,

  // Display order of the groups in the panel and in the manifest.
  GROUPS: [
    { id: "reference", label: "Dataset values",
      hint: "Already in the dataset. Included so the export can be read on its own." },
    { id: "user", label: "Your decisions",
      hint: "Regions you drew, slabs you set, names and colours you chose." },
    { id: "derived", label: "Computed results",
      hint: "Per-cell results this session has already computed. Nothing is recomputed." },
    { id: "table", label: "Result tables",
      hint: "Results whose rows are not cells." },
    { id: "figures", label: "Figures",
      hint: "Documents you designed and produced in this session." },
  ],

  _providers: [],

  // ---- registration --------------------------------------------------------
  // A provider is:
  //   id        stable, dotted, unique. Becomes the manifest key and, for
  //             "object"/"table", the file name. Never localise it.
  //   group     one of GROUPS
  //   kind      "cells" | "object" | "table"
  //   label     short human name for the panel
  //   detail(ctx)     -> one short line under the label, or ""
  //   available(ctx)  -> true, or { reason } explaining why not
  //   collect(ctx)    -> kind-specific payload; the three shapes are consumed
  //                      in build() below — {columns, provenance} for "cells",
  //                      a plain object for "object", {columns, rows,
  //                      provenance} for "table".
  //   tabs      optional [tabId] — purely a UI hint for "relevant to this view"
  register(provider) {
    if (!provider || typeof provider.id !== "string" || !provider.id) {
      throw new Error("EXPORT_REGISTRY.register: a provider needs a string id");
    }
    if (!["cells", "object", "table", "file"].includes(provider.kind)) {
      throw new Error(`EXPORT_REGISTRY.register("${provider.id}"): kind must be cells|object|table|file`);
    }
    if (this._providers.some(p => p.id === provider.id)) return false;  // idempotent
    this._providers.push(provider);
    return true;
  },

  // Deterministic order: group order first, then id. Two runs over the same
  // state therefore produce the same column order and the same file listing.
  providers() {
    const rank = new Map(this.GROUPS.map((g, i) => [g.id, i]));
    return this._providers.slice().sort((a, b) => {
      const ga = rank.has(a.group) ? rank.get(a.group) : 99;
      const gb = rank.has(b.group) ? rank.get(b.group) : 99;
      return ga !== gb ? ga - gb : (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    });
  },

  // ---- the read-only context handed to providers ---------------------------
  ctx() {
    if (typeof VIEWER === "undefined" || !VIEWER.meta || !VIEWER.fields) return null;
    return {
      meta: VIEWER.meta,
      fields: VIEWER.fields,
      nCells: VIEWER.meta.n_cells,
      viewer: VIEWER,
      // Resolved helpers so no provider re-derives the missing-value rules.
      categoricalFields: () => this.categoricalFields(VIEWER.meta),
      continuousFields: () => this.continuousFields(VIEWER.meta),
    };
  },

  // ---- categorical / missing-value rules -----------------------------------
  // The sentinel is READ FROM METADATA, never assumed: missing_idx where the
  // dataset carries one, else the dtype's own top value (backend/convert.py
  // `_MISSING_IDX`), which is 255 for u8 and 65535 for u16 — so u8 and u16
  // columns are both read correctly.
  DTYPE_MISSING: { u8: 255, u16: 65535, u32: 4294967295 },

  missingIndexFor(entry, meta) {
    if (entry && Number.isFinite(entry.missing_idx)) return entry.missing_idx;
    if (entry && entry.name === "cell_type_idx"
        && meta && Number.isFinite(meta.cell_type_missing_idx)) {
      return meta.cell_type_missing_idx;
    }
    const d = entry && entry.dtype;
    if (d && Number.isFinite(this.DTYPE_MISSING[d])) return this.DTYPE_MISSING[d];
    return this.DTYPE_MISSING.u8;
  },

  // Every categorical column of the dataset, cell types included: convert.py
  // puts cell_type_idx into extra_categorical alongside the cat_* columns, so
  // this is the one canonical list rather than a hand-kept parallel one.
  categoricalFields(meta) {
    const out = [];
    for (const c of (meta.extra_categorical || [])) {
      if (!c || !c.name) continue;
      out.push({
        name: c.name,
        sourceObs: c.source_obs || null,
        levels: c.levels || [],
        colors: c.colors || null,
        dtype: c.dtype || null,
        isNiche: !!c.is_niche,
        missing: this.missingIndexFor(c, meta),
      });
    }
    return out;
  },

  continuousFields(meta) {
    return (meta.extra_continuous || [])
      .filter(c => c && c.name)
      .map(c => ({ name: c.name, sourceObs: c.source_obs || null,
                   dtype: c.dtype || null, min: c.min, max: c.max }));
  },

  // ---- dataset identity ----------------------------------------------------
  // Everything a later import needs to decide "is this the same dataset state".
  // No file hashing: the browser never sees cells.bin as bytes (it is parsed
  // into typed arrays on load), so a digest here would be of a reconstruction,
  // not of the file. The layout digest below is an honest structural
  // fingerprint instead, and the manifest says exactly that.
  fingerprint(ctx) {
    const meta = ctx.meta;
    const layout = (meta.record_layout || []).map(c => ({
      name: c.name, dtype: c.dtype, offset: c.offset, role: c.role,
    }));
    const fp = {
      name: meta.name,
      title: meta.title || null,
      kind: this._atlasActive() ? "atlas" : "single",
      n_cells: meta.n_cells,
      record_size: meta.record_size ?? null,
      record_layout: layout,
      record_layout_digest: this._digest(JSON.stringify(layout) + "|" + meta.record_size),
      spatial_mode: (meta.spatial && meta.spatial.mode) || "none",
      spatial_units: (meta.spatial && meta.spatial.units) || null,
      section_levels: meta.section_levels || [],
      n_genes: (meta.genes || []).length || null,
      cell_type_field: meta.celltype_obs || null,
      n_cell_types: (meta.cell_types || []).length,
      // The view the numbers were read under. Relevant because a community
      // labelling belongs to ONE embedding, and a gradient to one projection.
      geometry_mode: ctx.viewer.geometryMode || null,
      embedding: ctx.viewer.embedName || null,
      atlas: this._atlasFingerprint(),
    };
    fp.digest = this._digest(JSON.stringify([
      fp.name, fp.n_cells, fp.record_size, fp.record_layout_digest,
      fp.section_levels, fp.atlas && fp.atlas.composition,
    ]));
    return fp;
  },

  _atlasActive() {
    return typeof ATLAS !== "undefined" && !!ATLAS.active;
  },

  // For an atlas the cell index space is a COMPOSITION: which sections, in
  // which order, at which level of detail. polygon.js already relies on this
  // ("so the server rebuilds the same cell index space these indices were
  // produced in"), and an export without it could not be re-anchored at all.
  // The level of detail is the one the composition was LOADED at
  // (meta.atlas_lod_level: the Detail asked for, demoted under the cell
  // ceiling), and lod_fraction the share of the shown sections' cells the
  // browser holds (ATLAS.sampleFraction, which also counts a trim below the
  // level's own fraction). The Detail asked for is kept beside them.
  _atlasFingerprint() {
    if (!this._atlasActive()) return { active: false };
    const out = { active: true, version: ATLAS.version ?? null, quality: ATLAS.quality ?? null };
    try { out.composition = ATLAS.composition(); } catch (_) { out.composition = null; }
    const m = ATLAS.meta || {};
    if (Number.isInteger(m.atlas_lod_level)) out.lod_level = m.atlas_lod_level;
    else if (typeof ATLAS.resolveLod === "function") {
      try { out.lod_level = ATLAS.resolveLod(ATLAS.selected); } catch (_) {}
    }
    if (typeof ATLAS.sampleFraction === "function") {
      try { out.lod_fraction = ATLAS.sampleFraction(); } catch (_) {}
    }
    if (typeof ATLAS.requestedLod === "function") {
      try { out.lod_level_requested = ATLAS.requestedLod(); } catch (_) {}
    }
    return out;
  },

  // FNV-1a, 32-bit, hex. A structural fingerprint, not a security digest — it
  // exists so a later import can say "this does not match" cheaply, and the
  // manifest states the full structure next to it so a mismatch is explainable
  // rather than just a different string.
  _digest(s) {
    let h = 0x811c9dc5;
    const t = String(s);
    for (let i = 0; i < t.length; i++) {
      h ^= t.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return "fnv1a32:" + h.toString(16).padStart(8, "0");
  },

  // The conditions under which a later import must refuse. Written into the
  // manifest so the rule travels with the file instead of living only in a
  // future importer's source.
  rejectionRules() {
    return [
      "dataset.name differs",
      "dataset.n_cells differs",
      "dataset.record_layout_digest differs (the stored cell format was reconverted)",
      "dataset.digest differs",
      "dataset.atlas.active differs",
      "dataset.atlas.composition differs in section order, section ids or counts",
      "dataset.atlas.lod_level differs (row order is a seeded sample prefix per level)",
      "schema_version is newer than the importer understands",
      "a cells.csv row count other than dataset.n_cells, or a cell_index column that is not 0..n_cells-1 in order",
    ];
  },

  // ---- availability --------------------------------------------------------
  // Never throws: a provider whose module was renamed reports as unavailable
  // rather than taking the panel down with it.
  availability(provider, ctx) {
    if (!ctx) return { ok: false, reason: "No dataset is open." };
    try {
      const a = provider.available ? provider.available(ctx) : true;
      if (a === true) return { ok: true };
      if (a && a.reason) return { ok: false, reason: String(a.reason) };
      return { ok: false, reason: "Not available for this dataset." };
    } catch (e) {
      return { ok: false, reason: "Unavailable (its module reported an error)." };
    }
  },

  detail(provider, ctx) {
    if (!ctx || !provider.detail) return "";
    try { return String(provider.detail(ctx) || ""); } catch (_) { return ""; }
  },

  // ---- sub-items -----------------------------------------------------------
  // A provider may expose INDEPENDENTLY selectable parts of itself — the
  // pathway provider is the first, with one entry per already-scored pathway.
  // Generic on purpose: pathway-shaped branches in the recipe, the builder,
  // the registry and the manifest would be four places that have to agree
  // forever.
  //
  // A provider without subItems() has none, and `null` sub-ids downstream means
  // "everything this provider has".
  subItems(provider, ctx) {
    if (provider.kind === "file") return [];
    if (!ctx || typeof provider.subItems !== "function") return [];
    try {
      const items = provider.subItems(ctx);
      return Array.isArray(items) ? items.filter(i => i && typeof i.id === "string") : [];
    } catch (_) { return []; }
  },

  // ---- outline (column metadata without a second source of truth) ----------
  // The builder needs column NAMES before anything is written, and the writer
  // needs the same names plus the values. Asking providers to declare their
  // columns twice — once for preview, once for real — is how a preview starts
  // lying. So there is one path: collect() runs, and its result is cached for
  // the current generation. Every collect() in this app is a read of state that
  // already exists (wrapping typed arrays, or one pass over a selection), so
  // caching it costs references, not copies.
  //
  // The cache is dropped whenever the session may have moved underneath it —
  // see invalidate(), called on dataset switch and before a build.
  _outline: new Map(),
  _generation: 0,

  invalidate() { this._outline.clear(); this._generation++; },

  _outlineKey(provider, subIds) {
    return provider.id + "|" + (Array.isArray(subIds) ? subIds.slice().sort().join(",") : "*");
  },

  outline(provider, ctx, subIds) {
    if (!ctx) return null;
    const key = this._outlineKey(provider, subIds);
    const hit = this._outline.get(key);
    if (hit) return hit;
    let payload = null;
    try { payload = provider.collect(ctx, { subIds: subIds || null }); }
    catch (e) { payload = { __error: e.message || String(e) }; }
    this._outline.set(key, payload);
    return payload;
  },

  // ---- data preview --------------------------------------------------------
  // The first N rows a file will really contain, in the recipe's column order
  // and under the recipe's names. REAL values only — the same collect()
  // payloads the writer uses, read through the same format(i). There is no
  // sample-data path and no second renderer: a preview that could differ from
  // the file would be worse than no preview.
  //
  // Returns { header, rows, totalRows, shown, empty, reason }. `empty` is true
  // when there is genuinely nothing to show (no columns, or a table with no
  // rows), and `reason` says which — the caller renders that rather than
  // inventing placeholder values.
  previewRows(recipe, fileId, ctx, limit) {
    const R = EXPORT_RECIPE;
    const n = Math.max(1, limit || 5);
    const planned = R.columnsFor(recipe, fileId);
    if (!planned.length) {
      return { header: [], rows: [], totalRows: 0, shown: 0, empty: true,
               reason: "No columns are selected for this file yet." };
    }

    if (fileId === R.CELLS_FILE) {
      // Resolve every planned column back to the live column object once.
      const byKey = new Map();
      for (const p of this.providers()) {
        if (p.kind !== "cells" || !R.isIncluded(recipe, p.id)) continue;
        if (!this.availability(p, ctx).ok) continue;
        const payload = this.outline(p, ctx, R.subIds(recipe, p.id));
        if (!payload || payload.__error) continue;
        for (const col of (payload.columns || [])) byKey.set(R.key(p.id, col.name), col);
      }
      const cols = [];
      for (const c of planned) {
        const live = byKey.get(c.key);
        if (live) cols.push({ name: c.name, col: live });
      }
      if (!cols.length) {
        return { header: [], rows: [], totalRows: ctx.nCells, shown: 0, empty: true,
                 reason: "These columns are no longer available in this session." };
      }
      const shown = Math.min(n, ctx.nCells);
      const rows = [];
      for (let i = 0; i < shown; i++) {
        // cell_index first, exactly as the writer emits it.
        rows.push([String(i)].concat(cols.map(c => {
          try { return c.col.format(i); } catch (_) { return ""; }
        })));
      }
      return { header: ["cell_index"].concat(cols.map(c => c.name)),
               rows, totalRows: ctx.nCells, shown, empty: ctx.nCells === 0,
               reason: ctx.nCells === 0 ? "This dataset has no cells." : null };
    }

    // Result tables: rows come straight from the provider's payload.
    const provider = this.providers().find(p => R.fileIdFor(p) === fileId);
    if (!provider) {
      return { header: [], rows: [], totalRows: 0, shown: 0, empty: true,
               reason: "This file is no longer part of the export." };
    }
    const payload = this.outline(provider, ctx, R.subIds(recipe, provider.id));
    if (!payload || payload.__error) {
      return { header: [], rows: [], totalRows: 0, shown: 0, empty: true,
               reason: "This result could not be read from the session." };
    }
    const source = (payload.columns || []).map(String);
    const order = planned
      .map(c => ({ name: c.name, i: source.indexOf(String(c.key).split(R.SEP).slice(1).join(R.SEP)) }))
      .filter(c => c.i >= 0);
    const all = payload.rows || [];
    const shown = Math.min(n, all.length);
    const rows = [];
    for (let r = 0; r < shown; r++) {
      rows.push(order.map(c => { const v = all[r][c.i]; return v == null ? "" : String(v); }));
    }
    return { header: order.map(c => c.name), rows, totalRows: all.length, shown,
             empty: all.length === 0,
             reason: all.length === 0 ? "This result has no rows." : null };
  },

  // Lightweight view of a provider's columns: [{name, type, unit, categories,
  // subId}]. Empty for object providers and for anything that failed to read.
  outlineColumns(provider, ctx, subIds) {
    if (provider.kind === "object" || provider.kind === "file") return [];
    const payload = this.outline(provider, ctx, subIds);
    if (!payload || payload.__error) return [];
    if (provider.kind === "cells") {
      return (payload.columns || []).map(c => ({
        name: c.name, type: c.type || "float", unit: c.unit || null,
        categories: c.categories || null, subId: c.subId || null,
      }));
    }
    // Tables declare their columns as plain header strings.
    return (payload.columns || []).map(n => ({ name: String(n), type: "text" }));
  },

  // ---- assembly ------------------------------------------------------------
  // Runs the selected providers and returns { blob, filename, manifest }.
  // Throws a message meant to be shown verbatim if a safe export is impossible.
  // `input` is an export recipe (EXPORT_RECIPE) or a plain array of provider
  // ids, which is turned into a default recipe.
  async build(input, opts) {
    const A = EXPORT_ARCHIVE;
    const R = EXPORT_RECIPE;
    const ctx = this.ctx();
    if (!ctx) throw new Error("No dataset is open.");

    // Read providers fresh: a cache from before the user's last analysis would
    // preview one thing and write another.
    this.invalidate();

    let recipe;
    if (Array.isArray(input)) {
      const wanted = new Set(input);
      recipe = R.create(ctx, this);
      for (const id of Object.keys(recipe.providers)) {
        recipe.providers[id].include = wanted.has(id);
      }
      // An id that names nothing is a caller error, not a silent no-op.
      for (const id of wanted) {
        if (!recipe.providers[id]) {
          const p = this.providers().find(x => x.id === id);
          if (!p) throw new Error(`Unknown export item “${id}”.`);
          throw new Error(`“${p.label}” is no longer available: ${this.availability(p, ctx).reason}`);
        }
      }
    } else {
      recipe = input;
    }

    // The recipe is validated HERE, not only in the panel: a stale UI, a
    // scripted call or a race must not be able to write a file whose columns
    // collide or whose names are empty.
    const problems = R.validate(recipe, ctx, this);
    if (problems.length) throw new Error(problems[0].message);

    const chosen = this.providers().filter(p => R.isIncluded(recipe, p.id));
    if (!chosen.length) throw new Error("Nothing is selected.");

    // Identity is captured BEFORE anything is read, and checked again after —
    // a dataset switch mid-collection must never produce a file whose manifest
    // and columns come from two different datasets.
    const fp = this.fingerprint(ctx);
    const guard = this._guardToken(ctx);
    const now = new Date();

    const cellColumns = [];    // {name, provider, values, format, ...}
    const fields = [];         // manifest field records
    const objects = [];        // manifest object records
    const tables = [];         // manifest table records
    const entries = [];        // archive entries

    // Collected per-cell columns, by recipe key, so the writer can lay them out
    // in the user's order rather than in provider order.
    const byKey = new Map();

    for (const p of chosen) {
      const avail = this.availability(p, ctx);
      if (!avail.ok) throw new Error(`“${p.label}” is no longer available: ${avail.reason}`);
      const subIds = R.subIds(recipe, p.id);
      let payload;
      try { payload = p.collect(ctx, { subIds: subIds || null }); }
      catch (e) { throw new Error(`“${p.label}” could not be read: ${e.message}`); }
      if (!payload) throw new Error(`“${p.label}” returned nothing.`);
      // Checked per provider, not only at the end. A dataset switch part-way
      // through otherwise surfaces as whatever the NEXT provider notices —
      // "Pathway scores is no longer available" is true but names the symptom,
      // not the cause, and sends the user looking in the wrong place.
      this._assertSameDataset(guard, "The dataset changed while the export was being prepared.");

      if (p.kind === "cells") {
        for (const col of (payload.columns || [])) {
          // The hard invariant. A column of the wrong length would silently
          // shift every value against its cell, so the export stops.
          const len = col.values ? col.values.length : -1;
          if (len !== ctx.nCells) {
            throw new Error(
              `“${p.label}” produced ${len} values for ${ctx.nCells} cells. ` +
              `Nothing was exported — a partial column would be mis-assigned.`);
          }
          byKey.set(R.key(p.id, col.name), { col, provider: p, payload });
        }
      } else if (p.kind === "object") {
        // The path comes from the recipe, not from the provider id: a rename in
        // the sidebar has to be the same string the writer emits, or the
        // preview would be describing a file that is never produced.
        const path = R.pathFor(recipe, R.fileIdFor(p), this);
        const body = JSON.stringify(
          { schema: this.SCHEMA + ".object", schema_version: this.SCHEMA_VERSION,
            id: p.id, label: p.label, ...payload }, null, 2);
        entries.push({ name: path, chunks: [A.encodeText(body)] });
        objects.push({ id: p.id, label: p.label, path,
                       provenance: payload.provenance || null });
      } else if (p.kind === "file") {
        // Bytes, verbatim. The provider hands over a document it already holds;
        // nothing here re-encodes it, so what lands in the archive is byte-for-
        // byte the file the user already downloaded. Its provenance travels as
        // a JSON sibling rather than inside the PDF, where nothing could read
        // it.
        const path = R.pathFor(recipe, R.fileIdFor(p), this);
        const bytes = payload.bytes;
        if (!bytes || typeof bytes.length !== "number") {
          throw new Error(`“${p.label}” returned no document.`);
        }
        entries.push({ name: path, chunks: [bytes] });
        const sidecar = path.replace(/\.[^./]+$/, "") + ".json";
        entries.push({ name: sidecar, chunks: [A.encodeText(JSON.stringify(
          { schema: this.SCHEMA + ".figure", schema_version: this.SCHEMA_VERSION,
            id: p.id, label: p.label, document: path, ...(payload.provenance || {}) }, null, 2))] });
        objects.push({ id: p.id, label: p.label, path, bytes: bytes.length,
                       provenance_path: sidecar,
                       provenance: payload.provenance || null });
      } else if (p.kind === "table") {
        const fileId = R.fileIdFor(p);
        const path = R.pathFor(recipe, fileId, this);
        const source = (payload.columns || []).map(String);
        // Result tables honour the same rename/reorder model as cells.csv.
        // The recipe stores keys built from the ORIGINAL header, so a reorder
        // is resolved to source indices here and every row is permuted with
        // its header — a row that kept the old order under a new header is
        // exactly the silent corruption this indirection exists to prevent.
        const planned = R.columnsFor(recipe, fileId);
        // Every column removed by hand: the file is not written at all, which
        // is what the sidebar already promised (EXPORT_RECIPE.files skips it).
        // Without this the empty plan would fall through to "use the
        // provider's own order" below and write the whole table back.
        if (!planned.length && R.droppedFor(recipe, fileId).length) continue;
        const order = planned.length
          ? planned.map(c => ({ name: c.name, i: source.indexOf(String(c.key).split(R.SEP).slice(1).join(R.SEP)) }))
                   .filter(c => c.i >= 0)
          : source.map((n, i) => ({ name: n, i }));
        if (!order.length) throw new Error(`“${p.label}” would have no columns.`);
        const chunker = A.textChunker();
        chunker.push(A.csvRow(order.map(c => c.name)));
        for (const row of (payload.rows || [])) {
          chunker.push(A.csvRow(order.map(c => row[c.i])));
        }
        entries.push({ name: path, chunks: chunker.finish() });
        tables.push({ id: p.id, label: p.label, path,
                      columns: order.map(c => c.name),
                      original_columns: source,
                      n_rows: (payload.rows || []).length,
                      provenance: payload.provenance || null });
      }
    }

    // ---- the per-cell columns, in the recipe's order and under its names ----
    for (const planned of R.columnsFor(recipe, R.CELLS_FILE)) {
      const hit = byKey.get(planned.key);
      // A planned column with nothing behind it means the recipe and the
      // session have drifted apart. Refuse rather than quietly writing a
      // narrower table than the preview promised.
      if (!hit) {
        throw new Error(
          `“${planned.name}” is no longer available. Reopen Adjust to refresh the selection; nothing was exported.`);
      }
      const exportedName = String(planned.name).trim();
      cellColumns.push({ ...hit.col, name: exportedName, providerId: hit.provider.id });
      fields.push({
        name: exportedName,
        original_name: hit.col.name,
        renamed: exportedName !== hit.col.name,
        source: hit.provider.id,
        sub_id: hit.col.subId || null,
        group: hit.provider.group,
        type: hit.col.type,
        unit: hit.col.unit || null,
        categories: hit.col.categories || null,
        missing_representation: "empty field",
        provenance: hit.payload.provenance || null,
      });
    }

    // The per-cell table. Built in row chunks so a million-cell export never
    // materialises as one string, and written strictly in cell_index order.
    if (cellColumns.length) {
      entries.unshift({
        name: R.pathFor(recipe, R.CELLS_FILE, this),
        chunks: await this._cellsCsv(ctx, cellColumns, opts && opts.onProgress),
      });
    }

    this._assertSameDataset(guard, "The dataset changed while the export was being prepared.");

    const manifest = {
      schema: this.SCHEMA,
      schema_version: this.SCHEMA_VERSION,
      created_utc: now.toISOString(),
      producer: {
        app: "PointillViz",
        // No build stamp is injected into the frontend, so claiming a version
        // would be a guess. Said plainly rather than filled with a placeholder.
        version: null,
        version_note: "The frontend carries no build identifier; record the commit separately if you need it.",
        user_agent: (typeof navigator !== "undefined" && navigator.userAgent) || null,
      },
      dataset: fp,
      cell_index: {
        basis: "zero-based row number in the dataset's cells.bin, in dataset order",
        zero_based: true,
        n_cells: ctx.nCells,
        note: "PointillViz keeps no original obs identifier; row order is the only cell identity that exists. "
            + "It is valid ONLY against the dataset state described by `dataset`.",
      },
      contents: {
        cells: cellColumns.length ? { path: "cells.csv", n_rows: ctx.nCells, fields } : null,
        objects,
        tables,
      },
      import_must_reject_if: this.rejectionRules(),
      not_included: this.knownGaps(),
    };
    const dl = R.archive(recipe, ctx, this);
    const metaPath = (id, fallback) => {
      const e = dl.entries.find(x => x.fileId === id);
      return e ? e.path : fallback;
    };
    manifest.download = {
      kind: dl.kind, name: dl.name,
      files: dl.entries.map(e => ({ path: e.path, what: e.label })),
    };
    entries.unshift({ name: metaPath("__manifest", "manifest.json"),
                      chunks: [A.encodeText(JSON.stringify(manifest, null, 2))] });
    entries.push({ name: metaPath("__readme", "README.txt"),
                   chunks: [A.encodeText(this._readme(manifest))] });

    const blob = await A.zip(entries, { date: now, deflate: !(opts && opts.noDeflate) });
    this._assertSameDataset(guard, "The dataset changed before the file could be written.");

    // Exactly the name the sidebar showed. No timestamp is appended: a
    // download whose name the user cannot predict from the preview would
    // defeat the point of previewing it, and browsers already disambiguate a
    // repeated name themselves.
    const filename = dl.name;

    return { blob, filename, manifest };
  },

  // Row-major CSV over the selected columns. No column is ever copied: each
  // provider's own typed array is read in place through its format(i), and the
  // only per-row allocation is the single `cell` array reused for every row.
  // Rows are written strictly 0..n-1, so the file's order IS the cell index.
  //
  // YIELDS TO THE EVENT LOOP every YIELD_ROWS rows. Formatting a million rows
  // takes seconds, and doing it in one synchronous burst would freeze the
  // whole viewer — including the panel that is supposed to be reporting
  // progress. The cost of the yield is a few dozen macrotasks over the run.
  YIELD_ROWS: 100000,

  async _cellsCsv(ctx, columns, onProgress) {
    const A = EXPORT_ARCHIVE;
    const n = ctx.nCells;
    const nCols = columns.length;
    const chunker = A.textChunker();
    chunker.push(A.csvRow(["cell_index"].concat(columns.map(c => c.name))));
    const cell = new Array(nCols + 1);
    for (let i = 0; i < n; i++) {
      cell[0] = i;
      for (let k = 0; k < nCols; k++) cell[k + 1] = columns[k].format(i);
      chunker.push(A.csvRow(cell));
      if (i > 0 && i % this.YIELD_ROWS === 0) {
        if (onProgress) onProgress(i, n);
        await new Promise(r => setTimeout(r, 0));
      }
    }
    if (onProgress) onProgress(n, n);
    return chunker.finish();
  },

  // Identity guard. Cheap to take, cheap to compare, and it covers the two
  // things that actually invalidate an in-flight export: a different dataset,
  // and an atlas recomposition (which reshuffles the cell index space).
  _guardToken(ctx) {
    return JSON.stringify([
      ctx.meta.name, ctx.meta.n_cells,
      this._atlasActive(), this._atlasActive() ? (ATLAS.version ?? null) : null,
    ]);
  },
  _assertSameDataset(token, message) {
    const ctx = this.ctx();
    if (!ctx || this._guardToken(ctx) !== token) throw new Error(message + " Nothing was downloaded.");
  },

  // Honest about the edges, in the file itself.
  knownGaps() {
    return [
      "Gene expression values. The browser holds at most 32 gene vectors in an "
      + "LRU cache and the pathway pool evicts under a byte budget, so a gene "
      + "column could not be produced without re-fetching — which this stage does not do.",
      "Differential-expression per-cell values (/api/diffexp_values). They exist "
      + "only for the genes currently chipped in the panel and only over the two "
      + "compared groups, never as a full per-cell column.",
      "Alluvial cross-tabulations and the colocalization neighbourhood preview.",
      "Any import, restore or write-back path. This build only reads.",
    ];
  },

  _readme(m) {
    const lines = [
      "PointillViz export",
      "==================",
      "",
      `Dataset : ${m.dataset.name}${m.dataset.title ? "  (" + m.dataset.title + ")" : ""}`,
      `Cells   : ${m.cell_index.n_cells}`,
      `Created : ${m.created_utc}`,
      `Schema  : ${m.schema} v${m.schema_version}`,
      "",
      "CELL IDENTITY",
      "-------------",
      m.cell_index.note,
      "",
      "cells.csv is written in cell_index order: row k is cell_index k, with no",
      "gaps and no reordering. Do not sort the file if you intend to re-align it.",
      "An empty field means 'no value here' — never zero.",
      "",
      "FILES",
      "-----",
    ];
    if (m.contents.cells) {
      lines.push(`  cells.csv                 ${m.contents.cells.n_rows} rows, `
               + `${m.contents.cells.fields.length + 1} columns`);
    }
    for (const o of m.contents.objects) lines.push(`  ${o.path.padEnd(26)}${o.label}`);
    for (const t of m.contents.tables) lines.push(`  ${t.path.padEnd(26)}${t.label} (${t.n_rows} rows)`);
    lines.push("  manifest.json             identity, provenance and per-field metadata");
    lines.push("");
    lines.push("A later import must refuse this file if any of these differ:");
    for (const r of m.import_must_reject_if) lines.push(`  - ${r}`);
    lines.push("");
    lines.push("NOT INCLUDED");
    lines.push("------------");
    for (const g of m.not_included) lines.push(`  - ${g}`);
    lines.push("");
    return lines.join("\n");
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = EXPORT_REGISTRY;
