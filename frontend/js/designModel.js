// PointillViz — the Design canvas's model: a figure page as plain data.
//
// A DESIGN is one page and the things placed on it, all in millimetres of
// the printed page. Nothing here touches the DOM, a canvas or the viewer:
// text widths come in through a `measure(text, pt, bold, italic)` function
// (mm), so the same arithmetic runs in the browser and in a test.
//
// ELEMENTS
//   picture  a picture of the export folder (a kept view, a plot, a figure),
//            with its crop (fractions of the source pixels) and the parts
//            that belong to it: its panel letter, title, colour key and
//            scale bar. A part is not an element of its own: it is anchored
//            to its picture, follows it when the picture moves or resizes,
//            and is selected, dragged and switched off as `<id>/<part>`.
//            A picture with `insetOf` is a zoom inset of another picture of
//            the same source; its crop is drawn on the parent as a region
//            box (`<id>/region`), joined to the inset by two lines.
//   text     free text, wrapped to its width.
//   shape    arrow, line, box or ellipse.
//
// The page draws back to front in `elements` order; a picture's parts are
// drawn above every picture, in the order letter, title, key, scale bar.
const DESIGN_MODEL = {
  VERSION: 1,
  PT_MM: 25.4 / 72,               // millimetres per typographic point
  LINE: 1.2,                      // line height, in font sizes
  BASE: 0.88,                     // line top to baseline, in font sizes
  FONT: 'Helvetica, Arial, "Liberation Sans", "Nimbus Sans", sans-serif',
  MIN_SIDE: 3,                    // smallest picture side, mm
  AUTO_MIN_H: 30,                 // an auto-height page is never shorter
  MAX_PAGE: 1000,                 // and no side ever longer, mm
  PRESETS: [
    { id: "col1", label: "1 column", w: 89, h: null },
    { id: "col15", label: "1.5 columns", w: 120, h: null },
    { id: "col2", label: "2 columns", w: 183, h: null },
    { id: "a4", label: "A4", w: 210, h: 297 },
    { id: "a4l", label: "A4 landscape", w: 297, h: 210 },
    { id: "letter", label: "Letter", w: 215.9, h: 279.4 },
    { id: "slide", label: "Slide 16:9", w: 338.7, h: 190.5 },
    { id: "custom", label: "Custom", w: null, h: null },
  ],
  NICE: [1, 2, 5],
  PARTS: ["letter", "title", "key", "scalebar"],

  // ---- creating --------------------------------------------------------------
  create(opts) {
    const o = opts || {};
    return {
      version: this.VERSION,
      name: o.name || "Figure 1",
      itemId: null,
      folderId: o.folderId || null,
      dataset: o.dataset || "",
      seq: 0,
      page: {
        preset: "col2", w: 183, h: 120, autoH: true, bg: "#ffffff",
        margin: 4, gap: 3, snap: true, grid: false, gridStep: 5,
        letters: "lower", letterSize: 9, textSize: 7, dpi: 300,
        formats: { png: true, pdf: true, svg: false },
      },
      elements: [],
    };
  },

  newId(d) { d.seq = (d.seq || 0) + 1; return "e" + d.seq; },

  // A picture from an export item's stored picture. `src` carries what the
  // folder holds: the asset, its pixel size and, for a kept view, the CSS
  // size it was taken at, its ground colour, its colour key and its scale.
  picture(d, src, rect) {
    const isView = src.kind === "view";
    const hasKey = !!(src.legend && (src.legend.kind === "bar"
      || (src.legend.kind === "swatches" && Array.isArray(src.legend.swatches) && src.legend.swatches.length)));
    const hasScale = !!(src.scale && src.scale.pxPerUnit > 0);
    const w = rect && rect.w > 0 ? rect.w : 60;
    const el = {
      id: this.newId(d), type: "picture",
      src: {
        item: src.item || null, kind: src.kind || "view", dataset: src.dataset || d.dataset || "",
        asset: src.asset ? { id: src.asset.id, ext: src.asset.ext } : null,
        pxW: src.pxW || 1, pxH: src.pxH || 1, cssW: src.cssW || src.pxW || 1, cssH: src.cssH || src.pxH || 1,
        title: src.title || "", bg: src.bg || null,
        legend: hasKey ? JSON.parse(JSON.stringify(src.legend)) : null,
        scale: hasScale ? { pxPerUnit: +src.scale.pxPerUnit, unit: String(src.scale.unit || ""), plane: !!src.scale.plane } : null,
      },
      x: rect && Number.isFinite(rect.x) ? rect.x : d.page.margin,
      y: rect && Number.isFinite(rect.y) ? rect.y : d.page.margin,
      w, h: 0,
      crop: { x: 0, y: 0, w: 1, h: 1 },
      knockout: false, border: 0, radius: 0,
      insetOf: null, frame: { color: null, width: 0.3, connect: true },
      letter: { on: isView, text: null, dx: 0, dy: 0 },
      title: { on: false, text: null, dx: 0, dy: 0, size: null, bold: false, italic: false, inside: false },
      // A long list of types shows the most abundant first (the legend's
      // own order); the rest are one click away.
      key: { on: isView && hasKey, place: "below", dx: 0, dy: 0, cols: 0, size: null, showTitle: true,
             titleText: null, italic: null, orient: "h", length: null, caption: null, hidden: [],
             max: hasKey && src.legend.kind === "swatches" && src.legend.swatches.length > 16 ? 12 : 0 },
      scalebar: { on: isView && hasScale, corner: "bl", dx: 0, dy: 0, units: null, color: "auto",
                  thick: 0.6, label: true, size: null },
    };
    el.h = this.heightFor(el, el.w);
    d.elements.push(el);
    return el;
  },

  text(d, rect, text, style) {
    const s = style || {};
    const el = {
      id: this.newId(d), type: "text",
      x: rect.x, y: rect.y, w: Math.max(4, rect.w || 40),
      text: text == null ? "Text" : String(text),
      size: s.size || null, bold: !!s.bold, italic: !!s.italic,
      color: s.color || "#000000", align: s.align || "left",
    };
    d.elements.push(el);
    return el;
  },

  shape(d, kind, a, b, style) {
    const s = style || {};
    const el = {
      id: this.newId(d), type: "shape", shape: kind,
      x1: a.x, y1: a.y, x2: b.x, y2: b.y,
      stroke: s.stroke || "#000000", width: s.width || 0.35, dash: !!s.dash,
      head: kind === "arrow" ? (s.head || "end") : "none",
      fill: s.fill || null,
    };
    d.elements.push(el);
    return el;
  },

  // ---- reading -----------------------------------------------------------------
  find(d, id) {
    const base = String(id || "").split("/")[0];
    return d.elements.find((e) => e.id === base) || null;
  },
  partOf(id) { const p = String(id || "").split("/"); return p.length > 1 ? p[1] : null; },
  pictures(d) { return d.elements.filter((e) => e.type === "picture"); },
  isDark(color) {
    const rgb = this.rgb(color);
    if (!rgb) return false;
    return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2] < 110;
  },
  rgb(color) {
    const s = String(color || "").trim();
    let m = /^#([0-9a-f]{3})$/i.exec(s);
    if (m) return [0, 1, 2].map((i) => parseInt(m[1][i] + m[1][i], 16));
    m = /^#([0-9a-f]{6})/i.exec(s);
    if (m) return [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16));
    m = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(s);
    if (m) return [+m[1], +m[2], +m[3]];
    return null;
  },
  hex(rgb) { return "#" + rgb.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join(""); },

  // The ground a picture shows behind its cells: the page's when its own
  // background is removed, else the source's.
  groundOf(d, pic) {
    if (pic.knockout || !pic.src.bg) return d.page.bg === "none" ? "#ffffff" : d.page.bg;
    return pic.src.bg;
  },

  // The source pixels a picture shows: its crop, in source pixels.
  cropPx(pic) {
    const c = pic.crop;
    return { sx: c.x * pic.src.pxW, sy: c.y * pic.src.pxH, sw: c.w * pic.src.pxW, sh: c.h * pic.src.pxH };
  },
  // Height for a width: the crop keeps its shape.
  heightFor(pic, w) {
    const c = this.cropPx(pic);
    return w * (c.sh / Math.max(1e-9, c.sw));
  },
  aspect(pic) { const c = this.cropPx(pic); return c.sw / Math.max(1e-9, c.sh); },

  // ---- scale bar -----------------------------------------------------------------
  // mm on the page per data unit: the picture shows crop.w x cssW CSS px
  // across its width, and the view drew pxPerUnit CSS px per unit.
  mmPerUnit(pic) {
    const s = pic.src.scale;
    if (!s || !(s.pxPerUnit > 0)) return null;
    const cssAcross = pic.crop.w * pic.src.cssW;
    return cssAcross > 0 ? (pic.w * s.pxPerUnit) / cssAcross : null;
  },
  niceAtMost(v) {
    if (!(v > 0)) return null;
    const p = Math.pow(10, Math.floor(Math.log10(v)));
    let best = p;
    for (const n of this.NICE) if (n * p <= v * 1.0000001) best = n * p;
    return best;
  },
  unitLabel(units, unit) {
    const u = String(unit || "").trim();
    const micro = /^(um|µm|μm|micron|microns|micrometer|micrometers|micrometre|micrometres)$/i.test(u);
    const fmt = (v) => (Math.abs(v - Math.round(v)) < 1e-9 ? String(Math.round(v)) : String(+v.toPrecision(3)));
    if (micro) return units >= 1000 ? `${fmt(units / 1000)} mm` : `${fmt(units)} µm`;
    return u ? `${fmt(units)} ${u}` : fmt(units);
  },
  // {units, mm, label} for the picture's scale bar, or null without a scale.
  scaleBar(pic) {
    const mpu = this.mmPerUnit(pic);
    if (!mpu) return null;
    const sb = pic.scalebar;
    let units = Number(sb.units);
    if (!(units > 0)) units = this.niceAtMost(0.22 * pic.w / mpu);
    if (!(units > 0)) return null;
    const mm = units * mpu;
    return { units, mm, label: this.unitLabel(units, pic.src.scale.unit) + (pic.src.scale.plane ? " (approx.)" : "") };
  },

  // ---- letters ----------------------------------------------------------------------
  letterText(i, style) {
    let s = "", k = i + 1;
    while (k > 0) { const r = (k - 1) % 26; s = String.fromCharCode(97 + r) + s; k = Math.floor((k - 1) / 26); }
    return style === "upper" ? s.toUpperCase() : s;
  },
  // Lettered pictures in reading order: rows first (a picture whose top lies
  // within the first one's upper half joins its row), then left to right.
  letterOrder(d) {
    const pics = this.pictures(d).filter((p) => p.letter.on && !p.letter.text);
    const sorted = pics.slice().sort((a, b) => a.y - b.y || a.x - b.x);
    const rows = [];
    for (const p of sorted) {
      const row = rows.find((r) => p.y < r.top + 0.5 * r.h);
      if (row) row.items.push(p); else rows.push({ top: p.y, h: p.h, items: [p] });
    }
    const out = new Map();
    let i = 0;
    for (const r of rows) for (const p of r.items.sort((a, b) => a.x - b.x)) out.set(p.id, i++);
    return out;
  },
  letterFor(d, pic, order) {
    if (pic.letter.text) return pic.letter.text;
    const o = order || this.letterOrder(d);
    return o.has(pic.id) ? this.letterText(o.get(pic.id), d.page.letters) : "";
  },

  // ---- text ---------------------------------------------------------------------------
  wrap(text, maxW, pt, bold, italic, measure) {
    const out = [];
    for (const para of String(text == null ? "" : text).split("\n")) {
      const words = para.split(/(\s+)/);
      let line = "";
      for (const w of words) {
        const next = line + w;
        if (line && measure(next.trimEnd(), pt, bold, italic) > maxW) {
          out.push(line.trimEnd());
          line = w.trimStart();
        } else line = next;
      }
      out.push(line.trimEnd());
    }
    return out;
  },
  textBox(d, el, measure) {
    const pt = el.size || d.page.textSize;
    const lines = this.wrap(el.text, el.w, pt, el.bold, el.italic, measure);
    return { x: el.x, y: el.y, w: el.w, h: Math.max(1, lines.length) * pt * this.PT_MM * this.LINE, lines, pt };
  },

  // ---- the colour key --------------------------------------------------------------------
  fmtNum(v) {
    if (v == null || !Number.isFinite(v)) return "";
    const a = Math.abs(v);
    const s = a >= 100 ? String(Math.round(v)) : a >= 10 ? v.toFixed(1) : v.toFixed(2);
    return s.indexOf(".") >= 0 ? s.replace(/0+$/, "").replace(/\.$/, "") : s;
  },
  keyTitle(pic) {
    const lg = pic.src.legend, k = pic.key;
    if (k.titleText != null) return k.titleText;
    if (!lg) return "";
    return lg.kind === "bar" ? String(lg.label || lg.title || "") : String(lg.title || "");
  },
  // The letters of the pictures a shown key also serves: those with the same
  // colouring whose own key is off. Empty unless it serves more than one.
  keyServes(d, pic, order) {
    if (!d || !pic.src.legend) return "";
    const o = order || this.letterOrder(d);
    const same = JSON.stringify(pic.src.legend);
    const others = this.pictures(d).filter((p) => p !== pic && !p.key.on && !p.insetOf && p.src.legend && JSON.stringify(p.src.legend) === same);
    if (!others.length) return "";
    const letters = [pic].concat(others).map((p) => (p.letter.on ? this.letterFor(d, p, o) : "")).filter(Boolean);
    return letters.length > 1 ? letters.join(", ") : "";
  },
  keyItalic(pic) {
    if (pic.key.italic != null) return !!pic.key.italic;
    const lg = pic.src.legend;
    return !!(lg && lg.kind === "bar" && /^gene$/i.test(String(lg.title || "")) && lg.label);
  },
  keyCaption(pic) {
    if (pic.key.caption != null) return pic.key.caption;
    const lg = pic.src.legend;
    if (!lg || lg.kind !== "bar") return "";
    if (lg.unit === "log1p" || lg.scale === "log1p") return "log(counts)";
    return String(lg.unit || "");
  },
  // The key laid out against the room its placement gives it. Returns the
  // box (relative to its own top-left) and what draw needs.
  keyLayout(d, pic, measure, order) {
    const lg = pic.src.legend, k = pic.key;
    if (!lg) return null;
    const pt = k.size || Math.max(5, d.page.textSize - 1);
    const fs = pt * this.PT_MM;
    const lineH = fs * this.LINE;
    const serves = k.showTitle ? this.keyServes(d, pic, order) : "";
    const title = k.showTitle ? this.keyTitle(pic) + (serves ? ` (${serves})` : "") : "";
    const italic = this.keyItalic(pic);
    const titleH = title ? lineH : 0;
    if (lg.kind === "bar") {
      const caption = this.keyCaption(pic);
      const lo = this.fmtNum(lg.range ? lg.range[0] : null), hi = this.fmtNum(lg.range ? lg.range[1] : null);
      if (k.orient === "v") {
        const len = k.length > 0 ? k.length : Math.max(8, Math.min(30, pic.h * 0.6));
        const thick = Math.max(1, fs * 0.9);
        const labW = Math.max(measure(lo, pt, false, false), measure(hi, pt, false, false));
        const capW = caption ? measure(caption, pt, false, false) : 0;
        const w = Math.max(title ? measure(title, pt, false, italic) : 0, thick + 1 + labW, capW);
        return { kind: "bar", orient: "v", pt, title, italic, caption, lo, hi, len, thick, labW,
                 w, h: titleH + (caption ? lineH : 0) + len, titleH, capH: caption ? lineH : 0 };
      }
      const len = k.length > 0 ? k.length : Math.max(10, Math.min(36, pic.w * 0.45));
      const thick = Math.max(1, fs * 0.8);
      const w = Math.max(len, title ? measure(title, pt, false, italic) : 0);
      return { kind: "bar", orient: "h", pt, title, italic, caption, lo, hi, len, thick,
               w, h: titleH + thick + 0.6 + lineH, titleH };
    }
    const hidden = new Set(k.hidden || []);
    let sw = (lg.swatches || []).filter((s) => !hidden.has(s.label));
    if (k.max > 0) sw = sw.slice(0, k.max);
    const box = fs * 0.78, gapIn = fs * 0.45, colGap = fs * 1.2;
    let widest = 0;
    for (const s of sw) widest = Math.max(widest, measure(String(s.label), pt, false, false));
    const colW = box + gapIn + widest;
    let cols = Math.max(1, Math.round(k.cols) || 0);
    if (!k.cols) {
      if (k.place === "right") {
        const rowsFit = Math.max(1, Math.floor((pic.h - titleH) / lineH));
        cols = Math.max(1, Math.ceil(sw.length / rowsFit));
      } else {
        const room = Math.max(colW, pic.w);
        cols = Math.max(1, Math.min(sw.length || 1, Math.floor((room + colGap) / (colW + colGap))));
      }
    }
    cols = Math.min(cols, Math.max(1, sw.length));
    const rows = Math.max(1, Math.ceil(sw.length / cols));
    const w = Math.max(cols * colW + (cols - 1) * colGap, title ? measure(title, pt, false, italic) : 0);
    return { kind: "swatches", pt, title, italic, items: sw, cols, rows, colW, colGap, box, gapIn,
             w, h: titleH + rows * lineH, titleH, lineH };
  },

  // ---- where a picture's parts sit -----------------------------------------------------------
  // Boxes in page mm for each part that is on (and available), with the
  // layout data draw needs. Anchors:
  //   letter   above the picture's top-left corner;
  //   title    above the picture, after the letter;
  //   key      below, at the right, or inside the lower-right corner;
  //   scalebar inside the chosen corner.
  parts(d, pic, measure, order) {
    const out = {};
    const PT = this.PT_MM;
    const head = this.headH(d, pic);
    let letterW = 0;
    if (pic.letter.on && !pic.insetOf) {
      const txt = this.letterFor(d, pic, order);
      if (txt) {
        const pt = d.page.letterSize;
        letterW = measure(txt, pt, true, false);
        out.letter = { x: pic.x + pic.letter.dx, y: pic.y - head + pic.letter.dy, w: letterW, h: pt * PT * this.LINE, text: txt, pt };
      }
    }
    if (pic.title.on) {
      const pt = pic.title.size || d.page.textSize;
      const txt = pic.title.text != null ? pic.title.text : pic.src.title;
      const lh = pt * PT * this.LINE;
      if (pic.title.inside) {
        const tw = Math.min(measure(txt, pt, pic.title.bold, pic.title.italic), Math.max(4, pic.w - 3));
        out.title = { x: pic.x + 1.5 + pic.title.dx, y: pic.y + 1.2 + pic.title.dy, w: tw, h: lh, text: txt, pt, inside: true };
      } else {
        const x0 = pic.x + (letterW ? letterW + 1.2 : 0);
        const tw = Math.min(measure(txt, pt, pic.title.bold, pic.title.italic), Math.max(4, pic.x + pic.w - x0));
        out.title = { x: x0 + pic.title.dx, y: pic.y - head + (head - lh) + pic.title.dy, w: tw, h: lh, text: txt, pt };
      }
    }
    if (pic.key.on && pic.src.legend) {
      const L = this.keyLayout(d, pic, measure, order);
      if (L) {
        const g = 1.2;
        let x, y;
        if (pic.key.place === "right") { x = pic.x + pic.w + g; y = pic.y; }
        else if (pic.key.place === "inside") { x = pic.x + pic.w - L.w - 1.5; y = pic.y + pic.h - L.h - 1.5; }
        else { x = pic.x; y = pic.y + pic.h + g; }
        out.key = Object.assign({ x: x + pic.key.dx, y: y + pic.key.dy, w: L.w, h: L.h }, { layout: L });
      }
    }
    if (pic.scalebar.on) {
      const sb = this.scaleBar(pic);
      if (sb) {
        const pt = pic.scalebar.size || Math.max(5, d.page.textSize - 1);
        const fs = pt * PT;
        const showLabel = pic.scalebar.label;
        const labW = showLabel ? measure(sb.label, pt, false, false) : 0;
        const w = Math.max(sb.mm, labW), h = pic.scalebar.thick + (showLabel ? 0.5 + fs * this.LINE : 0);
        const inset = 1.6;
        const c = pic.scalebar.corner || "bl";
        const x = c[1] === "l" ? pic.x + inset : pic.x + pic.w - inset - w;
        const y = c[0] === "b" ? pic.y + pic.h - inset - h : pic.y + inset;
        out.scalebar = { x: x + pic.scalebar.dx, y: y + pic.scalebar.dy, w, h, bar: sb, pt, labW };
      }
    }
    return out;
  },
  // The band above a picture its letter and title stand in.
  headH(d, pic) {
    const PT = this.PT_MM;
    let h = 0;
    if (pic.letter.on && !pic.insetOf) h = Math.max(h, d.page.letterSize * PT * this.LINE);
    if (pic.title.on && !pic.title.inside) h = Math.max(h, (pic.title.size || d.page.textSize) * PT * this.LINE);
    return h ? h + 0.6 : 0;
  },

  // An inset's region on its parent, in page mm (null when not on it).
  regionBox(d, inset) {
    const p = inset.insetOf && this.find(d, inset.insetOf);
    if (!p || p.type !== "picture") return null;
    const pc = p.crop, ic = inset.crop;
    const x = p.x + ((ic.x - pc.x) / pc.w) * p.w;
    const y = p.y + ((ic.y - pc.y) / pc.h) * p.h;
    const w = (ic.w / pc.w) * p.w, h = (ic.h / pc.h) * p.h;
    return { x, y, w, h, parent: p };
  },
  // The two lines from a region box to its inset: between the corners that
  // face each other.
  connectors(region, inset) {
    const r = region, i = { x: inset.x, y: inset.y, w: inset.w, h: inset.h };
    const rc = { x: r.x + r.w / 2, y: r.y + r.h / 2 }, ic = { x: i.x + i.w / 2, y: i.y + i.h / 2 };
    const dx = ic.x - rc.x, dy = ic.y - rc.y;
    if (Math.abs(dx) * (r.h + i.h) >= Math.abs(dy) * (r.w + i.w)) {
      const rx = dx > 0 ? r.x + r.w : r.x, ix = dx > 0 ? i.x : i.x + i.w;
      return [[rx, r.y, ix, i.y], [rx, r.y + r.h, ix, i.y + i.h]];
    }
    const ry = dy > 0 ? r.y + r.h : r.y, iy = dy > 0 ? i.y : i.y + i.h;
    return [[r.x, ry, i.x, iy], [r.x + r.w, ry, i.x + i.w, iy]];
  },

  // ---- bounds --------------------------------------------------------------------------------
  shapeBox(el) {
    return { x: Math.min(el.x1, el.x2), y: Math.min(el.y1, el.y2), w: Math.abs(el.x2 - el.x1), h: Math.abs(el.y2 - el.y1) };
  },
  // The box of an element or of one part of a picture.
  box(d, id, measure, order) {
    const el = this.find(d, id);
    if (!el) return null;
    const part = this.partOf(id);
    if (el.type === "picture") {
      if (!part) return { x: el.x, y: el.y, w: el.w, h: el.h };
      if (part === "region") { const r = this.regionBox(d, el); return r ? { x: r.x, y: r.y, w: r.w, h: r.h } : null; }
      const p = this.parts(d, el, measure, order)[part];
      return p ? { x: p.x, y: p.y, w: p.w, h: p.h } : null;
    }
    if (el.type === "text") { const b = this.textBox(d, el, measure); return { x: b.x, y: b.y, w: b.w, h: b.h }; }
    return this.shapeBox(el);
  },
  // Everything a picture occupies: itself and its parts.
  blockBox(d, pic, measure, order) {
    let b = { x: pic.x, y: pic.y, x2: pic.x + pic.w, y2: pic.y + pic.h };
    const parts = this.parts(d, pic, measure, order);
    for (const k of Object.keys(parts)) {
      const p = parts[k];
      b = { x: Math.min(b.x, p.x), y: Math.min(b.y, p.y), x2: Math.max(b.x2, p.x + p.w), y2: Math.max(b.y2, p.y + p.h) };
    }
    return { x: b.x, y: b.y, w: b.x2 - b.x, h: b.y2 - b.y };
  },
  contentBounds(d, measure) {
    const order = this.letterOrder(d);
    let b = null;
    const grow = (r) => {
      if (!r) return;
      b = b ? { x: Math.min(b.x, r.x), y: Math.min(b.y, r.y), x2: Math.max(b.x2, r.x + r.w), y2: Math.max(b.y2, r.y + r.h) }
            : { x: r.x, y: r.y, x2: r.x + r.w, y2: r.y + r.h };
    };
    for (const el of d.elements) {
      if (el.type === "picture") grow(this.blockBox(d, el, measure, order));
      else grow(this.box(d, el.id, measure, order));
    }
    return b ? { x: b.x, y: b.y, w: b.x2 - b.x, h: b.y2 - b.y } : null;
  },
  // An auto-height page follows its content: the lowest thing plus a margin.
  fitHeight(d, measure) {
    if (!d.page.autoH) return d.page.h;
    const b = this.contentBounds(d, measure);
    const h = b ? b.y + b.h + d.page.margin : this.AUTO_MIN_H;
    d.page.h = Math.round(Math.max(this.AUTO_MIN_H, Math.min(this.MAX_PAGE, h)) * 10) / 10;
    return d.page.h;
  },

  // ---- hit testing ----------------------------------------------------------------------------
  // The topmost thing under (x, y): parts first (they are drawn on top),
  // then region boxes, then elements from the front.
  hit(d, x, y, measure, tolMm) {
    const tol = tolMm || 1;
    const order = this.letterOrder(d);
    const inBox = (b, pad) => b && x >= b.x - pad && x <= b.x + b.w + pad && y >= b.y - pad && y <= b.y + b.h + pad;
    const pics = this.pictures(d);
    for (let i = pics.length - 1; i >= 0; i--) {
      const parts = this.parts(d, pics[i], measure, order);
      for (const k of ["scalebar", "key", "title", "letter"]) if (parts[k] && inBox(parts[k], 0.5)) return pics[i].id + "/" + k;
    }
    for (let i = d.elements.length - 1; i >= 0; i--) {
      const el = d.elements[i];
      if (el.type === "picture" && el.insetOf) {
        const r = this.regionBox(d, el);
        if (r && this.nearRectEdge(r, x, y, tol)) return el.id + "/region";
      }
    }
    for (let i = d.elements.length - 1; i >= 0; i--) {
      const el = d.elements[i];
      if (el.type === "shape") {
        if (el.shape === "arrow" || el.shape === "line") {
          if (this.segDist(x, y, el.x1, el.y1, el.x2, el.y2) <= tol + el.width) return el.id;
        } else if (inBox(this.shapeBox(el), tol)) {
          if (el.fill || this.nearRectEdge(this.shapeBox(el), x, y, tol)) return el.id;
        }
      } else if (el.type === "text") {
        if (inBox(this.textBox(d, el, measure), 0.5)) return el.id;
      } else if (inBox(el, 0)) return el.id;
    }
    return null;
  },
  nearRectEdge(r, x, y, tol) {
    const inside = x >= r.x - tol && x <= r.x + r.w + tol && y >= r.y - tol && y <= r.y + r.h + tol;
    const deep = x > r.x + tol && x < r.x + r.w - tol && y > r.y + tol && y < r.y + r.h - tol;
    return inside && !deep;
  },
  segDist(px, py, x1, y1, x2, y2) {
    const dx = x2 - x1, dy = y2 - y1, L = dx * dx + dy * dy;
    let t = L ? ((px - x1) * dx + (py - y1) * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
  },

  // ---- moving and sizing ------------------------------------------------------------------------
  // Move what `ids` names by (dx, dy) mm. A part moves on its own anchor; a
  // region box moves its inset's crop over the source.
  move(d, ids, dx, dy) {
    // A part follows its picture: when both are named, only the picture moves.
    const whole = new Set(ids.filter((id) => !this.partOf(id)));
    const seen = new Set();
    for (const id of ids) {
      const el = this.find(d, id);
      if (!el) continue;
      const part = this.partOf(id);
      if (part === "region") { this.moveRegion(d, el, dx, dy); continue; }
      if (part) {
        if (whole.has(el.id)) continue;
        const p = el[part];
        if (p) { p.dx = (p.dx || 0) + dx; p.dy = (p.dy || 0) + dy; }
        continue;
      }
      if (seen.has(el.id)) continue;
      seen.add(el.id);
      if (el.type === "shape") { el.x1 += dx; el.x2 += dx; el.y1 += dy; el.y2 += dy; }
      else { el.x += dx; el.y += dy; }
    }
  },
  moveRegion(d, inset, dx, dy) {
    const p = this.find(d, inset.insetOf);
    if (!p) return;
    const fx = (dx / p.w) * p.crop.w, fy = (dy / p.h) * p.crop.h;
    const c = inset.crop;
    c.x = Math.max(0, Math.min(1 - c.w, c.x + fx));
    c.y = Math.max(0, Math.min(1 - c.h, c.y + fy));
  },
  // Resize a picture to width w (its height follows its crop), keeping the
  // corner opposite `anchor` ("nw" | "ne" | "sw" | "se") fixed.
  resizePicture(pic, w, anchor) {
    const minW = Math.max(this.MIN_SIDE, this.MIN_SIDE * this.aspect(pic));
    const nw = Math.max(minW, w);
    const nh = this.heightFor(pic, nw);
    const a = anchor || "se";
    if (a[1] === "w") pic.x = pic.x + pic.w - nw;
    if (a[0] === "n") pic.y = pic.y + pic.h - nh;
    pic.w = nw; pic.h = nh;
  },
  // Crop a picture by moving one of its edges in crop mode: the image keeps
  // its place and its scale on the page, the frame shows more or less of it.
  cropEdge(pic, handle, dxMm, dyMm) {
    const s = pic.w / (pic.crop.w * pic.src.pxW);          // mm per source px
    const c = pic.crop, W = pic.src.pxW, H = pic.src.pxH;
    let x0 = c.x * W, y0 = c.y * H, x1 = (c.x + c.w) * W, y1 = (c.y + c.h) * H;
    const ox = pic.x - x0 * s, oy = pic.y - y0 * s;        // the source's origin on the page
    const minPx = this.MIN_SIDE / s;
    if (handle.indexOf("w") >= 0) x0 = Math.max(0, Math.min(x1 - minPx, x0 + dxMm / s));
    if (handle.indexOf("e") >= 0) x1 = Math.min(W, Math.max(x0 + minPx, x1 + dxMm / s));
    if (handle.indexOf("n") >= 0) y0 = Math.max(0, Math.min(y1 - minPx, y0 + dyMm / s));
    if (handle.indexOf("s") >= 0) y1 = Math.min(H, Math.max(y0 + minPx, y1 + dyMm / s));
    pic.crop = { x: x0 / W, y: y0 / H, w: (x1 - x0) / W, h: (y1 - y0) / H };
    pic.x = ox + x0 * s; pic.y = oy + y0 * s;
    pic.w = (x1 - x0) * s; pic.h = (y1 - y0) * s;
  },
  // Pan the image inside a fixed frame (crop mode).
  cropPan(pic, dxMm, dyMm) {
    const c = pic.crop;
    const fx = (dxMm / pic.w) * c.w, fy = (dyMm / pic.h) * c.h;
    c.x = Math.max(0, Math.min(1 - c.w, c.x - fx));
    c.y = Math.max(0, Math.min(1 - c.h, c.y - fy));
  },
  // Zoom the image inside a fixed frame about a point (fractions of the
  // frame), by `f` (> 1 shows less, magnified).
  cropZoom(pic, f, fx, fy) {
    const c = pic.crop;
    const ax = c.x + (fx == null ? 0.5 : fx) * c.w, ay = c.y + (fy == null ? 0.5 : fy) * c.h;
    let w = c.w / f, h = c.h / f;
    const k = Math.min(1, 1 / w, 1 / h);
    if (k < 1) { w *= k; h *= k; }
    const minW = (this.MIN_SIDE / pic.w) * c.w * 0.5;
    if (w < minW) { h *= minW / w; w = minW; }
    pic.crop = {
      x: Math.max(0, Math.min(1 - w, ax - (fx == null ? 0.5 : fx) * w)),
      y: Math.max(0, Math.min(1 - h, ay - (fy == null ? 0.5 : fy) * h)), w, h,
    };
  },
  // A new crop for a picture, the frame fitted inside the box it had: a
  // crop of another shape never grows over its neighbours.
  setCrop(pic, crop) {
    const w0 = pic.w, h0 = pic.h;
    pic.crop = crop;
    const a = this.aspect(pic);
    pic.w = Math.max(this.MIN_SIDE, Math.min(w0, h0 * a));
    pic.h = pic.w / a;
  },
  // A crop of a given shape (w:h of the page frame), centred on the current
  // one, as large as the source allows; 0 shows the whole source.
  cropToAspect(pic, ratio) {
    const W = pic.src.pxW, H = pic.src.pxH;
    if (!(ratio > 0)) { this.setCrop(pic, { x: 0, y: 0, w: 1, h: 1 }); return; }
    const c = pic.crop;
    const cx = (c.x + c.w / 2) * W, cy = (c.y + c.h / 2) * H;
    let sw = c.w * W, sh = sw / ratio;
    if (sh > H) { sh = H; sw = sh * ratio; }
    if (sw > W) { sw = W; sh = sw / ratio; }
    const x0 = Math.max(0, Math.min(W - sw, cx - sw / 2)), y0 = Math.max(0, Math.min(H - sh, cy - sh / 2));
    this.setCrop(pic, { x: x0 / W, y: y0 / H, w: sw / W, h: sh / H });
  },
  // Resize a region box on its parent: the inset shows that part of the
  // source, and keeps its width (its height follows the new shape).
  setRegion(d, inset, box) {
    const p = this.find(d, inset.insetOf);
    if (!p) return;
    const pc = p.crop;
    const x = pc.x + ((box.x - p.x) / p.w) * pc.w, y = pc.y + ((box.y - p.y) / p.h) * pc.h;
    const w = (box.w / p.w) * pc.w, h = (box.h / p.h) * pc.h;
    const cw = Math.max(0.01, Math.min(1, w)), ch = Math.max(0.01, Math.min(1, h));
    inset.crop = { x: Math.max(0, Math.min(1 - cw, x)), y: Math.max(0, Math.min(1 - ch, y)), w: cw, h: ch };
    inset.h = this.heightFor(inset, inset.w);
  },

  // ---- snapping ------------------------------------------------------------------------------------
  // Snap a moving box to the page (edges, margins, centre), the grid and
  // the other elements (edges and centres). Returns the correction and the
  // guides to draw.
  snap(d, box, skip, measure, tolMm) {
    const tol = tolMm || 1.2;
    const P = d.page;
    const xs = [0, P.margin, P.w / 2, P.w - P.margin, P.w];
    const ys = [0, P.margin, P.h - P.margin, P.h];
    if (!P.autoH) ys.push(P.h / 2);
    const order = this.letterOrder(d);
    for (const el of d.elements) {
      if (skip.has(el.id)) continue;
      const b = this.box(d, el.id, measure, order);
      if (!b) continue;
      xs.push(b.x, b.x + b.w / 2, b.x + b.w);
      ys.push(b.y, b.y + b.h / 2, b.y + b.h);
    }
    const best = (cands, vals) => {
      let out = null;
      for (const v of vals) for (const c of cands) {
        const dd = c - v.at;
        if (Math.abs(dd) <= tol && (!out || Math.abs(dd) < Math.abs(out.d))) out = { d: dd, line: c };
      }
      return out;
    };
    const vx = [{ at: box.x }, { at: box.x + box.w / 2 }, { at: box.x + box.w }];
    const vy = [{ at: box.y }, { at: box.y + box.h / 2 }, { at: box.y + box.h }];
    let sx = best(xs, vx), sy = best(ys, vy);
    if (P.grid && P.gridStep > 0) {
      const g = P.gridStep;
      const gx = Math.round(box.x / g) * g - box.x, gy = Math.round(box.y / g) * g - box.y;
      if (!sx && Math.abs(gx) <= tol) sx = { d: gx, line: null };
      if (!sy && Math.abs(gy) <= tol) sy = { d: gy, line: null };
    }
    const guides = [];
    if (sx && sx.line != null) guides.push({ x: sx.line });
    if (sy && sy.line != null) guides.push({ y: sy.line });
    return { dx: sx ? sx.d : 0, dy: sy ? sy.d : 0, guides };
  },

  // ---- arranging -------------------------------------------------------------------------------------
  // Align the boxes of `ids` to their common box's edge or centre.
  align(d, ids, how, measure) {
    const order = this.letterOrder(d);
    const items = ids.map((id) => ({ id, b: this.box(d, id, measure, order) })).filter((x) => x.b);
    if (items.length < 2) return false;
    const L = Math.min(...items.map((x) => x.b.x)), R = Math.max(...items.map((x) => x.b.x + x.b.w));
    const T = Math.min(...items.map((x) => x.b.y)), B = Math.max(...items.map((x) => x.b.y + x.b.h));
    for (const { id, b } of items) {
      let dx = 0, dy = 0;
      if (how === "left") dx = L - b.x;
      else if (how === "hcenter") dx = (L + R) / 2 - (b.x + b.w / 2);
      else if (how === "right") dx = R - (b.x + b.w);
      else if (how === "top") dy = T - b.y;
      else if (how === "vcenter") dy = (T + B) / 2 - (b.y + b.h / 2);
      else if (how === "bottom") dy = B - (b.y + b.h);
      this.move(d, [id], dx, dy);
    }
    return true;
  },
  // Equal gaps between three or more boxes, the outer two staying put.
  distribute(d, ids, axis, measure) {
    const order = this.letterOrder(d);
    const items = ids.map((id) => ({ id, b: this.box(d, id, measure, order) })).filter((x) => x.b);
    if (items.length < 3) return false;
    const h = axis === "h";
    items.sort((a, b) => (h ? a.b.x - b.b.x : a.b.y - b.b.y));
    const first = items[0].b, last = items[items.length - 1].b;
    const span = h ? (last.x + last.w) - first.x : (last.y + last.h) - first.y;
    const total = items.reduce((s, x) => s + (h ? x.b.w : x.b.h), 0);
    const gap = (span - total) / (items.length - 1);
    let at = h ? first.x : first.y;
    for (const x of items) {
      const cur = h ? x.b.x : x.b.y;
      this.move(d, [x.id], h ? at - cur : 0, h ? 0 : at - cur);
      at += (h ? x.b.w : x.b.h) + gap;
    }
    return true;
  },
  // Same width (or height) for every selected picture, as the first one.
  matchSize(d, ids, dim) {
    const pics = ids.filter((id) => !this.partOf(id)).map((id) => this.find(d, id)).filter((e) => e && e.type === "picture");
    if (pics.length < 2) return false;
    const ref = pics[0];
    for (const p of pics.slice(1)) {
      if (dim === "h") this.resizePicture(p, ref.h * this.aspect(p), "se");
      else this.resizePicture(p, ref.w, "se");
    }
    return true;
  },
  // The same scale for the selected pictures, as the first: equal lengths in
  // the tissue are equal lengths on the page. Pictures in another unit, or
  // without a scale, are left alone.
  matchScale(d, ids) {
    const pics = ids.filter((id) => !this.partOf(id)).map((id) => this.find(d, id)).filter((e) => e && e.type === "picture" && this.mmPerUnit(e));
    if (pics.length < 2) return false;
    const ref = pics[0], m = this.mmPerUnit(ref), unit = ref.src.scale.unit;
    let changed = false;
    for (const p of pics.slice(1)) {
      if (p.src.scale.unit !== unit) continue;
      const w = (m * p.crop.w * p.src.cssW) / p.src.scale.pxPerUnit;
      this.resizePicture(p, w, "se");
      changed = true;
    }
    return changed;
  },
  // Pictures as rows of `cols`, each the width of its column, every picture
  // keeping the shape of its crop; rows as tall as their tallest block.
  // Parts are placed for the grid: the letter and title above, the key below.
  grid(d, ids, cols, measure) {
    const P = d.page;
    let pics = ids.map((id) => this.find(d, id)).filter((e) => e && e.type === "picture" && !e.insetOf);
    pics = pics.filter((p, i) => pics.indexOf(p) === i);
    if (!pics.length) return false;
    const n = Math.max(1, Math.min(cols || 1, pics.length));
    const gap = P.gap;
    const colW = (P.w - 2 * P.margin - (n - 1) * gap) / n;
    let y = P.margin;
    for (let r = 0; r * n < pics.length; r++) {
      const row = pics.slice(r * n, r * n + n);
      let rowH = 0;
      row.forEach((p, i) => {
        for (const part of this.PARTS) { if (p[part]) { p[part].dx = 0; p[part].dy = 0; } }
        if (p.key) p.key.place = "below";
        p.w = colW;
        p.h = this.heightFor(p, colW);
        p.x = P.margin + i * (colW + gap);
        p.y = y + this.headH(d, p);
      });
      const order = this.letterOrder(d);
      for (const p of row) {
        const b = this.blockBox(d, p, measure, order);
        rowH = Math.max(rowH, b.y + b.h - y);
      }
      y += rowH + gap;
    }
    return true;
  },

  // Where a new picture goes: beside the last picture when the row has
  // room, else under everything.
  nextSlot(d, measure) {
    const P = d.page;
    const inner = P.w - 2 * P.margin;
    const w = inner >= 150 ? (inner - P.gap) / 2 : inner;
    const pics = this.pictures(d).filter((p) => !p.insetOf);
    const last = pics[pics.length - 1];
    const head = P.letterSize * this.PT_MM * this.LINE + 0.6;
    if (last && last.x + last.w + P.gap + w <= P.w - P.margin + 0.01) {
      return { x: last.x + last.w + P.gap, y: last.y, w };
    }
    const b = this.contentBounds(d, measure);
    const y = b ? b.y + b.h + P.gap : P.margin;
    return { x: P.margin, y: y + head, w };
  },

  // Where an inset of `parent` goes: beside it, under it or before it,
  // wherever nothing else is; failing that, inside its top-right corner.
  insetSlot(d, parent, w, h, measure) {
    const P = d.page, g = P.gap, order = this.letterOrder(d);
    const blk = this.blockBox(d, parent, measure, order);
    const others = d.elements.filter((e) => e !== parent).map((e) => (e.type === "picture" ? this.blockBox(d, e, measure, order) : this.box(d, e.id, measure, order))).filter(Boolean);
    const free = (r) => r.x >= P.margin - 0.01 && r.x + r.w <= P.w - P.margin + 0.01 && r.y >= P.margin - 0.01
      && (P.autoH || r.y + r.h <= P.h - P.margin + 0.01)
      && !others.some((o) => r.x < o.x + o.w && r.x + r.w > o.x && r.y < o.y + o.h && r.y + r.h > o.y);
    const cands = [
      { x: blk.x + blk.w + g, y: parent.y, w, h },
      { x: parent.x + parent.w - w, y: blk.y + blk.h + g, w, h },
      { x: blk.x - g - w, y: parent.y, w, h },
    ];
    for (const c of cands) if (free(c)) return c;
    const iw = parent.w * 0.38;
    return { x: parent.x + parent.w - iw - 1.5, y: parent.y + 1.5, w: iw, h: h * (iw / w), inside: true };
  },

  // ---- layering ------------------------------------------------------------------------------------------
  raise(d, ids, how) {
    const set = new Set(ids.map((id) => String(id).split("/")[0]));
    const moving = d.elements.filter((e) => set.has(e.id));
    if (!moving.length) return false;
    const rest = d.elements.filter((e) => !set.has(e.id));
    if (how === "front") d.elements = rest.concat(moving);
    else if (how === "back") d.elements = moving.concat(rest);
    else {
      const arr = d.elements.slice();
      const step = how === "forward" ? 1 : -1;
      const idx = arr.map((e, i) => (set.has(e.id) ? i : -1)).filter((i) => i >= 0);
      if (step > 0) idx.reverse();
      for (const i of idx) {
        const j = i + step;
        if (j < 0 || j >= arr.length || set.has(arr[j].id)) continue;
        [arr[i], arr[j]] = [arr[j], arr[i]];
      }
      d.elements = arr;
    }
    return true;
  },

  // ---- removing, copying ---------------------------------------------------------------------------------
  remove(d, ids) {
    let changed = false;
    for (const id of ids) {
      const part = this.partOf(id), el = this.find(d, id);
      if (!el) continue;
      if (part && part !== "region") { if (el[part]) { el[part].on = false; changed = true; } continue; }
      if (part === "region") { el.frame.connect = false; changed = true; continue; }
      const gone = new Set([el.id]);
      for (const e of d.elements) if (e.insetOf === el.id) gone.add(e.id);
      d.elements = d.elements.filter((e) => !gone.has(e.id));
      changed = true;
    }
    return changed;
  },
  clone(d, ids, dx, dy) {
    const out = [];
    const base = Array.from(new Set(ids.map((id) => String(id).split("/")[0])));
    for (const id of base) {
      const el = this.find(d, id);
      if (!el) continue;
      const c = JSON.parse(JSON.stringify(el));
      c.id = this.newId(d);
      if (c.type === "shape") { c.x1 += dx; c.x2 += dx; c.y1 += dy; c.y2 += dy; }
      else { c.x += dx; c.y += dy; }
      if (c.type === "picture" && c.letter) c.letter.text = null;
      d.elements.push(c);
      out.push(c.id);
    }
    return out;
  },

  // ---- loading -------------------------------------------------------------------------------------------
  // A design read back from a saved figure (or a draft): every field checked
  // and filled, unknown elements dropped, so an old or edited recipe cannot
  // put the canvas into a state it cannot draw.
  normalize(raw) {
    const d = this.create();
    if (!raw || typeof raw !== "object") return d;
    const num = (v, lo, hi, dflt) => (Number.isFinite(+v) ? Math.max(lo, Math.min(hi, +v)) : dflt);
    const str = (v, dflt) => (typeof v === "string" ? v : dflt);
    d.name = str(raw.name, d.name).slice(0, 120) || "Figure";
    d.itemId = typeof raw.itemId === "string" ? raw.itemId : null;
    d.folderId = typeof raw.folderId === "string" ? raw.folderId : null;
    d.dataset = str(raw.dataset, "");
    const P = raw.page || {};
    Object.assign(d.page, {
      preset: this.PRESETS.some((p) => p.id === P.preset) ? P.preset : d.page.preset,
      w: num(P.w, 20, this.MAX_PAGE, d.page.w), h: num(P.h, 20, this.MAX_PAGE, d.page.h),
      autoH: P.autoH !== false, bg: /^#[0-9a-f]{6}$/i.test(P.bg) || P.bg === "none" ? P.bg : d.page.bg,
      margin: num(P.margin, 0, 50, d.page.margin), gap: num(P.gap, 0, 50, d.page.gap),
      snap: P.snap !== false, grid: !!P.grid, gridStep: num(P.gridStep, 1, 50, d.page.gridStep),
      letters: P.letters === "upper" ? "upper" : "lower",
      letterSize: num(P.letterSize, 4, 36, d.page.letterSize), textSize: num(P.textSize, 4, 36, d.page.textSize),
      dpi: [150, 300, 600].includes(+P.dpi) ? +P.dpi : 300,
      formats: { png: !P.formats || P.formats.png !== false, pdf: !P.formats || P.formats.pdf !== false, svg: !!(P.formats && P.formats.svg) },
    });
    let maxSeq = 0;
    for (const e of Array.isArray(raw.elements) ? raw.elements : []) {
      if (!e || typeof e.id !== "string") continue;
      const n = parseInt(String(e.id).replace(/^e/, ""), 10);
      if (Number.isFinite(n)) maxSeq = Math.max(maxSeq, n);
      if (e.type === "picture" && e.src && e.src.asset && e.src.asset.id) {
        const tmp = { page: d.page, dataset: d.dataset, seq: 0, elements: [] };
        const p = this.picture(tmp, Object.assign({}, e.src, { asset: e.src.asset }), { x: +e.x || 0, y: +e.y || 0, w: num(e.w, this.MIN_SIDE, this.MAX_PAGE, 60) });
        p.id = e.id;
        if (e.crop) p.crop = { x: num(e.crop.x, 0, 1, 0), y: num(e.crop.y, 0, 1, 0), w: num(e.crop.w, 0.001, 1, 1), h: num(e.crop.h, 0.001, 1, 1) };
        p.knockout = !!e.knockout; p.border = num(e.border, 0, 3, 0); p.radius = num(e.radius, 0, 20, 0);
        p.insetOf = typeof e.insetOf === "string" ? e.insetOf : null;
        if (e.frame) p.frame = { color: typeof e.frame.color === "string" ? e.frame.color : null, width: num(e.frame.width, 0.05, 3, 0.3), connect: e.frame.connect !== false };
        for (const part of this.PARTS) if (e[part] && typeof e[part] === "object") Object.assign(p[part], e[part]);
        if (p.key && !Array.isArray(p.key.hidden)) p.key.hidden = [];
        if (!p.src.legend) p.key.on = false;
        if (!p.src.scale) p.scalebar.on = false;
        p.h = this.heightFor(p, p.w);
        d.elements.push(p);
      } else if (e.type === "text") {
        d.elements.push({ id: e.id, type: "text", x: +e.x || 0, y: +e.y || 0, w: num(e.w, 2, this.MAX_PAGE, 40),
          text: str(e.text, ""), size: e.size ? num(e.size, 3, 72, null) : null, bold: !!e.bold, italic: !!e.italic,
          color: /^#[0-9a-f]{6}$/i.test(e.color) ? e.color : "#000000", align: ["left", "center", "right"].includes(e.align) ? e.align : "left" });
      } else if (e.type === "shape" && ["arrow", "line", "rect", "ellipse"].includes(e.shape)) {
        d.elements.push({ id: e.id, type: "shape", shape: e.shape, x1: +e.x1 || 0, y1: +e.y1 || 0, x2: +e.x2 || 0, y2: +e.y2 || 0,
          stroke: /^#[0-9a-f]{6}$/i.test(e.stroke) ? e.stroke : "#000000", width: num(e.width, 0.05, 5, 0.35), dash: !!e.dash,
          head: ["end", "both", "none"].includes(e.head) ? e.head : (e.shape === "arrow" ? "end" : "none"),
          fill: /^#[0-9a-f]{6}$/i.test(e.fill) ? e.fill : null });
      }
    }
    const ids = new Set(d.elements.map((e) => e.id));
    for (const e of d.elements) if (e.insetOf && !ids.has(e.insetOf)) e.insetOf = null;
    d.seq = Math.max(maxSeq, Number.isFinite(+raw.seq) ? +raw.seq : 0);
    return d;
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = DESIGN_MODEL;
