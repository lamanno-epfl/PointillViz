// PointillViz — the one scale every statistic reads gene expression on.
//
//     log1p(CP10K): each cell scaled to 10,000 counts, then log1p
//                   — Scanpy's normalize_total(target_sum=1e4) followed by log1p.
//
// The backend's statistics (differential expression, Moran's I, Cell
// Communication, the region summary; backend/expression.py) and the browser's
// (Compare's differential genes, the marker dot plot's means, the pathway
// score, the log1p(CP10K) gene colouring) all compute it the same way, so a
// gene reads the same whatever the dataset stores: raw counts, values the
// import normalised, or values that were already normalised in the file
// (meta.genes.values). A stored value v of cell c becomes
//
//     log1p(linear(v) * scale[c])
//
// linear(v) undoes a stored log (e or 2, meta.genes.transform), and scale[c] is
// 10,000 over the cell's total — computed ONCE per dataset by the server
// (POST /api/expression/norm, backend/expression.py norm_stats) from the totals
// the backend's own statistics use, so the browser and the backend agree.
//
// The scale alone needs no server when the dataset stores its totals: the
// browser holds the same column the server divides by (backend/diffexp.py
// _total_counts takes the first usable one of TOTALS_COLUMNS for values that
// are not normalised per cell), so getScale() computes it here, at once, with
// the server's arithmetic — the same float32 numbers. Only the tools that read
// the per-gene means (the pathway score) wait for the server's answer.
//
// CONTRACT
//   get(ctx)              -> Promise<{scale, means, values, meansCells}>: scale
//                            Float32Array per cell the browser holds, means
//                            Float64Array per gene (each gene's mean
//                            log1p(CP10K) over every cell of the dataset — of
//                            an atlas, every cell of the sections shown,
//                            whatever Detail draws), meansCells how many cells
//                            that is, values the dataset's kind record. Asked of the server once
//                            per dataset and composition, shared by every tool;
//                            a failed request is not kept. A matrix of scaled
//                            values (z-scores, residuals) rejects with an Error
//                            whose .code is "scaled_values".
//   peek(ctx)             -> that answer when it has arrived, else null
//   getScale(ctx)         -> Promise<{scale}>: the scale alone — computed here
//                            from the stored totals when the server would take
//                            them from that column, else get()'s answer
//   peekScale(ctx)        -> getScale's answer when it is at hand, else null;
//                            the same object for as long as the cells are
//   reset()               -> forget it (dataset switch)
//   linearFn(transform)   -> stored value -> linear value; null when the
//                            stored values are linear already
//   logVector(gv, norm)   -> Float32Array, gv's non-zeros on the scale, in the
//                            order of gv.indices (NaN stays NaN)
//   kindOf(meta)          -> meta.genes.values completed (as values_of does)
//   rawUnit(meta)         -> what a stored value is, for a "Raw" caption:
//                            "counts" | "CP10K" | "CPM" | "values"
//   sameAsStored(meta)    -> true when the stored values ARE log1p(CP10K)
//                            (the import's, or the file's, at 10,000), so a
//                            choice between the two would change nothing
//
// `ctx` is {meta, geneIndex, fields} — what VIEWER._ctx() hands every tab. An
// atlas keeps its name across compositions, so the gene index (a new object for
// every composition) is part of what an answer belongs to, as in PATHWAY_GENES;
// the local scale belongs to the cell fields it was computed from.

