// PointillViz — motion.js  ·  cinematic command-center motion layer (GSAP)
// =============================================================================
// Loaded AFTER the vendored gsap/ScrollTrigger/Flip and BEFORE every app
// module, so window.PVMotion exists when util.js wraps switchView/showModal.
//
// Design contract:
//   * ZERO-BUILD vanilla globals — no import/export, no bundler.
//   * Degrades gracefully if GSAP failed to load (offline / CDN-less).
//   * Honors prefers-reduced-motion: every primitive has a synchronous
//     final-state path gated on PVMotion.enabled.
//   * DATA-HONESTY: motion is entrance / transition / feedback only. Never
//     animates the encoded color of a data mark.
//   * deck.gl SAFE: cameraTo tweens the viewState object, never the canvas el.
//   * INTERRUPTIBLE: anything the user can grab is a spring, not a fixed
//     curve, and publishes a handle a gesture can kill (PV._camTween). See
//     PV.spring / PV.cameraTo.
// =============================================================================

(function () {
  "use strict";

  const HAS_GSAP = typeof window.gsap !== "undefined";
  const RM = window.matchMedia ? matchMedia("(prefers-reduced-motion: reduce)") : { matches: false, addEventListener() {} };

  const PV = {
    hasGSAP: HAS_GSAP,
    enabled: HAS_GSAP && !RM.matches,
    D: { press: 0.11, fast: 0.18, base: 0.32, slow: 0.6 },
    EASE: "power3.out",
    // The JS twin of the CSS --ease-in token. GSAP core parses named eases
    // only (no CustomEase is vendored), so a reversible pair is expressed as
    // power3.out / power3.in rather than as the mirrored cubic-bezier pair
    // --ease-out / --ease-in. Same intent, same shape, different notation —
    // keep the two in step if either side is retuned.
    EASE_IN: "power3.in",
    EASE_CINE: "power2.inOut",
    // Default spring parameters, in Apple's two designer-facing terms rather
    // than mass/stiffness/damping. damping 1.0 = critically damped,
    // no overshoot; response ≈ how fast the value reaches the target, which
    // for a critically damped spring settles in ~1.46 × response ≈ 0.59s,
    // about the --dur-slow duration.
    SPRING: { damping: 1.0, response: 0.4 },
    STAGGER: 0.05,
    ctx: null,        // body-scoped gsap.context for view-scoped reverts
    ambient: null,    // managed background timeline (set by ambientLoop)
    _camTween: null,  // in-flight camera spring; killed by a real gesture
  };

  // ---- normalize a selector / Node / NodeList / array → Element[] ----------
  function els(t) {
    if (!t) return [];
    if (typeof t === "string") return Array.from(document.querySelectorAll(t));
    if (t instanceof Element) return [t];
    if (t.length != null) return Array.from(t).filter(Boolean);
    return [];
  }

  if (HAS_GSAP) {
    try {
      if (window.ScrollTrigger) gsap.registerPlugin(ScrollTrigger);
      if (window.Flip) gsap.registerPlugin(Flip);
    } catch (e) { /* plugins optional */ }
    // Read motion tokens so JS and CSS share one source of truth. The whole
    // --dur-* family is authored in SECONDS precisely because of the
    // parseFloat below — a `110ms` token would read back as a 110-second
    // tween (see the units note in tokens.css). Only durations are read: the
    // --ease-* tokens are cubic-bezier() strings, which GSAP core cannot
    // parse, so their JS counterparts are the named eases on PV above.
    const cs = getComputedStyle(document.documentElement);
    const num = (v, f) => { const n = parseFloat(cs.getPropertyValue(v)); return isFinite(n) ? n : f; };
    PV.D.press = num("--dur-press", 0.11);
    PV.D.fast = num("--dur-fast", 0.18);
    PV.D.base = num("--dur", 0.32);
    PV.D.slow = num("--dur-slow", 0.6);
    PV.STAGGER = num("--stagger", 0.05);
    gsap.defaults({ ease: PV.EASE, duration: PV.D.base });
    PV.ctx = gsap.context(() => {}, document.body);
    RM.addEventListener && RM.addEventListener("change", (e) => {
      PV.enabled = HAS_GSAP && !e.matches;
      if (PV.ambient) (PV.enabled ? PV.ambient.resume() : PV.ambient.pause());
    });
  }

  // =========================================================================
  // PRIMITIVES
  // =========================================================================

  // The universal entrance: cascade siblings in with opacity + translate +
  // micro-blur clear. No-op on empty sets.
  PV.revealStagger = function (targets, opts = {}) {
    const e = els(targets);
    if (!e.length) return null;
    if (!PV.enabled) { if (HAS_GSAP) gsap.set(e, { clearProps: "all" }); return null; }
    gsap.killTweensOf(e);
    return gsap.fromTo(e,
      { opacity: 0, y: opts.y != null ? opts.y : 12, filter: "blur(6px)" },
      { opacity: 1, y: 0, filter: "blur(0px)", duration: opts.dur || PV.D.base,
        ease: opts.ease || "power3.out", stagger: opts.stagger != null ? opts.stagger : PV.STAGGER,
        clearProps: "filter,transform", overwrite: "auto", delay: opts.delay || 0,
        onComplete: opts.onComplete });
  };

  // A centered dialog is positioned with a CSS `transform: translate(-50%,-50%)`
  // (.modal-dialog, style.css). GSAP writes ONE transform string, so animating
  // scale on such an element silently drops the centering and the dialog jumps
  // to the viewport middle-corner for the length of the tween. Restating the
  // translate as xPercent/yPercent puts it back into the string GSAP owns, in
  // PERCENT rather than the px GSAP would otherwise snapshot from the computed
  // matrix — so a dialog that resizes mid-tween stays centered.
  // .capture-panel is centered by its flex parent and carries no transform of
  // its own; it must NOT get the offset. Hence the class test rather than a
  // blanket rule.
  //
  // x:0/y:0 are load-bearing, not decoration. GSAP reads the element's
  // COMPUTED matrix, where translate(-50%,-50%) has already resolved to
  // px — so it records x=-width/2, xPercent=0. Naming xPercent alone would
  // stack the percentage ON TOP of that px and offset the dialog by a full
  // extra half-size. Pinning x/y to 0 in the same vars hands the whole
  // centering to xPercent/yPercent; on the exit tween the two interpolate
  // against each other (x −w/2 → 0 while xPercent 0 → −50) and their sum is
  // constant, so nothing moves.
  function centeringOf(dlg) {
    return dlg && dlg.classList.contains("modal-dialog")
      ? { xPercent: -50, yPercent: -50, x: 0, y: 0 } : null;
  }

  // Cinematic enter for a modal / floating panel. `el` is the container.
  // opts.origin: "center" (default) | "right".
  //
  // The centered path MATERIALIZES rather than fades: scale 0.97 → 1
  // together with opacity, so the surface reads as a real pane
  // arriving instead of a rectangle appearing out of nothing. The blur is
  // NOT animated: a per-frame full-surface backdrop re-blur is unaffordable
  // on a page compositing a multi-million-point WebGL scene, so the glass
  // steps in once from CSS and only scale + opacity move.
  PV.panelIn = function (el, opts = {}) {
    if (!el) return null;
    // Cancel an exit that is still in flight. panelOut's onComplete does an
    // unconditional `display:none` plus clearProps("opacity,transform"), so a
    // reopen inside the exit window would otherwise be undone when the exit
    // finishes — and the clearProps would strip the new entrance's opacity
    // mid-tween. The failure is in the timeline ownership, so it applies to
    // any .modal.
    // GSAP's kill() does not fire onComplete, so the stale finish can never run.
    if (el._pvOutTl) { el._pvOutTl.kill(); el._pvOutTl = null; }
    // Every exit still in flight, not only the latest: two panelOut calls in a
    // row (a region closed and closed again) leave the first timeline alive,
    // and its onComplete would hide the panel this call has just shown.
    if (el._pvOutTls) { for (const t of el._pvOutTls) t.kill(); el._pvOutTls.clear(); }
    // "" reverts to the element's CSS display (flex for side panels, block for
    // modals) — never force a display that could break a flex layout.
    el.style.display = opts.display || "";
    const bd = el.querySelector(".modal-backdrop, .capture-backdrop");
    const dlg = el.querySelector(".modal-dialog, .capture-panel") || el;
    if (!PV.enabled) return null;
    const tl = gsap.timeline();
    if (bd) tl.fromTo(bd, { opacity: 0 }, { opacity: 1, duration: PV.D.fast }, 0);
    if (opts.origin === "right") {
      tl.fromTo(dlg, { x: 320, opacity: 0 },
        { x: 0, opacity: 1, duration: PV.D.base, ease: PV.EASE, clearProps: "transform" }, 0.02);
    } else {
      const c = centeringOf(dlg);
      tl.fromTo(dlg,
        Object.assign({ scale: 0.97, opacity: 0 }, c),
        Object.assign({ scale: 1, opacity: 1, duration: PV.D.base, ease: PV.EASE,
                        clearProps: "transform" }, c), 0.02);
    }
    return tl;
  };

  // Reverse of panelIn, then display:none and onDone().
  //
  // The return path mirrors the outbound one — SAME distance, SAME duration,
  // INVERSE curve — so a panel reads as being put back rather than flicked
  // away. The pairs are PV.EASE (power3.out) in / PV.EASE_IN (power3.in) out
  // at PV.D.base, for both the side panel and the materializing centered
  // dialog.
  // The backdrop stays at D.fast in both directions: a scrim is not a
  // travelling object, and it is already symmetric with itself.
  PV.panelOut = function (el, onDone, opts = {}) {
    if (!el) { onDone && onDone(); return null; }
    const bd = el.querySelector(".modal-backdrop, .capture-backdrop");
    const dlg = el.querySelector(".modal-dialog, .capture-panel") || el;
    const finish = () => {
      el.style.display = "none";
      if (HAS_GSAP && PV.enabled) gsap.set([dlg, bd].filter(Boolean), { clearProps: "opacity,transform" });
      onDone && onDone();
    };
    if (!PV.enabled) { finish(); return null; }
    // Published on the element so panelIn can cancel it — see the note there.
    const tl = gsap.timeline({ onComplete: () => { if (el._pvOutTl === tl) el._pvOutTl = null; if (el._pvOutTls) el._pvOutTls.delete(tl); finish(); } });
    el._pvOutTl = tl;
    (el._pvOutTls || (el._pvOutTls = new Set())).add(tl);
    if (opts.origin === "right") {
      tl.to(dlg, { x: 320, opacity: 0, duration: PV.D.base, ease: PV.EASE_IN }, 0);
    } else {
      const c = centeringOf(dlg);
      tl.to(dlg, Object.assign({ scale: 0.97, opacity: 0, duration: PV.D.base,
                                 ease: PV.EASE_IN }, c), 0);
    }
    if (bd) tl.to(bd, { opacity: 0, duration: PV.D.fast }, 0);
    return tl;
  };

  // Returns a setter fn for an element's --hud-glow (0..1). Frame-cheap (quickTo).
  PV.quickGlow = function (el) {
    if (!el) return function () {};
    if (!PV.enabled) return (v) => el.style.setProperty("--hud-glow", v || 0);
    return gsap.quickTo(el, "--hud-glow", { duration: PV.D.fast, ease: "power2.out" });
  };

  // Cursor spotlight: returns { x, y } setters writing --mx/--my as percents.
  PV.glowFollow = function (el, opts = {}) {
    if (!el) return { x() {}, y() {} };
    if (!PV.enabled) {
      return {
        x: (v) => el.style.setProperty("--mx", v + "%"),
        y: (v) => el.style.setProperty("--my", v + "%"),
      };
    }
    const px = { v: 50 }, py = { v: 50 };
    const dur = opts.duration || 0.25;
    const qx = gsap.quickTo(px, "v", { duration: dur, ease: "sine.out",
      onUpdate: () => el.style.setProperty("--mx", px.v + "%") });
    const qy = gsap.quickTo(py, "v", { duration: dur, ease: "sine.out",
      onUpdate: () => el.style.setProperty("--my", py.v + "%") });
    return { x: qx, y: qy };
  };

  // Flip-based state morph: snapshot → mutate DOM → animate to new layout.
  // mutateFn does the DOM change (re-render, toggle .active, move element).
  PV.crossfadeFlip = function (targets, mutateFn, opts = {}) {
    if (!PV.enabled || !window.Flip) { mutateFn && mutateFn(); return null; }
    const e = els(targets);
    if (!e.length) { mutateFn && mutateFn(); return null; }
    const state = Flip.getState(e, { props: "opacity,backgroundColor,borderColor" });
    mutateFn && mutateFn();
    return Flip.from(state, {
      duration: opts.dur || PV.D.base, ease: "power2.inOut",
      stagger: opts.stagger != null ? opts.stagger : 0.02, absolute: true,
      onEnter: (x) => gsap.fromTo(x, { opacity: 0, scale: 0.95 }, { opacity: 1, scale: 1, duration: PV.D.base }),
      onLeave: (x) => gsap.to(x, { opacity: 0, scale: 0.95, duration: PV.D.fast }),
    });
  };

  // ---- critically damped spring (own rAF) ---------------------------------
  // A fixed-duration tween cannot answer new input — its curve is already
  // written. A spring can, because new input only changes the target while
  // position and velocity carry through.
  // Expressed in Apple's two designer-facing parameters (see PV.SPRING):
  //   damping   1.0 = critically damped, no overshoot
  //   response  seconds-to-target scale; omega = 2*pi/response
  //
  // No new dependency: GSAP ships no spring and no CustomEase, so this is a
  // semi-implicit Euler integrator, substepped so a dropped frame cannot make
  // it blow up and dt-clamped so a backgrounded tab cannot either.
  //
  // Vector-valued, with an INDEPENDENT position and velocity per dimension
  // (one spring over a combined distance desyncs). They share omega, and a
  // critically damped spring's settle time is independent of distance, so
  // they still arrive together.
  //
  // The handle's .to() is the point of the whole thing: it RE-TARGETS in
  // place, keeping current position and velocity, so an interrupted flight
  // blends instead of hard-cutting to a new curve's start value.
  PV.spring = function (opts) {
    const from = (opts.from || []).slice();
    const n = from.length;
    let target = (opts.to || from).slice();
    const x = from.slice();
    const v = (opts.velocity || new Array(n).fill(0)).slice();
    const w = (2 * Math.PI) / Math.max(0.05, opts.response || PV.SPRING.response);
    const zeta = opts.damping != null ? opts.damping : PV.SPRING.damping;
    const onUpdate = opts.onUpdate || function () {};
    const onComplete = opts.onComplete;
    // The settle test is relative to the flight distance, because these
    // dimensions are in wildly different units at once: deck.gl zoom is
    // single digits, a data-space target can be tens of thousands, and an
    // orbit is degrees. One absolute epsilon would either never settle or
    // settle instantly depending on the dataset.
    let span = 1;
    const rescale = () => {
      span = 1;
      for (let i = 0; i < n; i++) span = Math.max(span, Math.abs(target[i] - x[i]));
    };
    rescale();
    let raf = 0, last = 0, alive = n > 0, elapsed = 0;
    const MAX_LIFE = 6;   // safety valve: a spring that cannot settle must not run forever
    const step = (t) => {
      if (!alive) return;
      let dt = (t - last) / 1000;
      last = t;
      if (!(dt > 0)) dt = 1 / 60;
      // Clamp only genuine STALLS (a backgrounded tab, a long GC), not merely
      // slow frames: 100ms = 10fps, below anything the viewer renders at. A
      // tighter clamp would silently stretch the flight in wall-clock time on
      // a heavy scene, which is the one place it must not. Stability at large
      // dt comes from the substepping below, not from the clamp.
      if (dt > 0.1) dt = 0.1;
      elapsed += dt;
      const sub = Math.max(1, Math.ceil(dt * 120));
      const h = dt / sub;
      for (let s = 0; s < sub; s++) {
        for (let i = 0; i < n; i++) {
          const d = x[i] - target[i];
          v[i] += (-2 * zeta * w * v[i] - w * w * d) * h;
          x[i] += v[i] * h;
        }
      }
      let moving = false;
      for (let i = 0; i < n; i++) {
        if (Math.abs(x[i] - target[i]) > span * 1e-3 || Math.abs(v[i]) > span * 1e-2) { moving = true; break; }
      }
      if (!moving || elapsed > MAX_LIFE) {
        for (let i = 0; i < n; i++) { x[i] = target[i]; v[i] = 0; }
        alive = false; raf = 0;
        onUpdate(x);
        onComplete && onComplete();
        return;
      }
      // If onUpdate throws — a torn-down viewer, a null canvas — the spring
      // has to die rather than sit forever with isActive() still true. A live
      // handle that no longer ticks would make every later cameraTo re-target
      // a corpse, and the camera would never move again.
      try { onUpdate(x); }
      catch (e) { alive = false; raf = 0; onComplete && onComplete(); throw e; }
      raf = requestAnimationFrame(step);
    };
    if (alive) { last = performance.now(); raf = requestAnimationFrame(step); }
    return {
      isActive() { return alive; },
      value() { return x.slice(); },
      to(next) { target = next.slice(); elapsed = 0; rescale(); return this; },
      kill() { if (raf) cancelAnimationFrame(raf); raf = 0; alive = false; },
    };
  };

  // Spring-damped deck.gl camera. `partial` may set: zoom, target([x,y,z]),
  // rotationX, rotationOrbit. Animates VIEWER.viewState; never the canvas el.
  //
  // A camera flight must never lock out input. A fixed tween writes its curve
  // at keypress time, so grabbing the canvas during a Fit would leave the
  // tween overwriting the camera for the rest of its duration
  // (`overwrite:"auto"` only guards against a second cameraTo, not against a
  // gesture). Two parts, and both are needed:
  //   1. the handle is published as PV._camTween, and viewer.js's
  //      onViewStateChange kills it the moment deck.gl reports a real
  //      drag/pan/zoom/rotate.
  //   2. it is a spring, not a tween, so a SECOND cameraTo mid-flight
  //      re-targets the one in the air instead of restarting from a fresh
  //      curve — no velocity discontinuity at the seam.
  // PV.clearView also kills it, so a camera flight cannot outlive its view.
  PV.cameraTo = function (partial, opts = {}) {
    const V = (typeof VIEWER !== "undefined" && VIEWER) || window.VIEWER || null;
    if (!V || !V.viewState || !V.deck) return null;
    const vs = V.viewState;
    const tgt = vs.target || [0, 0, 0];
    const apply = (p) => {
      if (!V.deck) { PV._camTween && PV._camTween.kill(); return; }
      // Rebase on the LIVE viewState every frame rather than on the snapshot
      // taken at launch: callers write minZoom/maxZoom immediately before
      // calling, and keeping the read fresh means a stale copy can never
      // reinstate a clamp the caller just widened.
      V.viewState = Object.assign({}, V.viewState || vs, {
        zoom: p[0], target: [p[1], p[2], p[3]],
        rotationX: p[4], rotationOrbit: p[5],
      });
      V.deck.setProps({ initialViewState: V.viewState });
      V._updateScaleBar && V._updateScaleBar();
      V._updateMinimap && V._updateMinimap();
      V._notifyOverlaysViewChanged && V._notifyOverlaysViewChanged();
    };
    const dz = partial.zoom != null ? partial.zoom : vs.zoom;
    const dt = partial.target || tgt;
    const drx = partial.rotationX != null ? partial.rotationX : vs.rotationX;
    const dro = partial.rotationOrbit != null ? partial.rotationOrbit : vs.rotationOrbit;
    const to = [dz, dt[0], dt[1], dt[2] || 0, drx || 0, dro || 0];
    if (!PV.enabled) { apply(to); return null; }
    if (PV._camTween && PV._camTween.isActive()) return PV._camTween.to(to);
    // opts.dur is a duration hint. A spring has no duration,
    // so it is converted: a critically damped spring settles in ~1.46 x
    // response, which turns a 0.6s hint into response 0.41 — within a
    // hair of the 0.4 house default.
    const response = opts.response != null ? opts.response
                   : (opts.dur != null ? opts.dur / 1.46 : PV.SPRING.response);
    PV._camTween = PV.spring({
      from: [vs.zoom, tgt[0], tgt[1], tgt[2] || 0, vs.rotationX || 0, vs.rotationOrbit || 0],
      to, response, damping: opts.damping,
      onUpdate: apply,
      onComplete: () => { PV._camTween = null; },
    });
    return PV._camTween;
  };

  // Generic numeric tween for app-state scalars (highlightDim ramp, count-ups,
  // progress widths, bar fills). opts.onUpdate fires every frame.
  PV.animateScalar = function (obj, prop, to, opts = {}) {
    if (!obj) return null;
    if (!PV.enabled) { obj[prop] = to; opts.onUpdate && opts.onUpdate(); return null; }
    return gsap.to(obj, {
      [prop]: to, duration: opts.dur || PV.D.base, ease: opts.ease || "power2.out",
      onUpdate: opts.onUpdate, onComplete: opts.onComplete, overwrite: "auto",
    });
  };

  // Count a number up into a DOM element. fmt formats the running value.
  PV.countUp = function (elm, to, fmt, opts = {}) {
    if (!elm) return null;
    fmt = fmt || ((v) => Math.round(v).toLocaleString());
    if (!PV.enabled) { elm.textContent = fmt(to); return null; }
    const p = { v: opts.from || 0 };
    return gsap.to(p, { v: to, duration: opts.dur || 0.7, ease: "power2.out",
      onUpdate: () => { elm.textContent = fmt(p.v); } });
  };

  // Short non-looping feedback on a real event. kind: glow (default) | spin |
  // flash.
  //
  // No kind overshoots: these events carry no momentum, and bounce is earned
  // by a flick or a throw, not by a click. `glow` is the default because it
  // is the non-vestibular member of the set and shares the --hud-glow
  // vocabulary with quickGlow. Error feedback goes through toast() instead.
  PV.pulseOnce = function (el, opts = {}) {
    const kind = opts.kind || "glow";
    if (kind === "flash") {
      if (!PV.enabled) return null;
      const f = document.createElement("div");
      f.style.cssText = "position:fixed;inset:0;background:#fff;opacity:0.9;z-index:9999;pointer-events:none";
      document.body.appendChild(f);
      return gsap.to(f, { opacity: 0, duration: 0.22, ease: "power2.out", onComplete: () => f.remove() });
    }
    if (!el || !PV.enabled) return null;
    switch (kind) {
      // The theme toggle's spin: a 0 → 360° turn eased with power2.out, with
      // no overshoot. Overshoot is reserved for motion the user's own gesture
      // put momentum into; a toggle click has none, and an icon that visibly
      // rewinds past its rest angle reads as a bug in a laboratory
      // instrument. The full turn is the flourish, and it maps to the thing
      // that actually happened (the theme flipped over).
      case "spin":  return gsap.fromTo(el, { rotate: 0 }, { rotate: 360, duration: 0.45, ease: "power2.out", clearProps: "rotate", overwrite: "auto" });
      case "glow":
      default:      return gsap.fromTo(el, { "--hud-glow": 1 }, { "--hud-glow": 0, duration: 0.5, overwrite: "auto" });
    }
  };

  // Single managed background timeline (home only).
  // Pausable so it idles while the GL viewer is hot.
  PV.ambientLoop = function () {
    if (PV.ambient) return PV.ambient;
    if (!PV.enabled) {
      PV.ambient = { tl: null, pause() {}, resume() {} };
      return PV.ambient;
    }
    const tl = gsap.timeline({ repeat: -1 });
    const beam = document.querySelector(".home-scanbeam");
    if (beam) {
      tl.fromTo(beam, { xPercent: -120, opacity: 0 },
        { xPercent: 130, opacity: 0.7, duration: 11, ease: "sine.inOut" })
        .to(beam, { opacity: 0, duration: 1 }, ">-1");
    }
    const lines = document.querySelectorAll(".home-ambient-svg line");
    if (lines.length) {
      tl.to(lines, { x: 8, duration: 14, yoyo: true, repeat: -1, ease: "sine.inOut" }, 0);
    }
    const bar = document.getElementById("home-cmdbar");
    let breathe = null;
    if (bar) breathe = gsap.to(bar, { "--hud-glow": 0.5, duration: 3.5, yoyo: true, repeat: -1, ease: "sine.inOut" });
    PV.ambient = {
      tl,
      pause()  { tl.pause(); breathe && breathe.pause(); },
      resume() { if (PV.enabled) { tl.resume(); breathe && breathe.resume(); } },
    };
    return PV.ambient;
  };

  // Kill any in-flight tweens scoped to a leaving view (called from switchView).
  // The camera spring is killed unconditionally, even though it lives on the
  // viewState object rather than in the DOM: it writes deck.gl props on every
  // frame, so a Fit left in flight would keep driving the GL scene (and its
  // scale bar / minimap / overlay callbacks) from behind whatever view the
  // user just navigated to.
  PV.clearView = function (viewEl) {
    if (PV._camTween) { PV._camTween.kill(); PV._camTween = null; }
    if (!HAS_GSAP || !viewEl) return;
    gsap.killTweensOf(viewEl.querySelectorAll("*"));
  };

  window.PVMotion = PV;
})();
