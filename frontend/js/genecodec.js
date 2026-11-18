// PointillViz — the packed layout of gene_counts.bin, decoded in the browser.
//
// The layout, its encoder and the Python decoder are in backend/genecodec.py;
// this file is the same decoder for the browser. One block per gene:
//
//   u32 nEscIdx, u32 nEscVal,
//   u32 escIdx[nEscIdx]   the cell index of each escaped entry, in order
//   u16 escVal[nEscVal]   the value of each escaped entry, in order (u16 data)
//   u8  d[nnz]            gap to the previous cell index (0 before the first);
//                         255 = escaped: the cell index is the next escIdx
//   values: u16 data  u8 v[nnz]   the value; 255 = escaped: the next escVal
//           f32 data  f32 v[nnz]  as stored, from the next 4-byte boundary
//                                 inside the block
//
// decode() gives the arrays the readers hand on: a Uint32Array of
// cell indices in their order and a Uint16Array (u16 data) or Float32Array (f32
// data) of values — fresh arrays, never views into the fetched buffer. A prefix
// (`cut`, an atlas level of detail) decodes from the header, the escapes and the
// first `cut` bytes of d and of v.
//
// The index (gene_index.json) says "layout": "packed" and carries, per gene, the
// block's `lengths` and its two escape counts (`n_esc_idx`, `n_esc_val`), so a
// prefix read can be planned without reading the header first, and the file's
// `checksum` (the hex SHA-1 of its bytes), its cache key. checkIndex() refuses
// any other index: a dataset in another layout is converted again from its
// source, never read as it is.
//
// pathwayGenes.js keeps exactly this layout in memory and copies blocks in;
// layout() and head() tell it where the parts are. Load this file before every
// reader of gene_counts.bin (viewer.js, atlas.js, pathwayGenes.js).