const EXPRESSION_NORM = {
  URL: "/api/expression/norm",
  TARGET_SUM: 1e4,
  // The stored per-cell totals, in the order backend/diffexp.py _total_counts
  // tries them.
  TOTALS_COLUMNS: ["cont_transcript_counts", "cont_total_counts", "cont_n_counts"],

  _ds: null,          // dataset name the answer belongs to
  _gi: null,          // ...and the gene index it was asked for
  _epoch: 0,          // bumped by reset(); an older request's answer is void
  _norm: null,
  _promise: null,
  _local: null,       // {meta, fields, rec}: the local scale (rec null: none)

  reset() {
    this._epoch++;
    this._ds = null;
    this._gi = null;
    this._norm = null;
    this._promise = null;
    this._local = null;
  },

  _sync(ctx) {
    const name = ctx?.meta?.name || null;
    const gi = ctx?.geneIndex || null;
    if (name !== this._ds || gi !== this._gi) { this.reset(); this._ds = name; this._gi = gi; }
  },

  peek(ctx) {
    this._sync(ctx);
    return this._norm;
  },

  get(ctx) {
    this._sync(ctx);
    if (this._norm) return Promise.resolve(this._norm);
    if (this._promise) return this._promise;
    const epoch = this._epoch;
    const body = { dataset: ctx.meta.name };
    if (typeof ATLAS !== "undefined" && ATLAS.active && typeof ATLAS.tag === "function") ATLAS.tag(body);
    const n = ctx.meta.n_cells, nGenes = ctx.geneIndex.genes.length;
    const p = fetch(this.URL, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }).then(async (res) => {
      let j = null;
      try { j = await res.json(); } catch (_e) { j = null; }
      if (!res.ok || !j || j.status !== "ok") {
        const err = new Error((j && j.error) || `the normalisation request failed (HTTP ${res.status})`);
        if (j && j.code) err.code = j.code;
        throw err;
      }
      const N = { scale: this._f32(j.scale_b64), means: this._f64(j.means_b64), values: j.values || null,
                  meansCells: Number.isFinite(j.means_n_cells) ? j.means_n_cells : n };
      if (N.scale.length !== n || N.means.length !== nGenes) {
        throw new Error(`the normalisation does not fit this dataset (${N.scale.length} cells, ${N.means.length} genes)`);
      }
      if (this._epoch === epoch) this._norm = N;
      return N;
    }).finally(() => { if (this._epoch === epoch) this._promise = null; });
    this._promise = p;
    return p;
  },

  getScale(ctx) {
    const rec = this._localScale(ctx);
    return rec ? Promise.resolve(rec) : this.get(ctx);
  },

  peekScale(ctx) {
    return this._localScale(ctx) || this.peek(ctx);
  },

  // {scale} from the stored totals, or null when the server's rule does not
  // take them from a column: a scaled matrix (refused there), values
  // normalised per cell (their totals are the target sum, and which cells
  // express nothing takes a matrix pass), or no usable column. Kept for the
  // cell fields it was computed from; an atlas recomposition brings new ones.
  _localScale(ctx) {
    const meta = ctx && ctx.meta, fields = ctx && ctx.fields;
    if (!meta || !fields) return null;
    const L = this._local;
    if (L && L.meta === meta && L.fields === fields) return L.rec;
    const rec = this._scaleFromTotals(meta, fields);
    this._local = { meta, fields, rec };
    return rec;
  },

  _scaleFromTotals(meta, fields) {
    const kind = this.kindOf(meta).kind;
    if (kind === "scaled" || kind.includes("cp10k")) return null;
    const n = meta.n_cells | 0;
    for (const name of this.TOTALS_COLUMNS) {
      const t = fields[name];
      if (!t || t.length !== n || !n) continue;
      // The server's test: every total finite and the largest positive.
      let max = -Infinity, finite = true;
      for (let i = 0; i < n; i++) {
        const v = t[i];
        if (!Number.isFinite(v)) { finite = false; break; }
        if (v > max) max = v;
      }
      if (!finite || !(max > 0)) continue;
      // TARGET_SUM / total in double precision, stored as float32: numpy's
      // float64 division followed by astype(np.float32).
      const scale = new Float32Array(n), T = this.TARGET_SUM;
      for (let i = 0; i < n; i++) {
        const v = t[i];
        if (v > 0) scale[i] = T / v;
      }
      return { scale, column: name };
    }
    return null;
  },

  // The server's arrays, little-endian base64 (backend/expression.py _b64).
  _bytes(b64) {
    const bin = atob(b64), u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8.buffer;
  },
  _f32(b64) { return new Float32Array(this._bytes(b64)); },
  _f64(b64) { return new Float64Array(this._bytes(b64)); },

  linearFn(transform) {
    const tr = transform || {};
    if (!tr.log1p) return null;
    return (tr.log_base === 2 || tr.log_base === "2") ? (v) => Math.pow(2, v) - 1 : Math.expm1;
  },

  logVector(gv, norm) {
    const ind = gv.indices, val = gv.values, scale = norm.scale;
    const lin = gv.linearOf || null;
    const out = new Float32Array(ind.length);
    for (let k = 0; k < ind.length; k++) {
      const v = lin ? lin(val[k]) : val[k];
      out[k] = Math.log1p(v * scale[ind[k]]);
    }
    return out;
  },

  kindOf(meta) {
    const g = (meta && meta.genes) || {};
    const v = g.values;
    const KINDS = ["counts", "cp10k", "log1p_cp10k", "log1p_counts", "scaled"];
    const done = (kind, origin, ts, base) => {
      const out = { kind, origin };
      if (kind.includes("cp10k")) out.target_sum = Number(ts) || this.TARGET_SUM;
      if (kind.startsWith("log1p")) out.log_base = (base === 2 || base === "2") ? 2 : "e";
      return out;
    };
    if (v && KINDS.includes(v.kind)) return done(v.kind, v.origin || "file", v.target_sum, v.log_base);
    const tr = g.transform || {};
    if (tr.cp10k || tr.log1p) {
      const kind = tr.cp10k && tr.log1p ? "log1p_cp10k" : (tr.cp10k ? "cp10k" : "log1p_counts");
      return done(kind, tr.in_file ? "file" : "import", tr.target_sum, tr.log_base);
    }
    return { kind: "counts", origin: "file" };
  },

  rawUnit(meta) {
    const k = this.kindOf(meta);
    if (k.kind === "scaled") return "values";
    if (k.kind.includes("cp10k")) return k.target_sum === 1e6 ? "CPM" : (k.target_sum === 1e4 ? "CP10K" : "normalised");
    return "counts";
  },

  sameAsStored(meta) {
    const k = this.kindOf(meta);
    return k.kind.includes("cp10k") && k.target_sum === this.TARGET_SUM;
  },
};

if (typeof window !== "undefined") window.EXPRESSION_NORM = EXPRESSION_NORM;
if (typeof module !== "undefined" && module.exports) module.exports.EXPRESSION_NORM = EXPRESSION_NORM;
