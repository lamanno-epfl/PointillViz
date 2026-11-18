// PointillViz — shared QC-violin calculation core.
//
// The ONE implementation of "per-cell QC metric split by a categorical
// annotation": data discovery, availability rules, category mapping,
// missing-value handling, per-level statistics, KDE/bandwidth, shared Y
// domain, tick selection, number formatting and canonical level colours.
//
// Two consumers, identical numbers:
//   * qcviolin.js  — the full "QC distributions by annotation" card.
//   * qcpreview.js — the compact violin quadrant in the Split View chooser.
//
// Every function here is PURE except `load()`, which is the single cached
// entry point for the three published resources. Nothing in this file draws.
//
// Data path (all pre-existing, nothing recomputed):
//   * qc.json `metrics`  — the documented registry: label, unit, source_field
//                          and availability. A column is only ever offered as
//                          a QC metric when the BACKEND marked it available.
//   * qc_percell.bin     — per-cell arrays for the gene-panel-derived metrics.
//   * meta.json + cells.bin — the canonical per-cell record store, decoded with
//                          the file's own record_layout: categorical codes
//                          (cell_type_idx, cat_*) and continuous obs (cont_*).
//
// The expression matrix is never read here.

const QCVIOLINCORE = {
  KDE_N: 64,            // bounded density grid — deterministic cost per group
  DENSITY_CAP: 20000,   // deterministic stride-sample ceiling for the KDE

  // Decoded datasets, newest last. Each entry holds the full per-cell typed
  // arrays, so the bound is deliberately small.
  MAX_CACHED: 2,
  _cache: new Map(),    // name (+ sections) -> { groups, metrics, scope }
  _inflight: new Map(), // the same key -> Promise, so two callers never fetch twice

  // =======================================================================
  // Loading — cached, deduplicated, shared by the full card and the preview
  // =======================================================================
  // Resolves to { ok: true, groups, metrics, scope } or { ok: false, reason }.
  // `reason` is one of "records" | "records-read" | "no-groups" | "no-metrics"
  // | "error", so each caller can phrase its own message at its own length.
  //
  // `opts.sections` (an atlas's section ids) limits an atlas to those
  // sections; every section without it. `scope` says what was read:
  // {atlas, nSections, nAllSections, nCells (the cells of those sections),
  // n (the cells read)}; n < nCells is a sample.
  load(name, qc, opts) {
    if (!name || !qc) return Promise.resolve({ ok: false, reason: "error" });
    const sections = opts && Array.isArray(opts.sections) && opts.sections.length
      ? opts.sections.map(String) : null;
    const key = sections ? `${name}\u0000${sections.join("\u0001")}` : name;
    const hit = this._cache.get(key);
    if (hit) return Promise.resolve({ ok: true, ...hit });
    const pending = this._inflight.get(key);
    if (pending) return pending;
    const p = this._load(name, qc, sections).then((res) => {
      this._inflight.delete(key);
      if (res.ok) {
        if (this._cache.size >= this.MAX_CACHED) {
          this._cache.delete(this._cache.keys().next().value);   // FIFO
        }
        this._cache.set(key, { groups: res.groups, metrics: res.metrics, scope: res.scope });
      }
      return res;
    }).catch((e) => {
      this._inflight.delete(key);
      // a fetch that the network itself refused (the page navigating away, offline) is not a data
      // error: noted, not shouted
      if (e && e.name === "TypeError" && /fetch/i.test(String(e.message))) console.warn("[qcviolincore] load failed:", e);
      else console.error("[qcviolincore] load failed:", e);
      return { ok: false, reason: "error" };
    });
    this._inflight.set(key, p);
    return p;
  },

  async _load(name, qc, sections) {
    const meta = await apiGET(`/datasets/${encodeURIComponent(name)}/meta.json`);
    const nAll = meta.n_cells | 0;
    const layout = (meta.record_layout || []).filter(c => (c.offset | 0) >= 0);
    const stride = meta.record_size | 0;
    if (!nAll || !stride || !layout.length) return { ok: false, reason: "records" };

    // An atlas has no root cells.bin. ATLAS.sampleRecords concatenates a
    // uniform prefix of each shard into the identical record layout, so the
    // decode below is unchanged — only `n` shrinks. Distributions are what
    // this card shows, and shard rows are a seeded permutation, so a sample
    // is the right answer rather than a compromise. With `sections`, only
    // those sections are read.
    let n = nAll, buf, atlasPlan = null;
    let scope = { atlas: false, nSections: (meta.sections || []).length,
                  nAllSections: (meta.sections || []).length, nCells: nAll, n: nAll };
    if (meta.atlas && typeof ATLAS !== "undefined") {
      const all = meta.sections || [];
      const keep = sections ? new Set(sections) : null;
      const picked = keep ? all.filter(s => keep.has(String(s.section_id))) : all;
      if (!picked.length) return { ok: false, reason: "records" };
      const sample = await ATLAS.sampleRecords(name, keep ? { ...meta, sections: picked } : meta);
      if (!sample) return { ok: false, reason: "records-read" };
      buf = sample.buf; n = sample.n; atlasPlan = sample.sections;
      if (keep) {
        // qc_percell.bin covers every section of the atlas in its order, so
        // each plan entry starts where its section starts among all of them.
        const start = new Map();
        let acc = 0;
        for (const s of all) { start.set(s.section_id, acc); acc += s.n_cells; }
        for (const pl of atlasPlan) pl.fullStart = start.get(pl.section_id);
      }
      scope = { atlas: true, nSections: picked.length, nAllSections: all.length,
                nCells: picked.reduce((a, s) => a + (s.n_cells | 0), 0), n };
    } else {
      buf = await fetchSharedBuffer(`/datasets/${encodeURIComponent(name)}/cells.bin`);   // (one copy for every QC reader, util.js)
    }
    if (buf.byteLength < n * stride) return { ok: false, reason: "records-read" };
    const dv = new DataView(buf);

    // ---- categorical groupings -----------------------------------------
    // Levels come from the dataset's own descriptors (cell_types /
    // extra_categorical) — the same interpretation the rest of the app uses.
    // The missing sentinel is EXCLUDED, never turned into a category of its
    // own. It is the top value of the column's dtype — 255 for u8, 65535 for
    // the u16 a >254-level column is promoted to — so it is read from the
    // descriptor, never assumed to be 255.
    const cats = [];
    for (const c of layout) {
      if (c.role !== "categorical") continue;
      if (c.dtype !== "u8" && c.dtype !== "u16") continue;
      const levels = this.levelsFor(meta, c.name);
      if (!levels || levels.length < 2) continue;            // needs >=2 defined levels
      const wide = c.dtype === "u16";
      const missingIdx = this.missingIdxFor(meta, c.name, c.dtype);
      const codes = wide ? new Uint16Array(n) : new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        codes[i] = wide ? dv.getUint16(i * stride + c.offset, true)
                        : dv.getUint8(i * stride + c.offset);
      }
      const counts = new Uint32Array(levels.length);
      let missing = 0;
      for (let i = 0; i < n; i++) {
        const v = codes[i];
        if (v === missingIdx || v >= levels.length) { missing++; continue; }
        counts[v]++;
      }
      const distinct = counts.reduce((a, b) => a + (b > 0 ? 1 : 0), 0);
      if (distinct < 2) continue;                            // >=2 populated groups
      // An effectively-unique-per-cell field is an identifier, not a grouping.
      if (distinct >= n * 0.5) continue;
      // Canonical categorical colours: the SAME maps the Spatial Workspace and
      // the Cell-type Distribution read, keyed by the stored level LABEL.
      // paletteForN() is the existing deterministic fallback, indexed by
      // original level index — never by display position.
      const colorsMap = c.name === "cell_type_idx"
        ? (meta.cell_type_colors || {})
        : (((meta.extra_categorical || []).find(x => x.name === c.name) || {}).colors || {});
      const fallback = (typeof paletteForN === "function") ? paletteForN(levels.length) : [];
      cats.push({ id: c.name, label: this.catLabel(meta, c.name), codes, levels, counts, missing,
                  missingIdx, colorsMap, fallback });
    }

    // ---- QC metrics ------------------------------------------------------
    const metrics = [];
    const reg = qc.metrics || {};
    const avail = (id) => !!((reg[id] || {}).availability || {}).available;
    // (a) gene-panel-derived metrics from the per-cell sidecar
    const pc = qc.per_cell;
    if (atlasPlan && pc && Array.isArray(pc.fields) && pc.n_cells === nAll) {
      // The sidecar covers every cohort cell in section order; pull the same
      // per-section slices the record sample used so the two stay aligned.
      const sampled = await ATLAS.sampleQcPerCell(name, meta, pc, atlasPlan, n);
      if (sampled) {
        pc.fields.forEach((id) => {
          if (!avail(id) || !sampled[id]) return;
          metrics.push({ id, label: this.niceLabel(reg[id]), unit: (reg[id] || {}).unit || "",
                         values: sampled[id] });
        });
      }
    } else if (pc && Array.isArray(pc.fields) && pc.n_cells === n) {
      // ?v=: the sidecar is rewritten in place by a QC recompute (contentKey, util.js).
      const pbuf = await fetchSharedBuffer(`/datasets/${encodeURIComponent(name)}/${pc.file}?v=${contentKey(pc, qc.genes || null)}`);
      if (pbuf.byteLength === n * 4 * pc.fields.length) {
        pc.fields.forEach((id, i) => {
          if (!avail(id)) return;                            // backend said no -> never offered
          metrics.push({ id, label: this.niceLabel(reg[id]), unit: (reg[id] || {}).unit || "",
                         values: new Float32Array(pbuf, i * n * 4, n) });
        });
      }
    }
    // (b) continuous obs columns, ONLY when a registry entry claims them
    for (const c of layout) {
      if (c.role !== "continuous" || c.dtype !== "f32") continue;
      const entry = Object.entries(reg).find(([, m]) => m.source_field === c.name);
      if (!entry || !avail(entry[0])) continue;              // no documented meaning -> skipped
      const vals = new Float32Array(n);
      for (let i = 0; i < n; i++) vals[i] = dv.getFloat32(i * stride + c.offset, true);
      let finite = 0;
      for (let i = 0; i < n; i++) if (Number.isFinite(vals[i])) finite++;
      if (!finite) continue;
      metrics.push({ id: entry[0], label: this.niceLabel(entry[1]), unit: entry[1].unit || "", values: vals });
    }

    if (!cats.length) return { ok: false, reason: "no-groups" };
    if (!metrics.length) return { ok: false, reason: "no-metrics" };
    return { ok: true, groups: cats, metrics, scope };
  },

  // The missing-value sentinel for one categorical column. Prefers what the
  // dataset declares; falls back to the dtype's top value when none is
  // declared.
  missingIdxFor(meta, col, dtype) {
    if (col === "cell_type_idx" && meta.cell_type_missing_idx != null)
      return meta.cell_type_missing_idx;
    const ec = (meta.extra_categorical || []).find(c => c.name === col);
    if (ec && ec.missing_idx != null) return ec.missing_idx;
    return dtype === "u16" ? 65535 : 255;
  },

  levelsFor(meta, col) {
    if (col === "cell_type_idx" && Array.isArray(meta.cell_types) && meta.cell_types.length)
      return meta.cell_types;
    const ec = (meta.extra_categorical || []).find(c => c.name === col);
    return (ec && Array.isArray(ec.levels) && ec.levels.length) ? ec.levels : null;
  },
  catLabel(meta, col) {
    if (col === "cell_type_idx") return "Cell types";
    const ec = (meta.extra_categorical || []).find(c => c.name === col);
    const src = ec && ec.source_obs ? String(ec.source_obs) : col.replace(/^cat_/, "");
    return src.replace(/_/g, " ").replace(/^\w/, m => m.toUpperCase());
  },
  niceLabel(m) {
    const l = String((m && m.label) || "").toLowerCase();
    return l ? l.replace(/^\w/, c => c.toUpperCase()) : "Metric";
  },

  // Deterministic defaults, each only chosen when actually present.
  defaultGroup(cats) {
    const want = [/^cell_type_idx$/, /niche.*coarse/i, /niche.*medium/i, /niche.*fine/i, /sample/i, /batch/i];
    for (const re of want) {
      const hit = cats.find(c => re.test(c.id) || re.test(c.label));
      if (hit) return hit.id;
    }
    return cats[0].id;
  },
  defaultMetric(ms) {
    for (const id of ["genes_per_cell", "transcripts_per_cell", "mito_pct"]) {
      if (ms.some(m => m.id === id)) return id;
    }
    return ms[0].id;
  },

  // =======================================================================
  // Statistics — exact, from the original per-cell values.
  // A cell counts only when its category is present AND its metric value is
  // finite; missing values are dropped, never coerced to zero.
  // Returns { per: [stat|null, ...] indexed by LEVEL, dropped }.
  // =======================================================================
  levelStats(group, metric) {
    // Memoised on the group object itself, so it lives and dies with the
    // cached dataset. The full card and the preview ask for the same
    // (group, metric) pair and get the identical object back — the heavy pass
    // over every cell runs once per pair, not once per mount.
    if (!group._statCache) group._statCache = new Map();
    const ck = metric.id;
    if (group._statCache.has(ck)) return group._statCache.get(ck);
    const res = this._levelStats(group, metric);
    group._statCache.set(ck, res);
    return res;
  },

  _levelStats(group, metric) {
    const n = group.codes.length, L = group.levels.length;
    const per = new Array(L);
    for (let l = 0; l < L; l++) per[l] = [];
    let dropped = 0;
    const missingIdx = group.missingIdx ?? 255;
    for (let i = 0; i < n; i++) {
      const c = group.codes[i];
      if (c === missingIdx || c >= L) continue;
      const v = metric.values[i];
      if (!Number.isFinite(v)) { dropped++; continue; }
      per[c].push(v);
    }
    const out = per.map((arr, l) => {
      if (!arr.length) return null;
      const a = Float64Array.from(arr); a.sort();
      const q = (p) => {
        const t = (a.length - 1) * p, lo = Math.floor(t), hi = Math.ceil(t);
        return lo === hi ? a[lo] : a[lo] + (a[hi] - a[lo]) * (t - lo);
      };
      let s = 0; for (let i = 0; i < a.length; i++) s += a[i];
      return { level: l, label: group.levels[l], n: a.length, mean: s / a.length,
               median: q(0.5), q1: q(0.25), q3: q(0.75),
               min: a[0], max: a[a.length - 1], sorted: a };
    });
    return { per: out, dropped };
  },

  // Bounded Gaussian KDE on a fixed grid (KDE_N points) with Silverman's
  // bandwidth — deterministic, and O(KDE_N) per group after sampling, so cost
  // never scales with the number of cells in a group.
  density(sorted, lo, hi, N) {
    N = N || this.KDE_N;
    const out = new Float64Array(N);
    const n = sorted.length;
    if (n < 2 || !(hi > lo)) { out.fill(0); return out; }
    // Deterministic stride sample for very large groups — density SHAPE only;
    // every reported statistic still uses the complete array.
    const CAP = this.DENSITY_CAP;
    const step = n > CAP ? Math.ceil(n / CAP) : 1;
    const s = [];
    for (let i = 0; i < n; i += step) s.push(sorted[i]);
    const k = s.length;
    let mean = 0; for (const v of s) mean += v; mean /= k;
    let sd = 0; for (const v of s) sd += (v - mean) * (v - mean);
    sd = Math.sqrt(sd / Math.max(1, k - 1));
    const iqr = sorted[Math.floor(n * 0.75)] - sorted[Math.floor(n * 0.25)];
    let bw = 0.9 * Math.min(sd || (hi - lo) / 10, (iqr || (hi - lo) / 10) / 1.34) * Math.pow(k, -0.2);
    if (!(bw > 0)) bw = (hi - lo) / 50;
    const inv = 1 / (bw * Math.sqrt(2 * Math.PI));
    for (let gi = 0; gi < N; gi++) {
      const x = lo + (hi - lo) * (gi / (N - 1));
      let acc = 0;
      for (let j = 0; j < k; j++) {
        const z = (x - s[j]) / bw;
        if (z > -4 && z < 4) acc += Math.exp(-0.5 * z * z);
      }
      out[gi] = acc * inv / k;
    }
    return out;
  },

  // Shared Y range across the displayed groups, with the established 4% pad.
  // Identical for the full card and the preview given the same `shown`.
  sharedDomain(shown) {
    let lo = Infinity, hi = -Infinity;
    for (const s of shown) { if (s.min < lo) lo = s.min; if (s.max > hi) hi = s.max; }
    if (!(hi > lo)) { hi = lo + 1; }
    const pad = (hi - lo) * 0.04;
    return { lo: lo - pad, hi: hi + pad };
  },

  // `steps` is the target number of intervals: the full card uses 5, the
  // compact preview 2 (giving roughly three readable ticks). Same algorithm,
  // same "nice" 1/2/5 x 10^k step family, only the target density differs.
  ticks(lo, hi, steps) {
    const span = hi - lo; if (!(span > 0)) return [lo];
    const raw = span / (steps || 5), mag = Math.pow(10, Math.floor(Math.log10(raw))), nrm = raw / mag;
    const step = (nrm >= 5 ? 5 : nrm >= 2 ? 2 : 1) * mag;
    const out = [];
    for (let t = Math.ceil(lo / step) * step; t <= hi + 1e-9; t += step) out.push(t);
    return out;
  },
  tickLabel(v) {
    if (Math.abs(v) >= 1000) return `${Math.round(v / 100) / 10}k`;
    return String(Math.round(v * 100) / 100);
  },

  fmt(v, unit) {
    const s = Math.abs(v) >= 100 ? fmtNum(Math.round(v))
      : v.toLocaleString(undefined, { maximumFractionDigits: 2 });
    if (!unit) return s;                                    // documented unitless -> no invented unit
    return unit === "%" ? `${s}%` : `${s} ${unit}`;
  },

  // =======================================================================
  // Canonical level colours — see the note in qcviolin.js. There is no
  // QC-only palette and no preview-only palette.
  //
  // Resolution order for a level:
  //   1. explicit stored colour for that exact level label
  //   2. the deterministic paletteForN() fallback at the ORIGINAL level index
  // The mapping depends only on (field, level index, stored label) — never on
  // which violins are currently displayed.
  // =======================================================================
  levelHex(group, level) {
    const label = group.levels[level];
    const stored = group.colorsMap && group.colorsMap[label];
    if (typeof stored === "string" && /^#[0-9a-f]{6}$/i.test(stored.trim())) return stored.trim();
    const fb = group.fallback && group.fallback[level];
    if (typeof fb === "string" && /^#[0-9a-f]{6}$/i.test(fb)) return fb;
    return "#888888";
  },

  paintForLevel(group, level) {
    const hex = this.levelHex(group, level);
    let rgb = [136, 136, 136];
    if (typeof hexToRgb === "function") { try { rgb = hexToRgb(hex); } catch (_) {} }
    const [r, g, b] = rgb;
    const light = document.body.classList.contains("theme-light");
    const bg = light ? [245, 248, 253] : [24, 28, 40];
    const FA = 0.30, HA = 0.46;
    // Hue is preserved in both themes; only the outline is deepened in light
    // mode when the category colour is too pale to read against the card.
    const lum = (c) => {
      const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
      return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
    };
    const ratio = (a, c) => { const l1 = lum(a), l2 = lum(c);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    let sr = r, sg = g, sb = b;
    if (light && ratio([r, g, b], bg) < 3) {                 // same hue, deepened
      const k = 0.55; sr = Math.round(r * k); sg = Math.round(g * k); sb = Math.round(b * k);
    }
    // Median tick: black or white, whichever contrasts better with the
    // COMPOSITED fill it is drawn on top of.
    const comp = [0, 1, 2].map(i => Math.round(bg[i] + FA * ([r, g, b][i] - bg[i])));
    const median = ratio([255, 255, 255], comp) >= ratio([0, 0, 0], comp)
      ? "rgb(255,255,255)" : "rgb(20,20,20)";
    return {
      fill: `rgba(${r}, ${g}, ${b}, ${FA})`,
      hoverFill: `rgba(${r}, ${g}, ${b}, ${HA})`,            // same hue, more opacity only
      stroke: `rgba(${sr}, ${sg}, ${sb}, 0.95)`,
      iqr: light ? "rgb(120,120,120)" : "rgb(45,45,45)",
      median,
      hex,
    };
  },
};
