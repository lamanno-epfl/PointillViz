// PointillViz — LIVECHARTS: three small charts for panels that redraw every
// frame (frontend/js/lens.js uses them).
//
//   LIVECHARTS.sparkline(canvas, values, opts)   history with a playhead
//   LIVECHARTS.bars(host, rows, opts)            horizontal bars + delta tick
//   LIVECHARTS.histogram(canvas, a, b, opts)     two overlaid distributions
//   LIVECHARTS.bullet(canvas, spec)              a value vs a reference on a range
//   LIVECHARTS.tokens()                          the theme, read from CSS
//
// Rules they share, and why:
//   * Every colour that is not DATA comes from a CSS token (--accent,
//     --text-muted, --border, …), read from <body> where the theme class
//     lives and cached per theme. A category's own colour is data and is
//     passed in by the caller.
//   * No tweening. A live readout that animates towards its value shows a
//     number that was never true; each call draws the value it was given,
//     instantly (motion.js: motion "never animates the encoded color of a
//     data mark").
//   * Cheap to call every frame: canvases are resized only when their CSS box
//     changes, and bars() updates keyed DOM rows in place — a text node is
//     written only when its text changed, so an unchanged row costs no layout.

const LIVECHARTS = (function () {
  "use strict";

  let _tok = null, _tokKey = null;

  function _themeKey() {
    return (typeof document !== "undefined" && document.body && document.body.classList.contains("theme-light")) ? "light" : "dark";
  }

  function tokens() {
    const key = _themeKey();
    if (_tok && _tokKey === key) return _tok;
    const cs = getComputedStyle(document.body);
    const v = (name, fb) => (cs.getPropertyValue(name) || "").trim() || fb;
    _tok = {
      accent: v("--accent", "#6FE0BD"),
      accentSoft: v("--accent-soft", "rgba(111,224,189,0.12)"),
      text: v("--text-primary", "#e4e6f0"),
      text2: v("--text-secondary", "#8e92b0"),
      muted: v("--text-muted", "#8085a8"),
      border: v("--border", "#252840"),
      card: v("--bg-card", "#1a1d2e"),
      canvasBg: v("--canvas-bg", "#0A0C10"),
      warning: v("--warning", "#ffab00"),
      mono: v("--font-mono", "JetBrains Mono, monospace"),
    };
    _tokKey = key;
    return _tok;
  }
  function invalidate() { _tok = null; _tokKey = null; }

  // Size a canvas to its CSS box × devicePixelRatio; returns a 2D context
  // whose units are CSS pixels. Re-allocates the bitmap only on change.
  function fit(canvas, cssW, cssH) {
    const dpr = Math.max(1, Math.min(3, (typeof window !== "undefined" && window.devicePixelRatio) || 1));
    const w = Math.max(1, Math.round(cssW)), h = Math.max(1, Math.round(cssH));
    const bw = Math.round(w * dpr), bh = Math.round(h * dpr);
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    return { ctx, w, h };
  }

  // A chart's CSS size. Callers that redraw every frame pass `size: [w, h]`
  // measured BEFORE they write any DOM: reading clientWidth after a write
  // forces a synchronous layout, once per chart per frame.
  function _box(canvas, fallbackW, fallbackH, size) {
    if (size && size[0] > 0 && size[1] > 0) return size;
    const w = canvas.clientWidth || fallbackW || 200;
    const h = canvas.clientHeight || fallbackH || 32;
    return [w, h];
  }

  /**
   * History line with a playhead at the newest sample (the right end).
   * values: array-like of numbers, oldest first. opts: {min, max, color}.
   * Each point is a value the readout really showed; nothing is smoothed.
   */
  function sparkline(canvas, values, opts) {
    const o = opts || {};
    const T = tokens();
    const [cw, ch] = _box(canvas, 120, 28, o.size);
    const { ctx, w, h } = fit(canvas, cw, ch);
    const n = values ? values.length : 0;
    // Baseline hairline, always — an empty chart still reads as an instrument.
    ctx.strokeStyle = T.border; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, h - 0.5); ctx.lineTo(w, h - 0.5); ctx.stroke();
    if (n < 1) return;
    let lo = o.min, hi = o.max;
    if (lo == null || hi == null) {
      lo = Infinity; hi = -Infinity;
      for (let i = 0; i < n; i++) { const v = values[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      if (o.min != null) lo = o.min;
      if (o.max != null) hi = o.max;
    }
    if (!(hi > lo)) { hi = lo + 1; lo = lo - 1; }
    const pad = 3, headGap = 5;
    const X = (i) => (n === 1 ? w - headGap : (i / (n - 1)) * (w - headGap));
    const Y = (v) => h - pad - ((v - lo) / (hi - lo)) * (h - 2 * pad);
    const color = o.color || T.accent;
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const x = X(i), y = Y(values[i]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); }
    ctx.lineTo(X(n - 1), h); ctx.lineTo(X(0), h); ctx.closePath();
    ctx.fillStyle = T.accentSoft; ctx.fill();
    ctx.beginPath();
    for (let i = 0; i < n; i++) { const x = X(i), y = Y(values[i]); if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y); }
    ctx.strokeStyle = color; ctx.lineWidth = 1.25; ctx.lineJoin = "round"; ctx.stroke();
    // Playhead: "now".
    const px = X(n - 1), py = Y(values[n - 1]);
    ctx.strokeStyle = T.muted; ctx.lineWidth = 1; ctx.setLineDash([2, 2]);
    ctx.beginPath(); ctx.moveTo(px + 0.5, 0); ctx.lineTo(px + 0.5, h); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color;
    ctx.beginPath(); ctx.arc(px, py, 2.6, 0, Math.PI * 2); ctx.fill();
  }

  function _setText(el, text) { if (el.textContent !== text) el.textContent = text; }
  function _setAttr(el, name, value) {
    if (value == null) { if (el.hasAttribute(name)) el.removeAttribute(name); }
    else if (el.getAttribute(name) !== value) el.setAttribute(name, value);
  }

  /**
   * Keyed horizontal bars with a reference tick, updated in place.
   *   rows: [{ key, label, color, value (0..1), ref (0..1 | null),
   *            cells: [{text, cls?, title?, dim?}], dim?, title? }]
   *   opts: { rowClass, ariaLabel }
   * `value` is the bar's length as a fraction of the track, `ref` where the
   * tick sits (e.g. the share everywhere, against the share in view).
   */
  function bars(host, rows, opts) {
    const o = opts || {};
    if (!host._lcRows) { host._lcRows = new Map(); host.setAttribute("role", "list"); }
    if (o.ariaLabel) _setAttr(host, "aria-label", o.ariaLabel);
    const keep = new Set();
    let prev = null;
    for (const r of rows) {
      const key = String(r.key);
      keep.add(key);
      let el = host._lcRows.get(key);
      if (!el) {
        el = document.createElement("div");
        el.className = "lc-bar-row" + (o.rowClass ? " " + o.rowClass : "");
        el.setAttribute("role", "listitem");
        el.innerHTML = '<span class="lc-sw"></span><span class="lc-name"></span>' +
          '<span class="lc-track"><span class="lc-fill"></span><span class="lc-tick"></span></span>';
        el._sw = el.children[0]; el._name = el.children[1];
        el._fill = el.children[2].children[0]; el._tick = el.children[2].children[1];
        el._cells = [];
        host._lcRows.set(key, el);
      }
      // Compared against what WE last wrote: the browser normalises style
      // strings (#hex -> rgb()), so reading style.background back would
      // rewrite, and re-style, every row on every frame.
      const color = r.color || "";
      if (el._color !== color) { el._color = color; el._sw.style.background = color; el._fill.style.background = color; }
      _setText(el._name, r.label);
      _setAttr(el._name, "title", r.label);
      const wv = (Math.max(0, Math.min(1, r.value || 0)) * 100).toFixed(2) + "%";
      if (el._fill.style.width !== wv) el._fill.style.width = wv;
      if (r.ref == null || !Number.isFinite(r.ref)) { if (el._tick.style.display !== "none") el._tick.style.display = "none"; }
      else {
        const lv = (Math.max(0, Math.min(1, r.ref)) * 100).toFixed(2) + "%";
        if (el._tick.style.display) el._tick.style.display = "";
        if (el._tick.style.left !== lv) el._tick.style.left = lv;
      }
      const cells = r.cells || [];
      while (el._cells.length < cells.length) {
        const c = document.createElement("span");
        c.className = "lc-num";
        el.appendChild(c); el._cells.push(c);
      }
      while (el._cells.length > cells.length) el._cells.pop().remove();
      for (let i = 0; i < cells.length; i++) {
        const c = el._cells[i], spec = cells[i];
        _setText(c, spec.text);
        const cls = "lc-num" + (spec.cls ? " " + spec.cls : "") + (spec.dim ? " is-dim" : "");
        if (c.className !== cls) c.className = cls;
        _setAttr(c, "title", spec.title || null);
      }
      el.classList.toggle("is-dim", !!r.dim);
      _setAttr(el, "title", r.title || null);
      // Order: move only what is out of place.
      const want = prev ? prev.nextSibling : host.firstChild;
      if (want !== el) host.insertBefore(el, want);
      prev = el;
    }
    for (const [key, el] of host._lcRows) {
      if (!keep.has(key)) { el.remove(); host._lcRows.delete(key); }
    }
  }

  // The colour scale under a histogram, rendered once per (ramp, width) into
  // a 1-px-high strip and reused: sampling it per pixel on every frame would
  // cost a fillRect call and a colour string per pixel.
  function _rampStrip(host, ramp, steps) {
    const c = host._lcRamp;
    if (c && c._ramp === ramp && c.width === steps) return c;
    const strip = c || document.createElement("canvas");
    strip.width = steps; strip.height = 1;
    const g = strip.getContext("2d");
    const img = g.createImageData(steps, 1);
    for (let x = 0; x < steps; x++) {
      const rgb = ramp(x / (steps - 1));
      img.data[4 * x] = rgb[0]; img.data[4 * x + 1] = rgb[1]; img.data[4 * x + 2] = rgb[2]; img.data[4 * x + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    strip._ramp = ramp;
    host._lcRamp = strip;
    return strip;
  }

  /**
   * Two distributions on one axis: `a` filled (e.g. in view), `b` outlined
   * (e.g. everywhere). Each is normalised to its OWN total, so shapes compare
   * whatever the counts; a series with total 0 is not drawn. `ramp(t)`, if
   * given, paints the axis as the canvas's own colour scale.
   */
  function histogram(canvas, a, b, opts) {
    const o = opts || {};
    const T = tokens();
    const [cw, ch] = _box(canvas, 240, 64, o.size);
    const { ctx, w, h } = fit(canvas, cw, ch);
    const B = Math.max(a ? a.length : 0, b ? b.length : 0);
    const rampH = o.ramp ? 5 : 0, gap = o.ramp ? 3 : 0;
    const plotH = h - rampH - gap;
    if (o.ramp) ctx.drawImage(_rampStrip(canvas, o.ramp, Math.max(2, Math.floor(w))), 0, h - rampH, w, rampH);
    ctx.strokeStyle = T.border; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(0, plotH - 0.5); ctx.lineTo(w, plotH - 0.5); ctx.stroke();
    if (!B) return;
    const tot = (s) => { let t = 0; if (s) for (let i = 0; i < s.length; i++) t += s[i]; return t; };
    const ta = tot(a), tb = tot(b);
    let m = 0;
    for (let i = 0; i < B; i++) {
      if (ta && a) m = Math.max(m, a[i] / ta);
      if (tb && b) m = Math.max(m, b[i] / tb);
    }
    if (!(m > 0)) return;
    const bw = w / B;
    const Y = (f) => plotH - 1 - (f / m) * (plotH - 3);
    if (ta && a) {
      ctx.fillStyle = o.colorA || T.accent;
      ctx.globalAlpha = 0.55;
      for (let i = 0; i < B; i++) {
        const f = a[i] / ta;
        if (!f) continue;
        const y = Y(f);
        ctx.fillRect(i * bw + 0.5, y, Math.max(1, bw - 1), plotH - 1 - y);
      }
      ctx.globalAlpha = 1;
    }
    if (tb && b) {
      ctx.strokeStyle = o.colorB || T.text2;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      let y0 = Y(b[0] / tb);
      ctx.moveTo(0, y0);
      for (let i = 0; i < B; i++) {
        const y = Y(b[i] / tb);
        ctx.lineTo(i * bw, y); ctx.lineTo((i + 1) * bw, y);
      }
      ctx.stroke();
    }
  }

  /**
   * A value against a reference on [lo, hi]: a hairline range, a filled dot
   * for `value`, a tick for `ref`. For "median in view vs overall".
   */
  function bullet(canvas, spec) {
    const T = tokens();
    const [cw, ch] = _box(canvas, 160, 14, spec.size);
    const { ctx, w, h } = fit(canvas, cw, ch);
    const lo = spec.lo, hi = spec.hi;
    const X = (v) => 4 + (Math.max(lo, Math.min(hi, v)) - lo) / ((hi - lo) || 1) * (w - 8);
    const cy = h / 2;
    ctx.strokeStyle = T.border; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(4, cy); ctx.lineTo(w - 4, cy); ctx.stroke();
    if (Number.isFinite(spec.ref)) {
      ctx.strokeStyle = T.text2; ctx.lineWidth = 1.5;
      const x = X(spec.ref);
      ctx.beginPath(); ctx.moveTo(x, 1); ctx.lineTo(x, h - 1); ctx.stroke();
    }
    if (Number.isFinite(spec.value)) {
      ctx.fillStyle = spec.dim ? T.muted : T.accent;
      ctx.beginPath(); ctx.arc(X(spec.value), cy, 3.5, 0, Math.PI * 2); ctx.fill();
    }
  }

  return { tokens, invalidate, fit, sparkline, bars, histogram, bullet };
})();

if (typeof window !== "undefined") window.LIVECHARTS = LIVECHARTS;
