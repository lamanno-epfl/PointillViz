// PointillViz — the arithmetic behind the Gating panel (frontend/js/gating.js).
//
// Pure functions over typed arrays: no DOM, no VIEWER, no deck.gl.
//
// ONE VALUE SPACE, ONE PREDICATE. Both channels live in one interleaved
// Float32Array `xy` (x0, y0, x1, y1, …) holding the TRANSFORMED value of each
// cell, or MISSING. The same array is the GPU attribute the tissue highlight
// reads (gating.js), and gate bounds are rounded to float32 (Math.fround)
// before any comparison — so the CPU count and the shader compare the same
// float32 numbers with the same half-open rule, and every cell the count calls
// "in the gate" is a cell the tissue shows lit. (The polygon gate is the one
// exception: its edge test is float32 arithmetic on the GPU and float64 here,
// so a cell within ~1e-7 of an edge can differ. Counts are the float64 side.)
//
// HALF-OPEN EVERYWHERE. A rectangle is [x0, x1) × [y0, y1). A quadrant cut at
// q puts x ≥ q on the "+" side and x < q on the "−" side, so every present cell
// lands in exactly one quadrant and the four counts sum to the eligible total.
//
// ELIGIBILITY. A cell counts only when BOTH channels have a value. NaN (an
// obsm or obs gap) and values outside a transform's domain (log1p of x ≤ −1)
// are MISSING; they never enter a gate, a denominator or a percentage.
const GATING_MATH = (() => {
  "use strict";

  // Sentinels, pre-rounded to float32 so they compare identically on both
  // sides. MISSING < OPEN_LO: an open lower bound admits every present value
  // and no missing one; OPEN_HI is above any transformed value this app makes.
  const MISSING = Math.fround(-1e30);
  const OPEN_LO = Math.fround(-1e29);
  const OPEN_HI = Math.fround(1e29);
  // Quadrant order used everywhere (labels, counts, the GPU rectangle):
  // index = (x < qx ? 2 : 0) + (y < qy ? 1 : 0).
  const QUADS = ["++", "+-", "-+", "--"];
  const TRANSFORMS = ["linear", "log1p", "asinh"];

  // ---- transforms ---------------------------------------------------------
  // asinh(x / c) is the cytometry convention: linear near zero, logarithmic
  // for large values, defined for negatives, with the cofactor c setting where
  // one turns into the other. log1p is what the Genes tab paints with.
  function forward(kind, v, c) {
    if (!Number.isFinite(v)) return NaN;
    if (kind === "log1p") return v > -1 ? Math.log1p(v) : NaN;
    if (kind === "asinh") return Math.asinh(v / (c > 0 ? c : 1));
    return v;
  }
  function inverse(kind, t, c) {
    if (t === Infinity || t === -Infinity) return t;
    if (!Number.isFinite(t)) return NaN;
    if (kind === "log1p") return Math.expm1(t);
    if (kind === "asinh") return Math.sinh(t) * (c > 0 ? c : 1);
    return t;
  }

  // Write one axis (0 = x, 1 = y) of `xy` from a dense per-cell array.
  function fillAxisDense(xy, axis, raw, n, kind, c) {
    const cc = c > 0 ? c : 1;
    if (kind === "log1p") {
      for (let i = 0; i < n; i++) {
        const v = raw[i];
        xy[2 * i + axis] = (v > -1 && v < Infinity) ? Math.log1p(v) : MISSING;
      }
    } else if (kind === "asinh") {
      for (let i = 0; i < n; i++) {
        const v = raw[i];
        xy[2 * i + axis] = Number.isFinite(v) ? Math.asinh(v / cc) : MISSING;
      }
    } else {
      for (let i = 0; i < n; i++) {
        const v = raw[i];
        xy[2 * i + axis] = Number.isFinite(v) ? v : MISSING;
      }
    }
  }

  // Same, from a gene's sparse column (every cell not listed is a true 0).
  function fillAxisSparse(xy, axis, indices, values, n, kind, c) {
    const z = forward(kind, 0, c);
    const zero = Number.isFinite(z) ? z : MISSING;
    for (let i = 0; i < n; i++) xy[2 * i + axis] = zero;
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k];
      if (i >= n) continue;
      const t = forward(kind, values[k], c);
      xy[2 * i + axis] = Number.isFinite(t) ? t : MISSING;
    }
  }

  // ---- display range --------------------------------------------------------
  // Present values of one axis — every one up to `maxSample`, else a fixed
  // stride, so a 3M-cell atlas sorts ~260k numbers. The RANGE is presentation
  // (where the plot's edges sit); no count is ever taken from this sample.
  function presentValues(xy, axis, n, maxSample) {
    const stride = Math.max(1, Math.ceil(n / Math.max(1, maxSample || n)));
    const out = new Float32Array(Math.ceil(n / stride));
    let k = 0;
    for (let i = 0; i < n; i += stride) {
      const v = xy[2 * i + axis];
      if (v >= OPEN_LO) out[k++] = v;
    }
    return out.subarray(0, k);
  }

  function quantileSorted(s, p) {
    if (!s.length) return NaN;
    const pos = Math.min(s.length - 1, Math.max(0, p * (s.length - 1)));
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return s[lo] + (s[hi] - s[lo]) * (pos - lo);
  }

  // mode "robust": the 0.5–99.5th percentiles; "full": the exact min–max.
  // A zero-inflated channel (a gene expressed in under 0.5% of cells) has
  // p99.5 at the floor, which would make a zero-width axis — then the upper
  // edge is taken from the values ABOVE the floor instead.
  function displayRange(xy, axis, n, mode, opts) {
    const o = opts || {};
    let min = Infinity, max = -Infinity, nPresent = 0;
    for (let i = 0; i < n; i++) {
      const v = xy[2 * i + axis];
      if (v < OPEN_LO) continue;
      nPresent++;
      if (v < min) min = v;
      if (v > max) max = v;
    }
    if (!nPresent) return null;
    let lo = min, hi = max;
    if (mode !== "full") {
      const s = presentValues(xy, axis, n, o.maxSample || 262144);
      s.sort();
      const pLo = o.pLo != null ? o.pLo : 0.005, pHi = o.pHi != null ? o.pHi : 0.995;
      lo = quantileSorted(s, pLo);
      hi = quantileSorted(s, pHi);
      if (!(hi > lo)) {
        let j = 0;
        while (j < s.length && s[j] <= lo) j++;
        hi = j < s.length ? quantileSorted(s.subarray(j), pHi) : max;
      }
    }
    if (!(hi > lo)) hi = lo + 1;           // a constant channel still gets an axis
    return { lo, hi, min, max, nPresent };
  }

  // ---- gates ----------------------------------------------------------------
  // gate = {mode:"rect", x0, x1, y0, y1}            (±Infinity = open side)
  //      | {mode:"quad", x, y, sel: 0..3}
  //      | {mode:"poly", pts: [[x, y], …]}           (≥ 3 vertices)
  // All in TRANSFORMED units. compile() rounds every bound to float32 — the
  // numbers the GPU receives — and maps open sides to OPEN_LO / OPEN_HI.
  const lo32 = (v) => (v === -Infinity || !(v > OPEN_LO)) ? OPEN_LO : Math.fround(v);
  const hi32 = (v) => (v === Infinity || !(v < OPEN_HI)) ? OPEN_HI : Math.fround(v);

  function quadRect(qx, qy, sel) {
    const xPlus = sel === 0 || sel === 1, yPlus = sel === 0 || sel === 2;
    return {
      x0: xPlus ? qx : OPEN_LO, x1: xPlus ? OPEN_HI : qx,
      y0: yPlus ? qy : OPEN_LO, y1: yPlus ? OPEN_HI : qy,
    };
  }

  function compile(gate) {
    if (!gate) return null;
    if (gate.mode === "rect") {
      const r = { kind: "rect", x0: lo32(gate.x0), x1: hi32(gate.x1), y0: lo32(gate.y0), y1: hi32(gate.y1) };
      return (r.x1 > r.x0 && r.y1 > r.y0) ? r : null;
    }
    if (gate.mode === "quad") {
      if (!Number.isFinite(gate.x) || !Number.isFinite(gate.y)) return null;
      const qx = Math.fround(gate.x), qy = Math.fround(gate.y);
      const sel = (gate.sel >= 0 && gate.sel <= 3) ? gate.sel | 0 : 0;
      return { kind: "quad", qx, qy, sel, ...quadRect(qx, qy, sel) };
    }
    if (gate.mode === "poly") {
      const P = (gate.pts || []).filter(p => p && Number.isFinite(p[0]) && Number.isFinite(p[1]));
      if (P.length < 3) return null;
      const pts = new Float64Array(P.length * 2);
      let bx0 = Infinity, bx1 = -Infinity, by0 = Infinity, by1 = -Infinity;
      P.forEach((p, k) => {
        const x = Math.fround(p[0]), y = Math.fround(p[1]);
        pts[2 * k] = x; pts[2 * k + 1] = y;
        if (x < bx0) bx0 = x; if (x > bx1) bx1 = x;
        if (y < by0) by0 = y; if (y > by1) by1 = y;
      });
      return { kind: "poly", pts, n: P.length, bx0, bx1, by0, by1 };
    }
    return null;
  }

  function inRect(x, y, r) {
    return x >= r.x0 && x < r.x1 && y >= r.y0 && y < r.y1;
  }
  // Even-odd ray casting — the same edge rule as util.js pointInPolygon, and
  // the one gating.js writes into GLSL.
  function inPoly(x, y, g) {
    const P = g.pts, n = g.n;
    let inside = false;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const xi = P[2 * i], yi = P[2 * i + 1], xj = P[2 * j], yj = P[2 * j + 1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside;
    }
    return inside;
  }
  // The single membership predicate, for one-off lookups (hover).
  function contains(g, x, y) {
    if (!g || !(x >= OPEN_LO) || !(y >= OPEN_LO)) return false;
    if (g.kind === "poly") {
      return x >= g.bx0 && x <= g.bx1 && y >= g.by0 && y <= g.by1 && inPoly(x, y, g);
    }
    return inRect(x, y, g);
  }

  // ---- counting ---------------------------------------------------------------
  // `lab` / `grp` are {codes, n, missing} (codes: the per-cell categorical
  // array; missing: the column's own sentinel — 255 for u8, 65535 for u16,
  // read from meta, never assumed). Either may be null. `ranges` is a list of
  // [start, end) index ranges (default: every cell); an atlas passes shard
  // prefixes to count a uniform sample while a gate is being dragged.
  function allRanges(n) { return [[0, n]]; }

  function totals(xy, n, lab, grp, ranges) {
    const R = ranges || allRanges(n);
    const typeAll = new Float64Array(lab ? lab.n : 0);
    const catAll = new Float64Array(grp ? grp.n : 0);
    const tc = lab ? lab.codes : null, tn = lab ? lab.n : 0, tm = lab ? lab.missing : -1;
    const gc = grp ? grp.codes : null, gn = grp ? grp.n : 0, gm = grp ? grp.missing : -1;
    let eligible = 0;
    for (const [s, e] of R) {
      for (let i = s; i < e; i++) {
        if (xy[2 * i] < OPEN_LO || xy[2 * i + 1] < OPEN_LO) continue;
        eligible++;
        if (tc) { const t = tc[i]; if (t !== tm && t < tn) typeAll[t]++; }
        if (gc) { const k = gc[i]; if (k !== gm && k < gn) catAll[k]++; }
      }
    }
    let nCells = 0;
    for (const [s, e] of R) nCells += e - s;
    return { eligible, typeAll, catAll, nCells };
  }

  // Scratch accumulators, one per role, sized to the code column's full value
  // range (256 for u8, 65536 for u16) so the loop can add to acc[code] with no
  // bounds test at all — the missing sentinel (255 / 65535) lands in its own
  // slot and is simply never copied out, because every real level is below it.
  const _acc = {};
  const _zeros = { n: 0, codes: null };
  function scratch(key, codes) {
    const size = codes.BYTES_PER_ELEMENT === 1 ? 256 : 65536;
    let a = _acc[key];
    if (!a || a.length !== size) a = _acc[key] = new Int32Array(size);
    else a.fill(0);
    return a;
  }
  function zeroCodes(n) {
    if (_zeros.n < n) { _zeros.codes = new Uint8Array(n); _zeros.n = n; }
    return _zeros.codes;
  }
  function copyOut(acc, spec) {
    const out = new Float64Array(spec ? spec.n : 0);
    for (let t = 0; t < out.length; t++) if (t !== spec.missing) out[t] = acc[t];
    return out;
  }

  // One pass. Returns the gated count, the per-label and per-group counts of
  // gated cells, and — for a quadrant gate — all four quadrant counts.
  //
  // BRANCHLESS for the rectangle and the quadrant: a cut through the middle
  // of a noisy channel mispredicts every other branch, so the loop adds
  // `acc[code] += inside` instead of testing `if (inside) { … }`. A missing
  // value is MISSING, below every lower bound, so it needs no test of its
  // own. The polygon keeps its bbox branch: most cells leave on the first
  // comparison.
  //
  // One FUNCTION per gate shape, not one function with three loops: V8 keeps
  // type feedback per function, and three loops in one function slow each
  // other down once all three shapes have run.
  function count(xy, n, g, lab, grp, ranges) {
    const R = ranges || allRanges(n);
    const tc = (lab && lab.codes && lab.codes.BYTES_PER_ELEMENT <= 2) ? lab.codes : zeroCodes(n);
    const gc = (grp && grp.codes && grp.codes.BYTES_PER_ELEMENT <= 2) ? grp.codes : zeroCodes(n);
    const ta = scratch("t", tc), ga = scratch("g", gc);
    let gated = 0, quad = null;
    if (g && g.kind === "quad") {
      const q = [0, 0, 0, 0];            // E, X, Y, A — see countQuad
      for (const [s, e] of R) gated += countQuad(xy, s, e, g.qx, g.qy, g.sel, tc, gc, ta, ga, q);
      const [E, X, Y, A] = q;
      quad = Float64Array.of(A, X - A, Y - A, E - X - Y + A);
    } else if (g && g.kind === "poly") {
      for (const [s, e] of R) gated += countPoly(xy, s, e, g, tc, gc, ta, ga);
    } else if (g) {
      for (const [s, e] of R) gated += countRect(xy, s, e, g.x0, g.x1, g.y0, g.y1, tc, gc, ta, ga);
    }
    return { gated, typeG: copyOut(ta, lab), catG: copyOut(ga, grp), quad };
  }

  function countRect(xy, s, e, x0, x1, y0, y1, tc, gc, ta, ga) {
    let gated = 0;
    for (let i = s; i < e; i++) {
      const x = xy[2 * i], y = xy[2 * i + 1];
      const inside = (x >= x0) & (x < x1) & (y >= y0) & (y < y1);
      gated += inside;
      ta[tc[i]] += inside;
      ga[gc[i]] += inside;
    }
    return gated;
  }

  // Four sums instead of four quadrants: E present cells, X of them with
  // x ≥ qx, Y with y ≥ qy, A with both. The quadrants follow exactly
  // (++ = A, +− = X − A, −+ = Y − A, −− = E − X − Y + A), and every term is a
  // plain integer add. `q` carries the four sums across ranges.
  function countQuad(xy, s, e, qx, qy, sel, tc, gc, ta, ga, q) {
    const nx = (sel === 0 || sel === 1) ? 0 : 1;   // 0: the selected side is x+
    const ny = (sel === 0 || sel === 2) ? 0 : 1;
    let E = 0, X = 0, Y = 0, A = 0, gated = 0;
    for (let i = s; i < e; i++) {
      const x = xy[2 * i], y = xy[2 * i + 1];
      const p = (x >= OPEN_LO) & (y >= OPEN_LO);
      const xg = (x >= qx) & p, yg = (y >= qy) & p;
      E += p; X += xg; Y += yg; A += xg & yg;
      const inside = p & (xg ^ nx) & (yg ^ ny);
      gated += inside;
      ta[tc[i]] += inside;
      ga[gc[i]] += inside;
    }
    q[0] += E; q[1] += X; q[2] += Y; q[3] += A;
    return gated;
  }

  function countPoly(xy, s, e, g, tc, gc, ta, ga) {
    const bx0 = g.bx0, bx1 = g.bx1, by0 = g.by0, by1 = g.by1;
    let gated = 0;
    for (let i = s; i < e; i++) {
      const x = xy[2 * i], y = xy[2 * i + 1];
      if (x < bx0 || x > bx1 || y < by0 || y > by1) continue;
      if (x < OPEN_LO || y < OPEN_LO || !inPoly(x, y, g)) continue;
      gated++;
      ta[tc[i]]++;
      ga[gc[i]]++;
    }
    return gated;
  }

  // ---- agreement with the annotation -------------------------------------------
  // Cohen's kappa for two binary raters over N cells: the gate (in / out) and
  // the annotation (is the reference type / is not).
  //   a = in ∧ ref   b = in ∧ ¬ref   c = out ∧ ref   d = out ∧ ¬ref
  // NaN when chance agreement is total (pe = 1: every cell on one side of
  // both), where kappa is undefined rather than 0 or 1.
  function kappa(a, b, c, d) {
    const N = a + b + c + d;
    if (!(N > 0)) return NaN;
    const po = (a + d) / N;
    const pe = ((a + b) / N) * ((a + c) / N) + ((c + d) / N) * ((b + d) / N);
    if (!(1 - pe > 1e-12)) return NaN;
    return (po - pe) / (1 - pe);
  }

  // Precision, recall and kappa of the gate against label `ref`, from one
  // count() result and the matching totals() (same ranges).
  function verdict(res, tot, ref) {
    const G = res.gated, N = tot.eligible;
    const out = { gated: G, eligible: N, frac: N > 0 ? G / N : NaN, ref, a: 0, b: 0, c: 0, d: 0,
                  nRef: 0, precision: NaN, recall: NaN, kappa: NaN };
    if (!(ref >= 0) || ref >= tot.typeAll.length) return out;
    const a = res.typeG[ref], nRef = tot.typeAll[ref];
    const b = G - a, c = nRef - a, d = N - G - c;
    Object.assign(out, { a, b, c, d, nRef,
      precision: G > 0 ? a / G : NaN,
      recall: nRef > 0 ? a / nRef : NaN,
      kappa: kappa(a, b, c, d) });
    return out;
  }

  // Share of the gate over share of all eligible cells, per label.
  function enrichment(res, tot, t) {
    const G = res.gated, N = tot.eligible, all = tot.typeAll[t];
    if (!(G > 0) || !(N > 0) || !(all > 0)) return NaN;
    return (res.typeG[t] / G) / (all / N);
  }

  // The default reference: the label the gate is most ABOUT — the largest
  // term p·ln(p/q) of the gate's divergence from the whole sample, where p is
  // the label's share of the gate and q its share of all eligible cells. It is
  // enrichment weighted by presence: the raw ratio p/q alone crowns whichever
  // rare label has a handful of cells in the gate. Only enriched labels
  // (p > q) with at least `minN` cells in the gate compete; failing that,
  // the most numerous one.
  // Ties go to the label with more cells in the gate. -1 for an empty gate.
  function autoReference(res, tot, minN) {
    const G = res.gated, N = tot.eligible;
    if (!(G > 0) || !(N > 0)) return -1;
    const floor = minN != null ? minN : 10;
    let best = -1, bestS = -Infinity, bestN = -1;
    for (let t = 0; t < res.typeG.length; t++) {
      const k = res.typeG[t], all = tot.typeAll[t];
      if (k < floor || !(all > 0)) continue;
      const p = k / G, q = all / N;
      if (!(p > q)) continue;
      const s = p * Math.log(p / q);
      if (s > bestS || (s === bestS && k > bestN)) { best = t; bestS = s; bestN = k; }
    }
    if (best >= 0) return best;
    for (let t = 0; t < res.typeG.length; t++) {
      if (res.typeG[t] > bestN) { best = t; bestN = res.typeG[t]; }
    }
    return bestN > 0 ? best : -1;
  }

  // ---- a coarser label space ---------------------------------------------------------
  // The same counts in a coarser labelling: `parents[leaf]` is the leaf's group
  // (a hierarchy level's parents map). Pure sums, so every derived number —
  // precision, recall, kappa, enrichment, the automatic reference — is exactly
  // what counting the group's cells directly would give.
  function regroup(res, tot, parents, nGroups) {
    const typeG = new Float64Array(nGroups), typeAll = new Float64Array(nGroups);
    for (let t = 0; t < parents.length; t++) {
      const g = parents[t];
      if (!(g >= 0 && g < nGroups)) continue;
      typeG[g] += res.typeG[t] || 0;
      typeAll[g] += tot.typeAll[t] || 0;
    }
    return { res: { ...res, typeG }, tot: { ...tot, typeAll } };
  }

  // ---- the density plot -----------------------------------------------------------
  // Cells per bin over the display range. A value beyond an edge is drawn IN
  // the edge bin (the cytometry convention), and how many were is reported per
  // side, so the pile-up can be named rather than mistaken for biology.
  function density(xy, n, spec, ranges) {
    const { bx, by, xlo, xhi, ylo, yhi } = spec;
    const counts = new Uint32Array(bx * by);
    const sx = bx / (xhi - xlo), sy = by / (yhi - ylo);
    const off = { left: 0, right: 0, bottom: 0, top: 0 };
    let max = 0;
    for (const [s, e] of (ranges || allRanges(n))) {
      for (let i = s; i < e; i++) {
        const x = xy[2 * i], y = xy[2 * i + 1];
        if (x < OPEN_LO || y < OPEN_LO) continue;
        let ix = Math.floor((x - xlo) * sx), iy = Math.floor((y - ylo) * sy);
        if (ix < 0) { ix = 0; off.left++; } else if (ix >= bx) { ix = bx - 1; off.right++; }
        if (iy < 0) { iy = 0; off.bottom++; } else if (iy >= by) { iy = by - 1; off.top++; }
        const c = ++counts[iy * bx + ix];
        if (c > max) max = c;
      }
    }
    return { counts, max, off, bx, by };
  }

  // ---- atlas sampling ---------------------------------------------------------------
  // Atlas shards are written in a seeded random order, so any PREFIX of a
  // section's rows is a uniform sample of that section (atlas.js). One common
  // fraction across sections keeps the sample's section mix the composition's.
  function sampleRanges(slices, budget) {
    let total = 0;
    for (const s of slices) total += s.count;
    if (!(total > budget)) return { ranges: slices.map(s => [s.start, s.start + s.count]), frac: 1, n: total };
    const f = budget / total;
    let n = 0;
    const ranges = slices.map(s => {
      const k = Math.max(1, Math.min(s.count, Math.round(s.count * f)));
      n += k;
      return [s.start, s.start + k];
    });
    return { ranges, frac: n / total, n };
  }

  return {
    MISSING, OPEN_LO, OPEN_HI, QUADS, TRANSFORMS,
    forward, inverse, fillAxisDense, fillAxisSparse,
    presentValues, quantileSorted, displayRange,
    compile, quadRect, inRect, inPoly, contains,
    totals, count, kappa, verdict, enrichment, autoReference, regroup,
    density, sampleRanges,
  };
})();
