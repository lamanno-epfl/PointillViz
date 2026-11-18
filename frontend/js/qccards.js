// PointillViz — Sample Quality Control summary cards.
//
// The cards under the QC title. Three separate layers:
//   QCCARDS_REGISTRY   declarative candidate definitions (no DOM, no rendering)
//   selectQCCards()    pure deterministic selector -> ordered card descriptors
//   QCCARDS.mount()    renderer, which contains NO candidate-selection logic
//
// Selection model: at most six cards, built as
//   leading (Total Cells, gene total) + flexible (by priority) + trailing
//   (Median Genes / Cell, median measurement depth).
// A missing leading or trailing card frees its slot for another flexible
// candidate. Nothing is invented to fill a slot; an unavailable candidate is
// simply absent.
//
// Everything scientific comes from data that already exists: meta.json +
// cells.bin for structure/counts and qc.json's own metric registry (label,
// unit, provenance, availability) for the derived aggregates.

const QC_MAX_CARDS = 6;

// ---------------------------------------------------------------------------
// Helpers shared by predicates
// ---------------------------------------------------------------------------
const _qcFinite = (v) => typeof v === "number" && Number.isFinite(v);
const _qcCount = (v) => _qcFinite(v) && v >= 0 && Number.isInteger(v);
// A qc.json metric is usable only when the BACKEND marked it available; that
// flag already encodes count-provenance (transcripts require a count-like
// source) so normalized/log expression can never reach a card.
const _qcMetric = (ctx, id) => {
  const m = (ctx.qc && ctx.qc.metrics && ctx.qc.metrics[id]) || null;
  if (!m || !((m.availability || {}).available)) return null;
  const v = (m.stats || {}).median;
  return _qcFinite(v) && v >= 0 ? { median: v, unit: m.unit || "", entry: m } : null;
};
// A structure entry is valid when it has >=2 populated groups. Canonical kinds
// (cell types, niches, sections, samples, conditions, batches, clusters) are
// NEVER rejected by the identifier heuristic — five explicit cell types across
// ten cells is still meaningful. Only unrecognized "other" fields are screened.
const _qcStruct = (ctx, key) => {
  const s = ctx.structures && ctx.structures[key];
  if (!s || !_qcCount(s.populated) || s.populated < 2) return null;
  return s;
};

