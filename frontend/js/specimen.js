/* ==========================================================================
   specimen.js — the home Showcase's right-hand surface ("Plinth")
   --------------------------------------------------------------------------
   One light. One object. One shadow.

   The carousel card on the left is a flat picture of the selected dataset.
   This surface is a different kind of view of the same thing: the specimen as
   a physical object in a dark gallery — a glass slide carrying the section, a
   free-standing point cloud at its real z, or a tray of identical slides for
   an atlas — under one warm pool of light, with a shadow baked from its own
   silhouette and a museum label giving its real dimensions. It turns slowly
   (one revolution every 90 s); moving the pointer leans the camera, dragging
   turns the specimen, and hovering an atlas tray names the section under the
   pointer. The room is plinthScene.js; the files it draws are built by the
   server (backend/plinth.py) and fetched by plinthAssets.js.

   Contract with the rest of the app:
     SPECIMEN.show(entry)       the carousel's selection; null when no single
                                specimen is selected (Grid, Table, no match).
                                Called on every Home re-render, so it acts
                                only when the selection actually changes.
     SPECIMEN.syncVisibility()  util.js's switchView; the render loop never
                                runs while Home is off screen.
     SPECIMEN.revalidate()      app.js's dataset refresh; picks up assets that
                                were rebuilt (a palette edit, a re-import).

   While a dataset's assets are being built the label is already there and
   the dataset's thumbnail stands in, tilted on the bed; the object replaces
   it when it arrives. Without WebGL (or if the context is lost), and for a
   dataset the server cannot describe, the thumbnail stays.

   Motion is entrance / transition / feedback / pointer-driven, plus the
   turntable (0.011 Hz). Under prefers-reduced-motion nothing turns, there is
   no lean or settle, a selection change is a 160 ms cross-fade, and frames are
   drawn strictly on demand. The rAF loop stops whenever Home is hidden, the
   tab is hidden, or the surface is scrolled out of view.
   ========================================================================== */
