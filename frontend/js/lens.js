// PointillViz — "Under the lens": the viewport is the selection.
//
// A floating instrument panel that re-reads, every displayed frame, what the
// canvas is currently showing — while you pan, zoom or hover, with no server
// call. Off by default: header button "Lens" or the L key.
//
// The panel is laid out so that every live readout is on screen at its
// default size:
//
//   in view         exact count and % of the composition; sparkline inline
//   loupe           (when on) radius slider + number, the top types inside it
//   composition     top N (5 unless set; 1 to every category) of the painted
//                   categorical field AT THE PAINTED LEVEL: share vs overall,
//                   log2 enrichment, binomial z, distance to the nearest cell
//                   of each (loupe on). Past 5 rows the list scrolls in its
//                   own 5-row box, so the panel never grows
//   paint           (value paints only) histogram in view vs everywhere,
//                   mean / median / > 0
//   confidence      PointillHist medians, one line
//   sections        (atlas / multi-section) the top 3 in view
//   callouts        leader-line labels on up to 3 enriched types
//   Freeze          the cells in view -> the Region panel (on demand;
//                   /api/region_summary is too slow to run per frame)
//
// Labels are one to three words; there are no sentences, notes or footers.
//
// ---------------------------------------------------------------------------
// HOW IT STAYS LIVE
// ---------------------------------------------------------------------------
// LIVE (live.js) delivers "dataset" / "paint" / "view" / "hover" at most once
// per animation frame; the "frame" topic then runs ONE compute + render for
// whatever combination arrived. Nothing here repaints cells: pan and zoom stay
// repaint-free, and the loupe and callouts are an SVG overlay, never the cell
// colour buffer.
//
// Numbers come from CELLGRID (cellgrid.js) — a uniform grid with a CSR cell
// list per bin and summed-area tables per category. Any rectangle's
// composition is O(#categories) plus an exact scan of the border bins, so the
// counts are exact, never bin-approximated. See also ARCHITECTURE.md
// "Under the lens". Index builds are one-off (per dataset / geometry /
// composition, per field, per paint); queries run every frame. Above DEFER_N
// cells builds run in tasks AFTER the frame, one layer each, so the canvas
// repaints first and no single task blocks for the sum of them.
//
// ---------------------------------------------------------------------------
// HIERARCHIES
// ---------------------------------------------------------------------------
// When the painting tab colours a hierarchy by a COARSER level
// (makeCategoricalTab's `hierarchy` option; HIERARCHY in hierarchy.js), the
// canvas is painted from the LEAF codes through a palette — nothing else is
// stored per cell. The lens does the same: its index stays per leaf, and each
// frame's leaf counts are summed to the painted level through
// meta.hierarchies[...].parents[k][leaf] — O(#leaves), on top of the per-leaf
// counts. The composition, the loupe and the callouts all speak that level,
// with its labels and colours, so the lens rows match the canvas legend.
//
// ---------------------------------------------------------------------------
// WHAT "IN VIEW" MEANS
// ---------------------------------------------------------------------------
// 2D (tissue, atlas montage, embedding): cells whose drawn position lies in
// the data rectangle the canvas shows — VIEWER.liveViewPayload(), the same
// rotation-aware maths every overlay uses. A cell dimmed by a legend toggle or
// a focus is still under the lens; a cell with no position in the current
// geometry (no UMAP coordinate) never is.
// 3D: the cells inside the active slab selection whose projection falls on the
// canvas in front of the camera — occluded ones included. An O(n) scan per
// frame, fine for 3D datasets of ~100 K cells; the loupe and the callouts,
// which need a flat view, are off there. The Expression Landscape (a tilted
// orbit over 2D data) shows a short state.

