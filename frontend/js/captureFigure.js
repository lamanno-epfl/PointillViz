// PointillViz — capture figure: kept views laid out as the panels of one figure.
//
// A kept view (captures.js) is a picture of the canvas plus what is needed to
// annotate it later without the viewer: its legend descriptor, its scale (CSS
// px per data unit when it was taken) and a title. This module arranges N of
// them as a grid of subplots and draws the result into a 2D context. It holds
// no state and touches neither the DOM nor VIEWER, so the same code draws the
// live preview in the Export dialog and the file that is saved.
//
// LAYOUT CONTRACT
//   * ONE view is exported bare — image, legend panel at its right, scale bar
//     over its lower-left corner — at the geometry screenshot.js uses, so a
//     kept view saved alone is the screenshot it would have been.
//   * SEVERAL views share a grid FIG_W logical px wide whatever the number of
//     columns. Type, scale bars and the legend are authored against that
//     width, so a twelve-panel figure and a two-panel one carry the same
//     lettering once both are set to a page — sizing them against each
//     panel's own pixels instead would shrink every label with every column.
//   * every cell has the shape of the first view; a view of another shape is
//     fitted inside its cell, never stretched or cropped.
//   * each distinct legend is drawn ONCE, in a rail at the right, tagged with
//     the panels it belongs to. Six panels coloured by cell type do not need
//     six copies of the same forty swatches.
//
// The legend rail and the scale bars are EXPORTPANEL's (exportpanel.js) — a
// figure is annotated by the renderer a single screenshot is.

