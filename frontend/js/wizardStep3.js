// Import wizard · Step 3: the signal. The one convert step, whichever view the Map step
// was in (Tiles or Wires).
//
// The screen a person watches while their data is converted. Left: pictures of the
// file's own columns. Middle: the tabs they feed. Right: the tissue itself, at the
// end of the path. Wires are the routes; while the call runs a pulse travels them.
// When the reply arrives each destination ticks, the built ones wire on to the tissue,
// and the action lights up. A thing asked for and not built never gets that wire.
//
// /api/convert is one blocking call, so there is no percentage anywhere here: only a
// clock, and ticks after the reply. A multi-file import runs one call per tissue
// group, so that progress is real and is shown per group.
//
// WIZARD.runConvert calls WIZ_STEP3.run() and reports to the object it gets back. It
// is presentation only: #convert-log is written by runConvert alone, and an error in
// here is caught, so it can never stop a conversion or the action from appearing.
//
// What is on the board comes from WIZARD.buildSchema(), the thing really sent, so it is
// the same from both views and needs no view to have been opened. The engine and the
// small pictures are PB (wizardWires.js), the frame and the disc's dots BENCH
// (wizardDesign.js). Loaded after both, before app.js.
//
// A conversion the server runs on its own (an example dataset's job, examples.js; an
// atlas import, atlasImport.js) draws the same board from explicit inputs:
// begin(schema, { introspection, transcripts, since, sections }) takes the file's
// introspection and its transcripts table's in place of WIZARD's, and an atlas's
// sections when they are files rather than the values of a column; run({ back }) names
// the way back a failure offers, and progress(fraction, message) shows what such a job
// reports while it runs. Without them every step reads WIZARD, as above.
const WIZ_STEP3 = (function () {
  "use strict";

  const $id = (id) => document.getElementById(id);
  const reducedMotion = () => !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const count = (n) => (n == null ? "" : Number(n).toLocaleString("en-US"));
  const short = (n) => (n == null ? "" : PB.fmt(n));
  const list = (x) => (Array.isArray(x) ? x : []);
  const baseName = (p) => String(p == null ? "" : p).split("/").filter(Boolean).pop() || "";

  // ---- Destinations, in the order they appear on the page ----------------------
  // The same order and names as the Wires board, so this page reads as that board,
  // simplified. A matrix has one row of its own, named by its own label.
  const DEST = [
    ["coordinates", "Space", "my_location"],
    ["embed", "Embedding", "scatter_plot"],
    ["matrix", "Multi-dimensional", "science"],
    ["genes", "Genes", "genetics"],
    ["multiomics", "Multi-omics", "layers"],
    ["sections", "Section", "view_agenda"],
    ["types", "Cell types", "cell_tower"],
    ["niches", "Niches", "hub"],
    ["cats", "Categories", "category"],
    ["conts", "Overlays", "linear_scale"],
    ["image", "Images", "image"],
    ["boundaries", "Cell Boundaries", "hexagon"],
    ["transcripts", "Transcripts", "grain"],
  ];
  const RANK = new Map(DEST.map((d, i) => [d[0], i]));
  const DEST_INFO = new Map(DEST.map((d) => [d[0], { name: d[1], icon: d[2] }]));
  const kindOfKey = (key) => String(key).split(":")[0];     // "matrix:IFQUANT" is a matrix
  const rankOf = (d) => (d.group ? -1 : RANK.get(kindOfKey(d.key)));

  const MAX_FAN = 12;   // rows per destination; the rest share one "+N" row

  // ---- Sources: one entry of the user's file, drawn as its own small picture ----
  const obsOf = (intro, name) => list(intro && intro.obs).find((o) => o.name === name) || null;
  const obsmOf = (intro, name) => list(intro && intro.obsm).find((o) => o.name === name) || null;

  function srcObs(intro, name) {
    const o = obsOf(intro, name) || {};
    const p = o.preview || null;
    const cat = !!(p && p.kind === "categories");
    // One distinct value per cell says nothing as a strip: an identifier.
    const ident = cat && intro && o.cardinality >= intro.n_cells * 0.5;
    return { id: `obs:${name}`, name, glyph: ident ? "tag" : cat ? "category" : "linear_scale", kind: !p || ident ? "none" : cat ? "strip" : "hist", data: p };
  }
  function srcObsm(intro, name, glyph) {
    const p = (obsmOf(intro, name) || {}).preview || null;
    const kind = p && p.kind === "points" ? "points" : p && p.kind === "matrix" ? "matrix" : "none";
    return { id: `obsm:${name}`, name, glyph: glyph || "science", kind, data: p };
  }
  // A genes or modality source: "X", "raw", "layers/counts" or "obsm/<key>".
  function srcMatrix(intro, source) {
    const s = String(source || "X");
    if (s.startsWith("obsm/")) return srcObsm(intro, s.slice(5));
    if (s.startsWith("layers/")) {
      const l = list(intro && intro.layers).find((x) => x.name === s.slice(7));
      return { id: `m:${s}`, name: s, glyph: "grid_on", kind: l && l.preview ? "hist" : "none", data: l && l.preview };
    }
    const p = s === "X" ? intro && intro.X && intro.X.preview : null;
    return { id: `m:${s}`, name: s, glyph: "grid_on", kind: p ? "hist" : "none", data: p };
  }
  const srcNamed = (id, name, glyph) => ({ id, name, glyph, kind: "none", data: null });

  // The transcripts table's introspection (/api/introspect_table): the run's own, else
  // the wizard's.
  const wizardTx = () => (typeof WIZARD !== "undefined" && WIZARD.transcripts && WIZARD.transcripts.info) || null;

  // ---- The plan: what this conversion is asked to build, from the schema --------
  // The schema is what is really sent, so it alone decides what is on the board. A row's
  // tag says what was set on it that changes the values: a pixel size, a gene transform.
  function planFromSchema(schema, intro, txInfo) {
    const out = [];
    const add = (key, srcs, value, extra) => {
      if (!srcs.length) return null;
      const info = DEST_INFO.get(kindOfKey(key));
      const d = Object.assign({ key, name: info.name, icon: info.icon, srcs, value: value == null ? "" : String(value), status: "wait" }, extra || {});
      out.push(d);
      return d;
    };
    const uniq = (a) => [...new Set(a.filter(Boolean))];
    const cardinality = (name) => { const o = obsOf(intro, name); return o ? o.cardinality : null; };

    const sp = schema.spatial || {};
    if (sp.obsm_key && sp.mode !== "none") {
      add("coordinates", [srcObsm(intro, sp.obsm_key, "my_location")], short(intro && intro.n_cells),
        { tag: sp.pixel_size_um ? `${sp.pixel_size_um} µm/px` : "" });
    }
    if (schema.section_obs) add("sections", [srcObs(intro, schema.section_obs)], cardinality(schema.section_obs));
    const emb = list(schema.embeddings);
    add("embed", emb.map((e) => Object.assign(srcObsm(intro, e.obsm_key, "scatter_plot"), { up: true })), emb.length > 1 ? emb.length : "");
    if (schema.genes && schema.genes.enabled) {
      const n = schema.genes.source === "raw" && intro && intro.raw && intro.raw.n_vars ? intro.raw.n_vars : intro && intro.n_genes;
      const t = schema.genes.transform || {};
      add("genes", [srcMatrix(intro, schema.genes.source)], short(n), { tag: [t.log1p && "log1p", t.cp10k && "CP10K"].filter(Boolean).join(" ") });
    }
    const mods = list(schema.modalities);
    add("multiomics", mods.map((m) => Object.assign(srcMatrix(intro, m.source), { modality: m.name })), mods.length);
    // One row per matrix, by what the viewer will call it: its label, or its key without one.
    // The converter keeps two that read the same apart with " (key)", and so does this.
    const labels = new Set();
    for (const m of list(schema.obsm_matrices)) {
      let label = String(m.label == null ? "" : m.label).trim() || m.name;
      while (labels.has(label)) label = `${label} (${m.name})`;
      labels.add(label);
      const c = list(intro && intro.dense_matrix_candidates).find((x) => x.obsm_key === m.name);
      const o = obsmOf(intro, m.name);
      add(`matrix:${m.name}`, [srcObsm(intro, m.name)], c ? c.n_channels : o && o.shape ? o.shape[1] : "", { name: label, matrix: m.name });
    }

    if (schema.celltype_obs) {
      const levels = uniq(list(schema.celltype_hierarchy_obs)).filter((l) => l !== schema.celltype_obs);
      add("types", [srcObs(intro, schema.celltype_obs), ...levels.map((l) => Object.assign(srcObs(intro, l), { hierarchy: true }))], cardinality(schema.celltype_obs));
    }
    const niches = list(schema.niche_obs);
    if (niches.length) {
      const levels = uniq(list(schema.niche_hierarchy_obs)).filter((l) => !niches.includes(l));
      add("niches", [...niches.map((n) => srcObs(intro, n)), ...levels.map((l) => Object.assign(srcObs(intro, l), { hierarchy: true }))],
        niches.length === 1 ? cardinality(niches[0]) : niches.length);
    }
    const conts = list(schema.extra_continuous_obs), cats = list(schema.extra_categorical_obs);
    add("conts", conts.map((c) => srcObs(intro, c)), conts.length);
    add("cats", cats.map((c) => srcObs(intro, c)), cats.length);

    const imgs = [
      ...list(schema.images).map((d, i) => srcNamed(`img:${i}`, (d && (d.key || d.source)) || `image ${i + 1}`, "image")),
      ...list(schema.image_files).map((f, i) => Object.assign(srcNamed(`imgf:${i}`, f.label || baseName(f.path), "image"), { label: f.label })),
    ];
    add("image", imgs, imgs.length);
    // Polygons, boundaries and masks are one thing to a person: Cell Boundaries.
    const outlines = [
      ...list(schema.polygons).map((d, i) => Object.assign(srcNamed(`pol:${i}`, (d && (d.kind || d.source)) || `polygons ${i + 1}`, "hexagon"), { kind: d && d.kind })),
      ...list(schema.boundaries).map((b, i) => Object.assign(srcNamed(`bnd:${i}`, (b && b.source) || `boundaries ${i + 1}`, "hexagon"), { uns: true })),
      ...list(schema.polygon_files).map((f, i) => Object.assign(srcNamed(`polf:${i}`, f.kind || baseName(f.path), "hexagon"), { kind: f.kind })),
    ];
    add("boundaries", outlines, outlines.length);
    if (schema.transcripts) {
      const info = txInfo === undefined ? wizardTx() : txInfo;
      const name = baseName((info && info.path) || schema.transcripts.path) || "transcripts";
      add("transcripts", [srcNamed("tx", name, "grain")], info && info.n_rows != null ? short(info.n_rows) : "");
    }
    // A colour column feeds the tab of the category it colours: that is a wire too.
    const colours = schema.color_obs || {};
    for (const d of out) {
      for (const s of [...d.srcs]) {
        const col = s.id.startsWith("obs:") && colours[s.name];
        if (col && !d.srcs.some((x) => x.name === col)) d.srcs.push(Object.assign(srcObs(intro, col), { colour: true }));
      }
    }
    return out.sort((a, b) => rankOf(a) - rankOf(b));
  }

  // An atlas whose sections are files, not the values of a column: each file feeds the
  // Section row, drawn by its own points ({ name, preview }).
  function withFileSections(plan, sections) {
    const info = DEST_INFO.get("sections");
    const srcs = sections.map((s, i) => {
      const p = s && s.preview && s.preview.kind === "points" ? s.preview : null;
      return { id: `file:${i}`, name: (s && s.name) || `section ${i + 1}`, glyph: "description", kind: p ? "points" : "none", data: p };
    });
    const d = { key: "sections", name: info.name, icon: info.icon, srcs, value: String(sections.length), status: "wait" };
    return [...plan, d].sort((a, b) => rankOf(a) - rankOf(b));
  }

  // One row per dataset of a multi-file import, its sections as the sources.
  function planFromGroups(groups, tmpl) {
    const sp = tmpl.spatial || {};
    const key = sp.mode !== "none" ? sp.obsm_key : null;
    return groups.map((g) => {
      const srcs = g.sections.map((s) => {
        const intro = s.intro || null;
        const prev = ((key && obsmOf(intro, key)) || list(intro && intro.obsm).find((o) => o.preview && o.preview.kind === "points") || {}).preview;
        return { id: `sec:${s.section_id}:${s.path}`, name: s.section_id || s.filename, glyph: "description", kind: prev && prev.kind === "points" ? "points" : "none", data: prev || null };
      });
      const cells = g.sections.reduce((n, s) => n + ((s.intro && s.intro.n_cells) || 0), 0);
      const first = g.sections[0] && g.sections[0].intro;
      const prev = first && ((key && obsmOf(first, key)) || list(first.obsm).find((o) => o.preview && o.preview.kind === "points"));
      return { key: `g:${g.name}`, group: g.name, name: g.name, icon: "", srcs, value: cells ? short(cells) : "", status: "wait", preview: prev && prev.preview, up: sp.mode === "none" };
    });
  }

  // ---- Pictures ----------------------------------------------------------------
  // The head of a dense matrix, as tiles: the first real rows and columns of the file.
  function heat(head, w, h) {
    const rows = (head && head.rows) || [];
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "pb-mini pb3-mini-heat");
    svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
    svg.setAttribute("preserveAspectRatio", "none");
    svg.setAttribute("aria-hidden", "true");
    if (!rows.length) return svg;
    const nc = rows[0].length, nr = rows.length;
    const flat = rows.flat().map((v) => Math.log1p(Math.max(0, +v || 0)));
    const top = Math.max(...flat, 1e-9);
    const cw = w / nc, ch = h / nr;
    rows.forEach((row, r) => row.forEach((v, c) => {
      const a = Math.log1p(Math.max(0, +v || 0)) / top;
      const t = document.createElementNS("http://www.w3.org/2000/svg", "rect");
      t.setAttribute("x", (c * cw + 0.5).toFixed(2));
      t.setAttribute("y", (r * ch + 0.5).toFixed(2));
      t.setAttribute("width", Math.max(0.5, cw - 1).toFixed(2));
      t.setAttribute("height", Math.max(0.5, ch - 1).toFixed(2));
      t.setAttribute("fill", "currentColor");
      t.setAttribute("opacity", (0.08 + 0.92 * a).toFixed(3));
      svg.append(t);
    }));
    return svg;
  }

  function pictureOf(src, intro) {
    switch (src.kind) {
      case "points":   // an embedding's y grows upward, as in the viewer
        return PB.dots(src.up ? list(src.data.sample).map((p) => [p[0], -p[1]]) : src.data, { w: 96, h: 56, size: 1.1, pad: 2 });
      case "matrix": return heat(src.data.head, 96, 30);
      case "hist": {
        const svg = PB.hist(src.data, { w: 96, h: 22, gap: 1 });
        svg.setAttribute("preserveAspectRatio", "none");
        return svg;
      }
      case "strip": {
        // A colour column's categories are the colours themselves.
        const top = list(src.data && src.data.top);
        const own = src.colour && top.length && window.CSS && CSS.supports && top.every((t) => CSS.supports("color", t[0]))
          ? Object.fromEntries(top.map((t) => [t[0], t[0]])) : null;
        const strip = src.strip ? src.strip.cloneNode(true) : PB.swatches(src.data, { w: 96, h: 8, total: intro && intro.n_cells, colors: own });
        strip.style.width = "100%";
        strip.style.height = "";
        return strip;
      }
      default: return PB.icon(src.glyph || "data_object", "pb3-src-icon");
    }
  }

  // ---- Draw ---------------------------------------------------------------------
  const S = {
    token: 0,          // the run on screen
    mode: null,        // null | "single" | "groups"
    phase: "idle",     // idle | run | reveal | done | failed
    board: null,
    dests: [],
    links: [],         // { src, dest, wire }
    timers: new Set(),
    clockT0: 0,
    clockTimer: 0,
    skips: {},         // the two notes runConvert writes before anything is sent
    tabsPlan: null,    // multi-file: what each dataset holds, for its row of icons
    savedTitle: null,  // the tab's title, while it carries the clock
    activeGroup: null,
    firstOk: null,     // multi-file: the first dataset built; the disc rests on its tissue
    outcomeTime: null, // what the caption says once the action is up
    discDots: null,    // the disc's picture (BENCH.dots)
    builtAny: false,   // something now exists that Home's list should show
    trace: "",         // the server's trace of a failure, when it sent one
    back: null,        // { label, onClick }: the run's own way back from a failure, else the Map step
  };

  const later = (fn, ms) => {
    const t = setTimeout(() => { S.timers.delete(t); fn(); }, ms);
    S.timers.add(t);
    return t;
  };
  const clearTimers = () => { for (const t of S.timers) clearTimeout(t); S.timers.clear(); };

  function board() {
    if (!S.board) S.board = PB.board($id("pb3-stage"), { hover: true });
    return S.board;
  }

  function buildSourceRow(src, size, intro) {
    const row = document.createElement("div");
    row.className = `pb-src is-used pb3-src pb3-src--${size}`;
    row.title = src.names ? src.names.join("\n") : src.name;
    const pic = document.createElement("span");
    pic.className = "pb-src-pic";
    if (src.more) {
      pic.innerHTML = `<span class="pb3-more">+${src.more}</span>`;
    } else {
      pic.append(pictureOf(src, intro));
    }
    const port = document.createElement("span");
    port.className = "pb-port";
    const chip = document.createElement("span");
    chip.className = "pb3-src-name";
    chip.textContent = src.names ? src.names.join(", ") : src.name;
    row.append(pic, port, chip);
    src.el = row;
    src.port = port;
    return row;
  }

  function buildDestRow(d) {
    const row = document.createElement("div");
    row.className = `pb-dst pb3-dst${d.group ? " pb3-dst--group" : ""}`;
    row.dataset.key = d.key;
    row.tabIndex = 0;
    row.setAttribute("role", "group");
    const inPort = document.createElement("span");
    inPort.className = "pb-port pb3-in";
    const main = document.createElement("span");
    main.className = "pb-dst-main";
    if (d.icon) main.append(PB.icon(d.icon, "pb-dst-icon"));
    const name = document.createElement("span");
    name.className = "pb-dst-name";
    name.textContent = d.name;
    if (d.group) name.title = d.name;
    const value = document.createElement("span");
    value.className = "pb-dst-value";
    value.textContent = d.value;
    const note = document.createElement("span");
    note.className = "pb3-note";
    if (d.tag) {
      const tag = document.createElement("span");
      tag.className = "pb3-tag";
      tag.textContent = d.tag;
      note.append(tag);
    }
    const flag = document.createElement("span");
    flag.className = "pb3-flag";
    note.append(flag);
    main.append(name, note);
    if (d.group) main.append(buildIconStrip(d));
    main.append(value);
    const end = document.createElement("span");
    end.className = "pb-dst-end";
    const slot = document.createElement("span");
    slot.className = "pb3-glyph";
    slot.append(PB.glyph("off", "Waiting"));
    end.append(slot);
    const outPort = document.createElement("span");
    outPort.className = "pb-port pb3-out";
    row.append(inPort, main, end, outPort);
    d.els = { row, inPort, outPort, value, flag, slot, end, name };
    labelRow(d);
    return row;
  }

  // What a group's dataset will hold: the tabs, as their own icons. Not words.
  function buildIconStrip(d) {
    const strip = document.createElement("span");
    strip.className = "pb3-strip";
    for (const t of S.tabsPlan || []) {
      const i = PB.icon(t.icon, "pb3-strip-icon");
      i.dataset.tab = t.key;
      i.title = t.name;
      strip.append(i);
    }
    d.els_strip = strip;
    return strip;
  }

  function labelRow(d) {
    const said = { wait: "waiting", run: "converting", ok: "built", warn: "built, worth a look", cut: "not built", hot: "failed", stopped: "not converted" }[d.status] || "";
    d.els.row.setAttribute("aria-label", [d.name, d.tag, d.status === "cut" ? "" : d.value, said].filter(Boolean).join(", "));
  }

  function fanSources(srcs) {
    if (srcs.length <= MAX_FAN) return srcs;
    const keep = srcs.slice(0, MAX_FAN - 1);
    const rest = srcs.slice(MAX_FAN - 1);
    keep.push({ id: `${rest[0].id}:more`, name: "", more: rest.length, names: rest.map((s) => s.name), rest, kind: "none" });
    return keep;
  }

  function draw(dests, intro) {
    const file = $id("pb3-file"), tabs = $id("pb3-tabs");
    const b = board();
    b.clear();
    file.replaceChildren();
    tabs.replaceChildren();
    S.links = [];
    const seen = new Map();
    dests.forEach((d) => {
      const bundle = document.createElement("div");
      bundle.className = "pb3-bundle";
      const shown = fanSources(d.srcs);
      d.shown = shown;
      const size = shown.length > 2 ? "fan" : null;
      shown.forEach((src) => {
        const old = seen.get(src.id);
        if (old) { src.el = old.el; src.port = old.port; return; }
        const s = src.kind === "points" && shown.length <= 3 ? "tall" : (size || "mid");
        bundle.append(buildSourceRow(src, s, intro));
        seen.set(src.id, src);
      });
      if (bundle.childElementCount) file.append(bundle);
      tabs.append(buildDestRow(d));
    });
    let i = 0;
    const anim = !reducedMotion();
    dests.forEach((d) => {
      d.wires = [];
      d.shown.forEach((src) => {
        const wire = b.connect(src.port, d.els.inPort, { id: `a:${src.id}>${d.key}`, state: "dim", animate: anim, delay: Math.min(i * 22, 260), side: { from: "right", to: "left" } });
        S.links.push({ src, dest: d, wire });
        d.wires.push(wire);
        i++;
      });
    });
    fit();
  }

  // Rows take the room they want, and share it when there is not enough.
  function fit() {
    const stage = $id("pb3-stage");
    if (!stage || !stage.getClientRects().length) return;
    const cs = getComputedStyle(stage);
    const room = stage.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
    for (const col of [$id("pb3-file"), $id("pb3-tabs")]) {
      col.style.setProperty("--pb3-k", "1");
      col.classList.remove("is-scroll");
      const need = col.scrollHeight;
      const k = need > room && need > 0 ? Math.max(0.55, room / need) : 1;
      col.style.setProperty("--pb3-k", k.toFixed(3));
      if (col.scrollHeight > room + 1) col.classList.add("is-scroll");
    }
    if (S.board) S.board.redraw();
  }

  // ---- The end of the path -------------------------------------------------------
  function setDisc(preview, up) {
    const host = $id("pb3-disc-dots");
    const sample = preview && preview.kind === "points" && preview.sample && preview.sample.length ? preview.sample : null;
    if (S.discDots) { S.discDots.destroy(); S.discDots = null; }
    if (sample) S.discDots = BENCH.dots(host, sample, { y: up ? "up" : undefined, pad: 2 });
    $id("pb3-disc").classList.toggle("is-empty", !sample);
  }

  // The chosen coordinates, or the first embedding of a non-spatial import.
  function discOf(schema, intro) {
    const sp = (schema && schema.spatial) || {};
    const pts = (k) => { const o = k && obsmOf(intro, k); return o && o.preview && o.preview.kind === "points" ? o.preview : null; };
    const space = sp.mode !== "none" ? pts(sp.obsm_key) : null;
    if (space) return { preview: space, up: false };
    const first = list(schema && schema.embeddings)[0];
    return { preview: first ? pts(first.obsm_key) : null, up: true };
  }

  // ---- The clock -------------------------------------------------------------------
  // Read from the wall clock every time, never counted up: a timer in a background
  // tab is throttled, and this stays right however rarely it fires.
  function clockText(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(s / 60), h = Math.floor(m / 60);
    const ss = String(s % 60).padStart(2, "0");
    return h ? `${h}:${String(m % 60).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
  }
  function tick() {
    if (!S.clockT0) return;
    const now = Date.now();
    const text = clockText(now - S.clockT0);
    const el = $id("pb3-clock");
    if (el.textContent !== text) el.textContent = text;
    if (S.mode === "groups" && S.activeGroup && S.activeGroup.t0 && S.activeGroup.els.timeEl) {
      const t = clockText(now - S.activeGroup.t0);
      if (S.activeGroup.els.timeEl.textContent !== t) S.activeGroup.els.timeEl.textContent = t;
    }
    if (S.phase === "run") document.title = `${text} · Converting · PointillViz`;
  }
  // `since`: when the conversion began, if before now (a job that was already running).
  function clockStart(since) {
    clearInterval(S.clockTimer);
    S.clockT0 = Number.isFinite(since) && since <= Date.now() ? since : Date.now();
    $id("pb3-clock").textContent = "0:00";
    if (S.savedTitle == null) S.savedTitle = document.title;
    S.clockTimer = setInterval(tick, 250);
    tick();
  }
  function clockStop() {
    tick();
    clearInterval(S.clockTimer);
    S.clockTimer = 0;
    S.clockT0 = 0;
  }
  // The tab's title carried the clock. A person in another tab sees "Converted" first.
  function titleDone(text) {
    if (S.savedTitle == null) return;
    if (document.hidden) { document.title = `${text} · PointillViz`; return; }
    document.title = S.savedTitle;
    S.savedTitle = null;
  }
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) return;
    tick();
    if (S.savedTitle != null && S.phase !== "run") { document.title = S.savedTitle; S.savedTitle = null; }
  });

  // How long it took, the way a person says it: 0.9s, 42s, 3:07.
  function timeTaken(seconds) {
    const s = Number(seconds);
    if (!isFinite(s)) return "";
    return s < 60 ? (s < 10 ? `${s.toFixed(1)}s` : `${Math.round(s)}s`) : clockText(s * 1000);
  }

  // ---- Reading a reply --------------------------------------------------------------
  // convertReport is read-only and stays the one judge of what was not built: its
  // flagged lines are read back here, by the words it uses, so the page and the log
  // can never disagree. A WARN line goes to the destination it names.
  const WARN_KEYS = [
    [/cell[- ]?type hierarchy/i, "types"],
    [/niche hierarchy/i, "niches"],
    [/transcript|molecule/i, "transcripts"],
    [/modalit/i, "multiomics"],
    [/polygon|outline|label mask|\bmask\b|boundar/i, "boundaries"],
    [/\bimage/i, "image"],
    [/non-finite|has \d+ columns/i, "coordinates"],
  ];

  function nameInText(name, text) {
    if (!name || name.length < 3) return false;
    const safe = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`(^|[^A-Za-z0-9_.-])${safe}($|[^A-Za-z0-9_.-])`).test(text);
  }
  // The destination a line of text is about, or null. A column being skipped first (its
  // name may hold any word), then what the line says it is about, then a column it names.
  function destOfText(dests, text) {
    const skip = text.match(/skipping '([^']+)'/);
    if (skip) {
      const d = dests.find((x) => x.srcs.some((s) => s.name === skip[1]));
      if (d) return d.key;
    }
    // "obsm 'key' skipped", "section 's' names obsm['key']'s channels": that matrix's row.
    const ob = text.match(/\bobsm\b[^']*'([^']+)'/i);
    if (ob) {
      const d = dests.find((x) => x.matrix === ob[1]);
      if (d) return d.key;
    }
    for (const [re, key] of WARN_KEYS) if (re.test(text)) return key;
    for (const d of dests) if (d.srcs.some((s) => nameInText(s.name, text))) return d.key;
    return null;
  }

  function judge(dests, schema, reply, dt) {
    const res = (reply && reply.result) || {};
    const warns = list(reply && reply.warnings);
    const j = { byKey: new Map(), general: [], extra: [] };
    const note = (key) => {
      if (!j.byKey.has(key)) j.byKey.set(key, { cutAll: false, cut: new Set(), hierarchy: false, warn: false, label: "", texts: [] });
      return j.byKey.get(key);
    };
    const dest = (key) => dests.find((d) => d.key === key);

    let lines = [];
    try { lines = convertReport(schema, reply, dt).slice(1); } catch (e) { console.error(e); }
    for (const l of lines) {
      let m;
      if (/^▸ Transcripts were not built/.test(l)) {
        const n = note("transcripts"); n.cutAll = true; n.texts.push(l.slice(2));
      } else if ((m = l.match(/^▸ Only \d+ of \d+ modalities were written; missing: (.*)\.$/))) {
        const n = note("multiomics"); n.texts.push(l.slice(2));
        const lost = m[1].split(", ");
        const d = dest("multiomics");
        if (d) for (const s of d.srcs) if (lost.includes(s.modality)) n.cut.add(s.id);
      } else if (/^▸ The cell-type hierarchy was not kept/.test(l)) {
        const n = note("types"); n.hierarchy = true; n.texts.push(l.slice(2));
      } else if (/^▸ The niche hierarchy was not kept/.test(l)) {
        const n = note("niches"); n.hierarchy = true; n.texts.push(l.slice(2));
      } else if ((m = l.match(/^▸ Image (.*) was not built/))) {
        const n = note("image"); n.texts.push(l.slice(2));
        const d = dest("image");
        if (d) for (const s of d.srcs) if (s.label === m[1]) n.cut.add(s.id);
      } else if ((m = l.match(/^▸ The (.*) polygons were not built/))) {
        const n = note("boundaries"); n.texts.push(l.slice(2));
        const d = dest("boundaries");
        const kind = (k) => String(k || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
        if (d) for (const s of d.srcs) if (kind(s.kind) === m[1]) n.cut.add(s.id);
      }
    }
    // Asked for through the file's own .uns, which the report does not cover.
    if (list(schema.images).length && !res.images) { const n = note("image"); n.cutAll = true; }
    const outlines = dest("boundaries");
    if (outlines) {
      const gone = outlines.srcs.filter((s) => (s.id.startsWith("pol:") && !res.polygons) || (s.uns && !res.boundaries));
      if (gone.length) { const n = note("boundaries"); for (const s of gone) n.cut.add(s.id); }
    }

    for (const w of warns) {
      const text = String(w).trim();
      const key = destOfText(dests, text);
      if (!key) { j.general.push(text); continue; }
      const n = note(key);
      n.warn = true;
      n.texts.push(text);
      const d = dest(key);
      if (d && d.matrix && new RegExp(`obsm '${d.matrix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}' skipped`).test(text)) n.cutAll = true;
      if (/hierarchy/i.test(text)) n.hierarchy = true;
      if (/only .* of .*|have no|no outline|non-numeric|left out/i.test(text) && !n.label) n.label = "partial";
    }
    // A warning about something this board has no row for: it still gets a row, and
    // the reply says whether that thing exists.
    const inReply = { transcripts: res.transcripts, image: res.images, boundaries: res.polygons || res.boundaries, multiomics: res.modalities };
    for (const [key, n] of j.byKey) {
      if (dest(key) || !DEST_INFO.has(key)) continue;
      j.extra.push(key);
      n.bare = true;
      if (key in inReply && !inReply[key]) n.cutAll = true;
    }
    return j;
  }

  // Replies carry the real number where they have one.
  function realValue(d, res) {
    switch (kindOfKey(d.key)) {
      case "coordinates": return res.n_cells != null ? short(res.n_cells) : d.value;
      case "genes": return res.gene_summary && res.gene_summary.n_genes != null ? short(res.gene_summary.n_genes) : d.value;
      case "matrix": {
        const m = list(res.obsm).find((x) => x && x.name === d.matrix);
        return m && m.n_channels != null ? String(m.n_channels) : d.value;
      }
      case "embed": { const n = list(res.embeddings).length; return n > 1 ? String(n) : d.value; }
      case "multiomics": { const n = list(res.modalities).length; return n ? String(n) : d.value; }
      case "image": { const n = list(res.images && res.images.groups).length; return n ? String(n) : d.value; }
      case "boundaries": {
        const n = list(res.polygons && res.polygons.kinds).length;
        return n ? String(n) : res.boundaries && res.boundaries.n_polys != null ? short(res.boundaries.n_polys) : d.value;
      }
      case "transcripts": return res.transcripts && res.transcripts.n_total != null ? short(res.transcripts.n_total) : d.value;
      default: return d.value;
    }
  }

  // ---- Marking a destination ----------------------------------------------------------
  function setGlyph(d, kind, label, pop) {
    const slot = d.els.slot;
    let g;
    if (kind === "cut") {
      g = PB.icon("cancel", "pb-glyph pb-glyph--look pb3-glyph-cut");
      g.removeAttribute("aria-hidden");
      g.setAttribute("role", "img");
      g.setAttribute("aria-label", label || "Not built");
    } else if (kind === "failed") {
      g = PB.glyph("req", label || "Failed");
    } else {
      g = PB.glyph(kind, label);
    }
    if (pop && !reducedMotion()) g.classList.add("pb3-pop");
    slot.replaceChildren(g);
  }

  function setNote(d, opts) {
    const host = d.els.flag;
    host.replaceChildren();
    if (!opts) return;
    if (opts.icon) {
      host.append(PB.glyph("look", "Worth a look"));
    }
    if (opts.text) {
      const t = document.createElement("span");
      t.className = "pb3-note-text";
      t.textContent = opts.text;
      host.append(t);
    }
    if (opts.help) {
      const b = PARAM_HELP.button(d.name, opts.help);
      if (b) host.append(b);
    }
  }

  function cutWires(d, ids) {
    for (const l of S.links) {
      if (l.dest !== d) continue;
      const hit = !ids || ids.has(l.src.id) || (l.src.rest && l.src.rest.some((x) => ids.has(x.id)));
      if (!hit) continue;
      l.wire.set({ state: "amber", pulse: false });
      l.wire.g.classList.add("pb3-cut");
    }
  }

  // The tab's result, all at once. The stagger is only when this runs.
  function settle(d, outcome, res, pop) {
    const n = outcome.byKey.get(d.key);
    d.value = realValue(d, res);
    d.els.value.textContent = d.value;
    // What the converter really called a matrix (it keeps labels apart).
    const made = d.matrix && list(res.obsm).find((x) => x && x.name === d.matrix);
    if (made && made.label) { d.name = made.label; d.els.name.textContent = made.label; }
    const cutIds = new Set(n ? n.cut : []);
    if (n && n.hierarchy) for (const s of d.srcs) if (s.hierarchy) cutIds.add(s.id);
    const allGone = n && (n.cutAll || (d.srcs.length && d.srcs.every((s) => cutIds.has(s.id))));
    const help = n ? n.texts.join("\n") : "";

    if (allGone) {
      d.status = "cut";
      d.els.row.classList.add("is-cut");
      d.els.value.textContent = "";
      setGlyph(d, "cut", "Not built", pop);
      setNote(d, { text: n.bare ? "" : "not built", help: help || "Not built." });
      cutWires(d, null);
    } else if (n) {
      d.status = "warn";
      d.els.row.classList.add("is-warn");
      setGlyph(d, "ok", "Built", pop);
      if (cutIds.size) cutWires(d, cutIds);
      else for (const w of d.wires) w.set({ state: "amber", pulse: false });
      let label = n.hierarchy ? (d.key === "niches" ? "Niche levels" : "Cell Type Hierarchy") : n.label;
      if (n.bare) label = "";
      else if (!label && n.warn) label = "warning";
      if (cutIds.size && !n.hierarchy) label = `${cutIds.size} not built`;
      setNote(d, { icon: true, text: label, help: help || "Worth a look." });
    } else {
      d.status = "ok";
      d.els.row.classList.add("is-built");
      setGlyph(d, "ok", "Built", pop);
    }
    labelRow(d);
  }

  // Past the tab, on to the viewer: only what was really built gets this wire.
  function wireOn(d, animate) {
    if (d.status !== "ok" && d.status !== "warn") return;
    const state = d.status === "warn" ? "amber" : "dim";
    const w = board().connect(d.els.outPort, "#pb3-disc-port", { id: `b:${d.key}`, state, animate: animate && !reducedMotion(), side: { from: "right", to: "left" } });
    w.g.classList.add("pb3-seg-b");
  }

  function stopPulses() { for (const l of S.links) l.wire.set({ pulse: false }); }

  function dressOpen() {
    const btn = $id("convert-open");
    if (btn.style.display === "none") return;
    const raw = btn.textContent.replace(/\s*→\s*$/, "").trim();
    const m = raw.match(/^(Choose view) · (.*)$/);
    btn.replaceChildren();
    const label = document.createElement("span");
    label.className = "pb3-open-label";
    const a = document.createElement("span");
    a.textContent = m ? m[1] : raw;
    label.append(a);
    btn.append(label);
    if (m) {
      // Several datasets: the action says which one it opens.
      const c = document.createElement("span");
      c.className = "pb3-open-name";
      c.textContent = m[2];
      label.append(c);
      btn.setAttribute("aria-label", raw);
      btn.title = m[2];
    } else {
      btn.removeAttribute("aria-label");
      btn.removeAttribute("title");
    }
    btn.append(PB.icon("arrow_forward"));
  }

  function setGeneral(lines) {
    const host = $id("pb3-general");
    host.replaceChildren();
    host.hidden = !lines.length;
    if (!lines.length) return;
    const g = PB.glyph("look", "Worth a look");
    const t = document.createElement("span");
    t.textContent = lines.length === 1 ? "1 warning" : `${lines.length} warnings`;
    host.append(g, t);
    const b = PARAM_HELP.button("Warnings", lines.join("\n"));
    if (b) host.append(b);
  }

  function announce(text) { $id("pb3-live").textContent = text; }

  // ---- A job's own progress ------------------------------------------------------------
  // A conversion the server reports on (an example dataset's job) shows its fraction and
  // its last message under the clock; nothing hides it. A fraction it does not know
  // leaves the bar busy.
  function showProgress(fraction, message) {
    const host = $id("pb3-progress");
    if (!host) return;
    const f = fraction == null || fraction === "" ? NaN : Number(fraction);
    if (!Number.isFinite(f) && !message) { host.hidden = true; return; }
    const known = Number.isFinite(f);
    const p = known ? Math.max(0, Math.min(1, f)) : 0;
    host.hidden = false;
    host.classList.toggle("is-unknown", !known);
    $id("pb3-progress-fill").style.width = known ? `${(p * 100).toFixed(1)}%` : "";
    const text = [known ? `${Math.floor(p * 100 + 1e-6)}%` : "", message ? String(message).trim() : ""].filter(Boolean).join(" · ");
    const el = $id("pb3-progress-text");
    if (el.textContent !== text) { el.textContent = text; el.title = text; }
  }

  // ---- The way back from a failure -------------------------------------------------------
  // The Map step, or the run's own (run({ back })): its label on both buttons.
  const BACK_LABEL = "Back to mapping";
  function applyBack() {
    const label = (S.back && S.back.label) || BACK_LABEL;
    const btn = $id("pb3-back");
    const text = [...btn.childNodes].reverse().find((n) => n.nodeType === 3);
    if (text && text.textContent !== label) text.textContent = label;
    const mini = $id("pb3-back-mini");
    mini.setAttribute("aria-label", label);
    mini.title = label;
  }
  function goBack() {
    if (S.back && typeof S.back.onClick === "function") S.back.onClick();
    else setWizardStep("map");
  }

  // Focus moves on only if the person has not gone somewhere themselves.
  function focusIfIdle(el) {
    const at = document.activeElement;
    if (at && at !== document.body && at !== $id("pb3-title")) return;
    BENCH.quietFocus(el);
  }

  function arrive(token, summary) {
    if (token !== S.token) return;
    const end = $id("pb3-end");
    end.classList.remove("is-run");
    end.classList.add("is-on");
    const time = $id("pb3-time");
    time.textContent = S.outcomeTime || "";
    time.hidden = !S.outcomeTime;
    PB.markStation("convert", "done");
    S.phase = "done";
    announce(summary);
    titleDone("Converted");
    // The tissue turns mint and lifts for a moment: the signal has landed.
    if (S.discDots) {
      S.discDots.redraw().to({ bright: 0.9 }, 260);
      later(() => { if (S.discDots) S.discDots.to({ bright: 0.2 }, 900); }, 280);
    }
    // Something is left to fix: the way back stays within reach.
    $id("pb3-back-mini").hidden = !(S.dests.some((d) => ["warn", "cut", "hot"].includes(d.status)) || !$id("pb3-general").hidden);
    // Someone who left for Home while it ran should find the new dataset there.
    if (!$id("view-wizard").classList.contains("active")) refreshHome();
    const btn = $id("convert-open");
    if (btn.style.display !== "none") focusIfIdle(btn);
  }

  function refreshHome() {
    if (typeof refreshDatasetList === "function") refreshDatasetList({ skeleton: false });
  }

  // ---- Single conversion ----------------------------------------------------------------
  function reveal(token, schema, reply, dt) {
    // First, before anything measures the page: the action stays out of view until the
    // last tick (it works from now on), and hiding it must not be seen.
    $id("pb3-end").classList.add("is-reply");
    showProgress(null);
    S.builtAny = true;
    const res = reply.result || {};
    const dests = S.dests;
    const outcome = judge(dests, schema, reply, dt);
    for (const key of outcome.extra) {
      const info = DEST_INFO.get(key);
      const d = { key, name: info.name, icon: info.icon, srcs: [], shown: [], wires: [], value: "", status: "wait" };
      const at = dests.findIndex((x) => rankOf(x) > rankOf(d));
      const row = buildDestRow(d);
      const tabs = $id("pb3-tabs");
      if (at < 0) { tabs.append(row); dests.push(d); } else { tabs.insertBefore(row, dests[at].els.row); dests.splice(at, 0, d); }
    }
    fit();
    setGeneral(outcome.general);
    stopPulses();
    S.phase = "reveal";
    $id("pb3-title").textContent = "Converted";
    dressOpen();
    S.outcomeTime = timeTaken(dt);

    const instant = reducedMotion() || document.hidden || !$id("pb3-stage").getClientRects().length;
    const skipped = (d) => d.status === "cut" && d.skipped;
    const nBuilt = () => dests.filter((d) => d.status === "ok" || d.status === "warn").length;
    const summary = () => {
      const notBuilt = dests.filter((d) => d.status === "cut").map((d) => d.name);
      return `Converted in ${dt} seconds. ${nBuilt()} built.` + (notBuilt.length ? ` Not built: ${notBuilt.join(", ")}.` : "");
    };
    if (instant) {
      for (const d of dests) { if (!skipped(d)) settle(d, outcome, res, false); wireOn(d, false); }
      arrive(token, summary());
      return;
    }
    // About a second in all, however many rows: a spark along each wire, then its tick,
    // then the wire on to the tissue. Purely a reveal; the action already works.
    const n = dests.length;
    const SPARK = 220, DRAW = 280, TOTAL = 900;
    const step = n > 1 ? Math.min(110, (TOTAL - SPARK - DRAW) / (n - 1)) : 0;
    dests.forEach((d, i) => {
      later(() => {
        if (token !== S.token) return;
        if (!skipped(d)) {
          for (const w of d.wires) w.fire({ duration: SPARK, easing: "ease-in" });
        }
        later(() => {
          if (token !== S.token) return;
          if (!skipped(d)) settle(d, outcome, res, true);
          wireOn(d, true);
        }, SPARK);
      }, i * step);
    });
    later(() => arrive(token, summary()), (n - 1) * step + SPARK + DRAW);
  }

  // ---- A failure, and where it is known -----------------------------------------------------
  // A column the message names, or the server's own "transcripts:" kind of prefix.
  // Nothing else counts as knowing: an unknown failure paints no wire.
  function pointOfFailure(dests, message) {
    const m = String(message).match(/^(transcripts|image file|polygon mask):/i);
    if (m) {
      const key = { transcripts: "transcripts", "image file": "image", "polygon mask": "boundaries" }[m[1].toLowerCase()];
      const d = dests.find((x) => x.key === key);
      if (d) return { dest: d, src: null };
    }
    for (const d of dests) {
      const s = d.srcs.find((x) => nameInText(x.name, message));
      if (s) return { dest: d, src: s };
    }
    return null;
  }

  // Plain words for a failed call: the server's own sentence, without the route and status
  // apiJSON puts in front of it. The whole message stays in the log.
  function plainMessage(e) {
    if (e && e.status === undefined && /fetch|network/i.test(String(e.message))) return "The server did not answer.";
    const payload = e && e.payload;
    const raw = String((payload && (payload.error || payload.message)) || (e && e.message) || e || "Unknown error").trim();
    return raw.replace(/^.*?HTTP \d+:\s*/, "").replace(/^convert(?:sion)?(?: failed)?:\s*/i, "") || raw;
  }
  const traceOf = (e) => (e && e.payload && e.payload.trace ? String(e.payload.trace) : "");

  function showFailure(dests, message) {
    stopPulses();
    clockStop();
    showProgress(null);
    S.phase = "failed";
    $id("pb3-stage").classList.add("is-failed");
    $id("pb3-end").classList.remove("is-run", "is-on", "is-reply");
    $id("pb3-slot").hidden = true;
    $id("pb3-title").textContent = "Not converted";
    $id("pb3-fail").hidden = false;
    $id("pb3-fail-msg").textContent = message;
    $id("pb3-fail-actions").append($id("pb3-log-toggle"));
    $id("pb3-trace").hidden = !S.trace;
    const point = pointOfFailure(dests, message);
    for (const d of dests) {
      if (d.status === "cut") continue;
      d.status = "stopped";
      d.els.slot.replaceChildren();
      labelRow(d);
    }
    if (point) {
      const d = point.dest;
      d.status = "hot";
      d.els.row.classList.add("is-hot");
      setGlyph(d, "failed", "Failed", false);
      labelRow(d);
      for (const l of S.links) if (l.dest === d && (!point.src || l.src === point.src)) l.wire.set({ state: "hot" });
    }
    PB.markStation("convert", "failed");
    announce(`Not converted. ${message}`);
    titleDone("Not converted");
    if (S.board) S.board.follow(700);
    fit();
    focusIfIdle($id("pb3-back"));
  }

  // ---- Multi-file: one row per dataset, and the signal runs through one at a time ----------
  function groupRowExtras(d) {
    const time = document.createElement("span");
    time.className = "pb3-rowtime";
    d.els.value.after(time);
    d.els.timeEl = time;
    const open = document.createElement("span");
    open.className = "pb3-openslot";
    d.els.end.insertBefore(open, d.els.slot);
    d.els.openSlot = open;
  }

  function setActive(d) {
    S.activeGroup = d;
    for (const x of S.dests) {
      if (!x.group) continue;
      x.els.row.classList.toggle("is-active", x === d);
      for (const src of x.shown) {
        if (!src.el) continue;
        src.el.classList.toggle("is-active", x === d);
        src.el.classList.toggle("is-queued", !!d && x !== d && x.status === "wait");
      }
    }
    for (const l of S.links) l.wire.set({ pulse: !!d && l.dest === d });
    if (d) {
      d.status = "run";
      d.t0 = Date.now();
      d.els.timeEl.textContent = "0:00";
      d.els.timeEl.classList.add("is-running");
      setGlyph(d, "off", "Converting", false);
      d.els.slot.firstChild.classList.add("pb3-busy");
      labelRow(d);
      if (d.preview) setDisc(d.preview, d.up);
      const n = S.dests.filter((x) => x.group);
      $id("pb3-count").textContent = `${n.indexOf(d) + 1}/${n.length}`;
      $id("pb3-count").hidden = false;
      syncSegments();
      announce(`Converting ${d.name}, ${n.indexOf(d) + 1} of ${n.length}.`);
    }
  }

  // The honest bar: one segment per call, and only a reply fills one.
  function syncSegments() {
    const host = $id("pb3-segs");
    const groups = S.dests.filter((x) => x.group);
    if (host.childElementCount !== groups.length) {
      host.replaceChildren(...groups.map(() => document.createElement("i")));
    }
    groups.forEach((d, i) => { host.children[i].className = `is-${d.status}`; });
    host.hidden = false;
  }

  function markStrip(d, outcome) {
    const strip = d.els_strip;
    if (!strip) return;
    [...strip.children].forEach((i, at) => {
      const n = outcome.byKey.get(i.dataset.tab);
      i.style.transitionDelay = `${at * 40}ms`;
      i.classList.add("is-built");
      i.classList.toggle("is-warn", !!n);
    });
  }

  function groupDone(d, schema, reply, dt, outName) {
    const res = reply.result || {};
    const outcome = judge(S.tabsPlan || [], schema, reply, dt);
    d.els.timeEl.classList.remove("is-running");
    d.els.timeEl.textContent = timeTaken(dt);
    d.t0 = 0;
    if (res.n_cells != null) { d.value = short(res.n_cells); d.els.value.textContent = d.value; }
    markStrip(d, outcome);
    const texts = [...new Set([...outcome.byKey.values()].flatMap((n) => n.texts).concat(outcome.general))];
    const notBuilt = [...outcome.byKey.values()].some((n) => n.cutAll || n.cut.size);
    if (texts.length || notBuilt) {
      d.status = "warn";
      d.els.row.classList.add("is-warn");
      setGlyph(d, "ok", "Built", true);
      setNote(d, { icon: true, help: texts.join("\n") || "Worth a look." });
      for (const w of d.wires) w.set({ state: "amber", pulse: false });
    } else {
      d.status = "ok";
      d.els.row.classList.add("is-built");
      setGlyph(d, "ok", "Built", true);
    }
    d.outName = outName;
    S.builtAny = true;
    // Each dataset opens its own view chooser; the large action opens the first.
    if (outName) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "bn-iconbtn pb3-row-open";
      open.setAttribute("aria-label", `Choose view for ${d.name}`);
      open.title = `Choose view for ${d.name}`;
      open.append(PB.icon("arrow_forward"));
      open.addEventListener("click", () => { closeLog("switch"); if (typeof openViewChooser === "function") openViewChooser(outName); });
      d.els.openSlot.append(open);
    }
    labelRow(d);
    wireOn(d, true);
    syncSegments();
    if (!S.firstOk && d.preview) S.firstOk = d;
    // A finished dataset shows its own tissue at the end of the path while it is pointed at.
    const show = () => { if (d.preview && S.phase === "done") setDisc(d.preview, d.up); };
    const back = () => { if (S.firstOk && S.phase === "done") setDisc(S.firstOk.preview, S.firstOk.up); };
    d.els.row.addEventListener("pointerenter", show);
    d.els.row.addEventListener("focusin", show);
    d.els.row.addEventListener("pointerleave", back);
    d.els.row.addEventListener("focusout", back);
  }

  function groupFailed(d, e) {
    const msg = plainMessage(e);
    d.trace = traceOf(e);
    d.els.timeEl.classList.remove("is-running");
    d.els.timeEl.textContent = "";
    d.t0 = 0;
    d.status = "hot";
    d.els.row.classList.add("is-hot");
    d.message = msg;
    setGlyph(d, "failed", "Failed", true);
    setNote(d, { text: "failed", help: msg });
    for (const w of d.wires) w.set({ state: "hot", pulse: false });
    labelRow(d);
    syncSegments();
  }

  function finishGroups(token) {
    const groups = S.dests.filter((x) => x.group);
    const ok = groups.filter((d) => d.outName);
    const failed = groups.filter((d) => d.status === "hot");
    setActive(null);
    stopPulses();
    const seconds = (Date.now() - S.clockT0) / 1000;
    clockStop();
    $id("pb3-count").hidden = true;
    if (!groups.length) { arrive(token, "Finished."); return; }   // a hook failed earlier: claim nothing
    syncSegments();
    if (!ok.length) {
      const same = new Set(failed.map((d) => d.message)).size === 1;
      const msg = same && failed.length ? failed[0].message : failed.map((d) => `${d.name}: ${d.message}`).join("\n");
      S.trace = failed.length === 1 ? failed[0].trace : "";
      showFailure([], msg);
      return;
    }
    if (S.firstOk) setDisc(S.firstOk.preview, S.firstOk.up);
    $id("pb3-title").textContent = "Converted";
    dressOpen();
    S.outcomeTime = timeTaken(seconds);
    $id("pb3-end").classList.add("is-reply");
    arrive(token, `${ok.length} of ${groups.length} datasets converted.` + (failed.length ? ` Failed: ${failed.map((d) => d.name).join(", ")}.` : ""));
  }

  // ---- Skipped before anything was sent ----------------------------------------------------------
  // runConvert writes these two notes to the log. They get a row of their own, in
  // amber from the first moment, with a wire that never connects.
  function addSkipped(dests) {
    const addOne = (key, srcs, text) => {
      if (!text) return;
      let d = dests.find((x) => x.key === key);
      if (!d) {
        const info = DEST_INFO.get(key);
        d = { key, name: info.name, icon: info.icon, srcs, value: "", status: "wait" };
        dests.push(d);
      }
      d.skipped = text;
    };
    const sk = S.skips;
    if (sk.transcripts) {
      const info = typeof WIZARD !== "undefined" && WIZARD.transcripts && WIZARD.transcripts.info;
      const name = baseName((info && info.path) || (WIZARD.transcripts && WIZARD.transcripts.path)) || "transcripts";
      addOne("transcripts", [srcNamed("tx", name, "grain")], `Transcripts table skipped. ${sk.transcripts}`);
    }
    if (sk.files) {
      const text = `Image files and label masks skipped. ${sk.files}`;
      const F = typeof WIZ_FILES !== "undefined" ? WIZ_FILES : null;
      if (F && F.images.length) addOne("image", F.images.map((r, i) => srcNamed(`imgf:${i}`, r.name || baseName(r.info && r.info.path), "image")), text);
      if (F && F.masks.length) addOne("boundaries", F.masks.map((r, i) => srcNamed(`polf:${i}`, r.kind || baseName(r.info && r.info.path), "hexagon")), text);
    }
    dests.sort((a, b) => rankOf(a) - rankOf(b));
    return dests;
  }

  function applySkipped(dests) {
    for (const d of dests) {
      if (!d.skipped) continue;
      d.status = "cut";
      d.els.row.classList.add("is-cut");
      setGlyph(d, "cut", "Skipped", false);
      setNote(d, { text: "skipped", help: d.skipped });
      d.els.value.textContent = "";
      cutWires(d, null);
      labelRow(d);
    }
  }

  // ---- Reset ---------------------------------------------------------------------------------------
  function clearStage() {
    clearTimers();
    clearInterval(S.clockTimer);
    S.clockTimer = 0;
    S.clockT0 = 0;
    S.phase = "idle";
    S.mode = null;
    S.activeGroup = null;
    S.firstOk = null;
    S.tabsPlan = null;
    S.outcomeTime = null;
    S.builtAny = false;
    S.trace = "";
    if (S.discDots) { S.discDots.destroy(); S.discDots = null; }
    if (S.savedTitle != null) { document.title = S.savedTitle; S.savedTitle = null; }
    const stage = $id("pb3-stage");
    stage.classList.remove("is-failed", "is-groups");
    const end = $id("pb3-end");
    end.classList.remove("is-run", "is-on", "is-reply");
    $id("pb3-slot").hidden = false;
    $id("pb3-fail").hidden = true;
    $id("pb3-time").hidden = true;
    $id("pb3-count").hidden = true;
    $id("pb3-segs").hidden = true;
    $id("pb3-segs").replaceChildren();
    showProgress(null);
    setGeneral([]);
    $id("pb3-back-mini").hidden = true;
    $id("pb3-trace").hidden = true;
    $id("pb3-trace").setAttribute("aria-expanded", "false");
    $id("pb3-fail-trace").hidden = true;
    $id("pb3-cap").append($id("pb3-log-toggle"));
    PB.markStation("convert", null);
  }

  function start(dests, intro, since) {
    S.dests = dests;
    S.phase = "run";
    $id("pb3-end").classList.add("is-run");
    $id("pb3-title").textContent = "Converting…";
    closeLog("switch");
    // A second run must not offer the first run's dataset while it works.
    $id("convert-open").style.display = "none";
    // The Convert button that was pressed is gone with the Map step: focus comes here.
    $id("pb3-title").focus({ preventScroll: true });
    draw(dests, intro);
    applySkipped(dests);
    clockStart(since);
    // The pulse starts once the wires have drawn in.
    const token = S.token;
    later(() => {
      if (token !== S.token || S.phase !== "run") return;
      if (S.mode === "groups") return;
      for (const l of S.links) if (l.dest.status === "wait") l.wire.set({ pulse: true });
    }, reducedMotion() ? 0 : 420);
  }

  // ---- What runConvert talks to ---------------------------------------------------------------------
  function guarded(fn) {
    return function (...args) {
      try { return fn.apply(this, args); } catch (e) {
        // Never in the way: whatever went wrong here, the action is on the page.
        console.error("wizardStep3:", e);
        $id("pb3-end").classList.add("is-on");
        return undefined;
      }
    };
  }

  // opts.back: { label, onClick }, the way back a failure offers (default: the Map step).
  function run(opts) {
    S.token++;
    const token = S.token;
    guarded(clearStage)();
    S.skips = {};
    S.back = (opts && opts.back) || null;
    guarded(applyBack)();
    const live = () => token === S.token;
    return {
      skipped: guarded((kind, text) => { if (live() && text) S.skips[kind] = text; }),
      // inputs: { introspection, transcripts, since, sections } of a conversion that is
      // not the wizard's: the file's introspection, its transcripts table's, when it
      // began (ms), and an atlas's file sections ([{ name, preview }]). Without them,
      // WIZARD's.
      begin: guarded((schema, inputs) => {
        if (!live()) return;
        S.mode = "single";
        const own = inputs || null;
        const intro = own ? own.introspection || null : (typeof WIZARD !== "undefined" ? WIZARD.introspection : null);
        let plan = planFromSchema(schema, intro, own ? own.transcripts || null : undefined);
        if (own && list(own.sections).length && !schema.section_obs) plan = withFileSections(plan, own.sections);
        const dests = addSkipped(plan);
        const disc = discOf(schema, intro);
        setDisc(disc.preview, disc.up);
        $id("pb3-head-name").textContent = schema.title || schema.name;
        $id("pb3-head-name").title = schema.title || schema.name;
        start(dests, intro, own ? own.since : undefined);
        announce(`Converting ${schema.title || schema.name}.`);
      }),
      // A running conversion's own report: its fraction (0..1) and its last message.
      progress: guarded((fraction, message) => { if (live() && S.phase === "run") showProgress(fraction, message); }),
      reply: guarded((schema, result, dt) => {
        if (!live()) return;
        clockStop();
        warmPreview(result);
        reveal(token, schema, result, dt);
      }),
      failed: guarded((e) => {
        if (!live()) return;
        S.trace = traceOf(e);
        showFailure(S.dests, plainMessage(e));
      }),
      beginGroups: guarded((tmpl, groups) => {
        if (!live()) return;
        S.mode = "groups";
        $id("pb3-stage").classList.add("is-groups");
        const intro = typeof WIZARD !== "undefined" ? WIZARD.introspection : null;
        S.tabsPlan = planFromSchema(tmpl, intro);
        const dests = addSkipped(planFromGroups(groups, tmpl));
        setDisc(dests[0] && dests[0].preview, dests[0] && dests[0].up);
        const nFiles = groups.reduce((n, g) => n + g.sections.length, 0);
        $id("pb3-head-name").textContent = `${nFiles} files`;
        $id("pb3-head-name").title = groups.flatMap((g) => g.sections.map((x) => x.filename || x.section_id)).join("\n");
        start(dests, intro);
        for (const d of dests) if (d.group) groupRowExtras(d);
        const n = dests.filter((d) => d.group).length;
        $id("pb3-count").textContent = `0/${n}`;
        $id("pb3-count").hidden = false;
      }),
      groupStart: guarded((name) => {
        if (!live()) return;
        setActive(S.dests.find((d) => d.group === name) || null);
      }),
      groupDone: guarded((name, schema, result, dt, outName) => {
        if (!live()) return;
        warmPreview(result);
        const d = S.dests.find((x) => x.group === name);
        if (d) groupDone(d, schema, result, dt, outName);
      }),
      groupFailed: guarded((name, e) => {
        if (!live()) return;
        const d = S.dests.find((x) => x.group === name);
        if (d) groupFailed(d, e);
      }),
      finish: guarded(() => { if (live()) finishGroups(token); }),
    };
  }

  // The new dataset's sharp picture for the view chooser (the Home specimen's decal,
  // backend/plinth.py) is built on first request. Asking the moment the reply lands
  // starts that build while this step is still on screen, so Choose view usually finds
  // it ready; SPLITVIEW.sharpen waits for the rest. One request, never waited on here.
  function warmPreview(result) {
    const dir = result && result.result && result.result.out_dir;
    const name = dir ? String(dir).split("/").filter(Boolean).pop() : "";
    if (!name || !window.PLINTH_ASSETS) return;
    try { Promise.resolve(PLINTH_ASSETS.status(name, { wait: false })).catch(() => {}); } catch (_) { /* a preview only */ }
  }

  // ---- The log, behind one small button -------------------------------------------------------------
  function openLog() {
    const sheet = $id("pb3-log"), btn = $id("pb3-log-toggle"), stage = $id("pb3-stage");
    BENCH.sheet.open(sheet, {
      scrim: false, focus: $id("pb3-log-close"), returnFocus: btn,
      onClose() { btn.setAttribute("aria-expanded", "false"); stage.classList.remove("is-log-open"); },
    });
    btn.setAttribute("aria-expanded", "true");
    stage.classList.add("is-log-open");
    const body = sheet.querySelector(".bn-sheet-body");
    body.scrollTop = body.scrollHeight;
  }
  function closeLog(reason) {
    const sheet = $id("pb3-log");
    if (BENCH.sheet.isOpen(sheet)) BENCH.sheet.close(reason);
  }

  // Nothing of this step stays behind: on leaving it, and on a reset of the wizard.
  function reset() {
    S.token++;
    closeLog("switch");
    clearStage();
    S.back = null;
    applyBack();
    if (S.board) S.board.clear();
  }

  function wire() {
    $id("pb3-log-toggle").addEventListener("click", () => { if (BENCH.sheet.isOpen($id("pb3-log"))) closeLog("toggle"); else openLog(); });
    $id("pb3-log-close").addEventListener("click", () => closeLog("toggle"));
    for (const id of ["pb3-back", "pb3-back-mini"]) $id(id).addEventListener("click", goBack);
    $id("convert-open").addEventListener("click", () => closeLog("switch"));
    $id("pb3-trace").addEventListener("click", (e) => {
      const pre = $id("pb3-fail-trace"), open = pre.hidden;
      pre.textContent = open ? S.trace : "";
      pre.hidden = !open;
      e.currentTarget.setAttribute("aria-expanded", String(open));
    });
    // Once something is built, the header's way out leads to a Home that lists it.
    $id("wizard-back").addEventListener("click", () => { closeLog("switch"); if (S.builtAny) refreshHome(); });
    // A log that is open follows what is being written to it.
    new MutationObserver(() => {
      if (!BENCH.sheet.isOpen($id("pb3-log"))) return;
      const body = $id("pb3-log").querySelector(".bn-sheet-body");
      body.scrollTop = body.scrollHeight;
    }).observe($id("convert-log"), { childList: true, characterData: true, subtree: true });
    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => { if (S.phase !== "idle") fit(); }).observe($id("pb3-stage"));
    }
    // Leaving this step clears the board and the header's chip: that tick belongs to this screen.
    PB.on("step", ({ step }) => { if (step !== "convert" && !PB.isConverting()) reset(); });
  }

  // The engine is on window: absent only where a test loads the form on its own.
  if (window.PB) window.PB.ready(wire);

  return { run, reset: guarded(reset) };
})();