const LENS = {
  // ---- thresholds (documented in ARCHITECTURE.md "Under the lens") --------
  // A share's z and log2 enrichment are shown dimmed unless n·p >= 5 AND
  // n·(1−p) >= 5 — the textbook condition for the normal approximation to the
  // binomial that the z assumes (n = labelled cells in view, p = overall share).
  MIN_EXPECTED: 5,
  // Mean / median / fraction > 0 in view are dimmed below 30 cells with a value.
  MIN_N_STATS: 30,
  // Callouts name at most 3 types, each with z >= 3 (one-sided p ≈ 0.0013,
  // so ~0.13 expected false call-outs per 100 types), a valid n·p AND at
  // least 1.5× the overall share: with a few hundred thousand cells in view
  // a 1.2× enrichment of a 0.1% type clears z = 3 easily, and naming it on
  // the canvas says nothing the eye can use.
  CALLOUT_Z: 3,
  CALLOUT_MIN_FOLD: 1.5,
  CALLOUT_MAX: 3,
  // Composition rows: the default, and the height of their box — chosen so
  // the whole panel fits a 1280×800 window unscrolled. The user can list any
  // number from 1 to every category (`topRows`); past TOP_ROWS the list
  // scrolls inside that box.
  TOP_ROWS: 5,
  LOUPE_TOP: 4,
  SECTION_ROWS: 3,
  PAINT_BINS: 24,
  CONF_BINS: 16,
  SPARK_N: 120,
  // Until the user sets a radius, the loupe follows the zoom: this many
  // screen pixels, as a length in data units rounded to two significant digits.
  LOUPE_AUTO_PX: 48,
  // The radius slider: a log scale over [span / 20000, span / 2] of the data,
  // in R_STEPS steps (0.9% of radius per step at 4 decades — continuous for
  // the hand). The number box beside it takes any positive value.
  R_STEPS: 1000,
  // Above this many cells, index layers are built in tasks after the frame
  // (see _ensureFlatIndex).
  DEFER_N: 100000,

  active: false,
  callouts: true,
  loupe: false,
  topRows: null,            // composition rows the user asked for; null = TOP_ROWS
  _loupeR: null,            // {key, r} — a radius the user set (data units)
  _loupeAt: null,           // {key, x, y} — the loupe's last spot on the data
  _unsubs: [],
  _ix: null,                // {src, n, grid, cat, sec, paint, conf: Map}
  _view: null,              // last "view" payload
  _hover: null,             // last "hover" payload
  _history: [],             // cells-in-view history for the sparkline
  _last: null,              // last computed result
  _perf: { n: 0, last: 0, ring: new Float64Array(120), idx: 0 },
  _sizes: { spark: null, hist: null },
  _groupCache: null,        // {model, k, view} — see _catView
  _buildTimer: 0,
  _buildMsThisCall: 0,
  _rafKick: 0,
  _el: null,
  _built: false,

  // ==========================================================================
  // lifecycle
  // ==========================================================================
  init() {
    if (this._inited) return;
    this._inited = true;
    this.callouts = STORE.get("lens.callouts", true) !== false;
    this.loupe = !!STORE.get("lens.loupe", false);
    this.topRows = this._validTopRows(STORE.get("lens.topRows", null));
    const btn = document.getElementById("btn-lens");
    if (btn) btn.addEventListener("click", () => this.toggle());
    const panel = document.getElementById("lens-panel");
    if (panel) {
      panel.querySelector(".lens-close")?.addEventListener("click", () => this.setActive(false));
      // A restore from the minimize rail makes the panel visible without any
      // LIVE event; redraw from the current state when that happens. Only on
      // the hidden -> shown transition: PANEL_INTERACTIONS rewrites this
      // element's style on every drag move, which must not cost a lens frame.
      if (typeof MutationObserver !== "undefined") {
        let shown = panel.style.display !== "none";
        new MutationObserver(() => {
          const now = panel.style.display !== "none";
          if (now && !shown && this.active) this._kick();
          shown = now;
        }).observe(panel, { attributes: true, attributeFilter: ["style"] });
      }
    }
  },

  toggle() { this.setActive(!this.active); },

  setActive(on) {
    const next = !!on;
    if (next && typeof isViewerActive === "function" && !isViewerActive()) return;
    if (next === this.active) return;
    this.active = next;
    const btn = document.getElementById("btn-lens");
    if (btn) {
      btn.classList.toggle("btn-primary", next);
      btn.setAttribute("aria-pressed", String(next));
    }
    const panel = document.getElementById("lens-panel");
    if (next) {
      this._buildPanel();
      this._subscribe();
      if (panel) panel.style.display = "";
      if (typeof VIEWER !== "undefined") VIEWER._syncRightLane?.();
      this._history = [];
      this._view = null;
      this._kick();
    } else {
      this._unsubscribe();
      if (panel) panel.style.display = "none";
      if (typeof VIEWER !== "undefined") VIEWER._syncRightLane?.();
      this._clearOverlay();
      // The index is only worth its memory while someone is reading it.
      this._ix = null;
      this._last = null;
      this._loupeAt = null;
      this._tot3 = this._pv3 = this._conf3 = this._idx3 = this._strata3 = null;
      if (this._rafKick) { cancelAnimationFrame(this._rafKick); this._rafKick = 0; }
    }
  },

  _subscribe() {
    if (typeof LIVE === "undefined") return;
    this._unsubscribe();
    this._unsubs = [
      // "paint" needs no handler of its own: the "frame" that follows it
      // re-reads VIEWER.paintValues() and the painted level, and every layer
      // is keyed on what it was built from.
      LIVE.on("dataset", (p) => this._onDataset(p)),
      LIVE.on("view", (p) => { this._view = p; }),
      LIVE.on("hover", (p) => { this._hover = p; }),
      LIVE.on("frame", (f) => this._frame(f && f.topics)),
    ];
    // Theme switch: chart colours come from tokens.
    if (!this._themeMo && typeof MutationObserver !== "undefined") {
      this._themeMo = new MutationObserver(() => {
        if (typeof LIVECHARTS !== "undefined") LIVECHARTS.invalidate();
        if (this.active) this._kick();
      });
      this._themeMo.observe(document.body, { attributes: true, attributeFilter: ["class"] });
    }
  },
  _unsubscribe() {
    for (const off of this._unsubs) { try { off(); } catch (_) {} }
    this._unsubs = [];
  },

  _onDataset(p) {
    // A new cell index space or new positions: every layer indexes the old one.
    this._ix = null;
    this._tot3 = this._pv3 = this._conf3 = this._idx3 = this._strata3 = null;
    this._history = [];
    this._view = null;
    this._loupeAt = null;
    if (p && p.reason === "open") this._hover = null;
  },

  // ATLAS.recompose: a new cell index space and new sections. Every layer and
  // the sections' shares are dropped; an open lens rebuilds them on its next
  // frame.
  onCompositionChanged() {
    this._onDataset({ reason: "composition" });
    if (this.active) this._kick();
  },

  // Ask for one compute + render on the next frame, outside any LIVE event.
  _kick() {
    if (this._rafKick) return;
    this._rafKick = requestAnimationFrame(() => { this._rafKick = 0; this._frame(["kick"]); });
  },

  // ==========================================================================
  // the frame
  // ==========================================================================
  _frame(topics) {
    if (!this.active) return;
    this.frames = (this.frames || 0) + 1;
    const t0 = performance.now();
    const mode = this._mode();
    let res = null;
    this._buildMsThisCall = 0;
    try {
      if (mode === "flat") res = this._computeFlat();
      else if (mode === "3d") res = this._compute3D();
      else res = { mode };
    } catch (e) {
      console.error("[lens] compute failed", e);
      res = { mode: "error", error: String(e && e.message || e) };
    }
    // Per-frame cost = everything but a one-off index build, which is kept
    // apart (it happens once per dataset / field / paint).
    const tAll = performance.now() - t0;
    // READ phase for the writes below: the canvas's own chrome the callouts
    // must avoid. Everything the frame reads from layout is read before the
    // first DOM write (a read after a write forces a synchronous layout).
    if (res && res.mode === "flat" && this.callouts && res.callouts && res.callouts.length) res.obstacles = this._readObstacles();
    const tBuild = this._buildMsThisCall || 0;
    const tCompute = Math.max(0, tAll - tBuild);
    if (tBuild) this._lastBuildMs = tBuild;
    this._last = res;
    // The sparkline is a history of the CAMERA: a sample per frame in which
    // the view (or the data under it) changed — not per hover or paint frame,
    // which would scroll it while nothing it plots has moved.
    const moved = !topics || topics.some(t => t === "view" || t === "dataset" || t === "kick");
    if (moved && res && res.cellsInView != null && Number.isFinite(res.cellsInView)) {
      this._history.push(res.cellsInView);
      if (this._history.length > this.SPARK_N) this._history.splice(0, this._history.length - this.SPARK_N);
    }
    this._renderPanel(res);
    this._renderOverlay(res);
    const P = this._perf;
    P.last = tCompute;
    if (!tBuild) { P.ring[P.idx % P.ring.length] = tCompute; P.idx++; P.n++; }
  },

  _mode() {
    const V = typeof VIEWER !== "undefined" ? VIEWER : null;
    if (!V || !V.meta || !V.fields || !V.positions || !V.deck) return "none";
    // VIEWER.open() publishes the new meta before it has loaded the cells and
    // rebuilt the Deck: until both match the dataset, a frame would read new
    // cells through the OLD camera. Say "loading" instead of a number.
    if (V.positions.length !== 3 * V.meta.n_cells) return "loading";
    const viewId = V.deck.props && V.deck.props.views && V.deck.props.views[0] && V.deck.props.views[0].id;
    if (V.landscape && V.landscape.active) return viewId === "landscape" ? "landscape" : "loading";
    if (V.view3D) return viewId === "3d" ? "3d" : "loading";
    return viewId === "2d" ? "flat" : "loading";
  },

  // ==========================================================================
  // what to summarise: the categorical field, at the level the canvas shows
  // ==========================================================================

  // The categorical sub-tab behind the current paint, or null: Types keeps it
  // in `_inner`, Niches and Cats in `_current` (see tabs.js).
  _paintingInner() {
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built)) return null;
    const top = String((typeof VIEWER !== "undefined" && VIEWER.paintTabId) || "").split(":")[0];
    const t = TABS.built.find(x => x.id === top);
    if (!t || !t.mod) return null;
    const inner = t.mod._inner || t.mod._current || null;
    return inner && typeof inner._hier === "function" ? inner : null;
  },

  // What the composition is OF, as
  //   { key, leaf, field, K, labels, colors, label, group }
  // `leaf` is the per-cell field the index is built on (a descriptor from
  // getCategoricalDescriptors); labels / colors / K describe the level shown.
  // `group` is null when that is the leaf level, else
  //   { k, parents: Int32Array(leaf -> group), members: Int32Array[] }.
  // The painting tab's own field when it paints one (Types, Niches, Cats),
  // cell types otherwise.
  _catView() {
    const V = VIEWER;
    if (typeof getCategoricalDescriptors !== "function") return null;
    const descs = getCategoricalDescriptors(V.meta, V.fields) || [];
    if (!descs.length) return null;
    const leafView = (d) => d ? {
      key: `leaf|${d.field}|${d.levels.length}`, leaf: d, field: d.field, K: d.levels.length,
      labels: d.levels, colors: d.colors || {}, label: d.fieldLabel || "Categories", group: null,
    } : null;
    // A hierarchy painted by a coarser level (tabs.js makeCategoricalTab).
    const inner = this._paintingInner();
    const H = inner ? inner._hier() : null;
    if (H && H.model) {
      const model = H.model;
      const leaf = descs.find(d => d.field === model.leaf.field);
      const k = inner._colorBy();
      if (leaf && leaf.levels.length === model.n) {
        if (Number.isInteger(k) && k >= 0 && k < model.depth) return this._groupView(leaf, model, k);
        return leafView(leaf);
      }
    }
    const pid = String(V.paintTabId || "");
    let want = null;
    if (pid === "types") want = "cell_type_idx";
    else if (pid.startsWith("niches:")) want = pid.slice(7);
    else if (pid === "niches") {
      const t = (typeof TABS !== "undefined" && TABS.built) ? TABS.built.find(x => x.id === "niches") : null;
      want = t && t.mod ? t.mod._currentField : null;
    } else if (pid.startsWith("cats:")) want = pid.slice(5);
    return leafView(descs.find(d => d.field === want)
      || descs.find(d => d.field === "cell_type_idx")
      || descs[0]);
  },

  // The view of hierarchy level k over its leaves. The level's labels and
  // colours are the model's own, held by reference (a rename or recolour
  // shows at once); only the leaf -> group membership is cached.
  _groupView(leaf, model, k) {
    const lvl = model.levels[k];
    const c = this._groupCache;
    let members;
    if (c && c.model === model && c.k === k && c.parents === lvl.parents) members = c.members;
    else {
      const buckets = lvl.labels.map(() => []);
      for (let i = 0; i < model.n; i++) buckets[lvl.parents[i]].push(i);
      members = buckets.map(b => Int32Array.from(b));
      this._groupCache = { model, k, parents: lvl.parents, members };
    }
    const name = typeof HIERARCHY !== "undefined" ? HIERARCHY.levelName(model, k) : `Level ${k + 1}`;
    return {
      key: `group|${leaf.field}|${k}|${lvl.labels.length}`, leaf, field: leaf.field,
      K: lvl.labels.length, labels: lvl.labels, colors: lvl.colors || {}, label: name,
      group: { k, parents: lvl.parents, members },
    };
  },

  // Leaf-slot counts (K_leaf + 1; the last slot is "unlabelled") -> counts at
  // the shown level (K + 1). The identity for a leaf view.
  _agg(view, counts) {
    if (!view || !view.group) return counts;
    const out = new Float64Array(view.K + 1);
    const par = view.group.parents, KL = counts.length - 1;
    for (let i = 0; i < KL; i++) out[par[i]] += counts[i];
    out[view.K] += counts[KL];
    return out;
  },

  // The leaf categories behind shown category `k`.
  _leavesOf(view, k) {
    return view && view.group ? view.group.members[k] : Int32Array.of(k);
  },

  // PointillHist's own per-cell confidence columns, when the dataset has them.
  _confColumns() {
    const V = VIEWER;
    const out = [];
    for (const c of (V.meta.extra_continuous || [])) {
      const key = String(c.source_obs || c.name || "").replace(/^cont_/i, "").toLowerCase();
      let kind = null;
      if (/^(pointillhist|ph)_?(max_?prob|prob(ability|abilities)?)$/.test(key)) kind = { better: "higher", short: "max prob" };
      else if (/^(pointillhist|ph)_?entropy$/.test(key)) kind = { better: "lower", short: "entropy" };
      else if (/^(pointillhist|ph)_?top\d+_top\d+$/.test(key)) kind = { better: "higher", short: "margin" };
      const values = V.fields[c.name];
      if (kind && values && values.length === V.meta.n_cells) out.push({ name: c.name, source: c.source_obs || c.name, values, ...kind });
    }
    return out;
  },

  _sectionInfo() {
    const meta = VIEWER.meta;
    const levels = meta.section_levels || [];
    if (levels.length < 2 || !VIEWER.fields.section_idx) return null;
    const covDefs = (typeof ATLAS !== "undefined" && ATLAS.active && ATLAS.atlasMeta)
      ? (ATLAS.atlasMeta.section_covariates || []).filter(c => c.is_grouping) : [];
    return { levels, sections: meta.sections || [], covDefs };
  },

  // ==========================================================================
  // index maintenance (2D)
  // ==========================================================================
  // Builds are heavy (tens to a few hundred ms, once per dataset, field or
  // paint); queries are cheap (every frame). Above DEFER_N cells a FRAME never
  // builds: it shows what is current, drops a stale layer rather than show its
  // numbers as if they were current ("indexing"), and a task queued AFTER the
  // frame builds one missing layer and asks for another frame. The canvas
  // therefore repaints before the lens re-indexes — a new gene's colours
  // first, its distribution a moment later — and no task does more than one
  // build at 3 M cells. At or below DEFER_N it all happens in-frame.
  //
  // `budget` = how many layers this call may build (Infinity / 0 / 1).
  _ensureFlatIndex(budget) {
    const V = VIEWER, meta = V.meta, n = meta.n_cells;
    let left = budget;
    const pending = [];
    const timed = (key, fn) => {
      const t = performance.now();
      const r = fn();
      const ms = performance.now() - t;
      if (this._ix) this._ix.buildMs[key] = ms;
      this._buildMsThisCall += ms;
      left--;
      return r;
    };
    // Grid: keyed on the positions array itself — a geometry switch, an atlas
    // recomposition or a relayout all replace it.
    if (!this._ix || this._ix.src !== V.positions || this._ix.n !== n) {
      this._ix = null;
      if (left <= 0) return ["index"];
      const descs = (typeof getCategoricalDescriptors === "function") ? getCategoricalDescriptors(meta, V.fields) || [] : [];
      const kMax = descs.reduce((m, d) => Math.max(m, (d.levels || []).length), 1);
      const sec = this._sectionInfo();
      const conf = this._confColumns();
      const R = CELLGRID.RANK_BINS;
      // Every Uint32 SAT layer the index can hold at once: the widest field,
      // the sections, the paint (display + rank bins, count>0, a Float64 sum)
      // and each confidence column (rank bins, count>0, sum).
      const layers = (kMax + 1) + (sec ? sec.levels.length + 1 : 0)
        + (this.PAINT_BINS + R + 3) + conf.length * (R + 3);
      const G = CELLGRID.chooseBins(layers);
      const t = performance.now();
      const grid = CELLGRID.build({ n, xs: V.positions, ys: V.positions, stride: 3, ox: 0, oy: 1 }, { bins: G });
      const ms = performance.now() - t;
      this._buildMsThisCall += ms; left--;
      this._ix = { src: V.positions, n, grid, G, layers, buildMs: { grid: ms }, cat: null, sec: null, paint: null, conf: new Map() };
    }
    const ix = this._ix;
    // Categorical field: the index is always on the LEAF codes; the level
    // shown is a per-frame sum (see _agg).
    const view = this._catView();
    if (view) {
      const d = view.leaf, codes = V.fields[d.field];
      const key = `${d.field}|${d.levels.length}|${d.missingValue}`;
      if (!ix.cat || ix.cat.key !== key || ix.cat.codes !== codes) {
        ix.cat = null;
        if (left > 0) {
          ix.cat = { key, codes, view,
                     layer: timed("cat", () => CELLGRID.catLayer(ix.grid, codes, d.levels.length, d.missingValue ?? 255)) };
        } else pending.push("composition");
      } else ix.cat.view = view;
    } else ix.cat = null;
    // Sections.
    const sec = this._sectionInfo();
    if (sec) {
      const codes = V.fields.section_idx;
      if (!ix.sec || ix.sec.codes !== codes || ix.sec.K !== sec.levels.length) {
        ix.sec = null;
        if (left > 0) {
          ix.sec = { codes, K: sec.levels.length, info: sec,
                     layer: timed("sec", () => CELLGRID.catLayer(ix.grid, codes, sec.levels.length, 65535)) };
        } else pending.push("sections");
      } else ix.sec.info = sec;
    } else ix.sec = null;
    // The composition's reference, per section (_strata): each section's shares
    // of the field. Until it is built the composition waits, rather than show
    // shares against the pooled cells.
    if (ix.cat && ix.sec) {
      const st = ix.strata;
      if (!st || st.codes !== ix.cat.codes || st.secCodes !== ix.sec.codes || st.S !== ix.sec.K) {
        ix.strata = null;
        if (left > 0) {
          const d = ix.cat.view.leaf;
          ix.strata = timed("strata", () => this._buildStrata(ix.grid, ix.cat.codes, d.levels.length,
            d.missingValue ?? 255, ix.sec.codes, ix.sec.K));
        } else pending.push("composition");
      }
    } else ix.strata = null;
    // The paint's values.
    const pv = V.paintValues ? V.paintValues() : null;
    if (pv) {
      if (!ix.paint || ix.paint.desc.values !== pv.values || ix.paint.desc.key !== pv.key
          || ix.paint.desc.lo !== pv.lo || ix.paint.desc.hi !== pv.hi || ix.paint.desc.scale !== pv.scale) {
        ix.paint = null;
        if (left > 0) {
          ix.paint = { desc: pv, layer: timed("paint", () => CELLGRID.contLayer(ix.grid, pv.values,
            { lo: pv.lo, hi: pv.hi, bins: this.PAINT_BINS, scale: pv.scale })) };
        } else pending.push("paint");
      } else ix.paint.desc = pv;
    } else ix.paint = null;
    // Confidence columns (only their medians are shown: no display histogram).
    for (const c of this._confColumns()) {
      const cur = ix.conf.get(c.name);
      if (cur && cur.values === c.values) { cur.col = c; continue; }
      ix.conf.delete(c.name);
      if (left > 0) {
        ix.conf.set(c.name, { values: c.values, col: c,
          layer: timed("conf:" + c.name, () => CELLGRID.contLayer(ix.grid, c.values, { bins: this.CONF_BINS, display: false })) });
      } else pending.push(c.short);
    }
    return pending;
  },

  // One deferred build, in a task queued from the frame that found it
  // missing (a task runs after that frame has been painted).
  _scheduleBuild() {
    if (this._buildTimer) return;
    this._buildTimer = setTimeout(() => {
      this._buildTimer = 0;
      if (!this.active || this._mode() !== "flat") return;
      this._buildMsThisCall = 0;
      try { this._ensureFlatIndex(1); }
      catch (e) { console.error("[lens] index build failed", e); return; }
      if (this._buildMsThisCall) this._lastBuildMs = this._buildMsThisCall;
      this._kick();
    }, 0);
  },

  // ==========================================================================
  // compute (2D)
  // ==========================================================================
  _computeFlat() {
    const V = VIEWER, meta = V.meta;
    const view = V.liveViewPayload();
    this._view = view;
    const pending = this._ensureFlatIndex(meta.n_cells <= this.DEFER_N ? Infinity : 0);
    if (pending.length) this._scheduleBuild();
    const ix = this._ix;
    if (!ix) return { mode: "flat", pending, rect: view.rect, view, n: meta.n_cells, nPlaced: meta.n_cells, cellsInView: null };
    const g = ix.grid;
    const rect = view.rect;
    const res = {
      mode: "flat", pending, rect, view,
      n: meta.n_cells, nPlaced: g.nValid,
      cellsInView: rect ? CELLGRID.countCells(g, rect) : 0,
      grid: { gx: g.gx, gy: g.gy, G: ix.G, layers: ix.layers },
    };
    // Sections.
    let secCounts = null;
    if (ix.sec) {
      secCounts = CELLGRID.countRect(g, ix.sec.layer, rect).counts;
      res.sections = this._sectionsResult(ix.sec, secCounts);
    }
    // Composition, at the level the canvas is painted by, against the shares
    // of the sections in view (each section weighted by its cells in view).
    if (ix.cat && (!ix.sec || ix.strata)) {
      const cv = ix.cat.view;
      const strata = ix.strata ? this._strataOf(ix.strata, cv,
        ix.strata.labLayer ? CELLGRID.countRect(g, ix.strata.labLayer, rect).counts : secCounts) : null;
      res.comp = this._composition(cv,
        this._agg(cv, CELLGRID.countRect(g, ix.cat.layer, rect).counts),
        this._agg(cv, ix.cat.layer.totals), strata);
    }
    // Paint distribution.
    res.paint = this._paintResult(ix.paint ? { desc: ix.paint.desc, view: CELLGRID.contStats(g, ix.paint.layer, rect), layer: ix.paint.layer } : null);
    // Confidence.
    res.conf = [];
    for (const [, c] of ix.conf) res.conf.push({ col: c.col, view: CELLGRID.contStats(g, c.layer, rect), global: c.layer.global });
    // Loupe (hover) and callouts: flat views only.
    if (this.loupe && ix.cat) res.loupe = this._loupeResult(ix, res);
    if (this.callouts && ix.cat && res.comp) res.callouts = this._calloutAnchors(ix, rect, res.comp);
    return res;
  },

  // `view`: the shown level ({field, label, labels, colors, K, group});
  // counts / totals: at that level, K + 1 slots (the last is unlabelled).
  // `strata` (_strataOf), when the cells come from several sections: the
  // reference is then each section's own shares, weighted by its labelled
  // cells in view — expected_k = Σ_s n_s · p_s,k, variance Σ_s n_s · p_s,k ·
  // (1 − p_s,k) — never the share pooled over sections. Without it, the share
  // among every labelled cell.
  _composition(view, counts, totals, strata) {
    const K = view.K;
    let nIn = 0, nAll = 0;
    for (let k = 0; k < K; k++) { nIn += counts[k]; nAll += totals[k]; }
    let E = null, VAR = null;
    if (strata) {
      E = new Float64Array(K); VAR = new Float64Array(K);
      for (let s = 0; s < strata.S; s++) {
        const ns = strata.n[s], Ls = strata.L[s];
        if (!(ns > 0) || !(Ls > 0)) continue;
        for (let k = 0; k < K; k++) {
          const p = strata.T[s * K + k] / Ls;
          E[k] += ns * p;
          VAR[k] += ns * p * (1 - p);
        }
      }
    }
    const rows = [];
    for (let k = 0; k < K; k++) {
      const kIn = counts[k], p = nAll ? totals[k] / nAll : 0;
      const share = nIn ? kIn / nIn : 0;
      let expected, expectedNot, sd, ref;
      if (E) {
        expected = E[k]; expectedNot = nIn - E[k]; sd = Math.sqrt(VAR[k]);
        ref = nIn ? E[k] / nIn : 0;
      } else {
        expected = nIn * p; expectedNot = nIn * (1 - p); sd = Math.sqrt(nIn * p * (1 - p));
        ref = p;
      }
      const valid = expected >= this.MIN_EXPECTED && expectedNot >= this.MIN_EXPECTED;
      const lbl = String(view.labels[k]);
      rows.push({
        k, label: lbl, color: (view.colors && view.colors[lbl]) || null,
        // overall: the share among every labelled cell; ref: the share the
        // reference expects in view (overall, or the sections' shares).
        count: kIn, share, overall: p, ref,
        // −∞ only when the type is absent from a non-empty view; with no
        // labelled cell in view the share itself is 0/0.
        log2: !(nIn > 0 && ref > 0) ? NaN : (kIn > 0 ? Math.log2(share / ref) : -Infinity),
        z: sd > 0 ? (kIn - expected) / sd : NaN,
        valid, expected,
      });
    }
    const order = rows.slice().sort((a, b) => b.count - a.count || b.overall - a.overall);
    const n = this._topN();
    return {
      field: view.field, fieldLabel: view.label, level: view.group ? view.group.k : null, K,
      nIn, nAll, unlabelledIn: counts[K], unlabelledAll: totals[K],
      rows, top: order.slice(0, n), rest: order.slice(n),
    };
  },

  // ---- the reference, per section --------------------------------------------
  // Each section's labelled cells per leaf category, over the cells the layers
  // count (the grid's placed cells; every cell in 3D, `grid` null). When some
  // cells are unlabelled, a layer of the labelled cells' sections as well, so
  // the cells in view are counted per section over the same cells the shares
  // are taken of. Built once per field and composition, from the loaded cells.
  _buildStrata(grid, codes, K, missing, secCodes, S) {
    const T = new Float64Array(S * K);
    const unl = (c) => c === missing || !(c >= 0 && c < K) || c !== (c | 0);
    let unlabelled = false;
    const n = grid ? grid.nValid : codes.length;
    for (let j = 0; j < n; j++) {
      const i = grid ? grid.cells[j] : j;
      const c = codes[i], s = secCodes[i];
      if (unl(c) || !(s < S)) { unlabelled = true; continue; }
      T[s * K + c]++;
    }
    let labLayer = null;
    if (unlabelled && grid) {
      const lab = new Uint16Array(codes.length);
      for (let i = 0; i < codes.length; i++) lab[i] = unl(codes[i]) ? 65535 : secCodes[i];
      labLayer = CELLGRID.catLayer(grid, lab, S, 65535);
    }
    return { codes, secCodes, K, S, T, labLayer, byView: null };
  },

  // The strata at the shown level: per section its labelled cells in view
  // (`n`, from `inView`, S or more slots), in all (`L`), and per shown
  // category (`T`, S × K) — a coarser hierarchy level sums its leaves.
  _strataOf(st, view, inView) {
    const parents = view.group ? view.group.parents : null;
    let bv = st.byView;
    if (!bv || bv.key !== view.key || bv.parents !== parents) {
      const S = st.S, KL = st.K, K = view.K;
      const T = new Float64Array(S * K), L = new Float64Array(S);
      for (let s = 0; s < S; s++) {
        for (let l = 0; l < KL; l++) {
          const v = st.T[s * KL + l];
          if (!v) continue;
          T[s * K + (parents ? parents[l] : l)] += v;
          L[s] += v;
        }
      }
      bv = st.byView = { key: view.key, parents, K, T, L };
    }
    const n = new Float64Array(st.S);
    if (inView) for (let s = 0; s < st.S; s++) n[s] = inView[s] || 0;
    return { S: st.S, K: bv.K, T: bv.T, L: bv.L, n };
  },

  // The expected share of each shown category among `inView` cells (per
  // section, as _strataOf takes them): Σ_s n_s · p_s,k / Σ_s n_s.
  _strataShares(strata) {
    const out = new Float64Array(strata.K);
    let N = 0;
    for (let s = 0; s < strata.S; s++) {
      const ns = strata.n[s], Ls = strata.L[s];
      if (!(ns > 0) || !(Ls > 0)) continue;
      N += ns;
      for (let k = 0; k < strata.K; k++) out[k] += ns * strata.T[s * strata.K + k] / Ls;
    }
    if (N > 0) for (let k = 0; k < strata.K; k++) out[k] /= N;
    return out;
  },

  // ---- how many composition rows ---------------------------------------------
  // A whole number >= 1, or null. What is stored is what was asked for (capped
  // at the field's categories when it was set); a field with fewer shows all.
  _validTopRows(v) {
    const n = Number(v);
    return Number.isInteger(n) && n >= 1 ? n : null;
  },
  _topN() { return this.topRows || this.TOP_ROWS; },
  // Categories of the field on screen, or 0 before the first composition.
  _compK() {
    const c = this._last && this._last.comp;
    return c ? c.K : 0;
  },
  // Any whole number from 1 up (above the field's categories: all of them).
  // Returns the number in force, or false for anything else.
  setTopRows(v) {
    let n = this._validTopRows(v);
    if (!n) return false;
    const K = this._compK();
    if (K) n = Math.min(n, K);
    this.topRows = n;
    STORE.set("lens.topRows", n);
    this._kick();
    return n;
  },

  _sectionsResult(sec, counts) {
    const info = sec.info, out = [];
    for (let k = 0; k < sec.K; k++) {
      if (!counts[k]) continue;
      const s = info.sections[k] || {};
      const cov = [];
      for (const c of info.covDefs) {
        const v = s.covariates ? s.covariates[c.name] : undefined;
        if (v != null && !cov.includes(String(v))) cov.push(String(v));
      }
      out.push({ k, name: String(info.levels[k]), count: counts[k], cov });
    }
    out.sort((a, b) => b.count - a.count);
    return { total: sec.K, inView: out };
  },

  _paintResult(p) {
    if (!p) return { none: true };
    return { desc: p.desc, view: p.view, global: p.layer.global, layer: p.layer };
  },

  // ---- loupe -----------------------------------------------------------------
  _loupeKey() {
    const V = VIEWER;
    return `${V.meta?.name}|${V.geometryMode}|${V.embedName || ""}`;
  },
  // Following the zoom: LOUPE_AUTO_PX on screen, two significant digits.
  _loupeAuto() {
    const ppu = Math.pow(2, VIEWER.viewState?.zoom || 0);
    return this._sig(this.LOUPE_AUTO_PX / ppu, 2);
  },
  _loupePinned() {
    return !!(this._loupeR && this._loupeR.key === this._loupeKey());
  },
  // The radius in data units: the user's, else following the zoom.
  _loupeRadius() {
    return this._loupePinned() ? this._loupeR.r : this._loupeAuto();
  },
  // Any positive, finite value; it pins until reset. Returns false otherwise.
  setLoupeRadius(r) {
    const v = Number(r);
    if (!(v > 0) || !Number.isFinite(v)) return false;
    this._loupeR = { key: this._loupeKey(), r: v };
    this._kick();
    return true;
  },
  resetLoupeRadius() {
    this._loupeR = null;
    this._kick();
  },
  // The slider's log scale over the data's extent.
  _loupeRange() {
    const g = this._ix && this._ix.grid;
    if (!g) return null;
    const span = Math.max(g.maxX - g.minX, g.maxY - g.minY);
    if (!(span > 0)) return null;
    return { lo: span / 20000, hi: span / 2 };
  },
  _sliderToR(v, rng) {
    return rng.lo * Math.pow(rng.hi / rng.lo, Math.max(0, Math.min(this.R_STEPS, v)) / this.R_STEPS);
  },
  _rToSlider(r, rng) {
    const t = Math.log(r / rng.lo) / Math.log(rng.hi / rng.lo);
    return Math.max(0, Math.min(this.R_STEPS, Math.round(t * this.R_STEPS)));
  },
  _loupeResult(ix, res) {
    const r = this._loupeRadius();
    const out = { r, on: false, parked: false };
    const key = this._loupeKey();
    const W = res.view.width, H = res.view.height;
    const h = this._hover;
    let x, y, sx, sy;
    if (h && h.sx != null && h.sy != null) {
      // Re-derive the data point from the SCREEN position each frame, so a pan
      // under a still cursor moves the loupe through the data as it should.
      const xy = VIEWER.unprojectToData(h.sx, h.sy, [W, H]);
      if (!xy) return out;
      x = xy[0]; y = xy[1]; sx = h.sx; sy = h.sy;
      this._loupeAt = { key, x, y };
    } else if (this._loupeAt && this._loupeAt.key === key) {
      // The pointer left the canvas (for the radius slider, say): the loupe
      // stays where it was on the tissue and moves with it.
      x = this._loupeAt.x; y = this._loupeAt.y;
      const s = VIEWER.projectToScreen(x, y, 0, [W, H]);
      if (!s) return out;
      sx = s[0]; sy = s[1]; out.parked = true;
    } else return out;
    out.on = true; out.sx = sx; out.sy = sy; out.x = x; out.y = y;
    const cv = ix.cat.view, lay = ix.cat.layer;
    const counts = this._agg(cv, CELLGRID.countCircle(ix.grid, lay, x, y, r).counts);
    let total = 0;
    const rows = [];
    for (let k = 0; k < cv.K; k++) if (counts[k]) { rows.push({ k, count: counts[k] }); total += counts[k]; }
    rows.sort((a, b) => b.count - a.count);
    out.total = total + counts[cv.K];   // every cell in the circle
    out.labelled = total;               // the shares' denominator, shown as n
    out.rows = rows;
    // Each category's expected share in the circle, from the shares of the
    // sections under it (the composition's reference, per section).
    if (ix.strata) {
      const inCircle = CELLGRID.countCircle(ix.grid, ix.strata.labLayer || ix.sec.layer, x, y, r).counts;
      out.ref = this._strataShares(this._strataOf(ix.strata, cv, inCircle));
    }
    // Nearest cell of each type listed in the composition table — the minimum
    // over its leaves when a coarser level is shown.
    out.nearest = new Map();
    const shown = res.comp ? res.comp.top.map(t => t.k) : [];
    if (shown.length) {
      const leaves = [], owner = [];
      for (const k of shown) for (const l of this._leavesOf(cv, k)) { leaves.push(l); owner.push(k); }
      const d = CELLGRID.nearestByCat(ix.grid, lay, x, y, Int32Array.from(leaves));
      for (let s = 0; s < leaves.length; s++) {
        const k = owner[s];
        if (!(out.nearest.get(k) <= d[s])) out.nearest.set(k, d[s]);
      }
    }
    return out;
  },

  // ---- callouts ---------------------------------------------------------------
  // Which types get a label: valid shares (n·p and n·(1−p) >= 5), z >= 3,
  // >= CALLOUT_MIN_FOLD over-represented, strongest enrichment first, at most
  // CALLOUT_MAX.
  _calloutPicks(comp) {
    const minLog2 = Math.log2(this.CALLOUT_MIN_FOLD);
    return comp.rows
      .filter(r => r.valid && r.z >= this.CALLOUT_Z && r.log2 >= minLog2 && r.count > 0)
      .sort((a, b) => b.log2 - a.log2)
      .slice(0, this.CALLOUT_MAX);
  },
  _calloutAnchors(ix, rect, comp) {
    const pick = this._calloutPicks(comp);
    if (!pick.length || !rect) return [];
    // Anchor: the centroid of the type's in-view cells (over all its leaves
    // at a coarser level), snapped to the nearest cell OF THAT TYPE — the
    // centroid of a ring, a crescent or two separate patches can fall where no
    // such cell is, and a leader line must end on the thing it names. Kept at
    // the centroid if the nearest one is off-view.
    const cv = ix.cat.view, lay = ix.cat.layer;
    const inRect = (x, y) => x >= rect.x0 && x <= rect.x1 && y >= rect.y0 && y <= rect.y1;
    return pick.map((r) => {
      const leaves = this._leavesOf(cv, r.k);
      const cs = CELLGRID.centroids(ix.grid, lay, rect, Array.from(leaves));
      let sx = 0, sy = 0, sn = 0;
      for (const c of cs) if (c.n) { sx += c.n * c.x; sy += c.n * c.y; sn += c.n; }
      if (!sn) return null;
      let x = sx / sn, y = sy / sn;
      const nn = CELLGRID.nearestCellsByCat(ix.grid, lay, x, y, leaves);
      let best = -1;
      for (let s = 0; s < leaves.length; s++) if (nn.cell[s] >= 0 && (best < 0 || nn.dist[s] < nn.dist[best])) best = s;
      if (best >= 0 && inRect(nn.x[best], nn.y[best])) { x = nn.x[best]; y = nn.y[best]; }
      return { row: r, x, y };
    }).filter(a => a && Number.isFinite(a.x) && Number.isFinite(a.y));
  },

  // ==========================================================================
  // compute (3D): projected screen rectangle + slab, O(n)
  // ==========================================================================
  _compute3D() {
    const V = VIEWER, meta = V.meta, n = meta.n_cells;
    const wrap = document.getElementById("viewer-canvas-wrap");
    const W = wrap?.clientWidth || 0, H = wrap?.clientHeight || 0;
    const res = { mode: "3d", n, nPlaced: n, cellsInView: 0, pending: [] };
    const view = V.deck?.props?.views?.[0];
    if (!view || typeof view.makeViewport !== "function" || !W || !H) return res;
    // A viewport for the CURRENT viewState (deck's own lags a frame).
    const vp = view.makeViewport({ width: W, height: H, viewState: V.viewState });
    const M = vp && vp.pixelProjectionMatrix;
    if (!M) return res;
    if (!this._idx3 || this._idx3.length < n) this._idx3 = new Uint32Array(n);
    const idx = this._idx3, P = V.positions;
    const slab = V._anyActiveSlabSelection ? V._anyActiveSlabSelection() : false;
    let m = 0;
    for (let i = 0; i < n; i++) {
      const x = P[3 * i], y = P[3 * i + 1], z = P[3 * i + 2];
      const w = M[3] * x + M[7] * y + M[11] * z + M[15];
      if (!(w > 0)) continue;
      const sx = (M[0] * x + M[4] * y + M[8] * z + M[12]) / w;
      if (!(sx >= 0 && sx <= W)) continue;
      const sy = (M[1] * x + M[5] * y + M[9] * z + M[13]) / w;
      if (!(sy >= 0 && sy <= H)) continue;
      // Between the near and far planes, as the GPU clips.
      const sz = (M[2] * x + M[6] * y + M[10] * z + M[14]) / w;
      if (!(sz >= -1 && sz <= 1)) continue;
      if (slab && !V.isCellInsideActiveSlabSelection(i)) continue;
      idx[m++] = i;
    }
    res.cellsInView = m;
    res.inViewIdx = idx.subarray(0, m);
    // Composition, at the painted level.
    const cv = this._catView();
    if (cv) {
      const d = cv.leaf, codes = V.fields[d.field];
      const K = d.levels.length, missing = d.missingValue ?? 255;
      const key = `${d.field}|${K}|${missing}`;
      if (!this._tot3 || this._tot3.key !== key || this._tot3.codes !== codes) {
        const t = performance.now();
        const all = Uint32Array.from({ length: n }, (_, i) => i);
        this._tot3 = { key, codes, totals: CELLGRID.countIndices(codes, K, missing, all, n) };
        this._buildMsThisCall += performance.now() - t;
      }
      const counts = CELLGRID.countIndices(codes, K, missing, idx, m);
      // The reference per section, as in 2D: each section's shares, weighted
      // by its labelled cells in view.
      let strata = null;
      const sec = this._sectionInfo();
      if (sec) {
        const secCodes = V.fields.section_idx, S = sec.levels.length;
        const st = this._strata3;
        if (!st || st.codes !== codes || st.secCodes !== secCodes || st.S !== S) {
          const t = performance.now();
          this._strata3 = this._buildStrata(null, codes, K, missing, secCodes, S);
          this._buildMsThisCall += performance.now() - t;
        }
        const nSec = new Float64Array(S);
        for (let j = 0; j < m; j++) {
          const i = idx[j], c = codes[i];
          if (c === missing || !(c >= 0 && c < K) || c !== (c | 0)) continue;
          if (secCodes[i] < S) nSec[secCodes[i]]++;
        }
        strata = this._strataOf(this._strata3, cv, nSec);
      }
      res.comp = this._composition(cv, this._agg(cv, counts), this._agg(cv, this._tot3.totals), strata);
    }
    // Paint + confidence, through value-only layers.
    const pv = V.paintValues ? V.paintValues() : null;
    if (pv) {
      if (!this._pv3 || this._pv3.desc.values !== pv.values || this._pv3.desc.key !== pv.key) {
        const t = performance.now();
        this._pv3 = { desc: pv, layer: CELLGRID.valueLayer(pv.values, { lo: pv.lo, hi: pv.hi, bins: this.PAINT_BINS, scale: pv.scale }) };
        this._buildMsThisCall += performance.now() - t;
      }
      res.paint = this._paintResult({ desc: pv, view: CELLGRID.statsIndices(this._pv3.layer, idx, m), layer: this._pv3.layer });
    } else res.paint = this._paintResult(null);
    res.conf = [];
    if (!this._conf3) this._conf3 = new Map();
    for (const c of this._confColumns()) {
      let L = this._conf3.get(c.name);
      if (!L || L.values !== c.values) {
        const t = performance.now();
        L = { values: c.values, layer: CELLGRID.valueLayer(c.values, { bins: this.CONF_BINS }) };
        this._conf3.set(c.name, L);
        this._buildMsThisCall += performance.now() - t;
      }
      res.conf.push({ col: c, view: CELLGRID.statsIndices(L.layer, idx, m), global: L.layer.global });
    }
    return res;
  },

  // ==========================================================================
  // freeze: the cells in view -> the Region panel
  // ==========================================================================
  freeze() {
    const res = this._last;
    const V = VIEWER;
    if (!this.active || !res || typeof POLYGON === "undefined" || !POLYGON.publishSelection) return false;
    let ids = null, geometry = null;
    if (res.mode === "flat" && this._ix && res.rect) {
      ids = CELLGRID.cellsInRect(this._ix.grid, res.rect);
      // The view's rectangle is the selection's shape on the tissue (not on a
      // UMAP), so the server can read an atlas region at full detail.
      if (!V.geometryMode || V.geometryMode === "spatial") {
        const r = res.rect;
        geometry = { kind: "polygon", points: [[r.x0, r.y0], [r.x1, r.y0], [r.x1, r.y1], [r.x0, r.y1]] };
      }
    } else if (res.mode === "3d" && res.inViewIdx) ids = Uint32Array.from(res.inViewIdx).sort();
    if (!ids || !ids.length) {
      if (typeof V.toast === "function") V.toast("No cells in view", "warn");
      return false;
    }
    POLYGON.publishSelection(ids, { source: "lens", geometry });
    if (typeof V.toast === "function") V.toast(`Froze ${this._n(ids.length)} cells`, "ok", 2200);
    return true;
  },

  // ==========================================================================
  // formatting
  // ==========================================================================
  // v to `digits` significant digits, as a number.
  _sig(v, digits) {
    if (!(v > 0) || !Number.isFinite(v)) return 1;
    return Number(v.toPrecision(digits));
  },
  _unit() {
    const V = VIEWER;
    if (V.geometryMode === "embedding") return "";
    return V.meta?.spatial?.units || "";
  },
  _fmtLen(d) {
    if (!Number.isFinite(d)) return "—";
    const u = this._unit();
    let s;
    if (u === "µm" && d >= 1000) return `${this._trim((d / 1000).toPrecision(3))} mm`;
    if (d >= 100) s = d.toFixed(0);
    else if (d >= 10) s = d.toFixed(1).replace(/\.0$/, "");
    else s = this._trim(d.toPrecision(2));
    return u ? `${s} ${u}` : s;
  },
  // The number box: at most four significant digits, no exponent below 1e7.
  _fmtR(r) {
    if (!Number.isFinite(r)) return "";
    return String(Number(r.toPrecision(r >= 1e4 ? 5 : 4)));
  },
  _trim(s) { return String(s).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, ""); },
  // util.js's fmtNum is n.toLocaleString(), which builds a formatter per call —
  // too costly every frame. One cached Intl.NumberFormat gives the same
  // digits and grouping.
  _nf: (typeof Intl !== "undefined" && Intl.NumberFormat) ? new Intl.NumberFormat() : null,
  _n(v) { return this._nf ? this._nf.format(v) : String(v); },
  _fmtPct(p) {
    if (!Number.isFinite(p)) return "—";
    const v = p * 100;
    if (v === 0) return "0%";
    if (v >= 10) return v.toFixed(1) + "%";
    if (v >= 1) return v.toFixed(1) + "%";
    if (v >= 0.1) return v.toFixed(2) + "%";
    return this._trim(v.toPrecision(2)) + "%";
  },
  _fmtSigned(v, digits) {
    if (v === -Infinity) return "−∞";
    if (v === Infinity) return "+∞";
    if (!Number.isFinite(v)) return "—";
    const s = Math.abs(v).toFixed(digits);
    if (Number(s) === 0) return s;
    return (v > 0 ? "+" : "−") + s;
  },
  _fmtZ(z) {
    if (!Number.isFinite(z)) return "—";
    return this._fmtSigned(z, Math.abs(z) >= 10 ? 0 : 1);
  },
  _fmtVal(v) {
    if (!Number.isFinite(v)) return "—";
    if (v === Math.round(v) && Math.abs(v) < 1e6) return String(v);
    const a = Math.abs(v);
    if (a >= 1000) return v.toFixed(0);
    return this._trim(v.toPrecision(3));
  },

  // ==========================================================================
  // panel
  // ==========================================================================
  // Order is priority: in view, the loupe (when on — it is what the hand is
  // driving), the composition, the paint, confidence, sections. Rows have
  // fixed heights so a frame never shifts what is below it.
  _buildPanel() {
    if (this._built) return;
    const panel = document.getElementById("lens-panel");
    if (!panel) return;
    this._built = true;
    const host = panel.querySelector(".lens-content");
    host.innerHTML = `
      <div class="lens-toolbar" role="toolbar" aria-label="Lens">
        <button type="button" class="btn-mini lens-tog" data-lens="callouts" aria-pressed="false"
          title="Label enriched types on the canvas">
          <span class="material-symbols-outlined" aria-hidden="true">label</span><span>Callouts</span></button>
        <button type="button" class="btn-mini lens-tog" data-lens="loupe" aria-pressed="false"
          title="Composition under the cursor">
          <span class="material-symbols-outlined" aria-hidden="true">search</span><span>Loupe</span></button>
        <span class="lens-grow"></span>
        <button type="button" class="btn-mini lens-freeze" title="Send cells in view to Region panel">
          <span class="material-symbols-outlined" aria-hidden="true">ac_unit</span><span>Freeze</span></button>
      </div>
      <div class="lens-body pv-panel-body">
        <p class="lens-state" data-f="state" role="status" hidden></p>
        <section class="lens-sec lens-count" data-sec="count" aria-label="Cells in view">
          <span class="lens-lbl" data-f="countLbl">In view</span>
          <span class="lens-big" data-f="count">—</span>
          <span class="lens-pct" data-f="pct"></span>
          <canvas class="lens-spark" aria-hidden="true"></canvas>
        </section>
        <section class="lens-sec" data-sec="loupe" aria-label="Loupe" hidden>
          <div class="lens-rrow">
            <span class="lens-lbl">Loupe</span>
            <input type="range" class="lens-r-slider" data-f="rSlider" min="0" max="${this.R_STEPS}" step="1" value="0" aria-label="Loupe radius">
            <input type="number" class="lens-r-input" data-f="rInput" min="0" step="any" inputmode="decimal" aria-label="Loupe radius">
            <span class="lens-unit" data-f="rUnit"></span>
            <button type="button" class="lens-r-reset" data-f="rReset" title="Follow zoom" aria-label="Follow zoom" hidden>
              <span class="material-symbols-outlined" aria-hidden="true">restart_alt</span></button>
            <span class="lens-n" data-f="loupeN"></span>
          </div>
          <div class="lens-rows lens-rows-loupe">
            <div class="lens-bars lens-bars-loupe" data-f="loupeBars"></div>
            <p class="lens-empty" data-f="loupeHint">Hover the tissue</p>
          </div>
        </section>
        <section class="lens-sec" data-sec="comp" aria-label="Composition in view">
          <div class="lens-eyebrow lens-comp-head"><span data-f="compTitle"></span>
            <label class="lens-topn" title="Rows to list; past five they scroll">Top
              <input type="number" class="lens-topn-input" data-f="topN" min="1" step="1" inputmode="numeric" aria-label="Rows to list">
              <span data-f="topNOf"></span></label>
            <span class="lens-n" data-f="compN"></span></div>
          <div class="lens-colhead" data-f="colHead" aria-hidden="true">
            <span></span><span></span>
            <span class="lens-ch-bar" title="Bar: in view · tick: its sections' share"><i class="lens-tick-key"></i>all</span>
            <span>%</span><span title="log₂ of in-view ÷ its sections' share">log₂</span>
            <span title="Binomial z against its sections' shares">z</span>
            <span data-f="nearHead" title="Distance from cursor to nearest cell">near</span>
          </div>
          <div class="lens-rows lens-rows-comp" data-f="compRows">
            <div class="lens-bars lens-bars-comp" data-f="compBars"></div>
            <p class="lens-empty" data-f="compEmpty" hidden></p>
          </div>
        </section>
        <section class="lens-sec" data-sec="paint" aria-label="Paint in view" hidden>
          <div class="lens-eyebrow"><span data-f="paintTitle"></span><span class="lens-n" data-f="paintN"></span></div>
          <div data-f="paintBody">
            <canvas class="lens-hist" aria-hidden="true"></canvas>
            <div class="lens-axis"><span data-f="paintLo"></span><span data-f="paintMid"></span><span data-f="paintHi"></span></div>
            <table class="lens-stats">
              <thead><tr><th scope="col"></th><th scope="col">mean</th><th scope="col">median</th><th scope="col">&gt; 0</th></tr></thead>
              <tbody>
                <tr><th scope="row"><i class="lens-key-a"></i>view</th><td data-f="meanV"></td><td data-f="medV"></td><td data-f="posV"></td></tr>
                <tr><th scope="row"><i class="lens-key-b"></i>all</th><td data-f="meanA"></td><td data-f="medA"></td><td data-f="posA"></td></tr>
              </tbody>
            </table>
          </div>
          <p class="lens-empty" data-f="paintEmpty" hidden></p>
        </section>
        <section class="lens-sec lens-conf" data-sec="conf" aria-label="PointillHist confidence" hidden>
          <span class="lens-lbl">Confidence</span>
          <span class="lens-conf-items" data-f="confItems"></span>
        </section>
        <section class="lens-sec" data-sec="sections" aria-label="Sections in view" hidden>
          <div class="lens-eyebrow"><span>Sections</span><span class="lens-n" data-f="secN"></span></div>
          <div class="lens-seclist" data-f="secList"></div>
        </section>
      </div>`;
    const el = {};
    host.querySelectorAll("[data-f]").forEach(n => { el[n.dataset.f] = n; });
    host.querySelectorAll("[data-sec]").forEach(n => { el["sec_" + n.dataset.sec] = n; });
    el.spark = host.querySelector(".lens-spark");
    el.hist = host.querySelector(".lens-hist");
    el.freeze = host.querySelector(".lens-freeze");
    el.togCallouts = host.querySelector('[data-lens="callouts"]');
    el.togLoupe = host.querySelector('[data-lens="loupe"]');
    this._el = el;
    el.togCallouts.addEventListener("click", () => this.setCallouts(!this.callouts));
    el.togLoupe.addEventListener("click", () => this.setLoupe(!this.loupe));
    el.freeze.addEventListener("click", () => this.freeze());
    // Chart sizes, measured when the panel resizes rather than read back on
    // every frame (see LIVECHARTS' `size` option).
    this._sizes = { spark: null, hist: null };
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver(() => {
        this._sizes.spark = [el.spark.clientWidth, el.spark.clientHeight];
        this._sizes.hist = [el.hist.clientWidth, el.hist.clientHeight];
        this._kick();
      });
      ro.observe(el.spark); ro.observe(el.hist);
    }
    // ---- the loupe radius: slider (log) and number box, kept in step -------
    el.rSlider.addEventListener("input", () => {
      const rng = this._loupeRange();
      if (!rng) return;
      const r = this._sliderToR(+el.rSlider.value, rng);
      this.setLoupeRadius(r);
      // The box follows at once, not a frame later (it has no focus now).
      el.rInput.value = this._fmtR(r);
      el.rInput.removeAttribute("aria-invalid");
    });
    el.rInput.addEventListener("input", () => {
      const v = el.rInput.value.trim() === "" ? NaN : Number(el.rInput.value);
      if (this.setLoupeRadius(v)) {
        el.rInput.removeAttribute("aria-invalid");
        const rng = this._loupeRange();
        if (rng) el.rSlider.value = String(this._rToSlider(v, rng));
      } else el.rInput.setAttribute("aria-invalid", "true");
    });
    // Leaving the box: what it says must be the radius in force. A typed
    // value that IS in force stays as typed (123.456, not 123.5).
    const settle = () => {
      el.rInput.removeAttribute("aria-invalid");
      const r = this._loupeRadius();
      if (Number(el.rInput.value) !== r || el.rInput.value.trim() === "") el.rInput.value = this._fmtR(r);
    };
    el.rInput.addEventListener("change", settle);
    el.rInput.addEventListener("blur", settle);
    el.rInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); el.rInput.blur(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); settle(); el.rInput.blur(); }
    });
    el.rReset.addEventListener("click", () => {
      this.resetLoupeRadius();
      el.rInput.value = this._fmtR(this._loupeRadius());
    });
    // ---- composition rows: live while typed, like the radius box -----------
    el.topN.addEventListener("input", () => {
      if (this.setTopRows(el.topN.value.trim() === "" ? NaN : el.topN.value)) el.topN.removeAttribute("aria-invalid");
      else el.topN.setAttribute("aria-invalid", "true");
    });
    // Leaving the box: it shows the number of rows listed (a typed 500 on a
    // 73-type field reads 73).
    const settleN = () => {
      el.topN.removeAttribute("aria-invalid");
      const K = this._compK(), n = K ? Math.min(this._topN(), K) : this._topN();
      if (el.topN.value !== String(n)) el.topN.value = String(n);
    };
    el.topN.addEventListener("change", settleN);
    el.topN.addEventListener("blur", settleN);
    el.topN.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); el.topN.blur(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); settleN(); el.topN.blur(); }
    });
    this._syncToggles();
  },

  setCallouts(on) {
    this.callouts = !!on;
    STORE.set("lens.callouts", this.callouts);
    this._syncToggles();
    this._kick();
  },
  setLoupe(on) {
    this.loupe = !!on;
    STORE.set("lens.loupe", this.loupe);
    if (!this.loupe) this._loupeAt = null;
    this._syncToggles();
    this._kick();
  },
  _syncToggles() {
    const el = this._el;
    if (!el) return;
    el.togCallouts.setAttribute("aria-pressed", String(this.callouts));
    el.togCallouts.classList.toggle("active", this.callouts);
    el.togLoupe.setAttribute("aria-pressed", String(this.loupe));
    el.togLoupe.classList.toggle("active", this.loupe);
  },

  _show(node, on) { if (node && node.hidden === !!on) node.hidden = !on; },
  _text(node, t) { if (node && node.textContent !== t) node.textContent = t; },
  // For text the eyebrow sets in capitals: a protein channel's Greek letter
  // keeps its case (β3-Tubulin, not "Β3-TUBULIN", whose capital beta reads B).
  _capsText(node, t) {
    if (!node || node.textContent === t) return;
    if (typeof capsSafeHTML === "function") node.innerHTML = capsSafeHTML(t);
    else node.textContent = t;
  },
  _title(node, t) {
    if (!node) return;
    if (t) { if (node.title !== t) node.title = t; }
    else if (node.hasAttribute("title")) node.removeAttribute("title");
  },

  _renderPanel(res) {
    const el = this._el;
    const panel = document.getElementById("lens-panel");
    // Minimized to the rail or closed: display is the one signal, and reading
    // it (unlike offsetParent) never forces a layout.
    if (!el || !panel || panel.style.display === "none") return;
    const V = VIEWER;
    const mode = res ? res.mode : "none";
    const flat = mode === "flat", d3 = mode === "3d";
    const usable = flat || d3;
    // One short state instead of the readouts.
    const state = mode === "landscape" ? "Flat view only"
      : mode === "loading" ? "Loading…"
      : mode === "none" ? "No dataset"
      : mode === "error" ? "Unavailable" : "";
    this._text(el.state, state);
    this._show(el.state, !!state);
    this._show(el.sec_count, usable);
    el.togCallouts.disabled = !flat; el.togLoupe.disabled = !flat;
    const noFlat = usable && !flat ? "Needs a flat view" : null;
    this._title(el.togCallouts, noFlat || "Label enriched types on the canvas");
    this._title(el.togLoupe, noFlat || "Composition under the cursor");
    el.freeze.disabled = !usable || !(res.cellsInView > 0);
    this._renderBadge(usable);
    if (!usable) {
      for (const k of ["loupe", "comp", "paint", "conf", "sections"]) this._show(el["sec_" + k], false);
      return;
    }
    this._renderCount(res, d3);
    this._renderLoupe(res);
    this._renderComposition(res);
    this._renderPaint(res);
    this._renderConf(res);
    this._renderSections(res);
    this._mountAdd(panel);
  },

  // "+" (EXPORT_ADD.plot): what is under the lens right now — the composition
  // in view and the paint's numbers as tables, the panel as the picture, the
  // camera as what Open puts back.
  _mountAdd(panel) {
    if (typeof EXPORT_ADD === "undefined" || !panel) return;
    EXPORT_ADD.plot(panel, {
      id: "lens.view", tab: null, label: "what is under the lens", slot: ".analysis-popup-head",
      key: () => { const r = this._last; return (r && r.cellsInView != null && !(r.pending || []).length)
        ? `lens:${VIEWER.meta ? VIEWER.meta.name : ""}:${r.cellsInView}:${r.rect ? JSON.stringify(r.rect) : ""}:${r.paint && !r.paint.none ? r.paint.desc.key : ""}` : null; },
      title: () => { const r = this._last; return `Under the lens · ${r ? this._n(r.cellsInView) : "?"} cells in view`; },
      data: () => {
        const r = this._last, tables = [];
        if (r.comp && r.comp.rows) tables.push({ name: "lens_composition", columns: [r.comp.fieldLabel || r.comp.field || "level", "in_view", "share", "overall", "log2_enrichment", "z"],
          rows: r.comp.rows.map(x => [x.label, x.count, x.share, x.overall, Number.isFinite(x.log2) ? x.log2 : null, Number.isFinite(x.z) ? x.z : null]) });
        if (r.paint && !r.paint.none && r.paint.view && r.paint.view.hist) {
          const d = r.paint.desc, v = r.paint.view, g = r.paint.global, n = v.hist.length;
          const rows = []; for (let i = 0; i < n; i++) rows.push([d.lo + (d.hi - d.lo) * (i + 0.5) / n, v.hist[i], g && g.hist ? g.hist[i] : null]);
          tables.push({ name: "lens_paint_histogram", columns: [d.label || "value", "in_view", "everywhere"], rows });
        }
        return { tables, objects: { lens_snapshot: this.snapshot() } };
      },
      picture: () => panel.querySelector(".lens-body"),
      params: () => { const s = this.snapshot(); return s ? { cells_in_view: s.cellsInView, of: s.n, mode: s.mode, paint: s.paint ? s.paint.key : null, callouts: this.callouts, loupe: this.loupe } : null; },
      state: () => ({ camera: EXPORT_ADD._cameraRecipe(), paint: EXPORT_ADD._paintRecipe(), callouts: !!this.callouts, loupe: !!this.loupe }),
      leave: () => this.setActive(false),
      restore: (st) => {
        if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
        if (typeof this.setCallouts === "function") this.setCallouts(!!st.callouts);
        if (typeof this.setLoupe === "function") this.setLoupe(!!st.loupe);
        this.setActive(true);
      },
    });
  },

  // "sample 25%" in the header while an atlas shows a cell sample.
  _renderBadge(usable) {
    const badge = document.getElementById("lens-sample");
    if (!badge) return;
    const meta = VIEWER.meta;
    const frac = meta && meta.atlas_lod_fraction;
    const on = !!(usable && meta && meta.atlas && Number.isFinite(frac) && frac < 0.9995);
    if (on) {
      const p = frac * 100 >= 10 ? (frac * 100).toFixed(0) : (frac * 100).toPrecision(2);
      this._text(badge, `sample ${p}%`);
      this._title(badge, `Computed on a ${p}% cell sample`);
    }
    if (badge.hidden === on) badge.hidden = !on;
  },

  _renderCount(res, d3) {
    const el = this._el;
    const n = res.n;
    const indexing = res.cellsInView == null;
    this._text(el.count, indexing ? "—" : this._n(res.cellsInView));
    this._text(el.pct, indexing ? "indexing" : this._fmtPct(n ? res.cellsInView / n : 0));
    // Cells with no position in this geometry (no UMAP coordinate) are never
    // in view; the tooltip says how many.
    const unplaced = n - (res.nPlaced == null ? n : res.nPlaced);
    this._title(el.pct, indexing ? null
      : `of ${this._n(n)} cells` + (unplaced > 0 ? ` · ${this._n(unplaced)} unplaced` : ""));
    this._title(el.countLbl, d3 ? "Projected cells inside the slab" : null);
    if (typeof LIVECHARTS !== "undefined") LIVECHARTS.sparkline(el.spark, this._history, { min: 0, size: this._sizes.spark });
  },

  _renderSections(res) {
    const el = this._el;
    const s = res.sections;
    this._show(el.sec_sections, !!s);
    if (!s) return;
    this._text(el.secN, `${s.inView.length} / ${s.total}`);
    const rows = s.inView.slice(0, this.SECTION_ROWS);
    const html = rows.map(r =>
      `<div class="lens-secrow" title="${escapeHtml(r.name)}">` +
      `<span class="lens-secname">${escapeHtml(r.name)}</span>` +
      `<span class="lens-seccov">${escapeHtml(r.cov.slice(0, 2).join(" · "))}</span>` +
      `<span class="lens-seccount">${fmtCells(r.count)}</span></div>`).join("") +
      (!s.inView.length ? `<p class="lens-empty">None in view</p>` : "");
    if (el.secList._html !== html) { el.secList.innerHTML = html; el.secList._html = html; }
  },

  _renderComposition(res) {
    const el = this._el;
    const c = res.comp;
    const waiting = (res.pending || []).some(p => p === "composition" || p === "index");
    this._show(el.sec_comp, !!c || waiting);
    const nearOn = !!(this.loupe && res.mode === "flat");
    el.compBars.classList.toggle("with-near", nearOn);
    el.colHead.classList.toggle("with-near", nearOn);
    this._show(el.nearHead, nearOn);
    if (!c) {
      // Never the previous field's numbers under the new field's name.
      if (waiting) {
        if (typeof LIVECHARTS !== "undefined") LIVECHARTS.bars(el.compBars, []);
        this._text(el.compN, "");
        this._text(el.compEmpty, "Indexing");
        this._show(el.compEmpty, true);
      }
      return;
    }
    this._text(el.compTitle, c.fieldLabel);
    this._text(el.compN, `n ${this._n(c.nIn)}`);
    this._renderTopN(c);
    const loupe = res.loupe && res.loupe.on ? res.loupe : null;
    const maxShare = Math.max(1e-9, ...c.top.map(r => Math.max(r.share, r.ref)));
    const rows = c.top.map(r => {
      const why = r.valid ? null : "Too few cells to test";
      const cells = [
        { text: this._fmtPct(r.share) },
        { text: this._fmtSigned(r.log2, 2), dim: !r.valid, title: why,
          cls: r.valid ? (r.log2 > 0 ? "is-up" : (r.log2 < 0 ? "is-down" : "")) : "" },
        { text: this._fmtZ(r.z), dim: !r.valid, title: why },
      ];
      if (nearOn) {
        const dist = loupe && loupe.nearest ? loupe.nearest.get(r.k) : undefined;
        cells.push({ text: loupe ? this._fmtLen(dist) : "—", cls: "lens-near" });
      }
      return {
        key: r.k, label: r.label, color: r.color || "var(--text-muted)",
        value: r.share / maxShare, ref: r.ref / maxShare, cells, title: r.label,
      };
    });
    if (typeof LIVECHARTS !== "undefined") LIVECHARTS.bars(el.compBars, rows, { ariaLabel: `${c.fieldLabel} in view` });
    this._text(el.compEmpty, "No cells in view");
    this._show(el.compEmpty, !c.nIn);
  },

  // The rows box and its control. The box is TOP_ROWS rows high at most —
  // fewer when fewer are asked for — and a longer list scrolls inside it. The
  // column heads take the same scrollbar gutter as the rows while it scrolls,
  // so the numbers stay under their heads whatever the scrollbar's width.
  _renderTopN(c) {
    const el = this._el;
    const shown = Math.min(this._topN(), c.K);
    if (document.activeElement !== el.topN && el.topN.value !== String(shown)) el.topN.value = String(shown);
    const max = String(c.K);
    if (el.topN.max !== max) el.topN.max = max;
    this._text(el.topNOf, `/ ${c.K}`);
    const box = Math.min(this._topN(), this.TOP_ROWS);
    if (el.sec_comp._rows !== box) { el.sec_comp._rows = box; el.sec_comp.style.setProperty("--lens-comp-rows", String(box)); }
    el.sec_comp.classList.toggle("is-scroll", shown > this.TOP_ROWS);
    // Another field or level starts at its top row.
    const key = `${c.field}|${c.level}|${c.K}`;
    if (el.compRows._key !== key) { el.compRows._key = key; el.compRows.scrollTop = 0; }
  },

  _renderPaint(res) {
    const el = this._el;
    const p = res.paint;
    const waiting = (res.pending || []).some(x => x === "paint" || x === "index");
    const on = waiting || !!(p && !p.none);
    this._show(el.sec_paint, on);
    if (!on) return;
    if (waiting) {
      this._show(el.paintBody, false);
      this._capsText(el.paintTitle, VIEWER.describePaint ? VIEWER.describePaint() : "Paint");
      this._text(el.paintN, "");
      this._text(el.paintEmpty, "Indexing");
      this._show(el.paintEmpty, true);
      return;
    }
    this._show(el.paintBody, true);
    this._show(el.paintEmpty, false);
    const d = p.desc, v = p.view, gl = p.global;
    this._capsText(el.paintTitle, d.unit ? `${d.label} · ${d.unit}` : d.label);
    this._text(el.paintN, `n ${this._n(v.n)}`);
    const small = v.n < this.MIN_N_STATS;
    if (typeof LIVECHARTS !== "undefined") {
      LIVECHARTS.histogram(el.hist, v.hist, gl.hist, { ramp: d.ramp || null, size: this._sizes.hist });
    }
    this._text(el.paintLo, this._fmtVal(d.lo));
    this._text(el.paintMid, d.scale === "log1p" ? "log" : "");
    this._text(el.paintHi, this._fmtVal(d.hi));
    const why = small ? "Too few cells to test" : null;
    const setCell = (node, text, dim) => {
      this._text(node, text);
      node.classList.toggle("is-dim", !!dim);
      this._title(node, dim ? why : null);
    };
    setCell(el.meanV, this._fmtVal(v.mean), small);
    setCell(el.meanA, this._fmtVal(gl.mean), false);
    setCell(el.medV, this._fmtVal(v.median), small);
    setCell(el.medA, this._fmtVal(gl.median), false);
    setCell(el.posV, v.n ? this._fmtPct(v.nPos / v.n) : "—", small);
    setCell(el.posA, gl.n ? this._fmtPct(gl.nPos / gl.n) : "—", false);
  },

  // One line: each column's median in view, then overall.
  _renderConf(res) {
    const el = this._el;
    const list = res.conf || [];
    this._show(el.sec_conf, list.length > 0);
    if (!list.length) return;
    const host = el.confItems;
    if (!host._items) host._items = new Map();
    const keep = new Set();
    for (const c of list) {
      keep.add(c.col.name);
      let it = host._items.get(c.col.name);
      if (!it) {
        it = document.createElement("span");
        it.className = "lens-conf-item";
        it.innerHTML = `<span class="lens-conf-name"></span><b class="lens-conf-v"></b><span class="lens-conf-a"></span>`;
        it._name = it.children[0]; it._v = it.children[1]; it._a = it.children[2];
        host.appendChild(it);
        host._items.set(c.col.name, it);
      }
      const small = c.view.n < this.MIN_N_STATS;
      this._text(it._name, c.col.short);
      this._title(it, `Median in view · overall; ${c.col.better} is surer`);
      this._text(it._v, this._fmtVal(c.view.median));
      it._v.classList.toggle("is-dim", small);
      this._text(it._a, this._fmtVal(c.global.median));
    }
    for (const [k, it] of host._items) if (!keep.has(k)) { it.remove(); host._items.delete(k); }
  },

  _renderLoupe(res) {
    const el = this._el;
    const on = this.loupe && res.mode === "flat" && res.comp;
    this._show(el.sec_loupe, !!on);
    if (!on) return;
    const r = this._loupeRadius();
    const rng = this._loupeRange();
    // Keep the slider and the box on the radius in force (following the zoom,
    // or set). The slider round-trips exactly, so writing it mid-drag is a
    // no-op; the box is never rewritten while it is being typed in.
    if (rng) {
      const s = String(this._rToSlider(r, rng));
      if (el.rSlider.value !== s) el.rSlider.value = s;
    }
    if (document.activeElement !== el.rInput && Number(el.rInput.value) !== r) {
      const t = this._fmtR(r);
      if (el.rInput.value !== t) el.rInput.value = t;
    }
    this._text(el.rUnit, this._unit());
    this._show(el.rReset, this._loupePinned());
    const L = res.loupe;
    const inside = !!(L && L.on);
    this._text(el.loupeHint, !inside ? "Hover the tissue" : L.total ? "Unlabelled only" : "No cells");
    this._show(el.loupeHint, !inside || !L.labelled);
    this._text(el.loupeN, inside ? `n ${this._n(L.labelled)}` : "");
    const c = res.comp;
    const rows = inside ? L.rows.slice(0, this.LOUPE_TOP).map(x => {
      const lvl = c.rows[x.k];
      const share = L.labelled ? x.count / L.labelled : 0;
      return { key: x.k, label: lvl.label, color: lvl.color || "var(--text-muted)", value: share,
               ref: L.ref ? L.ref[x.k] : lvl.ref,
               cells: [{ text: this._fmtPct(share) }, { text: this._n(x.count), cls: "lens-cnt" }], title: lvl.label };
    }) : [];
    if (typeof LIVECHARTS !== "undefined") LIVECHARTS.bars(el.loupeBars, rows, { ariaLabel: "In the loupe" });
  },

  // ==========================================================================
  // canvas overlay: callouts + loupe (SVG, never the cell colour buffer)
  // ==========================================================================
  _svg() {
    let svg = document.getElementById("lens-svg");
    if (svg) return svg;
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return null;
    const NS = "http://www.w3.org/2000/svg";
    svg = document.createElementNS(NS, "svg");
    svg.id = "lens-svg";
    svg.setAttribute("class", "lens-overlay");
    svg.setAttribute("aria-hidden", "true");
    svg.innerHTML = `<g class="lens-callouts"></g><g class="lens-loupe"><circle class="lens-loupe-ring"/>` +
      `<circle class="lens-loupe-dot" r="2"/><text class="lens-loupe-label"></text></g>`;
    wrap.appendChild(svg);
    return svg;
  },
  _clearOverlay() {
    const svg = document.getElementById("lens-svg");
    if (svg) svg.style.display = "none";
  },

  _renderOverlay(res) {
    const svg = this._svg();
    if (!svg) return;
    const flat = res && res.mode === "flat" && res.view;
    svg.style.display = flat ? "" : "none";
    if (!flat) return;
    const W = res.view.width, H = res.view.height;   // read in the compute phase
    // ---- callouts (first: the loupe label keeps to the other side) ----
    const cg = svg.querySelector(".lens-callouts");
    const list = (this.callouts && res.callouts) ? res.callouts : [];
    let side = null;
    if (!list.length) { if (cg._n) { cg.innerHTML = ""; cg._n = 0; } }
    else {
      const items = list.map(a => {
        const s = VIEWER.projectToScreen(a.x, a.y, 0, [W, H]);
        return { a, sx: s ? s[0] : NaN, sy: s ? s[1] : NaN };
      }).filter(it => Number.isFinite(it.sx) && Number.isFinite(it.sy));
      const place = this._placeLabels(items, W, H, res.obstacles || []);
      side = place.side;
      // Leaders and anchors in one layer, every label above all of them, so a
      // label never hides under another callout's line. Rebuilt only when the
      // count changes; attributes are updated in place every frame.
      if (cg._n !== place.length) {
        cg.innerHTML = `<g class="lens-leaders">` + place.map(() =>
          `<g><polyline class="lens-leader"/><circle class="lens-anchor" r="4"/></g>`).join("") +
          `</g><g class="lens-labels">` + place.map(() =>
          `<g><rect class="lens-label-bg" rx="4"/><circle class="lens-label-sw" r="4"/>` +
          `<text class="lens-label-text"></text></g>`).join("") + `</g>`;
        cg._n = place.length;
      }
      place.forEach((p, i) => {
        const [leader, anchor] = cg.children[0].children[i].children;
        const [bg, sw, text] = cg.children[1].children[i].children;
        const color = p.it.a.row.color || "var(--text-muted)";
        leader.setAttribute("points", `${p.it.sx},${p.it.sy} ${p.elbowX},${p.ly} ${p.edgeX},${p.ly}`);
        anchor.setAttribute("cx", p.it.sx); anchor.setAttribute("cy", p.it.sy);
        anchor.style.fill = color;
        bg.setAttribute("x", p.lx); bg.setAttribute("y", p.ly - p.h / 2);
        bg.setAttribute("width", p.w); bg.setAttribute("height", p.h);
        sw.setAttribute("cx", p.lx + 10); sw.setAttribute("cy", p.ly);
        sw.style.fill = color;
        text.setAttribute("x", p.lx + 20); text.setAttribute("y", p.ly + 4);
        if (text.textContent !== p.text) text.textContent = p.text;
      });
    }
    // ---- loupe ----
    const lg = svg.querySelector(".lens-loupe");
    const L = res.loupe;
    if (this.loupe && L && L.on) {
      const ppu = Math.pow(2, VIEWER.viewState?.zoom || 0);
      const rpx = L.r * ppu;
      lg.style.display = "";
      lg.classList.toggle("is-parked", !!L.parked);
      const ring = lg.children[0], dot = lg.children[1], label = lg.children[2];
      ring.setAttribute("cx", L.sx); ring.setAttribute("cy", L.sy); ring.setAttribute("r", Math.max(0.5, rpx));
      dot.setAttribute("cx", L.sx); dot.setAttribute("cy", L.sy);
      // Opposite the callout column, so the two never sit on each other.
      const left = side === "right" ? true : side === "left" ? false : L.sx > W - 140;
      const off = rpx * 0.7071 + 6;
      const lx = left ? L.sx - off : L.sx + off, ly = Math.max(12, L.sy - off);
      label.setAttribute("x", Math.max(4, Math.min(W - 4, lx))); label.setAttribute("y", ly);
      label.setAttribute("text-anchor", left ? "end" : "start");
      const t = `${this._fmtLen(L.r)} · n ${this._n(L.labelled)}`;
      if (label.textContent !== t) label.textContent = t;
    } else lg.style.display = "none";
  },

  // Labels stack along ONE side edge — the one whose edge strip holds fewer
  // cells, asked of the grid in O(1) per side, so they cover as little data as
  // the view allows — sorted by their anchors' height, without overlap, and
  // clear of the canvas's own chrome (scale bar, minimap, style box, inset).
  _readObstacles() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return [];
    const wr = wrap.getBoundingClientRect();
    const out = [];
    for (const id of ["scale-bar", "scale-bar-3d", "minimap-container", "scatter-control", "embed-inset"]) {
      const o = document.getElementById(id);
      if (!o) continue;
      const r = o.getBoundingClientRect();
      if (r.width && r.height) out.push({ x0: r.left - wr.left, x1: r.right - wr.left, y0: r.top - wr.top, y1: r.bottom - wr.top });
    }
    return out;
  },

  _placeLabels(items, W, H, obstacles) {
    const CHAR = 6.6, PAD = 28, LH = 22, GAP = 6, MARGIN = 12;
    const labels = items.map(it => {
      const r = it.a.row;
      // The numbers always show; a long name is shortened to fit 45% of the
      // canvas rather than run past its box (a narrow canvas at 1280 px).
      const tail = `  ${(Math.pow(2, r.log2)).toFixed(r.log2 >= 3.32 ? 0 : 1)}×  ${this._fmtPct(r.share)}`;
      const maxChars = Math.max(4, Math.floor((W * 0.45 - PAD) / CHAR) - tail.length);
      const name = r.label.length > maxChars ? r.label.slice(0, maxChars - 1) + "…" : r.label;
      const text = name + tail;
      return { it, text, w: text.length * CHAR + PAD, h: LH };
    });
    const stripW = Math.max(...labels.map(l => l.w), 0) + 2 * MARGIN;
    const cellsIn = (sx0, sx1) => {
      const g = this._ix && this._ix.grid;
      if (!g) return 0;
      const a = VIEWER.unprojectToData(sx0, 0, [W, H]), b = VIEWER.unprojectToData(sx1, H, [W, H]);
      return CELLGRID.countCells(g, { x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]),
                                      y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) });
    };
    const nL = cellsIn(0, stripW), nR = cellsIn(W - stripW, W);
    const meanX = labels.reduce((s, l) => s + l.it.sx, 0) / Math.max(1, labels.length);
    const pick = nL < nR ? "left" : nR < nL ? "right" : (meanX < W / 2 ? "left" : "right");
    const out = [];
    let y = MARGIN + LH / 2;
    for (const p of labels.sort((a, b) => a.it.sy - b.it.sy)) {
      p.lx = pick === "left" ? MARGIN : W - MARGIN - p.w;
      let ly = Math.max(y, Math.min(H - MARGIN - LH / 2, p.it.sy));
      // Step past any chrome this label would sit on.
      for (let guard = 0; guard < 8; guard++) {
        const hit = obstacles.find(o => p.lx < o.x1 && p.lx + p.w > o.x0 && ly - LH / 2 < o.y1 && ly + LH / 2 > o.y0);
        if (!hit) break;
        ly = (hit.y1 + LH / 2 + GAP <= H - MARGIN) ? hit.y1 + LH / 2 + GAP : hit.y0 - LH / 2 - GAP;
      }
      p.ly = ly;
      y = ly + LH + GAP;
      p.edgeX = pick === "left" ? p.lx + p.w : p.lx;
      p.elbowX = pick === "left" ? p.edgeX + 14 : p.edgeX - 14;
      out.push(p);
    }
    out.side = pick;
    return out;
  },

  // For the Assistant: the last computed state, without DOM.
  snapshot() {
    const r = this._last;
    if (!r) return null;
    return {
      mode: r.mode, cellsInView: r.cellsInView, n: r.n, rect: r.rect || null,
      comp: r.comp ? { field: r.comp.field, label: r.comp.fieldLabel, level: r.comp.level, nIn: r.comp.nIn,
                       labels: r.comp.rows.map(x => x.label), counts: r.comp.rows.map(x => x.count),
                       listed: r.comp.top.length } : null,
      paint: r.paint && !r.paint.none ? { key: r.paint.desc.key, n: r.paint.view.n, median: r.paint.view.median,
                                          mean: r.paint.view.mean, nPos: r.paint.view.nPos } : null,
      conf: (r.conf || []).map(c => ({ name: c.col.name, n: c.view.n, median: c.view.median, global: c.global.median })),
      sections: r.sections ? r.sections.inView.map(s => ({ name: s.name, count: s.count })) : null,
      callouts: (r.callouts || []).map(c => c.row.label),
      loupe: r.loupe && r.loupe.on ? { r: r.loupe.r, total: r.loupe.total, labelled: r.loupe.labelled, x: r.loupe.x, y: r.loupe.y,
                                       parked: r.loupe.parked, labels: r.loupe.rows.map(x => r.comp.rows[x.k].label),
                                       counts: r.loupe.rows.map(x => x.count) } : null,
      pending: r.pending || [],
      perf: { last: this._perf.last, frames: this._perf.n },
    };
  },
};

if (typeof window !== "undefined") window.LENS = LENS;
