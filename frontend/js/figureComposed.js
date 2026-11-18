// PointillViz — `composed_chart`: any plot, composed from marks.
//
// The fixed chart types (figureCharts.js) mirror plots the app already has.
// This draws the ones it does not: a histogram, a line along a gradient, a
// box plot, stacked or dodged bars, a ribbon, small multiples — built by the
// model from eight marks (point, line, area, bar, rect, text, rule,
// errorbar) on linear, log or band axes. backend/figure_schema.py validated
// every number, label and link before this runs.
//
// It plugs into FIGURE_CHARTS.render() as one more `_draw_<type>`, so it
// inherits everything the other charts have: the toolbar and link chip, the
// tooltip, hover-preview / click-pin through FIGURE_LINKS, keyboard
// activation, pinned marks, resize. Every datum (or line series, or legend
// entry) with a link behaves exactly like a bar of the app's own plots.
//
// Same discipline as the other renderers: SVG via createElementNS, every
// model string through textContent, no innerHTML / eval / fetch.
(function () {
  if (typeof FIGURE_CHARTS === "undefined") return;

  const PAD = 0.2;                      // band padding, as a fraction of a band

  /** A positional scale: value -> pixel, plus its ticks. */
  function makeScale(FC, axis, values, lo, hi, isY, zoomed) {
    if (axis.scale === "band") {
      const cats = axis.categories, n = cats.length;
      const step = (hi - lo) / n;
      const index = new Map(cats.map((c, i) => [c, i]));
      const pos = (v) => {
        const i = index.get(v);
        if (i == null) return NaN;
        const k = isY ? (n - 1 - i) : i;          // first category at the top
        return lo + step * (k + 0.5);
      };
      return { kind: "band", pos, step, bw: step * (1 - PAD), cats,
               ticks: cats.map(c => ({ v: c, p: pos(c), label: c })) };
    }
    let dlo, dhi;
    if (zoomed) [dlo, dhi] = zoomed;
    else if (axis.domain) [dlo, dhi] = axis.domain;
    else {
      dlo = Infinity; dhi = -Infinity;
      for (const v of values) if (typeof v === "number" && Number.isFinite(v)) {
        if (v < dlo) dlo = v; if (v > dhi) dhi = v;
      }
      if (!Number.isFinite(dlo)) { dlo = axis.scale === "log" ? 1 : 0; dhi = dlo + 1; }
      if (axis.scale === "log") {
        dlo = Math.pow(10, Math.floor(Math.log10(dlo)));
        dhi = Math.pow(10, Math.ceil(Math.log10(dhi)));
        if (dlo === dhi) dhi = dlo * 10;
      } else {
        const d = (dhi - dlo) || Math.abs(dhi) || 1;
        // Pad, but never past a zero baseline the data starts at.
        dlo = dlo === 0 ? 0 : dlo - d * 0.04;
        dhi = dhi + d * 0.04;
      }
    }
    if (axis.scale === "log") {
      const a = Math.log10(dlo), b = Math.log10(dhi);
      if (b - a < 1) {
        // Zoomed inside one decade: linear-looking ticks on the log scale.
        const pos = (v) => (typeof v === "number" && v > 0)
          ? (isY ? hi - (Math.log10(v) - a) / (b - a) * (hi - lo) : lo + (Math.log10(v) - a) / (b - a) * (hi - lo))
          : NaN;
        return { kind: "log", pos, lo: dlo, hi: dhi,
                 ticks: FC._niceTicks(dlo, dhi, 4).filter(v => v > 0).map(v => ({ v, p: pos(v), label: FC._fmt(v) })) };
      }
      const pos = (v) => (typeof v === "number" && v > 0)
        ? (isY ? hi - (Math.log10(v) - a) / (b - a) * (hi - lo) : lo + (Math.log10(v) - a) / (b - a) * (hi - lo))
        : NaN;
      const ticks = [];
      for (let e = Math.ceil(a); e <= Math.floor(b); e++) {
        const v = Math.pow(10, e);
        ticks.push({ v, p: pos(v), label: FC._fmt(v) });
      }
      return { kind: "log", pos, ticks, lo: dlo, hi: dhi };
    }
    const pos = (v) => (typeof v === "number")
      ? (isY ? hi - (v - dlo) / (dhi - dlo) * (hi - lo) : lo + (v - dlo) / (dhi - dlo) * (hi - lo))
      : NaN;
    const ticks = FC._niceTicks(dlo, dhi, isY ? 5 : 6).map(v => ({ v, p: pos(v), label: FC._fmt(v) }));
    return { kind: "linear", pos, ticks, lo: dlo, hi: dhi };
  }

  /** Every value a layer puts on `axis` ("x" | "y"), for the auto domain. */
  function axisValues(layer, axis) {
    const out = [];
    const push = (arr) => { if (arr) for (const v of arr) out.push(v); };
    if (layer.mark === "line" || layer.mark === "area") {
      for (const s of layer.series) {
        push(s[axis]);
        if (axis === "y" && layer.mark === "area") { if (s.y2) push(s.y2); else out.push(0); }
      }
      return out;
    }
    if (layer.mark === "rule") { push(layer[axis]); return out; }
    push(layer[axis]);
    push(layer[axis + "2"]);
    if (layer.mark === "bar") {
      const valueAxis = layer.orientation === "horizontal" ? "x" : "y";
      const catAxis = valueAxis === "y" ? "x" : "y";
      if (axis === valueAxis) { if (layer.base) push(layer.base); else out.push(0); }
      if (axis === catAxis && layer.width) {
        layer[catAxis].forEach((v, i) => {
          const w = Array.isArray(layer.width) ? layer.width[i] : layer.width;
          if (typeof v === "number" && w > 0) out.push(v - w / 2, v + w / 2);
        });
      }
    }
    return out;
  }

  FIGURE_CHARTS._draw_composed_chart = function (spec, width, elements, legendHost, state) {
    const FC = this;
    const C = Math.min(spec.columns || 1, spec.panels.length);
    const gap = 18;
    const pw = Math.floor((width - (C - 1) * gap) / C);
    const ph = Math.max(170, Math.min(380, Math.round(pw * 0.62)));

    // ---- colours: one category -> colour map shared by every layer --------
    const catColor = new Map();
    const explicit = new Map();
    const order = [];
    let nLayers = 0;
    for (const p of spec.panels) for (const l of p.layers) {
      nLayers += (l.series ? l.series.length : 1);
      if (l.color_by && l.color_by.kind === "categorical") {
        for (const c of l.color_by.categories) if (!order.includes(c)) order.push(c);
        for (const [c, hex] of Object.entries(l.color_by.colors || {})) explicit.set(c, hex);
      }
    }
    const catPalette = (typeof paletteForN === "function") ? paletteForN(Math.max(1, order.length)) : [];
    order.forEach((c, i) => catColor.set(c, explicit.get(c) || catPalette[i] || FC.DEFAULT_FILL));
    // Layers and series take the palette AFTER the categories, so a series
    // never wears the same colour as a category in the same legend.
    const layerPalette = (typeof paletteForN === "function")
      ? paletteForN(order.length + Math.max(1, nLayers)).slice(order.length) : [];
    let paletteIdx = 0;
    const nextColor = () => layerPalette[paletteIdx++] || FC.DEFAULT_FILL;

    // ---- legend entries (drawn in the SVG so they share the click path) ---
    const legend = [];                      // {label, color}
    const seen = new Set();
    const addLegend = (label, color) => {
      if (!label || seen.has(label)) return;
      seen.add(label);
      legend.push({ label, color });
    };
    const colorbars = [];
    // Resolve every layer's / series' constant colour once, so legend and
    // marks agree.
    for (const p of spec.panels) for (const l of p.layers) {
      if (l.series) {
        for (const s of l.series) { s._c = s.color || l.color || nextColor(); addLegend(s.name, s._c); }
      } else {
        l._c = l.color || (l.mark === "rule" ? "#9aa0b8" : nextColor());
        if (l.color_by && l.color_by.kind === "categorical") {
          for (const c of l.color_by.categories) addLegend(c, catColor.get(c));
        } else if (l.color_by && l.color_by.kind === "continuous") {
          const [lo, hi] = FC.domainOf(l.color_by.values, l.color_by.colormap, l.color_by.domain);
          l._dom = [lo, hi];
          colorbars.push([l.color_by.colormap, lo, hi, l.color_by.label || l.name]);
        } else if (l.mark !== "rule") addLegend(l.name, l._c);
      }
    }
    const legendLinks = spec.legend_links || {};

    // Legend layout: wrapped rows of swatch + label.
    const legendRows = [];
    {
      let row = [], x = 0;
      for (const e of legend) {
        const w = 18 + Math.min(220, e.label.length * 6.4) + 14;
        if (x + w > width && row.length) { legendRows.push(row); row = []; x = 0; }
        row.push(Object.assign({ x, w }, e)); x += w;
      }
      if (row.length) legendRows.push(row);
    }
    const legendH = legendRows.length ? legendRows.length * 18 + 6 : 0;

    const rows = Math.ceil(spec.panels.length / C);
    const panelTitleH = spec.panels.some(p => p.title) ? 18 : 0;
    const svgH = legendH + rows * (ph + panelTitleH) + (rows - 1) * gap;
    const svg = FC._el("svg", { width, height: svgH, class: "asst-chart-svg asst-composed",
                               role: "img", "aria-label": spec.title || "Chart" });

    legendRows.forEach((row, r) => row.forEach((e, k) => {
      const g = FC._el("g", { class: "asst-composed-legend" });
      const y = r * 18 + 9;
      g.appendChild(FC._el("rect", { x: e.x, y: y - 5, width: 10, height: 10, rx: 2,
                                     fill: e.color || FC.DEFAULT_FILL }));
      g.appendChild(FC._el("text", { x: e.x + 15, y, "dominant-baseline": "central",
                                     class: "asst-chart-label" }, e.label));
      const link = Object.prototype.hasOwnProperty.call(legendLinks, e.label) ? legendLinks[e.label] : null;
      const id = `leg:${r}:${k}`;
      if (link) {
        g.classList.add("is-link");
        g.appendChild(FC._el("rect", { x: e.x - 3, y: y - 8, width: e.w - 6, height: 16,
                                       class: "asst-chart-rowhit" }));
        FC._makeInteractive(g, id, e.label);
        elements.set(id, { links: [link], key: id, tip: e.label });
      }
      svg.appendChild(g);
    }));
    for (const [cmap, lo, hi, label] of colorbars) FC._colorbar(legendHost, cmap, lo, hi, label);

    // ---- panels -------------------------------------------------------------
    spec.panels.forEach((panel, pi) => {
      const col = pi % C, row = Math.floor(pi / C);
      const ox = col * (pw + gap);
      const oy = legendH + row * (ph + panelTitleH + gap) + panelTitleH;
      if (panel.title) {
        svg.appendChild(FC._el("text", { x: ox + pw / 2, y: oy - 6, "text-anchor": "middle",
                                         class: "asst-chart-axis" }, panel.title));
      }
      const yBand = panel.y.scale === "band", xBand = panel.x.scale === "band";
      const left = yBand ? FC._labelWidth(panel.y.categories, 6.2, 40, 160) + (panel.y.label ? 16 : 0)
                         : 48 + (panel.y.label ? 14 : 0);
      const bottom = (xBand ? FC._labelWidth(panel.x.categories, 4.6, 26, 110) : 22) + (panel.x.label ? 16 : 0);
      // A rotated band label runs to the right of its tick: leave room for the
      // LAST one, or "no Cluster" is cut off at the panel edge.
      const lastCat = xBand ? String(panel.x.categories[panel.x.categories.length - 1]) : "";
      const right = xBand ? Math.max(8, Math.min(90, Math.round(lastCat.length * 4.6) - 6)) : 8;
      const plot = { x0: ox + left, x1: ox + pw - right, y0: oy + 6, y1: oy + ph - bottom };
      if (plot.x1 - plot.x0 < 40 || plot.y1 - plot.y0 < 40) return;

      const xv = [], yv = [];
      for (const l of panel.layers) { xv.push(...axisValues(l, "x")); yv.push(...axisValues(l, "y")); }
      const zoom = state && state.zoom ? state.zoom[`p${pi}`] : null;
      const X = makeScale(FC, panel.x, xv, plot.x0, plot.x1, false, zoom && zoom.x);
      const Y = makeScale(FC, panel.y, yv, plot.y0, plot.y1, true, zoom && zoom.y);

      // Axes and grid.
      for (const t of Y.ticks) {
        if (!Number.isFinite(t.p)) continue;
        if (Y.kind !== "band") svg.appendChild(FC._el("line", { x1: plot.x0, x2: plot.x1, y1: t.p, y2: t.p,
                                                               class: "asst-chart-gridline" }));
        svg.appendChild(FC._el("text", { x: plot.x0 - 6, y: t.p, "text-anchor": "end",
          "dominant-baseline": "central", class: Y.kind === "band" ? "asst-chart-label" : "asst-chart-tick" },
          t.label));
      }
      for (const t of X.ticks) {
        if (!Number.isFinite(t.p)) continue;
        if (X.kind !== "band") {
          svg.appendChild(FC._el("line", { x1: t.p, x2: t.p, y1: plot.y0, y2: plot.y1,
                                           class: "asst-chart-gridline" }));
          svg.appendChild(FC._el("text", { x: t.p, y: plot.y1 + 13, "text-anchor": "middle",
                                           class: "asst-chart-tick" }, t.label));
        } else {
          const ty = plot.y1 + 8;
          svg.appendChild(FC._el("text", { x: t.p, y: ty, transform: `rotate(40 ${t.p} ${ty})`,
                                           "text-anchor": "start", class: "asst-chart-label" }, t.label));
        }
      }
      svg.appendChild(FC._el("line", { x1: plot.x0, x2: plot.x1, y1: plot.y1, y2: plot.y1,
                                       class: "asst-chart-axisline" }));
      svg.appendChild(FC._el("line", { x1: plot.x0, x2: plot.x0, y1: plot.y0, y2: plot.y1,
                                       class: "asst-chart-axisline" }));
      if (panel.x.label) svg.appendChild(FC._el("text", { x: (plot.x0 + plot.x1) / 2, y: oy + ph - 3,
        "text-anchor": "middle", class: "asst-chart-axis" }, panel.x.label));
      if (panel.y.label) {
        const lx = ox + 10, ly = (plot.y0 + plot.y1) / 2;
        svg.appendChild(FC._el("text", { x: lx, y: ly, transform: `rotate(-90 ${lx} ${ly})`,
          "text-anchor": "middle", class: "asst-chart-axis" }, panel.y.label));
      }

      // Marks, clipped to the plot area.
      const clipId = `asst-clip-${++FC._clipSeq}`;
      const defs = FC._el("defs");
      const cp = FC._el("clipPath", { id: clipId });
      cp.appendChild(FC._el("rect", { x: plot.x0, y: plot.y0 - 2, width: plot.x1 - plot.x0,
                                      height: plot.y1 - plot.y0 + 4 }));
      defs.appendChild(cp);
      svg.appendChild(defs);
      const clipG = FC._el("g", { "clip-path": `url(#${clipId})` });
      const marks = FC._el("g");
      clipG.appendChild(marks);
      svg.appendChild(clipG);
      // A frame is zoomable if at least one axis is numeric.
      if (state && state.frames && (X.kind !== "band" || Y.kind !== "band")) {
        state.frames.push({ key: `p${pi}`, marks, plot,
          x: X.kind === "band" ? { kind: "band" } : { kind: X.kind, lo: X.lo, hi: X.hi },
          y: Y.kind === "band" ? { kind: "band" } : { kind: Y.kind, lo: Y.lo, hi: Y.hi } });
      }

      panel.layers.forEach((layer, li) => {
        drawLayer(FC, layer, `p${pi}:l${li}`, marks, X, Y, plot, elements, catColor);
      });
    });
    return svg;
  };

  function fillOf(FC, layer, i, catColor) {
    const cb = layer.color_by;
    if (cb && cb.kind === "categorical") {
      const v = cb.values[i];
      return v == null ? FC.MISSING_FILL : (catColor.get(v) || FC.DEFAULT_FILL);
    }
    if (cb && cb.kind === "continuous") {
      const v = cb.values[i];
      if (typeof v !== "number") return FC.MISSING_FILL;
      const [lo, hi] = layer._dom;
      return FC._rgb(FC.cmapColor(cb.colormap, (v - lo) / ((hi - lo) || 1)));
    }
    return layer._c;
  }

  function tipOf(FC, layer, i, parts) {
    if (layer.tooltip && layer.tooltip[i]) return layer.tooltip[i];
    const lines = [];
    if (layer.name) lines.push(layer.name);
    for (const [k, v] of parts) lines.push(`${k}: ${typeof v === "number" ? FC._fmt(v) : v}`);
    if (layer.color_by) {
      const v = layer.color_by.values[i];
      lines.push(`${layer.color_by.label || "colour"}: ${typeof v === "number" ? FC._fmt(v) : (v == null ? "—" : v)}`);
    }
    return lines.join("\n");
  }

  function register(FC, node, id, layer, i, elements, tip) {
    const link = layer.links ? layer.links[i] : null;
    node.setAttribute("data-el", id);
    if (link) {
      node.classList.add("is-link");
      node.setAttribute("role", "button");
      node.setAttribute("tabindex", "0");
      node.setAttribute("aria-pressed", "false");
      node.setAttribute("aria-label", tip.split("\n")[0]);
    }
    elements.set(id, { links: link ? [link] : [], key: id, tip });
  }

  function drawLayer(FC, layer, base, g, X, Y, plot, elements, catColor) {
    const op = layer.opacity == null ? null : String(layer.opacity);
    const withOp = (node) => { if (op != null) node.setAttribute("opacity", op); return node; };
    const bandOrNum = (S, v, w) => {
      // Centre and half-width of a bar/cell on axis S.
      if (S.kind === "band") return [S.pos(v), S.bw / 2];
      return [S.pos(v), Math.abs(S.pos(v + w / 2) - S.pos(v - w / 2)) / 2];
    };

    if (layer.mark === "rule") {
      const labels = layer.labels || [];
      (layer.x || []).forEach((v, i) => {
        const x = X.pos(v);
        if (!Number.isFinite(x)) return;
        g.appendChild(FC._el("line", { x1: x, x2: x, y1: plot.y0, y2: plot.y1, stroke: layer._c,
          class: `asst-chart-rule${layer.dash ? " is-dashed" : ""}` }));
        if (labels[i]) g.appendChild(FC._el("text", { x: x + 4, y: plot.y0 + 10, class: "asst-chart-tick" }, labels[i]));
      });
      (layer.y || []).forEach((v, i) => {
        const y = Y.pos(v);
        if (!Number.isFinite(y)) return;
        g.appendChild(FC._el("line", { x1: plot.x0, x2: plot.x1, y1: y, y2: y, stroke: layer._c,
          class: `asst-chart-rule${layer.dash ? " is-dashed" : ""}` }));
        if (labels[i]) g.appendChild(FC._el("text", { x: plot.x1 - 4, y: y - 4, "text-anchor": "end",
                                                      class: "asst-chart-tick" }, labels[i]));
      });
      return;
    }

    if (layer.mark === "line" || layer.mark === "area") {
      layer.series.forEach((s, si) => {
        const id = `${base}:s${si}`;
        // Break the path at missing values.
        const segs = [];
        let cur = [];
        for (let i = 0; i < s.x.length; i++) {
          const x = X.pos(s.x[i]), y = Y.pos(s.y[i]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) { if (cur.length) segs.push(cur); cur = []; continue; }
          const y2 = layer.mark === "area"
            ? Y.pos(s.y2 ? s.y2[i] : (Y.kind === "log" ? Y.lo : 0)) : null;
          cur.push([x, y, y2]);
        }
        if (cur.length) segs.push(cur);
        const grp = FC._el("g", { class: `asst-composed-series${s.link ? " is-link" : ""}` });
        for (const seg of segs) {
          const top = seg.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
          if (layer.mark === "area") {
            const bot = seg.slice().reverse().map(([x, , y2]) =>
              `${x.toFixed(1)},${(Number.isFinite(y2) ? y2 : plot.y1).toFixed(1)}`).join(" ");
            grp.appendChild(withOp(FC._el("polygon", { points: `${top} ${bot}`, fill: s._c,
              class: "asst-chart-area" })));
          } else {
            grp.appendChild(withOp(FC._el("polyline", { points: top, stroke: s._c, fill: "none",
              class: `asst-chart-line${layer.dash ? " is-dashed" : ""}` })));
            // A wide invisible twin, so a 1.5 px line is easy to hover.
            grp.appendChild(FC._el("polyline", { points: top, class: "asst-chart-linehit" }));
          }
        }
        const tip = s.name || layer.name || "series";
        grp.setAttribute("data-el", id);
        if (s.link) {
          grp.setAttribute("role", "button");
          grp.setAttribute("tabindex", "0");
          grp.setAttribute("aria-pressed", "false");
          grp.setAttribute("aria-label", tip);
        }
        elements.set(id, { links: s.link ? [s.link] : [], key: id, tip });
        g.appendChild(grp);
      });
      return;
    }

    const n = (layer.x || layer.y).length;
    for (let i = 0; i < n; i++) {
      const id = `${base}:d${i}`;
      const fill = fillOf(FC, layer, i, catColor);
      let node = null, parts;
      if (layer.mark === "point") {
        const x = X.pos(layer.x[i]), y = Y.pos(layer.y[i]);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        const r = Array.isArray(layer.size) ? (layer.size[i] || 0) : (layer.size || 3.5);
        if (r <= 0) continue;
        node = layer.shape === "square"
          ? FC._el("rect", { x: x - r, y: y - r, width: 2 * r, height: 2 * r, fill, class: "asst-chart-point" })
          : FC._el("circle", { cx: x, cy: y, r, fill, class: "asst-chart-point" });
        parts = [["x", layer.x[i]], ["y", layer.y[i]]];
      } else if (layer.mark === "bar") {
        const horiz = layer.orientation === "horizontal";
        const CAT = horiz ? Y : X, VAL = horiz ? X : Y;
        const cv = horiz ? layer.y[i] : layer.x[i], vv = horiz ? layer.x[i] : layer.y[i];
        if (cv == null || typeof vv !== "number") continue;
        const w = Array.isArray(layer.width) ? layer.width[i] : layer.width;
        let [c, half] = bandOrNum(CAT, cv, w || 0);
        if (layer.dodge) {
          const sub = (2 * half) / layer.dodge.n;
          c = c - half + sub * (layer.dodge.index + 0.5);
          half = sub / 2;
        }
        const b = layer.base ? layer.base[i] : (VAL.kind === "log" ? VAL.lo : 0);
        const p0 = VAL.pos(b == null ? 0 : b), p1 = VAL.pos(vv);
        if (!Number.isFinite(c) || !Number.isFinite(p0) || !Number.isFinite(p1)) continue;
        const inset = Math.min(1, half * 0.1);
        node = horiz
          ? FC._el("rect", { x: Math.min(p0, p1), y: c - half + inset, width: Math.max(1, Math.abs(p1 - p0)),
                             height: Math.max(1, 2 * (half - inset)), fill, class: "asst-chart-bar asst-composed-bar" })
          : FC._el("rect", { x: c - half + inset, y: Math.min(p0, p1), width: Math.max(1, 2 * (half - inset)),
                             height: Math.max(1, Math.abs(p1 - p0)), fill, class: "asst-chart-bar asst-composed-bar" });
        parts = horiz ? [["y", cv], ["x", vv]] : [["x", cv], ["y", vv]];
      } else if (layer.mark === "rect") {
        let x0, x1, y0, y1;
        if (X.kind === "band" && layer.x2 == null) { const c = X.pos(layer.x[i]); x0 = c - X.step / 2; x1 = c + X.step / 2; }
        else { x0 = X.pos(layer.x[i]); x1 = X.pos(layer.x2[i]); }
        if (Y.kind === "band" && layer.y2 == null) { const c = Y.pos(layer.y[i]); y0 = c - Y.step / 2; y1 = c + Y.step / 2; }
        else { y0 = Y.pos(layer.y[i]); y1 = Y.pos(layer.y2[i]); }
        if (![x0, x1, y0, y1].every(Number.isFinite)) continue;
        node = FC._el("rect", { x: Math.min(x0, x1), y: Math.min(y0, y1), width: Math.max(1, Math.abs(x1 - x0)),
                                height: Math.max(1, Math.abs(y1 - y0)), fill, class: "asst-chart-cell" });
        parts = [["x", layer.x[i]], ["y", layer.y[i]]];
      } else if (layer.mark === "errorbar") {
        const x = X.pos(layer.x[i]), ya = Y.pos(layer.y[i]), yb = Y.pos(layer.y2[i]);
        if (![x, ya, yb].every(Number.isFinite)) continue;
        node = FC._el("g", { class: "asst-chart-errorbar" });
        for (const [a, b, c2, d] of [[x, ya, x, yb], [x - 5, ya, x + 5, ya], [x - 5, yb, x + 5, yb]]) {
          node.appendChild(FC._el("line", { x1: a, y1: b, x2: c2, y2: d, stroke: fill }));
        }
        node.appendChild(FC._el("rect", { x: x - 6, y: Math.min(ya, yb), width: 12,
          height: Math.max(4, Math.abs(yb - ya)), class: "asst-chart-hit" }));
        parts = [["x", layer.x[i]], ["low", layer.y[i]], ["high", layer.y2[i]]];
      } else if (layer.mark === "text") {
        const x = X.pos(layer.x[i]), y = Y.pos(layer.y[i]);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !layer.text[i]) continue;
        node = FC._el("text", { x, y, "text-anchor": "middle", "dominant-baseline": "central",
                                fill, class: "asst-chart-marktext" }, layer.text[i]);
        parts = [];
      }
      if (!node) continue;
      withOp(node);
      register(FC, node, id, layer, i, elements, tipOf(FC, layer, i, parts));
      g.appendChild(node);
    }
  }
})();
