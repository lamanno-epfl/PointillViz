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
//
// The import wizard draws the same tree before anything is converted, from
// the tree /api/validate_hierarchy describes: fromTree makes the model,
// renderPreview a labelled variant of the dendrogram for its sheet, and
// renderGhost the dotted shape of one while there is none yet.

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
    s += `<g class="hd-brackets">`;
    for (const g of HIERARCHY._brackets(tree, cx, yRow)) {
      s += line(g.x1, g.y1, g.x2, g.y2, g.root ? "hd-tree hd-root" : "hd-tree");
    }
    s += `</g></svg>`;
    host.innerHTML = s;
  },

  // The bracket tree as segments {t, x1, y1, x2, y2, root?}, finest tier
  // first: each group joins its children's centres one row down and sends a
  // stem up to its own row; the root joins tier 0. `cx(i)` is the centre of
  // the i-th leaf in leafOrder, `yRow(k)` the height of row k (0 = the root).
  _brackets(tree, cx, yRow) {
    const T = tree.tiers.length, segs = [];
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
        segs.push({ t, x1: xa, y1: yb, x2: xb, y2: yb }, { t, x1: xc, y1: yb, x2: xc, y2: yt });
        here.push({ xc, lo: node.lo, hi: node.hi });
      }
      below = here;
    }
    if (below && below.length) {
      const xs = below.map(c => c.xc);
      segs.push({ t: -1, root: true, x1: Math.min(...xs), y1: yRow(0), x2: Math.max(...xs), y2: yRow(0) });
    }
    return segs;
  },

  // ---- preview ---------------------------------------------------------------
  // A tree described before any import (/api/validate_hierarchy's `tree`:
  // levels, parents, the finest labels and their cells) as the model above,
  // so buildTree and both renderers take it. Each level is coloured as an
  // import colours one without a colour column: the automatic palette over
  // its labels, most cells first. Null when the arrays do not make a tree.
  fromTree(t) {
    if (!t || !Array.isArray(t.leaf_labels) || !t.leaf_labels.length || !Array.isArray(t.levels)
        || !t.levels.length || !Array.isArray(t.parents) || t.parents.length !== t.levels.length) return null;
    const n = t.leaf_labels.length;
    const chain = Array.isArray(t.chain) ? t.chain : [];
    const paint = (labels) => {
      const pal = typeof paletteForN === "function" ? paletteForN(labels.length) : [];
      const out = {};
      labels.forEach((l, i) => { if (!(l in out)) out[l] = pal[i] || "#888888"; });
      return out;
    };
    const levels = [];
    for (let k = 0; k < t.levels.length; k++) {
      const lvl = t.levels[k] || {};
      const labels = lvl.labels, raw = t.parents[k];
      if (!Array.isArray(labels) || !labels.length || !Array.isArray(raw) || raw.length !== n) return null;
      const parents = new Int32Array(n);
      for (let i = 0; i < n; i++) {
        const p = raw[i];
        if (!(Number.isInteger(p) && p >= 0 && p < labels.length)) return null;
        parents[i] = p;
      }
      levels.push({ k, field: null, sourceObs: lvl.source_obs || chain[k] || `level ${k + 1}`,
                    labels, colors: paint(labels), parents });
    }
    for (let k = 1; k < levels.length; k++) {
      const up = new Int32Array(levels[k].labels.length).fill(-1);
      for (let i = 0; i < n; i++) {
        const g = levels[k].parents[i], p = levels[k - 1].parents[i];
        if (up[g] === -1) up[g] = p;
        else if (up[g] !== p) return null;
      }
    }
    return {
      kind: "preview", n, depth: levels.length, levels,
      leaf: { field: null, sourceObs: chain[chain.length - 1] || "leaf",
              labels: t.leaf_labels, colors: paint(t.leaf_labels) },
    };
  },

  // The dendrogram at the host's own width, in pixels, so it can carry
  // names: each level is a row named in a gutter on the left, a group is
  // named inside its band where the name fits, and the finest categories are
  // named under their bar while each has room for a line of text. With more
  // of them the bar is one strip of colour, and a tier of brackets too dense
  // to read is left to its band. Pointing names what is under the pointer:
  // opts.onHover({level, label, path, leaves, cells} | null), `level` being
  // the tier, or the depth for a leaf.
  //   opts.width   px; default the host's width
  //   opts.names   [{name, n}] per row, coarse -> fine, for the gutter
  renderPreview(host, tree, model, opts = {}) {
    if (!host) return;
    const n = tree.leafOrder.length;
    if (!n) { host.innerHTML = ""; return; }
    const esc = HIERARCHY._esc, f = (v) => v.toFixed(1);
    const T = tree.tiers.length;
    const W = Math.max(240, Math.round(opts.width || host.clientWidth || 640));
    const names = opts.names || [];
    const gut = W >= 420 && names.length ? Math.min(156, Math.round(W * 0.2)) : 0;
    const x0 = gut ? gut + 12 : 1, PW = W - x0 - 2;
    const rowH = 12, bandH = 18, gapY = 3, leafH = 20, CH = 6.3;   // CH: one mono character at 10.5px
    const yRow = (k) => 5 + rowH * k;
    const yBand = (t) => yRow(T) + 5 + t * (bandH + gapY);
    const yLeaf = yBand(T) + 1;
    const lw = PW / n;
    const lx = (i) => x0 + lw * i;
    const cx = (i) => x0 + lw * (i + 0.5);
    // Leaf names, slanted, while each leaf has room for a line of text (the
    // first ones lean into the gutter's empty corner).
    const leafLabels = gut > 0 && n <= 64 && lw >= 14;
    const cut = (s, max) => (s.length <= max ? s : `${s.slice(0, Math.max(1, max - 1))}…`);
    const LEAF_CHARS = 18;
    const longest = leafLabels ? Math.max(...tree.leafOrder.map(i => Math.min(LEAF_CHARS, String(model.leaf.labels[i]).length))) : 0;
    const H = Math.ceil(yLeaf + leafH + (leafLabels ? 8 + 0.72 * longest * 6 : 3));
    const ink = (hex) => {
      const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ""));
      if (!m) return "#fff";
      const v = parseInt(m[1], 16), c = [(v >> 16) & 255, (v >> 8) & 255, v & 255]
        .map(x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2] > 0.36 ? "#14161d" : "#ffffff";
    };

    let s = `<svg class="hp-svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img"`
          + ` aria-label="${esc(names.map(r => `${r.n} ${r.name}`).join(" › "))}">`;
    // Brackets: a tier with more groups than its width can show is left out.
    s += `<g class="hp-brackets">`;
    for (const g of HIERARCHY._brackets(tree, cx, yRow)) {
      if (!g.root && tree.tiers[g.t].length > PW / 4) continue;
      s += `<line class="hp-tree${g.root ? " hp-root" : ""}" x1="${f(g.x1)}" y1="${f(g.y1)}" x2="${f(g.x2)}" y2="${f(g.y2)}"></line>`;
    }
    s += `</g>`;
    tree.tiers.forEach((runs, t) => {
      const y = yBand(t);
      s += `<g class="hp-tier" data-tier="${t}">`;
      for (const node of runs) {
        const xa = lx(node.lo), xb = lx(node.hi), w = xb - xa;
        const inset = w > 4 ? 0.75 : 0;
        const fill = HIERARCHY.color(model, node), label = String(HIERARCHY.label(model, node));
        s += `<rect class="hp-band" x="${f(xa + inset)}" y="${y}" width="${f(Math.max(0.6, w - 2 * inset))}" height="${bandH}" rx="2" fill="${esc(fill)}"></rect>`;
        const fit = Math.floor((w - 10) / CH);
        if (fit >= Math.min(4, label.length)) {
          s += `<text class="hp-band-text" x="${f(xa + 5)}" y="${y + bandH / 2}" fill="${ink(fill)}">${esc(cut(label, fit))}</text>`;
        }
      }
      s += `</g>`;
    });
    s += `<g class="hp-leaves">`;
    const leafGap = lw >= 3 ? 0.5 : 0;
    tree.leafOrder.forEach((leafIdx, i) => {
      const node = tree.leafNodes[leafIdx];
      s += `<rect class="hp-leaf" x="${f(lx(i) + leafGap)}" y="${yLeaf}" width="${f(Math.max(0.35, lw - 2 * leafGap + (leafGap ? 0 : 0.35)))}" height="${leafH}"`
         + ` fill="${esc(HIERARCHY.color(model, node))}"></rect>`;
    });
    s += `</g>`;
    if (leafLabels) {
      s += `<g class="hp-leaf-names">`;
      const yl = yLeaf + leafH + 7;
      tree.leafOrder.forEach((leafIdx, i) => {
        const x = cx(i);
        s += `<text class="hp-leaf-text" x="${f(x)}" y="${f(yl)}" transform="rotate(-45 ${f(x)} ${f(yl)})">${esc(cut(String(model.leaf.labels[leafIdx]), LEAF_CHARS))}</text>`;
      });
      s += `</g>`;
    }
    // Pointing at a node veils everything outside its leaves and outlines it.
    s += `<rect class="hp-veil" hidden></rect><rect class="hp-veil" hidden></rect><rect class="hp-hl" hidden></rect>`;
    s += `<rect class="hp-hit" x="${x0}" y="0" width="${f(PW)}" height="${f(yLeaf + leafH)}"></rect></svg>`;

    // The gutter: one name per row, level by level, then the finest.
    let g = "";
    if (gut) {
      const rows = [...Array(T).keys()].map(t => ({ y: yBand(t), h: bandH })).concat([{ y: yLeaf, h: leafH }]);
      rows.forEach((r, k) => {
        const nm = names[k];
        if (!nm) return;
        g += `<div class="hp-lvl" style="top:${r.y}px;height:${r.h}px;width:${gut}px" title="${esc(nm.name)}">`
           + `<span class="hp-lvl-name">${esc(nm.name)}</span><span class="hp-lvl-n">${esc(nm.n)}</span></div>`;
      });
    }
    host.innerHTML = `<div class="hp" style="height:${H}px">${g}${s}</div>`;

    // Pointing: which node is under the pointer, by row and by leaf.
    const svg = host.querySelector(".hp-svg");
    const hl = svg.querySelector(".hp-hl"), veils = [...svg.querySelectorAll(".hp-veil")];
    const hide = () => { for (const el of [hl, ...veils]) el.setAttribute("hidden", ""); };
    const put = (el, x, y, w, h) => {
      if (!(w > 0.5)) { el.setAttribute("hidden", ""); return; }
      el.setAttribute("x", f(x)); el.setAttribute("y", f(y));
      el.setAttribute("width", f(w)); el.setAttribute("height", f(h));
      el.removeAttribute("hidden");
    };
    const nodeAt = (x, y) => {
      if (x < x0 || x > x0 + PW || y > yLeaf + leafH) return null;
      const i = Math.max(0, Math.min(n - 1, Math.floor((x - x0) / lw)));
      const leafNode = tree.leafNodes[tree.leafOrder[i]];
      if (y >= yLeaf - 1) return leafNode;
      let tier = -1;
      for (let t = 0; t < T; t++) if (y >= yBand(t) - 1 && y < yBand(t) + bandH + 1) tier = t;
      if (tier < 0) for (let t = 0; t < T; t++) if (y >= yRow(t) && y < yRow(t + 1)) tier = t;
      if (tier < 0) tier = 0;
      let node = leafNode;
      while (node && !(node.isGroup && node.level === tier)) node = node.parent;
      return node || leafNode;
    };
    let last = null;
    const onMove = (e) => {
      const r = svg.getBoundingClientRect();
      const node = nodeAt(e.clientX - r.left, e.clientY - r.top);
      if (node === last) return;
      last = node;
      if (!node) { hide(); if (opts.onHover) opts.onHover(null); return; }
      const xa = lx(node.lo), xb = lx(node.hi);
      const y = node.isGroup ? yBand(node.level) : yLeaf;
      const h = node.isGroup ? bandH : leafH;
      const top = yBand(0) - 2, bottom = yLeaf + leafH + 1;
      put(veils[0], x0 - 1, top, xa - x0 + 1, bottom - top);
      put(veils[1], xb, top, x0 + PW + 1 - xb, bottom - top);
      put(hl, xa - 1, y - 1, Math.max(2, xb - xa + 2), h + 2);
      if (opts.onHover) {
        const path = [];
        for (let p = node; p; p = p.parent) path.unshift(String(HIERARCHY.label(model, p)));
        opts.onHover({ level: node.isGroup ? node.level : T, label: path[path.length - 1], path,
                       leaves: node.hi - node.lo, cells: node.count });
      }
    };
    svg.addEventListener("pointermove", onMove);
    svg.addEventListener("pointerleave", () => { last = null; hide(); if (opts.onHover) opts.onHover(null); });
  },

  // The shape of a dendrogram with nothing in it yet, dotted: `depth` coarser
  // rows above a leaf bar, at the host's size (no text).
  renderGhost(host, depth) {
    if (!host) return;
    const T = Math.max(1, Math.min(HIERARCHY.MAX_LEVELS - 1, depth | 0));
    const W = 300, rowH = 9, bandH = 9, gapY = 3, leafH = 11;
    const yRow = (k) => 2 + rowH * k;
    const yBand = (t) => yRow(T) + 4 + t * (bandH + gapY);
    const yLeaf = yBand(T);
    const H = yLeaf + leafH + 1;
    // A fixed, plausible shape: three groups, then each split in two.
    const groups = [[0, 0.42], [0.42, 0.72], [0.72, 1]];
    const tiers = [groups];
    for (let t = 1; t < T; t++) {
      tiers.push(tiers[t - 1].flatMap(([a, b]) => { const m = a + (b - a) * (0.45 + 0.1 * t); return [[a, m], [m, b]]; }));
    }
    const X = (u) => 2 + (W - 4) * u;
    let s = `<svg class="hp-ghost" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">`;
    let below = tiers[T - 1].map(([a, b]) => ({ a, b, c: (a + b) / 2 }));
    for (let t = T - 1; t >= 0; t--) {
      const here = t === T - 1 ? below : tiers[t].map(([a, b]) => {
        const kids = below.filter(k => k.a >= a - 1e-9 && k.b <= b + 1e-9).map(k => k.c);
        return { a, b, c: (Math.min(...kids) + Math.max(...kids)) / 2, lo: Math.min(...kids), hi: Math.max(...kids) };
      });
      for (const g of here) {
        const lo = t === T - 1 ? g.a + (g.b - g.a) * 0.2 : g.lo, hi = t === T - 1 ? g.b - (g.b - g.a) * 0.2 : g.hi;
        s += `<path d="M${X(lo)} ${yRow(t + 1)}H${X(hi)}M${X(g.c)} ${yRow(t + 1)}V${yRow(t)}"></path>`;
      }
      below = here;
    }
    s += `<path d="M${X(Math.min(...below.map(g => g.c)))} ${yRow(0)}H${X(Math.max(...below.map(g => g.c)))}"></path>`;
    tiers.forEach((runs, t) => {
      for (const [a, b] of runs) s += `<rect x="${X(a) + 1}" y="${yBand(t)}" width="${X(b) - X(a) - 2}" height="${bandH}" rx="2"></rect>`;
    });
    s += `<rect x="${X(0) + 1}" y="${yLeaf}" width="${X(1) - X(0) - 2}" height="${leafH}" rx="2"></rect></svg>`;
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
