// Wizard · "Your file" (step 2 · Map fields).
//
// A read-only, automatically generated list of everything the analysed
// AnnData file contains, one row per element, rendered into the Your file
// drawer, one cell per container band:
//   AnnData field   the original, technically unambiguous path (click: preview)
//   Assigned        whether a mapping field uses it (Assigned / Not assigned);
//                   click: go to that field (each in turn when several do). The roles, the assignment state (STATES)
//                   and what is left to do (ACTIONS: Review / Required) stay
//                   in the model and in the row's data attributes / tooltip.
// It has NO controls of its own: the existing mapping controls stay the only
// place where assignments change. wizard.js reads those controls into a plain
// `current` object, calls buildModel(), and hands the result to render().
//
// Pure logic first, DOM last.

// `band` is the container band of the Your file drawer (index.html
// data-wiz-band) whose cell lists the group.
const WIZ_OVERVIEW_GROUPS = [
  { key: "X",      label: "X and raw", containers: ["X", "raw"], band: "genes" },
  { key: "obs",    label: "obs",    containers: ["obs"],    band: "cells" },
  { key: "var",    label: "var",    containers: ["var"],    band: "other" },
  { key: "obsm",   label: "obsm",   containers: ["obsm"],   band: "coordinates" },
  { key: "layers", label: "layers", containers: ["layers"], band: "genes" },
  { key: "uns",    label: "uns",    containers: ["uns"],    band: "dataset" },
  { key: "varm",   label: "varm",   containers: ["varm"],   band: "other" },
  { key: "obsp",   label: "obsp",   containers: ["obsp"],   band: "other" },
  { key: "varp",   label: "varp",   containers: ["varp"],   band: "other" },
];
// What a band's "Your file" cell says when the file has nothing for it.
const WIZ_OVERVIEW_BAND_EMPTY = {
  dataset: "No .uns entries",
  cells: "No .obs columns",
  coordinates: "No .obsm matrices",
  genes: "No expression matrix",
  other: "",
};

// The viewer tab a role feeds, so a row wears the icon of the tile it connects to.
// The first match wins: an entry used twice shows what it is mainly used as.
const WIZ_OVERVIEW_ROLE_ICONS = [
  [/^Spatial coordinates/, "my_location"], [/^Embedding/, "scatter_plot"], [/^Multi-dimensional/, "science"],
  [/^Gene expression/, "genetics"], [/^Gene names/, "genetics"], [/^Cell type/, "cell_tower"], [/^Section/, "view_agenda"],
  [/^Niche/, "hub"], [/^Cell Type Hierarchy/, "account_tree"], [/^Categorical/, "category"], [/^Continuous/, "linear_scale"],
  [/^Colors for/, "palette"], [/^Tissue image/, "image"], [/^Cell Boundaries/, "hexagon"],
  [/^Spatial units/, "straighten"], [/^Modality/, "layers"], [/^Cell IDs/, "tag"],
];

// Assignment states — text and a glyph, never colour alone.
//   auto    the active assignment is still the one the wizard proposed
//   manual  the user picked or changed it
//   unused  available in the file, but not assigned / enabled
const WIZ_OVERVIEW_STATES = {
  auto:     { label: "Auto",     icon: "auto_awesome" },
  manual:   { label: "Manually", icon: "edit" },
  unused:   { label: "Unset",    icon: "do_not_disturb_on" },
  missing:  { label: "Missing",                icon: "help" },
};
const WIZ_OVERVIEW_ACTIONS = {
  ready:    { label: "Ready",    icon: "check_circle" },
  review:   { label: "Review",   icon: "visibility" },
  required: { label: "Required", icon: "error" },
};

