// PointillViz — Screenshot export: the information side panel.
//
// Draws ONE coherent legend panel beside the exported visualization and a
// compact physical scale bar over the visualization's lower-left corner.
// Everything is rendered
// directly into the output canvas at the FINAL export resolution — never a
// screenshot of the live DOM, never an upscaled bitmap — so text and swatches
// stay sharp at 1x / 2x / 4x / 8x.
//
// LAYOUT CONTRACT
//   * the visualization is never scaled, cropped or shrunk
//   * the export height ALWAYS equals the visualization height
//   * the panel therefore grows only HORIZONTALLY: when the legend does not
//     fit one column, it takes more columns and the panel widens
//   * the selected legend size is never reduced to force a fit, and no
//     category is ever dropped or silently truncated
//
// COLOUR CONTRACT
//   Category colours come from the same descriptor the live legend uses and
//   are drawn verbatim. The panel chrome uses the resolved theme tokens; the
//   background is deterministic and opaque (a canvas cannot reproduce
//   backdrop-filter, so glass is deliberately not simulated).

const EXPORTPANEL = {
  // Logical-pixel metrics per legend size. Multiplied by the export factor at
  // draw time, so these are authored once and scale exactly.
  SIZES: {
    small:  { font: 11, swatch: 10, row: 16, title: 10, gap: 8 },
    medium: { font: 13, swatch: 12, row: 20, title: 11, gap: 10 },
    large:  { font: 15, swatch: 14, row: 24, title: 12, gap: 12 },
  },
  PAD: 18,            // panel inner padding
  SECTION_GAP: 20,    // between Legend and Scale
  TITLE_GAP: 8,       // section title -> content
  COL_GAP: 16,        // between legend columns
  MIN_W: 260,         // responsive floor  (logical px)
  MAX_BASE_W: 360,    // responsive ceiling before column growth
  MAX_LABEL_W: 220,   // per-column label ceiling before wrapping

  size(name) { return this.SIZES[name] || this.SIZES.medium; },

  // The other theme's chrome, for a picture that is not in the theme the page
  // is showing: a figure of views captured on the dark ground is drawn dark
  // even after the page has been switched to cream (captureFigure.js). These
  // are the values the tokens read in theme() resolve to in style.css; they
  // are only ever used for the theme that is NOT live.
  OTHER_THEME: {
    dark:  { panelBg: "#12141c", border: "#252840", rule: "rgba(232,226,211,0.05)",
             text: "#e4e6f0", muted: "#8e92b0", faint: "#8085a8" },
    light: { panelBg: "#f4f1e8", border: "#d0d2e0", rule: "rgba(34,30,20,0.07)",
             text: "#1a1c2e", muted: "#555770", faint: "#63657a" },
  },

  // Resolved theme tokens — the panel reuses the app's own surface/border/text
  // values rather than inventing a palette. `light` (optional) asks for one
  // theme whatever the page shows; left out, it is the page's own.
  theme(light) {
    const hasDom = typeof document !== "undefined" && !!document.body;
    const live = hasDom && document.body.classList.contains("theme-light");
    const want = light == null ? live : !!light;
    const fonts = { sans: '"DM Sans", system-ui, sans-serif', mono: '"JetBrains Mono", ui-monospace, monospace' };
    if (!hasDom || want !== live) {
      const cs0 = hasDom ? getComputedStyle(document.body) : null;
      const f = (n, d) => { const t = cs0 ? (cs0.getPropertyValue(n) || "").trim() : ""; return t || d; };
      return Object.assign({ light: want }, this.OTHER_THEME[want ? "light" : "dark"],
        { sans: f("--font-sans", fonts.sans), mono: f("--font-mono", fonts.mono) });
    }
    const cs = getComputedStyle(document.body);
    const v = (n, f) => { const s = (cs.getPropertyValue(n) || "").trim(); return s || f; };
    return {
      light: live,
      panelBg: v("--surface-2", live ? "#f4f1e8" : "#12141c"),
      border: v("--border", live ? "rgba(20,20,30,0.16)" : "rgba(255,255,255,0.14)"),
      rule: v("--rule-soft", live ? "rgba(20,20,30,0.10)" : "rgba(255,255,255,0.09)"),
      text: v("--text-primary", live ? "#15161c" : "#eef0f6"),
      muted: v("--text-secondary", live ? "#55585f" : "#9aa0ad"),
      faint: v("--text-muted", live ? "#7b7e86" : "#767c88"),
      sans: v("--font-sans", fonts.sans),
      mono: v("--font-mono", fonts.mono),
    };
  },

  // =======================================================================
  // Model — returns null when the section cannot be shown honestly.
  // =======================================================================

  // Scale: derived from the EXPORT viewport and expressed in the dataset's own
  // declared unit. Auto mode snaps to the existing 1/2/5 ladder; an explicitly
  // requested value is kept exact. `maxPx` is the available visualization
  // width in EXPORT pixels, never the legend-panel width.
  scaleModel(vp, factor, maxPx, options = {}) {
    const V = VIEWER, meta = V.meta || {};
    const mode = meta.spatial && meta.spatial.mode;
    if (!mode || mode === "none") return null;                 // non-spatial: no physical scale
    if (V.geometryMode === "embedding") return null;           // UMAP etc: no physical unit
    if (!meta.spatial.units) return null;                      // never fabricate a unit
    let pxPerUnit = null, plane = false;
    if (!V.view3D) {
      const zoom = (V.viewState && V.viewState.zoom) || 0;
      pxPerUnit = Math.pow(2, zoom) * factor;
    } else if (vp && typeof vp.project === "function") {
      // 3D perspective: use the same reference-plane derivative the viewer's
      // own 3D scale bars use, and say so in the label.
      const r = V._dataRange ? V._dataRange() : null;
      if (!r) return null;
      const cx = (r.x[0]+r.x[1])/2, cy = (r.y[0]+r.y[1])/2, cz = r.z ? (r.z[0]+r.z[1])/2 : 0;
      try {
        const o = vp.project([cx, cy, cz]), a = vp.project([cx + 1, cy, cz]);
        if (!o || !a) return null;
        pxPerUnit = Math.hypot(a[0]-o[0], a[1]-o[1]) * factor;
      } catch (_) { return null; }
      plane = true;
    }
    if (!(pxPerUnit > 0) || !Number.isFinite(pxPerUnit)) return null;
    const requested = Number(options.requestedUnits);
    const hasRequested = Number.isFinite(requested) && requested > 0;
    const target = Number.isFinite(options.targetPx) && options.targetPx > 0
      ? options.targetPx : maxPx * 0.62;
    let units = hasRequested ? requested
      : ((typeof V._snapNice === "function") ? V._snapNice(target / pxPerUnit) : null);
    if (!units) return null;
    let barPx = units * pxPerUnit;
    // Auto mode may step down the nice ladder to fit. A user-entered value is
    // never changed silently: callers receive null and can show a clear error.
    const ladder = [100000, 50000, 20000, 10000, 5000, 2000, 1000, 500, 200, 100, 50, 20, 10, 5, 2, 1];
    let gi = ladder.indexOf(units);
    while (!hasRequested && barPx > maxPx && gi >= 0 && gi < ladder.length - 1) {
      units = ladder[++gi]; barPx = units * pxPerUnit;
    }
    if (!(barPx > 0) || barPx > maxPx) return null;
    const label = (typeof V._fmtUnit === "function") ? V._fmtUnit(units) : `${units}`;
    return { barPx, label, plane, units };
  },

  // =======================================================================
  // Layout — pure arithmetic, no drawing. All values in LOGICAL px.
  // =======================================================================
  layout(opt) {
    const { legend, sizeName, visCSSW, visCSSH, measureText } = opt;
    const S = this.size(sizeName);
    const pad = this.PAD;
    let baseW = Math.min(this.MAX_BASE_W, Math.max(this.MIN_W, Math.round(0.26 * visCSSW)));

    const reserved = 0;
    const legendAvail = visCSSH - pad * 2;

    // One SECTION per legend, top to bottom: the descriptor itself, then each
    // of its `extra` legends (the transcripts' genes, while both are on
    // screen). A section that cannot fit even one row below the previous one
    // starts a new column block to its right — the panel widens, never grows
    // taller. Positions (x, y) are relative to the content box.
    const descs = !legend ? [] : [legend, ...(Array.isArray(legend.extra) ? legend.extra : [])]
      .filter(dd => dd && (dd.kind === "bar" || (dd.kind === "swatches" && Array.isArray(dd.swatches) && dd.swatches.length)));
    const head = S.title + this.TITLE_GAP;
    const barH = head + 14 + 5 + S.font;          // must match draw()'s bar block
    const sections = [];
    let x = 0, y = 0, blockW = 0, contentW = 0, wrapped = false;
    for (const dd of descs) {
      const minH = dd.kind === "bar" ? barH : head + S.row;
      if (y > 0 && y + minH > legendAvail) { x += blockW + this.COL_GAP; y = 0; blockW = 0; }
      const sec = { legend: dd, kind: dd.kind, x, y, cols: 1, rowsPerCol: 0, colW: 0, rows: 0, w: 0, h: 0 };
      if (dd.kind === "swatches") {
        sec.rows = dd.swatches.length;
        sec.rowsPerCol = Math.max(1, Math.floor((legendAvail - y - head) / S.row));
        sec.cols = Math.max(1, Math.ceil(sec.rows / sec.rowsPerCol));
        // Widest label, measured at the selected size (never shrunk to fit).
        let widest = 0;
        for (const s of dd.swatches) widest = Math.max(widest, measureText(s.label, S.font));
        wrapped = wrapped || widest > this.MAX_LABEL_W;
        sec.colW = S.swatch + S.gap + Math.min(this.MAX_LABEL_W, Math.ceil(widest));
        // A short list in a block of its own ("Lgals3", "Muc2") is narrower
        // than its heading: the uppercase, tracked, semibold title must fit.
        const title = String(dd.title || "Legend").toUpperCase() + (dd.label ? "  " + dd.label : "") + (dd.note ? "   " + dd.note : "");
        const titleW = Math.ceil(measureText(title, S.title) * 1.1 + 0.8 * title.length);
        sec.w = Math.max(sec.cols * sec.colW + (sec.cols - 1) * this.COL_GAP, titleW);
        sec.h = head + Math.min(sec.rowsPerCol, sec.rows) * S.row;
      } else {
        sec.colW = sec.w = baseW - pad * 2;
        sec.h = barH;
      }
      sections.push(sec);
      blockW = Math.max(blockW, sec.w);
      contentW = Math.max(contentW, x + sec.w);
      y += sec.h + this.SECTION_GAP;
    }

    // The panel widens to hold the columns; height never grows.
    const panelCSS = Math.max(baseW, pad * 2 + contentW);
    const m = sections[0] || { cols: 0, rowsPerCol: 0, colW: 0, rows: 0 };
    return { S, pad, panelCSS, cols: m.cols, rowsPerCol: m.rowsPerCol, colW: m.colW, rows: m.rows,
             wrapped, legendAvail, reserved, contentW: panelCSS - pad * 2, sections };
  },

  // =======================================================================
  // Draw the panel into `ctx` at (x0, 0), sized panelPx x heightPx.
  // Every metric is multiplied by `factor` (export px per logical px).
  // =======================================================================
  draw(ctx, opt) {
    const { L, factor, x0, panelPx, heightPx, legend } = opt;
    const T = opt.theme || this.theme();
    const S = L.S, f = factor;
    const px = (v) => v * f;

    ctx.save();
    ctx.fillStyle = T.panelBg;
    ctx.fillRect(x0, 0, panelPx, heightPx);
    // One restrained divider between image and panel — not a card stack.
    ctx.fillStyle = T.border;
    ctx.fillRect(x0, 0, Math.max(1, Math.round(f)), heightPx);

    // The heading is a category in capitals ("GENE", "CELL TYPES"). Two things
    // may follow it in their OWN case, because capitals would change what they
    // say: `label`, the thing itself (a gene is Sox2 in a mouse and SOX2 in a
    // human), and `note`, the panels of a figure the legend belongs to
    // ("a, d"). `maxW` bounds the line: the label gives way first.
    const sectionTitle = (text, xx, yy, lg, maxW) => {
      ctx.fillStyle = T.faint;
      ctx.font = `600 ${px(S.title).toFixed(2)}px ${T.sans}`;
      ctx.textBaseline = "top"; ctx.textAlign = "left";
      const prev = ctx.letterSpacing;
      try { ctx.letterSpacing = `${px(0.8).toFixed(2)}px`; } catch (_) {}
      const upper = String(text).toUpperCase();
      ctx.fillText(upper, xx, yy);
      const label = lg && lg.label, note = lg && lg.note;
      let at = (label || note) ? xx + ctx.measureText(upper).width : 0;
      try { ctx.letterSpacing = prev || "0px"; } catch (_) {}
      if (label || note) {
        const end = maxW ? xx + maxW : Infinity;
        const noteW = note ? ctx.measureText(String(note)).width + px(12) : 0;
        if (label) {
          at += px(8);
          ctx.fillStyle = T.text;
          const room = end - at - noteW;
          if (room > px(12)) at += this._fitText(ctx, String(label), at, yy, room);
        }
        if (note) { ctx.fillStyle = T.muted; ctx.fillText(String(note), at + px(12), yy); }
      }
      return yy + px(S.title) + px(this.TITLE_GAP);
    };

    // ---- Legend sections (see layout) ------------------------------------
    // An L without sections draws its one legend.
    const sections = L.sections || (legend ? [{ legend, kind: legend.kind, x: 0, y: 0,
      rowsPerCol: L.rowsPerCol, colW: L.colW, rows: L.rows, w: L.contentW }] : []);
    for (const sec of sections) {
      const lg = sec.legend;
      const left = x0 + px(L.pad) + px(sec.x);
      let y = px(L.pad) + px(sec.y);
      if (sec.kind === "swatches") {
        y = sectionTitle(lg.title || "Legend", left, y, lg, px(sec.w));
        const rowH = px(S.row), sw = px(S.swatch), gap = px(S.gap);
        const colStep = px(sec.colW) + px(this.COL_GAP);
        ctx.font = `${px(S.font).toFixed(2)}px ${T.sans}`;
        ctx.textBaseline = "middle";
        const maxLabel = px(sec.colW) - sw - gap;
        lg.swatches.forEach((s, i) => {
          const c = Math.floor(i / sec.rowsPerCol), r = i % sec.rowsPerCol;
          const cxs = left + c * colStep;
          const cy = y + r * rowH + rowH / 2;
          // Swatch — the category colour, verbatim.
          ctx.fillStyle = s.color;
          const rad = Math.min(px(2.5), sw / 2);
          ctx.beginPath();
          if (ctx.roundRect) ctx.roundRect(cxs, cy - sw / 2, sw, sw, rad);
          else ctx.rect(cxs, cy - sw / 2, sw, sw);
          ctx.fill();
          ctx.fillStyle = T.text;
          this._fitText(ctx, String(s.label), cxs + sw + gap, cy, maxLabel);
        });
        continue;
      }
      if (sec.kind !== "bar") continue;
      y = sectionTitle(lg.title || "Value", left, y, lg, px(sec.w));
      const barH = px(14), barW = px(sec.w);
      // The ramp the cells are drawn in, when the legend carries it (`stops`:
      // evenly spaced [r, g, b]); else the palette it names.
      const stops = Array.isArray(lg.stops) && lg.stops.length > 1 ? lg.stops : null;
      const sampler = stops ? ((t) => {
          const u = Math.max(0, Math.min(1, t)) * (stops.length - 1), i = Math.min(stops.length - 2, Math.floor(u)), w = u - i;
          return [0, 1, 2].map((k) => stops[i][k] + (stops[i + 1][k] - stops[i][k]) * w);
        })
        : (lg.palette === "plasma") ? (typeof plasma === "function" ? plasma : null)
        : (lg.palette === "icefire") ? (typeof icefire === "function" ? icefire : null)
        : (typeof viridis === "function" ? viridis : null);
      const steps = Math.max(2, Math.round(barW));
      for (let i = 0; i < steps; i++) {
        const t = i / (steps - 1);
        const rgb = sampler ? sampler(t) : [68 + t * 185, 1 + t * 230, 84 + t * (37 - 84)];
        ctx.fillStyle = `rgb(${rgb[0]|0},${rgb[1]|0},${rgb[2]|0})`;
        ctx.fillRect(left + (i * barW) / steps, y, barW / steps + 1, barH);
      }
      ctx.strokeStyle = T.border; ctx.lineWidth = Math.max(1, f * 0.5);
      ctx.strokeRect(left, y, barW, barH);
      const range = Array.isArray(lg.range) && lg.range.length === 2 ? lg.range : null;
      const fmt = (v) => { if (v == null || !Number.isFinite(v)) return "—";
        if (Number.isInteger(v) && Math.abs(v) < 1e6) return String(v);
        const a = Math.abs(v); return (a >= 1000 || (a > 0 && a < 0.01)) ? v.toExponential(2) : v.toFixed(2); };
      ctx.font = `${px(S.font - 2).toFixed(2)}px ${T.mono}`;
      ctx.fillStyle = T.muted; ctx.textBaseline = "top";
      ctx.textAlign = "left";  ctx.fillText(range ? fmt(range[0]) : "min", left, y + barH + px(5));
      ctx.textAlign = "right"; ctx.fillText(range ? fmt(range[1]) : "max", left + barW, y + barH + px(5));
      // Between the limits: how the scale runs and what it counts. A log
      // scale that did not say so would be read as a linear one.
      const how = [lg.scale === "log1p" ? "log" : "", lg.unit || ""].filter(Boolean).join(" · ");
      if (how) { ctx.fillStyle = T.faint; ctx.textAlign = "center"; ctx.fillText(how, left + barW / 2, y + barH + px(5)); }
      ctx.textAlign = "left";
    }

    ctx.restore();
  },

  // Draw a compact, DPI-independent scale overlay inside the visualization.
  // Its opaque theme surface keeps the scientific annotation legible over
  // cells without changing the underlying image or consuming legend space.
  drawScaleOverlay(ctx, opt) {
    const { scale, factor, visW, visH } = opt;
    if (!scale) return;
    const T = opt.theme || this.theme(), f = factor;
    const px = (v) => v * f;
    const margin = px(20), padX = px(10), padY = px(8);
    const fontPx = px(12);
    const label = scale.label + (scale.plane ? "  (reference plane)" : "");
    ctx.save();
    ctx.font = `${fontPx.toFixed(2)}px ${T.mono}`;
    const labelW = ctx.measureText(label).width;
    const boxW = Math.max(scale.barPx, labelW) + padX * 2;
    const boxH = px(43);
    const x = margin;
    const y = visH - margin - boxH;
    ctx.fillStyle = T.panelBg;
    ctx.strokeStyle = T.border;
    ctx.lineWidth = Math.max(1, f);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, px(5));
    else ctx.rect(x, y, boxW, boxH);
    ctx.fill(); ctx.stroke();

    const barX = x + padX, barY = y + padY + px(4);
    ctx.strokeStyle = T.text;
    ctx.lineWidth = Math.max(1, px(2));
    ctx.beginPath(); ctx.moveTo(barX, barY); ctx.lineTo(barX + scale.barPx, barY); ctx.stroke();
    const tick = px(4);
    ctx.lineWidth = Math.max(1, px(1.2));
    for (const xx of [barX, barX + scale.barPx]) {
      ctx.beginPath(); ctx.moveTo(xx, barY - tick); ctx.lineTo(xx, barY + tick); ctx.stroke();
    }
    ctx.fillStyle = T.text;
    ctx.font = `${fontPx.toFixed(2)}px ${T.mono}`;
    ctx.textBaseline = "top"; ctx.textAlign = "left";
    ctx.fillText(label, barX, barY + px(8));
    ctx.restore();
  },

  // Draw text clipped to `maxW`; wraps to a second line only when the label
  // genuinely cannot fit, and never removes the category.
  _fitText(ctx, text, x, y, maxW) {
    const full = ctx.measureText(text).width;
    // The column was measured at the logical size and this is drawn at the
    // export size. Text does not scale exactly with its font size (hinting,
    // and more so the smaller it is drawn — a preview at a fifth of the size),
    // so at a fractional factor the widest label can come out a hair wider
    // than the column that was measured for it. Half a pixel and 3% of slack;
    // columns are 16 logical px apart, so nothing can touch.
    if (full <= maxW * 1.03 + 0.5) { ctx.fillText(text, x, y); return full; }
    let lo = 1, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "…").width <= maxW) lo = mid; else hi = mid - 1;
    }
    const cut = text.slice(0, lo) + "…";
    ctx.fillText(cut, x, y);
    return ctx.measureText(cut).width;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = EXPORTPANEL;
