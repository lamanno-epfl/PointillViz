// Shared AnnData preview rendering — pure, DOM-free string builders used by
// BOTH Sample Quality Control → AnnData Contents (qcadatamodel.js) and the
// upload wizard's AnnData preview (wizardAdataPreview.js), so the two can
// never drift into two formats for the same data: numbers, dtypes, matrix
// dimensions, sparse state, row/column labels, bounded-preview notes and
// .uns value types all come from here.
//
// Every function takes a backend response from backend/adata_model.py
// (get_preview / get_wizard_preview) and returns an HTML string. Anything
// file-derived goes through escapeHtml (wizard.js, global) before markup is
// added. Callers pass the title markup (already escaped) and, for QC, the
// "Calculate statistics" cell — the only QC-specific piece of these views.
//
// Number formatting: a count/dimension/frequency is a whole number (fmtInt);
// a measurement keeps its decimals (fmtFloat); fmtByDtype decides between the
// two from the backend dtype string and passes anything that is not a number
// (labels, null, text) through untouched.

const ADATA_PREVIEW = {
  // "1234567" -> "1'234'567": a "'" before every group of 3 digits counted
  // from the right, skipping the very first group.
  fmtGroupDigits(digits) {
    return digits.replace(/\B(?=(\d{3})+(?!\d))/g, "'");
  },

  // A count / dimension / frequency — always a whole number, never
  // decimals, even if it arrives as e.g. 1234567.0.
  fmtInt(n) {
    if (typeof n !== "number" || !Number.isFinite(n)) return n == null ? n : String(n);
    const neg = n < 0;
    return (neg ? "-" : "") + this.fmtGroupDigits(String(Math.round(Math.abs(n))));
  },

  // A measurement — keeps its decimal places (rounded to exactly `digits`
  // when given, otherwise its own natural JS precision), grouping only the
  // integer part. A float value that HAPPENS to be whole still gets ".0"
  // forced on — never left to collapse to a bare integer-looking count.
  fmtFloat(n, digits) {
    if (typeof n !== "number" || !Number.isFinite(n)) return n == null ? n : String(n);
    const neg = n < 0;
    const abs = Math.abs(n);
    let str = typeof digits === "number" ? abs.toFixed(digits) : String(abs);
    if (str.indexOf(".") === -1) str += ".0";
    const dot = str.indexOf(".");
    const intPart = str.slice(0, dot);
    const fracPart = str.slice(dot);   // keeps the "."
    return (neg ? "-" : "") + this.fmtGroupDigits(intPart) + fracPart;
  },

  // Maps a backend dtype STRING to fmtInt vs fmtFloat — the one place that
  // pattern lives. Non-numbers pass through completely unchanged.
  fmtByDtype(n, dtype) {
    if (typeof n !== "number" || !Number.isFinite(n)) return n;
    return /^(u?int|bool)/i.test(String(dtype || "")) ? this.fmtInt(n) : this.fmtFloat(n);
  },

  statRow(label, value) {
    return value == null ? "" :
      `<span><b>${escapeHtml(String(value))}</b><i>${escapeHtml(label)}</i></span>`;
  },

  // An obs/var column: dtype (+ the structural category count of a
  // categorical column — read from HDF5 headers, not a scan), then the
  // bounded head with its row labels. Missing/distinct/min/max/mean are
  // deliberately absent: a preview never reads the full column.
  // `is_numeric` (numeric AND NOT categorical-like) decides whether a value
  // is formatted as a number at all.
  columnHtml(d, { titleHtml, extraStatsHtml = "" }) {
    const hasCardinality = d.cardinality != null;
    const stats = [
      this.statRow("dtype", d.dtype),
      hasCardinality ? this.statRow("distinct", this.fmtInt(d.cardinality)) : "",
      extraStatsHtml,
    ].join("");
    const rows = d.head.map((v, i) =>
      `<tr><th>${escapeHtml(d.head_row_labels[i])}</th><td>${
        v == null ? "—" : escapeHtml(String(d.is_numeric ? this.fmtByDtype(v, d.dtype) : v))}</td></tr>`
    ).join("");
    return `
      <div class="adm-preview-head">
        <span class="adm-preview-title">${titleHtml}</span>
        <span class="adm-preview-sub">${this.fmtInt(d.n_total)} rows</span>
      </div>
      <div class="adm-stat-grid">${stats}</div>
      <p class="adm-section-title">Preview</p>
      <table class="adm-preview-table"><tbody>${rows}</tbody></table>
      ${d.head.length < d.n_total ? `<p class="adm-preview-note">showing ${this.fmtInt(d.head.length)} of ${this.fmtInt(d.n_total)}</p>` : ""}`;
  },

  // X / layers / raw.X / obsm: shape · dtype · sparse · nnz, then the bounded
  // head (row and column labels). Higher-dimensional entries carry no 2-D
  // sample — shape/dtype and the backend's note only.
  matrixHtml(d, { titleHtml, extraStatsHtml = "" }) {
    const shapeStr = (d.shape || []).map(v => this.fmtInt(v)).join(" × ");
    if (!d.sample) {
      return `
        <div class="adm-preview-head">
          <span class="adm-preview-title">${titleHtml}</span>
          <span class="adm-preview-sub">${shapeStr} · ${escapeHtml(d.dtype)}</span>
        </div>
        <p class="adm-preview-note">${escapeHtml(d.note || "preview not available for this shape")}</p>`;
    }
    const cols = d.sample.col_labels;
    const head = `<tr><th></th>${cols.map(c => `<th>${escapeHtml(c)}</th>`).join("")}</tr>`;
    const rows = d.sample.values.map((row, i) =>
      `<tr><th>${escapeHtml(d.sample.row_labels[i])}</th>${row.map(v =>
        `<td>${v == null ? "—" : escapeHtml(String(this.fmtByDtype(v, d.dtype)))}</td>`).join("")}</tr>`
    ).join("");
    const note = (d.clipped.rows || d.clipped.cols)
      ? `<p class="adm-preview-note">showing ${this.fmtInt(d.sample.row_labels.length)} × ${this.fmtInt(d.sample.col_labels.length)}
          of ${shapeStr}</p>` : "";
    return `
      <div class="adm-preview-head">
        <span class="adm-preview-title">${titleHtml}</span>
        <span class="adm-preview-sub">${shapeStr} · ${escapeHtml(d.dtype)}${d.sparse ? " · sparse" : ""}${
          d.nnz != null ? ` · ${this.fmtInt(d.nnz)} nnz` : ""}</span>
      </div>
      ${extraStatsHtml ? `<div class="adm-stat-grid">${extraStatsHtml}</div>` : ""}
      <p class="adm-section-title">Preview</p>
      <table class="adm-preview-table adm-preview-matrix"><thead>${head}</thead><tbody>${rows}</tbody></table>
      ${note}`;
  },

  // A .uns entry: scalar value, bounded list sample, dict keys, or an
  // array's shape/dtype — a uns list's items have no dtype PointillViz can
  // trust, so only n_items (a structural count) is formatted.
  unsHtml(d, { titleHtml }) {
    const title = `<div class="adm-preview-head"><span class="adm-preview-title">${titleHtml}</span>
                    <span class="adm-preview-sub">${escapeHtml(d.kind)}</span></div>`;
    if (d.kind === "scalar") {
      return `${title}<p class="adm-preview-scalar">${escapeHtml(String(d.preview))}</p>`;
    }
    if (d.kind === "list") {
      const items = (d.preview.items || []).map(v => escapeHtml(String(v))).join(", ");
      return `${title}<p class="adm-preview-scalar">${items}</p>
              <p class="adm-preview-note">${this.fmtInt(d.preview.n_items)} items total</p>`;
    }
    if (d.kind === "dict") {
      const keys = (d.preview.keys || []).map(k => `<span class="adm-chip">${escapeHtml(k)}</span>`).join(" ");
      return `${title}<div class="adm-chips">${keys}</div>
              <p class="adm-preview-note">${this.fmtInt(d.preview.n_keys)} keys total</p>`;
    }
    // array | other
    const shape = d.preview.shape ? d.preview.shape.map(v => this.fmtInt(v)).join("×") : null;
    return `${title}<p class="adm-preview-note">value not shown (preview reserved for tables/matrices
            in this version)${shape ? ` — shape ${shape}, ${escapeHtml(d.preview.dtype || "")}` : ""}</p>`;
  },

  // obs_names / var_names: the total count and the first labels only.
  indexHtml(d, { titleHtml }) {
    const rows = d.head.map((v, i) => `<tr><th>${this.fmtInt(i)}</th><td>${escapeHtml(String(v))}</td></tr>`).join("");
    return `
      <div class="adm-preview-head">
        <span class="adm-preview-title">${titleHtml}</span>
        <span class="adm-preview-sub">${this.fmtInt(d.n_total)} rows</span>
      </div>
      <div class="adm-stat-grid">${this.statRow("dtype", d.dtype)}</div>
      <p class="adm-section-title">Preview</p>
      <table class="adm-preview-table"><tbody>${rows}</tbody></table>
      ${d.head.length < d.n_total ? `<p class="adm-preview-note">showing ${this.fmtInt(d.head.length)} of ${this.fmtInt(d.n_total)}</p>` : ""}`;
  },

  // Header-only structure (varm/obsp/varp from the backend; images /
  // segmentation sources from the analysis) — clearly NOT a data sample.
  // `facts` is [[label, value], …]; values are formatted by the caller.
  structureHtml({ titleHtml, subHtml = "", facts = [], note }) {
    const grid = facts.filter(([, v]) => v != null && v !== "").map(([l, v]) => this.statRow(l, v)).join("");
    return `
      <div class="adm-preview-head">
        <span class="adm-preview-title">${titleHtml}</span>
        ${subHtml ? `<span class="adm-preview-sub">${subHtml}</span>` : ""}
      </div>
      ${grid ? `<div class="adm-stat-grid">${grid}</div>` : ""}
      <p class="adm-preview-note">${escapeHtml(note || "Structural metadata only — no data sample is shown for this entry.")}</p>`;
  },
};
