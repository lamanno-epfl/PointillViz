// PointillViz — the colour scale every pathway map is drawn with: the Pathways
// tab, the Pathway Gallery and the pathway report. A viewing setting only: no
// score is recomputed for it.
//
//   "auto" (default)   each map stretched to its own 99th percentile of
//                      |score| (the score's maxAbs), so a weak pathway fills
//                      the scale too — its shape shows, not its strength.
//   "fixed"            −1 … +1 for every map. Scores are Scanpy's score_genes
//                      on log1p(CP10K), so most cells lie well inside ±1, and
//                      one scale for all maps lets pathways and datasets be
//                      compared; a cell past ±1 takes the end colour.
//
// Kept in localStorage for the browser; every surface that draws a pathway
// listens (onChange) and redraws.
const PATHWAY_COLOR = {
  FIXED: 1,
  KEY: "pv_pathway_scale",
  LABELS: { fixed: "±1", auto: "Auto" },
  HELP: "Auto: each map stretched to its own 99th percentile of |score|, so even a weak pathway fills the scale — "
    + "compare shapes, not strength. ±1: one scale for every map, so pathways and datasets compare; a cell scoring "
    + "past ±1 takes the end colour. Only the colours change: no score is recomputed.",
  _mode: null,
  _listeners: new Set(),

  mode() {
    if (this._mode === null) {
      let m = null;
      try { m = (typeof STORE !== "undefined") ? STORE.get(this.KEY, null) : null; } catch (_) { m = null; }
      this._mode = m === "fixed" ? "fixed" : "auto";
    }
    return this._mode;
  },

  set(mode) {
    const m = mode === "fixed" ? "fixed" : "auto";
    if (m === this.mode()) return;
    this._mode = m;
    try { if (typeof STORE !== "undefined") STORE.set(this.KEY, m); } catch (_) { /* this visit only */ }
    for (const fn of Array.from(this._listeners)) { try { fn(m); } catch (_) { /* one surface failing never stops the rest */ } }
  },

  onChange(fn) { this._listeners.add(fn); return () => this._listeners.delete(fn); },

  // The half-width of a map's scale: it runs −range … +range.
  range(entry) {
    if (this.mode() === "auto") {
      const r = entry ? Number(entry.maxAbs) : NaN;
      return r > 0 ? r : 1;
    }
    return this.FIXED;
  },

  // A range as a colour bar reads it: "1", "0.43", "0.012".
  label(r) { return r >= 0.1 ? String(+r.toFixed(2)) : String(+Number(r).toPrecision(2)); },
};

if (typeof window !== "undefined") window.PATHWAY_COLOR = PATHWAY_COLOR;
