// PointillViz — where the Pathways tab's gene sets come from, and in which
// species they are matched.
//
//   * The built-in collection is the 50 MSigDB Hallmark gene sets
//     (window.PATHWAY_HALLMARKS, pathways.js), shipped with the app for both
//     human and mouse — nothing to fetch.
//   * Reactome and Gene Ontology are searched online through the server
//     (GET /api/pathways/search|genes, backend/pathways.py), which also maps a
//     Reactome pathway's human genes to mouse orthologs.
//   * GET /api/pathways/aliases gives, for one dataset and species, the
//     current symbols and unambiguous aliases that should find its genes
//     (Sting1 finds a panel's Tmem173). Loaded once per dataset and species
//     and attached to the gene index, where _resolveGene / _lookupGene
//     (tabs.js) read it: ONE matcher for typed lists, Hallmarks and online
//     pathways alike.
//
// SPECIES. The dataset's organism when its import named one, otherwise its
// gene names (mouse symbols are Title-case, human UPPER — the rule
// backend/lr.py uses for Cell Communication), unless the person chose
// otherwise for this dataset (kept in localStorage).
const PATHWAY_SOURCES = {
  SPECIES: ["mouse", "human"],
  LABEL: { mouse: "Mouse", human: "Human" },
  _genes: new Map(),     // "<source>|<id>|<species>|<evidence>" -> promise of the genes answer
  _aliases: new Map(),   // "<dataset>|<species>" -> promise of the aliases answer

  _key(ds) { return "pv_pathway_species_" + ds; },

  // {species, from}: from = "chosen" | "organism" | "genes".
  detect(meta, genes) {
    const org = String((meta && meta.provenance && meta.provenance.organism) || "").toLowerCase();
    if (/\bmus musculus\b|\bmouse\b|\bmurine\b/.test(org)) return { species: "mouse", from: "organism" };
    if (/\bhomo sapiens\b|\bhuman\b/.test(org)) return { species: "human", from: "organism" };
    const list = genes || [];
    let upper = 0;
    for (const g of list) if (g === g.toUpperCase() && g !== g.toLowerCase()) upper++;
    return { species: upper > 0.5 * Math.max(1, list.length) ? "human" : "mouse", from: "genes" };
  },

  // The species pathways are matched in for this dataset, and why.
  resolve(meta, genes) {
    const ds = meta && meta.name;
    let chosen = null;
    try { chosen = ds && typeof STORE !== "undefined" ? STORE.get(this._key(ds), null) : null; } catch (_) { chosen = null; }
    if (this.SPECIES.includes(chosen)) return { species: chosen, from: "chosen" };
    return this.detect(meta, genes);
  },

  species(meta, genes) { return this.resolve(meta, genes).species; },

  // Remember a choice for this dataset; choosing what detection would give
  // forgets the override, so a corrected organism later takes effect.
  choose(meta, genes, species) {
    const ds = meta && meta.name;
    if (!ds || !this.SPECIES.includes(species) || typeof STORE === "undefined") return;
    try {
      if (this.detect(meta, genes).species === species) STORE.del(this._key(ds));
      else STORE.set(this._key(ds), species);
    } catch (_) { /* a full or blocked storage keeps the choice for this visit only */ }
  },

  async _get(url, signal) {
    let res;
    try { res = await fetch(url, { signal }); }
    catch (e) {
      if (e && e.name === "AbortError") throw e;
      throw Object.assign(new Error("The PointillViz server could not be reached."), { code: "server" });
    }
    let body = null;
    try { body = await res.json(); } catch (_) { body = null; }
    if (!res.ok || !body || body.status === "error") {
      throw Object.assign(new Error((body && body.error) || `The server answered ${res.status}.`),
        { code: (body && body.code) || "server" });
    }
    return body;
  },

  // {results: [{id, name}], release}
  search(source, query, signal) {
    const q = new URLSearchParams({ source, q: query });
    return this._get(`/api/pathways/search?${q}`, signal);
  },

  // One pathway's genes in `species`; answers are kept for the visit, a
  // failure is not (the next try asks again).
  genes(source, id, species, evidence) {
    const ev = source === "go" ? (evidence || "curated") : "";
    const key = `${source}|${id}|${species}|${ev}`;
    if (!this._genes.has(key)) {
      const q = new URLSearchParams({ source, id, species });
      if (ev) q.set("evidence", ev);
      const p = this._get(`/api/pathways/genes?${q}`);
      p.catch(() => this._genes.delete(key));
      this._genes.set(key, p);
    }
    return this._genes.get(key);
  },

  // {aliases: {lower symbol: dataset gene}, renamed: {dataset gene: current symbol}}
  aliases(dataset, species) {
    const key = `${dataset}|${species}`;
    if (!this._aliases.has(key)) {
      const q = new URLSearchParams({ dataset, species });
      const p = this._get(`/api/pathways/aliases?${q}`);
      p.catch(() => this._aliases.delete(key));
      this._aliases.set(key, p);
    }
    return this._aliases.get(key);
  },

  // Attach the dataset's aliases for `species` to its gene index, so the
  // shared matcher finds renamed and aliased genes. Resolves when attached
  // (or when there was nothing to attach — a failure only means plain
  // matching, never an error for the person).
  async ensureAliases(ctx, species) {
    const gi = ctx && ctx.geneIndex, ds = ctx && ctx.meta && ctx.meta.name;
    if (!gi || !ds) return gi;
    if (gi._aliasSpecies === species) return gi;
    try {
      const a = await this.aliases(ds, species);
      if (ctx.geneIndex !== gi) return gi;                 // the dataset changed meanwhile
      gi._aliasMap = new Map(Object.entries(a.aliases || {}));
      gi._renamed = new Map(Object.entries(a.renamed || {}));
      gi._aliasSpecies = species;
    } catch (_) {
      if (ctx.geneIndex === gi) { gi._aliasMap = new Map(); gi._renamed = new Map(); gi._aliasSpecies = species; }
    }
    return gi;
  },

  // A pathway's built-in Hallmark entry, by id.
  hallmark(id) {
    const lib = (typeof window !== "undefined" && window.PATHWAY_HALLMARKS) || null;
    return lib ? lib.sets.find(s => s.id === id) || null : null;
  },
};

if (typeof window !== "undefined") window.PATHWAY_SOURCES = PATHWAY_SOURCES;
