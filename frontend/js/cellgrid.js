// PointillViz — CELLGRID: an exact spatial index for "what is inside this
// rectangle / circle", cheap enough to ask every animation frame.
//
// Pure maths, no DOM.
//
// ---------------------------------------------------------------------------
// THE INDEX
// ---------------------------------------------------------------------------
// A uniform gx × gy grid over the bounding box of the cells' CURRENT positions
// (tissue, atlas montage or embedding — whatever array is being drawn), with
// a CSR cell list per bin: `start[b] .. start[b+1]` indexes `cells` (the cell
// ids) and `px`/`py` (their coordinates, copied into bin order so an edge scan
// reads contiguous memory). Bins are row-major, b = by·gx + bx, so the
// interior of any bin rectangle is one contiguous CSR slice per row.
// Cells with a non-finite coordinate are simply not in the index — exactly
// the cells a brute-force `x0 <= x && x <= x1` test can never accept either.
//
// ---------------------------------------------------------------------------
// EXACT RECTANGLE QUERIES — why the answer is never "bin-approximated"
// ---------------------------------------------------------------------------
// A query rectangle [x0,x1] × [y0,y1] (inclusive) is split into
//   * INTERIOR bins, whose every cell is provably inside, answered from a
//     summed-area table (SAT) in O(layers), and
//   * EDGE bins (the ring the rectangle's border cuts through), whose cells
//     are tested one by one with the same inclusive comparison a brute force
//     uses.
// The proof rests on one property: the bin function
//     binX(x) = clamp(floor((x − minX) · invW), 0, gx − 1)
// is monotone non-decreasing in x under IEEE arithmetic (a subtraction of a
// constant, a multiplication by a positive constant, floor and clamp are all
// monotone). So a cell in a column strictly right of binX(x0) has x > x0, and
// one strictly left of binX(x1) has x < x1. Columns bx0+1 .. bx1−1 are
// therefore interior, bx0 and bx1 are edges — and when x0 <= minX (x1 >= maxX)
// the left (right) side is "open" and its column is interior too. The same
// monotonicity puts every cell outside bx0..bx1 outside the rectangle. Cells
// are binned with the very same expression the query corners are, in the same
// double-precision arithmetic, which is what makes this an identity and not an
// approximation.
//
// ---------------------------------------------------------------------------
// LAYERS
// ---------------------------------------------------------------------------
// catLayer   one Uint32 SAT slot per category, plus slot K for "unlabelled":
//            the field's missing sentinel (meta.cell_type_missing_idx /
//            extra_categorical[i].missing_idx — 255 for u8, 65535 for u16;
//            passed in, never assumed) and any out-of-range code. Layout is
//            category-minor, sat[(y·(gx+1) + x)·L + k], so a rectangle's whole
//            composition is four contiguous runs of L values.
// contLayer  a display-histogram SAT (B equal-width bins on the colour scale),
//            a RANK-histogram SAT (≤ 32 equal-frequency bins from the column's
//            own quantiles), count>0 and Float64 sum SATs, and the values in
//            (spatial bin, rank bin) order. Counts, n, fraction > 0 and the
//            histogram are exact; the mean is exact up to floating-point
//            rounding of the prefix sums (exact for integer data below 2^53);
//            the MEDIAN is exact — the rank histogram locates the bin holding
//            the middle rank, then only that bin's in-view values are gathered
//            (one contiguous run per spatial bin) and quick-selected, skipped
//            altogether when the bin holds a single distinct value (the zeros
//            of a gene). Equal-frequency bins keep that gather near 1/32 of
//            the view whatever the distribution (see _rankEdges).
//
// Resolution. Memory is layers × (gx+1)(gy+1) × 4 B. chooseBins() picks the
// finest grid (≤ 256 per axis) that keeps that under SAT_BUDGET_BYTES (64 MB)
// for the layer count the caller declares, so a u16 field with ~1,200
// categories gets a ~110² grid and a few dozen cell types get 256². A dataset
// also gets no more than ~1 bin per 16 cells: the index exists to bound the
// edge scan, and beyond that finer bins only cost table memory.
//
// See also ARCHITECTURE.md "Under the lens".