// ---------------------------------------------------------------------------
// Registry — card type is `leading` | `flexible` | `trailing`.
// ---------------------------------------------------------------------------
const QCCARDS_REGISTRY = [
  // ================= LEADING =================
  {
    id: "total_cells", type: "leading", order: 1,
    label: "Total Cells", unit: "cells", provenance: "meta.n_cells (canonical dataset total)",
    isAvailable: (c) => c.meta && c.meta.n_cells != null,
    getValue: (c) => c.meta.n_cells,
    isValid: (v) => _qcCount(v),
    formatValue: (v) => fmtCells(v),
  },
  // Gene total: one card, most accurate label first. Panel status comes only
  // from an explicit declaration, never from gene count or provenance prose.
  {
    id: "gene_panel", type: "leading", order: 2, exclusionGroup: "gene_total",
    label: "Gene Panel", unit: "genes",
    provenance: "explicit targeted-panel declaration in meta/schema_input",
    isAvailable: (c) => {
      const g = (c.meta && c.meta.genes) || {};
      const si = ((c.meta || {}).schema_input || {}).genes || {};
      const flag = g.targeted_panel ?? g.panel ?? si.targeted_panel ?? si.panel;
      return flag === true && _qcCount(g.n_genes);
    },
    getValue: (c) => c.meta.genes.n_genes,
    isValid: (v) => _qcCount(v) && v > 0,
    formatValue: (v) => fmtNum(v),
  },
  {
    id: "detected_genes", type: "leading", order: 2, exclusionGroup: "gene_total",
    label: "Detected Genes", unit: "genes",
    provenance: "explicit meta.genes.n_detected",
    isAvailable: (c) => _qcCount(((c.meta || {}).genes || {}).n_detected),
    getValue: (c) => c.meta.genes.n_detected,
    isValid: (v) => _qcCount(v) && v > 0,
    formatValue: (v) => fmtNum(v),
  },
  {
    id: "total_genes", type: "leading", order: 2, exclusionGroup: "gene_total",
    label: "Total Genes", unit: "genes",
    provenance: "meta.genes.n_genes (complete analyzed gene set)",
    isAvailable: (c) => _qcCount(((c.meta || {}).genes || {}).n_genes),
    getValue: (c) => c.meta.genes.n_genes,
    isValid: (v) => _qcCount(v) && v > 0,
    formatValue: (v) => fmtNum(v),
  },

  // ================= FLEXIBLE (priority 1..20) =================
  ...[
    ["struct_cell_types", "cell_types", "Cell Types", 1],
    ["struct_niches",     "niches",     "Niches",     2],
    ["struct_sections",   "sections",   "Sections",   3],
    ["struct_samples",    "samples",    "Samples",    4],
    ["struct_conditions", "conditions", "Conditions", 5],
    ["struct_batches",    "batches",    "Batches",    6],
    ["struct_clusters",   "clusters",   "Clusters",   7],
  ].map(([id, key, label, flexPriority]) => ({
    id, type: "flexible", flexPriority, label, unit: "",
    provenance: `populated group count for ${key}`,
    isAvailable: (c) => !!_qcStruct(c, key),
    getValue: (c) => _qcStruct(c, key).populated,
    isValid: (v) => _qcCount(v) && v >= 2,
    formatValue: (v) => fmtNum(v),
    // Niches optionally name the resolution used (never summed across them).
    formatContext: (v, c) => (key === "niches" ? (_qcStruct(c, key).resolution || null) : null),
  })),
  // 8. other explicitly meaningful categorical annotations
  {
    id: "struct_other", type: "flexible", flexPriority: 8, unit: "",
    label: "Annotation", provenance: "populated group count for a named categorical annotation",
    isAvailable: (c) => !!((c.structures || {}).other),
    getValue: (c) => c.structures.other.populated,
    isValid: (v) => _qcCount(v) && v >= 2,
    formatValue: (v) => fmtNum(v),
    getLabel: (c) => c.structures.other.label,
  },
  // 9..20 QC / spatial metrics — each needs an explicit source, unit and value.
  {
    id: "median_mito_pct", type: "flexible", flexPriority: 9,
    label: "Median Mitochondrial", unit: "%", provenance: "qc.json metrics.mito_pct.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "mito_pct"),
    getValue: (c) => _qcMetric(c, "mito_pct").median,
    isValid: (v) => _qcFinite(v) && v >= 0 && v <= 100,
    formatValue: (v) => `${Math.round(v * 10) / 10}%`,
  },
  {
    id: "median_cell_area", type: "flexible", flexPriority: 10,
    label: "Median Cell Area", unit: "µm²",
    provenance: "qc.json metrics.cell_area.stats.median (imported per-cell area)",
    isAvailable: (c) => !!_qcMetric(c, "cell_area"),
    getValue: (c) => _qcMetric(c, "cell_area").median,
    isValid: (v) => _qcFinite(v) && v > 0,
    formatValue: (v, c) => `${fmtNum(Math.round(v * 10) / 10)} ${(_qcMetric(c, "cell_area").unit || "µm²")}`,
  },
  {
    id: "cell_density", type: "flexible", flexPriority: 11,
    label: "Cell Density", unit: "cells/mm²", provenance: "explicit qc.spatial.cell_density",
    isAvailable: (c) => _qcFinite((((c.qc || {}).spatial) || {}).cell_density),
    getValue: (c) => c.qc.spatial.cell_density,
    isValid: (v) => _qcFinite(v) && v > 0,
    formatValue: (v) => `${fmtNum(Math.round(v))} cells/mm²`,
  },
  {
    id: "tissue_area", type: "flexible", flexPriority: 12,
    label: "Tissue Area", unit: "mm²", provenance: "explicit qc.spatial.tissue_area_mm2",
    isAvailable: (c) => _qcFinite((((c.qc || {}).spatial) || {}).tissue_area_mm2),
    getValue: (c) => c.qc.spatial.tissue_area_mm2,
    isValid: (v) => _qcFinite(v) && v > 0,
    formatValue: (v) => `${fmtNum(Math.round(v * 100) / 100)} mm²`,
  },
  {
    id: "spatial_resolution", type: "flexible", flexPriority: 13,
    label: "Spatial Resolution", unit: "µm", provenance: "explicit assay/dataset resolution metadata",
    isAvailable: (c) => _qcFinite((((c.meta || {}).spatial) || {}).resolution_um),
    getValue: (c) => c.meta.spatial.resolution_um,
    isValid: (v) => _qcFinite(v) && v > 0,
    formatValue: (v) => `${Math.round(v * 100) / 100} µm`,
  },
  {
    id: "median_nucleus_area", type: "flexible", flexPriority: 14,
    label: "Median Nucleus Area", unit: "µm²", provenance: "qc.json metrics.nucleus_area.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "nucleus_area"),
    getValue: (c) => _qcMetric(c, "nucleus_area").median,
    isValid: (v) => _qcFinite(v) && v > 0,
    formatValue: (v, c) => `${fmtNum(Math.round(v * 10) / 10)} ${(_qcMetric(c, "nucleus_area").unit || "µm²")}`,
  },
  {
    id: "filtered_cells", type: "flexible", flexPriority: 15,
    label: "Filtered Cells", unit: "cells",
    // Percentage only from the explicit PRE-filter total; the post-filter count
    // is never used as its own denominator.
    provenance: "qc.filtering.n_filtered with qc.filtering.n_before as denominator",
    isAvailable: (c) => {
      const f = ((c.qc || {}).filtering) || {};
      return _qcCount(f.n_filtered) || _qcFinite(f.pct_filtered);
    },
    getValue: (c) => {
      const f = c.qc.filtering || {};
      const n = _qcCount(f.n_filtered) ? f.n_filtered : null;
      let pct = _qcFinite(f.pct_filtered) ? f.pct_filtered : null;
      if (pct == null && n != null && _qcCount(f.n_before) && f.n_before > 0) pct = (n / f.n_before) * 100;
      return { n, pct };
    },
    isValid: (v) => !!v && ((_qcCount(v.n) && v.n >= 0) || (_qcFinite(v.pct) && v.pct >= 0 && v.pct <= 100)),
    formatValue: (v) => {
      const n = _qcCount(v.n) ? fmtNum(v.n) : null;
      const p = _qcFinite(v.pct) ? `${Math.round(v.pct * 10) / 10}%` : null;
      return (n && p) ? `${n} (${p})` : (n || p);
    },
  },
  {
    id: "doublet_rate", type: "flexible", flexPriority: 16,
    label: "Doublet Rate", unit: "%", provenance: "explicit qc.doublet_rate aggregate",
    isAvailable: (c) => _qcFinite((c.qc || {}).doublet_rate),
    getValue: (c) => c.qc.doublet_rate,
    isValid: (v) => _qcFinite(v) && v >= 0 && v <= 100,
    formatValue: (v) => `${Math.round(v * 10) / 10}%`,
  },
  {
    id: "ambient_rna_pct", type: "flexible", flexPriority: 17,
    label: "Ambient RNA", unit: "%", provenance: "explicit qc.ambient_rna_pct aggregate",
    isAvailable: (c) => _qcFinite((c.qc || {}).ambient_rna_pct),
    getValue: (c) => c.qc.ambient_rna_pct,
    isValid: (v) => _qcFinite(v) && v >= 0 && v <= 100,
    formatValue: (v) => `${Math.round(v * 10) / 10}%`,
  },
  {
    id: "ribosomal_pct", type: "flexible", flexPriority: 18,
    label: "Median Ribosomal", unit: "%", provenance: "qc.json metrics.ribo_pct.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "ribo_pct"),
    getValue: (c) => _qcMetric(c, "ribo_pct").median,
    isValid: (v) => _qcFinite(v) && v >= 0 && v <= 100,
    formatValue: (v) => `${Math.round(v * 10) / 10}%`,
  },
  {
    id: "hemoglobin_pct", type: "flexible", flexPriority: 19,
    label: "Median Hemoglobin", unit: "%", provenance: "qc.json metrics.hb_pct.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "hb_pct"),
    getValue: (c) => _qcMetric(c, "hb_pct").median,
    isValid: (v) => _qcFinite(v) && v >= 0 && v <= 100,
    formatValue: (v) => `${Math.round(v * 10) / 10}%`,
  },

  // ================= TRAILING =================
  {
    id: "median_genes_per_cell", type: "trailing", order: 1,
    label: "Median Genes / Cell", unit: "genes",
    provenance: "qc.json metrics.genes_per_cell.stats.median (gene-panel derived)",
    isAvailable: (c) => !!_qcMetric(c, "genes_per_cell"),
    getValue: (c) => _qcMetric(c, "genes_per_cell").median,
    isValid: (v) => _qcFinite(v) && v >= 0,
    formatValue: (v) => fmtNum(Math.round(v * 10) / 10),
  },
  // Measurement depth: one card only, label matching the actual source.
  {
    id: "median_transcripts_per_cell", type: "trailing", order: 2, exclusionGroup: "depth",
    label: "Median Transcripts / Cell", unit: "transcripts",
    provenance: "qc.json metrics.transcripts_per_cell.stats.median (count-like verified)",
    isAvailable: (c) => !!_qcMetric(c, "transcripts_per_cell") && c.qc.counts_like === true,
    getValue: (c) => _qcMetric(c, "transcripts_per_cell").median,
    isValid: (v) => _qcFinite(v) && v >= 0,
    formatValue: (v) => fmtNum(Math.round(v * 10) / 10),
  },
  {
    id: "median_umis_per_cell", type: "trailing", order: 2, exclusionGroup: "depth",
    label: "Median UMIs / Cell", unit: "UMIs", provenance: "qc.json metrics.umis_per_cell.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "umis_per_cell"),
    getValue: (c) => _qcMetric(c, "umis_per_cell").median,
    isValid: (v) => _qcFinite(v) && v >= 0,
    formatValue: (v) => fmtNum(Math.round(v * 10) / 10),
  },
  {
    id: "median_counts_per_cell", type: "trailing", order: 2, exclusionGroup: "depth",
    label: "Median Counts / Cell", unit: "counts", provenance: "qc.json metrics.counts_per_cell.stats.median",
    isAvailable: (c) => !!_qcMetric(c, "counts_per_cell"),
    getValue: (c) => _qcMetric(c, "counts_per_cell").median,
    isValid: (v) => _qcFinite(v) && v >= 0,
    formatValue: (v) => fmtNum(Math.round(v * 10) / 10),
  },
];

