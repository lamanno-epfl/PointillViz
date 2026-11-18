// PointillViz — resident gene-expression store for pathway scoring.
//
// WHY THIS EXISTS
// ---------------
// Scanpy-style module scoring (tabs.js _computeModuleScore) needs, per
// pathway, its signature genes PLUS 50 expression-matched control genes for
// each of them: around a thousand gene vectors for ONE pathway. Fetched one
// HTTP Range request each through VIEWER's 32-entry LRU, which is smaller
// than a single pathway's working set, they would never be reused across
// pathways, and the fetching, not the arithmetic, would take nearly all of
// the time.
//
// So the store loads the matrix ONCE per dataset and every later pathway is
// pure CPU.
//
// WHY THE RESIDENT COPY IS PACKED
// -------------------------------
// A gene's cell indices are ascending, so the GAP to the previous index is
// almost always small, and counts are almost always below 255. Stored as one
// byte each, with an escape (255) into a side array for the rare exception,
// a non-zero costs ~2 B instead of the 6 B of a u32 cell index + u16 count,
// which keeps large datasets and atlases resident. Per-gene Range requests
// through a byte-budgeted LRU are no substitute: the gallery's pathways
// together touch nearly every gene, so that LRU would thrash.
//
// Decoding the gaps costs little next to the scatter into the per-cell sums,
// which dominates either way, and SELECTING the percentile instead of sorting
// for it (kthSmallest) more than makes up for it. Scores are bit-identical to
// those computed from raw arrays. There is ONE resident form.
//
// The files store genes in that same packed layout (backend/genecodec.py,
// frontend/js/genecodec.js), so the store does not re-pack: it copies each
// gene's gaps, values and escapes out of the stream as they arrive
// (_packPart).
//
// CONTRACT
// --------
//   norm(ctx)            -> Promise<{scale, means}>: Scanpy's normalisation
//                           for this dataset and composition — each cell's
//                           CP10K scale (10,000 / its total) and each gene's
//                           mean log1p(CP10K) over every cell (of an atlas:
//                           every cell of the shown sections, whatever Detail
//                           draws). The one normalisation every tool shares
//                           (EXPRESSION_NORM, expressionNorm.js: POST
//                           /api/expression/norm), fetched ONCE per dataset
//                           and composition; a failure is not kept.
//   bins(ctx, norm)      -> {cut, members, nItems} — score_genes' expression
//                           bins: genes ranked by that mean, cut every
//                           round(n / 24) ranks. Computed ONCE per dataset.
//   ensure(names, ctx)   -> Map<name, gene> SNAPSHOT of the working set; rejects
//                           when a gene could not be downloaded (POOL, after
//                           FETCH_ATTEMPTS tries), naming it.
//   addNormLog(gene, sum, scale)
//                        -> sum[cell] += log1p(x * scale[cell]) for every
//                           non-zero x of that gene — the scorer's one
//                           arithmetic step, x the stored value made linear (a
//                           stored log, base e or 2, undone first).
//   vector(name)         -> {indices, values} | null  (a decoded copy)
//   reset()              -> drop everything (dataset switch)
//
// Two residency strategies behind that one API:
//   PACKED (preferred) the whole matrix streamed once — one GET for a plain
//          dataset, one per loaded shard for an atlas — and copied in as it
//          arrives. Used whenever the packed copy fits MAX_RESIDENT_BYTES.
//   POOL   (fallback)  pooled, deduplicated VIEWER.fetchGene calls into a
//          byte-budgeted LRU, for compositions too large to hold even packed
//          and for a session whose resident load kept failing.
//
// The store is PRIVATE to pathway scoring on purpose: its genes are views
// into shared buffers, so a consumer that wrote to them would corrupt every
// other gene. VIEWER.fetchGene remains the general-purpose accessor.

// How much the packed matrix may hold, scaled to the device. Chrome reports
// navigator.deviceMemory in GB, capped at 8; Firefox and Safari report
// nothing, which is taken as a desktop. 64 MB per reported GB puts an 8 GB
// machine at 512 MB; a larger composition stays on POOL rather than pin that
// much in a tab.
function _pathwayResidentBudget() {
  const gb = (typeof navigator !== "undefined" && Number(navigator.deviceMemory)) || 8;
  return Math.min(512, Math.max(64, 64 * gb)) * 1024 * 1024;
}

