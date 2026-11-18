// PointillViz — colour range: the window of values a colour scale spreads over.
//
// A slider with two handles, and the same two ends as numbers that can be
// typed, under a colour bar. The slider runs over the values' whole extent (the
// domain); the window between the handles is what the tab spreads its colormap
// over. A value below the window takes the colormap's first colour and a value
// above it the last, as any clamped colour scale does; what a tab draws for a
// missing or a zero value stays its own rule.
//
// The component reports windows and nothing else. The tab keeps the window,
// paints with it and calls set() whenever the domain or the window changes, so
// this file knows nothing about genes, matrices or the viewer. A drag reports
// at most once per animation frame, and once more, final, when it ends.
//
// The pure helpers come first, so the arithmetic is testable without a DOM.

const COLOR_RANGE = (() => {
  "use strict";

  // The narrowest window, as a fraction of the domain: the handles never meet.
  const MIN_GAP = 1e-3;
  // Arrow keys move a handle 1% of the domain, 10% with Shift or Page Up/Down.
  const KEY_STEP = 0.01, KEY_STEP_BIG = 0.1;

  // Decimals a dragged handle stops at, for a domain `span` wide: whole numbers
  // from 50 up, then finer for narrower domains, at most five.
  function decimals(span) {
    if (!(span > 0) || !Number.isFinite(span)) return 3;
    if (span >= 50) return 0;
    if (span >= 5) return 2;
    if (span >= 0.5) return 3;
    if (span >= 0.05) return 4;
    return 5;
  }
  // v rounded to those decimals, except within half a step of an end of the
  // domain [a, b], which it meets exactly: the ends are rarely round numbers,
  // and a handle pushed to the end means the end.
  function snap(v, a, b) {
    const span = b - a, d = decimals(span), step = Math.pow(10, -d);
    if (Math.abs(v - a) < step / 2) return a;
    if (Math.abs(b - v) < step / 2) return b;
    const f = Math.pow(10, d);
    return Math.round(v * f) / f;
  }
  // A number as the colour bars print one: whole numbers as they are, others
  // from 1000 up to the nearest whole number, the rest to four significant
  // digits.
  function fmt(v) {
    if (!Number.isFinite(v)) return "";
    if (Number.isInteger(v)) return String(v);
    if (Math.abs(v) >= 1000) return String(Math.round(v));
    return String(+v.toPrecision(4));
  }

  // Where value v sits along the domain [a, b], 0..1, and back.
  function toT(v, a, b) {
    const span = b - a;
    if (!(span > 0)) return 0;
    const t = (v - a) / span;
    return t < 0 ? 0 : t > 1 ? 1 : t;
  }
  function toV(t, a, b) { return a + (t < 0 ? 0 : t > 1 ? 1 : t) * (b - a); }

  // The window [lo, hi] inside the domain [a, b], at least MIN_GAP of the
  // domain wide. `keep` names the end that was just set ("lo" or "hi"): when
  // the two would cross, the other one gives way. A non-finite end falls back
  // to the domain's own.
  function clampWindow(lo, hi, a, b, keep) {
    const span = b - a;
    if (!(span > 0)) return [a, b];
    const gap = span * MIN_GAP;
    let l = Number.isFinite(lo) ? Math.min(Math.max(lo, a), b) : a;
    let h = Number.isFinite(hi) ? Math.min(Math.max(hi, a), b) : b;
    if (h - l < gap) {
      if (keep === "lo") { h = Math.min(b, l + gap); l = h - gap; }
      else { l = Math.max(a, h - gap); h = l + gap; }
    }
    return [l, h];
  }

  // Is the window [lo, hi] the default [dlo, dhi]? Within a millionth of the
  // domain, so a value that went through a number field still matches.
  function isDefault(lo, hi, dlo, dhi, a, b) {
    const eps = Math.abs(b - a) * 1e-6;
    return Math.abs(lo - dlo) <= eps && Math.abs(hi - dhi) <= eps;
  }

  const TEMPLATE = `
    <div class="cr" role="group" aria-label="Colour range">
      <div class="cr-track">
        <div class="cr-rail" aria-hidden="true"></div>
        <div class="cr-fill" aria-hidden="true"></div>
        <button type="button" class="cr-h cr-h-lo" data-h="lo" role="slider"
          aria-label="Minimum of the colour range"></button>
        <button type="button" class="cr-h cr-h-hi" data-h="hi" role="slider"
          aria-label="Maximum of the colour range"></button>
      </div>
      <div class="cr-nums">
        <input class="cr-num cr-num-lo" data-f="lo" type="number" step="any" inputmode="decimal"
          aria-label="Minimum of the colour range" title="Minimum: lower values take the first colour">
        <span class="cr-cap">Colour range
          <button type="button" class="cr-reset" title="Reset the colour range" aria-label="Reset the colour range"><span class="material-symbols-outlined" aria-hidden="true">restart_alt</span></button>
        </span>
        <input class="cr-num cr-num-hi" data-f="hi" type="number" step="any" inputmode="decimal"
          aria-label="Maximum of the colour range" title="Maximum: higher values take the last colour">
      </div>
    </div>`;

  // Builds the control into `host` and returns its controller.
  //   opts.onChange(lo, hi, { final, reset }) — the user moved the window;
  //   final is false while a drag is still going on, reset is true for the
  //   Reset button (the window is then the default).
  function mount(host, opts) {
    const o = opts || {};
    host.innerHTML = TEMPLATE;
    host.hidden = true;
    const root = host.querySelector(".cr");
    const track = root.querySelector(".cr-track");
    const fill = root.querySelector(".cr-fill");
    const hLo = root.querySelector(".cr-h-lo"), hHi = root.querySelector(".cr-h-hi");
    const inLo = root.querySelector(".cr-num-lo"), inHi = root.querySelector(".cr-num-hi");
    const reset = root.querySelector(".cr-reset");
    const st = { a: 0, b: 1, lo: 0, hi: 1, dlo: 0, dhi: 1, drag: null, raf: 0 };

    function sync() {
      const tl = toT(st.lo, st.a, st.b), th = toT(st.hi, st.a, st.b);
      const pct = (t) => `${(100 * t).toFixed(3)}%`;
      hLo.style.left = pct(tl);
      hHi.style.left = pct(th);
      fill.style.left = pct(tl);
      fill.style.width = pct(Math.max(0, th - tl));
      for (const [h, v] of [[hLo, st.lo], [hHi, st.hi]]) {
        h.setAttribute("aria-valuemin", fmt(st.a));
        h.setAttribute("aria-valuemax", fmt(st.b));
        h.setAttribute("aria-valuenow", fmt(v));
        h.setAttribute("aria-valuetext", fmt(v));
      }
      for (const [inp, v] of [[inLo, st.lo], [inHi, st.hi]]) {
        if (document.activeElement === inp) continue;
        inp.value = fmt(v);
        inp.min = String(st.a);
        inp.max = String(st.b);
      }
      const dflt = isDefault(st.lo, st.hi, st.dlo, st.dhi, st.a, st.b);
      reset.disabled = dflt;
      reset.classList.toggle("off", dflt);
    }

    function report(final, isReset) {
      if (st.raf) { (typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : clearTimeout)(st.raf); st.raf = 0; }
      if (typeof o.onChange === "function") o.onChange(st.lo, st.hi, { final: !!final, reset: !!isReset });
    }
    // One report per frame while a drag goes on.
    function reportSoon() {
      if (st.raf) return;
      const run = () => { st.raf = 0; if (typeof o.onChange === "function") o.onChange(st.lo, st.hi, { final: false, reset: false }); };
      st.raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16);
    }

    // Sets one end; `stops` rounds it to where a handle stops (drags and keys,
    // never a typed number).
    function setEnd(which, v, stops) {
      const x = stops ? snap(v, st.a, st.b) : v;
      const w = which === "lo" ? clampWindow(x, st.hi, st.a, st.b, "lo")
                               : clampWindow(st.lo, x, st.a, st.b, "hi");
      const moved = w[0] !== st.lo || w[1] !== st.hi;
      st.lo = w[0]; st.hi = w[1];
      sync();
      return moved;
    }

    const posOf = (e) => {
      const r = track.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
    };
    const startDrag = (h, which, e) => {
      e.preventDefault();
      h.focus();
      try { h.setPointerCapture(e.pointerId); } catch (_) { /* a synthetic event has no pointer */ }
      st.drag = which;
      root.classList.add("dragging");
    };
    const endDrag = () => {
      if (!st.drag) return;
      st.drag = null;
      root.classList.remove("dragging");
      report(true, false);
    };
    for (const h of [hLo, hHi]) {
      const which = h.dataset.h;
      h.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        e.stopPropagation();
        startDrag(h, which, e);
      });
      h.addEventListener("pointermove", (e) => {
        if (st.drag !== which) return;
        if (setEnd(which, toV(posOf(e), st.a, st.b), true)) reportSoon();
      });
      h.addEventListener("pointerup", endDrag);
      h.addEventListener("pointercancel", endDrag);
      h.addEventListener("lostpointercapture", endDrag);
      h.addEventListener("keydown", (e) => {
        const span = st.b - st.a;
        let v = null;
        if (e.key === "Home") v = st.a;
        else if (e.key === "End") v = st.b;
        else {
          const dir = (e.key === "ArrowRight" || e.key === "ArrowUp" || e.key === "PageUp") ? 1
            : (e.key === "ArrowLeft" || e.key === "ArrowDown" || e.key === "PageDown") ? -1 : 0;
          if (!dir) return;
          const big = e.shiftKey || e.key === "PageUp" || e.key === "PageDown";
          v = st[which] + dir * span * (big ? KEY_STEP_BIG : KEY_STEP);
        }
        e.preventDefault();
        if (setEnd(which, v, true)) report(true, false);
      });
    }
    // A press on the rail moves the nearer handle there and drags it on.
    track.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || e.target.closest(".cr-h")) return;
      const v = toV(posOf(e), st.a, st.b);
      const which = Math.abs(v - st.lo) <= Math.abs(v - st.hi) ? "lo" : "hi";
      const h = which === "lo" ? hLo : hHi;
      startDrag(h, which, e);
      if (setEnd(which, v, true)) reportSoon();
    });
    for (const inp of [inLo, inHi]) {
      const which = inp.dataset.f;
      inp.addEventListener("change", () => {
        const v = parseFloat(inp.value);
        if (!Number.isFinite(v)) { sync(); return; }
        const moved = setEnd(which, v, false);
        inp.value = fmt(st[which]);
        if (moved) report(true, false);
      });
      inp.addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); inp.blur(); }
        else if (e.key === "Escape") { e.preventDefault(); inp.value = fmt(st[which]); inp.blur(); }
      });
      inp.addEventListener("blur", () => sync());
    }
    reset.addEventListener("click", () => {
      st.lo = st.dlo; st.hi = st.dhi;
      sync();
      report(true, true);
    });

    return {
      element: root,
      // { domain: [a, b], window: [lo, hi], defaults: [dlo, dhi] }. A window
      // arriving mid-drag is the one the drag reported, so the handle the
      // pointer holds keeps the drag's own position.
      set(s) {
        if (!s || !s.domain) return;
        st.a = +s.domain[0]; st.b = +s.domain[1];
        const d = s.defaults || s.domain;
        st.dlo = +d[0]; st.dhi = +d[1];
        if (!st.drag && s.window) { st.lo = +s.window[0]; st.hi = +s.window[1]; }
        sync();
      },
      show(on) { host.hidden = !on; },
      get shown() { return !host.hidden; },
      get window() { return [st.lo, st.hi]; },
    };
  }

  return { MIN_GAP, decimals, snap, fmt, toT, toV, clampWindow, isDefault, mount };
})();

if (typeof module !== "undefined" && module.exports) module.exports = COLOR_RANGE;
