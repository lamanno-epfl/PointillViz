// ---------------------------------------------------------------------------
// Genes > Analysis > Spatial Analysis — Spatial Gene Patterns: the Global
// Moran's I ranking and, for the gene picked in it, its expression, its
// Annotation match and its Similar spatial genes. The last two compare the
// gene's HOTSPOT, which the server derives from Local Moran's I
// (backend/annotation_match.py, backend/similar_genes.py); the per-cell local
// classes are not shown and never reach the browser.
//
// The Spatial Analysis view of the Analysis sub-mode: tabs.js hands this
// module that view's `.analysis-sections` stack, and Differential Expression
// lives in the other view, Differential Analysis. It owns its own <section>
// and never touches anything else in the stack.
//
// Everything Moran-related lives here. No Moran control or result is added to
// Tools, Raw, Density, Embed or any other tab.
//
// STATE LIVES IN THIS MODULE, keyed per dataset, so switching to Raw and back
// keeps a finished ranking, the selected gene and the scroll position. Nothing
// re-runs on a tab switch or a camera move — only the button does, and a
// change of the atlas sections shown (onCompositionChanged), which makes every
// result here describe other cells.
//
// In an atlas every request carries the sections shown (ATLAS.tag), and the
// server computes over every cell of them, whatever Detail the viewer draws;
// each part says which sections it was computed over (ATLAS.scopeText).
// ---------------------------------------------------------------------------
const MORAN = {
  _sectionEl: null,
  _ctx: null,
  _datasetName: null,
  _state: null,
  _inflight: 0,

  PAGE: 50,              // rows added per "Show more"; the DOM never holds all
  Q_THRESHOLD: 0.05,     // a gene counts as spatially organised below this q

  _blankState() {
    return {
      result: null,       // last successful global payload
      running: false,
      error: null,        // {code, message}
      search: "",
      sortKey: "moran_i",
      sortDir: -1,        // Moran's I descending by default
      shown: this.PAGE,
      gene: null,          // currently selected gene
      // Annotation Match, under the selected gene. Derived on the server from
      // the gene's hotspot; never triggers a Moran recomputation.
      match: null,
      matchLoading: false,
      matchError: null,
      matchShown: 5,
      highlight: null,     // {field, levelIdx, label, level} currently painted
      // Similar Spatial Genes, below Annotation Match. Same dependency: it
      // follows the selected gene's hotspot and never re-runs Moran.
      similar: null,
      similarLoading: false,
      similarError: null,
      similarShown: 5,
      overlap: null,       // {candidate, counts, classes} while the comparison is shown
      overlapLoading: false,
      // TEMPORARY preview from the Similar Spatial Genes list. It changes the
      // spatial expression view ONLY. The primary gene, its Annotation Match
      // and this very ranking all stay put — the list is a compare tool, not
      // navigation to another analysis target.
      preview: null,       // gene name currently previewed, or null
      // In an atlas, the sections each result was computed over, in words,
      // taken when its request was sent ("" outside an atlas).
      scope: "", matchScope: "", similarScope: "",
      // A change of the sections shown dropped a ranking: it is computed
      // again for the new sections once the panel is on screen, and the gene
      // that was selected is selected again when it is still ranked.
      rerun: false,
      regene: null,
    };
  },

  // The request body with the atlas sections shown (backend: every cell of
  // them); unchanged outside an atlas.
  _tag(body) {
    return typeof ATLAS !== "undefined" && typeof ATLAS.tag === "function" ? ATLAS.tag(body) : body;
  },

  _scopeNow() {
    return typeof ATLAS !== "undefined" && typeof ATLAS.scopeText === "function"
      ? ATLAS.scopeText({ allCells: true }) : "";
  },

  // ATLAS.recompose: the sections shown changed, so every result here is
  // about other cells. They are dropped, a reply still in flight is ignored,
  // and a ranking that was on screen is computed again for the new sections
  // when the panel is open (now, or the next time it is shown).
  onCompositionChanged() {
    const s = this._state;
    if (!s) return;
    this._inflight++;
    const had = !!(s.result || s.running);
    const gene = s.gene;
    Object.assign(s, {
      result: null, running: false, error: null, shown: this.PAGE, gene: null,
      match: null, matchLoading: false, matchError: null, matchShown: this.MATCH_PAGE,
      highlight: null, similar: null, similarLoading: false, similarError: null,
      similarShown: this.SIMILAR_PAGE, overlap: null, overlapLoading: false,
      preview: null, scope: "", matchScope: "", similarScope: "",
      rerun: had, regene: had ? gene : null,
    });
    this._pendingPart = null;
    this._revealTop = null;
    this._rerunIfOpen();
  },

  _rerunIfOpen() {
    const s = this._state;
    if (!s || !s.rerun || s.running) return;
    const sec = this._sectionEl;
    if (!sec || !sec.isConnected || sec.offsetParent === null) {
      if (sec) { this._render(); this._watchShown(sec); }
      return;
    }
    s.rerun = false;
    this.run();
  },

  // Calls _rerunIfOpen once `sec` comes on screen: the Analysis sub-mode or
  // the Spatial Analysis view shown again after a change of sections.
  _shownObserver: null,
  _watchShown(sec) {
    if (this._shownObserver) this._shownObserver.disconnect();
    this._shownObserver = null;
    if (typeof IntersectionObserver === "undefined") return;
    const obs = new IntersectionObserver((entries) => {
      if (!entries.some(e => e.isIntersecting)) return;
      obs.disconnect();
      if (this._shownObserver === obs) this._shownObserver = null;
      if (this._sectionEl === sec) this._rerunIfOpen();
    });
    this._shownObserver = obs;
    obs.observe(sec);
  },

  // -------------------------------------------------------------------------
  // Availability
  // -------------------------------------------------------------------------
  // The three conditions backend/moran.py genuinely refuses on, named ONCE
  // here so a launcher gate cannot drift from what the analysis can do:
  //   * no gene-expression matrix          -> "no_expression"   (moran.py:378)
  //   * no x/y coordinates                 -> "no_coordinates"  (moran.py:147)
  //   * fewer than k+1 usable coordinates  -> "too_few_cells"   (moran.py:186)
  // Deliberately NOT restricted to 2D: _coords_and_sections() adds z only when
  // the dataset is 3D and takes part either way. This does not gate the Genes >
  // Analysis tab, which keeps mounting the section unconditionally so a
  // dataset-specific refusal is still explained in place rather than hidden.
  MIN_GRAPH_CELLS: 7,        // DEFAULT_K (6) + 1, mirrored from moran.py:109

  isAvailable(ctx) {
    const meta = ctx?.meta || (typeof VIEWER !== "undefined" ? VIEWER.meta : null);
    const fields = ctx?.fields || (typeof VIEWER !== "undefined" ? VIEWER.fields : null);
    const n = meta?.n_cells || 0;
    if (!(meta?.genes?.n_genes > 0)) return false;
    if (!n || !fields?.x || !fields?.y) return false;
    if (fields.x.length !== n || fields.y.length !== n) return false;
    // Count only cells the graph could actually use, and stop as soon as the
    // minimum is reached — O(k) on any real dataset, never a full scan.
    let usable = 0;
    for (let i = 0; i < n; i++) {
      if (Number.isFinite(fields.x[i]) && Number.isFinite(fields.y[i])) {
        if (++usable >= this.MIN_GRAPH_CELLS) return true;
      }
    }
    return false;
  },

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  mount(sectionsEl, ctx) {
    if (!sectionsEl || !ctx) return;
    const name = ctx.meta?.name || null;
    if (name !== this._datasetName) {
      this._datasetName = name;
      this._state = this._blankState();
    }
    if (!this._state) this._state = this._blankState();
    this._ctx = ctx;
    // Reuse the existing section when the panel was rebuilt, so a finished
    // ranking survives a sub-mode switch without a re-render from scratch.
    let sec = sectionsEl.querySelector(".sgp-section");
    if (!sec) {
      sec = document.createElement("section");
      sec.className = "sgp-section";
      sectionsEl.appendChild(sec);
    }
    this._sectionEl = sec;
    this._render();
    if (this._state.rerun) this._rerunIfOpen();
  },

  // Bring the EXISTING section into view and put the caret on its heading.
  // Purely presentational: it never mounts, renders, computes or paints, so a
  // finished ranking, a selected gene, its annotation match and its similar
  // genes all survive being navigated to again.
  //
  // The section is mounted into the Genes panel, which is the ONE vertical
  // scroll container in the sidebar (.tab-panel, style.css:850) — so the
  // element is scrolled inside that panel, never the window and never the
  // canvas wrapper.
  revealSection() {
    // A plain reveal of the section supersedes a part reveal still waiting.
    this._pendingPart = null;
    this._revealTop = null;
    const sec = this._sectionEl;
    if (!sec || !sec.isConnected) return false;
    const heading = sec.querySelector(".sgp-h");
    // Instant, never animated. A smooth scroll issued in the same task as the
    // tab activation is intermittently dropped by the browser, even with the
    // right target and a valid scroll range, leaving the reader on
    // Differential Expression instead of here; an instant scroll arrives.
    // Arriving reliably matters more than the animation, and this satisfies
    // prefers-reduced-motion by construction: nothing here can ever animate.
    const behavior = "auto";
    const host = sec.closest(".tab-panel");
    if (host) {
      // Offset within the scroll container, so the heading lands at the top of
      // the visible area rather than wherever scrollIntoView would settle.
      const top = Math.max(0, sec.offsetTop - host.offsetTop);
      host.scrollTo({ top, behavior });
    } else {
      sec.scrollIntoView({ behavior, block: "start" });
    }
    // preventScroll: the scroll above already chose the position; focusing
    // must not fight it with a second, competing jump.
    if (heading) heading.focus({ preventScroll: true });
    return true;
  },

  resetForDatasetSwitch() {
    if (this._shownObserver) this._shownObserver.disconnect();
    this._shownObserver = null;
    this._state = null;
    this._datasetName = null;
    this._ctx = null;
    this._sectionEl = null;
    this._pendingPart = null;
    this._revealTop = null;
    this._inflight++;
  },

  // Tools > Annotation Match / Similar Spatial Genes. The section is already
  // showing (openSpatialGenePatternsFromTools); this waits for the ranking,
  // selects its top gene by Moran's I when no gene is selected, and scrolls
  // the part's heading to the top of the panel as soon as it is rendered.
  // A gene the user already picked is kept.
  _pendingPart: null,      // "match" | "similar" while a reveal is waiting
  _revealTop: null,        // the panel's scrollTop the last reveal left
  _revealCancelOn: null,   // the section the cancel listeners are on
  _selectingForPart: false,

  revealPartFromTools(part) {
    if (part !== "match" && part !== "similar") return false;
    if (!this._state) return false;
    this._pendingPart = part;
    this._revealTop = null;
    // Anything the user does inside the section (a click, a key, a wheel)
    // takes over from the reveal, so a later render never pulls the panel
    // back. The section element outlives its renders, so this is wired once.
    const sec = this._sectionEl;
    if (sec && this._revealCancelOn !== sec) {
      this._revealCancelOn = sec;
      const cancel = () => { this._pendingPart = null; this._revealTop = null; };
      for (const type of ["pointerdown", "keydown", "wheel"]) {
        sec.addEventListener(type, cancel, { capture: true, passive: true });
      }
    }
    this._consumePendingPart();
    return true;
  },

  _partHeading(part) {
    const sec = this._sectionEl;
    if (!sec || !sec.isConnected) return null;
    const word = part === "similar" ? "Similar spatial genes" : "Annotation match";
    return Array.from(sec.querySelectorAll(".sgp-h2"))
      .find(h => (h.textContent || "").trim().startsWith(word)) || null;
  },

  _consumePendingPart() {
    const part = this._pendingPart;
    const s = this._state;
    if (!part || !s || s.running || this._selectingForPart) return;
    // Only while Genes > Analysis > Spatial Analysis is on screen: a user who
    // moved to another tab or sub-mode while the ranking ran keeps their
    // canvas, so no gene is selected and nothing scrolls.
    const sec = this._sectionEl;
    if (!sec || !sec.isConnected || sec.offsetParent === null) {
      this._pendingPart = null;
      this._revealTop = null;
      return;
    }
    if (!s.result || s.error) { this._pendingPart = null; return; }
    if (!s.gene) {
      const top = this.significant().reduce(
        (best, g) => (!best || g.moran_i > best.moran_i ? g : best), null);
      if (!top) { this._pendingPart = null; return; }
      this._selectingForPart = true;
      try { this.selectGene(top.gene); } finally { this._selectingForPart = false; }
    }
    // Similar spatial genes is drawn under a successful Annotation match; when
    // the match ends in a message instead (an error, or a reason such as no
    // hotspot), the message is where the user is taken.
    const matchEnded = !!s.matchError || !!(s.match && s.match.reason);
    const fallBack = part === "similar" && matchEnded;
    const heading = this._partHeading(fallBack ? "match" : part);
    if (!heading) return;            // rendered by a later _render()
    const host = heading.closest(".tab-panel");
    if (!host) {
      this._pendingPart = null;
      heading.scrollIntoView({ block: "start", behavior: "auto" });
      return;
    }
    // A scroll the user made since the last reveal wins over the reveal.
    if (this._revealTop != null && Math.abs(host.scrollTop - this._revealTop) > 2) {
      this._pendingPart = null;
      this._revealTop = null;
      return;
    }
    const want = Math.max(0, host.scrollTop + heading.getBoundingClientRect().top
      - host.getBoundingClientRect().top - 8);
    host.scrollTo({ top: want, behavior: "auto" });
    this._revealTop = host.scrollTop;
    // While the gene's results are still arriving, the content below the
    // heading is short and the scroll is clamped before it; each render that
    // brings results in re-applies the reveal, until both have settled.
    const settled = matchEnded
      || (!!s.match && (!!s.similar || !!s.similarError) && !s.similarLoading);
    if (settled || Math.abs(host.scrollTop - want) <= 2) {
      this._pendingPart = null;
      this._revealTop = null;
    }
  },

  // -------------------------------------------------------------------------
  // Run
  // -------------------------------------------------------------------------
  // The ONE entry point into the analysis. The Calculate button and the Tools
  // launcher both come through here, so there is a single place that decides
  // whether a run starts — and no caller has to know about tokens, the loading
  // flag or the error state.
  //
  // The two callers differ in exactly one respect, expressed as an option
  // rather than as a second code path:
  //   * the button is an explicit "do it now", so it recomputes on demand and
  //     keeps that behaviour;
  //   * the launcher only wants the section to be showing a result, so it
  //     reuses a valid one for the current dataset instead of spending a
  //     backend call on work already done.
  // A run that is already in flight is never joined by a second one, whichever
  // caller asks — run() guards on it too, so this is belt and braces.
  //
  // Returns what it did: "running" | "reused" | "started".
  calculateSpatialPatterns({ reuse = false } = {}) {
    const s = this._state;
    if (!s) return "running";
    if (s.running) return "running";
    // An error means the last attempt produced nothing usable, so a stale
    // result next to it must not count as "already done".
    if (reuse && s.result && !s.error) return "reused";
    this.run();
    return "started";
  },

  async run() {
    const s = this._state;
    if (s.running) return;
    const token = ++this._inflight;
    s.running = true;
    s.error = null;
    s.rerun = false;
    this._render();
    const scope = this._scopeNow();
    let payload;
    try {
      payload = await apiJSON("/api/moran", this._tag({ dataset: this._datasetName }));
    } catch (err) {
      if (token !== this._inflight) return;
      s.running = false;
      s.error = { code: "network",
                  message: "The analysis could not be reached. Check that the "
                         + "server is running and try again." };
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.running = false;
    if (!payload || payload.status !== "ok") {
      s.error = { code: payload?.code || "failed",
                  message: payload?.error
                    || "The spatial analysis failed. Try again." };
      this._render();
      return;
    }
    s.result = payload;
    s.scope = scope;
    s.shown = this.PAGE;
    this._render();
    // After a change of the sections shown: the gene that was selected, when
    // it is still a spatially organised gene of the new ranking.
    const again = s.regene;
    s.regene = null;
    if (again && !s.gene && this.significant().some(g => g.gene === again)) this.selectGene(again);
  },

  // Genes counted as spatially organised. Pure filtering over the cached
  // payload — selecting genes or paging never calls the backend again.
  significant() {
    const s = this._state;
    if (!s.result) return [];
    return s.result.genes.filter(g => g.qval < this.Q_THRESHOLD);
  },

  // -------------------------------------------------------------------------
  // Gene selection
  // -------------------------------------------------------------------------
  // Selecting a gene must NOT disturb the ranking, the scroll position or the
  // sub-mode. It shows the gene's own expression — through the Genes tab's
  // picker, the one Raw uses — and asks for its Annotation match, which then
  // asks for its Similar spatial genes.
  selectGene(gene) {
    const s = this._state;
    if (!s || !gene) return;
    // A gene the user picks takes over from a reveal a Tools card left waiting.
    if (!this._selectingForPart) this._pendingPart = null;
    s.gene = gene;
    s.highlight = null;             // a new gene invalidates the old highlight
    s.overlap = null;               // …the comparison with it
    s.preview = null;               // …and any preview next to it
    this._showSelectedExpression();
    this._render();
    this._loadMatch();
  },

  MATCH_PAGE: 5,

  // Compares the selected gene's hotspot with every eligible annotation level.
  // The server works from its cached Local Moran result for the gene, so
  // nothing here recomputes Moran's I.
  async _loadMatch() {
    const s = this._state;
    if (!s.gene) return;
    const token = ++this._inflight;
    s.match = null;
    s.matchError = null;
    s.matchLoading = true;
    s.matchShown = this.MATCH_PAGE;
    this._render();
    const scope = this._scopeNow();
    let payload;
    try {
      payload = await apiJSON("/api/annotation_match",
                              this._tag({ dataset: this._datasetName, gene: s.gene }));
    } catch (err) {
      if (token !== this._inflight) return;
      s.matchLoading = false;
      s.matchError = "The annotation comparison could not be reached.";
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.matchLoading = false;
    if (!payload || payload.status !== "ok") {
      s.matchError = payload?.error || "The annotation comparison failed.";
      this._render();
      return;
    }
    s.match = payload;
    s.matchScope = scope;
    this._render();
    this._loadSimilar();
  },

  SIMILAR_PAGE: 5,
  SIMILAR_MAX: 20,

  // Temporarily paints ANOTHER gene's ordinary expression, leaving every
  // analysis result on the primary gene. Clicking the same one again restores
  // the primary gene's expression view. Only one preview at a time: a second
  // click elsewhere simply replaces it.
  previewGene(gene) {
    const s = this._state;
    if (!gene || !s.gene) return;
    const off = s.preview === gene;
    s.preview = off ? null : gene;
    // The preview is a viewer state like the others, so it displaces them.
    s.highlight = null;
    s.overlap = null;

    if (off) {
      // Toggling off returns to the primary gene's own expression — the view
      // the preview interrupted. Camera, zoom, section and positions are
      // untouched: only the paint changes.
      this._showSelectedExpression();
      this._render();
      return;
    }

    const tab = (typeof TABS !== "undefined" && TABS.built)
      ? TABS.built.find(t => t.id === "genes") : null;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    if (tab && tab.mod && typeof tab.mod._pickGene === "function" && ctx) {
      tab.mod._pickGene(gene, ctx);
    }
    this._render();
  },

  // Compares the selected gene's hotspot with the candidate index. The first
  // call builds that index and takes noticeably longer; the UI says so.
  async _loadSimilar() {
    const s = this._state;
    if (!s.gene) return;
    const token = ++this._inflight;
    s.similar = null;
    s.similarError = null;
    s.similarLoading = true;
    s.similarShown = this.SIMILAR_PAGE;
    s.overlap = null;
    this._render();
    const scope = this._scopeNow();
    let payload;
    try {
      payload = await apiJSON("/api/similar_genes",
                              this._tag({ dataset: this._datasetName, gene: s.gene }));
    } catch (err) {
      if (token !== this._inflight) return;
      s.similarLoading = false;
      s.similarError = "The similarity search could not be reached.";
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.similarLoading = false;
    if (!payload || payload.status !== "ok") {
      s.similarError = payload?.error || "The similarity search failed.";
      this._render();
      return;
    }
    s.similar = payload;
    s.similarScope = scope;
    this._render();
  },

  // Colours of the four overlap classes. One table, read by both the painter
  // and the legend, so they cannot drift apart.
  OVERLAP_CLASSES: [
    { code: 0, key: "other", label: "Neither / other cells", rgb: [120, 124, 138],
      alpha: 40, plain: "In neither hotspot" },
    { code: 1, key: "both", label: "Both hotspots", rgb: [255, 214, 0], alpha: 245,
      plain: "A hotspot of both genes" },
    { code: 2, key: "sel", label: "Selected gene only", rgb: [214, 39, 40], alpha: 235,
      plain: "A hotspot of the selected gene alone" },
    { code: 3, key: "cand", label: "Candidate gene only", rgb: [31, 119, 180], alpha: 235,
      plain: "A hotspot of the candidate gene alone" },
  ],

  // Shows where the two hotspots agree and where they differ. Only setPaint:
  // positions, camera, zoom and section stay exactly as they are.
  async compareHotspots(candidate) {
    const s = this._state;
    if (!s.gene || s.overlapLoading) return;
    if (s.overlap && s.overlap.candidate === candidate) {   // toggle off
      s.overlap = null;
      this._showSelectedExpression();
      this._render();
      return;
    }
    const token = ++this._inflight;
    s.overlapLoading = true;
    this._render();
    let payload;
    try {
      // In an atlas the classes come back one per cell the viewer holds, in
      // its own cell order (backend/similar_genes.py).
      payload = await apiJSON("/api/similar_genes_overlap",
        this._tag({ dataset: this._datasetName, gene: s.gene, candidate }));
    } catch (err) {
      if (token !== this._inflight) return;
      s.overlapLoading = false;
      s.similarError = "The hotspot comparison could not be loaded.";
      this._render();
      return;
    }
    if (token !== this._inflight) return;
    s.overlapLoading = false;
    if (!payload || payload.status !== "ok") {
      s.similarError = payload?.error || "The hotspot comparison failed.";
      this._render();
      return;
    }
    s.overlap = { candidate, counts: payload.counts, classes: payload.classes };
    s.highlight = null;
    s.preview = null;
    this._paintOverlap();
    this._render();
  },

  // The comparison's four classes on the tissue. Only setPaint: positions,
  // camera, zoom and section stay exactly as they are.
  _paintOverlap() {
    const s = this._state;
    if (!s || !s.overlap || typeof VIEWER === "undefined") return;
    const lut = this.OVERLAP_CLASSES.map(c => [c.rgb[0], c.rgb[1], c.rgb[2], c.alpha]);
    const classes = s.overlap.classes;
    VIEWER.setPaint("genes", (i) => lut[classes[i]] || null);
  },

  // Paints one annotation level. Clicking it again goes back to the selected
  // gene's expression.
  highlightLevel(field, levelIdx, annotation, level) {
    const s = this._state;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    const col = ctx && ctx.fields ? ctx.fields[field] : null;
    if (!col) return;
    const already = s.highlight && s.highlight.field === field
                 && s.highlight.levelIdx === levelIdx;
    if (already) {                       // clicking it again returns to the gene
      s.highlight = null;
      this._showSelectedExpression();
      this._render();
      return;
    }
    s.overlap = null;                    // the viewer shows one thing at a time
    s.preview = null;
    s.highlight = { field, levelIdx, annotation, level };
    this._paintHighlight();
    this._render();
  },

  // One colour pair for the highlight, defined once so the legend swatch and
  // the painted cells cannot drift apart.
  HIGHLIGHT_ON: [255, 214, 0, 240],
  HIGHLIGHT_OFF: [120, 124, 138, 40],

  _paintHighlight() {
    const s = this._state;
    const h = s && s.highlight;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    const col = h && ctx && ctx.fields ? ctx.fields[h.field] : null;
    if (!col) return;
    const hi = this.HIGHLIGHT_ON, off = this.HIGHLIGHT_OFF;
    VIEWER.setPaint("genes", (i) => (col[i] === h.levelIdx ? hi : off));
  },

  // The view everything else returns to: the selected gene's own expression,
  // painted by the Genes tab's picker — the one Raw uses, so the colormap and
  // the legend are the Genes tab's own. The analysis results are untouched.
  _showSelectedExpression() {
    const s = this._state;
    const tab = (typeof TABS !== "undefined" && TABS.built)
      ? TABS.built.find(t => t.id === "genes") : null;
    const ctx = (typeof VIEWER !== "undefined" && VIEWER._ctx) ? VIEWER._ctx() : null;
    if (s && s.gene && tab && tab.mod && typeof tab.mod._pickGene === "function" && ctx) {
      tab.mod._pickGene(s.gene, ctx);
    }
  },

  // Coming back to the Analysis sub-mode: a hotspot comparison or a
  // highlighted level is what the panel says is on the tissue, so it is drawn
  // again. The selected gene's expression and a preview are the Genes tab's
  // own gene paint and need nothing. Not called from mount(), because a panel
  // rebuild while the user sits in Raw must not repaint over the gene they
  // are looking at.
  reapplyPaint() {
    const s = this._state;
    if (!s) return;
    if (s.overlap) this._paintOverlap();
    else if (s.highlight) this._paintHighlight();
  },

  _selectedRow() {
    const s = this._state;
    if (!s.gene || !s.result) return null;
    return s.result.genes.find(g => g.gene === s.gene) || null;
  },

  // The documented default order, applied to whatever the search left.
  _sorted() {
    const s = this._state;
    const q = s.search.trim().toLowerCase();
    const rows = q ? this.significant().filter(g => g.gene.toLowerCase().includes(q))
                   : this.significant();
    const key = s.sortKey, dir = s.sortDir;
    if (key === "gene") {
      return rows.slice().sort((a, b) => a.gene.localeCompare(b.gene) * dir);
    }
    return rows.slice().sort((a, b) => {
      const d = (a[key] - b[key]) * dir;
      if (d) return d;
      // Documented tie-break chain: q ascending, then the gene name — so the
      // same dataset always produces the same table.
      if (key !== "qval" && a.qval !== b.qval) return a.qval - b.qval;
      return a.gene.localeCompare(b.gene);
    });
  },

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  // A setting's description lives behind its "?" (paramHelp.js), never as a
  // line under it. Nothing when the shared control is not loaded.
  _help(about, text) {
    return globalThis.PARAM_HELP?.html(about, text) ?? "";
  },

  _render() {
    if (!this._sectionEl) return;
    const s = this._state;
    // A render replaces this section's DOM wholesale. When the caret is on the
    // heading — where the Tools launcher leaves it — the finishing run would
    // otherwise drop focus to <body> mid-analysis. Only the heading is carried
    // across: the search box does its own, caret-aware restore below.
    const keepHeading = typeof document !== "undefined" && document.activeElement
      && document.activeElement === this._sectionEl.querySelector(".sgp-h");
    const esc = (v) => String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

    this._sectionEl.innerHTML = `
      <div class="pv-help-row">
        <h4 class="sgp-h" tabindex="-1">Spatial gene patterns</h4>
        ${this._help("Spatial gene patterns", "Find genes whose expression forms "
          + "spatial patterns and inspect where these patterns occur.\nThe calculation "
          + "scores every gene for spatial organisation using the dataset's real coordinates."
          + (s.result && s.result.summary && s.result.summary.n_genes_tested
            ? "\n" + this._metaText(s.result.summary) : ""))}
      </div>
      <div class="sgp-actions">
        <button class="btn btn-primary sgp-run" ${s.running ? "disabled" : ""}>
          ${s.running ? "Calculating…" : "Calculate spatial gene patterns"}</button>
      </div>
      <div class="sgp-body">${this._bodyHtml(esc)}</div>`;
    this._wire();
    this._mountAdd();
    if (keepHeading) {
      // preventScroll: the result grows the section downwards, so the reading
      // position is already right; refocusing must not yank the panel.
      const h = this._sectionEl.querySelector(".sgp-h");
      if (h && h.focus) h.focus({ preventScroll: true });
    }
    if (this._pendingPart) this._consumePendingPart();
  },

  // "+" (EXPORT_ADD.plot): the ranked genes as a table in uns (a table has no
  // picture), the sections the ranking was computed over among the settings.
  // The selected gene, the sort and the search are what Open puts back. The
  // selected gene's Annotation match and Similar spatial genes have the same
  // "+" in their headings: each its table, for that gene and its scope.
  _mountAdd() {
    if (typeof EXPORT_ADD === "undefined" || !this._sectionEl) return;
    const el = this._sectionEl;
    const ds = () => (VIEWER.meta ? VIEWER.meta.name : "");
    const geneState = () => { const st = this._state; return { gene: st.gene || null, sortKey: st.sortKey, sortDir: st.sortDir, search: st.search || "" }; };
    if (el.querySelector(".sgp-match-add")) {
      EXPORT_ADD.plot(el, {
        id: "genes.annotation_match", tab: "genes", label: "this annotation match", slot: ".sgp-match-add",
        key: () => {
          const s = this._state, m = s.match;
          return (s.gene && m && !m.reason && m.best && !s.matchLoading && !s.matchError && m.summary && m.summary.gene === s.gene)
            ? `sgp.match:${ds()}:${s.gene}:${s.matchScope || ""}` : null;
        },
        title: () => `Annotation match · ${this._state.gene}`,
        data: () => {
          const s = this._state;
          return { tables: [{ name: `annotation_match_${s.gene}`,
            columns: ["rank", "annotation", "field", "category", "match_score", "overlap", "category_cells",
                      "hotspot_precision", "category_coverage", "enrichment", "p", "q"],
            rows: (s.match.matches || []).map(m => [m.rank, m.annotation, m.field, m.level, m.score, m.overlap, m.level_size ?? null,
                                                     m.precision, m.coverage, m.enrichment, m.pval ?? null, m.qval ?? null]) }] };
        },
        params: () => {
          const s = this._state, sum = s.match.summary || {}, b = s.match.best;
          return { gene: s.gene, best_match: `${b.annotation} · ${b.level}`, levels_tested: sum.n_levels_tested ?? null,
                   hotspot_cells: sum.n_hotspot ?? null, metric: sum.metric || null, min_overlap: sum.min_overlap ?? null,
                   q_below: sum.match_alpha ?? null, cells: s.matchScope || null };
        },
        state: geneState,
        restore: (st) => this.openGene(st, "match"),
      });
    }
    if (el.querySelector(".sgp-similar-add")) {
      EXPORT_ADD.plot(el, {
        id: "genes.similar_genes", tab: "genes", label: "these similar spatial genes", slot: ".sgp-similar-add",
        key: () => {
          const s = this._state, r = s.similar;
          return (s.gene && r && !r.reason && (r.matches || []).length && !s.matchLoading && !s.similarLoading && !s.similarError
                  && r.summary && r.summary.gene === s.gene)
            ? `sgp.similar:${ds()}:${s.gene}:${s.similarScope || ""}` : null;
        },
        title: () => `Similar spatial genes · ${this._state.gene}`,
        data: () => {
          const s = this._state;
          return { tables: [{ name: `similar_spatial_genes_${s.gene}`,
            columns: ["rank", "gene", "similarity", "overlap", "selected_coverage", "candidate_coverage", "enrichment",
                      "candidate_hotspot_cells", "p", "q"],
            rows: (s.similar.matches || []).map(m => [m.rank, m.gene, m.score, m.overlap, m.coverage_a, m.coverage_b, m.enrichment,
                                                       m.size_b, m.pval ?? null, m.qval ?? null]) }] };
        },
        params: () => {
          const s = this._state, sum = s.similar.summary || {};
          return { gene: s.gene, similar_genes: (s.similar.matches || []).length, candidates: sum.n_candidates ?? null,
                   metric: sum.metric || null, min_overlap: sum.min_overlap ?? null, q_below: sum.match_alpha ?? null,
                   cells: s.similarScope || null };
        },
        state: geneState,
        restore: (st) => this.openGene(st, "similar"),
      });
    }
    EXPORT_ADD.plot(this._sectionEl, {
      id: "genes.spatial_patterns", tab: "genes", label: "these spatial patterns", slot: ".sgp-actions",
      key: () => { const st = this._state; return (st.result && !st.running)
        ? `sgp:${VIEWER.meta ? VIEWER.meta.name : ""}:${st.scope || ""}:${st.result.summary ? st.result.summary.n_genes_tested : ""}:${st.gene || ""}` : null; },
      title: () => `Spatial gene patterns · ${this.significant().length} genes`,
      data: () => {
        const st = this._state;
        return { tables: [{ name: "spatial_gene_patterns", columns: ["gene", "rank", "moran_i", "q", "pct_expressing"],
          rows: (st.result.genes || []).map(g => [g.gene, g.rank, g.moran_i, g.qval, g.pct == null ? null : g.pct]) }] };
      },
      params: () => { const st = this._state, sm = st.result.summary || {}; return { genes_tested: sm.n_genes_tested, significant: this.significant().length, method: sm.method_label || null,
        sections: st.scope || null, gene: st.gene || null }; },
      state: geneState,
      restore: (st) => this.openGene(st),
    });
  },

  // Open of an export item: the section in the Genes tab's Analysis mode,
  // Spatial view; the ranking (calculated when missing), its sort and search;
  // the selected gene. With `part` ("match" | "similar") it resolves once that
  // gene's Annotation match or Similar spatial genes has arrived.
  async openGene(st, part) {
    const genes = (typeof TABS !== "undefined" && TABS.built) ? TABS.built.find(t => t.id === "genes") : null;
    if (genes && genes.mod && genes.mod._mode !== "analysis" && typeof genes.mod._showMode === "function") genes.mod._showMode("analysis");
    if (genes && genes.mod && typeof genes.mod._showAnalysisView === "function") genes.mod._showAnalysisView("spatial");
    const S = this._state;
    if (!S.result) await this.run();
    if (!S.result) throw new Error("the spatial patterns could not be calculated");
    if (st.sortKey) { S.sortKey = st.sortKey; S.sortDir = st.sortDir || -1; }
    S.search = st.search || "";
    if (st.gene) await this.selectGene(st.gene);
    this._render();
    this.revealSection();
    if (!part || !st.gene) return;
    // The match arrives first and asks for the similar genes (the first
    // similarity search builds its index, which takes longer).
    const done = () => part === "match"
      ? !S.matchLoading && !!(S.match || S.matchError)
      : !S.matchLoading && !S.similarLoading && !!(S.similar || S.similarError || S.matchError || (S.match && S.match.reason));
    for (let t = 0; t < 120000 && !done(); t += 200) await new Promise(r => setTimeout(r, 200));
  },

  _bodyHtml(esc) {
    const s = this._state;

    if (s.running) {
      return `<div class="sgp-state sgp-running" role="status">
        <span class="sgp-spinner" aria-hidden="true"></span>
        Building the spatial neighbourhood graph and scoring every gene…</div>`;
    }
    if (s.error) {
      // The backend's messages already say what to do next; only a bare
      // failure needs a fallback.
      return `<div class="sgp-state sgp-error" role="alert">
        <strong>Analysis failed.</strong> ${esc(s.error.message)}</div>`;
    }
    if (!s.result) {
      return `<div class="sgp-state">Not run yet.</div>`;
    }

    const sum = s.result.summary;
    if (!sum.n_genes_tested) {
      return `<div class="sgp-state sgp-none">No gene is expressed in enough
        cells to be tested (the floor is
        ${Math.round(sum.min_pct * 100)}% of cells). There is nothing to
        rank for this dataset.</div>`;
    }
    const sig = this.significant();
    if (!sig.length) {
      return `<div class="sgp-state sgp-none">No gene reaches q &lt;
          ${this.Q_THRESHOLD}. This dataset shows no statistically significant
          spatial organisation at the current settings.</div>`;
    }
    return this._tableHtml(esc, sig) + this._selectedHtml(esc);
  },

  // Summary of the selected gene, then its Annotation match and Similar
  // spatial genes. Everything below the table; nothing here re-runs the
  // global ranking.
  _selectedHtml(esc) {
    const s = this._state;
    if (!s.gene) {
      return `<div class="sgp-state sgp-hint">Click a gene to show its
        expression and compare its hotspot with annotations and other
        genes.</div>`;
    }
    const row = this._selectedRow();
    const total = s.result.genes.length;
    return `
      <h5 class="sgp-h2">Selected gene</h5>
      <div class="sgp-selected">
        <div class="sgp-gene-name">${esc(s.gene)}</div>
        <dl class="sgp-stats">
          <div><dt>Global Moran's I</dt><dd>${row ? row.moran_i.toFixed(3) : "—"}</dd></div>
          <div><dt>q-value</dt><dd>${row ? esc(this._fmtQ(row.qval)) : "—"}</dd></div>
          <div><dt>Rank</dt><dd>${row ? `${row.rank} / ${total.toLocaleString("en-US")}` : "—"}</dd></div>
          <div><dt>% expressing</dt><dd>${row ? `${Math.round((row.pct || 0) * 100)}%` : "—"}</dd></div>
        </dl>
      </div>
      ${this._matchHtml(esc)}`;
  },

  // -------------------------------------------------------------------------
  // Annotation Match
  // -------------------------------------------------------------------------
  _matchHtml(esc) {
    const s = this._state;
    const head = `<h5 class="sgp-h2 pv-add-h">Annotation match ${this._help("Annotation match",
      "Compare the gene's spatial hotspot with existing biological annotations.\n"
      + "The hotspot is the cells where the gene is high and so are their nearest "
      + "neighbours (local Moran's I, Benjamini–Hochberg q < 0.05)."
      + (s.matchScope ? `\nComputed over ${s.matchScope}.` : ""))}<span class="pv-head-actions sgp-match-add" data-pv-plot-actions></span></h5>`;

    if (s.matchLoading) {
      return `${head}<div class="sgp-state sgp-running" role="status">
        <span class="sgp-spinner" aria-hidden="true"></span>
        Comparing the hotspot with every annotation level…</div>`;
    }
    if (s.matchError) {
      return `${head}<div class="sgp-state sgp-error" role="alert">
        ${esc(s.matchError)}</div>`;
    }
    if (!s.match) return "";

    const sum = s.match.summary;
    // Each documented reason gets its OWN message, so the panel never leaves
    // the user guessing which of them applied.
    const reasons = {
      no_hotspot: `<strong>${esc(s.gene)}</strong> has no hotspot: no cells
        where it is significantly high among high neighbours, so there is
        nothing to match against an annotation.`,
      no_annotations: `This dataset has no biological annotation suitable for
        matching. ${sum.rejected.length
          ? `Excluded: ${sum.rejected.map(r => `${esc(r.label)} (${esc(r.reason)})`).join(", ")}.`
          : ""}`,
      no_levels: `Every annotation level holds fewer than
        ${sum.min_level_cells} cells, which is too few to test.`,
      no_significant_match: `No significant annotation match found. No level
        reaches both ${sum.min_overlap} overlapping cells and q &lt;
        ${sum.match_alpha}.`,
    };
    const warn = this._matchWarnings(esc, sum);
    if (s.match.reason) {
      return `${head}<div class="sgp-state sgp-none">
        ${reasons[s.match.reason] || "No annotation match found."}</div>${warn}`;
    }

    const best = s.match.best;
    // Identity by (field, level), NOT by object reference: `best` and its entry
    // in `matches` arrive as two separate objects from JSON, so a reference
    // comparison would list the best match twice.
    const rows = s.match.matches.filter(
      m => !(m.field === best.field && m.level_idx === best.level_idx));
    const shown = rows.slice(0, s.matchShown);
    const on = (m) => s.highlight && s.highlight.field === m.field
                   && s.highlight.levelIdx === m.level_idx;

    return `${head}
      <div class="sgp-best${on(best) ? " sgp-best-on" : ""}"
           data-field="${esc(best.field)}" data-level-idx="${best.level_idx}"
           data-annotation="${esc(best.annotation)}" data-level="${esc(best.level)}"
           role="button" tabindex="0"
           aria-label="Best match: ${esc(best.annotation)}, ${esc(best.level)}. Highlight it in the viewer.">
        <div class="sgp-best-tag">Best match</div>
        <div class="sgp-best-name">${esc(best.annotation)} · <strong>${esc(best.level)}</strong></div>
        <dl class="sgp-stats">
          <div><dt>Match score</dt><dd>${best.score.toFixed(2)}</dd></div>
          <div><dt>Hotspot precision</dt><dd>${Math.round(best.precision * 100)} %</dd></div>
          <div><dt>Category coverage</dt><dd>${Math.round(best.coverage * 100)} %</dd></div>
          <div><dt>Enrichment</dt><dd>${best.enrichment.toFixed(1)}×</dd></div>
          <div><dt>q-value</dt><dd>${esc(this._fmtQ(best.qval))}</dd></div>
        </dl>
      </div>

      ${shown.length ? `<h5 class="sgp-h2">Other matches</h5>
      <div class="sgp-table-scroll sgp-match-scroll">
        <table class="sgp-table">
          <thead><tr>
            <th class="sgp-th-plain">Rank</th>
            <th class="sgp-th-plain">Annotation</th>
            <th class="sgp-th-plain">Category</th>
            <th class="sgp-th-plain">Match</th>
          </tr></thead>
          <tbody>
            ${shown.map(m => `<tr class="sgp-row sgp-match-row${on(m) ? " sgp-row-on" : ""}"
              data-field="${esc(m.field)}" data-level-idx="${m.level_idx}"
              data-annotation="${esc(m.annotation)}" data-level="${esc(m.level)}"
              role="button" tabindex="0" aria-pressed="${on(m)}"
              aria-label="${esc(m.annotation)}, ${esc(m.level)}, match ${m.score.toFixed(2)}. Highlight it in the viewer.">
              <td class="sgp-rank">${m.rank}</td>
              <td class="sgp-td-gene">${esc(m.annotation)}</td>
              <td class="sgp-td-gene">${on(m)
                ? `<span class="sgp-row-mark" aria-hidden="true">●</span>` : ""}${esc(m.level)}</td>
              <td class="sgp-num">${m.score.toFixed(2)}</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
      ${rows.length > shown.length
        ? `<div class="sgp-table-foot">
             <span class="muted sgp-count">${shown.length} of
               ${rows.length.toLocaleString("en-US")}</span>
             <button class="btn-mini sgp-match-more">Show all matches</button>
           </div>` : ""}` : ""}
      ${s.highlight ? `<p class="muted sgp-highlight-note">Highlighting
        <strong>${esc(s.highlight.level)}</strong> — click it again to go back
        to <strong>${esc(s.gene)}</strong>'s expression.</p>` : ""}
      ${warn}
      ${this._similarHtml(esc)}`;
  },

  // -------------------------------------------------------------------------
  // Similar Spatial Genes
  // -------------------------------------------------------------------------
  _similarHtml(esc) {
    const s = this._state;
    // The scope of the search, under the "?": a bounded search must never read
    // as "the most similar gene in the dataset", and the "?" is where it says so.
    const scope = s.similar && s.similar.summary
      ? this._scopeText(s.similar.summary) + (s.similarScope ? ` Computed over ${s.similarScope}.` : "")
      : "";
    const head = `<h5 class="sgp-h2 pv-add-h">Similar spatial genes ${this._help("Similar spatial genes",
      "Genes with significant expression hotspots in similar spatial locations."
      + (scope ? "\n" + scope : ""))}<span class="pv-head-actions sgp-similar-add" data-pv-plot-actions></span></h5>`;

    if (s.similarLoading) {
      return `${head}<div class="sgp-state sgp-running" role="status">
        <span class="sgp-spinner" aria-hidden="true"></span>
        Preparing the hotspot index for up to
        ${this._state.similar?.summary?.candidate_limit || 400} spatial genes —
        the first run takes around 10–20 seconds. Later genes are instant.</div>`;
    }
    if (s.similarError) {
      return `${head}<div class="sgp-state sgp-error" role="alert">
        ${esc(s.similarError)}</div>`;
    }
    if (!s.similar) return "";

    const sum = s.similar.summary;

    const reasons = {
      no_hotspot: `<strong>${esc(s.gene)}</strong> has no hotspot: no cells
        where it is significantly high among high neighbours, so there is
        nothing to compare.`,
      not_measured: `<strong>${esc(s.gene)}</strong> was not measured in every
        section of this view, so it has no hotspot over the same cells as the
        others.${this._atlasActive() ? " Show only the sections that measured it to compare it." : ""}`,
      hotspot_too_small: `The hotspot of <strong>${esc(s.gene)}</strong> holds
        ${sum.n_hotspot} cells, below the ${sum.min_hotspot}-cell floor this
        comparison needs.`,
      no_candidates: `No other gene reaches a hotspot large enough to compare
        against.`,
      no_significant_match: `No significant similar spatial genes found. No
        candidate reaches both ${sum.min_overlap} overlapping cells and q &lt;
        ${sum.match_alpha}.`,
    };
    if (s.similar.reason) {
      return `${head}<div class="sgp-state sgp-none">
        ${reasons[s.similar.reason] || "No similar spatial genes found."}</div>`;
    }

    const rows = s.similar.matches;
    const shown = rows.slice(0, Math.min(s.similarShown, this.SIMILAR_MAX));
    const cmp = s.overlap;

    return `${head}
      <p class="muted sgp-scope-lead">Best match among
        ${sum.n_candidates.toLocaleString("en-US")} candidate spatial genes${
          s.similarScope ? ` · ${esc(s.similarScope)}` : ""}.</p>
      <div class="sgp-table-scroll sgp-similar-scroll">
        <table class="sgp-table">
          <thead><tr>
            <th class="sgp-th-plain">Gene</th>
            <th class="sgp-th-plain">Similarity</th>
            <th class="sgp-th-plain">q-value</th>
            <th class="sgp-th-plain"><span class="sgp-sr">Actions</span></th>
          </tr></thead>
          <tbody>
            ${shown.map(m => {
              // Everything the row detail promises, on hover and for readers.
              const tip = [
                m.gene,
                `Similarity ${m.score.toFixed(2)}`,
                `q-value ${this._fmtQ(m.qval)}`,
                `Overlapping cells ${m.overlap.toLocaleString("en-US")}`,
                `Selected coverage ${Math.round(m.coverage_a * 100)}%`,
                `Candidate coverage ${Math.round(m.coverage_b * 100)}%`,
                `Enrichment ${m.enrichment.toFixed(1)}×`,
                `Candidate hotspot ${m.size_b.toLocaleString("en-US")} cells`,
              ].join("\n");
              const cmpOn = cmp && cmp.candidate === m.gene;
              const prevOn = s.preview === m.gene;
              return `<tr class="sgp-row sgp-similar-row${prevOn ? " sgp-row-on" : ""}${
                  cmpOn ? " sgp-row-cmp" : ""}"
                data-gene="${esc(m.gene)}" title="${esc(tip)}"
                role="button" tabindex="0" aria-pressed="${prevOn}"
                aria-label="${esc(m.gene)}, similarity ${m.score.toFixed(2)}, ${
                  m.overlap.toLocaleString("en-US")} overlapping cells. ${prevOn
                    ? `Stop previewing it and return to ${esc(s.gene)}.`
                    : "Preview its expression without changing the analysis."}">
                <td class="sgp-td-gene">${prevOn
                  ? `<span class="sgp-row-mark" aria-hidden="true">●</span>` : ""}${esc(m.gene)}</td>
                <td class="sgp-num">${m.score.toFixed(2)}</td>
                <td class="sgp-num">${esc(this._fmtQ(m.qval))}</td>
                <td class="sgp-actions-cell">
                  <button class="sgp-mini sgp-compare" data-gene="${esc(m.gene)}"
                    title="Show where the two hotspots agree and differ"
                    aria-label="Compare hotspots of ${esc(s.gene)} and ${esc(m.gene)}"
                    >${cmpOn ? "◨" : "◫"}</button>
                </td>
              </tr>`;
            }).join("")}
          </tbody>
        </table>
      </div>
      <div class="sgp-table-foot">
        <span class="muted sgp-count">${shown.length} of
          ${rows.length.toLocaleString("en-US")}</span>
        ${shown.length < Math.min(rows.length, this.SIMILAR_MAX)
          ? `<button class="btn-mini sgp-similar-more">Show more</button>` : ""}
      </div>
      ${s.preview ? `<p class="muted sgp-preview-note" role="status">Previewing
        the expression of <strong>${esc(s.preview)}</strong>. The analysis above
        still refers to <strong>${esc(s.gene)}</strong> — click the row again to
        return to it.</p>` : `<p class="muted sgp-preview-hint">Click a row to
        preview that gene's expression. The analysis stays on
        <strong>${esc(s.gene)}</strong>.</p>`}
      ${cmp ? this._overlapLegendHtml(esc, cmp) : ""}`;
  },

  // What the similarity search compared against, in words (plain text: it is
  // a "?" description).
  _scopeText(sum) {
    const n = (v) => Number(v || 0).toLocaleString("en-US");
    const parts = [`Compared against the top ${n(sum.n_candidates)} significant spatial `
      + `genes ranked by Global Moran's I${sum.n_not_included
        ? `; ${n(sum.n_not_included)} further significant gene${sum.n_not_included === 1 ? "" : "s"} `
          + `outside that limit ${sum.n_not_included === 1 ? "was" : "were"} not compared` : ""}.`];
    if (sum.n_skipped_small) {
      parts.push(`${n(sum.n_skipped_small)} had a hotspot below ${sum.min_hotspot} cells `
        + `and ${sum.n_skipped_small === 1 ? "was" : "were"} skipped.`);
    }
    if (sum.n_skipped_not_measured) {
      parts.push(`${n(sum.n_skipped_not_measured)} ${sum.n_skipped_not_measured === 1 ? "was" : "were"} `
        + "left out: not measured in every section of this view.");
    }
    return parts.join(" ");
  },

  _overlapLegendHtml(esc, cmp) {
    const s = this._state;
    return `
      <h5 class="sgp-h2">Hotspot comparison</h5>
      <p class="muted sgp-desc"><strong>${esc(s.gene)}</strong> versus
        <strong>${esc(cmp.candidate)}</strong></p>
      <ul class="sgp-legend">
        ${this.OVERLAP_CLASSES.map(c => `<li class="sgp-legend-item"
            title="${esc(c.label)} — ${esc(c.plain)}">
          <span class="sgp-dot" aria-hidden="true"
                style="background:rgb(${c.rgb.join(",")})"></span>
          <span class="sgp-legend-copy">
            <span class="sgp-legend-label">${esc(c.label)}</span>
            <span class="sgp-legend-plain">${esc(c.plain)}</span>
          </span>
          <span class="sgp-legend-n">${(cmp.counts[c.label] ?? 0).toLocaleString("en-US")}</span>
        </li>`).join("")}
      </ul>
      <div class="sgp-actions sgp-map-actions">
        <button class="btn-mini sgp-compare-off">Back to ${esc(s.gene)}'s expression</button>
      </div>`;
  },

  // Anything the comparison had to leave out is stated, never hidden.
  _matchWarnings(esc, sum) {
    const bits = [];
    const large = (sum.annotations || []).filter(a => a.large);
    if (large.length) {
      bits.push(`${large.map(a => esc(a.label)).join(", ")} ${large.length === 1
        ? "has" : "have"} more than ${sum.large_annotation} levels — the table
        below shows only the strongest, and small categories match easily by
        chance.`);
    }
    if (sum.n_levels_too_small) {
      bits.push(`${sum.n_levels_too_small} level${sum.n_levels_too_small === 1
        ? "" : "s"} held fewer than ${sum.min_level_cells} cells and
        ${sum.n_levels_too_small === 1 ? "was" : "were"} not tested.`);
    }
    if ((sum.rejected || []).length) {
      bits.push(`Not considered: ${sum.rejected
        .map(r => `${esc(r.label)} (${esc(r.reason)})`).join(", ")}.`);
    }
    return bits.length
      ? `<p class="muted sgp-match-warn">${bits.join(" ")}</p>` : "";
  },

  // How the ranking on screen was computed: the line under the section's "?"
  // (plain text — a "?" description is never markup).
  _metaText(sum) {
    const s = this._state;
    const lines = [`${sum.method_label} · ${sum.n_cells.toLocaleString("en-US")} cells${
      sum.n_sections > 1 ? ` in ${sum.n_sections} sections (never joined)` : ""}${
      s.scope ? ` · ${s.scope}` : ""} · ${
      sum.dims}D coordinates · ${sum.n_genes_tested.toLocaleString("en-US")} of ${
      sum.n_genes_total.toLocaleString("en-US")} genes tested${
      s.result && s.result.cached ? " · loaded from cache" : ""}.`];
    // Sections of different gene panels (backend/moran.py): how the genes some
    // sections did not measure were handled.
    if (sum.n_genes_partial) {
      lines.push(`${sum.n_genes_partial.toLocaleString("en-US")} gene${
        sum.n_genes_partial === 1 ? "" : "s"} tested over the sections that measured ${
        sum.n_genes_partial === 1 ? "it" : "them"}.`);
    }
    if (sum.n_genes_not_measured) {
      lines.push(`${sum.n_genes_not_measured.toLocaleString("en-US")} not tested: `
        + "measured in too few cells of this view.");
    }
    return lines.join("\n");
  },

  _tableHtml(esc, sig) {
    const s = this._state;
    const rows = this._sorted();
    const shown = rows.slice(0, s.shown);
    const arrow = (k) => s.sortKey === k ? (s.sortDir === 1 ? " ▲" : " ▼") : "";
    const th = (k, label, title) =>
      `<th class="sgp-th${s.sortKey === k ? " sgp-th-on" : ""}" data-sort="${k}"` +
      ` role="button" tabindex="0" title="${esc(title)}"` +
      ` aria-sort="${s.sortKey === k ? (s.sortDir === 1 ? "ascending" : "descending") : "none"}">` +
      `${esc(label)}${arrow(k)}</th>`;

    return `
      <h5 class="sgp-h2">Spatially variable genes</h5>
      <div class="sgp-table-head">
        <input class="input sgp-search" type="search" placeholder="Search genes…"
               value="${esc(s.search)}" aria-label="Filter spatial genes by name">
      </div>
      <div class="sgp-table-scroll">
        <table class="sgp-table">
          <thead><tr>
            <th class="sgp-th-plain">Rank</th>
            ${th("gene", "Gene", "Sort by gene name")}
            ${th("moran_i", "Moran's I", "Sort by Moran's I")}
            ${th("qval", "q-value", "Sort by q-value")}
            ${th("pct", "% expr.", "Sort by percentage of cells expressing")}
          </tr></thead>
          <tbody>
            ${shown.map(g => `<tr class="sgp-row${g.gene === s.gene
              // While a temporary preview is on, the viewer is NOT showing the
              // primary gene, so its row steps back to a quieter "still the
              // primary, just not on screen" state and takes the full highlight
              // back the moment the preview is switched off.
              ? (s.preview ? " sgp-row-primary" : " sgp-row-on") : ""}"
              data-gene="${esc(g.gene)}" role="button" tabindex="0"
              aria-pressed="${g.gene === s.gene}"
              aria-label="${esc(g.gene)}, Moran's I ${g.moran_i.toFixed(3)}, rank ${g.rank}. Show its expression, annotation match and similar genes.">
              <td class="sgp-rank">${g.rank}</td>
              <td class="sgp-td-gene">${g.gene === s.gene
                ? `<span class="sgp-row-mark${s.preview ? " sgp-row-mark-muted" : ""}"
                     aria-hidden="true">●</span>` : ""}${esc(g.gene)}</td>
              <td class="sgp-num">${g.moran_i.toFixed(3)}</td>
              <td class="sgp-num">${esc(this._fmtQ(g.qval))}</td>
              <td class="sgp-num">${Math.round(g.pct * 100)}%</td>
            </tr>`).join("")}
          </tbody>
        </table>
      </div>
      <div class="sgp-table-foot">
        <span class="muted sgp-count">${shown.length.toLocaleString("en-US")}
          of ${rows.length.toLocaleString("en-US")}${s.search.trim()
            ? " matching" : ""} gene${rows.length === 1 ? "" : "s"}${
            s.scope ? ` · ${esc(s.scope)}` : ""}</span>
        ${rows.length > shown.length
          ? `<button class="btn-mini sgp-more">Show ${Math.min(
              this.PAGE, rows.length - shown.length)} more</button>` : ""}
      </div>`;
  },

  _atlasActive() {
    return typeof ATLAS !== "undefined" && !!ATLAS.active;
  },

  _fmtQ(v) {
    if (v == null) return "—";
    if (v === 0) return "< 1e-300";
    return v < 1e-4 ? v.toExponential(1) : v.toFixed(4);
  },

  // -------------------------------------------------------------------------
  // Wiring. Re-attached on every render; the module state is the source of
  // truth, so a rebuilt DOM never loses the ranking or the paging position.
  // -------------------------------------------------------------------------
  _wire() {
    const root = this._sectionEl;
    const s = this._state;
    if (!root) return;

    // Same entry point the Tools launcher uses. No `reuse`: pressing Calculate
    // is an explicit request to run it again.
    const run = root.querySelector(".sgp-run");
    if (run) run.onclick = () => this.calculateSpatialPatterns();

    const search = root.querySelector(".sgp-search");
    if (search) search.oninput = () => {
      s.search = search.value;
      s.shown = this.PAGE;                 // a new filter starts at page one
      this._render();
      const again = this._sectionEl.querySelector(".sgp-search");
      if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
    };

    root.querySelectorAll(".sgp-th[data-sort]").forEach(th => {
      const apply = () => {
        const k = th.dataset.sort;
        // Re-clicking the active column flips it; a new column starts in its
        // most useful direction — ascending for q and the name, descending
        // for the magnitudes.
        if (s.sortKey === k) s.sortDir = -s.sortDir;
        else { s.sortKey = k; s.sortDir = (k === "qval" || k === "gene") ? 1 : -1; }
        this._render();
      };
      th.onclick = apply;
      th.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); apply();
      };
    });

    root.querySelectorAll(".sgp-row").forEach(row => {
      const pick = () => this.selectGene(row.dataset.gene);
      row.onclick = pick;
      row.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); pick();
      };
    });
    const best = root.querySelector(".sgp-best");
    if (best) {
      const pick = () => this.highlightLevel(best.dataset.field,
        Number(best.dataset.levelIdx), best.dataset.annotation, best.dataset.level);
      best.onclick = pick;
      best.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); pick();
      };
    }
    root.querySelectorAll(".sgp-match-row").forEach(row => {
      const pick = () => this.highlightLevel(row.dataset.field,
        Number(row.dataset.levelIdx), row.dataset.annotation, row.dataset.level);
      row.onclick = pick;
      row.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); pick();
      };
    });
    root.querySelectorAll(".sgp-similar-row").forEach(row => {
      const pick = (e) => {
        // The per-row button must not also trigger the preview.
        if (e.target.closest(".sgp-mini")) return;
        // A PREVIEW, not a selection: the primary gene, its statistics, its
        // annotation match and this ranking all stay exactly as they are.
        this.previewGene(row.dataset.gene);
      };
      row.onclick = pick;
      row.onkeydown = (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault(); pick(e);
      };
    });
    root.querySelectorAll(".sgp-compare").forEach(btn => {
      btn.onclick = (e) => { e.stopPropagation(); this.compareHotspots(btn.dataset.gene); };
    });
    const simMore = root.querySelector(".sgp-similar-more");
    if (simMore) simMore.onclick = () => {
      this._state.similarShown = this.SIMILAR_MAX;
      this._render();
    };
    const cmpOff = root.querySelector(".sgp-compare-off");
    if (cmpOff) cmpOff.onclick = () => {
      this._state.overlap = null;
      this._showSelectedExpression();
      this._render();
    };

    const moreM = root.querySelector(".sgp-match-more");
    if (moreM) moreM.onclick = () => {
      this._state.matchShown = Number.MAX_SAFE_INTEGER;
      this._render();
    };

    const more = root.querySelector(".sgp-more");
    if (more) more.onclick = () => {
      // Remember the scroll offset: appending rows must not jump the list.
      const box = root.querySelector(".sgp-table-scroll");
      const at = box ? box.scrollTop : 0;
      s.shown += this.PAGE;
      this._render();
      const again = this._sectionEl.querySelector(".sgp-table-scroll");
      if (again) again.scrollTop = at;
    };
  },
};
