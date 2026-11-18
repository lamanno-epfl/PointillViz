// Import wizard: the helpers every step shares. Pictures made from the user's
// own file, and the popover and sheet behaviour.
//
//   BENCH.fmt(123456)                      "123.5K"
//   BENCH.obsm("X_umap"), BENCH.obs("cell_type")   entries of WIZARD.introspection
//   BENCH.points("X_spatial")              the entry's sample, or null
//   BENCH.spatialPoints()                  the sample of the chosen coordinates
//   BENCH.dots(host, points, opts)         points as a canvas, returns a controller
//   BENCH.hist(host, preview, opts)        tiny bars from {counts} or an array
//   BENCH.spark(host, preview, opts)       the same data as a small area
//   BENCH.strip(host, preview, opts)       stacked bar of categories
//   BENCH.swatches(host, preview, opts)    a row of category dots
//   BENCH.catColors(preview)               [hex, ...] per entry of preview.top
//   BENCH.pop.open(anchor, panel, opts)    place and run a .bn-pop
//   BENCH.sheet.open(el, opts)             run a .bn-sheet
//   BENCH.ICONS                            viewer tab -> Material Symbol
//   BENCH.usingKeys()                      true while the person is on the keyboard
//   BENCH.quietFocus(el)                   focus el; no ring unless they are on the keyboard
//
// Nothing here reads the server or touches a mapping control.
(function () {
  "use strict";

  const reduced = () => typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

  function resolveHost(h) { return typeof h === "string" ? document.querySelector(h) : h; }

  function fmt(n) {
    if (n == null || !Number.isFinite(+n)) return "–";
    n = +n;
    const a = Math.abs(n);
    if (a >= 1e9) return (n / 1e9).toFixed(1) + "B";
    if (a >= 1e6) return (n / 1e6).toFixed(1) + "M";
    if (a >= 1e3) return (n / 1e3).toFixed(1) + "K";
    return Number.isInteger(n) ? String(n) : n.toPrecision(3);
  }

  const intro = () => (typeof WIZARD !== "undefined" && WIZARD.introspection) || null;
  const obsm = (name) => { const i = intro(); return i ? (i.obsm || []).find((m) => m.name === name) || null : null; };
  const obs = (name) => { const i = intro(); return i ? (i.obs || []).find((o) => o.name === name) || null : null; };
  const points = (name) => {
    const m = obsm(name);
    return m && m.preview && m.preview.kind === "points" && m.preview.sample ? m.preview.sample : null;
  };

  // The sample of whichever coordinates the Map step has chosen right now (or, before
  // that step has run, the first candidate). Follows the native #map-spatial-key.
  const spatialPoints = () => {
    const sel = document.getElementById("map-spatial-key");
    const key = sel && sel.value ? sel.value : (() => { const i = intro(); const c = i && i.spatial_candidates && i.spatial_candidates[0]; return c ? (c.key || c.name || c) : null; })();
    return key ? points(key) : null;
  };

  // ---- Dots ---------------------------------------------------------------
  //
  // One redraw is one pass over at most 500 points, so an idle picture costs
  // nothing: the loop runs only while something is moving.
  //
  // Orientation follows the viewer: spatial y grows downward (the default),
  // an embedding's y grows upward (opts.y = "up"). A third coordinate is
  // projected at a fixed angle (opts.yaw, opts.pitch, in radians).

  // Is this person on the keyboard right now? A step that hands focus to its next action
  // does so only then, so a mouse user is not shown a ring they did not ask for.
  let keyed = false;
  if (typeof document !== "undefined" && document.addEventListener) {
    document.addEventListener("keydown", (e) => { if (!e.metaKey && !e.ctrlKey && !e.altKey) keyed = true; }, true);
    document.addEventListener("pointerdown", () => { keyed = false; }, true);
  }
  const usingKeys = () => keyed;
  // Gives focus back after a pick. A browser carries the ring of a search box over to
  // whatever a script focuses next, so a mouse user would be left with one they did not
  // ask for. This keeps the focus and drops the ring, until the keyboard is used.
  function quietFocus(el) {
    if (!el) return;
    const quiet = !keyed;
    el.classList.toggle("bn-quiet", quiet);
    if (quiet) {
      const wake = () => { el.classList.remove("bn-quiet"); el.removeEventListener("blur", wake); el.removeEventListener("keydown", wake); };
      el.addEventListener("blur", wake);
      el.addEventListener("keydown", wake);
    }
    try { el.focus({ preventScroll: true }); } catch (_) {}
  }

  const LIVE = new Set();
  let themeWatch = null;
  function watchTheme() {
    if (themeWatch || typeof MutationObserver !== "function") return;
    themeWatch = new MutationObserver(() => { LIVE.forEach((c) => c.redraw()); });
    themeWatch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  }

  // Fixed, per-index pseudo-random in [0,1): the same scatter every time.
  const hash01 = (i, salt) => {
    const x = Math.sin((i + 1) * 12.9898 + (salt || 0) * 78.233) * 43758.5453;
    return x - Math.floor(x);
  };

  function normalise(pts, o) {
    const n = pts.length;
    const out = new Float32Array(n * 2);
    if (!n) return { xy: out, rx: 1, ry: 1 };
    const is3d = pts[0].length >= 3;
    const yaw = o.yaw != null ? o.yaw : 0.62, pitch = o.pitch != null ? o.pitch : 0.5;
    const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    // A 3D stack has its own scales per axis, so centre each axis before turning it.
    let mx = 0, my = 0, mz = 0;
    if (is3d) { for (const p of pts) { mx += p[0]; my += p[1]; mz += p[2]; } mx /= n; my /= n; mz /= n; }
    const flip = o.y === "up" ? -1 : 1;
    for (let i = 0; i < n; i++) {
      const p = pts[i];
      let x, y;
      if (is3d) {
        const a = p[0] - mx, b = p[1] - my, c = p[2] - mz;
        x = a * cy - c * sy;
        y = (a * sy + c * cy) * sp + b * cp;
      } else { x = p[0]; y = p[1]; }
      y *= flip;
      out[i * 2] = x; out[i * 2 + 1] = y;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
    }
    const rx = Math.max(x1 - x0, 1e-9), ry = Math.max(y1 - y0, 1e-9), span = Math.max(rx, ry);
    for (let i = 0; i < n; i++) {
      out[i * 2] = (out[i * 2] - (x0 + x1) / 2) / span;
      out[i * 2 + 1] = (out[i * 2 + 1] - (y0 + y1) / 2) / span;
    }
    return { xy: out, rx: rx / span, ry: ry / span };
  }

  // How crowded each point's neighbourhood is, 0..1: dense parts of the tissue
  // draw brighter, which gives 500 points a sense of form. Real, not decoration.
  function densities(xy) {
    const n = xy.length / 2, G = 26, grid = new Uint16Array(G * G);
    const cell = (v) => Math.max(0, Math.min(G - 1, Math.floor((v + 0.5) * G)));
    for (let i = 0; i < n; i++) grid[cell(xy[i * 2 + 1]) * G + cell(xy[i * 2])]++;
    const d = new Float32Array(n);
    let hi = 0;
    for (let i = 0; i < n; i++) {
      const cx = cell(xy[i * 2]), cy = cell(xy[i * 2 + 1]);
      let s = 0;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const gx = cx + b, gy = cy + a;
        if (gx >= 0 && gx < G && gy >= 0 && gy < G) s += grid[gy * G + gx];
      }
      d[i] = s; if (s > hi) hi = s;
    }
    if (hi > 0) for (let i = 0; i < n; i++) d[i] = Math.pow(d[i] / hi, 0.6);
    return d;
  }

  const easeOut = (t) => 1 - Math.pow(1 - t, 3);

  // opts: y, yaw, pitch   orientation (above)
  //       pad             px kept clear around the picture (default 6)
  //       r               dot radius in px (default: from the area and the count)
  //       color           any CSS colour; default is the canvas's CSS `color`,
  //                       which is --bn-dot, or --bn-on inside an .is-on tile
  //       shade           false: no density shading
  //
  // Controller:
  //   set(points)         new points, jumps
  //   morph(points, ms)   new points, each dot travels to its place
  //   to({bright, loose}, ms)   tween: bright 0..1 lifts them, loose 0..1 scatters them
  //   redraw(), destroy()
  function dots(hostArg, pts, opts) {
    const host = resolveHost(hostArg);
    const o = opts || {};
    const canvas = document.createElement("canvas");
    canvas.className = "bn-dots";
    canvas.setAttribute("aria-hidden", "true");
    host.appendChild(canvas);
    const ctx = canvas.getContext("2d");

    const S = { xy: new Float32Array(0), from: null, d: null, rx: 1, ry: 1, n: 0, bright: 0, loose: 0, morph: 1 };
    let raf = 0, tween = null, morphing = null, alive = true;

    function load(list) {
      const nz = normalise(list || [], o);
      S.xy = nz.xy; S.rx = nz.rx; S.ry = nz.ry; S.n = (list || []).length;
      S.d = o.shade === false ? null : densities(S.xy);
    }

    function draw() {
      const W = canvas.clientWidth, H = canvas.clientHeight;
      if (!W || !H) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      if (!S.n) return;
      const pad = o.pad != null ? o.pad : 6;
      const bw = Math.max(1, W - 2 * pad), bh = Math.max(1, H - 2 * pad);
      const fit = Math.min(bw / S.rx, bh / S.ry);
      const cx = W / 2, cy = H / 2;
      const r = o.r != null ? o.r : Math.max(0.8, Math.min(2.4, Math.sqrt((S.rx * S.ry * fit * fit) / S.n) * 0.17));
      const color = o.color || getComputedStyle(canvas).color;
      const lift = 0.92 + 0.4 * S.bright;
      ctx.fillStyle = color;
      // Four alpha levels, so one fillStyle and few state changes per frame.
      const LEVELS = 4;
      for (let L = 0; L < LEVELS; L++) {
        const a = Math.min(1, (0.42 + 0.58 * ((L + 1) / LEVELS)) * lift);
        ctx.globalAlpha = a;
        ctx.beginPath();
        for (let i = 0; i < S.n; i++) {
          const lv = S.d ? Math.min(LEVELS - 1, Math.floor(S.d[i] * LEVELS)) : LEVELS - 1;
          if (lv !== L) continue;
          let x = S.xy[i * 2], y = S.xy[i * 2 + 1];
          if (S.from && S.morph < 1) {
            const delay = hash01(i, 3) * 0.35;
            const t = easeOut(Math.max(0, Math.min(1, (S.morph - delay) / (1 - delay))));
            x = S.from[i * 2] + (x - S.from[i * 2]) * t;
            y = S.from[i * 2 + 1] + (y - S.from[i * 2 + 1]) * t;
          }
          if (S.loose > 0) {
            const ang = hash01(i, 1) * Math.PI * 2, rad = 0.12 + 0.5 * hash01(i, 2);
            x += Math.cos(ang) * rad * S.loose;
            y += Math.sin(ang) * rad * S.loose;
          }
          const px = cx + x * fit, py = cy + y * fit;
          ctx.moveTo(px + r, py);
          ctx.arc(px, py, r, 0, Math.PI * 2);
        }
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function step(now) {
      raf = 0;
      if (!alive) return;
      let more = false;
      if (tween) {
        const t = Math.min(1, (now - tween.t0) / tween.ms), e = easeOut(t);
        for (const k of Object.keys(tween.to)) S[k] = tween.from[k] + (tween.to[k] - tween.from[k]) * e;
        if (t < 1) more = true; else tween = null;
      }
      if (morphing) {
        const t = Math.min(1, (now - morphing.t0) / morphing.ms);
        S.morph = t;
        if (t < 1) more = true; else { morphing = null; S.from = null; S.morph = 1; }
      }
      draw();
      if (more) kick();
    }
    function kick() { if (!raf && alive) raf = requestAnimationFrame(step); }

    const ctrl = {
      canvas,
      set(list) { morphing = null; S.from = null; S.morph = 1; load(list); draw(); return ctrl; },
      morph(list, ms) {
        const prev = S.xy, prevN = S.n;
        load(list);
        if (reduced() || !prevN || !S.n) { S.from = null; S.morph = 1; kick(); return ctrl; }
        const from = new Float32Array(S.n * 2);
        for (let i = 0; i < S.n; i++) { const j = i % prevN; from[i * 2] = prev[j * 2]; from[i * 2 + 1] = prev[j * 2 + 1]; }
        S.from = from; S.morph = 0;
        morphing = { t0: performance.now(), ms: ms || 900 };
        kick();
        return ctrl;
      },
      to(target, ms) {
        const keys = Object.keys(target || {}).filter((k) => k === "bright" || k === "loose");
        if (reduced() || !ms) { for (const k of keys) S[k] = target[k]; tween = null; kick(); return ctrl; }
        const from = {}; const to = {};
        for (const k of keys) { from[k] = S[k]; to[k] = target[k]; }
        tween = { t0: performance.now(), ms, from, to };
        kick();
        return ctrl;
      },
      // The tissue's own box in window pixels, for a flight between two pictures of it.
      box() {
        const W = canvas.clientWidth, H = canvas.clientHeight;
        if (!W || !H || !S.n) return null;
        const pad = o.pad != null ? o.pad : 6;
        const fit = Math.min(Math.max(1, W - 2 * pad) / S.rx, Math.max(1, H - 2 * pad) / S.ry);
        const a = canvas.getBoundingClientRect();
        return { x: a.left + (W - S.rx * fit) / 2, y: a.top + (H - S.ry * fit) / 2, w: S.rx * fit, h: S.ry * fit };
      },
      // After anything that changes the CSS colour (a tile gains or loses .is-on).
      redraw() { draw(); return ctrl; },
      destroy() {
        alive = false;
        if (raf) cancelAnimationFrame(raf);
        if (ro) ro.disconnect();
        LIVE.delete(ctrl);
        canvas.remove();
      },
    };

    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => { if (alive) draw(); }) : null;
    if (ro) ro.observe(canvas);
    LIVE.add(ctrl);
    watchTheme();
    load(pts);
    // Painted at once when the host already has a size, so a picture never starts
    // as a blank frame; the ResizeObserver covers a host that is still hidden.
    draw();
    return ctrl;
  }

  // An evenly stippled ring: the empty tray's dots, before any file exists. It is
  // a drawing and never pretends to be data. n points, radius about 0.5.
  function ringPoints(n, seed) {
    const out = [];
    const s = seed || 7;
    for (let i = 0; i < (n || 420); i++) {
      const a = hash01(i, s) * Math.PI * 2;
      // Thick band, denser towards the middle of the band.
      const b = (hash01(i, s + 1) + hash01(i, s + 2) + hash01(i, s + 3)) / 3;
      const r = 0.34 + (b - 0.5) * 0.34;
      out.push([Math.cos(a) * r, Math.sin(a) * r]);
    }
    return out;
  }

  // ---- Bars, area, categories ---------------------------------------------

  function countsOf(data) {
    if (Array.isArray(data)) return data.map(Number);
    if (data && Array.isArray(data.counts)) return data.counts.map(Number);
    return [];
  }
  function rebin(c, m) {
    if (!m || c.length <= m) return c;
    const out = new Array(m).fill(0);
    c.forEach((v, i) => { out[Math.min(m - 1, Math.floor((i / c.length) * m))] += v; });
    return out;
  }
  // Most expression histograms are one tall bar and dust: log them, or nothing
  // past the first bar can be seen.
  const isSkewed = (c) => {
    const s = c.slice().sort((a, b) => b - a), t = s[0] || 0, rest = s.slice(1).reduce((a, b) => a + b, 0);
    return t > 0 && t > rest * 1.5;
  };

  function bars(data, o) {
    const c = rebin(countsOf(data), o.bins);
    const log = o.log != null ? o.log : isSkewed(c);
    const v = c.map((x) => (log ? Math.log1p(x) : x));
    const hi = Math.max(1e-9, ...v);
    return { c, v, hi };
  }

  // opts: bins (rebin to at most this many), log (default: when skewed), label (aria).
  // Colour: CSS `color` of the host, or .bn-hist's muted ink.
  function hist(hostArg, data, opts) {
    const host = resolveHost(hostArg), o = opts || {};
    const { c, v, hi } = bars(data, o);
    const W = Math.max(1, c.length) * 10, H = 100;
    const rects = c.map((x, i) => {
      const h = x > 0 ? Math.max(5, (v[i] / hi) * H) : 0;
      return `<rect x="${i * 10 + 1}" y="${(H - h).toFixed(1)}" width="8" height="${h.toFixed(1)}"/>`;
    }).join("");
    host.innerHTML = `<svg class="bn-hist" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" fill="currentColor" shape-rendering="crispEdges"`
      + ` ${o.label ? `role="img" aria-label="${esc(o.label)}"` : 'aria-hidden="true"'}>${rects}</svg>`;
    return host.firstChild;
  }

  function spark(hostArg, data, opts) {
    const host = resolveHost(hostArg), o = opts || {};
    const { c, v, hi } = bars(data, Object.assign({ bins: 24 }, o));
    const W = 100, H = 100, n = Math.max(2, c.length);
    const pts = v.map((x, i) => [(i / (n - 1)) * W, H - 6 - (x / hi) * (H - 12)]);
    const line = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
    host.innerHTML = `<svg class="bn-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"`
      + ` ${o.label ? `role="img" aria-label="${esc(o.label)}"` : 'aria-hidden="true"'}>`
      + `<path d="${line} L${W} ${H} L0 ${H} Z" fill="currentColor" opacity="0.16"/>`
      + `<path d="${line}" fill="none" stroke="currentColor" stroke-width="1.25" vector-effect="non-scaling-stroke"/></svg>`;
    return host.firstChild;
  }

  // The colours the viewer will really use. convert.py orders a column's levels by
  // count, largest first, and zips paletteForN(n) onto them. preview.top comes in
  // the same order, so rank i here is colour i there. Unless the user has chosen a
  // colour column, this is exactly what the Types tab will show.
  function catColors(preview) {
    const top = (preview && preview.top) || [];
    const n = Math.max(top.length, (preview && preview.n_categories) || 0);
    const pal = typeof paletteForN === "function" ? paletteForN(n) : [];
    return top.map((_, i) => pal[i] || "#888888");
  }

  // convert.py encodes only the levels some cell has, so one at zero never reaches the
  // viewer's legend. A categorical column can carry them anyway, unused.
  function usedLevels(preview) { return ((preview && preview.top) || []).filter((t) => t[1] > 0); }

  // opts: total (cell count, so what the top list leaves out shows as a grey rest),
  //       max (segments before the rest, default 12).
  function strip(hostArg, preview, opts) {
    const host = resolveHost(hostArg), o = opts || {};
    const colors = catColors(preview);
    const top = usedLevels(preview);
    const max = o.max || 12;
    const shown = top.slice(0, max);
    const sum = top.reduce((a, t) => a + t[1], 0);
    const total = Math.max(o.total || 0, sum);
    const inTop = shown.reduce((a, t) => a + t[1], 0);
    const rest = total - inTop;
    host.innerHTML = `<div class="bn-strip" aria-hidden="true">`
      + shown.map((t, i) => `<i style="flex:${t[1]} 1 0;background:${colors[i]}" title="${esc(t[0])} · ${fmt(t[1])}"></i>`).join("")
      + (rest > 0 ? `<i class="rest" style="flex:${rest} 1 0" title="${fmt(rest)}"></i>` : "")
      + `</div>`;
    return host.firstChild;
  }

  // opts: max (dots before "+N", default 10).
  function swatches(hostArg, preview, opts) {
    const host = resolveHost(hostArg), o = opts || {};
    const colors = catColors(preview);
    const top = usedLevels(preview);
    const max = o.max || 10;
    const all = (preview && preview.top) || [];
    // Levels come by count, so one at zero means the rest of the list are unused too.
    const n = top.length < all.length ? top.length : Math.max(top.length, (preview && preview.n_categories) || 0);
    host.innerHTML = `<span class="bn-swatches" aria-hidden="true">`
      + top.slice(0, max).map((t, i) => `<i class="bn-sw" style="background:${colors[i]}" title="${esc(t[0])}"></i>`).join("")
      + (n > max ? `<span class="bn-swatches-more">+${n - max}</span>` : "")
      + `</span>`;
    return host.firstChild;
  }

  // ---- Popover -------------------------------------------------------------
  //
  // Runs one .bn-pop at a time: portaled to <body>, placed under its anchor (above
  // when there is no room), kept clear of the header and the action bar, following
  // the anchor while open. Escape and a press outside close it, and Escape returns
  // focus to the anchor. Keyboard inside the panel (arrows, Enter) is the caller's.
  const pop = {
    _s: null,
    isOpen() { return !!this._s; },
    current() { return this._s ? this._s.panel : null; },
    // opts: align ("start" default, "end"), gap (px), width ("anchor" = at least the
    //       anchor's width), focus (element to focus), onClose(reason)
    open(anchor, panel, opts) {
      this.close("switch");
      const o = opts || {};
      if (panel.parentElement !== document.body) document.body.appendChild(panel);
      panel.hidden = false;
      if (o.width === "anchor") panel.style.minWidth = `${anchor.getBoundingClientRect().width}px`;
      anchor.setAttribute("aria-expanded", "true");
      const s = { anchor, panel, o, last: "", raf: 0 };
      s.onDown = (e) => {
        const t = e.target;
        if (panel.contains(t) || anchor.contains(t)) return;
        // A "?" popover over the panel belongs to it.
        const help = document.getElementById("pv-help-pop");
        if (help && help.contains(t)) return;
        this.close("outside");
      };
      s.onKey = (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault(); e.stopPropagation();
        this.close("escape");
        try { anchor.focus(); } catch (_) {}
      };
      document.addEventListener("pointerdown", s.onDown, true);
      document.addEventListener("keydown", s.onKey, true);
      this._s = s;
      this._place();
      s.raf = requestAnimationFrame(() => this._follow());
      if (o.focus) { try { o.focus.focus({ preventScroll: true }); } catch (_) {} }
      return panel;
    },
    close(reason) {
      const s = this._s;
      if (!s) return false;
      this._s = null;
      if (s.raf) cancelAnimationFrame(s.raf);
      document.removeEventListener("pointerdown", s.onDown, true);
      document.removeEventListener("keydown", s.onKey, true);
      s.panel.hidden = true;
      s.anchor.setAttribute("aria-expanded", "false");
      if (s.o.onClose) s.o.onClose(reason || "close");
      return true;
    },
    _place() {
      const s = this._s;
      if (!s) return;
      const { anchor, panel, o } = s;
      const r = anchor.getBoundingClientRect();
      const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
      const cs = getComputedStyle(document.documentElement);
      const headH = parseFloat(cs.getPropertyValue("--bn-header-h")) || 52;
      const barH = parseFloat(cs.getPropertyValue("--bn-bar-h")) || 56;
      const gap = o.gap != null ? o.gap : 6, M = 8;
      const topLimit = headH + M, botLimit = vh - barH - M;
      panel.style.maxHeight = "";
      const pw = panel.offsetWidth; let ph = panel.offsetHeight;
      const below = botLimit - (r.bottom + gap), above = r.top - gap - topLimit;
      const side = ph <= below || below >= above ? "below" : "above";
      const room = Math.max(120, side === "below" ? below : above);
      if (ph > room) { panel.style.maxHeight = `${room}px`; ph = room; }
      const top = side === "below" ? r.bottom + gap : r.top - gap - ph;
      const x = o.align === "end" ? r.right - pw : r.left;
      panel.style.left = `${Math.round(Math.max(M, Math.min(vw - M - pw, x)))}px`;
      panel.style.top = `${Math.round(Math.max(M, top))}px`;
      panel.dataset.side = side;
      s.last = `${r.left},${r.top},${r.width},${r.height},${vw},${vh}`;
    },
    _follow() {
      const s = this._s;
      if (!s) return;
      s.raf = 0;
      if (!s.anchor.isConnected || !s.anchor.getClientRects().length) { this.close("gone"); return; }
      const r = s.anchor.getBoundingClientRect();
      const key = `${r.left},${r.top},${r.width},${r.height},${document.documentElement.clientWidth},${document.documentElement.clientHeight}`;
      if (key !== s.last) this._place();
      s.raf = requestAnimationFrame(() => this._follow());
    },
  };

  // ---- Sheet ---------------------------------------------------------------
  //
  // Runs a .bn-sheet: the shared scrim, focus into it and back, Escape to close,
  // Tab held inside while it is modal. opts: scrim (default true; false leaves the
  // bench clickable and Tab free), onClose(reason), returnFocus (element).
  const sheet = {
    _s: null,
    _scrim() {
      let el = document.getElementById("bn-scrim");
      if (!el) {
        el = document.createElement("div");
        el.id = "bn-scrim"; el.className = "bn-scrim"; el.hidden = true;
        const host = document.getElementById("view-wizard") || document.body;
        host.appendChild(el);
        el.addEventListener("pointerdown", () => this.close("scrim"));
      }
      return el;
    },
    isOpen(el) { return !!this._s && (!el || this._s.el === el); },
    current() { return this._s ? this._s.el : null; },
    open(el, opts) {
      if (this._s && this._s.el === el) return el;
      this.close("switch");
      const o = opts || {};
      const scrim = o.scrim !== false;
      const back = o.returnFocus || document.activeElement;
      el.classList.add("is-open");
      el.setAttribute("role", el.getAttribute("role") || "dialog");
      if (scrim) { el.setAttribute("aria-modal", "true"); this._scrim().hidden = false; }
      const s = { el, o, back, scrim };
      s.onKey = (e) => {
        if (e.key === "Escape") {
          if (typeof PARAM_HELP !== "undefined" && PARAM_HELP.isOpen()) return;
          if (pop.isOpen()) return;
          e.preventDefault(); e.stopPropagation();
          this.close("escape");
          return;
        }
        if (e.key === "Tab" && scrim) {
          const list = focusables(el);
          if (!list.length) { e.preventDefault(); el.focus(); return; }
          const a = list[0], z = list[list.length - 1], cur = document.activeElement;
          if (e.shiftKey && (cur === a || !el.contains(cur))) { e.preventDefault(); z.focus(); }
          else if (!e.shiftKey && (cur === z || !el.contains(cur))) { e.preventDefault(); a.focus(); }
        }
      };
      document.addEventListener("keydown", s.onKey, false);
      this._s = s;
      if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
      quietFocus(o.focus || focusables(el)[0] || el);
      return el;
    },
    close(reason) {
      const s = this._s;
      if (!s) return false;
      this._s = null;
      document.removeEventListener("keydown", s.onKey, false);
      s.el.classList.remove("is-open");
      if (s.scrim) { this._scrim().hidden = true; s.el.removeAttribute("aria-modal"); }
      if (reason !== "switch" && s.back && s.back.isConnected) { try { s.back.focus({ preventScroll: true }); } catch (_) {} }
      if (s.o.onClose) s.o.onClose(reason || "close");
      return true;
    },
  };
  function focusables(root) {
    return Array.from(root.querySelectorAll("a[href], button, input, select, textarea, [tabindex]:not([tabindex='-1'])"))
      .filter((e) => !e.disabled && e.getClientRects().length);
  }

  // Viewer tab -> its Material Symbol, so a tile wears the tab it feeds.
  // The second line has no viewer tab behind it and is the wizard's own choice.
  const ICONS = {
    types: "cell_tower", genes: "genetics", pathways: "schema", landscape: "landscape",
    lr: "conversion_path", cats: "category", cont: "linear_scale", niches: "hub", obsm: "science", proteins: "science",
    embed: "scatter_plot", stats: "bar_chart", image: "image", boundaries: "hexagon", transcripts: "grain",
    space: "my_location", section: "view_agenda", hierarchy: "account_tree", colors: "palette", card: "badge", file: "description",
  };

  window.BENCH = {
    fmt, esc, reduced, usingKeys, quietFocus, obsm, obs, points, spatialPoints,
    dots, ringPoints, hist, spark, strip, swatches, catColors,
    pop, sheet, ICONS,
  };
})();
