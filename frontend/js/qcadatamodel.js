// PointillViz — Sample Quality Control: AnnData data-model panel.
//
// An ORIGINAL PointillViz diagram of the AnnData object the current dataset
// was converted from — NOT a copy, trace, or derivative of any scverse/
// anndata image asset. The composition (a central .X matrix with var above
// it, obs to its right, obsm/obsp to its left, varm/varp below it, and uns
// as a free-floating "{ … }" bag) follows the FUNCTIONAL relationship
// AnnData itself defines between its slots — obs/var are dimensions of X,
// obsm/varm/obsp/varp/layers share one of X's axes, uns shares none. The
// coordinates, box sizes, colours, stack-of-cards ghost outlines and
// dimension guide lines use PointillViz's own dark-UI visual language (mono
// type, --hl-dim-alpha dimming, the app's focus ring/border tokens). The
// hover-highlight/dim-the-rest interaction reuses PointillViz's
// dim-the-context idiom (--hl-dim-alpha, frontend/css/tokens.css) and the
// hover/pin state machine of frontend/js/alluvial.js.
//
// Layout, in one sentence: `.X` is a stack of same-shaped matrices (the
// ghost outlines behind it stand for `layers`); everything sharing X's ROW
// count (n_obs) — obsp, obsm, obs — lines up in the same horizontal band and
// is tied together by the "obs_names" guide; everything sharing X's COLUMN
// count (n_var) — var, varm, varp — lines up in the same vertical band and
// is tied together by the "var_names" guide; `uns` sits apart, drawn as
// "{ … }" rather than a box, because it shares neither dimension.
//
// Data path: this is the ONE panel in Sample Quality Control that reads the
// ORIGINAL .h5ad instead of the converted dataset — `var`, `varm`, `obsp`,
// `varp` and full `uns` simply aren't persisted in cells.bin/gene_counts.bin/
// meta.json/qc.json. The source file's path is best-effort
// (meta.provenance.source_h5ad, recorded not copied at import time), so it
// can be unavailable (moved/deleted/converted on another machine) — this
// panel then shows the diagram in a static, non-interactive state with a
// calm explanation instead of erroring.
//
// varm/obsp/varp get presence/emptiness only (matching what
// backend/adata_model.py reports). `layers` has no shape of its own in real
// AnnData (it's a dict of X-shaped matrices) — represented only by X's ghost
// outlines plus a small caption, which is still a full interactive hotspot
// like every box.