// ---------------------------------------------------------------------------
// Deterministic selector — pure, no DOM, no async, no global state.
//   finalCards = leading + middle + trailing, capped at six.
// ---------------------------------------------------------------------------
function selectQCCards(context, registry) {
  const reg = registry || QCCARDS_REGISTRY;
  const rejected = [];

  const evaluate = (e) => {
    let avail = false;
    try { avail = !!e.isAvailable(context); } catch (_) { avail = false; }
    if (!avail) { rejected.push({ id: e.id, reason: "source unavailable" }); return null; }
    let value;
    try { value = e.getValue(context); } catch (_) { rejected.push({ id: e.id, reason: "value threw" }); return null; }
    let ok = false;
    try { ok = !!e.isValid(value, context); } catch (_) { ok = false; }
    if (!ok) { rejected.push({ id: e.id, reason: "value invalid" }); return null; }
    return { e, value };
  };

  // Sorted before selection so the outcome never depends on registry array
  // order or on context property order.
  const pool = (type) => reg.filter(e => e.type === type);
  const usedGroups = new Set(), usedIds = new Set();
  const take = (cands) => {
    for (const e of cands) {
      if (usedIds.has(e.id)) continue;
      if (e.exclusionGroup && usedGroups.has(e.exclusionGroup)) { rejected.push({ id: e.id, reason: `exclusion group ${e.exclusionGroup} already filled` }); continue; }
      const got = evaluate(e);
      if (!got) continue;
      usedIds.add(e.id);
      if (e.exclusionGroup) usedGroups.add(e.exclusionGroup);
      return got;
    }
    return null;
  };

  // leading: one Total Cells, one gene total (best label first)
  const leading = [];
  for (const ord of [1, 2]) {
    const got = take(pool("leading").filter(e => e.order === ord));
    if (got) leading.push(got);
  }
  // trailing: Median Genes / Cell, then one measurement-depth metric
  const trailing = [];
  for (const ord of [1, 2]) {
    const got = take(pool("trailing").filter(e => e.order === ord));
    if (got) trailing.push(got);
  }
  // middle: highest-priority flexible candidates for whatever slots remain
  const slots = Math.max(0, QC_MAX_CARDS - leading.length - trailing.length);
  const flex = pool("flexible").slice().sort((a, b) =>
    a.flexPriority - b.flexPriority || String(a.id).localeCompare(String(b.id)));
  const middle = [];
  for (const e of flex) {
    if (middle.length >= slots) { rejected.push({ id: e.id, reason: "no middle slot left" }); continue; }
    if (usedIds.has(e.id)) continue;
    if (e.exclusionGroup && usedGroups.has(e.exclusionGroup)) continue;
    const got = evaluate(e);
    if (!got) continue;
    usedIds.add(e.id);
    if (e.exclusionGroup) usedGroups.add(e.exclusionGroup);
    middle.push(got);
  }

  const cards = [...leading, ...middle, ...trailing]
    .slice(0, QC_MAX_CARDS)
    .map(x => {
      let text = null;
      try { text = x.e.formatValue(x.value, context); } catch (_) { text = null; }
      let label = x.e.label;
      if (typeof x.e.getLabel === "function") { try { label = x.e.getLabel(context) || label; } catch (_) {} }
      return {
        id: x.e.id, type: x.e.type, label, unit: x.e.unit, provenance: x.e.provenance,
        value: x.value, display: text,
        context: x.e.formatContext ? x.e.formatContext(x.value, context) : null,
      };
    })
    // Last gate: a descriptor that cannot render a finite string never ships.
    .filter(c => typeof c.display === "string" && c.display.length > 0 &&
                 !/NaN|Infinity|undefined|null|N\/A/i.test(c.display));

  return { cards, rejected };
}

