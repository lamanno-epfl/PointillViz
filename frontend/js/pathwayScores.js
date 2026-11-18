// PointillViz — the shared register of computed pathway scores.
//
// ONE PROVIDER-INDEPENDENT SOURCE. A per-cell pathway score can be produced in
// two places — the Pathways tab and the Pathway Gallery — and is consumed in
// two others — the data export and the pathway report.
//
// This register is owned by neither UI. Both producers register into it; both
// consumers read only from it, so a consumer never needs to know which UI
// computed a score.
//
// KEYED BY PATHWAY ID ALONE. The dataset lives inside the entry, not in the
// key, and the gallery's population mode does not appear here at all — the
// stored values are the full per-cell array in either mode. Two consequences
// follow structurally rather than by convention: a pathway can never appear
// twice, and recomputing it REPLACES its entry instead of adding a duplicate.
//
// NO COPY OF THE VALUES. The register holds the producer's own Float32Array by
// reference. That is safe because _computeModuleScore allocates a fresh
// `new Float32Array(n_cells)` on every call and nothing afterwards writes to
// it — the paint closure and the gallery preview both only read `values[i]`.
// A score takes 4 bytes per cell, and a copy per pathway would only waste
// memory. Anyone tempted to mutate a registered array must clone it first
// instead.
//
// NOT PERSISTED. Per-cell values never go to localStorage, and a browser
// reload starts empty. Persistence is deliberately out of scope.
//
// READ-ONLY FOR CONSUMERS. Registering is something a PRODUCER does after it
// has finished computing. Nothing here computes, and no consumer may cause a
// computation by reading.
const PATHWAY_SCORES = {
  // Where a score came from. Recorded so the export's provenance can say which
  // surface produced it; it has no effect on identity or deduplication.
  ORIGIN_TAB: "pathways-tab",
  ORIGIN_GALLERY: "pathway-gallery",

  _dataset: null,          // the dataset every entry belongs to
  _byId: new Map(),        // pathwayId -> entry
  _watchers: [],           // called whenever the contents change

  // ---- writing -------------------------------------------------------------
  // Returns true when the score was registered. Refuses — silently, because a
  // producer must not be able to break by scoring something unusual — when the
  // result is not a complete, identifiable score for the OPEN dataset.
  //
  //   { id, name, source, definedGenes, usedGenes, missingGenes,
  //     values, maxAbs, origin }
  register(entry) {
    const meta = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta : null;
    if (!meta || !entry) return false;
    if (typeof entry.id !== "string" || !entry.id.trim()) return false;      // no stable identity
    const n = meta.n_cells;
    const values = entry.values;
    // A complete score, or nothing: a short array would mis-assign every cell
    // downstream, and a pathway whose genes are all missing has no colouring
    // to show.
    if (!values || typeof values.length !== "number" || values.length !== n) return false;
    if (!Array.isArray(entry.usedGenes) || !entry.usedGenes.length) return false;

    // A register that outlived a dataset switch would hand the next dataset a
    // score indexed by cells that no longer exist. Belt and braces alongside
    // resetForDatasetSwitch().
    if (this._dataset && this._dataset !== meta.name) this.clear();
    this._dataset = meta.name;

    this._byId.set(entry.id, {
      dataset: meta.name,
      id: entry.id,
      name: entry.name || entry.id,
      source: entry.source || null,
      definedGenes: Array.isArray(entry.definedGenes) ? entry.definedGenes.slice() : null,
      usedGenes: entry.usedGenes.slice(),
      missingGenes: Array.isArray(entry.missingGenes) ? entry.missingGenes.slice() : [],
      // The producer's array, by reference. See the file header.
      values,
      maxAbs: Number.isFinite(entry.maxAbs) && entry.maxAbs > 0 ? entry.maxAbs : 1,
      nCells: n,
      status: "done",
      origin: entry.origin || null,
      computedAt: new Date().toISOString(),
    });
    // The store tells its readers; the producers do not have to know who they
    // are. Otherwise "a pathway was calculated" would reach the export only
    // through TABS._afterActivate() — that is, on a TAB CHANGE — and a score
    // computed while the Pathways tab is open would leave every consumer
    // showing the state from before the calculation.
    this._notify();
    return true;
  },

  // ---- telling the readers -------------------------------------------------
  // Deliberately here, in the one store, rather than at each computation site:
  // a future third producer gets this for free, and there is no second place
  // that could forget to announce a score.
  onChange(fn) {
    if (typeof fn !== "function") return () => {};
    this._watchers.push(fn);
    return () => { this._watchers = this._watchers.filter(x => x !== fn); };
  },
  _notify() {
    // A throwing reader must not stop the others, and must never break the
    // producer that has just finished a calculation.
    for (const fn of this._watchers.slice()) { try { fn(); } catch (_) {} }
  },

  // ---- reading -------------------------------------------------------------
  // Only entries belonging to the OPEN dataset are ever returned, so a consumer
  // cannot accidentally export a score computed before a dataset switch even if
  // the reset has not run yet.
  _live() {
    const meta = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta : null;
    if (!meta || this._dataset !== meta.name) return [];
    return Array.from(this._byId.values()).filter(e => e.dataset === meta.name && e.nCells === meta.n_cells);
  },

  // Sorted by id so the export's columns, the report's pages and any listing
  // agree on order however the scores happened to be computed.
  list() {
    return this._live().sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  },
  get(id) {
    const e = this._byId.get(id);
    return e && this._live().includes(e) ? e : null;
  },
  has(id) { return !!this.get(id); },
  count() { return this._live().length; },

  // ---- lifecycle -----------------------------------------------------------
  clear() {
    const had = this._byId.size;
    this._byId.clear();
    this._dataset = null;
    if (had) this._notify();
  },

  // Called from VIEWER's central per-dataset cleanup, beside the other module
  // resets. Everything goes: a score is an array indexed by one dataset's cells
  // and means nothing against another's.
  resetForDatasetSwitch() { this.clear(); },

  // ---- identity guard for free-text producers ------------------------------
  // The Pathways tab scores whatever is in its textarea, which is pre-filled
  // from a selected pathway but stays editable. Registering that result under
  // the selected pathway's id is only honest when the gene list still IS that
  // pathway's gene list.
  //
  // Compared as an ORDERED sequence, not a set. Order matters for real: the
  // control-set RNG in _computeModuleScore is seeded by walking the gene names
  // in order, so a reordered list produces a genuinely different score. Being
  // strict here costs a missed registration; being lax would file one
  // pathway's numbers under another pathway's name.
  matchesDefinition(geneList, definedGenes) {
    if (!Array.isArray(geneList) || !Array.isArray(definedGenes)) return false;
    if (geneList.length !== definedGenes.length || !geneList.length) return false;
    const norm = (s) => String(s == null ? "" : s).trim().toLowerCase();
    for (let i = 0; i < geneList.length; i++) {
      if (norm(geneList[i]) !== norm(definedGenes[i])) return false;
    }
    return true;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = PATHWAY_SCORES;
