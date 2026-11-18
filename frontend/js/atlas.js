// PointillViz — Atlas: many harmonized sections as one dataset.
//
// An atlas dataset (meta.atlas === true) is stored SHARDED — one directory per
// section under `sections/<id>/` — instead of the single `cells.bin` an
// ordinary dataset uses (see backend/atlas.py for the on-disk format). This
// module is the bridge between that layout and the existing viewer:
//
//   • it loads only the shards the user has selected;
//   • it lays those shards out into a grid AT RUNTIME, so adding or removing a
//     section re-flows the montage instead of leaving a hole (an ordinary
//     multi-section dataset has its grid offsets baked into cells.bin by
//     convert.py and cannot do this);
//   • it concatenates the loaded shards into exactly the dense, canonically-
//     indexed `fields`/`positions` arrays VIEWER already expects, so every
//     existing tab, the lasso, hover, the minimap and the screenshot path work
//     on an atlas with no changes;
//   • it publishes a DERIVED meta (`n_cells`, `sections`, `section_levels` all
//     describing the CURRENT composition) as VIEWER.meta, so consumers that
//     read those never see the full atlas when only a few sections are shown.
//
// Level of detail. Shard rows are written in a seeded random permutation, so
// any prefix of a shard is a uniform random sample of that section. Showing 30
// sections therefore costs a prefix read per shard rather than the whole
// atlas, and gene columns — whose CSC indices are sorted ascending — have the
// matching prefix precomputed in gene_index.json (`lod_cuts`). A gene's block
// is in the packed layout (genecodec.js), whose prefix is the block's header,
// its escapes and the first `cut` bytes of gaps and of values: two Range
// requests, placed by the per-gene escape counts the index carries
// (_readGeneBlock). Composition is preserved: a prefix is a uniform random
// sample of its section.

