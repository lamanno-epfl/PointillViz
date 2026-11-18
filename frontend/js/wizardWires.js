// PointillViz import wizard · the wire engine, for the Wires views of the Map step
// (wizardMapWires.js) and of the atlas import (atlasWires.js), and for Step 3
// (wizardStep3.js). The page frame is the wizard's.
//
// The one global is PB. It holds:
//   PB.board(host, opts)   the wire engine: SVG wires between two elements
//   PB.patchbay(host, a)   patching on a board: what a person does to change its wires
//   PB.viewSwitch(o)       the Tiles | Wires switch; PB.savedView / saveView, its one remembered choice
//   PB.dots / hist / swatches   tiny pictures made from the user's own file
//   PB.on / step / ready   the steps: PB.on("step"), PB.on("convert"), PB.on("view"), after the app's init
//   PB.markStation         the end of a conversion, on the wizard's header stepper
//   PB.routes              the Map step's current assignments, for Step 3
//   PB.TAB_ICONS, PB.fmt, PB.esc   small shared lookups
//
// This file reads the page and draws. A patch is written by the caller's own sinks, never
// by this file, so WIZARD.buildSchema() and ATLAS_IMPORT.buildSchema() cannot see it.
(function () {
  "use strict";

  const SVG = "http://www.w3.org/2000/svg";
  const svgEl = (tag, attrs) => {
    const e = document.createElementNS(SVG, tag);
    if (attrs) for (const k in attrs) e.setAttribute(k, attrs[k]);
    return e;
  };
  const reducedMotion = () => !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const isLight = () => document.body.classList.contains("theme-light");
  // Is the page keeping up? A wire that draws itself in starts invisible, so on a page not
  // producing frames (just loaded, a busy machine) it simply appears.
  const framesFresh = () => !document.timeline || performance.now() - document.timeline.currentTime < 80;
  const r2 = (v) => Math.round(v * 100) / 100;

  // ==========================================================================
  // Wire engine
  // ==========================================================================
  // One requestAnimationFrame for every board on the page, however many things
  // asked for a redraw in that frame. Every board reads all its boxes first and
  // writes all its paths after, so one redraw costs one layout at most.
  const BOARDS = new Set();
  let raf = 0;
  const schedule = () => { if (!raf) raf = requestAnimationFrame(flush); };
  function flush(now) {
    raf = 0;
    let again = false;
    for (const b of BOARDS) {
      if (b._followUntil > now) { b._dirty = true; again = true; }
      if (b._dirty) b._render();
    }
    if (again) schedule();
  }

  const STATES = ["dim", "live", "amber", "hot"];
  const RANK = { dim: 0, live: 1, amber: 2, hot: 3 };   // which colour a shared port or marker shows
  const ROW_SELECTOR = ".pb-src, .pb-dst, .pb-node, [data-wire-row]";
  // Transitions and animations of these move a port, so the wires follow them frame by frame.
  const MOVES = /transform|translate|scale|height|width|top|left|right|bottom|margin|padding|inset|flex|grid/;

  class Wire {
    constructor(board, id, from, to, o) {
      this.board = board;
      this.id = id;
      this.from = from;
      this.to = to;
      this.state = STATES.includes(o.state) ? o.state : "dim";
      this.pulse = false;
      this.data = o.data;
      this.side = o.side || null;          // { from: "left|right|center", to: ... }, default: faces the other end
      this._d = "";
      this._hidden = false;
      this._clipped = false;

      this.g = svgEl("g", { class: "pb-wire", "data-state": this.state });
      this.halo = svgEl("path", { class: "pb-wire-halo" });
      this.core = svgEl("path", { class: "pb-wire-core", pathLength: "100" });
      this.g.append(this.halo, this.core);
      if (board.opts.interactive) {
        this.hit = svgEl("path", { class: "pb-wire-hit" });
        this.g.append(this.hit);
        this.hit.addEventListener("pointerenter", () => board.highlight(this));
        this.hit.addEventListener("pointerleave", () => board.highlight(null));
        this.hit.addEventListener("click", (e) => { if (board.opts.onWireClick) board.opts.onWireClick(this, e); });
      }
      board.layer.append(this.g);

      if (o.animate && !reducedMotion() && framesFresh()) {
        this.g.classList.add("is-drawing");
        if (o.delay) this.g.style.setProperty("--wire-delay", `${o.delay}ms`);
        this.core.addEventListener("animationend", () => this.g.classList.remove("is-drawing"), { once: true });
      }
      if (o.pulse) this._setPulse(o.pulse);
    }

    // Change state, pulse, ends or data. Anything left out stays.
    set(o) {
      if (!o) return this;
      if (o.state && o.state !== this.state && STATES.includes(o.state)) {
        this.state = o.state;
        this.g.setAttribute("data-state", o.state);
        this.board._portsDirty = true;
      }
      if ("pulse" in o) this._setPulse(o.pulse);
      if ("from" in o) this.from = o.from;
      if ("to" in o) this.to = o.to;
      if ("data" in o) this.data = o.data;
      if ("side" in o) this.side = o.side;
      this.board._touch();
      return this;
    }

    _setPulse(on) {
      on = !!on && !reducedMotion();
      if (on === this.pulse) return;
      this.pulse = on;
      if (on) {
        this.pulseEl = svgEl("path", { class: "pb-wire-pulse", pathLength: "100", d: this._d });
        this.g.append(this.pulseEl);
      } else if (this.pulseEl) {
        this.pulseEl.remove();
        this.pulseEl = null;
      }
    }

    // One spark from `from` to `to`. Resolves when it arrives, or at once under
    // reduced motion, so a caller can chain the next thing to it.
    fire(o) {
      const { duration = 900, easing = "ease-in-out" } = o || {};
      if (reducedMotion() || !this.g.isConnected) return Promise.resolve(this);
      const p = svgEl("path", { class: "pb-wire-spark", pathLength: "100", d: this._d });
      this.g.append(p);
      const end = () => { p.remove(); return this; };
      return p.animate([{ strokeDashoffset: 100 }, { strokeDashoffset: 0 }], { duration, easing }).finished.then(end, end);
    }

    remove() {
      this.g.remove();
      this.board._wires.delete(this.id);
      this.board._portsDirty = true;
      this.board._touch();
    }
  }

  class Board {
    constructor(host, opts) {
      this.host = host;
      this.opts = Object.assign({
        route: "auto",        // "auto": bezier cable in the dark theme, printed trace in the light one
        hover: true,          // hovering or focusing a row lights its wires
        markers: true,        // off-screen ends show a small arrow at the column edge
        interactive: false,   // wires take the pointer themselves (with onWireClick)
        onWireClick: null,
        curve: 0.5,           // bezier handle length, as a part of the horizontal distance
      }, opts || {});
      this._wires = new Map();
      this._marks = new Map();
      this._clipCache = new WeakMap();
      this._clipIds = new WeakMap();
      this._clipSeq = 0;
      this._marked = new Set();     // elements carrying data-wire
      this._lit = new Set();        // elements carrying .is-lit
      this._litWires = new Set();
      this._seq = 0;
      this._dirty = true;
      this._portsDirty = false;
      this._followUntil = 0;
      this._hoverRow = null;

      if (getComputedStyle(host).position === "static") host.style.position = "relative";
      this.svg = svgEl("svg", { class: "pb-wires", "aria-hidden": "true", focusable: "false" });
      this.layer = svgEl("g", { class: "pb-wires-layer" });
      this.markLayer = svgEl("g", { class: "pb-wires-marks" });
      this.svg.append(this.layer, this.markLayer);
      host.append(this.svg);

      this._onChange = () => this._touch();
      this._onScroll = () => this._touch();
      this._onRun = (e) => {
        if (e.type === "animationstart" || MOVES.test(e.propertyName || "")) this.follow(800);
      };
      this._onOver = (e) => this._pointerRow(e.target);
      this._onLeave = () => this._pointerRow(null);
      this._onFocusIn = (e) => this._pointerRow(e.target);
      this._onFocusOut = () => this._pointerRow(null);

      host.addEventListener("scroll", this._onScroll, { capture: true, passive: true });
      host.addEventListener("transitionrun", this._onRun);
      host.addEventListener("animationstart", this._onRun);
      host.addEventListener("pointerover", this._onOver);
      host.addEventListener("pointerleave", this._onLeave);
      host.addEventListener("focusin", this._onFocusIn);
      host.addEventListener("focusout", this._onFocusOut);
      window.addEventListener("resize", this._onChange);

      this._ro = typeof ResizeObserver === "function" ? new ResizeObserver(this._onChange) : null;
      if (this._ro) this._ro.observe(host);
      this._mo = new MutationObserver((records) => {
        // The engine's own writes in the SVG are not news.
        if (records.every((r) => this.svg.contains(r.target))) return;
        this._clipCache = new WeakMap();
        this._touch();
      });
      this._mo.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "hidden", "style", "open"] });

      BOARDS.add(this);
      this._touch();
    }

    // ---- Public API --------------------------------------------------------

    // from, to: an element, a selector (looked up inside the host), a function
    // returning an element, or a point { clientX, clientY }. A selector or function
    // survives its row being re-rendered.
    connect(from, to, o) {
      o = o || {};
      const id = o.id != null ? String(o.id) : `w${++this._seq}`;
      const old = this._wires.get(id);
      if (old) return old.set(Object.assign({ from, to }, o));
      const w = new Wire(this, id, from, to, o);
      this._wires.set(id, w);
      this._portsDirty = true;
      this._touch();
      return w;
    }

    // The whole set, by id: new ids are drawn, known ids updated, the rest removed.
    // The way to redraw from WIZARD._ovModel after any change.
    sync(list, o) {
      const { animate = false, stagger = 0 } = o || {};
      const keep = new Set();
      (list || []).forEach((d, i) => {
        const id = String(d.id != null ? d.id : i);
        keep.add(id);
        const known = this._wires.get(id);
        if (known) known.set(d);
        else this.connect(d.from, d.to, Object.assign({}, d, { id, animate: d.animate != null ? d.animate : animate, delay: stagger * i }));
      });
      for (const [id, w] of [...this._wires]) if (!keep.has(id)) w.remove();
      return this;
    }

    get(id) { return this._wires.get(String(id)) || null; }
    wires() { return [...this._wires.values()]; }
    clear() { for (const w of [...this._wires.values()]) w.remove(); return this; }

    // A rubber band while patching: a live wire from a port to the pointer.
    //   const g = board.ghost(port); g.move(e.clientX, e.clientY); g.remove();
    ghost(from, o) {
      const point = { clientX: 0, clientY: 0 };
      const w = this.connect(from, () => point, Object.assign({ state: "live", id: "__ghost" }, o || {}));
      w.g.classList.add("is-ghost");
      return {
        wire: w,
        move: (x, y) => { point.clientX = x; point.clientY = y; this._touch(); },
        remove: () => w.remove(),
      };
    }

    // Light some wires and their two ends, and fade the rest.
    // target: an element (a row or port), a Wire, an array of Wires, or null.
    highlight(target) {
      const next = new Set();
      if (target instanceof Wire) next.add(target);
      else if (Array.isArray(target)) target.forEach((w) => next.add(w));
      else if (target && target.nodeType === 1) {
        for (const w of this._wires.values()) {
          const a = resolve(w.from, this.host), b = resolve(w.to, this.host);
          if ((a && a.nodeType === 1 && target.contains(a)) || (b && b.nodeType === 1 && target.contains(b))) next.add(w);
        }
      }
      for (const w of this._litWires) if (!next.has(w)) w.g.classList.remove("is-lit");
      const ends = new Set();
      for (const w of next) {
        // Last in the group paints on top, so the lit wire crosses over the others.
        if (!w.g.classList.contains("is-lit")) { w.g.classList.add("is-lit"); this.layer.append(w.g); }
        for (const end of [w.from, w.to]) {
          const e = resolve(end, this.host);
          if (!e || e.nodeType !== 1) continue;
          ends.add(e);
          const row = e.closest(ROW_SELECTOR);
          if (row) ends.add(row);
        }
      }
      for (const e of this._lit) if (!ends.has(e)) e.classList.remove("is-lit");
      for (const e of ends) if (!this._lit.has(e)) e.classList.add("is-lit");
      this._lit = ends;
      this._litWires = next;
      this.host.classList.toggle("is-wire-focus", next.size > 0);
      return this;
    }

    redraw() { this._touch(); return this; }

    // Redraw every frame for this long: a slide or a collapse the engine cannot see.
    follow(ms) {
      this._followUntil = Math.max(this._followUntil, performance.now() + (ms == null ? 600 : ms));
      schedule();
      return this;
    }

    destroy() {
      BOARDS.delete(this);
      const h = this.host;
      h.removeEventListener("scroll", this._onScroll, { capture: true });
      h.removeEventListener("transitionrun", this._onRun);
      h.removeEventListener("animationstart", this._onRun);
      h.removeEventListener("pointerover", this._onOver);
      h.removeEventListener("pointerleave", this._onLeave);
      h.removeEventListener("focusin", this._onFocusIn);
      h.removeEventListener("focusout", this._onFocusOut);
      window.removeEventListener("resize", this._onChange);
      if (this._ro) this._ro.disconnect();
      this._mo.disconnect();
      for (const e of this._marked) e.removeAttribute("data-wire");
      for (const e of this._lit) e.classList.remove("is-lit");
      h.classList.remove("is-wire-focus");
      this.svg.remove();
    }

    // ---- Inside ------------------------------------------------------------

    _touch() { this._dirty = true; schedule(); }

    _pointerRow(t) {
      if (!this.opts.hover) return;
      const row = t && t.closest ? t.closest(`${ROW_SELECTOR}, .pb-port`) : null;
      if (row === this._hoverRow) return;
      this._hoverRow = row;
      this.highlight(row);
    }

    // The nearest scrolling ancestor inside the host: where this end gets clipped.
    _clipOf(el) {
      if (this._clipCache.has(el)) return this._clipCache.get(el);
      let clip = null;
      for (let p = el.parentElement; p && p !== this.host; p = p.parentElement) {
        const o = getComputedStyle(p).overflowY;
        if (o === "auto" || o === "scroll") { clip = p; break; }
      }
      this._clipCache.set(el, clip);
      if (clip) {
        if (!this._clipIds.has(clip)) {
          this._clipIds.set(clip, ++this._clipSeq);
          if (this._ro) this._ro.observe(clip);
        }
      }
      return clip;
    }

    // One end's place in client coordinates. dirX is where the wire leaves it.
    _readEnd(target, box, dirX, sideOpt) {
      if (box.point) return { x: box.cx, y: box.cy, dir: dirX, off: null };
      const side = sideOpt || "auto";
      const x = side === "center" ? box.cx
        : side === "left" ? box.left
        : side === "right" ? box.right
        : dirX > 0 ? box.right : box.left;
      const end = { x, y: box.cy, dir: side === "left" ? -1 : side === "right" ? 1 : dirX, off: null };
      const clip = this._clipOf(target);
      if (clip) {
        const c = clip.getBoundingClientRect();
        if (box.cy < c.top || box.cy > c.bottom) {
          end.off = box.cy < c.top ? "up" : "down";
          end.clip = clip;
          end.clipRect = c;
          end.el = target;
          end.dist = end.off === "up" ? c.top - box.cy : box.cy - c.bottom;
          // Clipped at the column's edge, in the gutter, where the marker sits.
          end.x = (dirX > 0 ? c.right : c.left) + dirX * 10;
          end.y = end.off === "up" ? c.top + 11 : c.bottom - 11;
        }
      }
      return end;
    }

    _render() {
      this._dirty = false;
      const host = this.host;
      if (!host.isConnected || !host.getClientRects().length) return;   // redrawn when its step shows
      if (!this.svg.isConnected) host.append(this.svg);                 // a re-render took it away

      // READ: every box, once.
      const hr = host.getBoundingClientRect();
      const ox = hr.left + host.clientLeft, oy = hr.top + host.clientTop;
      const items = [];
      const marks = new Map();
      const hide = [];
      for (const w of this._wires.values()) {
        const a = resolve(w.from, host), b = resolve(w.to, host);
        const ba = boxOf(a), bb = boxOf(b);
        if (!ba || !bb) { hide.push(w); continue; }
        const dir = bb.cx >= ba.cx ? 1 : -1;
        const side = w.side || {};
        const pa = this._readEnd(a, ba, dir, side.from);
        const pb = this._readEnd(b, bb, -dir, side.to);
        items.push({ w, a: pa, b: pb, lane: 0 });
        if (this.opts.markers) {
          for (const end of [pa, pb]) {
            if (!end.off) continue;
            const key = `${this._clipIds.get(end.clip)}:${end.off}:${end.x > (end.clipRect.left + end.clipRect.right) / 2 ? "r" : "l"}`;
            const m = marks.get(key) || { key, x: end.x, y: end.y, off: end.off, count: 0, state: "dim", clip: end.clip, near: null, nearDist: Infinity };
            m.count++;
            if (RANK[w.state] > RANK[m.state]) m.state = w.state;
            if (end.dist < m.nearDist) { m.nearDist = end.dist; m.near = end.el; }
            marks.set(key, m);
          }
        }
      }

      // Printed traces run in parallel lanes, like a bus on a circuit board.
      const route = this.opts.route === "auto" ? (isLight() ? "trace" : "bezier") : this.opts.route;
      if (route === "trace") {
        const lanes = (list, cmp, shift) => {
          list.sort(cmp);
          list.forEach((it, i) => { it.lane = (list.length - 1) / 2 - i + shift; it.laneN = list.length; });
        };
        lanes(items.filter((i) => i.b.y > i.a.y + 0.5), (p, q) => p.a.y - q.a.y || p.b.y - q.b.y, 0);
        lanes(items.filter((i) => i.b.y < i.a.y - 0.5), (p, q) => q.a.y - p.a.y || q.b.y - p.b.y, 0.5);
      }

      // WRITE: every path, once, and only if it changed.
      for (const w of hide) if (!w._hidden) { w.g.style.display = "none"; w._hidden = true; }
      for (const it of items) {
        const w = it.w;
        if (w._hidden) { w.g.style.display = ""; w._hidden = false; }
        const A = { x: it.a.x - ox, y: it.a.y - oy, dir: it.a.dir };
        const B = { x: it.b.x - ox, y: it.b.y - oy, dir: it.b.dir };
        const d = route === "trace" ? tracePath(A, B, it.lane, it.laneN) : bezierPath(A, B, this.opts.curve);
        if (d !== w._d) {
          w._d = d;
          w.halo.setAttribute("d", d);
          w.core.setAttribute("d", d);
          if (w.hit) w.hit.setAttribute("d", d);
          if (w.pulseEl) w.pulseEl.setAttribute("d", d);
          for (const s of w.g.querySelectorAll(".pb-wire-spark")) s.setAttribute("d", d);
        }
        const clipped = !!(it.a.off || it.b.off);
        if (clipped !== w._clipped) { w.g.classList.toggle("is-clipped", clipped); w._clipped = clipped; }
      }
      this._renderMarks(marks, ox, oy);
      if (this._portsDirty) this._syncPorts();
    }

    _renderMarks(marks, ox, oy) {
      for (const [key, g] of this._marks) if (!marks.has(key)) { g.remove(); this._marks.delete(key); }
      for (const [key, m] of marks) {
        let g = this._marks.get(key);
        if (!g) {
          g = svgEl("g", { class: "pb-wire-mark", role: "presentation" });
          g.append(svgEl("rect", { class: "pb-wire-mark-plate", y: "-7", height: "14", rx: "2.5" }),
            svgEl("path", { class: "pb-wire-mark-tri" }),
            svgEl("text", { class: "pb-wire-mark-n", y: "3.5" }));
          g.addEventListener("click", () => g._reveal && g._reveal());
          this.markLayer.append(g);
          this._marks.set(key, g);
        }
        const many = m.count > 1;
        const wide = many ? 12 + 6 * String(m.count).length : 14;
        g.setAttribute("data-state", m.state);
        g.setAttribute("transform", `translate(${r2(m.x - ox)} ${r2(m.y - oy)})`);
        const plate = g.children[0];
        plate.setAttribute("x", r2(-wide / 2));
        plate.setAttribute("width", wide);
        const tx = many ? -wide / 2 + 6.5 : 0;
        g.children[1].setAttribute("d", m.off === "up"
          ? `M${tx - 3} 2L${tx} -2.5L${tx + 3} 2Z`
          : `M${tx - 3} -2L${tx} 2.5L${tx + 3} -2Z`);
        const n = g.children[2];
        n.setAttribute("x", r2(tx + 5));
        n.textContent = many ? String(m.count) : "";
        // A click scrolls the column to the nearest end this marker stands for.
        g._reveal = () => {
          if (!m.near || !m.near.isConnected) return;
          const c = m.clip.getBoundingClientRect(), r = m.near.getBoundingClientRect();
          m.clip.scrollBy({ top: r.top + r.height / 2 - (c.top + c.height / 2), behavior: reducedMotion() ? "auto" : "smooth" });
        };
      }
    }

    // A port shows the strongest state of the wires on it (data-wire). Styled in
    // wizardWires.css, so a step never colours a port itself.
    _syncPorts() {
      this._portsDirty = false;
      const seen = new Map();
      for (const w of this._wires.values()) {
        if (w.id === "__ghost") continue;
        for (const end of [w.from, w.to]) {
          const e = resolve(end, this.host);
          if (!e || e.nodeType !== 1) continue;
          const had = seen.get(e);
          if (had == null || RANK[w.state] > RANK[had]) seen.set(e, w.state);
        }
      }
      for (const e of this._marked) if (!seen.has(e)) e.removeAttribute("data-wire");
      for (const [e, s] of seen) if (e.getAttribute("data-wire") !== s) e.setAttribute("data-wire", s);
      this._marked = new Set(seen.keys());
    }
  }

  function resolve(end, host) {
    if (end == null) return null;
    if (typeof end === "function") return end();
    if (typeof end === "string") return host.querySelector(end);
    return end;
  }

  function boxOf(el) {
    if (!el) return null;
    if (el.nodeType !== 1) {
      return typeof el.clientX === "number" ? { point: true, cx: el.clientX, cy: el.clientY } : null;
    }
    if (!el.isConnected || !el.getClientRects().length) return null;
    const r = el.getBoundingClientRect();
    return { left: r.left, right: r.right, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
  }

  // The patch cable: leaves and arrives level.
  function bezierPath(a, b, curve) {
    const h = Math.max(14, Math.abs(b.x - a.x) * curve);
    return `M${r2(a.x)} ${r2(a.y)}C${r2(a.x + a.dir * h)} ${r2(a.y)} ${r2(b.x + b.dir * h)} ${r2(b.y)} ${r2(b.x)} ${r2(b.y)}`;
  }

  // The printed trace: level, 45 degrees, upright, 45 degrees, level, with soft
  // corners. Lanes keep parallel traces apart, the way a metro map draws a bundle.
  function tracePath(a, b, lane, laneN) {
    const W = Math.abs(b.x - a.x), H = Math.abs(b.y - a.y);
    if (H < 8) return `M${r2(a.x)} ${r2(a.y)}L${r2(b.x)} ${r2(b.y)}`;
    const sx = b.x >= a.x ? 1 : -1, sy = b.y >= a.y ? 1 : -1;
    const stub = Math.min(14, W * 0.1);
    const avail = Math.max(2, W - 2 * stub);
    const rho = Math.min(H / 2, avail / 2);
    const free = avail - 2 * rho;
    const pitch = Math.min(7, free / Math.max(1, (laneN || 1)));
    const shift = Math.max(-free / 2, Math.min(free / 2, (lane || 0) * pitch));
    const xv = (a.x + b.x) / 2 + sx * shift;
    return roundPoly([
      a,
      { x: xv - sx * rho, y: a.y },
      { x: xv, y: a.y + sy * rho },
      { x: xv, y: b.y - sy * rho },
      { x: xv + sx * rho, y: b.y },
      b,
    ], 5);
  }

  function roundPoly(raw, radius) {
    const pts = [];
    for (const p of raw) {
      const q = pts[pts.length - 1];
      if (!q || Math.hypot(p.x - q.x, p.y - q.y) > 0.25) pts.push(p);
    }
    let d = `M${r2(pts[0].x)} ${r2(pts[0].y)}`;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i], u = pts[i - 1], v = pts[i + 1];
      const lu = Math.hypot(u.x - p.x, u.y - p.y), lv = Math.hypot(v.x - p.x, v.y - p.y);
      const ru = Math.min(radius, lu / 2), rv = Math.min(radius, lv / 2);
      d += `L${r2(p.x + (u.x - p.x) / lu * ru)} ${r2(p.y + (u.y - p.y) / lu * ru)}`
        + `Q${r2(p.x)} ${r2(p.y)} ${r2(p.x + (v.x - p.x) / lv * rv)} ${r2(p.y + (v.y - p.y) / lv * rv)}`;
    }
    const last = pts[pts.length - 1];
    return `${d}L${r2(last.x)} ${r2(last.y)}`;
  }

  // ==========================================================================
  // Tiny pictures from the user's own file. All return an element; use
  // .outerHTML in a template. They draw in currentColor where they can, so a
  // theme change or a lit row recolours them with no redraw.
  // ==========================================================================

  // Mini dots from obsm[i].preview ({sample:[[x,y],...]}) or a plain array of
  // pairs. Aspect ratio kept, y grows down as in the viewer. One <path>.
  function dots(src, o) {
    const { w = 40, h = 26, pad = 1.5, size = 1.1, max = 500 } = o || {};
    let sample = Array.isArray(src) ? src : (src && src.sample) || [];
    if (sample.length > max) {
      const step = sample.length / max;
      sample = Array.from({ length: max }, (_, i) => sample[Math.floor(i * step)]);
    }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of sample) {
      if (p[0] < x0) x0 = p[0];
      if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1];
      if (p[1] > y1) y1 = p[1];
    }
    const k = Math.min((w - 2 * pad) / Math.max(1e-9, x1 - x0), (h - 2 * pad) / Math.max(1e-9, y1 - y0));
    const ox = (w - (x1 - x0) * k) / 2, oy = (h - (y1 - y0) * k) / 2;
    let d = "";
    for (const p of sample) d += `M${r2((p[0] - x0) * k + ox)} ${r2((p[1] - y0) * k + oy)}h0`;
    const svg = svgEl("svg", { class: "pb-mini pb-mini--dots", width: w, height: h, viewBox: `0 0 ${w} ${h}`, "aria-hidden": "true" });
    if (d) svg.append(svgEl("path", { d, fill: "none", stroke: "currentColor", "stroke-width": size, "stroke-linecap": "round" }));
    return svg;
  }

  // Tiny histogram from a preview ({counts:[...]}) or an array of counts. A heavy
  // tail would leave one bar and nothing else, so past a 50:1 spread the bars go
  // on a log scale (scale: "linear" | "log" forces it). One <path>.
  function hist(src, o) {
    const { w = 56, h = 16, gap = 1, scale = "auto" } = o || {};
    const counts = (Array.isArray(src) ? src : (src && src.counts) || []).map((c) => +c || 0);
    const svg = svgEl("svg", { class: "pb-mini pb-mini--hist", width: w, height: h, viewBox: `0 0 ${w} ${h}`, "aria-hidden": "true" });
    if (!counts.length) return svg;
    const top = Math.max(...counts, 1);
    const pos = counts.filter((c) => c > 0);
    const useLog = scale === "log" || (scale === "auto" && pos.length && top / Math.min(...pos) > 50);
    const f = useLog ? (c) => Math.log1p(c) / Math.log1p(top) : (c) => c / top;
    const bw = Math.max(0.5, (w - gap * (counts.length - 1)) / counts.length);
    let d = "";
    counts.forEach((c, i) => {
      if (c <= 0) return;
      const bh = Math.max(1, f(c) * h);
      d += `M${r2(i * (bw + gap))} ${r2(h)}v${r2(-bh)}h${r2(bw)}v${r2(bh)}Z`;
    });
    if (d) svg.append(svgEl("path", { d, fill: "currentColor", "shape-rendering": "crispEdges" }));
    return svg;
  }

  // Swatch strip from a categorical preview ({top:[[label,count],...], n_categories}).
  // Segment width is the real share of cells. Colours are the viewer's: the converter
  // sorts levels by frequency and zips the palette onto them, so the i-th most common
  // category here is paletteForN(n)[i] there. What the preview does not list shares one
  // neutral tail. opts.colors {label: hex} overrides (a colour column in the file).
  function swatches(src, o) {
    const { w = 72, h = 8, colors = null, total = null } = o || {};
    const top = (src && src.top) || [];
    const n = (src && src.n_categories) || top.length;
    const pal = typeof paletteForN === "function" ? paletteForN(Math.max(n, top.length)) : [];
    const shown = top.reduce((s, t) => s + (+t[1] || 0), 0);
    const rest = total != null ? Math.max(0, total - shown) : 0;
    const strip = document.createElement("span");
    strip.className = "pb-mini pb-mini--strip";
    strip.setAttribute("aria-hidden", "true");
    strip.style.width = `${w}px`;
    strip.style.height = `${h}px`;
    top.forEach((t, i) => {
      const seg = document.createElement("i");
      seg.style.flexGrow = String(+t[1] || 0);
      seg.style.background = (colors && colors[t[0]]) || pal[i] || "#888888";
      strip.append(seg);
    });
    if (rest > 0 || n > top.length) {
      const seg = document.createElement("i");
      seg.className = "is-rest";
      seg.style.flexGrow = String(rest || shown * 0.12);
      strip.append(seg);
    }
    return strip;
  }

  // ==========================================================================
  // The steps, and the wizard's header stepper
  // ==========================================================================
  const listeners = { step: new Set(), convert: new Set(), view: new Set() };
  const emit = (type, detail) => { for (const fn of listeners[type] || []) { try { fn(detail); } catch (e) { console.error(e); } } };
  const readyQueue = [];
  let readyDone = false;
  let busy = false;

  const currentStep = () => {
    const c = document.querySelector(".wizard-stepper .wstep-chip.active");
    return c ? c.dataset.step : null;
  };

  function onStep(name) {
    if (name !== "convert") markStation("convert", null);
    for (const b of BOARDS) b._touch();     // a board that was hidden draws now
    emit("step", { step: name });
  }

  function setBusy(on) {
    busy = on;
    const v = document.getElementById("view-wizard");
    if (v) v.classList.toggle("is-converting", on);
  }

  // The end of a conversion on the header stepper: done, failed, or plain again. setWizardStep
  // owns .active and .done; these two classes say how the current step came out.
  function markStation(step, state) {
    const c = document.querySelector(`.wizard-stepper .wstep-chip[data-step="${step}"]`);
    if (!c) return;
    c.classList.toggle("is-done", state === "done");
    c.classList.toggle("is-failed", state === "failed");
    if (step === "convert") labelLeave(state === "done");
  }

  // Once a dataset is built, nothing is left to cancel: the same button says where it goes.
  function labelLeave(done) {
    const w = document.querySelector("#wizard-back span:last-child");
    if (w) w.textContent = done ? "Home" : "Cancel";
    const i = document.querySelector("#wizard-back .material-symbols-outlined");
    if (i) i.textContent = done ? "arrow_back" : "close";
  }

  // Busy and result for the steps, without touching runConvert's body.
  function wrapConvert() {
    if (typeof WIZARD === "undefined" || WIZARD._pbConvertWrapped) return;
    WIZARD._pbConvertWrapped = true;
    const run = WIZARD.runConvert;
    WIZARD.runConvert = async function (...args) {
      markStation("convert", null);
      setBusy(true);
      emit("convert", { phase: "start" });
      try { return await run.apply(this, args); }
      finally {
        setBusy(false);
        emit("convert", { phase: "end" });
      }
    };
  }

  // Compact count, the viewer's own format: 235.8K.
  function fmt(n) {
    if (typeof fmtCells === "function") return fmtCells(n);
    return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(n);
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  // The icon of the viewer tab a field feeds, so the user recognises it.
  const TAB_ICONS = {
    types: "cell_tower", genes: "genetics", pathways: "schema", landscape: "landscape", lr: "conversion_path",
    cats: "category", conts: "linear_scale", niches: "hub", obsm: "science", embed: "scatter_plot",
    stats: "bar_chart", image: "image", boundaries: "hexagon", transcripts: "grain", sections: "stacks",
    slab: "view_in_ar", coordinates: "my_location", dataset: "badge",
  };

  // ==========================================================================
  // Row pieces: the Wires view and Step 3 draw the same rows from these. All return elements.
  // ==========================================================================
  function icon(name, cls) {
    const s = document.createElement("span");
    s.className = `material-symbols-outlined${cls ? ` ${cls}` : ""}`;
    s.setAttribute("aria-hidden", "true");
    s.textContent = name;
    return s;
  }

  const GLYPHS = {
    ok:   ["check_circle", "Mapped"],
    look: ["warning", "Worth a look"],
    req:  ["error", "Required"],
    off:  ["radio_button_unchecked", "Not set"],
    lock: ["lock", "Locked"],
  };
  function glyph(kind, label) {
    const g = GLYPHS[kind] || GLYPHS.off;
    const s = icon(g[0], `pb-glyph pb-glyph--${kind}`);
    s.removeAttribute("aria-hidden");
    s.setAttribute("role", "img");
    s.setAttribute("aria-label", label || g[1]);
    return s;
  }

  function port(label) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "pb-port";
    b.title = "Drag to a port";
    b.setAttribute("aria-label", label);
    return b;
  }

  // ==========================================================================
  // The Tiles | Wires switch, and the one choice behind it
  // ==========================================================================
  // Every mapping with a Wires view (the Map step, the atlas import) shows the same switch
  // and remembers one choice for all of them, in localStorage: Tiles until Wires is picked.
  // A change is told to every view at once, PB.on("view"), so a mapping out of sight is in
  // the right view when it shows. The view that changed it is in that view already.
  const VIEW_KEY = "pv-wizard-map-view";
  let viewNow = null;      // the choice, when localStorage cannot keep it
  function savedView() {
    try { return localStorage.getItem(VIEW_KEY) === "wires" ? "wires" : "tiles"; } catch { return viewNow || "tiles"; }
  }
  function saveView(v) {
    const view = v === "wires" ? "wires" : "tiles";
    viewNow = view;
    try { localStorage.setItem(VIEW_KEY, view); } catch { /* the choice lasts this session only */ }
    emit("view", { view });
  }

  // o: get() the view on screen, set(view) to change it, id. Returns the radiogroup;
  // its sync() marks the view on screen after a change made elsewhere.
  function viewSwitch(o) {
    const seg = document.createElement("div");
    seg.className = "bn-seg wiz-view-seg";
    if (o.id) seg.id = o.id;
    seg.setAttribute("role", "radiogroup");
    seg.setAttribute("aria-label", "View of the mapping");
    for (const [v, label, ic] of [["tiles", "Tiles", "dashboard"], ["wires", "Wires", "conversion_path"]]) {
      const b = document.createElement("button");
      b.className = "bn-seg-opt";
      b.type = "button";
      b.setAttribute("role", "radio");
      b.dataset.mapView = v;
      b.append(icon(ic), label);
      seg.append(b);
    }
    seg.addEventListener("click", (e) => {
      const b = e.target.closest(".bn-seg-opt");
      if (b) o.set(b.dataset.mapView);
    });
    seg.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      const next = o.get() === "wires" ? "tiles" : "wires";
      o.set(next);
      seg.querySelector(`[data-map-view="${next}"]`).focus();
    });
    seg.sync = () => {
      for (const b of seg.querySelectorAll(".bn-seg-opt")) {
        const on = b.dataset.mapView === o.get();
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      }
    };
    seg.sync();
    return seg;
  }

  // ==========================================================================
  // Patching: how a person changes a board's wires
  // ==========================================================================
  // Click a port then a port, drag from one to the other, or from the keyboard: Enter on a
  // port, the arrow keys to walk what it can reach, Enter again. Doing it to a pair already
  // wired takes the wire out, and so does a click on the wire. While a patch is in hand, only
  // what can connect stays lit.
  //
  // The board's rows: .pb-src[data-path] on the left, .pb-dst[data-dst] on the right, each with
  // its port as el.port; a wire's id is `${path}>${key}`. What a pair can mean is the caller's,
  // as sinks: { dst, on(), set(), clear } (clear null: a locked field, its wire opens it). The
  // sinks write to the native controls; nothing here does.
  //
  //   a.srcRows()          [[path, el], ...]: the left rows
  //   a.dstRows()          [[key, el], ...]: the right rows, top to bottom
  //   a.sinks(path)        every sink of one left row
  //   a.open(key)          a destination's own settings (a locked wire leads there)
  //   a.armed(end, marked) optional, once the rows are marked: marked maps the far side's
  //                        keys (or paths) to their sink or null
  //   a.disarmed()         optional, once the marks are gone
  //   a.live()             optional: Escape and a press elsewhere put a patch away only then
  //   a.click(e)           optional: the board's other clicks, when no patch is in hand
  //
  // Returns { board, armed(), disarm(), sync(list, opts), relight() }. sync is board.sync
  // that keeps a rubber band in hand and marks the wires a click cannot take out.
  function patchbay(host, a) {
    const S = { armed: null, press: null, ghost: null, pt: { clientX: 0, clientY: 0 }, x: null };
    const board = new Board(host, { interactive: true, onWireClick });
    // While a port is armed it stays lit. With a rubber band in hand nothing else lights up, so
    // the band stays the brightest thing on the board; from the keyboard, the port in focus does.
    const orig = board.highlight.bind(board);
    board.highlight = (t) => orig(S.armed && S.ghost ? S.armed.port : (t || (S.armed ? S.armed.port : null)));
    const relight = () => board.highlight(board._hoverRow || null);
    board.svg.addEventListener("pointermove", (e) => {
      if (S.armed || !e.target.classList || !e.target.classList.contains("pb-wire-hit")) return;
      if (e.target.parentElement.classList.contains("is-fixed")) { wireMark(null); return; }
      wireMark(e);
    });
    board.svg.addEventListener("pointerout", () => wireMark(null));
    const sinkOf = (path, key) => (a.sinks(path) || []).find((s) => s.dst === key) || null;

    function sync(list, o) {
      const all = (list || []).slice();
      if (S.ghost) all.push({ id: "__ghost", from: S.ghost.from, to: S.ghost.to, state: "live" });
      board.sync(all, o);
      for (const w of board.wires()) {
        if (!w.data) continue;
        const sink = sinkOf(w.data.path, w.data.dst);
        w.g.classList.toggle("is-fixed", !(sink && sink.clear));
      }
      relight();
    }

    // The small x that says a click on this wire takes it out.
    function wireMark(e) {
      let m = S.x;
      if (!e) { if (m) m.hidden = true; return; }
      if (!m) {
        m = document.createElement("span");
        m.className = "wires-x";
        m.setAttribute("aria-hidden", "true");
        m.append(icon("close"));
        S.x = m;
      }
      if (!m.isConnected) host.append(m);
      const b = host.getBoundingClientRect();
      m.hidden = false;
      m.style.left = `${e.clientX - b.left}px`;
      m.style.top = `${e.clientY - b.top}px`;
    }

    function onWireClick(w) {
      if (S.armed || !w.data) return;
      const s = sinkOf(w.data.path, w.data.dst);
      wireMark(null);
      if (s && s.clear) s.clear();
      else a.open(w.data.dst);       // a locked field: its wire leads to its settings
    }

    // ---- A patch in hand: a state, then one write ----------------------------
    function endOf(el) {
      const src = el.closest(".pb-src[data-path]");
      if (src) return { kind: "src", path: src.dataset.path };
      const dst = el.closest(".pb-dst[data-dst]");
      if (dst) return { kind: "dst", key: dst.dataset.dst };
      return null;
    }

    function arm(end, port, opts) {
      disarm();
      S.armed = Object.assign({}, end, { port, keyboard: !!(opts && opts.keyboard) });
      port.classList.add("is-armed");
      port.setAttribute("aria-pressed", "true");
      host.classList.add("is-patching");
      const mark = (rowEl, s) => {
        const on = !!s && s.on();
        rowEl.classList.toggle("is-target", !!s && !on);
        rowEl.classList.toggle("is-unplug", !!s && on && !!s.clear);
        rowEl.classList.toggle("is-off", !s || (on && !s.clear));
        const p = rowEl.port;
        if (p) {
          p.classList.toggle("is-target", !!s && !on);
          p.classList.toggle("is-unplug", !!s && on && !!s.clear);
          p.classList.toggle("is-off", !s || (on && !s.clear));
          if (!s) p.tabIndex = -1;
        }
      };
      const marked = new Map();
      let first = null;
      if (end.kind === "src") {
        const ss = a.sinks(end.path) || [];
        for (const [key, el] of a.dstRows()) {
          const s = ss.find((x) => x.dst === key) || null;
          mark(el, s);
          marked.set(key, s);
          if (s && !first) first = el.port;
        }
        for (const [path, row] of a.srcRows()) {
          if (path === end.path) continue;
          row.classList.add("is-off");
          if (row.port) { row.port.classList.add("is-off"); row.port.tabIndex = -1; }
        }
      } else {
        for (const [path, el] of a.srcRows()) {
          const s = sinkOf(path, end.key);
          mark(el, s);
          marked.set(path, s);
          if (s && !first) first = el.port;
        }
        for (const [key, el] of a.dstRows()) {
          if (key === end.key) continue;
          el.classList.add("is-off");
          if (el.port) { el.port.classList.add("is-off"); el.port.tabIndex = -1; }
        }
      }
      if (a.armed) a.armed(end, marked);
      if (S.armed.keyboard) {
        if (first) first.focus({ preventScroll: true });
      } else {
        const from = () => S.armed && S.armed.port;
        const to = () => S.pt;
        S.ghost = { from, to };
        const w = board.connect(from, to, { id: "__ghost", state: "live" });
        w.g.classList.add("is-ghost");
      }
      relight();
    }

    function disarm() {
      if (S.ghost) {
        const g = board.get("__ghost");
        if (g) g.remove();
      }
      S.ghost = null;
      if (!S.armed) return;
      const port = S.armed.port;
      S.armed = null;
      port.classList.remove("is-armed");
      port.removeAttribute("aria-pressed");
      host.classList.remove("is-patching");
      for (const el of host.querySelectorAll(".pb-src, .pb-dst")) {
        el.classList.remove("is-target", "is-unplug", "is-off", "is-offered", "is-hover-target");
        if (el.port) { el.port.classList.remove("is-target", "is-unplug", "is-off"); el.port.removeAttribute("tabindex"); }
      }
      if (a.disarmed) a.disarmed();
      relight();
    }

    // The write: one source, one destination, on or off.
    function connect(x, y) {
      const src = x.kind === "src" ? x : y, dst = x.kind === "dst" ? x : y;
      const s = sinkOf(src.path, dst.key);
      const keyboard = S.armed && S.armed.keyboard;
      const back = S.armed && S.armed.port;
      disarm();
      if (!s) return false;
      const on = s.on();
      if (on && !s.clear) return false;
      if (on) s.clear();
      else {
        s.set();
        const w = board.get(`${src.path}>${dst.key}`);
        if (w) w.fire({ duration: 700 });
      }
      if (keyboard && back && back.isConnected) back.focus({ preventScroll: true });
      return true;
    }

    function portPressed(port, opts) {
      const end = endOf(port);
      if (!end) return;
      const armed = S.armed;
      if (!armed) { arm(end, port, opts); return; }
      if (armed.port === port) { disarm(); return; }
      if (end.kind !== armed.kind) { connect(armed, end); return; }
      arm(end, port, opts);
    }

    function targetUnder(x, y) {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const row = el.closest(".pb-dst[data-dst], .pb-src[data-path]");
      if (!row || !S.armed) return null;
      const end = endOf(row);
      if (!end || end.kind === S.armed.kind) return null;
      if (!row.classList.contains("is-target") && !row.classList.contains("is-unplug")) return null;
      return { row, end };
    }

    function movePointer(e) {
      if (!S.armed) return;
      const hit = targetUnder(e.clientX, e.clientY);
      for (const el of host.querySelectorAll(".is-hover-target")) if (!hit || el !== hit.row) el.classList.remove("is-hover-target");
      if (hit) {
        hit.row.classList.add("is-hover-target");
        // The rubber band snaps to the port it would plug into.
        const b = hit.row.port.getBoundingClientRect();
        S.pt.clientX = b.left + b.width / 2;
        S.pt.clientY = b.top + b.height / 2;
      } else {
        S.pt.clientX = e.clientX;
        S.pt.clientY = e.clientY;
      }
      board.redraw();
      edgeScroll(e);
    }

    // A long column scrolls by itself while a wire is dragged near its edge.
    function edgeScroll(e) {
      if (!S.press || !S.press.moved) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const col = el && el.closest(".pb-col-scroll");
      if (!col) return;
      const r = col.getBoundingClientRect(), zone = 28;
      if (e.clientY < r.top + zone) col.scrollTop -= 8;
      else if (e.clientY > r.bottom - zone) col.scrollTop += 8;
    }

    function onPointerDown(e) {
      if (e.button !== 0) return;
      const port = e.target.closest && e.target.closest("button.pb-port");
      if (!port) return;
      e.preventDefault();
      if (document.activeElement !== port) port.focus({ preventScroll: true });
      S.press = { port, x: e.clientX, y: e.clientY, moved: false };
      S.pt.clientX = e.clientX;
      S.pt.clientY = e.clientY;
      window.addEventListener("pointermove", onPressMove);
      window.addEventListener("pointerup", onPressUp);
      window.addEventListener("pointercancel", onPressCancel);
    }
    function onPressMove(e) {
      const p = S.press;
      if (!p) return;
      if (!p.moved && Math.hypot(e.clientX - p.x, e.clientY - p.y) > 4) {
        p.moved = true;
        if (!S.armed || S.armed.port !== p.port) {
          const end = endOf(p.port);
          if (end) arm(end, p.port);
        }
      }
      if (p.moved) movePointer(e);
    }
    function onPressUp(e) {
      const p = S.press;
      endPress();
      if (!p) return;
      if (!p.moved) { portPressed(p.port); return; }
      const hit = targetUnder(e.clientX, e.clientY);
      if (hit && S.armed) connect(S.armed, hit.end);
      else disarm();
    }
    function onPressCancel() { endPress(); disarm(); }
    function endPress() {
      S.press = null;
      window.removeEventListener("pointermove", onPressMove);
      window.removeEventListener("pointerup", onPressUp);
      window.removeEventListener("pointercancel", onPressCancel);
    }

    // Ahead of the row's own: a port, or anything while a patch is in hand. The rest is the board's.
    function onClick(e) {
      const t = e.target;
      if (!t.closest) return;
      const port = t.closest("button.pb-port");
      if (port) {
        e.preventDefault();
        e.stopPropagation();
        // detail 0: Enter or Space. A pointer already did its work on pointer up.
        if (e.detail === 0) portPressed(port, { keyboard: true });
        return;
      }
      if (S.armed) {
        e.preventDefault();
        e.stopPropagation();
        const row = t.closest(".pb-dst[data-dst], .pb-src[data-path]");
        const end = row && endOf(row);
        if (end && end.kind !== S.armed.kind && (row.classList.contains("is-target") || row.classList.contains("is-unplug"))) connect(S.armed, end);
        else disarm();
        return;
      }
      if (a.click) a.click(e);
    }

    function onKey(e) {
      const onPort = e.target.closest && e.target.closest("button.pb-port");
      if (S.armed && onPort && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
        // Up and down walk the ports a patch could reach.
        const ports = [...host.querySelectorAll("button.pb-port.is-target, button.pb-port.is-unplug")].filter((p) => p.getClientRects().length);
        if (ports.length) {
          e.preventDefault();
          const i = ports.indexOf(onPort);
          const n = (i + (e.key === "ArrowDown" ? 1 : -1) + ports.length) % ports.length;
          ports[n].focus();
        }
      }
    }

    // Escape puts away a patch in hand. The picker and a "?" are ahead of it.
    function onDocKey(e) {
      if (e.key !== "Escape" || (a.live && !a.live())) return;
      const B = window.BENCH;
      if (B && B.pop && B.pop.isOpen()) return;
      if (typeof PARAM_HELP !== "undefined" && PARAM_HELP.isOpen()) return;
      if (S.armed) { e.stopPropagation(); e.preventDefault(); const p = S.armed.port; disarm(); p.focus({ preventScroll: true }); }
    }

    function onDocPointer(e) {
      const t = e.target;
      if (S.armed && S.ghost && !S.press && !(t.closest && host.contains(t))) disarm();
    }

    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("click", onClick, true);
    host.addEventListener("keydown", onKey, true);
    document.addEventListener("keydown", onDocKey, true);
    document.addEventListener("pointerdown", onDocPointer, true);
    window.addEventListener("pointermove", (e) => { if (S.armed && !S.press) movePointer(e); });

    return { board, armed: () => S.armed, disarm, sync, relight };
  }

  // Did the last thing the user did come from the keyboard? Decides where focus lands when
  // a screen comes up: a keyboard user needs to see it, a mouse user should not.
  let lastInput = "pointer";
  document.addEventListener("keydown", () => { lastInput = "key"; }, true);
  document.addEventListener("pointerdown", () => { lastInput = "pointer"; }, true);

  const PB = {
    // Wire engine
    board: (host, opts) => new Board(host, opts),
    patchbay,
    framesFresh,
    lastInput: () => lastInput,
    // The Tiles | Wires switch
    viewSwitch, savedView, saveView,
    // Tiny pictures
    dots, hist, swatches,
    // Row pieces
    icon, glyph, port,
    // The Wires view sets this (it holds whatever the Map step assigns, in either view);
    // Step 3 reads it to draw its board.
    routes: null,
    // The steps
    on(type, fn) { listeners[type].add(fn); return () => listeners[type].delete(fn); },
    step: currentStep,
    isConverting: () => busy,
    markStation,
    // fn runs right after the app's own init (initWizard and friends), or now if that is past.
    ready(fn) { if (readyDone) fn(); else readyQueue.push(fn); },
    // Lookups
    TAB_ICONS, fmt, esc,
    // Called by setWizardStep (wizard.js) and by app.js after initApp.
    _onStep: onStep,
    _flushReady() {
      if (readyDone) return;
      readyDone = true;
      for (const fn of readyQueue.splice(0)) { try { fn(); } catch (e) { console.error(e); } }
    },
  };
  window.PB = PB;

  // A theme change reroutes every wire: bezier in the dark, printed trace in the light.
  new MutationObserver(() => { for (const b of BOARDS) b._touch(); })
    .observe(document.body, { attributes: true, attributeFilter: ["class"] });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => { for (const b of BOARDS) b._touch(); });

  wrapConvert();
})();
