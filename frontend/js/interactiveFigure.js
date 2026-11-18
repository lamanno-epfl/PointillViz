// PointillViz — the assistant's interactive_figure renderer.
//
// Renders a `publish_panel(kind="interactive_figure")` result: a pannable,
// zoomable 2D point plot with hover and a switchable color layer. Reuses the
// SAME deck.gl build the main spatial viewer runs on (frontend/index.html's
// /static/vendor/deck.gl.min.js, already loaded, no new dependency) and the
// SAME color primitives the viewer's own gene/category legends use
// (GENE_CMAP, paletteForN, hexToRgb — frontend/js/colors.js) — one rendering
// stack, not a second one invented for this panel kind.
//
// Security, by construction rather than by review:
//   * The spec this reads is JSON, fetched from the artifact route
//     (GET /api/agent/artifact/<session>/<file>) with the same realpath
//     containment and Content-Security-Policy: default-src 'none' every
//     other artifact already gets — see backend/serve.py's
//     _handle_agent_artifact and backend/figure_schema.py's validate().
//     It was ALSO validated server-side at publish time
//     (agent_tools._normalise), so `_validateClient` below is a defensive
//     re-check of shape, not the trust boundary.
//   * Every number that becomes a deck.gl prop is read from that validated
//     JSON directly — never `eval`, never a `new Function(...)`, never a
//     dynamically created <script>. Every string that reaches the DOM
//     (title, labels, legend entries, the tooltip) is written through
//     `.textContent`, never `.innerHTML` — there is no template string in
//     this file that a model-controlled value is ever interpolated into.
//   * No CDN, no network fetch of anything but this session's own artifact.
//   * deck.gl's own pan/zoom/hover controller supplies all interaction —
//     nothing here parses or executes a string as a handler.
const INTERACTIVE_FIGURE = {
  //: Mirrors backend/figure_schema.py's own ceilings — a second, client-side
  //: bound on data that already passed the server's, so a corrupted or
  //: hand-edited artifact on disk cannot make the browser tab struggle.
  MAX_POINTS: 50000,
  MAX_COLOR_LAYERS: 8,

  //: container element -> { deck, observer } — tracked so unmount() (and the
  //: MutationObserver fallback below) can release the WebGL context and stop
  //: observing. A Map, not a WeakMap: unmount() must be able to enumerate
  //: what is live if it is ever called without a specific container (it
  //: currently is not, but a Map costs nothing extra and is easier to reason
  //: about than a WeakMap you cannot inspect).
  _mounted: new Map(),

  // ---- public entry points -------------------------------------------------

  /** Fetch, validate and render one interactive_figure panel into `container`
   * (already attached to the document by the caller). Never throws — every
   * failure becomes a visible empty/error state instead. */
  async mount(container, sessionId, fileRef) {
    this._showState(container, "loading", "Loading interactive figure…");
    let spec;
    try {
      const url = `/api/agent/artifact/${encodeURIComponent(sessionId)}/` +
        encodeURIComponent(fileRef);
      const r = await fetch(url);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      spec = await r.json();
    } catch (e) {
      this._showState(container, "error",
        "This figure could not be loaded — its session may have ended.");
      return;
    }
    // The DOM node may have been removed from the notebook while the fetch
    // was in flight (a fast session switch) — mounting into a detached node
    // would leak a WebGL context nothing will ever finalize.
    if (!container.isConnected) return;
    let clean;
    try {
      clean = this._validateClient(spec);
    } catch (e) {
      this._showState(container, "error",
        `This figure's data is malformed and cannot be shown (${e.message}).`);
      return;
    }
    if (this.CHART_TYPES.includes(clean.type)) {
      if (typeof FIGURE_CHARTS === "undefined") {
        this._showState(container, "error",
          "The chart renderer is not available in this page.");
        return;
      }
      this._renderChart(container, clean, { sessionId, fileRef });
      return;
    }
    if (clean.points.n === 0) {
      this._showState(container, "empty", "This figure has no points to show.");
      return;
    }
    const is3d = clean.type === "spatial_points_3d";
    if (typeof deck === "undefined" || !deck.Deck || !deck.ScatterplotLayer ||
        !(is3d ? deck.OrbitView : deck.OrthographicView)) {
      this._showState(container, "error",
        "The interactive renderer (deck.gl) is not available in this page.");
      return;
    }
    this._render(container, clean);
  },

  /** Release everything mount() created for `container` — the deck.gl
   * instance (and with it its WebGL context and event listeners) and the
   * removal-watching observer. Idempotent; safe to call on a container that
   * was never mounted or already unmounted. */
  unmount(container) {
    const state = this._mounted.get(container);
    if (!state) return;
    try { state.deck && state.deck.finalize(); } catch (e) { /* already gone */ }
    if (state.chart) { try { state.chart.destroy(); } catch (e) {} }
    if (state.linkOwner && typeof FIGURE_LINKS !== "undefined") {
      FIGURE_LINKS.unsubscribe(state.linkOwner);
    }
    if (state.observer) { try { state.observer.disconnect(); } catch (e) {} }
    if (state.resizeObserver) { try { state.resizeObserver.disconnect(); } catch (e) {} }
    this._mounted.delete(container);
  },

  // ---- client-side shape check (defense in depth, not the trust boundary) --

  //: Mirrors backend/figure_schema.py's SPATIAL_TYPES / CHART_TYPES.
  SPATIAL_TYPES: ["spatial_points_2d", "spatial_points_3d"],
  CHART_TYPES: ["heatmap", "dot_plot", "bar_chart", "scatter_chart",
                "composed_chart", "image_map"],
  MAX_AXIS: 150,
  MAX_BARS: 500,
  MAX_CHART_POINTS: 20000,

  _validateClient(spec) {
    if (!spec || typeof spec !== "object") throw new Error("not an object");
    if (spec.schema_version !== 1) throw new Error("unknown schema_version");
    if (this.CHART_TYPES.includes(spec.type)) return this._validateChartClient(spec);
    if (!this.SPATIAL_TYPES.includes(spec.type)) throw new Error("unknown figure type");
    const p = spec.points;
    if (!p || !Array.isArray(p.x) || !Array.isArray(p.y) ||
        p.x.length !== p.y.length || p.x.length !== (p.n | 0)) {
      throw new Error("malformed points");
    }
    if (p.x.length > this.MAX_POINTS) throw new Error("too many points");
    if (spec.type === "spatial_points_3d" &&
        (!Array.isArray(p.z) || p.z.length !== p.x.length)) {
      throw new Error("malformed points.z");
    }
    if (spec.cell_indices != null &&
        (!Array.isArray(spec.cell_indices) || spec.cell_indices.length !== p.x.length)) {
      throw new Error("cell_indices length mismatch");
    }
    const layers = spec.color_layers;
    if (!Array.isArray(layers) || layers.length === 0 || layers.length > this.MAX_COLOR_LAYERS) {
      throw new Error("malformed color_layers");
    }
    for (const l of layers) {
      if (!l || typeof l.id !== "string" || !l.id) throw new Error("color layer missing id");
      if (l.kind !== "categorical" && l.kind !== "continuous") {
        throw new Error("unknown color layer kind");
      }
      if (!Array.isArray(l.values) || l.values.length !== p.x.length) {
        throw new Error("color layer values length mismatch");
      }
    }
    return spec;
  },

  _validateChartClient(spec) {
    const isMatrix = (m, R, C) => Array.isArray(m) && m.length === R &&
      m.every(row => Array.isArray(row) && row.length === C);
    const isLinks = (l, n) => l == null || (Array.isArray(l) && l.length === n);
    if (spec.type === "heatmap" || spec.type === "dot_plot") {
      const R = Array.isArray(spec.rows) ? spec.rows.length : -1;
      const C = Array.isArray(spec.columns) ? spec.columns.length : -1;
      if (R < 1 || C < 1 || R > this.MAX_AXIS || C > this.MAX_AXIS) {
        throw new Error("malformed rows/columns");
      }
      const ok = spec.type === "heatmap" ? isMatrix(spec.values, R, C)
        : isMatrix(spec.color_values, R, C) && isMatrix(spec.size_values, R, C);
      if (!ok) throw new Error("matrix shape mismatch");
      if (!isLinks(spec.row_links, R) || !isLinks(spec.column_links, C)) {
        throw new Error("links length mismatch");
      }
    } else if (spec.type === "bar_chart") {
      const b = spec.bars;
      const n = b && Array.isArray(b.labels) ? b.labels.length : -1;
      if (n < 1 || n > this.MAX_BARS || !Array.isArray(b.values) || b.values.length !== n) {
        throw new Error("malformed bars");
      }
      if (!isLinks(b.links, n)) throw new Error("links length mismatch");
    } else if (spec.type === "composed_chart") {
      const panels = spec.panels;
      if (!Array.isArray(panels) || panels.length < 1 || panels.length > 12 ||
          !panels.every(p => p && p.x && p.y && Array.isArray(p.layers) && p.layers.length)) {
        throw new Error("malformed panels");
      }
    } else if (spec.type === "image_map") {
      if (typeof spec.image !== "string" || !/^[A-Za-z0-9_][A-Za-z0-9_./-]*\.png$/.test(spec.image) ||
          spec.image.includes("..") || !(spec.width > 0) || !(spec.height > 0) ||
          !Array.isArray(spec.regions)) {
        throw new Error("malformed image_map");
      }
    } else {   // scatter_chart
      const p = spec.points;
      if (!p || !Array.isArray(p.x) || !Array.isArray(p.y) || p.x.length !== p.y.length ||
          p.x.length < 1 || p.x.length > this.MAX_CHART_POINTS) {
        throw new Error("malformed points");
      }
      if (!isLinks(spec.links, p.x.length)) throw new Error("links length mismatch");
      for (const l of (spec.color_layers || [])) {
        if (!l || !Array.isArray(l.values) || l.values.length !== p.x.length) {
          throw new Error("color layer values length mismatch");
        }
      }
    }
    return spec;
  },

  /** A non-spatial chart: FIGURE_CHARTS draws it; this file only owns the
   * mount/unmount lifecycle, the same for every figure type. */
  _renderChart(container, spec, ctx) {
    this.unmount(container);
    container.textContent = "";
    const chart = FIGURE_CHARTS.render(container, spec, ctx);
    const mountState = { deck: null, chart, observer: null, resizeObserver: null };
    const observer = new MutationObserver(() => {
      if (!container.isConnected) this.unmount(container);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    mountState.observer = observer;
    this._mounted.set(container, mountState);
  },

  // ---- color computation -----------------------------------------------

  //: A muted, semi-transparent grey for a point whose active layer value is
  //: null — visible as "no data here" rather than merged into whichever
  //: category or colormap endpoint null would otherwise collide with.
  _MISSING_RGBA: [110, 110, 116, 110],

  _layerColorer(layer) {
    if (layer.kind === "categorical") {
      const palette = (typeof paletteForN === "function")
        ? paletteForN(layer.categories.length) : [];
      const byCategory = new Map();
      layer.categories.forEach((cat, i) => {
        const hex = (layer.colors && layer.colors[cat]) || palette[i] || "#888888";
        byCategory.set(cat, (typeof hexToRgb === "function") ? hexToRgb(hex) : [136, 136, 136]);
      });
      return (v) => (v === null || v === undefined) ? this._MISSING_RGBA
        : (byCategory.get(v) || [136, 136, 136]);
    }
    // continuous
    const [lo, hi] = this._domainFor(layer);
    const span = (hi - lo) || 1;
    const cmapId = layer.colormap;
    return (v) => (v === null || v === undefined || !Number.isFinite(v))
      ? this._MISSING_RGBA
      : this._cmap(cmapId, (v - lo) / span);
  },

  //: The colormap sample for t in [0,1]: FIGURE_CHARTS.cmapColor when it is
  //: loaded (it adds colors.js's diverging "icefire"), GENE_CMAP otherwise.
  _cmap(id, t) {
    if (typeof FIGURE_CHARTS !== "undefined") return FIGURE_CHARTS.cmapColor(id, t);
    return (typeof GENE_CMAP !== "undefined")
      ? GENE_CMAP.color(Math.max(0, Math.min(1, t)), id) : [136, 136, 136];
  },

  _domainFor(layer) {
    if (typeof FIGURE_CHARTS !== "undefined") {
      return FIGURE_CHARTS.domainOf(layer.values, layer.colormap, layer.domain);
    }
    if (Array.isArray(layer.domain) && layer.domain.length === 2) return layer.domain;
    let lo = Infinity, hi = -Infinity;
    for (const v of layer.values) {
      if (typeof v === "number" && Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    return Number.isFinite(lo) ? [lo, hi] : [0, 1];
  },

  _legendFor(layer) {
    const legend = document.createElement("div");
    legend.className = "asst-figure-legend";
    if (layer.kind === "categorical") {
      const palette = (typeof paletteForN === "function")
        ? paletteForN(layer.categories.length) : [];
      layer.categories.forEach((cat, i) => {
        const hex = (layer.colors && layer.colors[cat]) || palette[i] || "#888888";
        const item = document.createElement("span");
        item.className = "asst-figure-legend-item";
        const swatch = document.createElement("i");
        swatch.className = "asst-figure-legend-swatch";
        swatch.style.background = hex;
        const label = document.createElement("span");
        label.textContent = cat;             // textContent — never innerHTML
        item.append(swatch, label);
        legend.appendChild(item);
      });
    } else {
      const bar = document.createElement("div");
      bar.className = "asst-figure-colorbar";
      if (typeof FIGURE_CHARTS !== "undefined") {
        bar.style.background = FIGURE_CHARTS.cmapCss(layer.colormap);
      } else if (typeof GENE_CMAP !== "undefined") {
        bar.style.background = GENE_CMAP.cssGradient(layer.colormap);
      }
      const range = document.createElement("div");
      range.className = "asst-figure-colorbar-range";
      const [lo, hi] = this._domainFor(layer);
      const lo_s = document.createElement("span");
      lo_s.textContent = _figFmt(lo);
      const hi_s = document.createElement("span");
      hi_s.textContent = _figFmt(hi);
      range.append(lo_s, hi_s);
      legend.append(bar, range);
    }
    return legend;
  },

  // ---- render -------------------------------------------------------------

  _showState(container, kind, text) {
    container.textContent = "";
    const div = document.createElement("div");
    div.className = `asst-figure-state asst-figure-${kind}`;
    div.textContent = text;
    container.appendChild(div);
  },

  _fitViewState(xs, ys, width, height) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < xs.length; i++) {
      if (xs[i] < minX) minX = xs[i];
      if (xs[i] > maxX) maxX = xs[i];
      if (ys[i] < minY) minY = ys[i];
      if (ys[i] > maxY) maxY = ys[i];
    }
    if (!Number.isFinite(minX)) { minX = maxX = minY = maxY = 0; }
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    const extent = Math.max(maxX - minX, maxY - minY, 1e-6);
    const zoom = Math.log2(Math.max(1, Math.min(width, height)) * 0.8 / extent);
    return { target: [cx, cy, 0], zoom, minZoom: -8, maxZoom: 16 };
  },

  _fitViewState3d(xs, ys, zs, width, height) {
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < xs.length; i++) {
      const p = [xs[i], ys[i], zs[i]];
      for (let k = 0; k < 3; k++) { if (p[k] < min[k]) min[k] = p[k]; if (p[k] > max[k]) max[k] = p[k]; }
    }
    if (!Number.isFinite(min[0])) { min = [0, 0, 0]; max = [0, 0, 0]; }
    const target = [0, 1, 2].map(k => (min[k] + max[k]) / 2);
    const extent = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2], 1e-6);
    const zoom = Math.log2(Math.max(1, Math.min(width, height)) * 0.7 / extent);
    return { target, zoom, rotationOrbit: 30, rotationX: 30, minZoom: -8, maxZoom: 16 };
  },

  _render(container, spec) {
    this.unmount(container);       // idempotent; guards a re-render of a live panel
    container.textContent = "";
    container.classList.add("asst-figure-interactive");

    const toolbar = document.createElement("div");
    toolbar.className = "asst-figure-toolbar";

    const layerSelect = document.createElement("select");
    layerSelect.className = "input asst-figure-layer-select";
    layerSelect.setAttribute("aria-label", "Colour by");
    for (const layer of spec.color_layers) {
      const opt = document.createElement("option");
      opt.value = layer.id;
      opt.textContent = layer.label || layer.id;   // textContent, never innerHTML
      layerSelect.appendChild(opt);
    }
    const defaultId = spec.default_layer &&
      spec.color_layers.some(l => l.id === spec.default_layer)
      ? spec.default_layer : spec.color_layers[0].id;
    layerSelect.value = defaultId;

    const fitBtn = document.createElement("button");
    fitBtn.type = "button";
    fitBtn.className = "btn-mini";
    fitBtn.textContent = "Fit / Reset view";

    // Links to the Cell View (figureLinks.js) — present only when the spec
    // says which dataset cell each point is (cell_indices + dataset).
    const linked = Array.isArray(spec.cell_indices) && typeof FIGURE_LINKS !== "undefined";
    const owner = linked ? FIGURE_LINKS.newOwner() : null;
    const ui = (typeof FIGURE_CHARTS !== "undefined")
      ? FIGURE_CHARTS.linkUi(container, spec,
          "Hover a legend entry to preview its cells, click to pin them.")
      : null;
    const chip = ui ? ui.chip : document.createElement("span");
    chip.hidden = true;
    const paintBtn = document.createElement("button");
    paintBtn.type = "button";
    paintBtn.className = "btn-mini asst-figure-paint";
    paintBtn.textContent = "Paint in Cell View";
    paintBtn.hidden = !linked;
    const clearBtn = ui ? ui.clearBtn : document.createElement("button");
    clearBtn.hidden = true;
    toolbar.append(layerSelect, fitBtn, chip, paintBtn, clearBtn);

    if (spec.title) {
      const h = document.createElement("div");
      h.className = "asst-figure-title";
      h.textContent = spec.title;
      toolbar.prepend(h);
    }

    const stage = document.createElement("div");
    stage.className = "asst-figure-stage";
    const canvas = document.createElement("canvas");
    canvas.className = "asst-figure-canvas";
    const tooltip = document.createElement("div");
    tooltip.className = "asst-figure-tooltip";
    tooltip.hidden = true;
    stage.append(canvas, tooltip);

    const legendHost = document.createElement("div");
    legendHost.className = "asst-figure-legend-host";

    const note = ui ? ui.note : document.createElement("div");
    note.hidden = true;
    container.append(toolbar, stage, legendHost, note);
    const showNote = ui ? ui.showNote : () => {};
    const refreshStatus = () => {
      if (!linked || !ui) return { ok: false };
      const st = ui.refresh();
      paintBtn.disabled = !st.ok;
      return st;
    };

    // Measured from the ACTUAL available width, not a hardcoded constant:
    // the CSS box size must never disagree with what deck.gl thinks the
    // canvas is, or a client mouse/touch coordinate maps to the wrong data
    // point — the same reasoning viewer.js's own _initDeck() sizing follows.
    // A fixed width shrunk afterwards by `max-width: 100%` in CSS would leave
    // deck.gl computing pixel positions in the UNSHRUNK space while the
    // browser delivers pointer events in the shrunk CSS space. So deck.gl is
    // handed explicit numeric `width`/`height` props (CSS pixels) rather than
    // canvas attributes set here — deck.gl then owns both the canvas's CSS
    // box and its devicePixelRatio-scaled backing buffer together, so the two
    // can never drift apart, on mount OR on a later resize (see the
    // ResizeObserver below).
    const measureWidth = () => Math.max(240, Math.round(container.clientWidth) || 560);
    let width = measureWidth();
    let height = Math.round(width * 0.643);   // ~360/560 aspect ratio
    stage.style.width = width + "px";
    stage.style.height = height + "px";

    const xs = spec.points.x, ys = spec.points.y;
    const is3d = spec.type === "spatial_points_3d";
    const zs = is3d ? spec.points.z : null;
    const positions = new Float64Array(xs.length * 3);
    for (let i = 0; i < xs.length; i++) {
      positions[i * 3] = xs[i]; positions[i * 3 + 1] = ys[i];
      positions[i * 3 + 2] = is3d ? zs[i] : 0;
    }

    const byId = {};
    for (const l of spec.color_layers) byId[l.id] = l;

    let activeLayer = byId[defaultId];
    let colorer = this._layerColorer(activeLayer);
    let colors = new Uint8Array(xs.length * 4);
    const fillColors = () => {
      for (let i = 0; i < xs.length; i++) {
        const rgba = colorer(activeLayer.values[i]);
        colors[i * 4] = rgba[0]; colors[i * 4 + 1] = rgba[1];
        colors[i * 4 + 2] = rgba[2]; colors[i * 4 + 3] = rgba.length > 3 ? rgba[3] : 220;
      }
    };
    fillColors();

    const fit = () => is3d ? this._fitViewState3d(xs, ys, zs, width, height)
      : this._fitViewState(xs, ys, width, height);
    const initialViewState = fit();

    // 3D: the same OrbitView the main viewer uses for a 3D dataset, so the
    // figure orbits instead of flattening the third axis away.
    const view = is3d
      ? new deck.OrbitView({ id: "assistant-figure", controller: true, orbitAxis: "Z" })
      : new deck.OrthographicView({ id: "assistant-figure", controller: true, flipY: true });
    const makeLayer = () => new deck.ScatterplotLayer({
      id: "points",
      data: { length: xs.length },
      getPosition: (_, { index }) => [positions[index * 3], positions[index * 3 + 1],
                                      positions[index * 3 + 2]],
      getFillColor: (_, { index }) => [colors[index * 4], colors[index * 4 + 1],
                                       colors[index * 4 + 2], colors[index * 4 + 3]],
      getRadius: 1,
      radiusUnits: "pixels",
      radiusMinPixels: 2.5,
      radiusMaxPixels: 8,
      pickable: true,
      updateTriggers: { getFillColor: activeLayer.id },
    });

    // Deck.gl owns view state internally and exposes no simple public getter
    // for "the current one" — captured here into the mounted-state record
    // (the same pattern VIEWER.viewState uses in viewer.js's own
    // onViewStateChange) so the Fit/Reset button and a caller inspecting a
    // live panel can both read it reliably.
    const mountState = { deck: null, observer: null, resizeObserver: null, viewState: initialViewState };
    const deckInstance = new deck.Deck({
      canvas,
      width, height,                   // numeric CSS pixels — deck.gl owns sizing from here on
      views: [view],
      initialViewState,
      controller: true,
      layers: [makeLayer()],
      getTooltip: () => null,          // custom DOM tooltip below, not deck's default
      onViewStateChange: ({ viewState }) => { mountState.viewState = viewState; },
      onHover: (info) => this._onHover(info, tooltip, spec, activeLayer),
      // A click on a point of a linked figure pins every cell sharing that
      // point's category in the ACTIVE layer — the same thing clicking its
      // legend entry does.
      onClick: (info) => {
        if (!linked || !info || info.index == null || info.index < 0) return;
        if (activeLayer.kind !== "categorical") return;
        const cat = activeLayer.values[info.index];
        if (cat != null) pinCategory(cat);
      },
    });
    mountState.deck = deckInstance;

    // Responsive resize (required: the panel can be resized — a window
    // resize, a dockable-panel drag, a layout reflow when another panel
    // opens/closes). Re-measures from the container's actual box, exactly
    // like the initial sizing above, and hands the new numbers to deck.gl
    // the same way — never touches canvas.width/height directly, so the
    // CSS-box/backing-buffer pair deck.gl manages can never disagree.
    let resizeQueued = false;
    const applyResize = () => {
      resizeQueued = false;
      if (!container.isConnected) return;
      const w = measureWidth();
      const h = Math.round(w * 0.643);
      if (w === width && h === height) return;
      width = w; height = h;
      stage.style.width = w + "px";
      stage.style.height = h + "px";
      deckInstance.setProps({ width: w, height: h });
    };
    const resizeObserver = new ResizeObserver(() => {
      if (resizeQueued) return;
      resizeQueued = true;
      requestAnimationFrame(applyResize);
    });
    resizeObserver.observe(container);
    mountState.resizeObserver = resizeObserver;

    // ---- Cell View links (only for a figure with cell_indices) -------------
    const catKey = (cat) => `cat:${activeLayer.id}:${cat}`;
    const cellsOfCategory = (cat) => FIGURE_LINKS.cellsForPoints(
      spec, (p) => activeLayer.values[p] === cat);
    const markPinned = (key) => {
      legendHost.querySelectorAll(".asst-figure-legend-item.is-pinned").forEach(n => {
        n.classList.remove("is-pinned");
        n.setAttribute("aria-pressed", "false");
      });
      if (key) {
        legendHost.querySelectorAll(".asst-figure-legend-item[data-cat]").forEach(n => {
          if (catKey(n.dataset.cat) === key) {
            n.classList.add("is-pinned");
            n.setAttribute("aria-pressed", "true");
          }
        });
      }
      clearBtn.hidden = !key;
    };
    const pinCategory = (cat) => {
      const st = refreshStatus();
      if (!st.ok) { showNote(st.reason); return; }
      const set = cellsOfCategory(cat);
      if (!set || !set.size) { showNote("No cells of this category are in the open dataset."); return; }
      FIGURE_LINKS.togglePin(owner, catKey(cat), set);
      showNote("");
      markPinned(FIGURE_LINKS.pinnedKey(owner));
    };
    const wireLegend = () => {
      if (!linked || activeLayer.kind !== "categorical") return;
      legendHost.querySelectorAll(".asst-figure-legend-item").forEach((item, i) => {
        const cat = activeLayer.categories[i];
        item.dataset.cat = cat;
        item.classList.add("is-link");
        item.setAttribute("role", "button");
        item.setAttribute("tabindex", "0");
        item.setAttribute("aria-pressed", "false");
        item.addEventListener("pointerenter", () => {
          if (!refreshStatus().ok) return;
          const set = cellsOfCategory(cat);
          if (set && set.size) FIGURE_LINKS.preview(owner, set);
        });
        item.addEventListener("pointerleave", () => FIGURE_LINKS.endPreview(owner));
        item.addEventListener("click", () => pinCategory(cat));
        item.addEventListener("keydown", (e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          pinCategory(cat);
        });
      });
      markPinned(FIGURE_LINKS.pinnedKey(owner));
    };

    const legend = this._legendFor(activeLayer);
    legendHost.appendChild(legend);
    wireLegend();

    layerSelect.addEventListener("change", () => {
      activeLayer = byId[layerSelect.value] || activeLayer;
      colorer = this._layerColorer(activeLayer);
      fillColors();
      deckInstance.setProps({ layers: [makeLayer()] });
      legendHost.textContent = "";
      legendHost.appendChild(this._legendFor(activeLayer));
      wireLegend();
    });
    fitBtn.addEventListener("click", () => {
      const v = fit();
      mountState.viewState = v;
      deckInstance.setProps({ initialViewState: v });
    });
    if (linked) {
      // One button, two states: paint this figure's layer, or — while this
      // figure's paint is showing — put the previous colouring back.
      let paintedHere = false;
      const syncPaintBtn = () => {
        const mine = paintedHere && FIGURE_LINKS.isFigurePainting();
        if (!mine) paintedHere = false;
        paintBtn.textContent = mine ? "Restore Cell View colours" : "Paint in Cell View";
        paintBtn.classList.toggle("is-active", mine);
      };
      paintBtn.addEventListener("click", () => {
        if (paintedHere && FIGURE_LINKS.isFigurePainting()) {
          FIGURE_LINKS.restorePaint();
          paintedHere = false;
          showNote("");
        } else {
          const r = FIGURE_LINKS.paintLayer(spec, activeLayer, colorer);
          paintedHere = !!r.ok;
          showNote(r.ok ? "" : r.error);
        }
        syncPaintBtn();
      });
      container.addEventListener("pointerenter", syncPaintBtn);
      layerSelect.addEventListener("change", () => {
        // A new layer while painting: repaint with it, keeping the restore point.
        if (paintedHere && FIGURE_LINKS.isFigurePainting()) {
          FIGURE_LINKS.paintLayer(spec, activeLayer, colorer);
        }
        syncPaintBtn();
      });
      clearBtn.addEventListener("click", () => { FIGURE_LINKS.release(owner); markPinned(null); });
      container.addEventListener("pointerenter", refreshStatus);
      FIGURE_LINKS.subscribe(owner, markPinned);
      mountState.linkOwner = owner;
      refreshStatus();
    }

    // Cleanup when this container leaves the document — a session switch, a
    // notebook clear, or the same panel simply being re-rendered elsewhere.
    // Scoped to document.body rather than a narrower ancestor because the
    // caller may reparent the container (the "focus" / enlarge layer copies
    // panel markup into a different host) before this ever fires.
    const observer = new MutationObserver(() => {
      if (!container.isConnected) this.unmount(container);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    mountState.observer = observer;
    this._mounted.set(container, mountState);
  },

  _onHover(info, tooltip, spec, activeLayer) {
    if (!info || info.index == null || info.index < 0) {
      tooltip.hidden = true;
      return;
    }
    const i = info.index;
    const lines = [];
    if (spec.x_label || spec.y_label) {
      lines.push(`${spec.x_label || "x"}: ${_figFmt(spec.points.x[i])}, ` +
                `${spec.y_label || "y"}: ${_figFmt(spec.points.y[i])}`);
    }
    const v = activeLayer.values[i];
    lines.push(`${activeLayer.label || activeLayer.id}: ${v === null || v === undefined ? "—" : _figFmt(v)}`);
    for (const field of (spec.tooltip_fields || [])) {
      const fv = field.values[i];
      lines.push(`${field.label || field.id}: ${fv === null || fv === undefined ? "—" : _figFmt(fv)}`);
    }
    tooltip.textContent = lines.join("\n");   // textContent: never markup, never eval'd
    tooltip.style.left = `${info.x + 12}px`;
    tooltip.style.top = `${info.y + 12}px`;
    tooltip.hidden = false;
  },
};

//: A tooltip/legend number formatter shared by both — plain arithmetic, no
//: locale-dependent surprises, never touches innerHTML.
function _figFmt(v) {
  if (typeof v !== "number" || !Number.isFinite(v)) return String(v);
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(Math.abs(v) < 1 ? 3 : 2);
}
