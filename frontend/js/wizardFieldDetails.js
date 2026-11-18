// PointillViz — wizard field details: every mapping field carries a small round
// "?". Activating it opens, beside that "?", one floating card holding everything
// PointillViz knows about the field:
//
//   What should I choose?            (purpose / Avoid, plus purposeMore /
//                                     mistakeMore)
//   Why did PointillViz suggest this? (detect(), with a collapsible "How does
//                                     PointillViz decide?" panel)
//   How will this be used?           (usage)
//   Look it up in your file          (the entries of the "Your file" drawer that
//                                     belong to this field: one click opens their
//                                     preview there)
//   Compare available options        ("If unsure:" note, then candidates with
//                                     previews, or a field's own compareRenderer)
//                                     — OFF by default
//                                     (WIZ_FIELD_DETAILS.showCompare): the
//                                     "Your file" drawer shows the file.
//
// — or, in a state where those do not apply, the field's own override()
// section instead (e.g. Units while Interpretation is Non-spatial). A section
// is rendered only when it has real content; never an empty heading.
//
// Single source of truth: FIELD_REGISTRY (wizardFieldRegistry.js) supplies
// every word and every candidate; this module only renders. Every field below
// is an EXISTING wizard.js control — when the user picks a candidate here, it
// is written back into that same control with a real "change" event, so
// every listener wizard.js wired fires exactly as if the control had been
// used directly. Opening, closing or switching never changes a value.
//
// One card at a time. It stays a child of its field in the DOM (.is-expanded >
// .wiz-fd) and is drawn position: fixed, so no tile stretches and nothing moves.
// Escape, the same "?", another field's "?" or a press outside closes / transfers
// it. Nothing explains itself unasked: there is no hover preview.
//
// Everything rendered from file-derived data (names, keys, metadata) goes
// through escapeHtml before any markup is added (see _escapeWithBreaks).