(function () {
  "use strict";

  const DEG = Math.PI / 180;
  const SPIN = 4;                   // deg/s at rest — one turn every 90 s
  const SPIN_RAMP_MS = 1500;
  const RESUME_AFTER_MS = 2000;
  const DRAG_DEG_PER_PX = .35;
  const NEIGHBOURS = 2;             // carousel neighbours prepared ahead, each side

  let A = null, SC = null, el = null, webgl = false, started = false;
  const state = {
    name: null,        // dataset the surface is showing (or heading to)
    ready: null,       // dataset whose final state has been drawn
    kind: null,        // "2d" | "3d" | "atlas" | "none" | "fallback"
    renderer: "webgl", // "webgl" | "fallback"
    pending: null,     // {pct, msg} while the server builds the assets
    version: null,     // asset version on the bed
    rafActive: false, rafCount: 0, visible: true, intersecting: true,
    theme: "dark", n_drawn: 0, hover: -1, reduced: false,
  };
  // portal / shiftX stay at 0: the scene (plinthScene.js) reads them, and at 0 its portal is at rest.
  const view = { yaw: 0, pitch: 0, yawT: 0, pitchT: 0, dolly: 1, light: 1,
                 spinSpeed: 0, inertia: 0, dragging: false, resumeAt: 0, portal: 0, shiftX: 0 };
  let active = null, entryRef = null, token = 0, ctl = null;
  let tl = null, exitTl = null, themeTween = null, hoverTl = null, dimTl = null;
  let raf = 0, last = 0, dirty = false, region = null, restDim = "", titleText = "";
  const live = new Set();
  const hasGsap = () => typeof gsap !== "undefined";
  const reduced = () => (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)
    || (window.PVMotion && PVMotion.enabled === false);
  const turnable = (o) => !!o && o.kind !== "none";
  const MM = () => (SC ? SC.MM : 1 / 80);

  /** The label's headline: the title when it is more than the raw id, else
   *  the tissue the dataset records, else the id. Never an invented name. */
  function displayName(entry) {
    const meta = (typeof PV !== "undefined" && PV.meta && PV.meta.get(entry.name)) || null;
    if (entry.title && entry.title !== entry.name) return entry.title;
    return (meta && meta.provenance && meta.provenance.tissue) || entry.name;
  }

  /* ------------------------------------------------------------- setup --- */
  function init() {
    if (started) return !!el;
    started = true;
    const $ = (id) => document.getElementById(id);
    const surface = $("pv-surface");
    if (!surface) return false;
    el = {
      surface, canvas: $("pl-gl"), label: $("pl-label"), dim: $("pl-dim"), title: $("pl-title"),
      rule: $("pl-rule"), open: $("pl-open"), card: $("pl-card"), cardImg: $("pl-card-img"),
    };
    A = window.PLINTH_ASSETS || null;
    SC = window.PLINTH_SCENE || null;
    webgl = !!(A && SC && SC.init(el.canvas));
    setRenderer(webgl ? "webgl" : "fallback");
    wireLoop(); wirePointer(); wireTheme(); wireResize();
    el.open.addEventListener("click", () => {
      if (!entryRef) return;
      // The orientation the specimen stands in right now follows the dataset into the Split View
      // window, the entry flight and the viewer (VIEWER._initialOrbit; see azimuthDeg below).
      if (typeof VIEWER !== "undefined" && active && active.kind === "3d" && active.name === entryRef.name) {
        VIEWER._initialOrbit = { name: entryRef.name, rotationOrbit: SPECIMEN.azimuthDeg };
      }
      openViewChooser(entryRef.name);
    });
    document.addEventListener("plinth:dirty", () => requestRender());
    document.addEventListener("plinth:contextlost", () => {
      webgl = false; active = null; setRenderer("fallback");
      if (entryRef) select(entryRef);
    });
    return true;
  }
  function setRenderer(r) {
    state.renderer = r;
    el.surface.dataset.renderer = r;
    el.canvas.hidden = r !== "webgl";
  }

  /* ---------------------------------------------------------- geometry --- */
  function cssVars() {
    const cs = getComputedStyle(el.surface), n = (k, d) => { const v = parseFloat(cs.getPropertyValue(k)); return isFinite(v) ? v : d; };
    SC.S.cssVars = { tilt: n("--plinth-bed-tilt", 20), elev: n("--plinth-camera-elevation", 8) };
    return { object: n("--plinth-object-scale", .97), atlas: n("--plinth-atlas-scale", .97) };
  }
  /* The object may use everything above the museum label. */
  function measure() {
    const W = el.surface.clientWidth, H = el.surface.clientHeight;
    if (!W || !H || !webgl) return false;
    const s = el.surface.getBoundingClientRect(), l = el.label.getBoundingClientRect(), b = el.open.getBoundingClientRect();
    const labelTop = Math.min(l.height ? l.top : Infinity, b.height ? b.top : Infinity);
    const top = isFinite(labelTop) ? labelTop - s.top : H;
    region = { top: 12, bottom: Math.max(60, top - 12), W, H, scales: cssVars() };
    SC.setSize(W, H);
    return true;
  }
  function refit() {
    if (!region || !webgl) return;
    if (active) SC.fit(active, region.W, region.H, region, region.scales);
    else SC.fitEmpty(region.W, region.H, region, region.scales);
  }

  /* -------------------------------------------------------------- loop --- */
  function visibleNow() {
    const home = document.getElementById("view-home");
    return !document.hidden && (!home || home.classList.contains("active")) && state.intersecting !== false
      && !!(el && el.surface.clientWidth);
  }
  function tweening() { for (const t of live) { if (t.progress() < 1 && !t.paused()) return true; live.delete(t); } return false; }
  function leaning() { return Math.abs(view.yawT - view.yaw) > 1e-4 || Math.abs(view.pitchT - view.pitch) > 1e-4; }
  function spinning() { return turnable(active) && (view.spinSpeed > 1e-4 || Math.abs(view.inertia) > 1e-3 || view.dragging || (view.resumeAt && !state.reduced)); }
  function wantLoop() { return state.visible && (tweening() || leaning() || spinning()); }
  function requestRender() {
    dirty = true;
    if (!state.visible || !webgl) return;
    if (!raf) { raf = requestAnimationFrame(frame); state.rafActive = true; }
  }
  function frame(t) {
    raf = 0; state.rafCount++;
    const dt = last ? Math.min(64, t - last) : 16; last = t;
    const k = 1 - Math.exp(-dt / 120);
    view.yaw += (view.yawT - view.yaw) * k; view.pitch += (view.pitchT - view.pitch) * k;
    if (turnable(active)) {
      const now = performance.now();
      if (view.resumeAt && now >= view.resumeAt) {
        const r = Math.min(1, (now - view.resumeAt) / SPIN_RAMP_MS); view.spinSpeed = SPIN * r * r * (3 - 2 * r);
        if (r >= 1) view.resumeAt = 0;
      }
      if (!view.dragging) {
        active.angle += (view.spinSpeed * DEG) * dt / 1000;
        if (Math.abs(view.inertia) > 1e-3) { active.angle += view.inertia * dt / 1000; view.inertia *= Math.exp(-dt / 400); } else view.inertia = 0;
      }
    }
    draw();
    if (wantLoop()) { raf = requestAnimationFrame(frame); state.rafActive = true; } else { state.rafActive = false; last = 0; }
  }
  function draw() {
    dirty = false;
    if (!webgl) return;
    SC.render(view);
  }
  function setVisible(v) {
    state.visible = v;
    if (!v) { if (raf) cancelAnimationFrame(raf); raf = 0; state.rafActive = false; last = 0; }
    else if (dirty || wantLoop()) requestRender();
  }
  function wireLoop() {
    document.addEventListener("visibilitychange", () => setVisible(visibleNow()));
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((es) => { for (const e of es) state.intersecting = e.isIntersecting; setVisible(visibleNow()); })
        .observe(el.surface);
    }
    const home = document.getElementById("view-home");
    if (home) new MutationObserver(() => setVisible(visibleNow())).observe(home, { attributes: true, attributeFilter: ["class"] });
  }
  function track(t) { if (t) { live.add(t); requestRender(); } return t; }

  /* ------------------------------------------------------------- label --- */
  /* The headline as masked lines, so each can wipe in on its own. The browser
     wraps it first (text-wrap: balance) and the rows it chose become lines. */
  function buildTitle(text) {
    const t = el.title;
    t.textContent = "";
    // A lone dash belongs to the word before it: "Tissue —" / "Xenium 5K",
    // never a line that opens with the dash.
    const words = [];
    for (const w of text.split(/\s+/).filter(Boolean)) {
      if (/^[–—-]$/.test(w) && words.length) words[words.length - 1] += " " + w;
      else words.push(w);
    }
    const spans = words.map((w, i) => { const s = document.createElement("span"); s.textContent = w + (i < words.length - 1 ? " " : ""); t.appendChild(s); return s; });
    const rows = [];
    let top = null;
    for (const s of spans) { const y = s.offsetTop; if (top === null || Math.abs(y - top) > 4) { rows.push([]); top = y; } rows[rows.length - 1].push(s.textContent); }
    t.textContent = "";
    for (const r of rows) {
      const line = document.createElement("span"); line.className = "pl-line";
      // The trailing space is kept: a collapsible space at a line's end is not
      // drawn, and it keeps the heading's text (what a screen reader hears)
      // "Tissue — Xenium" rather than "Tissue —Xenium".
      const inner = document.createElement("span"); inner.className = "pl-line-in"; inner.textContent = r.join("");
      line.appendChild(inner); t.appendChild(line);
    }
    return [...t.querySelectorAll(".pl-line-in")];
  }
  function setLabel(entry, asset) {
    titleText = displayName(entry);
    restDim = A ? A.dimLine(entry, asset) : "";
    el.dim.textContent = state.pending ? pendingLine() : restDim;
    el.title.setAttribute("title", entry.name);
    el.open.setAttribute("aria-label", "Open " + titleText);
    el.canvas.setAttribute("aria-label", titleText + " — " + restDim.toLowerCase());
    return buildTitle(titleText);
  }
  /* The label's entrance: the brass rule draws, the dimension line wipes up,
     the headline wipes in line by line. Returned so a settle can nest it. */
  function labelIn(lines, rm) {
    if (!hasGsap()) return null;
    gsap.killTweensOf([el.label, el.rule, el.dim]);
    gsap.set(el.label, { opacity: 1, y: 0 });
    if (rm) { gsap.set([el.rule, el.dim, ...lines], { clearProps: "transform" }); return null; }
    gsap.set(el.rule, { scaleX: 0 });
    gsap.set(el.dim, { yPercent: 110 });
    gsap.set(lines, { yPercent: 110 });
    return gsap.timeline()
      .to(el.rule, { scaleX: 1, duration: .32, ease: "expo.out" }, .16)
      .to(el.dim, { yPercent: 0, duration: .42, ease: "power4.out" }, .22)
      .to(lines, { yPercent: 0, duration: .5, ease: "power4.out", stagger: .09 }, .26);
  }
  function pendingLine() {
    const p = state.pending || {};
    return `${restDim} · PREPARING${p.pct ? " " + p.pct + "%" : ""}`;
  }
  function clearLabel() {
    titleText = ""; restDim = "";
    el.title.textContent = ""; el.dim.textContent = "";
    el.title.removeAttribute("title");
    el.canvas.setAttribute("aria-label", "No specimen selected");
  }

  /* -------------------------------------------- the thumbnail stand-in --- */
  function showCard(entry, rm) {
    const img = el.cardImg;
    if (!entry.has_thumbnail) { hideCard(true); return; }
    const src = `/datasets/${encodeURIComponent(entry.name)}/thumbnail.png` +
      (entry.thumbnail_version ? `?v=${entry.thumbnail_version}` : "");
    if (typeof THUMBS !== "undefined") THUMBS.clear(img);
    img.alt = displayName(entry);
    img.setAttribute("src", src);
    el.card.hidden = false;
    if (typeof THUMBS !== "undefined") THUMBS.apply(img, entry.name, entry.thumbnail_base_angle || 0, entry.spatial_mode === "3d");
    if (hasGsap()) {
      gsap.killTweensOf(el.card);
      if (rm) gsap.set(el.card, { opacity: 1 });
      else track(gsap.fromTo(el.card, { opacity: 0 }, { opacity: 1, duration: .32, ease: "power1.out" }));
    }
  }
  function hideCard(now) {
    if (el.card.hidden) return;
    const done = () => { el.card.hidden = true; if (typeof THUMBS !== "undefined") THUMBS.clear(el.cardImg); el.cardImg.removeAttribute("src"); };
    if (now || !hasGsap()) { if (hasGsap()) gsap.killTweensOf(el.card); done(); return; }
    track(gsap.to(el.card, { opacity: 0, duration: .26, ease: "power1.in", onComplete: done }));
  }

  /* --------------------------------------------------------- selection --- */
  function describe(entry, st) {
    const side = st.asset || {};
    return { name: entry.name, key: entry.name + "@" + st.version, kind: side.kind || "none",
             status: st, side, caption: side.kind === "none" ? "NO SPATIAL PREVIEW" : null };
  }

  /* The outgoing specimen (and whatever stood in for it) leaves. */
  function leave(o, rm) {
    if (exitTl) { exitTl.kill(); live.delete(exitTl); exitTl = null; }
    if (!hasGsap()) { if (o) o.st.op = 0; return Promise.resolve(); }
    const dur = rm ? .16 : .26;
    exitTl = track(gsap.timeline());
    if (o) exitTl.to(o.st, { op: 0, duration: dur, ease: rm ? "none" : "power2.in" }, 0);
    if (!rm) {
      if (o) exitTl.to(o.st, { y: -4 * MM(), duration: dur, ease: "power2.in" }, 0);
      exitTl.to(view, { light: .35, duration: dur, ease: "power2.in" }, 0);
      exitTl.to(el.label, { opacity: 0, y: 6, duration: .18, ease: "power2.in" }, 0);
    }
    if (!el.card.hidden) exitTl.to(el.card, { opacity: 0, duration: dur, ease: "power1.in" }, 0);
    return new Promise((res) => exitTl.eventCallback("onComplete", res));
  }

  function ready(entry) {
    state.ready = entry.name;
    document.dispatchEvent(new CustomEvent("pv:specimen-ready",
      { detail: { name: entry.name, kind: state.kind, renderer: state.renderer } }));
    prewarm();
  }

  function select(entry, { force = false } = {}) {
    const my = ++token;
    if (ctl) ctl.abort();
    const myCtl = ctl = (typeof AbortController !== "undefined") ? new AbortController() : null;
    entryRef = entry;
    Object.assign(state, { name: entry.name, ready: null, pending: null, hover: -1 });
    const rm = state.reduced = reduced();
    if (tl) { tl.kill(); live.delete(tl); tl = null; }
    if (hoverTl) { hoverTl.kill(); hoverTl = null; }
    if (dimTl) { dimTl.kill(); dimTl = null; }
    el.open.hidden = false;

    if (!webgl) {                     // the thumbnail is the whole show
      state.kind = "fallback"; state.version = null;
      const lines = setLabel(entry, null);
      showCard(entry, rm);
      if (lines.length) track(labelIn(lines, rm));
      requestAnimationFrame(() => { if (my === token) ready(entry); });
      return;
    }

    const outgoing = active && (force || active.name !== entry.name) ? active : null;
    const exitDone = leave(outgoing, rm);
    // Fetching and building start NOW, alongside the exit, so a warm dataset
    // is ready the moment the old one has gone.
    let settled = null;
    const work = (async () => {
      const st = await A.status(entry.name, {
        signal: myCtl && myCtl.signal,
        onProgress: (p) => { if (my === token) { state.pending = p; if (restDim) el.dim.textContent = pendingLine(); } },
      });
      if (st.status !== "ready") return { st };
      const desc = describe(entry, st);
      return { st, desc, obj: await SC.build(desc) };
    })().then((r) => (settled = r),
              (e) => (settled = { st: { status: "error", error: String(e && e.message || e) } }));

    exitDone.then(async () => {
      if (my !== token) return;
      let labelShown = false;
      if (!settled) {
        // Nothing to set down yet: name the specimen, stand its thumbnail on
        // the bed, and keep the room dim until the object arrives.
        for (const o of [...SC.S.live]) SC.hide(o);
        active = null;
        state.kind = null;
        state.pending = state.pending || { pct: 0, msg: "starting" };
        const lines = setLabel(entry, null);
        track(labelIn(lines, rm));
        labelShown = true;
        showCard(entry, rm);
        if (hasGsap() && !rm) track(gsap.to(view, { light: .6, duration: .5, ease: "power1.out" }));
        else view.light = .6;
        if (measure()) refit();
        requestRender();
      }
      const r = await work;
      if (my !== token || r.st.status === "cancelled") return;
      state.pending = null;
      if (!r.obj) { standIn(entry, r.st, rm, labelShown); return; }
      land(entry, r, rm, labelShown, outgoing);
    });
  }

  /* The server cannot describe this dataset (or numpy is missing there):
     its thumbnail stays on the lit bed — or, with no thumbnail either, a
     quiet caption lies there instead of an unexplained empty pool. */
  function standIn(entry, st, rm, labelShown) {
    if (st && st.error) console.warn("Showcase: no preview for " + entry.name + " — " + st.error);
    const my = token;
    for (const o of [...SC.S.live]) SC.hide(o);
    active = null;
    Object.assign(state, { kind: "fallback", version: null, n_drawn: 0 });
    el.surface.classList.remove("is-grab");
    const lines = setLabel(entry, null);
    if (!labelShown) track(labelIn(lines, rm));
    else if (hasGsap()) gsap.set(lines, { clearProps: "transform" });
    if (el.card.hidden) showCard(entry, rm);
    view.light = 1;
    const finish = () => { measure(); refit(); requestRender(); ready(entry); };
    if (!el.card.hidden) { finish(); return; }
    SC.build({ name: entry.name, key: entry.name + "@unavailable", kind: "none", caption: "NO PREVIEW AVAILABLE" })
      .then((o) => {
        if (my !== token) return;
        active = o; o.st.op = 1;
        SC.show(o);
        finish();
      });
  }

  /* The object is set down: light rises, it settles into the pool, its shadow
     gathers, the label lands, and the turntable takes over. Everything lands
     by ~1.15 s after the click, so the 1.2 s frame is the rest frame. */
  function land(entry, r, rm, labelShown, outgoing) {
    const { st, desc, obj } = r;
    for (const o of [...SC.S.live]) if (o !== obj) SC.hide(o);
    hideCard(rm);
    active = obj;
    state.kind = obj.kind; state.n_drawn = obj.n_drawn || 0; state.version = st.version;
    SC.show(obj);
    el.surface.classList.toggle("is-grab", turnable(obj));
    const lines = setLabel(entry, desc.side);
    measure(); refit();
    obj.st.hoverLift = 0; obj.hover = -1;
    view.spinSpeed = 0; view.inertia = 0; view.resumeAt = 0;
    if (obj.angle === 0) obj.angle = (obj.kind === "3d" ? -18 : -26) * DEG;   // a presented three-quarter
    if (rm || !hasGsap()) {
      Object.assign(obj.st, { y: 0, p: 1, reveal: 1, op: rm && outgoing && hasGsap() ? 0 : 1 });
      view.light = 1; view.dolly = 1; view.yawT = view.pitchT = view.yaw = view.pitch = 0;
      if (hasGsap()) {
        gsap.killTweensOf(el.label);
        gsap.set(el.label, { opacity: 1, y: 0 });
        gsap.set([el.rule, el.dim, ...lines], { clearProps: "transform" });
        if (rm && outgoing) {
          gsap.set(el.label, { opacity: 0 });
          tl = track(gsap.timeline().to(obj.st, { op: 1, duration: .16, ease: "none" }, 0)
            .to(el.label, { opacity: 1, duration: .16, ease: "none" }, 0));
        }
      }
      draw();
      ready(entry);
      return;
    }
    Object.assign(obj.st, { y: 22 * MM(), op: .15, p: 0, reveal: obj.kind === "3d" ? 0 : 1 });
    if (!outgoing && !labelShown) view.light = .35;
    view.dolly = 1.03;
    tl = track(gsap.timeline());
    tl.to(view, { light: 1, duration: .84, ease: "power2.inOut" }, .04)
      .to(obj.st, { y: 0, p: 1, duration: .84, ease: "power3.out" }, .06)
      .to(obj.st, { op: 1, duration: .4, ease: "power1.out" }, .06)
      .to(view, { dolly: 1, duration: .88, ease: "expo.out" }, 0);
    if (!labelShown) { const lt = labelIn(lines, rm); if (lt) tl.add(lt, 0); }
    else {
      gsap.set(lines, { clearProps: "transform" });
      tl.fromTo(el.dim, { yPercent: 110 }, { yPercent: 0, duration: .42, ease: "power4.out" }, .1);
    }
    if (obj.kind === "3d") tl.to(obj.st, { reveal: 1, duration: .9, ease: "power1.inOut" }, .06);
    if (turnable(obj)) tl.call(() => { view.resumeAt = performance.now(); requestRender(); }, null, obj.kind === "3d" ? 1.04 : .92);
    draw();                         // first frame of the new object
    ready(entry);
    requestRender();
  }

  /* Nothing selected (Grid, Table, or no specimen matches). */
  function clear() {
    token++;
    if (ctl) ctl.abort();
    entryRef = null;
    Object.assign(state, { name: null, ready: null, pending: null, kind: null, version: null });
    if (tl) { tl.kill(); live.delete(tl); tl = null; }
    const o = active;
    active = null;
    el.surface.classList.remove("is-grab");
    el.open.hidden = true;
    hideCard(true);
    if (!webgl) { clearLabel(); return; }
    const my = token;
    leave(o, reduced()).then(() => {
      if (my !== token) return;
      for (const x of [...SC.S.live]) SC.hide(x);
      clearLabel();
      if (hasGsap()) gsap.set(el.label, { opacity: 1, y: 0 });
      requestRender();
    });
  }

  /* ------------------------------------------------------------ pointer --- */
  let rect = null, dragX = 0, lastMoveT = 0, vel = 0;
  function wirePointer() {
    const s = el.surface;
    const onObject = (e) => !e.target.closest("#pl-open");
    s.addEventListener("pointerenter", () => { rect = s.getBoundingClientRect(); });
    // The page scrolls under a still pointer; a cached rect would then aim the
    // lean and the tray hover at the wrong place.
    document.addEventListener("scroll", () => { rect = null; }, { capture: true, passive: true });
    s.addEventListener("pointermove", (e) => {
      if (!rect) rect = s.getBoundingClientRect();
      const px = (e.clientX - rect.left) / rect.width, py = (e.clientY - rect.top) / rect.height;
      if (e.pointerType !== "touch" && !state.reduced && !reduced()) {
        view.yawT = -(px - .5) * 12 * DEG; view.pitchT = (py - .5) * 5 * DEG; requestRender();
      }
      if (view.dragging && turnable(active)) {
        const now = performance.now(), dx = e.clientX - dragX; dragX = e.clientX;
        const dA = dx * DRAG_DEG_PER_PX * DEG;
        active.angle += dA; vel = dA / Math.max(1, now - lastMoveT) * 1000; lastMoveT = now;
        requestRender();
      }
      if (active && active.kind === "atlas" && e.pointerType !== "touch" && !view.dragging) hoverAt(e.clientX - rect.left, e.clientY - rect.top);
    });
    s.addEventListener("pointerleave", () => {
      rect = null; view.yawT = 0; view.pitchT = 0; requestRender();
      if (active && active.kind === "atlas") hoverAt(-1, -1);
    });
    s.addEventListener("pointerdown", (e) => {
      if (!onObject(e) || !turnable(active) || e.button > 0) return;
      view.dragging = true; dragX = e.clientX; lastMoveT = performance.now(); vel = 0;
      view.inertia = 0; view.spinSpeed = 0; view.resumeAt = 0;
      if (active.kind === "atlas" && state.hover !== -1) hoverAt(-1, -1);
      s.classList.add("is-grabbing");
      try { s.setPointerCapture(e.pointerId); } catch (_) { /* not capturable */ }
      requestRender();
    });
    const endDrag = (e) => {
      if (!view.dragging) return;
      view.dragging = false; s.classList.remove("is-grabbing");
      try { s.releasePointerCapture(e.pointerId); } catch (_) { /* already released */ }
      if (!reduced()) { view.inertia = performance.now() - lastMoveT < 80 ? vel : 0; view.resumeAt = performance.now() + RESUME_AFTER_MS; }
      requestRender();
    };
    s.addEventListener("pointerup", endDrag);
    s.addEventListener("pointercancel", endDrag);
  }

  function hoverAt(x, y) {
    const o = active;
    const i = x < 0 || !o ? -1 : SC.pickSection(o, x, y);
    if (i === state.hover || !hasGsap() || !o) return;
    state.hover = i;
    if (hoverTl) hoverTl.kill();
    const rm = reduced(), MMv = MM();
    hoverTl = track(gsap.timeline());
    if (o.hover !== -1 && o.hover !== i) hoverTl.to(o.st, { hoverLift: 0, duration: rm ? 0 : .1, ease: "power2.in" });
    hoverTl.call(() => { if (i !== -1) o.hover = i; });
    if (i !== -1) hoverTl.to(o.st, { hoverLift: 3 * MMv, duration: rm ? 0 : .22, ease: "power2.out" });
    else hoverTl.to(o.st, { hoverLift: 0, duration: rm ? 0 : .22, ease: "power2.out" }, "+=0").call(() => { o.hover = -1; });
    const c = i !== -1 ? (o.cells || []).find((cell) => cell.i === i) : null;
    if (dimTl) dimTl.kill();
    const text = c ? sectionLine(c, o.cells.length) : restDim;
    dimTl = gsap.timeline({ delay: c ? 0 : .32 }).call(() => { if (active === o) el.dim.textContent = text; });
  }
  function sectionLine(c, n) {
    const parts = String(c.label || c.id || "").split(/\s*·\s*|_/).filter(Boolean);
    const pad = (v) => String(v).padStart(String(n).length, "0");
    return (`SECTION ${pad(c.i + 1)} / ${n}` + (parts.length ? " · " + parts.slice(0, 2).join(" · ") : "")).toUpperCase();
  }

  /* -------------------------------------------------------------- theme --- */
  function themeTo(light) {
    state.theme = light ? "light" : "dark";
    if (!webgl) return;
    const target = light ? 1 : 0;
    if (themeTween) themeTween.kill();
    if (reduced() || !hasGsap()) { SC.applyLook(target, view.light); requestRender(); return; }
    const o = { m: SC.S.mix };
    themeTween = track(gsap.to(o, { m: target, duration: .32, ease: "power1.inOut", onUpdate: () => SC.applyLook(o.m, view.light) }));
  }
  function wireTheme() {
    new MutationObserver(() => {
      const l = document.body.classList.contains("theme-light");
      if ((l ? "light" : "dark") !== state.theme) themeTo(l);
    }).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    if (document.body.classList.contains("theme-light")) {
      state.theme = "light";
      if (webgl) SC.applyLook(1, 1);
    }
  }

  /* ------------------------------------------------------------- resize --- */
  function wireResize() {
    let pending = 0;
    const redo = () => {
      pending = 0; rect = null;
      if (entryRef && titleText) {
        const lines = buildTitle(displayName(entryRef));
        if (hasGsap() && !(tl && tl.isActive()) && !tweening()) gsap.set(lines, { clearProps: "transform" });
      }
      if (measure()) { refit(); draw(); }
      setVisible(visibleNow());
    };
    new ResizeObserver(() => { if (!pending) pending = requestAnimationFrame(redo); }).observe(el.surface);
    if (document.fonts) document.fonts.ready.then(() => { if (entryRef) redo(); });
  }

  /* ------------------------------------------------------------ prewarm --- */
  /* After a specimen lands, its carousel neighbours are asked for (which
     queues their builds on the server) and, once ready, built and uploaded
     during idle time — so stepping to them does not wait on a decode. Never
     during a transition, and never more than the scene's cache holds. */
  function prewarm() {
    if (!webgl || typeof applyFilterSort !== "function" || typeof PV === "undefined") return;
    const items = applyFilterSort(PV.items || []);
    const i0 = items.findIndex((e) => e.name === state.name);
    if (i0 < 0 || items.length < 2) return;
    const queue = [];
    for (let k = 1; k <= NEIGHBOURS; k++) {
      for (const j of [i0 + k, i0 - k]) {
        const e = items[((j % items.length) + items.length) % items.length];
        // A manifest entry whose meta.json never loaded has nothing to build.
        if (e && e.name !== state.name && !queue.includes(e) && PV.meta.has(e.name)) queue.push(e);
      }
    }
    const my = token;
    const idle = window.requestIdleCallback ? (f) => requestIdleCallback(f, { timeout: 800 }) : (f) => setTimeout(f, 150);
    const step = async () => {
      if (my !== token || !queue.length || !state.visible) return;
      if (tweening()) { setTimeout(() => idle(step), 400); return; }
      const e = queue.shift();
      try {
        const st = await A.status(e.name, { wait: false });
        if (my === token && st.status === "ready") {
          const o = await SC.build(describe(e, st));
          if (my === token) SC.warm(o);
        }
      } catch (_) { /* a neighbour that cannot be prepared is simply not prepared */ }
      idle(step);
    };
    setTimeout(() => idle(step), 300);
  }

  /* ------------------------------------------------------------- public --- */
  const SPECIMEN = {
    state,
    show(entry) {
      if (!init()) return;
      if (!entry) { if (entryRef || state.name) clear(); return; }
      if (state.name === entry.name) {
        entryRef = entry;
        // meta.json arrives after the first render; the headline may now know
        // the dataset's tissue
        if (titleText && displayName(entry) !== titleText) {
          const lines = buildTitle(titleText = displayName(entry));
          if (hasGsap() && !(tl && tl.isActive())) gsap.set(lines, { clearProps: "transform" });
          el.open.setAttribute("aria-label", "Open " + titleText);
          if (measure()) { refit(); requestRender(); }
        }
        return;
      }
      select(entry);
    },
    syncVisibility() { if (el) setVisible(visibleNow()); },
    /** Re-check the shown specimen's assets; re-select if they changed. */
    revalidate() {
      if (!A || !el) return;
      A.forget();
      const e = entryRef, my = token;
      // A selection still under way asks the server itself; only a landed one
      // can be out of date.
      if (!e || !webgl || state.ready !== e.name) return;
      A.status(e.name, { wait: false }).then((st) => {
        if (my !== token || entryRef !== e) return;
        if (st.status === "ready" && st.version === state.version) return;
        if (st.status !== "ready" && st.status !== "building") return;
        select(e, { force: true });
      });
    },
    /* Diagnostics (the browser tests read these). */
    bounds() { return webgl ? SC.projectedBounds(active) : null; },
    hull() { return webgl ? SC.projectedHull(active) : null; },
    labelRect() {
      const s = el.surface.getBoundingClientRect(), l = el.label.getBoundingClientRect();
      return { left: l.left - s.left, right: l.right - s.left, top: l.top - s.top, bottom: l.bottom - s.top };
    },
    get timeline() { return tl; },
    get view() { return view; },
    get object() { return active; },           // the object on the bed
    get surface() { return el ? el.surface : null; },
    get webgl() { return webgl; },
    reduced,
    get angle() { return active ? active.angle : null; },
    // The camera's azimuth around the specimen, in deck.gl's OrbitView terms (rotationOrbit, degrees):
    // the plinth maps data x → X and data y → Z and looks from azimuth CAM_AZ around the object's
    // own turn `angle`, so the data-space side facing the camera is φ = CAM_AZ − angle. deck's
    // camera at rotationOrbit ψ stands on the opposite side (−sin ψ, −cos ψ) — and the plinth's
    // picture is the mirror image of a right-handed view (data y toward the viewer with x to the
    // right), whose projection equals the view from the opposite side: ψ = φ shows the same picture.
    get azimuthDeg() {
      const az = (SC && SC.CAM_AZ != null ? SC.CAM_AZ : 16 * DEG) / DEG;
      return active ? az - active.angle / DEG : az;
    },
    requestRender() { requestRender(); },
  };
  window.SPECIMEN = SPECIMEN;
})();