const CELLGRID = (function () {
  "use strict";

  const MAX_BINS = 256;                       // per axis
  const MIN_BINS = 8;
  const SAT_BUDGET_BYTES = 64 * 1024 * 1024;  // all SAT layers together
  const DEFAULT_HIST_BINS = 24;

  // --------------------------------------------------------------------------
  // resolution
  // --------------------------------------------------------------------------

  // Bins per axis (for a square-ish grid) so `nLayers` Uint32 SAT layers fit
  // the budget: nLayers · (G+1)² · 4 B <= budget.
  function chooseBins(nLayers, budgetBytes, maxBins) {
    const L = Math.max(1, nLayers | 0);
    const B = budgetBytes || SAT_BUDGET_BYTES;
    const cap = maxBins || MAX_BINS;
    const g = Math.floor(Math.sqrt(B / (4 * L))) - 1;
    return Math.max(MIN_BINS, Math.min(cap, g));
  }

  // --------------------------------------------------------------------------
  // build
  // --------------------------------------------------------------------------

  /**
   * Build the index.
   *   src: { n, xs, ys, stride = 1, ox = 0, oy = 0 }
   *        x of cell i is xs[i*stride + ox], y is ys[i*stride + oy] — so both
   *        separate field arrays (stride 1) and VIEWER.positions (stride 3,
   *        ox 0, oy 1) work without a copy.
   *   opts: { bins: G (per axis, target), maxBinsTotal }
   */
  function build(src, opts) {
    const n = src.n | 0;
    const xs = src.xs, ys = src.ys;
    const stride = src.stride || 1, ox = src.ox || 0, oy = src.oy || 0;
    const G = Math.max(1, (opts && opts.bins) || MAX_BINS);

    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, nValid = 0;
    for (let i = 0; i < n; i++) {
      const x = xs[i * stride + ox], y = ys[i * stride + oy];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      nValid++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
    }
    if (!nValid) { minX = maxX = minY = maxY = 0; }

    // Bins roughly square in DATA units: an atlas montage can be 4:1, and a
    // square bin count over it would make the long axis' edge scans 4x fatter.
    const spanX = maxX - minX, spanY = maxY - minY;
    let total = G * G;
    // Bins only have to be small against a VIEW, not against a cell: an edge
    // scan costs the cells of the border bins. At ~16 cells per bin on
    // average the border of a whole-slide view is a few thousand cells,
    // while the tables — bins × layers, whatever n is — shrink ~8× against
    // 2 per bin. Large compositions still hit the SAT budget's resolution
    // first.
    total = Math.max(1, Math.min(total, Math.max(64, Math.floor(nValid / 16))));
    let gx, gy;
    if (!(spanX > 0) && !(spanY > 0)) { gx = 1; gy = 1; }
    else if (!(spanX > 0)) { gx = 1; gy = Math.min(total, 4 * MAX_BINS); }
    else if (!(spanY > 0)) { gy = 1; gx = Math.min(total, 4 * MAX_BINS); }
    else {
      const a = spanX / spanY;
      gx = Math.max(1, Math.round(Math.sqrt(total * a)));
      gy = Math.max(1, Math.round(Math.sqrt(total / a)));
      gx = Math.min(gx, 4 * MAX_BINS); gy = Math.min(gy, 4 * MAX_BINS);
      while (gx * gy > total * 1.05 && (gx > 1 || gy > 1)) {
        if (gx >= gy && gx > 1) gx--; else if (gy > 1) gy--; else break;
      }
    }
    const invW = spanX > 0 ? gx / spanX : 0;
    const invH = spanY > 0 ? gy / spanY : 0;
    const nb = gx * gy;

    const g = {
      n, nValid, minX, maxX, minY, maxY, gx, gy, invW, invH,
      bw: spanX > 0 ? spanX / gx : 0, bh: spanY > 0 ? spanY / gy : 0,
      start: new Uint32Array(nb + 1),
      cells: new Uint32Array(nValid),
      px: new Float32Array(nValid),
      py: new Float32Array(nValid),
      _edge: new Int32Array(2 * (gx + gy) + 8),
      _src: src,
    };

    // Pass 2: bin id per cell (transient), counts per bin. The two bin
    // expressions are _binX/_binY inlined — they must stay identical.
    const binOfCell = new Int32Array(n);
    const counts = g.start;   // counts[b+1] then prefix-summed in place
    for (let i = 0; i < n; i++) {
      const x = xs[i * stride + ox], y = ys[i * stride + oy];
      if (!(x - x === 0) || !(y - y === 0)) { binOfCell[i] = -1; continue; }   // NaN / ±Inf
      let bx = Math.floor((x - minX) * invW);
      if (!(bx >= 0)) bx = 0; else if (bx >= gx) bx = gx - 1;
      let by = Math.floor((y - minY) * invH);
      if (!(by >= 0)) by = 0; else if (by >= gy) by = gy - 1;
      const b = by * gx + bx;
      binOfCell[i] = b;
      counts[b + 1]++;
    }
    for (let b = 0; b < nb; b++) counts[b + 1] += counts[b];
    // Pass 3: scatter into bin order (stable: ascending cell id within a bin).
    const fill = g.start.slice(0, nb);
    for (let i = 0; i < n; i++) {
      const b = binOfCell[i];
      if (b < 0) continue;
      const j = fill[b]++;
      g.cells[j] = i;
      g.px[j] = xs[i * stride + ox];
      g.py[j] = ys[i * stride + oy];
    }
    return g;
  }

  function _binX(g, x) {
    let b = Math.floor((x - g.minX) * g.invW);
    if (!(b >= 0)) b = 0;               // also catches NaN
    else if (b >= g.gx) b = g.gx - 1;
    return b;
  }
  function _binY(g, y) {
    let b = Math.floor((y - g.minY) * g.invH);
    if (!(b >= 0)) b = 0;
    else if (b >= g.gy) b = g.gy - 1;
    return b;
  }

  // --------------------------------------------------------------------------
  // rectangle classification
  // --------------------------------------------------------------------------

  /** Split an inclusive rectangle into interior bins + edge bins, or null. */
  function classify(g, rect) {
    if (!g || !rect || !g.nValid) return null;
    const x0 = +rect.x0, x1 = +rect.x1, y0 = +rect.y0, y1 = +rect.y1;
    if (!(x0 <= x1) || !(y0 <= y1)) return null;        // NaN or inverted
    if (x1 < g.minX || x0 > g.maxX || y1 < g.minY || y0 > g.maxY) return null;
    const openL = x0 <= g.minX, openR = x1 >= g.maxX;
    const openT = y0 <= g.minY, openB = y1 >= g.maxY;
    const bx0 = openL ? 0 : _binX(g, x0), bx1 = openR ? g.gx - 1 : _binX(g, x1);
    const by0 = openT ? 0 : _binY(g, y0), by1 = openB ? g.gy - 1 : _binY(g, y1);
    return {
      x0, x1, y0, y1, bx0, bx1, by0, by1,
      ix0: openL ? bx0 : bx0 + 1, ix1: openR ? bx1 : bx1 - 1,
      iy0: openT ? by0 : by0 + 1, iy1: openB ? by1 : by1 - 1,
      all: openL && openR && openT && openB,
    };
  }

  function _hasInterior(q) { return q.ix0 <= q.ix1 && q.iy0 <= q.iy1; }

  // Edge bins of a classified rectangle, written into g._edge; returns count.
  function _edgeBins(g, q) {
    const out = g._edge;
    let m = 0;
    const hasIx = q.ix0 <= q.ix1;
    for (let by = q.by0; by <= q.by1; by++) {
      const row = by * g.gx;
      if (hasIx && by >= q.iy0 && by <= q.iy1) {
        for (let bx = q.bx0; bx < q.ix0; bx++) out[m++] = row + bx;
        for (let bx = q.ix1 + 1; bx <= q.bx1; bx++) out[m++] = row + bx;
      } else {
        for (let bx = q.bx0; bx <= q.bx1; bx++) out[m++] = row + bx;
      }
    }
    return m;
  }

  // SAT corner offsets (in cells of the (gx+1)(gy+1) table) of the interior.
  function _corners(g, q) {
    const W = g.gx + 1;
    return [
      q.iy0 * W + q.ix0,             // a  (+)
      q.iy0 * W + q.ix1 + 1,         // b  (−)
      (q.iy1 + 1) * W + q.ix0,       // c  (−)
      (q.iy1 + 1) * W + q.ix1 + 1,   // d  (+)
    ];
  }

  // In-place 2D inclusive prefix over a (gx+1)(gy+1)·L table whose per-bin
  // values sit at [(by+1)·W + (bx+1)]·L + k.
  function _prefix2D(sat, W, H, L) {
    for (let y = 1; y < H; y++) {
      const row = y * W * L, prev = (y - 1) * W * L;
      for (let x = 1; x < W; x++) {
        const o = row + x * L, oL = o - L, oU = prev + x * L, oUL = oU - L;
        for (let k = 0; k < L; k++) sat[o + k] += sat[oL + k] + sat[oU + k] - sat[oUL + k];
      }
    }
  }

  // --------------------------------------------------------------------------
  // categorical layer
  // --------------------------------------------------------------------------

  /**
   * codes: per-cell category codes (Uint8Array / Uint16Array / any numeric
   * array) over the same n cells the grid was built from; K levels;
   * `missing` the field's sentinel (never assumed).
   */
  function catLayer(g, codes, K, missing) {
    const L = (K | 0) + 1;
    const W = g.gx + 1, H = g.gy + 1, gx = g.gx, nb = g.gx * g.gy;
    const pc = L <= 256 ? new Uint8Array(g.nValid) : new Uint16Array(g.nValid);
    const sat = new Uint32Array(W * H * L);
    const st = g.start, cells = g.cells;
    for (let b = 0; b < nb; b++) {
      const by = (b / gx) | 0, bx = b - by * gx;
      const base = ((by + 1) * W + (bx + 1)) * L;
      for (let j = st[b], j1 = st[b + 1]; j < j1; j++) {
        let c = codes[cells[j]];
        if (c === missing || !(c >= 0 && c < K) || c !== (c | 0)) c = K;
        pc[j] = c;
        sat[base + c]++;
      }
    }
    _prefix2D(sat, W, H, L);
    const totals = new Float64Array(L);
    const last = (H * W - 1) * L;
    for (let k = 0; k < L; k++) totals[k] = sat[last + k];
    return { kind: "cat", K: K | 0, L, missing, codes, pc, sat, totals,
             bytes: sat.byteLength + pc.byteLength };
  }

  /**
   * Exact per-category counts inside the inclusive rectangle.
   * Returns { counts: Float64Array(L) (slot K = unlabelled), total }.
   */
  function countRect(g, layer, rect, out) {
    const L = layer.L;
    const counts = out && out.length === L ? out : new Float64Array(L);
    counts.fill(0);
    const q = classify(g, rect);
    if (!q) return { counts, total: 0, q: null };
    if (_hasInterior(q)) {
      const [a, b, c, d] = _corners(g, q);
      const S = layer.sat, A = a * L, B = b * L, C = c * L, D = d * L;
      for (let k = 0; k < L; k++) counts[k] = S[D + k] - S[B + k] - S[C + k] + S[A + k];
    }
    const m = _edgeBins(g, q), E = g._edge, st = g.start, px = g.px, py = g.py, pc = layer.pc;
    const x0 = q.x0, x1 = q.x1, y0 = q.y0, y1 = q.y1;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        const x = px[j], y = py[j];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) counts[pc[j]]++;
      }
    }
    let total = 0;
    for (let k = 0; k < L; k++) total += counts[k];
    return { counts, total, q };
  }

  /** Exact number of indexed cells in the rectangle (any layer-free query). */
  function countCells(g, rect) {
    const q = classify(g, rect);
    if (!q) return 0;
    let total = 0;
    const st = g.start, gx = g.gx;
    if (_hasInterior(q)) {
      for (let by = q.iy0; by <= q.iy1; by++) {
        total += st[by * gx + q.ix1 + 1] - st[by * gx + q.ix0];
      }
    }
    const m = _edgeBins(g, q), E = g._edge, px = g.px, py = g.py;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        const x = px[j], y = py[j];
        if (x >= q.x0 && x <= q.x1 && y >= q.y0 && y <= q.y1) total++;
      }
    }
    return total;
  }

  /** Every cell id inside the rectangle, ascending. O(cells in view). */
  function cellsInRect(g, rect) {
    const q = classify(g, rect);
    if (!q) return new Uint32Array(0);
    const n = countCells(g, rect);
    const out = new Uint32Array(n);
    let w = 0;
    const st = g.start, gx = g.gx, cells = g.cells;
    if (_hasInterior(q)) {
      for (let by = q.iy0; by <= q.iy1; by++) {
        for (let j = st[by * gx + q.ix0], j1 = st[by * gx + q.ix1 + 1]; j < j1; j++) out[w++] = cells[j];
      }
    }
    const m = _edgeBins(g, q), E = g._edge, px = g.px, py = g.py;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        const x = px[j], y = py[j];
        if (x >= q.x0 && x <= q.x1 && y >= q.y0 && y <= q.y1) out[w++] = cells[j];
      }
    }
    out.sort();
    return out;
  }

  // --------------------------------------------------------------------------
  // circle + nearest (the hover loupe)
  // --------------------------------------------------------------------------

  /** Exact per-category counts of cells with (x−cx)² + (y−cy)² <= r². */
  function countCircle(g, layer, cx, cy, r, out) {
    const L = layer.L;
    const counts = out && out.length === L ? out : new Float64Array(L);
    counts.fill(0);
    if (!g || !g.nValid || !(r >= 0) || !Number.isFinite(cx) || !Number.isFinite(cy)) return { counts, total: 0 };
    if (cx + r < g.minX || cx - r > g.maxX || cy + r < g.minY || cy - r > g.maxY) return { counts, total: 0 };
    const bx0 = _binX(g, cx - r), bx1 = _binX(g, cx + r);
    const by0 = _binY(g, cy - r), by1 = _binY(g, cy + r);
    const st = g.start, px = g.px, py = g.py, pc = layer.pc, r2 = r * r, gx = g.gx;
    let total = 0;
    for (let by = by0; by <= by1; by++) {
      // One contiguous CSR slice per row of bins.
      for (let j = st[by * gx + bx0], j1 = st[by * gx + bx1 + 1]; j < j1; j++) {
        const dx = px[j] - cx, dy = py[j] - cy;
        if (dx * dx + dy * dy <= r2) { counts[pc[j]]++; total++; }
      }
    }
    return { counts, total };
  }

  // Distance from (cx,cy) to the axis-aligned box [ax0,ax1]×[ay0,ay1].
  function _ptBox(cx, cy, ax0, ax1, ay0, ay1) {
    const dx = cx < ax0 ? ax0 - cx : (cx > ax1 ? cx - ax1 : 0);
    const dy = cy < ay0 ? ay0 - cy : (cy > ay1 ? cy - ay1 : 0);
    return Math.sqrt(dx * dx + dy * dy);
  }

  /**
   * Distance from (cx,cy) to the nearest cell of each target category, by an
   * expanding ring search over the grid. Exact: it stops only once no
   * unscanned bin can hold anything closer than what each target already has.
   * Returns Float64Array(targets.length), Infinity where a category has no
   * indexed cell at all. `maxDist` (optional) stops the search early and
   * reports Infinity for anything farther.
   */
  function nearestByCat(g, layer, cx, cy, targets, maxDist) {
    return nearestCellsByCat(g, layer, cx, cy, targets, maxDist).dist;
  }

  /**
   * nearestByCat() plus WHICH cell: { dist, x, y, cell } per target
   * (cell = -1 and NaN coordinates where none was found).
   */
  function nearestCellsByCat(g, layer, cx, cy, targets, maxDist) {
    const T = targets.length;
    const best2 = new Float64Array(T).fill(Infinity);
    const bestJ = new Int32Array(T).fill(-1);
    const none = () => ({ dist: new Float64Array(T).fill(Infinity), x: new Float64Array(T).fill(NaN),
                          y: new Float64Array(T).fill(NaN), cell: new Int32Array(T).fill(-1) });
    if (!g || !g.nValid || !T || !Number.isFinite(cx) || !Number.isFinite(cy)) return none();
    const slot = new Int32Array(layer.L).fill(-1);
    let remaining = 0;
    for (let s = 0; s < T; s++) {
      const k = targets[s];
      if (k >= 0 && k < layer.L && layer.totals[k] > 0 && slot[k] < 0) { slot[k] = s; remaining++; }
    }
    const lim = Number.isFinite(maxDist) ? maxDist : Infinity;
    const gx = g.gx, gy = g.gy, st = g.start, px = g.px, py = g.py, pc = layer.pc;
    const cbx = _binX(g, cx), cby = _binY(g, cy);
    // Guard against a cell sitting a rounding error outside its nominal bin.
    const eps = 1e-9 * Math.max(1, Math.abs(g.maxX - g.minX), Math.abs(g.maxY - g.minY));
    const maxRing = Math.max(gx, gy);
    const done = new Uint8Array(T);
    for (let r = 0; r <= maxRing; r++) {
      const bx0 = cbx - r, bx1 = cbx + r, by0 = cby - r, by1 = cby + r;
      for (let by = Math.max(0, by0); by <= Math.min(gy - 1, by1); by++) {
        const onRow = by === by0 || by === by1;
        const row = by * gx;
        if (onRow) {
          const xa = Math.max(0, bx0), xb = Math.min(gx - 1, bx1);
          for (let j = st[row + xa], j1 = st[row + xb + 1]; j < j1; j++) {
            const s = slot[pc[j]];
            if (s < 0) continue;
            const dx = px[j] - cx, dy = py[j] - cy, d2 = dx * dx + dy * dy;
            if (d2 < best2[s]) { best2[s] = d2; bestJ[s] = j; }
          }
        } else {
          for (let side = 0; side < 2; side++) {
            const bx = side ? bx1 : bx0;
            if ((side && bx1 === bx0) || bx < 0 || bx >= gx) continue;
            for (let j = st[row + bx], j1 = st[row + bx + 1]; j < j1; j++) {
              const s = slot[pc[j]];
              if (s < 0) continue;
              const dx = px[j] - cx, dy = py[j] - cy, d2 = dx * dx + dy * dy;
              if (d2 < best2[s]) { best2[s] = d2; bestJ[s] = j; }
            }
          }
        }
      }
      // Lower bound on the distance to anything not yet scanned: the nearest
      // of the (up to four) grid strips outside the scanned block.
      const X0 = g.minX + (cbx - r) * g.bw, X1 = g.minX + (cbx + r + 1) * g.bw;
      const Y0 = g.minY + (cby - r) * g.bh, Y1 = g.minY + (cby + r + 1) * g.bh;
      let lb = Infinity;
      if (cbx - r > 0) lb = Math.min(lb, _ptBox(cx, cy, g.minX, X0, g.minY, g.maxY));
      if (cbx + r < gx - 1) lb = Math.min(lb, _ptBox(cx, cy, X1, g.maxX, g.minY, g.maxY));
      if (cby - r > 0) lb = Math.min(lb, _ptBox(cx, cy, g.minX, g.maxX, g.minY, Y0));
      if (cby + r < gy - 1) lb = Math.min(lb, _ptBox(cx, cy, g.minX, g.maxX, Y1, g.maxY));
      if (lb === Infinity) break;                       // the whole grid is scanned
      lb = Math.max(0, lb - eps);
      const lb2 = lb * lb;
      let open = 0;
      for (let s = 0; s < T; s++) {
        if (done[s]) continue;
        const k = targets[s];
        if (!(k >= 0 && k < layer.L) || !(layer.totals[k] > 0) || slot[k] !== s) { done[s] = 1; continue; }
        if (best2[s] <= lb2) done[s] = 1; else open++;
      }
      if (!open) break;
      if (lb > lim) break;
    }
    const out = none();
    for (let s = 0; s < T; s++) {
      const k = targets[s];
      const src = (k >= 0 && k < layer.L && slot[k] >= 0) ? slot[k] : -1;
      const d = src >= 0 ? Math.sqrt(best2[src]) : Infinity;
      if (!(d <= lim)) continue;
      out.dist[s] = d;
      const j = bestJ[src];
      if (j >= 0) { out.x[s] = g.px[j]; out.y[s] = g.py[j]; out.cell[s] = g.cells[j]; }
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // callout anchors
  // --------------------------------------------------------------------------

  const CENTROID_EXACT_MAX = 60000;   // interior cells scanned exactly below this
  const CENTROID_BLOCKS = 32;         // otherwise ≤ 32×32 SAT blocks across the view

  /**
   * Anchor (centroid) of each requested category's cells inside the
   * rectangle. Edge cells always exact; the interior exact while it holds at
   * most CENTROID_EXACT_MAX cells, otherwise from SAT counts over ≤ 32×32
   * blocks weighted at block centres — within half a block, i.e. ≤ 1/64 of
   * the view's span. An anchor is a place to point a leader line at, never a
   * number on screen.
   */
  function centroids(g, layer, rect, cats) {
    const T = cats.length;
    const sx = new Float64Array(T), sy = new Float64Array(T), sn = new Float64Array(T);
    const slot = new Int32Array(layer.L).fill(-1);
    for (let s = 0; s < T; s++) if (cats[s] >= 0 && cats[s] < layer.L) slot[cats[s]] = s;
    const q = classify(g, rect);
    const res = () => cats.map((k, s) => ({ k, n: sn[s], x: sn[s] ? sx[s] / sn[s] : NaN, y: sn[s] ? sy[s] / sn[s] : NaN }));
    if (!q) return res();
    const st = g.start, px = g.px, py = g.py, pc = layer.pc, gx = g.gx;
    // Edges: exact.
    const m = _edgeBins(g, q), E = g._edge;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        const x = px[j], y = py[j];
        if (x < q.x0 || x > q.x1 || y < q.y0 || y > q.y1) continue;
        const s = slot[pc[j]];
        if (s >= 0) { sx[s] += x; sy[s] += y; sn[s]++; }
      }
    }
    if (!_hasInterior(q)) return res();
    let interiorN = 0;
    for (let by = q.iy0; by <= q.iy1; by++) interiorN += st[by * gx + q.ix1 + 1] - st[by * gx + q.ix0];
    if (interiorN <= CENTROID_EXACT_MAX) {
      for (let by = q.iy0; by <= q.iy1; by++) {
        for (let j = st[by * gx + q.ix0], j1 = st[by * gx + q.ix1 + 1]; j < j1; j++) {
          const s = slot[pc[j]];
          if (s >= 0) { sx[s] += px[j]; sy[s] += py[j]; sn[s]++; }
        }
      }
      return res();
    }
    const W = g.gx + 1, L = layer.L, S = layer.sat;
    const spanB = Math.max(q.ix1 - q.ix0 + 1, q.iy1 - q.iy0 + 1);
    const bs = Math.max(1, Math.ceil(spanB / CENTROID_BLOCKS));
    for (let ya = q.iy0; ya <= q.iy1; ya += bs) {
      const yb = Math.min(q.iy1, ya + bs - 1);
      const cyB = g.minY + (ya + yb + 1) / 2 * g.bh;
      for (let xa = q.ix0; xa <= q.ix1; xa += bs) {
        const xb = Math.min(q.ix1, xa + bs - 1);
        const cxB = g.minX + (xa + xb + 1) / 2 * g.bw;
        const A = (ya * W + xa) * L, B = (ya * W + xb + 1) * L;
        const C = ((yb + 1) * W + xa) * L, D = ((yb + 1) * W + xb + 1) * L;
        for (let s = 0; s < T; s++) {
          const k = cats[s];
          if (!(k >= 0 && k < L)) continue;
          const c = S[D + k] - S[B + k] - S[C + k] + S[A + k];
          if (c) { sx[s] += c * cxB; sy[s] += c * cyB; sn[s] += c; }
        }
      }
    }
    return res();
  }

  // --------------------------------------------------------------------------
  // continuous layer (a paint's values, a confidence column)
  // --------------------------------------------------------------------------

  // The DISPLAY binning shared by contLayer (grid) and valueLayer (no grid):
  // B equal-width bins over [lo, hi] on a linear or log1p axis — the canvas's
  // colour scale — with out-of-range values clamped into the end bins, so
  // every finite value is counted exactly once. `each(fn)` iterates the
  // values that define the domain when lo/hi are not given.
  function _binner(opts, each) {
    const o = opts || {};
    const B = Math.max(2, Math.min(255, o.bins | 0 || DEFAULT_HIST_BINS));
    const log = o.scale === "log1p";
    let lo = Number(o.lo), hi = Number(o.hi);
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || !(hi > lo)) {
      let a = Infinity, b = -Infinity;
      each((v) => { if (v - v === 0) { if (v < a) a = v; if (v > b) b = v; } });
      if (a === Infinity) { a = 0; b = 1; }
      if (!(b > a)) b = a + 1;
      lo = a; hi = b;
    }
    let tlo = log ? Math.log1p(lo) : lo, thi = log ? Math.log1p(hi) : hi;
    if (!Number.isFinite(tlo)) tlo = 0;
    if (!(thi > tlo)) thi = tlo + 1;
    const binScale = B / (thi - tlo);
    // THE display binning function. contLayer's build loop inlines the same
    // two expressions (a closure call per cell is slower); both must stay
    // identical.
    const binOf = log
      ? (v) => { let b = Math.floor((Math.log1p(v) - tlo) * binScale); if (!(b >= 0)) b = 0; else if (b >= B) b = B - 1; return b; }
      : (v) => { let b = Math.floor((v - tlo) * binScale); if (!(b >= 0)) b = 0; else if (b >= B) b = B - 1; return b; };
    return { B, log, scale: log ? "log1p" : "linear", lo, hi, tlo, thi, binScale, binOf };
  }

  // RANK bins — used only to FIND a median, never displayed. Equal-frequency
  // bins whose edges are quantiles of a deterministic strided sample of the
  // finite values (at most RANK_SAMPLE of them), deduplicated, with ±Infinity
  // as the outer edges, so every finite value falls in exactly one bin
  // [e_k, e_k+1). The display bins cannot do this job: a heavy-tailed column
  // can put nearly all of its cells into ONE equal-width bin, and the median
  // would then gather and select almost every cell in view. The bins only
  // ever locate a rank; the median is still selected from the exact in-view
  // values of the one bin that holds it, so it stays exact whatever the
  // sample looked like.
  const RANK_BINS = 32, RANK_SAMPLE = 1 << 15, RANK_LUT = 4096;
  function _rankEdges(values, idx, count, R) {
    const stride = Math.max(1, Math.floor(count / RANK_SAMPLE));
    const s = new Float64Array(Math.ceil(count / stride));
    let m = 0;
    for (let j = 0; j < count; j += stride) {
      const v = idx ? values[idx[j]] : values[j];
      if (v - v === 0) s[m++] = v;
    }
    const sorted = s.subarray(0, m).sort();
    const edges = [-Infinity];
    for (let k = 1; k < R && m; k++) {
      const q = sorted[Math.min(m - 1, Math.floor(k * m / R))];
      if (q > edges[edges.length - 1]) edges.push(q);
    }
    edges.push(Infinity);
    const at = (p) => (m ? sorted[Math.min(m - 1, Math.max(0, Math.floor(p * (m - 1))))] : NaN);
    const E = Float64Array.from(edges);
    return { edges: E, p01: at(0.01), p99: at(0.99), lut: _rankLut(E) };
  }
  // Value -> rank bin without a per-cell binary search (whose branches
  // mispredict on unordered data). A uniform table over [e1, e(R−1)] gives
  // the bin at each cell's start; a value then steps forward past any edge
  // inside its table cell — usually none.
  // Identical to _rankBin for every finite value.
  function _rankLut(edges) {
    const R = edges.length - 1;
    if (R < 3) return null;
    const a = edges[1], b = edges[R - 1];
    if (!(b > a)) return null;
    const scale = RANK_LUT / (b - a);
    const bins = new Uint8Array(RANK_LUT + 1);
    let k = 1;
    for (let c = 0; c <= RANK_LUT; c++) {
      const x = a + c / scale;
      while (k < R - 1 && edges[k + 1] <= x) k++;
      // Floating-point reconstruction of the cell start can land a hair past
      // an edge; step back so the probe below only ever moves forward.
      let kk = k;
      while (kk > 1 && edges[kk] > x) kk--;
      bins[c] = kk;
    }
    return { a, b, scale, bins, R };
  }
  function _rankBinFast(edges, lut, v) {
    if (!lut) return _rankBin(edges, v);
    if (v < lut.a) return 0;
    if (v >= lut.b) return lut.R - 1;
    let k = lut.bins[Math.floor((v - lut.a) * lut.scale)];
    while (k > 1 && edges[k] > v) k--;
    while (edges[k + 1] <= v) k++;
    return k;
  }
  // Largest k with edges[k] <= v (edges[0] = −∞, so k >= 0 for finite v).
  function _rankBin(edges, v) {
    let lo = 0, hi = edges.length - 2;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (edges[mid] <= v) lo = mid; else hi = mid - 1; }
    return lo;
  }

  /**
   * values: per-cell numbers over the grid's n cells (NaN / ±Inf = missing).
   * opts: { lo, hi, bins = 24, scale: "linear" | "log1p", display = true }
   * — the DISPLAY histogram's domain, normally the colour scale's; values
   * outside it land in the end bins. display:false skips the display
   * histogram (a column whose median is all that is shown).
   */
  function contLayer(g, values, opts) {
    const o = opts || {};
    const display = o.display !== false;
    const W = g.gx + 1, H = g.gy + 1, gx = g.gx, nb = g.gx * g.gy;
    const nV = g.nValid, cells = g.cells, st = g.start;
    const bn = _binner(o, (fn) => { for (let j = 0; j < nV; j++) fn(values[cells[j]]); });
    const { B, log, scale, lo, hi, tlo, thi, binScale, binOf } = bn;
    const rk = _rankEdges(values, cells, nV, o.rankBins || RANK_BINS);
    const edges = rk.edges, R = edges.length - 1, lut = rk.lut;
    const la = lut ? lut.a : 0, lb = lut ? lut.b : 0, ls = lut ? lut.scale : 0, lbins = lut ? lut.bins : null;

    // Two orders of the same values:
    //   pv   the grid's CSR order, then — WITHIN each spatial bin — by rank
    //        bin: vofs[s·R + k] .. vofs[s·R + k + 1] is the run of spatial bin
    //        s's cells whose value falls in rank bin k. The interior of a
    //        median never looks at a cell outside the one rank bin it needs
    //        (see _gatherBin). Missing values are left out altogether.
    //   pk   the rank bin of each GRID slot j (255 = missing), and pd its
    //        display bin, for edge scans, which walk the grid's own CSR slice
    //        for positions and read the value itself from `values` — edge
    //        cells are few.
    const pk = new Uint8Array(nV);
    const pd = display ? new Uint8Array(nV) : null;
    const vTmp = new Float32Array(nV);
    const vofs = new Uint32Array(nb * R + 1);
    const rhist = new Uint32Array(W * H * R);
    const hist = display ? new Uint32Array(W * H * B) : null;
    const pos = new Uint32Array(W * H);
    const sum = new Float64Array(W * H);
    const binMin = new Float64Array(R).fill(Infinity);
    const binMax = new Float64Array(R).fill(-Infinity);
    const gRank = new Float64Array(R);
    const gHist = display ? new Float64Array(B) : null;
    let gN = 0, gPos = 0, gSum = 0;
    for (let b = 0; b < nb; b++) {
      const by = (b / gx) | 0, bx = b - by * gx;
      const cell = (by + 1) * W + (bx + 1);
      const rb = cell * R, hb = cell * B, vb = b * R + 1;
      let cPos = 0, cSum = 0;
      for (let j = st[b], j1 = st[b + 1]; j < j1; j++) {
        const v = values[cells[j]];
        if (!(v - v === 0)) { pk[j] = 255; if (pd) pd[j] = 255; continue; }   // NaN / ±Inf
        let k;                                                               // _rankBinFast, inlined
        if (!lbins) k = _rankBin(edges, v);
        else if (v < la) k = 0;
        else if (v >= lb) k = R - 1;
        else {
          k = lbins[Math.floor((v - la) * ls)];
          while (k > 1 && edges[k] > v) k--;
          while (edges[k + 1] <= v) k++;
        }
        pk[j] = k; vTmp[j] = v;
        rhist[rb + k]++; vofs[vb + k]++; gRank[k]++;
        if (v < binMin[k]) binMin[k] = v;
        if (v > binMax[k]) binMax[k] = v;
        if (display) {
          let d = Math.floor(((log ? Math.log1p(v) : v) - tlo) * binScale);   // binOf, inlined
          if (!(d >= 0)) d = 0; else if (d >= B) d = B - 1;
          pd[j] = d; hist[hb + d]++; gHist[d]++;
        }
        if (v > 0) cPos++;
        cSum += v; gN++;
      }
      pos[cell] = cPos; sum[cell] = cSum; gPos += cPos; gSum += cSum;
    }
    for (let t = 0; t < nb * R; t++) vofs[t + 1] += vofs[t];
    const pv = new Float32Array(gN);
    const fill = vofs.slice(0, nb * R);
    for (let b = 0; b < nb; b++) {
      const vb = b * R;
      for (let j = st[b], j1 = st[b + 1]; j < j1; j++) {
        const k = pk[j];
        if (k === 255) continue;
        pv[fill[vb + k]++] = vTmp[j];
      }
    }
    _prefix2D(rhist, W, H, R);
    if (hist) _prefix2D(hist, W, H, B);
    _prefix2D(pos, W, H, 1);
    _prefix2D(sum, W, H, 1);

    const layer = {
      kind: "cont", display, B, scale, lo, hi, tlo, thi, binScale, binOf,
      R, edges, p01: rk.p01, p99: rk.p99,
      values, pv, pk, pd, vofs, rhist, hist, pos, sum, binMin, binMax,
      _scratch: null,
      bytes: pv.byteLength + pk.byteLength + (pd ? pd.byteLength : 0) + vofs.byteLength + rhist.byteLength +
             (hist ? hist.byteLength : 0) + pos.byteLength + sum.byteLength,
      global: null,
    };
    // Exact global median, once — through the same rank-bin-then-select every
    // in-view median uses, with an "everything" rectangle.
    layer.global = { n: gN, nPos: gPos, sum: gSum, mean: gN ? gSum / gN : NaN, median: NaN,
                     hist: gHist, rankHist: gRank };
    if (gN) {
      const q = classify(g, { x0: -Infinity, x1: Infinity, y0: -Infinity, y1: Infinity });
      layer.global.median = _medianInRect(g, layer, q, gRank, gN);
    }
    return layer;
  }

  /**
   * The same display binning and "everywhere" statistics as contLayer,
   * without a spatial index — for the 3D path, where in-view is a projected
   * index list and statsIndices() does the per-frame work.
   */
  function valueLayer(values, opts) {
    const n = values.length;
    const bn = _binner(opts, (fn) => { for (let i = 0; i < n; i++) fn(values[i]); });
    const rk = _rankEdges(values, null, n, RANK_BINS);
    const gHist = new Float64Array(bn.B);
    const buf = new Float32Array(n);
    let m = 0, nPos = 0, sum = 0;
    for (let i = 0; i < n; i++) {
      const v = values[i];
      if (!(v - v === 0)) continue;
      gHist[bn.binOf(v)]++; sum += v; if (v > 0) nPos++;
      buf[m++] = v;
    }
    const layer = { kind: "values", display: true, ...bn, p01: rk.p01, p99: rk.p99, values, _scratch: null,
                    global: { n: m, nPos, sum, mean: m ? sum / m : NaN, median: _medianOf(buf, m), hist: gHist } };
    return layer;
  }

  // Raw-value edges of display bin b (for axis labels).
  function binEdge(layer, b) {
    const t = layer.tlo + b / layer.binScale;
    return layer.scale === "log1p" ? Math.expm1(t) : t;
  }

  // 3-way-partition quickselect: the k-th smallest (0-based) of a[0..n).
  // Handles long runs of equal values (integer counts) in linear time.
  function selectKth(a, n, k) {
    let lo = 0, hi = n - 1;
    while (hi > lo) {
      const mid = (lo + hi) >>> 1;
      const x = a[lo], y = a[mid], z = a[hi];
      const p = (x < y) ? (y < z ? y : (x < z ? z : x)) : (x < z ? x : (y < z ? z : y));
      let lt = lo, i = lo, gt = hi;
      while (i <= gt) {
        const v = a[i];
        if (v < p) { a[i] = a[lt]; a[lt] = v; lt++; i++; }
        else if (v > p) { a[i] = a[gt]; a[gt] = v; gt--; }
        else i++;
      }
      if (k < lt) hi = lt - 1;
      else if (k > gt) lo = gt + 1;
      else return p;
    }
    return a[lo];
  }

  // The k-th AND (k+1)-th smallest of a[0..n) (k + 1 < n), for an even-n
  // median, in one select: when the loop settles on k, everything right of
  // its equal band is larger than every value left of it (each earlier
  // partition put only larger values there), so the (k+1)-th is either the
  // same value or the minimum of that tail — one scan, not a second select.
  function _selectPair(a, n, k) {
    let lo = 0, hi = n - 1;
    while (hi > lo) {
      const mid = (lo + hi) >>> 1;
      const x = a[lo], y = a[mid], z = a[hi];
      const p = (x < y) ? (y < z ? y : (x < z ? z : x)) : (x < z ? x : (y < z ? z : y));
      let lt = lo, i = lo, gt = hi;
      while (i <= gt) {
        const v = a[i];
        if (v < p) { a[i] = a[lt]; a[lt] = v; lt++; i++; }
        else if (v > p) { a[i] = a[gt]; a[gt] = v; gt--; }
        else i++;
      }
      if (k < lt) hi = lt - 1;
      else if (k > gt) lo = gt + 1;
      else {
        if (k + 1 <= gt) return [p, p];
        let m = Infinity;
        for (let t = gt + 1; t < n; t++) if (a[t] < m) m = a[t];
        return [p, m];
      }
    }
    let m = Infinity;
    for (let t = k + 1; t < n; t++) if (a[t] < m) m = a[t];
    return [a[k], m];
  }

  function _medianOf(a, n) {
    if (!n) return NaN;
    const k1 = (n - 1) >> 1, k2 = n >> 1;
    if (k1 === k2) return selectKth(a, n, k1);
    const [v1, v2] = _selectPair(a, n, k1);
    return (v1 + v2) / 2;
  }

  /**
   * Exact statistics of the layer's values inside the rectangle:
   * { n, nPos, sum, mean, median, hist: Float64Array(B) | null }.
   */
  function contStats(g, layer, rect) {
    const B = layer.B, R = layer.R;
    const hist = layer.display ? new Float64Array(B) : null;
    const rh = new Float64Array(R);
    const out = { n: 0, nPos: 0, sum: 0, mean: NaN, median: NaN, hist };
    const q = classify(g, rect);
    if (!q) return out;
    let nPos = 0, sum = 0;
    if (_hasInterior(q)) {
      const [a, b, c, d] = _corners(g, q);
      const RH = layer.rhist;
      for (let k = 0; k < R; k++) rh[k] = RH[d * R + k] - RH[b * R + k] - RH[c * R + k] + RH[a * R + k];
      if (hist) {
        const H = layer.hist;
        for (let k = 0; k < B; k++) hist[k] = H[d * B + k] - H[b * B + k] - H[c * B + k] + H[a * B + k];
      }
      nPos = layer.pos[d] - layer.pos[b] - layer.pos[c] + layer.pos[a];
      sum = layer.sum[d] - layer.sum[b] - layer.sum[c] + layer.sum[a];
    }
    const m = _edgeBins(g, q), E = g._edge, st = g.start, px = g.px, py = g.py, cells = g.cells;
    const pk = layer.pk, pd = layer.pd, vals = layer.values;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        const kb = pk[j];
        if (kb === 255) continue;
        const x = px[j], y = py[j];
        if (x < q.x0 || x > q.x1 || y < q.y0 || y > q.y1) continue;
        const v = vals[cells[j]];
        rh[kb]++; if (hist) hist[pd[j]]++;
        sum += v; if (v > 0) nPos++;
      }
    }
    let n = 0;
    for (let k = 0; k < R; k++) n += rh[k];
    out.n = n; out.nPos = nPos; out.sum = sum;
    out.mean = n ? sum / n : NaN;
    if (!n) return out;
    // The in-view set is a subset of all finite values: equal size means the
    // same set, so the global answer IS the in-view answer (the zoomed-out view).
    if (n === layer.global.n) { out.median = layer.global.median; out.sum = layer.global.sum; out.mean = layer.global.mean; return out; }
    out.median = _medianInRect(g, layer, q, rh, n);
    return out;
  }

  // Exact median of the n finite in-view values: locate the rank bin(s)
  // holding ranks (n−1)/2 and n/2 from the exact in-view rank histogram, then
  // gather only those bins' in-view values — once, even when both ranks share
  // a bin, which they almost always do — and select.
  function _medianInRect(g, layer, q, rh, n) {
    const R = layer.R;
    const k1 = (n - 1) >> 1, k2 = n >> 1;
    const find = (k) => {
      let b = 0, cum = 0;
      for (; b < R; b++) { if (cum + rh[b] > k) break; cum += rh[b]; }
      return { b, r: k - cum };
    };
    const a = find(k1), c = (k2 === k1) ? a : find(k2);
    if (a.b >= R) return NaN;
    // A bin holding ONE distinct value everywhere holds it in view too.
    const single = (b) => layer.binMin[b] === layer.binMax[b];
    if (a.b === c.b) {
      if (single(a.b)) return layer.binMin[a.b];
      const w = _gatherBin(g, layer, q, a.b, rh[a.b]);
      if (k1 === k2) return selectKth(layer._scratch, w, Math.min(a.r, w - 1));
      const [v1, v2] = _selectPair(layer._scratch, w, a.r);   // c.r === a.r + 1 here
      return (v1 + v2) / 2;
    }
    // Gather first, then read layer._scratch: _gatherBin (re)allocates it, and
    // an argument list read before the call would get null on a layer's first
    // median (an even count split across two bins) or the old, smaller
    // buffer.
    const kth = (b, r) => { const w = _gatherBin(g, layer, q, b, rh[b]); return selectKth(layer._scratch, w, r); };
    const v1 = single(a.b) ? layer.binMin[a.b] : kth(a.b, a.r);
    const v2 = single(c.b) ? layer.binMin[c.b] : kth(c.b, c.r);
    return (v1 + v2) / 2;
  }

  // Copy the in-view values of rank bin `b` into layer._scratch; returns count.
  function _gatherBin(g, layer, q, b, need) {
    if (!layer._scratch || layer._scratch.length < need) {
      layer._scratch = new Float32Array(Math.max(need, Math.min(layer.pv.length, 1024)));
    }
    const buf = layer._scratch;
    let w = 0;
    const gx = g.gx, R = layer.R, pv = layer.pv, vofs = layer.vofs;
    if (_hasInterior(q)) {
      // Interior: one run per spatial bin, no per-cell test at all.
      for (let by = q.iy0; by <= q.iy1; by++) {
        for (let s = by * gx + q.ix0, s1 = by * gx + q.ix1; s <= s1; s++) {
          for (let t = vofs[s * R + b], t1 = vofs[s * R + b + 1]; t < t1; t++) buf[w++] = pv[t];
        }
      }
    }
    const m = _edgeBins(g, q), E = g._edge, st = g.start, px = g.px, py = g.py, cells = g.cells;
    const pk = layer.pk, vals = layer.values;
    for (let e = 0; e < m; e++) {
      const bin = E[e];
      for (let j = st[bin], j1 = st[bin + 1]; j < j1; j++) {
        if (pk[j] !== b) continue;
        const x = px[j], y = py[j];
        // fround: the interior runs hold Float32 copies (pv); an edge value must
        // compare identically whatever array type `values` is.
        if (x >= q.x0 && x <= q.x1 && y >= q.y0 && y <= q.y1) buf[w++] = Math.fround(vals[cells[j]]);
      }
    }
    return w;
  }

  // --------------------------------------------------------------------------
  // index-list statistics (the 3D path, where "in view" is a projected set)
  // --------------------------------------------------------------------------

  /** Per-category counts over an explicit list of cell ids. */
  function countIndices(codes, K, missing, idx, n, out) {
    const L = K + 1;
    const counts = out && out.length === L ? out : new Float64Array(L);
    counts.fill(0);
    for (let t = 0; t < n; t++) {
      let c = codes[idx[t]];
      if (c === missing || !(c >= 0 && c < K) || c !== (c | 0)) c = K;
      counts[c]++;
    }
    return counts;
  }

  /** contStats() over an explicit list of cell ids, with the layer's binning. */
  function statsIndices(layer, idx, n) {
    const B = layer.B, hist = new Float64Array(B), vals = layer.values;
    let m = 0, nPos = 0, sum = 0;
    if (!layer._scratch || layer._scratch.length < n) layer._scratch = new Float32Array(Math.max(n, 1024));
    const buf = layer._scratch;
    for (let t = 0; t < n; t++) {
      const v = vals[idx[t]];
      if (!Number.isFinite(v)) continue;
      hist[layer.binOf(v)]++; sum += v; if (v > 0) nPos++;
      buf[m++] = v;
    }
    return { n: m, nPos, sum, mean: m ? sum / m : NaN, median: _medianOf(buf, m), hist };
  }

  function bytesOf(g) {
    if (!g) return 0;
    return g.start.byteLength + g.cells.byteLength + g.px.byteLength + g.py.byteLength + g._edge.byteLength;
  }

  return {
    MAX_BINS, SAT_BUDGET_BYTES, DEFAULT_HIST_BINS, RANK_BINS, CENTROID_EXACT_MAX,
    chooseBins, build, classify, catLayer, countRect, countCells, cellsInRect,
    countCircle, nearestByCat, nearestCellsByCat, centroids, contLayer, valueLayer, contStats, binEdge,
    selectKth, _selectPair, _rankEdges, _rankBin, _rankBinFast, countIndices, statsIndices, bytesOf,
    _binX, _binY,
  };
})();

if (typeof window !== "undefined") window.CELLGRID = CELLGRID;
