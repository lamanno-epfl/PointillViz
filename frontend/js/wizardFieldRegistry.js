// PointillViz — wizard field details: field metadata registry.
//
// Data-driven on purpose: wizardFieldDetails.js is a generic engine (expand/
// collapse a field in place, rendering, apply-back-to-DOM, and deciding which
// of the expanded field's sections — What should I choose? / Why did
// PointillViz suggest this? / How will this be used? / Compare available
// options, or a field's own override section — to show at all) that knows
// nothing about any specific field. Everything
// field-specific — what it means, how its current value was detected, and
// what its real candidates are — lives here as plain data plus small pure
// functions.
//
// Structured visibility contract (read by wizardFieldDetails.js's _render):
//   - detect(intro, current, rec, manual) returns `null` when there is no
//     truthful automatic-detection evidence for the CURRENT state — no rule,
//     a manual override, or a value that no longer matches what the rule
//     would pick — and only ever a real {summary, technical} otherwise.
//     Never a "no rule applies" placeholder string; returning null IS the
//     signal, and the engine hides the whole section on it.
//   - purpose (+ optional mistake) is shown as "What should I choose?"
//     guidance whenever present and non-empty; every field below has
//     genuine, field-specific text — none is generic filler kept "just to
//     have something". mistake renders as its own emphasized "Avoid:" line.
//   - ifUnsure is advice on how to compare, so it renders as the "If
//     unsure:" note at the top of "Compare available options" — only when
//     that section exists (it never creates one). Write it for that place
//     ("… below"), never "open Compare available options" (see
//     WIZ_FIELD_DETAILS._render / _unsureHtml).
//   - usage is shown as "How will this be used?" — the field's downstream
//     effect on PointillViz itself (what reads this value, which views/
//     exports it drives) — kept strictly separate from purpose/mistake
//     (which help the user CHOOSE) and from detect (which explains where
//     the CURRENT value came from). Never duplicated across sections.
//   - purpose/ifUnsure/mistake/usage may each be a plain string, an array of
//     lines (rendered with real <br> breaks, e.g. a two-sentence detection
//     explanation), OR a function `(intro, current, ctx) => string|array|
//     null` for text that must reflect live selections elsewhere in the
//     form (e.g. Units' guidance names the actually-selected Mode/obsm key).
//     A function returning null/empty hides that specific line/section.
//   - override(intro, current, ctx) is the rare escape hatch for a field
//     whose current STATE makes the whole detect/choose/usage/compare
//     grouping inapplicable (e.g. Units while Mode is Non-spatial — there is
//     no unit to detect, choose, or compare). Returning a real
//     {title, body} REPLACES all regular sections with one; returning
//     null falls through to the normal normal rendering.
//   - candidates(intro, ctx) still returns every real candidate; the engine
//     itself decides whether that list amounts to a "meaningful alternative"
//     worth a whole section (see WIZ_FIELD_DETAILS._hasMeaningfulAlternatives) —
//     no field needs its own visibility flag for this.
//   - `multi: true` marks a checklist field (any candidate is independently
//     addable/removable — there is no single "current value" to compare
//     alternatives against).
//   - compareRenderer(intro, current, ctx) is the escape hatch for a field
//     whose "Compare available options" section is not a set of selectable
//     ALTERNATIVES at all (e.g. Units' read-only overview of the whole
//     `.uns` metadata container — every key is real, already-committed
//     data, not a candidate to switch to). When present it fully replaces
//     the default candidate list with its own HTML (which must escape
//     everything itself — nothing downstream re-escapes it); returning a
//     falsy value hides the section. candidates() may still be defined on the
//     same field purely so the engine's existing manual/recommended
//     tracking (WIZ_FIELD_DETAILS._noteManualIfChanged) keeps working — that
//     list is never rendered as candidates once compareRenderer exists.
//
// Detection text is composed only from facts already present in
// WIZARD.introspection (backend/introspect.py) or in the DOM the existing
// wizard.js already built (its <option> lists, its checkbox rows) — nothing
// here fabricates a number or a rule that doesn't exist in that code.

// ---- generic helpers, shared by many field descriptors ---------------------