const PVFigure = {
  FIG_W: 1440,                 // logical width of the grid, any column count
  MARGIN: 24,                  // around the grid
  HEAD_H: 26,                  // strip above a panel: its label and title
  GAPS: { tight: 8, normal: 16, wide: 32 },
  LABEL_PX: 15, TITLE_PX: 12,  // header type, logical px
  NICE: [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000],
  MAX_SIDE: 16384,             // conservative per-side canvas limit
  MAX_AREA: 268000000,         // and total pixels, as screenshot.js gates on

  _panel() { return (typeof EXPORTPANEL !== "undefined") ? EXPORTPANEL : null; },

  // Columns nobody chose: a row while it is short, then nearly square.
  autoColumns(n) { return n <= 3 ? Math.max(1, n) : Math.ceil(Math.sqrt(n)); },

  // Panel i's label: a…z, aa, ab… (bijective base 26), capitals, or numbers.
  labelFor(i, mode) {
    if (mode === "number") return String(i + 1);
    if (mode !== "lower" && mode !== "upper") return "";
    let s = "", k = i + 1;
    while (k > 0) { const r = (k - 1) % 26; s = String.fromCharCode(97 + r) + s; k = Math.floor((k - 1) / 26); }
    return mode === "upper" ? s.toUpperCase() : s;
  },

  // ---- colour ------------------------------------------------------------
  // Is this background light? Decides whether a figure's own lettering is
  // dark or pale. Understands the forms a computed background takes (rgb(),
  // rgba(), #rgb, #rrggbb); anything else is taken for the dark ground.
  isLight(color) {
    const s = String(color || "").trim();
    let r, g, b;
    let m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (m) { r = +m[1]; g = +m[2]; b = +m[3]; }
    else if ((m = /^#([0-9a-f]{3})$/i.exec(s))) { [r, g, b] = m[1].split("").map((c) => parseInt(c + c, 16)); }
    else if ((m = /^#([0-9a-f]{6})/i.exec(s))) { r = parseInt(m[1].slice(0, 2), 16); g = parseInt(m[1].slice(2, 4), 16); b = parseInt(m[1].slice(4, 6), 16); }
    else return false;
    return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.5;
  },

  // ---- scale -------------------------------------------------------------
  snapNice(units) {
    return this.NICE.reduce((b, c) => Math.abs(c - units) < Math.abs(b - units) ? c : b, this.NICE[0]);
  },
  // "500 µm", "2 mm" — VIEWER._fmtUnit's rule, with the unit the view was
  // taken in rather than the open dataset's.
  fmtUnit(units, unit) {
    const u = unit || "u";
    if (u === "µm" && units >= 1000) return `${units / 1000} mm`;
    return `${units} ${u}`;
  },
  // The bar for one panel drawn `drawnW` logical px wide at `factor` output px
  // per logical px. Same arithmetic as SCREENSHOT._scaleModelForImage +
  // EXPORTPANEL.scaleModel: aim for ~14% of the width, snap to 1/2/5, step
  // down until it fits. A length the caller asks for is kept exact, or
  // refused (null) when it does not fit — never quietly shortened.
  scaleFor(panel, factor, requestedUnits) {
    const sc = panel && panel.scale;
    if (!sc || !(sc.pxPerUnit > 0)) return null;
    const pxPerUnit = sc.pxPerUnit * (panel.img.w / panel.cssW) * factor;
    const widthPx = panel.img.w * factor;
    const maxPx = Math.max(1, widthPx - 60 * factor);
    const target = Math.min(160, Math.max(72, panel.img.w * 0.14)) * factor;
    const asked = Number(requestedUnits);
    const exact = Number.isFinite(asked) && asked > 0;
    let units = exact ? asked : this.snapNice(target / pxPerUnit);
    let barPx = units * pxPerUnit;
    const down = this.NICE.slice().reverse();
    let gi = down.indexOf(units);
    while (!exact && barPx > maxPx && gi >= 0 && gi < down.length - 1) { units = down[++gi]; barPx = units * pxPerUnit; }
    if (!(barPx > 0) || barPx > maxPx) return null;
    return { barPx, units, label: this.fmtUnit(units, sc.unit), plane: !!sc.plane };
  },

  // ---- legends -----------------------------------------------------------
  // A view's legends, flat: its own, then any `extra` (the transcripts' genes).
  legendsOf(view) {
    const d = view && view.legend;
    if (!d) return [];
    return [d, ...(Array.isArray(d.extra) ? d.extra : [])]
      .filter((x) => x && (x.kind === "bar" || (x.kind === "swatches" && Array.isArray(x.swatches) && x.swatches.length)));
  },
  // Two legends are the same legend when a reader could not tell them apart.
  legendKey(d) {
    if (d.kind === "swatches") return JSON.stringify(["s", d.title || "", d.swatches.map((s) => [s.label, s.color])]);
    const r = Array.isArray(d.range) && d.range.length === 2 ? d.range.map((v) => Number.isFinite(v) ? +v.toPrecision(6) : null) : null;
    // the ramp, by three of its stops: two colormaps do not share all of them
    const st = Array.isArray(d.stops) && d.stops.length ? [d.stops[0], d.stops[d.stops.length >> 1], d.stops[d.stops.length - 1]] : null;
    return JSON.stringify(["b", d.title || "", d.label || "", d.palette || "", r, d.scale || "", d.unit || "", st]);
  },
  // → [{ legend, panels: [view index, …] }], in order of first appearance.
  groupLegends(views) {
    const groups = [], at = new Map();
    views.forEach((v, i) => {
      for (const d of this.legendsOf(v)) {
        const k = this.legendKey(d);
        if (!at.has(k)) { at.set(k, groups.length); groups.push({ legend: d, panels: [] }); }
        const g = groups[at.get(k)];
        if (!g.panels.includes(i)) g.panels.push(i);
      }
    });
    return groups;
  },
  // The rail as ONE descriptor for EXPORTPANEL: the first legend, the rest as
  // its `extra`. A legend is tagged with its panels' labels unless it is the
  // only one and every panel carries it — then the tag would say nothing.
  railLegend(groups, labels, n, tagged) {
    const secs = groups.map((g) => {
      const d = Object.assign({}, g.legend);
      delete d.extra;
      if (tagged && (groups.length > 1 || g.panels.length < n)) d.note = g.panels.map((i) => labels[i]).join(", ");
      return d;
    });
    return Object.assign({}, secs[0], { extra: secs.slice(1) });
  },

  // ---- layout (logical px; pure arithmetic) ------------------------------
  // views: [{ cssW, cssH, pxW, pxH, bg, title, legend, scale }]
  // o:     { columns, gap, labels, titles, legend, legendSize, scale,
  //          scaleUnits, measureText(text, fontPx) }
  layout(views, o) {
    o = o || {};
    const n = views ? views.length : 0;
    if (!n) return null;
    const EP = this._panel();
    const single = n === 1;
    const mode = single ? "none" : (o.labels || "none");
    const labels = views.map((_, i) => this.labelFor(i, mode));
    const titles = !single && !!o.titles;
    const hasHead = !single && (mode !== "none" || titles);
    const bg = views[0].bg || "#0A0C10";
    let W, H, cols = 1, rows = 1, panels;
    const panel = (v, i, box, head) => {
      const s = Math.min(box.w / v.cssW, box.h / v.cssH);
      const w = v.cssW * s, h = v.cssH * s;
      return { i, label: labels[i], title: titles ? String(v.title || "") : "", head, box,
               img: { x: box.x + (box.w - w) / 2, y: box.y + (box.h - h) / 2, w, h },
               bg: v.bg || bg, cssW: v.cssW, pxW: v.pxW, scale: v.scale || null };
    };
    if (single) {
      const v = views[0];
      W = v.cssW; H = v.cssH;
      panels = [panel(v, 0, { x: 0, y: 0, w: W, h: H }, null)];
    } else {
      cols = Math.min(n, Math.max(1, Math.round(o.columns) || this.autoColumns(n)));
      rows = Math.ceil(n / cols);
      const M = this.MARGIN, G = this.GAPS[o.gap] != null ? this.GAPS[o.gap] : this.GAPS.normal;
      const cellW = (this.FIG_W - 2 * M - (cols - 1) * G) / cols;
      const imgH = cellW / (views[0].cssW / views[0].cssH);
      const headH = hasHead ? this.HEAD_H : 0;
      const cellH = headH + imgH;
      W = this.FIG_W; H = 2 * M + rows * cellH + (rows - 1) * G;
      panels = views.map((v, i) => {
        const x = M + (i % cols) * (cellW + G), y = M + Math.floor(i / cols) * (cellH + G);
        return panel(v, i, { x, y: y + headH, w: cellW, h: imgH }, hasHead ? { x, y, w: cellW, h: headH } : null);
      });
    }
    const gridW = W;
    let rail = null;
    if (o.legend && EP) {
      const groups = this.groupLegends(views);
      if (groups.length) {
        const legend = this.railLegend(groups, labels, n, mode !== "none");
        const PL = EP.layout({ legend, sizeName: o.legendSize, visCSSW: gridW, visCSSH: H,
                               measureText: o.measureText || ((t, px) => String(t).length * px * 0.56) });
        rail = { x: gridW, w: PL.panelCSS, L: PL, legend, groups };
        W += rail.w;
      }
    }
    // Past this many output px per logical px the best view is being enlarged.
    const maxFactor = Math.max(...panels.map((p) => p.pxW / p.img.w));
    return { single, n, cols, rows, W, H, gridW, panels, rail, bg, light: this.isLight(bg), labels, maxFactor,
             scale: !!o.scale, scaleUnits: single ? o.scaleUnits : null };
  },

  // The canvas a layout needs at `factor`, and whether a browser will give it.
  outSize(L, factor) {
    const gridPx = Math.round(L.gridW * factor), railPx = L.rail ? Math.round(L.rail.w * factor) : 0;
    const w = gridPx + railPx, h = Math.round(L.H * factor);
    return { w, h, gridPx, railPx, ok: w > 0 && h > 0 && w <= this.MAX_SIDE && h <= this.MAX_SIDE && w * h <= this.MAX_AREA };
  },

  // ---- draw ---------------------------------------------------------------
  // images[i] is a CanvasImageSource for view i (or null: its cell stays the
  // view's ground). o: { factor, theme }. Draws from (0, 0); the caller sizes
  // the canvas with outSize().
  draw(ctx, L, images, o) {
    o = o || {};
    const f = o.factor || 1, EP = this._panel();
    const T = o.theme || (EP ? EP.theme(L.light) : { text: "#e4e6f0", muted: "#8e92b0", sans: "sans-serif" });
    // A scale bar sits ON its panel, so it takes that panel's ground: a view
    // kept on cream gets the cream chip even in a figure that is otherwise dark.
    const scaleTheme = (p) => {
      const light = this.isLight(p.bg);
      return (light === L.light || !EP) ? T : EP.theme(light);
    };
    const size = this.outSize(L, f);
    const R = (v) => Math.round(v * f);
    ctx.save();
    ctx.fillStyle = L.bg;
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.imageSmoothingEnabled = true;
    try { ctx.imageSmoothingQuality = "high"; } catch (_) {}
    for (const p of L.panels) {
      if (p.bg !== L.bg) {                     // a view taken on the other ground keeps it in its cell
        ctx.fillStyle = p.bg;
        ctx.fillRect(R(p.box.x), R(p.box.y), R(p.box.x + p.box.w) - R(p.box.x), R(p.box.y + p.box.h) - R(p.box.y));
      }
      const x = R(p.img.x), y = R(p.img.y), w = R(p.img.x + p.img.w) - x, h = R(p.img.y + p.img.h) - y;
      const im = images && images[p.i];
      if (im) ctx.drawImage(im, x, y, w, h);
      if (L.scale && EP) {
        const model = this.scaleFor(p, f, L.scaleUnits);
        if (model) {
          ctx.save();
          // Clipped to the picture: a long label ("200 µm  (reference plane)")
          // on a very narrow panel must not run into the panel beside it.
          ctx.beginPath(); ctx.rect(x, y, w, h); ctx.clip();
          ctx.translate(x, y);
          EP.drawScaleOverlay(ctx, { scale: model, factor: f, visW: w, visH: h, theme: scaleTheme(p) });
          ctx.restore();
        }
      }
      if (p.head) this._drawHead(ctx, p, f, T);
    }
    if (L.rail && EP) {
      EP.draw(ctx, { L: L.rail.L, factor: f, x0: size.gridPx, panelPx: size.railPx, heightPx: size.h,
                     legend: L.rail.legend, theme: T });
    }
    ctx.restore();
  },

  // Label (bold) then title, on one baseline above the panel; the title is
  // cut with an ellipsis rather than allowed into the next panel's column.
  _drawHead(ctx, p, f, T) {
    const base = (p.head.y + p.head.h - 9) * f, x0 = p.head.x * f, maxW = p.head.w * f;
    ctx.save();
    ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
    let x = x0;
    if (p.label) {
      ctx.fillStyle = T.text;
      ctx.font = `700 ${(this.LABEL_PX * f).toFixed(2)}px ${T.sans}`;
      ctx.fillText(p.label, x, base);
      x += ctx.measureText(p.label).width + 8 * f;
    }
    if (p.title) {
      ctx.fillStyle = T.muted;
      ctx.font = `500 ${(this.TITLE_PX * f).toFixed(2)}px ${T.sans}`;
      const room = x0 + maxW - x;
      let t = p.title;
      if (ctx.measureText(t).width > room) {
        let lo = 0, hi = t.length;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ctx.measureText(t.slice(0, mid) + "…").width <= room) lo = mid; else hi = mid - 1; }
        t = lo > 0 ? t.slice(0, lo) + "…" : "";
      }
      if (t) ctx.fillText(t, x, base);
    }
    ctx.restore();
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = PVFigure;
if (typeof window !== "undefined") window.PVFigure = PVFigure;
