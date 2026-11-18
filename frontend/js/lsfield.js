// PointillViz — Expression Landscape: pure field computation.
//
// Everything the Landscape needs that is NOT deck.gl: cell classification,
// the normalized-Gaussian smoothed expression field, the discrete modal
// category per grid cell, and the triangulated surface geometry.
//
// Every function here is pure and allocation-explicit — no DOM, no deck, no
// VIEWER — so the numerical behaviour can be tested directly.
//
// SCIENTIFIC NOTES
//  * The smoothed field is a LOCAL MEAN, never a density. Numerator and
//    denominator are convolved with the SAME separable Gaussian and divided
//    (Knutsson normalized convolution), so a region with twice the cells but
//    the same expression yields the same height.
//  * Zero-expression cells are valid observations and DO enter the denominator.
//    Non-finite / negative values are anomalies and enter neither array.
//  * Category colour is resolved by discrete majority vote, never by blending.

const LSFIELD = {
  // Cell classes. Kept as a Uint8Array: one byte per cell, not n objects.
  CLS_ZERO: 0,      // finite, exactly zero  -> baseline point
  CLS_POS: 1,       // finite, > 0           -> column
  CLS_ANOM: 2,      // non-finite or < 0     -> column at height 0 (missing value)

  // ======================================================================
  // Classify every cell from the sparse gene vector.
  // Cells absent from the sparse vector are structural zeros -> CLS_ZERO.
  // Non-finite / negative stored values are treated as missing values
  // (height 0 column) and are NEVER turned into zero-expression
  // points, which would assert a measurement that was not made.
  // ======================================================================
  classify(g, n) {
    const cls = new Uint8Array(n);                 // CLS_ZERO everywhere by default
    let pos = 0, anom = 0;
    if (g && g.indices && g.values) {
      const idx = g.indices, val = g.values;
      for (let k = 0; k < idx.length; k++) {
        const i = idx[k];
        if (i < 0 || i >= n) continue;
        const v = val[k];
        if (!Number.isFinite(v) || v < 0) { cls[i] = this.CLS_ANOM; anom++; }
        else if (v > 0) { cls[i] = this.CLS_POS; pos++; }
        // v === 0 stored explicitly is still a real zero observation
      }
    }
    return { cls, posCount: pos, anomCount: anom, zeroCount: n - pos - anom };
  },

  // Split canonical indices into the two rendered representations. A cell
  // appears in exactly ONE of them, so nothing is ever drawn twice.
  //   columns = CLS_POS + CLS_ANOM      points = CLS_ZERO
  split(cls, n) {
    let nc = 0, nz = 0;
    for (let i = 0; i < n; i++) (cls[i] === this.CLS_ZERO ? nz++ : nc++);
    const colIdx = new Uint32Array(nc), zeroIdx = new Uint32Array(nz);
    let a = 0, b = 0;
    for (let i = 0; i < n; i++) {
      if (cls[i] === this.CLS_ZERO) zeroIdx[b++] = i; else colIdx[a++] = i;
    }
    return { colIdx, zeroIdx };
  },

  // ======================================================================
  // Monotonic display-height contrast.
  // pow() with a positive exponent is strictly increasing on [0,1] and fixes
  // both endpoints, so ordering is preserved and the maximum never grows —
  // no new clipping, no camera instability. contrast === 1 is the identity.
  // ======================================================================
  MIN_CONTRAST: 1.0,
  MAX_CONTRAST: 2.5,
  contrast(t, c) {
    const x = t < 0 ? 0 : (t > 1 ? 1 : t);
    return (c === 1) ? x : Math.pow(x, c);
  },

  // ======================================================================
  // Normalized Gaussian smoothing on a regular grid in DATA coordinates.
  //
  //   values[i]    already-normalized [0,1] visual height for cell i
  //   eligible(i)  visibility predicate (alpha > 0 in the shared colour buffer)
  //   catOf(i)     category level, or -1 when missing
  //
  // Returns cell-centred fields plus the (G+1)x(G+1) corner heights the mesh
  // builder needs. Corner heights are the mean of the adjacent SUPPORTED cells,
  // so neighbouring quads share corner values exactly and the surface is
  // watertight — no cracks, no z-fighting.
  // ======================================================================
  buildGrid(opt) {
    const { positions, n, values, eligible, catOf, nLevels,
            minX, minY, maxX, maxY, cellSize, sigma, support } = opt;
    const w = Math.max(maxX - minX, 1e-9), h = Math.max(maxY - minY, 1e-9);
    const GX = Math.max(2, Math.min(opt.maxG || 512, Math.ceil(w / cellSize)));
    const GY = Math.max(2, Math.min(opt.maxG || 512, Math.ceil(h / cellSize)));
    const cw = w / GX, ch = h / GY;
    const NC = GX * GY;

    // ---- single streaming accumulation pass ---------------------------
    const sum = new Float64Array(NC);          // Σ expression
    const cnt = new Float64Array(NC);          // Σ valid cells (zeros included)
    const cellOf = new Int32Array(n).fill(-1); // canonical cell -> grid cell
    for (let i = 0; i < n; i++) {
      if (!eligible(i)) continue;
      const v = values[i];
      if (!Number.isFinite(v)) continue;       // anomalies enter neither array
      const x = positions[i * 3], y = positions[i * 3 + 1];
      if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
      let gx = ((x - minX) / cw) | 0; if (gx >= GX) gx = GX - 1; else if (gx < 0) gx = 0;
      let gy = ((y - minY) / ch) | 0; if (gy >= GY) gy = GY - 1; else if (gy < 0) gy = 0;
      const k = gy * GX + gx;
      cellOf[i] = k;
      sum[k] += v;
      cnt[k] += 1;
    }

    // ---- separable Gaussian, applied INDEPENDENTLY to both arrays ------
    const radius = Math.max(1, Math.min(4, Math.ceil(3 * sigma)));   // capped: never bridges large gaps
    const kern = this.gaussianKernel(sigma, radius);
    const gSum = this.separable(sum, GX, GY, kern, radius);
    const gCnt = this.separable(cnt, GX, GY, kern, radius);

    // ---- normalized convolution + support mask -------------------------
    const height = new Float32Array(NC);
    const mask = new Uint8Array(NC);
    for (let k = 0; k < NC; k++) {
      if (gCnt[k] >= support) {                 // unsupported => ABSENT geometry
        mask[k] = 1;
        const v = gSum[k] / gCnt[k];
        height[k] = v < 0 ? 0 : (v > 1 ? 1 : v);
      }
    }

    // ---- discrete modal category per supported grid cell ---------------
    const cat = this.modalCategory(cellOf, catOf, n, NC, nLevels, mask);

    // ---- shared corner heights (watertight surface) --------------------
    const CX = GX + 1;
    const corner = new Float32Array(CX * (GY + 1));
    const cdiv = new Float32Array(CX * (GY + 1));
    for (let gy = 0; gy < GY; gy++) {
      for (let gx = 0; gx < GX; gx++) {
        const k = gy * GX + gx;
        if (!mask[k]) continue;
        const hgt = height[k];
        for (let dy = 0; dy <= 1; dy++) {
          for (let dx = 0; dx <= 1; dx++) {
            const c = (gy + dy) * CX + (gx + dx);
            corner[c] += hgt; cdiv[c] += 1;
          }
        }
      }
    }
    for (let c = 0; c < corner.length; c++) if (cdiv[c] > 0) corner[c] /= cdiv[c];

    return { GX, GY, minX, minY, cw, ch, height, supportCount: gCnt, mask, cat, corner,
             cellOf, radius, sigma, cellSize };
  },

  // Normalized 1D Gaussian taps, length 2*radius+1.
  gaussianKernel(sigma, radius) {
    const k = new Float64Array(2 * radius + 1);
    const s2 = 2 * sigma * sigma;
    let tot = 0;
    for (let i = -radius; i <= radius; i++) { const v = Math.exp(-(i * i) / s2); k[i + radius] = v; tot += v; }
    for (let i = 0; i < k.length; i++) k[i] /= tot;
    return k;
  },

  // Separable convolution with edge clamping. Two O(NC * (2r+1)) passes.
  separable(src, GX, GY, kern, radius) {
    const tmp = new Float64Array(GX * GY), out = new Float64Array(GX * GY);
    for (let gy = 0; gy < GY; gy++) {
      const row = gy * GX;
      for (let gx = 0; gx < GX; gx++) {
        let acc = 0;
        for (let t = -radius; t <= radius; t++) {
          let x = gx + t; if (x < 0) x = 0; else if (x >= GX) x = GX - 1;
          acc += src[row + x] * kern[t + radius];
        }
        tmp[row + gx] = acc;
      }
    }
    for (let gx = 0; gx < GX; gx++) {
      for (let gy = 0; gy < GY; gy++) {
        let acc = 0;
        for (let t = -radius; t <= radius; t++) {
          let y = gy + t; if (y < 0) y = 0; else if (y >= GY) y = GY - 1;
          acc += tmp[y * GX + gx] * kern[t + radius];
        }
        out[gy * GX + gx] = acc;
      }
    }
    return out;
  },

  // Exact per-grid-cell majority category, via a counting sort into grid
  // buckets and a reusable tally with a touched-list reset. O(n + Σtouched) —
  // never nLevels * gridCells, which would explode for hundreds of cell types.
  // Ties break on the LOWEST level index, i.e. the dataset's own category
  // order, so the result is deterministic and never depends on iteration order.
  modalCategory(cellOf, catOf, n, NC, nLevels, mask) {
    const cat = new Int16Array(NC).fill(-1);
    const counts = new Uint32Array(NC + 1);
    for (let i = 0; i < n; i++) { const k = cellOf[i]; if (k >= 0) counts[k + 1]++; }
    for (let k = 0; k < NC; k++) counts[k + 1] += counts[k];
    const order = new Uint32Array(counts[NC]);
    const cursor = Uint32Array.from(counts.subarray(0, NC));
    for (let i = 0; i < n; i++) { const k = cellOf[i]; if (k >= 0) order[cursor[k]++] = i; }

    const tally = new Uint32Array(nLevels);
    const touched = new Int32Array(nLevels);
    for (let k = 0; k < NC; k++) {
      if (!mask[k]) continue;
      const a = counts[k], b = counts[k + 1];
      if (a === b) continue;
      let nt = 0;
      for (let t = a; t < b; t++) {
        const lv = catOf(order[t]);
        if (lv < 0 || lv >= nLevels) continue;
        if (tally[lv] === 0) touched[nt++] = lv;
        tally[lv]++;
      }
      let best = -1, bestN = 0;
      for (let t = 0; t < nt; t++) {
        const lv = touched[t];
        if (tally[lv] > bestN || (tally[lv] === bestN && lv < best)) { best = lv; bestN = tally[lv]; }
      }
      cat[k] = best;
      for (let t = 0; t < nt; t++) tally[touched[t]] = 0;      // cheap reset
    }
    return cat;
  },

  // ======================================================================
  // Triangulated surface geometry.
  //
  // Emitted as a NON-INDEXED triangle soup: the three vertices of a triangle
  // carry the SAME colour, so the GPU interpolates a constant and category
  // colours can never blend. Positions still come from the shared corner
  // heights, so adjacent quads meet exactly and the surface stays watertight.
  //
  // `paletteRGBA(level)` must return the existing palette entry — this
  // function never invents, mixes or scales a colour.
  // ======================================================================
  buildMesh(grid, opt) {
    const { GX, GY, minX, minY, cw, ch, mask, cat, corner } = grid;
    const { elevation, contrast, paletteRGBA, missingRGBA } = opt;
    const CX = GX + 1;
    let quads = 0;
    for (let k = 0; k < GX * GY; k++) if (mask[k]) quads++;

    const positions = new Float32Array(quads * 6 * 3);
    const colors = new Uint8Array(quads * 6 * 4);
    const cellForTri = new Int32Array(quads * 2);
    const C = this.contrast.bind(this);
    let vp = 0, vc = 0, tri = 0;

    for (let gy = 0; gy < GY; gy++) {
      for (let gx = 0; gx < GX; gx++) {
        const k = gy * GX + gx;
        if (!mask[k]) continue;
        const x0 = minX + gx * cw, x1 = x0 + cw;
        const y0 = minY + gy * ch, y1 = y0 + ch;
        const h00 = C(corner[gy * CX + gx], contrast) * elevation;
        const h10 = C(corner[gy * CX + gx + 1], contrast) * elevation;
        const h11 = C(corner[(gy + 1) * CX + gx + 1], contrast) * elevation;
        const h01 = C(corner[(gy + 1) * CX + gx], contrast) * elevation;
        const lv = cat[k];
        const col = (lv >= 0 ? paletteRGBA(lv) : missingRGBA);
        const V = [x0, y0, h00,  x1, y0, h10,  x1, y1, h11,
                   x0, y0, h00,  x1, y1, h11,  x0, y1, h01];
        for (let t = 0; t < 18; t++) positions[vp++] = V[t];
        for (let t = 0; t < 6; t++) {
          colors[vc++] = col[0]; colors[vc++] = col[1]; colors[vc++] = col[2]; colors[vc++] = col[3];
        }
        cellForTri[tri++] = k; cellForTri[tri++] = k;
      }
    }
    return { positions, colors, vertexCount: quads * 6, quads, cellForTri };
  },

  // Grid cell under a data-space point, or -1 outside / unsupported.
  cellAt(grid, x, y) {
    if (!grid) return -1;
    let gx = ((x - grid.minX) / grid.cw) | 0;
    let gy = ((y - grid.minY) / grid.ch) | 0;
    if (gx < 0 || gy < 0 || gx >= grid.GX || gy >= grid.GY) return -1;
    const k = gy * grid.GX + gx;
    return grid.mask[k] ? k : -1;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = LSFIELD;
