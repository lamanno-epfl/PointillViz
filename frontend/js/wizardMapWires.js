// Import wizard · the Wires view of the Map step.
//
// A second way to see and change the same mapping: your file on the left, PointillViz's
// tabs on the right, one real wire for every assignment of WIZARD._ovModel. The Map step's
// header, strip and action bar stay. The tiles are only hidden from view: every native control still
// lives in them, or in their sheets, and stays the only truth.
//
//   The switch    Tiles | Wires on the strip, remembered in localStorage (pv-wizard-map-view)
//   Patching      click a port then a port, drag between them, or the keyboard: Enter on a
//                 port, arrows, Enter. Each is one write to the native control, with a real
//                 change event; the board then redraws from what the model says.
//   Sinks         the ways an entry can be patched, read from the controls' real options, so
//                 a patch can never produce what a control could not hold
//   Unpatching    click a wire, or the two ends again
//   A destination opens what the tiles open, through WIZ_BENCH.openField: its sheet, its
//                 picker beside the row, or its tile raised as a card. There is no second form.
//   A file entry  its name opens a data preview in place, under the row
//   PB.routes     the current assignments, for Step 3, in either view
const WIZ_MAP_WIRES = (() => {
  "use strict";

  const STORE_KEY = "pv-wizard-map-view";

  // ==========================================================================
  // Destinations, in the order of the file's containers, so wires run parallel.
  // `fields`: the field behind the row, what it opens. A `parent` row is a second port under
  // its parent: it shows while something uses it, while a patch could, and with a "+" while its
  // parent is in use and the file has something for it.
  // ==========================================================================
  const DST = [
    { key: "coordinates", group: "Where",    icon: "my_location",  name: "Space",               fields: ["map-coordinate-system"] },
    { key: "embed",       group: "Where",    icon: "scatter_plot", name: "Embedding",           fields: ["embedding-list"] },
    { key: "matrices",    group: "Features", icon: "science",      name: "Multi-dimensional",   fields: ["obsm-matrix-list"] },
    { key: "genes",       group: "Features", icon: "genetics",     name: "Genes",               fields: ["map-genes-source"] },
    { key: "multiomics",  group: "Features", icon: "layers",       name: "Multi-omics",         fields: ["modalities-list"] },
    { key: "sections",    group: "Cells",    icon: "view_agenda",  name: "Section",             fields: ["map-section"] },
    { key: "types",       group: "Cells",    icon: "cell_tower",   name: "Cell types",          fields: ["map-celltype"] },
    { key: "colours",     group: "Cells",    icon: "palette",      name: "Colors",              fields: ["map-celltype-color"], parent: "types" },
    { key: "cthier",      group: "Cells",    icon: "account_tree", name: "Cell Type Hierarchy", fields: ["map-ct-hier-list"], parent: "types" },
    { key: "niches",      group: "Cells",    icon: "hub",          name: "Niches",              fields: ["map-niches-list"] },
    { key: "nichehier",   group: "Cells",    icon: "account_tree", name: "Niche levels",        fields: ["map-niche-hier-list"], parent: "niches" },
    { key: "cats",        group: "Cells",    icon: "category",     name: "Categories",          fields: ["map-extra-cat-list"] },
    { key: "conts",       group: "Cells",    icon: "linear_scale", name: "Overlays",            fields: ["map-cont-list"] },
    { key: "image",       group: "Layers",   icon: "image",        name: "Images",              fields: ["images-list"] },
    { key: "imgfiles",    group: "Layers",   icon: "image",        name: "Image files",         fields: ["image-files"] },
    { key: "boundaries",  group: "Layers",   icon: "hexagon",      name: "Cell Boundaries",     fields: ["cell-boundaries"] },
    { key: "transcripts", group: "Layers",   icon: "grain",        name: "Transcripts",         fields: ["transcripts"] },
    { key: "units",       group: "About",    icon: "straighten",   name: "Units",               fields: ["map-spatial-units"] },
    { key: "card",        group: "About",    icon: "badge",        name: "Home card",           fields: ["map-title"] },
  ];
  const BY = new Map(DST.map((d) => [d.key, d]));
  const ORDER = new Map(DST.map((d, i) => [d.key, i]));

  // The file's containers, top to bottom, in the order of the destinations they feed.
  const VIEW = [
    { key: "obsm",  from: ["obsm"] },
    { key: "X",     from: ["X", "layers", "raw"] },
    { key: "obs",   from: ["obs"] },
    { key: "uns",   from: ["uns"] },
    { key: "other", from: ["var", "varm", "obsp", "varp"] },
  ];

  const S = {
    view: "tiles",
    built: false,
    wired: false,
    model: null,
    intro: null,       // the file the rows were built for
    board: null,
    rows: new Map(),   // path -> row element
    groups: new Map(), // view key -> group element
    unfolded: new Set(),
    armed: null,       // { kind: "src"|"dst", path|key, port, keyboard }
    press: null,       // a pointer held down on a port
    ghost: null,       // the rubber band while patching
    pt: { clientX: 0, clientY: 0 },
    drawIn: true,      // the next set of wires draws itself in
    previewHome: null, // where the preview card lives when it is not under a row
  };

  const $id = (id) => document.getElementById(id);
  const val = (id) => { const e = $id(id); return e ? e.value : ""; };
  const q = (s) => (typeof CSS !== "undefined" && CSS.escape) ? CSS.escape(String(s))
    : String(s).replace(/["\\]/g, "\\$&").replace(/\n/g, "\\a ").replace(/\r/g, "\\d ");
  const PBX = () => (typeof window !== "undefined" && window.PB) || null;
  const bench = () => (typeof window !== "undefined" && window.BENCH) || null;
  const reduced = () => typeof window !== "undefined" && typeof window.matchMedia === "function"
    && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const intro = () => (typeof WIZARD !== "undefined" && WIZARD.introspection) || {};
  const menu = () => (typeof WIZ_FIELD_MENU !== "undefined" ? WIZ_FIELD_MENU : null);
  const tiles = () => (typeof WIZ_BENCH !== "undefined" ? WIZ_BENCH : null);
  const details = () => (typeof WIZ_FIELD_DETAILS !== "undefined" ? WIZ_FIELD_DETAILS : null);
  const defOf = (id) => (typeof FIELD_REGISTRY !== "undefined" ? FIELD_REGISTRY.find((f) => f.id === id) : null);
  const fmt = (n) => { const P = PBX(); return n == null ? "" : P ? P.fmt(n) : String(n); };
  const count = (n) => (n == null ? "" : BENCH.fmt(n));   // as the strip and the tiles write it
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
  const isOn = () => S.view === "wires";
  const host = () => $id("wiz-board");
  const allRows = () => ((S.model && S.model.groups) || []).flatMap((g) => g.rows);
  const rowByPath = (path) => allRows().find((r) => r.path === path) || null;
  const srcEl = (path) => S.rows.get(path) || null;
  const dstEl = (key) => document.querySelector(`#wires-dst .pb-dst[data-dst="${key}"]`);
  const firstWords = (s, n) => {
    const t = String(s == null ? "" : s).trim();
    return t.length > n ? `${t.slice(0, n).trimEnd()}…` : t;
  };

  // ==========================================================================
  // Reading a path of the model
  // ==========================================================================
  function parsePath(path) {
    if (path === "X") return { box: "X", keys: [] };
    if (path === "raw.X") return { box: "raw", keys: [] };
    if (path === "obs_names" || path === "var_names") return { box: path, keys: [] };
    const store = /^(images|labels|shapes)\/(.+)$/s.exec(path);
    if (store) return { box: "uns", store: store[1], keys: [store[2]] };
    const m = /^([A-Za-z_]+)(\[.*\])$/s.exec(path);
    if (!m) return { box: "?", keys: [] };
    const keys = [];
    for (const k of m[2].matchAll(/\[("(?:[^"\\]|\\.)*")\]/gs)) { try { keys.push(JSON.parse(k[1])); } catch { /* keep going */ } }
    return { box: m[1], keys };
  }

  // Which destination a role of the model feeds.
  function roleDst(role) {
    if (/^Spatial coordinates/.test(role)) return "coordinates";
    if (role === "Cell type") return "types";
    if (role === "Section") return "sections";
    if (/^Niche level/.test(role)) return "nichehier";
    if (/^Cell[- ]type hierarchy/i.test(role)) return "cthier";
    if (role === "Niche") return "niches";
    if (role === "Categorical annotation") return "cats";
    if (role === "Continuous annotation") return "conts";
    const c = /^Colors for obs\[(".*")\]$/s.exec(role);
    if (c) {
      let cat = "";
      try { cat = JSON.parse(c[1]); } catch { /* the default below */ }
      if (cat && cat !== val("map-celltype")) {
        const ticked = (id) => { const e = document.querySelector(`#${id} .cb-row[data-value="${q(cat)}"] input[type=checkbox]`); return !!(e && e.checked); };
        if (ticked("map-niches-list")) return "niches";
        if (ticked("map-extra-cat-list")) return "cats";
      }
      return "colours";
    }
    if (role === "Embedding") return "embed";
    if (/^Dense channel|^Multi-dimensional/.test(role)) return "matrices";
    if (role === "Gene expression") return "genes";
    if (role === "Tissue image") return "image";
    if (/^Cell (polygons|boundaries)/i.test(role)) return "boundaries";
    if (role === "Spatial units") return "units";
    if (/^Modality/.test(role)) return "multiomics";
    return null;       // cell IDs, gene names: nothing to choose, no wire
  }
  function dstsOf(r) {
    const out = new Set((r.roles || []).map(roleDst).filter(Boolean));
    // The model names a niche column by its hierarchy level once it has one. Ticked among
    // the niches too, it still feeds Niches: both wires are facts.
    if (out.has("nichehier")) {
      const name = parsePath(r.path).keys[0];
      const tick = name && document.querySelector(`#map-niches-list .cb-row[data-value="${q(name)}"] input[type=checkbox]`);
      if (tick && tick.checked) out.add("niches");
    }
    return [...out];
  }

  // ==========================================================================
  // Pictures from the user's own file
  // ==========================================================================
  // The head of a dense matrix: real values, one tile each.
  function heat(preview, o) {
    const { w = 56, h = 18 } = o || {};
    const rows = preview && preview.head && preview.head.rows;
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "pb-mini pb-mini--heat");
    svg.setAttribute("width", w);
    svg.setAttribute("height", h);
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("aria-hidden", "true");
    if (!rows || !rows.length) return svg;
    const nr = rows.length, nc = rows[0].length;
    const lg = (v) => Math.log1p(Math.max(0, +v || 0));
    const top = Math.max(1e-9, ...rows.flat().map(lg));
    const cw = w / nc, ch = h / nr;
    rows.forEach((row, r) => row.forEach((v, c) => {
      const t = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      t.setAttribute("x", (c * cw + 0.5).toFixed(2));
      t.setAttribute("y", (r * ch + 0.5).toFixed(2));
      t.setAttribute("width", Math.max(0.5, cw - 1).toFixed(2));
      t.setAttribute("height", Math.max(0.5, ch - 1).toFixed(2));
      t.setAttribute("fill", "currentColor");
      t.setAttribute("opacity", (0.1 + 0.9 * (lg(v) / top)).toFixed(3));
      svg.append(t);
    }));
    return svg;
  }

  function colorMap(o) {
    const map = {};
    for (const t of (o && o.preview && o.preview.top) || []) map[t[0]] = t[0];
    return map;
  }

  // One entry of the file, as the left column shows it.
  function describe(r) {
    const P = PBX(), I = intro();
    const p = parsePath(r.path);
    const out = { glyph: "data_object", name: r.path, title: r.path, pic: null, num: "", value: "" };
    const pts = (m) => (P && m && m.preview && m.preview.kind === "points" ? P.dots(m.preview, { w: 40, h: 26, size: 1.1 }) : null);
    const hist = (prev, w = 56) => (P && prev && prev.counts ? P.hist(prev, { w, h: 16 }) : null);
    if (p.box === "X" || p.box === "raw" || p.box === "layers") {
      out.glyph = "grid_on";
      if (p.box === "X") {
        out.name = "X"; out.pic = hist(I.X && I.X.preview); out.num = count(I.n_genes);
      } else if (p.box === "raw") {
        out.name = "raw.X"; out.pic = hist(I.raw && I.raw.preview); out.num = count(I.raw && (I.raw.n_vars || I.n_genes));
      } else {
        const l = (I.layers || []).find((x) => x.name === p.keys[0]) || {};
        out.name = p.keys[0]; out.pic = hist(l.preview); out.num = l.shape ? count(l.shape[1]) : "";
      }
    } else if (p.box === "obs_names") {
      out.glyph = "tag"; out.name = "obs_names"; out.num = fmt(I.n_cells); out.value = "Cell IDs";
    } else if (p.box === "var_names") {
      out.glyph = "tag"; out.name = "var_names"; out.num = count(I.n_genes); out.value = "Gene names";
    } else if (p.box === "obs" && p.keys.length) {
      const name = p.keys[0];
      const o = (I.obs || []).find((x) => x.name === name) || {};
      out.name = name;
      out.num = o.cardinality != null ? fmt(o.cardinality) : "";
      const prev = o.preview;
      if (o.is_categorical_like || (prev && prev.kind === "categories")) {
        out.glyph = o.looks_like_colors ? "palette" : "category";
        // One distinct value per cell says nothing as a strip: an identifier.
        if (P && prev && prev.top && !(I.n_cells && o.cardinality >= I.n_cells * 0.5)) {
          out.pic = P.swatches(prev, { w: 84, h: 8, total: I.n_cells, colors: o.looks_like_colors ? colorMap(o) : null });
        } else if (!o.is_categorical_like) out.glyph = "tag";
      } else if (o.is_numeric) {
        out.glyph = "linear_scale"; out.pic = hist(prev);
      } else out.glyph = "notes";
    } else if (p.box === "obsm" && p.keys.length) {
      const name = p.keys[0];
      const m = (I.obsm || []).find((x) => x.name === name) || {};
      const has = (l) => (I[l] || []).some((c) => c.obsm_key === name);
      out.name = name;
      out.glyph = has("spatial_candidates") ? "my_location" : has("embedding_candidates") ? "scatter_plot" : "science";
      out.num = m.shape ? count(m.shape[1]) : "";
      out.pic = pts(m) || (P && m.preview && m.preview.head ? heat(m.preview) : null);
    } else if (p.box === "obsm") {
      out.glyph = "my_location"; out.name = "?";
    } else if (p.box === "uns") {
      const last = p.keys[p.keys.length - 1];
      out.name = p.store ? `${p.store}/${last}` : p.keys.length > 1 ? `${p.keys[p.keys.length - 2]}/${last}` : last;
      const image = (I.images_candidates || []).find((c) => WIZ_OVERVIEW.imagePath(c) === r.path);
      const poly = (I.polygon_candidates || []).find((c) => WIZ_OVERVIEW.polygonPath(c) === r.path);
      const bnd = (I.boundaries_candidates || []).find((c) => WIZ_OVERVIEW.boundaryPath(c) === r.path);
      if (image) {
        out.glyph = "image";
        const sh = Array.isArray(image.shape) ? image.shape : [];
        if (sh.length >= 2) out.value = `${fmt(sh[1])} × ${fmt(sh[0])}`;
      } else if (poly) {
        out.glyph = "hexagon"; out.num = poly.n_rows != null ? fmt(poly.n_rows) : "";
      } else if (bnd) {
        out.glyph = "hexagon"; out.num = bnd.n_polys_total != null ? fmt(bnd.n_polys_total) : "";
      } else {
        const u = (I.uns_preview || []).find((x) => x.name === p.keys[0]);
        if (u && u.kind === "scalar") { out.value = firstWords(u.preview, 24); out.valueTitle = String(u.preview); }
        else if (u && u.kind === "list") out.num = count(u.preview && u.preview.n_items);
        else if (u && u.kind === "dict") out.num = count(u.preview && u.preview.n_keys);
      }
    } else if (["var", "varm", "obsp", "varp"].includes(p.box)) {
      out.glyph = "table_rows"; out.name = p.keys[0] || r.path;
      const e = (I[p.box] || []).find((x) => x.name === p.keys[0]);
      if (e && e.shape) out.num = e.shape.map(count).join(" × ");
    }
    return out;
  }

  // ==========================================================================
  // Sinks: every way an entry of the file can be patched, read from the native
  // controls. Nothing is offered that a control could not hold.
  // ==========================================================================
  function fire(el, types) {
    for (const t of types) el.dispatchEvent(new Event(t, { bubbles: true }));
  }
  const writeSelect = (el, v) => { el.value = v; fire(el, ["input", "change"]); };
  const writeText = (el, v) => { el.value = v; fire(el, ["input", "change"]); };
  const writeCheck = (cb, on) => { if (cb.checked !== on) { cb.checked = on; fire(cb, ["input", "change"]); } };
  // A field off the bench, or the field it is part of, comes back before it is written to.
  function ensureField(el) {
    const m = menu();
    if (!m) return;
    for (let f = el.closest("[data-wiz-field]"); f; f = f.parentElement && f.parentElement.closest("[data-wiz-field]")) {
      if (m.isRemoved(f.dataset.wizField)) m.add(f.dataset.wizField, { quiet: true });
    }
  }

  function selectSink(dst, id, value) {
    const el = $id(id);
    if (!el) return null;
    const o = [...el.options].find((x) => x.value === value);
    if (!o || o.disabled) return null;
    const blank = [...el.options].some((x) => x.value === "");
    return {
      dst, on: () => el.value === value,
      set() { ensureField(el); writeSelect(el, value); },
      clear: blank ? () => writeSelect(el, "") : null,
    };
  }
  function checkSink(dst, cb) {
    if (!cb) return null;
    const row = cb.closest(".cb-row");
    if (row && row.style.display === "none") return null;      // in use as someone's colours
    if (cb.disabled) return null;                              // a full hierarchy, or 2D only
    return {
      dst, on: () => cb.checked,
      set() { ensureField(cb); writeCheck(cb, true); },
      clear: () => writeCheck(cb, false),
    };
  }
  const listBox = (id, name) => document.querySelector(`#${id} .cb-row[data-value="${q(name)}"] input[type=checkbox]`);

  function sinks(r) {
    const p = parsePath(r.path), I = intro(), out = [];
    const add = (s) => { if (s) out.push(s); };
    if (p.box === "obs" && p.keys.length) {
      const name = p.keys[0];
      const o = (I.obs || []).find((x) => x.name === name) || {};
      if (!o.looks_like_colors) {
        add(selectSink("types", "map-celltype", name));
        add(selectSink("sections", "map-section", name));
      }
      // Colours and coarser levels belong to a cell-type column: without one the schema sends neither.
      const hasTypes = !!val("map-celltype");
      if (hasTypes) add(selectSink("colours", "map-celltype-color", name));
      // A column that already gives some annotation its colours.
      for (const [dst, list] of [["niches", "map-niches-list"], ["cats", "map-extra-cat-list"], ["colours", "map-ct-hier-list"]]) {
        for (const sel of document.querySelectorAll(`#${list} .cb-color`)) {
          if (sel.value === name) add({ dst, on: () => sel.value === name, set() {}, clear: () => writeSelect(sel, "") });
        }
      }
      add(checkSink("niches", listBox("map-niches-list", name)));
      add(checkSink("nichehier", listBox("map-niche-hier-list", name)));
      if (hasTypes) add(checkSink("cthier", listBox("map-ct-hier-list", name)));
      add(checkSink("cats", listBox("map-extra-cat-list", name)));
      add(checkSink("conts", listBox("map-cont-list", name)));
    } else if (p.box === "obsm" && p.keys.length) {
      const name = p.keys[0];
      const keyEl = $id("map-spatial-key"), modeEl = $id("map-spatial-mode");
      const desc = (I.obsm || []).find((o) => o.name === name);
      const ok = typeof wizInterpretationValidity === "function" ? wizInterpretationValidity(desc) : { "2d": true, "3d": true };
      if (keyEl && modeEl && [...keyEl.options].some((o) => o.value === name) && (ok["2d"] || ok["3d"])) {
        out.push({
          dst: "coordinates",
          on: () => keyEl.value === name && modeEl.value !== "none",
          set() {
            writeSelect(keyEl, name);
            // Non-spatial never reads the coordinates: a patch means "these".
            if (modeEl.value === "none") writeSelect(modeEl, ok["2d"] ? "2d" : "3d");
          },
          clear: null,     // a locked field: Non-spatial is chosen in its tile, never by a stray click
        });
      }
      add(checkSink("embed", document.querySelector(`#embedding-list input[type=checkbox][data-emb="${q(name)}"]`)));
      add(checkSink("matrices", document.querySelector(`#obsm-matrix-list input[type=checkbox][data-obsm="${q(name)}"]`)));
      add(checkSink("multiomics", document.querySelector(`#modalities-list .mod-row[data-source="obsm/${q(name)}"] .mod-include`)));
    } else if (p.box === "X" || p.box === "raw" || p.box === "layers") {
      const src = p.box === "layers" ? `layers/${p.keys[0]}` : p.box;
      // A locked field too: "— none —" is chosen in its tile, never by a stray click on a wire.
      const genes = selectSink("genes", "map-genes-source", src);
      if (genes) genes.clear = null;
      add(genes);
      add(checkSink("multiomics", document.querySelector(`#modalities-list .mod-row[data-source="${q(src)}"] .mod-include`)));
    } else if (p.box === "uns") {
      const t = r.target && r.target.sel;
      let el = null;
      try { el = t ? document.querySelector(t) : null; } catch { el = null; }
      if (el && el.matches('input[type="checkbox"][data-image]')) add(checkSink("image", el));
      else if (el && el.matches('input[type="checkbox"][data-polygon]')) add(checkSink("boundaries", el));
      else if (el && el.matches('input[type="checkbox"][data-boundary]')) add(checkSink("boundaries", el));
      else if (el && p.keys.length === 1 && !el.disabled) {
        const text = (I.uns_scalars || {})[p.keys[0]];
        if (text != null && text !== "" && el.id === "map-spatial-units") {
          out.push({ dst: "units", on: () => el.value.trim() !== "", set: () => writeText(el, String(text)), clear: () => writeText(el, "") });
        }
      }
    }
    return out;
  }
  const sinkOf = (r, dst) => sinks(r).find((s) => s.dst === dst) || null;

  // ==========================================================================
  // What a destination row says
  // ==========================================================================
  const ticks = (sel) => [...document.querySelectorAll(sel)].filter((c) => c.checked);
  const nameList = (names) => (names.length ? `${names[0]}${names.length > 1 ? ` +${names.length - 1}` : ""}` : "");
  const cbName = (c) => { const n = c.parentElement && c.parentElement.querySelector(".cb-name"); return n ? n.textContent : ""; };
  const VALUES = {
    coordinates() {
      const k = val("map-spatial-key"), m = val("map-spatial-mode");
      if (m === "none") return "Non-spatial";
      return k ? `${k} · ${String(m).toUpperCase()}` : "";
    },
    units: () => val("map-spatial-units"),
    embed: () => nameList(ticks("#embedding-list input[type=checkbox][data-emb]").map((c) => {
      const n = document.querySelector(`.emb-name[data-emb="${q(c.dataset.emb)}"]`);
      return (n && n.value.trim()) || c.dataset.emb;
    })),
    matrices() {
      const on = ticks("#obsm-matrix-list input[type=checkbox][data-obsm]");
      if (!on.length) return "";
      const k = on[0].dataset.obsm;
      const m = (intro().obsm || []).find((o) => o.name === k);
      const more = on.length > 1 ? ` +${on.length - 1}` : "";
      return `${k}${m && m.shape ? ` · ${count(m.shape[1])}` : ""}${more}`;
    },
    genes() {
      const s = val("map-genes-source"), I = intro();
      if (!s) return "";
      if (s === "X") return `X · ${count(I.n_genes)}`;
      if (s === "raw") return `raw.X · ${count((I.raw && I.raw.n_vars) || I.n_genes)}`;
      return `${s.replace(/^layers\//, "")} · ${count(I.n_genes)}`;
    },
    multiomics() {
      const m = typeof checkedModalities === "function" ? checkedModalities() : [];
      if (m.length === 1) return "1 of 2";
      return m.map((x) => x.name).join(" + ");
    },
    sections: () => val("map-section"),
    types: () => val("map-celltype"),
    colours: () => val("map-celltype-color"),
    cthier: () => nameList(typeof checkboxValues === "function" && val("map-celltype") ? checkboxValues("map-ct-hier-list") : []),
    niches: () => nameList(typeof checkboxValues === "function" ? checkboxValues("map-niches-list") : []),
    nichehier() {
      const v = typeof checkboxValues === "function" ? checkboxValues("map-niche-hier-list") : [];
      return v.length === 1 ? "1 of 2" : nameList(v);
    },
    cats: () => nameList(typeof checkboxValues === "function" ? checkboxValues("map-extra-cat-list") : []),
    conts() {
      const v = typeof checkboxValues === "function" ? checkboxValues("map-cont-list") : [];
      return v.length ? String(v.length) : "";
    },
    image: () => (val("map-spatial-mode") === "2d" ? nameList(ticks("#images-list input[type=checkbox][data-image]").map(cbName)) : ""),
    imgfiles: () => (typeof WIZ_FILES !== "undefined" ? nameList(WIZ_FILES.images.map((r) => r.name)) : ""),
    boundaries() {
      const d2 = val("map-spatial-mode") === "2d";
      const inFile = d2 ? [...ticks("#polygons-list input[type=checkbox][data-polygon]"), ...ticks("#boundaries-list input[type=checkbox][data-boundary]")].map(cbName) : [];
      const files = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.masks.map((r) => String(r.kind)) : [];
      return nameList([...inFile, ...files]);
    },
    transcripts() {
      if (typeof WIZARD === "undefined") return "";
      if (WIZARD.txPending) return "…";
      const t = WIZARD.transcripts;
      if (!t || !t.info) return "";
      return `${String(t.info.path || t.path || "table").split("/").pop()}${t.info.n_rows != null ? ` · ${fmt(t.info.n_rows)}` : ""}`;
    },
    card: () => val("map-title"),
  };

  // Is there anything at all for this destination in this file? A dim row without a
  // "+" says no; a "+" says yes.
  function hasCandidates(d, ctx) {
    if (ctx.patchable.has(d.key)) return true;
    if (blocked(d.key)) return false;
    switch (d.key) {
      case "imgfiles": case "boundaries": case "transcripts": case "card": case "genes": case "coordinates": case "units": return true;
      case "image": return !!(intro().images_candidates || []).length;
      case "embed": return !!(intro().embedding_candidates || []).length;
      case "matrices": return !!(intro().dense_matrix_candidates || []).length;
      case "multiomics": return (intro().modality_candidates || []).length >= 2;
      default: return false;
    }
  }

  // The problems a field has right now, for its row: a glyph, nothing louder.
  const PROBLEMS = {
    types: ["#map-ct-hier-report:not([hidden])"],
    colours: ["#map-color-report:not([hidden])"],
    cthier: ["#map-ct-hier-report:not([hidden])"],
    nichehier: ["#map-niche-hier-report:not([hidden])"],
    multiomics: ["#modalities-note:not([hidden])", "#modalities-names-note:not([hidden])"],
    image: ["#images-mode-note:not([hidden])", "#images-sections-warn:not([hidden])"],
    imgfiles: ["#imgf-status.err"],
    boundaries: ["#polygons-mode-note:not([hidden])", "#boundaries-mode-note:not([hidden])", "#boundaries-size-warn:not([hidden])", "#polyf-status.err"],
    transcripts: ["#tx-status.err"],
  };
  // This import cannot take a file here (several files, 3D, ...). With nothing attached
  // that is no problem: the row goes quiet and offers no "+", and its sheet says why.
  const BLOCKED = { imgfiles: "#imgf-blocked:not([hidden])", boundaries: "#polyf-blocked:not([hidden])", transcripts: "#tx-blocked:not([hidden])" };
  const blocked = (key) => !!(BLOCKED[key] && document.querySelector(BLOCKED[key]));
  const ATTACHED = {
    imgfiles: () => typeof WIZ_FILES !== "undefined" && WIZ_FILES.images.length > 0,
    boundaries: () => typeof WIZ_FILES !== "undefined" && WIZ_FILES.masks.length > 0,
    transcripts: () => typeof WIZARD !== "undefined" && !!(WIZARD.transcripts || WIZARD.txPending),
  };

  // ==========================================================================
  // The page: the board and the switch, added to the Map step
  // ==========================================================================
  function build() {
    if (S.built) return true;
    const body = $id("wiz-split"), main = $id("wiz-main");
    if (!body || !main) return false;
    S.built = true;
    const board = elem("div", "pb-board");
    board.id = "wiz-board";
    board.setAttribute("role", "group");
    board.setAttribute("aria-label", "Map fields to tabs");
    board.tabIndex = -1;
    const help = "Drag from a port on the left to a port on the right, or click one and then the other. While you patch, only what can connect stays lit.\nClick a wire to take it out.\nClick a tab's name for its settings. Everything can also be done from the keyboard: Enter on a port, the arrow keys to walk what it can reach, Enter again.";
    board.innerHTML = `
      <section class="pb-col pb-col--src" aria-label="Your file">
        <header class="pb-col-head"><span class="material-symbols-outlined bn-tile-icon" aria-hidden="true">description</span><span class="bn-tile-label">Your file</span></header>
        <div class="pb-col-scroll" id="wires-src"></div>
      </section>
      <div class="pb-gutter" id="wires-gutter">
        <div class="pb-gutter-head">
          <span class="pb-patch-hint" aria-hidden="true"><i></i><b></b><i></i></span><span class="pb-patch-word">Drag</span>
          <button type="button" class="pv-help" aria-label="About patching" aria-expanded="false" aria-controls="pv-help-pop"></button>
        </div>
      </div>
      <section class="pb-col pb-col--dst" aria-label="PointillViz tabs">
        <header class="pb-col-head"><span class="material-symbols-outlined bn-tile-icon" aria-hidden="true">dashboard</span><span class="bn-tile-label">PointillViz</span></header>
        <div class="pb-col-scroll" id="wires-dst"></div>
      </section>`;
    const q1 = board.querySelector(".pv-help");
    q1.dataset.help = help;
    q1.textContent = "?";
    body.insertBefore(board, main);
    buildSwitch();
    buildDst();
    return true;
  }

  function buildSwitch() {
    const end = document.querySelector("#wstep-map .bn2-strip .bn-tile-end");
    if (!end || $id("wiz-view-seg")) return;
    const seg = elem("div", "bn-seg wiz-view-seg");
    seg.id = "wiz-view-seg";
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "View of the mapping");
    for (const [v, label, ic] of [["tiles", "Tiles", "dashboard"], ["wires", "Wires", "conversion_path"]]) {
      const b = elem("button", "bn-seg-opt");
      b.type = "button";
      b.setAttribute("role", "radio");
      b.dataset.mapView = v;
      b.append(iconEl(ic), label);
      seg.append(b);
    }
    seg.addEventListener("click", (e) => {
      const b = e.target.closest(".bn-seg-opt");
      if (b) setView(b.dataset.mapView);
    });
    seg.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next = isOn() ? "tiles" : "wires";
      setView(next);
      seg.querySelector(`[data-map-view="${next}"]`).focus();
    });
    // Last on the strip: "Your file" leaves in Wires, and the switch must not move under the pointer.
    end.append(seg);
    syncSwitch();
  }

  function syncSwitch() {
    const seg = $id("wiz-view-seg");
    if (!seg) return;
    for (const b of seg.querySelectorAll(".bn-seg-opt")) {
      const on = b.dataset.mapView === S.view;
      b.setAttribute("aria-checked", String(on));
      b.tabIndex = on ? 0 : -1;
    }
  }

  // ==========================================================================
  // The view
  // ==========================================================================
  function readSaved() {
    try { return localStorage.getItem(STORE_KEY) === "wires" ? "wires" : "tiles"; } catch { return "tiles"; }
  }

  function setView(v) {
    const next = v === "wires" ? "wires" : "tiles";
    if (next === S.view) return;
    disarm();
    const B = bench();
    if (B && B.pop.isOpen()) B.pop.close("view");
    if (details() && details().openId) details().close();
    try { localStorage.setItem(STORE_KEY, next); } catch { /* the choice lasts this session only */ }
    apply(next, true);
  }

  function apply(next, animate) {
    S.view = next;
    const step = $id("wstep-map");
    if (step) step.dataset.mapView = next;
    syncSwitch();
    if (next === "wires") {
      wire();
      takePreview();
      S.drawIn = !!animate;
      if (S.board && animate) S.board.clear();
      if (WIZARD && WIZARD._ovModel) onModel(WIZARD._ovModel);
      fadeIn(host());
    } else {
      returnPreview();
      if (tiles()) tiles().render();
      if (animate) fadeIn($id("bn2-grid"));
    }
  }

  // A short fade, nothing that moves: the strip stays exactly where it is.
  function fadeIn(el) {
    if (!el || reduced() || !el.animate) return;
    el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
  }

  // ==========================================================================
  // The left column
  // ==========================================================================
  function renderSrc(model) {
    const body = $id("wires-src");
    if (!body) return;
    if (S.intro !== WIZARD.introspection) {
      returnPreview();
      body.replaceChildren();
      S.rows.clear();
      S.groups.clear();
      S.unfolded.clear();
      S.intro = WIZARD.introspection;
      S.drawIn = true;
    }
    const seen = new Set();
    const tops = new Map();
    for (const [p, el] of S.rows) if (el.isConnected && el.getClientRects().length) tops.set(p, el.getBoundingClientRect().top);
    let prevGroup = null;
    for (const v of VIEW) {
      const groups = (model.groups || []).filter((g) => v.from.includes(g.key));
      const rows = groups.flatMap((g) => g.rows);
      let gEl = S.groups.get(v.key);
      if (!rows.length) {
        if (gEl) { if (gEl.querySelector(".wiz-adprev")) returnPreview(); gEl.remove(); S.groups.delete(v.key); }
        continue;
      }
      if (!gEl) {
        gEl = elem("div", "pb-group");
        gEl.dataset.srcGroup = v.key;
        gEl.innerHTML = `<div class="pb-group-head"><b></b><span class="pb-group-n"></span></div><div class="wires-rows"></div><button type="button" class="pb-more" hidden></button>`;
        S.groups.set(v.key, gEl);
      }
      if (prevGroup ? prevGroup.nextElementSibling !== gEl : body.firstElementChild !== gEl) {
        if (prevGroup) prevGroup.after(gEl); else body.prepend(gEl);
      }
      prevGroup = gEl;
      const label = groups.map((g) => (g.key === "X" ? ".X" : `.${g.key}`)).join(" ");
      gEl.querySelector(".pb-group-head b").textContent = label;
      gEl.querySelector(".pb-group-n").textContent = String(rows.length);

      // Used rows first, in the order of what they feed; the rest in file order.
      const rank = (r) => { const k = dstsOf(r).map((x) => ORDER.get(x)); return k.length ? Math.min(...k) : 1e6; };
      const sorted = rows.map((r, i) => ({ r, i, k: rank(r) })).sort((a, b) => a.k - b.k || a.i - b.i).map((x) => x.r);
      const foldable = sorted.filter((r) => !dstsOf(r).length && r.action !== "required");
      // One row folds into a row of the same height for nothing, except where nothing can
      // ever be patched: the containers PointillViz does not read stay out of the way.
      const folds = foldable.length >= 2 || v.key === "other" ? new Set(foldable) : new Set();
      const open = S.unfolded.has(v.key);
      gEl.classList.toggle("is-unfolded", open || gEl.dataset.tempOpen === "1");
      const list = gEl.querySelector(".wires-rows");
      let prev = null;
      for (const r of sorted) {
        seen.add(r.path);
        let el = S.rows.get(r.path);
        if (!el) { el = buildRow(r); S.rows.set(r.path, el); }
        syncRow(el, r);
        el.classList.toggle("is-folded", folds.has(r));     // CSS shows them when the group is unfolded
        // Only a row that really moved leaves the DOM: moving one drops its focus.
        // (The preview card may stand between two rows.)
        let want = prev ? prev.nextElementSibling : list.firstElementChild;
        while (want && !want.dataset.path) want = want.nextElementSibling;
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
    for (const [p, el] of [...S.rows]) if (!seen.has(p)) { el.remove(); S.rows.delete(p); }
    glide(tops);
    placePreview();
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
    if (moved && S.board) S.board.follow(300);
  }

  function buildRow(r) {
    const d = describe(r);
    const el = elem("div", "pb-src");
    el.dataset.path = r.path;
    const glyph = iconEl(d.glyph || "data_object", "pb-src-glyph");
    const code = elem("code", "wires-path", d.name);
    let name;
    if (r.preview) {
      name = elem("button", "pb-src-name wires-name");
      name.type = "button";
      name.setAttribute("aria-label", `Preview ${r.path}`);
      name.setAttribute("aria-pressed", "false");
    } else name = elem("span", "pb-src-name");
    name.title = d.title || r.path;
    name.append(code);
    const pic = elem("span", "pb-src-pic");
    if (d.pic) pic.append(d.pic);
    else if (d.value) {
      const v = elem("span", "wires-val", d.value);
      if (d.valueTitle) v.title = d.valueTitle;
      pic.append(v);
    }
    const num = elem("span", "pb-src-num", d.num == null ? "" : String(d.num));
    const slot = elem("span", "wires-slot");
    const port = elem("button", "pb-port");
    port.type = "button";
    port.title = "Drag to a port";
    port.setAttribute("aria-label", `Patch ${d.name}`);
    el.append(glyph, name, pic, num, slot, port);
    el.port = port;
    return el;
  }

  function syncRow(el, r) {
    el._row = r;
    const esc = PBX().esc;
    const n = r.count || 0;
    const preview = typeof WIZ_ADATA_PREVIEW !== "undefined" ? WIZ_ADATA_PREVIEW : null;
    const selected = !!(r.preview && preview && preview.selectedPath() === r.path);
    const keys = dstsOf(r);
    el.classList.toggle("is-used", !!n);
    el.classList.toggle("is-previewed", selected);
    el.dataset.action = r.action;
    const name = el.querySelector(".wires-name");
    if (name) name.setAttribute("aria-pressed", String(selected));
    const portable = sinks(r).length > 0;
    el.port.hidden = !portable;
    // What the row says about being used: the tabs it feeds, each a way to that field.
    const icons = [...new Set(keys.map((k) => { const d = BY.get(k); return (d.parent ? BY.get(d.parent) : d).icon; }))].slice(0, 2);
    const how = n ? r.roles.join(", ") : "not assigned";
    const sig = [r.action, n, how, portable, icons.join(), r.note].join("|");
    const slot = el.querySelector(".wires-slot");
    if (slot._sig === sig) return;
    slot._sig = sig;
    const ic = (x) => `<span class="material-symbols-outlined" aria-hidden="true">${esc(x)}</span>`;
    let html = "";
    if (r.action === "required") {
      html = `<button type="button" class="wires-badge wires-jump" aria-label="Required: open the field for ${esc(r.path)}">${ic("error")}Required</button>`;
      if (r.note) html += `<button type="button" class="pv-help" data-help="${esc(r.note)}" aria-label="About ${esc(r.path)}" aria-expanded="false" aria-controls="pv-help-pop">?</button>`;
    } else if (n && icons.length) {
      html = `<button type="button" class="wires-icons wires-icons--${icons.length > 1 ? "many" : "one"} wires-jump" title="${esc(how)}" aria-label="${esc(how)}: go to the field">${icons.map(ic).join("")}</button>`;
    } else if (portable) {
      html = `<button type="button" class="wires-icons wires-jump" title="Not assigned" aria-label="Not assigned: open the field that could use it">${ic("arrow_right_alt")}</button>`;
    }
    slot.innerHTML = html;
  }

  // ==========================================================================
  // The right column
  // ==========================================================================
  function buildDst() {
    const dst = $id("wires-dst");
    if (!dst || dst.dataset.built) return;
    dst.dataset.built = "1";
    let groupEl = null, group = null;
    for (const d of DST) {
      if (d.group !== group) {
        group = d.group;
        groupEl = elem("div", "pb-group");
        groupEl.dataset.dstGroup = group;
        const head = elem("div", "pb-group-head");
        head.append(elem("b", "", group));
        groupEl.append(head);
        dst.append(groupEl);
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
      const glyph = elem("span", "wires-glyph");
      const help = elem("button", "bn2-info wires-help", "?");
      help.type = "button";
      help.dataset.infoFor = d.fields[0];
      help.setAttribute("aria-expanded", "false");
      help.setAttribute("aria-label", `About ${d.name}`);
      const plus = elem("button", "pb-dst-add", "+");
      plus.type = "button";
      plus.setAttribute("aria-label", `Add ${d.name}`);
      end.append(glyph, help, plus);
      row.append(port, main, end);
      row.port = port;
      groupEl.append(row);
    }
  }

  const subShow = (el) => {
    el.hidden = !["is-active", "is-offered", "is-resting"].some((c) => el.classList.contains(c));
  };

  function renderDst(ctx) {
    buildDst();
    const m = menu();
    for (const d of DST) {
      const el = dstEl(d.key);
      if (!el) continue;
      const wires = ctx.byDst.get(d.key) || [];
      const value = VALUES[d.key] ? VALUES[d.key]() : "";
      const valueEl = el.querySelector(".pb-dst-value");
      if (valueEl.textContent !== value) valueEl.textContent = value;
      if (value) valueEl.title = value; else valueEl.removeAttribute("title");
      const active = !!(value || wires.length);
      el.classList.toggle("is-empty", !active);
      const can = hasCandidates(d, ctx);
      el.classList.toggle("is-none", !active && !can);
      el.classList.toggle("is-wired", wires.length > 0);
      el.port.hidden = !ctx.patchable.has(d.key);
      if (d.parent) {
        const up = dstEl(d.parent);
        el.classList.toggle("is-active", active);
        el.classList.toggle("is-resting", !!up && !up.classList.contains("is-empty") && can);
        subShow(el);
      } else if (d.key === "image") {
        el.hidden = !(intro().images_candidates || []).length;
      }
      // A glyph only for a real problem: colour and shape, and it says what in its label.
      const req = m ? d.fields.some((f) => ctx.required.has(f)) : false;
      const worth = wires.some((w) => w.state === "amber");
      const problem = (PROBLEMS[d.key] || []).some((s) => document.querySelector(s)) || (blocked(d.key) && ATTACHED[d.key]());
      const kind = req ? "req" : (worth || problem) ? "look" : "";
      const plus = el.querySelector(".pb-dst-add");
      plus.hidden = active || !can || problem;
      const glyphHost = el.querySelector(".wires-glyph");
      if (glyphHost.dataset.kind !== kind) {
        glyphHost.dataset.kind = kind;
        glyphHost.replaceChildren();
        const P = PBX();
        if (kind && P) glyphHost.append(P.glyph(kind, kind === "req" ? `${d.name}: required` : `${d.name}: worth a look`));
      }
      // The "?" opens where the field's own card lives: a field off the bench has none yet.
      const field = d.fields[0];
      const help = el.querySelector(".wires-help");
      help.hidden = !!(m && m.isRemoved(field)) || !defOf(field);
      el.querySelector(".pb-dst-main").setAttribute("aria-label", `${d.name}${value ? `: ${value}` : ""}. Open its settings`);
    }
  }

  // ==========================================================================
  // Wires, from the model
  // ==========================================================================
  const stateOf = (r) => (r.action === "required" ? "hot" : (r.count > 0 && r.action === "review") ? "amber" : "dim");
  function wireList(model) {
    const out = [], seen = new Set();
    for (const g of (model && model.groups) || []) for (const r of g.rows) {
      for (const key of dstsOf(r)) {
        const id = `${r.path}>${key}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const path = r.path;
        out.push({
          id, state: stateOf(r), data: { path, dst: key },
          from: () => { const e = srcEl(path); return e && e.port; },
          to: () => { const e = dstEl(key); return e && e.port; },
        });
      }
    }
    return out;
  }

  function ensureBoard() {
    const P = PBX(), h = host();
    if (S.board || !P || !h || typeof ResizeObserver === "undefined") return S.board;
    S.board = P.board(h, { interactive: true, onWireClick });
    // While a port is armed it stays lit. With a rubber band in hand nothing else lights up, so
    // the band stays the brightest thing on the board; from the keyboard, the port in focus does.
    const orig = S.board.highlight.bind(S.board);
    S.board.highlight = (t) => orig(S.armed && S.ghost ? S.armed.port : (t || restingLight()));
    const svg = S.board.svg;
    svg.addEventListener("pointermove", (e) => {
      if (S.armed || !e.target.classList || !e.target.classList.contains("pb-wire-hit")) return;
      if (e.target.parentElement.classList.contains("is-fixed")) { wireMark(null); return; }
      wireMark(e);
    });
    svg.addEventListener("pointerout", () => wireMark(null));
    return S.board;
  }

  function restingLight() {
    return S.armed ? S.armed.port : null;
  }
  const relight = () => { if (S.board) S.board.highlight(S.board._hoverRow || null); };

  function syncWires(ctx) {
    const b = ensureBoard();
    if (!b) return;
    const list = ctx.wires.map((w) => Object.assign({ animate: true }, w));
    if (S.ghost) list.push({ id: "__ghost", from: S.ghost.from, to: S.ghost.to, state: "live" });
    b.sync(list, { animate: true, stagger: S.drawIn ? 24 : 0 });
    S.drawIn = false;
    for (const w of b.wires()) {
      if (!w.data) continue;
      const r = rowByPath(w.data.path), sink = r && sinkOf(r, w.data.dst);
      w.g.classList.toggle("is-fixed", !(sink && sink.clear));
    }
    relight();
  }

  // The small x that says a click on this wire takes it out.
  function wireMark(e) {
    const h = host();
    let m = $id("wires-x");
    if (!e) { if (m) m.hidden = true; return; }
    if (!m) {
      m = elem("span", "wires-x");
      m.id = "wires-x";
      m.setAttribute("aria-hidden", "true");
      m.append(iconEl("close"));
      h.append(m);
    }
    const b = h.getBoundingClientRect();
    m.hidden = false;
    m.style.left = `${e.clientX - b.left}px`;
    m.style.top = `${e.clientY - b.top}px`;
  }

  function onWireClick(w) {
    if (S.armed || !w.data) return;
    const r = rowByPath(w.data.path);
    const s = r && sinkOf(r, w.data.dst);
    wireMark(null);
    if (s && s.clear) s.clear();
    else openDst(w.data.dst);       // a locked field: its wire leads to its settings
  }

  // ==========================================================================
  // Patching: a state, then one write
  // ==========================================================================
  function endOf(el) {
    const src = el.closest(".pb-src[data-path]");
    if (src) return { kind: "src", path: src.dataset.path };
    const dst = el.closest(".pb-dst[data-dst]");
    if (dst) return { kind: "dst", key: dst.dataset.dst };
    return null;
  }

  function arm(end, port, opts) {
    disarm();
    const h = host();
    S.armed = Object.assign({}, end, { port, keyboard: !!(opts && opts.keyboard) });
    port.classList.add("is-armed");
    port.setAttribute("aria-pressed", "true");
    h.classList.add("is-patching");
    const mark = (rowEl, s) => {
      const on = !!s && s.on();
      rowEl.classList.toggle("is-target", !!s && !on);
      rowEl.classList.toggle("is-unplug", !!s && on && !!s.clear);
      rowEl.classList.toggle("is-off", !s || (on && !s.clear));
      const p = rowEl.port;
      if (p) {
        p.classList.toggle("is-target", !!s && !on);
        p.classList.toggle("is-unplug", !!s && on && !!s.clear);
        p.classList.toggle("is-off", !s || (on && !s.clear));
        if (!s) p.tabIndex = -1;
      }
    };
    let first = null;
    if (end.kind === "src") {
      const r = rowByPath(end.path);
      const ss = r ? sinks(r) : [];
      for (const d of DST) {
        const el = dstEl(d.key);
        if (!el) continue;
        const s = ss.find((x) => x.dst === d.key) || null;
        mark(el, s);
        if (d.parent) { el.classList.toggle("is-offered", !!s); subShow(el); }
        if (s && !first) first = el.port;
      }
      for (const [path, row] of S.rows) {
        if (path === end.path) continue;
        row.classList.add("is-off");
        if (row.port) { row.port.classList.add("is-off"); row.port.tabIndex = -1; }
      }
    } else {
      for (const r of allRows()) {
        const el = srcEl(r.path);
        if (!el) continue;
        const s = sinkOf(r, end.key);
        mark(el, s);
        if (s && !first) first = el.port;
        // A valid source folded under "+24" shows for as long as the patch lasts.
        if (s && el.classList.contains("is-folded")) {
          const g = el.closest(".pb-group");
          if (g && !g.classList.contains("is-unfolded")) { g.classList.add("is-unfolded"); g.dataset.tempOpen = "1"; }
        }
      }
      for (const d of DST) {
        if (d.key === end.key) continue;
        const el = dstEl(d.key);
        if (!el) continue;
        el.classList.add("is-off");
        if (el.port) { el.port.classList.add("is-off"); el.port.tabIndex = -1; }
      }
    }
    if (S.armed.keyboard) {
      if (first) first.focus({ preventScroll: true });
    } else if (S.board) {
      const from = () => S.armed && S.armed.port;
      const to = () => S.pt;
      S.ghost = { from, to };
      const w = S.board.connect(from, to, { id: "__ghost", state: "live" });
      w.g.classList.add("is-ghost");
    }
    relight();
  }

  function disarm() {
    const h = host();
    if (S.ghost && S.board) {
      const g = S.board.get("__ghost");
      if (g) g.remove();
    }
    S.ghost = null;
    if (!S.armed) return;
    const port = S.armed.port;
    S.armed = null;
    port.classList.remove("is-armed");
    port.removeAttribute("aria-pressed");
    if (h) {
      h.classList.remove("is-patching");
      for (const el of h.querySelectorAll(".pb-src, .pb-dst")) {
        el.classList.remove("is-target", "is-unplug", "is-off", "is-offered", "is-hover-target");
        if (el.port) { el.port.classList.remove("is-target", "is-unplug", "is-off"); el.port.removeAttribute("tabindex"); }
      }
    }
    for (const d of DST) if (d.parent) { const el = dstEl(d.key); if (el) subShow(el); }
    for (const [key, g] of S.groups) {
      if (g.dataset.tempOpen !== "1") continue;
      delete g.dataset.tempOpen;
      if (!S.unfolded.has(key)) g.classList.remove("is-unfolded");
    }
    relight();
  }

  // The write: one source, one destination, on or off.
  function connect(a, b) {
    const src = a.kind === "src" ? a : b, dst = a.kind === "dst" ? a : b;
    const r = rowByPath(src.path);
    const s = r && sinkOf(r, dst.key);
    const keyboard = S.armed && S.armed.keyboard;
    const back = S.armed && S.armed.port;
    disarm();
    if (!s) return false;
    const on = s.on();
    if (on && !s.clear) return false;
    if (on) s.clear();
    else {
      s.set();
      const w = S.board && S.board.get(`${src.path}>${dst.key}`);
      if (w) w.fire({ duration: 700 });
    }
    if (keyboard && back && back.isConnected) back.focus({ preventScroll: true });
    return true;
  }

  function portPressed(port, opts) {
    const end = endOf(port);
    if (!end) return;
    const a = S.armed;
    if (!a) { arm(end, port, opts); return; }
    if (a.port === port) { disarm(); return; }
    if (end.kind !== a.kind) { connect(a, end); return; }
    arm(end, port, opts);
  }

  function targetUnder(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!el) return null;
    const row = el.closest(".pb-dst[data-dst], .pb-src[data-path]");
    if (!row || !S.armed) return null;
    const end = endOf(row);
    if (!end || end.kind === S.armed.kind) return null;
    if (!row.classList.contains("is-target") && !row.classList.contains("is-unplug")) return null;
    return { row, end };
  }

  function movePointer(e) {
    if (!S.armed) return;
    const hit = targetUnder(e.clientX, e.clientY);
    const h = host();
    for (const el of h.querySelectorAll(".is-hover-target")) if (!hit || el !== hit.row) el.classList.remove("is-hover-target");
    if (hit) {
      hit.row.classList.add("is-hover-target");
      // The rubber band snaps to the port it would plug into.
      const b = hit.row.port.getBoundingClientRect();
      S.pt.clientX = b.left + b.width / 2;
      S.pt.clientY = b.top + b.height / 2;
    } else {
      S.pt.clientX = e.clientX;
      S.pt.clientY = e.clientY;
    }
    if (S.board) S.board.redraw();
    edgeScroll(e);
  }

  // A long column scrolls by itself while a wire is dragged near its edge.
  function edgeScroll(e) {
    if (!S.press || !S.press.moved) return;
    const el = document.elementFromPoint(e.clientX, e.clientY);
    const col = el && el.closest(".pb-col-scroll");
    if (!col) return;
    const r = col.getBoundingClientRect(), zone = 28;
    if (e.clientY < r.top + zone) col.scrollTop -= 8;
    else if (e.clientY > r.bottom - zone) col.scrollTop += 8;
  }

  function onPointerDown(e) {
    if (e.button !== 0) return;
    const port = e.target.closest && e.target.closest("button.pb-port");
    if (!port) return;
    e.preventDefault();
    if (document.activeElement !== port) port.focus({ preventScroll: true });
    S.press = { port, x: e.clientX, y: e.clientY, moved: false };
    S.pt.clientX = e.clientX;
    S.pt.clientY = e.clientY;
    window.addEventListener("pointermove", onPressMove);
    window.addEventListener("pointerup", onPressUp);
    window.addEventListener("pointercancel", onPressCancel);
  }
  function onPressMove(e) {
    const p = S.press;
    if (!p) return;
    if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4) {
      p.moved = true;
      if (!S.armed || S.armed.port !== p.port) {
        const end = endOf(p.port);
        if (end) arm(end, p.port);
      }
    }
    if (p.moved) movePointer(e);
  }
  function onPressUp(e) {
    const p = S.press;
    endPress();
    if (!p) return;
    if (!p.moved) { portPressed(p.port); return; }
    const hit = targetUnder(e.clientX, e.clientY);
    if (hit && S.armed) connect(S.armed, hit.end);
    else disarm();
  }
  function onPressCancel() { endPress(); disarm(); }
  function endPress() {
    S.press = null;
    window.removeEventListener("pointermove", onPressMove);
    window.removeEventListener("pointerup", onPressUp);
    window.removeEventListener("pointercancel", onPressCancel);
  }

  // Everything a click can mean on the board, in one place, ahead of the row's own.
  function onClick(e) {
    const t = e.target;
    if (!t.closest) return;
    const port = t.closest("button.pb-port");
    if (port) {
      e.preventDefault();
      e.stopPropagation();
      // detail 0: Enter or Space. A pointer already did its work on pointer up.
      if (e.detail === 0) portPressed(port, { keyboard: true });
      return;
    }
    if (S.armed) {
      e.preventDefault();
      e.stopPropagation();
      const row = t.closest(".pb-dst[data-dst], .pb-src[data-path]");
      const end = row && endOf(row);
      if (end && end.kind !== S.armed.kind && (row.classList.contains("is-target") || row.classList.contains("is-unplug"))) connect(S.armed, end);
      else disarm();
      return;
    }
    const help = t.closest(".wires-help");
    if (help) {
      e.preventDefault();
      if (details()) details().toggle(help.dataset.infoFor, help);
      return;
    }
    const open = t.closest(".pb-dst-add, .pb-dst-main");
    if (open) { openDst(open.closest(".pb-dst").dataset.dst); return; }
    const more = t.closest(".pb-more");
    if (more) {
      const key = more.dataset.group, g = S.groups.get(key);
      if (S.unfolded.has(key)) S.unfolded.delete(key); else S.unfolded.add(key);
      if (g) delete g.dataset.tempOpen;
      if (S.model) renderSrc(S.model);
      if (S.board) S.board.follow(300);
      return;
    }
    const rowEl = t.closest(".pb-src[data-path]");
    if (rowEl && rowEl._row) {
      const r = rowEl._row;
      const jump = t.closest(".wires-jump");
      if (jump) {
        // Each press goes to the next tab this row feeds.
        const keys = dstsOf(r);
        const list = keys.length ? keys : sinks(r).map((s) => s.dst);
        if (!list.length) return;
        const nth = +(jump.dataset.nth || 0);
        jump.dataset.nth = String(nth + 1);
        openDst(list[nth % list.length]);
        return;
      }
      if ((t.closest(".wires-name") || t.closest(".pb-src-pic")) && r.preview && typeof WIZ_ADATA_PREVIEW !== "undefined") {
        WIZ_ADATA_PREVIEW.open(r.path, r.preview);
      }
    }
  }

  function onKey(e) {
    const onPort = e.target.closest && e.target.closest("button.pb-port");
    if (S.armed && onPort && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      // Up and down walk the ports a patch could reach.
      const ports = [...host().querySelectorAll("button.pb-port.is-target, button.pb-port.is-unplug")].filter((p) => p.getClientRects().length);
      if (ports.length) {
        e.preventDefault();
        const i = ports.indexOf(onPort);
        const n = (i + (e.key === "ArrowDown" ? 1 : -1) + ports.length) % ports.length;
        ports[n].focus();
      }
    }
  }

  // Escape puts away a patch in hand. The picker, a "?", a sheet and a field's card are ahead of it.
  function onDocKey(e) {
    if (e.key !== "Escape" || !isOn() || (PBX() && PBX().step() !== "map")) return;
    const B = bench();
    if (B && B.pop.isOpen()) return;
    if (typeof PARAM_HELP !== "undefined" && PARAM_HELP.isOpen()) return;
    if (details() && details().openId) return;
    if (S.armed) { e.stopPropagation(); e.preventDefault(); const p = S.armed.port; disarm(); p.focus({ preventScroll: true }); }
  }

  function onDocPointer(e) {
    const t = e.target;
    if (S.armed && S.ghost && !S.press && !(t.closest && t.closest("#wiz-board"))) disarm();
  }

  // ==========================================================================
  // A destination opens what the tiles open
  // ==========================================================================
  function openDst(key) {
    const d = BY.get(key), B = tiles(), row = dstEl(key);
    if (!d || !B || !B.openField) return;
    B.openField(d.fields[0], { anchor: row ? row.querySelector(".pb-dst-main") : undefined });
  }

  // Where a control lives when something asks to go to it (a validator, the action bar's
  // flags). In a sheet: the bench opens that. On a tile: what its row would open.
  let revealing = false;
  function reveal(el) {
    if (!isOn() || revealing || !el || !el.closest || el.closest(".bn-sheet")) return false;
    const row = el.closest("[data-wiz-field]");
    const B = tiles();
    if (!row || !B || !B.openField) return false;
    const id = row.dataset.wizField;
    const d = DST.find((x) => x.fields.includes(id));
    const dr = d && dstEl(d.key);
    revealing = true;
    try { B.openField(id, { anchor: dr ? dr.querySelector(".pb-dst-main") : undefined }); }
    finally { revealing = false; }
    return true;
  }

  // ==========================================================================
  // The data preview: one card, under its row
  // ==========================================================================
  function takePreview() {
    const card = $id("wiz-adprev");
    if (card && !S.previewHome) S.previewHome = card.parentElement;
  }
  function placePreview() {
    if (!isOn()) return;
    const card = $id("wiz-adprev"), P = typeof WIZ_ADATA_PREVIEW !== "undefined" ? WIZ_ADATA_PREVIEW : null;
    if (!card || card.hidden || !P) return;
    takePreview();
    const row = srcEl(P.selectedPath());
    if (!row) return;
    if (row.classList.contains("is-folded")) {
      const g = row.closest(".pb-group");
      if (g && !g.classList.contains("is-unfolded")) {
        S.unfolded.add(g.dataset.srcGroup);
        g.classList.add("is-unfolded");
        const more = g.querySelector(".pb-more");
        if (more) { more.textContent = more.textContent.replace("+", "−"); more.setAttribute("aria-expanded", "true"); }
      }
    }
    if (row.nextElementSibling !== card) row.after(card);
    if (S.board) S.board.follow(320);
  }
  // Called by WIZ_ADATA_PREVIEW when the selection changes: which row is the previewed one.
  function markPreview() {
    if (!isOn()) return;
    const P = typeof WIZ_ADATA_PREVIEW !== "undefined" ? WIZ_ADATA_PREVIEW : null;
    const p = P ? P.selectedPath() : null;
    for (const [path, el] of S.rows) {
      const on = path === p;
      el.classList.toggle("is-previewed", on);
      const b = el.querySelector(".wires-name");
      if (b) b.setAttribute("aria-pressed", String(on));
    }
    if (S.board) S.board.follow(320);
  }
  // Back in the drawer: the Your file drawer has its own place for it.
  function returnPreview() {
    const card = $id("wiz-adprev");
    if (!card || !S.previewHome) return;
    if (typeof WIZ_ADATA_PREVIEW !== "undefined" && WIZ_ADATA_PREVIEW.selectedPath() && card.closest("#wiz-board")) WIZ_ADATA_PREVIEW.close();
    if (card.parentElement !== S.previewHome) S.previewHome.append(card);
  }
  function previewClosed(path, hadFocus) {
    if (!isOn()) return;
    markPreview();
    if (hadFocus && path != null) {
      const row = srcEl(path), b = row && row.querySelector(".wires-name");
      if (b) b.focus({ preventScroll: true });
    }
  }

  // ==========================================================================
  // Arriving: from the tray, the tissue lands on its own row
  // ==========================================================================
  function arrive(tray) {
    const step = $id("wstep-map");
    if (reduced() || !step) { landFocus(); return; }
    step.classList.add("bn2-arriving");
    setTimeout(() => step.classList.remove("bn2-arriving"), 900);
    const B = bench(), P = PBX();
    const w = tray && S.board && S.board.wires().find((x) => x.data && x.data.dst === "coordinates");
    const row = w && srcEl(w.data.path);
    const pic = row && row.querySelector(".pb-src-pic .pb-mini");
    const pts = B && B.spatialPoints();
    if (pic && pts && pts.length && tray.w > 0) {
      const b = pic.getBoundingClientRect();
      if (b.width > 0) {
        // It leaves the tray mint, and the row's own picture takes over as it lands.
        const fly = elem("div", "wires-fly");
        fly.style.cssText = `left:${tray.x}px;top:${tray.y}px;width:${tray.w}px;height:${tray.h}px`;
        step.append(fly);
        B.dots(fly, pts, { pad: 0 });
        const s = Math.min(b.width / tray.w, b.height / tray.h);
        const dx = b.left + b.width / 2 - (tray.x + tray.w * s / 2), dy = b.top + b.height / 2 - (tray.y + tray.h * s / 2);
        const land = { duration: 220, delay: 340 };
        pic.animate([{ opacity: 0, offset: 0 }], { ...land, fill: "backwards" });
        fly.animate([{ opacity: 1 }, { opacity: 0 }], { ...land, fill: "forwards" });
        const done = () => fly.remove();
        fly.animate([{ transform: "none" }, { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${s.toFixed(4)})` }],
          { duration: 560, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }).finished.then(done, done);
      }
    }
    landFocus();
  }

  // Where focus lands when the board comes up. From the keyboard: the first row that asks for
  // a look, or the first row, with its ring. From a mouse nothing lights up: the board itself
  // takes the focus, so the next Tab starts here.
  function landFocus() {
    const h = host(), a = document.activeElement;
    if (!h || (a && a !== document.body && h.contains(a))) return;
    const P = PBX();
    if (P && P.lastInput() === "key") {
      const rows = [...document.querySelectorAll("#wires-dst .pb-dst")].filter((r) => r.getClientRects().length);
      const row = rows.find((r) => r.querySelector(".wires-glyph .pb-glyph")) || rows[0];
      if (row) { row.querySelector(".pb-dst-main").focus({ preventScroll: true }); return; }
    }
    h.focus({ preventScroll: true });
  }

  // ==========================================================================
  // Life cycle
  // ==========================================================================
  function wire() {
    const h = host();
    if (S.wired || !h) return;
    S.wired = true;
    h.addEventListener("pointerdown", onPointerDown);
    h.addEventListener("click", onClick, true);
    h.addEventListener("keydown", onKey, true);
    document.addEventListener("keydown", onDocKey, true);
    document.addEventListener("pointerdown", onDocPointer, true);
    window.addEventListener("pointermove", (e) => { if (S.armed && !S.press) movePointer(e); });
    // A verdict from the server arrives after the change: the row's glyph follows.
    if (typeof MutationObserver === "function") {
      const mo = new MutationObserver(() => refresh());
      for (const id of ["map-color-report", "map-ct-hier-report", "map-niche-hier-report", "modalities-note", "modalities-names-note", "tx-status", "tx-blocked", "imgf-status", "imgf-blocked", "polyf-status", "polyf-blocked", "images-mode-note", "images-sections-warn", "boundaries-mode-note", "boundaries-size-warn", "polygons-mode-note"]) {
        const el = $id(id);
        if (el) mo.observe(el, { attributes: true, attributeFilter: ["hidden", "class"], childList: true });
      }
    }
  }

  // The current assignments, for Step 3, in either view.
  function routes() {
    const out = [];
    const model = (typeof WIZARD !== "undefined" && WIZARD._ovModel) || S.model;
    const rows = ((model && model.groups) || []).flatMap((g) => g.rows);
    for (const w of wireList(model)) {
      const r = rows.find((x) => x.path === w.data.path);
      const d = BY.get(w.data.dst);
      if (!r || !d) continue;
      const main = d.parent ? BY.get(d.parent) : d;
      const p = parsePath(r.path);
      const info = describe(r);
      const gr = { obs: ".obs", obsm: ".obsm", uns: ".uns", X: ".X", raw: ".X", layers: ".layers" }[p.box] || `.${p.box}`;
      out.push({
        id: w.id,
        src: { group: gr, name: info.name, glyph: info.glyph, pic: info.pic || null, num: info.num || "" },
        dst: { key: main.key, name: main.name, icon: main.icon, value: VALUES[main.key] ? VALUES[main.key]() : "" },
        state: w.state === "amber" || w.state === "hot" ? "amber" : "dim",
      });
    }
    return out;
  }

  function context(model) {
    const wires = wireList(model);
    const byDst = new Map();
    for (const w of wires) {
      if (!byDst.has(w.data.dst)) byDst.set(w.data.dst, []);
      byDst.get(w.data.dst).push(w);
    }
    const patchable = new Set();
    for (const g of model.groups || []) for (const r of g.rows) for (const s of sinks(r)) patchable.add(s.dst);
    const m = menu();
    return { wires, byDst, patchable, required: m ? m._required(model) : new Set() };
  }

  // After every change: WIZARD.updateOverview calls this with the fresh model. In the tiles
  // view the board is simply out of date until it is asked for.
  function onModel(model) {
    S.model = model;
    if (!isOn() || !model || !build()) return;
    wire();
    renderSrc(model);
    const ctx = context(model);
    renderDst(ctx);
    syncWires(ctx);
    if (S.armed) disarm();
  }

  // The destinations' own words changed without a model change (a table inspected, a verdict).
  function refresh() {
    if (!S.model || !isOn()) return;
    renderDst(context(S.model));
  }

  function init() {
    if (!build()) return;
    apply(readSaved(), false);
    const P = PBX();
    if (P) {
      P.on("step", ({ step }) => {
        if (step !== "map") disarm();
        else if (isOn() && S.board) S.board.redraw();
      });
    }
  }

  const P0 = typeof window !== "undefined" && window.PB;
  if (P0) { P0.routes = routes; P0.ready(init); }

  return {
    DST,
    isOn,
    setView,
    onModel,
    refresh,
    routes,
    sinks,
    reveal,
    arrive,
    placePreview,
    markPreview,
    previewClosed,
    get state() { return S; },
  };
})();
