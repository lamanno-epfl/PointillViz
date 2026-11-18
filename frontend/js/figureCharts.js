// PointillViz — the assistant's NON-spatial interactive figures: heatmap,
// dot plot, bar chart and scatter chart (volcano / ranked list).
//
// Called by INTERACTIVE_FIGURE.mount() (interactiveFigure.js) for every
// figure type that is not a spatial point cloud, with a spec that
// backend/figure_schema.py validated at save AND publish time. Each chart
// mirrors one of the app's own plots — the Colocalization / Niche
// Enrichment heatmaps, the Marker dot plot, Cell-Type Distribution, the DE
// volcano — and wires its elements to the Cell View through FIGURE_LINKS
// (figureLinks.js), the one place that touches the viewer.
//
// Same security discipline as interactiveFigure.js: the charts are built
// with createElementNS + setAttribute from validated numbers, and every
// model-authored string (title, labels, tooltip) is written with
// .textContent — no innerHTML, no eval, no string-built handler, no fetch.
const FIGURE_CHARTS = {
  SVGNS: "http://www.w3.org/2000/svg",
  _clipSeq: 0,
  //: A cell with no value: visibly "nothing here", never a colormap end.
  MISSING_FILL: "rgba(120, 124, 136, 0.18)",
  DEFAULT_FILL: "#7f8aa3",

  // ---- colour (shared with interactiveFigure.js) ----------------------------

  /** [r,g,b] for t in [0,1] on one of the app's colormaps. "icefire" is
   * colors.js's diverging map; every other id is a GENE_CMAP table. */
  cmapColor(id, t) {
    const u = Math.max(0, Math.min(1, t));
    if (id === "icefire" && typeof icefire === "function") return icefire(u);
    if (typeof GENE_CMAP !== "undefined") return GENE_CMAP.color(u, id);
    return [136, 136, 136];
  },

  cmapCss(id) {
    if (id === "icefire" && typeof ICEFIRE_CSS !== "undefined") return ICEFIRE_CSS;
    return (typeof GENE_CMAP !== "undefined") ? GENE_CMAP.cssGradient(id) : "#888";
  },

  /** The colour domain: the spec's, or the data's range — symmetric around
   * 0 for the diverging map, so 0 is always its neutral centre. */
  domainOf(values, colormap, domain) {
    if (Array.isArray(domain) && domain.length === 2) return [domain[0], domain[1]];
    let lo = Infinity, hi = -Infinity;
    for (const v of values) {
      if (typeof v === "number" && Number.isFinite(v)) { if (v < lo) lo = v; if (v > hi) hi = v; }
    }
    if (!Number.isFinite(lo)) return [0, 1];
    if (colormap === "icefire") {
      const m = Math.max(Math.abs(lo), Math.abs(hi)) || 1;
      return [-m, m];
    }
    return lo === hi ? [lo - 0.5, hi + 0.5] : [lo, hi];
  },

  _rgb(c) { return `rgb(${c[0] | 0},${c[1] | 0},${c[2] | 0})`; },

  _fmt(v) {
    if (typeof v !== "number" || !Number.isFinite(v)) return v == null ? "—" : String(v);
    if (Number.isInteger(v)) return String(v);
    const a = Math.abs(v);
    if (a !== 0 && (a < 0.001 || a >= 1e5)) return v.toExponential(2);
    // Three significant digits, trailing zeros dropped: -0.4, 1.23, 0.012.
    return String(Number(a < 1 ? v.toPrecision(3) : v.toFixed(2)));
  },

  _el(tag, attrs, text) {
    const e = document.createElementNS(this.SVGNS, tag);
    if (attrs) for (const k of Object.keys(attrs)) e.setAttribute(k, String(attrs[k]));
    if (text != null) e.textContent = String(text);
    return e;
  },

  _labelWidth(labels, perChar, lo, hi) {
    let m = 0;
    for (const l of labels) m = Math.max(m, String(l).length);
    return Math.max(lo, Math.min(hi, Math.round(m * perChar + 12)));
  },

  _niceTicks(lo, hi, count) {
    if (!(hi > lo)) return [lo];
    const step0 = (hi - lo) / Math.max(1, count);
    const mag = Math.pow(10, Math.floor(Math.log10(step0)));
    const step = [1, 2, 5, 10].map(m => m * mag).find(s => s >= step0) || step0;
    const out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) {
      out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
    }
    return out;
  },

  // ---- the link UI every figure type shares ------------------------------------

  /** The chip that says whether a figure is linked to the Cell View, its
   * "Clear highlight" button, the note line for refusals, and the status
   * check that drives all three — ONE implementation for spatial figures
   * (interactiveFigure.js) and charts (render() below). `hint` is the chip's
   * tooltip while linked. */
  linkUi(container, spec, hint) {
    const chip = document.createElement("span");
    chip.className = "asst-figure-link-chip";
    chip.hidden = true;
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "btn-mini asst-figure-clear";
    clearBtn.textContent = "Clear highlight";
    clearBtn.hidden = true;
    const note = document.createElement("div");
    note.className = "asst-figure-note";
    note.hidden = true;
    const showNote = (text) => { note.textContent = text || ""; note.hidden = !text; };
    const refresh = () => {
      if (typeof FIGURE_LINKS === "undefined") return { ok: false };
      const st = FIGURE_LINKS.status(spec);
      chip.hidden = !st.linked;
      chip.classList.toggle("is-live", !!st.ok);
      chip.textContent = st.ok ? "Linked to Cell View" : "Not linked";
      chip.title = st.ok ? hint : (st.reason || "");
      container.classList.toggle("is-linked", !!st.ok);
      return st;
    };
    return { chip, clearBtn, note, showNote, refresh };
  },

  // ---- shell ------------------------------------------------------------------

  /** Render one chart into `container` (already emptied). `ctx` carries
   * {sessionId, fileRef} for a chart that loads a run-directory file (an
   * image_map's PNG). Returns {destroy()} — called by
   * INTERACTIVE_FIGURE.unmount(). */
  render(container, spec, ctx) {
    const owner = (typeof FIGURE_LINKS !== "undefined") ? FIGURE_LINKS.newOwner() : "fig";
    container.classList.add("asst-figure-interactive", "asst-chart");
    container.dataset.figureType = spec.type;

    const toolbar = document.createElement("div");
    toolbar.className = "asst-figure-toolbar";
    if (spec.title) {
      const h = document.createElement("div");
      h.className = "asst-figure-title";
      h.textContent = spec.title;
      toolbar.appendChild(h);
    }
    let layerSelect = null;
    if (spec.type === "scatter_chart" && (spec.color_layers || []).length > 1) {
      layerSelect = document.createElement("select");
      layerSelect.className = "input asst-figure-layer-select";
      layerSelect.setAttribute("aria-label", "Colour by");
      for (const layer of spec.color_layers) {
        const opt = document.createElement("option");
        opt.value = layer.id;
        opt.textContent = layer.label || layer.id;
        layerSelect.appendChild(opt);
      }
      layerSelect.value = spec.default_layer || spec.color_layers[0].id;
      toolbar.appendChild(layerSelect);
    }
    const ui = this.linkUi(container, spec,
      "Hover to preview cells, click to pin them in the Cell View.");
    const { chip, clearBtn, note, showNote } = ui;
    const refreshStatus = ui.refresh;
    const zoomBtn = document.createElement("button");
    zoomBtn.type = "button";
    zoomBtn.className = "btn-mini asst-figure-zoom-reset";
    zoomBtn.textContent = "Reset zoom";
    zoomBtn.hidden = true;
    toolbar.append(chip, zoomBtn, clearBtn);

    const scroll = document.createElement("div");
    scroll.className = "asst-chart-scroll";
    const tooltip = document.createElement("div");
    tooltip.className = "asst-figure-tooltip";
    tooltip.hidden = true;
    const legendHost = document.createElement("div");
    legendHost.className = "asst-figure-legend-host";
    container.append(toolbar, scroll, legendHost, note, tooltip);

    //: element id -> {links, tip, key}. Element ids are the `data-el`
    //: attribute of the SVG node the pointer/keyboard lands on.
    const elements = new Map();
    const state = { width: 0, activeLayer: layerSelect ? layerSelect.value
      : (spec.default_layer || null), svg: null, ctx: ctx || {},
      //: Zoom per plot frame (key -> {x: [lo, hi], y: [lo, hi]}) and the
      //: frames the last draw laid out — numeric axes only.
      zoom: {}, frames: [] };

    const markPinned = (key) => {
      if (!state.svg) return;
      state.svg.querySelectorAll(".is-pinned").forEach(n => {
        n.classList.remove("is-pinned");
        if (n.hasAttribute("aria-pressed")) n.setAttribute("aria-pressed", "false");
      });
      if (key) {
        state.svg.querySelectorAll("[data-el]").forEach(n => {
          if (n.getAttribute("data-el") === key) {
            n.classList.add("is-pinned");
            if (n.hasAttribute("aria-pressed")) n.setAttribute("aria-pressed", "true");
          }
        });
      }
      clearBtn.hidden = !key;
    };

    const draw = () => {
      const w = Math.max(280, Math.round(container.clientWidth) || 560);
      state.width = w;
      elements.clear();
      state.frames = [];
      scroll.textContent = "";
      legendHost.textContent = "";
      const drawFn = this[`_draw_${spec.type}`];
      if (typeof drawFn !== "function") {
        showNote("This figure type is not available in this build.");
        return;
      }
      const svg = drawFn.call(this, spec, w, elements, legendHost, state);
      state.svg = svg;
      scroll.appendChild(svg);
      markPinned(typeof FIGURE_LINKS !== "undefined" ? FIGURE_LINKS.pinnedKey(owner) : null);
      zoomBtn.hidden = !Object.keys(state.zoom).length;
      if (state.frames.length) {
        container.classList.add("is-zoomable");
        container.title = "Pinch or Ctrl/⌘ + scroll to zoom, drag to pan, double-click to reset.";
      }
    };

    // ---- zoom & pan (numeric frames only) -----------------------------------
    // The wheel alone keeps scrolling the notebook; only a pinch (which the
    // browser reports as ctrl+wheel) or Ctrl/⌘ + wheel zooms. A drag on the
    // background pans, moving the marks while dragging and redrawing once on
    // release, so even a 20,000-point volcano pans smoothly.
    const svgPoint = (ev) => {
      if (!state.svg) return null;
      const svgEl = state.svg.tagName === "svg" ? state.svg : state.svg.querySelector("svg");
      if (!svgEl) return null;
      const r = svgEl.getBoundingClientRect();
      return { x: ev.clientX - r.left, y: ev.clientY - r.top };
    };
    const frameAt = (pt) => pt && state.frames.find(f =>
      pt.x >= f.plot.x0 && pt.x <= f.plot.x1 && pt.y >= f.plot.y0 && pt.y <= f.plot.y1);
    const toT = (ax, v) => ax.kind === "log" ? Math.log10(v) : v;
    const fromT = (ax, t) => ax.kind === "log" ? Math.pow(10, t) : t;
    const dataAt = (f, pt) => ({
      x: fromT(f.x, toT(f.x, f.x.lo) + (pt.x - f.plot.x0) / (f.plot.x1 - f.plot.x0)
             * (toT(f.x, f.x.hi) - toT(f.x, f.x.lo))),
      y: fromT(f.y, toT(f.y, f.y.hi) - (pt.y - f.plot.y0) / (f.plot.y1 - f.plot.y0)
             * (toT(f.y, f.y.hi) - toT(f.y, f.y.lo))),
    });
    const scaleAround = (ax, c, k) => {
      const tc = toT(ax, c), lo = toT(ax, ax.lo), hi = toT(ax, ax.hi);
      return [fromT(ax, tc + (lo - tc) * k), fromT(ax, tc + (hi - tc) * k)];
    };
    const zoomFrame = (f, pt, k) => {
      const c = dataAt(f, pt);
      state.zoom[f.key] = {
        x: f.x.kind === "band" ? null : scaleAround(f.x, c.x, k),
        y: f.y.kind === "band" ? null : scaleAround(f.y, c.y, k),
      };
      draw();
    };
    const onWheel = (ev) => {
      if (!(ev.ctrlKey || ev.metaKey)) return;          // plain wheel scrolls the page
      const f = frameAt(svgPoint(ev));
      if (!f) return;
      ev.preventDefault();
      zoomFrame(f, svgPoint(ev), Math.exp(Math.max(-0.5, Math.min(0.5, ev.deltaY * 0.01))));
    };
    let drag = null;
    const onDown = (ev) => {
      if (ev.button !== 0 || (ev.target.closest && ev.target.closest("[data-el]"))) return;
      const pt = svgPoint(ev);
      const f = frameAt(pt);
      if (!f) return;
      drag = { f, start: pt, dx: 0, dy: 0, id: ev.pointerId };
    };
    const onDragMove = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const pt = svgPoint(ev);
      drag.dx = pt.x - drag.start.x;
      drag.dy = pt.y - drag.start.y;
      if (Math.hypot(drag.dx, drag.dy) > 3 && drag.f.marks) {
        drag.f.marks.setAttribute("transform", `translate(${drag.dx} ${drag.dy})`);
      }
    };
    const onUp = (ev) => {
      if (!drag || ev.pointerId !== drag.id) return;
      const d = drag;
      drag = null;
      if (Math.hypot(d.dx, d.dy) <= 3) return;
      const shift = (ax, px, span, sign) => {
        if (ax.kind === "band") return null;
        const dt = sign * px / span * (toT(ax, ax.hi) - toT(ax, ax.lo));
        return [fromT(ax, toT(ax, ax.lo) - dt), fromT(ax, toT(ax, ax.hi) - dt)];
      };
      state.zoom[d.f.key] = {
        x: shift(d.f.x, d.dx, d.f.plot.x1 - d.f.plot.x0, 1),
        y: shift(d.f.y, d.dy, d.f.plot.y1 - d.f.plot.y0, -1),
      };
      draw();
    };
    const onDbl = (ev) => {
      const f = frameAt(svgPoint(ev));
      if (!f || !state.zoom[f.key]) return;
      delete state.zoom[f.key];
      draw();
    };

    const target = (ev) => {
      const t = ev.target && ev.target.closest ? ev.target.closest("[data-el]") : null;
      return t ? { node: t, el: elements.get(t.getAttribute("data-el")) } : null;
    };
    const placeTip = (ev, text) => {
      tooltip.textContent = text;
      tooltip.hidden = false;
      const box = container.getBoundingClientRect();
      let x = ev.clientX - box.left + 12, y = ev.clientY - box.top + 12;
      const tw = tooltip.offsetWidth || 0;
      if (x + tw > box.width) x = Math.max(4, ev.clientX - box.left - tw - 12);
      tooltip.style.left = `${x}px`;
      tooltip.style.top = `${y}px`;
    };
    const onOver = (ev) => {
      const hit = target(ev);
      if (!hit || !hit.el) return;
      if (hit.el.tip) placeTip(ev, hit.el.tip);
      if (hit.el.links && hit.el.links.some(Boolean) && typeof FIGURE_LINKS !== "undefined") {
        FIGURE_LINKS.hover(owner, spec, hit.el.links);
      }
    };
    const onMove = (ev) => {
      const hit = target(ev);
      if (hit && hit.el && hit.el.tip && !tooltip.hidden) placeTip(ev, hit.el.tip);
    };
    const onOut = (ev) => {
      const hit = target(ev);
      if (!hit) return;
      const to = ev.relatedTarget && ev.relatedTarget.closest
        ? ev.relatedTarget.closest("[data-el]") : null;
      if (to === hit.node) return;
      tooltip.hidden = true;
      if (typeof FIGURE_LINKS !== "undefined") FIGURE_LINKS.endPreview(owner);
    };
    const activate = async (hit) => {
      if (!hit || !hit.el || !hit.el.links || !hit.el.links.some(Boolean)) return;
      if (typeof FIGURE_LINKS === "undefined") return;
      const st = refreshStatus();
      if (!st.ok) { showNote(st.reason); return; }
      const r = await FIGURE_LINKS.activate(owner, spec, hit.el.links, hit.el.key);
      showNote(r && r.error ? r.error : "");
      markPinned(FIGURE_LINKS.pinnedKey(owner));
    };
    const onClick = (ev) => { activate(target(ev)); };
    const onKey = (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      const hit = target(ev);
      if (!hit || !hit.el) return;
      ev.preventDefault();
      activate(hit);
    };
    scroll.addEventListener("pointerover", onOver);
    scroll.addEventListener("pointermove", onMove);
    scroll.addEventListener("pointerout", onOut);
    scroll.addEventListener("click", onClick);
    scroll.addEventListener("keydown", onKey);
    scroll.addEventListener("wheel", onWheel, { passive: false });
    scroll.addEventListener("pointerdown", onDown);
    window.addEventListener("pointermove", onDragMove);
    window.addEventListener("pointerup", onUp);
    scroll.addEventListener("dblclick", onDbl);
    zoomBtn.addEventListener("click", () => { state.zoom = {}; draw(); });
    container.addEventListener("pointerenter", refreshStatus);
    clearBtn.addEventListener("click", () => {
      if (typeof FIGURE_LINKS !== "undefined") FIGURE_LINKS.release(owner);
      markPinned(null);
    });
    if (layerSelect) {
      layerSelect.addEventListener("change", () => { state.activeLayer = layerSelect.value; draw(); });
    }
    if (typeof FIGURE_LINKS !== "undefined") FIGURE_LINKS.subscribe(owner, markPinned);

    refreshStatus();
    draw();

    let resizeObserver = null;
    if (typeof ResizeObserver !== "undefined") {
      let queued = false;
      resizeObserver = new ResizeObserver(() => {
        if (queued) return;
        queued = true;
        requestAnimationFrame(() => {
          queued = false;
          if (!container.isConnected) return;
          const w = Math.max(280, Math.round(container.clientWidth) || 560);
          if (Math.abs(w - state.width) > 8) draw();
        });
      });
      resizeObserver.observe(container);
    }

    return {
      owner,
      elements,
      destroy() {
        if (resizeObserver) { try { resizeObserver.disconnect(); } catch (e) {} }
        window.removeEventListener("pointermove", onDragMove);
        window.removeEventListener("pointerup", onUp);
        if (typeof FIGURE_LINKS !== "undefined") FIGURE_LINKS.unsubscribe(owner);
      },
    };
  },

  _linkClass(link) { return link ? " is-link" : ""; },

  _makeInteractive(node, id, label) {
    node.setAttribute("data-el", id);
    node.setAttribute("tabindex", "0");
    node.setAttribute("role", "button");
    node.setAttribute("aria-pressed", "false");
    if (label) node.setAttribute("aria-label", label);
  },

  _colorbar(host, colormap, lo, hi, label) {
    const wrap = document.createElement("div");
    wrap.className = "asst-figure-legend";
    if (label) {
      const t = document.createElement("span");
      t.className = "asst-figure-legend-title";
      t.textContent = label;
      wrap.appendChild(t);
    }
    const col = document.createElement("div");
    col.className = "asst-figure-colorbar-wrap";
    const bar = document.createElement("div");
    bar.className = "asst-figure-colorbar";
    bar.style.background = this.cmapCss(colormap);
    const range = document.createElement("div");
    range.className = "asst-figure-colorbar-range";
    const a = document.createElement("span"); a.textContent = this._fmt(lo);
    const b = document.createElement("span"); b.textContent = this._fmt(hi);
    range.append(a, b);
    col.append(bar, range);
    wrap.appendChild(col);
    host.appendChild(wrap);
  },

  // ---- heatmap ----------------------------------------------------------------
  // Rows x columns, like the Colocalization / Niche Enrichment heatmaps: a
  // row or column label stands for its link's cells, and a CELL for the
  // union of its row's and column's — the Colocalization heatmap's
  // "flash both cell types" gesture.

  _grid(spec, width) {
    const R = spec.rows.length, C = spec.columns.length;
    const labelW = this._labelWidth(spec.rows, 6.6, 40, 200);
    const topH = this._labelWidth(spec.columns, 5.2, 30, 150);
    const cell = Math.max(12, Math.min(44, Math.floor((width - labelW - 16) / C)));
    const ch = Math.max(12, Math.min(30, cell));
    return { R, C, labelW, topH, cell, ch,
             w: labelW + C * cell + 16, h: topH + R * ch + 8 };
  },

  _gridLabels(svg, spec, g, elements) {
    const rl = spec.row_links || [], cl = spec.column_links || [];
    spec.rows.forEach((label, r) => {
      const t = this._el("text", {
        x: g.labelW - 6, y: g.topH + r * g.ch + g.ch / 2,
        "text-anchor": "end", "dominant-baseline": "central",
        class: `asst-chart-label${this._linkClass(rl[r])}`,
      }, label);
      if (rl[r]) {
        this._makeInteractive(t, `row:${r}`, label);
        elements.set(`row:${r}`, { links: [rl[r]], key: `row:${r}`, tip: label });
      }
      svg.appendChild(t);
    });
    spec.columns.forEach((label, c) => {
      const x = g.labelW + c * g.cell + g.cell / 2, y = g.topH - 6;
      const t = this._el("text", {
        x, y, transform: `rotate(-50 ${x} ${y})`, "text-anchor": "start",
        class: `asst-chart-label${this._linkClass(cl[c])}`,
      }, label);
      if (cl[c]) {
        this._makeInteractive(t, `col:${c}`, label);
        elements.set(`col:${c}`, { links: [cl[c]], key: `col:${c}`, tip: label });
      }
      svg.appendChild(t);
    });
  },

  _draw_heatmap(spec, width, elements, legendHost) {
    const g = this._grid(spec, width);
    const svg = this._el("svg", { width: g.w, height: g.h, class: "asst-chart-svg",
                                  role: "img", "aria-label": spec.title || "Heatmap" });
    const flat = [].concat(...spec.values);
    const [lo, hi] = this.domainOf(flat, spec.colormap, spec.domain);
    const span = (hi - lo) || 1;
    const rl = spec.row_links || [], cl = spec.column_links || [];
    const vlabel = spec.value_label || "value";
    for (let r = 0; r < g.R; r++) {
      for (let c = 0; c < g.C; c++) {
        const v = spec.values[r][c];
        const fill = (v == null) ? this.MISSING_FILL
          : this._rgb(this.cmapColor(spec.colormap, (v - lo) / span));
        const rect = this._el("rect", {
          x: g.labelW + c * g.cell + 0.5, y: g.topH + r * g.ch + 0.5,
          width: g.cell - 1, height: g.ch - 1, fill, class: "asst-chart-cell",
        });
        const links = [rl[r], cl[c]].filter(Boolean);
        const id = `cell:${r}:${c}`;
        rect.setAttribute("data-el", id);
        elements.set(id, { links, key: id,
          tip: `${spec.rows[r]} × ${spec.columns[c]}\n${vlabel}: ${this._fmt(v)}` });
        if (links.length) rect.classList.add("is-link");
        svg.appendChild(rect);
        if (spec.show_values && v != null && g.cell >= 26 && g.ch >= 16) {
          const rgb = this.cmapColor(spec.colormap, (v - lo) / span);
          const dark = (rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114) > 150;
          svg.appendChild(this._el("text", {
            x: g.labelW + c * g.cell + g.cell / 2, y: g.topH + r * g.ch + g.ch / 2,
            "text-anchor": "middle", "dominant-baseline": "central",
            class: `asst-chart-value${dark ? " on-light" : ""}`, "pointer-events": "none",
          }, this._fmt(v)));
        }
      }
    }
    this._gridLabels(svg, spec, g, elements);
    this._colorbar(legendHost, spec.colormap, lo, hi, spec.value_label);
    return svg;
  },

  // ---- dot plot -----------------------------------------------------------------
  // The Marker dot plot: colour = mean, size = fraction. Typically rows are
  // cell types and columns genes, so a dot is "this gene in this type": a
  // click pins the type's cells AND paints the gene.

  _draw_dot_plot(spec, width, elements, legendHost) {
    const g = this._grid(spec, width);
    g.ch = g.cell = Math.max(14, Math.min(34, g.cell));
    g.w = g.labelW + g.C * g.cell + 16;
    g.h = g.topH + g.R * g.ch + 8;
    const svg = this._el("svg", { width: g.w, height: g.h, class: "asst-chart-svg",
                                  role: "img", "aria-label": spec.title || "Dot plot" });
    const flat = [].concat(...spec.color_values);
    const [lo, hi] = this.domainOf(flat, spec.colormap, spec.domain);
    const span = (hi - lo) || 1;
    const rl = spec.row_links || [], cl = spec.column_links || [];
    const rMax = g.cell * 0.46;
    for (let r = 0; r < g.R; r++) {
      svg.appendChild(this._el("line", {
        x1: g.labelW, x2: g.labelW + g.C * g.cell,
        y1: g.topH + r * g.ch + g.ch / 2, y2: g.topH + r * g.ch + g.ch / 2,
        class: "asst-chart-gridline",
      }));
      for (let c = 0; c < g.C; c++) {
        const v = spec.color_values[r][c], s = spec.size_values[r][c];
        const id = `cell:${r}:${c}`;
        const links = [rl[r], cl[c]].filter(Boolean);
        const cx = g.labelW + c * g.cell + g.cell / 2, cy = g.topH + r * g.ch + g.ch / 2;
        // An invisible full-cell target, so a tiny dot is still clickable.
        const hit = this._el("rect", { x: cx - g.cell / 2, y: cy - g.ch / 2,
          width: g.cell, height: g.ch, class: "asst-chart-hit", "data-el": id });
        const radius = (s == null || s <= 0) ? 0 : Math.max(1.5, Math.sqrt(s) * rMax);
        const fill = (v == null) ? this.MISSING_FILL
          : this._rgb(this.cmapColor(spec.colormap, (v - lo) / span));
        const dot = this._el("circle", { cx, cy, r: radius, fill,
          class: `asst-chart-dot${links.length ? " is-link" : ""}`, "data-el": id });
        elements.set(id, { links, key: id,
          tip: `${spec.rows[r]} × ${spec.columns[c]}\n${spec.color_label || "colour"}: ` +
               `${this._fmt(v)}\n${spec.size_label || "size"}: ${this._fmt(s)}` });
        svg.append(hit, dot);
      }
    }
    this._gridLabels(svg, spec, g, elements);
    this._colorbar(legendHost, spec.colormap, lo, hi, spec.color_label);
    const sizes = document.createElement("div");
    sizes.className = "asst-figure-legend asst-figure-size-legend";
    const t = document.createElement("span");
    t.className = "asst-figure-legend-title";
    t.textContent = spec.size_label || "Size";
    sizes.appendChild(t);
    for (const f of [0.25, 0.5, 1]) {
      const item = document.createElement("span");
      item.className = "asst-figure-legend-item";
      const d = document.createElement("i");
      d.className = "asst-figure-size-dot";
      const px = Math.max(3, Math.round(Math.sqrt(f) * 14));
      d.style.width = d.style.height = `${px}px`;
      const l = document.createElement("span");
      l.textContent = `${Math.round(f * 100)}%`;
      item.append(d, l);
      sizes.appendChild(item);
    }
    legendHost.appendChild(sizes);
    return svg;
  },

  // ---- bar chart ------------------------------------------------------------------
  // Cell-Type Distribution / Communities: hover previews a bar's cells,
  // click pins them.

  _draw_bar_chart(spec, width, elements) {
    const b = spec.bars;
    const n = b.labels.length;
    const vals = b.values.map(v => (typeof v === "number" ? v : 0));
    const lo = Math.min(0, ...vals), hi = Math.max(0, ...vals);
    const span = (hi - lo) || 1;
    const links = b.links || [];
    const colorOf = (i) => (b.colors && b.colors[i]) || null;
    const vlabel = spec.value_label || "value";
    if (spec.orientation === "vertical") {
      const left = 46, bottom = this._labelWidth(b.labels, 5.2, 24, 120), top = 10;
      const bw = Math.max(8, Math.min(48, Math.floor((width - left - 12) / n)));
      const plotH = 200;
      const w = left + n * bw + 12, h = top + plotH + bottom;
      const svg = this._el("svg", { width: w, height: h, class: "asst-chart-svg",
                                    role: "img", "aria-label": spec.title || "Bar chart" });
      const y = (v) => top + plotH - ((v - lo) / span) * plotH;
      for (const tk of this._niceTicks(lo, hi, 4)) {
        svg.appendChild(this._el("line", { x1: left, x2: left + n * bw, y1: y(tk), y2: y(tk),
                                           class: "asst-chart-gridline" }));
        svg.appendChild(this._el("text", { x: left - 6, y: y(tk), "text-anchor": "end",
          "dominant-baseline": "central", class: "asst-chart-tick" }, this._fmt(tk)));
      }
      b.labels.forEach((label, i) => {
        const v = b.values[i];
        const y0 = y(0), y1 = y(typeof v === "number" ? v : 0);
        const rect = this._el("rect", { x: left + i * bw + 1, y: Math.min(y0, y1),
          width: bw - 2, height: Math.max(1, Math.abs(y1 - y0)),
          class: `asst-chart-bar${this._linkClass(links[i])}` });
        if (colorOf(i)) rect.setAttribute("fill", colorOf(i));
        const id = `bar:${i}`;
        if (links[i]) this._makeInteractive(rect, id, `${label}: ${this._fmt(v)}`);
        else rect.setAttribute("data-el", id);
        elements.set(id, { links: links[i] ? [links[i]] : [], key: id,
                           tip: `${label}\n${vlabel}: ${this._fmt(v)}` });
        const x = left + i * bw + bw / 2, ly = top + plotH + 6;
        svg.append(rect, this._el("text", { x, y: ly, transform: `rotate(50 ${x} ${ly})`,
          "text-anchor": "start", class: "asst-chart-label" }, label));
      });
      return svg;
    }
    const labelW = this._labelWidth(b.labels, 6.6, 40, 220);
    const valueW = 64, rowH = 18, gap = 4, top = 4;
    const plotW = Math.max(80, width - labelW - valueW - 16);
    const x = (v) => labelW + ((v - lo) / span) * plotW;
    const h = top + n * (rowH + gap) + 4;
    const svg = this._el("svg", { width: labelW + plotW + valueW + 8, height: h,
      class: "asst-chart-svg", role: "img", "aria-label": spec.title || "Bar chart" });
    b.labels.forEach((label, i) => {
      const v = b.values[i];
      const yy = top + i * (rowH + gap);
      const x0 = x(0), x1 = x(typeof v === "number" ? v : 0);
      const id = `bar:${i}`;
      const row = this._el("g", { class: `asst-chart-barrow${this._linkClass(links[i])}` });
      if (links[i]) this._makeInteractive(row, id, `${label}: ${this._fmt(v)}`);
      else row.setAttribute("data-el", id);
      row.appendChild(this._el("rect", { x: 0, y: yy - gap / 2, width: labelW + plotW + valueW,
        height: rowH + gap, class: "asst-chart-rowhit" }));
      row.appendChild(this._el("text", { x: labelW - 6, y: yy + rowH / 2, "text-anchor": "end",
        "dominant-baseline": "central", class: "asst-chart-label" }, label));
      const rect = this._el("rect", { x: Math.min(x0, x1), y: yy, height: rowH,
        width: Math.max(1, Math.abs(x1 - x0)), class: "asst-chart-bar" });
      if (colorOf(i)) rect.setAttribute("fill", colorOf(i));
      row.appendChild(rect);
      row.appendChild(this._el("text", { x: labelW + plotW + 6, y: yy + rowH / 2,
        "dominant-baseline": "central", class: "asst-chart-tick" }, this._fmt(v)));
      elements.set(id, { links: links[i] ? [links[i]] : [], key: id,
                         tip: `${label}\n${vlabel}: ${this._fmt(v)}` });
      svg.appendChild(row);
    });
    return svg;
  },

  // ---- scatter chart (non-spatial) ---------------------------------------------------
  // A volcano / ranked list / MA plot: each point is labelled, and a linked
  // point acts like the DE volcano's — a gene link paints that gene.

  _draw_scatter_chart(spec, width, elements, legendHost, state) {
    const xs = spec.points.x, ys = spec.points.y, n = spec.points.n;
    const m = { l: 56, r: 14, t: 10, b: 42 };
    const plotW = width - m.l - m.r, plotH = Math.round(Math.min(420, width * 0.6));
    const pad = (lo, hi) => { const d = (hi - lo) || 1; return [lo - d * 0.04, hi + d * 0.04]; };
    const zoom = state && state.zoom && state.zoom.main;
    const [x0, x1] = zoom ? zoom.x : pad(Math.min(...xs), Math.max(...xs));
    const [y0, y1] = zoom ? zoom.y : pad(Math.min(...ys), Math.max(...ys));
    const X = (v) => m.l + ((v - x0) / (x1 - x0)) * plotW;
    const Y = (v) => m.t + plotH - ((v - y0) / (y1 - y0)) * plotH;
    const svg = this._el("svg", { width, height: m.t + plotH + m.b, class: "asst-chart-svg",
                                  role: "img", "aria-label": spec.title || "Scatter chart" });
    for (const t of this._niceTicks(x0, x1, 6)) {
      svg.appendChild(this._el("line", { x1: X(t), x2: X(t), y1: m.t, y2: m.t + plotH,
                                         class: "asst-chart-gridline" }));
      svg.appendChild(this._el("text", { x: X(t), y: m.t + plotH + 14, "text-anchor": "middle",
                                         class: "asst-chart-tick" }, this._fmt(t)));
    }
    for (const t of this._niceTicks(y0, y1, 5)) {
      svg.appendChild(this._el("line", { x1: m.l, x2: m.l + plotW, y1: Y(t), y2: Y(t),
                                         class: "asst-chart-gridline" }));
      svg.appendChild(this._el("text", { x: m.l - 6, y: Y(t), "text-anchor": "end",
        "dominant-baseline": "central", class: "asst-chart-tick" }, this._fmt(t)));
    }
    if (spec.x_label) svg.appendChild(this._el("text", { x: m.l + plotW / 2,
      y: m.t + plotH + 34, "text-anchor": "middle", class: "asst-chart-axis" }, spec.x_label));
    if (spec.y_label) {
      const yx = 14, yy = m.t + plotH / 2;
      svg.appendChild(this._el("text", { x: yx, y: yy, transform: `rotate(-90 ${yx} ${yy})`,
        "text-anchor": "middle", class: "asst-chart-axis" }, spec.y_label));
    }
    const layer = (spec.color_layers || []).find(l => l.id === state.activeLayer)
      || (spec.color_layers || [])[0] || null;
    let colorOf = () => this.DEFAULT_FILL;
    if (layer && layer.kind === "categorical") {
      const pal = (typeof paletteForN === "function") ? paletteForN(layer.categories.length) : [];
      const map = new Map(layer.categories.map((c, i) =>
        [c, (layer.colors && layer.colors[c]) || pal[i] || this.DEFAULT_FILL]));
      colorOf = (p) => layer.values[p] == null ? this.MISSING_FILL : map.get(layer.values[p]);
      const lg = document.createElement("div");
      lg.className = "asst-figure-legend";
      layer.categories.forEach(c => {
        const item = document.createElement("span");
        item.className = "asst-figure-legend-item";
        const sw = document.createElement("i");
        sw.className = "asst-figure-legend-swatch";
        sw.style.background = map.get(c);
        const l = document.createElement("span");
        l.textContent = c;
        item.append(sw, l);
        lg.appendChild(item);
      });
      legendHost.appendChild(lg);
    } else if (layer) {
      const [lo, hi] = this.domainOf(layer.values, layer.colormap, layer.domain);
      const span = (hi - lo) || 1;
      colorOf = (p) => (typeof layer.values[p] === "number")
        ? this._rgb(this.cmapColor(layer.colormap, (layer.values[p] - lo) / span))
        : this.MISSING_FILL;
      this._colorbar(legendHost, layer.colormap, lo, hi, layer.label);
    }
    const links = spec.links || [];
    const labels = spec.labels || [];
    // Linked points drawn last, so they sit on top of the unlinked cloud.
    // Points are clipped to the plot, so a zoomed-in view does not spill.
    const clipId = `asst-sclip-${++FIGURE_CHARTS._clipSeq}`;
    const defs = this._el("defs");
    const cp = this._el("clipPath", { id: clipId });
    cp.appendChild(this._el("rect", { x: m.l, y: m.t, width: plotW, height: plotH }));
    defs.appendChild(cp);
    svg.appendChild(defs);
    // Clip on the OUTER group, translate the inner one while panning — so the
    // window stays put and only the points move.
    const clipG = this._el("g", { "clip-path": `url(#${clipId})` });
    const marks = this._el("g");
    clipG.appendChild(marks);
    svg.appendChild(clipG);
    if (state && state.frames) {
      state.frames.push({ key: "main", marks,
        plot: { x0: m.l, x1: m.l + plotW, y0: m.t, y1: m.t + plotH },
        x: { kind: "linear", lo: x0, hi: x1 }, y: { kind: "linear", lo: y0, hi: y1 } });
    }
    const order = Array.from({ length: n }, (_, i) => i)
      .sort((a, b) => (links[a] ? 1 : 0) - (links[b] ? 1 : 0));
    for (const p of order) {
      const id = `pt:${p}`;
      const dot = this._el("circle", { cx: X(xs[p]), cy: Y(ys[p]), r: links[p] ? 3.6 : 2.6,
        fill: colorOf(p), class: `asst-chart-point${this._linkClass(links[p])}`, "data-el": id });
      const lines = [];
      if (labels[p]) lines.push(labels[p]);
      lines.push(`${spec.x_label || "x"}: ${this._fmt(xs[p])}`,
                 `${spec.y_label || "y"}: ${this._fmt(ys[p])}`);
      if (layer) lines.push(`${layer.label || layer.id}: ${this._fmt(layer.values[p])}`);
      elements.set(id, { links: links[p] ? [links[p]] : [], key: id, tip: lines.join("\n") });
      marks.appendChild(dot);
    }
    return svg;
  },
};
