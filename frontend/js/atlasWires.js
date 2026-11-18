// PointillViz — Atlas import · the Wires view.
//
// The atlas report (atlasImport.js) seen the way the Map step's Wires view sees a file: the
// entries every section holds on the left, PointillViz's tabs on the right, one wire for every
// assignment. The report's tiles are only hidden from view: every control stays in them and
// stays the only truth, so ATLAS_IMPORT.buildSchema() reads the same form in either view.
//
//   The switch     Tiles | Wires on a strip above the report: the Map step's switch, with its
//                  one remembered choice (PB.viewSwitch, PB.savedView)
//   Wires          what ATLAS_IMPORT.buildSchema() would send, read again after every change
//   Sinks          the ways an entry can be patched, read from the form's own options and
//                  toggles. A patch (PB.patchbay) is one write to one of them, with a real
//                  change event; a row's Shared / Per section pill clicks its tile's own pill.
//   A destination  opens what its tile holds: the chooser's own picker beside the row, or the
//                  tile itself raised as a card over the board
//   The import     the tiles' job, action bar and log. While it runs the wires carry a pulse and
//                  the sections fill as the job's log names them; once the atlas is written each
//                  tab ticks, and what was asked for and not kept says so.
//
// atlasImport.js calls mount() after each report is drawn, and onImport() as its job goes.
const ATLAS_WIRES = (() => {
  "use strict";

  // ==========================================================================
  // Destinations, in the order of the entries that feed them, so wires run parallel.
  // `chip`: the chooser whose picker opens beside the row. `tile`: the tile raised as a card,
  // `focus` the control that takes the focus in it. `help`: where the tile's own "?" is, whose
  // words this row's "?" shows. A `parent` row is a second port under its parent.
  // ==========================================================================
  const DST = [
    { key: "space",    group: "Where",    icon: "my_location",  name: "Space",               chip: "atlas-spatial-chip", help: ["#atlas-tile-space .bn-tile-head .pv-help"] },
    { key: "embed",    group: "Where",    icon: "scatter_plot", name: "Embedding",           tile: "atlas-tile-embs", help: ["#atlas-tile-embs .bn-tile-head .pv-help"] },
    { key: "mats",     group: "Features", icon: "science",      name: "Multi-dimensional",   tile: "atlas-tile-mats", help: ["#atlas-tile-mats .bn-tile-head .pv-help"] },
    { key: "genes",    group: "Features", icon: "genetics",     name: "Genes",               chip: "atlas-expr-chip", help: [".bn1-at-choose:has(#atlas-expr) .pv-help"] },
    { key: "sections", group: "Cells",    icon: "stacks",       name: "Sections",            chip: "atlas-split-chip", help: [".bn1-at-choose:has(#atlas-split) .pv-help", "#atlas-tile-sections .bn-tile-head .pv-help"] },
    { key: "types",    group: "Cells",    icon: "cell_tower",   name: "Cell types",          chip: "atlas-ct-chip", help: ["#atlas-tile-types .bn-tile-head .pv-help"] },
    { key: "cthier",   group: "Cells",    icon: "account_tree", name: "Cell Type Hierarchy", parent: "types", tile: "atlas-tile-types", focus: "#atlas-ct-hier input:not(:disabled)", help: ["#atlas-tile-types .bn1-at-sub .pv-help"] },
    { key: "cats",     group: "Cells",    icon: "category",     name: "Categories",          tile: "atlas-tile-cats", help: ["#atlas-tile-cats .bn-tile-head .pv-help"] },
    { key: "conts",    group: "Cells",    icon: "linear_scale", name: "Overlays",            tile: "atlas-tile-conts", help: ["#atlas-tile-conts .bn-tile-head .pv-help"] },
    { key: "covs",     group: "Cells",    icon: "view_agenda",  name: "Groups",              tile: "atlas-tile-covs", help: ["#atlas-tile-covs .bn-tile-head .pv-help"] },
    { key: "units",    group: "About",    icon: "straighten",   name: "Units",               tile: "atlas-tile-space", focus: "#atlas-units", help: ["#atlas-tile-space .bn-tile-head .pv-help"] },
    { key: "card",     group: "About",    icon: "badge",        name: "Home card",           tile: "atlas-tile-card", focus: "#atlas-title", help: ["#atlas-tile-card .bn-tile-head .pv-help"] },
  ];
  const BY = new Map(DST.map((d) => [d.key, d]));
  const ORDER = new Map(DST.map((d, i) => [d.key, i]));
  // Opened from their row even with nothing in the file to patch to them.
  const OPENABLE = new Set(["space", "units", "card"]);

  // The left column, under its sections: the containers the entries come from.
  const GROUPS = [
    { key: "obsm", label: ".obsm" },
    { key: "X", label: ".X" },
    { key: "obs", label: ".obs" },
  ];

  const HELP = "Drag from a port on the left to a port on the right, or click one and then the other. While you patch, only what can connect stays lit.\n"
    + "Click a wire to take it out. Shared or Per section on a row sets that entry's scope.\n"
    + "Click a tab's name for its settings. Everything can also be done from the keyboard: Enter on a port, the arrow keys to walk what it can reach, Enter again.";

  const S = {
    view: "tiles",
    page: null,        // the report's .bn1-at on screen
    grid: null,        // its tiles
    strip: null,
    seg: null,
    lane: null,        // the sections tile's messages, while the tiles are out of sight
    board: null,       // #atlas-board, kept from one report to the next
    bay: null,         // patching on it (PB.patchbay)
    rows: new Map(),   // path -> row element
    groups: new Map(), // group key -> group element
    unfolded: new Set(),
    entries: [],       // the left rows of this report, in file order
    ctx: null,         // what the last render read
    drawIn: true,      // the next set of wires draws itself in
    frame: 0,
    mo: null,
    raised: null,      // the tile raised as a card
    job: null,         // { phase: "run" | "done", status: Map key -> glyph, settled, result, schema }
    timers: new Set(),
  };

  const $ = (id) => document.getElementById(id);
  const PBX = () => (typeof window !== "undefined" && window.PB) || null;
  const report = () => (typeof ATLAS_IMPORT !== "undefined" && ATLAS_IMPORT.report) || null;
  const reduced = () => typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const count = (n) => (n == null ? "" : BENCH.fmt(n));
  const isOn = () => S.view === "wires";
  const elem = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const iconEl = (name, cls) => {
    const e = elem("span", `material-symbols-outlined${cls ? ` ${cls}` : ""}`, name);
    e.setAttribute("aria-hidden", "true");
    return e;
  };
  const nameList = (names) => (names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""}` : "");
  const srcEl = (path) => S.rows.get(path) || null;
  const dstEl = (key) => (S.board ? S.board.querySelector(`#atlas-wires-dst .pb-dst[data-dst="${key}"]`) : null);
  const importing = () => !!S.job;
  const later = (fn, ms) => {
    const t = setTimeout(() => { S.timers.delete(t); fn(); }, ms);
    S.timers.add(t);
  };
  const clearTimers = () => { for (const t of S.timers) clearTimeout(t); S.timers.clear(); };

  // An entry's path: "obsm/<key>", "expr/<X or layers/name>", "obs/<column>".
  const split = (path) => {
    const i = path.indexOf("/");
    return { box: path.slice(0, i), name: path.slice(i + 1) };
  };

  // ==========================================================================
  // The report's entries, as the left column shows them
  // ==========================================================================
  function entriesOf(r) {
    const out = [];
    for (const k of Object.keys(r.obsm || {})) out.push({ path: `obsm/${k}`, group: "obsm", key: k });
    const ex = r.expression || { sources: [], default: "X" };
    const sources = ex.sources.length ? ex.sources : [{ source: ex.default || "X" }];
    for (const e of sources) out.push({ path: `expr/${e.source}`, group: "X", key: e.source, info: e });
    const names = new Set([
      ...Object.keys(r.categoricals || {}), ...(r.numeric_obs || []),
      ...Object.keys(r.section_covariates || {}), ...((r.split && r.split.candidates) || []).map((c) => c.obs),
    ]);
    for (const k of [...names].sort()) out.push({ path: `obs/${k}`, group: "obs", key: k });
    return out;
  }

  // What a row says: glyph, name, a small picture or value, a number. A scan reads metadata,
  // so the pictures are the ones the report has: a categorical's levels.
  function describe(e, r, ctx) {
    const P = PBX();
    const out = { glyph: "data_object", name: e.key, title: e.key, pic: null, value: "", num: "" };
    if (e.group === "obsm") {
      const v = r.obsm[e.key] || {};
      const space = ctx.schema.spatial && ctx.schema.spatial.obsm_key === e.key;
      out.glyph = space || /spatial/i.test(e.key) ? "my_location" : v.n_dims === 2 ? "scatter_plot" : "science";
      out.num = v.consistent === false || !(v.n_dims > 0) ? "≠" : `${count(v.n_dims)}${v.names_differ ? " ≠" : ""}`;
      const names = v.channel_names || [];
      if (names.length) out.title = `${e.key}: ${names.slice(0, 8).join(", ")}${names.length > 8 ? ", …" : ""}`;
      if (v.consistent === false) out.title = `${e.key}: its width differs between sections`;
    } else if (e.group === "X") {
      out.glyph = "grid_on";
      out.name = e.key.replace(/^layers\//, "");
      out.title = e.key;
      if (e.info && e.info.integer != null) out.value = e.info.integer ? "counts" : "values";
      out.num = count(r.genes.n_union != null ? r.genes.n_union : r.genes.n_common);
    } else {
      const cat = (r.categoricals || {})[e.key];
      const cov = (r.section_covariates || {})[e.key];
      const cand = ((r.split && r.split.candidates) || []).find((c) => c.obs === e.key);
      if (cat && !cat.too_many) {
        out.glyph = "category";
        const prev = ATLAS_IMPORT._catPreview(cat);
        if (P && prev) out.pic = P.swatches(prev, { w: 84, h: 8, total: r.total_cells });
        out.num = `${cat.n_levels}${cat.identical_across_sections ? "" : " ∪"}`;
      } else if (cat) {
        out.glyph = "tag";
        out.num = count(cat.n_levels);
        out.title = `${e.key}: too many levels to be a colouring`;
      } else if ((r.numeric_obs || []).includes(e.key)) {
        out.glyph = "linear_scale";
      } else if (cov) {
        out.glyph = "view_agenda";
        out.value = cov.levels.slice(0, 3).join(", ") + (cov.levels.length > 3 ? ", …" : "");
        out.valueTitle = cov.levels.join(", ");
        out.num = String(cov.n_levels);
      } else if (cand) {
        out.glyph = "view_agenda";
        out.num = String(cand.n_sections);
      }
    }
    return out;
  }

  // ==========================================================================
  // Sinks: every way an entry can be patched, read from the form's own controls
  // ==========================================================================
  const fire = (el, types) => { for (const t of types) el.dispatchEvent(new Event(t, { bubbles: true })); };
  const writeSelect = (el, v) => { el.value = v; fire(el, ["input", "change"]); };
  const writeCheck = (cb, on) => { if (cb.checked !== on) { cb.checked = on; fire(cb, ["input", "change"]); } };
  const hasOption = (sel, v) => !!sel && [...sel.options].some((o) => o.value === v && !o.disabled);
  const toggleOf = (id, v) => { const h = $(id); return h ? [...h.querySelectorAll('input[type="checkbox"]')].find((i) => i.value === v) || null : null; };

  function selectSink(dst, sel, value, blank) {
    if (!hasOption(sel, value)) return null;
    return {
      dst, on: () => sel.value === value,
      set: () => writeSelect(sel, value),
      clear: blank ? () => writeSelect(sel, "") : null,
    };
  }
  function checkSink(dst, cb) {
    if (!cb || cb.disabled) return null;      // an identifier, or a hierarchy that is full
    return { dst, on: () => cb.checked, set: () => writeCheck(cb, true), clear: () => writeCheck(cb, false) };
  }

  function sinksOf(path) {
    const out = [];
    const add = (s) => { if (s) out.push(s); };
    const { box, name } = split(path);
    if (box === "obsm") {
      const sp = $("atlas-spatial");
      // A locked field: a wire into Space opens its picker, never takes Space away.
      add(selectSink("space", sp, name, false));
      add(checkSink("embed", toggleOf("atlas-embs", name)));
      // The positions are not also a matrix (buildSchema leaves that one out).
      if (!sp || sp.value !== name) add(checkSink("mats", toggleOf("atlas-mats", name)));
    } else if (box === "expr") {
      add(selectSink("genes", $("atlas-expr"), name, false));
    } else if (box === "obs") {
      add(selectSink("sections", $("atlas-split"), name, true));
      const ct = $("atlas-celltype");
      add(selectSink("types", ct, name, true));
      // Coarser levels belong to a cell-type column: without one the schema sends none.
      if (ct && ct.value) add(checkSink("cthier", toggleOf("atlas-ct-hier", name)));
      add(checkSink("cats", toggleOf("atlas-cats", name)));
      add(checkSink("conts", toggleOf("atlas-conts", name)));
      add(checkSink("covs", toggleOf("atlas-covs", name)));
    }
    return out;
  }
  // While an import runs, or once it has, the board is a record of what was sent.
  const sinks = (path) => (importing() ? [] : sinksOf(path));

  // ==========================================================================
  // What the form says now: the schema, and the wires it makes
  // ==========================================================================
  // The hierarchy's verdict, as the tile shows it: null when it holds or nothing is ticked.
  function hierVerdict() {
    const out = $("atlas-ct-hier-report");
    if (!out || out.hidden) return null;
    const shared = out.querySelector(".hier-shared");
    if (shared) return { text: shared.dataset.chip || "", label: shared.dataset.summary || shared.dataset.chip || "" };
    const warn = out.querySelector(".bn-msg--warn .bn-msg-text");
    if (warn) return { text: warn.textContent, label: warn.textContent };
    return null;
  }

  // The sections tile's problems that are the Sections tab's, from the report and the
  // rescan's own message.
  function sectionProblems(r) {
    const out = [];
    const msg = $("atlas-split-msg");
    if (msg && !msg.hidden) out.push(msg.textContent.trim());
    if (r.split && r.split.obs && r.split.n_missing) out.push(`${r.split.n_missing.toLocaleString("en-US")} cells have no ${r.split.obs}, so they are left out`);
    if ((r.errors || []).length) out.push(`${r.errors.length} file${r.errors.length > 1 ? "s" : ""} failed to scan`);
    return out;
  }

  function context() {
    const schema = ATLAS_IMPORT.buildSchema();
    const hier = hierVerdict();
    const known = new Set(S.entries.map((e) => e.path));
    const wires = [], seen = new Set();
    const add = (path, key, state) => {
      const id = `${path}>${key}`;
      if (seen.has(id) || !known.has(path)) return;
      seen.add(id);
      wires.push({
        id, state: state || "dim", data: { path, dst: key },
        from: () => { const e = srcEl(path); return e && e.port; },
        to: () => { const e = dstEl(key); return e && e.port; },
      });
    };
    if (schema.spatial && schema.spatial.obsm_key) add(`obsm/${schema.spatial.obsm_key}`, "space");
    for (const e of schema.embeddings || []) add(`obsm/${e.obsm_key}`, "embed");
    for (const m of schema.obsm_matrices || []) add(`obsm/${m.name}`, "mats");
    if (schema.genes && schema.genes.enabled) add(`expr/${schema.genes.source}`, "genes");
    if (schema.split_obs) add(`obs/${schema.split_obs}`, "sections");
    if (schema.celltype_obs) add(`obs/${schema.celltype_obs}`, "types");
    for (const c of schema.celltype_hierarchy_obs || []) add(`obs/${c}`, "cthier", hier ? "amber" : "dim");
    for (const c of schema.extra_categorical_obs || []) add(`obs/${c}`, "cats");
    for (const c of schema.extra_continuous_obs || []) add(`obs/${c}`, "conts");
    for (const c of schema.section_covariate_obs || []) add(`obs/${c}`, "covs");
    const byDst = new Map(), bySrc = new Map();
    for (const w of wires) {
      if (!byDst.has(w.data.dst)) byDst.set(w.data.dst, []);
      byDst.get(w.data.dst).push(w);
      if (!bySrc.has(w.data.path)) bySrc.set(w.data.path, []);
      bySrc.get(w.data.path).push(w.data.dst);
    }
    const patchable = new Set();
    for (const e of S.entries) for (const s of sinksOf(e.path)) patchable.add(s.dst);
    // Shared or per section, for each embedding and matrix in the schema.
    const scope = new Map();
    for (const e of schema.embeddings || []) scope.set(e.obsm_key, !!e.shared);
    for (const m of schema.obsm_matrices || []) scope.set(m.name, !!m.shared);
    return { schema, wires, byDst, bySrc, patchable, hier, scope };
  }

  // ==========================================================================
  // The board: built once, filled for each report
  // ==========================================================================
  function build() {
    if (S.board) return;
    const P = PBX();
    S.strip = elem("div", "bn1-at-strip");
    S.strip.innerHTML = `<div class="bn1-at-strip-info"></div><span class="bn-tile-end"></span>`;
    S.seg = P.viewSwitch({ id: "atlas-view-seg", get: () => S.view, set: setView });
    S.strip.querySelector(".bn-tile-end").append(S.seg);
    S.lane = elem("div", "bn1-at-msgs");
    S.board = elem("div", "pb-board");
    S.board.id = "atlas-board";
    S.board.setAttribute("role", "group");
    S.board.setAttribute("aria-label", "Map the sections' entries to tabs");
    S.board.tabIndex = -1;
    S.board.innerHTML = `
      <section class="pb-col pb-col--src" aria-label="Your file">
        <header class="pb-col-head"><span class="material-symbols-outlined bn-tile-icon" aria-hidden="true">description</span><span class="bn-tile-label">Your file</span></header>
        <div class="pb-col-scroll" id="atlas-wires-src"></div>
      </section>
      <div class="pb-gutter">
        <div class="pb-gutter-head">
          <span class="pb-patch-hint" aria-hidden="true"><i></i><b></b><i></i></span><span class="pb-patch-word">Drag</span>
          <button type="button" class="pv-help" aria-label="About patching" aria-expanded="false" aria-controls="pv-help-pop">?</button>
        </div>
      </div>
      <section class="pb-col pb-col--dst" aria-label="PointillViz tabs">
        <header class="pb-col-head"><span class="material-symbols-outlined bn-tile-icon" aria-hidden="true">dashboard</span><span class="bn-tile-label">PointillViz</span></header>
        <div class="pb-col-scroll" id="atlas-wires-dst"></div>
      </section>`;
    S.board.querySelector(".pb-gutter-head .pv-help").dataset.help = HELP;
    buildDst();
    S.bay = P.patchbay(S.board, {
      srcRows: () => S.entries.map((e) => [e.path, srcEl(e.path)]).filter((x) => x[1]),
      dstRows: () => DST.map((d) => [d.key, dstEl(d.key)]).filter((x) => x[1]),
      sinks,
      open: openDst,
      armed: offer,
      disarmed: unoffer,
      live: () => isOn() && !!S.page && S.page.isConnected && P.step() === "upload",
      click: onClick,
    });
    P.on("view", ({ view }) => { if (S.page && view !== S.view) { disarm(); apply(view, false); } });
    P.on("step", ({ step }) => { if (step !== "upload") disarm(); else if (isOn()) S.bay.board.redraw(); });
  }

  function buildDst() {
    const host = S.board.querySelector("#atlas-wires-dst");
    let groupEl = null, group = null;
    for (const d of DST) {
      if (d.group !== group) {
        group = d.group;
        groupEl = elem("div", "pb-group");
        groupEl.dataset.dstGroup = group;
        const head = elem("div", "pb-group-head");
        head.append(elem("b", "", group));
        groupEl.append(head);
        host.append(groupEl);
      }
      const row = elem("div", `pb-dst${d.parent ? " wires-sub" : ""}`);
      row.dataset.dst = d.key;
      const port = elem("button", "pb-port");
      port.type = "button";
      port.title = "Drag to a port";
      port.setAttribute("aria-label", `Patch ${d.parent ? `${BY.get(d.parent).name} ${d.name}` : d.name}`);
      const main = elem("button", "pb-dst-main");
      main.type = "button";
      main.append(iconEl(d.icon, "pb-dst-icon"), elem("span", "pb-dst-name", d.name), elem("span", "pb-dst-value"));
      const end = elem("span", "pb-dst-end");
      const plus = elem("button", "pb-dst-add", "+");
      plus.type = "button";
      plus.setAttribute("aria-label", `Add ${d.name}`);
      end.append(elem("span", "wires-glyph"), plus);
      row.append(port, main, end);
      row.port = port;
      groupEl.append(row);
    }
  }

  // ==========================================================================
  // Mounting: the report was drawn anew (a scan, or a scan again)
  // ==========================================================================
  function mount() {
    const P = PBX(), r = report();
    const page = document.querySelector("#atlas-scan-report .bn1-at");
    const grid = page && page.querySelector(".bn1-at-grid");
    if (!P || !r || !page || !grid || typeof BENCH === "undefined") return;
    closeRaised("switch");
    if (S.bay) S.bay.disarm();
    clearTimers();
    build();
    S.page = page;
    S.grid = grid;
    S.job = null;
    page.insertBefore(S.strip, grid);
    page.insertBefore(S.lane, grid);
    page.append(S.board);
    fillStrip(r);
    const src = S.board.querySelector("#atlas-wires-src");
    src.replaceChildren();
    S.rows.clear();
    S.groups.clear();
    S.unfolded.clear();
    S.entries = entriesOf(r);
    S.drawIn = true;
    const head = S.board.querySelector(".pb-col--src .pb-col-head");
    head.querySelector(".bn-tile-icon").textContent = r.source_file ? (r.stores ? "deployed_code" : "description") : "folder_open";
    head.querySelector(".bn-tile-label").textContent = r.source_file ? (r.stores ? "Your store" : "Your file") : "Your folder";
    watch(grid);
    apply(P.savedView(), false);
  }

  // Every change to the form redraws the board: at once for a change event (a patch's spark
  // finds its new wire), on the next frame for the rest (a verdict, a scope, a section ticked).
  function watch(grid) {
    if (S.mo) S.mo.disconnect();
    S.mo = new MutationObserver(() => schedule());
    S.mo.observe(grid, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ["class", "hidden", "disabled", "data-shared", "data-policy"] });
    grid.addEventListener("change", () => { if (isOn()) render({ form: true }); });
    grid.addEventListener("input", () => schedule());
  }
  function schedule() {
    if (!S.frame) S.frame = requestAnimationFrame(() => render());
  }

  function fillStrip(r) {
    const info = S.strip.querySelector(".bn1-at-strip-info");
    const source = r.source_file || r.source_dir;
    const name = source.split("/").filter(Boolean).pop() || source;
    const nUnion = r.genes.n_union != null ? r.genes.n_union : r.genes.n_common;
    info.replaceChildren(
      iconEl(r.source_file ? (r.stores ? "deployed_code" : "description") : "folder_open", "bn-tile-icon"),
      Object.assign(elem("span", "bn2-strip-name", name), { title: source }),
      stat(String(r.n_ok), r.n_ok === 1 ? "section" : "sections"),
      stat(fmtCells(r.total_cells), "cells"),
      stat(count(nUnion), "genes"));
    // A store's table and coordinate system: their own pickers, beside these chips.
    for (const [id, label] of [["atlas-table", "Table"], ["atlas-cs", "Coordinate system"]]) {
      if (!$(id)) continue;
      const chip = elem("button", "bn-chip bn1-at-strip-chip");
      chip.type = "button";
      chip.dataset.for = id;
      chip.setAttribute("aria-haspopup", "listbox");
      chip.setAttribute("aria-expanded", "false");
      chip.setAttribute("aria-label", label);
      chip.title = label;
      chip.append(elem("span", "bn-chip-val"), elem("span", "bn-chip-n"), iconEl("unfold_more", "bn-chip-caret"));
      chip.addEventListener("click", () => {
        const real = $(`${id}-chip`);
        if (real && real.openPicker && !importing()) real.openPicker(chip);
      });
      info.append(chip);
    }
  }
  function stat(n, unit) {
    const s = elem("span", "bn2-stat");
    s.append(elem("span", "bn2-stat-n", n), " ", elem("span", "bn2-stat-u", unit));
    return s;
  }

  // ==========================================================================
  // The view
  // ==========================================================================
  const disarm = () => { if (S.bay) S.bay.disarm(); };

  function setView(v) {
    const next = v === "wires" ? "wires" : "tiles";
    if (next === S.view) return;
    disarm();
    if (typeof BENCH !== "undefined" && BENCH.pop.isOpen()) BENCH.pop.close("view");
    closeRaised("switch");
    apply(next, true);
    const P = PBX();
    if (P) P.saveView(next);
  }

  function apply(next, animate) {
    S.view = next;
    if (S.seg) S.seg.sync();
    if (!S.page) return;
    S.page.dataset.atView = next;
    if (next === "wires") {
      S.drawIn = S.drawIn || !!animate;
      if (animate && S.bay) S.bay.board.clear();
      render();
      fadeIn(S.board);
    } else {
      closeRaised("switch");
      if (animate) fadeIn(S.grid);
    }
  }

  // A short fade, nothing that moves: the strip stays exactly where it is.
  function fadeIn(el) {
    if (!el || reduced() || !el.animate) return;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
  }

  // Where the focus goes when the report comes up: the board, from where Tab goes on.
  function focusTarget() {
    return isOn() && S.board && S.board.isConnected ? S.board : null;
  }

  // ==========================================================================
  // Drawing
  // ==========================================================================
  function render(o) {
    if (S.frame) { cancelAnimationFrame(S.frame); S.frame = 0; }
    const r = report();
    if (!isOn() || !r || !S.page || !S.page.isConnected) return;
    const ctx = context();
    S.ctx = ctx;
    renderSections();
    renderSrc(r, ctx);
    renderDst(r, ctx);
    S.bay.sync(ctx.wires.map((w) => Object.assign({ animate: true }, w)), { animate: true, stagger: S.drawIn ? 24 : 0 });
    S.drawIn = false;
    renderStrip();
    renderLane();
    S.board.classList.toggle("is-rescanning", S.grid.classList.contains("is-rescanning"));
    applyJob();
    // A change to the form while a patch is in hand: what it could reach has changed.
    if (o && o.form && S.bay.armed()) disarm();
  }

  // The sections, as the sections tile lists them: its rows are the truth (names, dots, and
  // once the import runs, which section is done).
  function renderSections() {
    const src = S.board.querySelector("#atlas-wires-src");
    let g = S.groups.get("sections");
    if (!g) {
      g = elem("div", "pb-group bn1-at-wsecs");
      g.dataset.srcGroup = "sections";
      g.innerHTML = `<div class="pb-group-head"><b>Sections</b><span class="pb-group-n"></span></div><div class="bn1-at-wsec-rows"></div>`;
      S.groups.set("sections", g);
      src.prepend(g);
    }
    const real = [...document.querySelectorAll("#atlas-section-rows .bn1-at-row")];
    g.querySelector(".pb-group-n").textContent = String(real.length);
    const list = g.querySelector(".bn1-at-wsec-rows");
    while (list.children.length > real.length) list.lastElementChild.remove();
    real.forEach((row, i) => {
      let el = list.children[i];
      if (!el) {
        el = elem("div", "pb-src bn1-at-wsec");
        el.append(elem("span", "pb-src-glyph"), elem("span", "pb-src-name"), elem("span", "pb-src-pic"), elem("span", "pb-src-num"));
        el.children[1].append(elem("code", "wires-path"));
        el.children[2].append(elem("span", "bn1-at-dots"));
        list.append(el);
      }
      const name = row.querySelector(".bn1-at-row-name"), dots = row.querySelector(".bn1-at-dots"), n = row.querySelector(".bn1-at-row-n");
      const code = el.children[1].firstChild;
      if (code.textContent !== name.textContent) code.textContent = name.textContent;
      el.title = row.title;
      el.dataset.sid = row.dataset.sid;
      el.children[2].firstChild.style.setProperty("--d", dots.style.getPropertyValue("--d"));
      el.children[3].textContent = n ? n.textContent : "";
      el.classList.toggle("is-done", row.classList.contains("is-done"));
      el.classList.toggle("is-fail", row.classList.contains("is-fail"));
    });
  }

  function renderSrc(r, ctx) {
    const src = S.board.querySelector("#atlas-wires-src");
    let prevGroup = S.groups.get("sections");
    const tops = new Map();
    for (const [p, el] of S.rows) if (el.isConnected && el.getClientRects().length) tops.set(p, el.getBoundingClientRect().top);
    for (const v of GROUPS) {
      const rows = S.entries.filter((e) => e.group === v.key);
      let gEl = S.groups.get(v.key);
      if (!rows.length) {
        if (gEl) { gEl.remove(); S.groups.delete(v.key); }
        continue;
      }
      if (!gEl) {
        gEl = elem("div", "pb-group");
        gEl.dataset.srcGroup = v.key;
        gEl.innerHTML = `<div class="pb-group-head"><b></b><span class="pb-group-n"></span></div><div class="wires-rows"></div><button type="button" class="pb-more" hidden></button>`;
        S.groups.set(v.key, gEl);
      }
      if (prevGroup ? prevGroup.nextElementSibling !== gEl : src.firstElementChild !== gEl) {
        if (prevGroup) prevGroup.after(gEl); else src.prepend(gEl);
      }
      prevGroup = gEl;
      const label = v.key === "X" ? (rows.some((e) => e.key !== "X") ? ".X .layers" : ".X") : v.label;
      gEl.querySelector(".pb-group-head b").textContent = label;
      gEl.querySelector(".pb-group-n").textContent = String(rows.length);

      // Used rows first, in the order of what they feed; the rest in file order.
      const used = (e) => ctx.bySrc.get(e.path) || [];
      const rank = (e) => { const k = used(e).map((x) => ORDER.get(x)); return k.length ? Math.min(...k) : 1e6; };
      const sorted = rows.map((e, i) => ({ e, i, k: rank(e) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.e);
      const foldable = sorted.filter((e) => !used(e).length);
      const folds = foldable.length >= 2 ? new Set(foldable) : new Set();
      const open = S.unfolded.has(v.key);
      gEl.classList.toggle("is-unfolded", open || gEl.dataset.tempOpen === "1");
      const list = gEl.querySelector(".wires-rows");
      let prev = null;
      for (const e of sorted) {
        let el = S.rows.get(e.path);
        if (!el) { el = buildRow(e); S.rows.set(e.path, el); }
        syncRow(el, e, r, ctx);
        el.classList.toggle("is-folded", folds.has(e));
        // Only a row that really moved leaves the DOM: moving one drops its focus.
        const want = prev ? prev.nextElementSibling : list.firstElementChild;
        if (want !== el) {
          const had = el.contains(document.activeElement) ? document.activeElement : null;
          if (prev) prev.after(el); else list.prepend(el);
          if (had) had.focus({ preventScroll: true });
        }
        prev = el;
      }
      const more = gEl.querySelector(".pb-more");
      more.hidden = !folds.size;
      gEl.querySelector(".pb-group-n").hidden = !open && folds.size === rows.length;
      more.textContent = `${open ? "−" : "+"}${folds.size}`;
      more.setAttribute("aria-expanded", String(!!open));
      more.setAttribute("aria-label", `${open ? "Hide" : "Show"} ${folds.size} more in ${label}`);
      more.dataset.group = v.key;
    }
    glide(tops);
  }

  // Rows that changed place travel there instead of jumping (nothing under reduced motion).
  function glide(tops) {
    const still = reduced();
    let moved = false;
    for (const [p, top] of tops) {
      const el = S.rows.get(p);
      if (!el || !el.getClientRects().length) continue;
      const dy = top - el.getBoundingClientRect().top;
      if (Math.abs(dy) < 1) continue;
      moved = true;
      if (!still && el.animate) el.animate([{ transform: `translateY(${dy}px)` }, { transform: "none" }], { duration: 240, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    }
    if (moved) S.bay.board.follow(300);
  }

  function buildRow(e) {
    const el = elem("div", "pb-src");
    el.dataset.path = e.path;
    const name = elem("span", "pb-src-name");
    name.append(elem("code", "wires-path"));
    const port = elem("button", "pb-port");
    port.type = "button";
    port.title = "Drag to a port";
    el.append(iconEl("data_object", "pb-src-glyph"), name, elem("span", "pb-src-pic"), elem("span", "pb-src-num"), elem("span", "wires-slot"), port);
    el.port = port;
    return el;
  }

  function syncRow(el, e, r, ctx) {
    const d = describe(e, r, ctx);
    const keys = ctx.bySrc.get(e.path) || [];
    const portable = sinksOf(e.path).length > 0;
    el.classList.toggle("is-used", keys.length > 0);
    // A wire's end shows even where nothing else can be chosen (one expression source).
    el.port.hidden = !portable && !keys.length;
    el.port.disabled = importing() || !portable;
    el.port.setAttribute("aria-label", `Patch ${d.name}`);
    const sig = [d.glyph, d.name, d.title, d.value, d.num, keys.join(), portable, ctx.scope.has(e.key) && keys.some((k) => k === "embed" || k === "mats") ? ctx.scope.get(e.key) : "", importing()].join("|");
    if (el._sig === sig) return;
    el._sig = sig;
    el.querySelector(".pb-src-glyph").textContent = d.glyph;
    const name = el.querySelector(".pb-src-name");
    name.title = d.title;
    name.firstChild.textContent = d.name;
    const pic = el.querySelector(".pb-src-pic");
    pic.replaceChildren();
    // A wired embedding or matrix carries its scope: the tile's own pill, clicked from here.
    const scoped = e.group === "obsm" && keys.some((k) => k === "embed" || k === "mats");
    if (scoped) {
      const shared = !!ctx.scope.get(e.key);
      const b = elem("button", "bn1-tog-scope bn1-at-wscope", shared ? "Shared" : "Per section");
      b.type = "button";
      b.dataset.key = e.key;
      b.dataset.shared = shared ? "1" : "0";
      b.title = ATLAS_IMPORT.SCOPE_TITLE[shared ? 1 : 0];
      b.disabled = importing();
      pic.append(b);
    } else if (d.pic) pic.append(d.pic);
    else if (d.value) {
      const v = elem("span", "wires-val", d.value);
      if (d.valueTitle) v.title = d.valueTitle;
      pic.append(v);
    }
    el.querySelector(".pb-src-num").textContent = d.num;
    // The tabs it feeds, each a way to that field; or a way to one that could use it.
    const slot = el.querySelector(".wires-slot");
    slot.replaceChildren();
    const icons = [...new Set(keys.map((k) => { const x = BY.get(k); return (x.parent ? BY.get(x.parent) : x).icon; }))].slice(0, 2);
    if (keys.length) {
      const how = keys.map((k) => BY.get(k).name).join(", ");
      const b = elem("button", `wires-icons wires-icons--${icons.length > 1 ? "many" : "one"} wires-jump`);
      b.type = "button";
      b.title = how;
      b.setAttribute("aria-label", `${how}: go to the field`);
      for (const ic of icons) b.append(iconEl(ic));
      slot.append(b);
    } else if (portable) {
      const b = elem("button", "wires-icons wires-jump");
      b.type = "button";
      b.title = "Not assigned";
      b.setAttribute("aria-label", "Not assigned: open the field that could use it");
      b.append(iconEl("arrow_right_alt"));
      slot.append(b);
    }
  }

  // ---- The right column ----------------------------------------------------
  function values(r, ctx) {
    const s = ctx.schema;
    const nUnion = r.genes.n_union != null ? r.genes.n_union : r.genes.n_common;
    const sp = s.spatial || {};
    const mats = s.obsm_matrices || [];
    const levels = s.celltype_hierarchy_obs || [];
    return {
      space: sp.obsm_key ? `${sp.obsm_key} · ${(r.obsm[sp.obsm_key] || {}).n_dims || "?"}D` : "",
      embed: nameList((s.embeddings || []).map((e) => e.name)),
      mats: mats.length ? `${mats[0].name}${r.obsm[mats[0].name] ? ` · ${count(r.obsm[mats[0].name].n_dims)}` : ""}${mats.length > 1 ? ` +${mats.length - 1}` : ""}` : "",
      genes: s.genes && s.genes.enabled ? `${String(s.genes.source).replace(/^layers\//, "")} · ${count(nUnion)}` : "",
      sections: sectionsValue(r, s),
      types: s.celltype_obs || "",
      cthier: [nameList(levels), levels.length && ctx.hier ? ctx.hier.text : ""].filter(Boolean).join(" · "),
      cats: nameList(s.extra_categorical_obs || []),
      conts: (s.extra_continuous_obs || []).length ? String(s.extra_continuous_obs.length) : "",
      covs: nameList(s.section_covariate_obs || []),
      units: sp.units || "",
      card: s.title || "",
    };
  }
  function sectionsValue(r, s) {
    if (S.job) {
      const rows = [...document.querySelectorAll("#atlas-section-rows .bn1-at-row")];
      const done = rows.filter((x) => x.classList.contains("is-done") || x.classList.contains("is-fail")).length;
      if (S.job.phase === "run" || done < rows.length) return `${done}/${rows.length}`;
    }
    return s.split_obs ? `${s.split_obs} · ${r.n_ok}` : String(r.n_ok);
  }

  // The problems a destination has now, for its row: a glyph, nothing louder.
  function problems(r, ctx) {
    const out = new Map();
    const secs = sectionProblems(r);
    if (secs.length) out.set("sections", secs.join("\n"));
    if ((r.genes.n_union != null ? r.genes.n_union : r.genes.n_common) !== r.genes.n_common) out.set("genes", "Gene panels differ");
    if (ctx.hier && (ctx.schema.celltype_hierarchy_obs || []).length) out.set("cthier", ctx.hier.label);
    return out;
  }

  function helpText(d) {
    for (const sel of d.help) {
      const b = document.querySelector(`#atlas-scan-report ${sel}`);
      if (b && b.dataset.help) return b.dataset.help;
    }
    return "";
  }

  const subShow = (el) => {
    el.hidden = !["is-active", "is-offered", "is-resting"].some((c) => el.classList.contains(c));
  };

  function renderDst(r, ctx) {
    const vals = values(r, ctx);
    const probs = problems(r, ctx);
    for (const d of DST) {
      const el = dstEl(d.key);
      if (!el) continue;
      const wires = ctx.byDst.get(d.key) || [];
      const value = vals[d.key] || "";
      const valueEl = el.querySelector(".pb-dst-value");
      if (valueEl.textContent !== value) valueEl.textContent = value;
      if (value) valueEl.title = value; else valueEl.removeAttribute("title");
      const active = !!(value || wires.length);
      const can = ctx.patchable.has(d.key) || OPENABLE.has(d.key) || (!!d.chip && !!$(d.chip));
      el.classList.toggle("is-empty", !active);
      el.classList.toggle("is-none", !active && !can);
      el.classList.toggle("is-wired", wires.length > 0);
      el.port.hidden = !ctx.patchable.has(d.key) && !wires.length;
      el.port.disabled = importing() || !ctx.patchable.has(d.key);
      if (d.parent) {
        const up = dstEl(d.parent);
        el.classList.toggle("is-active", active);
        el.classList.toggle("is-resting", !!up && !up.classList.contains("is-empty") && ctx.patchable.has(d.key));
        subShow(el);
      }
      const problem = probs.get(d.key) || "";
      const plus = el.querySelector(".pb-dst-add");
      plus.hidden = active || !can || !!problem || importing();
      setGlyph(el, jobGlyph(d.key, wires.length > 0) || (problem ? { kind: "look", label: `${d.name}: ${problem}` } : null));
      // The "?" says what the tile's own "?" says.
      const text = helpText(d);
      let help = el.querySelector(".pb-dst-end > .pv-help");
      if (!text && help) { help.remove(); help = null; }
      if (text && (!help || help.dataset.help !== text)) {
        const b = PARAM_HELP.button(d.name, text, { cls: "wires-help" });
        if (help) help.replaceWith(b); else el.querySelector(".pb-dst-end").insertBefore(b, plus);
      }
      el.querySelector(".pb-dst-main").setAttribute("aria-label", `${d.name}${value ? `: ${value}` : ""}${openable(d) ? ". Open its settings" : ""}`);
    }
  }
  const openable = (d) => !!(d.tile || (d.chip && $(d.chip)));

  // A row's glyph: { kind: "look" | "ok" | "busy" | "cut", label, pop }.
  function setGlyph(el, g) {
    const host = el.querySelector(".wires-glyph");
    const sig = g ? `${g.kind}|${g.label}` : "";
    if (host.dataset.sig === sig) return;
    host.dataset.sig = sig;
    host.replaceChildren();
    if (!g) return;
    const P = PBX();
    let mark;
    if (g.kind === "busy") {
      mark = P.glyph("off", g.label);
      mark.classList.add("bn1-at-busy");
    } else if (g.kind === "cut") {
      mark = P.icon("cancel", "pb-glyph bn1-at-cut");
      mark.removeAttribute("aria-hidden");
      mark.setAttribute("role", "img");
      mark.setAttribute("aria-label", g.label);
    } else {
      mark = P.glyph(g.kind, g.label);
    }
    mark.title = g.label;
    if (g.pop && !reduced()) mark.classList.add("bn1-at-pop");
    host.append(mark);
  }

  // The sections tile's messages, while the tiles are out of sight.
  function renderLane() {
    const msgs = [...document.querySelectorAll("#atlas-tile-sections .bn-msg")].filter((m) => !m.hidden);
    const sig = msgs.map((m) => m.textContent).join("\n");
    if (S.lane._sig === sig) return;
    S.lane._sig = sig;
    S.lane.replaceChildren(...msgs.map((m) => {
      const c = m.cloneNode(true);
      c.removeAttribute("id");
      for (const x of c.querySelectorAll("[id]")) x.removeAttribute("id");
      return c;
    }));
  }

  function renderStrip() {
    for (const chip of S.strip.querySelectorAll(".bn1-at-strip-chip")) {
      const real = $(`${chip.dataset.for}-chip`);
      if (!real) continue;
      chip.querySelector(".bn-chip-val").textContent = `${chip.title}: ${real.querySelector(".bn-chip-val").textContent}`;
      chip.querySelector(".bn-chip-n").textContent = real.querySelector(".bn-chip-n").textContent;
    }
  }

  // ==========================================================================
  // Patching, and the board's other clicks
  // ==========================================================================
  // While a patch is in hand: Cell Type Hierarchy shows where it could plug in, and a valid
  // source folded under "+N" shows for as long as the patch lasts.
  function offer(end, marked) {
    if (end.kind === "src") {
      for (const d of DST) {
        if (!d.parent) continue;
        const el = dstEl(d.key);
        if (el) { el.classList.toggle("is-offered", !!marked.get(d.key)); subShow(el); }
      }
      return;
    }
    for (const [path, s] of marked) {
      const el = srcEl(path);
      if (!s || !el || !el.classList.contains("is-folded")) continue;
      const g = el.closest(".pb-group");
      if (g && !g.classList.contains("is-unfolded")) { g.classList.add("is-unfolded"); g.dataset.tempOpen = "1"; }
    }
  }
  function unoffer() {
    for (const d of DST) if (d.parent) { const el = dstEl(d.key); if (el) subShow(el); }
    for (const [key, g] of S.groups) {
      if (g.dataset.tempOpen !== "1") continue;
      delete g.dataset.tempOpen;
      if (!S.unfolded.has(key)) g.classList.remove("is-unfolded");
    }
  }

  function onClick(e) {
    const t = e.target;
    if (t.closest(".pv-help")) return;                       // PARAM_HELP's
    const scope = t.closest(".bn1-at-wscope");
    if (scope) { e.preventDefault(); toggleScope(scope.dataset.key); return; }
    const open = t.closest(".pb-dst-add, .pb-dst-main");
    if (open) { openDst(open.closest(".pb-dst").dataset.dst); return; }
    const more = t.closest(".pb-more");
    if (more) {
      const key = more.dataset.group, g = S.groups.get(key);
      if (S.unfolded.has(key)) S.unfolded.delete(key); else S.unfolded.add(key);
      if (g) delete g.dataset.tempOpen;
      render();
      S.bay.board.follow(300);
      return;
    }
    const jump = t.closest(".wires-jump");
    const rowEl = jump && t.closest(".pb-src[data-path]");
    if (rowEl) {
      // Each press goes to the next tab this row feeds.
      const path = rowEl.dataset.path;
      const keys = (S.ctx && S.ctx.bySrc.get(path)) || [];
      const list = keys.length ? keys : sinksOf(path).map((s) => s.dst);
      if (!list.length) return;
      const nth = +(jump.dataset.nth || 0);
      jump.dataset.nth = String(nth + 1);
      openDst(list[nth % list.length]);
    }
  }

  // The tile's own pill, clicked: it changes the scope and leaves the tick alone.
  function toggleScope(key) {
    if (importing()) return;
    for (const id of ["atlas-embs", "atlas-mats"]) {
      const cb = toggleOf(id, key);
      const pill = cb && cb.closest("label") && cb.closest("label").querySelector(".bn1-tog-scope");
      if (pill && cb.checked) { pill.click(); break; }
    }
    render();
  }

  // ==========================================================================
  // A destination opens what its tile holds
  // ==========================================================================
  function openDst(key) {
    const d = BY.get(key);
    if (!d || importing()) return;
    const row = dstEl(key), anchor = row ? row.querySelector(".pb-dst-main") : null;
    if (d.chip) {
      const chip = $(d.chip);
      if (chip && chip.openPicker) { closeRaised("switch"); chip.openPicker(anchor || chip); }
      return;
    }
    const tile = d.tile && $(d.tile);
    if (!tile) return;
    raise(tile, (d.focus && tile.querySelector(d.focus)) || null, anchor);
  }

  // The tile itself, as a card over the board: its controls are the form's own.
  function raise(tile, focusEl, back) {
    const B = window.BENCH;
    if (!B) return;
    if (B.pop.isOpen()) B.pop.close("field");
    if (B.sheet.isOpen(tile)) { if (focusEl) focusEl.focus({ preventScroll: true }); return; }
    const hadRole = tile.hasAttribute("role"), hadTab = tile.hasAttribute("tabindex");
    tile.classList.add("bn1-at-raised");
    S.raised = tile;
    B.sheet.open(tile, {
      focus: focusEl || undefined, returnFocus: back || undefined,
      onClose: () => {
        tile.classList.remove("bn1-at-raised");
        if (!hadRole) tile.removeAttribute("role");
        if (!hadTab) tile.removeAttribute("tabindex");
        if (S.raised === tile) S.raised = null;
        schedule();
      },
    });
  }
  function closeRaised(reason) {
    const B = window.BENCH;
    if (S.raised && B && B.sheet.isOpen(S.raised)) B.sheet.close(reason);
    S.raised = null;
  }

  // ==========================================================================
  // The import: the job atlasImport.js runs, shown on the board
  // ==========================================================================
  // phase: "start" {schema} | "progress" {job} | "done" {job} | "failed" {message}
  function onImport(phase, data) {
    if (phase === "start") {
      clearTimers();
      disarm();
      closeRaised("switch");
      S.job = { phase: "run", status: new Map(), settled: false, schema: (data && data.schema) || null, result: null };
    } else if (!S.job) {
      return;
    } else if (phase === "done") {
      S.job.phase = "done";
      S.job.result = (data && data.job && data.job.result) || {};
      settle();
    } else if (phase === "failed") {
      // The form is the person's again: Import atlas and Back are back in the action bar.
      clearTimers();
      S.job = null;
    }
    if (isOn()) render(); else if (S.bay) applyJob();
  }

  // What each tab became, from the job's result.
  function outcome(key) {
    const res = (S.job && S.job.result) || {};
    const asked = S.job && S.job.schema;
    if (key === "cthier" && asked && (asked.celltype_hierarchy_obs || []).length && !(res.hierarchies && res.hierarchies.cell_types)) {
      return { kind: "cut", label: res.hierarchy_warning || "The Cell Type Hierarchy was not kept" };
    }
    if (key === "sections" && (res.failed || []).length) {
      return { kind: "look", label: `${res.failed.length} section${res.failed.length > 1 ? "s" : ""} failed: ${res.failed.map((f) => f.section_id).join(", ")}` };
    }
    return { kind: "ok", label: `${BY.get(key).name}: built` };
  }

  // About a second in all, however many tabs: a spark along each tab's wires, then its tick.
  // Purely a reveal; Open atlas already works.
  function settle() {
    const job = S.job;
    const instant = reduced() || document.hidden || !isOn() || !S.ctx || !S.board.getClientRects().length;
    if (instant) { job.settled = true; return; }
    const keys = DST.map((d) => d.key).filter((k) => (S.ctx.byDst.get(k) || []).length || k === "sections");
    const SPARK = 220, TOTAL = 900;
    const step = keys.length > 1 ? Math.min(110, (TOTAL - SPARK) / (keys.length - 1)) : 0;
    later(() => { if (S.job === job) job.settled = true; }, (keys.length - 1) * step + SPARK + 40);
    keys.forEach((k, i) => later(() => {
      if (S.job !== job) return;
      for (const w of (S.ctx && S.ctx.byDst.get(k)) || []) {
        const live = S.bay.board.get(w.id);
        if (live) live.fire({ duration: SPARK, easing: "ease-in" });
      }
      later(() => {
        if (S.job !== job) return;
        job.status.set(k, Object.assign(outcome(k), { pop: true }));
        if (isOn()) render();
      }, SPARK);
    }, i * step));
  }

  function jobGlyph(key, wired) {
    const j = S.job;
    if (!j || (!wired && key !== "sections")) return null;
    return j.status.get(key) || (j.settled ? outcome(key) : { kind: "busy", label: `${BY.get(key).name}: importing` });
  }

  // The job's state on the board: the pulse while it runs, a tab that was not kept.
  function applyJob() {
    if (!S.bay) return;
    const j = S.job;
    S.board.classList.toggle("is-importing", !!j);
    const pulse = !!j && j.phase === "run";
    const hier = j && j.phase === "done" ? jobGlyph("cthier", true) : null;
    const cut = !!hier && hier.kind === "cut";
    for (const w of S.bay.board.wires()) {
      if (!w.data) continue;
      w.set({ pulse });
      const gone = !!cut && w.data.dst === "cthier";
      w.g.classList.toggle("bn1-at-cut", gone);
      if (gone && w.state !== "amber") w.set({ state: "amber" });
    }
  }

  return {
    mount, setView, isOn, onImport, focusTarget,
    get state() { return S; },
  };
})();
