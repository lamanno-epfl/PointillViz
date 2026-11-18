// PointillViz — the assistant's view of the viewer, built once per chat message.
//
// ONE builder, ONE schema (mirrored exactly by backend/view_context.py —
// schema_version must match or the backend drops the whole object), no
// parallel state machine: everything below is READ from VIEWER/TABS/
// PANEL_REGISTRY/ATLAS/POLYGON, the app's own existing state, never
// invented or duplicated here. Fully serializable — no functions, no DOM
// nodes, no Sets/Maps — because this travels as JSON in the same POST body
// `assistant.js` already sends `{dataset, selection}` in.
//
// Built SYNCHRONOUSLY (no network, no await) so `assistant.js`'s send() can
// call VIEW_CONTEXT.build() and attach the result without delaying the
// message. The one value that genuinely needs an async compute — the atlas
// composition fingerprint — is pre-computed and cached by
// ATLAS.compositionFingerprint() (see atlas.js), refreshed on every
// recompose; build() only ever performs a synchronous cache read.
const VIEW_CONTEXT = {
  SCHEMA_VERSION: 1,

  build() {
    if (typeof VIEWER === "undefined" || !VIEWER.meta) return null;
    const view3D = !!VIEWER.view3D;
    return {
      schema_version: this.SCHEMA_VERSION,
      dataset: VIEWER.meta.name || null,
      captured_at: Date.now() / 1000,
      geometry_mode: VIEWER.geometryMode || "spatial",
      view3D,
      camera: this._camera(view3D),
      active_tab: (typeof TABS !== "undefined" && TABS.activeId) || null,
      paint: this._paint(),
      gene: this._gene(),
      landscape: this._landscape(),
      sections: this._sections(),
      panels: this._panels(),
      atlas: this._atlas(),
      // Filled in by the backend from the AUTHORITATIVE bound selection
      // (see Session._bind_turn_context) — never trusted from the browser.
      selection_summary: null,
      // Set by assistant.js's send(), AFTER build() returns, only when the
      // user explicitly pressed "Attach current view" for THIS message — see
      // ASSISTANT._captureAndUploadScreenshot(). Never populated here: a
      // screenshot is the one field in this schema that is not sent with
      // every message by default.
      screenshot: null,
    };
  },

  _camera(view3D) {
    const vs = VIEWER.viewState || {};
    const target = Array.isArray(vs.target) ? vs.target.slice(0, view3D ? 3 : 2) : [0, 0];
    return {
      target,
      zoom: typeof vs.zoom === "number" ? vs.zoom : 0,
      rotation_orbit: view3D && typeof vs.rotationOrbit === "number" ? vs.rotationOrbit : null,
      rotation_x: view3D && typeof vs.rotationX === "number" ? vs.rotationX : null,
      rotation_2d: view3D ? 0 : (VIEWER.rotation2D || 0),
    };
  },

  _paint() {
    let description = "No colouring";
    try {
      description = String(VIEWER.describePaint());
    } catch (e) { /* a label is never worth failing the whole context over */ }
    return { tab_id: VIEWER.paintTabId || null, description };
  },

  // The Genes tab module actually BUILT for this dataset, or null when the
  // dataset has no gene matrix (no "genes" entry in TABS.built at all). Same
  // lookup VIEWER.describePaint() uses for compound ids, though the Genes
  // tab's own id is never compound.
  _genesTabModule() {
    if (typeof TABS === "undefined" || !Array.isArray(TABS.built)) return null;
    const entry = TABS.built.find(t => t.id === "genes");
    return (entry && entry.mod) ? entry.mod : null;
  },

  // Is the Genes tab the thing actually colouring cells right now? Built and
  // even ACTIVE (shown) is not enough — VIEWER.paintTabId is the one field
  // that says who owns the paint, exactly as describePaint() gates on it.
  _isGenesPainting() {
    const id = VIEWER.paintTabId;
    if (!id) return false;
    return id === "genes" || String(id).split(":")[0] === "genes";
  },

  // A multi-gene slot is a real gene object ({name, ...}) in production, not
  // a bare string — never serialize the object itself, only its name.
  _geneNameFrom(slot) {
    if (!slot) return null;
    if (typeof slot === "string") return slot || null;
    if (typeof slot === "object" && typeof slot.name === "string") return slot.name || null;
    return null;
  },

  _gene() {
    const painting = this._isGenesPainting();
    const mod = this._genesTabModule();
    // activeGene() (frontend/js/tabs.js) already returns null in multi-gene
    // mode on its own — read only state the tab already keeps, never guess.
    let active = null;
    if (painting && mod && typeof mod.activeGene === "function") {
      try {
        const g = mod.activeGene();
        active = (typeof g === "string" && g) ? g : null;
      } catch (e) { active = null; }
    }
    const mg = VIEWER.multiGene;
    let multiGene = null;
    if (painting && mg && mg.active) {
      const slots = Array.isArray(mg.slots) ? mg.slots.slice(0, 3) : [];
      multiGene = { active: true, slots: slots.map(s => this._geneNameFrom(s)) };
    }
    return { active, multi_gene: multiGene };
  },

  _landscape() {
    const l = VIEWER.landscape;
    if (!l || !l.active) return null;
    return { active: true, gene: l.gene || null, mode: l.mode || "",
             multiplier: typeof l.multiplier === "number" ? l.multiplier : null };
  },

  _sections() {
    const vis = VIEWER.sectionVisibility;
    return {
      visibility: vis ? Array.from(vis) : null,
      focus: (VIEWER.sectionFocus === null || VIEWER.sectionFocus === undefined)
        ? null : VIEWER.sectionFocus,
    };
  },

  // The one join no existing function performs: PANEL_REGISTRY (identity) ×
  // DOM (open/hidden) × the shared `.pv-panel-floating` class (the SAME
  // signal panelInteractions.js/panelRail.js qualify their own selectors
  // with — see FLOATING_ANALYSIS) × PANEL_RAIL (minimized). Limited to the
  // categories that are genuinely "analysis panels" a user opens and
  // closes — hud readouts, transient popovers/modals and the structural
  // sidebar are not what "open analysis panels" means.
  _panels() {
    if (typeof PANEL_REGISTRY === "undefined" || !Array.isArray(PANEL_REGISTRY.panels)) return [];
    const stateOf = (el) => {
      if (!el || !el.isConnected) return "hidden";
      if (typeof PANEL_RAIL !== "undefined" && PANEL_RAIL.isMinimized(el)) return "minimized";
      if (el.offsetParent === null) return "hidden";
      return el.classList.contains("pv-panel-floating") ? "floating" : "docked";
    };
    const out = [];
    for (const entry of PANEL_REGISTRY.panels) {
      if (entry.category !== "floating-panel" && entry.category !== "workspace") continue;
      const sel = entry.selector || "";
      const m = /^#([A-Za-z0-9_-]+)/.exec(sel);
      if (m) {
        out.push({ id: entry.key, title: entry.title || entry.key,
                  category: entry.category, state: stateOf(document.getElementById(m[1])) });
        continue;
      }
      // A family by class (the community-tool windows): one row per member,
      // named by its own header.
      if (!sel.startsWith(".")) continue;
      for (const el of document.querySelectorAll(sel)) {
        const titleEl = el.querySelector(".pv-panel-title");
        const title = (titleEl && titleEl.textContent.trim()) || entry.title || entry.key;
        out.push({ id: `${entry.key}:${el.id}`, title, category: entry.category,
                  state: stateOf(el) });
      }
    }
    return out;
  },

  _atlas() {
    if (typeof ATLAS === "undefined" || !ATLAS.active) return { active: false };
    const composition = ATLAS.composition();
    if (!composition) return { active: false };
    const fingerprint = ATLAS.compositionFingerprint();
    return {
      active: true,
      composition,
      composition_version: ATLAS.version,
      // null when the async hash for the CURRENT version has not landed yet
      // — the backend treats a null/missing fingerprint as "not usable",
      // same as any other malformed atlas sub-object.
      fingerprint,
    };
  },
};
