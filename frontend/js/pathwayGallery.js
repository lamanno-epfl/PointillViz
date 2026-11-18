// PointillViz — Pathway Gallery: a full-screen overlay showing the built-in
// pathways (the 50 MSigDB Hallmarks, by process category) and My Pathways as
// small spatial previews, colored by the SAME scoring/coloring pipeline the
// primary Pathways tab already uses. This module never reimplements pathway
// scoring or defines a second pathway library — it reuses:
//   - getPathwayGroups (tabs.js) for categories/pathway definitions, in the
//     dataset's pathway species;
//   - the Pathways tab's own _computeModuleScore(geneList, ctx) for scoring
//     (found via TABS.built, the same object clicking a pathway row + Score
//     already uses — see tabs.js's Pathways tab);
//   - the shared `icefire` diverging colormap from colors.js, on the colour
//     scale the tab uses too (PATHWAY_COLOR: ±1, or each map's own maxAbs).
//
// Candidate population + its projected layout are computed ONCE per
// (dataset, population mode) — never per pathway — and shared by every
// card's canvas draw. Cell VISIBILITY for "Current visible cells" comes
// straight from VIEWER._lastColors' alpha channel (alpha>0), the same
// "inherited for free" pattern the 3D Box/Sections features already use for
// respecting slabs + categorical-focus dimming-to-zero, so this module never
// duplicates that filtering logic either.
//
// The main viewer is never touched: no camera/viewState change, no
// VIEWER.pathway/paintFn mutation, no filter mutation — previews are drawn
// on their OWN small <canvas> elements from data read out of VIEWER, nothing
// written back until the user actually clicks a card (which then goes
// through the tab's OWN existing Score button, not a shortcut).
const PATHWAY_GALLERY = {
  // Preview budget. Every candidate cell is drawn: a preview is the mean
  // score per device pixel (see _drawCard), so a plate shows the tissue as it
  // is, not a sprinkle of dots. Only an atlas above this size is thinned, to
  // a deterministic reservoir sample of exactly this many cells (see
  // _deterministicSample): that bounds the one-off projection and every
  // card's pass, and a million cells already cover a plate solidly.
  MAX_PREVIEW_CELLS: 1000000,
  // The tissue's margin inside its plate, as a fraction of the plate's short
  // side. The plate's edge is an inset shadow painted UNDER the canvas
  // (pathwayGallery.css), so this transparent margin is also what shows it.
  PREVIEW_PAD: 0.05,
  // How far beyond the visible list a card counts as near: the observer
  // scores cards this far off screen, and _redrawCards redraws them.
  NEAR_PX: 400,
  // While the expression matrix is still cold, ONE card computes at a time:
  // it is the card that pays for the load (PATHWAY_GENES.ensure), and letting
  // three cards race there just triples the score-side allocations for no
  // gain. Once the store is warm every score is pure CPU off shared memory,
  // so the queue widens.
  MAX_CONCURRENT: 3,
  MAX_CONCURRENT_WARM: 6,
  // The words a reader sees for a pathway's source tag (the hover line).
  // Every built-in is an MSigDB Hallmark (pathways.js).
  SOURCE_LABEL: { hallmark: "MSigDB Hallmark" },
  // A user's own pathways say whose they are instead (see _sourceLabel): a
  // typed list, a modified copy, or a Reactome / GO pathway saved as it was.
  MINE_LABEL: { manual: "Custom", modified_builtin: "Modified", reactome: "Reactome", go: "GO" },

  _open: false,
  _wired: false,
  _datasetName: null,
  populationMode: "visible", // "visible" | "all"
  // { indices, sx, sy, bounds, total, aspect, spacing, layout } for the
  // CURRENT dataset+mode; `layout` is the per-plate-size one (_layoutFor).
  _population: null,
  _pathwayById: new Map(),
  _categoryById: new Map(), // pathway id -> the group its card sits in
  _observer: null,
  _unsubProgress: null,  // PATHWAY_GENES.onProgress unsubscribe, while open
  // Header filters. Purely a VIEW over the cards that are already built: no
  // card is ever removed or rebuilt by filtering, so cached scores and drawn
  // canvases survive every keystroke, and a card revealed by clearing a filter
  // is scored on demand by the same IntersectionObserver as always.
  _filter: { q: "", category: "" },
  // Category names currently collapsed by the user. Absence = expanded
  // (all categories default open). Persists across population-mode rebuilds
  // and across close/reopen within the same dataset; cleared only on
  // dataset switch (resetForDatasetSwitch), alongside the score cache.
  _categoryCollapsed: new Set(),
  _hoverCard: null,        // the one card showing its details (_setHoverCard)
  _returnFocus: null,      // what had the focus before open(); close() gives it back
  _lastPointerType: null,  // of the last pointerdown on a card: a tap is not a click
  // What each canvas shows now: {entry, layout}. A card already showing its
  // score at its current size is not drawn again (see _drawCard).
  _drawn: new WeakMap(),
  _buf: null,              // draw buffers for the current plate size (_drawBuffers)
  _lut: null,              // icefire as whole RGBA pixels (_icefireLut)

  // score/result cache, keyed by "<dataset>::<pathwayId>" so reopening the
  // gallery or switching population modes within the same dataset never
  // recomputes an already-seen pathway. The population mode is deliberately
  // NOT part of the key: a score is the full per-cell array either way (the
  // mode only picks which cells a preview DRAWS), so a toggle neither throws
  // away a score in flight nor recomputes a card.
  // Cleared only on dataset switch (resetForDatasetSwitch) — NOT on close,
  // since "reuse cached results" applies across reopen too.
  _cache: new Map(),
  _inFlight: new Set(),  // cache keys queued or being computed — avoids duplicate work
  _bulk: null,           // { done, total, cancelled } while scoreAll() runs
  _queue: [],            // [{key, def}] waiting for a free concurrency slot
  _activeCount: 0,
  _runGen: 0,            // bumped by resetForDatasetSwitch; older runs release nothing

  // ---- vector/math helpers ---------------------------------------------

  // Deterministic (seeded, NOT Math.random()) single-pass reservoir sample —
  // a uniform sample of exactly `maxSize` indices from `indices` regardless
  // of any spatial/order bias in the input, so the sample's spatial extent
  // stays representative of the full population. Same fixed seed every call
  // -> identical sample for a given input, reused across every pathway card.
  _deterministicSample(indices, maxSize) {
    if (indices.length <= maxSize) return indices;
    let seed = 0x9e3779b1;
    const rng = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xFFFFFFFF; };
    const reservoir = indices.slice(0, maxSize);
    for (let i = maxSize; i < indices.length; i++) {
      const j = Math.floor(rng() * (i + 1));
      if (j < maxSize) reservoir[j] = indices[i];
    }
    return reservoir;
  },

  // Candidate population + CURRENT camera-projected 2D positions — computed
  // ONCE per (dataset, mode), shared by every card.
  // "visible" mode reads VIEWER._lastColors' alpha channel directly (the
  // same buffer/rule slab visibility + categorical-focus dimming-to-zero
  // already produce) — never a second visibility computation. "all" mode
  // only requires finite coordinates. Neither mode mutates VIEWER state.
  _buildPopulation(mode) {
    if (!VIEWER.fields || !VIEWER.fields.x || !VIEWER.fields.y || !VIEWER.meta) return null;
    const n = VIEWER.meta.n_cells;
    const fx = VIEWER.fields.x, fy = VIEWER.fields.y, fz = VIEWER.fields.z;
    const colors = mode === "visible" ? VIEWER._lastColors : null;
    // Typed, not an array: at atlas scale this list holds millions of indices.
    const candidates = new Int32Array(n);
    let total = 0;
    for (let i = 0; i < n; i++) {
      const x = fx[i], y = fy[i], z = fz ? fz[i] : 0;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      if (colors && colors[i * 4 + 3] === 0) continue;
      candidates[total++] = i;
    }
    const sampled = this._deterministicSample(candidates.subarray(0, total), this.MAX_PREVIEW_CELLS);
    // Projected through the CURRENT camera (VIEWER.projectToScreen) exactly
    // once here — every card reuses this SAME projected layout, satisfying
    // "use the current spatial projection and orientation" without any
    // card computing its own projection, and without ever touching
    // VIEWER.viewState/deck itself.
    // The viewer's size is read ONCE and handed to every call: in 2D,
    // projectToScreen otherwise measures #viewer-canvas-wrap for each point,
    // which at a million cells is most of the cost of opening the gallery.
    // The fallback is projectToScreen's own, so the projection is unchanged.
    const wrap = document.getElementById("viewer-canvas-wrap");
    const dims = [(wrap && wrap.clientWidth) || 800, (wrap && wrap.clientHeight) || 600];
    const m0 = sampled.length;
    let indices = new Int32Array(m0), sx = new Float32Array(m0), sy = new Float32Array(m0);
    let m = 0, minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let k = 0; k < m0; k++) {
      const i = sampled[k];
      const p = VIEWER.projectToScreen(fx[i], fy[i], fz ? fz[i] : 0, dims);
      if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
      indices[m] = i; sx[m] = p[0]; sy[m] = p[1];
      // Bounds from the STORED (f32) positions, so every cell lies inside them.
      const x = sx[m], y = sy[m];
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      m++;
    }
    if (m < m0) { indices = indices.slice(0, m); sx = sx.slice(0, m); sy = sy.slice(0, m); }
    if (!m) minX = maxX = minY = maxY = 0;
    const bounds = { minX, maxX, minY, maxY };
    // The previews' shape follows the DATA, not the grid column: every card
    // draws the same projected layout, so one aspect ratio describes all of
    // them. Clamped so a very elongated section still yields a card-shaped
    // frame rather than a letterbox slot.
    const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
    const aspect = Math.min(1.8, Math.max(0.62, spanX / spanY));
    return { indices, sx, sy, bounds, total, aspect,
             spacing: this._estimateSpacing(sx, sy, bounds), layout: null };
  },

  // The typical distance between neighbouring cells, in projected screen
  // units: the area the tissue really covers (an occupancy grid over
  // the bounds) shared out among its cells. _layoutFor turns it into each
  // cell's footprint on a plate, so a plate is solid tissue at any size —
  // neither a sprinkle of dots nor a blur.
  _estimateSpacing(sx, sy, bounds) {
    const m = sx.length;
    if (!m) return 1;
    // The grid has about four cells per square: much finer and a small
    // section's cells fall into separate squares, so the "area" counts cells
    // rather than tissue and the spacing comes out too small.
    const G = Math.max(16, Math.min(256, Math.floor(Math.sqrt(m / 4))));
    const spanX = (bounds.maxX - bounds.minX) || 1, spanY = (bounds.maxY - bounds.minY) || 1;
    const occ = new Uint8Array(G * G);
    for (let k = 0; k < m; k++) {
      const gx = Math.min(G - 1, Math.floor((sx[k] - bounds.minX) / spanX * G));
      const gy = Math.min(G - 1, Math.floor((sy[k] - bounds.minY) / spanY * G));
      occ[gy * G + gx] = 1;
    }
    let occupied = 0;
    for (let j = 0; j < occ.length; j++) occupied += occ[j];
    return Math.sqrt(occupied * (spanX / G) * (spanY / G) / m);
  },

  // Bind the score cache to the OPEN dataset. Kept apart from open() so that
  // scoreAll() below can bind without the modal.
  // An atlas keeps its name across compositions while its cells change, so the
  // composition version is part of the identity: a score still running for
  // the previous composition can never land in the new one's cache.
  _bindDataset() {
    if (!VIEWER || !VIEWER.meta) return false;
    const m = VIEWER.meta;
    // The pathway species is part of the key: a Hallmark's genes differ
    // between human and mouse, so a species switch is a new set of scores.
    const sp = (typeof pathwaySpecies === "function") ? pathwaySpecies() : "";
    const key = (m.atlas_version != null ? `${m.name}@${m.atlas_version}` : m.name) + `#${sp}`;
    if (this._datasetName !== key) {
      this._cache.clear();
      this._datasetName = key;
    }
    return true;
  },

  // ---- scoring every pathway, without the modal ---------------------------
  // WHY THIS EXISTS. Opening the gallery does not LOAD scores — it COMPUTES
  // them: the cards that scroll into view are handed to the IntersectionObserver
  // and scored one by one (see _requestCard). Nothing about a score is
  // persisted, so after a reload there is nothing to load anywhere. The only
  // way to have twenty scores again is to compute twenty scores again, and
  // that must be reachable without the modal.
  //
  // Same _computeModuleScore, same cache, same register, same dataset key as
  // the cards use. There is no second implementation and no second store — the
  // only difference is the pacing: one pathway after another rather than the
  // cards' queue. A card that happens to be on screen is painted all the same.
  //
  // NEVER AUTOMATIC. This is a long, explicit, cancellable job; it runs when a
  // user asks for it and reports progress while it does.
  async scoreAll(opts) {
    const o = opts || {};
    if (this._bulk) return this._bulk;                    // one run at a time
    if (!this._bindDataset()) return { done: 0, total: 0, cancelled: false };
    const ctx = this._storeCtx();
    const tab = (typeof TABS !== "undefined") ? TABS.built?.find(t => t.id === "pathways")?.mod : null;
    if (!ctx || !tab || typeof tab._computeModuleScore !== "function") {
      return { done: 0, total: 0, cancelled: false };
    }
    const dsKey = VIEWER.meta.name;
    const groups = (typeof getPathwayGroups === "function") ? getPathwayGroups(dsKey) : {};
    const defs = [];
    for (const g of Object.keys(groups)) {
      for (const d of (groups[g] || [])) if (d && d.id && (d.genes || []).length) defs.push(d);
    }
    // Already-registered pathways are skipped: recomputing a score that is
    // already in the shared register would spend real time to arrive at the
    // same numbers.
    const todo = defs.filter(d => !(typeof PATHWAY_SCORES !== "undefined" && PATHWAY_SCORES.has(d.id)));
    const state = { done: 0, total: todo.length, cancelled: false, skipped: defs.length - todo.length,
                    failed: 0, error: null };
    this._bulk = state;
    try {
      for (const def of todo) {
        if (state.cancelled) break;
        if (!VIEWER.meta || VIEWER.meta.name !== dsKey) { state.cancelled = true; break; }
        if (typeof o.onProgress === "function") o.onProgress(state.done, state.total, def.name || def.id);
        const r = await this._computeCardScore(def, this._cacheKey(def.id));
        if (r && r.error) { state.failed++; if (!state.error) state.error = r.error; }
        state.done++;
        // Breathe between pathways: a hundred scores back to back would freeze
        // the tab, including the progress line that is meant to be reporting.
        await new Promise(r => setTimeout(r, 0));
      }
    } finally {
      this._bulk = null;
    }
    if (typeof o.onProgress === "function") o.onProgress(state.done, state.total, null);
    // A pathway that could not be scored (a gene that would not download, even
    // after its retries) is not in the register, and says so here once for the
    // whole run rather than passing for done. Not for a dataset that is gone.
    if (state.failed && VIEWER.meta && VIEWER.meta.name === dsKey && typeof toast === "function") {
      const msg = (state.error && state.error.message) || String(state.error);
      toast(`${state.failed} pathway${state.failed === 1 ? "" : "s"} could not be calculated: ${msg}`, "err");
    }
    return state;
  },

  cancelScoreAll() { if (this._bulk) this._bulk.cancelled = true; },
  isScoringAll() { return !!this._bulk; },

  // ---- score computation (cached, concurrency-limited, cancellable) -----

  _cacheKey(pathwayId) {
    return `${this._datasetName}::${pathwayId}`;
  },

  // The queue holds pathways, not card elements: a result is painted onto
  // whichever card shows that pathway WHEN it finishes (_paintPathway), so a
  // rebuild, a reopen or a population toggle never strands a score that is
  // already running, and never makes it run twice.
  _enqueue(key, pathwayDef) {
    if (this._cache.has(key) || this._inFlight.has(key)) return;
    this._inFlight.add(key);
    this._queue.push({ key, def: pathwayDef });
    this._pump();
  },

  // A card that scrolled out of view before its turn came is taken out of
  // the queue; the observer asks for it again if it comes back. Otherwise a
  // fast scroll queues every card it passes, and the cards the user stopped
  // on wait behind all of them.
  _dequeue(key) {
    const i = this._queue.findIndex(q => q.key === key);
    if (i < 0) return;
    this._queue.splice(i, 1);
    this._inFlight.delete(key);
  },

  // Forget every score that has not STARTED. The cards that asked for them are
  // being discarded or hidden, and the observer re-asks for whatever is on
  // screen afterwards. Scores already running are left to finish: their result
  // is cached and painted onto the live card by pathway id.
  _dropPending() {
    for (const q of this._queue) this._inFlight.delete(q.key);
    this._queue = [];
  },

  _concurrency() {
    const G = typeof PATHWAY_GENES !== "undefined" ? PATHWAY_GENES : null;
    if (!G) return this.MAX_CONCURRENT;
    if (G.isWarm()) return this.MAX_CONCURRENT_WARM;
    // Cold, but one shared download is about to make everything resident:
    // let a single card pay for it rather than three racing to the same wait.
    // Where the matrix CANNOT be held resident (a composition over the
    // store's budget, or a load that kept failing) there is no shared load to
    // wait for, so keep MAX_CONCURRENT — those cards are genuinely I/O bound
    // and overlap usefully.
    return G.canHoldResident(this._storeCtx()) ? 1 : this.MAX_CONCURRENT;
  },

  _storeCtx() {
    return (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
  },

  _pump() {
    while (this._activeCount < this._concurrency() && this._queue.length) {
      const { key, def } = this._queue.shift();
      const run = () => this._computeCardScore(def, key);
      const gen = this._runGen;
      this._activeCount++;
      // Start on a fresh task rather than inside this microtask chain. Off a
      // warm store a score is straight-line CPU, and awaiting them resolves
      // through microtasks only — a long chain of scores would drain without
      // ever letting the modal paint, scroll, or close.
      setTimeout(() => {
        run().finally(() => {
          // A dataset switch zeroed the count while this ran; releasing a
          // slot it no longer holds would let one card too many run.
          if (gen !== this._runGen) return;
          this._activeCount--;
          // The first card to finish is usually the one that warmed the store,
          // so re-pumping here is what widens the queue for everyone else.
          this._pump();
        });
      }, 0);
    }
  },

  async _computeCardScore(pathwayDef, key) {
    // Already scored — by an earlier run of this card, or by scoreAll() while
    // it waited in the queue. Paint it instead of computing it again.
    const done = this._cache.get(key);
    if (done) { this._inFlight.delete(key); this._paintPathway(pathwayDef.id, done); return; }
    this._inFlight.add(key);
    try {
      const ctx = VIEWER._ctx();
      const pathwaysTab = typeof TABS !== "undefined" ? TABS.built?.find(t => t.id === "pathways")?.mod : null;
      if (!pathwaysTab || typeof pathwaysTab._computeModuleScore !== "function") {
        this._inFlight.delete(key);
        return;
      }
      // THE existing scoring implementation — never reimplemented here.
      const result = await pathwaysTab._computeModuleScore(pathwayDef.genes || [], ctx);
      this._inFlight.delete(key);
      // Keyed on (dataset, pathway) — so if that key is still the current one,
      // this result is still exactly right no matter how many times the
      // gallery was closed, reopened or switched population while it ran. The
      // key IS the staleness test: a run whose dataset (or atlas composition)
      // switched no longer matches and is dropped, and nothing else can make a
      // completed score wrong.
      if (key !== this._cacheKey(pathwayDef.id)) return;
      // `used` is kept for the hover line: "N of M genes measured".
      const entry = (!result.used || !result.used.length)
        ? { status: "unavailable" }
        : { status: "done", values: result.values, maxAbs: result.maxAbs || 1, used: result.used };
      this._cache.set(key, entry);
      // Same shared register the Pathways tab writes to. Identity is
      // unambiguous here — the card IS the pathway — so no gene-list check is
      // needed. The population mode is deliberately not carried across: the
      // stored values are the full per-cell array in either mode, and the
      // register is keyed by pathway id, so scoring the same pathway in both
      // modes updates one entry instead of creating two.
      if (entry.status === "done" && typeof PATHWAY_SCORES !== "undefined") {
        PATHWAY_SCORES.register({
          id: pathwayDef.id, name: pathwayDef.name || pathwayDef.id,
          source: pathwayDef.source || null,
          definedGenes: pathwayDef.genes || null,
          // Genes some section did not measure were left out of the score
          // (see the Pathways tab's _computeModuleScore): missing from it too.
          usedGenes: result.used, missingGenes: result.missing.concat(result.unmeasured || []),
          values: result.values, maxAbs: result.maxAbs,
          origin: PATHWAY_SCORES.ORIGIN_GALLERY,
        });
      }
      this._paintPathway(pathwayDef.id, entry);
    } catch (e) {
      // Nothing cached, the key released: the card says it could not be
      // calculated (the cause on hover), and asking again tries again.
      this._inFlight.delete(key);
      const message = (e && e.message) || String(e);
      if (key === this._cacheKey(pathwayDef.id)) this._paintPathway(pathwayDef.id, { status: "error", message });
      return { error: e };
    }
  },

  // Paint a finished result onto the card that shows this pathway NOW. The
  // card that asked for it may have been replaced by a rebuild (population
  // switch, reopen) while the score ran; the RESULT is still valid for its
  // cache key, so it goes to the live card carrying the same pathway id rather
  // than being dropped and leaving that card on "Loading…". No live card (the
  // gallery is closed) is fine: the cache holds the result for the next open.
  _paintPathway(pathwayId, entry) {
    if (!this._open || typeof document === "undefined") return;
    const live = document.querySelector(
      `#pathway-gallery-body .pg-card[data-pathway-id="${CSS.escape(pathwayId)}"]`);
    if (live) this._applyResultToCard(live, entry);
  },

  // The status sits in the middle of the plate while there is no map:
  // "Loading…", then empty once drawn, or why there is no map.
  _applyResultToCard(cardEl, entry) {
    if (!cardEl || !cardEl.isConnected) return;
    const canvas = cardEl.querySelector(".pg-card-canvas");
    const status = cardEl.querySelector(".pg-card-status");
    if (status) status.title = entry.status === "error" && entry.message ? entry.message : "";
    if (entry.status === "done") {
      if (status) status.textContent = "";
      if (canvas) this._drawCard(canvas, entry);
      this._mountAdd(cardEl);
    } else if (entry.status === "unavailable") {
      if (status) status.textContent = "Unavailable — no genes in this dataset";
    } else {
      if (status) status.textContent = "Could not be calculated";
    }
    // The described card reads its line from the cache: say the new count now.
    if (cardEl === this._hoverCard) { this._clearHoverCard(); this._setHoverCard(cardEl); }
  },

  // The canvas's pixels per CSS pixel. Capped at 2: beyond that the
  // per-pixel pass quadruples for no visible gain on a preview.
  _canvasDpr() {
    return Math.min(window.devicePixelRatio || 1, 2);
  },

  // Match the backing store to the element's REAL laid-out box, in device
  // pixels: a fixed buffer stretched by CSS to the grid column's width would
  // scale the tissue non-uniformly and resample it at whatever ratio that
  // works out to. Returns 0 when the card has no layout yet (collapsed
  // category, gallery not painted): nothing can be drawn then, and
  // _redrawCards() picks it up once it does.
  _sizeCanvas(canvas) {
    const rect = canvas.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return 0;
    const dpr = this._canvasDpr();
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    return dpr;
  },

  // Where every cell lands on a plate of W × H device pixels, and the square
  // it covers there — computed ONCE per plate size and shared by every card,
  // since all cards draw the same cells at the same size and only their
  // colours differ. A "contain" fit inside the PREVIEW_PAD margin. The
  // footprint is twice the typical cell spacing at this scale: tissue is
  // rarely of even density, and at the mean spacing alone its sparser parts
  // leave pixels no cell covers — invisible on the dark plate, specks of
  // cream through the tissue on the light one. Twice is enough to close them
  // and still only one CSS pixel per cell on a laptop-sized plate at DPR 2.
  _layoutFor(pop, W, H) {
    if (pop.layout && pop.layout.W === W && pop.layout.H === H) return pop.layout;
    const { minX, maxX, minY, maxY } = pop.bounds;
    const spanX = (maxX - minX) || 1, spanY = (maxY - minY) || 1;
    const pad = this.PREVIEW_PAD * Math.min(W, H);
    const scale = Math.min((W - 2 * pad) / spanX, (H - 2 * pad) / spanY);
    const offX = (W - spanX * scale) / 2, offY = (H - spanY * scale) / 2;
    const sp = Math.max(1, Math.round(pop.spacing * scale * 2));
    const half = (sp - 1) >> 1;             // the footprint is centred on its cell
    const m = pop.sx.length;
    const px = new Int32Array(m), py = new Int32Array(m);
    for (let k = 0; k < m; k++) {
      px[k] = Math.floor(offX + (pop.sx[k] - minX) * scale) - half;
      py[k] = Math.floor(offY + (pop.sy[k] - minY) * scale) - half;
    }
    pop.layout = { W, H, px, py, sp };
    return pop.layout;
  },

  // Reused by every card: the per-pixel sums and counts, and the image put
  // onto the canvas. Draws are synchronous, so one set is enough; only a new
  // plate size reallocates it.
  _drawBuffers(ctx, W, H) {
    const b = this._buf;
    if (b && b.W === W && b.H === H) return b;
    const image = ctx.createImageData(W, H);
    this._buf = { W, H, image, rgba: new Uint32Array(image.data.buffer),
                  sum: new Float32Array(W * H), cnt: new Float32Array(W * H) };
    return this._buf;
  },

  // icefire() as 256 whole RGBA pixels, built on first use: index k is
  // icefire(k / 255), exactly the entry icefire(u) itself returns for
  // round(u × 255). Written byte by byte through a Uint8 view, so copying an
  // entry into the image's Uint32 view lands R, G, B, A in memory order on
  // any byte order.
  _icefireLut() {
    if (this._lut) return this._lut;
    const lut = new Uint32Array(256), bytes = new Uint8Array(lut.buffer);
    for (let k = 0; k < 256; k++) {
      const c = icefire(k / 255);
      bytes[4 * k] = c[0]; bytes[4 * k + 1] = c[1]; bytes[4 * k + 2] = c[2]; bytes[4 * k + 3] = 255;
    }
    this._lut = lut;
    return lut;
  },

  // One shared draw routine — identical bounds/scale/projection for every
  // card (see _buildPopulation, _layoutFor); only the per-cell COLOR differs,
  // read straight from the cached score on the SAME colour scale
  // _renderPathway (tabs.js) uses (PATHWAY_COLOR), through the same icefire.
  // Every cell counts: each device pixel shows the MEAN of the cells whose
  // footprint covers it, so a dense plate shows what is there rather than
  // whichever cell happened to be drawn last. A pixel no cell covers stays
  // fully transparent: the plate's ground is the canvas's CSS background
  // (pathwayGallery.css), so a theme switch needs no redraw.
  _drawCard(canvas, entry) {
    const dpr = this._sizeCanvas(canvas);
    if (!dpr) return;                       // no layout yet — redrawn later
    const pop = this._population;
    if (!pop || !entry || !entry.values) return;
    const W = canvas.width, H = canvas.height;
    const layout = this._layoutFor(pop, W, H);
    // Already showing exactly this — a card scrolled back into view, or the
    // theme redraw app.js asks for — costs nothing.
    const range = (typeof PATHWAY_COLOR !== "undefined") ? PATHWAY_COLOR.range(entry) : (entry.maxAbs || 1);
    const shown = this._drawn.get(canvas);
    if (shown && shown.entry === entry && shown.layout === layout && shown.range === range) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const { sum, cnt, rgba, image } = this._drawBuffers(ctx, W, H);
    sum.fill(0);
    cnt.fill(0);
    const values = entry.values;
    const idx = pop.indices, px = layout.px, py = layout.py, sp = layout.sp;
    for (let k = 0; k < idx.length; k++) {
      let t = values[idx[k]] / range;
      if (t > 1) t = 1;
      else if (t < -1) t = -1;
      else if (t !== t) continue;           // no score for this cell: nothing to add
      let x0 = px[k], y0 = py[k], x1 = x0 + sp, y1 = y0 + sp;
      if (x0 < 0) x0 = 0;
      if (y0 < 0) y0 = 0;
      if (x1 > W) x1 = W;
      if (y1 > H) y1 = H;
      for (let y = y0; y < y1; y++) {
        for (let j = y * W + x0, end = y * W + x1; j < end; j++) { sum[j] += t; cnt[j]++; }
      }
    }
    // u = (mean + 1) / 2, sampled at round(u × 255) as icefire() samples.
    const lut = this._icefireLut();
    for (let j = 0, n = W * H; j < n; j++) {
      const c = cnt[j];
      if (c > 0) {
        let li = ((sum[j] / c + 1) * 127.5 + 0.5) | 0;
        if (li > 255) li = 255;
        rgba[j] = lut[li];
      } else {
        rgba[j] = 0;                          // transparent: the plate shows
      }
    }
    ctx.putImageData(image, 0, 0);
    this._drawn.set(canvas, { entry, layout, range });
  },

  // ---- DOM construction ---------------------------------------------------

  _buildBody() {
    const body = document.getElementById("pathway-gallery-body");
    if (!body) return;
    // One number, set once, that every preview frame sizes itself from;
    // _snapPreviewAspect rounds it to whole device pixels once cards exist.
    if (this._population && this._population.aspect)
      body.style.setProperty("--pg-preview-aspect", String(this._population.aspect.toFixed(3)));
    if (this._observer) { this._observer.disconnect(); this._observer = null; }
    // The cards are about to be replaced; whatever they queued is re-asked by
    // the observer for the cards that end up on screen.
    this._dropPending();
    this._clearHoverCard();
    body.innerHTML = "";
    this._pathwayById = new Map();
    this._categoryById = new Map();
    // The Hallmarks by process category + the user's "My Pathways"
    // (getPathwayGroups in tabs.js) — the SAME descriptor collection the
    // Pathways tab shows, so saved pathways appear here automatically.
    const dsKey = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta.name : null;
    const groups = (typeof getPathwayGroups === "function") ? getPathwayGroups(dsKey) : {};
    // Object key order is insertion order for string keys (guaranteed) —
    // preserves the library's own category/pathway ordering exactly, no
    // extra sort.
    let catIdx = 0;
    for (const category of Object.keys(groups)) {
      const list = groups[category];
      if (!list || !list.length) continue; // skip empty groups (e.g. My Pathways when no manual pathways exist yet)
      const bodyId = `pg-cat-body-${catIdx++}`;
      const collapsed = this._categoryCollapsed.has(category);
      const section = document.createElement("section");
      section.className = "pg-category";
      section.dataset.category = category;
      section.dataset.total = String(list.length);
      section.appendChild(this._buildCategoryHeaderEl(category, list.length, bodyId, collapsed));
      const catBody = document.createElement("div");
      catBody.className = "pg-category-body";
      catBody.id = bodyId;
      if (collapsed) catBody.hidden = true;
      const grid = document.createElement("div");
      grid.className = "pg-grid";
      for (const p of list) {
        this._pathwayById.set(p.id, p);
        this._categoryById.set(p.id, category);
        grid.appendChild(this._buildCardEl(category, p));
      }
      catBody.appendChild(grid);
      section.appendChild(catBody);
      body.appendChild(section);
    }
    this._syncCategoryOptions(Object.keys(groups).filter(c => (groups[c] || []).length));
    this._wireObserver();
    this._applyFilter();
    // Both read the real layout, so they come once the cards exist.
    this._syncScrollGutter();
    this._snapPreviewAspect();
  },

  // Section divider: the category as an eyebrow, a dotted rule out to the
  // edge, and a chevron (shown on hover and focus, and while the category is
  // closed), all inside ONE real <button> so Enter/Space/click all "just
  // work" natively — no extra keydown wiring needed. The pathway count is
  // spoken (aria-label), not printed. No color scale here (one key in the
  // gallery header, once, globally). One function, called once per category
  // from _buildBody — never hand-duplicated per category.
  _buildCategoryHeaderEl(category, count, bodyId, collapsed) {
    const header = document.createElement("div");
    header.className = "pg-category-header";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "pg-category-toggle" + (collapsed ? " collapsed" : "");
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.setAttribute("aria-controls", bodyId);
    toggle.setAttribute("aria-label", `${category}, ${count} pathway${count === 1 ? "" : "s"}`);
    const heading = document.createElement("span");
    heading.className = "pg-category-heading";
    heading.textContent = category;
    const rule = document.createElement("span");
    rule.className = "pg-category-rule";
    rule.setAttribute("aria-hidden", "true");
    const chevron = document.createElement("span");
    chevron.className = "pg-cat-chevron";
    chevron.setAttribute("aria-hidden", "true");
    chevron.textContent = "▾";
    toggle.append(heading, rule, chevron);
    toggle.addEventListener("click", () => this._toggleCategory(category, bodyId, toggle));
    header.appendChild(toggle);
    return header;
  },

  // Collapse/expand ONLY this category. Cards stay mounted in the DOM the
  // whole time (never removed/recreated) — their cached scores and drawn
  // canvases are untouched. Hiding the grid via the `hidden` attribute takes
  // it out of layout, so the shared IntersectionObserver naturally stops
  // reporting its (now zero-size, non-intersecting) cards as visible —
  // no new score calculation starts for a collapsed category, without any
  // extra observe()/unobserve() bookkeeping.
  _toggleCategory(category, bodyId, toggleEl) {
    const catBody = document.getElementById(bodyId);
    if (!catBody) return;
    const collapsing = !catBody.hidden;
    catBody.hidden = collapsing;
    toggleEl.setAttribute("aria-expanded", String(!collapsing));
    toggleEl.classList.toggle("collapsed", collapsing);
    if (collapsing) this._categoryCollapsed.add(category);
    else this._categoryCollapsed.delete(category);
    // A longer or shorter list can bring the scrollbar or take it away.
    this._syncScrollGutter();
    // Cards inside a collapsed body had no layout, so any cached score was
    // never painted. Draw them now that they have a box — on whole device
    // pixels, which the first snap could not measure if every plate was shut.
    if (!collapsing) { this._snapPreviewAspect(); requestAnimationFrame(() => this._redrawCards()); }
  },

  // The plates' height on whole device pixels. --pg-preview-aspect starts as
  // the data's aspect (a number); with the real column width in hand it
  // becomes "w / h", h rounded to the canvas's device pixels, so the backing
  // store matches the box exactly and no map is resampled, while the shape
  // stays the data's to within a fraction of a pixel. Every plate shares the
  // column width, so one measurement does for all. Re-run on resize.
  _snapPreviewAspect() {
    const body = document.getElementById("pathway-gallery-body");
    const pop = this._population;
    if (!body || !pop || !pop.aspect) return;
    let w = 0;
    for (const c of body.querySelectorAll(".pg-card:not([hidden]) .pg-card-canvas")) {
      w = c.getBoundingClientRect().width;
      if (w >= 2) break;                    // a collapsed category's plates have no box
    }
    if (w < 2) return;
    const dpr = this._canvasDpr();
    const h = Math.round(w / pop.aspect * dpr) / dpr;
    if (!(h > 0)) return false;
    const value = `${w} / ${h}`;
    if (body.style.getPropertyValue("--pg-preview-aspect") === value) return false;
    body.style.setProperty("--pg-preview-aspect", value);
    return true;                            // the plates changed height: redraw them
  },

  // A classic scrollbar takes its width out of the body; the body's right
  // padding gives that much back (--pg-scrollbar, pathwayGallery.css), so the
  // plates' right edge stays on the header's, and their width — hence every
  // drawn map — does not change when the list starts or stops scrolling.
  // Re-run whenever the list's length or the window changes.
  _syncScrollGutter() {
    const body = document.getElementById("pathway-gallery-body");
    if (body) body.style.setProperty("--pg-scrollbar", `${body.offsetWidth - body.clientWidth}px`);
  },

  // ONE global colour key in the gallery header (not repeated per category):
  // [icefire] with 0 marked. Its gradient is sampled from the maps' own
  // colormap (colors.js icefire()), so the key and the plates cannot drift
  // apart. Its ends follow the colour scale (PATHWAY_COLOR): −1 and +1 when
  // every map shares the fixed scale; signs when each map is stretched to its
  // own range, since one pair of numbers would then misrepresent most maps.
  // Rebuilt when the scale changes, not per _buildBody() call.
  _buildHeaderLegend() {
    const host = document.getElementById("pathway-gallery-legend");
    if (!host) return;
    const auto = typeof PATHWAY_COLOR !== "undefined" && PATHWAY_COLOR.mode() === "auto";
    const mark = host.dataset.scale;
    if (host.childElementCount && mark === (auto ? "auto" : "fixed")) return;
    host.dataset.scale = auto ? "auto" : "fixed";
    host.setAttribute("role", "img");
    host.setAttribute("aria-label", auto
      ? "Pathway score colour scale: each map from its own negative to positive range, zero at the midpoint (icefire colormap)"
      : "Pathway score colour scale: −1 to +1 for every map, zero at the midpoint (icefire colormap)");
    const stops = [];
    for (let k = 0; k <= 12; k++) {
      const c = icefire(k / 12);
      stops.push(`rgb(${c[0]},${c[1]},${c[2]}) ${(k / 12 * 100).toFixed(2)}%`);
    }
    const minus = auto
      ? '<svg class="pg-key-sign" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5h7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
      : '<p class="pg-key-num" aria-hidden="true">−1</p>';
    const plus = auto
      ? '<svg class="pg-key-sign" viewBox="0 0 10 10" aria-hidden="true"><path d="M1.5 5h7M5 1.5v7" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'
      : '<p class="pg-key-num" aria-hidden="true">+1</p>';
    host.innerHTML = minus +
      `<div class="pg-key-bar" style="background:linear-gradient(to right, ${stops.join(", ")})">` +
      '<div class="pg-key-zero"></div><div class="pg-key-zlab">0</div></div>' + plus;
  },

  // A plate: the map, its status in the middle while there is no map, and the
  // name beneath. Nothing else is printed on it — gene coverage, the source
  // and "Open in viewer" appear under the hovered or focused card alone.
  _buildCardEl(category, p) {
    const card = document.createElement("div");
    card.className = "pg-card";
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `Select pathway ${p.name}`);
    card.dataset.pathwayId = p.id;
    card.dataset.name = (p.name || "").toLowerCase();
    const canvas = document.createElement("canvas");
    canvas.className = "pg-card-canvas";
    const status = document.createElement("div");
    status.className = "pg-card-status";
    status.textContent = "Loading…";
    const label = document.createElement("div");
    label.className = "pg-card-label";
    const name = document.createElement("div");
    name.className = "pg-card-name";
    name.textContent = p.name;
    label.appendChild(name);
    card.append(canvas, status, label);
    this._wireCardInput(card, category, p);
    return card;
  },

  // Hover and keyboard focus are one state, on one card at a time
  // (_setHoverCard). A mouse or a pen shows it on entry and selects on click;
  // the keyboard shows it on focus and selects with Enter or Space. Touch has
  // no hover, so the details would never show there: the first tap on a card
  // shows them, a second tap on the same card selects. Focus that a click or
  // a tap gives a card is not "visible" focus, and shows nothing by itself.
  _wireCardInput(card, category, p) {
    card.addEventListener("pointerdown", (e) => { this._lastPointerType = e.pointerType; });
    card.addEventListener("pointerenter", (e) => {
      if (e.pointerType !== "touch") this._setHoverCard(card);
    });
    card.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "touch") return;
      this._clearHoverCard(card);
      // The card with keyboard focus keeps its details when the pointer moves off.
      const f = document.activeElement;
      if (f && f.classList && f.classList.contains("pg-card") && this._isFocusVisible(f)) this._setHoverCard(f);
    });
    card.addEventListener("focus", () => { if (this._isFocusVisible(card)) this._setHoverCard(card); });
    card.addEventListener("blur", () => this._clearHoverCard(card));
    card.addEventListener("click", () => {
      const touch = this._lastPointerType === "touch";
      this._lastPointerType = null;
      if (touch && this._hoverCard !== card) { this._setHoverCard(card); return; }
      this._selectPathway(category, p);
    });
    card.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); this._selectPathway(category, p); }
    });
  },

  _isFocusVisible(el) {
    try { return el.matches(":focus-visible"); }
    catch (_) { return true; }              // no :focus-visible: any focus describes the card
  },

  // One card at a time carries the hover state (.is-hover) and its details;
  // the details line is the card's description (aria-describedby).
  _setHoverCard(card) {
    if (!this._open || !card || this._hoverCard === card) return;
    this._clearHoverCard();
    const p = this._pathwayById.get(card.dataset.pathwayId);
    const label = card.querySelector(".pg-card-label");
    if (!p || !label || !card.isConnected || card.closest("[hidden]")) return;
    const details = this._buildCardDetailsEl(p, this._cache.get(this._cacheKey(p.id)) || null);
    label.appendChild(details);
    card.classList.add("is-hover");
    card.setAttribute("aria-describedby", details.querySelector(".pg-card-meta").id);
    this._hoverCard = card;
  },

  // `card` given: only if it is the described one (a late leave or blur).
  _clearHoverCard(card) {
    const c = this._hoverCard;
    if (!c || (card && card !== c)) return;
    c.classList.remove("is-hover");
    c.querySelector(".pg-card-details")?.remove();
    c.removeAttribute("aria-describedby");
    this._hoverCard = null;
  },

  // Built for the hovered or focused card only, and removed when it leaves:
  // "Open in viewer →" at the end of the name's line, and one quiet line
  // beneath — how many of the pathway's genes this dataset measured, and
  // where the pathway comes from. Before the score is in, the gene count alone.
  _buildCardDetailsEl(p, entry) {
    const el = document.createElement("div");
    el.className = "pg-card-details";
    const open = document.createElement("span");
    open.className = "pg-card-open";
    open.setAttribute("aria-hidden", "true");   // the card's own label already says what a press does
    open.innerHTML = 'Open in viewer <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 10h12M11.5 5.5 16 10l-4.5 4.5"/></svg>';
    const meta = document.createElement("p");
    meta.className = "pg-card-meta";
    meta.id = `pg-card-meta-${String(p.id).replace(/[^\w-]/g, "_")}`;
    const defined = (p.genes || []).length;
    const genes = defined === 1 ? " gene" : " genes";
    const n = document.createElement("span");
    n.className = "pg-card-meta-n";
    let rest;
    if (entry && entry.status === "done" && entry.used) {
      n.textContent = `${entry.used.length} of ${defined}`;
      rest = genes + " measured";
    } else if (entry && entry.status === "unavailable") {
      n.textContent = `0 of ${defined}`;
      rest = genes + " measured";
    } else {
      n.textContent = String(defined);
      rest = genes;
    }
    meta.append(n, rest);
    const source = this._sourceLabel(p);
    if (source) {
      // Read as a sentence: the dot is a mark for the eye, the comma for the ear.
      const sep = document.createElement("span");
      sep.className = "pg-card-meta-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "·";
      const comma = document.createElement("span");
      comma.className = "sr-only";
      comma.textContent = ", ";
      meta.append(sep, comma, source);
    }
    el.append(open, meta);
    return el;
  },

  // The GROUP decides, never the tag alone: a card in My Pathways is the
  // user's (Custom, Modified, or the database it was saved from); every other
  // card is a built-in Hallmark and says so.
  _sourceLabel(p) {
    const mine = (typeof MY_PATHWAYS_GROUP !== "undefined") ? MY_PATHWAYS_GROUP : "My Pathways";
    if (this._categoryById.get(p.id) === mine) return this.MINE_LABEL[p.source] || this.MINE_LABEL.manual;
    return this.SOURCE_LABEL[p.source] || p.source || "";
  },

  // While PATHWAY_GENES streams the expression matrix (first score of a
  // dataset), say so: on a slow link that load is the whole wait, and a grid
  // of cards all reading "Loading…" gives no clue that one shared download is
  // in flight and that everything after it is instant.
  _wireStoreProgress() {
    if (this._unsubProgress || typeof PATHWAY_GENES === "undefined") return;
    const el = document.getElementById("pathway-gallery-progress");
    if (!el) return;
    const render = (p) => {
      if (!p || !p.total) { el.textContent = ""; el.hidden = true; return; }
      const pct = Math.min(100, Math.round(100 * p.loaded / p.total));
      el.hidden = false;
      el.textContent = `Loading expression matrix — ${pct}% of ${(p.total / 1048576).toFixed(0)} MB`;
    };
    render(PATHWAY_GENES.stats().progress);
    this._unsubProgress = PATHWAY_GENES.onProgress(render);
  },

  // Cards drawn at one size stay at that size until something redraws them:
  // the canvas backing store is derived from the laid-out box, so a window
  // resize or a category being expanded invalidates every cached drawing.
  // Only cards that already have a cached score are touched — this never
  // enqueues work — and only those on or near the screen: drawing every cell
  // is real work, and a card further off is drawn by the observer when it
  // scrolls back in (_requestCard paints the cached score at the size the card
  // has then). A card already showing its score at its size is skipped by
  // _drawCard itself, so the theme redraw app.js asks for costs nothing.
  _redrawCards() {
    const root = document.getElementById("pathway-gallery-body");
    if (!root || !this._population) return;
    const view = root.getBoundingClientRect();
    // A little beyond the observer's own reach, so no card it still counts as
    // near (and so will not report again) is left at its old size.
    const reach = this.NEAR_PX + 64;
    for (const card of root.querySelectorAll(".pg-card")) {
      const entry = this._cache.get(this._cacheKey(card.dataset.pathwayId));
      if (!entry || entry.status !== "done") continue;
      const r = card.getBoundingClientRect();
      if (r.bottom < view.top - reach || r.top > view.bottom + reach) continue;
      const canvas = card.querySelector(".pg-card-canvas");
      if (canvas) this._drawCard(canvas, entry);
      this._mountAdd(card);
    }
  },

  // "+" (EXPORT_ADD.plot) on a scored card: the per-cell pathway score as an
  // obs column, the pathway's genes beside it, the card as the picture. The
  // population and the pathway are what Open puts back.
  _mountAdd(card) {
    if (typeof EXPORT_ADD === "undefined" || !card || !card.isConnected) return;
    const id = card.dataset.pathwayId;
    const p = this._pathwayById.get(id);
    if (!p) return;
    const entry = () => this._cache.get(this._cacheKey(id));
    const slug = String(p.name || id).replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase();
    EXPORT_ADD.plot(card, {
      id: `pathways.gallery:${id}`, tab: "pathways", label: "this pathway's scores",
      key: () => { const e = entry(); return e && e.status === "done" ? `pg:${this._cacheKey(id)}` : null; },
      title: () => `${p.name} · pathway score (${this.populationMode === "all" ? "all cells" : "visible cells"})`,
      data: () => {
        const e = entry();
        const values = (e.values instanceof Float32Array || e.values instanceof Float64Array) ? e.values : Float64Array.from(e.values, v => (v == null ? NaN : Number(v)));
        return { columns: [{ name: `pathway_${slug}`, type: "float", values }],
                 objects: { [`pathway_${slug}`]: { id, name: p.name, genes: p.genes || [], source: p.source || null, population: this.populationMode, max_abs: e.maxAbs || null } } };
      },
      picture: () => card.querySelector(".pg-card-canvas"),
      params: () => ({ pathway: p.name, genes: (p.genes || []).length, population: this.populationMode, source: p.source || null }),
      state: () => ({ pathway: id, population: this.populationMode }),
      leave: () => { if (typeof this.close === "function") this.close(); },
      restore: async (st) => {
        if (st.population === "all" || st.population === "visible") this._setPopulationMode(st.population, false);
        this.open();
        const live = document.querySelector(`#pathway-gallery-body .pg-card[data-pathway-id="${CSS.escape(st.pathway || id)}"]`);
        if (live) { live.scrollIntoView({ block: "center" }); live.focus({ preventScroll: true }); }
      },
    });
  },

  _wireResize() {
    if (this._onResize) return;
    let t = null;
    this._onResize = () => {
      if (t) clearTimeout(t);
      t = setTimeout(() => {
        t = null;
        if (!this._open) return;
        // The new width first: the scrollbar it may add or drop, then the
        // plates' height on whole device pixels, then the maps at that size.
        this._syncScrollGutter();
        this._snapPreviewAspect();
        this._redrawCards();
      }, 120);
    };
    window.addEventListener("resize", this._onResize);
  },

  // ---- header filters (search + the Filters popover) -----------------------

  // The category choice is a radio group inside the Filters popover
  // (#pathway-gallery-category), rebuilt from the CURRENT pathway groups only
  // when that list changed — so a dataset whose "My Pathways" group appeared
  // or vanished stays in sync, and a reopen keeps the options (and the one
  // with focus) as they are. The selection survives a rebuild when that
  // category still exists.
  _syncCategoryOptions(categories) {
    const group = document.getElementById("pathway-gallery-category");
    if (!group) return;
    if (this._filter.category && !categories.includes(this._filter.category)) this._filter.category = "";
    const want = ["", ...categories];
    const have = Array.from(group.querySelectorAll(".pg-cat-opt"), o => o.dataset.category || "");
    if (have.length !== want.length || have.some((v, i) => v !== want[i])) {
      group.textContent = "";
      for (const value of want) {
        const opt = document.createElement("button");
        opt.type = "button";
        opt.className = "pg-opt pg-cat-opt";
        opt.setAttribute("role", "radio");
        opt.dataset.category = value;
        opt.textContent = value || "All categories";
        group.appendChild(opt);
      }
    }
    // Two columns, filled top to bottom (pathwayGallery.css).
    group.style.setProperty("--pg-cat-rows", String(Math.ceil(want.length / 2)));
    this._syncCategoryChecks();
  },

  // The chosen option is checked, and is the group's one tab stop (a roving
  // tabIndex): Tab enters and leaves the group on it, the arrows move within.
  _syncCategoryChecks() {
    const group = document.getElementById("pathway-gallery-category");
    if (!group) return;
    for (const o of group.querySelectorAll(".pg-cat-opt")) {
      const on = (o.dataset.category || "") === this._filter.category;
      o.setAttribute("aria-checked", String(on));
      o.tabIndex = on ? 0 : -1;
    }
  },

  _chooseCategory(category) {
    this._filter.category = category;
    this._syncCategoryChecks();
    this._applyFilter();
  },

  // Show/hide already-built cards. A category section disappears entirely when
  // the category filter excludes it or when no card in it matches the query,
  // so the reader never scrolls past empty headings looking for results.
  _applyFilter() {
    const body = document.getElementById("pathway-gallery-body");
    if (!body) return;
    const q = this._filter.q, cat = this._filter.category;
    const searching = !!q;
    let shown = 0, total = 0;
    for (const section of body.querySelectorAll(".pg-category")) {
      const category = section.dataset.category || "";
      const inCategory = !cat || category === cat;
      let hits = 0;
      for (const card of section.querySelectorAll(".pg-card")) {
        const match = inCategory && (!q || (card.dataset.name || "").includes(q));
        card.hidden = !match;
        if (match) hits++;
      }
      total += Number(section.dataset.total) || 0;
      shown += hits;
      section.hidden = !hits;
      // A collapsed category would hide its own matches, so a live query
      // force-expands the sections that have hits. _categoryCollapsed is NOT
      // touched, so clearing the query restores exactly what the user chose.
      const catBody = section.querySelector(".pg-category-body");
      const toggle = section.querySelector(".pg-category-toggle");
      if (catBody && toggle) {
        const collapsed = searching ? false : this._categoryCollapsed.has(category);
        catBody.hidden = collapsed;
        toggle.classList.toggle("collapsed", collapsed);
        toggle.setAttribute("aria-expanded", String(!collapsed));
      }
    }
    const countEl = document.getElementById("pathway-gallery-count");
    if (countEl) {
      countEl.textContent = (q || cat) ? `${shown} of ${total} pathways` : "";
    }
    // A card the filter just hid cannot stay the described one.
    if (this._hoverCard && this._hoverCard.closest("[hidden]")) this._clearHoverCard();
    this._syncFilterButton();
    this._syncEmptyState(shown === 0 && (!!q || !!cat));
    // Fewer cards can mean no scrollbar, more can bring it back; and cards a
    // filter reveals may be the first with a box to snap the plates from.
    this._syncScrollGutter();
    if (this._snapPreviewAspect()) requestAnimationFrame(() => this._redrawCards());
  },

  _syncEmptyState(show) {
    const body = document.getElementById("pathway-gallery-body");
    if (!body) return;
    let el = body.querySelector(".pg-empty");
    if (!show) { if (el) el.remove(); return; }
    if (!el) {
      el = document.createElement("p");
      el.className = "pg-empty muted";
      body.appendChild(el);
    }
    const bits = [];
    if (this._filter.q) bits.push(`matching “${this._filter.q}”`);
    if (this._filter.category) bits.push(`in ${this._filter.category}`);
    el.textContent = `No pathways ${bits.join(" ")}.`;
  },

  // While the popover is closed, the one sign that a filter is in force: the
  // Filters mark turns mint (.is-on) for a category or for All cells.
  _syncFilterButton() {
    const btn = document.getElementById("pathway-gallery-filters-btn");
    if (btn) btn.classList.toggle("is-on", !!this._filter.category || this.populationMode === "all");
  },

  _setFiltersOpen(open) {
    const pop = document.getElementById("pathway-gallery-filters");
    const btn = document.getElementById("pathway-gallery-filters-btn");
    if (!pop || !btn) return;
    pop.hidden = !open;
    btn.setAttribute("aria-expanded", String(!!open));
  },

  _wireFilters() {
    const search = document.getElementById("pathway-gallery-search");
    if (search) {
      search.addEventListener("input", () => {
        this._filter.q = search.value.trim().toLowerCase();
        this._applyFilter();
      });
      // A type-to-filter field owns Escape while it has text: clearing the
      // query is what the user means there, not closing the whole gallery.
      search.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && search.value) {
          e.stopPropagation();
          search.value = "";
          this._filter.q = "";
          this._applyFilter();
        }
      });
    }
    // Population and Category live in one popover behind the Filters button.
    const btn = document.getElementById("pathway-gallery-filters-btn");
    const pop = document.getElementById("pathway-gallery-filters");
    if (btn && pop) {
      btn.addEventListener("click", () => this._setFiltersOpen(pop.hidden));
      // A press anywhere else closes it — captured, so nothing under the press
      // can swallow it first.
      document.addEventListener("pointerdown", (e) => {
        if (!pop.hidden && !pop.contains(e.target) && !btn.contains(e.target)) this._setFiltersOpen(false);
      }, true);
      // So does the focus leaving it (Tab past the last option): left open, it
      // would cover the very cards the focus moves on to.
      pop.addEventListener("focusout", (e) => {
        const to = e.relatedTarget;
        if (to && !pop.contains(to) && !btn.contains(to)) this._setFiltersOpen(false);
      });
    }
    const group = document.getElementById("pathway-gallery-category");
    if (group) {
      group.addEventListener("click", (e) => {
        const opt = e.target.closest(".pg-cat-opt");
        if (opt && group.contains(opt)) this._chooseCategory(opt.dataset.category || "");
      });
      // A radio group: the arrows move the choice and the focus with it,
      // wrapping at either end. preventDefault also keeps the key from the
      // window listeners underneath (gene navigation defers to it).
      group.addEventListener("keydown", (e) => {
        if (!/^Arrow(Up|Down|Left|Right)$/.test(e.key)) return;
        const opts = Array.from(group.querySelectorAll(".pg-cat-opt"));
        const i = opts.indexOf(document.activeElement);
        if (i < 0) return;
        e.preventDefault();
        const step = (e.key === "ArrowUp" || e.key === "ArrowLeft") ? -1 : 1;
        const next = opts[(i + step + opts.length) % opts.length];
        next.focus();
        this._chooseCategory(next.dataset.category || "");
      });
    }
  },

  // Keys while the gallery is open. app.js's window listener closes the
  // gallery on Escape and drops every other key while it is open, so this one
  // listens on window in the CAPTURE phase, ahead of it:
  //   Escape with the Filters popover open closes the popover only, hands
  //   focus back to the Filters button, and goes no further;
  //   Escape in the EMPTY search closes the gallery — app.js ignores keys
  //   aimed at an input, and "/" sends readers there (with text in it, the
  //   field's own handler clears the query instead);
  //   "/" focuses the search, unless the reader is typing somewhere.
  // Any other key passes untouched, so Escape still closes the gallery.
  _onKeyDown(e) {
    if (!this._open) return;
    const search = document.getElementById("pathway-gallery-search");
    if (e.key === "Escape") {
      const pop = document.getElementById("pathway-gallery-filters");
      if (pop && !pop.hidden) {
        e.preventDefault();
        e.stopPropagation();
        this._setFiltersOpen(false);
        document.getElementById("pathway-gallery-filters-btn")?.focus();
        return;
      }
      if (search && e.target === search && !search.value) {
        e.preventDefault();
        e.stopPropagation();
        this.close();
      }
      return;
    }
    if (e.key === "/") {
      const t = e.target;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      if (!search) return;
      e.preventDefault();                     // or the "/" lands in the field it focused
      this._setFiltersOpen(false);            // the popover would cover the results
      search.focus();
    }
  },

  _wireObserver() {
    const root = document.getElementById("pathway-gallery-body");
    if (!root) return;
    this._observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) this._requestCard(entry.target);
        else this._dequeue(this._cacheKey(entry.target.dataset.pathwayId));
      }
    }, { root, rootMargin: `${this.NEAR_PX}px 0px`, threshold: 0 });
    root.querySelectorAll(".pg-card").forEach(card => this._observer.observe(card));
  },

  _requestCard(cardEl) {
    const pathwayId = cardEl.dataset.pathwayId;
    const pathwayDef = this._pathwayById.get(pathwayId);
    if (!pathwayDef) return;
    const key = this._cacheKey(pathwayId);
    const cached = this._cache.get(key);
    if (cached) { this._applyResultToCard(cardEl, cached); return; }
    this._enqueue(key, pathwayDef);
  },

  // Match the real capability of the existing Gallery entry point: pathway
  // scoring needs genes, while spatial previews need loaded X/Y coordinates.
  // The gallery deliberately supports both 2D data and the current projected
  // view of 3D data, so availability must not add an artificial 2D-only gate.
  isAvailable(ctx) {
    const meta = ctx && ctx.meta;
    const fields = ctx && ctx.fields;
    const n = meta && meta.n_cells;
    return !!(meta
      && meta.genes
      && meta.genes.n_genes > 0
      && Number.isFinite(n)
      && n > 0
      && fields
      && fields.x
      && fields.y
      && fields.x.length === n
      && fields.y.length === n);
  },

  // ---- pathway selection (reuses the EXISTING Pathways-tab pathway, never a
  // shortcut/duplicate of _computeModuleScore/_renderPathway) ---------------
  _selectPathway(category, pathwayDef) {
    const ctx = VIEWER._ctx();
    // Activating the Pathways tab mounts + builds its panel (the pathway UI is
    // the whole tab, not a sub-mode — so there is no mode button to click).
    if (typeof TABS !== "undefined") TABS.activate("pathways", ctx);
    const panel = document.getElementById("tab-panel-pathways");
    const pathwaysTab = typeof TABS !== "undefined" ? TABS.built?.find(t => t.id === "pathways")?.mod : null;
    if (!panel || !pathwaysTab) { this.close(); return; }
    // The tab selects it as if it had been chosen there: its source tab
    // (Hallmark or Mine), the row, the card with its genes, the gene box.
    const mine = category === ((typeof MY_PATHWAYS_GROUP !== "undefined") ? MY_PATHWAYS_GROUP : "My Pathways");
    if (typeof pathwaysTab._showPathway === "function") pathwaysTab._showPathway(pathwayDef, mine);
    else {
      const ta = panel.querySelector(".pathway-textarea");
      if (ta) ta.value = (pathwayDef.genes || []).join(", ");
    }
    panel.querySelector(".pathway-run")?.click();
    this._returnFocus = null;               // the reader moves on to the Pathways tab
    this.close();
  },

  // ---- open / close / lifecycle -------------------------------------------

  _syncOpenButton(active) {
    const btn = document.querySelector(".pathway-gallery-open");
    if (btn) { btn.classList.toggle("active", active); btn.setAttribute("aria-pressed", String(active)); }
  },

  _setPopulationMode(mode, rebuild = this._open) {
    if (mode !== "visible" && mode !== "all") return;
    const changed = mode !== this.populationMode;
    this.populationMode = mode;
    document.querySelectorAll(".pg-pop-btn").forEach(btn => {
      const on = btn.dataset.pop === mode;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-pressed", String(on));
    });
    this._syncFilterButton();
    if (!rebuild || !changed) return;
    // Only the drawing changes: every cached score is reused as is, and the
    // scores still running finish and paint onto the rebuilt cards
    // (_paintPathway). _buildBody drops what had not started yet.
    this._population = this._buildPopulation(mode);
    this._buildBody();
  },

  // Tools must open a fresh snapshot of exactly the population currently
  // visible in the viewer. Do this before opening (and without activating the
  // Pathways tab first), so changing navigation cannot repaint hidden cells
  // back into the candidate population before the snapshot is captured.
  // `opts.populationMode` is OPTIONAL and is the one thing a caller may decide:
  // which of the two populations the gallery opens on. It is checked against
  // the same two values _setPopulationMode accepts, so anything else is
  // ignored — and with no argument it opens on "visible", the launcher's
  // default.
  openFromTools(ctx, opts) {
    if (!this.isAvailable(ctx)) return;
    const wanted = opts && opts.populationMode;
    const mode = (wanted === "all" || wanted === "visible") ? wanted : "visible";
    this._setPopulationMode(mode, false);
    this.open();
  },

  open() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    const modal = document.getElementById("pathway-gallery-modal");
    if (!modal || !VIEWER.meta) return;
    this.init();
    // Unconditional: a queue built for cards that _buildBody is about to
    // discard is never useful, whatever dataset it belonged to. The score
    // CACHE is the part worth keeping, and only across the same dataset —
    // as are the scores still running, which paint the new cards by id.
    this._dropPending();
    this._bindDataset();
    // A modal dialog takes the focus while it is open and gives it back when
    // dismissed (close(); _selectPathway hands it to the Pathways tab instead).
    // The dialog itself takes it, not the search: a focused field would also
    // swallow Escape and every typed key the reader did not mean for it.
    const active = document.activeElement;
    if (!this._open) this._returnFocus = (active && active !== document.body) ? active : null;
    modal.style.display = "flex";
    this._open = true;
    this._syncOpenButton(true);
    const dialog = modal.querySelector(".pathway-gallery-dialog");
    if (dialog && !dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    const body = document.getElementById("pathway-gallery-body");
    if (!VIEWER.fields || !VIEWER.fields.x || !VIEWER.fields.y) {
      if (body) body.innerHTML = "<p class='muted' style='padding:24px'>This dataset has no spatial coordinates to preview.</p>";
      return;
    }
    this._wireStoreProgress();
    this._wireResize();
    this._population = this._buildPopulation(this.populationMode);
    this._buildBody();
  },

  close() {
    const modal = document.getElementById("pathway-gallery-modal");
    // Only a dismissal from inside the dialog hands the focus back: a close
    // forced from elsewhere (a dataset switch) must not pull it away.
    const hadFocus = !!(modal && modal.contains(document.activeElement));
    if (modal) modal.style.display = "none";
    this._open = false;
    this._setFiltersOpen(false);
    this._clearHoverCard();
    const back = this._returnFocus;
    this._returnFocus = null;
    if (hadFocus && back && back.isConnected && typeof back.focus === "function") back.focus({ preventScroll: true });
    // open() always rebuilds the population, so nothing is lost by letting a
    // million cells' positions and the draw buffers go while the gallery is shut.
    this._population = null;
    this._buf = null;
    // Forget every score that has not started: nobody is looking at those
    // cards any more. A score that IS running keeps its _inFlight key, so the
    // next open does not start it a second time; when it finishes it is
    // cached and painted onto whatever card then shows that pathway — this is
    // what keeps a reopened card from sitting on "Loading…" forever (the
    // observer only fires once per card).
    this._dropPending();
    if (this._observer) { this._observer.disconnect(); this._observer = null; }
    if (this._unsubProgress) { this._unsubProgress(); this._unsubProgress = null; }
    this._syncOpenButton(false);
  },

  init() {
    if (this._wired) return;
    this._wired = true;
    document.querySelector(".pathway-gallery-close")?.addEventListener("click", () => this.close());
    document.querySelector("#pathway-gallery-modal .modal-backdrop")?.addEventListener("click", () => this.close());
    // open() moves the focus onto the dialog itself (see there).
    const dialog = document.querySelector("#pathway-gallery-modal .pathway-gallery-dialog");
    if (dialog && !dialog.hasAttribute("tabindex")) dialog.tabIndex = -1;
    this._buildHeaderLegend();
    this._wireFilters();
    // The population buttons sit in the Filters popover.
    document.querySelectorAll(".pg-pop-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const mode = btn.dataset.pop;
        this._setPopulationMode(mode);
      });
    });
    // So does the colour scale (PATHWAY_COLOR), shared with the Pathways tab:
    // a change redraws the plates from their cached scores and swaps the key.
    if (typeof PATHWAY_COLOR !== "undefined") {
      const syncScale = () => {
        document.querySelectorAll(".pg-scale-btn").forEach(btn => {
          const on = btn.dataset.scale === PATHWAY_COLOR.mode();
          btn.classList.toggle("active", on);
          btn.setAttribute("aria-pressed", String(on));
        });
      };
      document.querySelectorAll(".pg-scale-btn").forEach(btn => {
        btn.addEventListener("click", () => PATHWAY_COLOR.set(btn.dataset.scale));
      });
      PATHWAY_COLOR.onChange(() => { syncScale(); this._buildHeaderLegend(); this._redrawCards(); });
      syncScale();
    }
    // Captured on window, ahead of app.js's own Escape (see _onKeyDown).
    window.addEventListener("keydown", (e) => this._onKeyDown(e), true);
  },

  // Dataset switch: close, drop every cache/queue entry, and clear the
  // population snapshot so nothing from the OLD dataset can leak into the
  // new one. Called from VIEWER.open()'s cleanup, alongside VIOLIN/SECTIONS.
  resetForDatasetSwitch() {
    this.close();
    // Free the resident expression matrix straight away rather than leaving
    // it pinned until the next score notices the dataset changed.
    if (typeof PATHWAY_GENES !== "undefined") PATHWAY_GENES.reset();
    this._cache.clear();
    this._inFlight.clear();
    this._queue = [];
    this._activeCount = 0;
    this._runGen++;
    this._datasetName = null;
    this._population = null;
    this._pathwayById = new Map();
    this._categoryById = new Map();
    this._categoryCollapsed = new Set();
    this._filter = { q: "", category: "" };
    const search = document.getElementById("pathway-gallery-search");
    if (search) search.value = "";
  },
};