const GENECODEC = {
  LAYOUT: "packed",
  ESC: 255,
  HEADER_BYTES: 8,
  VALUE_DTYPES: ["u16", "f32"],

  // Refuses an index json not in this layout.
  // backend/genecodec.py check_index's checks (the layout, the value dtype, the
  // escape counts of every gene), plus the file's `checksum`, which only the
  // browser uses: it is the cache key of the counts file (countsUrl).
  checkIndex(gi, what) {
    const name = what || "gene_index.json";
    if (!gi || gi.layout !== this.LAYOUT) {
      throw new Error(`${name} is not in the packed gene layout: ` +
        "convert this dataset again from its source .h5ad or SpatialData store");
    }
    if (this.VALUE_DTYPES.indexOf(gi.value_dtype) < 0) {
      throw new Error(`${name}: unsupported value_dtype ${JSON.stringify(gi.value_dtype)}`);
    }
    const n = Array.isArray(gi.nnz) ? gi.nnz.length : -1;
    if (!Array.isArray(gi.n_esc_idx) || !Array.isArray(gi.n_esc_val)
        || gi.n_esc_idx.length !== n || gi.n_esc_val.length !== n) {
      throw new Error(`${name} has no escape counts for every gene (n_esc_idx, n_esc_val): ` +
        "convert this dataset again from its source .h5ad or SpatialData store");
    }
    if (typeof gi.checksum !== "string" || !/^[0-9a-f]{40}$/.test(gi.checksum)) {
      throw new Error(`${name} has no checksum of its counts file (the hex SHA-1 of its bytes): ` +
        "convert this dataset again from its source .h5ad or SpatialData store");
    }
  },

  // The address of a dataset's gene_counts.bin. The file is served with a
  // one-day cache and read by Range, so a dataset converted again under the
  // same name must never be decoded from the previous conversion's cached
  // bytes — and sizes and counts cannot promise that: two conversions can agree
  // on all of them. The key is the SHA-1 of the file's bytes, from its index
  // (checkIndex requires it). VIEWER.fetchGene and the pathway store both build
  // the address here, so they share one cache entry. (An atlas shard's address
  // carries its section key, a hash of the section's genes summary, which
  // carries the shard's checksum; see atlas.js sectionKey.)
  countsUrl(dsName, gi) {
    return `/datasets/${dsName}/gene_counts.bin?v=${encodeURIComponent(gi.checksum)}`;
  },

  // Byte positions inside one block, relative to its start.
  layout(nnz, nEscIdx, nEscVal, valueDtype) {
    const escValAt = this.HEADER_BYTES + 4 * nEscIdx;
    const dAt = escValAt + 2 * nEscVal;
    const dEnd = dAt + nnz;
    const vAt = valueDtype === "f32" ? ((dEnd + 3) & ~3) : dEnd;
    const end = vAt + (valueDtype === "f32" ? 4 * nnz : nnz);
    return { escIdxAt: this.HEADER_BYTES, escValAt, dAt, vAt, end };
  },

  // The two escape counts of the block starting at byte `at` of `u8`.
  head(u8, at) {
    const dv = new DataView(u8.buffer, u8.byteOffset + at, this.HEADER_BYTES);
    return { nEscIdx: dv.getUint32(0, true), nEscVal: dv.getUint32(4, true) };
  },

  // The bytes of an ArrayBuffer or of any view, as a Uint8Array over the same
  // memory (no copy). Not `instanceof`: a view from another realm (a vm
  // context, a frame) is still a view.
  _bytes(src) {
    return ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength)
      : new Uint8Array(src);
  },

  // `src`: the block (an ArrayBuffer, or a Uint8Array starting at the block).
  // `cut`: decode only the first `cut` entries (default: all). `valuesSrc`: the
  // values when they were fetched apart from the rest (a Uint8Array or
  // ArrayBuffer starting at the block's first value, holding at least `cut` of
  // them); `src` then needs to run only to the end of d's first `cut` bytes.
  // Bytes that do not add up (a wrong length, escape counts that do not match
  // the header) throw rather than decode into plausible numbers.
  decode(src, nnz, valueDtype, cut, valuesSrc) {
    if (valueDtype !== "u16" && valueDtype !== "f32") throw new Error(`gene block: unsupported value_dtype ${valueDtype}`);
    if (!Number.isInteger(nnz) || nnz < 0) throw new Error(`gene block: bad entry count ${nnz}`);
    let n = nnz;
    if (cut != null) {
      const c = Math.trunc(Number(cut));
      if (!Number.isFinite(c)) throw new Error(`gene block: bad cut ${cut}`);
      n = Math.max(0, Math.min(c, nnz));
    }
    const f32 = valueDtype === "f32";
    if (n === 0) return { indices: new Uint32Array(0), values: f32 ? new Float32Array(0) : new Uint16Array(0) };
    const u8 = this._bytes(src);
    if (u8.byteLength < this.HEADER_BYTES) throw new Error(`gene block of ${u8.byteLength} bytes has no header`);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const nEscIdx = dv.getUint32(0, true), nEscVal = dv.getUint32(4, true);
    if (nEscIdx > nnz || nEscVal > nnz || (f32 && nEscVal)) throw new Error(`gene block header (${nEscIdx}, ${nEscVal}) does not fit ${nnz} entries`);
    const L = this.layout(nnz, nEscIdx, nEscVal, valueDtype);
    const vSize = f32 ? 4 : 1;
    if (valuesSrc == null) {
      if ((n === nnz && u8.byteLength !== L.end) || u8.byteLength < L.vAt + n * vSize) {
        throw new Error(`gene block of ${u8.byteLength} bytes, expected ${L.end} for ${nnz} entries`);
      }
    } else if (u8.byteLength < L.dAt + n) {
      throw new Error(`gene block prefix of ${u8.byteLength} bytes, needs ${L.dAt + n}`);
    }
    const d = u8.subarray(L.dAt, L.dAt + n);
    const indices = new Uint32Array(n);
    let prev = 0, e = 0;
    for (let k = 0; k < n; k++) {
      const g = d[k];
      if (g !== 255) prev = (prev + g) >>> 0;
      else {
        if (e >= nEscIdx) throw new Error(`gene block: more escaped gaps than the header's ${nEscIdx}`);
        prev = dv.getUint32(L.escIdxAt + 4 * e, true); e++;
      }
      indices[k] = prev;
    }
    if (n === nnz && e !== nEscIdx) throw new Error(`gene block: ${e} escaped gaps against ${nEscIdx} in the header`);
    let vb, vAt;
    if (valuesSrc != null) {
      vb = this._bytes(valuesSrc); vAt = 0;
      if (vb.byteLength < n * vSize) throw new Error(`gene values of ${vb.byteLength} bytes, need ${n * vSize}`);
    }
    else { vb = u8; vAt = L.vAt; }
    if (f32) {
      const values = new Float32Array(n);
      new Uint8Array(values.buffer).set(vb.subarray(vAt, vAt + 4 * n));
      return { indices, values };
    }
    const v = vb.subarray(vAt, vAt + n);
    const values = new Uint16Array(n);
    let m = 0;
    for (let k = 0; k < n; k++) {
      const x = v[k];
      if (x !== 255) values[k] = x;
      else {
        if (m >= nEscVal) throw new Error(`gene block: more escaped values than the header's ${nEscVal}`);
        values[k] = dv.getUint16(L.escValAt + 2 * m, true); m++;
      }
    }
    if (n === nnz && m !== nEscVal) throw new Error(`gene block: ${m} escaped values against ${nEscVal} in the header`);
    return { indices, values };
  },
};

if (typeof window !== "undefined") window.GENECODEC = GENECODEC;

if (typeof module !== "undefined" && module.exports) module.exports = GENECODEC;   // node tests
