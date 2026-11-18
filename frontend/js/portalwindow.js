"use strict";

// PORTALWINDOW — the LIVE window of the Split View chooser's Spatial card (3D datasets).
//
// The reference (PMNDRS "Enter Portals") renders each portal's scene every frame with the main
// camera, so the room behind the frame moves with true parallax while the frame is only a window.
// Here the window shows the dataset's plinth point cloud — the ≤ 80,000-cell stratified sample the
// server builds once per dataset for the Home page (backend/plinth.py, cached) — on a
// small deck.gl canvas inside the card, through the SAME camera the capture was taken with and the
// entry's canonical camera starts from (portaltransition.js, solveObject / cameraThrough). Nothing
// of the real viewer is loaded for it: opening the chooser costs one plinth status request and
// points.bin, both usually already in the browser's cache from Home.
//
// The object is fixed in the world behind the window. What moves is the WINDOW (the selection
// turns the card, hover lifts it) and the EYE: moving the pointer leans the eye a little, as
// orbiting the gallery does in the reference, so near and far cells shift against each other and
// against the frame. On entry the canvas moves into the transition's clone and is fed the run's
// camera until the real viewer has faded in over it; the hand-off is the same picture because
// both are the same camera — only the full dataset is denser than its sample.
//
// Without WebGL, without plinth assets (numpy missing, build failed) or in the capture frame the
// capture stays; this module then never touches the card.
const PORTALWINDOW = (() => {
  const LEAN_PX = 44;              // eye lean at the viewport's edge, screen px at a 1440 px viewport (scales with width)
  const LEAN_Y = 0.6;              // vertical lean relative to horizontal
  const LEAN_TAU_MS = 120;         // damping time constant of the lean (specimen.js's lean uses the same)
  const SPIN_DEG_PER_PX = 0.35;    // dragging ON the window turns the object about its own axis (specimen.js's turntable rate)
  const SPIN_INERTIA_TAU_MS = 400; // …and keeps turning a little after the release (same decay as the plinth)
  const TILT_PROBE_DEG = 5;        // 2D: the sign of the plane's tilt (toward "seen from above") is measured, not assumed
  const MOTION_TAIL_MS = 900;      // keep measuring the card this long after a selection change (its transition is 0.6 s)
  const SOLVE_RETRIES = 12;        // frames to wait for the chooser's layout before giving up on a solve
  const MISSING_RGB = [140, 148, 158];                 // backend.thumbnail MISSING_RGBA
  const DEFAULT_STYLE = { radius: 4, opacity: 0.85 };  // viewer.js _defaultStyle (3D)
  // 2D datasets: the window shows the plinth's tissue decal (composite colour + alpha PNG, the
  // Home page's slide) as a deck.gl BitmapLayer on the cell plane, seen from 30° above (TILT2D_DEG
  // in portaltransition.js), the same walls around it; the entry lays the plane flat.

  const S = {
    name: null, token: 0, ctl: null, canvas: null, deck: null, host: null, ready: false, drawn: false,
    data: null, style: DEFAULT_STYLE, obj: null, geom: null, bg: "",
    lean: { x: 0, y: 0 }, leanT: { x: 0, y: 0 }, raf: 0, last: 0, motionUntil: 0, transitions: 0, idleFrames: 0,
    spin: 0, spinVel: 0, spinDrag: false,                       // the object's own turn (deg about data z through its centre)
    tilt: 0, tiltSign: 1,                                       // 2D: the eye's height over the plane — the plane turned about its screen-horizontal axis (deg; chooserstage.js drives it)
    provider: null, attachedTo: null, paused: false, parked: true, lastKey: "", listeners: null, observer: null, resizeTimer: 0,
    stats: { frames: 0, solves: 0, opens: 0, attaches: 0 }, error: null, PV: null,
  };
  const pt = () => (typeof PORTALTRANSITION !== "undefined" ? PORTALTRANSITION : null);
  const assets = () => window.PLINTH_ASSETS || null;
  const reduced = () => (window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches)
    || (window.PVMotion && PVMotion.enabled === false);
  const chooserActive = () => { const v = document.getElementById("view-chooser"); return !!v && v.classList.contains("active"); };
  const minPx = () => { const p = pt(); return (p && p.test && p.test.consts && p.test.consts.SIZE_MIN_PX) || 1.6; };

  // ---- data ---------------------------------------------------------------------------------
  // points.bin → interleaved positions in the dataset's own coordinates (so the fit camera is the
  // viewer's), RGBA colours from the recorded palette, and the range the fit is computed from.
  function buildData(pts, asset) {
    const rg = asset.ranges, n = pts.n;
    const span = (r) => Math.max(r[1] - r[0], 1e-9);
    const pos = new Float32Array(n * 3), col = new Uint8Array(n * 4);
    const pal = asset.palette || [];
    for (let i = 0; i < n; i++) {
      pos[i * 3] = rg.x[0] + pts.x[i] * span(rg.x);
      pos[i * 3 + 1] = rg.y[0] + pts.y[i] * span(rg.y);
      pos[i * 3 + 2] = rg.z[0] + pts.z[i] * span(rg.z);
      const t = pts.t[i], c = t < pal.length ? pal[t] : MISSING_RGB;
      col[i * 4] = c[0]; col[i * 4 + 1] = c[1]; col[i * 4 + 2] = c[2]; col[i * 4 + 3] = 255;
    }
    return { kind: "3d", n, nCells: asset.n_cells || n, positions: pos, colors: col, range: { x: rg.x.slice(), y: rg.y.slice(), z: rg.z.slice() } };
  }
  // The decal's frame (backend/plinth.py _frame): image px = (data − range0)·scale + offset, the
  // first row at the SMALLEST y — BitmapLayer's bounds are [left, bottom, right, top] with the first
  // row at `top`, and the 2D view (flipY) draws small y at the top (imagetiles.js does the same).
  function buildData2d(img, asset) {
    const fr = asset.frame, rg = asset.ranges;
    const x0 = fr.x_range[0] - fr.offset[0] / fr.scale, y0 = fr.y_range[0] - fr.offset[1] / fr.scale;
    const x1 = x0 + fr.width / fr.scale, y1 = y0 + fr.height / fr.scale;
    return { kind: "2d", n: 0, nCells: asset.n_cells || 0, image: img, bounds: [x0, y1, x1, y0], range: { x: rg.x.slice(), y: rg.y.slice() } };
  }
  // The viewer's Style for this dataset: its adaptive Cell Size (viewer.js _computeAutoStyle, run
  // on the plinth sample for the dataset's cell count at the fit zoom), under the per-dataset
  // override the user may have stored — the same precedence as _applyAutoStyle, so the cells in
  // the window are drawn at the size and opacity the viewer will draw them.
  function styleFor(name, autoRadius) {
    let o = null;
    try { o = typeof STORE !== "undefined" ? STORE.get(`viewer.style.${name}`, null) : null; } catch (_) { o = null; }
    const st = { ...DEFAULT_STYLE };
    if (Number.isFinite(autoRadius) && autoRadius > 0) st.radius = autoRadius;
    if (o && typeof o === "object") {
      const ok = Number.isFinite(o.radius) && o.radius > 0 && (!(autoRadius > 0) || (o.radius >= autoRadius / 8 && o.radius <= autoRadius * 8));
      if (ok) st.radius = o.radius;
      if (Number.isFinite(o.opacity) && o.opacity >= 0 && o.opacity <= 1) st.opacity = o.opacity;
    }
    return st;
  }
  function autoRadius(vs) {
    const V = typeof VIEWER !== "undefined" ? VIEWER : null;
    if (!V || typeof V._autoStyleFrom !== "function" || !S.data || !S.data.positions || !vs) return null;
    const a = V._autoStyleFrom({ def: DEFAULT_STYLE, n: S.data.nCells, count: S.data.n, positions: S.data.positions, zoom: vs.zoom, is3D: true, range: S.data.range, declared: 0, embedding: false });
    return a && Number.isFinite(a.radius) ? a.radius : null;
  }

  // ---- canvas / deck ------------------------------------------------------------------------
  function ensureCanvas() {
    if (S.canvas) return S.canvas;
    const c = document.createElement("canvas");
    c.className = "pt-window";
    c.setAttribute("aria-hidden", "true");
    c.addEventListener("webglcontextlost", (e) => { e.preventDefault(); S.error = "context lost"; park(); S.ready = false; });
    S.canvas = c;
    return c;
  }
  function viewFor(m) {
    const PV = S.PV || (S.PV = pt() && pt().capture.portalViewClass());
    return new PV({ id: "pw", controller: false, orbitAxis: "Z", viewMatrix: m.viewMatrix, projectionMatrix: m.projectionMatrix, focalDistance: m.focalDistance, near: m.near, far: m.far });
  }
  function layerFor(m) {
    const d = window.deck, D = S.data;
    if (D.kind === "2d") {
      return new d.BitmapLayer({ id: "pw-decal", image: D.image, bounds: D.bounds, opacity: 1, pickable: false,
                                 coordinateSystem: d.COORDINATE_SYSTEM ? d.COORDINATE_SYSTEM.CARTESIAN : undefined });
    }
    const ext = typeof _portalSizeExtension === "function" ? _portalSizeExtension(d) : null;
    return new d.PointCloudLayer({
      id: "pw-cells",
      data: { length: D.n, attributes: { getPosition: { value: D.positions, size: 3 }, getColor: { value: D.colors, size: 4 } } },
      sizeUnits: "pixels",
      pointSize: Math.max(1, S.style.radius * 2),
      opacity: S.style.opacity,
      pickable: false,
      material: false,
      coordinateSystem: d.COORDINATE_SYSTEM ? d.COORDINATE_SYSTEM.CARTESIAN : undefined,
      // bounded perspective point sizes, the same floor the viewer applies during the flight,
      // scaled to the plane's own pixels (viewer.js PVPortalSize reads this prop)
      pvPortalSize: { strength: m.strength, minPx: minPx() * m.sizeScale, sizeScale: m.sizeScale },
      ...(ext ? { extensions: [ext] } : {}),
    });
  }
  function ensureDeck(m) {
    if (S.deck) return S.deck;
    const d = window.deck;
    S.deck = new d.Deck({
      canvas: S.canvas,
      views: [viewFor(m)],
      controller: false,
      layers: [],
      useDevicePixels: !navigator.webdriver,
      onAfterRender: () => { if (!S.drawn && S.ready && !S.parked) markLive(); },
      onError: (e) => { S.error = String((e && e.message) || e); },
    });
    return S.deck;
  }
  function markLive() {
    S.drawn = true;
    if (S.canvas) S.canvas.classList.add("is-live");
    const p = S.canvas && S.canvas.parentNode;
    if (p && p.classList) p.classList.add("pt-window-live");
    if (typeof CHOOSERSTAGE !== "undefined" && CHOOSERSTAGE.windowLive) CHOOSERSTAGE.windowLive();   // the room's walls may stand now
  }
  const key = (m) => { const a = m.viewMatrix, b = m.projectionMatrix; let s = ""; for (let i = 0; i < 16; i++) s += a[i].toFixed(6) + "," + b[i].toFixed(5) + ";"; return s + m.strength.toFixed(3) + ";" + m.sizeScale.toFixed(4); };
  function draw(m) {
    const k = key(m);
    if (k === S.lastKey) return false;
    S.lastKey = k;
    const deck = ensureDeck(m);
    deck.setProps({ views: [viewFor(m)], layers: [layerFor(m)] });
    S.stats.frames++;
    return true;
  }

  // ---- geometry -----------------------------------------------------------------------------
  // The resting window (real card), the final layout's intrinsics, the fit camera for the data
  // range and the object behind the window — the capture's own solve (portaltransition.js).
  // `useQuad`: the window as it stands now (its hover lift, the stage's centring shift) rather than
  // the measured rest box — at rest the object is placed behind the window's CURRENT centre, which
  // is exactly what the gate's own solve does, so window and flight agree to the pixel.
  const quadKey = (q) => q.map((p) => p.x.toFixed(1) + "," + p.y.toFixed(1)).join(";");
  function centreOf(quad, pw, ph) {
    const h = pt().capture.homography([{ x: 0, y: 0 }, { x: pw, y: 0 }, { x: pw, y: ph }, { x: 0, y: ph }], quad);
    if (!h) return { x: quad.reduce((a, p) => a + p.x, 0) / 4, y: quad.reduce((a, p) => a + p.y, 0) / 4 };
    const x = pw / 2, y = ph / 2, w = h[6] * x + h[7] * y + h[8];
    return { x: (h[0] * x + h[1] * y + h[2]) / w, y: (h[3] * x + h[4] * y + h[5]) / w };
  }
  function solve(useQuad) {
    const P = pt();
    if (!P || !P.window || !S.data || !chooserActive()) return false;
    const geom = P.window.restGeometry("spatial");
    if (!geom || !(geom.slot.pw > 0 && geom.slot.ph > 0)) return false;
    const K = P.capture.canonIntrinsics();
    const V = typeof VIEWER !== "undefined" ? VIEWER : null;
    const vs = S.data.kind === "2d" ? (V && typeof V._fitViewState2d === "function" ? V._fitViewState2d(S.data.range, K.canvas.w, K.canvas.h) : null)
                                    : P.window.fitViewState(S.data.range, S.name);     // carries the remembered azimuth (VIEWER._initialOrbit)
    if (!vs) return false;
    const quad = useQuad || geom.quad;
    // the window's centre POINT on screen (under perspective it is not the corners' average)
    const Ps = useQuad ? centreOf(quad, geom.slot.pw, geom.slot.ph) : geom.Ps;
    const obj = P.window.solveObject({ quad, Ps }, K, { viewState: vs, range: S.data.range, kind: S.data.kind });
    if (!obj) return false;
    S.geom = geom; S.obj = obj; S.solvedKey = quadKey(quad); S.stats.solves++;
    (S.solveLog = S.solveLog || []).push({ t: Math.round(performance.now()), use: !!useQuad, quad: quadKey(quad), rest: quadKey(geom.quad), Rp: geom.Rp.x.toFixed(1) + "," + geom.Rp.y.toFixed(1) }); if (S.solveLog.length > 12) S.solveLog.shift();
    S.style = S.data.kind === "2d" ? { ...DEFAULT_STYLE } : styleFor(S.name, autoRadius(vs));
    if (S.data.kind === "2d") measureTiltSign();
    S.lastKey = "";
    matchBackground();
    return true;
  }
  // The viewer's canvas background (its radial lift re-centred on the final canvas), mapped into the
  // window's plane by the rest map's affine part — behind the cells, as it is behind them in the
  // viewer and in the capture.
  function matchBackground() {
    const wrap = document.getElementById("viewer-canvas-wrap"), P = pt();
    if (!wrap || !S.canvas || !S.geom || !P) { return; }
    const cs = getComputedStyle(wrap);
    const m = /^radial-gradient\(\s*([\d.]+)%\s+([\d.]+)%\s+at\s+([\d.]+)%\s+([\d.]+)%\s*,(.*)\)$/s.exec(cs.backgroundImage || "");
    let bg = cs.backgroundColor || "";
    const cv = P.capture.canonIntrinsics().canvas;
    const pm = P.window.planeMap(S.geom.quad, S.geom.slot.pw, S.geom.slot.ph);
    if (m && pm && cv.w > 0) {
      const af = pm.affine, s = pm.sizeScale;
      const rx = cv.w * parseFloat(m[1]) / 100 * s, ry = cv.h * parseFloat(m[2]) / 100 * s;
      const sx = cv.x + cv.w * parseFloat(m[3]) / 100, sy = cv.y + cv.h * parseFloat(m[4]) / 100;
      const cx = af.a * sx + af.c * sy + af.e, cy = af.b * sx + af.d * sy + af.f;
      bg = `radial-gradient(${rx.toFixed(1)}px ${ry.toFixed(1)}px at ${cx.toFixed(1)}px ${cy.toFixed(1)}px,${m[5]}) ${cs.backgroundColor}`;
    }
    S.bg = bg;
    S.canvas.style.background = bg;
  }
  // The object is attached to the card (the room behind the frame): the card's motion since rest
  // — the gallery's orbit (chooserstage.js), the selection turn — moves it along.
  const orbit = () => (typeof CHOOSERSTAGE !== "undefined" && CHOOSERSTAGE.active ? CHOOSERSTAGE.pose : { yaw: 0, pitch: 0 });
  // (2D: the gallery's pitch would carry the far plane out of its frame — it is applied as the same
  //  angle about the plane's own centre instead, with the tilt; only the yaw is carried rigidly)
  function deltaNow() {
    const P = pt(), o = orbit();
    if (!S.geom || !S.obj) return null;
    const pitch = S.obj.kind === "2d" ? 0 : o.pitch;
    if (!(o.yaw || pitch)) return null;
    return P.window.deltaCamOrbit(S.geom, o.yaw, pitch, S.obj.K.canvas.h);
  }
  // the plane's tilt in force: the drag's own tilt plus the gallery's pitch (drag down = pitch < 0 = seen from higher)
  const tiltNow = () => (S.obj && S.obj.kind === "2d" ? S.tilt - (orbit().pitch || 0) : 0);
  // The object's own turn as a data-space rotation about its centre: deck's rotationOrbit ψ + θ is
  // exactly V(ψ) · T(target) · Rz(θ) · T(−target), so the viewer can open at ψ + θ afterwards.
  function spinMatrix() {
    if (!S.obj || !S.spin) return null;
    const t = S.obj.viewState.target, a = (S.obj.kind === "2d" ? -S.spin : S.spin) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);   // (2D: the data is mirrored in V0)
    const T = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
    const Rz = [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
    const m = pt().window.m4mul;
    return m(T(t[0], t[1], t[2] || 0), m(Rz, T(-t[0], -t[1], -(t[2] || 0))));
  }
  // 2D: the plane turned about the screen-horizontal axis through its centre (data x — the view is
  // pitched about it, so it stays horizontal on screen): seen from higher or lower, as if the eye
  // rose or sank in the room. Applied AFTER the spin (the plane turns on its turntable, then tilts).
  function tiltMatrix(deg) {
    if (!S.obj || S.obj.kind !== "2d" || !deg) return null;
    const t = S.obj.viewState.target, a = deg * S.tiltSign * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
    const T = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
    const Rx = [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
    const m = pt().window.m4mul;
    return m(T(t[0], t[1], t[2] || 0), m(Rx, T(-t[0], -t[1], -(t[2] || 0))));
  }
  function preMatrix() {
    const sp = spinMatrix(), tl = tiltMatrix(tiltNow());
    if (sp && tl) return pt().window.m4mul(tl, sp);
    return sp || tl;
  }
  // which way is "from above"? the sign that makes the plane's projected height grow
  function measureTiltSign() {
    S.tiltSign = 1;
    if (!S.obj || S.obj.kind !== "2d" || !S.geom || !S.data) return;
    const P = pt(), rg = S.data.range, W = S.geom.slot.pw, H = S.geom.slot.ph;
    const height = (sign) => {
      S.tiltSign = sign;
      const m = P.window.cameraThrough({ obj: S.obj, quad: S.geom.quad, lean: null, W, H, pre: tiltMatrix(TILT_PROBE_DEG) });
      if (!m) return 0;
      const ys = [[rg.x[0], rg.y[0]], [rg.x[1], rg.y[0]], [rg.x[0], rg.y[1]], [rg.x[1], rg.y[1]]].map(([x, y]) => {
        const v = m.viewMatrix, p = m.projectionMatrix, mul = (M, q) => [0, 1, 2, 3].map((r) => M[r] * q[0] + M[4 + r] * q[1] + M[8 + r] * q[2] + M[12 + r] * q[3]);
        const c = mul(p, mul(v, [x, y, 0, 1])); return (1 - c[1] / c[3]) / 2 * H;
      });
      return Math.max(...ys) - Math.min(...ys);
    };
    const up = height(1), down = height(-1);
    S.tiltSign = up >= down ? 1 : -1;
  }
  const spinning = () => S.spinDrag || Math.abs(S.spinVel) > 0.02;
  // ---- turning the object by hand (chooserstage.js routes a drag that starts on the window here)
  function hitWindow(x, y) {
    const P = pt();
    if (!S.ready || !S.geom || !P) return false;
    const q = P.window.quadNow(S.geom, null);
    if (!q) return false;
    let pos = 0, neg = 0;
    for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x); if (c > 0) pos++; else if (c < 0) neg++; }
    return !(pos && neg);
  }
  function spinBegin() { if (!S.ready) return false; S.spinDrag = true; S.spinVel = 0; return true; }
  function spinBy(dxPx) { if (!S.spinDrag) return; S.spin += dxPx * SPIN_DEG_PER_PX; S.lastKey = ""; wake(0); }
  function spinEnd(velDegPerS) { S.spinDrag = false; S.spinVel = Number.isFinite(velDegPerS) ? velDegPerS : 0; wake(0); }
  // 2D only: the plane's tilt (deg, + = seen more from above); ignored for 3D
  function setTilt(deg) {
    if (!S.ready || !S.obj || S.obj.kind !== "2d" || !Number.isFinite(deg)) return false;
    if (deg === S.tilt) return true;
    S.tilt = deg; S.lastKey = ""; wake(0);
    return true;
  }
  // what the viewer must open at, for the object to stay as the window shows it
  const orbitNow = () => (S.obj ? S.obj.viewState.rotationOrbit + S.spin : null);
  // At rest, a window that moved (the stage's centring shift, a resize, the hover lift) gets the
  // object placed again behind its current centre (what the gate does); only the gallery's orbit
  // carries it rigidly.
  function rebase() {
    const P = pt(), o = orbit();
    if (!P || !S.obj || !S.geom || S.provider || (o.yaw || o.pitch)) return false;
    const q0 = P.window.quadNow(S.geom, null);
    if (!q0 || quadKey(q0) === S.solvedKey) return false;
    return solve(q0);
  }
  function restCamera(lean, W, H) {
    const P = pt();
    if (!P || !S.obj || !S.geom) return null;
    rebase();
    const quad = P.window.quadNow(S.geom, lean);
    return quad ? P.window.cameraThrough({ obj: S.obj, quad, lean, W, H, delta: deltaNow(), pre: preMatrix() }) : null;
  }

  // ---- loop ---------------------------------------------------------------------------------
  const leanMoving = () => Math.abs(S.leanT.x - S.lean.x) > 0.02 || Math.abs(S.leanT.y - S.lean.y) > 0.02;
  const wantLoop = () => S.ready && !S.paused && (!!S.provider || leanMoving() || spinning() || S.transitions > 0 || performance.now() < S.motionUntil);
  function wake(tailMs) {
    if (tailMs) S.motionUntil = Math.max(S.motionUntil, performance.now() + tailMs);
    if (!S.raf && S.ready && !S.paused) S.raf = requestAnimationFrame(frame);
  }
  function frame(t) {
    S.raf = 0;
    if (!S.ready || S.paused) { S.last = 0; return; }
    const dt = S.last ? Math.min(100, t - S.last) : 16; S.last = t;
    if (reduced()) { S.leanT.x = 0; S.leanT.y = 0; }
    const k = 1 - Math.exp(-dt / LEAN_TAU_MS);
    S.lean.x += (S.leanT.x - S.lean.x) * k; S.lean.y += (S.leanT.y - S.lean.y) * k;
    if (!leanMoving()) { S.lean.x = S.leanT.x; S.lean.y = S.leanT.y; }
    if (!S.spinDrag && Math.abs(S.spinVel) > 0.02) {           // inertia after a release, decaying like the plinth's
      S.spin += S.spinVel * dt / 1000; S.spinVel *= Math.exp(-dt / SPIN_INERTIA_TAU_MS); S.lastKey = "";
      if (Math.abs(S.spinVel) <= 0.02) S.spinVel = 0;
    }
    const drew = tick();
    // a transition whose end event never came (replaced mid-way) must not keep the loop alive:
    // after ~1.5 s of unchanged pictures at rest the counter is forgotten
    S.idleFrames = drew || S.provider ? 0 : S.idleFrames + 1;
    if (S.idleFrames > 90) { S.transitions = 0; S.idleFrames = 0; }
    if (wantLoop()) S.raf = requestAnimationFrame(frame); else S.last = 0;
  }
  // One picture: the run's camera while attached to an entry, else the resting window's.
  function tick() {
    const c = S.canvas;
    if (!c || !c.isConnected) return false;
    const W = c.clientWidth, H = c.clientHeight;
    if (!(W > 0 && H > 0)) return false;
    const m = S.provider ? S.provider(S.lean, W, H) : restCamera(S.lean, W, H);
    if (!m) return false;
    return draw(m);
  }

  // ---- events -------------------------------------------------------------------------------
  function onMove(e) {
    if (!S.ready || S.provider || reduced()) return;
    const L = LEAN_PX * Math.min(1.4, window.innerWidth / 1440);
    S.leanT.x = ((e.clientX / Math.max(1, window.innerWidth)) - 0.5) * 2 * L;
    S.leanT.y = ((e.clientY / Math.max(1, window.innerHeight)) - 0.5) * 2 * L * LEAN_Y;
    wake(0);
  }
  function onLeave() { S.leanT.x = 0; S.leanT.y = 0; wake(0); }
  function onTransition(e) {
    if (!S.ready) return;
    if (e.type === "transitionstart") S.transitions++;
    else S.transitions = Math.max(0, S.transitions - 1);
    wake(e.type === "transitionstart" ? 0 : 200);
  }
  function onResize() {
    clearTimeout(S.resizeTimer);
    S.resizeTimer = setTimeout(() => { if (S.ready && !S.provider && chooserActive()) { solve(); wake(300); } }, 120);
  }
  function listen(on) {
    if (on && !S.listeners) {
      const panels = document.querySelector("#view-chooser .chooser-panels");
      const L = {
        move: (e) => onMove(e), leave: () => onLeave(), tr: (e) => onTransition(e), resize: () => onResize(),
        vis: () => syncVisibility(), panels,
      };
      document.addEventListener("pointermove", L.move, { passive: true });
      document.documentElement.addEventListener("mouseleave", L.leave);
      if (panels) for (const t of ["transitionstart", "transitionend", "transitioncancel"]) panels.addEventListener(t, L.tr);
      window.addEventListener("resize", L.resize);
      document.addEventListener("visibilitychange", L.vis);
      if (panels && "MutationObserver" in window) {
        S.observer = new MutationObserver(() => wake(MOTION_TAIL_MS));
        S.observer.observe(panels, { attributes: true, attributeFilter: ["data-active", "class", "style"], subtree: true });
      }
      S.listeners = L;
    } else if (!on && S.listeners) {
      const L = S.listeners;
      document.removeEventListener("pointermove", L.move);
      document.documentElement.removeEventListener("mouseleave", L.leave);
      if (L.panels) for (const t of ["transitionstart", "transitionend", "transitioncancel"]) L.panels.removeEventListener(t, L.tr);
      window.removeEventListener("resize", L.resize);
      document.removeEventListener("visibilitychange", L.vis);
      if (S.observer) { S.observer.disconnect(); S.observer = null; }
      S.listeners = null;
    }
  }

  // ---- lifecycle ----------------------------------------------------------------------------
  function host() { return document.querySelector("#view-chooser .chooser-preview-spatial"); }
  // Called by openViewChooser once the chooser is on screen for `name` (3D, not atlas). Fetches the
  // plinth assets (polling while the server builds them), solves the window and starts drawing.
  function open(name, entry) {
    close();
    if (window.PV_CAPTURE || !entry || !(entry.spatial_mode === "3d" || entry.spatial_mode === "2d") || entry.atlas) return false;
    if (!window.deck || !pt() || !pt().window || !assets()) return false;
    const my = ++S.token;
    S.name = name; S.error = null; S.stats.opens++;
    S.ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    (async () => {
      const st = await assets().status(name, { wait: true, signal: S.ctl && S.ctl.signal });
      if (my !== S.token) return;
      const kind = st.status === "ready" && st.asset ? st.asset.kind : null;
      if (kind !== "3d" && kind !== "2d") { S.error = st.status === "ready" ? "not a 3D/2D plinth" : (st.error || st.status); return; }
      if (kind === "2d") {
        if (!window.deck.BitmapLayer || !assets().decalCanvas) { S.error = "no BitmapLayer"; return; }
        const img = await assets().decalCanvas(st, "composite");
        if (my !== S.token) return;
        S.data = buildData2d(img, st.asset);
      } else {
        const pts = await assets().points(st);
        if (my !== S.token) return;
        S.data = buildData(pts, st.asset);
      }
      const h = host();
      if (!h) return;
      const c = ensureCanvas();
      c.classList.remove("is-live");
      S.drawn = false; S.lastKey = "";
      if (c.parentNode !== h) h.appendChild(c);
      // the chooser's layout may still be settling (switchView's entrance): try a few frames
      for (let i = 0; i < SOLVE_RETRIES; i++) {
        if (my !== S.token) return;
        if (solve()) break;
        await new Promise((r) => requestAnimationFrame(r));
      }
      if (my !== S.token || !S.obj) { if (!S.obj) S.error = S.error || "no solve"; return; }
      S.ready = true; S.parked = false; S.paused = document.hidden || !chooserActive();
      S.lean.x = S.lean.y = S.leanT.x = S.leanT.y = 0;
      S.spin = 0; S.spinVel = 0; S.spinDrag = false;              // (a remembered turn is already in the fit's rotationOrbit)
      S.tilt = 0;
      listen(true);
      wake(300);
    })().catch((e) => { if (my === S.token) { S.error = String((e && e.message) || e); console.warn("[portalwindow] " + S.error); } });
    return true;
  }
  // The window goes dark (the capture shows again): no loop, no layers, the canvas stays mounted.
  function park() {
    if (S.raf) cancelAnimationFrame(S.raf);
    S.parked = true;
    S.raf = 0; S.last = 0; S.transitions = 0; S.motionUntil = 0;
    S.provider = null; S.attachedTo = null;
    S.lean.x = S.lean.y = S.leanT.x = S.leanT.y = 0;
    if (S.canvas) {
      S.canvas.classList.remove("is-live");
      const p = S.canvas.parentNode;
      if (p && p.classList) p.classList.remove("pt-window-live");
      const h = host();
      if (h && S.canvas.parentNode !== h) h.appendChild(S.canvas);
    }
    S.drawn = false; S.lastKey = "";
    if (S.deck) { try { S.deck.setProps({ layers: [] }); } catch (_) { /* finalized */ } }
    if (typeof CHOOSERSTAGE !== "undefined" && CHOOSERSTAGE.windowDark) CHOOSERSTAGE.windowDark();   // the room's walls go with the window
  }
  function close() {
    S.token++;
    if (S.ctl) { try { S.ctl.abort(); } catch (_) { /* already */ } S.ctl = null; }
    listen(false);
    park();
    S.ready = false; S.name = null; S.data = null; S.obj = null; S.geom = null; S.error = null;
  }
  // The transition takes the canvas: it moves into the clone's window `prevEl` and `provider(lean,
  // W, H)` supplies the run's camera (null idles the window). Returns the object the window shows.
  function attach(prevEl, provider) {
    if (!S.ready || !S.canvas || !prevEl) return null;
    rebase();                               // the object as the resting window shows it NOW (lift included)
    S.spinDrag = false; S.spinVel = 0;
    // the viewer opens at the orientation the window shows (its fit camera is the flight's end)
    if (S.obj && S.obj.kind !== "2d" && typeof VIEWER !== "undefined") VIEWER._initialOrbit = { name: S.name, rotationOrbit: orbitNow() };   // (the 2D view has no orbit: a turned plane turns back in flight)
    if (S.canvas.parentNode !== prevEl) prevEl.appendChild(S.canvas);
    prevEl.classList.add("pt-window-live");
    S.attachedTo = prevEl; S.provider = provider;
    S.leanT.x = S.lean.x; S.leanT.y = S.lean.y;   // frozen: the flight starts from the picture as leaned and fades the lean out itself
    const lean = { x: S.lean.x, y: S.lean.y };
    S.lastKey = ""; S.stats.attaches++;
    tick();                                 // the clone shows the same picture on its very first paint
    wake(0);
    // the object as it is placed NOW (the card's pose at entry folded in): the run and the gate's
    // canonical camera start from exactly this picture
    const delta = deltaNow(), pre = preMatrix(), m = pt().window.m4mul;
    let V0 = S.obj.V0;
    if (pre) V0 = m(V0, pre);
    if (delta) V0 = m(delta, V0);
    return { obj: (delta || pre) ? { ...S.obj, V0, turned: true } : { ...S.obj, turned: false }, lean, nCells: S.data ? S.data.nCells : 0 };
  }
  // A committed entry parks the window (the chooser has been left); an aborted one brings the
  // canvas back to the real card and resumes.
  function detach(committed) {
    if (committed) { park(); return; }
    S.provider = null; S.attachedTo = null;
    const h = host();
    if (h && S.canvas && S.canvas.parentNode !== h) { h.appendChild(S.canvas); if (S.drawn) h.classList.add("pt-window-live"); }
    S.lastKey = "";
    wake(300);
  }
  // (an entry makes the target the active view while the chooser is only held on screen — the
  //  window, attached to that run, keeps drawing until the run lets go of it)
  function syncVisibility() {
    S.paused = document.hidden || (!chooserActive() && !S.provider);
    if (!S.paused) wake(300);
    else if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; S.last = 0; }
  }
  // Theme / style changed: background and point style follow (the capture is re-requested by app.js).
  function refresh() {
    if (!S.ready) return;
    S.style = styleFor(S.name, S.obj ? autoRadius(S.obj.viewState) : null);
    matchBackground();
    S.lastKey = "";
    wake(0);
  }
  const liveFor = (name, view) => view === "spatial" && S.ready && S.name === name && !!S.canvas && S.canvas.isConnected && !!S.deck && S.drawn;

  return {
    open, close, attach, detach, refresh, syncVisibility, liveFor, hitWindow, spinBegin, spinBy, spinEnd, setTilt,
    get spin() { return S.spin; },
    get tilt() { return S.tilt; },
    get orbit() { return orbitNow(); },                     // the azimuth the viewer opens at (fit + spin; 3D)
    get kind() { return S.data ? S.data.kind : null; },
    get lean() { return { x: S.lean.x, y: S.lean.y }; },   // the eye's lean (chooserstage.js leans the QC sign with it)
    get active() { return S.ready; },
    get name() { return S.name; },
    get canvas() { return S.canvas; },
    stats: S.stats,
    // Deterministic hooks for tests; inert in normal use.
    test: {
      get state() { return { ready: S.ready, drawn: S.drawn, paused: S.paused, parked: S.parked, attached: !!S.attachedTo, spin: S.spin, spinVel: S.spinVel, spinDrag: S.spinDrag, orbitNow: orbitNow(), tilt: S.tilt, tiltSign: S.tiltSign, kind: S.data ? S.data.kind : null, provider: !!S.provider, lean: { ...S.lean }, leanT: { ...S.leanT }, error: S.error, n: S.data ? S.data.n : 0, style: { ...S.style }, bg: S.bg, raf: !!S.raf }; },
      get obj() { return S.obj; },
      get geom() { return S.geom; },
      get deck() { return S.deck; },
      get solveLog() { return S.solveLog || []; },
      // force the eye's lean (screen px) and draw now
      setLean(x, y) { S.leanT.x = x; S.leanT.y = y; S.lean.x = x; S.lean.y = y; S.lastKey = ""; return tick(); },
      // `force`: a run's camera even where the run would let the window idle (the viewer covers it)
      camera(W, H, force) { const c = S.canvas; return S.provider ? S.provider(S.lean, W || c.clientWidth, H || c.clientHeight, !!force) : restCamera(S.lean, W || c.clientWidth, H || c.clientHeight); },
      // data point → canvas px through the window's current camera (plane coordinates)
      project(X, W, H, force) {
        const m = this.camera(W, H, force); if (!m) return null;
        const v = m.viewMatrix, p = m.projectionMatrix, c = S.canvas;
        W = W || c.clientWidth; H = H || c.clientHeight;
        const mul = (M, x) => [0, 1, 2, 3].map((r) => M[r] * x[0] + M[4 + r] * x[1] + M[8 + r] * x[2] + M[12 + r] * x[3]);
        const q = mul(p, mul(v, [X[0], X[1], X[2] || 0, 1]));
        return { x: (q[0] / q[3] + 1) / 2 * W, y: (1 - q[1] / q[3]) / 2 * H, w: q[3] };
      },
      tick, solve,
      waitFrame() { return new Promise((res) => { if (!S.deck) return res(false); const once = () => res(true); S.deck.setProps({ onAfterRender: () => { if (!S.drawn && S.ready) markLive(); once(); S.deck.setProps({ onAfterRender: () => { if (!S.drawn && S.ready) markLive(); } }); } }); S.lastKey = ""; wake(0); }); },
    },
  };
})();
