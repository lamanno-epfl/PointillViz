// PointillViz — export plumbing: CSV writing and a dependency-free ZIP writer.
//
// Deliberately knows NOTHING about datasets, cells or panels. It turns
// {name -> byte chunks} into one .zip Blob, and rows into RFC 4180 CSV. Keeping
// it free of app state is what lets the provider layer above it stay small.
//
// WHY A ZIP AT ALL
//   A derived-data export is not one table. Per-cell columns, a lasso's
//   geometry and a differential-expression ranking are three different shapes
//   (see PLUGINS.md's own cells / table / matrix split), and flattening them
//   into a single CSV would either lose the geometry or invent a row per cell
//   for a 12-row ranking. One archive keeps them separate AND keeps the
//   manifest that explains them physically next to the data.
//
// NO NEW DEPENDENCY
//   Compression is the platform's own CompressionStream("deflate-raw"), which
//   is exactly ZIP method 8. Where it is missing the writer falls back to
//   method 0 (stored) and the archive is still valid — larger, never broken.
//   CRC-32 is 20 lines below. Nothing is vendored.
const EXPORT_ARCHIVE = {
  // ---- numbers -------------------------------------------------------------
  // Shortest EXACT decimal for the value's own precision — never lossy, never
  // noisy.
  //
  // Most PointillViz per-cell arrays are Float32Array, and String() on one of
  // their elements prints the f64 expansion: a coordinate stored as 0.1 comes
  // out "0.10000000149011612". Nine significant digits always round-trips a
  // binary32, but it is not the SHORTEST such form and would still write
  // "0.100000001". Seven digits is the shortest width that round-trips most
  // float32 values, so it is tried first and only widened when it does not
  // reproduce the exact same float — the result is "0.1" with no precision
  // given up anywhere.
  //
  // A genuine double (a plugin's plain JS array, an aggregate computed in f64)
  // is left to String(), which is already the shortest round-tripping form for
  // binary64. `Math.fround(v) !== v` is what tells the two apart.
  //
  // Non-finite is written as an EMPTY field, never "NaN"/"null"/"0": the
  // per-cell contract this export follows (PLUGINS.md) uses NaN to mean "no
  // value here", and an empty CSV field is how that reads back in every parser
  // without agreeing on a magic string first.
  fmtFloat(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return "";
    if (Number.isInteger(v) && Math.abs(v) < 1e15) return String(v);
    if (Math.fround(v) !== v) return String(v);          // real f64
    const s7 = Number(v.toPrecision(7));
    if (Math.fround(s7) === v) return String(s7);
    const s9 = Number(v.toPrecision(9));
    if (Math.fround(s9) === v) return String(s9);
    return String(v);                                    // never lose a value
  },

  // ---- CSV -----------------------------------------------------------------
  // RFC 4180: quote when the value contains a delimiter, a quote or any line
  // break, and double the quotes inside. A leading/trailing space is preserved
  // by quoting too, so a category literally named " T cell" survives.
  csvField(s) {
    if (s == null) return "";
    const t = String(s);
    if (t === "") return "";
    if (/[",\r\n]/.test(t) || t !== t.trim()) return '"' + t.replace(/"/g, '""') + '"';
    return t;
  },
  csvRow(values) {
    let out = "";
    for (let i = 0; i < values.length; i++) {
      if (i) out += ",";
      out += this.csvField(values[i]);
    }
    return out + "\r\n";
  },

  // ---- CRC-32 (IEEE, the polynomial ZIP uses) ------------------------------
  _crcTable: null,
  _crcInit() {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    this._crcTable = t;
  },
  // Incremental so a large file never needs to exist as one contiguous buffer.
  crc32Update(crc, bytes) {
    if (!this._crcTable) this._crcInit();
    const t = this._crcTable;
    let c = crc ^ 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = t[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  },

  // ---- deflate -------------------------------------------------------------
  supportsDeflate() {
    return typeof CompressionStream === "function";
  },
  async _deflateRaw(chunks) {
    const cs = new CompressionStream("deflate-raw");
    const writer = cs.writable.getWriter();
    const reader = cs.readable.getReader();
    const out = [];
    // Drain concurrently with writing. Writing the whole input before reading
    // any output would stall on the stream's own backpressure.
    const drain = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        out.push(value);
      }
    })();
    for (const c of chunks) await writer.write(c);
    await writer.close();
    await drain;
    return out;
  },

  // ---- ZIP -----------------------------------------------------------------
  // Entries: [{ name, chunks: [Uint8Array, ...] }]. Order is preserved, so the
  // caller controls the archive's listing order and two exports of the same
  // state produce byte-comparable structure.
  //
  // 32-bit ZIP only: no ZIP64. An entry (or the archive) past 4 GiB is REFUSED
  // rather than silently truncated into a corrupt file — see _assertFits.
  MAX_ZIP_BYTES: 0xFFFFFFFF,

  async zip(entries, opts) {
    const enc = new TextEncoder();
    const useDeflate = (opts && opts.deflate !== false) && this.supportsDeflate();
    const { dosTime, dosDate } = this._dosStamp((opts && opts.date) || new Date());
    const parts = [];          // Blob parts, in file order
    const central = [];        // central-directory records
    let offset = 0;
    let total = 0;

    for (const entry of entries) {
      const nameBytes = enc.encode(entry.name);
      let crc = 0, usize = 0;
      for (const c of entry.chunks) {
        crc = this.crc32Update(crc, c);
        usize += c.length;
      }
      let method = 0, body = entry.chunks;
      if (useDeflate && usize > 0) {
        try {
          const deflated = await this._deflateRaw(entry.chunks);
          let csize = 0;
          for (const c of deflated) csize += c.length;
          // Incompressible input can come back larger; keep the smaller one.
          if (csize < usize) { method = 8; body = deflated; }
        } catch (_) { /* fall back to stored */ }
      }
      let csize = 0;
      for (const c of body) csize += c.length;
      this._assertFits(usize, csize, offset, entry.name);

      const local = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true);
      lv.setUint16(4, 20, true);              // version needed
      lv.setUint16(6, 0x0800, true);          // UTF-8 names
      lv.setUint16(8, method, true);
      lv.setUint16(10, dosTime, true);
      lv.setUint16(12, dosDate, true);
      lv.setUint32(14, crc, true);
      lv.setUint32(18, csize, true);
      lv.setUint32(22, usize, true);
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true);
      local.set(nameBytes, 30);

      parts.push(local);
      for (const c of body) parts.push(c);

      central.push({ nameBytes, method, crc, csize, usize, offset });
      offset += local.length + csize;
      total = offset;
    }

    const cdStart = offset;
    for (const e of central) {
      const rec = new Uint8Array(46 + e.nameBytes.length);
      const rv = new DataView(rec.buffer);
      rv.setUint32(0, 0x02014b50, true);
      rv.setUint16(4, 20, true);              // version made by
      rv.setUint16(6, 20, true);              // version needed
      rv.setUint16(8, 0x0800, true);
      rv.setUint16(10, e.method, true);
      rv.setUint16(12, dosTime, true);
      rv.setUint16(14, dosDate, true);
      rv.setUint32(16, e.crc, true);
      rv.setUint32(20, e.csize, true);
      rv.setUint32(24, e.usize, true);
      rv.setUint16(28, e.nameBytes.length, true);
      rv.setUint16(30, 0, true);              // extra
      rv.setUint16(32, 0, true);              // comment
      rv.setUint16(34, 0, true);              // disk
      rv.setUint16(36, 0, true);              // internal attrs
      rv.setUint32(38, 0, true);              // external attrs
      rv.setUint32(42, e.offset, true);
      rec.set(e.nameBytes, 46);
      parts.push(rec);
      total += rec.length;
    }

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, central.length, true);
    ev.setUint16(10, central.length, true);
    ev.setUint32(12, total - cdStart, true);
    ev.setUint32(16, cdStart, true);
    parts.push(eocd);
    this._assertFits(0, 0, total, "archive");

    return new Blob(parts, { type: "application/zip" });
  },

  _assertFits(usize, csize, offset, name) {
    const lim = this.MAX_ZIP_BYTES;
    if (usize > lim || csize > lim || offset > lim) {
      throw new Error(
        `The export is too large for a 32-bit ZIP archive (“${name}” crosses 4 GiB). ` +
        `Export fewer columns, or split it across several exports.`);
    }
  },

  // DOS date/time. Below 1980 is not representable; clamp rather than write a
  // negative field that some readers reject outright.
  _dosStamp(d) {
    const y = Math.max(1980, d.getFullYear());
    return {
      dosTime: ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31),
      dosDate: (((y - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31),
    };
  },

  // ---- chunked text --------------------------------------------------------
  // A million-row CSV must never exist as one JavaScript string. Rows accumulate
  // into a bounded buffer that is encoded and handed off, so peak memory is one
  // chunk, not the whole file.
  textChunker(chunkChars) {
    const limit = chunkChars || (1 << 20);
    const enc = new TextEncoder();
    const out = [];
    let buf = "";
    return {
      push(s) {
        buf += s;
        if (buf.length >= limit) { out.push(enc.encode(buf)); buf = ""; }
      },
      finish() {
        if (buf.length) { out.push(enc.encode(buf)); buf = ""; }
        return out;
      },
    };
  },

  encodeText(s) { return new TextEncoder().encode(s); },

  // ---- download ------------------------------------------------------------
  // One object URL, revoked on a timer — the same convention communities.js's
  // CSV export and screenshot.js already use.
  download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch (_) {} }, 20000);
  },

  // Filesystem-safe, stable across runs except for the timestamp.
  safeName(s) {
    return String(s || "").replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "export";
  },
  utcStamp(d) {
    const p = (v, n) => String(v).padStart(n || 2, "0");
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`
         + `-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = EXPORT_ARCHIVE;