const QCADATAMODEL = {
  el: null,
  _token: 0,
  _cleanup: [],
  _datasetName: null,
  _section: null,         // an atlas: the section whose source is shown
  _loadSeq: 0,            // the structure request that may still render
  _structure: null,       // parsed /api/qc/adata_structure response
  _hovered: null,          // transient category under pointer/focus
  _pinned: null,           // sticky selected category
  _entrySel: null,         // {category, key} of the selected entry, or null
  _statsInflight: null,    // Map<"category::key", Promise> — server-side
                           // caching/dedup already lives in backend/serve.py
                           // (_ADATA_STATS_CACHE); this is the CLIENT-side
                           // half, so a double-click or two open previews of
                           // the same field never fire two network requests.
  _entriesCat: null,       // category whose entry LIST is currently rendered
                           // in .adm-entries — distinct from `_pinned`,
                           // which can already say "X" while the detail
                           // pane is still showing a previous category's
                           // entries/preview during .X's silent reload
                           // (see _togglePin/_selectEntry's `silent` mode).

  // ---------------------------------------------------------------------
  // Geometry — an original, hand-placed "stacked data blocks" composition
  // (not a ring, not a network graph). Coordinates are plain numbers in a
  // fixed SVG viewBox that scales to any container width via CSS, so the
  // relative proportions below are what stays constant across window sizes.
  //
  //   obsp   obsm |     .X (+var above, varm/varp below)     | obs
  //          uns  |                                          |
  //
  // obsp/obsm/.X/obs all occupy the SAME y-range (the "obs_names" row band);
  // var/.X/varm/varp are all horizontally centered on the SAME x (the
  // "var_names" column). Both are made explicit by a thin guide line.
  // ---------------------------------------------------------------------
  _GHOST_OFFSET: 5,
  _LABELS: { X: ".X", obs: "obs", var: "var", obsm: "obsm", varm: "varm",
             obsp: "obsp", varp: "varp", uns: "uns", layers: "layers" },
  _LAYOUT: [
    // The expression matrix: large, near-square, hub of both dimensions.
    { cat: "X",    kind: "rect", x: 320, y: 140, w: 180, h: 150, stack: 2, big: true },
    // var_names column: var (above X), varm, varp (below X) — same x-center.
    { cat: "var",  kind: "rect", x: 320, y: 60,  w: 180, h: 50,  stack: 0 },
    { cat: "varm", kind: "rect", x: 300, y: 325, w: 220, h: 55,  stack: 2 },
    { cat: "varp", kind: "rect", x: 280, y: 400, w: 260, h: 70,  stack: 2 },
    // obs_names row: obsp, obsm (left of X), obs (right of X) — same y-range.
    { cat: "obs",  kind: "rect", x: 565, y: 140, w: 70,  h: 150, stack: 0 },
    { cat: "obsm", kind: "rect", x: 200, y: 140, w: 70,  h: 150, stack: 2 },
    { cat: "obsp", kind: "rect", x: 10,  y: 140, w: 150, h: 150, stack: 2 },
    // Not a matrix — an arbitrary key/value bag, so it is deliberately NOT
    // a rectangle: nothing about it should look like it shares a dimension.
    { cat: "uns",  kind: "brace", x: 30, y: 400, w: 190, h: 70 },
  ],
  // `layers` has no rectangle of its own (see header note) — just a small
  // interactive caption between .X and varm, which sits low enough to leave
  // it room.
  _LAYERS_LABEL: { x: 410, y: 306 },
  _GUIDES: [
    { id: "obs_names", axis: "obs", kind: "h", pos: 125, from: 10, to: 635,
      ticks: [85, 235, 410, 600], labelAt: 190 },
    { id: "var_names", axis: "var", kind: "v", pos: 558, from: 60, to: 478,
      ticks: [85, 215, 352, 435], labelAt: 260 },
  ],
  _OBS_DIM: new Set(["obsp", "obsm", "X", "obs"]),
  _VAR_DIM: new Set(["var", "X", "varm", "varp"]),
  _STRUCTURE_ONLY: new Set(["varm", "obsp", "varp"]),

  // =======================================================================
  // Number formatting — apostrophe as the thousands separator (135'890),
  // specific to THIS panel (independent of the app-wide fmtNum() in
  // util.js, which uses the browser locale's own separator). One central
  // place; every spot below that renders a count, dimension, nnz, or
  // measurement goes through one of these three — never a scattered inline
  // .replace() or ad hoc toLocaleString() call.
  //
  // int vs float is NEVER guessed from the value itself — a whole-number
  // measurement (mean == 1000.0) is indistinguishable from a genuine count
  // once it has reached JS as a plain `number`. Every call site decides
  // from what the backend actually told it the value IS: a count/
  // dimension/frequency (n_missing, cardinality, a shape entry, nnz, a
  // category's entry count) always goes through _fmtInt; a value drawn
  // from a column or matrix whose own dtype starts with int/uint/bool
  // goes through _fmtInt too (a bona fide count column, e.g. total_counts
  // stored as int32); anything else numeric — dtype starting with float,
  // or a computed statistic like "mean" — goes through _fmtFloat, which
  // preserves decimals instead of ever silently dropping them. Text
  // (identifiers, category labels, dtype strings, file paths) is never
  // passed to either, no matter how numeric-looking it is — that
  // separation is what _fmtByDtype's `typeof n !== "number"` guard
  // enforces at the one shared entry point.
  _fmtGroupDigits(digits) { return ADATA_PREVIEW.fmtGroupDigits(digits); },

  // A count / dimension / frequency — always a whole number, never
  // decimals, even if it arrives as e.g. 1234567.0.
  _fmtInt(n) { return ADATA_PREVIEW.fmtInt(n); },

  // A measurement — keeps its decimal places (rounded to exactly `digits`
  // when given, so e.g. a mean never loses the ".00" that marks it as a
  // measurement rather than a count; otherwise its own natural JS
  // precision, e.g. 6949.4927), grouping only the integer part.
  //
  // A float value that HAPPENS to be whole (823463.3125's neighbor cell in
  // the same column might genuinely be 1495308.0) still gets ".0" forced
  // on — never left to collapse to a bare "1'495'308" indistinguishable
  // from an integer count. That is the one case JS's own number->string
  // conversion cannot be trusted for here: it drops a trailing ".0"
  // exactly when the "still a measurement" cue matters most.
  _fmtFloat(n, digits) { return ADATA_PREVIEW.fmtFloat(n, digits); },

  // Maps a backend dtype STRING to _fmtInt vs _fmtFloat — the one place
  // that pattern lives, so no call site repeats it. Passes non-numbers
  // (categorical labels, `null`, booleans-as-text) through completely
  // unchanged, so it is always safe to call on a `head`/table cell without
  // checking is_numeric first — a text value simply never matches the
  // `typeof n === "number"` guard.
  _fmtByDtype(n, dtype) { return ADATA_PREVIEW.fmtByDtype(n, dtype); },

  // =======================================================================
  // Mount / teardown — same {mount(container, qc, datasetName), destroy()}
  // contract as QCCARDS/CELLQC/QCVIOLIN.
  // =======================================================================
  async mount(container, qc, datasetName) {
    this.destroy();
    if (!container || !datasetName) return;
    const token = ++this._token;
    this._datasetName = datasetName;
    this._statsInflight = new Map();

    const sec = document.createElement("section");
    sec.className = "qc-section adm-section";
    sec.innerHTML = `
      <article class="pv-data-panel qc-card adm-card">
        <div class="adm-card-head">
          <div class="adm-card-title-row">
            <h2 class="qc-card-title">ANNDATA CONTENTS</h2>
            <label class="adm-section-pick" hidden><span>Section</span><select class="input"></select></label>
          </div>
          <span class="adm-card-sub">Structure and available data in the source .h5ad</span>
        </div>
        <div class="adm-status" hidden></div>
        <svg class="adm-diagram" viewBox="0 0 660 500" role="group"
             aria-label="AnnData data model diagram">
          <g class="adm-guides"></g>
          <g class="adm-boxes"></g>
        </svg>
        <div class="adm-detail">
          <div class="adm-entries" aria-label="Entries"></div>
          <div class="adm-preview" aria-label="Preview"></div>
        </div>
      </article>`;
    container.appendChild(sec);
    this.el = sec;

    this._buildDiagram();
    this._wireDiagramEvents();
    this._wireEntriesEvents();
    this._wireStatsEvents();
    this._wireSectionPick();
    this._renderEntries(null);
    await this._loadStructure(token);
  },

  // The request body: the dataset, and on an atlas the section shown.
  _body(extra) {
    return { dataset: this._datasetName, ...(this._section ? { section: this._section } : {}), ...extra };
  },

  // An atlas's sources are its sections' files: the picker chooses whose,
  // and everything the panel shows is read again from that one.
  _wireSectionPick() {
    const sel = this.el.querySelector(".adm-section-pick select");
    const onChange = () => {
      this._section = sel.value || null;
      this._pinned = null; this._hovered = null;
      this._statsInflight = new Map();
      this._renderEntries(null);
      this._updateVisuals();
      this._loadStructure(this._token);
    };
    sel.addEventListener("change", onChange);
    this._cleanup.push(() => sel.removeEventListener("change", onChange));
  },

  _applySections(res) {
    const pick = this.el.querySelector(".adm-section-pick");
    const sub = this.el.querySelector(".adm-card-sub");
    const secs = (res && Array.isArray(res.sections)) ? res.sections : [];
    pick.hidden = !secs.length;
    if (!secs.length) return;
    const sel = pick.querySelector("select");
    sel.innerHTML = secs.map(s => `<option value="${escapeHtml(s.section_id)}">${escapeHtml(s.label || s.section_id)}` +
      (Number.isFinite(s.n_cells) ? ` · ${this._fmtInt(s.n_cells)} cells` : "") + `</option>`).join("");
    if (res.section) { sel.value = res.section; this._section = res.section; }
    const split = res.split;
    sub.textContent = `Structure and available data in section ${res.section || ""}'s source .h5ad` +
      (split ? `: its cells where ${split.obs} = ${split.value}` : "");
  },

  async _loadStructure(token) {
    const seq = ++this._loadSeq;
    let res;
    try {
      res = await apiJSON("/api/qc/adata_structure", this._body({}));
    } catch (e) {
      // A thrown apiJSON error means the REQUEST itself failed (bad/unknown
      // dataset name, missing anndata dependency, dataset not converted) —
      // a different problem from "the AnnData file has an issue", which the
      // backend instead answers with HTTP 200 + {available:false, reason}.
      // Collapsing both into one reason would make a rejected dataset name
      // look identical to "file could not be opened" in the UI.
      const detail = (e && e.payload && e.payload.error) || (e && e.message) || String(e);
      res = { available: false, reason: "request_failed", detail };
    }
    if (token !== this._token || seq !== this._loadSeq) return;   // switched mid-flight
    this._structure = res;
    this._applySections(res);
    this._renderAvailability(res);
  },

  destroy() {
    this._token++;
    this._cleanup.forEach(fn => { try { fn(); } catch (_) {} });
    this._cleanup = [];
    if (this.el && this.el.parentNode) this.el.parentNode.removeChild(this.el);
    this.el = null; this._structure = null; this._hovered = null;
    this._pinned = null; this._entrySel = null; this._entriesCat = null; this._datasetName = null;
    this._section = null;
    this._statsInflight = null;
  },

  // =======================================================================
  // Diagram construction (static markup; only classes/text change after).
  // Three element kinds share the SAME `.adm-box[data-cat]` contract that
  // _wireDiagramEvents/_updateVisuals/_renderAvailability already expect —
  // only their visual shape differs.
  // =======================================================================
  _boxRectMarkup(b) {
    const OFF = this._GHOST_OFFSET, stack = b.stack || 0;
    const extW = b.w + stack * OFF, extH = b.h + stack * OFF;
    let ghosts = "";
    // Farthest ghost first, so the nearer ones (and the solid face) paint
    // over it — a simple back-to-front "stack of cards" read.
    for (let i = stack; i >= 1; i--) {
      ghosts += `<rect class="adm-ghost" x="${b.x + i * OFF}" y="${b.y + i * OFF}"
                       width="${b.w}" height="${b.h}" rx="6"></rect>`;
    }
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const labelDy = b.big ? -10 : -6, countDy = b.big ? 16 : 11;
    const labelCls = b.big ? "adm-box-label adm-box-label-lg" : "adm-box-label";
    return `<g class="adm-box" data-cat="${b.cat}" data-shape="rect" tabindex="0" role="button"
               aria-pressed="false" aria-label="${escapeHtml(this._LABELS[b.cat] || b.cat)}">
      <rect class="adm-hit" x="${b.x}" y="${b.y}" width="${extW}" height="${extH}" fill="transparent"></rect>
      ${ghosts}
      <rect class="adm-face" x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="6"></rect>
      <text x="${cx}" y="${cy + labelDy}" text-anchor="middle" class="${labelCls}">${escapeHtml(this._LABELS[b.cat] || b.cat)}</text>
      <text x="${cx}" y="${cy + countDy}" text-anchor="middle" class="adm-box-count"></text>
    </g>`;
  },

  // `uns` is an arbitrary key/value bag, not a matrix — drawn as "{ … }"
  // rather than a rectangle so it never reads as sharing X's dimensions.
  _boxBraceMarkup(b) {
    const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    return `<g class="adm-box adm-box-brace" data-cat="uns" data-shape="brace" tabindex="0"
               role="button" aria-pressed="false" aria-label="uns">
      <rect class="adm-hit" x="${b.x - 8}" y="${b.y - 26}" width="${b.w + 16}" height="${b.h + 46}" fill="transparent"></rect>
      <text x="${cx}" y="${b.y - 10}" text-anchor="middle" class="adm-box-label">uns</text>
      <text x="${b.x}" y="${cy + 16}" class="adm-brace" text-anchor="start">{</text>
      <text x="${cx}" y="${cy + 6}" text-anchor="middle" class="adm-brace-dots">•••</text>
      <text x="${b.x + b.w}" y="${cy + 16}" class="adm-brace" text-anchor="end">}</text>
      <text x="${cx}" y="${b.y + b.h + 18}" text-anchor="middle" class="adm-box-count"></text>
    </g>`;
  },

  // `layers` has no shape of its own (see module header) — a small caption
  // that is still a full interactive hotspot via its invisible hit rect.
  _layersLabelMarkup(pos) {
    return `<g class="adm-box adm-box-caption" data-cat="layers" data-shape="label" tabindex="0"
               role="button" aria-pressed="false" aria-label="layers">
      <rect class="adm-hit" x="${pos.x - 44}" y="${pos.y - 12}" width="88" height="26" fill="transparent"></rect>
      <text x="${pos.x}" y="${pos.y}" text-anchor="middle" class="adm-box-label adm-box-label-sm">layers</text>
      <text x="${pos.x}" y="${pos.y + 12}" text-anchor="middle" class="adm-box-count"></text>
    </g>`;
  },

  // Thin dimension-sharing guides — purely informational, never a `.adm-box`
  // (no click target of their own): "obs_names" threads horizontally through
  // obsp/obsm/.X/obs, "var_names" vertically through var/.X/varm/varp. Tick
  // marks land on each participant's own center, computed from _LAYOUT so
  // they can never drift out of sync with the boxes themselves.
  _guideMarkup(g) {
    const ticks = g.ticks.map(t => g.kind === "h"
      ? `<line class="adm-guide-tick" x1="${t}" y1="${g.pos - 5}" x2="${t}" y2="${g.pos + 5}"></line>`
      : `<line class="adm-guide-tick" x1="${g.pos - 5}" y1="${t}" x2="${g.pos + 5}" y2="${t}"></line>`
    ).join("");
    const line = g.kind === "h"
      ? `<line class="adm-guide-line" x1="${g.from}" y1="${g.pos}" x2="${g.to}" y2="${g.pos}"></line>`
      : `<line class="adm-guide-line" x1="${g.pos}" y1="${g.from}" x2="${g.pos}" y2="${g.to}"></line>`;
    const label = g.kind === "h"
      ? `<text x="${g.labelAt}" y="${g.pos - 9}" text-anchor="middle" class="adm-guide-label">${g.id}</text>`
      : `<text x="${g.pos + 12}" y="${g.labelAt}" class="adm-guide-label"
               transform="rotate(-90 ${g.pos + 12} ${g.labelAt})" text-anchor="middle">${g.id}</text>`;
    return `<g class="adm-guide" data-axis="${g.axis}">${line}${ticks}${label}</g>`;
  },

  _buildDiagram() {
    const svg = this.el.querySelector(".adm-diagram");
    const guides = svg.querySelector(".adm-guides");
    const boxes = svg.querySelector(".adm-boxes");
    guides.innerHTML = this._GUIDES.map(g => this._guideMarkup(g)).join("");
    // Rects first, "layers" caption last, so its thin sliver of hit-area
    // between .X and varm wins any pixel it happens to share with either.
    boxes.innerHTML = this._LAYOUT.map(b =>
      b.kind === "brace" ? this._boxBraceMarkup(b) : this._boxRectMarkup(b)
    ).join("") + this._layersLabelMarkup(this._LAYERS_LABEL);
  },

  // =======================================================================
  // Hover/dim + click/pin — mirrors alluvial.js's _updateHighlightVisuals:
  // one delegated repaint, never a full SVG rebuild mid-interaction (that
  // would drop keyboard focus and break hit-testing mid-hover).
  // =======================================================================
  _wireDiagramEvents() {
    const svg = this.el.querySelector(".adm-diagram");
    const boxOf = (e) => e.target.closest ? e.target.closest(".adm-box") : null;

    const onOver = (e) => { const g = boxOf(e); if (!g) return;
      this._hovered = g.dataset.cat; this._updateVisuals(); };
    const onOut = (e) => { const g = boxOf(e); if (!g) return;
      if (this._hovered === g.dataset.cat) { this._hovered = null; this._updateVisuals(); } };
    const onClick = (e) => { const g = boxOf(e); if (!g) return; this._togglePin(g.dataset.cat); };
    const onKeydown = (e) => {
      if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
      const g = boxOf(e); if (!g) return;
      e.preventDefault(); this._togglePin(g.dataset.cat);
    };
    // focusin/focusout bubble (unlike focus/blur), so one delegated listener
    // on the svg covers every box — same reasoning as alluvial.js's
    // _onSvgFocusIn/_onSvgFocusOut.
    svg.addEventListener("pointerover", onOver);
    svg.addEventListener("pointerout", onOut);
    svg.addEventListener("focusin", onOver);
    svg.addEventListener("focusout", onOut);
    svg.addEventListener("click", onClick);
    svg.addEventListener("keydown", onKeydown);
    this._cleanup.push(() => {
      svg.removeEventListener("pointerover", onOver);
      svg.removeEventListener("pointerout", onOut);
      svg.removeEventListener("focusin", onOver);
      svg.removeEventListener("focusout", onOut);
      svg.removeEventListener("click", onClick);
      svg.removeEventListener("keydown", onKeydown);
    });
  },

  _togglePin(cat) {
    if (this._structure && this._structure.available === false) return;  // static state
    this._pinned = (this._pinned === cat) ? null : cat;
    this._updateVisuals();
    // .X is pinned/highlighted immediately either way, but it has no entry
    // list of its own — reloading it must not blank whatever the PREVIOUS
    // category left showing. `silent: true` fetches without touching the
    // detail pane at all until a valid preview genuinely arrives (or leaves
    // it untouched on failure); unpinning (._pinned === null) still clears
    // normally via _renderEntries, same as every other category.
    if (this._pinned === "X") this._selectEntry("X", null, { silent: true });
    else this._renderEntries(this._pinned);
  },

  _updateVisuals() {
    if (!this.el) return;
    const active = this._hovered || this._pinned;
    this.el.querySelectorAll(".adm-box").forEach(g => {
      const cat = g.dataset.cat;
      g.classList.toggle("adm-dim", !!active && cat !== active);
      g.classList.toggle("adm-active", cat === active);
      g.classList.toggle("adm-pinned", cat === this._pinned);
      g.setAttribute("aria-pressed", String(cat === this._pinned));
    });
    // A guide brightens when the active box actually shares that dimension
    // (hovering .X lights up BOTH — it sits at the intersection of both),
    // and dims along with everything else otherwise.
    this.el.querySelectorAll(".adm-guide").forEach(g => {
      const axis = g.dataset.axis;
      const onDim = axis === "obs" ? this._OBS_DIM : this._VAR_DIM;
      g.classList.toggle("adm-guide-active", !!active && onDim.has(active));
      g.classList.toggle("adm-dim", !!active && !onDim.has(active));
    });
  },

  // =======================================================================
  // Availability — whole-panel state after the structure fetch resolves.
  // =======================================================================
  _renderAvailability(res) {
    if (!this.el) return;
    const svg = this.el.querySelector(".adm-diagram");
    const status = this.el.querySelector(".adm-status");
    const box = (cat) => svg.querySelector(`.adm-box[data-cat="${cat}"]`);

    if (res && res.available) {
      status.hidden = true;
      svg.classList.remove("adm-static");
      const cats = res.categories || {};
      for (const cat of Object.keys(cats)) {
        const g = box(cat); if (!g) continue;
        const c = cats[cat];
        const countEl = g.querySelector(".adm-box-count");
        if (cat === "X") {
          countEl.textContent = c && c.available
            ? (c.shape || []).map(v => this._fmtInt(v)).join("×") : "n/a";
          g.classList.toggle("adm-empty", !(c && c.available));
        } else {
          const n = (c && typeof c.count === "number") ? c.count : 0;
          countEl.textContent = n === 0 ? "empty" : this._fmtInt(n);
          g.classList.toggle("adm-empty", n === 0);
        }
      }
      return;
    }

    // Unavailable: the diagram still teaches the model, but is non-interactive.
    svg.classList.add("adm-static");
    svg.querySelectorAll(".adm-box").forEach(g => g.removeAttribute("tabindex"));
    this._pinned = null; this._hovered = null; this._updateVisuals();
    const reason = (res && res.reason) || "request_failed";
    const path = res && res.source_h5ad;
    const detail = res && res.detail;
    const MESSAGES = {
      source_missing: `Original AnnData file not available for preview.` +
        (path ? ` Recorded source: <code>${escapeHtml(path)}</code>` : ""),
      no_provenance: `This dataset predates AnnData structure preview — no original file was recorded.`,
      open_failed: `Original AnnData file could not be opened for preview.` +
        (detail ? ` (${escapeHtml(String(detail))})` : ""),
      // The REQUEST failed (unknown/rejected dataset, missing dependency,
      // dataset not converted) — distinct from a problem with the AnnData
      // file itself, which the two reasons above describe.
      unknown_section: `This atlas has no such section.`,
      request_failed: `AnnData structure could not be loaded for this dataset` +
        (detail ? `: ${escapeHtml(String(detail))}` : "."),
    };
    status.hidden = false;
    status.innerHTML = `<p class="adm-unavailable">${MESSAGES[reason] || MESSAGES.request_failed}</p>`;
    this._renderEntries(null);
  },

  // =======================================================================
  // Entries panel
  // =======================================================================
  _renderEntries(cat) {
    if (!this.el) return;
    const host = this.el.querySelector(".adm-entries");
    this.el.querySelector(".adm-preview").innerHTML = "";
    this._entrySel = null;
    this._entriesCat = cat;   // never "X" — _togglePin routes X elsewhere
    if (!cat) { host.innerHTML = ""; return; }
    if (cat === "X") { host.innerHTML = ""; return; }   // X previews immediately, no list

    const cats = (this._structure && this._structure.categories) || {};
    const c = cats[cat];
    if (!c) { host.innerHTML = `<p class="adm-empty-row">No data.</p>`; return; }

    if (this._STRUCTURE_ONLY.has(cat)) {
      host.innerHTML = c.count > 0
        ? `<p class="adm-empty-row">${this._fmtInt(c.count)} ${escapeHtml(cat)} entr${c.count === 1 ? "y" : "ies"} present.</p>
           <p class="adm-empty-row">Structure only — detailed preview isn't available yet.</p>`
        : `<p class="adm-empty-row">No ${escapeHtml(cat)} in this AnnData.</p>`;
      return;
    }

    const entries = c.entries || [];
    if (!entries.length) {
      host.innerHTML = `<p class="adm-empty-row">No ${escapeHtml(cat)} in this AnnData.</p>`;
      return;
    }
    // Each row is followed immediately by its OWN accordion panel — the
    // preview for a row opens right there, never collected at the bottom
    // of the list, so a long list never separates a selection from its
    // data. `idx` (not the entry name) makes the panel id, since a key can
    // contain characters that are awkward in an id/selector, and it stays
    // unique within one render regardless.
    host.innerHTML = entries.map((e, idx) => {
      const badge = this._entryBadge(cat, e);
      const rowId = `adm-erow-${idx}`, panelId = `adm-acc-${idx}`;
      return `<div class="adm-eitem">
        <div class="adm-erow" id="${rowId}" tabindex="0" role="button" aria-expanded="false"
             aria-controls="${panelId}" data-key="${escapeHtml(e.name)}"
             aria-label="${escapeHtml(e.name)}, ${escapeHtml(badge)}">
          <span class="adm-erow-name" title="${escapeHtml(e.name)}">${escapeHtml(e.name)}</span>
          <span class="adm-erow-badge">${escapeHtml(badge)}</span>
        </div>
        <div class="adm-eaccordion" id="${panelId}" role="region" aria-labelledby="${rowId}">
          <div class="adm-eaccordion-inner"><div class="adm-eaccordion-content"></div></div>
        </div>
      </div>`;
    }).join("");
    // Row clicks are handled by ONE delegated listener wired once in mount()
    // (_wireEntriesEvents) — see its comment for why attaching a fresh
    // listener here on every pin would stack stale handlers.
  },

  // Wired ONCE per mount, not per _renderEntries call: `host.innerHTML =`
  // above replaces the ROWS, but re-running this function every time a
  // category is pinned would keep ADDING click/keydown listeners to
  // the same never-recreated `host` container without ever removing the
  // old ones — each carrying a stale `cat` closure from a PREVIOUS pin. A
  // single click would then fire every stacked handler at once, each
  // racing to overwrite `_entrySel`/the preview with its own (often now
  // invalid) category. Reading `this._entriesCat` live, instead of a
  // closed-over `cat`, makes the handler correct regardless of how many
  // times the panel was re-rendered before it.
  _wireEntriesEvents() {
    const host = this.el.querySelector(".adm-entries");
    const go = (e) => {
      const r = e.target.closest(".adm-erow"); if (!r) return;
      if (e.type === "keydown") {
        if (e.key !== "Enter" && e.key !== " " && e.key !== "Spacebar") return;
        e.preventDefault();
      }
      // `this._entriesCat`, not `this._pinned`: while .X's silent reload is
      // in flight, `_pinned` already says "X" but these ROWS still belong
      // to whatever category was pinned before — routing by `_pinned` here
      // would misfile a click on a still-visible old row as an .X preview.
      if (!this._entriesCat) return;
      this._toggleAccordion(r);
    };
    host.addEventListener("click", go);
    host.addEventListener("keydown", go);
    this._cleanup.push(() => {
      host.removeEventListener("click", go);
      host.removeEventListener("keydown", go);
    });
  },

  // =======================================================================
  // On-demand statistics — an inline "Calculate statistics" CELL inside the
  // SAME single-row `.adm-stat-grid` that already shows dtype/distinct
  // (columns) or is added for that purpose (matrices) — same row, same
  // height as every other stat, never a separate block layered on top of
  // the preview. `.adm-stat-grid` is a `display:flex; flex-wrap:nowrap`
  // row with `overflow-x:auto` (frontend/css/style.css) — it never wraps
  // onto a second line and never needs `position` at all: a row that runs
  // out of horizontal room scrolls instead of wrapping or overlapping
  // anything underneath it.
  //
  // State lives entirely in the ONE button-turned-cell node:
  //   - idle:    `<button class="adm-stat-cell adm-stats-btn">` — "Calculate/statistics"
  //   - loading: same node, disabled, relabeled "Calculating…/please wait"
  //   - error:   same node, re-ENABLED, relabeled back to "Calculate/statistics"
  //              (so a retry is just another click), plus a one-line error
  //              message inserted as a SIBLING right after the whole row
  //              (never a cell inside it — that would force the row to
  //              grow/wrap) — never removed silently.
  //   - success: the button node is REMOVED outright and replaced in-place by
  //              the real stat cells (missing/min/max/mean/…), so the row
  //              simply grows by the same cells a column that already had
  //              them would have shown from the start. A categorical
  //              column's most frequent values, which do not fit a single
  //              "<b>value</b><i>label</i>" cell, land in their own
  //              Value/Count table right below the row (_statsTopTableHtml)
  //              — never inside the row itself.
  //
  // Wired via ONE delegated listener on `this.el` set up once in mount() —
  // same reasoning as _wireEntriesEvents: previews are rebuilt via
  // `innerHTML =` repeatedly, so a listener on the button itself would need
  // re-wiring on every render, while delegation on the stable container
  // needs wiring exactly once.
  // =======================================================================
  _wireStatsEvents() {
    const onClick = (e) => {
      const btn = e.target.closest(".adm-stats-btn");
      if (!btn || btn.disabled) return;
      this._runStats(btn.dataset.category, btn.dataset.key || null, btn);
    };
    this.el.addEventListener("click", onClick);
    this._cleanup.push(() => this.el.removeEventListener("click", onClick));
  },

  _statsBtnLabel(btn, big, small) {
    btn.innerHTML = `<b>${escapeHtml(big)}</b><i>${escapeHtml(small)}</i>`;
  },

  // `btn` is read live off the DOM at RESOLVE time via `this.el.contains(btn)`,
  // never assumed still current — the accordion panel/preview pane it lives
  // in gets replaced wholesale (`innerHTML =`) on reopen, category switch or
  // dataset switch, which silently detaches `btn` from `this.el` and makes
  // this a no-op, exactly like `_loadAccordionPreview`'s re-query-by-id does
  // for previews.
  //
  // Dedup is keyed by "category::key" only (not by which DOM node asked) —
  // the server already caches/dedupes by file+field (backend/serve.py's
  // _ADATA_STATS_CACHE), so this is purely about not firing a second
  // network request for a field already in flight; a second caller for the
  // same key just rides the first Promise.
  async _runStats(category, key, btn) {
    const grid = btn.closest(".adm-stat-grid");
    if (!grid) return;
    // The error message is a SIBLING of the grid, not a cell inside it — the
    // row itself must stay exactly one line (flex-nowrap, see .adm-stat-grid
    // in style.css), so an error is reported on its own line right below it
    // rather than as a cell that would force the row to grow/wrap.
    const host = grid.parentElement;
    const oldError = host && host.querySelector(".adm-stats-error");
    if (oldError) oldError.remove();
    btn.disabled = true;
    this._statsBtnLabel(btn, "Calculating…", "please wait");

    const dedupKey = `${this._section || ""}::${category}::${key == null ? "" : key}`;
    let promise = this._statsInflight && this._statsInflight.get(dedupKey);
    if (!promise) {
      promise = apiJSON("/api/qc/adata_stats", this._body({ category, key }))
        .finally(() => { if (this._statsInflight) this._statsInflight.delete(dedupKey); });
      if (this._statsInflight) this._statsInflight.set(dedupKey, promise);
    }

    let data;
    try {
      data = await promise;
    } catch (e) {
      if (!this.el || !this.el.contains(btn)) return;   // superseded — nothing to update
      btn.disabled = false;                              // re-usable: another click retries
      this._statsBtnLabel(btn, "Calculate", "statistics");
      const err = document.createElement("p");
      err.className = "adm-stats-error";
      err.textContent = `Statistics unavailable — ${
        (e && e.payload && e.payload.error) || String(e)}`;
      grid.insertAdjacentElement("afterend", err);
      return;
    }
    if (!this.el || !this.el.contains(btn)) return;      // superseded — nothing to update
    btn.insertAdjacentHTML("afterend", this._statsCellsHtml(data, btn.dataset.skipDistinct === "1"));
    btn.remove();                                          // the button vanishes on success
    const topTable = this._statsTopTableHtml(data);
    if (topTable) grid.insertAdjacentHTML("afterend", topTable);
  },

  // `skipDistinct`: an already-categorical column shows its (structural,
  // free) cardinality as "distinct" in the SAME row before any click — the
  // stats scan's own n_distinct (how many of those categories are actually
  // USED in the data, which can differ) would otherwise land as a second,
  // confusingly same-labelled cell in that row.
  _statsCellHtml(category, key, { skipDistinct = false } = {}) {
    const keyAttr = key ? ` data-key="${escapeHtml(key)}"` : "";
    const skipAttr = skipDistinct ? ` data-skip-distinct="1"` : "";
    return `<button type="button" class="adm-stat-cell adm-stats-btn"
              data-category="${escapeHtml(category)}"${keyAttr}${skipAttr}
              title="Scans the entire field — may take a moment for large data.">
      <b>Calculate</b><i>statistics</i>
    </button>`;
  },

  _statsCellsHtml(d, skipDistinct) {
    if (!d) return "";
    if (d.kind === "numeric_column") {
      return [
        this._statRow("missing", this._fmtInt(d.n_missing)),
        this._statRow("min", d.min != null ? this._fmtFloat(d.min, 2) : null),
        this._statRow("max", d.max != null ? this._fmtFloat(d.max, 2) : null),
        this._statRow("mean", d.mean != null ? this._fmtFloat(d.mean, 2) : null),
      ].join("");
    }
    if (d.kind === "categorical_column") {
      return [
        this._statRow("missing", this._fmtInt(d.n_missing)),
        skipDistinct ? "" : this._statRow("distinct", this._fmtInt(d.n_distinct)),
      ].join("");
    }
    // matrix
    return [
      this._statRow("non-zero", d.n_nonzero != null ? this._fmtInt(d.n_nonzero) : null),
      this._statRow("% non-zero", d.frac_nonzero != null ? this._fmtFloat(d.frac_nonzero * 100, 1) + "%" : null),
      this._statRow("min", d.min != null ? this._fmtFloat(d.min, 2) : null),
      this._statRow("max", d.max != null ? this._fmtFloat(d.max, 2) : null),
      this._statRow("mean", d.mean != null ? this._fmtFloat(d.mean, 2) : null),
    ].join("");
  },

  // The one piece of a statistics result that does NOT fit a single
  // "<b>value</b><i>label</i>" grid cell — a categorical column's most
  // frequent labels — rendered as a compact two-column (Value/Count) table
  // right after the metadata row, still plain document flow (never
  // overlapping the row above or the sample table below).
  //
  // Skipped entirely when NOTHING repeats: a free-text/ID column (e.g. an
  // Ensembl gene id per row) samples `STATS_TOP_N` distinct values that
  // each happen to occur exactly once — that is simply "the first few
  // values", not a genuine top-N, and showing it as one would misleadingly
  // suggest these ARE the most common values rather than an arbitrary
  // sample. A real categorical/cluster-label column almost always has at
  // least one value occurring more than once, which is what "informative"
  // means here.
  _statsTopTableHtml(d) {
    if (!d || d.kind !== "categorical_column" || !d.top_values || !d.top_values.length) return "";
    if (!d.top_values.some(([, n]) => n > 1)) return "";
    const rows = d.top_values.map(([label, n]) => {
      const text = String(label);
      return `<tr><td class="adm-stats-top-value" title="${escapeHtml(text)}">${escapeHtml(text)}</td><td>${this._fmtInt(n)}</td></tr>`;
    }).join("");
    return `<div class="adm-stats-top">
      <p class="adm-section-title">Most frequent values</p>
      <table class="adm-preview-table adm-stats-top-table">
        <thead><tr><th>Value</th><th>Count</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
  },

  _entryBadge(cat, e) {
    if (e.error) return "unavailable";
    if (cat === "obs" || cat === "var") {
      if (e.is_categorical_like) return `category · ${this._fmtInt(e.cardinality)} levels`;
      if (e.is_numeric) return e.dtype;
      return e.dtype || "";
    }
    if (cat === "obsm" || cat === "layers") {
      return `${(e.shape || []).map(v => this._fmtInt(v)).join("×")} · ${e.dtype}`;
    }
    if (cat === "uns") return e.kind || "";
    return "";
  },

  // =======================================================================
  // Per-row accordion — one open at a time. Opening a row closes whichever
  // other row was open (classes only; its stale content is simply left
  // behind, invisible, until either overwritten by a fresh fetch on reopen
  // or discarded wholesale when _renderEntries next replaces the list).
  // =======================================================================
  _toggleAccordion(rowEl) {
    const item = rowEl.closest(".adm-eitem");
    if (!item) return;
    const panel = item.querySelector(".adm-eaccordion");
    const key = rowEl.dataset.key;
    const wasOpen = rowEl.getAttribute("aria-expanded") === "true";
    this._closeAllAccordions(wasOpen ? null : item);
    if (wasOpen) {
      rowEl.setAttribute("aria-expanded", "false");
      rowEl.classList.remove("adm-erow-open");
      if (panel) panel.classList.remove("adm-open");
      this._entrySel = null;             // nothing selected -> supersede any in-flight fetch
      return;
    }
    rowEl.setAttribute("aria-expanded", "true");
    rowEl.classList.add("adm-erow-open");
    if (panel) panel.classList.add("adm-open");
    this._loadAccordionPreview(this._entriesCat, key, panel && panel.id);
  },

  // `exceptItem`: the one `.adm-eitem` to leave alone (when re-opening it
  // would be a no-op anyway) — pass null to close everything, e.g. when the
  // just-clicked row is the one already open (a toggle-closed).
  _closeAllAccordions(exceptItem) {
    const host = this.el && this.el.querySelector(".adm-entries");
    if (!host) return;
    host.querySelectorAll(".adm-eitem").forEach(item => {
      if (item === exceptItem) return;
      const row = item.querySelector(".adm-erow");
      const panel = item.querySelector(".adm-eaccordion");
      if (row) { row.setAttribute("aria-expanded", "false"); row.classList.remove("adm-erow-open"); }
      if (panel) panel.classList.remove("adm-open");
    });
  },

  // Fetches straight into the ONE accordion panel it belongs to (re-queried
  // by id at resolve time, never a held reference) — a late response from a
  // row the user has since closed, or a category the user has since left,
  // finds either a mismatched `_entrySel` or no panel at all, and quietly
  // does nothing either way. Loading state, errors, stats and the `.head()`
  // table all render INSIDE this one panel — never a separate, far-away
  // preview area.
  async _loadAccordionPreview(category, key, panelId) {
    this._entrySel = { category, key };
    const content = () => {
      if (!this.el || !panelId) return null;
      const panel = this.el.querySelector(`#${CSS.escape(panelId)}`);
      return panel ? panel.querySelector(".adm-eaccordion-content") : null;
    };
    const c0 = content();
    if (c0) c0.innerHTML = `<p class="adm-preview-loading">Loading preview…</p>`;
    let data;
    const section = this._section;
    try {
      data = await apiJSON("/api/qc/adata_preview", this._body({ category, key, limit: 10 }));
    } catch (e) {
      if (section !== this._section) return;
      if (!this._entrySel || this._entrySel.category !== category || this._entrySel.key !== key) return;
      const c1 = content();
      if (c1) c1.innerHTML = `<p class="adm-unavailable">Preview unavailable — ${escapeHtml(
        (e && e.payload && e.payload.error) || String(e))}</p>`;
      return;
    }
    if (section !== this._section) return;
    if (!this._entrySel || this._entrySel.category !== category || this._entrySel.key !== key) return; // superseded
    const c2 = content();
    if (c2) c2.innerHTML = this._previewHtml(category, key, data);
  },

  // =======================================================================
  // Preview panel
  // =======================================================================
  // `silent` (used only for .X, see _togglePin) fetches without touching
  // the detail pane at all until a valid preview is actually in hand: no
  // loading placeholder, and a failure leaves whatever was already shown
  // (the previous category's entries + preview) exactly as it was — never
  // an empty or error state replacing real content the user was looking
  // at. A successful silent load still fully takes over the pane, clearing
  // the old entries list too, since .X has none of its own.
  async _selectEntry(category, key, { silent = false } = {}) {
    this._entrySel = { category, key };
    const host = this.el.querySelector(".adm-preview");
    if (!silent) host.innerHTML = `<p class="adm-preview-loading">Loading preview…</p>`;
    let data;
    const section = this._section;
    try {
      data = await apiJSON("/api/qc/adata_preview", this._body({ category, key, limit: 10 }));
    } catch (e) {
      if (section !== this._section) return;
      if (!silent) {
        host.innerHTML = `<p class="adm-unavailable">Preview unavailable — ${escapeHtml(
          (e && e.payload && e.payload.error) || String(e))}</p>`;
      }
      return;
    }
    if (section !== this._section) return;
    if (!this._entrySel || this._entrySel.category !== category || this._entrySel.key !== key) return; // superseded
    if (silent) {
      const entries = this.el.querySelector(".adm-entries");
      if (entries) entries.innerHTML = "";
      this._entriesCat = null;
    }
    host.innerHTML = this._previewHtml(category, key, data);
  },

  _previewHtml(category, key, d) {
    if (!d) return `<p class="adm-unavailable">No preview.</p>`;
    if (d.kind === "column") return this._columnHtml(category, key, d);
    if (d.kind === "matrix" || d.kind === "array") return this._matrixHtml(category, key, d);
    return this._unsHtml(key, d);
  },

  _statRow(label, value) { return ADATA_PREVIEW.statRow(label, value); },

  // `d.n_missing`/`d.cardinality`/`d.mean` etc. are DELIBERATELY absent from
  // a preview response (see backend/adata_model.py's module docstring) — a
  // preview reads only a bounded head, never the full column, so it cannot
  // exactly know how many values are missing or what the mean is. `dtype`
  // and (for a structurally categorical column only) `cardinality` are the
  // exception: both come from HDF5 headers, not a per-cell scan, so they are
  // free. Exact missing/distinct/min/max/mean live behind the "Calculate
  // statistics" cell in the SAME metadata row, computed only on click.
  _columnHtml(category, key, d) {
    return ADATA_PREVIEW.columnHtml(d, {
      titleHtml: `${escapeHtml(category)}.${escapeHtml(key)}`,
      extraStatsHtml: this._statsCellHtml(category, key, { skipDistinct: d.cardinality != null }),
    });
  },

  _matrixHtml(category, key, d) {
    // Higher-dimensional obsm blobs carry no sample and get no stats cell
    // (adata_model.get_stats only scans 2-D matrices).
    return ADATA_PREVIEW.matrixHtml(d, {
      titleHtml: key ? `${escapeHtml(category)}.${escapeHtml(key)}` : escapeHtml(category),
      extraStatsHtml: d.sample ? this._statsCellHtml(category, key) : "",
    });
  },

  _unsHtml(key, d) {
    return ADATA_PREVIEW.unsHtml(d, { titleHtml: `uns.${escapeHtml(key)}` });
  },
};