// ---------------------------------------------------------------------------
// Renderer — receives an already-selected ordered list; no science here.
// ---------------------------------------------------------------------------
const QCCARDS = {
  _token: 0,
  el: null,

  async mount(host, qc, datasetName, meta) {
    this._token++;
    const token = this._token;
    if (!host) return null;
    host.innerHTML = "";
    this.el = host;
    let m = meta;
    try {
      if (!m && datasetName) m = await apiGET(`/datasets/${encodeURIComponent(datasetName)}/meta.json`);
    } catch (_) { m = null; }
    if (token !== this._token) return null;               // dataset switched
    const structures = await this._structures(m, datasetName, token);
    if (token !== this._token) return null;
    const res = selectQCCards({ meta: m, qc, structures });
    this.render(host, res.cards);
    return res;
  },

  destroy() {
    this._token++;
    if (this.el) this.el.innerHTML = "";
    this.el = null;
  },

  render(host, cards) {
    if (!host) return;
    if (!cards || !cards.length) { host.innerHTML = ""; return; }
    host.className = "qc-sumgrid";
    host.setAttribute("data-count", String(cards.length));
    host.innerHTML = cards.map(c => `
      <div class="qc-sumcard" role="group" aria-label="${escapeHtml(c.label)}: ${escapeHtml(c.display)}">
        <span class="qc-sumval">${escapeHtml(c.display)}</span>
        <span class="qc-sumlbl">${escapeHtml(c.label)}</span>
        ${c.context ? `<span class="qc-sumctx">${escapeHtml(c.context)}</span>` : ""}
      </div>`).join("");
  },

  // Populated-group counts, decoded from cells.bin in ONE pass (no per-cell
  // objects). cells.bin is already fetched by the violin card, so this read is
  // served from the HTTP cache. Declared label lists are never used as counts.
  //
  // Canonical kinds are classified by the field's ORIGINAL obs name. They are
  // exempt from the identifier heuristic (5 explicit cell types over 10 cells
  // is still meaningful); only unrecognized "other" fields are screened for
  // identifier-like cardinality.
  async _structures(meta, name, token) {
    const out = {};
    if (!meta) return out;
    const secs = meta.sections || [];
    if (secs.length >= 2) out.sections = { populated: secs.length };
    const layout = meta.record_layout || [], stride = meta.record_size | 0, n = meta.n_cells | 0;
    const cats = layout.filter(c => c.role === "categorical" &&
                                    (c.dtype === "u8" || c.dtype === "u16"));
    if (!n || !stride || !cats.length) return out;
    let dv = null;
    try {
      const buf = await fetchSharedBuffer(`/datasets/${encodeURIComponent(name)}/cells.bin`);   // (the violin's copy, util.js)
      if (token !== this._token) return out;
      if (buf.byteLength >= n * stride) dv = new DataView(buf);   // length must match n_cells
    } catch (_) { return out; }
    if (!dv) return out;

    const niches = [];
    for (const c of cats) {
      const ec = (meta.extra_categorical || []).find(x => x.name === c.name) || {};
      const levels = c.name === "cell_type_idx" ? (meta.cell_types || []) : (ec.levels || []);
      if (!levels.length) continue;
      // A >254-level column is u16, so it must be read 2 bytes wide and its
      // sentinel is 65535 rather than 255 — at which point 255 names a REAL
      // level. Take both from the descriptor instead of assuming either.
      const wide = c.dtype === "u16";
      const miss = c.name === "cell_type_idx"
        ? (meta.cell_type_missing_idx ?? ec.missing_idx ?? (wide ? 65535 : 255))
        : (ec.missing_idx ?? (wide ? 65535 : 255));
      const seen = new Uint8Array(levels.length);
      let pop = 0;
      for (let i = 0; i < n; i++) {
        const off = i * stride + c.offset;
        const v = wide ? dv.getUint16(off, true) : dv.getUint8(off);
        if (v === miss || v >= levels.length) continue;  // 0 is a real level
        if (!seen[v]) { seen[v] = 1; pop++; }
      }
      if (pop < 1) continue;                              // declared-but-empty levels ignored
      const rawName = c.name === "cell_type_idx" ? "cell_type" : (ec.source_obs || c.name);
      const src = String(rawName).toLowerCase();
      const put = (key, extra) => {
        const prev = out[key];
        if (!prev || pop > prev.populated) out[key] = { populated: pop, field: c.name, ...(extra || {}) };
      };
      if (/(^|_)niche/.test(src)) { niches.push({ src, pop, field: c.name }); continue; }
      if (/cell_?type|celltype/.test(src)) put("cell_types");
      else if (/(^|_)sample/.test(src)) put("samples");
      else if (/(^|_)(condition|treatment|genotype)/.test(src)) put("conditions");
      else if (/(^|_)batch/.test(src)) put("batches");
      else if (/cluster|leiden/.test(src)) put("clusters");
      else if (/(^|_)section/.test(src)) put("sections");
      else {
        // Unrecognized but named annotation: usable only when it is not
        // identifier-like and has >= 2 populated groups.
        if (pop >= 2 && pop < n * 0.5 && !/(^|_)(id|index|barcode|file|path|x|y|z)$/.test(src)) {
          const label = String(rawName).replace(/_/g, " ").replace(/^\w/, m => m.toUpperCase());
          if (!out.other || pop > out.other.populated) out.other = { populated: pop, field: c.name, label };
        }
      }
    }
    // One primary Niches card: coarse > medium > fine > first declared.
    if (niches.length) {
      const rank = (o) => /coarse/.test(o.src) ? 0 : /medium/.test(o.src) ? 1 : /fine/.test(o.src) ? 2 : 3;
      niches.sort((a, b) => rank(a) - rank(b) || String(a.field).localeCompare(String(b.field)));
      const pick = niches[0];
      const res = (pick.src.match(/coarse|medium|fine/) || [])[0] || null;
      out.niches = { populated: pick.pop, field: pick.field, resolution: res };
    }
    return out;
  },
};
