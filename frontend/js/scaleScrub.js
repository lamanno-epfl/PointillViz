/* ==========================================================================
   scaleScrub.js — scrub a scale (a radius, a k) against a curve that was
   fetched ONCE. Pure functions: no DOM, no VIEWER, no network. The two users
   are the L-R tab's Proximity radius (frontend/js/ligandreceptor.js) and the
   Colocalization panel's K / radius (frontend/js/colocalization.js).

   The contract both follow, and the reason this file exists:

     * The server sends the whole curve — every radius, every k — in one
       response. Moving the slider only INDEXES it here. No request per tick.
     * Every number derived here is a true value for the slider's current
       position, never an interpolation between two positions. Where the
       server works on a ladder of rungs, the slider only ever stops ON a rung.
     * The arithmetic is the server's, re-stated: backend/lr.py _exposure_at
       for proximity, backend/colocalize.py colocalize() for the ladder. The
       two are equal, exactly.
     * Input is coalesced to one application per animation frame, whatever the
       pointer's event rate — see coalesce().
   ========================================================================== */
const SCALE_SCRUB = (() => {
  "use strict";

  // ---- base64 → typed arrays ----------------------------------------------
  // Little-endian, like every per-cell payload in this app (communities,
  // multiomics, surface_depth) and every browser this runs on.
  function bytes(b64) {
    if (typeof b64 !== "string" || !b64) return new Uint8Array(0);
    if (typeof atob === "function") {
      const bin = atob(b64);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
    // Node without a DOM: Buffer is the one decoder there.
    if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(b64, "base64"));
    throw new Error("no base64 decoder (atob) in this environment");
  }
  const view = (Type) => (b64) => {
    const u8 = bytes(b64);
    // A fresh, aligned buffer: atob's copy already is one; Buffer's may be a
    // slice of a shared pool at an odd offset.
    const buf = u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength
      ? u8.buffer : u8.slice().buffer;
    return new Type(buf, 0, Math.floor(u8.byteLength / Type.BYTES_PER_ELEMENT));
  };
  const f32 = view(Float32Array);
  const u16 = view(Uint16Array);
  const u32 = view(Uint32Array);
  const DECODERS = { f32, u16, u32, "<f4": f32, "<u2": u16, "<u4": u32 };
  function decode(b64, dtype) {
    const fn = DECODERS[dtype];
    if (!fn) throw new Error(`unknown dtype ${dtype}`);
    return fn(b64);
  }

  // First index whose value is > x, over an ascending array: the count of
  // values <= x. `<=` because both endpoints this serves include the edge
  // (cKDTree's `d <= r`, lr.py's `dist <= radius`).
  function upperBound(sorted, x, n) {
    let lo = 0, hi = n == null ? sorted.length : n;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (sorted[mid] <= x) lo = mid + 1; else hi = mid;
    }
    return lo;
  }

  // ==========================================================================
  // Proximity — the L-R exposure radius
  // ==========================================================================
  // dist:   Float32Array over every cell. NaN = not a receptor+ cell of the
  //         graph (no claim), +inf = a receptor+ cell with no ligand+ source.
  // source: Uint16Array, the category code of each receiver's nearest source,
  //         `noSource` where there is none or it is unlabelled.
  // recv:   the receiver's own category code, from the dataset's field.
  //
  // Receivers with a finite distance are sorted ONCE by distance; the state at
  // any radius r is then "the first m of them", m = upperBound(r). Everything
  // below is that prefix — the share reached, the matrix, the curve.
  function proximityModel({ dist, source, recv, K, noSource = 65535 }) {
    const n = dist.length;
    let nRec = 0, nFin = 0;
    for (let i = 0; i < n; i++) {
      const d = dist[i];
      if (d === d) { nRec++; if (d !== Infinity) nFin++; }
    }
    const idx = new Uint32Array(nFin);
    for (let i = 0, w = 0; i < n; i++) {
      const d = dist[i];
      if (d === d && d !== Infinity) idx[w++] = i;
    }
    // Sort cell indices by their float32 distance (index as the tie-break, so
    // the order — and with it every prefix — is deterministic).
    idx.sort((a, b) => (dist[a] - dist[b]) || (a - b));
    const sorted = new Float64Array(nFin);
    const pair = new Int32Array(nFin);     // src * K + dst, or -1 if unplaceable
    for (let j = 0; j < nFin; j++) {
      const i = idx[j];
      sorted[j] = dist[i];
      const s = source[i], t = recv ? recv[i] : -1;
      pair[j] = (s !== noSource && s < K && t >= 0 && t < K) ? s * K + t : -1;
    }
    // numpy's median over the same float32 values: the middle one, or the
    // mean of the middle two (float64, as np.median computes it).
    let median = null;
    if (nFin) {
      const h = nFin >>> 1;
      median = nFin % 2 ? sorted[h] : (sorted[h - 1] + sorted[h]) / 2;
    }
    return { n, K, nRec, nWithSource: nFin, order: idx, sorted, pair, median,
             maxDist: nFin ? sorted[nFin - 1] : 0 };
  }

  function reachedAt(model, r) { return upperBound(model.sorted, r); }

  // The whole state at radius r. `into` (Float64Array K*K) is reused when
  // given, so a scrub allocates nothing per frame.
  function proximityAt(model, r, into) {
    const K = model.K;
    const m = reachedAt(model, r);
    const matrix = into && into.length === K * K ? into.fill(0) : new Float64Array(K * K);
    const pair = model.pair;
    for (let j = 0; j < m; j++) { const p = pair[j]; if (p >= 0) matrix[p]++; }
    return { r, nRec: model.nRec, nReached: m,
             share: model.nRec ? m / model.nRec : 0, matrix };
  }

  // Share reached at each x — the empirical CDF the chart draws.
  function shareCurve(model, xs) {
    const out = new Float64Array(xs.length);
    if (!model.nRec) return out;
    for (let i = 0; i < xs.length; i++) out[i] = reachedAt(model, xs[i]) / model.nRec;
    return out;
  }

  // ==========================================================================
  // Colocalization ladder — the matrix at every k (or radius) at once
  // ==========================================================================
  // present[r][a][b] (rung-major) = # cells of type a whose neighbourhood at
  // rung r holds >= 1 type-b cell. The fraction is formed HERE, in float64,
  // with colocalize()'s own rules, so at every rung it is the same number
  // /api/colocalize returns: present / count where count > 0, the diagonal
  // forced to 1 for every type with cells, clipped to [0, 1].
  function ladderModel(payload) {
    const T = payload.n_types | 0;
    const rungs = Float64Array.from(payload.rungs || []);
    const R = rungs.length;
    const present = decode(payload.present_b64, payload.dtype);
    if (present.length !== R * T * T) {
      throw new Error(`ladder payload holds ${present.length} counts, expected ${R}×${T}×${T}`);
    }
    return { mode: payload.mode, T, R, rungs, types: payload.cell_types || [],
             counts: Float64Array.from(payload.counts_per_type || []), present };
  }

  // Slider value → rung. The slider is laid out ON the rungs (min = first,
  // step = spacing), so this is exact for any value the slider can hold; the
  // nearest rung is only a guard against a hand-typed value.
  function rungIndex(model, value) {
    const g = model.rungs;
    if (!model.R) return -1;
    let best = 0, bd = Infinity;
    for (let i = 0; i < model.R; i++) {
      const d = Math.abs(g[i] - value);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }

  function ladderValue(model, ri, a, b) {
    const T = model.T;
    const count = model.counts[a];
    if (!(count > 0)) return 0;
    if (a === b) return 1;
    const v = model.present[(ri * T + a) * T + b] / count;
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  // The T×T fractions at one rung, as rows — the shape the heatmap draws.
  function ladderMatrix(model, ri) {
    const T = model.T, rows = new Array(T);
    for (let a = 0; a < T; a++) {
      const row = new Float64Array(T);
      for (let b = 0; b < T; b++) row[b] = ladderValue(model, ri, a, b);
      rows[a] = row;
    }
    return rows;
  }

  // One (a, b) square across every rung: the curve under the heatmap.
  function ladderCurve(model, a, b) {
    const out = new Float64Array(model.R);
    for (let r = 0; r < model.R; r++) out[r] = ladderValue(model, r, a, b);
    return out;
  }

  function ladderCount(model, ri, a, b) {
    return model.present[(ri * model.T + a) * model.T + b];
  }

  // ==========================================================================
  // One application per animation frame
  // ==========================================================================
  // schedule(v) may be called at the pointer's full event rate; `apply` runs
  // at most once per frame with the LATEST v. Frame costs are recorded so the
  // cost of a scrub is measured rather than assumed (see FrameMeter).
  function frameMeter(cap = 240) {
    const buf = [];
    return {
      record(ms) { buf.push(ms); if (buf.length > cap) buf.shift(); },
      reset() { buf.length = 0; },
      stats() {
        if (!buf.length) return { n: 0, median: null, p95: null, max: null };
        const s = buf.slice().sort((a, b) => a - b);
        const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
        return { n: s.length, median: q(0.5), p95: q(0.95), max: s[s.length - 1] };
      },
    };
  }

  function coalesce(apply, meter) {
    // Outside a page there may be no frame clock at all; a timer, or failing
    // that an immediate call, keeps the contract "latest value, applied once"
    // without one.
    const raf = (typeof requestAnimationFrame === "function") ? requestAnimationFrame
      : (typeof setTimeout === "function") ? (fn) => setTimeout(fn, 16)
      : (fn) => { fn(); return 0; };
    const caf = (typeof cancelAnimationFrame === "function") ? cancelAnimationFrame
      : (typeof clearTimeout === "function") ? clearTimeout : () => {};
    const now = () => (typeof performance !== "undefined" && performance.now)
      ? performance.now() : Date.now();
    let id = null, latest;
    const run = () => {
      id = null;
      const t0 = now();
      apply(latest);
      if (meter) meter.record(now() - t0);
    };
    return {
      schedule(v) {
        latest = v;
        if (id != null) return;               // this frame is already booked
        // A scheduler that runs its callback synchronously (a test's stubbed
        // setTimeout) must not leave a stale handle booked forever.
        let ran = false;
        const h = raf(() => { ran = true; run(); });
        if (!ran) id = h;
      },
      flush() { if (id != null) { caf(id); run(); } },
      cancel() { if (id != null) caf(id); id = null; },
      get pending() { return id != null; },
    };
  }

  return { bytes, f32, u16, u32, decode, upperBound,
           proximityModel, proximityAt, reachedAt, shareCurve,
           ladderModel, rungIndex, ladderValue, ladderMatrix, ladderCurve, ladderCount,
           frameMeter, coalesce };
})();
if (typeof window !== "undefined") window.SCALE_SCRUB = SCALE_SCRUB;
