// PointillViz — links from an assistant figure to the main Cell View.
//
// An `interactive_figure` element (a bar, a heatmap row/column/cell, a dot-
// plot label, a volcano point, a legend entry of a spatial figure) may carry
// a LINK — validated server-side by backend/figure_schema.py — that says
// which cells it stands for, or which gene:
//
//   {field: "<categorical field>", values: ["label", ...]}
//   {cells: "<id in spec.cell_groups>"}
//   {gene: "<symbol>"}
//
// This module turns those into the SAME viewer effects the app's own plots
// produce, through the SAME public entry points they use — never a second
// highlight or paint path:
//   * cells  -> VIEWER.setHighlight(Set)       (the spotlight the cell-type
//               legend, Communities and the UMAP inset already share)
//   * gene   -> VIEWER_CONTROL.apply("set_viewer_paint", {kind: "gene"})
//               (exactly what the Genes tab does when a gene is picked —
//               the path the assistant's own viewer control already uses)
//   * paint  -> VIEWER.setPaint(key, fn), tagged with VIEWER.tagPaintValues
//               for a continuous layer, like a community tool's result.
//
// Field links resolve in the BROWSER, against the dataset actually open —
// labels to level indices through getCategoricalDescriptors (tabs.js), the
// one source the Cell Types / Niches / Cats tabs read, plus meta.section_
// levels / fields.section_idx for sections, the same pair the Stats tab and
// the Alluvial plot read. A link never names a DOM node, a selector or code.
//
// Ownership: the spotlight has exactly one occupant (see communities.js's
// _releaseHighlight). This module only ever clears a highlight it put there
// itself, decided by identity of the Set it handed to setHighlight.
const FIGURE_LINKS = {
  PAINT_KEY: "assistant_figure",

  //: {owner, key, set, dataset} — the spotlight a figure element PINNED.
  _pinned: null,
  //: {owner, set} — the transient spotlight a hover is previewing.
  _preview: null,
  //: spec -> Map(linkKey -> Set) — a link's cells are scanned once per
  //: figure and dataset, not on every pointer move.
  _cache: new WeakMap(),
  //: owner -> callback(pinnedKeyOrNull), so a figure can redraw its
  //: "pinned" marks when another figure takes the spotlight over.
  _listeners: new Map(),
  _nextOwner: 1,

  newOwner() { return `fig${this._nextOwner++}`; },

  subscribe(owner, fn) {
    this._listeners.set(owner, fn);
    this._ensureLive();
  },

  //: Watch the viewer through LIVE (live.js), once: a pin is only true while
  //: its set is what the viewer spotlights. Another module taking the
  //: spotlight over (the cell-type legend's hover, a Communities row) or a
  //: new dataset makes it stale, and the figure must stop showing it pinned.
  _liveWired: false,
  _ensureLive() {
    if (this._liveWired || typeof LIVE === "undefined" || typeof LIVE.on !== "function") return;
    this._liveWired = true;
    LIVE.on("highlight", () => this._checkPinned());
    LIVE.on("dataset", () => this._dropPinned());
  },

  /** Drop the pin if the viewer no longer shows it. A preview of OUR OWN
   * is not a loss: endPreview puts the pin back. */
  _checkPinned() {
    const p = this._pinned;
    if (!p || typeof VIEWER === "undefined") return;
    if (VIEWER.highlight === p.set) return;
    if (this._preview && VIEWER.highlight === this._preview.set) return;
    if (!this._pinnedValid() || VIEWER.highlight !== p.set) this._dropPinned();
  },

  _dropPinned() {
    if (!this._pinned && !this._preview) return;
    this._pinned = null;
    this._preview = null;
    this._notify();
  },

  unsubscribe(owner) {
    this._listeners.delete(owner);
    this.release(owner);
  },

  _notify() {
    const key = this._pinned ? this._pinned.key : null;
    const pinOwner = this._pinned ? this._pinned.owner : null;
    for (const [owner, fn] of this._listeners) {
      try { fn(owner === pinOwner ? key : null); } catch (e) { /* a redraw never breaks a click */ }
    }
  },

  /** Does `spec` carry any link at all? */
  hasLinks(spec) {
    if (!spec) return false;
    if (Array.isArray(spec.cell_indices)) return true;
    const lists = [spec.row_links, spec.column_links, spec.links,
                   spec.bars && spec.bars.links];
    if (lists.some(l => Array.isArray(l) && l.some(Boolean))) return true;
    // composed_chart: per-datum links, per-series links, legend links.
    for (const p of (spec.panels || [])) {
      for (const l of (p.layers || [])) {
        if (Array.isArray(l.links) && l.links.some(Boolean)) return true;
        if ((l.series || []).some(s => s && s.link)) return true;
      }
    }
    if (spec.legend_links && Object.values(spec.legend_links).some(Boolean)) return true;
    // image_map: per-region links.
    return (spec.regions || []).some(r => r && r.link);
  },

  //: The open dataset's cell fingerprint, cached per dataset load.
  _fpCache: null,

  /** A fingerprint of the open dataset's cell ORDER — the same FNV-1a-32 over
   * n_cells and the float32 bits of up to 4096 evenly spaced (x, y) pairs
   * that backend/figure_schema.py's cells_fingerprint() computes from the
   * same cells.bin. A dataset re-converted under the same name gets a new
   * one, so a figure whose links are cell INDICES can tell. */
  datasetFingerprint() {
    if (typeof VIEWER === "undefined" || !VIEWER.meta || !VIEWER.fields) return null;
    const f = VIEWER.fields;
    if (this._fpCache && this._fpCache.fields === f) return this._fpCache.fp;
    const xs = f.x, ys = f.y, n = VIEWER.meta.n_cells | 0;
    if (!xs || !ys || !n) return null;
    const m = Math.min(n, 4096);
    const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
    let h = 0x811c9dc5;
    const word = (w) => {
      for (let b = 0; b < 4; b++) {
        h ^= (w >>> (8 * b)) & 0xff;
        h = Math.imul(h, 0x01000193) >>> 0;
      }
    };
    const bits = (v) => {
      if (Number.isNaN(v)) return 0x7fc00000;          // one NaN, whatever its payload
      f32[0] = v;
      return u32[0];
    };
    word(n >>> 0);
    for (let k = 0; k < m; k++) {
      const i = Math.floor(k * n / m);
      word(bits(xs[i]));
      word(bits(ys[i]));
    }
    const fp = (h >>> 0).toString(16).padStart(8, "0");
    this._fpCache = { fields: f, fp };
    return fp;
  },

  /** Does this spec name cells by INDEX (rather than by label)? */
  _usesCellIndices(spec) {
    return Array.isArray(spec.cell_indices) ||
      (spec.cell_groups && Object.keys(spec.cell_groups).length > 0);
  },

  /** Can this figure's links act on the viewer RIGHT NOW? Re-asked at every
   * interaction, because the user can open another dataset at any time. */
  status(spec) {
    if (!this.hasLinks(spec)) return { ok: false, linked: false };
    const want = spec.dataset || null;
    const meta = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta : null;
    if (!meta || !VIEWER.fields) {
      return { ok: false, linked: true,
        reason: `Open ${want || "its dataset"} in the viewer to link this figure to the Cell View.` };
    }
    if (want && meta.name !== want) {
      return { ok: false, linked: true,
        reason: `Linked to ${want}; ${meta.name} is open. Open ${want} to use the links.` };
    }
    // Cell INDICES are only right for the conversion they were taken from.
    if (spec.cells_fingerprint && this._usesCellIndices(spec)) {
      const fp = this.datasetFingerprint();
      if (fp && fp !== spec.cells_fingerprint) {
        return { ok: false, linked: true,
          reason: `${want || meta.name} has changed since this figure was made (it was ` +
            `converted again), so its cell links would point at other cells. ` +
            `Ask the Assistant to redo the figure.` };
      }
    }
    return { ok: true, linked: true };
  },

  /** Rewrites the two shorthands the schema accepts into the canonical
   * field form — the server already stores the canonical form, this only
   * guards a hand-written file. */
  normalise(link) {
    if (!link || typeof link !== "object") return null;
    if (typeof link.cell_type !== "undefined") {
      return { field: "cell_type_idx",
        values: Array.isArray(link.cell_type) ? link.cell_type : [link.cell_type] };
    }
    if (typeof link.section !== "undefined") {
      return { field: "section_idx",
        values: Array.isArray(link.section) ? link.section : [link.section] };
    }
    if (typeof link.field === "string" && !Array.isArray(link.values)
        && typeof link.value === "string") {
      return { field: link.field, values: [link.value] };
    }
    return link;
  },

  linkKey(link) {
    const l = this.normalise(link);
    if (!l) return "";
    if (typeof l.gene === "string") return `g:${l.gene}`;
    if (typeof l.cells === "string") return `c:${l.cells}`;
    if (typeof l.field === "string") return `f:${l.field}=${(l.values || []).join("\u0001")}`;
    return "";
  },

  /** The categorical descriptor `field` names in the OPEN dataset, as
   * {levels, arr, missing} — or null. */
  _descriptor(field) {
    const meta = VIEWER.meta, fields = VIEWER.fields;
    if (!meta || !fields) return null;
    if (field === "section_idx") {
      const levels = meta.section_levels || [];
      return (levels.length && fields.section_idx)
        ? { levels, arr: fields.section_idx, missing: 255 } : null;
    }
    if (typeof getCategoricalDescriptors === "function") {
      const d = (getCategoricalDescriptors(meta, fields) || []).find(x => x.field === field);
      if (d) return { levels: d.levels, arr: fields[field], missing: d.missingValue };
    }
    // A field getCategoricalDescriptors does not surface (it filters by tab
    // family) but meta.extra_categorical declares, read the same way.
    const ec = (meta.extra_categorical || []).find(c => c.name === field);
    if (ec && fields[field] && ec.levels) {
      return { levels: ec.levels, arr: fields[field], missing: ec.missing_idx ?? 255 };
    }
    return null;
  },

  /** The Set of cell indices one link stands for in the open dataset, or
   * null for a gene link / a link that cannot resolve here. */
  cellsFor(spec, link) {
    const l = this.normalise(link);
    if (!l || typeof l.gene === "string") return null;
    let byKey = this._cache.get(spec);
    const dsName = VIEWER.meta && VIEWER.meta.name;
    if (!byKey || byKey.dataset !== dsName) {
      byKey = new Map();
      byKey.dataset = dsName;
      this._cache.set(spec, byKey);
    }
    const key = this.linkKey(l);
    if (byKey.has(key)) return byKey.get(key);
    let set = null;
    const n = (VIEWER.meta && VIEWER.meta.n_cells) || 0;
    if (typeof l.cells === "string") {
      // Cell indices are positions in the dataset's own cell order — on a
      // sharded atlas the browser composes its own order, so they would
      // point at the wrong cells. The server refuses such a figure; this is
      // the same rule, re-checked where the composition is actually known.
      const groups = spec.cell_groups || {};
      const idx = Object.prototype.hasOwnProperty.call(groups, l.cells) ? groups[l.cells] : null;
      if (Array.isArray(idx) && !(VIEWER.meta && VIEWER.meta.atlas)) {
        set = new Set();
        for (const i of idx) if (i >= 0 && i < n) set.add(i);
      }
    } else if (typeof l.field === "string" && Array.isArray(l.values)) {
      const d = this._descriptor(l.field);
      if (d && d.arr) {
        const want = new Set();
        l.values.forEach(v => { const k = d.levels.indexOf(v); if (k >= 0) want.add(k); });
        set = new Set();
        if (want.size) {
          const arr = d.arr;
          for (let i = 0; i < arr.length; i++) if (want.has(arr[i])) set.add(i);
        }
      }
    }
    byKey.set(key, set);
    return set;
  },

  /** The union of every cell-type link in `links` (gene links ignored). */
  unionFor(spec, links) {
    const sets = [];
    for (const link of links || []) {
      const s = link ? this.cellsFor(spec, link) : null;
      if (s) sets.push(s);
    }
    if (!sets.length) return null;
    if (sets.length === 1) return sets[0];
    const out = new Set();
    for (const s of sets) for (const i of s) out.add(i);
    return out;
  },

  /** A Set of cell indices for the points of a SPATIAL figure that pass
   * `keep(pointIndex)` — what a legend entry of a linked spatial figure
   * stands for. */
  cellsForPoints(spec, keep) {
    const ci = spec.cell_indices;
    if (!Array.isArray(ci) || (VIEWER.meta && VIEWER.meta.atlas)) return null;
    const n = (VIEWER.meta && VIEWER.meta.n_cells) || 0;
    const set = new Set();
    for (let p = 0; p < ci.length; p++) {
      const i = ci[p];
      if (i >= 0 && i < n && keep(p)) set.add(i);
    }
    return set;
  },

  // ---- spotlight ------------------------------------------------------------

  //: Hover previews wait this long for the pointer to settle. Sweeping
  //: across a heatmap otherwise asks the viewer to rebuild every cell's
  //: colour once per element passed, which grows with the number of cells.
  //: Clicks are never delayed.
  PREVIEW_DELAY_MS: 60,
  _previewTimer: null,

  /** Hover: show `set` without committing to it, once the pointer settles. */
  preview(owner, set) {
    if (!set || typeof VIEWER === "undefined" || !VIEWER.setHighlight) return;
    if (this._previewTimer) clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => {
      this._previewTimer = null;
      this._preview = { owner, set };
      VIEWER.setHighlight(set);
    }, this.PREVIEW_DELAY_MS);
  },

  _cancelPendingPreview() {
    if (this._previewTimer) { clearTimeout(this._previewTimer); this._previewTimer = null; }
  },

  /** Hover ended: put back the pinned spotlight, or clear ours. */
  endPreview(owner) {
    this._cancelPendingPreview();
    const p = this._preview;
    if (!p || p.owner !== owner) return;
    this._preview = null;
    if (typeof VIEWER === "undefined") return;
    if (VIEWER.highlight !== p.set) return;           // someone else took it over
    if (this._pinned && this._pinnedValid()) VIEWER.setHighlight(this._pinned.set);
    else if (VIEWER.clearHighlight) VIEWER.clearHighlight();
  },

  _pinnedValid() {
    return !!(this._pinned && VIEWER.meta && VIEWER.meta.name === this._pinned.dataset);
  },

  /** Click: pin `set` under `key`; the same key again releases it. Returns
   * whether it is now pinned. */
  togglePin(owner, key, set) {
    if (typeof VIEWER === "undefined" || !VIEWER.setHighlight) return false;
    this._cancelPendingPreview();
    this._preview = null;
    if (this._pinned && this._pinned.owner === owner && this._pinned.key === key) {
      this.release(owner);
      return false;
    }
    if (!set) return false;
    this._pinned = { owner, key, set, dataset: VIEWER.meta && VIEWER.meta.name };
    VIEWER.setHighlight(set);
    this._notify();
    return true;
  },

  pinnedKey(owner) {
    return (this._pinned && this._pinned.owner === owner) ? this._pinned.key : null;
  },

  /** Drop the spotlight `owner` pinned — only if it is still the one on
   * screen; a lasso or another tab's spotlight is not ours to clear. */
  release(owner) {
    const p = this._pinned;
    if (!p || p.owner !== owner) return;
    this._pinned = null;
    if (typeof VIEWER !== "undefined" && VIEWER.highlight === p.set && VIEWER.clearHighlight) {
      VIEWER.clearHighlight();
    }
    this._notify();
  },

  // ---- gene + paint ---------------------------------------------------------

  /** Paint one gene in the Cell View exactly as picking it in the Genes tab
   * does. Resolves to {ok, error}. */
  async paintGene(spec, gene) {
    if (typeof VIEWER_CONTROL === "undefined") {
      return { ok: false, error: "This build cannot paint a gene from a figure." };
    }
    return VIEWER_CONTROL.apply("set_viewer_paint", { kind: "gene", gene },
                                spec.dataset || null);
  },

  /** Run one element's links: pin the union of its cell links (toggle), and
   * paint its first gene link. Returns {pinned, gene, error}. */
  async activate(owner, spec, links, key) {
    const st = this.status(spec);
    if (!st.ok) return { error: st.reason || "Not linked." };
    const geneLink = (links || []).map(l => this.normalise(l)).find(l => l && typeof l.gene === "string");
    const set = this.unionFor(spec, links);
    let pinned = false;
    if (set && set.size) pinned = this.togglePin(owner, key, set);
    let error = null;
    if (geneLink) {
      const r = await this.paintGene(spec, geneLink.gene);
      if (!r || !r.ok) error = (r && r.error) || `Could not paint ${geneLink.gene}.`;
      // Painting re-activates the Genes tab, whose own paint repaints the
      // viewer; the spotlight is independent of the paint and survives it,
      // but re-assert it so a tab that cleared it on activation does not
      // silently drop what the user just pinned.
      if (pinned && VIEWER.highlight !== set) VIEWER.setHighlight(set);
    }
    if ((!set || !set.size) && !geneLink) {
      error = "None of this element's cells are in the open dataset.";
    }
    return { pinned, gene: geneLink ? geneLink.gene : null, error };
  },

  /** Hover counterpart of activate(): preview the cell links only — a gene
   * is never painted on hover, because painting switches tabs. */
  hover(owner, spec, links) {
    if (!this.status(spec).ok) return;
    const set = this.unionFor(spec, links);
    if (set && set.size) this.preview(owner, set);
  },

  /** Paint a SPATIAL figure's layer onto the Cell View: each linked cell
   * takes its point's colour, every other cell a neutral dim grey. */
  paintLayer(spec, layer, colorer) {
    const st = this.status(spec);
    if (!st.ok) return { ok: false, error: st.reason };
    const ci = spec.cell_indices;
    const n = (VIEWER.meta && VIEWER.meta.n_cells) || 0;
    if (!Array.isArray(ci) || !n || VIEWER.meta.atlas) {
      return { ok: false, error: "This figure's points are not linked to cells." };
    }
    const rgba = new Uint8Array(n * 4);
    const has = new Uint8Array(n);
    const values = layer.kind === "continuous" ? new Float32Array(n).fill(NaN) : null;
    for (let p = 0; p < ci.length; p++) {
      const i = ci[p];
      if (!(i >= 0 && i < n)) continue;
      const v = layer.values[p];
      const c = colorer(v);
      rgba[i * 4] = c[0]; rgba[i * 4 + 1] = c[1]; rgba[i * 4 + 2] = c[2];
      rgba[i * 4 + 3] = 235;
      has[i] = 1;
      if (values && typeof v === "number") values[i] = v;
    }
    const fn = (i) => has[i]
      ? [rgba[i * 4], rgba[i * 4 + 1], rgba[i * 4 + 2], rgba[i * 4 + 3]]
      : [70, 74, 86, 60];
    if (values && typeof VIEWER.tagPaintValues === "function") {
      let lo = Infinity, hi = -Infinity;
      for (const v of layer.values) if (typeof v === "number" && Number.isFinite(v)) {
        if (v < lo) lo = v; if (v > hi) hi = v;
      }
      VIEWER.tagPaintValues(fn, {
        key: `${this.PAINT_KEY}:${layer.id}`, label: layer.label || layer.id, unit: "",
        values, lo: Number.isFinite(lo) ? lo : 0, hi: Number.isFinite(hi) ? hi : 1,
        scale: "linear",
      });
    }
    // Remember what was painted before, the way flashCellType (tabs.js)
    // does, so the figure can put it back.
    if (VIEWER.paintTabId !== this.PAINT_KEY) {
      this._paintPrev = { fn: VIEWER.paintFn, tabId: VIEWER.paintTabId,
                          label: VIEWER.paintLabel || null };
    }
    const title = spec.title ? `${spec.title} · ${layer.label || layer.id}` : (layer.label || layer.id);
    VIEWER.setPaint(this.PAINT_KEY, fn, `Assistant figure: ${title}`);
    return { ok: true };
  },

  /** Is an assistant figure's layer what the Cell View paints right now? */
  isFigurePainting() {
    return typeof VIEWER !== "undefined" && VIEWER.paintTabId === this.PAINT_KEY;
  },

  /** Put back the paint that was showing before "Paint in Cell View". */
  restorePaint() {
    if (!this.isFigurePainting()) return false;
    const prev = this._paintPrev;
    this._paintPrev = null;
    if (prev && prev.tabId) {
      VIEWER.paintFn = prev.fn;
      VIEWER.paintTabId = prev.tabId;
      VIEWER.paintLabel = prev.label;
      VIEWER.paintHash++;
      VIEWER.repaint();
      if (typeof TABS !== "undefined" && TABS.markPainting) TABS.markPainting(prev.tabId);
    } else if (typeof TABS !== "undefined" && TABS.activeId && VIEWER._ctx) {
      // Nothing to restore: let the active tab paint itself again.
      TABS.activate(TABS.activeId, VIEWER._ctx());
    }
    return true;
  },
};
