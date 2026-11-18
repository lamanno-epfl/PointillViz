// PointillViz — hierarchical annotations in the viewer: the tree and the
// dendrogram the Cell types and Niches tabs show when meta.hierarchies
// declares one (written at import by backend/hierarchy.py).
//
// The data side guarantees a real tree: every leaf category has exactly one
// ancestor per coarser level, stored as index arrays
//     meta.hierarchies[kind].parents[k][leaf] -> index into level k's labels.
// Nothing here is per cell. Visibility stays a Set of LEAF indices — the very
// VIEWER.visibleSets entry the flat legend uses, so pinned focus, All / None
// and every other consumer are unchanged — and colouring by a coarser level is
// only a different palette over the same leaf codes.
//
// The dendrogram: a leaf colour bar, one band per coarser level above it and a
// bracket tree on top; click a band or a leaf to isolate it, click empty space
// to show everything again. It draws any number of levels.

const HIERARCHY = {
  MAX_LEVELS: 5,

  // ---- model ---------------------------------------------------------------
  // The hierarchy of `kind` ("cell_types" | "niches") resolved against the
  // live meta, or null when there is none or it does not hold together — a
  // null falls back to the flat legend rather than drawing a wrong tree.
  // Labels and colours are held BY REFERENCE (meta.cell_types, an
  // extra_categorical entry's levels / colors, a level's own labels), so a
  // rename or recolour that edits meta in place is seen here without a rebuild.
  model(meta, kind) {
    const h = meta && meta.hierarchies && meta.hierarchies[kind];
    if (!h || !Array.isArray(h.levels) || !h.levels.length || !Array.isArray(h.parents)
        || h.parents.length !== h.levels.length || h.levels.length >= this.MAX_LEVELS) return null;
    const ecBy = (name) => (meta.extra_categorical || []).find(e => e.name === name) || null;
    let leaf;
    if (kind === "cell_types") {
      if (!Array.isArray(meta.cell_types) || !meta.cell_types.length) return null;
      if (!meta.cell_type_colors) meta.cell_type_colors = {};
      leaf = { field: "cell_type_idx", sourceObs: meta.celltype_obs || "cell type",
               labels: meta.cell_types, colors: meta.cell_type_colors };
    } else {
      const e = ecBy(h.leaf_field);
      if (!e || !Array.isArray(e.levels) || !e.levels.length) return null;
      if (!e.colors) e.colors = {};
      leaf = { field: e.name, sourceObs: e.source_obs || e.name, labels: e.levels, colors: e.colors };
    }
    const n = leaf.labels.length;
    const levels = [];
    for (let k = 0; k < h.levels.length; k++) {
      const l = h.levels[k] || {};
      const e = l.field ? ecBy(l.field) : null;
      if (l.field && !e) return null;
      const labels = e ? e.levels : l.labels;
      if (!Array.isArray(labels) || !labels.length) return null;
      if (e && !e.colors) e.colors = {};
      if (!e && !l.colors) l.colors = {};
      const raw = h.parents[k];
      if (!Array.isArray(raw) || raw.length !== n) return null;
      const parents = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const p = raw[i];
        if (!(Number.isInteger(p) && p >= 0 && p < labels.length)) return null;
        parents[i] = p;
      }
      levels.push({
        k, field: e ? e.name : null,
        sourceObs: l.source_obs || (e && e.source_obs) || `level ${k + 1}`,
        labels, colors: e ? e.colors : l.colors, parents,
      });
    }
    // A level-k group must sit under ONE level-(k-1) group. The importer
    // guarantees it; a hand-edited meta.json that breaks it is refused here.
    for (let k = 1; k < levels.length; k++) {
      const up = new Int32Array(levels[k].labels.length).fill(-1);
      for (let i = 0; i < n; i++) {
        const g = levels[k].parents[i], p = levels[k - 1].parents[i];
        if (up[g] === -1) up[g] = p;
        else if (up[g] !== p) return null;
      }
    }
    return { kind, leaf, levels, n, depth: levels.length };
  },

  levelName(model, k) {
    const src = k >= model.depth ? model.leaf.sourceObs : model.levels[k].sourceObs;
    return typeof humanizeObsLabel === "function" ? humanizeObsLabel(src) : String(src);
  },

  // ---- cell-type levels as groupings ----------------------------------------
  // A coarser cell-type level has no per-cell column on disk: a cell's group at
  // level k is its finest label's ancestor, parents[k][cell_type_idx]. The tools
  // group cells by per-cell codes, so each level gets a field of its own,
  // derived from cell_type_idx — the same name, codes and missing sentinel the
  // backend derives (backend/hierarchy.py cell_type_level_codes):
  //   fields[`cell_type_level_${k}`][i]   k = 0 the coarsest
  // 255 marks a cell with no type (65535 past 254 groups).
  LEVEL_FIELD_PREFIX: "cell_type_level_",
  _levelArrays: new WeakMap(),     // leaf codes -> Map(field -> derived codes)

  // The coarser levels, coarse -> fine: [{k, field, name, sourceObs, labels,
  // colors, missing, parents}], [] without a cell-type hierarchy.
  cellTypeLevels(meta, model) {
    const m = model || this.model(meta, "cell_types");
    if (!m) return [];
    return m.levels.map((l, k) => ({
      k, field: `${this.LEVEL_FIELD_PREFIX}${k}`, name: this.levelName(m, k),
      sourceObs: l.sourceObs, labels: l.labels, colors: l.colors, parents: l.parents,
      missing: l.labels.length <= 254 ? 255 : 65535,
    }));
  },

  // Put each level's codes on `fields` (VIEWER.fields, or a ctx's), derived
  // from its cell_type_idx and kept per leaf array, so an atlas recomposition
  // (new arrays) derives them again and anything else costs one lookup. The
  // properties are not enumerable: they are not columns of cells.bin.
  // Returns cellTypeLevels(meta).
  addLevelFields(meta, fields) {
    const leaf = fields && fields.cell_type_idx;
    if (!leaf) return [];
    const levels = this.cellTypeLevels(meta);
    if (!levels.length) return levels;
    const leafMissing = meta.cell_type_missing_idx ?? 255;
    let byField = this._levelArrays.get(leaf);
    if (!byField) { byField = new Map(); this._levelArrays.set(leaf, byField); }
    for (const L of levels) {
      let codes = byField.get(L.field);
      if (!codes || codes._pvMissing !== L.missing) {
        codes = L.missing === 255 ? new Uint8Array(leaf.length) : new Uint16Array(leaf.length);
        const parents = L.parents, n = parents.length;
        for (let i = 0; i < leaf.length; i++) {
          const v = leaf[i];
          codes[i] = v !== leafMissing && v < n ? parents[v] : L.missing;
        }
        Object.defineProperty(codes, "_pvMissing", { value: L.missing });
        byField.set(L.field, codes);
      }
      if (fields[L.field] !== codes) {
        Object.defineProperty(fields, L.field, { value: codes, enumerable: false, writable: true, configurable: true });
      }
    }
    return levels;
  },

  // One hex per leaf: its own colour, or (k < depth) its level-k ancestor's.
  leafPalette(model, colorBy) {
    const out = new Array(model.n);
    const lvl = colorBy >= 0 && colorBy < model.depth ? model.levels[colorBy] : null;
    for (let i = 0; i < model.n; i++) {
      out[i] = lvl ? (lvl.colors[lvl.labels[lvl.parents[i]]] || "#888888")
                   : (model.leaf.colors[model.leaf.labels[i]] || "#888888");
    }
    return out;
  },

  // "Neuron › Glutamatergic" — a leaf's ancestors, coarse → fine.
  pathOf(model, leafIdx) {
    if (!(leafIdx >= 0 && leafIdx < model.n)) return [];
    return model.levels.map(l => l.labels[l.parents[leafIdx]]);
  },

  label(model, node) {
    return node.isGroup ? model.levels[node.level].labels[node.idx] : model.leaf.labels[node.idx];
  },
  color(model, node) {
    const lvl = node.isGroup ? model.levels[node.level] : model.leaf;
    return lvl.colors[this.label(model, node)] || "#888888";
  },

  // ---- tree ----------------------------------------------------------------
  // Groups and leaves in depth-first order. Children are ordered by their
  // index, which is cell count, most common first — the order every legend in
  // the app uses. Every node knows its leaf range [lo, hi) in `leafOrder` and
  // its subtree range [pos, end) in `nodes`, so "this group's leaves" and
  // "this group's rows" are both one slice.
  buildTree(model, counts) {
    const L = model.depth;
    const roots = [], groups = new Map(), leafNodes = new Array(model.n);
    const group = (k, idx, parent) => {
      const key = `g${k}:${idx}`;
      let node = groups.get(key);
      if (!node) {
        node = { key, level: k, idx, parent, children: [], isGroup: true };
        groups.set(key, node);
        (parent ? parent.children : roots).push(node);
      }
      return node;
    };
    for (let i = 0; i < model.n; i++) {
      let parent = null;
      for (let k = 0; k < L; k++) parent = group(k, model.levels[k].parents[i], parent);
      const node = { key: `l${i}`, level: L, idx: i, parent, children: [], isGroup: false };
      parent.children.push(node);
      leafNodes[i] = node;
    }
    const byIdx = (a, b) => a.idx - b.idx;
    const sortAll = (arr) => { arr.sort(byIdx); for (const c of arr) if (c.children.length) sortAll(c.children); };
    sortAll(roots);

    const nodes = [], leafOrder = [];
    const walk = (node, depth) => {
      node.depth = depth;
      node.pos = nodes.length;
      nodes.push(node);
      node.lo = leafOrder.length;
      if (node.isGroup) {
        node.count = 0;
        for (const c of node.children) { walk(c, depth + 1); node.count += c.count; }
      } else {
        leafOrder.push(node.idx);
        node.count = counts ? (counts[node.idx] || 0) : 0;
      }
      node.hi = leafOrder.length;
      node.end = nodes.length;
    };
    for (const r of roots) walk(r, 0);
    const tiers = model.levels.map(() => []);
    for (const node of nodes) if (node.isGroup) tiers[node.level].push(node);
    return { nodes, roots, leafOrder, leafNodes, tiers, depth: L };
  },

  // ---- dendrogram ----------------------------------------------------------
  // `colorBy` marks the level the canvas is painted by (tier index, or depth
  // for the leaves). Geometry: a 300-unit-wide viewBox stretched to the
  // panel, leaf bar 10 units, bands 6 (top) / 5, 2-unit gaps.
  renderDendrogram(host, tree, model, { colorBy = -1 } = {}) {
    if (!host) return;
    host._pvHier = { tree, model };
    const n = tree.leafOrder.length;
    if (!n) { host.innerHTML = ""; return; }
    const esc = HIERARCHY._esc;
    const T = tree.tiers.length;
    const W = 300, padX = 1, leafH = 10, gap = 2;
    const bandH = tree.tiers.map((_, t) => (t === 0 ? 6 : 5));
    const treeH = 16 + 5 * Math.max(0, T - 2);
    const H = 4 + treeH + bandH.reduce((a, h) => a + h + gap, 0) + leafH;
    const yLeaf = H - leafH;
    const bandY = [];
    let yCur = yLeaf - gap;
    for (let t = T - 1; t >= 0; t--) { const y = yCur - bandH[t]; bandY[t] = { y, h: bandH[t] }; yCur = y - gap; }
    const yTreeBot = yCur, yTreeTop = 3;
    const yRow = (k) => yTreeTop + (yTreeBot - yTreeTop) * k / T;
    const lx = (i) => padX + (W - 2 * padX) * i / n;
    const cx = (i) => padX + (W - 2 * padX) * (i + 0.5) / n;
    const lw = (W - 2 * padX) / n + 0.4;
    const f = (v) => v.toFixed(2);
    const line = (x1, y1, x2, y2, cls = "hd-tree") =>
      `<line class="${cls}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"></line>`;

    const names = [...Array(T + 1).keys()].map(k => HIERARCHY.levelName(model, k));
    let s = `<svg viewBox="0 0 ${W} ${f(H)}" preserveAspectRatio="none" class="hd-svg" role="img"`
          + ` aria-label="${esc(names.map((nm, k) => `${k < T ? tree.tiers[k].length : n} ${nm}`).join(" › "))}">`;
    s += `<g class="hd-leaves${colorBy === T ? " hd-colorby" : ""}">`;
    tree.leafOrder.forEach((leafIdx, i) => {
      const node = tree.leafNodes[leafIdx];
      s += `<rect class="hd-leaf" data-i="${i}" x="${f(lx(i))}" y="${f(yLeaf)}" width="${f(lw)}" height="${leafH}"`
         + ` fill="${esc(HIERARCHY.color(model, node))}"><title>${esc(HIERARCHY.label(model, node))}</title></rect>`;
    });
    s += `</g>`;
    tree.tiers.forEach((runs, t) => {
      const by = bandY[t];
      s += `<g class="hd-tier${t === colorBy ? " hd-colorby" : ""}" data-tier="${t}">`;
      for (const node of runs) {
        const x0 = lx(node.lo) + 0.4, x1 = lx(node.hi) - 0.4;
        s += `<rect class="hd-band" data-i0="${node.lo}" data-i1="${node.hi}" x="${f(x0)}" y="${f(by.y)}"`
           + ` width="${f(Math.max(0.6, x1 - x0))}" height="${by.h}" fill="${esc(HIERARCHY.color(model, node))}">`
           + `<title>${esc(HIERARCHY.label(model, node))}</title></rect>`;
      }
      s += `</g>`;
    });
    // Brackets, finest tier first: each group joins its children's centres
    // one row down and sends a stem up to its own row; the root joins tier 0.
    s += `<g class="hd-brackets">`;
    let below = null;
    for (let t = T - 1; t >= 0; t--) {
      const yb = yRow(t + 1), yt = yRow(t);
      const here = [];
      for (const node of tree.tiers[t]) {
        let xa, xb;
        if (t === T - 1) { xa = cx(node.lo); xb = cx(node.hi - 1); }
        else {
          const inner = below.filter(c => c.lo >= node.lo && c.hi <= node.hi).map(c => c.xc);
          if (!inner.length) continue;
          xa = Math.min(...inner); xb = Math.max(...inner);
        }
        const xc = 0.5 * (xa + xb);
        s += line(xa, yb, xb, yb) + line(xc, yb, xc, yt);
        here.push({ xc, lo: node.lo, hi: node.hi });
      }
      below = here;
    }
    if (below && below.length) {
      const xs = below.map(c => c.xc);
      s += line(Math.min(...xs), yTreeTop, Math.max(...xs), yTreeTop, "hd-tree hd-root");
    }
    s += `</g></svg>`;
    host.innerHTML = s;
  },

  // Dim what is hidden: a leaf that is off, a band with no leaf on.
  syncDendrogram(host, isOn) {
    const st = host && host._pvHier;
    if (!st) return;
    const order = st.tree.leafOrder;
    const on = HIERARCHY._prefixOn(order, isOn);
    host.querySelectorAll(".hd-leaf").forEach(r => {
      const i = +r.dataset.i;
      r.classList.toggle("off", on[i + 1] === on[i]);
    });
    host.querySelectorAll(".hd-band").forEach(b => {
      b.classList.toggle("off", on[+b.dataset.i1] === on[+b.dataset.i0]);
    });
  },

  // Once per host: a band isolates its leaves, a leaf isolates itself, empty
  // space resets. `onIsolate(leafIdsOrNull)` is read at click time, so a
  // rebuilt tab can re-point it without re-wiring.
  wireDendrogram(host, onIsolate) {
    if (!host) return;
    host._pvOnIsolate = onIsolate;
    if (host._pvWired) return;
    host._pvWired = true;
    host.addEventListener("click", (e) => {
      const st = host._pvHier;
      if (!st || typeof host._pvOnIsolate !== "function") return;
      const band = e.target.closest && e.target.closest(".hd-band");
      const leaf = e.target.closest && e.target.closest(".hd-leaf");
      let ids = null;
      if (band) ids = st.tree.leafOrder.slice(+band.dataset.i0, +band.dataset.i1);
      else if (leaf) ids = [st.tree.leafOrder[+leaf.dataset.i]];
      host._pvOnIsolate(ids);
    });
  },

  // ---- tree list -----------------------------------------------------------
  // Renders every node as one row of a flat <ul role="tree"> (collapsed
  // descendants are `hidden`, never removed), in the legend's own row
  // vocabulary: swatch, label, rename pencil, count, proportion bar — plus a
  // caret and a tri-state checkbox. Visibility writes go straight into
  // opts.visibleSet (leaf indices) followed by opts.onChange().
  //
  //   opts.visibleSet   Set<leafIdx>, shared with the tab
  //   opts.total        cells with a label (proportion-bar denominator)
  //   opts.expanded     Set<node key>, kept by the tab across rebuilds
  //   opts.onChange()   after any visibility change made here
  //   opts.onExpandChange()   after a group is opened or closed here
  //   opts.decorate(li, node)   wire the row's swatch / pencil
  //   opts.spotlight(leafIdsOrNull)   hover highlight on the canvas
  mountTree(ul, tree, model, opts) {
    const { nodes } = tree;
    const visibleSet = opts.visibleSet;
    const expanded = opts.expanded || new Set();
    const total = Math.max(1, opts.total || 0);
    const rows = new Array(nodes.length);
    let filterShow = null;

    ul.innerHTML = "";
    ul.classList.add("pv-tree");
    ul.setAttribute("role", "tree");
    if (opts.label) ul.setAttribute("aria-label", opts.label);

    const frag = document.createDocumentFragment();
    for (const node of nodes) {
      const li = document.createElement("li");
      li.className = "pv-tree-row " + (node.isGroup ? "is-group" : "is-leaf");
      li.setAttribute("role", "treeitem");
      li.setAttribute("aria-level", String(node.depth + 1));
      li.tabIndex = -1;
      li.dataset.pos = String(node.pos);
      li.style.setProperty("--depth", String(node.depth));
      const kids = node.children.length;
      li.innerHTML = `
        <span class="pv-tree-caret" aria-hidden="true">${node.isGroup
          ? `<span class="material-symbols-outlined">chevron_right</span>` : ""}</span>
        <input type="checkbox" class="pv-tree-check" tabindex="-1" aria-hidden="true">
        <span class="swatch" title="Change color"></span>
        <span class="label"></span>
        ${node.isGroup ? `<span class="pv-tree-n"></span>` : ""}
        <span class="edit-pencil" title="Rename"><span class="material-symbols-outlined">edit</span></span>
        <span class="count"></span>
        <span class="legend-prop"></span>`;
      const label = HIERARCHY.label(model, node);
      const labelEl = li.querySelector(".label");
      labelEl.textContent = label;
      labelEl.title = label;
      if (node.isGroup) {
        const nEl = li.querySelector(".pv-tree-n");
        nEl.textContent = String(kids);
        nEl.title = `${kids} × ${HIERARCHY.levelName(model, node.level + 1)}`;
      }
      li.querySelector(".count").textContent = node.count ? fmtCells(node.count) : "0";
      li.querySelector(".legend-prop").style.setProperty("--prop", (node.count / total * 100).toFixed(2) + "%");
      HIERARCHY.paintRow(li, HIERARCHY.color(model, node));
      for (const c of li.querySelectorAll(".swatch, .edit-pencil")) {
        c.setAttribute("role", "button");
        c.tabIndex = -1;
        c.setAttribute("aria-label", `${c.title}: ${label}`);
      }
      li._cb = li.querySelector(".pv-tree-check");
      if (opts.decorate) opts.decorate(li, node);
      rows[node.pos] = li;
      frag.appendChild(li);
    }
    ul.appendChild(frag);

    const isOpen = (node) => !!filterShow || expanded.has(node.key);
    const applyDisplay = () => {
      for (const node of nodes) {
        let show = true;
        if (filterShow) show = !!filterShow[node.pos];
        else for (let p = node.parent; p; p = p.parent) if (!expanded.has(p.key)) { show = false; break; }
        const li = rows[node.pos];
        li.hidden = !show;
        if (node.isGroup) {
          const open = isOpen(node);
          li.setAttribute("aria-expanded", String(open));
          li.classList.toggle("is-open", open);
        }
      }
      syncRoving();
    };
    const sync = () => {
      const on = HIERARCHY._prefixOn(tree.leafOrder, (i) => visibleSet.has(i));
      for (const node of nodes) {
        const k = on[node.hi] - on[node.lo], all = node.hi - node.lo;
        const state = k === 0 ? "false" : k === all ? "true" : "mixed";
        const li = rows[node.pos];
        li._cb.checked = state === "true";
        li._cb.indeterminate = state === "mixed";
        li.setAttribute("aria-checked", state);
        li.classList.toggle("disabled", state === "false");
        li.classList.toggle("is-partial", state === "mixed");
      }
    };
    const setFilter = (q) => {
      q = String(q || "").trim().toLowerCase();
      if (!q) { filterShow = null; applyDisplay(); return; }
      const show = new Uint8Array(nodes.length);
      for (const node of nodes) {
        if (!String(HIERARCHY.label(model, node)).toLowerCase().includes(q)) continue;
        show.fill(1, node.pos, node.end);                       // itself + its subtree
        for (let p = node.parent; p; p = p.parent) show[p.pos] = 1;   // + its ancestors
      }
      filterShow = show;
      applyDisplay();
    };
    const setExpanded = (node, open) => {
      if (!node.isGroup || filterShow) return;
      if (open) expanded.add(node.key); else expanded.delete(node.key);
      applyDisplay();
      opts.onExpandChange && opts.onExpandChange();
    };
    const toggleNode = (node, on) => {
      const ids = tree.leafOrder.slice(node.lo, node.hi);
      if (on === undefined) on = !ids.every(i => visibleSet.has(i));
      for (const i of ids) { if (on) visibleSet.add(i); else visibleSet.delete(i); }
      sync();
      opts.onChange && opts.onChange();
    };

    // Roving tabindex: one row is the tab stop — the focused one while it is
    // shown, otherwise the first shown row.
    let current = null;
    const shownRows = () => rows.filter(r => !r.hidden);
    const syncRoving = () => {
      const anchor = current && !current.hidden ? current : shownRows()[0];
      for (const r of rows) r.tabIndex = r === anchor ? 0 : -1;
    };
    const focusRow = (li) => {
      if (!li) return;
      current = li;
      syncRoving();
      li.focus();
      li.scrollIntoView({ block: "nearest" });
    };
    const controls = (li) => [...li.querySelectorAll(".swatch, .edit-pencil, .pv-row-undo")];
    const nodeOf = (li) => nodes[+li.dataset.pos];
    const rowOf = (t) => (t && t.closest ? t.closest("li.pv-tree-row") : null);

    ul.addEventListener("click", (e) => {
      const li = rowOf(e.target);
      if (!li) return;
      const t = e.target;
      if (t.closest(".swatch, .edit-pencil, .pv-row-undo, .pv-tree-check") || t.tagName === "INPUT") return;
      const node = nodeOf(li);
      current = li;
      if (node.isGroup) setExpanded(node, !expanded.has(node.key));
      else toggleNode(node);
    });
    ul.addEventListener("change", (e) => {
      if (!e.target.classList || !e.target.classList.contains("pv-tree-check")) return;
      const li = rowOf(e.target);
      if (li) toggleNode(nodeOf(li), e.target.checked);
    });
    ul.addEventListener("keydown", (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target;
      // A rename <input> lives inside the row; its keys are its own.
      if (t && ((t.tagName === "INPUT" && !t.classList.contains("pv-tree-check"))
                || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const li = rowOf(t);
      if (!li) return;
      const node = nodeOf(li), onRow = t === li;
      switch (e.key) {
        case "ArrowDown": case "ArrowUp": {
          const shown = shownRows();
          const next = shown[shown.indexOf(li) + (e.key === "ArrowDown" ? 1 : -1)];
          if (next) { e.preventDefault(); focusRow(next); }
          return;
        }
        case "Home": case "End": {
          const shown = shownRows();
          if (!shown.length) return;
          e.preventDefault();
          focusRow(e.key === "Home" ? shown[0] : shown[shown.length - 1]);
          return;
        }
        case "ArrowRight": {
          if (onRow && node.isGroup && !isOpen(node)) { e.preventDefault(); setExpanded(node, true); return; }
          const chain = [li, ...controls(li)];
          const next = chain[chain.indexOf(t) + 1];
          if (next) { e.preventDefault(); next.focus(); }
          return;
        }
        case "ArrowLeft": {
          e.preventDefault();
          if (!onRow) { const chain = [li, ...controls(li)]; (chain[chain.indexOf(t) - 1] || li).focus(); return; }
          if (node.isGroup && isOpen(node) && !filterShow) { setExpanded(node, false); return; }
          if (node.parent) focusRow(rows[node.parent.pos]);
          return;
        }
        case "Enter": case " ": case "Spacebar":
          e.preventDefault();
          if (onRow) toggleNode(node); else t.click();
          return;
        case "F2": {
          const pencil = li.querySelector(".edit-pencil");
          if (pencil) { e.preventDefault(); pencil.click(); }
          return;
        }
        default:
      }
    });
    ul.addEventListener("focusin", (e) => { const li = rowOf(e.target); if (li) current = li; });

    let hoverRow = null;
    if (opts.spotlight) {
      ul.addEventListener("mouseover", (e) => {
        const li = rowOf(e.target);
        if (!li || li === hoverRow) return;
        hoverRow = li;
        const node = nodeOf(li);
        opts.spotlight(tree.leafOrder.slice(node.lo, node.hi));
      });
      ul.addEventListener("mouseleave", () => { hoverRow = null; opts.spotlight(null); });
    }

    // A single top-level group opens by itself: one collapsed row says nothing.
    if (tree.roots.length === 1 && tree.roots[0].isGroup) expanded.add(tree.roots[0].key);
    applyDisplay();
    sync();

    return {
      rows, sync, setFilter,
      expandAll(open) {
        if (open) { for (const node of nodes) if (node.isGroup) expanded.add(node.key); }
        else expanded.clear();
        applyDisplay();
      },
      anyExpanded() { return nodes.some(nd => nd.isGroup && expanded.has(nd.key)); },
      nodeOf,
    };
  },

  // The row's swatch and proportion bar share one colour.
  paintRow(li, hex) {
    const sw = li.querySelector(".swatch");
    if (sw) sw.style.background = hex;
    const pb = li.querySelector(".legend-prop");
    if (pb) pb.style.setProperty("--swatch", hex);
  },

  // on[j] = how many of order[0..j) are on; a range's count is one subtraction.
  _prefixOn(order, isOn) {
    const on = new Int32Array(order.length + 1);
    for (let j = 0; j < order.length; j++) on[j + 1] = on[j] + (isOn(order[j]) ? 1 : 0);
    return on;
  },

  _esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, c =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  },
};