const WIZ_OVERVIEW = {
  GROUPS: WIZ_OVERVIEW_GROUPS,
  STATES: WIZ_OVERVIEW_STATES,
  ACTIONS: WIZ_OVERVIEW_ACTIONS,

  // Python/AnnData-style subscripts: obsm["X_umap"], uns["spatial"]["s1"].
  key(name) { return JSON.stringify(String(name)); },
  path(container, ...names) { return container + names.map(n => `[${WIZ_OVERVIEW.key(n)}]`).join(""); },

  // Source id of an image / polygon / boundary candidate — must match the
  // data-image / data-polygon / data-boundary values fillMapUI() writes.
  imageSource(c) { return c.source || [c.section_id, c.key].filter(Boolean).join(".") || "image"; },
  polygonSource(c) { return c.source || (c.kind ? `uns.polygons.${c.kind}` : "polygons"); },
  boundarySource(b) { return b.source || b.obsm_key || "boundaries"; },

  // A modality source ("X" | "raw" | "layers/<k>" | "obsm/<k>") as its AnnData path.
  modalityPath(source) {
    const s = String(source || "");
    if (s === "X") return "X";
    if (s === "raw") return "raw.X";
    if (s.startsWith("layers/")) return WIZ_OVERVIEW.path("layers", s.slice(7));
    if (s.startsWith("obsm/")) return WIZ_OVERVIEW.path("obsm", s.slice(5));
    return null;
  },
  // The inverse: an AnnData path back to the modality source id, for the
  // Modalities row that holds it.
  modalitySource(path) {
    if (path === "X") return "X";
    if (path === "raw.X") return "raw";
    let m = /^layers\[(".*")\]$/.exec(path);
    if (m) { try { return "layers/" + JSON.parse(m[1]); } catch { return null; } }
    m = /^obsm\[(".*")\]$/.exec(path);
    if (m) { try { return "obsm/" + JSON.parse(m[1]); } catch { return null; } }
    return null;
  },
  // A SpatialData store's layers are named as the store names them: images/he.
  storeLayer(c) { return /^(images|labels|shapes)\//.test(String(c.source || "")) ? c.source : null; },
  imagePath(c) { return WIZ_OVERVIEW.storeLayer(c) || WIZ_OVERVIEW.path("uns", "spatial", c.section_id || "<section_id>", "images", c.key || "image"); },
  polygonPath(c) { return WIZ_OVERVIEW.storeLayer(c) || WIZ_OVERVIEW.path("uns", "polygons", c.kind || "polygons"); },
  boundaryPath(b) {
    if (String(b.source || "").startsWith("obsm.")) return WIZ_OVERVIEW.path("obsm", b.source.slice(5));
    const ids = b.section_ids || [];
    return WIZ_OVERVIEW.path("uns", "spatial", ids.length === 1 ? ids[0] : "<section_id>", b.key || "boundaries");
  },

  // ---- current assignments ------------------------------------------------
  // `cur` (read from the live controls by wizard.js):
  //   mode, spatialKey, units, celltype, section, colorPairs[{category,color}],
  //   niches[], conts[], extraCats[], genesEnabled (= a source is chosen), genesSource,
  //   embeddings[] / matrices[] (obsm keys), boundaries[] / images[] /
  //   polygons[] (source ids), ctHier[] / nicheHier[] (obs columns sent as hierarchy
  //   levels), modalities[] ({source, name}, only when two or more are sent), pixelSize
  // → Map(path → { role, roles, sig }). `role` is the first role (what the
  // row is mainly used as), `roles` every field that uses the path (an .obs
  // column can be the cell type AND a hierarchy level), and `sig`
  // distinguishes two assignments with the same role (e.g. units that were edited).
  assignments(intro, cur) {
    const out = new Map();
    const set = (path, role, sig = "") => {
      const e = out.get(path);
      if (!e) out.set(path, { role, roles: [role], sig: String(sig) });
      else if (!e.roles.includes(role)) { e.roles.push(role); e.sig += `|${role}`; }
    };
    const P = WIZ_OVERVIEW.path;
    intro = intro || {}; cur = cur || {};
    const spatial = cur.mode === "2d" || cur.mode === "3d";

    set("obs_names", "Cell IDs"); set("var_names", "Gene names");
    if (spatial && cur.spatialKey) set(P("obsm", cur.spatialKey), `Spatial coordinates (${cur.mode.toUpperCase()})`);
    if (cur.celltype) set(P("obs", cur.celltype), "Cell type");
    if (cur.section) set(P("obs", cur.section), "Section");
    // A niche-hierarchy level is always imported as a niche as well.
    (cur.nicheHier || []).forEach(c => set(P("obs", c), "Niche level"));
    (cur.ctHier || []).forEach(c => set(P("obs", c), "Cell Type Hierarchy level"));
    // (so a level is not also counted as a plain Niche)
    (cur.niches || []).forEach(c => { if (!(cur.nicheHier || []).includes(c)) set(P("obs", c), "Niche"); });
    (cur.extraCats || []).forEach(c => set(P("obs", c), "Categorical annotation"));
    (cur.conts || []).forEach(c => set(P("obs", c), "Continuous annotation"));
    (cur.colorPairs || []).forEach(p => set(P("obs", p.color), `Colors for ${P("obs", p.category)}`));
    (cur.embeddings || []).forEach(k => set(P("obsm", k), "Embedding"));
    (cur.matrices || []).forEach(k => set(P("obsm", k), "Multi-dimensional matrix"));
    if (cur.genesEnabled && cur.genesSource) {
      const s = cur.genesSource;
      if (s === "X") set("X", "Gene expression");
      else if (s === "raw") set("raw.X", "Gene expression");
      else if (s.startsWith("layers/")) set(P("layers", s.slice(7)), "Gene expression");
    }
    const imgs = new Set(cur.images || []), polys = new Set(cur.polygons || []), bnds = new Set(cur.boundaries || []);
    (intro.images_candidates || []).forEach(c => { if (imgs.has(WIZ_OVERVIEW.imageSource(c))) set(WIZ_OVERVIEW.imagePath(c), "Tissue image"); });
    (intro.polygon_candidates || []).forEach(c => { if (polys.has(WIZ_OVERVIEW.polygonSource(c))) set(WIZ_OVERVIEW.polygonPath(c), "Cell Boundaries"); });
    (intro.boundaries_candidates || []).forEach(b => { if (bnds.has(WIZ_OVERVIEW.boundarySource(b))) set(WIZ_OVERVIEW.boundaryPath(b), "Cell Boundaries"); });
    if (spatial && cur.units) set(P("uns", "spatial_units"), "Spatial units", cur.units);
    // A modality reuses an entry that may already have a role (the gene
    // matrix, a multi-dimensional matrix): the modality is added to that role.
    (cur.modalities || []).forEach(m => {
      const p = WIZ_OVERVIEW.modalityPath(m.source);
      if (!p) return;
      const r = `Modality “${m.name}”`;
      const e = out.get(p);
      if (e) { e.role += ` + ${r}`; e.roles.push(r); e.sig += `|${m.name}`; } else set(p, r, m.name);
    });
    return out;
  },

  // ---- model --------------------------------------------------------------
  // intro: the complete introspection result; cur/base: current and initial
  // `current` objects.
  buildModel(intro, cur, base) {
    intro = intro || {};
    const A = WIZ_OVERVIEW, P = A.path;
    const now = A.assignments(intro, cur);
    const was = base ? A.assignments(intro, base) : now;
    const sel_ = (css) => ({ sel: css });
    // A name inside a quoted CSS attribute selector: CSS.escape also handles
    // line breaks and control characters, which a bare quote/backslash escape
    // leaves as an invalid selector (querySelector would throw).
    const q = (s) => (typeof CSS !== "undefined" && CSS.escape) ? CSS.escape(String(s))
      : String(s).replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ").replace(/\r/g, "\\d ");

    const groups = new Map(A.GROUPS.map(g => [g.key, { key: g.key, label: g.label, rows: [] }]));
    const push = (gk, row) => groups.get(gk).rows.push(row);
    const spatialOn = cur && (cur.mode === "2d" || cur.mode === "3d");
    const obsmDesc = new Map((intro.obsm || []).map(o => [o.name, o]));
    const inCands = (list, k) => (intro[list] || []).some(c => c.obsm_key === k);
    const ambiguous = (k) => inCands("spatial_candidates", k) && inCands("embedding_candidates", k);

    // The mapping control behind a role (null: nothing the user can change,
    // such as the cell IDs).
    const readyTarget = (role, path) => {
      // The path quotes the column name like JSON (P()), so a name holding a
      // line break, a quote or a backslash must be decoded, not read raw —
      // otherwise the selector below misses the row.
      const m = path.match(/^obs\[(".*")\]$/s);
      let name;
      if (m) { try { name = JSON.parse(m[1]); } catch { name = m[1].slice(1, -1); } }
      const cb = (list) => name == null ? null : sel_(`#${list} .cb-row[data-value="${q(name)}"] input`);
      if (role.startsWith("Spatial coordinates")) return sel_("#map-spatial-key");
      if (role.startsWith("Cell type")) return sel_("#map-celltype");
      if (role === "Section") return sel_("#map-section");
      if (role.startsWith("Cell Type Hierarchy")) return cb("map-ct-hier-list") || sel_("#map-ct-hier-list");
      if (role.startsWith("Niche level")) return cb("map-niche-hier-list") || sel_("#map-niche-hier-list");
      if (role === "Niche") return cb("map-niches-list");
      if (role === "Categorical annotation") return cb("map-extra-cat-list");
      if (role === "Continuous annotation") return cb("map-cont-list");
      if (role.startsWith("Colors for")) return sel_("#map-celltype-color");
      if (role === "Gene expression") return sel_("#map-genes-source");
      if (role.startsWith("Modality")) {
        const src = A.modalitySource(path);
        return src ? sel_(`#modalities-list .mod-row[data-source="${q(src)}"] .mod-include`) : null;
      }
      return null;
    };
    // One row: state + action are derived here, in one place.
    const row = (gk, p) => {
      const c = now.get(p.path), b = was.get(p.path);
      let state, role = c ? c.role : "—";
      if (c) state = (b && b.role === c.role && b.sig === c.sig) ? "auto" : "manual";
      else state = "unused";
      let action = "ready", note = p.note || "";
      if (p.invalid && c) { action = "required"; note = p.invalid; }
      else if (state === "unused") {
        if (p.actionable) action = "review";
        else note = note || "No PointillViz function uses this.";
      } else if (state === "auto" && p.uncertain) { action = "review"; note = p.uncertain; }
      // An assigned row opens the field(s) where its roles are set, whichever
      // control that is (the cell type's own select, the hierarchy list, the
      // Modalities row ...), so the user can see where it was filled in or
      // selected: one target per role, in role order. An unassigned row
      // keeps the control that could use it (p.target).
      let targets = [];
      if (c) {
        const seen = new Set();
        for (const r of c.roles) {
          const t = readyTarget(r, p.path) || (c.roles.length === 1 ? p.target : null);
          if (t && !seen.has(t.sel)) { seen.add(t.sel); targets.push(t); }
        }
        if (!targets.length && p.target) targets = [p.target];
      } else if (p.target) targets = [p.target];
      const target = targets[0] || null;
      push(gk, { path: p.path, role, roles: c ? c.roles.slice() : [], count: c ? c.roles.length : 0,
                 assignment: state, action, note, target, targets, preview: p.preview || null });
    };
    // Explicit preview descriptor for the AnnData preview card — never parsed
    // back out of the rendered path. Synthetic "missing" rows have none.
    const pv = (category, key) => (key === undefined ? { category } : { category, key: String(key) });

    // X / raw
    if (intro.X) row("X", { path: "X", actionable: true, preview: pv("X"),
      target: sel_("#map-genes-source"), note: "" });
    if (intro.raw && intro.raw.present) row("X", { path: "raw.X", actionable: true, preview: pv("raw.X"),
      target: sel_("#map-genes-source") });

    // obs
    push("obs", { path: "obs_names", role: "Cell IDs", roles: ["Cell IDs"], count: 1, targets: [], assignment: "auto", action: "ready", note: "", target: null,
                  preview: pv("obs_names") });
    const colorNames = new Set((intro.obs || []).filter(o => o.looks_like_colors).map(o => o.name));
    (intro.obs || []).forEach(o => {
      const isCat = !!o.is_categorical_like && !colorNames.has(o.name);
      const target = colorNames.has(o.name) ? sel_("#map-celltype-color")
        : isCat ? sel_(`#map-niches-list .cb-row[data-value="${q(o.name)}"] input, #map-extra-cat-list .cb-row[data-value="${q(o.name)}"] input`)
        : o.is_numeric ? sel_(`#map-cont-list .cb-row[data-value="${q(o.name)}"] input`) : null;
      row("obs", { path: P("obs", o.name), preview: pv("obs", o.name),
        actionable: colorNames.has(o.name) || isCat || !!o.is_numeric, target });
    });

    // var
    push("var", { path: "var_names", role: "Gene names", roles: ["Gene names"], count: 1, targets: [], assignment: "auto", action: "ready", note: "", target: null,
                  preview: pv("var_names") });
    (intro.var_columns || []).forEach(c => row("var", { path: P("var", c.name), preview: pv("var", c.name), actionable: false }));

    // obsm
    const invalidDims = (k) => {
      const d = obsmDesc.get(k), need = cur && cur.mode === "3d" ? 3 : 2;
      return d && d.shape && d.shape[1] !== need ? `${cur.mode.toUpperCase()} needs exactly ${need} columns; this has ${d.shape[1]}.` : "";
    };
    (intro.obsm || []).forEach(o => {
      const asSpatial = spatialOn && cur.spatialKey === o.name;
      // A matrix offered only as a modality (the Modalities field shows when
      // there are two or more candidates) is reviewed there.
      const modCand = (intro.modality_candidates || []).length >= 2
        && (intro.modality_candidates || []).some(c => c.source === `obsm/${o.name}`);
      const actionable = ["spatial_candidates", "embedding_candidates", "dense_matrix_candidates"].some(l => inCands(l, o.name)) || modCand;
      let target = null;
      if (inCands("spatial_candidates", o.name)) target = sel_("#map-spatial-key");
      else if (inCands("embedding_candidates", o.name)) target = sel_(`#embedding-list input[type=checkbox][data-emb="${q(o.name)}"]`);
      else if (inCands("dense_matrix_candidates", o.name)) target = sel_(`#obsm-matrix-list input[type=checkbox][data-obsm="${q(o.name)}"]`);
      else if (modCand) target = sel_(`#modalities-list .mod-row[data-source="obsm/${q(o.name)}"] .mod-include`);
      let uncertain = "";
      if (ambiguous(o.name)) uncertain = "Ambiguous: the name does not say whether this is spatial or an embedding.";
      else if (asSpatial && (intro.uns_scalars || {}).spatial_units == null && cur.units === (base || cur).units && !cur.pixelSize)
        uncertain = "No spatial units found in the file — confirm Units.";
      row("obsm", { path: P("obsm", o.name), preview: pv("obsm", o.name), actionable, target,
        invalid: asSpatial ? invalidDims(o.name) : "", uncertain });
    });
    if (spatialOn && (!cur.spatialKey || !obsmDesc.has(cur.spatialKey))) {
      push("obsm", { path: "obsm[?]", role: `Spatial coordinates (${cur.mode.toUpperCase()})`, roles: [], count: 0, assignment: "missing",
        action: "required", note: "Choose a coordinate matrix, or switch Interpretation to Non-spatial.", target: sel_("#map-spatial-key"), targets: [sel_("#map-spatial-key")] });
    }

    // layers
    (intro.layers || []).forEach(l => row("layers", { path: P("layers", l.name), preview: pv("layers", l.name),
      actionable: true, target: sel_("#map-genes-source") }));

    // uns: image / polygon / boundary candidates replace their parent key row.
    const expanded = new Set();
    (intro.images_candidates || []).forEach(c => { expanded.add("spatial");
      row("uns", { path: WIZ_OVERVIEW.imagePath(c), preview: WIZ_OVERVIEW.storeLayer(c) ? null : pv("image", WIZ_OVERVIEW.imageSource(c)), actionable: true,
        target: sel_(`#images-list input[data-image="${q(WIZ_OVERVIEW.imageSource(c))}"]`) }); });
    (intro.boundaries_candidates || []).forEach(b => {
      if (String(b.source || "").startsWith("obsm.")) return;
      expanded.add("spatial");
      row("uns", { path: WIZ_OVERVIEW.boundaryPath(b), preview: pv("boundaries", WIZ_OVERVIEW.boundarySource(b)), actionable: true,
        note: (b.section_ids || []).length > 1 ? `In ${b.section_ids.length} sections.` : "",
        target: sel_(`#boundaries-list input[data-boundary="${q(WIZ_OVERVIEW.boundarySource(b))}"]`) });
    });
    (intro.polygon_candidates || []).forEach(c => { expanded.add("polygons");
      row("uns", { path: WIZ_OVERVIEW.polygonPath(c), preview: WIZ_OVERVIEW.storeLayer(c) ? null : pv("polygons", WIZ_OVERVIEW.polygonSource(c)), actionable: true,
        target: sel_(`#polygons-list input[data-polygon="${q(WIZ_OVERVIEW.polygonSource(c))}"]`) }); });
    (intro.uns_keys || []).forEach(k => {
      if (expanded.has(k)) return;
      row("uns", { path: P("uns", k), preview: pv("uns", k), actionable: k === "spatial_units",
        target: k === "spatial_units" ? sel_("#map-spatial-units") : null });
    });

    // varm / obsp / varp — not used by conversion
    for (const gk of ["varm", "obsp", "varp"]) {
      (intro[gk] || []).forEach(e => row(gk, { path: P(gk, e.name), preview: pv(gk, e.name), actionable: false,
        note: "Not used by conversion yet." }));
    }

    const list = A.GROUPS.map(g => groups.get(g.key)).filter(g => g.rows.length);
    const counts = { ready: 0, review: 0, required: 0 };
    list.forEach(g => g.rows.forEach(r => { counts[r.action]++; }));
    return { groups: list, counts };
  },

  // ---- DOM ------------------------------------------------------------------
  // `host` is the element holding the per-band cells ([data-ov-band="…"],
  // one per WIZ_OVERVIEW_GROUPS band); a host with a single [data-ov-body]
  // gets every band in order. handlers: { onJump(row, nth), onPreview(row),
  // selectedPath }; a bare function is onJump. Two separate actions per row:
  //   the AnnData path (first column)  → onPreview  (opens the data preview)
  //   the Assigned badge               → onJump     (the mapping field that
  //                                       uses it, or could; `nth` counts the
  //                                       clicks so a row used by several
  //                                       fields visits each in turn)
  // The row itself is never clickable.
  render(host, model, handlers) {
    const h = typeof handlers === "function" ? { onJump: handlers } : (handlers || {});
    const doc = host.ownerDocument;
    const esc = (s) => String(s).replace(/[&<>"']/g, c => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const S = WIZ_OVERVIEW_STATES, AC = WIZ_OVERVIEW_ACTIONS;
    const bands = Array.from(new Set(WIZ_OVERVIEW_GROUPS.map(g => g.band)));
    const cells = new Map(Array.from(host.querySelectorAll("[data-ov-band]")).map(c => [c.dataset.ovBand, c]));
    const single = cells.size ? null : host.querySelector("[data-ov-body]");
    if (!cells.size && !single) return;
    if (single) single.innerHTML = "";

    const rowHtml = (r) => {
      const ac = AC[r.action], st = S[r.assignment];
      const selected = !!(r.preview && h.selectedPath === r.path);
      const field = `<code class="wiz-ov-path">${esc(r.path)}</code>`;
      const n = r.count || 0, hasTarget = !!(r.target || (r.targets && r.targets.length));
      let badge;
      if (r.action === "required") {
        const inner = `<span class="material-symbols-outlined" aria-hidden="true">${ac.icon}</span>${esc(ac.label)}`;
        badge = hasTarget
          ? `<button type="button" class="wiz-ov-badge wiz-ov-badge--required wiz-ov-action" aria-label="${esc(ac.label)}: open the mapping field for ${esc(r.path)}">${inner}</button>`
          : `<span class="wiz-ov-badge wiz-ov-badge--required">${inner}</span>`;
      } else {
        // Assigned / Not assigned; which field(s) and how is in the tooltip.
        // An entry used by several fields still visits each in turn on click.
        const how = n ? `${r.roles.join(", ")} (${st.label})` : "not assigned";
        const tab = n ? (WIZ_OVERVIEW_ROLE_ICONS.find(([re]) => re.test(r.roles[0])) || [])[1] : null;
        const icon = n ? (tab || "check_circle") : hasTarget ? "add" : "remove";
        const cls = `wiz-ov-count wiz-ov-count--${n === 0 ? "none" : n === 1 ? "one" : "many"}`;
        const word = n ? "Assigned" : "Not assigned";
        const inner = `<span class="material-symbols-outlined" aria-hidden="true">${icon}</span>${word}`;
        badge = hasTarget
          ? `<button type="button" class="${cls} wiz-ov-action" title="${esc(how)}" aria-label="${word}${n ? `: ${esc(how)}` : ""} — ${n ? "go to the mapping field" : "open the field that could use it"} for ${esc(r.path)}">${inner}</button>`
          : `<span class="${cls}" title="${esc(how)}" aria-label="${word}${n ? `: ${esc(how)}` : ""}">${inner}</span>`;
      }
      return `<tr class="wiz-ov-row wiz-ov-row--${r.action}${selected ? " is-previewed" : ""}" data-ov-path="${esc(r.path)}" data-ov-assignment="${r.assignment}" data-ov-action="${r.action}" data-ov-count="${n}">
          <td data-label="AnnData field" data-short="Field">${r.preview
            ? `<button type="button" class="wiz-ov-field" aria-label="Preview ${esc(r.path)}" aria-pressed="${selected}">${field}</button>`
            : field}</td>
          <td data-label="Assigned" data-short="Assigned">${badge}${r.note ? `<span class="wiz-ov-note">${esc(r.note)}</span>${typeof PARAM_HELP !== "undefined" ? PARAM_HELP.html(r.path, r.note) : ""}` : ""}</td></tr>`;
    };

    for (const band of bands) {
      const cell = single || cells.get(band);
      if (!cell) continue;
      if (!single) Array.from(cell.querySelectorAll(".wiz-ov-table, .wiz-ov-empty")).forEach(e => e.remove());
      const groups = model.groups.filter(g => (WIZ_OVERVIEW_GROUPS.find(d => d.key === g.key) || {}).band === band);
      if (!groups.length) {
        const text = model.groups.length ? (WIZ_OVERVIEW_BAND_EMPTY[band] || "") : "Nothing to list yet — analyze an AnnData file first.";
        if (text) {
          const p = doc.createElement("p");
          p.className = "wiz-ov-empty"; p.textContent = text;
          cell.appendChild(p);
        }
        continue;
      }
      const table = doc.createElement("table");
      table.className = "wiz-ov-table";
      table.innerHTML = `<thead><tr><th scope="col">AnnData field</th><th scope="col">Assigned</th></tr></thead>`;
      for (const g of groups) {
        const tb = doc.createElement("tbody");
        tb.dataset.ovGroup = g.key;
        // A band with ONE container needs no group heading; several (X and
        // raw + layers, or the unused containers) keep theirs.
        tb.innerHTML = (groups.length > 1 ? `<tr class="wiz-ov-group"><th scope="rowgroup" colspan="2">${esc(g.label)}</th></tr>` : "")
          + g.rows.map(rowHtml).join("");
        table.appendChild(tb);
      }
      cell.appendChild(table);
    }
    // Wire after the DOM is complete (one pass for every band).
    host.querySelectorAll("tr[data-ov-path]").forEach(tr => {
      const r = model.groups.flatMap(g => g.rows).find(x => x.path === tr.dataset.ovPath);
      if (!r) return;
      const fb = tr.querySelector(".wiz-ov-field");
      if (fb) fb.addEventListener("click", () => h.onPreview && h.onPreview(r));
      const ab = tr.querySelector(".wiz-ov-action");
      if (ab) ab.addEventListener("click", () => {
        const nth = +(ab.dataset.nth || 0);
        ab.dataset.nth = String(nth + 1);
        if (h.onJump) h.onJump(r, nth);
      });
    });
  },
};