const WIZ_FIELD_DETAILS = {
  openId: null,
  // "Compare available options" (the rendering, the candidate cards,
  // compareRenderer, "If unsure:") is not shown: the "Your file" column
  // lists the same entries, with their preview one click away. Set to true
  // to show the section.
  showCompare: false,
  _manual: new Set(),       // single-select field ids the user changed away from the recommendation
  _lastCandidates: [],      // candidates of the open field, as last rendered (index = data-opt-index)
  _techOpen: false,         // "Show technical details" state of the open field
  _anchor: null,            // the "?" the open card sits beside

  _main() { return document.getElementById("wiz-main"); },
  _def(id) { return typeof FIELD_REGISTRY !== "undefined" ? FIELD_REGISTRY.find(f => f.id === id) : null; },
  _row(id) {
    const main = this._main();
    return main ? main.querySelector(`[data-wiz-field="${id}"]`) : null;
  },
  _ctx() { return { sections: (typeof WIZARD !== "undefined" && WIZARD.sections) || [] }; },

  init() {
    const main = this._main();
    if (!main || main.dataset.fieldDetails) return;
    main.dataset.fieldDetails = "1";
    this._addButtons();

    main.addEventListener("click", (e) => {
      const btn = e.target.closest(".wiz-info-btn");
      if (btn && main.contains(btn)) { e.preventDefault(); this.toggle(btn.dataset.infoFor); return; }
      const opt = e.target.closest(".wiz-fd .wiz-opt-select");
      if (opt && !opt.disabled) {
        const card = opt.closest(".wiz-opt-card");
        if (card) this._applyOption(+card.dataset.optIndex);
        return;
      }
      if (e.target.closest(".wiz-fd .wiz-tech-toggle")) this._toggleTechnical();
      const chip = e.target.closest(".wiz-fd .wiz-fd-look-chip");
      if (chip) this._openLook(chip.dataset.lookPath);
    });
    // Values change → bookkeeping + live refresh of the open field's content.
    main.addEventListener("change", (e) => this._onEdit(e));
    main.addEventListener("input", (e) => this._onEdit(e));
    // On the way down, ahead of every sheet's and popover's Escape: one press only
    // puts this card away.
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.openId) { e.stopImmediatePropagation(); this.close({ returnFocus: true }); }
    }, true);
    // Over a modal sheet the card lies outside the sheet's Tab loop: Tab goes from the
    // sheet's "?" into the card, and out of its ends back to that "?".
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Tab" || !this.openId || !this._anchor || !this._anchor.closest(".bn-sheet.is-open")) return;
      const box = this._row(this.openId)?.querySelector(":scope > .wiz-fd");
      if (!box) return;
      const cur = document.activeElement, inBox = box.contains(cur);
      if (!inBox && cur !== this._anchor) return;
      const list = [...box.querySelectorAll("a[href], button, input, select, textarea")].filter(x => !x.disabled && x.getClientRects().length);
      e.stopPropagation();
      if (!inBox) {
        if (e.shiftKey || !list.length) return;
        e.preventDefault();
        list[0].focus({ preventScroll: true });
      } else if (cur === (e.shiftKey ? list[0] : list[list.length - 1])) {
        e.preventDefault();
        this._anchor.focus({ preventScroll: true });
      }
    }, true);
    // A press outside puts it away too; a press on a "?" is that "?"'s own click.
    document.addEventListener("pointerdown", (e) => {
      if (!this.openId) return;
      const t = e.target;
      if (!t || !t.closest || t.closest(".wiz-fd, .wiz-info-btn, .bn2-info, .pv-help-pop")) return;
      this.close();
    }, true);
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("resize", () => this._place());
    }
  },

  // One "?" per registered field row, appended as the row's last control — never
  // inside a <label> (a second labelable element there would hijack the label's
  // own activation). Same round "?" as PARAM_HELP's, but this one opens the field's
  // whole card, so it does not carry .pv-help.
  _addButtons() {
    for (const row of this._main().querySelectorAll("[data-wiz-field]")) {
      const id = row.dataset.wizField, def = this._def(id);
      if (!def || row.querySelector(":scope > .wiz-info-btn")) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "wiz-info-btn";
      b.dataset.infoFor = id;
      b.setAttribute("aria-expanded", "false");
      b.setAttribute("aria-label", `Show information about ${def.label}`);
      b.textContent = "?";
      row.appendChild(b);
    }
  },

  // ---- open / close ---------------------------------------------------------
  toggle(id, anchor) { if (this.openId === id) this.close({ returnFocus: true }); else this.open(id, anchor); },

  // `anchor`: the element the card sits beside, when it is not the field's own
  // "?" (the one in a sheet's head).
  open(id, anchor) {
    const row = this._row(id), def = this._def(id);
    if (!row || !def || this.openId === id) return;
    if (this.openId) this._collapse(this.openId);
    this.openId = id;
    this._techOpen = false;
    row.classList.add("is-expanded");
    const box = document.createElement("div");
    box.className = "wiz-fd";
    box.id = `wiz-fd-${id}`;
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", `Information about ${def.label}`);
    row.appendChild(box);
    this._render(def);
    const btn = row.querySelector(":scope > .wiz-info-btn");
    if (btn) {
      btn.setAttribute("aria-expanded", "true");
      // Only while the region exists: an idref to a missing element is invalid.
      btn.setAttribute("aria-controls", box.id);
      btn.setAttribute("aria-label", `Hide information about ${def.label}`);
    }
    this._controls(row).forEach(c => this._describe(c, box.id, true));
    this._anchor = anchor || btn;
    if (this._anchor && this._anchor !== btn) this._anchor.setAttribute("aria-expanded", "true");
    this._place();
  },

  close(opts = {}) {
    const id = this.openId;
    if (!id) return;
    const btn = this._row(id) && this._row(id).querySelector(":scope > .wiz-info-btn");
    const back = this._anchor && this._anchor.isConnected ? this._anchor : btn;
    this._collapse(id);
    this.openId = null;
    if (opts.returnFocus && back && document.contains(back)) back.focus({ preventScroll: true });
  },

  _collapse(id) {
    const row = this._row(id);
    if (!row) return;
    const box = row.querySelector(":scope > .wiz-fd");
    if (box) {
      this._controls(row).forEach(c => this._describe(c, box.id, false));
      box.remove();
    }
    const def = this._def(id), btn = row.querySelector(":scope > .wiz-info-btn");
    row.classList.remove("is-expanded");
    if (btn) {
      btn.setAttribute("aria-expanded", "false");
      btn.removeAttribute("aria-controls");
      if (def) btn.setAttribute("aria-label", `Show information about ${def.label}`);
    }
    if (this._anchor && this._anchor !== btn) this._anchor.setAttribute("aria-expanded", "false");
    this._anchor = null;
  },

  // Beside its "?": below it when that fits, otherwise above, otherwise on the
  // roomier side; right edges aligned, kept between the header and the action bar.
  _place() {
    const id = this.openId;
    const box = id && this._row(id) && this._row(id).querySelector(":scope > .wiz-fd");
    const a = this._anchor;
    if (!box || !a || typeof a.getBoundingClientRect !== "function") return;
    const r = a.getBoundingClientRect();
    const de = document.documentElement;
    const vw = de.clientWidth || 0, vh = de.clientHeight || 0;
    if (!vw || !vh) return;
    const cs = getComputedStyle(de);
    const head = parseFloat(cs.getPropertyValue("--bn-header-h")) || 52;
    const bar = parseFloat(cs.getPropertyValue("--bn-bar-h")) || 56;
    const M = 8, GAP = 6, w = Math.min(540, vw - 2 * M);
    const minTop = head + M, maxBot = vh - bar - M;
    box.style.width = `${w}px`;
    box.style.maxHeight = "";
    let ph = box.offsetHeight;
    const below = maxBot - (r.bottom + GAP), above = r.top - GAP - minTop;
    const side = ph <= below || below >= above ? "below" : "above";
    const room = Math.max(160, side === "below" ? below : above);
    if (ph > room) { box.style.maxHeight = `${room}px`; ph = room; }
    box.style.left = `${Math.round(Math.max(M, Math.min(vw - M - w, r.right - w)))}px`;
    box.style.top = `${Math.round(Math.max(M, side === "below" ? r.bottom + GAP : r.top - GAP - ph))}px`;
    box.dataset.side = side;
  },

  // A new file, or the step shown again: nothing expanded, Title ready
  // for typing.
  onMapFilled() { if (this.openId) this._closeNow(); this._manual.clear(); },
  // The map step stopped being visible (another wizard step, or Cancel back
  // to Home): nothing may stay expanded there, or the document-level Escape
  // listener would keep swallowing the key for the rest of the app.
  onStepHidden() {
    if (this.openId) this._closeNow();
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.onStepHidden();
  },
  onStepShown() {
    if (typeof WIZ_BENCH !== "undefined") WIZ_BENCH.onStepShown();
    const input = document.getElementById("map-title");
    if (input && input.focus) input.focus({ preventScroll: true });
  },
  _closeNow() {
    if (this.openId) this._collapse(this.openId);
    this.openId = null;
  },

  // The row's own form controls (not per-item inputs inside list rows) point
  // at the expanded information with aria-describedby.
  _controls(row) {
    return Array.from(row.querySelectorAll("input, select, textarea"))
      .filter(c => !c.closest(".map-grid-row") && !c.closest(".cb-row") && !c.closest(".wiz-fd") && !c.classList.contains("cb-color"));
  },
  _describe(el, id, on) {
    const ids = (el.getAttribute("aria-describedby") || "").split(/\s+/).filter(Boolean).filter(x => x !== id);
    if (on) ids.push(id);
    if (ids.length) el.setAttribute("aria-describedby", ids.join(" "));
    else el.removeAttribute("aria-describedby");
  },

  // ---- live updates -----------------------------------------------------------
  _onEdit(e) {
    const t = e.target;
    if (!t || (t.closest && t.closest(".wiz-fd"))) return;
    if (t.id && typeof FIELD_REGISTRY !== "undefined") {
      FIELD_REGISTRY.filter(f => (f.watch || [f.id]).includes(t.id)).forEach(f => this._noteManualIfChanged(f));
    }
    if (this.openId) { const def = this._def(this.openId); if (def) { this._render(def); this._place(); } }
  },

  // Single-select fields only: a checklist has no one "current value" to
  // compare, so its own detect()/candidates() reason about the whole ticked
  // SET instead (see wizardFieldRegistry.js) and this bookkeeping is skipped
  // for them (def.multi).
  _noteManualIfChanged(def) {
    if (def.multi) return;
    try {
      const cands = def.candidates(WIZARD.introspection, this._ctx());
      const current = def.getCurrent();
      const rec = cands.find(c => c.recommended);
      if (rec && String(rec.value) !== String(current)) this._manual.add(def.id);
      else this._manual.delete(def.id);
    } catch (_) { /* best-effort only — affects which sections show, never a value */ }
  },

  _applyOption(idx) {
    const def = this._def(this.openId);
    if (!def) return;
    const cand = (this._lastCandidates || [])[idx];
    if (!cand || cand.disabled) return;
    if (!def.multi) this._manual.add(def.id);
    def.applyCandidate(cand);      // real "change" → _onEdit re-renders as well
    this._render(def);
    // The re-render replaced the button that had focus: keep keyboard focus in
    // the field — on the same card's button, or (when that is now inactive,
    // e.g. "Currently selected") on the field's own (i) control.
    const row = this._row(def.id);
    const again = row && row.querySelector(`.wiz-fd .wiz-opt-card[data-opt-index="${idx}"] .wiz-opt-select`);
    const target = again && !again.disabled ? again : row && row.querySelector(":scope > .wiz-info-btn");
    if (target) target.focus({ preventScroll: true });
  },

  _toggleTechnical() {
    this._techOpen = !this._techOpen;
    const box = this.openId && this._row(this.openId) && this._row(this.openId).querySelector(".wiz-fd .wiz-tech-details");
    if (box) box.hidden = !this._techOpen;
    const btn = box && box.previousElementSibling;
    if (btn && btn.classList.contains("wiz-tech-toggle")) {
      btn.setAttribute("aria-expanded", String(this._techOpen));
    }
    this._place();
  },

  // ---- rendering ----------------------------------------------------------------
  // Builds the expanded field's information sections in a fixed reading order.
  // A section exists only when its content does (see the FIELD_REGISTRY
  // contract comment at the top of wizardFieldRegistry.js).
  _render(def) {
    const row = this._row(def.id);
    const box = row && row.querySelector(":scope > .wiz-fd");
    if (!box) return;
    const intro = typeof WIZARD !== "undefined" ? WIZARD.introspection : null;
    const current = def.getCurrent();
    const ctx = this._ctx();
    const cands = intro ? def.candidates(intro, ctx) : [];
    this._lastCandidates = cands;
    const rec = cands.find(c => c.recommended);
    const manual = def.multi ? false : this._manual.has(def.id);
    const secs = [];
    const add = (key, label, html) => secs.push(
      `<section class="wiz-fd-sec wiz-fd-sec--${key}" data-fd-sec="${key}">` +
      `<h4 class="wiz-fd-label">${escapeHtml(label)}</h4><div class="wiz-fd-body">${html}</div></section>`);

    // A field's override() replaces the regular sections in a state where they
    // do not apply (e.g. Units while Interpretation is Non-spatial).
    const override = def.override ? def.override(intro, current, ctx) : null;
    if (override && override.body) {
      add("override", override.title || def.label, `<p>${this._summaryHtml(override.body)}</p>`);
    } else {
      const guide = this.guidanceHtml(def, { full: true });
      if (guide) add("choose", "What should I choose?", guide);
      const explanation = (intro && def.detect) ? def.detect(intro, current, rec, manual) : null;
      if (explanation && explanation.summary) add("detect", "Why did PointillViz suggest this?", this._detectHtml(explanation));
      const usageText = this._resolveText(def.usage, intro, current, ctx);
      if (this._hasText(usageText)) add("usage", "How will this be used?", `<p>${this._summaryHtml(usageText)}</p>`);
      // "Compare available options" — a genuine choice only (see
      // _hasMeaningfulAlternatives), or a field's own compareRenderer (e.g.
      // the read-only .uns metadata overview for Units / Provenance).
      const look = intro ? this._lookHtml(def, row, rec, current, manual) : "";
      if (look) add("look", "Look it up in your file", look);
      const showCmp = this.showCompare || def.showCompare;    // a field may keep its comparison on its own
      const compareHtml = (showCmp && intro && def.compareRenderer) ? def.compareRenderer(intro, current, ctx) : null;
      const hasCompare = showCmp && intro
        ? (def.compareRenderer ? !!compareHtml : this._hasMeaningfulAlternatives(def, cands, current)) : false;
      // The field's "If unsure:" advice is about comparing, so it introduces
      // the comparison — only when that section exists (never a section of
      // its own, never in the guidance / hover preview).
      if (hasCompare) add("compare", "Compare available options",
        this._unsureHtml(def, intro, current, ctx) + (def.compareRenderer ? compareHtml : this._optionsHtml(def, cands, current)));
    }
    const html = secs.join("");
    if (box.innerHTML !== html) box.innerHTML = html;
    const tech = box.querySelector(".wiz-tech-details");
    if (tech && this._techOpen) tech.hidden = false;
    box.querySelectorAll(".wiz-tech-toggle").forEach(b => b.setAttribute("aria-expanded", String(!!this._techOpen)));
  },

  // ---- structured card visibility ------------------------------------------
  // Each card is shown only when it has real, truthful content — never an
  // empty heading or a placeholder sentence. See the FIELD_REGISTRY contract
  // comment at the top of wizardFieldRegistry.js for what each field must
  // return for this to work correctly.

  // A candidate is "usable" for comparison purposes when it isn't explicitly
  // disabled (e.g. an impossible Mode) AND it actually has something to show
  // — a real preview or at least a factual summary sentence. A field full of
  // candidates that would only ever render blank does not earn a card.
  _usableCandidates(cands) {
    return (cands || []).filter(c => !c.disabled && (c.preview || c.summary));
  },

  _hasMeaningfulAlternatives(def, cands, current) {
    const usable = this._usableCandidates(cands);
    if (!usable.length) return false;
    if (def.multi) return true;   // any real candidate is independently addable/removable
    if (usable.length >= 2) return true;
    return usable.some(c => String(c.value) !== String(current));
  },

  // ---- rendering ------------------------------------------------------


  // Shows/hides one inspector card by fully removing it from layout
  // ([hidden] -> display:none) rather than leaving reserved empty space —
  // the remaining visible cards reflow to fill the gap naturally, exactly
  // like any other hidden block element.
  // "What should I choose?" guidance for one field, as safe HTML — or "" when
  // the field has none (or its override() state replaces the regular
  // guidance, e.g. Units while Interpretation is Non-spatial). Single source:
  // the field's own purpose / mistake in FIELD_REGISTRY; each may be a plain
  // string, a list of lines, or a function of (intro, current, ctx). Every
  // piece goes through _summaryHtml() (escaping, line breaks, **bold**).
  // Rendered as the first section of the card. (ifUnsure is not part of it — see
  // _unsureHtml.) `full` (the card) adds the field's purposeMore / mistakeMore.
  guidanceHtml(def, opts) {
    if (!def) return "";
    const full = !!(opts && opts.full);
    const intro = WIZARD.introspection;
    const current = def.getCurrent ? def.getCurrent() : null;
    const ctx = { ...this._ctx(), full };      // a purpose() function may word the hover and the (i) differently
    const override = def.override ? def.override(intro, current, ctx) : null;
    // An override state has no regular guidance. A field may ask for its
    // override body to be shown as the hover / focus preview too
    // (`guidance: true`, e.g. Cell-type hierarchy without a cell-type
    // column); the expanded view shows it as its own section instead.
    if (override && override.body) {
      return (!full && override.guidance) ? `<p class="wiz-guide-main">${this._summaryHtml(override.body)}</p>` : "";
    }
    const purposeText = this._resolveText(def.purpose, intro, current, ctx);
    if (!this._hasText(purposeText)) return "";
    const lines = (v) => Array.isArray(v) ? v : [v];
    let mistakes = this._hasText(this._resolveText(def.mistake, intro, current, ctx)) ? lines(this._resolveText(def.mistake, intro, current, ctx)) : [];
    const moreP = full ? this._resolveText(def.purposeMore, intro, current, ctx) : null;
    const moreM = full ? this._resolveText(def.mistakeMore, intro, current, ctx) : null;
    if (this._hasText(moreM)) mistakes = [...lines(moreM), ...mistakes];
    return `<p class="wiz-guide-main">${this._summaryHtml(purposeText)}</p>`
      + (this._hasText(moreP) ? `<p class="wiz-guide-more">${this._summaryHtml(moreP)}</p>` : "")
      + (mistakes.length ? `<p class="wiz-guide-mistake"><b>Avoid:</b> ${this._summaryHtml(mistakes.length > 1 ? mistakes : mistakes[0])}</p>` : "");
  },

  // "Look it up in your file": the "Your file" entries that belong to this
  // field — every row whose jump target lies inside it — as chips that open
  // that entry's preview there. With none, the section is not rendered at
  // all. When PointillViz suggested one of them and it is still selected,
  // that chip comes first with a "Suggested" badge and the sentence says so.
  // The transcripts table is not part of the AnnData file, so it gets
  // nothing.
  _lookHtml(def, row, rec, current, manual) {
    if (def.look === false) return "";             // nothing in the file to look up (Title: the file name)
    const band = row && row.closest("[data-wiz-band]");
    const key = band ? band.dataset.wizBand : "";
    // Cell Boundaries sits with the attached files, but two of its sources are in the file.
    const where = def.lookWhere || { dataset: ".uns", cells: ".obs", coordinates: ".obsm", genes: ".X, .raw and layers" }[key];
    if (!where) return "";
    const model = typeof WIZARD !== "undefined" ? WIZARD._ovModel : null;
    const paths = [];
    for (const r of (model && model.groups || []).flatMap(g => g.rows)) {
      if (!r.preview) continue;
      const ts = r.targets && r.targets.length ? r.targets : (r.target ? [r.target] : []);
      const inside = ts.some(t => { let el = null; try { el = document.querySelector(t.sel); } catch { el = null; } return el && row.contains(el); });
      if (inside && !paths.includes(r.path)) paths.push(r.path);
    }
    const arrow = `<span class="material-symbols-outlined wiz-fd-look-arrow" aria-hidden="true">description</span>`;
    if (!paths.length) return "";
    // The suggested entry (single-select fields only): the recommended
    // candidate, still selected, not changed by hand — matched to its path.
    const sv = (!def.multi && rec && !manual && current && String(rec.value) === String(current)) ? String(rec.value) : "";
    // The suggestion's value as a path in "Your file": X, raw.X, layers["name"], obs / obsm columns.
    const asPath = sv === "raw" ? "raw.X" : /^layers\//.test(sv) ? `layers["${sv.slice(7)}"]` : sv;
    const suggestedPath = sv ? paths.find(p => p === asPath || p.endsWith(`["${sv}"]`)) : null;
    const ordered = suggestedPath ? [suggestedPath, ...paths.filter(p => p !== suggestedPath)] : paths;
    const chip = (p) => `<button type="button" class="wiz-fd-look-chip${p === suggestedPath ? " wiz-fd-look-chip--suggested" : ""}" data-look-path="${escapeHtml(p)}" aria-label="Preview ${escapeHtml(p)} in Your file"><code>${escapeHtml(p)}</code>${p === suggestedPath ? `<span class="wiz-fd-look-badge">Suggested</span>` : ""}</button>`;
    const chips = ordered.slice(0, 12).map(chip).join("");
    const more = ordered.length > 12 ? `<span class="wiz-fd-look-more">+${ordered.length - 12} more in Your file</span>` : "";
    const text = suggestedPath
      ? `PointillViz suggested <b><code>${escapeHtml(sv)}</code></b>, listed first below. Click it to preview its values, or compare it with the other entries that could go here:`
      : `Not sure? These entries of your file belong here — they are listed in <b>Your file</b>. Click one to preview its values:`;
    return `<p class="wiz-fd-look-text">${arrow}<span>${text}</span></p>`
      + `<div class="wiz-fd-look-chips">${chips}${more}</div>`;
  },

  // A chip: open that entry's preview in the "Your file" drawer (the same as
  // clicking its name there). The card makes room for it.
  _openLook(path) {
    const tr = Array.from(document.querySelectorAll("#wiz-main tr[data-ov-path]")).find(t => t.dataset.ovPath === path);
    const btn = tr && tr.querySelector(".wiz-ov-field");
    this.close();
    if (btn) btn.click();
  },

  // The field's "If unsure:" advice, as the compact introductory note of its
  // "Compare available options" section (safe HTML) — or "" when the field
  // defines none (or its override() state applies). Same text rules as the
  // guidance (_summaryHtml: escaping, line breaks, **bold**).
  _unsureHtml(def, intro, current, ctx) {
    const override = def.override ? def.override(intro, current, ctx) : null;
    if (override && override.body) return "";
    const text = this._resolveText(def.ifUnsure, intro, current, ctx);
    return this._hasText(text) ? `<p class="wiz-fd-unsure"><b>If unsure:</b> ${this._summaryHtml(text)}</p>` : "";
  },


  // purpose/ifUnsure/mistake/usage/override may each be a plain value or a
  // function of (intro, current, ctx) — see the FIELD_REGISTRY contract
  // comment at the top of wizardFieldRegistry.js. Every call site reads
  // through this instead of branching on typeof itself.
  _resolveText(val, intro, current, ctx) {
    const text = typeof val === "function" ? val(intro, current, ctx) : val;
    // The same field reads a store's table: it says so.
    if (typeof WIZARD === "undefined" || !WIZARD.store) return text;
    const here = t => (typeof t === "string" ? t.replace(/`\.h5ad`/g, "SpatialData store") : t);
    return Array.isArray(text) ? text.map(here) : here(text);
  },

  // A resolved value counts as real, renderable text when it's a non-empty
  // string or a non-empty array of lines — never an empty string/array,
  // which would otherwise show a card with nothing in it.
  _hasText(val) {
    return Array.isArray(val) ? val.length > 0 : !!(val && String(val).trim());
  },

  // Escapes s for safe HTML, then turns any real newline already IN the
  // source text into a static, code-authored <br> — the newline was already
  // neutralized by escapeHtml (inert whitespace, never markup) before this
  // ever runs, so this never re-opens any injection risk; it just lets a
  // field's plain-text guidance (purpose/ifUnsure/mistake/usage) or a
  // detect() summary/technical line use a literal "\n" to force a line
  // break, the way plain prose naturally would, in a codebase with no
  // `white-space: pre-line` rule on these paragraphs to honor it otherwise.
  // A trailing `**bold**` span (used sparingly, e.g. to emphasize a detected
  // unit or the current Mode/obsm key in Units' guidance) is turned into a
  // real <b> the SAME way — only after escapeHtml has already run, so the
  // text between the markers (which may itself be dynamic/file-derived) is
  // already fully entity-escaped by the time <b>/</b> wrap around it; this
  // adds emphasis, never a second place raw HTML could be injected from.
  _escapeWithBreaks(s) {
    // `code` spans the same way: the text inside is already escaped.
    return escapeHtml(s).replace(/\n/g, "<br>").replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`([^`<]+)`/g, "<code>$1</code>");
  },

  // `explanation.summary` is normally a single sentence, but a field may
  // return an ARRAY of lines instead (e.g. Dataset name's two-sentence
  // explanation) when it genuinely reads better broken across lines than as
  // one run-on sentence. Each line is escaped independently and joined with
  // a literal, code-authored <br> — never a raw HTML string built from the
  // dynamic text itself — so a line break is safe to render without ever
  // trusting unescaped dynamic content (e.g. an uploaded file name) as HTML.
  _summaryHtml(summary) {
    return Array.isArray(summary)
      ? summary.map(line => this._escapeWithBreaks(line)).join("<br>")
      : this._escapeWithBreaks(summary);
  },

  // The detect() summary, then — when the field explains its rule — a
  // collapsible "How does PointillViz decide?" panel. A technical entry is a
  // plain sentence, or { term, text } for one labelled rule.
  _detectHtml(explanation) {
    let html = `<p>${this._summaryHtml(explanation.summary)}</p>`;
    if (explanation.technical && explanation.technical.length) {
      const item = (t) => (t && typeof t === "object")
        ? `<div class="wiz-tech-item"><span class="wiz-tech-term">${this._escapeWithBreaks(t.term)}</span><span class="wiz-tech-text">${this._escapeWithBreaks(t.text)}</span></div>`
        : `<p class="wiz-tech-line">${this._escapeWithBreaks(t)}</p>`;
      html += `
        <button type="button" class="wiz-tech-toggle" aria-expanded="false"><span class="material-symbols-outlined" aria-hidden="true">chevron_right</span><span class="wiz-tech-label">How does PointillViz decide?</span></button>
        <div class="wiz-tech-details" hidden>${explanation.technical.map(item).join("")}</div>`;
    }
    return html;
  },

  // Skips any candidate with nothing real to show (no preview, no summary,
  // not even a disabled/unavailable explanation) — the whole card is only
  // rendered at all once _hasMeaningfulAlternatives has already confirmed at
  // least the required minimum of THESE renderable candidates exists.
  _optionsHtml(def, cands, current) {
    return `<div class="wiz-opt-list">` +
      cands.map((c, i) => (c.preview || c.summary || c.disabled) ? this._optionCardHtml(def, c, i, current) : "").join("") +
      `</div>`;
  },

  _optionCardHtml(def, c, i, current) {
    const badges = [];
    if (c.selected) badges.push(`<span class="wiz-badge wiz-badge-selected">Selected</span>`);
    if (c.recommended && !c.disabled) badges.push(`<span class="wiz-badge wiz-badge-recommended">Recommended</span>`);
    if (c.warnings && c.warnings.length) badges.push(`<span class="wiz-badge wiz-badge-warning">Needs review</span>`);
    if (c.disabled) badges.push(`<span class="wiz-badge wiz-badge-unavailable">Not available</span>`);
    const fileBadges = (c.fileAvailability || []).map(fa =>
      `<span class="wiz-file-badge${fa.ok ? "" : " wiz-file-badge-warn"}">${escapeHtml(fa.label)}</span>`).join("");
    const actionLabel = c.disabled ? "Not available"
      : def.multi ? (c.selected ? "Remove" : "Add")
      : (c.selected ? "Currently selected" : "Select this option");
    // A selected MULTI-select candidate stays enabled (Remove is a real,
    // always-available action); a selected single-select one is inert
    // (there is nothing to switch it TO); a disabled candidate never acts.
    const actionDisabled = c.disabled || (!def.multi && c.selected);
    return `
      <div class="wiz-opt-card${c.selected ? " is-selected" : ""}${c.disabled ? " is-unavailable" : ""}" data-opt-index="${i}">
        <div class="wiz-opt-head">
          <span class="wiz-opt-name">${escapeHtml(String(c.label))}</span>
          <div class="wiz-opt-badges">${badges.join("")}</div>
        </div>
        ${c.availableBecause ? `<p class="wiz-opt-why muted">${escapeHtml(c.availableBecause)}</p>` : ""}
        <div class="wiz-opt-preview">${this._previewHtml(c)}</div>
        ${fileBadges ? `<div class="wiz-file-badges">${fileBadges}</div>` : ""}
        ${(c.warnings || []).map(w => `<p class="wiz-opt-warn">${escapeHtml(w)}</p>`).join("")}
        ${c.whatChanges ? `<p class="wiz-opt-changes muted">${escapeHtml(c.whatChanges)}</p>` : ""}
        <button type="button" class="btn btn-mini wiz-opt-select"${actionDisabled ? " disabled" : ""}>
          ${escapeHtml(actionLabel)}
        </button>
      </div>`;
  },

  _previewHtml(c) {
    const p = c.preview;
    if (!p) return c.summary ? `<p class="wiz-opt-summary">${escapeHtml(c.summary)}</p>` : "";
    try {
      if (p.kind === "points") return this._pointsPreviewHtml(p);
      if (p.kind === "categories") return this._categoriesPreviewHtml(p);
      if (p.kind === "values") return this._valuesPreviewHtml(p);
      if (p.kind === "matrix") return this._matrixPreviewHtml(p);
    } catch (_) {
      return c.summary ? `<p class="wiz-opt-summary">${escapeHtml(c.summary)}</p>` : "";
    }
    return c.summary ? `<p class="wiz-opt-summary">${escapeHtml(c.summary)}</p>` : "";
  },

  // Shared number formatting: reuses the AnnData Explorer's own dtype-aware
  // formatter (grouped digits, int vs. float) when it's on the page, so a
  // number reads the same way here as it does in "AnnData contents" —
  // rather than inventing a second formatting convention. Falls back to the
  // wizard's own fmtNum if QCADATAMODEL isn't mounted (e.g. a unit test).
  _fmtVal(n, dtype) {
    if (typeof QCADATAMODEL !== "undefined" && QCADATAMODEL._fmtByDtype) {
      const s = QCADATAMODEL._fmtByDtype(n, dtype || "float");
      if (s != null) return s;
    }
    return typeof n === "number" ? fmtNum(Math.round(n * 100) / 100) : String(n);
  },

  _pointsPreviewHtml(p) {
    const pts = p.sample || [];
    if (!pts.length) return `<p class="muted wiz-opt-summary">No finite coordinates in this candidate.</p>`;
    const is3d = pts[0].length >= 3;
    const xs = pts.map(pt => pt[0]), ys = pts.map(pt => pt[1]);
    const xMin = Math.min(...xs), xMax = Math.max(...xs);
    const yMin = Math.min(...ys), yMax = Math.max(...ys);
    const w = 100, h = 70, pad = 4;
    const sx = (v) => xMax > xMin ? pad + ((v - xMin) / (xMax - xMin)) * (w - 2 * pad) : w / 2;
    const sy = (v) => yMax > yMin ? h - pad - ((v - yMin) / (yMax - yMin)) * (h - 2 * pad) : h / 2;
    // Restrained depth encoding for 3-D: z maps to dot radius/opacity rather
    // than a projection axis of its own, so the preview stays a single flat
    // read (x/y position) with depth as a secondary cue, not a second plot.
    let zMin = 0, zMax = 1;
    if (is3d) { const zs = pts.map(pt => pt[2]); zMin = Math.min(...zs); zMax = Math.max(...zs); }
    const dots = pts.slice(0, 500).map(pt => {
      if (!is3d) return `<circle cx="${sx(pt[0]).toFixed(1)}" cy="${sy(pt[1]).toFixed(1)}" r="0.6"/>`;
      const t = zMax > zMin ? (pt[2] - zMin) / (zMax - zMin) : 0.5;
      const r = (0.4 + t * 0.7).toFixed(2), op = (0.35 + t * 0.55).toFixed(2);
      return `<circle cx="${sx(pt[0]).toFixed(1)}" cy="${sy(pt[1]).toFixed(1)}" r="${r}" opacity="${op}"/>`;
    }).join("");
    const caption = `${fmtNum(p.n_sampled)} of ${fmtNum(p.n_total)} points shown · ` +
      `x ${fmtNum(Math.round(xMin))}–${fmtNum(Math.round(xMax))}, y ${fmtNum(Math.round(yMin))}–${fmtNum(Math.round(yMax))}` +
      (is3d ? `, z ${fmtNum(Math.round(zMin))}–${fmtNum(Math.round(zMax))}` : "") +
      (p.n_non_finite_in_sample ? ` · ${p.n_non_finite_in_sample} non-finite in sample` : "");
    const rows = pts.slice(0, 5);
    const cols = is3d ? ["x", "y", "z"] : ["x", "y"];
    const sampleTable = `
      <table class="wiz-mini-table" aria-label="Sample of ${cols.length === 3 ? "x, y, z" : "x, y"} coordinate values">
        <thead><tr>${cols.map(c => `<th>${c}</th>`).join("")}</tr></thead>
        <tbody>${rows.map(r => `<tr>${cols.map((_, i) => `<td>${this._fmtVal(r[i])}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <p class="wiz-opt-caption muted">Sample of ${rows.length} coordinate row${rows.length === 1 ? "" : "s"}</p>`;
    return `
      <svg class="wiz-preview-svg" viewBox="0 0 ${w} ${h}" role="img" aria-label="${escapeAttr(caption)}">
        <rect class="wiz-preview-bg" x="0" y="0" width="${w}" height="${h}"/>
        <g class="wiz-preview-points">${dots}</g>
      </svg>
      <p class="wiz-opt-summary">${escapeHtml(caption)}</p>
      ${sampleTable}`;
  },

  _categoriesPreviewHtml(p) {
    const top = p.top || [];
    if (!top.length) return `<p class="muted wiz-opt-summary">No categories in this candidate.</p>`;
    const max = Math.max(...top.map(([, n]) => n)) || 1;
    const isColor = !!p.looks_like_colors;
    const rows = top.slice(0, 8).map(([label, n]) => `
      <div class="wiz-cat-row">
        ${isColor ? `<span class="wiz-color-swatch" style="background:${escapeAttr(_wizSafeCssColor(label))}" aria-hidden="true"></span>` : ""}
        <span class="wiz-cat-label" title="${escapeAttr(label)}">${escapeHtml(label)}</span>
        <span class="wiz-cat-bar-track"><span class="wiz-cat-bar" style="width:${((n / max) * 100).toFixed(0)}%"></span></span>
        <span class="wiz-cat-count">${fmtNum(n)}</span>
      </div>`).join("");
    const caption = `${Math.min(top.length, 8)} categor${Math.min(top.length, 8) === 1 ? "y" : "ies"} shown` +
      (p.n_categories && p.n_categories > top.length ? ` of ${fmtNum(p.n_categories)} total` : "") +
      (p.missing_pct ? ` · ${p.missing_pct.toFixed(1)}% missing` : "");
    const sample = (p.sample || []).slice(0, 8);
    const sampleHtml = sample.length
      ? `<p class="wiz-opt-caption muted">Sample: ${sample.map(v => escapeHtml(v)).join(", ")}</p>`
      : "";
    return `<div class="wiz-cat-list" role="img" aria-label="${escapeAttr(caption)}">${rows}</div>
      <p class="wiz-opt-summary">${escapeHtml(caption)}</p>${sampleHtml}`;
  },

  _valuesPreviewHtml(p) {
    const counts = p.counts || [];
    if (!counts.length) return `<p class="muted wiz-opt-summary">No sampled values in this candidate.</p>`;
    const max = Math.max(...counts) || 1;
    const bars = counts.map(c => `<span class="wiz-hist-bar" style="height:${Math.max(2, (c / max) * 100).toFixed(0)}%"></span>`).join("");
    const parts = [
      `n=${fmtNum(p.n_sampled)} sampled`,
      `range ${fmtNum(p.min)}–${fmtNum(p.max)}`,
      p.mean != null ? `mean ${this._fmtVal(p.mean)}` : null,
      `${(p.zero_fraction * 100).toFixed(0)}% zero`,
      `${(p.integer_fraction * 100).toFixed(0)}% integer-like`,
      p.negative_fraction > 0 ? `${(p.negative_fraction * 100).toFixed(0)}% negative` : null,
      p.missing_pct ? `${p.missing_pct.toFixed(1)}% missing` : null,
    ].filter(Boolean);
    const caption = parts.join(" · ");
    const sample = (p.sample || []).slice(0, 8);
    const sampleHtml = sample.length
      ? `<p class="wiz-opt-caption muted">Sample: ${sample.map(v => this._fmtVal(v)).join(", ")}</p>`
      : "";
    const headHtml = p.head ? this._matrixHeadTableHtml(p.head) : "";
    return `<div class="wiz-hist" role="img" aria-label="${escapeAttr(caption)}">${bars}</div>
      <p class="wiz-opt-summary">${escapeHtml(caption)}</p>${sampleHtml}${headHtml}`;
  },

  _matrixPreviewHtml(p) {
    if (p.stats) {
      // Expression-source candidates carry both a value histogram/stats
      // block AND a matrix head — render the richer "values" view, which
      // already includes the head table.
      return this._valuesPreviewHtml(p.stats);
    }
    if (!p.head) return `<p class="muted wiz-opt-summary">No sampled values in this candidate.</p>`;
    return this._matrixHeadTableHtml(p.head);
  },

  // A real, bounded HEAD (leading rows/columns — never a strided "Sample")
  // of a matrix: obs/genes for an expression source, channels for a dense
  // obsm matrix. Column headers fall back to a plain position index (ch0,
  // ch1, …) when the source carries no real name for that axis — never a
  // fabricated one.
  _matrixHeadTableHtml(head) {
    if (!head || !head.rows || !head.rows.length) return "";
    const cols = head.col_labels || head.rows[0].map((_, i) => `ch${i}`);
    const rowLabels = head.row_labels || head.rows.map((_, i) => String(i));
    return `
      <table class="wiz-mini-table wiz-mini-table--matrix" aria-label="Head of the matrix, ${head.n_rows_total} × ${head.n_cols_total} total">
        <thead><tr><th></th>${cols.map(c => `<th title="${escapeAttr(c)}">${escapeHtml(c)}</th>`).join("")}</tr></thead>
        <tbody>${head.rows.map((row, i) => `<tr><th title="${escapeAttr(rowLabels[i] || "")}">${escapeHtml(rowLabels[i] || "")}</th>${
          row.map(v => `<td>${this._fmtVal(v)}</td>`).join("")}</tr>`).join("")}</tbody>
      </table>
      <p class="wiz-opt-caption muted">Head of ${fmtNum(head.n_rows_total)} × ${fmtNum(head.n_cols_total)}</p>`;
  },
};

// A color-like category value as a safe inline-style color: only accepted
// when it already looks like a color (hex/rgb/named) per the same
// convention the backend's looks_like_colors flag is built on — never
// interpreted as arbitrary CSS from user/data content.
function _wizSafeCssColor(v) {
  const s = String(v || "").trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(s)) return s;
  if (/^rgba?\([\d.,\s%]+\)$/.test(s)) return s;
  if (/^[a-zA-Z]{3,20}$/.test(s)) return s;   // CSS named color
  return "transparent";
}

function initWizardFieldDetails() { WIZ_FIELD_DETAILS.init(); }