function _wizSelectValue(id) { const el = document.getElementById(id); return el ? el.value : ""; }
function _wizTextValue(id) { const el = document.getElementById(id); return el ? el.value : ""; }
function _wizApplySelect(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  el.value = value;
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
function _wizApplyText(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  el.value = value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
}
// Candidates straight from a <select>'s own <option> list — whatever
// fillSelect() in wizard.js already populated. Never a second source.
function _wizOptionsOf(id) {
  const el = document.getElementById(id);
  if (!el) return [];
  return Array.from(el.options).map(o => ({ value: o.value, label: o.textContent }));
}
function _wizChecklistRows(listId) {
  const host = document.getElementById(listId);
  if (!host) return [];
  return Array.from(host.querySelectorAll(".cb-row"));
}
function _wizApplyChecklistToggle(listId, value) {
  const rows = _wizChecklistRows(listId);
  const row = rows.find(r => r.dataset.value === value);
  const cb = row && row.querySelector('input[type="checkbox"]');
  if (cb) cb.click();   // real click: toggles either way, fires "change" like a user would
}

function _wizObsm(intro, name) { return (intro.obsm || []).find(o => o.name === name); }
function _wizObs(intro, name) { return (intro.obs || []).find(o => o.name === name); }
function _wizLayer(intro, name) { return (intro.layers || []).find(l => l.name === name); }

// A candidate value like "X" or "layers/raw_counts" resolves to X's own
// descriptor or one specific layer's — the same resolution wizard.js's
// buildSchema() already relies on for genes.source.
function _wizGeneSourceDesc(intro, sourceValue) {
  if (sourceValue === "X") return intro.X;
  const m = /^layers\/(.+)$/.exec(sourceValue || "");
  return m ? _wizLayer(intro, m[1]) : null;
}

// Multi-file availability badges. `has(intro, name)` decides whether a given
// per-file introspection has the candidate at all.
function _wizFileAvailability(sections, name, has) {
  if (!sections || sections.length <= 1) return null;
  const total = sections.length;
  let present = 0;
  for (const s of sections) { if (s.intro && has(s.intro, name)) present++; }
  if (present === total) return [{ label: "Available in all files", ok: true }];
  if (present === 0) return [{ label: "Missing in all files", ok: false }];
  return [{ label: `Missing in ${total - present} of ${total} files`, ok: false }];
}

// ---- `.uns` metadata overview (read-only compare card of Units; see its
// compareRenderer) ---------------------------------------------------------
// Single source of truth for "the real value of ONE top-level `.uns` key
// for one file". Prefers the bounded, type-tagged `uns_preview`
// (backend/introspect.py's `_summarize_uns_preview`) and falls back to the
// flat `uns_scalars` map for an introspection payload without
// `uns_preview` — never two independent detection rules for the same key.
function _wizUnsScalarValue(intro, key) {
  if (!intro) return null;
  const fromPreview = (intro.uns_preview || []).find(e => e.name === key);
  if (fromPreview && fromPreview.kind === "scalar" && fromPreview.preview != null && fromPreview.preview !== "") {
    return fromPreview.preview;
  }
  return (intro.uns_scalars || {})[key] || null;
}

// Units' own single-key convenience — a thin wrapper for its
// detect()/candidates().
function _wizDetectedSpatialUnits(intro) { return _wizUnsScalarValue(intro, "spatial_units"); }

// Every real top-level `.uns` key for one file, as {name, kind, preview}.
// Prefers the bounded `uns_preview` (every kind: scalar/list/dict/array);
// falls back to wrapping the flat `uns_scalars` map as plain scalars for a
// payload without `uns_preview` — the smallest safe structure that still
// lets the table render something real instead of nothing.
function _wizUnsRows(intro) {
  if (!intro) return [];
  if (Array.isArray(intro.uns_preview)) return intro.uns_preview;
  return Object.entries(intro.uns_scalars || {}).map(([name, v]) => ({ name, kind: "scalar", preview: v }));
}

// A key NAME that merely contains "unit"/"spatial"/"coord" — a hint worth
// surfacing, never a second detection rule: it never changes what value
// Units actually uses, and is never auto-selected or auto-copied anywhere.
function _wizMaybeUnitKey(name) {
  const n = String(name || "").toLowerCase();
  return n !== "spatial_units" && (n.includes("unit") || n.includes("spatial") || n.includes("coord"));
}

// Turns one bounded preview entry into a real, type-appropriate {value,
// type} pair — never a fabricated chart, and never sending/rendering an
// unbounded payload (the backend preview itself is already bounded; this
// only ever further truncates the DISPLAYED head, it never re-expands it).
function _wizUnsValueType(entry) {
  const kind = entry && entry.kind;
  const p = entry && entry.preview;
  if (kind === "scalar") {
    if (p == null || p === "") return { value: "—", type: "empty" };
    if (typeof p === "boolean") return { value: p ? "true" : "false", type: "boolean" };
    if (typeof p === "number") return { value: fmtNum(p), type: "number" };
    return { value: String(p), type: "string" };
  }
  if (kind === "list") {
    const items = (p && p.items) || [];
    const n = p && p.n_items != null ? p.n_items : items.length;
    const head = items.slice(0, 8).map(v => String(v)).join(", ");
    const more = n > items.length ? ` (+${n - items.length} more)` : "";
    return { value: n ? `${head}${more}` : "—", type: `list · ${fmtNum(n)} item${n === 1 ? "" : "s"}` };
  }
  if (kind === "dict") {
    const keys = (p && p.keys) || [];
    const n = p && p.n_keys != null ? p.n_keys : keys.length;
    const head = keys.slice(0, 8).map(k => String(k)).join(", ");
    const more = n > keys.length ? ` (+${n - keys.length} more)` : "";
    return { value: n ? `{ ${head}${more} }` : "{ }", type: `dict · ${fmtNum(n)} key${n === 1 ? "" : "s"}` };
  }
  if (kind === "array") {
    const shape = (p && p.shape) || [];
    const dtype = p && p.dtype;
    return { value: `shape ${shape.length ? shape.join("×") : "?"}${dtype ? `, dtype ${dtype}` : ""}`, type: "array" };
  }
  return { value: "Preview unavailable", type: (p && p.type) || "unsupported" };
}

// `opts.highlightKey` (default "spatial_units") is the ONE key this
// particular field cares about. `opts.flagMaybeUnit` (default true) is
// Units-specific — a key whose NAME merely contains "unit"/"spatial"/"coord"
// is worth a subtle callout there; pass `flagMaybeUnit: false` to suppress it.
function _wizUnsRowHtml(entry, opts) {
  opts = opts || {};
  const highlightKey = opts.highlightKey || "spatial_units";
  const flagMaybeUnit = opts.flagMaybeUnit !== false;
  const { value, type } = _wizUnsValueType(entry);
  const isDetected = entry.name === highlightKey;
  const isMaybeUnit = flagMaybeUnit && !isDetected && _wizMaybeUnitKey(entry.name);
  const rowClass = isDetected ? "wiz-uns-row--detected" : (isMaybeUnit ? "wiz-uns-row--maybe" : "");
  return `<tr${rowClass ? ` class="${rowClass}"` : ""}>
    <td class="wiz-uns-key">${escapeHtml(entry.name)}${isMaybeUnit ? ` <span class="wiz-uns-flag">possible unit metadata</span>` : ""}</td>
    <td class="wiz-uns-value" title="${escapeAttr(value)}">${escapeHtml(value)}</td>
    <td class="wiz-uns-type">${escapeHtml(type)}</td>
  </tr>`;
}

function _wizUnsTableHtml(rows, opts) {
  if (!rows.length) return `<p class="wiz-opt-summary">No top-level metadata were found in \`.uns\`.</p>`;
  return `<table class="wiz-uns-table" aria-label="Top-level .uns metadata">
    <thead><tr><th>Key</th><th>Value</th><th>Type</th></tr></thead>
    <tbody>${rows.map(r => _wizUnsRowHtml(r, opts)).join("")}</tbody>
  </table>`;
}

// One entry per uploaded file, primary included exactly once. `ctx.sections`
// (== WIZARD.sections), when non-empty, ALREADY includes the primary file at
// index 0 (WIZARD.sections[0].intro is the very same object as `intro` —
// see wizard.js's _introspectAll); iterating it AND separately adding
// `intro` again would double-list the primary file, so this only ever adds
// `intro` itself as a fallback for the single-file case, where
// `WIZARD.sections` stays empty.
function _wizUnsFiles(intro, ctx) {
  const sections = (ctx && ctx.sections) || [];
  if (sections.length) {
    return sections.filter(s => s.intro).map(s => ({ label: s.filename || s.section_id || "file", intro: s.intro }));
  }
  return [{ label: (WIZARD.upload && WIZARD.upload.filename) || "this file", intro }];
}

// Builds the whole read-only `.uns` overview: one labeled table per real
// uploaded file (see _wizUnsFiles — the primary file is counted exactly
// once), plus a visible conflict warning whenever files disagree on
// `opts.highlightKey`'s own value. Used by Units (`highlightKey:
// "spatial_units"`, the default) — ONE renderer, never a second `.uns`-table
// implementation per field.
function _wizUnsMetadataHtml(intro, ctx, opts) {
  opts = opts || {};
  const highlightKey = opts.highlightKey || "spatial_units";
  const files = _wizUnsFiles(intro, ctx);
  let conflictHtml = "";
  if (files.length > 1) {
    const values = new Map();
    files.forEach(f => {
      const u = _wizUnsScalarValue(f.intro, highlightKey);
      if (u == null) return;
      if (!values.has(u)) values.set(u, []);
      values.get(u).push(f.label);
    });
    if (values.size > 1) {
      const parts = Array.from(values.entries()).map(([v, labels]) =>
        `\`"${escapeHtml(v)}"\` (${labels.map(l => escapeHtml(l)).join(", ")})`);
      conflictHtml = `<p class="wiz-opt-warn">The uploaded files disagree on \`.uns["${escapeHtml(highlightKey)}"]\`: ${parts.join(" vs. ")}. Review each file's \`.uns\` metadata below before converting.</p>`;
    }
  }
  const tablesHtml = files.map(f => {
    const heading = files.length > 1 ? `<p class="wiz-opt-why"><b>${escapeHtml(f.label)}</b></p>` : "";
    return `<div class="wiz-uns-file">${heading}${_wizUnsTableHtml(_wizUnsRows(f.intro), opts)}</div>`;
  }).join("");
  return conflictHtml + tablesHtml;
}

// True when at least one uploaded file has ANY real top-level `.uns` key —
// the shared gate for "only show COMPARE AVAILABLE OPTIONS when real `.uns`
// preview data exists" (Provenance's own, stricter rule; Units always shows
// the card in spatial mode, even to display its own empty-state sentence,
// so Units does not call this).
function _wizUnsHasAnyData(intro, ctx) {
  return _wizUnsFiles(intro, ctx).some(f => _wizUnsRows(f.intro).length > 0);
}

function _wizPct(n) { return `${(n * 100).toFixed(1)}%`; }

// Which real embedding-name keyword a matrix name contains — cosmetic only
// (it never changes a classification decision, which always comes from
// intro.spatial_candidates/embedding_candidates), just lets the Coordinate
// system field's detection sentence name the SPECIFIC kind of embedding
// instead of a generic "an embedding" every time.
function _wizEmbeddingNameLabel(name) {
  const n = (name || "").toLowerCase();
  if (n.includes("umap")) return "UMAP";
  if (n.includes("tsne")) return "t-SNE";
  if (n.includes("pca")) return "PCA";
  if (n.includes("embed")) return "embedding";
  return null;
}

// The real obsm key the converter will ACTUALLY read while Non-spatial is
// selected — never `map-spatial-key` itself (see backend/convert.py's own
// `else:` branch): the first checked row in the Embeddings checklist, the
// same DOM order buildSchema() itself walks to build `schema.embeddings`.
function _wizFirstCheckedEmbeddingKey() {
  const host = document.getElementById("embedding-list");
  if (!host) return null;
  const cb = Array.from(host.querySelectorAll("input[data-emb]")).find(c => c.checked);
  return cb ? cb.dataset.emb : null;
}

// Same set (same values, any order) — used to tell "still exactly what the
// automatic rule ticked" from "the user has since added/removed something",
// for a multi-select field's detection-evidence visibility.
function _wizSameSet(a, b) {
  if (a.length !== b.length) return false;
  const sb = new Set(b);
  return a.every(x => sb.has(x));
}

// ---- shared preview builders -----------------------------------------------
// One place each preview "kind" is turned into a candidate-ready object, so
// every field that has, say, a categorical column reads it identically.

function _catPreview(d) {
  if (!d || !d.preview || d.preview.kind !== "categories") return null;
  // introspect.py computes `looks_like_colors` on the COLUMN descriptor
  // itself (it's cheap there — distinct values only — and other callers,
  // e.g. the niche auto-tick exclusion, need it independent of any preview),
  // not inside `preview` — carry it along so the field details' color-swatch
  // rendering (see wizardFieldDetails.js's _categoriesPreviewHtml) actually
  // sees it instead of always finding it undefined.
  return d.looks_like_colors ? { ...d.preview, looks_like_colors: true } : d.preview;
}
function _numPreview(d) {
  if (!d || !d.preview || d.preview.kind !== "values") return null;
  return d.preview;
}
function _pointsPreview(d) {
  if (!d || !d.preview || d.preview.kind !== "points") return null;
  return d.preview;
}
function _matrixPreview(d) {
  if (!d || !d.preview) return null;
  if (d.preview.kind === "matrix") return d.preview;
  if (d.preview.head) return { kind: "matrix", head: d.preview.head, stats: d.preview };
  return null;
}


// ---- helpers for the hierarchy, modality and transcripts fields — each
// reads only what wizard.js itself built or holds ---------------------------

// Ticked values of a hierarchy checklist (wizard.js fillCtHierarchyList /
// fillNicheHierarchyList build these rows; nothing here re-derives them).
function _wizHierTicked(listId) {
  return _wizChecklistRows(listId).filter(r => r.querySelector("input").checked).map(r => r.dataset.value);
}
function _wizHierCandidates(listId, intro, ctx, why) {
  const ticked = new Set(_wizHierTicked(listId));
  return _wizChecklistRows(listId).map(row => {
    const name = row.dataset.value;
    const d = _wizObs(intro, name);
    const cb = row.querySelector("input");
    return {
      value: name, label: name, selected: ticked.has(name),
      // Disabled only while the level limit is reached (wizard.js
      // onHierarchyChange); a ticked row always stays removable.
      disabled: !!(cb && cb.disabled && !cb.checked),
      preview: _catPreview(d),
      summary: d ? `${d.cardinality} categories` : undefined,
      availableBecause: why(name, d),
      fileAvailability: _wizFileAvailability(ctx.sections, name, (i, n) => (i.obs || []).some(o => o.name === n)),
    };
  });
}

// Modalities: one row per introspect() modality candidate (wizard.js
// fillModalitiesUI); ticked = the row's own "include" checkbox.
function _wizModalityRow(source) {
  return document.querySelector(`#modalities-list .mod-row[data-source="${CSS.escape(String(source))}"]`);
}
function _wizModalitiesTicked() {
  return Array.from(document.querySelectorAll("#modalities-list .mod-row[data-source]"))
    .filter(r => { const cb = r.querySelector(".mod-include"); return cb && cb.checked; })
    .map(r => r.dataset.source);
}
function _wizModalityPreview(intro, source) {
  const m = /^obsm\/(.+)$/.exec(source);
  if (m) return _matrixPreview(_wizObsm(intro, m[1]));
  if (source === "X") return _numPreview(intro.X);
  const l = /^layers\/(.+)$/.exec(source);
  return l ? _numPreview(_wizLayer(intro, l[1])) : null;
}

// Transcripts: the table wizard.js inspected (/api/introspect_table), if any.
const WIZ_TX_ROLES = [["x", "x"], ["y", "y"], ["gene", "gene"], ["qv", "quality (QV)"], ["cell_id", "cell id"]];
const WIZ_TX_VENDORS = { xenium: "Xenium", merscope: "MERSCOPE", cosmx: "CosMx" };
function _wizTxInfo() {
  return (typeof WIZARD !== "undefined" && WIZARD.transcripts && WIZARD.transcripts.info) || null;
}
function _wizTxMapping() {
  const out = {};
  for (const [role] of WIZ_TX_ROLES) out[role] = _wizSelectValue(`tx-col-${role}`);
  return out;
}
// How PointillViz sorts .obs columns into categorical and continuous — the
// "How does PointillViz decide?" panel of every field that lists categorical
// columns. One { term, text } per rule (see _detectHtml).
const WIZ_CATEGORICAL_RULE = [
  { term: "Categories or yes/no", text: "A column stored as categories, or as true/false, is always categorical." },
  { term: "Text", text: "A text column is categorical when it has at most 256 different values." },
  { term: "Whole numbers", text: "A whole-number column is categorical when it has at most 256 different values, and no more than 50 or 1% of all cells, whichever is larger." },
  { term: "Everything else", text: "Other number columns are continuous; text columns with more different values are not offered. Empty cells are not counted as a value." },
];

// The embedding keyword backend/introspect.py matched in an .obsm name
// (umap, tsne, pca or embed), or "" for an ambiguous name.
// A modality source as the table shows it (.X, .raw.X, obsm/ADT, layers/counts).
function _wizModalityLabel(source) {
  return source === "X" ? ".X" : source === "raw" ? ".raw.X" : source;
}

function _wizEmbeddingKeyword(name) {
  const n = String(name || "").toLowerCase();
  return ["umap", "tsne", "pca", "embed"].find(t => n.includes(t)) || "";
}

// ---- field descriptors -------------------------------------------------
const FIELD_REGISTRY = [
  // ---- General information ----------------------------------------------
  {
    id: "map-title", sectionLabel: "Dataset information", label: "Title", kind: "text",
    look: false,          // from the file name, not from the file's content
    purpose: "Choose a clear, human-readable title for the dataset. Changing the suggested title is recommended to improve readability. Spaces and punctuation are allowed.",
    usage: "The Title is shown on the Home specimen cards, in the dataset chooser, Quality Control, the Spatial Data Explorer header, exports, and reports.",
    getCurrent() { return _wizTextValue("map-title"); },
    detect(intro, current, rec, manual) {
      if (manual || !rec || String(rec.value) !== String(current)) return null;
      const fn = ((WIZARD.upload && WIZARD.upload.filename) || "").replace(/\.(h5ad|zarr)$/i, "");
      if (!fn) return null;
      return { summary: [`This name was automatically suggested based on your uploaded filename: "${fn}".`] };
    },
    candidates() {
      const fn = ((WIZARD.upload && WIZARD.upload.filename) || "dataset").replace(/\.(h5ad|zarr)$/i, "");
      const current = this.getCurrent();
      return [{ value: fn, label: fn, selected: current === fn, recommended: true,
        availableBecause: "The uploaded file name." }];
    },
    applyCandidate(c) { _wizApplyText("map-title", c.value); },
  },

  // Organism, Tissue and Modality are one field with one (i) and one
  // "What should I choose?" text. The three text controls keep their ids and
  // values; only the information is shared.
  {
    id: "map-general-metadata", sectionLabel: "Dataset information", label: "Organism, tissue and modality", kind: "text",
    watch: ["map-organism", "map-tissue", "map-modality"],
    look: false,          // they are written here, not read from the file
    purpose: "Write what describes your data: its organism, tissue and modality. All three start empty, and any of them can stay empty.",
    purposeMore: "Write them the way a colleague would search for them, for example `Mus musculus` or `mouse`, `embryo` or `brain`, `Xenium` or `Spatial transcriptomics`.\nIf you uploaded several files, the values describe all of them together.",
    usage: "They appear together as one line under the Title on your Home specimen card (organism · tissue · modality), the Modality also in the dataset table, and the Home search finds a dataset by any of the three.\nThey are stored with the dataset and do not change the data or any analysis.",
    getCurrent() { return JSON.stringify(["map-organism", "map-tissue", "map-modality"].map(_wizTextValue)); },
    // Nothing fills them, whatever the file's .uns says: nothing to explain.
    detect() { return null; },
    candidates() { return []; },
    applyCandidate() {},
  },

  // ---- Spatial scene -------------------------------------------------------
  // Coordinates (`map-spatial-key`) and Interpretation (`map-spatial-mode`)
  // describe ONE decision — which matrix, read as what — and are combined
  // into a single "Coordinate system" field / field-details item. Both controls
  // keep their original ids and serialized values; wizard.js's own
  // syncCoordinateInterpretation() (wired on #map-spatial-key's "change")
  // is the ONE place that keeps them mutually consistent, reused here via
  // wizClassifyObsmForCoordinates()/wizRecommendedInterpretationFor()/
  // wizInterpretationValidity() (wizard.js) — never a second, independently
  // invented recommendation or validity rule.
  {
    id: "map-coordinate-system", sectionLabel: "Coordinates and views", label: "Space", kind: "select",
    watch: ["map-spatial-key", "map-spatial-mode"],
    purpose: "First choose the matrix containing the coordinates you want to display.\nThen choose what those coordinates represent.\n\n- **2D spatial:** physical X/Y tissue coordinates stored in exactly two columns.\n- **3D spatial:** physical X/Y/Z coordinates stored in exactly three columns.\n- **Non-spatial:** an embedding such as UMAP.",
    mistake: "Treating UMAP, PCA, or another embedding as physical tissue coordinates.",
    ifUnsure: "A two-column matrix can represent either spatial coordinates or an embedding.\nReview its name, dimensions, and preview below.",
    // Four cases, one per interpretation state: 2D, 3D, Non-spatial with /
    // without a ticked embedding.
    usage(intro, current) {
      const mode = _wizSelectValue("map-spatial-mode");
      const DET = "The selected interpretation determines which views, tabs, and tools are available.";
      if (mode === "2d") {
        return `PointillViz will use \`obsm["${current}"]\` to position cells in the main viewer. ${DET} With 2D spatial, PointillViz treats X/Y as physical tissue coordinates and can enable 2D-only features such as Distance Gradient, Expression Landscape, tissue images, cell polygons, and transcripts when the required data are available.`;
      }
      if (mode === "3d") {
        return `PointillViz will use \`obsm["${current}"]\` to position cells in the main viewer. ${DET} With 3D spatial, PointillViz renders cells as an X/Y/Z volume and enables the 3D-only Slab and Sections tabs for filtering the volume and generating 2D section series.`;
      }
      // Non-spatial never reads map-spatial-key at all — see
      // backend/convert.py's own `else:` branch, which instead synthesizes
      // positions from the FIRST checked row in the Embeddings checklist
      // (or a zero-filled placeholder if none is checked). Naming the real
      // matrix PointillViz will actually use here, never the one still
      // shown under Coordinates, which this mode ignores.
      const embKey = _wizFirstCheckedEmbeddingKey();
      if (embKey) {
        return `PointillViz will use \`obsm["${embKey}"]\`—the first selected embedding below—to position cells in the main viewer, rather than the matrix selected under Coordinates. ${DET} With Non-spatial, the embedding shows relative similarity between cells rather than physical tissue positions; annotation and expression views remain available, but scale bars and tools requiring physical coordinates or distances are not available.`;
      }
      return `No embedding is currently selected below, so PointillViz will position every cell at a single fixed point until one is selected. ${DET} With Non-spatial, an embedding such as UMAP or t-SNE is needed for a meaningful main-view layout; annotation and expression data can still be imported, but tools requiring physical coordinates or distances are not available.`;
    },
    getCurrent() { return _wizSelectValue("map-spatial-key"); },
    // `rec` is the candidate flagged `recommended: true` below — the same
    // key wizard.js's own fillMapUI() defaults Coordinates to. The
    // Interpretation must ALSO match that key's own recommended
    // interpretation for the claim "PointillViz suggested X" to be true;
    // if the user changed either control away from that pairing, or the
    // matrix is genuinely ambiguous/unsupported (no confident pick at all
    // — see wizRecommendedInterpretationFor()), this says so honestly
    // instead of manufacturing certainty, rather than just hiding the card.
    detect(intro, current, rec, manual) {
      if (manual || !rec || String(rec.value) !== String(current)) return null;
      const desc = _wizObsm(intro, current);
      if (!desc) return null;
      const mode = _wizSelectValue("map-spatial-mode");
      const cls = wizClassifyObsmForCoordinates(desc, intro);
      const recMode = wizRecommendedInterpretationFor(desc, intro);

      const obsmAll = intro.obsm || [];
      const matrixLines = obsmAll.length
        ? [{ term: "In your file", text: obsmAll.map(o => `\`${o.name}\` (${fmtNum(o.shape[1])} columns)`).join(", ") }]
        : [{ term: "In your file", text: "No matrices in `.obsm`." }];
      const rule = [
        { term: "Name", text: "A name containing `spatial` or `coord` points to coordinates in the tissue; `umap`, `pca`, `tsne` or `embed` points to an embedding." },
        { term: "Columns", text: "Two columns can be 2D, three columns 3D. More than three columns cannot be drawn directly." },
        { term: "Unclear", text: "When the name says neither, PointillViz does not guess — please choose yourself." },
      ];

      const examined = "PointillViz examined all matrices stored in `.obsm`.";

      let summary;
      if (recMode == null) {
        // Genuinely no confident pick — state that plainly rather than
        // inventing one, even though this key IS what fillMapUI() defaulted
        // to (the only/first real candidate found, not a confident match).
        summary = cls === "unsupported"
          ? `${examined} It could not recommend an interpretation for \`obsm["${current}"]\` because the matrix has ${desc.shape[1]} columns, which is too many to use directly as viewer coordinates.`
          : `${examined} It could not confidently recommend an interpretation for \`obsm["${current}"]\` because its key does not clearly indicate spatial coordinates or an embedding. Please verify the matrix.`;
      } else if (mode !== recMode) {
        return null;   // current Interpretation diverges from the one this key would recommend
      } else if (cls === "spatial") {
        const dimWord = recMode === "3d" ? "three columns" : "two columns";
        const modeLabel = recMode === "3d" ? "3D spatial" : "2D spatial";
        const keyName = current.toLowerCase();
        const matchedKeyword = keyName.includes("spatial") ? "spatial" : "coord";

        summary = `${examined} It recommended \`obsm["${current}"]\` as the coordinate matrix because its key contains \`${matchedKeyword}\`. It selected **${modeLabel}** in the **Interpretation** field because the matrix has ${dimWord}.`;
      } else {
        const kw = _wizEmbeddingNameLabel(current);

        summary = `${examined} It recognized \`obsm["${current}"]\` as ${kw ? `a ${kw} embedding` : "an embedding"} based on its key. It therefore selected **Non-spatial** in the **Interpretation** field.`;
      }
      return { summary, technical: [...rule, ...matrixLines] };
    },
    candidates(intro, ctx) {
      const current = this.getCurrent();
      const recKey = (intro.spatial_candidates || [])[0]?.obsm_key || (intro.embedding_candidates || [])[0]?.obsm_key || null;
      return (intro.obsm || []).map(d => {
        const cls = wizClassifyObsmForCoordinates(d, intro);
        const recMode = wizRecommendedInterpretationFor(d, intro);
        const validity = wizInterpretationValidity(d);
        const warnings = [];
        if (cls === "ambiguous") {
          warnings.push("This matrix's name does not clearly indicate spatial coordinates or an embedding — it could legitimately be either.");
        } else if (cls === "embedding") {
          warnings.push("This is an embedding, not physical tissue coordinates — selecting a spatial Interpretation for it would be misleading.");
        } else if (cls === "unsupported") {
          warnings.push(`This matrix has ${d.shape[1]} columns — PointillViz's converter is not intended to use a high-dimensional matrix like this directly as viewer coordinates.`);
        }
        const classLabel = { spatial: "Possible spatial coordinates", embedding: "Embedding", ambiguous: "Unclear — could be spatial or an embedding", unsupported: "Not directly usable as viewer coordinates" }[cls];
        const recModeLabel = recMode ? { "2d": "2D spatial", "3d": "3D spatial", "none": "Non-spatial" }[recMode] : null;
        return {
          value: d.name, label: `${d.name}  [${d.shape.join("×")}]`,
          selected: current === d.name, recommended: d.name === recKey,
          // No coordinate preview for a matrix the viewer cannot actually
          // use — introspect.py itself never computes a point-cloud
          // preview for anything outside 2–3 columns, so this already
          // falls out naturally rather than needing a separate guard.
          preview: _pointsPreview(d),
          classification: cls, recommendedMode: recMode, validity, warnings,
          availableBecause: `Found at \`obsm/${d.name}\`, ${fmtNum(d.shape[0])} rows × ${d.shape[1]} columns. ${classLabel}.`,
          summary: recModeLabel ? `Recommended: ${recModeLabel}.` : (cls === "unsupported" ? "Not directly usable as viewer coordinates." : undefined),
          fileAvailability: _wizFileAvailability(ctx.sections, d.name, (i, n) => (i.obsm || []).some(o => o.name === n)),
        };
      });
    },
    // The left-hand controls remain the single source of truth: applying a
    // candidate only ever writes the matrix into Coordinates and dispatches
    // the SAME real "change" wizard.js's own syncCoordinateInterpretation()
    // listener already reacts to — it decides, once, whether to keep or
    // replace the current Interpretation, never a second copy of that rule
    // here.
    applyCandidate(c) { _wizApplySelect("map-spatial-key", c.value); },
  },

  {
    id: "map-spatial-units", sectionLabel: "Dataset information", label: "Units", kind: "text",
    watch: ["map-spatial-mode", "map-spatial-key", "map-spatial-units", "map-pixel-size"],
    // While Mode is Non-spatial, `override()` below replaces this whole
    // field's detect/choose/usage/compare grouping with a single "Units not
    // required" explanation — there is no physical unit to detect, choose,
    // or compare (see wizard.js's syncSpatialUnitsAvailability(), which
    // disables the control and shows "—" on the actual form control itself,
    // independent of the field details). purpose/usage/detect all early-return
    // null in that state too, so they never say something false if ever
    // invoked directly (e.g. from a test) without going through override().
    override(intro, current) {
      if (_wizSelectValue("map-spatial-mode") !== "none") {
        if (typeof pixelSizeUm !== "function" || pixelSizeUm() == null) return null;
        return {
          title: "Units follow the pixel size",
          body: "A pixel size is set, so the coordinates become micrometers and Units reads µm. Clear the pixel size to change Units again.",
        };
      }
      return {
        title: "Units not required",
        body: "Non-spatial datasets use embedding coordinates such as UMAP.\nThese coordinates have no physical unit; their values only describe the relative positions of cells in the embedding.",
      };
    },
    purpose: "Choose the physical unit used by the spatial coordinates (typically µm for most spatial platforms).",
    ifUnsure: "Review the complete `.uns` metadata below if you think PointillViz may have missed a relevant unit key.",
    usage: "This label is only used for the scale bar and distance readouts; it does not rescale the coordinates themselves. To rescale them, give a pixel size with the ruler beside it.",
    getCurrent() { return _wizTextValue("map-spatial-units"); },
    detect(intro, current, rec, manual) {
      if (_wizSelectValue("map-spatial-mode") === "none") return null;
      if (manual || !rec || String(rec.value) !== String(current)) return null;
      const u = _wizDetectedSpatialUnits(intro);
      if (u) {
        return {
          summary: `PointillViz checks the top-level metadata in \`.uns\` and reads the values stored under its keys.\nIt found \`.uns["spatial_units"]\` with the value \`"${u}"\`.`,
        };
      }
      return {
        summary: `PointillViz checks the top-level metadata in \`.uns\` for spatial-unit information.\nIt did not find \`.uns["spatial_units"]\`.\n\n\`"µm"\` was suggested as a default because micrometers are commonly used for cell and tissue coordinates in spatial platforms.`,
      };
    },
    // Internal-only: never rendered as candidate cards (compareRenderer
    // below fully replaces "Compare available options" with a read-only
    // `.uns` metadata overview) — kept solely so the engine's existing
    // manual/recommended tracking (WIZ_FIELD_DETAILS._noteManualIfChanged)
    // still has a real {value, recommended} pair to compare against.
    candidates(intro) {
      const value = _wizDetectedSpatialUnits(intro) || "µm";
      const current = this.getCurrent();
      return [{ value, label: value, selected: current === value, recommended: true }];
    },
    compareRenderer(intro, current, ctx) {
      if (_wizSelectValue("map-spatial-mode") === "none") return null;
      return _wizUnsMetadataHtml(intro, ctx);
    },
    applyCandidate(c) { _wizApplyText("map-spatial-units", c.value); },
  },
  // Inside the Units field: it has its own "?", but no row of its own among the fields.
  {
    id: "map-pixel-size", partOf: "map-spatial-units", sectionLabel: "Dataset information", label: "Pixel size", kind: "text",
    look: false,          // a number from your instrument, not from the file
    watch: ["map-pixel-size", "map-spatial-mode"],
    override() {
      if (_wizSelectValue("map-spatial-mode") !== "none") return null;
      return { title: "Pixel size unavailable", body: "A non-spatial import has no tissue coordinates to rescale. Embeddings are never scaled." };
    },
    purpose: "If your coordinates are in pixels, give the size of one pixel in micrometers, for example 0.2125 for Xenium. Leave it empty if the coordinates already have the units you want.",
    mistake: "Giving a pixel size for coordinates that are already in micrometers: every distance would be scaled twice.",
    usage: "On import every coordinate is multiplied by this number, and Units becomes µm. Tissue images, Cell Boundaries, image files and transcripts stay aligned with the cells, because each is first placed in your file's coordinates, as it is now, and the whole picture is then multiplied. The scale and offset you give a layer stay in your file's coordinates. Embeddings are not scaled.",
    getCurrent() { return _wizTextValue("map-pixel-size"); },
    detect() { return null; },
    candidates() { return []; },
    applyCandidate() {},
  },
  {
  id: "map-section",
  sectionLabel: "Cell annotations",
  label: "Section",
  kind: "select",
  watch: ["map-section", "map-celltype"],

  purpose: "Choose the `.obs` column that identifies the tissue section, slide, or sample each cell belongs to.\nTypical names include `section`, `section_id`, `slide`, `slide_id`, `sample`, `sample_id`, or `library_id`. If the dataset contains only one section, select None.",

  usage(intro, current) {
    if (current) {
      return `The unique values in \`${current}\` are used to group cells into sections and enable section-based navigation and filtering.`;
    }

    return "No section column is selected, so PointillViz will treat the dataset as a single section.";
  },

  getCurrent() {
    return _wizSelectValue("map-section");
  },

  // The suggestion is wizard.js's own rule (wizSuggestSectionColumn) —
  // explained here with the exact same function, never a second copy.
  detect(intro, current, rec, manual) {
    const nSections = (typeof WIZARD !== "undefined" && WIZARD.sections || []).length;
    const categoricalColumns = (intro.obs || []).filter(column => column.is_categorical_like);
    const n = categoricalColumns.length;
    const technical = [
      { term: "Suggested", text: "The first categorical column, not a color column and not the Cell-type column, whose name starts with section, slide, sample or library and has between 2 and 255 categories." },
      ...WIZ_CATEGORICAL_RULE,
    ];
    if (nSections > 1) {
      return { summary: "Each uploaded file becomes one section, so no Section column is needed. PointillViz did not select one.", technical };
    }
    if (!n) {
      return {
        summary: [
          "PointillViz checked all columns in `.obs`. None of them were classified as categorical, so no Section column options are available.",
        ],
        technical: WIZ_CATEGORICAL_RULE,
      };
    }
    const found = `PointillViz checked all columns in \`.obs\` and found ${n} ${n === 1 ? "column" : "columns"} classified as categorical. These columns are shown as available options.`;
    const suggested = wizSuggestSectionColumn(intro, nSections, _wizSelectValue("map-celltype"));
    if (suggested) {
      if (manual || !current || String(current) !== suggested) return null;
      const d = _wizObs(intro, suggested);
      return {
        summary: [found, `It suggested **\`${suggested}\`** as the Section column because its name looks like a sample or section label and it splits the cells into ${d ? d.cardinality : "several"} groups.`],
        technical,
      };
    }
    return {
      summary: [found, "None of their names looked like a section or sample label, so PointillViz did not select a Section column."],
      technical,
    };
  },

  candidates(intro) {
    const current = this.getCurrent();
    const nSections = (typeof WIZARD !== "undefined" && WIZARD.sections || []).length;
    const suggested = wizSuggestSectionColumn(intro, nSections, _wizSelectValue("map-celltype"));

    return _wizOptionsOf("map-section")
      .filter(option => option.value)
      .map(option => {
        const name = option.value;
        const descriptor = _wizObs(intro, name);

        return {
          value: name,
          label: option.label,
          selected: current === name,
          recommended: name === suggested,
          preview: _catPreview(descriptor),
          availableBecause: descriptor
            ? `Categorical .obs column with ${descriptor.cardinality} distinct values.`
            : undefined,
        };
      });
  },

  applyCandidate(candidate) {
    _wizApplySelect("map-section", candidate.value);
  },
},

  // ---- Cell annotations ----------------------------------------------------
{
  id: "map-celltype",
  sectionLabel: "Cell annotations",
  label: "Cell types",
  kind: "select",
  watch: ["map-celltype"],

  purpose: "Choose the `.obs` column that best describes the biological identity of the cells, with names such as `cell_type`, `celltype` or `predicted_cell_type`.",
  purposeMore: "Prefer labels with few missing values that mean the same in every uploaded file.\nIf no column fits, select **None**.",

  ifUnsure: "Review the category names, frequencies, missing values, and availability across files below.",

  // Both Avoid lines belong to the expanded (i) only; the hover text stays
  // short.
  mistakeMore: [
    "Selecting a technical column such as batch, section, sample ID, QC status, or a color column.",
    "Using a cluster or Leiden column, unless you want those groups to be the primary cell annotation.",
  ],

  usage(intro, current) {
    if (current) {
      return `The values in \`${current}\` become the primary cell-type annotation in PointillViz.\nIts categories are used for the default cell coloring, the main legend, cell-type filtering, and cell-type summaries and comparisons.`;
    }

    return "No primary cell-type annotation or cell-type legend will be created.\nOther selected categorical annotations can still be used separately.";
  },

  getCurrent() {
    return _wizSelectValue("map-celltype");
  },

  detect(intro, current, rec, manual) {
    const categoricalColumns = (intro.obs || []).filter(
      column => column.is_categorical_like
    );

    const recommendedColumn = categoricalColumns.find(
      column =>
        !column.looks_like_colors &&
        WIZ_CELLTYPE_NAME_RULE.test(column.name)
    );

    const technical = [
      { term: "Recommended", text: "The first categorical column, not a color column, whose name starts with `predicted_cell_type`, `cell_type`, `celltype`, `cluster` or `leiden`." },
      ...WIZ_CATEGORICAL_RULE,
      { term: "In your file", text: categoricalColumns.length
          ? categoricalColumns.map(column => `\`${column.name}\``).join(", ")
          : "No categorical `.obs` columns." },
    ];

    if (!categoricalColumns.length) {
      return {
        summary: "PointillViz checked all columns in `.obs`. None of them were classified as categorical, so no Cell-type column options are available.",
        technical,
      };
    }

    const summary = [
      `PointillViz checked all columns in \`.obs\` and found **${categoricalColumns.length} ${
        categoricalColumns.length === 1 ? "column" : "columns"
      } classified as categorical**. These columns are shown as available options.`
    ];

    if (recommendedColumn) {
      if (
        manual ||
        !current ||
        String(current) !== String(recommendedColumn.name)
      ) {
        return null;
      }

      summary.push(
        `It recommended **\`${recommendedColumn.name}\`** as the Cell-type column because its name matches a common cell-type naming pattern.`
      );
    } else {
      summary.push(
        "None of their names matched a common cell-type naming pattern, so PointillViz did not automatically select a Cell-type column."
      );
    }

    return {
      summary,
      technical
    };
  },

  candidates(intro, ctx) {
    const current = this.getCurrent();

    const recommendedColumn = (intro.obs || []).find(
      column =>
        column.is_categorical_like &&
        !column.looks_like_colors &&
        WIZ_CELLTYPE_NAME_RULE.test(column.name)
    );

    return _wizOptionsOf("map-celltype")
      .filter(option => option.value)
      .map(option => {
        const name = option.value;
        const descriptor = _wizObs(intro, name);

        return {
          value: name,
          label: option.label,
          selected: current === name,
          recommended: name === recommendedColumn?.name,
          preview: _catPreview(descriptor),
          availableBecause: descriptor
            ? `Categorical .obs column, ${descriptor.cardinality} categories, ${_wizPct(
                (descriptor.missing_pct || 0) / 100
              )} missing.`
            : undefined,
          fileAvailability: _wizFileAvailability(
            ctx.sections,
            name,
            (sectionIntro, columnName) =>
              (sectionIntro.obs || []).some(
                column => column.name === columnName
              )
          )
        };
      });
  },

  applyCandidate(candidate) {
    _wizApplySelect("map-celltype", candidate.value);
  },
},
  {
    id: "map-celltype-color", sectionLabel: "Cell annotations", label: "Colors", kind: "select",
    purpose: "Choose the `.obs` column containing the cell-type colors, commonly named `cell_type_color`, `celltype_color`, or `cluster_color`. Each cell type should have one consistent color. If none exists, select None.",
    usage(intro, current) {
      return current
        ? "Sets the exact hex colors used for the cell-type legend instead of the automatic palette."
        : "The cell-type legend uses the automatic palette. Choosing a column here replaces it with that column's exact colors.";
    },
    getCurrent() { return _wizSelectValue("map-celltype-color"); },
    // Why this column, or why the automatic palette. The numbers are
    // backend/colorspec.py's: up to 512 distinct non-empty values are
    // checked, ≥ 80 % valid colors = a color column.
    detect(intro, current, rec, manual) {
      if (manual) return null;
      const ct = _wizSelectValue("map-celltype");
      const colorCols = (intro.obs || []).filter(o => o.looks_like_colors).map(o => o.name);
      const n = colorCols.length;
      const q = colorCols.map(c => `\`${c}\``);
      const list = q.length <= 1 ? q.join("") : `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
      const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
      const count = n <= 10 ? words[n] : String(n);
      const columns = n === 1 ? "column" : "columns";
      const technical = [
        { term: "Color column", text: "PointillViz checks up to 512 distinct non-empty values from each `.obs` column. The column is offered when at least 80% are recognized as colors, including hexadecimal, rgb()/rgba(), and CSS color names." },
        { term: "Matching", text: "PointillViz looks first for `<name>_color`, then `<name>_colors`, followed by variants without the underscore. Matching ignores capitalization and treats spaces and dashes like underscores. If the best match is ambiguous, none is suggested." },
        { term: "Validation", text: "After selection, PointillViz checks all cells. Each cell-type category should map to one valid color; missing, invalid, and conflicting values are reported." },
      ];
      if (!ct) {
        return { summary: [
          "No Cell-type column is selected, so PointillViz cannot suggest a matching color column; the setting remains on Automatic palette.",
          n ? `It found ${count} \`.obs\` ${columns} in which at least 80% of the checked non-empty values are valid colors: ${list}.`
            : "It found no `.obs` column in which at least 80% of the checked non-empty values are valid colors.",
        ], technical };
      }
      if (current && rec && String(rec.value) === String(current)) {
        return { summary: `PointillViz suggested **\`${current}\`** because at least 80% of its checked non-empty values are valid colors and its name matches the selected Cell-type column \`${ct}\`. It then checks whether every cell type has one consistent valid color.`, technical };
      }
      if (!current && !rec) {
        return { summary: [
          `No unique matching color column was found for \`${ct}\`, so the setting remains on Automatic palette.`,
          n ? `PointillViz found ${count} \`.obs\` ${columns} in which at least 80% of the checked non-empty values are valid colors: ${list}. You can select ${n === 1 ? "it" : "one"} manually; PointillViz will then validate it against the cell types.`
            : "PointillViz found no `.obs` column in which at least 80% of the checked non-empty values are valid colors.",
        ], technical };
      }
      return null;
    },
    candidates(intro) {
      const ct = _wizSelectValue("map-celltype");
      const current = this.getCurrent();
      const suggested = typeof suggestColorColumn === "function" ? suggestColorColumn(ct) : "";
      return _wizOptionsOf("map-celltype-color").map(o => {
        const d = o.value ? _wizObs(intro, o.value) : null;
        return {
          value: o.value, label: o.label, selected: current === o.value,
          recommended: o.value === suggested && o.value !== "",
          preview: d ? _catPreview(d) : null,
          availableBecause: o.value ? `Detected as a color-like .obs column${d ? ` (${d.n_distinct_colors || d.cardinality} distinct colors)` : ""}.` : "Generates colors automatically from the built-in palette.",
        };
      });
    },
    applyCandidate(c) { _wizApplySelect("map-celltype-color", c.value); },
  },
  {
    id: "map-ct-hier-list", sectionLabel: "Cell annotations", label: "Cell Type Hierarchy", kind: "checklist", multi: true,
    watch: ["map-celltype", "map-ct-hier-list"],
    // The cell-type column is the finest level; without one, wizard.js sends
    // no celltype_hierarchy_obs at all (hierarchySchema).
    override() {
      if (_wizSelectValue("map-celltype")) return null;
      // `guidance: true`: this body is also the hover / focus preview.
      return { title: "Cell Type Hierarchy", guidance: true,
        body: "Select a Cell-type column first. It defines the finest level of the hierarchy; PointillViz will then list potential broader categorical columns here. Without a Cell-type column, no Cell Type Hierarchy is imported." };
    },
    purpose: "Select up to four `.obs` columns that provide broader labels above the selected Cell-type column. Typical names include `cell_class`, `cell_subclass`, `lineage`, `major_cell_type`, or `broad_cell_type`. The order does not matter: the levels are sorted coarse → fine by their number of categories. Leave all boxes unticked if no suitable columns exist.",
    mistake: "Ticking a column whose categories cut across cell types, such as a sample or batch column. Every category must belong to exactly one category of the level above it. Where some do not, such as an 'Unspecified' subtype under several types, the check below the list offers to split them by parent or to drop their cells; any other break is reported there, and the hierarchy is ignored on import.",
    ifUnsure: "Review the category names and counts below: a coarser level has fewer categories, each grouping several cell types.",
    usage: "Sent as celltype_hierarchy_obs. On import the levels are checked again: if they nest, the Cell types tab shows a tree with a dendrogram on top, and each coarser level takes its colors from the color column chosen on its row. A category under more than one parent becomes one category per parent, such as 'Unspecified - enterocyte', or its cells are left out, as chosen below the list (sent as celltype_hierarchy_shared). If the levels do not nest otherwise, the hierarchy is dropped with a warning and the cell types are imported as a flat annotation.",
    getCurrent() { return _wizHierTicked("map-ct-hier-list"); },
    candidates(intro, ctx) {
      const leaf = _wizObs(intro, _wizSelectValue("map-celltype"));
      return _wizHierCandidates("map-ct-hier-list", intro, ctx, (name, d) => d
        ? `Categorical .obs column with ${d.cardinality} categories${leaf ? ` — no more than the cell-type column's ${leaf.cardinality}` : ""}.`
        : undefined);
    },
    applyCandidate(c) { _wizApplyChecklistToggle("map-ct-hier-list", c.value); },
  },
  {
    id: "map-niches-list", sectionLabel: "Cell annotations", label: "Niches", kind: "checklist", multi: true,
    purpose: "Select categorical `.obs` columns that describe meaningful spatial groups, commonly named `niche`, `neighborhood`, `microenvironment`, or `region`. You may select multiple columns for alternative definitions or resolutions. Leave this field empty if none are suitable.",
    usage: "Each ticked column is imported as a separate Niche annotation. In the viewer, it appears under Niches; if several columns are selected, the Resolution menu lets you switch between them. The active annotation colors cells by niche and provides a searchable legend for showing, hiding, recoloring, renaming, and focusing groups. If cell types are available, it can also be used for niche–cell-type enrichment.",
    getCurrent() { return _wizChecklistRows("map-niches-list").filter(r => r.querySelector("input").checked).map(r => r.dataset.value); },
    // Every state has its own explanation: what was pre-ticked and why, what
    // was left out and why, and how the current ticks differ from the
    // pre-ticked set. The three Niche rules are
    // wizard.js's (WIZ_NICHE_NAME_RULE on categorical, non-color columns).
    detect(intro, current) {
      const obs = intro.obs || [];
      const cats = obs.filter(o => o.is_categorical_like);
      const nameHit = (o) => WIZ_NICHE_NAME_RULE.test(o.name);
      const auto = cats.filter(o => nameHit(o) && !o.looks_like_colors).map(o => o.name);
      const notCat = obs.filter(o => !o.is_categorical_like && nameHit(o)).map(o => o.name);
      const colorHit = cats.filter(o => nameHit(o) && o.looks_like_colors).map(o => o.name);
      const ticked = current || [];
      const q = (xs) => xs.map(x => `\`${x}\``);
      const join = (xs) => { const t = q(xs); return t.length <= 1 ? t.join("") : `${t.slice(0, -1).join(", ")} and ${t[t.length - 1]}`; };
      const RULE_LISTED = "In general, a column is listed and pre-ticked under Niches only when it is categorical, its name contains niche, neighborhood, nbhd, or hood regardless of capitalization, and fewer than 80% of up to 512 checked distinct non-empty values are valid colors. Other categorical columns are listed under Custom categorical columns.";
      const RULE_SUGGESTED = "In general, a column is suggested under Niches when it is categorical, its name contains niche, neighborhood, nbhd, or hood regardless of capitalization, and fewer than 80% of up to 512 checked distinct non-empty values are valid colors. Other categorical columns are listed under Custom categorical columns.";
      const technical = [
        ...WIZ_CATEGORICAL_RULE,
        { term: "Color column", text: "Up to 512 distinct non-empty values are checked; when at least 80% are valid colors the column counts as a color column and is never a niche." },
        { term: "Niche name", text: "The name contains niche, neighborhood, nbhd or hood, in any capitalization." },
      ];
      let summary;
      if (auto.length) {
        const nA = auto.length;
        const both = nA === 1 ? "it" : nA === 2 ? "both" : `all ${nA}`;
        if (_wizSameSet(ticked, auto)) {
          summary = nA === 1
            ? `PointillViz pre-ticked ${join(auto)} because it is a categorical \`.obs\` column, its name contains niche, neighborhood, nbhd, or hood, and it is not a color column (fewer than 80% of its checked non-empty values are valid colors). Other categorical columns are listed under Custom categorical columns.`
            : `PointillViz pre-ticked ${join(auto)} because ${both} are categorical \`.obs\` columns, their names contain niche, neighborhood, nbhd, or hood, and ${nA === 2 ? "neither is" : "none is"} a color column (fewer than 80% of their checked non-empty values are valid colors). Other categorical columns are listed under Custom categorical columns.`;
        } else if (ticked.length) {
          const subset = ticked.every(t => auto.includes(t));
          summary = `PointillViz initially pre-ticked ${join(auto)} because ${both} met all three Niche rules. The current selection differs: ${
            subset ? `only ${join(ticked)} ${ticked.length === 1 ? "remains" : "remain"} selected`
                   : `${join(ticked)} ${ticked.length === 1 ? "is" : "are"} now selected`}. ${RULE_SUGGESTED}`;
        } else {
          summary = `PointillViz initially pre-ticked ${join(auto)} because ${both} met all three Niche rules, but ${nA === 1 ? "it is not" : nA === 2 ? "neither is" : "none is"} currently selected. ${RULE_SUGGESTED}`;
        }
      } else if (!cats.length) {
        summary = `PointillViz did not pre-tick a Niche column because no \`.obs\` column was classified as categorical. ${RULE_LISTED.replace("Other categorical columns are", "Other categorical columns, when present, are")}`;
      } else if (notCat.length && colorHit.length) {
        summary = `PointillViz did not pre-tick a Niche column: ${join(notCat)} ${notCat.length === 1 ? "was" : "were"} not classified as categorical, while ${join(colorHit)} ${colorHit.length === 1 ? "was" : "were"} recognized as ${colorHit.length === 1 ? "a color column" : "color columns"}. ${RULE_LISTED}`;
      } else if (notCat.length) {
        summary = `PointillViz did not list ${join(notCat)} under Niches because, although ${notCat.length === 1 ? "its name matched, it was" : "their names matched, they were"} not classified as categorical. ${RULE_LISTED}`;
      } else if (colorHit.length) {
        summary = `PointillViz did not list ${join(colorHit)} under Niches because at least 80% of ${colorHit.length === 1 ? "its" : "their"} checked distinct non-empty values were valid colors, so ${colorHit.length === 1 ? "it was recognized as a color column" : "they were recognized as color columns"}. ${RULE_LISTED}`;
      } else {
        summary = "PointillViz did not pre-tick a Niche column because none of the categorical, non-color `.obs` columns had a matching name. In general, PointillViz lists and pre-ticks a column under Niches when it is categorical, its name contains niche, neighborhood, nbhd, or hood regardless of capitalization, and fewer than 80% of up to 512 checked distinct non-empty values are valid colors. Other categorical columns are listed under Custom categorical columns.";
      }
      return { summary, technical };
    },
    candidates(intro, ctx) {
      const checked = new Set(this.getCurrent());
      return _wizChecklistRows("map-niches-list").map(row => {
        const name = row.dataset.value;
        const d = _wizObs(intro, name);
        return {
          value: name, label: name, selected: checked.has(name), recommended: WIZ_NICHE_NAME_RULE.test(name),
          preview: _catPreview(d),
          availableBecause: d ? `Categorical .obs column, ${d.cardinality} categories.` : undefined,
          whatChanges: checked.has(name) ? "Ticked: adds a legend tab." : "Not ticked: no tab is added.",
          fileAvailability: _wizFileAvailability(ctx.sections, name, (i, n) => (i.obs || []).some(o => o.name === n)),
        };
      });
    },
    applyCandidate(c) { _wizApplyChecklistToggle("map-niches-list", c.value); },
  },
  {
    id: "map-niche-hier-list", sectionLabel: "Cell annotations", label: "Niche levels", kind: "checklist", multi: true,
    watch: ["map-celltype", "map-niche-hier-list"],
    purpose: "Select 2–5 categorical `.obs` columns that represent nested resolutions of the same niche annotation, for example `niche_coarse`, `niche_medium`, and `niche_fine`. Every category at a finer resolution must belong to exactly one category at the next coarser resolution. PointillViz orders the selected levels automatically from coarse to fine and imports the hierarchy only if they nest correctly. Leave all boxes unticked if no nested niche resolutions are available.",
    mistake: "Selecting sample, batch, section, or unrelated clustering columns, because they usually do not nest as niche levels.",
    ifUnsure: "Review the category names and counts below: a coarser niche level has fewer categories than the finer one it groups.",
    usage: "Niche levels are created when at least two columns are selected. Each selected column is also imported as a separate Niche annotation, and its checkbox under Niches is selected automatically. If the levels nest correctly, the viewer displays them as a coarse-to-fine tree with a dendrogram and lets you switch resolutions.",
    getCurrent() { return _wizHierTicked("map-niche-hier-list"); },
    candidates(intro, ctx) {
      return _wizHierCandidates("map-niche-hier-list", intro, ctx, (name, d) => d
        ? `Categorical .obs column with ${d.cardinality} categories${WIZ_NICHE_NAME_RULE.test(name) ? "; its name looks like a niche column, so it is listed first" : ""}.`
        : undefined);
    },
    applyCandidate(c) { _wizApplyChecklistToggle("map-niche-hier-list", c.value); },
  },
  {
    id: "map-cont-list", sectionLabel: "Cell annotations", label: "Overlays", kind: "checklist", multi: true,
    purpose: "Select numeric `.obs` columns that represent meaningful continuous measurements, such as `total_counts`, `n_genes_by_counts`, `pct_counts_mt`, or `cell_area`. Each selected column is shown as a continuous color gradient in the viewer. Leave all boxes unticked if no suitable measurements are available.",
    mistake: "Selecting cluster, class, or other category IDs stored as numbers, because their numeric order is not meaningful.",
    usage: "Each selected column is imported as a continuous annotation and appears under Cont. in the viewer. Selecting it colors the cells by their numeric values and displays a matching colorbar; if several columns are selected, you can switch between them.",
    getCurrent() { return _wizChecklistRows("map-cont-list").filter(r => r.querySelector("input").checked).map(r => r.dataset.value); },
    // Pre-ticked by wizard.js's structure rule (wizContinuousPretick) —
    // explained here with the same function.
    detect(intro, current) {
      const numeric = (intro.obs || []).filter(o => o.is_numeric);
      if (!numeric.length) return null;
      const pre = wizContinuousPretick(intro);
      const ticked = current || [];
      const q = (xs) => xs.map(x => `\`${x}\``);
      const join = (xs) => { const t = q(xs); return t.length <= 1 ? t.join("") : `${t.slice(0, -1).join(", ")} and ${t[t.length - 1]}`; };
      const why = (e) => ({
        name: "its name looks like a coordinate or identifier",
        few: `it holds only ${e.cardinality} distinct whole-number values`,
        id: "it holds one distinct value per cell, like an identifier",
        missing: "more than half of the cells have no value",
      })[e.reason];
      const excluded = pre.excluded.map(e => `It left \`${e.name}\` unticked because ${why(e)}.`).join(" ");
      const technical = [
        { term: "Numeric", text: "Only columns the categorical rule does not claim (see the Cell-type column) are listed here at all." },
        { term: "Many values", text: "More than 20 distinct values, or values that are not whole numbers." },
        { term: "Not an identifier", text: "A whole-number column with one distinct value per cell is an identifier, not a measurement." },
        { term: "Present", text: "At least half of the cells have a value." },
        { term: "Name", text: "Not named like a coordinate or index: x, y, z, *_centroid, array_row, array_col, *_id, index." },
      ];
      let summary;
      if (pre.ticked.length) {
        const nT = pre.ticked.length;
        if (_wizSameSet(ticked, pre.ticked)) {
          summary = [
            nT === 1
              ? `PointillViz pre-ticked ${join(pre.ticked)} because it is a continuous measurement: numeric, with more than 20 distinct values, not one value per cell, and present for at least half of the cells. Columns that look like coordinates or identifiers are listed but not ticked.`
              : `PointillViz pre-ticked ${join(pre.ticked)} because they are continuous measurements: numeric, with more than 20 distinct values, not one value per cell, and present for at least half of the cells. Columns that look like coordinates or identifiers are listed but not ticked.`,
            excluded,
            nT > 10 ? `That is ${nT} columns — untick the ones you do not need.` : "",
          ].filter(Boolean);
        } else {
          const subset = ticked.length && ticked.every(t => pre.ticked.includes(t));
          summary = `PointillViz initially pre-ticked ${join(pre.ticked)}. The current selection differs: ${
            !ticked.length ? "none of them is currently selected"
              : subset ? `only ${join(ticked)} ${ticked.length === 1 ? "remains" : "remain"} selected`
              : `${join(ticked)} ${ticked.length === 1 ? "is" : "are"} now selected`}.`;
        }
      } else {
        summary = [
          "PointillViz did not pre-tick a continuous overlay because none of the numeric `.obs` columns looks like a measurement: each is either a coordinate, an identifier, or a column with only a few whole-number values.",
          excluded,
        ].filter(Boolean);
      }
      return { summary, technical };
    },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return _wizChecklistRows("map-cont-list").map(row => {
        const name = row.dataset.value;
        const d = _wizObs(intro, name);
        const preview = _numPreview(d);
        const warnings = [];
        if (preview && preview.looks_integral && d.cardinality > 0 && d.cardinality <= 20) {
          warnings.push(`Only ${d.cardinality} distinct whole-number values — verify this is a real measurement, not a coded category.`);
        }
        return {
          value: name, label: name, selected: checked.has(name), preview, warnings,
          availableBecause: d ? `Numeric .obs column, range ${fmtNum(Math.round(d.min))}–${fmtNum(Math.round(d.max))}.` : undefined,
        };
      });
    },
    applyCandidate(c) { _wizApplyChecklistToggle("map-cont-list", c.value); },
  },
  {
    id: "map-extra-cat-list", sectionLabel: "Cell annotations", label: "Categories", kind: "checklist", multi: true,
    purpose: "Select a categorical `.obs` column here if Your file shows one that is not assigned to another PointillViz field and you still want to explore it, such as `condition`, `treatment`, `sample`, `batch`, `donor`, or `cell_cycle_phase`. Leave all boxes unticked if no additional annotation is needed.",
    mistake: "Re-adding columns already assigned elsewhere, color columns, unique identifiers, or high-cardinality annotations.",
    usage: "Each selected column is imported as a separate categorical annotation and appears under Cats in the viewer. If several are selected, you can switch between them. The active annotation colors cells by category and provides a searchable legend for showing, hiding, recoloring, renaming, and focusing groups.",
    getCurrent() { return _wizChecklistRows("map-extra-cat-list").filter(r => r.querySelector("input").checked).map(r => r.dataset.value); },
    detect() { return null; },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return _wizChecklistRows("map-extra-cat-list").map(row => {
        const name = row.dataset.value;
        const d = _wizObs(intro, name);
        return { value: name, label: name, selected: checked.has(name), preview: _catPreview(d),
          availableBecause: d ? `${d.cardinality} categories.` : undefined };
      });
    },
    applyCandidate(c) { _wizApplyChecklistToggle("map-extra-cat-list", c.value); },
  },

  // ---- Expression and features ---------------------------------------------
  {
    id: "map-genes-source", sectionLabel: "Expression and features", label: "Genes", kind: "select",
    watch: ["map-genes-source"],
    // Hover: one sentence plus the None hint; the (i) adds the second
    // paragraph. No Avoid line.
    purpose(intro, current, ctx) {
      const first = "Select the matrix whose gene values PointillViz should use for coloring, analyses, and exports, commonly `.X`, `.raw.X`, or a layer such as `counts`.";
      const none = "Select None if gene expression is not needed.";
      if (!(ctx && ctx.full)) return `${first} ${none}`;
      return `${first}\nChoose raw counts if the original count values should be retained, or a normalized or log-transformed matrix if those transformed values should be used throughout the viewer. ${none}`;
    },
    // Three cases by the chosen source: count-like, transformed, none.
    usage(intro, current) {
      if (!current) return "No gene-expression matrix will be imported. Gene coloring, pathway scoring, expression-derived QC, marker analyses, and differential-expression tests will not be available. Annotations and other non-expression views are unaffected.";
      const d = _wizGeneSourceDesc(intro, current) || (current === "raw" ? intro.raw : null);
      if (d && d.looks_like_counts) {
        return "PointillViz imports this matrix as its gene-expression source. Its values are used for gene coloring, expression-derived QC, pathway scores, marker analyses, and differential-expression tests.";
      }
      return "PointillViz imports this matrix as its gene-expression source and uses its values for gene coloring and gene-based analyses. Count-based QC may be unavailable or no longer represent transcript counts, and differential-expression tests will normalize the selected values again.";
    },
    getCurrent() { return _wizSelectValue("map-genes-source"); },
    // The automatic choice is wizard.js's own (fillMapUI): .X when it passes the
    // count-like check, else the first layer named counts / raw_counts, else .X
    // anyway. It is recomputed here from the introspection so every later state
    // (changed by hand, set to none) can still say what was suggested first.
    detect(intro, current) {
      const xOk = !!(intro.X && intro.X.looks_like_counts);
      const layer = xOk ? null : (intro.layers || []).find(l => WIZ_COUNTS_LAYER_NAME_RULE.test(l.name));
      const initial = layer ? `layers/${layer.name}` : "X";
      const why = xOk
        ? "PointillViz kept `.X` because all values in its bounded sample were non-negative and integer-like and the sample contained at least one value of 1 or greater, so `.X` passed its count-like check."
        : layer
          ? `PointillViz selected \`layers/${layer.name}\` because \`.X\` did not pass its count-like check. It then searched the layers in file order and selected the first one named exactly \`counts\` or \`raw_counts\`, ignoring upper and lower case. The layer's name triggered this suggestion; PointillViz did not verify that its values are actually raw counts.`
          : "PointillViz kept `.X` as the default although it did not pass the count-like check, because no layer was named exactly `counts` or `raw_counts`, ignoring upper and lower case. PointillViz does not automatically fall back to `.raw.X` or to a similarly named layer. Confirm that `.X` contains the values you want to import.";
      const was = xOk
        ? "PointillViz initially kept `.X` because its sampled values passed the count-like check."
        : layer
          ? `PointillViz initially selected \`layers/${layer.name}\` because \`.X\` did not pass the count-like check and this was the first layer named exactly \`counts\` or \`raw_counts\`.`
          : "PointillViz initially kept `.X` because no layer named exactly `counts` or `raw_counts` was available, although `.X` did not pass the count-like check.";
      const label = (v) => v === "X" ? "`.X`" : v === "raw" ? "`.raw.X`" : `\`${v}\``;
      let summary;
      if (current === initial) summary = why;
      else if (!current) summary = `${was} You have since selected — none —, so no gene-expression matrix will be imported.`;
      else summary = `${was} You have since selected ${label(current)}, so PointillViz will use your selection instead${xOk ? " of the automatic suggestion" : ""}.`;
      const x = intro.X || {};
      const range = (x.min != null && x.max != null) ? (x.min < 0 ? `${fmtNum(x.min)} to ${fmtNum(x.max)}` : `${fmtNum(x.min)}–${fmtNum(x.max)}`) : "not available";
      const technical = [
        "PointillViz first checks `.X`, using up to the first 50,000 stored values of a sparse matrix or the first 1,000 rows of a dense matrix. `.X` passes the count-like check when all sampled values are non-negative and integer-like and at least one is 1 or greater. Otherwise, PointillViz selects the first layer named exactly `counts` or `raw_counts`, ignoring upper and lower case. This layer is suggested by name only: its values are not validated, and `.raw.X` is never selected automatically.",
        { term: "Sampled range", text: range },
        { term: "Storage", text: x.sparse ? `Sparse · ${fmtNum(x.nnz || 0)} stored values` : "Dense" },
      ];
      return { summary, technical };
    },
    candidates(intro, ctx) {
      const current = this.getCurrent();
      const xLooksCounts = intro.X.looks_like_counts;
      // .raw.X is offered like any other matrix in the file (never recommended —
      // the wizard's own default is .X / a counts layer). It mirrors the form's
      // option (`rawOpts` in wizard.js); the two go together.
      const raw = intro.raw && intro.raw.present
        ? [{ value: "raw", desc: { ...intro.raw, shape: intro.raw.shape || [], dtype: intro.raw.dtype || "" },
             label: `.raw.X  [${intro.raw.dtype || "matrix"}]` }] : [];
      const opts = [{ value: "X", desc: intro.X, label: `.X  [${intro.X.dtype}]` }, ...raw,
        ...(intro.layers || []).map(l => ({ value: `layers/${l.name}`, desc: l, label: `layers/${l.name}  [${l.dtype}]` }))];
      // "— none —" mirrors the form's first option: no matrix at all.
      const none = { value: "", label: "— none —", selected: current === "", recommended: false,
        summary: "Import no expression matrix.", availableBecause: "Gene painting, marker plots, differential expression and gene exports are then unavailable." };
      return [none, ...opts.map(o => {
        const looksCounts = o.value === "X" ? xLooksCounts : !!o.desc.looks_like_counts;
        const recommended = o.value === "X" ? xLooksCounts
          : (!xLooksCounts && WIZ_COUNTS_LAYER_NAME_RULE.test(o.value.replace(/^layers\//, "")));
        return {
          value: o.value, label: o.label, selected: current === o.value, recommended,
          preview: _matrixPreview(o.desc),
          availableBecause: `${o.desc.sparse ? "Sparse" : "Dense"}, shape ${o.desc.shape.join("×")}${looksCounts ? ", looks like counts" : ""}.`,
          summary: !o.desc.preview
            ? `${o.desc.sparse ? "Sparse" : "Dense"} ${o.desc.dtype}, shape ${o.desc.shape.join("×")}.`
            : undefined,
          fileAvailability: _wizFileAvailability(ctx.sections, o.value, (i, v) =>
            v === "X" ? !!i.X : v === "raw" ? !!(i.raw && i.raw.present)
              : (i.layers || []).some(l => `layers/${l.name}` === v)),
        };
      })];
    },
    applyCandidate(c) { _wizApplySelect("map-genes-source", c.value); },
  },
  {
    id: "map-genes-values", sectionLabel: "Expression and features", label: "Values", kind: "select",
    look: false,          // read off the data by the server, not looked up in the file
    watch: ["map-genes-values", "map-genes-source"],
    override() {
      if (_wizSelectValue("map-genes-source")) return null;
      return { title: "Values unavailable", body: "No gene-expression matrix is selected, so there are no values to describe." };
    },
    purpose: "Say what the selected matrix holds: raw counts, counts normalised per cell such as CP10K or CPM, the log of either, or scaled values. PointillViz reads this off the data and selects it here; change it if you know the matrix holds something else. Every statistic then reads expression on one scale, log1p(CP10K), whatever the matrix holds.",
    mistake: "Keeping a wrong choice: counts read as normalised values would not be scaled per cell, and normalised values read as counts would be normalised again.",
    usage(intro, current) {
      const kind = String(current || "").split("|")[0];
      if (kind === "scaled") return "The values are imported as they are, but they cannot be taken back to expression. Differential expression, Moran's I, marker means, pathway scores and the other statistics are unavailable and say why; gene coloring still works.";
      if (kind === "cp10k") return "The values are imported as they are, already normalised per cell. Statistics take their log1p, rescaled to 10,000 per cell when they hold another total such as CPM, so nothing is normalised twice. Count-based quality control is unavailable.";
      if (kind === "log1p_cp10k") return "The values are imported as they are. Statistics undo the log first and then read log1p(CP10K), rescaled to 10,000 per cell when the values hold another total, so nothing is logged or normalised twice.";
      if (kind === "log1p_counts") return "The values are imported as they are. Statistics undo the log, scale each cell to 10,000 counts and take log1p, as for raw counts.";
      return "The values are imported as counts. Statistics scale each cell to 10,000 counts and take log1p, as Scanpy does; gene coloring and quality control read the counts themselves. CP10K and log1p below are available only for raw counts.";
    },
    getCurrent() { return _wizSelectValue("map-genes-values"); },
    // What introspect() read off the selected matrix (backend/expression.py
    // detect_matrix), as wizard.js prefilled it (fillGeneValues).
    detect(intro, current) {
      const src = _wizSelectValue("map-genes-source");
      if (!src || typeof geneSourceValueKind !== "function") return null;
      const vk = geneSourceValueKind(intro, src);
      const found = vk ? valueKindOption(vk) : null;
      const label = (v) => (_wizOptionsOf("map-genes-values").find(o => o.value === v)?.label || v).replace(/ · (detected|best guess)$/, "");
      const technical = ["PointillViz reads up to 2,000 whole cells of the matrix. A quarter or more of the values negative means scaled values. Whole numbers, at least 99% of them, mean raw counts. Otherwise it looks for the reading under which every cell adds up to the same total, within 1%: the values as they are (CP10K, CPM), or the values with a natural or base-2 log undone. A log whose undoing gives whole numbers means the log of raw counts."];
      if (!found) return { summary: "PointillViz could not read the values of this matrix, so Raw counts is selected. Choose what the matrix holds.", technical };
      const how = vk.confident === false
        ? (vk.kind === "counts"
          ? `PointillViz selected ${label(found)} as a best guess: the values are decimals that are neither whole numbers nor normalised to a common total per cell. Linear measurements that are not counts, such as protein intensities, look like this; they are read like counts and scaled per cell by the statistics.`
          : `PointillViz selected ${label(found)} as a best guess: the values are small decimals, but no reading gives every cell the same total. A matrix normalised per cell, logged and then cut to fewer genes looks like this.`)
        : `PointillViz selected ${label(found)} from the data.`;
      const summary = current === found ? how : `${how} You have since selected ${label(current)}, so PointillViz will use your choice.`;
      return { summary, technical };
    },
    candidates(intro) {
      const current = this.getCurrent();
      const src = _wizSelectValue("map-genes-source");
      const vk = src && typeof geneSourceValueKind === "function" ? geneSourceValueKind(intro, src) : null;
      const found = vk && typeof valueKindOption === "function" ? valueKindOption(vk) : null;
      return _wizOptionsOf("map-genes-values").map(o => ({
        value: o.value, label: o.label, selected: current === o.value,
        recommended: o.value === (found || "counts"),
        availableBecause: o.value === found ? "What the sampled cells look like." : "Your choice if you know the matrix holds this.",
      }));
    },
    applyCandidate(c) { _wizApplySelect("map-genes-values", c.value); },
  },
  {
    id: "map-genes-transform", sectionLabel: "Expression and features", label: "CP10K and log1p", kind: "text",
    look: false,          // what is done to the matrix, not something in the file
    watch: ["map-genes-cp10k", "map-genes-log1p", "map-genes-source", "map-genes-values"],
    override() {
      if (!_wizSelectValue("map-genes-source")) {
        return { title: "CP10K and log1p unavailable", body: "No gene-expression matrix is selected, so there is nothing to transform." };
      }
      const kind = String(_wizSelectValue("map-genes-values") || "counts").split("|")[0];
      if (kind !== "counts") {
        return { title: "CP10K and log1p unavailable", body: "These are for raw counts. Values says the matrix holds something else, which they would normalise twice." };
      }
      return null;
    },
    purpose: "CP10K scales each cell so that its values add up to 10,000. log1p then replaces each value with log(1 + value). Use one or the other alone, or both: log1p always runs after CP10K. Leave both off to import the values as they are.",
    mistake: "Transforming a matrix that is already normalized or logged: its values would be transformed twice.",
    usage(intro, current) {
      const on = JSON.parse(current || "[false,false]");
      if (!on[0] && !on[1]) return "The values are imported as they are in the selected matrix.";
      return "PointillViz applies this per cell to the selected matrix on import, across all sections of a multi-file import, and stores the result as f32. The transformed values are what gene coloring and gene-based analyses read, and the legend names them, for example `log1p CP10K(Epcam)`. Quality control keeps reading the true untransformed counts.";
    },
    getCurrent() {
      const on = (id) => { const el = document.getElementById(id); return !!(el && el.checked); };
      return JSON.stringify([on("map-genes-cp10k"), on("map-genes-log1p")]);
    },
    detect() { return null; },
    candidates() { return []; },
    applyCandidate() {},
  },
  {
    id: "map-genes-dtype", sectionLabel: "Expression and features", label: "Value dtype", kind: "select",
    look: false,          // a storage choice: nothing in the file to look up
    watch: ["map-genes-dtype", "map-genes-source", "map-genes-cp10k", "map-genes-log1p"],
    override() {
      if (typeof geneTransform !== "function" || !geneTransform()) return null;
      return { title: "f32 while a transform is on", body: "CP10K and log1p write fractions, so the values are stored as f32 while either is on. Turn both off to choose again." };
    },
    purpose: "Choose how the selected gene-expression values should be stored after import. Use u16 only for non-negative integers between 0 and 65,535; use f32 to preserve fractional, negative, or larger values. Auto-detect chooses between them from a sample of the selected matrix.",
    mistake: "Forcing u16 on unsuitable values: negatives are clipped to 0, values above 65,535 are clipped, and fractional parts are discarded.",
    // Three cases by the chosen dtype.
    usage(intro, current) {
      if (current === "u16") return "Gene-expression values are stored as 2-byte unsigned integers in gene_counts.bin. This produces a smaller dataset, but only values from 0 to 65,535 can be represented without loss.";
      if (current === "f32") return "Gene-expression values are stored as 4-byte floating-point numbers in gene_counts.bin. This preserves fractional and negative values but produces a larger dataset.";
      return "PointillViz stores the gene-expression values as either u16 or f32, according to the sampled values. This affects the stored precision, dataset size, and download size, but not which expression matrix or genes are imported.";
    },
    getCurrent() { return _wizSelectValue("map-genes-dtype"); },
    // What Auto-detect resolves to, from the selected source's own sample
    // (introspect.py: non-negative, integer-like, max >= 1; the converter also
    // requires every sampled value <= 65,535 — the maximum is checked here).
    detect(intro, current) {
      const srcVal = _wizSelectValue("map-genes-source");
      if (!srcVal) return null;                            // no matrix: nothing to store
      const src = srcVal === "raw" ? intro.raw : _wizGeneSourceDesc(intro, srcVal);
      const looks = !!(src && (src.looks_like_counts != null ? src.looks_like_counts : (intro.X && intro.X.looks_like_counts)));
      const fits = !(src && src.max != null && Number(src.max) > 65535);
      const u16 = looks && fits;
      const technical = ["For Auto-detect, PointillViz checks the first 5,000 stored values of a sparse matrix or the first 1,000 rows of a dense matrix. It selects u16 when all sampled values are integers from 0 to 65,535 and at least one is 1 or greater; otherwise it selects f32."];
      let summary;
      if (current === "") {
        summary = u16
          ? "PointillViz resolved Auto-detect to u16 because all values in its bounded sample were non-negative integers no larger than 65,535 and the sample contained at least one value of 1 or greater. u16 stores each value in 2 bytes, but it can represent only integers from 0 to 65,535."
          : "PointillViz resolved Auto-detect to f32 because the sampled values did not all look like integer counts that u16 can hold. f32 preserves fractional and negative values and is therefore the safer format for normalized or transformed expression.";
      } else if (current === "u16") {
        summary = "PointillViz initially recommended Auto-detect. You have selected u16 manually, so the imported values will be restricted to integers from 0 to 65,535. Negative and larger values will be clipped, and fractional parts will be discarded.";
      } else {
        summary = "PointillViz initially recommended Auto-detect. You have selected f32 manually, so the imported values will be stored as 32-bit floating-point numbers. This preserves fractional and negative values but requires more storage than u16.";
      }
      return { summary, technical };
    },
    candidates(intro) {
      const current = this.getCurrent();
      const src = _wizGeneSourceDesc(intro, _wizSelectValue("map-genes-source"));
      return _wizOptionsOf("map-genes-dtype").map(o => ({
        value: o.value, label: o.label, selected: current === o.value,
        // wizard.js always defaults this control to "" (auto-detect); the
        // explicit u16/f32 choices are valid manual overrides, never the
        // silent default, so only "auto-detect" is ever marked recommended.
        recommended: o.value === "",
        preview: o.value === "" ? _matrixPreview(src) : null,
        availableBecause: o.value === "" ? "Follows the selected source's own counts heuristic." :
          o.value === "u16" ? "Requires non-negative, integer-like values." : "Always safe for any numeric source.",
      }));
    },
    applyCandidate(c) { _wizApplySelect("map-genes-dtype", c.value); },
  },
  {
    id: "obsm-matrix-list", sectionLabel: "Coordinates and views", label: "Multi-dimensional", kind: "checklist-descriptor", multi: true,
    purpose: "Select numeric `.obsm` matrices in which each row represents a cell and each column a meaningful feature: any measurement per cell, such as stains, morphology measurements, or pathway scores. Name each one, as its label is what the viewer calls it. Enable Z-scoring only if the features should be centered and scaled separately across cells.",
    purposeMore: "A matrix with more than 2,048 columns shows its size on disk, cells × columns × 4 bytes, because it is stored whole.",
    // No Avoid line.
    // Two cases: whether a ticked matrix has "z-score per channel" on.
    usage(intro, current) {
      const ticked = new Set(current || []);
      const anyZ = $$('input[data-zscore]', document.getElementById("obsm-matrix-list") || document.createElement("div"))
        .some(cb => cb.checked && ticked.has(cb.dataset.zscore));
      return anyZ
        ? "Selected matrices become available in the Obsm tab. Choosing a feature colors cells by its values on a continuous scale; if Z-scoring is enabled, the transformed values are used."
        : "Selected matrices become available in the Obsm tab. Choose a matrix and one of its features to color cells by its per-cell values on a continuous scale.";
    },
    getCurrent() {
      return $$('input[data-obsm]', document.getElementById("obsm-matrix-list") || document.createElement("div"))
        .filter(cb => cb.checked).map(cb => cb.dataset.obsm);
    },
    // The rule is backend/introspect.py's: numeric, 2-dimensional, 2 … 32,768
    // columns are listed (OBSM_MAX_CHANNELS), and the candidate's `checked` says which
    // start ticked (4 … 2,048). Every state has a text.
    detect(intro, current) {
      const listed = intro.dense_matrix_candidates || [];
      if (!listed.length) return { summary: "PointillViz found no numeric 2D .obsm matrix with 2–32,768 columns." };
      const cands = listed.filter(d => d.checked !== false);
      const all = cands.map(d => d.obsm_key);
      if (!_wizSameSet(current || [], all)) {
        return { summary: "PointillViz initially pre-ticked every numeric 2D .obsm matrix with 4–2,048 columns. You have since changed that selection." };
      }
      if (!cands.length) {
        return { summary: "PointillViz listed every numeric 2D .obsm matrix with 2–32,768 columns and pre-ticked none, because it pre-ticks only those with 4–2,048 columns, so that a coordinate matrix or a huge one is not imported unasked." };
      }
      if (cands.length === 1) {
        const d = cands[0], desc = _wizObsm(intro, d.obsm_key), n = fmtNum(d.n_channels);
        if (desc && desc.channel_names_source === "columns") {
          return { summary: `PointillViz pre-ticked \`${d.obsm_key}\` because it is a numeric 2D .obsm matrix with ${n} columns. Feature names were found in its DataFrame columns. PointillViz checks the matrix structure but cannot verify what the features represent.` };
        }
        return { summary: `PointillViz pre-ticked \`${d.obsm_key}\` because it is a numeric 2D .obsm matrix with ${n} columns, in the range of 4–2,048 columns that starts ticked. This rule checks the matrix structure, not what its columns represent.` };
      }
      const q = all.map(k => `\`${k}\``);
      const list = `${q.slice(0, -1).join(", ")} and ${q[q.length - 1]}`;
      return { summary: `PointillViz pre-ticked all numeric 2D .obsm matrices with 4–2,048 columns: ${list}. This rule checks their structure, not whether the columns are biologically meaningful.` };
    },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return (intro.dense_matrix_candidates || []).map(d => {
        const desc = _wizObsm(intro, d.obsm_key), n = fmtNum(d.n_channels);
        const named = !!(desc && desc.channel_names_source === "columns");
        // Not "recommended": the detection is purely structural. Compare is
        // off; these lines are used only when it is switched on.
        return {
          value: d.obsm_key, label: `${d.obsm_key} (${d.n_channels} channels)`, selected: checked.has(d.obsm_key), recommended: false,
          preview: _matrixPreview(desc),
          availableBecause: desc && desc.sparse
            ? `Sparse numeric .obsm matrix · ${n} features · imported as per-channel values`
            : named ? `Numeric 2D .obsm matrix · ${n} named features · names read from DataFrame columns`
            : `Numeric 2D .obsm matrix · ${n} columns`,
          summary: !_matrixPreview(desc) && desc ? `shape ${desc.shape.join("×")}, dtype ${desc.dtype}` : undefined,
        };
      });
    },
    applyCandidate(c) {
      const cb = document.querySelector(`input[data-obsm="${CSS.escape(c.value)}"]`);
      if (cb) cb.click();
    },
  },

  {
    id: "modalities-list", sectionLabel: "Expression and features", label: "Multi-omics", kind: "checklist-descriptor", multi: true,
    purpose: "Select two or more matrices that represent different assays measured for the same cells, such as gene expression, proteins, metabolites, or chromatin activity.\nEvery row must represent the same cells, and every column should represent a named biological feature.\nGive each modality a unique name and select its type, or choose Custom… and write your own; for Chromatin and Histone Modification, also indicate whether the mark represents accessibility, active chromatin, or repressive chromatin. Leave all rows unticked if the file does not contain true multi-omics measurements.",
    ifUnsure: "Review each matrix's feature count and where its feature names come from below — modalities are matched by feature name.",
    usage: "Each selected matrix becomes a modality in the Multi-omics tab, where PointillViz compares the same cells and links shared features by name or declared aliases. You can compare feature maps, coupling, states, and lead–lag patterns across modalities. The Gene expression source is reused without storing it twice; fewer than two selected modalities create no Multi-omics tab.",
    getCurrent() { return _wizModalitiesTicked(); },
    // Every state has a text. The first part follows the declaration in
    // uns['modalities'] (backend/introspect.py _modality_candidates), then one
    // sentence per UNDECLARED obsm matrix the user ticked by hand.
    detect(intro, current) {
      const cands = intro.modality_candidates || [];
      const declared = cands.filter(c => c.declared);
      const ticked = current || [];
      const q = (xs) => xs.map(x => `\`${x}\``);
      const names = declared.map(c => (c.suggested && c.suggested.name) || c.source);
      const list = names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
      let first;
      if (declared.length) {
        const same = _wizSameSet(ticked.filter(t => declared.some(d => d.source === t)), declared.map(d => d.source))
          && !ticked.some(t => !declared.some(d => d.source === t));
        first = same
          ? `PointillViz pre-selected ${list} because the file declares ${declared.length === 1 ? "its source matrix" : "their source matrices"} in \`.uns["modalities"]\`. Their modality names, types, and chromatin marks were taken from that declaration; declared feature names and aliases are also retained when available. Other eligible matrices are listed but start unticked because PointillViz cannot determine from their shape alone whether they represent additional assays.`
          : `PointillViz initially pre-selected ${list} because the file declares ${declared.length === 1 ? "it" : "them"} in \`.uns["modalities"]\`. You have since changed that selection. The current matrices, names, types, and chromatin marks will be used only if at least two modalities remain selected.`;
      } else {
        first = "PointillViz found no modality declaration in `.uns[\"modalities\"]`, so every candidate starts unticked. It lists `.X`, `.raw.X`, all layers, and numeric two-dimensional `.obsm` matrices that look like cells × features data. Spatial-coordinate matrices and matrices whose names indicate embeddings, such as PCA, UMAP, or LSI, are excluded unless the file explicitly declares them as modalities. Suggested names and types are inferred from matrix names only and should be reviewed.";
      }
      const extra = ticked.filter(t => !declared.some(d => d.source === t)).map(t => {
        if (t.startsWith("obsm/")) {
          return `PointillViz listed \`${t}\` because it is a numeric two-dimensional matrix whose rows correspond to cells and whose columns appear to represent features. It was not declared in \`.uns["modalities"]\`, so it started unticked; you have selected it manually. Confirm that its columns are real feature measurements rather than an embedding, coordinate matrix, or probability table.`;
        }
        return `PointillViz listed \`${_wizModalityLabel(t)}\` because \`.X\`, \`.raw.X\`, and every layer are always possible modalities. It was not declared in \`.uns["modalities"]\`, so it started unticked; you have selected it manually. Confirm that it represents an additional assay.`;
      });
      const technical = [
        "PointillViz considers `.X`, `.raw.X`, every layer, and suitable numeric `.obsm` matrices as possible modalities. An undeclared `.obsm` matrix is offered when it is sparse, stored as a DataFrame, or has more than three columns; matrices identified as spatial coordinates or common embeddings are excluded. Only sources declared in `.uns[\"modalities\"]` start selected. For undeclared sources, modality names, types, and chromatin marks are guessed from matrix names such as RNA, ATAC, or H3K27ac; a matrix with no such name starts on Custom… for you to name. These suggestions do not verify the biological contents.",
        "For `.X` and layers, feature names come from `.var_names`; for `.raw.X`, from `.raw.var_names`. For `.obsm`, PointillViz looks for DataFrame column names, names declared in `.uns[\"modalities\"]`, `.uns[\"<key>_names\"]`, or `.var_names` when the column count equals the number of genes. If none are available, generated names such as `ch_0` are used.",
      ];
      return { summary: [first, ...extra], technical };
    },
    candidates(intro, ctx) {
      const ticked = new Set(this.getCurrent());
      const KIND = { rna: "RNA", protein: "Proteins", chromatin: "Chromatin" };
      const MARK = { accessibility: "Accessibility", active: "Active", repressive: "Repressive" };
      const NAMES = { var: ".var_names", "raw.var": ".raw.var_names", columns: "DataFrame columns", "uns.modalities": ".uns[\"modalities\"]" };
      return (intro.modality_candidates || []).map(c => {
        const sug = c.suggested || {};
        const src = c.feature_names_available
          ? `feature names from ${NAMES[c.feature_names_source] || (c.feature_names_source ? `.${c.feature_names_source.replace(/^uns\./, "uns[\"") }"]` : "the file")}`
          : "no feature names";
        const kind = sug.kind_label || KIND[sug.kind] || "Custom";
        const type = sug.kind === "chromatin" && sug.mark ? `${kind} (${MARK[sug.mark] || sug.mark})` : kind;
        return {
          value: c.source, label: _wizModalityLabel(c.source), selected: ticked.has(c.source),
          recommended: !!c.declared,          // only sources the file declares
          preview: _wizModalityPreview(intro, c.source),
          summary: `${fmtNum(c.n_features)} features`,
          availableBecause: `${fmtNum(c.n_features)} features · ${c.dtype} · ${c.sparse ? "sparse" : "dense"} · ${src}`,
          whatChanges: c.declared
            ? `Declared as ${sug.name || kind} in .uns["modalities"] · starts selected`
            : sug.kind_label || KIND[sug.kind]
              ? `Suggested as ${type} from its matrix name · not declared in .uns["modalities"]`
              : `Starts on Custom… for you to name · not declared in .uns["modalities"]`,
        };
      });
    },
    applyCandidate(c) {
      const row = _wizModalityRow(c.value);
      const cb = row && row.querySelector(".mod-include");
      if (cb) cb.click();
    },
  },

  // ---- Additional views -----------------------------------------------------
  {
    id: "embedding-list", sectionLabel: "Coordinates and views", label: "Embedding", kind: "checklist-descriptor", multi: true,
    purpose: "Select numeric `.obsm` matrices whose first two columns define a meaningful 2D layout, such as UMAP, t-SNE, or a two-dimensional PCA projection. In spatial datasets, embeddings provide alternative views; for Non-spatial, the first selected embedding also positions cells in the main viewer.",
    mistake: "Confusing an embedding with the spatial-coordinate matrix — an embedding tab is an additional view, not a replacement for real tissue positions.",
    usage: "Each selected embedding is imported as a 2D layout and becomes available in the picker in the Embed tab. The chosen embedding can be shown in the main view or MiniMap, where brushing highlights the same cells in the linked view.",
    getCurrent() {
      return $$('input[data-emb]', document.getElementById("embedding-list") || document.createElement("div"))
        .filter(cb => cb.checked).map(cb => cb.dataset.emb);
    },
    // The rule is backend/introspect.py's: numeric 2-D matrices with two or
    // three columns whose name contains umap, tsne, pca or embed; a matrix
    // whose name says neither spatial nor embedding is offered here AND under
    // Coordinates. Every state has a text.
    detect(intro, current) {
      const cands = intro.embedding_candidates || [];
      if (!cands.length) return { summary: "PointillViz found no numeric .obsm matrix with two or three columns that met its embedding rules." };
      const all = cands.map(d => d.obsm_key);
      if (!_wizSameSet(current || [], all)) {
        return { summary: "PointillViz initially pre-ticked every numeric .obsm matrix that met its embedding rules. You have since changed that selection." };
      }
      const words = { 2: "two", 3: "three" };
      const lines = cands.map((d, i) => {
        const desc = _wizObsm(intro, d.obsm_key);
        const k = desc && desc.shape ? desc.shape[1] : d.ndim;
        const kw = _wizEmbeddingKeyword(d.obsm_key);
        const verb = i === 0 ? "PointillViz pre-ticked" : "It also pre-ticked";
        return kw
          ? `${verb} \`${d.obsm_key}\` because it is a numeric .obsm matrix with ${words[k] || k} columns and its name contains ${kw}.`
          : `${verb} \`${d.obsm_key}\` because it is a numeric .obsm matrix with ${words[k] || k} columns; its name does not say whether it is an embedding or spatial coordinates.`;
      });
      lines.push("Numeric matrices with two or three columns may also be offered when their names are ambiguous; matrices recognized as spatial coordinates are reserved for Coordinates. For three-column matrices, only the first two columns are imported.");
      return { summary: lines };
    },
    candidates(intro, ctx) {
      const checked = new Set(this.getCurrent());
      return (intro.embedding_candidates || []).map(d => {
        const desc = _wizObsm(intro, d.obsm_key);
        return {
          // "recommended" only for a name that says embedding — an ambiguous
          // matrix is offered, not recommended.
          value: d.obsm_key, label: d.obsm_key, selected: checked.has(d.obsm_key), recommended: !!_wizEmbeddingKeyword(d.obsm_key),
          preview: _pointsPreview(desc),
          availableBecause: `Name matches umap/tsne/pca/embed; ${d.ndim} columns.`,
          fileAvailability: _wizFileAvailability(ctx.sections, d.obsm_key, (i, n) => (i.obsm || []).some(o => o.name === n)),
        };
      });
    },
    applyCandidate(c) {
      const cb = document.querySelector(`input[data-emb="${CSS.escape(c.value)}"]`);
      if (cb) cb.click();
    },
  },

  // ---- Spatial layers (still "Spatial scene", listed after the main fields) --
  // Cell Boundaries is one field with three sources. The sources below (polygons-list,
  // boundaries-list, polygon-files) keep their own text behind their own "?" in its sheet.
  {
    id: "cell-boundaries", sectionLabel: "Images and boundaries", label: "Cell Boundaries", kind: "custom",
    lookWhere: ".uns",
    watch: ["map-spatial-mode"],
    override() {
      if (_wizSelectValue("map-spatial-mode") === "2d") return null;
      return { title: "Cell Boundaries unavailable",
        body: "PointillViz currently displays Cell Boundaries only in the 2D spatial viewer. They will not be imported while the coordinate interpretation is 3D spatial or Non-spatial." };
    },
    purpose: "The outline of each cell, however your data holds it. PointillViz takes it from three places, each shown when it applies: polygons in your file, boundaries in your file, or a label mask you give by its path. Tick what belongs to these cells and uses the same 2D coordinates, or attach a mask if the outlines are in an image.",
    usage: "In the 2D spatial viewer, cells can be drawn as their outlines, fills, or both, instead of points, keeping their colors and interactions. Cell Boundaries are not shown in 3D, embedding, or Expression Landscape views.",
    getCurrent() {
      const box = (id, attr) => $$(`input[data-${attr}]`, document.getElementById(id) || document.createElement("div")).filter(cb => cb.checked).map(cb => cb.dataset[attr]);
      return JSON.stringify([box("polygons-list", "polygon"), box("boundaries-list", "boundary"), typeof WIZ_FILES !== "undefined" ? WIZ_FILES.masks.map(r => r.path) : []]);
    },
    detect(intro) {
      const n = (intro.polygon_candidates || []).length + (intro.boundaries_candidates || []).filter(c => !c.todo).length;
      return { summary: n
        ? `PointillViz found ${n === 1 ? "one source" : `${fmtNum(n)} sources`} of cell outlines in your file. Each has its own "?" in this field's sheet, saying where it was found.`
        : "PointillViz found no cell outlines in your file. A label mask can still give them." };
    },
    candidates() { return []; },
    applyCandidate() {},
  },
  {
    id: "boundaries-list", partOf: "cell-boundaries", lookWhere: ".uns", sectionLabel: "Dataset information", label: "Boundaries in your file", kind: "checklist-descriptor", multi: true,
    watch: ["map-spatial-mode"],
    purpose: "Select per-cell segmentation polygons that use the same 2D coordinate system as the selected cells. For cell coloring and interaction, the source should contain one polygon per cell in the same order as `.obs`.",
    mistake: "Selecting polygons from another section or coordinate system; PointillViz can validate their shape, but not their spatial alignment.",
    // Only 2D spatial draws these polygons (viewer.js refuses 3D): otherwise the
    // (i) says so instead of the regular sections.
    override(intro) {
      if (_wizSelectValue("map-spatial-mode") === "2d") return null;
      return { title: "Boundaries unavailable",
        body: "PointillViz currently displays Cell Boundaries only in the 2D spatial viewer. They will not be imported while the coordinate interpretation is 3D spatial or Non-spatial." };
    },
    usage(intro, current) {
      const tiled = $$('input[data-polygon]', document.getElementById("polygons-list") || document.createElement("div")).some(cb => cb.checked);
      return "PointillViz converts the selected source into per-cell polygon geometry. In the 2D spatial viewer, the Boundaries control replaces circular cell points with their filled segmentation shapes while preserving the current cell colors and interactions. Polygon rendering is not available in 3D."
        + (tiled ? " Because polygons in your file are selected too, the viewer uses those instead of this older format." : "");
    },
    getCurrent() {
      return $$('input[data-boundary]', document.getElementById("boundaries-list") || document.createElement("div"))
        .filter(cb => cb.checked).map(cb => cb.dataset.boundary);
    },
    // Every state has a text: selection unchanged, changed, none.
    detect(intro, current) {
      const cands = (intro.boundaries_candidates || []).filter(c => !c.todo);
      const technical = ["PointillViz checks `boundaries`, `polygons`, and `segmentations` under each `.uns[\"spatial\"]` section and uses the first supported collection it finds. A valid polygon contains at least three x/y coordinate pairs. `obsm[\"boundaries\"]` is currently detected for information only and cannot yet be converted."];
      if (!cands.length) return { summary: "PointillViz found no supported polygon collection under `.uns[\"spatial\"][…][\"boundaries\"]`, `[\"polygons\"]`, or `[\"segmentations\"]`.", technical };
      const all = cands.map(c => c.source || c.obsm_key || "boundaries");
      if (!_wizSameSet(current || [], all)) {
        return { summary: `PointillViz initially pre-selected the supported polygon source${cands.length === 1 ? "" : "s"} found under \`.uns["spatial"]\`. You have since changed the selection; only the sources currently ticked will be imported.`, technical };
      }
      const lines = cands.map((c, i) => {
        const sid = (c.section_ids || []).length === 1 ? `"${c.section_ids[0]}"` : "…";
        return `${i === 0 ? "PointillViz found" : "It also found"} ${fmtNum(c.n_polys_total || 0)} valid polygons under \`.uns["spatial"][${sid}]["${c.key}"]\` and pre-selected the source.`;
      });
      lines.push("Each detected polygon has at least three vertices stored as x/y coordinate pairs. PointillViz verified the polygon structure, but cannot confirm that the coordinates align with the selected cells.");
      return { summary: lines, technical };
    },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return (intro.boundaries_candidates || []).filter(b => !b.todo).map(b => {
        const src = b.source || b.obsm_key || "boundaries";
        return { value: src, label: src, selected: checked.has(src), recommended: false,
          summary: b.n_polys_total != null ? `${fmtNum(b.n_polys_total)} valid polygons` : undefined };
      });
    },
    applyCandidate(c) {
      const cb = document.querySelector(`input[data-boundary="${CSS.escape(c.value)}"]`);
      if (cb) cb.click();
    },
  },
  {
    id: "images-list", sectionLabel: "Dataset information", label: "Images", kind: "checklist-descriptor", multi: true,
    showCompare: true,      // the one field that keeps the per-image cards in its (i)
    // Only 2D spatial displays tissue images; otherwise the (i) says so instead
    // of the regular sections.
    override(intro) {
      if (_wizSelectValue("map-spatial-mode") === "2d") return null;
      return { title: "Tissue images unavailable",
        body: "PointillViz currently displays tissue images only in the 2D spatial viewer. They will not be imported while the coordinate interpretation is 3D spatial or Non-spatial." };
    },
    purpose: "Select the images that should be available as backgrounds in the 2D spatial viewer, such as an H&E image, DAPI image, or additional imaging channels.",
    mistake: "Selecting duplicate, diagnostic, or mask images that you do not need in the viewer; every selected image increases conversion time and dataset storage.",
    usage: "Each selected image is converted into a zoomable tile layer and becomes available in the Image controls of the 2D spatial viewer. PointillViz loads only the visible tiles and lets you switch images or channels and adjust their display. Tissue images are not shown in 3D, embedding, or Expression Landscape views.",
    getCurrent() {
      return $$('input[data-image]', document.getElementById("images-list") || document.createElement("div"))
        .filter(cb => cb.checked).map(cb => cb.dataset.image);
    },
    // Every state has a text: all still ticked, selection changed, nothing
    // found. Detection is structural (introspect.py
    // _summarize_image_candidates: 2-D / 3-D arrays, lowres skipped).
    detect(intro, current) {
      const cands = intro.images_candidates;
      if (!cands) return null;                    // detection not available: the field says so itself
      if (WIZARD.store) {
        return { summary: `PointillViz found ${cands.length === 1 ? "one image" : `${fmtNum(cands.length)} images`} under \`images\` in this SpatialData store that can be placed in the coordinate system \`${WIZARD.store.coordinate_system}\`, and pre-selected ${cands.length === 1 ? "it" : "them"}.`,
                 technical: ["Each image is read at full resolution from its OME-NGFF multiscales, and the store's own transform places it."] };
      }
      const secs = [...new Set(cands.map(c => c.section_id).filter(Boolean))];
      const where = `\`.uns["spatial"][${secs.length === 1 ? `"${secs[0]}"` : "…"}]["images"]\``;     // the real section when there is one
      const technical = ["PointillViz lists every two- or three-dimensional image array stored under `.uns[\"spatial\"][…][\"images\"]`, except an image named `lowres`. It reports the image dimensions, channels, data type, estimated uncompressed size, and any stored scale factor or display range. This check does not determine image quality or biological relevance."];
      if (!cands.length) return { summary: `PointillViz found no supported 2D or 3D image arrays under ${where} after excluding the lowres preview.`, technical };
      const all = cands.map(c => c.source || [c.section_id, c.key].filter(Boolean).join(".") || "image");
      const n = cands.length;
      if (!_wizSameSet(current || [], all)) {
        return { summary: `PointillViz initially pre-selected all ${n} supported image array${n === 1 ? "" : "s"} found under ${where}. You have since changed the selection; only the images currently ticked will be converted.`, technical };
      }
      return { summary: `PointillViz found ${n} supported image array${n === 1 ? "" : "s"} under ${where} and pre-selected ${n === 1 ? "it" : n === 2 ? "both" : "all of them"} because ${n === 1 ? "it" : "they"} can be converted into viewer tiles. Any lowres preview is excluded. PointillViz checks the image structure, not whether each image is biologically useful.`, technical };
    },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return (intro.images_candidates || []).map(c => {
        const src = c.source || [c.section_id, c.key].filter(Boolean).join(".") || "image";
        return { value: src, label: c.key || src, selected: checked.has(src), recommended: false,   // structural detection, not a recommendation
          summary: typeof imageCandidateMeta === "function" ? imageCandidateMeta(c) : undefined };
      });
    },
    applyCandidate(c) {
      const cb = document.querySelector(`input[data-image="${CSS.escape(c.value)}"]`);
      if (cb) cb.click();
    },
  },
  {
    id: "polygons-list", partOf: "cell-boundaries", lookWhere: ".uns", sectionLabel: "Dataset information", label: "Polygons in your file", kind: "checklist-descriptor", multi: true,
    watch: ["map-spatial-mode"],
    // Only 2D spatial draws these tiles (boundaries.js): otherwise the (i) says
    // so instead of the regular sections.
    override() {
      if (_wizSelectValue("map-spatial-mode") === "2d") return null;
      return { title: "Polygons unavailable",
        body: "PointillViz currently displays Cell Boundaries only in the 2D spatial viewer. They will not be imported while the coordinate interpretation is 3D spatial or Non-spatial." };
    },
    purpose: "Select cell or nucleus polygons that correspond to the cells in `.obs` and use the same 2D coordinate system as the selected spatial coordinates. Leave a source unticked if its polygons belong to different cells, sections, or coordinates.",
    purposeMore() {
      return WIZARD.store
        ? "These polygons come from the store's `shapes` and `labels`, and are tiled for efficient viewing of large datasets."
        : "These polygons come from the dedicated `.uns[\"polygons\"]` structure and are tiled for efficient viewing of large datasets.";
    },
    usage: "PointillViz converts each selected kind into zoom-dependent spatial tiles. In the 2D viewer, users can show cell and nucleus shapes independently as outlines, fills, or both; only tiles for the visible area and suitable detail level are loaded. If these tiles are imported, the viewer uses them instead of the Boundaries in your file.",
    getCurrent() {
      return $$('input[data-polygon]', document.getElementById("polygons-list") || document.createElement("div"))
        .filter(cb => cb.checked).map(cb => cb.dataset.polygon);
    },
    detect(intro, current) {
      const cands = intro.polygon_candidates;
      if (!cands) return null;
      if (WIZARD.store) {
        return { summary: `PointillViz found ${cands.length === 1 ? "one layer" : `${fmtNum(cands.length)} layers`} with cell or nucleus shapes in this SpatialData store. For each kind it pre-selected one: polygons from \`shapes\` before a label image from \`labels\`, and circles last.`,
                 technical: ["A shape links to its cell through the table's instance key, or through `.obs_names`. A shape in several pieces keeps its largest piece, and a hole is covered by the outer outline. Each is placed by the store's own transform."] };
      }
      const technical = ["PointillViz lists each `.uns[\"polygons\"][kind]` entry that contains a two-column `coords` array and a one-dimensional `offsets` array. The offsets divide the vertices into polygons associated with `.obs` row indices; the entry name, such as `cell` or `nucleus`, becomes the polygon kind shown in the viewer."];
      if (!cands.length) return { summary: "PointillViz found no `.uns[\"polygons\"]` entry with a two-column `coords` array and a one-dimensional `offsets` array.", technical };
      const all = cands.map(c => c.source || (c.kind ? `uns.polygons.${c.kind}` : "polygons"));
      if (!_wizSameSet(current || [], all)) {
        return { summary: `PointillViz initially pre-selected ${cands.length === 1 ? "the polygon kind" : "every polygon kind"} found under \`.uns["polygons"]\`. You have since changed the selection; only the kinds currently ticked will be imported.`, technical };
      }
      const words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];
      const kinds = cands.map(c => c.kind || "polygons");
      if (cands.length === 1) {
        const rows = cands[0].n_rows != null ? ` for ${fmtNum(cands[0].n_rows)} rows` : "";
        return { summary: `PointillViz found \`${kinds[0]}\` under \`.uns["polygons"]\` and pre-selected it because it contains an x/y coordinate array and polygon offsets${rows}. Empty rows are allowed for cells without a polygon.`, technical };
      }
      const list = kinds.length <= 2 ? kinds.join(" and ") : `${kinds.slice(0, -1).join(", ")} and ${kinds[kinds.length - 1]}`;
      return { summary: `PointillViz found ${words[cands.length] || cands.length} compatible polygon stores under \`.uns["polygons"]\` and pre-selected ${cands.length === 2 ? "both" : "all of them"}: ${list}. Each contains x/y vertices and offsets that assign the vertices to individual observation rows.`, technical };
    },
    candidates(intro) {
      const checked = new Set(this.getCurrent());
      return (intro.polygon_candidates || []).map(c => {
        const src = c.source || (c.kind ? `uns.polygons.${c.kind}` : "polygons");
        return { value: src, label: c.kind || src, selected: checked.has(src), recommended: false,
          summary: typeof polygonCandidateMeta === "function" ? polygonCandidateMeta(c) : undefined };
      });
    },
    applyCandidate(c) {
      const cb = document.querySelector(`input[data-polygon="${CSS.escape(c.value)}"]`);
      if (cb) cb.click();
    },
  },

  {
    id: "image-files", sectionLabel: "Images and boundaries", label: "Image files", kind: "custom",
    watch: ["imgf-path"],
    purpose: "Give the server path of an image, such as a morphology OME-TIFF, an H&E scan or an OME-Zarr, and select Inspect. Attach as many as you need. Images stored inside the `.h5ad` are listed under Dataset information instead; leave this field empty if those are all you have.",
    usage: "PointillViz converts each file into zoomable tiles, one layer per channel, available in the Image controls of the 2D spatial viewer. The file stays where it is. Scale and Offset place the image over the cells; its pixels are not resampled. Images are shown only in the 2D spatial viewer.",
    override() {
      const why = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.blocker() : "";
      return why ? { title: "Image files unavailable", body: why } : null;
    },
    getCurrent() {
      return typeof WIZ_FILES !== "undefined" ? JSON.stringify(WIZ_FILES.images.map(r => r.path)) : "";
    },
    detect() {
      const n = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.images.length : 0;
      const technical = ["PointillViz reads TIFF, OME-TIFF and QPTIFF (one file of a multi-file set stands for the set), OME-Zarr, PNG and JPEG. Channel names, pixel size and display windows come from the file when it has them. Inspect reads only the file's metadata."];
      if (!n) return { summary: "No image file is attached, so PointillViz has nothing to inspect.", technical };
      return { summary: `PointillViz read the metadata of ${n === 1 ? "the attached image" : `the ${n} attached images`}: size, channels and pixel size. It suggests a scale only when the cells would not fit the file at scale 1.`, technical };
    },
    candidates() { return []; },
    applyCandidate() {},
  },
  {
    id: "polygon-files", partOf: "cell-boundaries", sectionLabel: "Images and boundaries", label: "Label mask", kind: "custom",
    watch: ["polyf-path"],
    purpose: "Give the server path of a label mask: an image with one channel holding one whole number per cell, 0 for background, as a TIFF, OME-TIFF or OME-Zarr. PointillViz traces each label into an outline. Attach one mask per kind, such as cell and nucleus. Outlines stored inside your file are listed above it instead.",
    purposeMore: "A cell with no label gets no outline. A label with no cell is left out and counted. A label in several pieces keeps its largest piece, and a hole inside a label is covered by the outer outline.",
    usage: "PointillViz traces every label at full resolution and writes the outlines into the same tiles as polygons from the `.h5ad`. In the 2D viewer, each kind can be shown as outlines, fills, or both, and takes the color of its cell. The conversion log says how many cells got an outline and how many labels had no cell. Polygons are shown only in the 2D spatial viewer.",
    override() {
      const why = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.blocker() : "";
      return why ? { title: "Label masks unavailable", body: why } : null;
    },
    getCurrent() {
      return typeof WIZ_FILES !== "undefined" ? JSON.stringify(WIZ_FILES.masks.map(r => [r.path, r.label_image, r.link])) : "";
    },
    detect() {
      const rows = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.masks : [];
      const technical = ["Inspect reads blocks across the mask, not all of it. It refuses colour images, several channels, yes/no masks, decimal values, lossy compression and stains. A column can link only if it holds whole numbers, mostly different. With such a column, cell coordinates and label centres are matched to fit Scale and Offset. Pyramids are read at full resolution."];
      if (!rows.length) return { summary: "No label mask is attached, so PointillViz has no labels to link.", technical };
      return { summary: rows.map(r => {
        const link = String(r.info.link || "");
        const how = link.startsWith("column:") ? `the column \`${link.slice(7)}\`` : link === "position" ? "each cell's position in the mask" : link === "row_order" ? "row order" : link === "obs_names" ? "`obs_names`" : "nothing yet";
        return `\`${r.info.name}\`: PointillViz proposed linking its labels by ${how}, judged on the cells that fall in the parts it read.`;
      }), technical };
    },
    candidates() { return []; },
    applyCandidate() {},
  },
  {
    id: "transcripts", sectionLabel: "Transcripts", label: "Transcripts", kind: "custom",
    watch: ["tx-col-x", "tx-col-y", "tx-col-gene", "tx-col-qv", "tx-col-cell_id", "tx-scale", "tx-path"],
    // No Avoid line, no Compare section.
    purpose: "Attach a separate table in which each row represents one detected transcript, with its spatial x and y position and gene name. The same gene or cell may occur in many rows; this is not a summary table with one row per cell or gene. Typical examples are Xenium `transcripts.parquet`, MERSCOPE `detected_transcripts.csv`, and CosMx `*_tx_file.csv.gz`. Set Scale if the transcript and cell coordinates use different units, or leave this field empty if no molecule-level table is available.",
    usage: "PointillViz converts every valid table row into a transcript point positioned over the cells. In the Transcripts tab, you can display all molecules, highlight selected genes in different colors, and filter them by minimum QV. Scale aligns the molecule coordinates with the cells. Transcripts are shown only in the 2D spatial viewer, not in 3D, embedding, or Expression Landscape views.",
    // When the table cannot be attached (3D / Non-spatial, several files or
    // sections laid side by side) the (i) says why instead of the regular sections.
    override() {
      const why = typeof transcriptsBlocker === "function" ? transcriptsBlocker() : "";
      return why ? { title: "Transcripts unavailable", body: why } : null;
    },
    getCurrent() {
      const info = _wizTxInfo();
      return info ? JSON.stringify({ ..._wizTxMapping(), scale: _wizTextValue("tx-scale") }) : "";
    },
    // wizard.js fillTranscriptsMapping pre-selects the columns from the
    // inspector's vendor-name suggestions (backend/transcripts.py); the text
    // names the real columns and says whether they are still the ones shown.
    detect() {
      const info = _wizTxInfo();
      const technical = ["PointillViz recognizes common Xenium, MERSCOPE, CosMx, and generic `x`, `y`, and `gene` column names. The x, y, and QV columns must be numeric; x, y, and gene must be three different columns. QV and Cell id are optional and remain empty when no matching column is found."];
      if (!info) return { summary: "No transcripts table is attached, so PointillViz has no columns to inspect or suggest.", technical };
      const sug = info.suggested || {}, cur = _wizTxMapping();
      const complete = ["x", "y", "gene"].every(r => sug[r]);
      const vendor = WIZ_TX_VENDORS[info.vendor];
      if (!complete) {
        return { summary: "PointillViz inspected the table but did not recognize a Xenium, MERSCOPE, or CosMx column pattern. Select the columns containing x, y, and gene manually; QV and Cell id are optional.", technical };
      }
      const same = ["x", "y", "gene", "qv", "cell_id"].every(r => (cur[r] || "") === (sug[r] || ""));
      const what = vendor ? `the ${vendor}` : "generic";
      if (!same) {
        return { summary: `PointillViz initially pre-selected the columns from the recognized ${vendor || "generic"} naming pattern. You have since changed the mapping, so the columns currently shown will be used.`, technical };
      }
      const extras = [sug.qv, sug.cell_id].filter(Boolean).map(c => `\`${c}\``);
      const extra = extras.length ? ` It also selected ${extras.join(" and ")} where available.` : "";
      return { summary: `PointillViz recognized ${what} column names and pre-selected \`${sug.x}\` as x, \`${sug.y}\` as y, and \`${sug.gene}\` as gene.${extra} You have not changed these mappings.`, technical };
    },
    candidates() { return []; },
    applyCandidate() {},
  },
];