const PATHWAY_GENES = {
  MAX_RESIDENT_BYTES: _pathwayResidentBudget(),
  // The download can be larger than what is kept: an atlas at a reduced level
  // of detail streams its shards whole and keeps only the loaded prefix of
  // each gene. (A plain dataset's file, in the same packed layout as the
  // store, is about what is kept.) Past this the per-gene path is cheaper.
  MAX_RESIDENT_DOWNLOAD_FACTOR: 3,
  // A failed load is retried ONCE, not on every score: a link that cannot
  // carry a large response would otherwise download it again for every
  // gallery card, each then falling back to POOL anyway.
  RESIDENT_ATTEMPTS: 2,
  // Atlas shards streamed at the same time.
  STREAM_CONCURRENCY: 3,
  // Longest stretch of packing between two yields to the event loop.
  STREAM_SLICE_MS: 40,
  // POOL strategy only: how much gene data to keep, and how many fetches to
  // have in flight. One pathway's working set fits well inside the budget,
  // so a pathway never evicts its own genes mid-score.
  MAX_POOL_BYTES: 192 * 1024 * 1024,
  FETCH_CONCURRENCY: 12,
  // POOL strategy only: a gene download that FAILS (VIEWER.fetchGene rejects:
  // the network, the server, a block that does not decode) is tried again,
  // FETCH_ATTEMPTS times in all, after these waits. After the last attempt
  // ensure() rejects, naming the gene, and the score fails where it can be
  // seen, rather than going on without the gene (one gene fewer summed, still
  // divided by the full count).
  FETCH_ATTEMPTS: 3,
  FETCH_RETRY_MS: [500, 2000],
  BIN_COUNT: 25,
  // The small-count table (_logTable): log1p(x · scale[cell]) for x = 1 … K,
  // per cell. K is at most LOGTAB_K and shrinks so the table stays within
  // LOGTAB_BYTES — no table at all for an atlas too large for two columns.
  LOGTAB_K: 16,
  LOGTAB_BYTES: 64 * 1024 * 1024,
  _logTabs: new WeakMap(),   // scale array -> {t, K} | null
  // The one-byte escape: a gap or a count of this value or more lives in the
  // side arrays instead.
  ESC: 255,

  _ds: null,            // dataset name the resident data belongs to
  _gi: null,            // ...and the gene index it was built from (see _syncDataset)
  _epoch: 0,            // bumped by reset(); a load from an older epoch is void
  _bins: null,          // {cut, members, nItems} (score_genes' bins)
  _plan: undefined,     // cached _residentPlan for the current identity
  _resident: null,      // packed matrix — see _packPart
  _residentPromise: null, // single-flight load
  _residentAttempts: 0,
  _pool: new Map(),     // POOL: name -> {indices, values, linearOf, bytes} (LRU order)
  _poolBytes: 0,
  _inflight: new Map(), // POOL: name -> Promise, so N cards never double-fetch
  _progress: null,      // {loaded, total} while the matrix is streaming
  _listeners: new Set(),

  // ---- lifecycle ---------------------------------------------------------

  reset() {
    this._epoch++;
    this._ds = null;
    this._gi = null;
    this._bins = null;
    this._plan = undefined;
    this._resident = null;
    this._residentPromise = null;
    this._residentAttempts = 0;
    this._pool.clear();
    this._poolBytes = 0;
    this._inflight.clear();
    if (this._progress) { this._progress = null; this._emit(); }
  },

  // Everything below keys off the dataset AND its gene index: an atlas keeps
  // its name across compositions, but every recomposition builds a new
  // composed index (ATLAS.buildGeneIndex) over a new cell index space, and a
  // matrix packed for the old one would score the wrong cells.
  _syncDataset(ctx) {
    const name = ctx?.meta?.name || null;
    const gi = ctx?.geneIndex || null;
    if (name !== this._ds || gi !== this._gi) { this.reset(); this._ds = name; this._gi = gi; }
  },

  onProgress(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); },
  _emit() { for (const fn of this._listeners) { try { fn(this._progress); } catch (_e) {} } },

  // Is the working set already resident, i.e. will the next score be pure CPU?
  isWarm() { return !!this._resident; },
  // Will ONE shared download make it resident? The gallery uses this to decide
  // whether waiting behind a single card is worth it (see _concurrency).
  canHoldResident(ctx) {
    if (!ctx) return false;
    this._syncDataset(ctx);
    return !!this._resident || this._residentAllowed(ctx);
  },
  stats() {
    return {
      dataset: this._ds,
      strategy: this._resident ? "packed" : (this._pool.size ? "pool" : null),
      genes: this._resident ? this._resident.byName.size : this._pool.size,
      bytes: this._resident ? this._resident.bytes : this._poolBytes,
      progress: this._progress,
    };
  },

  // ---- control-gene bins (computed ONCE per dataset) ---------------------
  // Scanpy's normalisation for this dataset (and atlas composition), as
  // score_genes sees the data after normalize_total(target_sum=1e4) + log1p:
  // `scale[cell]` takes a stored value, made linear, to CP10K; `means[gene]` is
  // that gene's mean of log1p(CP10K) over every cell — of an atlas, every cell
  // of the shown sections, whatever Detail draws, so the bins below and the
  // controls drawn from them are the same at every Detail. The one
  // normalisation every tool shares (EXPRESSION_NORM, expressionNorm.js),
  // computed by the server (backend/expression.py norm_stats) and asked for
  // ONCE per dataset and composition. A failed request is not kept: the next
  // score asks again.
  norm(ctx) {
    this._syncDataset(ctx);
    return EXPRESSION_NORM.get(ctx);
  },

  // score_genes' expression bins (Scanpy 1.10+): every gene in the pool ranked
  // by its mean log1p(CP10K), pandas rank(method="min") — 1-based, tied means
  // sharing the lowest rank of their run — and cut every
  // n_items = round(n_pool / (n_bins - 1)) ranks (numpy's round: halves to
  // even). The pool is every gene each section measured: a gene some section
  // lacks is no fair control. `members` lists each bin's genes in gene order,
  // the order score_genes samples them from.
  bins(ctx, norm) {
    this._syncDataset(ctx);
    if (this._bins) return this._bins;
    const idx = ctx.geneIndex;
    if (!idx || !norm) return null;
    const G = idx.genes.length, means = norm.means;
    const partial = (typeof VIEWER !== "undefined" && VIEWER.genePartialMask) ? VIEWER.genePartialMask() : null;
    const pool = [];
    for (let i = 0; i < G; i++) if (!(partial && partial[i]) && Number.isFinite(means[i])) pool.push(i);
    const byMean = pool.slice().sort((a, b) => means[a] - means[b] || a - b);
    const rank = new Float64Array(G);
    for (let k = 0; k < byMean.length;) {
      let e = k;
      while (e + 1 < byMean.length && means[byMean[e + 1]] === means[byMean[k]]) e++;
      for (let j = k; j <= e; j++) rank[byMean[j]] = k + 1;
      k = e + 1;
    }
    const x = pool.length / (this.BIN_COUNT - 1), f = Math.floor(x);
    const nItems = Math.max(1, x - f === 0.5 ? (f % 2 === 0 ? f : f + 1) : Math.round(x));
    const cut = new Int32Array(G).fill(-1);
    const members = new Map();
    for (const i of pool) {
      const c = Math.floor(rank[i] / nItems);
      cut[i] = c;
      if (!members.has(c)) members.set(c, []);
      members.get(c).push(i);
    }
    this._bins = { cut, members, nItems };
    return this._bins;
  },

  // ---- residency ---------------------------------------------------------

  // Which files a resident copy is streamed from, how much of each gene is
  // kept, and what that costs. null when the composition cannot be streamed.
  //
  // An atlas composes its gene vectors exactly as ATLAS.fetchGene does: one
  // part per slice, in slice order, gene positions taken from the FIRST
  // slice's shard index, each shard's column cut to the LOD prefix
  // (lod_cuts[L][g]) and shifted by the slice's start. A slice whose shard
  // index has not arrived contributes nothing there and nothing here. A slice
  // the ceiling trimmed below its level ends inside that prefix, which a packed
  // copy cannot cut, so such a composition is not made resident: it is scored
  // through the pool, i.e. ATLAS.fetchGene, which keeps only the composed rows.
  _residentPlan(ctx) {
    if (this._plan !== undefined) return this._plan;
    this._plan = null;
    const idx = ctx?.geneIndex;
    if (!idx || !Array.isArray(idx.genes) || !ctx.meta) return null;
    const sources = [];
    const atlas = !!idx.atlas || (typeof ATLAS !== "undefined" && !!ATLAS.active);
    if (atlas) {
      if (typeof ATLAS === "undefined" || !ATLAS.active || !ATLAS.slices.length) return null;
      const gi0 = ATLAS.shards.get(ATLAS.slices[0].section_id)?.geneIndex;
      if (!gi0) return null;
      const L = ATLAS._lodLevel;
      for (const sl of ATLAS.slices) {
        if (sl.count < ATLAS._targetCount(sl.atlasIndex, L)) return null;
        const gi = ATLAS.shards.get(sl.section_id)?.geneIndex;
        if (!gi) continue;
        const sec = ATLAS.atlasMeta.sections[sl.atlasIndex];
        sources.push({
          url: ATLAS._shardUrl(sec, "gene_counts.bin"), gi, start: sl.start,
          cuts: (gi.lod_cuts && gi.lod_cuts[L] != null) ? gi.lod_cuts[L] : null,
        });
      }
      this._plan = this._costPlan(sources, gi0.genes, idx, true);
    } else {
      // The address VIEWER.fetchGene reads, so both share the browser's cache.
      sources.push({ url: GENECODEC.countsUrl(ctx.meta.name, idx), gi: idx, start: 0, cuts: null });
      this._plan = this._costPlan(sources, idx.genes, idx, false);
    }
    return this._plan;
  },

  _costPlan(sources, positionGenes, composed, atlas) {
    let keepNnz = 0, download = 0;
    for (const s of sources) {
      const gi = s.gi;
      // Only a file in the packed layout can be copied in (genecodec.js).
      try { GENECODEC.checkIndex(gi); } catch (_e) { return null; }
      if (!Array.isArray(gi.offsets) || !Array.isArray(gi.lengths) || !Array.isArray(gi.nnz)) return null;
      const size = Number(gi.file_size) || 0;
      if (!(size > 0)) return null;
      // The stream decodes genes in index order, so the file must lay them
      // out in that order (convert.py and backend/atlas.py both do).
      for (let g = 1; g < gi.offsets.length; g++) if (gi.offsets[g] < gi.offsets[g - 1]) return null;
      for (let g = 0; g < gi.nnz.length; g++) {
        const n = gi.nnz[g] | 0;
        keepNnz += s.cuts ? Math.min(n, s.cuts[g] | 0) : n;
      }
      download += size;
    }
    const f32 = sources.some(s => s.gi.value_dtype !== "u16");
    // 1 B gap + 1 B count (4 B for f32 values), plus the escape side arrays
    // for the rare exceptions, budgeted at 3%.
    const bytes = Math.ceil(keepNnz * ((f32 ? 5 : 2) + 0.03 * 4));
    return { sources, positionGenes, composed, atlas, f32, keepNnz, download, bytes };
  },

  _residentAllowed(ctx) {
    if (this._residentAttempts >= this.RESIDENT_ATTEMPTS) return false;
    const plan = this._residentPlan(ctx);
    return !!plan && plan.bytes <= this.MAX_RESIDENT_BYTES
      && plan.download <= this.MAX_RESIDENT_BYTES * this.MAX_RESIDENT_DOWNLOAD_FACTOR;
  },

  // Resolve a whole working set and hand back a SNAPSHOT of it:
  // Map<geneName, gene>. One await for the caller regardless of strategy; a
  // Map lookup once the matrix is resident.
  //
  // Returning the genes — rather than letting the caller fetch them back out
  // of the store afterwards — is what makes concurrent scores correct on the
  // POOL path. The pool is byte-budgeted, and the eviction that another score's
  // fetch triggers runs in the same microtask drain in which this call
  // resolves; a caller that looked genes up afterwards could find them gone,
  // and the score would silently skip those terms while still DIVIDING by the
  // full gene count. A snapshot holds direct references, so eviction can
  // remove a gene from the pool's bookkeeping but never from a score in
  // progress.
  //
  // REJECTS when a gene could not be downloaded even after its retries (POOL;
  // see FETCH_ATTEMPTS): the caller reports the failure instead of scoring
  // without that gene. A gene the dataset does not have is left out.
  async ensure(names, ctx) {
    this._syncDataset(ctx);
    if (!this._resident && this._residentAllowed(ctx)) {
      if (!this._residentPromise) {
        this._residentAttempts++;
        this._residentPromise = this._loadResident(ctx);
      }
      try {
        await this._residentPromise;
      } catch (_e) {
        // A failed load must not break scoring — fall through to POOL. The
        // next score may try once more (RESIDENT_ATTEMPTS), no more than that.
        this._residentPromise = null;
      }
    }
    const view = new Map();
    const R = this._resident;
    if (R) {
      for (const name of names) {
        if (view.has(name)) continue;
        const g = R.byName.get(name);
        if (g !== undefined) view.set(name, { R, g });
      }
      return view;
    }
    await this._ensurePooled(names, ctx, view);
    return view;
  },

  // THE arithmetic step of the score, for one gene, on Scanpy's normalised
  // data (normalize_total to 10,000 counts, then log1p):
  //     sum[cell] += log1p(x * scale[cell])     for every non-zero x of the gene
  // x is the stored value as counts: a value stored as log1p is undone first
  // (a gene transform), and values a transform already took to CP10K come
  // with a scale of 1. Accumulated into the caller's Float32Array in the
  // gene's own cell order. Integer counts up to K are looked up (_logTable).
  addNormLog(gene, sum, scale) {
    const tab = this._logTable(scale);
    if (gene.R) { this._addPackedNorm(gene.R, gene.g, sum, scale, tab); return; }
    const ind = gene.indices, val = gene.values;
    const lin = gene.linearOf || null;
    if (lin) {
      for (let k = 0; k < ind.length; k++) { const c = ind[k]; sum[c] += Math.log1p(lin(val[k]) * scale[c]); }
    } else if (tab && val instanceof Uint16Array) {
      const T = tab.t, K = tab.K, n = scale.length;
      for (let k = 0; k < ind.length; k++) {
        const c = ind[k], x = val[k];
        sum[c] += x <= K ? T[(x - 1) * n + c] : Math.log1p(x * scale[c]);
      }
    } else {
      for (let k = 0; k < ind.length; k++) { const c = ind[k]; sum[c] += Math.log1p(val[k] * scale[c]); }
    }
  },

  // log1p(x · scale[c]) for the small counts that make up most of a matrix,
  // x = 1 … K, every cell: one read instead of a Math.log1p per non-zero.
  // f64, filled by the very expression addNormLog evaluates otherwise, so a
  // looked-up term is the computed one bit for bit. Count-major —
  // t[(x - 1) · n + cell] — so the counts of 1 that dominate a matrix read
  // one contiguous slab. Built once per normalisation.
  _logTable(scale) {
    if (!scale) return null;
    if (this._logTabs.has(scale)) return this._logTabs.get(scale);
    const n = scale.length;
    const K = Math.min(this.LOGTAB_K, Math.floor(this.LOGTAB_BYTES / (8 * Math.max(1, n))));
    let tab = null;
    if (K >= 2) {
      const t = new Float64Array(n * K);
      for (let x = 1; x <= K; x++) {
        const row = (x - 1) * n;
        for (let c = 0; c < n; c++) t[row + c] = Math.log1p(x * scale[c]);
      }
      tab = { t, K };
    }
    this._logTabs.set(scale, tab);
    return tab;
  },

  // The same step over the packed form: walk the gaps back to cell indices.
  // For an atlas the parts are the slices, in slice order, each shifted by its
  // start — the order ATLAS.fetchGene concatenated them in.
  _addPackedNorm(R, g, sum, scale, tab) {
    const ESC = this.ESC;
    const T = tab ? tab.t : null, K = tab ? tab.K : 0, n = scale.length;
    for (const P of R.parts) {
      const c = P.keep[g];
      if (!c) continue;
      const d = P.d, xi = P.escIdx, base = P.start;
      let cell = 0, x = P.esc[g];
      const s = P.at[g], e = s + c;
      if (!P.f32) {
        const v = P.v, xv = P.escVal;
        let y = P.vesc[g];
        for (let k = s; k < e; k++) {
          const gap = d[k];
          cell = gap === ESC ? xi[x++] : cell + gap;
          const b = v[k], at = base + cell;
          const cnt = b === ESC ? xv[y++] : b;
          sum[at] += cnt <= K ? T[(cnt - 1) * n + at] : Math.log1p(cnt * scale[at]);
        }
      } else {
        const v = P.v, stored = R.storedLog;
        for (let k = s; k < e; k++) {
          const gap = d[k];
          cell = gap === ESC ? xi[x++] : cell + gap;
          const at = base + cell, y = v[k];
          const lin = stored === "e" ? Math.expm1(y) : (stored === 2 ? Math.pow(2, y) - 1 : y);
          sum[at] += Math.log1p(lin * scale[at]);
        }
      }
    }
  },

  // A decoded copy of one gene: what VIEWER.fetchGene would have returned for
  // it (u16 counts for a plain dataset; f32 for an atlas, which is what
  // ATLAS.fetchGene composes). For diagnostics — scoring never materializes
  // vectors.
  vector(name) {
    const R = this._resident;
    if (R) {
      const g = R.byName.get(name);
      if (g === undefined) return null;
      let n = 0;
      for (const P of R.parts) n += P.keep[g];
      const indices = new Uint32Array(n);
      const values = (R.atlas || R.f32) ? new Float32Array(n) : new Uint16Array(n);
      let w = 0;
      for (const P of R.parts) {
        let cell = 0, x = P.esc[g], y = P.vesc[g];
        for (let k = P.at[g], e = k + P.keep[g]; k < e; k++, w++) {
          const gap = P.d[k];
          cell = gap === this.ESC ? P.escIdx[x++] : cell + gap;
          indices[w] = P.start + cell;
          values[w] = P.f32 ? P.v[k] : (P.v[k] === this.ESC ? P.escVal[y++] : P.v[k]);
        }
      }
      return { indices, values };
    }
    const hit = this._pool.get(name);
    if (!hit) return null;
    // LRU touch: re-inserting moves the key to the end of the Map's order.
    this._pool.delete(name); this._pool.set(name, hit);
    return hit;
  },

  // The k-th smallest of `values` (0-based), found by Floyd-Rivest selection,
  // reordering `values` in place. The score's maxAbs is ONE order statistic
  // (the 99th percentile of |score|), and selecting it costs far less than
  // sorting all n values to read it. An order statistic does not depend on
  // how it is found, so this is the very element a sort puts at index k.
  // Scores are finite (sums of log1p of finite values), so the NaN ordering a
  // sort would impose never comes into it.
  kthSmallest(values, k) {
    if (!(k >= 0 && k < values.length)) return undefined;
    const a = values;
    const select = (l, r) => {
      while (r > l) {
        if (r - l > 600) {
          // Narrow to a window that brackets k with high probability first,
          // so the partition below starts from a pivot close to the answer.
          const n = r - l + 1, m = k - l + 1, z = Math.log(n);
          const s = 0.5 * Math.exp(2 * z / 3);
          const sd = 0.5 * Math.sqrt(z * s * (n - s) / n) * (m - n / 2 < 0 ? -1 : 1);
          select(Math.max(l, Math.floor(k - m * s / n + sd)),
                 Math.min(r, Math.floor(k + (n - m) * s / n + sd)));
        }
        const t = a[k];
        let i = l, j = r, tmp;
        tmp = a[l]; a[l] = a[k]; a[k] = tmp;
        if (a[r] > t) { tmp = a[l]; a[l] = a[r]; a[r] = tmp; }
        while (i < j) {
          tmp = a[i]; a[i] = a[j]; a[j] = tmp; i++; j--;
          while (a[i] < t) i++;
          while (a[j] > t) j--;
        }
        if (a[l] === t) { tmp = a[l]; a[l] = a[j]; a[j] = tmp; }
        else { j++; tmp = a[j]; a[j] = a[r]; a[r] = tmp; }
        if (j <= k) l = j + 1;
        if (k <= j) r = j - 1;
      }
    };
    select(0, a.length - 1);
    return a[k];
  },

  // ---- PACKED strategy ---------------------------------------------------

  async _loadResident(ctx) {
    const plan = this._residentPlan(ctx);
    const epoch = this._epoch;
    const job = { epoch, failed: false };
    this._progress = { loaded: 0, total: plan.download };
    this._emit();
    // Every exit from here on must clear the progress banner: a load that
    // throws (404, network drop, short read) would otherwise leave the gallery
    // and the Pathways tab showing "Loading expression matrix — 37%" forever,
    // including on every later reopen, since _wireStoreProgress re-renders the
    // stored value.
    try {
      const parts = new Array(plan.sources.length);
      let next = 0;
      const lane = async () => {
        while (next < plan.sources.length && !job.failed && this._epoch === epoch) {
          const i = next++;
          parts[i] = await this._packPart(plan.sources[i], job);
        }
      };
      const lanes = Math.max(1, Math.min(this.STREAM_CONCURRENCY, plan.sources.length));
      try {
        await Promise.all(Array.from({ length: lanes }, lane));
      } catch (e) {
        job.failed = true;          // stops the other lanes at their next chunk
        throw e;
      }
      if (this._epoch !== epoch) return;     // dataset switched while streaming
      this._resident = this._assemble(plan, parts);
      this._progress = null;
      this._emit();
    } finally {
      if (!this._resident && this._epoch === epoch) { this._progress = null; this._emit(); }
    }
  },

  // Gene lookup over the packed parts. Names resolve to their FIRST position,
  // as VIEWER.fetchGene's indexOf does. `storedLog`: the values are stored as
  // a log — the import's log1p, or a log in the file (base e or 2: the gene
  // transform's log_base) — which the score undoes before normalising; "e",
  // 2, or null when they are linear.
  _assemble(plan, parts) {
    const byName = new Map();
    plan.positionGenes.forEach((name, g) => { if (!byName.has(name)) byName.set(name, g); });
    const tr = plan.composed.transform;
    const storedLog = tr && tr.log1p ? ((tr.log_base === 2 || tr.log_base === "2") ? 2 : "e") : null;
    let bytes = 0;
    for (const P of parts) bytes += P.bytes;
    return { parts, byName, f32: plan.f32, atlas: plan.atlas, bytes, storedLog };
  },

  // Stream one gene_counts.bin into the store, gene by gene, as the bytes
  // arrive. Its packed layout (genecodec.js) IS the store's, per gene:
  //
  //   d[k]   gap to the previous cell index (to 0 for a gene's first entry),
  //          or ESC with the index itself in escIdx: a gap >= 255, or an
  //          index that is not ascending — the escape is what keeps this
  //          lossless for ANY order, not just the sorted one convert.py writes;
  //   v[k]   the count, or ESC with the count in escVal (u16 files); the raw
  //          f32 value for f32 files, which cannot be narrowed.
  //
  // So a gene is COPIED, not re-packed: its first `keep` gaps and values (all
  // of them outside an atlas LOD), and the escapes among those — every escape
  // of a whole gene; for a prefix, as many as there are ESC bytes in the kept
  // gaps and values, which are the first ones, as escapes are stored in entry
  // order. The arrays come out byte for byte as packing a 6 B (u32 index +
  // u16 count) layout builds them.
  //
  // A block starts at any byte of the carry buffer, so only byte copies touch
  // it: a u32/u16/f32 view there would be misaligned. A block whose length or
  // escape counts disagree with the index, or whose ESC bytes disagree with
  // its own header, throws — the load fails and scoring falls back to POOL.
  async _packPart(src, job) {
    const gi = src.gi;
    const ESC = this.ESC;
    const nG = gi.nnz.length;
    const vd = gi.value_dtype;
    const f32 = vd !== "u16";
    const keep = new Uint32Array(nG), at = new Uint32Array(nG);
    const esc = new Uint32Array(nG), vesc = new Uint32Array(nG);
    let total = 0, escCap = 0, vescCap = 0;
    for (let g = 0; g < nG; g++) {
      const n = gi.nnz[g] | 0;
      const c = src.cuts ? Math.min(n, src.cuts[g] | 0) : n;
      keep[g] = c; at[g] = total; total += c;
      // Room for every escape of a kept gene; trimmed to what a prefix used.
      if (c) { escCap += gi.n_esc_idx[g] | 0; vescCap += gi.n_esc_val[g] | 0; }
    }
    const d = new Uint8Array(total);
    const v = f32 ? new Float32Array(total) : new Uint8Array(total);
    const vB = new Uint8Array(v.buffer);
    let escIdx = new Uint32Array(escCap), nEsc = 0;
    let escVal = new Uint16Array(vescCap), nVEsc = 0;
    const escIdxB = new Uint8Array(escIdx.buffer), escValB = new Uint8Array(escVal.buffer);
    const countEsc = (bytes) => {
      let k = 0;
      for (let i = bytes.indexOf(ESC); i !== -1; i = bytes.indexOf(ESC, i + 1)) k++;
      return k;
    };

    const copyGene = (g, carry, rel) => {
      esc[g] = nEsc; vesc[g] = nVEsc;
      const n = gi.nnz[g] | 0, len = gi.lengths[g];
      // An empty gene is nnz 0 AND length 0; one without the other is a broken
      // index, never an empty gene.
      if ((n === 0) !== (len === 0)) {
        throw new Error(`gene_counts.bin: gene ${g} (${gi.genes && gi.genes[g]}) has ${gi.nnz[g]} entries ` +
                        `with a ${len}-byte block`);
      }
      if (!n) return;
      const ne = gi.n_esc_idx[g], nv = gi.n_esc_val[g];
      const lay = GENECODEC.layout(n, ne, nv, vd);
      if (lay.end !== len) throw new Error(`gene_counts.bin: gene ${g} has ${len} bytes, its escape counts say ${lay.end}`);
      const h = GENECODEC.head(carry, rel);
      if (h.nEscIdx !== ne || h.nEscVal !== nv) {
        throw new Error(`gene_counts.bin: gene ${g}'s header (${h.nEscIdx}, ${h.nEscVal}) disagrees with the index (${ne}, ${nv})`);
      }
      const c = keep[g];
      if (!c) return;
      const w = at[g];
      const gaps = carry.subarray(rel + lay.dAt, rel + lay.dAt + c);
      const k = countEsc(gaps);
      if (k > ne || (c === n && k !== ne)) throw new Error(`gene_counts.bin: gene ${g} has ${k} escaped gaps against ${ne}`);
      d.set(gaps, w);
      escIdxB.set(carry.subarray(rel + lay.escIdxAt, rel + lay.escIdxAt + 4 * k), 4 * nEsc);
      nEsc += k;
      if (f32) { vB.set(carry.subarray(rel + lay.vAt, rel + lay.vAt + 4 * c), 4 * w); return; }
      const vals = carry.subarray(rel + lay.vAt, rel + lay.vAt + c);
      const m = countEsc(vals);
      if (m > nv || (c === n && m !== nv)) throw new Error(`gene_counts.bin: gene ${g} has ${m} escaped values against ${nv}`);
      v.set(vals, w);
      escValB.set(carry.subarray(rel + lay.escValAt, rel + lay.escValAt + 2 * m), 2 * nVEsc);
      nVEsc += m;
    };
    await this._streamGenes(src.url, gi, copyGene, job);
    // An atlas prefix keeps only some of its genes' escapes: trim to those.
    if (nEsc !== escIdx.length) escIdx = escIdx.slice(0, nEsc);
    if (nVEsc !== escVal.length) escVal = escVal.slice(0, nVEsc);
    return {
      start: src.start, f32, keep, at, esc, vesc, d, v, escIdx, escVal,
      bytes: d.byteLength + v.byteLength + escIdx.byteLength + escVal.byteLength
        + keep.byteLength + at.byteLength + esc.byteLength + vesc.byteLength,
    };
  },

  // Stream a gene_counts.bin and hand each gene to `onGene(g, carry, rel)` the
  // moment its bytes are complete, in index order. Decoding INCREMENTALLY
  // (rather than awaiting .arrayBuffer() and decoding after) keeps peak memory
  // at the packed matrix plus a small carry buffer instead of the raw file on
  // top of it, and gives byte-accurate progress on slow links.
  async _streamGenes(url, gi, onGene, job) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`gene_counts.bin: HTTP ${res.status}`);
    const nG = gi.nnz.length;

    // `carry` is a FIXED staging buffer holding the bytes received but not
    // yet decoded, starting at file offset `carryAt`. It is sized to hold the
    // largest single gene plus slack, so decoding can always make progress;
    // compaction is a copyWithin, so no allocation happens per chunk.
    let maxLen = 0;
    for (let g = 0; g < nG; g++) if (gi.lengths[g] > maxLen) maxLen = gi.lengths[g];
    const carry = new Uint8Array(Math.max(maxLen + (1 << 20), 4 << 20));
    let carryAt = 0;    // file offset of carry[0]
    let carryLen = 0;   // valid bytes currently in carry
    let skip = 0;       // bytes still to arrive before carryAt: slack between blocks
    let gene = 0;

    const decodeReady = () => {
      while (gene < nG) {
        const off = gi.offsets[gene], len = gi.lengths[gene];
        if (off + len > carryAt + carryLen) break;
        onGene(gene, carry, off - carryAt);
        gene++;
      }
      const keepFrom = gene < nG ? gi.offsets[gene] : carryAt + carryLen;
      const shift = keepFrom - carryAt;
      if (shift > carryLen) {
        // The next block starts past what has arrived (bytes between blocks,
        // and a chunk that ended right after the last one): nothing here is
        // kept, and the slack is dropped as it streams in.
        skip = shift - carryLen;
        carryLen = 0;
        carryAt = keepFrom;
      } else if (shift > 0) {
        carry.copyWithin(0, shift, carryLen);
        carryLen -= shift;
        carryAt = keepFrom;
      }
    };

    const consume = (chunk) => {
      let pos = 0;
      while (pos < chunk.length) {
        if (skip) { const s = Math.min(skip, chunk.length - pos); skip -= s; pos += s; continue; }
        const take = Math.min(carry.length - carryLen, chunk.length - pos);
        carry.set(chunk.subarray(pos, pos + take), carryLen);
        carryLen += take;
        pos += take;
        decodeReady();
      }
    };

    const live = () => !job.failed && this._epoch === job.epoch;
    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      let slice = Date.now();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!live()) { try { reader.cancel(); } catch (_e) {} return; }
        this._tick(value.length);
        consume(value);
        // On a fast link the body is buffered ahead of the packing, so every
        // read() resolves as a microtask and the whole load would run as ONE
        // task: no progress painted, no scroll, no close, for seconds. Yield a
        // real task every few dozen milliseconds of work.
        if (Date.now() - slice > this.STREAM_SLICE_MS) {
          await new Promise(r => setTimeout(r, 0));
          slice = Date.now();
        }
      }
    } else {
      // No streaming body (very old browsers / test shims): one shot.
      const buf = await res.arrayBuffer();
      if (!live()) return;
      this._tick(buf.byteLength);
      consume(new Uint8Array(buf));
    }
    if (!live()) return;
    if (gene < nG) throw new Error(`gene_counts.bin ended after ${gene}/${nG} genes`);
  },

  // Progress, announced once per whole percent: a 500 MB stream arrives in
  // thousands of chunks, and every listener rewrites DOM text.
  _tick(bytes) {
    const p = this._progress;
    if (!p) return;
    const before = Math.floor(100 * p.loaded / (p.total || 1));
    this._progress = { loaded: p.loaded + bytes, total: p.total };
    if (Math.floor(100 * this._progress.loaded / (p.total || 1)) !== before) this._emit();
  },

  // ---- POOL strategy (oversized compositions) ----------------------------

  // Fills `view` with every gene it can resolve. Two rules make this safe
  // against a concurrent score's eviction:
  //   1. genes already resident are captured into the view SYNCHRONOUSLY, here,
  //      before the first await;
  //   2. each fetch promise RESOLVES WITH the record it stored, so a lane that
  //      shares another caller's in-flight promise gets the vector from the
  //      promise itself rather than by looking the pool up again afterwards.
  //
  // A gene VIEWER.fetchGene resolves to null (not in this dataset, or the
  // dataset switched) is simply left out. A gene whose download REJECTS is
  // tried again (_retryGene) inside the same shared promise, so concurrent
  // scores still fetch it once; when the last attempt fails too, the lanes
  // stop taking genes and this rejects with that error — a score must not go
  // on without one of its genes.
  async _ensurePooled(names, ctx, view) {
    const want = [];
    const keep = new Set(names);
    const seen = new Set();
    for (const name of names) {
      if (seen.has(name)) continue;
      seen.add(name);
      const hit = this._pool.get(name);
      if (hit) { view.set(name, hit); continue; }
      want.push(name);
    }
    if (!want.length) return;
    const epoch = this._epoch;
    // The dataset this score is for: the store's own identity (the epoch) and
    // the view's gene index, which a switch or an atlas recomposition replaces.
    const index = VIEWER.geneIndex;
    const live = () => this._epoch === epoch && VIEWER.geneIndex === index;
    const queue = want.slice();
    let failure = null;
    const worker = async () => {
      while (queue.length && !failure) {
        const name = queue.shift();
        const resident = this._pool.get(name);
        if (resident) { view.set(name, resident); continue; }
        let p = this._inflight.get(name);
        if (!p) {
          // Off the books once settled — but only this promise: after a reset
          // the same name may already belong to the next dataset's fetch.
          const settle = () => { if (this._inflight.get(name) === p) this._inflight.delete(name); };
          const store = (vec) => {
            settle();
            if (!vec || this._epoch !== epoch) return null;
            const bytes = vec.indices.byteLength + vec.values.byteLength;
            const rec = { indices: vec.indices, values: vec.values, linearOf: vec.linearOf || null, bytes };
            this._pool.set(name, rec);
            this._poolBytes += bytes;
            this._evict(keep);
            return rec;
          };
          p = VIEWER.fetchGene(name).then(store)
            .catch((err) => this._retryGene(name, err, live).then(store)
              .catch((e) => { settle(); throw e; }));
          this._inflight.set(name, p);
        }
        let rec;
        try { rec = await p; }
        catch (e) { failure = failure || e; return; }
        if (rec) view.set(name, rec);
      }
    };
    const lanes = Math.min(this.FETCH_CONCURRENCY, queue.length);
    await Promise.all(Array.from({ length: lanes }, worker));
    if (failure) throw failure;
  },

  // A gene whose download failed: VIEWER.fetchGene again, FETCH_ATTEMPTS in
  // all counting the first, after the waits of FETCH_RETRY_MS — as long as the
  // score's dataset is still the one shown (`live`). Resolves with what the
  // fetch gives (a vector, or null), or with null once the dataset has moved
  // on: nobody waits for that score any more, so it ends without a word.
  // Rejects after the last attempt with the gene and the last cause.
  async _retryGene(name, err, live) {
    const waits = this.FETCH_RETRY_MS;
    for (let attempt = 2; attempt <= this.FETCH_ATTEMPTS; attempt++) {
      if (!live()) return null;
      await new Promise(r => setTimeout(r, waits[Math.min(attempt - 2, waits.length - 1)]));
      if (!live()) return null;
      try { return await VIEWER.fetchGene(name); }
      catch (e) { err = e; }
    }
    if (!live()) return null;
    throw new Error(`Gene ${name} could not be loaded after ${this.FETCH_ATTEMPTS} attempts: ` +
                    `${(err && err.message) || err}`);
  },

  // Oldest-touched first, which after vector()'s re-insert is true LRU.
  // `keep` is the working set of the fetch that triggered this, kept out of the
  // sweep so a score does not evict the genes it is still collecting. That is
  // an EFFICIENCY guard only — correctness belongs to the snapshot ensure()
  // returns, because `keep` cannot see the working sets of other concurrent
  // scores. The budget is allowed to overshoot rather than thrash.
  _evict(keep) {
    for (const name of Array.from(this._pool.keys())) {
      if (this._poolBytes <= this.MAX_POOL_BYTES || this._pool.size <= 1) break;
      if (keep && keep.has(name)) continue;
      const rec = this._pool.get(name);
      this._pool.delete(name);
      this._poolBytes -= rec ? rec.bytes : 0;
    }
  },
};

if (typeof window !== "undefined") window.PATHWAY_GENES = PATHWAY_GENES;
if (typeof module !== "undefined" && module.exports) module.exports = { PATHWAY_GENES };