const ATLAS = {
  // ---- identity / state ---------------------------------------------------
  active: false,
  name: null,
  atlasMeta: null,          // the full, on-disk meta.json
  meta: null,               // derived meta for the CURRENT composition
  selected: [],             // atlas section indices, in composition order
  shards: new Map(),        // section_id -> {n, lod, fields, geneIndex, emb}
  _secKeys: new WeakMap(),  // section object -> content key (see sectionKey)
  slices: [],               // [{sec, start, count}] parallel to `selected`
  layout: null,             // {cols, rows, gap, total_width, total_height}
  columns: "auto",          // "auto" | positive integer
  quality: "full",          // Detail: "full" | a sample's LOD index (0..)
  multi: false,             // strip click adds/removes instead of isolating
  cap: null,                // {asked, shown} when the ceiling trimmed the view
  _loading: false,
  _reqToken: 0,
  // Monotonic counter bumped whenever a NEW composition becomes current.
  // `_loading` alone is not a settled-signal: it is set inside the async
  // recompose, so a caller that checks it immediately after asking for a
  // selection change can observe the *previous* idle state and race the
  // reload. Waiting for this to advance is unambiguous.
  version: 0,
  _stripBuilt: false,
  _hoverSec: null,
  // In-flight shard loads, section_id -> promise. A composition that needs a
  // shard an earlier (now superseded) one is still fetching — a quick second
  // click, [ / ] pressed twice — waits for it instead of fetching the same
  // bytes again.
  _shardLoads: new Map(),
  _useTick: 0,               // LRU clock for the shard cache (see _evictShards)

  // HARD ceiling on the composed cell count, whatever Detail asks for. Under
  // it a composition is drawn in full (Detail's default); over it Detail is
  // demoted and trimmed (see resolveLod and _loadSelected).
  //
  // Why a hard ceiling exists at all: every composed cell is range-fetched,
  // decoded, concatenated, painted and uploaded to the GPU on the main thread,
  // and a tab's JS heap is bounded (4 GB in Chromium). Past that the tab does
  // not slow down, it dies, taking the route back to the home page with it.
  //
  // The ceiling is 16 M for a harder limit than memory: deck.gl tells the
  // cells under the pointer apart by index + 1 packed into 24 colour bits, so
  // one layer picks at most 2^24 − 1 = 16,777,215 of them, and past that
  // hover and click name the wrong cell. Anything asked for beyond the
  // ceiling is trimmed (see _loadSelected) and reported (see _capNotice),
  // never attempted.
  MAX_CELLS: 16000000,

  // An atlas of more than LARGE_ATLAS_CELLS cells opens at its
  // LARGE_ATLAS_FRACTION level of detail rather than at Full (_openingQuality).
  LARGE_ATLAS_CELLS: 5000000,
  LARGE_ATLAS_FRACTION: 0.5,

  // Multi-select clicks land in bursts. Recomposing on each one would refetch
  // and re-decode the whole montage per click, so a deferred selection change
  // coalesces into one reload this long after the last click.
  COMMIT_DELAY_MS: 450,

  // Rows the shard cache may hold, so stepping through an atlas does not keep
  // every row it has decoded. Past this budget the least recently used shards
  // that are not part of the current composition are dropped; the
  // composition itself never is, however large (MAX_CELLS bounds that). What
  // stays is kept for stepping back to.
  SHARD_CACHE_ROWS: 4000000,

  // ---- lifecycle ----------------------------------------------------------

  isAtlas(meta) { return !!(meta && meta.atlas); },

  /**
   * Called by VIEWER.open() when meta.atlas is true, BEFORE anything else
   * touches the meta. Loads the default selection and returns the derived meta
   * VIEWER should adopt.
   */
  async begin(name, atlasMeta) {
    this.reset();
    this.active = true;
    this.name = name;
    this.atlasMeta = atlasMeta;
    this._reqToken++;
    this.columns = STORE.get(`atlas.${name}.columns`, "auto");
    // Detail is NOT remembered across visits: every visit opens at Full, every
    // cell of a composition under MAX_CELLS, except a large atlas, which opens
    // at its 50% level (_openingQuality). A sample picked in the strip holds
    // for the rest of the visit, through every selection change.
    this.quality = this._openingQuality(atlasMeta);
    this.multi = !!STORE.get(`atlas.${name}.multi`, false);
    // Entering (from the Split View's Tissue half, or a #dataset deep link)
    // restores what the user last had open, defaulting to the first section;
    // the docked strip's All button (selectAll) composes the whole cohort.
    const saved = STORE.get(`atlas.${name}.selected`, null);
    let sel = Array.isArray(saved)
      ? saved.filter(i => Number.isInteger(i) && i >= 0 && i < atlasMeta.sections.length)
      : null;
    if (!sel || !sel.length) sel = [0];
    this.selected = sel;
    // This is the longest load in the app, and it runs with an empty screen
    // in front of the user, so it announces itself as recompose() does.
    // _setStatus has a fallback for the strip not existing yet — see its own
    // comment.
    this._setStatus(`Loading ${sel.length} section${sel.length === 1 ? "" : "s"}…`);
    try {
      await this._loadSelected();
    } finally {
      this._setStatus("");
    }
    this._composeMeta();
    return this.meta;
  },

  /**
   * The Detail a visit opens at: Full, or for an atlas of more than
   * LARGE_ATLAS_CELLS cells its LARGE_ATLAS_FRACTION level (the finest level
   * at or under it), so opening one fetches, decodes and draws about half its
   * cells. Full is one choice away in the strip's Detail.
   */
  _openingQuality(atlasMeta) {
    const fr = (atlasMeta && atlasMeta.lod_fractions) || [1.0];
    if (!((atlasMeta && atlasMeta.n_cells) > this.LARGE_ATLAS_CELLS)) return "full";
    let L = -1;
    fr.forEach((f, i) => { if (f <= this.LARGE_ATLAS_FRACTION + 1e-9) L = i; });
    return L >= 0 && L < fr.length - 1 ? L : "full";
  },

  reset() {
    this.active = false;
    this.name = null;
    this.quality = "full";
    this.atlasMeta = null;
    this.meta = null;
    this.selected = [];
    this.shards.clear();
    this._shardLoads = new Map();
    this.slices = [];
    this.layout = null;
    this.cap = null;
    this._loading = false;
    this._hoverSec = null;
    this._anchor = null;
    this._statusFallbackEl = null;
    this._statusToastKey = null;
    clearTimeout(this._commitTimer);
    this._commitTimer = null;
    // The section rail's momentum spring is a live rAF that nobody else owns:
    // _railCancel is otherwise only called from renderStrip(). Without this a
    // flick followed by a dataset switch leaves the loop writing scrollLeft and
    // the track transform on the OUTGOING strip — up to ~19s after a hard
    // flick — competing with deck.gl exactly while the next dataset loads.
    if (this._railCancel) this._railCancel();
    this._reqToken++;
  },

  /** VIEWER.open() calls this on every dataset switch (atlas or not). */
  resetForDatasetSwitch(nextMeta) {
    if (!this.isAtlas(nextMeta)) {
      this.reset();
      this._hideStrip();
    }
  },

  // ---- selection ----------------------------------------------------------

  isSelected(i) { return this.selected.indexOf(i) !== -1; },

  /**
   * Replace the whole selection (array of atlas section indices).
   *
   * `opts.defer` repaints the strip immediately but coalesces the (expensive)
   * reload with any further change made inside COMMIT_DELAY_MS — see
   * _scheduleRecompose. Multi-select clicks use it; everything else commits
   * straight away, so `await setSelection(...)` still means "composition is
   * current" for every programmatic caller.
   */
  async setSelection(indices, opts) {
    const clean = [];
    const seen = new Set();
    for (const i of indices) {
      const k = i | 0;
      if (k < 0 || k >= this.atlasMeta.sections.length || seen.has(k)) continue;
      seen.add(k); clean.push(k);
    }
    if (!clean.length) {
      TOASTA("Select at least one section");
      return;
    }
    this.selected = clean.sort((a, b) => a - b);
    STORE.set(`atlas.${this.name}.selected`, this.selected);
    if (opts && opts.defer) { this.renderStrip(); this._scheduleRecompose(opts); return; }
    clearTimeout(this._commitTimer);
    this._commitTimer = null;
    await this.recompose(opts);
  },

  _scheduleRecompose(opts) {
    clearTimeout(this._commitTimer);
    this._setStatus("Pending…");
    this._commitTimer = setTimeout(() => {
      this._commitTimer = null;
      this.recompose(opts);
    }, this.COMMIT_DELAY_MS);
  },

  async toggle(i, opts) {
    const next = this.isSelected(i)
      ? this.selected.filter(k => k !== i)
      : this.selected.concat([i]);
    if (!next.length) return;                       // never empty the view
    await this.setSelection(next, opts);
  },

  async only(i, opts) { await this.setSelection([i], opts); },

  /** Add every section between the last-clicked anchor and `i` (inclusive). */
  async selectRange(i, opts) {
    const a = this._anchor == null ? i : this._anchor;
    const lo = Math.min(a, i), hi = Math.max(a, i);
    const next = this.selected.slice();
    for (let k = lo; k <= hi; k++) if (next.indexOf(k) === -1) next.push(k);
    await this.setSelection(next, opts);
  },

  /** Multi-select mode: a plain strip click adds/removes instead of isolating. */
  async setMulti(on) {
    this.multi = !!on;
    STORE.set(`atlas.${this.name}.multi`, this.multi);
    this._syncMultiButton();
    this.renderStrip();
    // Turning the mode ON must not itself change what is shown; leaving it on
    // with a pending click still owes the user that click's reload.
    if (this._commitTimer) {
      clearTimeout(this._commitTimer);
      this._commitTimer = null;
      await this.recompose();
    }
  },

  async selectByCovariate(field, value) {
    const secs = this.atlasMeta.sections;
    const idx = secs.map((s, i) => [s, i])
      .filter(([s]) => String(s.covariates?.[field]) === String(value))
      .map(([, i]) => i);
    if (idx.length) await this.setSelection(idx);
  },

  async selectAll() {
    await this.setSelection(this.atlasMeta.sections.map((_, i) => i));
  },

  // ---- level of detail ----------------------------------------------------

  /** Full (un-sampled) cell count of a selection. */
  totalCells(selected) {
    return (selected || this.selected).reduce(
      (a, i) => a + (this.atlasMeta.sections[i]?.n_cells || 0), 0);
  },

  /** Finest LOD level whose composed size fits `budget`, or 0 if none does. */
  _finestLevelWithin(total, budget) {
    const fr = this.atlasMeta.lod_fractions || [1.0];
    for (let L = fr.length - 1; L >= 0; L--) if (total * fr[L] <= budget) return L;
    return 0;
  },

  /** The level the user's Detail setting asks for, ignoring the ceiling. */
  requestedLod() {
    const last = (this.atlasMeta.lod_fractions || [1.0]).length - 1;
    if (this.quality === "full") return last;
    return Math.max(0, Math.min(last, this.quality | 0));
  },

  /**
   * LOD level index actually used for the current selection.
   *
   * Detail is honoured up to MAX_CELLS — so Full, the default, draws every cell
   * of one section, a few or the whole cohort while they fit — and demoted past
   * it to the finest level that fits. Whatever overshoot survives the demotion
   * (the coarsest level of a big enough selection can still exceed the
   * ceiling) is trimmed per section in _loadSelected.
   */
  resolveLod(selected) {
    const fr = this.atlasMeta.lod_fractions || [1.0];
    const total = this.totalCells(selected);
    const L = this.quality === "full" ? fr.length - 1
      : Math.max(0, Math.min(fr.length - 1, this.quality | 0));
    return total * fr[L] > this.MAX_CELLS
      ? this._finestLevelWithin(total, this.MAX_CELLS)
      : L;
  },

  lodFraction(L) {
    const fr = this.atlasMeta.lod_fractions || [1.0];
    return fr[Math.max(0, Math.min(fr.length - 1, L))];
  },

  /** Detail for the rest of this visit: "full", or a sample's LOD index. */
  async setQuality(q) {
    const last = (this.atlasMeta?.lod_fractions || [1.0]).length - 1;
    this.quality = Number.isInteger(q) && q >= 0 && q < last ? q : "full";
    this._syncControls();
    await this.recompose();
  },

  async setColumns(c) {
    this.columns = c;
    STORE.set(`atlas.${this.name}.columns`, c);
    this._syncControls();
    // Column count changes geometry only — no shard loading needed.
    this._composeMeta();
    this._applyLayoutToViewer();
    this.renderStrip();
  },

  /** Push Columns / Detail state into their selects (they can change from
   *  code — a keyboard shortcut, a restored session — not only from
   *  the user picking an option, and a control that disagrees with the view
   *  it names is worse than no control). */
  _syncControls() {
    const c = document.getElementById("as-cols");
    if (c) c.value = String(this.columns);
    const q = document.getElementById("as-quality");
    if (q) q.value = String(this.quality);
  },

  // ---- shard loading ------------------------------------------------------

  /**
   * Content key for one section's files, appended to their URLs (contentKey
   * in util.js). Shards are served with a one-day cache and read with Range
   * requests, so an atlas rebuilt in place — new cells, new annotations — must
   * not be decoded from the previous build's cached bytes. The key is what the
   * build recorded about the section: its size and shard sizes, the record
   * layout, and its per-section statistics, which change with the annotations
   * even when the cell set does not.
   */
  sectionKey(meta, sec) {
    if (!sec) return "";
    let key = this._secKeys.get(sec);
    if (key === undefined) {
      const stats = meta && meta.section_stats ? meta.section_stats[sec.section_id] : null;
      key = contentKey(sec.section_id, sec.n_cells, sec.cells_bin_size, sec.genes || null,
                       sec.embeddings || null, meta ? meta.record_size : null,
                       meta ? meta.record_layout : null, stats || null);
      this._secKeys.set(sec, key);
    }
    return key;
  },

  _shardUrl(sec, file) {
    return `/datasets/${encodeURIComponent(this.name)}/sections/` +
      `${encodeURIComponent(sec.section_id)}/${file}?v=${this.sectionKey(this.atlasMeta, sec)}`;
  },

  /**
   * Load (or extend) one shard to at least `lodCells` rows.
   *
   * Because rows are a random permutation, growing the level of detail is a
   * suffix append: the rows already in memory stay valid and keep their
   * indices, so only the missing tail is fetched.
   *
   * `token` is the composition asking. The rows land in the cache even when
   * it has been superseded — they are valid for any later composition of this
   * dataset — but a superseded composition gets null back, so it never goes
   * on to compose.
   */
  async _loadShard(secIdx, lodCells, token) {
    const am = this.atlasMeta;
    const sec = am.sections[secIdx];
    const want = Math.min(lodCells, sec.n_cells);
    for (;;) {
      const sh = this.shards.get(sec.section_id);
      if (sh && sh.n >= want) { this._touch(sh); return sh; }
      const pending = this._shardLoads.get(sec.section_id);
      if (!pending) break;
      // An earlier composition is already fetching this shard: wait for it,
      // then see whether it brought enough rows.
      try { await pending; } catch (_) { /* it reports its own failure */ }
      if (this.atlasMeta !== am) return null;
      if (token !== this._reqToken) return null;
    }
    const job = this._fetchShardRows(am, sec, want);
    this._shardLoads.set(sec.section_id, job);
    let sh = null;
    try { sh = await job; }
    finally { if (this._shardLoads.get(sec.section_id) === job) this._shardLoads.delete(sec.section_id); }
    if (this.atlasMeta !== am) return null;             // dataset switched
    if (token !== this._reqToken) return null;          // selection moved on
    return sh;
  },

  // Fetch and decode rows [have, want) of one shard into the cache. Guarded by
  // dataset identity only (see _loadShard). One per shard at a time, which
  // _loadShard's in-flight map guarantees, so the append never races itself.
  //
  // A shard enters the cache together with its gene index, never without it:
  // a section with no index would read every gene as 0 in all of its cells,
  // which looks like data. So the index is fetched alongside the first rows
  // and checked (packed layout only, genecodec.js), and a failure — an index
  // that cannot be read, or one not in the packed layout — fails the
  // load, which refuses the dataset with the reason (VIEWER.open's toast, or
  // recompose's).
  async _fetchShardRows(am, sec, want) {
    const recSize = am.record_size;
    let sh = this.shards.get(sec.section_id);
    const have = sh ? sh.n : 0;
    if (have >= want) return sh;
    const byteFrom = have * recSize;
    const byteTo = want * recSize - 1;
    const headers = have > 0 || want < sec.n_cells
      ? { Range: `bytes=${byteFrom}-${byteTo}` } : {};
    const needIndex = !!am.genes && !(sh && sh.geneIndex);
    let buf, gi = null;
    try {
      [buf, gi] = await Promise.all([
        fetch(this._shardUrl(sec, "cells.bin"), { headers }).then((r) => {
          if (!r.ok && r.status !== 206) {
            throw new Error(`section ${sec.section_id}: cells.bin HTTP ${r.status}`);
          }
          return r.arrayBuffer();
        }),
        needIndex ? apiGET(this._shardUrl(sec, "gene_index.json")).then((x) => {
          GENECODEC.checkIndex(x, `section ${sec.section_id}: gene_index.json`);
          return x;
        }) : null,
      ]);
    } catch (e) {
      if (this.atlasMeta !== am) return null;            // superseded: not this dataset's failure
      throw e;
    }
    if (this.atlasMeta !== am) return null;              // dataset moved on
    sh = this.shards.get(sec.section_id);
    // Evicted while in flight: our rows start at `have` and there is nothing
    // to append them to. Drop them; the next load starts from row 0.
    if ((sh ? sh.n : 0) !== have) return sh || null;

    const added = Math.floor(buf.byteLength / recSize);
    const total = have + added;
    const dv = new DataView(buf);
    const layout = am.record_layout;

    if (!sh) {
      sh = { n: 0, cap: 0, fields: {}, geneIndex: null, emb: new Map(), used: 0 };
      this.shards.set(sec.section_id, sh);
    }
    // Grow each field array to `total` and decode the newly-fetched rows.
    for (const col of layout) {
      if (col.role === "padding") continue;
      const Ctor = col.dtype === "f32" ? Float32Array
        : col.dtype === "u8" ? Uint8Array
          : col.dtype === "u16" ? Uint16Array
            : col.dtype === "u32" ? Uint32Array : null;
      if (!Ctor) continue;
      let arr = sh.fields[col.name];
      if (!arr || arr.length < total) {
        const next = new Ctor(total);
        if (arr) next.set(arr.subarray(0, have));
        arr = next;
        sh.fields[col.name] = arr;
      }
      for (let i = 0; i < added; i++) {
        const off = i * recSize + col.offset;
        arr[have + i] =
          col.dtype === "f32" ? dv.getFloat32(off, true)
            : col.dtype === "u8" ? dv.getUint8(off)
              : col.dtype === "u16" ? dv.getUint16(off, true)
                : dv.getUint32(off, true);
      }
    }
    if (gi && !sh.geneIndex) sh.geneIndex = gi;
    sh.n = total;
    this._touch(sh);
    return sh;
  },

  _touch(sh) { if (sh) sh.used = ++this._useTick; },

  // Least recently used first, never a shard of the current composition or
  // one with a load in flight. Called once a new composition is in place
  // (_composeMeta), when nothing still reads the old one's shards.
  _evictShards() {
    let rows = 0;
    for (const sh of this.shards.values()) rows += sh.n;
    if (rows <= this.SHARD_CACHE_ROWS) return 0;
    const keep = new Set(this.slices.map(sl => sl.section_id));
    for (const id of this._shardLoads.keys()) keep.add(id);
    const cand = [...this.shards.entries()].filter(([id]) => !keep.has(id))
      .sort((a, b) => (a[1].used || 0) - (b[1].used || 0));
    let dropped = 0;
    for (const [id, sh] of cand) {
      if (rows <= this.SHARD_CACHE_ROWS) break;
      rows -= sh.n;
      this.shards.delete(id);
      dropped++;
    }
    return dropped;
  },

  /** Rows of section `i` the current LOD level asks for. */
  _targetCount(i, L) {
    const sec = this.atlasMeta.sections[i];
    return (sec.lod_cells && sec.lod_cells[L] != null)
      ? sec.lod_cells[L]
      : Math.max(1, Math.round(sec.n_cells * this.lodFraction(L)));
  },

  async _loadSelected() {
    const token = this._reqToken;
    const L = this.resolveLod(this.selected);
    this._lodLevel = L;
    // Shards are a cache (raising detail appends the missing tail; see
    // _evictShards for what leaves it). The COMPOSITION is a prefix of that
    // cache, so lowering detail is a cheap re-slice rather than a refetch —
    // which is why the target count is tracked separately from what happens
    // to be resident.
    let want = 0;
    for (const i of this.selected) want += this._targetCount(i, L);
    // Residual overshoot: demoting to the coarsest LOD level is not always
    // enough (5% of a big enough selection can still clear the ceiling), so
    // trim every section by the SAME factor. A uniform factor keeps each shard
    // a uniform prefix — the property the whole LOD scheme rests on — so the
    // montage loses density evenly instead of losing whole sections, and the
    // cohort's composition is preserved.
    const trim = want > this.MAX_CELLS ? this.MAX_CELLS / want : 1;
    this._targets = new Map();
    let shown = 0;
    for (const i of this.selected) {
      const t = Math.max(1, Math.floor(this._targetCount(i, L) * trim));
      this._targets.set(this.atlasMeta.sections[i].section_id, t);
      shown += t;
    }
    // What the Detail setting asked for, so the notice can name the shortfall.
    const askedLevel = this.requestedLod();
    let asked = 0;
    for (const i of this.selected) asked += this._targetCount(i, askedLevel);
    this.cap = shown < asked ? { asked, shown, level: L, level_asked: askedLevel } : null;

    await Promise.all(this.selected.map(
      i => this._loadShard(i, this._targets.get(this.atlasMeta.sections[i].section_id), token)));
    return token === this._reqToken;
  },

  // ---- composition --------------------------------------------------------

  /**
   * Grid layout for the given sections. Ported from
   * backend/convert.py::_compute_grid_layout, with the column count made a
   * parameter (a large atlas needs more than that function's hard cap of 3)
   * and each section centred in its cell.
   */
  computeLayout(sections, cols) {
    const n = sections.length;
    let ncols = cols;
    if (!ncols || ncols === "auto") {
      ncols = n <= 2 ? Math.max(n, 1)
        : n <= 4 ? 2
          : n <= 9 ? 3
            : Math.ceil(Math.sqrt(n));
    }
    ncols = Math.max(1, Math.min(ncols | 0, Math.max(1, n)));
    const nrows = Math.max(1, Math.ceil(n / ncols));

    const colW = new Array(ncols).fill(0);
    const rowH = new Array(nrows).fill(0);
    sections.forEach((s, i) => {
      const c = i % ncols, r = (i / ncols) | 0;
      colW[c] = Math.max(colW[c], s.width);
      rowH[r] = Math.max(rowH[r], s.height);
    });
    const avg = (colW.reduce((a, b) => a + b, 0) + rowH.reduce((a, b) => a + b, 0)) /
      Math.max(1, colW.length + rowH.length);
    const gap = avg * 0.08;

    const colOff = [0], rowOff = [0];
    for (let c = 1; c < ncols; c++) colOff.push(colOff[c - 1] + colW[c - 1] + gap);
    for (let r = 1; r < nrows; r++) rowOff.push(rowOff[r - 1] + rowH[r - 1] + gap);

    const offsets = sections.map((s, i) => {
      const c = i % ncols, r = (i / ncols) | 0;
      return {
        x: colOff[c] + (colW[c] - s.width) / 2,
        y: rowOff[r] + (rowH[r] - s.height) / 2,
      };
    });
    return {
      cols: ncols, rows: nrows, gap, offsets,
      total_width: colOff[ncols - 1] + colW[ncols - 1],
      total_height: rowOff[nrows - 1] + rowH[nrows - 1],
    };
  },

  /** Build `this.meta` + `this.slices` + `this.layout` for the current selection. */
  _composeMeta() {
    const am = this.atlasMeta;
    const secs = [];
    const slices = [];
    let start = 0;
    for (const i of this.selected) {
      const src = am.sections[i];
      const sh = this.shards.get(src.section_id);
      if (!sh) continue;
      // Prefix of the resident shard, not the whole shard: lowering Detail
      // must actually shrink the composition even though the cache still
      // holds the rows from a previous, finer level.
      const target = this._targets?.get(src.section_id);
      const count = Math.min(sh.n, target != null ? target : sh.n);
      if (!count) continue;
      slices.push({ atlasIndex: i, section_id: src.section_id, start, count });
      secs.push({ ...src, index: secs.length, atlas_index: i, n_cells: count });
      start += count;
    }
    this.slices = slices;
    const layout = this.computeLayout(secs, this.columns);
    this.layout = layout;
    secs.forEach((s, i) => {
      s.offset_x = layout.offsets[i].x;
      s.offset_y = layout.offsets[i].y;
    });

    // Section covariates (condition, batch, genotype…) are section-level
    // facts, but every categorical consumer in the app — the Cats tab, Stats,
    // Alluvial, cross-tab focus — works on per-cell fields. Projecting each
    // grouping covariate down to a per-cell field is what lets a user colour a
    // joint UMAP by condition and actually see batch structure. Cheap: one u8
    // per cell per covariate.
    const covFields = (am.section_covariates || [])
      .filter(c => c.is_grouping)
      .map(c => ({
        name: `cat_sec_${c.name.replace(/[^A-Za-z0-9_.-]+/g, "_")}`,
        source_obs: c.name,
        label: c.label,
        levels: c.levels,
        colors: c.colors,
        dtype: "u8",
        missing_idx: 255,
        is_user_custom: true,
        from_section_covariate: true,
      }))
      .filter(c => c.levels.length >= 2 && c.levels.length <= 254);
    this._covFields = covFields;

    this.meta = {
      ...am,
      extra_categorical: (am.extra_categorical || []).concat(covFields),
      n_cells: start,
      n_sections: secs.length,
      sections: secs,
      section_levels: secs.map(s => s.section_id),
      section_obs: "section_id",
      layout: {
        total_width: layout.total_width,
        total_height: layout.total_height,
        grid_cols: layout.cols,
        grid_rows: layout.rows,
      },
      // The composed record carries a section index the shards do not (each
      // shard is implicitly one section); declare it so _buildColors's
      // per-section visibility/focus path and the Alluvial "Section"
      // descriptor both find `fields.section_idx`.
      record_layout: am.record_layout
        .filter(c => c.role !== "padding")
        .concat([{ name: "section_idx", dtype: "u16", role: "section", offset: -1 }]),
      atlas_total_cells: am.n_cells,
      atlas_n_sections: am.sections.length,
      atlas_lod_level: this._lodLevel,
      // Fraction of the SELECTED sections' cells that made it onto the canvas.
      // Derived from the composition rather than read off lod_fractions, so it
      // stays honest when the ceiling trimmed below the level's own fraction.
      atlas_lod_fraction: (() => {
        const sel = this.totalCells(this.selected);
        return sel > 0 ? Math.min(1, start / sel) : this.lodFraction(this._lodLevel);
      })(),
      atlas_capped: this.cap ? { ...this.cap } : null,
      atlas_max_cells: this.MAX_CELLS,
      atlas_version: ++this.version,
      // An embedding or a channel matrix fitted section by section applies only
      // while a single section is shown; a shared one to any selection
      // (embeddingIsMeaningful, util.js).
      embeddings: (am.embeddings || []).filter(e => e.shared === true || secs.length === 1),
      obsm_matrices: (am.obsm_matrices || []).filter(m => m.shared === true || secs.length === 1),
    };
    this._refreshFingerprint();
    // The new composition is in place: nothing reads the previous one's
    // shards any more, so this is where the cache may shrink.
    this._evictShards();
  },

  /**
   * Fill VIEWER.fields / VIEWER.positions from the loaded shards.
   * Replaces VIEWER._loadCellsBin() for atlas datasets.
   */
  fillFields(viewer) {
    const am = this.atlasMeta;
    const n = this.meta.n_cells;
    const fields = {};
    const cols = am.record_layout.filter(c => c.role !== "padding");
    for (const col of cols) {
      const Ctor = col.dtype === "f32" ? Float32Array
        : col.dtype === "u8" ? Uint8Array
          : col.dtype === "u16" ? Uint16Array : Uint32Array;
      fields[col.name] = new Ctor(n);
    }
    fields.section_idx = new Uint16Array(n);
    for (const cf of (this._covFields || [])) fields[cf.name] = new Uint8Array(n);

    const is3d = am.spatial?.mode === "3d";
    for (let si = 0; si < this.slices.length; si++) {
      const sl = this.slices[si];
      const sh = this.shards.get(sl.section_id);
      const sec = this.meta.sections[si];
      for (const col of cols) {
        const src = sh.fields[col.name];
        if (!src) continue;
        fields[col.name].set(src.subarray(0, sl.count), sl.start);
      }
      // Apply the runtime grid offset. Shard coordinates are section-local
      // (their bbox starts at 0), so this is a pure translation.
      const xs = fields.x, ys = fields.y;
      const ox = sec.offset_x, oy = sec.offset_y;
      for (let i = 0; i < sl.count; i++) {
        xs[sl.start + i] += ox;
        ys[sl.start + i] += oy;
      }
      fields.section_idx.fill(si, sl.start, sl.start + sl.count);
      // Every cell of a section carries that section's covariate values.
      for (const cf of (this._covFields || [])) {
        const v = sec.covariates?.[cf.source_obs];
        const k = cf.levels.indexOf(String(v));
        fields[cf.name].fill(k >= 0 ? k : 255, sl.start, sl.start + sl.count);
      }
    }

    // The coarser cell-type levels as per-cell fields (HIERARCHY.addLevelFields).
    if (typeof HIERARCHY !== "undefined") HIERARCHY.addLevelFields(this.meta, fields);
    viewer.fields = fields;
    const pos = new Float32Array(n * 3);
    const xs = fields.x, ys = fields.y, zs = fields.z;
    for (let i = 0; i < n; i++) {
      pos[i * 3] = xs[i];
      pos[i * 3 + 1] = ys[i];
      pos[i * 3 + 2] = zs ? zs[i] : 0;
    }
    viewer.positions = pos;
    if (is3d && viewer.view3D) {
      const r = viewer._dataRange();
      viewer.slabs = {};
      for (const axis of (typeof SLAB_AXES !== "undefined" ? SLAB_AXES : [])) {
        const [lo, hi] = r[axis.key];
        viewer.slabs[axis.key] = { full: [lo, hi], min: lo, max: hi };
      }
    }
  },

  /**
   * Composed gene index — per-gene nnz/max summed over the loaded shards. A
   * slice the ceiling trimmed below its level counts its level's nnz, so there
   * the total is an upper bound (fetchGene keeps only the composed rows).
   */
  buildGeneIndex() {
    const am = this.atlasMeta;
    if (!am.genes) return null;
    const names = am.genes.genes || [];
    const nG = names.length;
    const nnz = new Array(nG).fill(0);
    const maxc = new Array(nG).fill(0);
    for (const sl of this.slices) {
      const sh = this.shards.get(sl.section_id);
      const gi = sh && sh.geneIndex;
      if (!gi) continue;
      const L = this._lodLevel;
      const cuts = gi.lod_cuts && gi.lod_cuts[L];
      for (let g = 0; g < nG; g++) {
        nnz[g] += cuts ? cuts[g] : (gi.nnz[g] || 0);
        if (gi.max_counts[g] > maxc[g]) maxc[g] = gi.max_counts[g];
      }
    }
    return {
      n_cells: this.meta.n_cells,
      n_genes: nG,
      value_dtype: am.genes.value_dtype,
      // Values normalised in the files (meta.genes.values): the record every
      // reader undoes a stored log by, as a plain dataset's gene index has it.
      ...(am.genes.transform ? { transform: am.genes.transform } : {}),
      index_dtype: "u4",
      genes: names,
      nnz,
      max_counts: maxc,
      total_nnz: nnz.reduce((a, b) => a + b, 0),
      atlas: true,
    };
  },

  /**
   * Composed sparse gene vector: {indices: Uint32Array, values: Float32Array}
   * over CURRENT composed cell indices. One ranged fetch per shard at full
   * detail, two at a reduced one (see _readGeneBlock).
   *
   * At LOD level L only the first `lod_cuts[L][g]` entries of a gene's column
   * are within the loaded prefix, and because the column's indices are sorted
   * ascending those entries are exactly the head of the block — so the fetch
   * is a byte range, not a download-then-filter.
   */
  async fetchGene(geneName, token) {
    const am = this.atlasMeta;
    const gi0 = this.shards.get(this.slices[0]?.section_id)?.geneIndex;
    if (!gi0) return { indices: new Uint32Array(0), values: new Float32Array(0) };
    const g = gi0.genes.indexOf(geneName);
    if (g < 0) return { indices: new Uint32Array(0), values: new Float32Array(0) };
    const L = this._lodLevel;

    const parts = await Promise.all(this.slices.map(async (sl) => {
      const sh = this.shards.get(sl.section_id);
      const gi = sh && sh.geneIndex;
      if (!gi) return null;
      const nnzFull = gi.nnz[g] | 0;
      // An empty gene is nnz 0 AND length 0; one without the other is a broken
      // index, never an empty gene. Checked before the level-of-detail cut, so
      // a cut of 0 cannot hide it.
      if ((nnzFull === 0) !== (gi.lengths[g] === 0)) {
        throw new Error(`section ${sl.section_id}: gene_index.json gives gene ${geneName} ` +
                        `${gi.nnz[g]} entries with a ${gi.lengths[g]}-byte block`);
      }
      if (!nnzFull) return null;
      const cut = gi.lod_cuts && gi.lod_cuts[L] != null
        ? (gi.lod_cuts[L][g] | 0) : nnzFull;
      if (!cut) return null;
      const sec = am.sections[sl.atlasIndex];
      const got = await this._readGeneBlock(this._shardUrl(sec, "gene_counts.bin"), gi, g, cut,
                                            `section ${sl.section_id}`);
      // A slice the ceiling trimmed below its level composes only its first
      // sl.count rows, while the level's cut runs to the level's row count.
      // Indices ascend, so the composed rows' entries are a prefix of the block;
      // the rest would land on the next section's cells.
      let k = got.indices.length;
      if (k && got.indices[k - 1] >= sl.count) {
        let lo = 0;
        while (lo < k) { const mid = (lo + k) >> 1; if (got.indices[mid] < sl.count) lo = mid + 1; else k = mid; }
        return { start: sl.start, idx: got.indices.subarray(0, k), raw: got.values.subarray(0, k) };
      }
      return { start: sl.start, idx: got.indices, raw: got.values };
    }));

    if (token != null && token !== this._reqToken) return null;

    let total = 0;
    for (const p of parts) if (p) total += p.idx.length;
    const indices = new Uint32Array(total);
    const values = new Float32Array(total);
    let w = 0;
    for (const p of parts) {
      if (!p) continue;
      for (let i = 0; i < p.idx.length; i++) {
        indices[w] = p.start + p.idx[i];
        values[w] = p.raw[i];
        w++;
      }
    }
    return { indices, values };
  },

  /**
   * One gene of one shard, or its first `cut` entries, from the shard's
   * gene_counts.bin in the packed layout (genecodec.js): {indices: Uint32Array,
   * values: Uint16Array | Float32Array}, decoded with the shard's own
   * value_dtype.
   *
   *   the whole gene   ONE Range, the block (lengths[g] bytes), decoded whole;
   *   a prefix         TWO Ranges at once, placed by the index's escape counts
   *                    (n_esc_idx, n_esc_val): the header, the escapes and the
   *                    first `cut` gap bytes; and the first `cut` values.
   *
   * The block's own header must agree with those counts: the values were read
   * from where the counts put them, and a disagreement would decode the wrong
   * bytes into plausible numbers.
   */
  async _readGeneBlock(url, gi, g, cut, what) {
    const nnz = gi.nnz[g] | 0, vd = gi.value_dtype;
    const base = gi.offsets[g], len = gi.lengths[g];
    const ne = gi.n_esc_idx[g], nv = gi.n_esc_val[g];
    const lay = GENECODEC.layout(nnz, ne, nv, vd);
    if (lay.end !== len) {
      throw new Error(`${what}: gene_index.json gives gene ${g} ${len} bytes, its escape counts ${lay.end}`);
    }
    if (cut >= nnz) {
      return GENECODEC.decode(await this._fetchRange(url, base, len, what), nnz, vd);
    }
    const vSize = vd === "f32" ? 4 : 1;
    const [head, vals] = await Promise.all([
      this._fetchRange(url, base, lay.dAt + cut, what),
      this._fetchRange(url, base + lay.vAt, cut * vSize, what),
    ]);
    const h = GENECODEC.head(new Uint8Array(head), 0);
    if (h.nEscIdx !== ne || h.nEscVal !== nv) {
      throw new Error(`${what}: gene ${g}'s block header (${h.nEscIdx}, ${h.nEscVal}) ` +
                      `disagrees with gene_index.json (${ne}, ${nv})`);
    }
    return GENECODEC.decode(head, nnz, vd, cut, vals);
  },

  // `length` bytes of `url` from byte `from`. A server that ignores Range
  // answers 200 with the whole file; the wanted bytes are cut out of it.
  async _fetchRange(url, from, length, what) {
    const r = await fetch(url, { headers: { Range: `bytes=${from}-${from + length - 1}` } });
    if (!r.ok) throw new Error(`${what}: gene_counts.bin HTTP ${r.status}`);
    const buf = await r.arrayBuffer();
    if (buf.byteLength === length) return buf;
    if (r.status === 200 && buf.byteLength >= from + length) return buf.slice(from, from + length);
    throw new Error(`${what}: gene_counts.bin gave ${buf.byteLength} bytes for a ${length}-byte range`);
  },

  /**
   * Channel `ci` of the channel matrix `name` over the composition: a
   * Float32Array of n_cells, NaN where a section has no such matrix; null for
   * an unknown matrix. Each shard keeps a channel as one block in its own row
   * order (meta.sections[i].obsm[name].offsets), so a section's cells in the
   * composition are the block's first `count` values: one Range read each.
   */
  async fetchObsmChannel(name, ci) {
    const am = this.atlasMeta;
    if (!(am.obsm_matrices || []).some(m => m.name === name)) return null;
    const out = new Float32Array(this.meta.n_cells).fill(NaN);
    await Promise.all(this.slices.map(async (sl) => {
      const sec = am.sections[sl.atlasIndex];
      const o = sec.obsm && sec.obsm[name];
      const from = o && o.offsets ? o.offsets[ci] : undefined;
      if (from == null || !sl.count) return;
      const length = sl.count * 4;
      const r = await fetch(this._shardUrl(sec, o.file),
        { headers: { Range: `bytes=${from}-${from + length - 1}` } });
      if (!r.ok && r.status !== 206) return;
      let buf = await r.arrayBuffer();
      if (buf.byteLength !== length) {
        if (r.status !== 200 || buf.byteLength < from + length) return;
        buf = buf.slice(from, from + length);
      }
      out.set(new Float32Array(buf), sl.start);
    }));
    return out;
  },

  /** Composed embedding coordinates (Float32Array of 2n), or null. */
  async fetchEmbedding(embName) {
    const am = this.atlasMeta;
    const spec = (am.embeddings || []).find(e => e.name === embName);
    if (!spec) return null;
    const out = new Float32Array(this.meta.n_cells * 2);
    await Promise.all(this.slices.map(async (sl) => {
      const sh = this.shards.get(sl.section_id);
      let arr = sh.emb.get(embName);
      if (!arr || arr.length < sl.count * 2) {
        const sec = am.sections[sl.atlasIndex];
        const r = await fetch(this._shardUrl(sec, spec.file),
          { headers: { Range: `bytes=0-${sl.count * 8 - 1}` } });
        if (!r.ok && r.status !== 206) return;
        arr = new Float32Array(await r.arrayBuffer());
        sh.emb.set(embName, arr);
      }
      out.set(arr.subarray(0, sl.count * 2), sl.start * 2);
    }));
    return out;
  },

  /**
   * The composition descriptor the backend needs to rebuild this exact cell
   * index space (see backend/atlas.py::compose_cells). Attach it to any
   * request whose body carries cell indices — region summary, colocalization,
   * neighborhood — or the server will interpret index i against a different
   * set of cells.
   */
  composition() {
    if (!this.active || !this.meta) return null;
    return this.slices.map((sl, i) => ({
      section_id: sl.section_id,
      count: sl.count,
      offset_x: this.meta.sections[i].offset_x,
      offset_y: this.meta.sections[i].offset_y,
    }));
  },

  /** Add `atlas_composition` to a request body when an atlas is active. */
  tag(body) {
    const c = this.composition();
    if (c) body.atlas_composition = c;
    return body;
  },

  /**
   * The sections a statistic runs on, in words, for a panel to show beside its
   * result: "3 of 9 sections" or "all 9 sections" (", all cells" appended with
   * `allCells`, for a statistic the server computes from every cell of them);
   * "" outside an atlas.
   */
  scopeText({ allCells = false } = {}) {
    if (!this.active || !this.meta) return "";
    const m = this.meta, total = m.atlas_n_sections, shown = m.n_sections;
    const secs = shown === total ? `all ${total} section${total === 1 ? "" : "s"}`
      : `${shown} of ${total} section${total === 1 ? "" : "s"}`;
    return allCells ? `${secs}, all cells` : secs;
  },

  /** The share of the shown sections' cells the browser holds: 1 at full detail and outside an atlas. */
  sampleFraction() {
    if (!this.active || !this.meta) return 1;
    const f = this.meta.atlas_lod_fraction;
    return Number.isFinite(f) && f > 0 ? Math.min(1, f) : 1;
  },

  /**
   * "50% sample" when what a panel counts in the browser comes from fewer than
   * all the cells of the shown sections; "" at full detail and outside an atlas.
   */
  sampleText() {
    const f = this.sampleFraction();
    return f < 1 ? `${(f * 100).toFixed(f < 0.1 ? 1 : 0)}% sample` : "";
  },

  // ---- composition fingerprint (assistant view-awareness / atlas selection) --
  //
  // Anchors the assistant's atlas-selection security check (see
  // backend/agent.py::_bind_atlas_selection and backend/atlas.py::
  // fingerprint_composition, which this MUST hash identically to — same
  // canonicalization, same field order, same integer-scaled offsets, so the
  // two never disagree over a float-formatting quirk). NOT itself a security
  // boundary: a client controls both the composition and the fingerprint it
  // sends, so this catches accidental DRIFT (a recompose between drawing a
  // lasso and sending the message), not forgery.
  //
  // Computed asynchronously (crypto.subtle.digest) and cached against the
  // version it was computed for, because a lasso can be drawn and sent
  // within milliseconds of a recompose — compositionFingerprint() is a
  // SYNCHRONOUS read of that cache and returns null rather than a stale
  // value when the async compute for the CURRENT version has not landed yet.
  _fingerprintCache: { version: -1, value: null },

  async _computeFingerprint() {
    const comp = this.composition();
    if (!comp) return null;
    const canon = comp.map(e => [
      String(e.section_id), e.count | 0,
      Math.round((e.offset_x || 0) * 1000),
      Math.round((e.offset_y || 0) * 1000),
    ]);
    const dataset = (typeof VIEWER !== "undefined" && VIEWER.meta && VIEWER.meta.name) || "";
    const payload = `${dataset}|${this.version}|${JSON.stringify(canon)}`;
    const bytes = new TextEncoder().encode(payload);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = Array.from(new Uint8Array(digest))
      .map(b => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
    return `sha256:${hex}`;
  },

  _refreshFingerprint() {
    const v = this.version;
    this._computeFingerprint()
      .then(fp => { if (this.version === v) this._fingerprintCache = { version: v, value: fp }; })
      .catch(() => { if (this.version === v) this._fingerprintCache = { version: v, value: null }; });
  },

  /** The current composition's fingerprint, or null if not (yet) computed —
   * callers MUST treat null as "not ready" and never substitute a stale one
   * (see VIEW_CONTEXT.build() / assistant.js's atlas selection branch). */
  compositionFingerprint() {
    return (this._fingerprintCache.version === this.version)
      ? this._fingerprintCache.value : null;
  },

  // ---- recomposition ------------------------------------------------------

  /**
   * Reload / relayout for the current selection and push the result into
   * VIEWER. Keeps the active tab and the painting tab, because a section
   * selection change is a change of *what is shown*, not of what the user is
   * looking at.
   */
  async recompose(opts) {
    if (!this.active) return;
    const token = ++this._reqToken;
    this._loading = true;
    this.renderStrip();
    this._setStatus("Loading…");
    const V0 = typeof VIEWER !== "undefined" ? VIEWER : null;
    let held = false;              // a repaint hold is open (see below)
    try {
      const ok = await this._loadSelected();
      if (!ok || token !== this._reqToken) return;
      this._composeMeta();
      const V = VIEWER;
      // Embedding geometry does not survive a composition change: the cell
      // index space it was fetched against no longer exists, and a per-section
      // embedding does not apply to several sections (see
      // embeddingIsMeaningful in util.js). Unwind to spatial BEFORE fillFields
      // overwrites V.positions — setGeometry("spatial") would otherwise restore
      // positionsSpatial, an array sized to the OLD composition. Where the
      // embedding still applies to the new composition it is re-entered below,
      // so adding a section to a shared UMAP, or stepping through a series
      // with [ / ], keeps the user on the UMAP.
      const wasEmbed = V.geometryMode === "embedding" ? V.embedName : null;
      if (wasEmbed) {
        V.positionsSpatial = null;
        V.embedName = null;
        V.geometryMode = "spatial";
        if (V._wasView3D !== undefined) { V.view3D = V._wasView3D; V._wasView3D = undefined; }
      }
      V.meta = this.meta;
      // Everything from here to the repaint at the end asks for a repaint of
      // its own; hold them and repaint once. Reading VIEWER._lastColors
      // inside the hold still gets current colours.
      if (typeof V.holdRepaints === "function") { V.holdRepaints(); held = true; }
      this.fillFields(V);
      V.geneIndex = this.buildGeneIndex();
      V.geneCache.clear();
      V.obsmCache.clear();
      V.embedPositions.clear();
      V.embedHasCoord.clear();
      V.sectionVisibility = new Uint8Array(this.meta.sections.length).fill(1);
      V.sectionFocus = null;
      // Index-space changed under every tool that stores cell indices.
      V.setSelectionOutline(null);
      V.clearHighlight?.();
      V.clearNeighborhood?.();
      V._alluvialMask = null;
      V._markerCache = {};
      if (typeof POLYGON !== "undefined") POLYGON.closeSession();
      if (typeof VOLSEL !== "undefined") VOLSEL.resetForDatasetSwitch();
      if (typeof VIOLIN !== "undefined") VIOLIN.resetForDatasetSwitch();
      if (typeof ALLUVIAL !== "undefined") ALLUVIAL.resetForDatasetSwitch();
      if (typeof PATHWAY_GALLERY !== "undefined") PATHWAY_GALLERY.resetForDatasetSwitch();
      if (typeof CELL_TYPE_DISTRIBUTION !== "undefined") CELL_TYPE_DISTRIBUTION.resetForDatasetSwitch();
      // A tool's vector glyphs: their anchors are coordinates in the
      // PREVIOUS composition, and recompose() moves every section on the layout
      // grid without routing through VIEWER.open(), so the cleanup block there
      // is not reached. Left alone, the arrows would sit exactly where they
      // were while the tissue underneath them moved.
      if (typeof PVVectorGlyphs !== "undefined") PVVectorGlyphs.resetForDatasetSwitch();
      // A tool's result: its map is indexed by the PREVIOUS composition's cells.
      if (typeof PLUGINS !== "undefined") PLUGINS.onCompositionChanged?.();
      // Gating: its channel arrays and GPU attribute index the PREVIOUS
      // composition's cells. It stays open, keeps the gate and the channel
      // choices, and reloads both channels for the new composition.
      if (typeof GATING !== "undefined") GATING.onCompositionChanged?.();
      // Every analysis that keeps a result per dataset: that result is of the
      // PREVIOUS sections, or of the previous sample of them. Each drops it,
      // and one on screen asks again for the new composition. One failing
      // must not stop the others, nor the recomposition.
      const recount = (m, name) => {
        try { m.onCompositionChanged?.(); } catch (e) { console.error(`[atlas] ${name}.onCompositionChanged`, e); }
      };
      if (typeof DIFFEXP !== "undefined") recount(DIFFEXP, "DIFFEXP");
      if (typeof MORAN !== "undefined") recount(MORAN, "MORAN");
      if (typeof LIGAND_RECEPTOR !== "undefined") recount(LIGAND_RECEPTOR, "LIGAND_RECEPTOR");
      if (typeof COLOCALIZATION !== "undefined") recount(COLOCALIZATION, "COLOCALIZATION");
      if (typeof COMPARE !== "undefined") recount(COMPARE, "COMPARE");
      if (typeof LENS !== "undefined") recount(LENS, "LENS");
      if (typeof NICHE_ENRICHMENT !== "undefined") recount(NICHE_ENRICHMENT, "NICHE_ENRICHMENT");
      if (typeof MARKER_DOTPLOT !== "undefined") recount(MARKER_DOTPLOT, "MARKER_DOTPLOT");
      if (typeof RIDGELINE !== "undefined") recount(RIDGELINE, "RIDGELINE");
      V._invalidateMinimapCache?.();
      V._gizmoCloudKey = null;
      V._neighborhoodAutoCache?.clear();
      V.paintHash++;

      // Rebuild the tab panels against the new composition, then restore the
      // tab the user was on (TABS.build auto-activates the first one).
      const prevActive = TABS.activeId;
      const prevPainting = TABS.paintingId;
      TABS.build(this.meta, V._ctx());
      if (prevActive && TABS.built.some(t => t.id === prevActive)) {
        TABS.activate(prevActive, V._ctx());
      }
      if (prevPainting && TABS.built.some(t => t.id === prevPainting)) {
        const t = TABS.built.find(x => x.id === prevPainting);
        if (t && !t.mounted) { try { t.mod.build(t.panel, V._ctx()); t.mounted = true; } catch (_) {} }
        if (t && t.mod.onActivate) { try { t.mod.onActivate(V._ctx()); } catch (_) {} }
        // TABS.build made fresh strip buttons, so the "this tab is painting"
        // phosphor dot has to be re-applied to the new one.
        TABS.markPainting(prevPainting);
      }

      // Re-enter the embedding where it still applies: a shared one for any
      // selection, a per-section one while a single section is shown.
      if (wasEmbed && embeddingIsMeaningful(this.meta, wasEmbed)) {
        // Not across an await: the geometry switch repaints with current colours.
        if (held) { held = false; V.releaseRepaints(true); }
        await V.setGeometry("embedding", wasEmbed);
      } else if (wasEmbed) {
        V._initDeck();                 // 2D-forced-for-embedding → dataset view
      }
      // The docked UMAP inset caches per-cell screen coordinates sized to the
      // composition it was prepared against; only VIEWER.open() re-preps it, so
      // a section change has to say so explicitly.
      if (typeof EMBEDINSET !== "undefined") EMBEDINSET.onCompositionChanged?.();

      if (!opts || opts.fit !== false) V._fitView(true);
      V._applyAutoStyle(false);
      if (held) { held = false; V.releaseRepaints(false); }   // this repaint is the owed one
      V.repaint();
      this._updateHeaderStats();
      this._capNotice();
      // A new cell index space: live panels rebuild whatever they index.
      V._emitLive?.("dataset", { reason: "composition", name: V.meta?.name, n: V.meta?.n_cells });
    } catch (e) {
      console.error("[atlas] recompose failed", e);
      TOASTA("Atlas: " + e.message, "err");
    } finally {
      // A failure inside the hold still owes the canvas its repaint.
      if (held && V0) { held = false; V0.releaseRepaints(true); }
      if (token === this._reqToken) {
        this._loading = false;
        this._setStatus("");
        this.renderStrip();
      }
    }
  },

  /** Geometry-only update (column count) — no refetch. */
  _applyLayoutToViewer() {
    const V = VIEWER;
    if (!V || !V.fields) return;
    V.meta = this.meta;
    this.fillFields(V);
    V._invalidateMinimapCache?.();
    V._gizmoCloudKey = null;
    V.paintHash++;
    V._fitView(true);
    V._applyAutoStyle(false);
    V.repaint();
    // Same cells, new montage positions.
    V._emitLive?.("dataset", { reason: "layout", name: V.meta?.name, n: V.meta?.n_cells });
  },

  // ---- QC sampling (used before the viewer opens) -------------------------

  /**
   * A cohort-wide uniform sample of an atlas's per-cell records, for callers
   * that need distributions rather than a picture — currently the QC violin,
   * which runs from the chooser BEFORE any composition exists.
   *
   * Returns `{n, buf, sections}` where `buf` is shard prefixes concatenated in
   * section order, byte-identical in layout to the `cells.bin` a non-atlas
   * dataset would serve, so the caller's existing DataView decode is unchanged.
   * Prefixes are valid samples because shard rows are a seeded permutation.
   *
   * `sections` carries `{start, count, fullStart}` per section: `start` indexes
   * the sample, `fullStart` the full cohort, which is what `qc_percell.bin`
   * (written over every cell in section order) is indexed by — see
   * `sampleQcPerCell`.
   */
  async sampleRecords(name, atlasMeta, budget = 400000) {
    const secs = atlasMeta.sections || [];
    const stride = atlasMeta.record_size | 0;
    const total = secs.reduce((a, s) => a + s.n_cells, 0);
    if (!secs.length || !stride || !total) return null;
    const frac = Math.min(1, budget / total);

    let start = 0, fullStart = 0;
    const plan = secs.map(s => {
      const count = Math.max(1, Math.min(s.n_cells, Math.round(s.n_cells * frac)));
      const e = { section_id: s.section_id, count, start, fullStart,
                  n_cells: s.n_cells, key: this.sectionKey(atlasMeta, s) };
      start += count; fullStart += s.n_cells;
      return e;
    });
    const n = start;

    const out = new Uint8Array(n * stride);
    await Promise.all(plan.map(async (p) => {
      const url = `/datasets/${encodeURIComponent(name)}/sections/` +
        `${encodeURIComponent(p.section_id)}/cells.bin?v=${p.key}`;
      const headers = p.count < p.n_cells
        ? { Range: `bytes=0-${p.count * stride - 1}` } : {};
      const r = await fetch(url, { headers });
      if (!r.ok && r.status !== 206) return;
      out.set(new Uint8Array(await r.arrayBuffer()).subarray(0, p.count * stride),
              p.start * stride);
    }));
    return { n, buf: out.buffer, sections: plan };
  },

  /**
   * The matching slices of `qc_percell.bin` for a `sampleRecords` plan.
   * The sidecar is FIELD-major over all cohort cells, so field f's section s
   * lives at `(f * nTotal + fullStart) * 4` — one Range per (field, section).
   */
  async sampleQcPerCell(name, atlasMeta, pc, plan, nSample) {
    if (!pc || !Array.isArray(pc.fields) || !pc.fields.length) return null;
    const nTotal = pc.n_cells | 0;
    // Keyed like the shards: the sidecar is rewritten whenever the atlas is.
    const key = contentKey(pc, (atlasMeta.sections || []).map(s => [s.section_id, s.n_cells, s.genes || null]));
    const url = `/datasets/${encodeURIComponent(name)}/${pc.file}?v=${key}`;
    const out = {};
    await Promise.all(pc.fields.map(async (id, f) => {
      const arr = new Float32Array(nSample);
      await Promise.all(plan.map(async (p) => {
        const base = (f * nTotal + p.fullStart) * 4;
        const r = await fetch(url,
          { headers: { Range: `bytes=${base}-${base + p.count * 4 - 1}` } });
        if (!r.ok && r.status !== 206) return;
        arr.set(new Float32Array(await r.arrayBuffer()), p.start);
      }));
      out[id] = arr;
    }));
    return out;
  },

  // ---- UI: the section strip ---------------------------------------------

  init() {
    if (this._stripBuilt) return;
    const stage = document.getElementById("viewer-stage");
    if (!stage) return;
    this._stripBuilt = true;
    const el = document.createElement("div");
    el.id = "atlas-strip";
    el.hidden = true;
    el.innerHTML = `
      <div class="as-head">
        <span class="as-title">Sections</span>
        <span class="as-count" id="as-count">—</span>
        <span class="as-sep"></span>
        <label class="as-field">
          <span>Group</span>
          <select id="as-group" class="as-select"></select>
        </label>
        <label class="as-field">
          <span>Columns</span>
          <select id="as-cols" class="as-select">
            <option value="auto">Auto</option>
            <option value="1">1</option><option value="2">2</option>
            <option value="3">3</option><option value="4">4</option>
            <option value="5">5</option><option value="6">6</option>
            <option value="8">8</option><option value="10">10</option>
          </select>
        </label>
        <label class="as-field">
          <span>Detail</span>
          <select id="as-quality" class="as-select"></select>
        </label>
        <span class="as-sep"></span>
        <button class="as-btn" id="as-multi" type="button" aria-pressed="false"
                title="Multi-select: click sections to add or remove them">Multi</button>
        <button class="as-btn" id="as-all" type="button" title="Show every section">All</button>
        <button class="as-btn" id="as-clear" type="button" title="Show only the first selected section">Single</button>
        <span class="as-cap" id="as-cap" hidden></span>
        <span class="as-status" id="as-status"></span>
        <button class="as-collapse" id="as-collapse" type="button" title="Collapse the section strip"
                aria-label="Collapse the section strip">
          <span class="material-symbols-outlined">keyboard_double_arrow_down</span>
        </button>
      </div>
      <div class="as-scroller" id="as-scroller"><div class="as-track" id="as-track"></div></div>`;
    stage.appendChild(el);

    document.getElementById("as-cols").onchange = (e) =>
      this.setColumns(e.target.value === "auto" ? "auto" : parseInt(e.target.value, 10));
    document.getElementById("as-quality").onchange = (e) =>
      this.setQuality(e.target.value === "full" ? "full" : parseInt(e.target.value, 10));
    document.getElementById("as-group").onchange = () => this.renderStrip();
    document.getElementById("as-multi").onclick = () => this.setMulti(!this.multi);
    document.getElementById("as-all").onclick = () => this.selectAll();
    document.getElementById("as-clear").onclick = () =>
      this.only(this.selected[0] ?? 0);
    document.getElementById("as-collapse").onclick = () => this.toggleCollapsed();
    this._wireDragScroll(document.getElementById("as-scroller"));
    this._wireKeys();
  },

  toggleCollapsed() {
    const el = document.getElementById("atlas-strip");
    if (!el) return;
    const now = !el.classList.contains("collapsed");
    el.classList.toggle("collapsed", now);
    STORE.set(`atlas.${this.name}.collapsed`, now);
    const ic = document.querySelector("#as-collapse .material-symbols-outlined");
    if (ic) ic.textContent = now ? "keyboard_double_arrow_up" : "keyboard_double_arrow_down";
  },

  _hideStrip() {
    const el = document.getElementById("atlas-strip");
    if (el) el.hidden = true;
  },

  /**
   * Progress readout for the composition pipeline.
   *
   * `#as-status` lives inside the section strip, and mount() is called after
   * TABS.build (deliberately: the strip's Group/Detail selects must reflect
   * the composition the tabs were just built against), so the FIRST load —
   * the slow one — runs before the strip exists.
   *
   * The strip has to be VISIBLE, not merely present: it is only `hidden` on a
   * dataset switch, never removed, so from the second atlas onward `#as-status`
   * exists throughout the load, and an existence check alone would report
   * into an invisible element.
   *
   * The fallback is `#viewer-stats`, the viewer header's own readout line.
   * It is static markup, it is already on screen (openDataset switches to the
   * viewer view before VIEWER.open runs), it is already THIS module's other
   * status surface (_updateHeaderStats writes it), and VIEWER.open overwrites
   * it with the real dataset stats the moment the load returns. So the message
   * is visible for exactly as long as the load takes — which a toast, with its
   * hard 3 s dismiss, is not. A toast fires once per distinct message on top of
   * that, because a header line is easy to miss on a screen the user has not
   * yet seen fill in.
   */
  _setStatus(msg) {
    const strip = document.getElementById("atlas-strip");
    const el = (strip && !strip.hidden) ? document.getElementById("as-status") : null;
    if (el) {
      el.textContent = msg || "";
      this._statusFallbackEl = null;
      this._statusToastKey = null;
      return;
    }
    if (msg) {
      const alt = document.getElementById("viewer-stats");
      if (alt) { alt.textContent = "·  " + msg; this._statusFallbackEl = alt; }
      if (msg !== this._statusToastKey) { this._statusToastKey = msg; TOASTA(msg); }
      return;
    }
    // Clear only what we wrote — never blank a stats line somebody else owns.
    if (this._statusFallbackEl) this._statusFallbackEl.textContent = "";
    this._statusFallbackEl = null;
    this._statusToastKey = null;
  },

  /** Called by VIEWER.open() after the tabs are built. */
  mount() {
    this.init();
    const el = document.getElementById("atlas-strip");
    if (!el) return;
    el.hidden = false;
    el.classList.toggle("collapsed",
      !!STORE.get(`atlas.${this.name}.collapsed`, false));

    // Group-by options: covariates that actually partition the sections.
    const gsel = document.getElementById("as-group");
    const covs = (this.atlasMeta.section_covariates || []).filter(c => c.is_grouping);
    gsel.innerHTML = `<option value="">None</option>` + covs.map(c =>
      `<option value="${escapeHtml(c.name)}">${escapeHtml(c.label)}</option>`).join("");
    const savedGroup = STORE.get(`atlas.${this.name}.group`, covs[0]?.name || "");
    gsel.value = covs.some(c => c.name === savedGroup) ? savedGroup : "";
    gsel.onchange = () => {
      STORE.set(`atlas.${this.name}.group`, gsel.value);
      this.renderStrip();
    };

    // Full first, then the samples from the finest down; the last level is
    // "full" itself (setQuality keeps one name for it).
    const q = document.getElementById("as-quality");
    const fr = this.atlasMeta.lod_fractions || [1];
    q.innerHTML = fr.map((f, i) => i === fr.length - 1
      ? `<option value="full">Full</option>`
      : `<option value="${i}">${Math.round(f * 100)}%</option>`).reverse().join("");
    this._syncControls();

    this._syncMultiButton();
    this.renderStrip();
    this._updateHeaderStats();
    this._capNotice(true);
  },

  _syncMultiButton() {
    const b = document.getElementById("as-multi");
    if (!b) return;
    b.classList.toggle("is-on", this.multi);
    b.setAttribute("aria-pressed", this.multi ? "true" : "false");
    b.title = this.multi
      ? "Multi-select is ON — click sections to add or remove them, Shift-click for a range. Click again to leave."
      : "Multi-select: click sections to add or remove them (or hold Ctrl/⌘ without it)";
  },

  /**
   * Surface the composed-cell ceiling when it trimmed the view.
   *
   * `silent` renders the persistent chip without the toast — used on mount, so
   * restoring a capped selection from a previous session does not greet the
   * user with a popup they never triggered.
   */
  _capNotice(silent) {
    const el = document.getElementById("as-cap");
    const cap = this.cap;
    if (el) {
      el.hidden = !cap;
      if (cap) {
        el.textContent = `Capped ${fmtCells(cap.shown)}`;
        el.title =
          `Showing ${fmtNum(cap.shown)} of the ${fmtNum(cap.asked)} cells this ` +
          `Detail asks for — ${fmtNum(this.MAX_CELLS)} is the most this viewer ` +
          `draws at once.\nThe sample stays uniform per section, so composition ` +
          `is unchanged.\nSelect fewer sections for full detail.`;
      }
    }
    // Toast once per transition INTO a capped state, and once when it lifts, so
    // repeatedly nudging a capped selection does not spam.
    const key = cap ? `${cap.asked}>${cap.shown}` : "";
    if (!silent && key !== (this._capToastKey || "")) {
      if (cap) {
        TOASTA(`Capped at ${fmtCells(cap.shown)} cells for smooth rendering — ` +
               `select fewer sections for full detail`);
      }
      this._capToastKey = key;
    } else if (silent) {
      this._capToastKey = key;
    }
  },

  _groupField() {
    const g = document.getElementById("as-group");
    return g ? g.value : "";
  },

  renderStrip() {
    const track = document.getElementById("as-track");
    if (!track || !this.atlasMeta) return;
    const secs = this.atlasMeta.sections;
    const group = this._groupField();
    const covMeta = (this.atlasMeta.section_covariates || [])
      .find(c => c.name === group);

    // Order: grouped runs keep the atlas order inside each group.
    let order = secs.map((_, i) => i);
    if (group) {
      const lv = covMeta ? covMeta.levels : [];
      order.sort((a, b) => {
        const ka = lv.indexOf(String(secs[a].covariates?.[group]));
        const kb = lv.indexOf(String(secs[b].covariates?.[group]));
        return ka !== kb ? ka - kb : a - b;
      });
    }

    const frag = document.createDocumentFragment();
    let lastGroup = null;
    for (const i of order) {
      const s = secs[i];
      const gv = group ? String(s.covariates?.[group] ?? "—") : null;
      if (group && gv !== lastGroup) {
        lastGroup = gv;
        const gh = document.createElement("button");
        gh.className = "as-group-head";
        gh.type = "button";
        gh.title = `Show all ${gv} sections`;
        const color = covMeta?.colors?.[gv] || "var(--text-muted)";
        gh.innerHTML =
          `<span class="as-group-dot" style="background:${color}"></span>` +
          `<span class="as-group-label">${escapeHtml(gv)}</span>`;
        gh.onclick = () => this.selectByCovariate(group, gv);
        frag.appendChild(gh);
      }

      const sel = this.isSelected(i);
      const tile = document.createElement("button");
      tile.type = "button";
      tile.className = "as-tile" + (sel ? " is-active" : "");
      tile.dataset.sec = String(i);
      tile.setAttribute("aria-pressed", sel ? "true" : "false");
      tile.title = `${s.label}\n${fmtCells(s.n_cells)} cells` +
        (group ? `\n${covMeta?.label || group}: ${s.covariates?.[group]}` : "") +
        (this.multi
          ? `\n\nClick: add or remove · Shift-click: select a range`
          : `\n\nClick: show only this · Ctrl/⌘-click: add or remove · Shift-click: select a range`);
      const cov = group ? String(s.covariates?.[group] ?? "") : "";
      const color = covMeta?.colors?.[cov] || "transparent";
      tile.innerHTML = `
        <span class="as-tile-bar" style="background:${color}"></span>
        <span class="as-check" aria-hidden="true"></span>
        <span class="as-thumb-wrap">
          <img class="as-thumb" alt="" draggable="false" loading="lazy"
               src="/datasets/${encodeURIComponent(this.name)}/sections/${encodeURIComponent(s.section_id)}/thumbnail.png?v=${this.sectionKey(this.atlasMeta, s)}"
               onerror="this.style.visibility='hidden'">
        </span>
        <span class="as-meta">
          <span class="as-name">${escapeHtml(s.label)}</span>
          <span class="as-cells">${fmtCells(s.n_cells)}</span>
        </span>`;
      tile.onclick = (e) => {
        if (this._dragMoved) return;
        // Multi-select clicks are deferred: the strip updates on the click and
        // the (expensive) reload waits for the burst to end. Isolating a single
        // section is a deliberate, one-shot act and commits immediately.
        if (e.shiftKey) { this.selectRange(i, { defer: true }); return; }
        if (this.multi || e.ctrlKey || e.metaKey) {
          this._anchor = i;
          this.toggle(i, { defer: true });
          return;
        }
        this._anchor = i;
        this.only(i);
      };
      tile.onmouseenter = () => this._setSectionHover(i, true);
      tile.onmouseleave = () => this._setSectionHover(i, false);
      frag.appendChild(tile);
    }
    // Every tile is about to be replaced, so any flick still in flight is
    // aiming at snap points that no longer exist and its rubber-band transform
    // would be stranded on the outgoing nodes. End it first (_wireDragScroll).
    if (this._railCancel) this._railCancel();
    track.replaceChildren(frag);
    track.classList.toggle("is-busy", this._loading);
    track.classList.toggle("is-multi", this.multi);

    const cEl = document.getElementById("as-count");
    if (cEl) {
      cEl.textContent = `${this.selected.length} / ${secs.length}`;
    }
    this._scrollActiveIntoView();
  },

  _scrollActiveIntoView() {
    const track = document.getElementById("as-track");
    const first = track?.querySelector(".as-tile.is-active");
    if (first && first.scrollIntoView) {
      first.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  },

  /** Hovering a rail tile focuses that section in the canvas (dim the rest). */
  _setSectionHover(atlasIdx, on) {
    if (!VIEWER || !this.meta) return;
    const composed = this.slices.findIndex(sl => sl.atlasIndex === atlasIdx);
    if (composed < 0) return;
    VIEWER.setSectionFocus(on ? composed : null);
  },

  _updateHeaderStats() {
    const el = document.getElementById("viewer-stats");
    if (!el || !this.meta) return;
    const m = this.meta;
    const frac = m.atlas_lod_fraction || 1;
    const bits = [
      `${fmtCells(m.n_cells)} cells`,
      `${m.n_sections} / ${m.atlas_n_sections} sections`,
      frac < 1 ? `${(frac * 100).toFixed(frac < 0.1 ? 1 : 0)}% sample` : "full detail",
      this.cap ? "capped" : "",
      m.genes ? `${fmtNum(m.genes.n_genes)} genes` : "",
    ];
    el.textContent = "·  " + bits.filter(Boolean).join("  ·  ");
  },

  // ---- interactions -------------------------------------------------------

  // Deceleration rate of the rail's momentum model. 0.998 is a normal scroll
  // feel; 0.99 would be snappier. Named once because the projection AND the
  // spring's coast ceiling are both derived from it.
  RAIL_DECEL: 0.998,

  /**
   * Momentum projection — the exponential decay form Apple ships, NOT the
   * physics-textbook v²/2a.
   * `v` is px/s; `d` is the deceleration rate.
   */
  _railProject(v, d) {
    const k = d == null ? this.RAIL_DECEL : d;
    return (v / 1000) * k / (1 - k);
  },

  /**
   * Rubber-banding. The further past the bound, the less the rail follows:
   * a hard stop reads as "frozen", continuous resistance reads as
   * "responsive, but there is nothing more here". The sign of `overshoot`
   * carries straight through.
   */
  _railRubberband(overshoot, dimension, constant = 0.55) {
    return (overshoot * dimension * constant) /
           (dimension + constant * Math.abs(overshoot));
  },

  /**
   * Grab-to-flick on the section rail.
   *
   * A row of section thumbnails in a horizontal dock is the one
   * unambiguously physical object in this app, so it gets the whole
   * vocabulary: 1:1 tracking with pointer capture, velocity handoff,
   * momentum projection onto a snap point and rubber-banded ends. Plain
   * `scrollLeft` arithmetic falls short on each count:
   *   · without setPointerCapture, `pointerleave` ends the drag, and pulling
   *     off the rail mid-throw drops the gesture;
   *   · without a velocity history, a release stops dead;
   *   · scrollLeft hard-clamps at 0 and max, so both ends are walls;
   *   · raw deltaY comes in whatever unit the device sends.
   *
   * ONE logical scalar drives all four inputs. `pos` is the scroll position
   * the gesture is ASKING for and is allowed to leave [0, max]; apply() is the
   * only writer, putting the in-range part on scrollLeft and turning whatever
   * is left over into a rubber-banded translate on the track. Drag, flick,
   * wheel and spring-back therefore share one state and hand off to each other
   * with no seam. Splitting it that way also keeps the boundary motion on a
   * compositor property: nothing layout-bound animates per frame.
   */
  _wireDragScroll(el) {
    if (!el || el._dragWired) return;
    el._dragWired = true;

    const VEL_WINDOW_MS = 80;   // release velocity over the final ~80 ms
    const HIST_MAX = 5;
    const ARM_PX = 4;           // drag threshold, px
    const REST_PX = 0.5;        // sub-pixel, so the spring stops invisibly
    const REST_VEL = 40;        // px/s
    // Longest coast the rail may take, derived rather than picked: the
    // projection above models deceleration as an exponential with time
    // constant τ = −1 / (1000·ln d), and the critically damped spring whose
    // motion IS that exponential has response 2πτ. A flick can therefore never
    // coast longer than the model it was projected from (≈3.1 s at d=0.998).
    const R_MAX = (2 * Math.PI) * (-1 / (1000 * Math.log(this.RAIL_DECEL)));

    let pos = 0;                // logical position; may sit outside [0, max]
    let maxC = 0;               // cached scroll range for the current gesture
    let vel = 0;                // live spring velocity, for re-targeting
    let raf = 0;                // in-flight spring frame id; 0 = settled
    let goal = 0;               // where the in-flight spring is headed
    let down = false, armed = false, pid = null, startX = 0, startPos = 0;
    const hist = [];            // last few {x, t} pointer samples

    const trackEl = () => el.querySelector(".as-track");
    const measureMax = () => (maxC = Math.max(0, el.scrollWidth - el.clientWidth));
    const reduced = () => !!(window.matchMedia &&
      matchMedia("(prefers-reduced-motion: reduce)").matches);
    // The rail settles on the app's own clock: --dur, which motion.js already
    // parsed at boot into PVMotion.D.base. Critically damped (damping 1.0)
    // — a scroll rail that oscillates around its snap point reads as broken,
    // and the honest overshoot on a hard flick comes out of the release
    // velocity rather than out of a bounce parameter.
    const response = () => (window.PVMotion && window.PVMotion.D &&
      window.PVMotion.D.base) || 0.32;

    // Hint the compositor only while motion is imminent, and take the hint
    // back afterwards: will-change on a row of <img> tiles is a real layer
    // promotion, not a free annotation. The same pair owns the
    // scroll-behaviour override, because the sheet's `scroll-behavior: smooth`
    // would otherwise put a browser-owned animation between us and every
    // scrollLeft write, and 1:1 tracking has to be literal.
    const hint = () => {
      el.style.scrollBehavior = "auto";
      const tr = trackEl();
      if (tr) tr.style.willChange = "transform";
    };
    const unhint = () => {
      el.style.scrollBehavior = "";
      const tr = trackEl();
      if (tr) tr.style.willChange = "";
    };

    // The one writer.
    const apply = () => {
      const clamped = Math.max(0, Math.min(maxC, pos));
      el.scrollLeft = clamped;
      const tr = trackEl();
      if (!tr) return;
      const over = pos - clamped;
      if (!over) {
        if (tr.style.transform) tr.style.transform = "";
        return;
      }
      // The shift is opposite the overshoot: pulling past the right end
      // drags the content left.
      const rb = this._railRubberband(over, el.clientWidth || 1);
      tr.style.transform = `translate3d(${-rb}px,0,0)`;
    };

    const stopSpring = () => { if (raf) { cancelAnimationFrame(raf); raf = 0; } };

    /**
     * Critically damped analytic spring on `pos`, entered at `v0` px/s.
     *
     * For damping ratio 1 the displacement d = pos − target has the closed
     * form d(t) = (d0 + (v0 + ω·d0)·t)·e^(−ω·t), so every frame is an
     * EVALUATION rather than an integration: it cannot drift, and restarting
     * it from the presentation value on interrupt is exact. GSAP is
     * vendored but ships no spring, and one behaviour does not justify a
     * second animation runtime.
     *
     * `momentum` picks the response from the handoff itself instead of from
     * --dur. Taking the base 0.32 s response for a flick is what turns a
     * gentle throw into a yank: the spring would have to ACCELERATE to cover
     * the projected distance in that time. Setting ω = v0/dist makes the
     * spring's own opening velocity exactly v0, which collapses the solution
     * to d(t) = d0·e^(−ωt) — a pure exponential decay, the same shape the
     * projection assumed, with no discontinuity at the seam.
     */
    const springTo = (to, v0, momentum) => {
      stopSpring();
      measureMax();
      const d0 = pos - to;
      vel = v0 || 0;
      goal = to;
      // Reduced motion gets the destination, not a vestibular ride.
      if (reduced() || (Math.abs(d0) < REST_PX && Math.abs(vel) < REST_VEL)) {
        pos = to; vel = 0; apply(); unhint(); return;
      }
      let R = Math.max(0.05, response());
      // Only when the release is already carrying the rail TOWARD the target;
      // a release moving away has to be turned around, and that is the base
      // reposition (damping 1.0, response ≈0.4), not a coast.
      if (momentum && vel * -d0 > 0) {
        R = Math.min(R_MAX, Math.max(R, (2 * Math.PI) * Math.abs(d0 / vel)));
      }
      const w = (2 * Math.PI) / R;
      const a = vel + w * d0;
      const t0 = performance.now();
      const tCap = 6 * R;   // guard: >99.9% settled long before this
      hint();
      const step = (now) => {
        const t = (now - t0) / 1000;
        const e = Math.exp(-w * t);
        const d = (d0 + a * t) * e;
        vel = (a - w * (d0 + a * t)) * e;
        pos = to + d;
        apply();
        if (t > tCap || (Math.abs(d) < REST_PX && Math.abs(vel) < REST_VEL)) {
          pos = to; vel = 0; raf = 0; apply(); unhint(); return;
        }
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    };

    // Snap candidates: the scrollLeft that parks a child's left edge exactly
    // where the first tile rests. Measured against the TRACK's own rect so the
    // rubber-band transform cancels out of both sides. Group headers count as
    // snap points too — one flick then lands on "the start of the next
    // covariate group", which is what those headers are there to mark. One
    // layout read per flick, never per frame.
    const nearestSnap = (x) => {
      const tr = trackEl();
      const lo = 0, hi = maxC;
      if (!tr || !tr.children.length) return Math.max(lo, Math.min(hi, x));
      const trLeft = tr.getBoundingClientRect().left;
      const pad = parseFloat(getComputedStyle(tr).paddingLeft) || 0;
      let best = hi, bestD = Math.abs(hi - x);   // the far end is a snap point
      for (const child of tr.children) {         // in its own right: the last
        const p = child.getBoundingClientRect().left - trLeft - pad;
        if (p < lo || p > hi) continue;          // screenful can never satisfy
        const d = Math.abs(p - x);               // a left-edge snap, so without
        if (d < bestD) { bestD = d; best = p; }  // it a flick right always
      }                                          // bounces off the final tile.
      return Math.max(lo, Math.min(hi, best));
    };

    // Velocity over the last ~80 ms of travel, not the last event pair
    // (a single stalled frame before release would otherwise read as zero).
    // Pointer travel is the inverse of scroll travel.
    const releaseVelocity = () => {
      if (hist.length < 2) return 0;
      const last = hist[hist.length - 1];
      let ref = hist[0];
      for (let i = hist.length - 2; i >= 0; i--) {
        ref = hist[i];
        if (last.t - ref.t >= VEL_WINDOW_MS) break;
      }
      const dt = last.t - ref.t;
      return dt > 0 ? -((last.x - ref.x) / dt) * 1000 : 0;
    };

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      // A new touch owns the rail immediately, and tracking resumes from
      // the PRESENTATION value (where the rail actually is on screen), never
      // from the target the spring was flying to. `pos − clamp(pos)` is the
      // overshoot currently rendered; re-basing on the live scrollLeft also
      // resyncs after a native scrollbar drag or a scrollIntoView.
      stopSpring();
      measureMax();
      pos = el.scrollLeft + (pos - Math.max(0, Math.min(maxC, pos)));
      vel = 0;
      down = true; armed = false; pid = e.pointerId;
      this._dragMoved = false;
      startX = e.clientX; startPos = pos;
      hist.length = 0;
      hist.push({ x: e.clientX, t: e.timeStamp });
    });

    el.addEventListener("pointermove", (e) => {
      if (!down || e.pointerId !== pid) return;
      hist.push({ x: e.clientX, t: e.timeStamp });
      if (hist.length > HIST_MAX) hist.shift();
      const dx = e.clientX - startX;
      if (!armed) {
        if (Math.abs(dx) <= ARM_PX) return;
        armed = true;
        this._dragMoved = true;
        el.classList.add("is-dragging");
        // Capture only once this is a REAL drag. A plain tap therefore
        // never takes capture and its click reaches the tile normally; from
        // here on the gesture survives leaving the rail.
        try { el.setPointerCapture(pid); } catch (_) { /* best-effort */ }
        measureMax();
        hint();
      }
      pos = startPos - dx;
      apply();
    });

    const finish = (e) => {
      if (!down || (e && e.pointerId !== pid)) return;
      down = false;
      if (armed) {
        try { el.releasePointerCapture(pid); } catch (_) { /* already gone */ }
        el.classList.remove("is-dragging");
        const v = releaseVelocity();
        if (pos < 0 || pos > maxC) {
          // Let go past an end: spring home, carrying the release
          // velocity so the return starts at the speed the finger left at.
          springTo(Math.max(0, Math.min(maxC, pos)), v);
        } else {
          // Project where the flick is GOING, snap THAT to a tile
          // edge, and hand the release velocity to the spring so there is no
          // seam between the drag and the animation.
          springTo(nearestSnap(pos + this._railProject(v)), v, true);
        }
      } else {
        unhint();
      }
      armed = false; pid = null; hist.length = 0;
    };
    el.addEventListener("pointerup", finish);
    el.addEventListener("pointercancel", finish);
    // Safety net for the pre-arm window only: no capture has been taken yet,
    // so a pointerup that lands outside the rail would never reach us.
    window.addEventListener("pointerup", (e) => { if (down && !armed) finish(e); });

    // A horizontal dock is most naturally scrolled with a vertical wheel.
    el.addEventListener("wheel", (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      if (down) return;                       // a live drag owns the rail
      measureMax();
      // Normalise the three delta modes to pixels, then move the SPRING's
      // target rather than scrollLeft. Consecutive notches accumulate into one
      // continuous motion instead of the stepped jumps of raw deltaY, and
      // re-targeting mid-flight carries the current velocity through rather
      // than hard-cutting it.
      //
      // A notch accumulates onto the in-flight TARGET, not onto the position
      // the spring happens to have reached: otherwise notches spun faster than
      // the spring travels lose distance, because each notch re-bases on a
      // spring that has not arrived yet.
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1;
      const from = raf ? goal : el.scrollLeft;
      springTo(Math.max(0, Math.min(maxC, from + e.deltaY * unit)), raf ? vel : 0);
    }, { passive: false });

    // Swallow the click that ends a drag so it can't switch sections.
    el.addEventListener("click", (e) => {
      if (this._dragMoved) {
        e.stopPropagation(); e.preventDefault(); this._dragMoved = false;
      }
    }, true);

    // renderStrip() replaces every child of the track, which invalidates the
    // measured snap points and strands the rubber-band transform on a node
    // that is about to be discarded. It calls this to end the flight cleanly.
    this._railCancel = () => {
      stopSpring();
      const tr = trackEl();
      if (tr) { tr.style.transform = ""; tr.style.willChange = ""; }
      el.style.scrollBehavior = "";
      el.classList.remove("is-dragging");
      pos = el.scrollLeft; vel = 0; goal = pos;
      down = false; armed = false; pid = null; hist.length = 0;
    };
  },

  _wireKeys() {
    if (this._keysWired) return;
    this._keysWired = true;
    window.addEventListener("keydown", (e) => {
      if (!this.active) return;
      if (!document.getElementById("view-viewer")?.classList.contains("active")) return;
      const t = e.target;
      if (t && t.matches?.("input, textarea, select, [contenteditable]")) return;
      if (e.key !== "[" && e.key !== "]") return;
      // [ / ] step the single-section view through the atlas, which is the
      // fastest way to flip through a series without touching the mouse.
      const n = this.atlasMeta.sections.length;
      const cur = this.selected.length === 1 ? this.selected[0] : this.selected[0] ?? 0;
      const next = e.key === "]" ? (cur + 1) % n : (cur - 1 + n) % n;
      e.preventDefault();
      this.only(next);
    });
  },
};

// Small local helpers so this module does not depend on load order beyond
// util.js (which defines toast-free helpers only).
function TOASTA(msg, variant) {
  if (typeof toast === "function") { try { toast(msg, variant); return; } catch (_) {} }
  console.log("[atlas]", msg);
}
