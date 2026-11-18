// PointillViz — the Design canvas's drawing: one display list, three outputs.
//
// ops(design, env) turns a design (designModel.js) into a flat list of
// drawing operations in page millimetres: rectangles, lines, polygons,
// ellipses, text, images (a crop of a source) and colour ramps. The same list
// is drawn on screen and into the PNG (toCanvas), written as an SVG (toSVG)
// and as a PDF (toPDF), so what the canvas shows is what every file holds.
//
// env.measure(text, pt, bold, italic) -> mm; env.source(pic) -> { img, w, h }
// or null while a picture loads (or when its file is gone).
const DESIGN_DRAW = {
  M: () => DESIGN_MODEL,
  SVG_NS: "http://www.w3.org/2000/svg",

  // ---- the display list ---------------------------------------------------------
  ops(d, env) {
    const M = this.M();
    const out = [];
    const P = d.page;
    const ink = M.isDark(P.bg === "none" ? "#ffffff" : P.bg) ? "#ffffff" : "#000000";
    if (P.bg !== "none") out.push({ op: "rect", x: 0, y: 0, w: P.w, h: P.h, fill: P.bg });
    const order = M.letterOrder(d);
    for (const el of d.elements) {
      if (el.type === "picture") this._picture(out, d, el, env, ink);
      else if (el.type === "text") this._text(out, d, el, env);
      else if (el.type === "shape") this._shape(out, el);
    }
    for (const el of d.elements) {
      if (el.type !== "picture" || !el.insetOf) continue;
      const r = M.regionBox(d, el);
      if (!r) continue;
      const color = el.frame.color || (M.isDark(M.groundOf(d, r.parent)) ? "#ffffff" : "#000000");
      out.push({ op: "rect", x: r.x, y: r.y, w: r.w, h: r.h, stroke: color, lw: el.frame.width });
      if (el.frame.connect) {
        const lineColor = el.frame.color || ink;
        for (const [x1, y1, x2, y2] of M.connectors(r, el)) out.push({ op: "line", x1, y1, x2, y2, stroke: lineColor, lw: el.frame.width * 0.8 });
      }
    }
    for (const el of d.elements) {
      if (el.type !== "picture") continue;
      const parts = M.parts(d, el, env.measure, order);
      this._parts(out, d, el, parts, env, ink);
    }
    return out;
  },

  _picture(out, d, pic, env, ink) {
    const M = this.M();
    const got = env.source(pic);
    if (!got) {
      out.push({ op: "rect", x: pic.x, y: pic.y, w: pic.w, h: pic.h, fill: "#d9dbe3", r: pic.radius });
      out.push({ op: "text", x: pic.x + pic.w / 2, y: pic.y + pic.h / 2, text: env.missing && env.missing(pic) ? "Picture not found" : "Loading…",
                 pt: 7, color: "#555770", align: "center" });
      return;
    }
    const c = M.cropPx(pic);
    const kx = got.w / pic.src.pxW, ky = got.h / pic.src.pxH;
    out.push({ op: "image", pic: pic.id, img: got.img, key: got.key,
               sx: c.sx * kx, sy: c.sy * ky, sw: c.sw * kx, sh: c.sh * ky,
               x: pic.x, y: pic.y, w: pic.w, h: pic.h, r: pic.radius || 0 });
    if (pic.border > 0) out.push({ op: "rect", x: pic.x, y: pic.y, w: pic.w, h: pic.h, stroke: ink, lw: pic.border, r: pic.radius || 0 });
  },

  _text(out, d, el, env) {
    const M = this.M();
    const b = M.textBox(d, el, env.measure);
    const fs = b.pt * M.PT_MM, lh = fs * M.LINE;
    const ax = el.align === "center" ? el.x + el.w / 2 : el.align === "right" ? el.x + el.w : el.x;
    b.lines.forEach((line, i) => {
      if (!line) return;
      out.push({ op: "text", x: ax, y: el.y + i * lh + M.BASE * fs, text: line, pt: b.pt,
                 bold: el.bold, italic: el.italic, color: el.color, align: el.align });
    });
  },

  _shape(out, el) {
    const dash = el.dash ? [el.width * 4, el.width * 2.5] : null;
    if (el.shape === "rect" || el.shape === "ellipse") {
      const x = Math.min(el.x1, el.x2), y = Math.min(el.y1, el.y2), w = Math.abs(el.x2 - el.x1), h = Math.abs(el.y2 - el.y1);
      if (el.shape === "rect") out.push({ op: "rect", x, y, w, h, fill: el.fill || null, stroke: el.stroke, lw: el.width, dash });
      else out.push({ op: "ellipse", cx: x + w / 2, cy: y + h / 2, rx: w / 2, ry: h / 2, fill: el.fill || null, stroke: el.stroke, lw: el.width, dash });
      return;
    }
    let { x1, y1, x2, y2 } = el;
    const len = Math.hypot(x2 - x1, y2 - y1);
    if (len < 1e-6) return;
    const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
    const hl = Math.max(1.4, el.width * 4.5), hw = hl * 0.42;
    const head = (tx, ty, sx, sy) => {
      const bx = tx - sx * hl, by = ty - sy * hl;
      out.push({ op: "poly", pts: [[tx, ty], [bx - sy * hw, by + sx * hw], [bx + sy * hw, by - sx * hw]], fill: el.stroke });
    };
    const ends = el.shape === "arrow" ? el.head : "none";
    const cut = Math.min(hl * 0.85, len * 0.45);
    let lx1 = x1, ly1 = y1, lx2 = x2, ly2 = y2;
    if (ends === "end" || ends === "both") { lx2 = x2 - ux * cut; ly2 = y2 - uy * cut; }
    if (ends === "both") { lx1 = x1 + ux * cut; ly1 = y1 + uy * cut; }
    out.push({ op: "line", x1: lx1, y1: ly1, x2: lx2, y2: ly2, stroke: el.stroke, lw: el.width, dash, cap: "round" });
    if (ends === "end" || ends === "both") head(x2, y2, ux, uy);
    if (ends === "both") head(x1, y1, -ux, -uy);
  },

  _parts(out, d, pic, parts, env, ink) {
    const M = this.M();
    const ground = M.groundOf(d, pic);
    const inkIn = M.isDark(ground) ? "#ffffff" : "#000000";
    if (parts.letter) {
      const p = parts.letter, fs = p.pt * M.PT_MM;
      out.push({ op: "text", x: p.x, y: p.y + M.BASE * fs, text: p.text, pt: p.pt, bold: true, color: ink, align: "left" });
    }
    if (parts.title) {
      const p = parts.title, fs = p.pt * M.PT_MM;
      out.push({ op: "text", x: p.x, y: p.y + M.BASE * fs, text: p.text, pt: p.pt, bold: pic.title.bold, italic: pic.title.italic,
                 color: p.inside ? inkIn : ink, align: "left", maxW: p.w });
    }
    if (parts.key) this._key(out, pic, parts.key, pic.key.place === "inside" ? inkIn : ink);
    if (parts.scalebar) {
      const p = parts.scalebar, sb = p.bar, fs = p.pt * M.PT_MM;
      const color = pic.scalebar.color === "auto" ? inkIn : pic.scalebar.color;
      const bx = p.x + (p.w - sb.mm) / 2;
      out.push({ op: "rect", x: bx, y: p.y, w: sb.mm, h: pic.scalebar.thick, fill: color });
      if (pic.scalebar.label) {
        out.push({ op: "text", x: p.x + p.w / 2, y: p.y + pic.scalebar.thick + 0.5 + M.BASE * fs, text: sb.label, pt: p.pt, color, align: "center" });
      }
    }
  },

  // The ramp a bar key draws: the legend's own stops, else its palette.
  stopsOf(lg) {
    if (Array.isArray(lg.stops) && lg.stops.length > 1) return lg.stops.map((s) => [s[0] | 0, s[1] | 0, s[2] | 0]);
    const fn = lg.palette === "plasma" && typeof plasma === "function" ? plasma
             : lg.palette === "icefire" && typeof icefire === "function" ? icefire
             : typeof viridis === "function" ? viridis : null;
    const out = [];
    for (let i = 0; i < 16; i++) {
      const t = i / 15;
      out.push(fn ? fn(t).map((v) => v | 0) : [Math.round(68 + t * 185), Math.round(1 + t * 230), Math.round(84 - t * 47)]);
    }
    return out;
  },

  _key(out, pic, box, ink) {
    const M = this.M();
    const L = box.layout, lg = pic.src.legend;
    const fs = L.pt * M.PT_MM, lh = fs * M.LINE;
    const muted = ink === "#ffffff" ? "#d0d2dc" : "#333333";
    let y = box.y;
    if (L.title) { out.push({ op: "text", x: box.x, y: y + M.BASE * fs, text: L.title, pt: L.pt, italic: L.italic, color: ink, align: "left", maxW: box.w }); y += L.titleH; }
    if (L.kind === "bar") {
      const stops = this.stopsOf(lg);
      if (L.orient === "v") {
        if (L.caption) { out.push({ op: "text", x: box.x, y: y + M.BASE * fs, text: L.caption, pt: L.pt, color: muted, align: "left" }); y += L.capH; }
        out.push({ op: "gradient", x: box.x, y, w: L.thick, h: L.len, stops: stops.slice().reverse(), dir: "v" });
        const lx = box.x + L.thick + 0.8;
        out.push({ op: "text", x: lx, y: y + M.BASE * fs, text: L.hi, pt: L.pt, color: muted, align: "left" });
        out.push({ op: "text", x: lx, y: y + L.len, text: L.lo, pt: L.pt, color: muted, align: "left" });
        return;
      }
      out.push({ op: "gradient", x: box.x, y, w: L.len, h: L.thick, stops, dir: "h" });
      const ty = y + L.thick + 0.6 + M.BASE * fs;
      out.push({ op: "text", x: box.x, y: ty, text: L.lo, pt: L.pt, color: muted, align: "left" });
      out.push({ op: "text", x: box.x + L.len, y: ty, text: L.hi, pt: L.pt, color: muted, align: "right" });
      if (L.caption) out.push({ op: "text", x: box.x + L.len / 2, y: ty, text: L.caption, pt: L.pt, color: muted, align: "center" });
      return;
    }
    L.items.forEach((s, i) => {
      const c = Math.floor(i / L.rows), r = i % L.rows;
      const x = box.x + c * (L.colW + L.colGap), top = y + r * L.lineH;
      out.push({ op: "rect", x, y: top + (L.lineH - L.box) / 2, w: L.box, h: L.box, fill: s.color });
      out.push({ op: "text", x: x + L.box + L.gapIn, y: top + M.BASE * fs, text: String(s.label), pt: L.pt, color: ink, align: "left" });
    });
  },

  // ---- canvas ------------------------------------------------------------------------
  font(pt, bold, italic, pxPerMm) {
    const M = this.M();
    return `${italic ? "italic " : ""}${bold ? "700" : "400"} ${(pt * M.PT_MM * pxPerMm).toFixed(3)}px ${M.FONT}`;
  },
  // Draw a display list into a 2D context at k px per mm, offset by (ox, oy) px.
  toCanvas(ctx, list, k, ox, oy) {
    const X = (v) => (ox || 0) + v * k, Y = (v) => (oy || 0) + v * k;
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    for (const o of list) {
      if (o.op === "rect") {
        ctx.beginPath();
        if (o.r > 0 && ctx.roundRect) ctx.roundRect(X(o.x), Y(o.y), o.w * k, o.h * k, o.r * k);
        else ctx.rect(X(o.x), Y(o.y), o.w * k, o.h * k);
        if (o.fill) { ctx.fillStyle = o.fill; ctx.fill(); }
        if (o.stroke) { ctx.strokeStyle = o.stroke; ctx.lineWidth = Math.max(0.5, o.lw * k); ctx.setLineDash(o.dash ? o.dash.map((v) => v * k) : []); ctx.stroke(); ctx.setLineDash([]); }
      } else if (o.op === "line") {
        ctx.beginPath(); ctx.moveTo(X(o.x1), Y(o.y1)); ctx.lineTo(X(o.x2), Y(o.y2));
        ctx.strokeStyle = o.stroke; ctx.lineWidth = Math.max(0.5, o.lw * k); ctx.lineCap = o.cap || "butt";
        ctx.setLineDash(o.dash ? o.dash.map((v) => v * k) : []); ctx.stroke(); ctx.setLineDash([]);
      } else if (o.op === "poly") {
        ctx.beginPath(); o.pts.forEach(([x, y], i) => (i ? ctx.lineTo(X(x), Y(y)) : ctx.moveTo(X(x), Y(y)))); ctx.closePath();
        ctx.fillStyle = o.fill; ctx.fill();
      } else if (o.op === "ellipse") {
        ctx.beginPath(); ctx.ellipse(X(o.cx), Y(o.cy), Math.max(0.1, o.rx * k), Math.max(0.1, o.ry * k), 0, 0, Math.PI * 2);
        if (o.fill) { ctx.fillStyle = o.fill; ctx.fill(); }
        if (o.stroke) { ctx.strokeStyle = o.stroke; ctx.lineWidth = Math.max(0.5, o.lw * k); ctx.setLineDash(o.dash ? o.dash.map((v) => v * k) : []); ctx.stroke(); ctx.setLineDash([]); }
      } else if (o.op === "text") {
        ctx.font = this.font(o.pt, o.bold, o.italic, k);
        ctx.fillStyle = o.color || "#000000";
        ctx.textAlign = o.align || "left";
        ctx.textBaseline = "alphabetic";
        let t = o.text;
        if (o.maxW > 0) t = this.fitText(ctx, t, o.maxW * k);
        ctx.fillText(t, X(o.x), Y(o.y));
      } else if (o.op === "image") {
        if (!o.img || !(o.sw > 0) || !(o.sh > 0)) continue;
        ctx.save();
        if (o.r > 0 && ctx.roundRect) { ctx.beginPath(); ctx.roundRect(X(o.x), Y(o.y), o.w * k, o.h * k, o.r * k); ctx.clip(); }
        ctx.drawImage(o.img, o.sx, o.sy, o.sw, o.sh, X(o.x), Y(o.y), o.w * k, o.h * k);
        ctx.restore();
      } else if (o.op === "gradient") {
        const g = o.dir === "v" ? ctx.createLinearGradient(0, Y(o.y), 0, Y(o.y + o.h)) : ctx.createLinearGradient(X(o.x), 0, X(o.x + o.w), 0);
        o.stops.forEach((s, i) => g.addColorStop(i / Math.max(1, o.stops.length - 1), `rgb(${s[0]},${s[1]},${s[2]})`));
        ctx.fillStyle = g; ctx.fillRect(X(o.x), Y(o.y), o.w * k, o.h * k);
      }
    }
    ctx.restore();
  },
  fitText(ctx, text, maxPx) {
    if (ctx.measureText(text).width <= maxPx) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (ctx.measureText(text.slice(0, mid) + "…").width <= maxPx) lo = mid; else hi = mid - 1; }
    return text.slice(0, lo) + "…";
  },

  // A text measurer on a 2D context, in mm.
  measurer() {
    const c = (typeof document !== "undefined" ? document.createElement("canvas") : null);
    const ctx = c && c.getContext("2d");
    const M = this.M();
    const cache = new Map();
    return (text, pt, bold, italic) => {
      if (!ctx) return String(text || "").length * pt * M.PT_MM * 0.55;
      const key = `${bold ? 1 : 0}${italic ? 1 : 0}|${text}`;
      let w100 = cache.get(key);
      if (w100 == null) {
        ctx.font = `${italic ? "italic " : ""}${bold ? "700" : "400"} 100px ${M.FONT}`;
        w100 = ctx.measureText(String(text == null ? "" : text)).width;
        if (cache.size > 4000) cache.clear();
        cache.set(key, w100);
      }
      return (w100 / 100) * pt * M.PT_MM;
    };
  },

  // The page as a canvas at `dpi`.
  renderPNG(d, env, dpi) {
    const k = (dpi || 300) / 25.4;
    const W = Math.max(1, Math.round(d.page.w * k)), H = Math.max(1, Math.round(d.page.h * k));
    const cv = document.createElement("canvas");
    cv.width = W; cv.height = H;
    const ctx = cv.getContext("2d");
    this.toCanvas(ctx, this.ops(d, env), k, 0, 0);
    return cv;
  },

  // ---- pixels for the vector files ---------------------------------------------------------
  // The crop an image op shows, as its own canvas: at the source's own
  // resolution, but no finer than `dpi` needs at the size it is printed.
  cropCanvas(o, dpi) {
    const need = Math.max(1, (o.w / 25.4) * (dpi || 300) * 1.25);
    const s = Math.min(1, need / o.sw);
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(o.sw * s)); cv.height = Math.max(1, Math.round(o.sh * s));
    const ctx = cv.getContext("2d");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(o.img, o.sx, o.sy, o.sw, o.sh, 0, 0, cv.width, cv.height);
    return cv;
  },
  rampCanvas(o) {
    const cv = document.createElement("canvas");
    const n = 256;
    cv.width = o.dir === "v" ? 1 : n; cv.height = o.dir === "v" ? n : 1;
    const ctx = cv.getContext("2d");
    const g = o.dir === "v" ? ctx.createLinearGradient(0, 0, 0, n) : ctx.createLinearGradient(0, 0, n, 0);
    o.stops.forEach((s, i) => g.addColorStop(i / Math.max(1, o.stops.length - 1), `rgb(${s[0]},${s[1]},${s[2]})`));
    ctx.fillStyle = g; ctx.fillRect(0, 0, cv.width, cv.height);
    return cv;
  },

  // ---- SVG ------------------------------------------------------------------------------------
  esc(s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;"); },
  toSVG(d, list, dpi, measure) {
    const M = this.M();
    const n = (v) => +(+v).toFixed(3);
    const parts = [];
    const defs = [];
    let gid = 0;
    const dashAttr = (o) => (o.dash ? ` stroke-dasharray="${o.dash.map(n).join(" ")}"` : "");
    for (const o of list) {
      if (o.op === "rect") {
        parts.push(`<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}"${o.r > 0 ? ` rx="${n(o.r)}"` : ""}`
          + ` fill="${o.fill || "none"}"${o.stroke ? ` stroke="${o.stroke}" stroke-width="${n(o.lw)}"${dashAttr(o)}` : ""}/>`);
      } else if (o.op === "line") {
        parts.push(`<line x1="${n(o.x1)}" y1="${n(o.y1)}" x2="${n(o.x2)}" y2="${n(o.y2)}" stroke="${o.stroke}" stroke-width="${n(o.lw)}"`
          + ` stroke-linecap="${o.cap || "butt"}"${dashAttr(o)}/>`);
      } else if (o.op === "poly") {
        parts.push(`<polygon points="${o.pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" fill="${o.fill}"/>`);
      } else if (o.op === "ellipse") {
        parts.push(`<ellipse cx="${n(o.cx)}" cy="${n(o.cy)}" rx="${n(o.rx)}" ry="${n(o.ry)}" fill="${o.fill || "none"}"`
          + `${o.stroke ? ` stroke="${o.stroke}" stroke-width="${n(o.lw)}"${dashAttr(o)}` : ""}/>`);
      } else if (o.op === "text") {
        let t = o.text;
        if (o.maxW > 0 && measure) t = this._fitMeasured(t, o.maxW, o.pt, o.bold, o.italic, measure);
        const anchor = o.align === "center" ? "middle" : o.align === "right" ? "end" : "start";
        parts.push(`<text x="${n(o.x)}" y="${n(o.y)}" font-family="Helvetica, Arial, sans-serif" font-size="${n(o.pt * M.PT_MM)}"`
          + `${o.bold ? ' font-weight="bold"' : ""}${o.italic ? ' font-style="italic"' : ""} fill="${o.color || "#000000"}"`
          + `${anchor !== "start" ? ` text-anchor="${anchor}"` : ""}>${this.esc(t)}</text>`);
      } else if (o.op === "image") {
        if (!o.img) continue;
        const url = this.cropCanvas(o, dpi).toDataURL("image/png");
        let clip = "";
        if (o.r > 0) {
          const id = `c${++gid}`;
          defs.push(`<clipPath id="${id}"><rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" rx="${n(o.r)}"/></clipPath>`);
          clip = ` clip-path="url(#${id})"`;
        }
        parts.push(`<image x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" preserveAspectRatio="none"${clip}`
          + ` href="${url}" xlink:href="${url}"/>`);
      } else if (o.op === "gradient") {
        const id = `g${++gid}`;
        const stops = o.stops.map((s, i) => `<stop offset="${n(i / Math.max(1, o.stops.length - 1))}" stop-color="rgb(${s[0]},${s[1]},${s[2]})"/>`).join("");
        defs.push(`<linearGradient id="${id}" x1="0" y1="0" x2="${o.dir === "v" ? 0 : 1}" y2="${o.dir === "v" ? 1 : 0}">${stops}</linearGradient>`);
        parts.push(`<rect x="${n(o.x)}" y="${n(o.y)}" width="${n(o.w)}" height="${n(o.h)}" fill="url(#${id})"/>`);
      }
    }
    const W = n(d.page.w), H = n(d.page.h);
    return `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="${this.SVG_NS}" xmlns:xlink="http://www.w3.org/1999/xlink"`
      + ` width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">\n<title>${this.esc(d.name || "Figure")}</title>\n`
      + (defs.length ? `<defs>${defs.join("")}</defs>\n` : "") + parts.join("\n") + "\n</svg>\n";
  },
  _fitMeasured(text, maxW, pt, bold, italic, measure) {
    if (measure(text, pt, bold, italic) <= maxW) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (measure(text.slice(0, mid) + "…", pt, bold, italic) <= maxW) lo = mid; else hi = mid - 1; }
    return text.slice(0, lo) + "…";
  },

  // ---- PDF ------------------------------------------------------------------------------------
  // Text a standard PDF font can write (Windows-1252); anything else is set
  // as a small picture of the same text instead.
  _pdfSafe(s) { return /^[\x20-\x7E -ÿ–—‘’“”•…€]*$/.test(s); },
  toPDF(d, list, dpi, measure) {
    const M = this.M();
    const lib = (typeof window !== "undefined" && window.jspdf) ? window.jspdf.jsPDF : null;
    if (!lib) throw new Error("the PDF library is not loaded");
    const W = d.page.w, H = d.page.h;
    const doc = new lib({ unit: "mm", format: [W, H], orientation: W > H ? "landscape" : "portrait", compress: true });
    const rgb = (c) => M.rgb(c) || [0, 0, 0];
    const dash = (o) => { try { doc.setLineDashPattern(o.dash ? o.dash : [], 0); } catch (_) {} };
    const style = (o) => (o.fill && o.stroke ? "FD" : o.fill ? "F" : "S");
    for (const o of list) {
      if (o.op === "rect" || o.op === "ellipse") {
        if (!o.fill && !o.stroke) continue;
        if (o.fill) { const c = rgb(o.fill); doc.setFillColor(c[0], c[1], c[2]); }
        if (o.stroke) { const c = rgb(o.stroke); doc.setDrawColor(c[0], c[1], c[2]); doc.setLineWidth(o.lw || 0.2); dash(o); }
        if (o.op === "ellipse") doc.ellipse(o.cx, o.cy, Math.max(0.01, o.rx), Math.max(0.01, o.ry), style(o));
        else if (o.r > 0) doc.roundedRect(o.x, o.y, o.w, o.h, o.r, o.r, style(o));
        else doc.rect(o.x, o.y, o.w, o.h, style(o));
        if (o.stroke) dash({});
      } else if (o.op === "line") {
        const c = rgb(o.stroke); doc.setDrawColor(c[0], c[1], c[2]); doc.setLineWidth(o.lw || 0.2);
        try { doc.setLineCap(o.cap === "round" ? "round" : "butt"); } catch (_) {}
        dash(o); doc.line(o.x1, o.y1, o.x2, o.y2); dash({});
      } else if (o.op === "poly") {
        const c = rgb(o.fill); doc.setFillColor(c[0], c[1], c[2]);
        if (o.pts.length === 3) doc.triangle(o.pts[0][0], o.pts[0][1], o.pts[1][0], o.pts[1][1], o.pts[2][0], o.pts[2][1], "F");
        else {
          const [x0, y0] = o.pts[0];
          doc.lines(o.pts.slice(1).map(([x, y], i) => { const [px, py] = o.pts[i]; return [x - px, y - py]; }), x0, y0, [1, 1], "F", true);
        }
      } else if (o.op === "text") {
        let t = o.text;
        if (o.maxW > 0 && measure) t = this._fitMeasured(t, o.maxW, o.pt, o.bold, o.italic, measure);
        if (!t) continue;
        if (this._pdfSafe(t)) {
          doc.setFont("helvetica", o.bold && o.italic ? "bolditalic" : o.bold ? "bold" : o.italic ? "italic" : "normal");
          doc.setFontSize(o.pt);
          const c = rgb(o.color); doc.setTextColor(c[0], c[1], c[2]);
          doc.text(t, o.x, o.y, { align: o.align || "left", baseline: "alphabetic" });
        } else {
          const pic = this._textPicture(o, t, dpi, measure);
          if (pic) doc.addImage(pic.canvas, "PNG", pic.x, pic.y, pic.w, pic.h);
        }
      } else if (o.op === "image") {
        if (!o.img) continue;
        const cv = this.cropCanvas(o, dpi);
        if (o.r > 0) {
          doc.saveGraphicsState();
          doc.roundedRect(o.x, o.y, o.w, o.h, o.r, o.r, null);
          doc.clip();
          doc.discardPath();
          doc.addImage(cv, "PNG", o.x, o.y, o.w, o.h, undefined, "FAST");
          doc.restoreGraphicsState();
        } else doc.addImage(cv, "PNG", o.x, o.y, o.w, o.h, undefined, "FAST");
      } else if (o.op === "gradient") {
        doc.addImage(this.rampCanvas(o), "PNG", o.x, o.y, o.w, o.h);
      }
    }
    return new Uint8Array(doc.output("arraybuffer"));
  },
  // A text op the PDF fonts cannot write, as a picture of itself.
  _textPicture(o, text, dpi, measure) {
    const M = this.M();
    const k = (dpi || 300) / 25.4;
    const fs = o.pt * M.PT_MM;
    const w = (measure ? measure(text, o.pt, o.bold, o.italic) : text.length * fs * 0.55) + fs * 0.2;
    const h = fs * M.LINE;
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.ceil(w * k)); cv.height = Math.max(1, Math.ceil(h * k));
    const ctx = cv.getContext("2d");
    ctx.font = this.font(o.pt, o.bold, o.italic, k);
    ctx.fillStyle = o.color || "#000000";
    ctx.textBaseline = "alphabetic";
    ctx.fillText(text, fs * 0.1 * k, M.BASE * fs * k);
    const left = o.align === "center" ? o.x - w / 2 : o.align === "right" ? o.x - w : o.x;
    return { canvas: cv, x: left - fs * 0.1, y: o.y - M.BASE * fs, w, h };
  },

  // ---- pixels of a source ------------------------------------------------------------------------
  _pixels(img, maxSide) {
    const w0 = img.naturalWidth || img.width, h0 = img.naturalHeight || img.height;
    const s = maxSide ? Math.min(1, maxSide / Math.max(w0, h0)) : 1;
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(w0 * s)); cv.height = Math.max(1, Math.round(h0 * s));
    const ctx = cv.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, cv.width, cv.height);
    return { cv, ctx, data: ctx.getImageData(0, 0, cv.width, cv.height) };
  },
  // The ground of a picture taken away: each pixel keeps what differs from
  // `ground` as colour and alpha (the colour-to-alpha rule), so the cells
  // stand on whatever the page has behind them, edges included.
  knockout(img, ground) {
    const M = this.M();
    const g = M.rgb(ground) || [0, 0, 0];
    const { cv, ctx, data } = this._pixels(img);
    const px = data.data;
    for (let i = 0; i < px.length; i += 4) {
      let a = 0;
      for (let c = 0; c < 3; c++) {
        const v = px[i + c], b = g[c];
        const ac = v > b ? (v - b) / Math.max(1, 255 - b) : v < b ? (b - v) / Math.max(1, b) : 0;
        if (ac > a) a = ac;
      }
      a *= px[i + 3] / 255;
      if (a < 0.012) { px[i + 3] = 0; continue; }
      for (let c = 0; c < 3; c++) px[i + c] = Math.max(0, Math.min(255, Math.round((px[i + c] - g[c]) / a + g[c])));
      px[i + 3] = Math.round(a * 255);
    }
    ctx.putImageData(data, 0, 0);
    return cv;
  },
  // The part of a picture that is not ground, as crop fractions with a
  // little room around it.
  trim(img, ground) {
    const M = this.M();
    const g = M.rgb(ground) || null;
    const { cv, data } = this._pixels(img, 600);
    const px = data.data, W = cv.width, H = cv.height;
    const ref = g || [px[0], px[1], px[2]];
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = (y * W + x) * 4;
        if (px[i + 3] < 8) continue;
        const dd = Math.max(Math.abs(px[i] - ref[0]), Math.abs(px[i + 1] - ref[1]), Math.abs(px[i + 2] - ref[2]));
        if (dd > 24) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
    }
    if (x1 < 0) return null;
    const pad = 0.02 * Math.max(x1 - x0, y1 - y0);
    const fx0 = Math.max(0, (x0 - pad) / W), fy0 = Math.max(0, (y0 - pad) / H);
    const fx1 = Math.min(1, (x1 + 1 + pad) / W), fy1 = Math.min(1, (y1 + 1 + pad) / H);
    return { x: fx0, y: fy0, w: fx1 - fx0, h: fy1 - fy0 };
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = DESIGN_DRAW;
