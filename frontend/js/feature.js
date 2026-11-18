// PointillViz — shared feature-value abstraction for analytical tools
// (gradient transects, region comparison, future analyses).
//
// A "feature" is anything that can be reduced to a scalar per cell. Five
// kinds are supported, all backed by data the viewer already has loaded
// (or can fetch lazily through the existing gene/obsm caches):
//
//   { kind: "gene",       name: "Cd74" }
//   { kind: "obsm",       matrix: "IFQUANT", channel: "CD4" }
//   { kind: "continuous", field: "cont_total_counts" }       // exact cells.bin field name
//   { kind: "celltype",   level: "T cell" }                  // human-readable level
//   { kind: "niche",      field: "cat_niche_coarse", level: "C03" }
//
// The result is `{ vals: Float32Array(n), has: Uint8Array(n), valid: Uint8Array(n), label, kind }`.
//   vals[i]   raw scalar (log1p NOT applied — callers decide). A gene's is what
//             the dataset stores: a gene transform may have logged it, and `label`
//             names what it is (VIEWER._tagGeneVector).
//   has[i]    1 if the cell is "expressing / present" for binary semantics
//             (used for % expressing curves; for cell types this == binary value)
//   valid[i]  1 if the cell is in the analysis universe (0 for an obsm NaN,
//             and for a gene its section did not measure)
//
// Caching: relies on VIEWER.geneCache and VIEWER.obsmCache. Continuous and
// categorical kinds are zero-copy views into existing `VIEWER.fields` arrays.

(function () {
  if (typeof VIEWER === "undefined") return;

  // An obsm matrix by its display label ("Multi-dimensional"); the feature
  // spec keeps the key.
  const matrixLabel = (meta, name) =>
    (typeof obsmMatrixLabel === "function" ? obsmMatrixLabel(meta, name) : name);

  VIEWER.featureValues = async function (feature) {
    const n = this.meta?.n_cells || 0;
    if (n === 0 || !feature || !feature.kind) return null;

    if (feature.kind === "gene") {
      const g = await this.fetchGene(feature.name);
      if (!g) return null;
      const vals = new Float32Array(n);   // 0 by default for non-expressing cells
      const has  = new Uint8Array(n);
      for (let k = 0; k < g.indices.length; k++) {
        const i = g.indices[k];
        const v = g.values[k];
        if (v > 0) { vals[i] = v; has[i] = 1; }
      }
      const valid = new Uint8Array(n); valid.fill(1);
      // A cell whose section did not measure the gene (sections of different
      // panels) is outside the analysis universe, like an obsm NaN: it has no
      // value, which is not the same as a zero.
      const nm = this.geneUnmeasuredTest(g);
      if (nm) for (let i = 0; i < n; i++) if (nm(i)) valid[i] = 0;
      return { vals, has, valid, label: g.valueLabel || g.name, kind: "gene" };
    }

    if (feature.kind === "obsm") {
      const got = await this.fetchObsmChannel(feature.matrix, feature.channel);
      if (!got) return null;
      const src = got.vals;
      const vals  = new Float32Array(n);
      const has   = new Uint8Array(n);
      const valid = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const v = src[i];
        if (Number.isFinite(v)) {
          valid[i] = 1;
          vals[i] = v;
          if (v > 0) has[i] = 1;   // z-score > 0 → "positively expressed"
        }
      }
      return { vals, has, valid, label: `${matrixLabel(this.meta, feature.matrix)}:${feature.channel}`, kind: "obsm" };
    }

    if (feature.kind === "continuous") {
      const src = this.fields?.[feature.field];
      if (!src) return null;
      const vals = new Float32Array(n);
      const has  = new Uint8Array(n);
      const valid = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        const v = src[i];
        if (Number.isFinite(v)) {
          valid[i] = 1;
          vals[i] = v;
          if (v > 0) has[i] = 1;
        }
      }
      // friendly label (drop the cont_ prefix)
      const meta = (this.meta.extra_continuous || []).find(c => c.name === feature.field);
      const label = meta?.source_obs || feature.field;
      return { vals, has, valid, label, kind: "continuous" };
    }

    if (feature.kind === "celltype") {
      if (!this.meta.cell_types || !this.fields?.cell_type_idx) return null;
      const levelIdx = this.meta.cell_types.indexOf(feature.level);
      if (levelIdx < 0) return null;
      const arr = this.fields.cell_type_idx;
      const vals  = new Float32Array(n);
      const has   = new Uint8Array(n);
      const valid = new Uint8Array(n);
      const missing = this.meta.cell_type_missing_idx ?? 255;
      for (let i = 0; i < n; i++) {
        if (arr[i] === missing) continue;
        valid[i] = 1;
        if (arr[i] === levelIdx) { vals[i] = 1; has[i] = 1; }
      }
      return { vals, has, valid, label: feature.level, kind: "celltype" };
    }

    if (feature.kind === "niche") {
      const cat = (this.meta.extra_categorical || []).find(c => c.name === feature.field);
      const src = this.fields?.[feature.field];
      if (!cat || !src) return null;
      const levelIdx = cat.levels.indexOf(feature.level);
      if (levelIdx < 0) return null;
      const missing = cat.missing_idx ?? 255;
      const vals  = new Float32Array(n);
      const has   = new Uint8Array(n);
      const valid = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        if (src[i] === missing) continue;
        valid[i] = 1;
        if (src[i] === levelIdx) { vals[i] = 1; has[i] = 1; }
      }
      return { vals, has, valid, label: feature.level, kind: "niche" };
    }

    return null;
  };

  // Enumerate every feature that can be plotted/compared in this dataset.
  // Returns an array of { group, kind, label, value } where `value` is the
  // feature spec consumed by featureValues(). UI builds picker menus from this.
  VIEWER.featureCatalog = function () {
    const out = [];
    const m = this.meta || {};

    // Cell types
    if (m.cell_types?.length) {
      for (const lvl of m.cell_types) {
        out.push({
          group: "Cell types",
          kind: "celltype",
          label: lvl,
          value: { kind: "celltype", level: lvl },
        });
      }
    }

    // Niches — one entry per niche level per niche field
    const niches = (m.extra_categorical || []).filter(c => c.is_niche);
    for (const cat of niches) {
      for (const lvl of cat.levels) {
        out.push({
          group: `Niches · ${cat.source_obs}`,
          kind: "niche",
          label: lvl,
          value: { kind: "niche", field: cat.name, level: lvl },
        });
      }
    }

    // Genes — only top-200-by-nnz pre-listed; gene picker UI typically uses
    // its own search box that scans the full geneIndex
    if (this.geneIndex && this.geneIndex.genes) {
      const idx = this.geneIndex;
      const top = idx.genes
        .map((g, i) => ({ g, nnz: idx.nnz[i] }))
        .sort((a, b) => b.nnz - a.nnz).slice(0, 200);
      for (const o of top) {
        out.push({
          group: "Genes",
          kind: "gene",
          label: o.g,
          value: { kind: "gene", name: o.g },
        });
      }
    }

    // Obsm channels
    for (const [matName, idx] of this.obsmIndices) {
      for (const ch of idx.channels) {
        out.push({
          group: `Obsm · ${matrixLabel(m, matName)}`,
          kind: "obsm",
          label: ch,
          value: { kind: "obsm", matrix: matName, channel: ch },
        });
      }
    }

    // Continuous obs columns
    for (const c of (m.extra_continuous || [])) {
      out.push({
        group: "Continuous",
        kind: "continuous",
        label: c.source_obs,
        value: { kind: "continuous", field: c.name },
      });
    }

    return out;
  };
})();
