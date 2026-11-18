"use strict";

// CHOOSERSTAGE — the Split View chooser as a small gallery one can look around in.
//
// Two things the reference (PMNDRS "Enter Portals") has that a flat chooser does not:
//   · ORBIT: dragging turns the camera around the gallery; its frames turn as one rigid group.
//     Here the pointer drag sets --stage-yaw / --stage-pitch on .chooser-panels (style.css turns
//     every slot about the stage's centre), damped per frame. A drag never counts as a click.
//   · ROOMS: each frame is a window into a room that moves with the frame. Behind the Spatial
//     window the cell object stands (portalwindow.js) between the viewer's own chrome as walls: the
//     sidebar as the left wall, hinged on the window's left edge and slanted into the room, the
//     header as the ceiling (portalwings.js builds them). Behind the QC window a sign stands free in
//     the dark: the real QC page (qcposter.js). Every wall and the sign are planes with card-local
//     corners, re-projected through the window whenever the card moves (portaltransition.js
//     roomLayerStyle): turned, they are seen from the side; the pointer's lean slides them against
//     the frame; the wheel scrolls the page on the sign.
const CHOOSERSTAGE = (() => {
  // The rooms are deep (the Spatial object sits about a window-width's worth of eye distance behind
  // its frame, where the entry's camera flight needs it), so the orbit is kept to the range in
  // which the rooms stay in their windows: a full-width drag turns the gallery by ~14°.
  const YAW_MAX = 14, PITCH_MAX = 6;         // degrees
  const YAW_PER_PX = 0.08, PITCH_PER_PX = 0.05;
  // 2D datasets: a vertical drag also raises or lowers the eye over the cell plane (the plane is far
  // behind the window — ~2 eye-distances — so the gallery's own pitch alone would carry it out of
  // the frame long before the view from above changed; portalwindow.js turns the plane about its
  // screen-horizontal centre axis instead, the frame keeping its gentle tilt). + = seen from higher.
  const TILT_MAX = 25, TILT_PER_PX = 0.08;
  const SMOOTH_TAU_MS = 110;                 // damping of the pose toward the drag
  const DRAG_PX = 6;                         // a pointer that moved less is a click
  const MOTION_TAIL_MS = 900;
  // the QC sign: this many eye-distances behind the window plane, this wide in the window at rest
  const SIGN_DEPTH = 0.55, SIGN_FILL = 0.74;   // (0.74: the window then frames summary, distributions and complexity together on a three-metric page)
  const SIGN_FILL_MIN = 0.5, SIGN_FRAME_PAD = 16; // …narrower when a taller page (two metrics: a narrower, longer shell) needs it, down to this
  const SCROLL_GAIN = 1.0;                   // wheel px → poster px on the sign
  const SCROLL_TAU_MS = 90;                  // damping of the page's scroll on the sign
  // the Spatial room's walls: their slant into the room, from the window's plane
  const WING_SIDE_DEG = 50, WING_TOP_DEG = 35;
  const REF = { W: 1440, H: 900 };           // the capture's reference layout the walls are built in (portalwings.js)

  const S = {
    open: false, panels: null, body: null, pose: { yaw: 0, pitch: 0, tilt: 0 }, target: { yaw: 0, pitch: 0, tilt: 0 }, kind2d: false,
    raf: 0, last: 0, motionUntil: 0, drag: null, dragged: false, listeners: null, observer: null,
    rooms: new Map(), pending: new Map(), stats: { drags: 0, frames: 0, rooms: 0 }, name: null, entry: null,
    poster: null, posterToken: 0, wings: null, wingsToken: 0,
  };
  const pt = () => (typeof PORTALTRANSITION !== "undefined" ? PORTALTRANSITION : null);
  const busy = () => { const p = pt(); return !!(p && p.busy()); };
  const chooserActive = () => { const v = document.getElementById("view-chooser"); return !!v && v.classList.contains("active"); };
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const moving = () => Math.abs(S.target.yaw - S.pose.yaw) > 0.005 || Math.abs(S.target.pitch - S.pose.pitch) > 0.005 || Math.abs(S.target.tilt - S.pose.tilt) > 0.005;

  // ---- pose ---------------------------------------------------------------------------------
  function setVars(yaw, pitch) {
    if (!S.panels) return;
    S.panels.style.setProperty("--stage-yaw", yaw.toFixed(3) + "deg");
    S.panels.style.setProperty("--stage-pitch", pitch.toFixed(3) + "deg");
  }
  function wake(tailMs) {
    if (tailMs) S.motionUntil = Math.max(S.motionUntil, performance.now() + tailMs);
    if (!S.raf && S.open) S.raf = requestAnimationFrame(frame);
  }
  function frame(t) {
    S.raf = 0;
    if (!S.open) return;
    const dt = S.last ? Math.min(100, t - S.last) : 16; S.last = t;
    if (moving()) {
      const k = 1 - Math.exp(-dt / SMOOTH_TAU_MS);
      S.pose.yaw += (S.target.yaw - S.pose.yaw) * k; S.pose.pitch += (S.target.pitch - S.pose.pitch) * k; S.pose.tilt += (S.target.tilt - S.pose.tilt) * k;
      if (!moving()) { S.pose.yaw = S.target.yaw; S.pose.pitch = S.target.pitch; S.pose.tilt = S.target.tilt; }
      setVars(S.pose.yaw, S.pose.pitch);
      if (S.kind2d && win()) win().setTilt(S.pose.tilt);
    }
    if (scrolling()) { const k = 1 - Math.exp(-dt / SCROLL_TAU_MS); for (const rm of S.rooms.values()) { if (!rm.scrollable) continue; rm.scroll += (rm.scrollT - rm.scroll) * k; if (Math.abs(rm.scrollT - rm.scroll) <= 0.05) rm.scroll = rm.scrollT; } }
    updateRooms();
    S.stats.frames++;
    if (moving() || scrolling() || (S.drag && S.drag.active) || performance.now() < S.motionUntil) S.raf = requestAnimationFrame(frame); else S.last = 0;
  }

  // ---- drag ---------------------------------------------------------------------------------
  // A drag that starts ON the Spatial window turns the object inside it (portalwindow.js, like the
  // Home specimen's turntable); anywhere else it orbits the gallery.
  const win = () => (typeof PORTALWINDOW !== "undefined" ? PORTALWINDOW : null);
  function onDown(e) {
    if (!S.open || busy() || e.button !== 0 || !e.isPrimary) return;
    const spin = !!(win() && win().active && win().hitWindow(e.clientX, e.clientY));
    S.drag = { id: e.pointerId, x: e.clientX, y: e.clientY, yaw: S.target.yaw, pitch: S.target.pitch, tilt: S.target.tilt, active: true, moved: false, spin, lastX: e.clientX, lastT: performance.now(), vel: 0 };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }
  function onMove(e) {
    const d = S.drag;
    if (!d || e.pointerId !== d.id) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < DRAG_PX) return;
    if (!d.moved) { d.moved = true; S.stats.drags++; document.getElementById("view-chooser")?.classList.add("is-dragging"); if (d.spin && win().spinBegin()) S.stats.spins = (S.stats.spins || 0) + 1; else d.spin = false; }
    // 2D: the vertical part of any drag raises / lowers the eye over the plane (drag down = the
    // gallery's top comes toward you = seen from higher, as the gallery's own pitch does)
    if (S.kind2d) { S.target.tilt = clamp(d.tilt + dy * TILT_PER_PX, -TILT_MAX, TILT_MAX); wake(0); }
    if (d.spin) {
      const now = performance.now(), step = e.clientX - d.lastX;
      win().spinBy(step);
      d.vel = step * 0.35 / Math.max(1, now - d.lastT) * 1000;   // deg/s, from the last step (specimen.js does the same)
      d.lastX = e.clientX; d.lastT = now;
      return;
    }
    S.target.yaw = clamp(d.yaw + dx * YAW_PER_PX, -YAW_MAX, YAW_MAX);
    S.target.pitch = clamp(d.pitch - dy * PITCH_PER_PX, -PITCH_MAX, PITCH_MAX);
    wake(0);
  }
  function onUp(e) {
    const d = S.drag;
    if (!d || (e && e.pointerId !== d.id)) return;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onUp);
    S.drag = null;
    document.getElementById("view-chooser")?.classList.remove("is-dragging");
    if (d.spin && win()) win().spinEnd(e && performance.now() - d.lastT < 80 ? d.vel : 0);   // inertia only from a live release
    if (d.moved) {
      // the click that follows a drag belongs to the drag, not to the card under the pointer
      S.dragged = true;
      const swallow = (ev) => { ev.stopPropagation(); ev.preventDefault(); };
      document.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => { document.removeEventListener("click", swallow, { capture: true }); S.dragged = false; }, 350);
    }
    wake(0);
  }

  // ---- rooms --------------------------------------------------------------------------------
  // The rest geometry of a window, measured with the stage at yaw/pitch 0 whatever its pose now.
  function restGeometry(view) {
    const P = pt();
    if (!P || !S.panels) return null;
    const yaw = S.panels.style.getPropertyValue("--stage-yaw"), pitch = S.panels.style.getPropertyValue("--stage-pitch");
    S.panels.classList.add("pt-no-transition");
    S.panels.style.setProperty("--stage-yaw", "0deg"); S.panels.style.setProperty("--stage-pitch", "0deg");
    void S.panels.offsetWidth;
    let geom = null;
    try { geom = P.window.restGeometry(view); }
    finally {
      if (yaw) S.panels.style.setProperty("--stage-yaw", yaw); else S.panels.style.removeProperty("--stage-yaw");
      if (pitch) S.panels.style.setProperty("--stage-pitch", pitch); else S.panels.style.removeProperty("--stage-pitch");
      void S.panels.offsetWidth;
      S.panels.classList.remove("pt-no-transition");
    }
    return geom;
  }
  // A room whose face is not ready (the window not yet live, the layout still settling) is tried
  // again over a few frames; portalwindow.js calls windowLive() when its first frame is drawn.
  function tryBuild(view, frames = 12) {
    if (!S.open || S.rooms.has(view)) return;
    if (buildRoom(view)) return;
    let n = 0;
    const again = () => { if (!S.open || S.rooms.has(view)) return; if (!buildRoom(view) && ++n < frames) requestAnimationFrame(again); };
    requestAnimationFrame(again);
  }
  // The QC BILLBOARD: a sign standing free in the dark room behind the QC window, parallel to the
  // card, SIGN_DEPTH eye-distances behind it, its face the real QC page (qcposter.js) at one depth.
  // In rest the window frames the sign's middle (summary cards, distributions, complexity); the
  // orbit shows it from the side or from above (more of it beyond the frame), the pointer's lean
  // slides it against the frame, the wheel scrolls the page on the sign. The capture image is the
  // sign's face only until the poster exists, or when it cannot be built.
  // A poster request may still be in flight when the chooser changes: results are matched by name.
  function requestPoster(name) {
    if (!name || typeof QCPOSTER === "undefined") return;
    if (S.poster && S.poster.name === name) return;
    const my = ++S.posterToken;
    QCPOSTER.build(name).then((p) => {
      if (my !== S.posterToken || !S.open) return;
      if (!p) { S.stats.posterFailed = (S.stats.posterFailed || 0) + 1; return; }
      S.poster = Object.assign({ name }, p);
      buildRoom("qc");
    }).catch(() => { S.stats.posterFailed = (S.stats.posterFailed || 0) + 1; });
  }
  // The Spatial room's WALLS (portalwings.js): built for 3D datasets whose window can be live; the
  // room stands as soon as the walls exist AND the window shows the object (never over the capture).
  function requestWings(name, entry) {
    if (!name || typeof PORTALWINGS === "undefined" || !entry || !(entry.spatial_mode === "3d" || entry.spatial_mode === "2d") || entry.atlas) return;
    if (S.wings && S.wings.name === name) return;
    const my = ++S.wingsToken;
    PORTALWINGS.build(name, entry).then((w) => {
      if (my !== S.wingsToken || !S.open) return;
      if (!w) { S.stats.wingsFailed = (S.stats.wingsFailed || 0) + 1; return; }
      S.wings = w;
      tryBuild("spatial");
    }).catch(() => { S.stats.wingsFailed = (S.stats.wingsFailed || 0) + 1; });
  }
  function windowLive() { if (S.open && S.wings) tryBuild("spatial", 30); }
  function windowDark() { if (S.rooms.has("spatial")) removeRoom("spatial"); }   // the capture shows again (the walls stay for a later window)
  // The capture <img> (app.js, once it has loaded): the sign's face when there is no poster.
  function roomFrom(img, view = "qc") {
    if (!img) return false;
    S.pending.set(view, img);
    if (!S.open || !chooserActive()) return false;
    if (S.rooms.has(view) && S.rooms.get(view).face === "poster") return true;   // the poster is already standing
    if (buildRoom(view)) return true;
    let tries = 0;
    const again = () => { if (!S.open || S.rooms.has(view) || S.pending.get(view) !== img) return; if (!buildRoom(view) && ++tries < 12) requestAnimationFrame(again); };
    requestAnimationFrame(again);
    return false;
  }
  // What a room shows: the Spatial room its walls (once the window is live); the QC room the poster
  // when built for this dataset, else the loaded capture.
  function faceFor(view) {
    if (view === "spatial") {
      const w = win();
      return S.wings && S.wings.name === S.name && w && w.liveFor(S.name, "spatial") ? { kind: "wings" } : null;
    }
    if (view === "qc" && S.poster && S.poster.name === S.name && S.poster.el) return { kind: "poster", W: S.poster.width, H: S.poster.height, anchors: S.poster.anchors };
    const img = S.pending.get(view);
    if (img && img.complete && img.naturalWidth > 0) return { kind: "capture", W: img.naturalWidth, H: img.naturalHeight, img, anchors: null };
    return null;
  }
  const cornersOf = (rm, L) => (L.cornersAt ? L.cornersAt(rm) : L.corners);
  function buildRoom(view) {
    const P = pt();
    if (!P) return false;
    const face = faceFor(view);
    if (!face) return false;
    const slot = S.panels && S.panels.querySelector(view === "qc" ? ".chooser-slot-qc" : ".chooser-slot-spatial");
    const prev = slot && slot.querySelector(".chooser-preview");
    if (!prev) return false;
    const geom = restGeometry(view);
    if (!geom || !(geom.slot.pw > 0 && geom.slot.ph > 0)) return false;   // (a standing room is kept on a transient failure)
    const old = S.rooms.get(view);
    const keepScroll = old && old.face === face.kind ? old.scroll : null;
    removeRoom(view);
    const pw = geom.slot.pw, ph = geom.slot.ph;
    const room = document.createElement("span");
    room.className = "pt-room pt-room-" + view;
    room.setAttribute("aria-hidden", "true");
    const rm = { view, room, prev, face: face.kind, geom, pw, ph, layers: [], scrollable: false, scroll: 0, scrollT: 0, built: performance.now() };
    if (face.kind === "wings") {
      // The walls, in the capture's reference px (u, v) mapped to card-local 3D: the left wall hinged
      // on the window's left edge, turned WING_SIDE_DEG into the room; the ceiling hinged on the top
      // edge, turned WING_TOP_DEG. The capture covers the window at scale s (16:10 both), so a wall
      // folded flat would be the capture's own sidebar / header. The ceiling is appended last: it
      // paints over the wall's header band, as the real header sits above the real sidebar.
      const s = Math.max(pw / REF.W, ph / REF.H);
      const th = WING_SIDE_DEG * Math.PI / 180, tt = WING_TOP_DEG * Math.PI / 180;
      const a = geom.slot.a;
      const Pside = (u, v) => ({ x: a.x + u * s * Math.cos(th), y: a.y + v * s, z: -u * s * Math.sin(th) });
      const Ptop = (u, v) => ({ x: a.x + u * s, y: a.y + v * s * Math.cos(tt), z: -v * s * Math.sin(tt) });
      const rect = (Pf, x0, y0, x1, y1) => [Pf(x0, y0), Pf(x1, y0), Pf(x1, y1), Pf(x0, y1)];
      for (const [role, wg, Pf] of [["side", S.wings.side, Pside], ["top", S.wings.top, Ptop]]) {
        const L = { el: wg.el, W: wg.W, H: wg.H, role, corners: rect(Pf, 0, 0, wg.W, wg.H), ui: rect(Pf, wg.ui.x0, wg.ui.y0, wg.ui.x1, wg.ui.y1), uiRect: { ...wg.ui }, last: "" };
        wg.el.classList.add("pt-room-layer");
        wg.el.dataset.layer = String(rm.layers.length);
        wg.el.style.width = wg.W + "px"; wg.el.style.height = wg.H + "px";
        wg.el.style.transform = "";
        room.appendChild(wg.el);
        rm.layers.push(L);
      }
      rm.scale = s;
    } else {
      const el = document.createElement(face.kind === "poster" ? "div" : "span");
      el.className = "pt-room-layer pt-sign" + (face.kind === "poster" ? " pt-sign-poster" : " pt-sign-capture");
      el.dataset.layer = "0";
      el.style.width = face.W + "px"; el.style.height = face.H + "px";
      if (face.kind === "poster") el.appendChild(S.poster.el);
      else { el.style.backgroundImage = `url("${face.img.currentSrc || face.img.src}")`; el.style.backgroundSize = `${face.W}px ${face.H}px`; }
      room.appendChild(el);
      // The sign stands on the rest eye's ray through the window's centre, `depth` behind the window's
      // plane (card-local z = −depth): from the rest eye its centre is seen at the window's centre, and
      // its width is SIGN_FILL of the window's. (The window is off the screen's centre, so a sign simply
      // placed behind the window's centre would be seen shifted toward the principal point.)
      const depth = SIGN_DEPTH * geom.D;
      const Wr = P.window.worldOf(geom.slot, geom.M), E = new DOMPoint(geom.po.x, geom.po.y, geom.D).matrixTransform(Wr.inverse());   // the eye, card-local
      const C0 = { x: geom.slot.a.x + pw / 2, y: geom.slot.a.y + ph / 2 };
      const t = (-depth - E.z) / (0 - E.z);                                   // along the ray, window plane → sign plane
      const centre = { x: E.x + t * (C0.x - E.x), y: E.y + t * (C0.y - E.y) };
      const mag = t;
      // the sign's width: SIGN_FILL of the window — or less, when the summary row, the distributions
      // and the Cell Complexity row would not fit the window's height at that size (the window shows
      // ph·W/(fill·pw) poster px of height): the default framing must show those three
      const an = face.anchors;
      let fill = SIGN_FILL;
      if (an && an.summary && an.complexity) { const need = an.complexity.y1 - an.summary.y0 + 2 * SIGN_FRAME_PAD; fill = clamp(Math.min(SIGN_FILL, (ph / pw) * face.W / need), SIGN_FILL_MIN, SIGN_FILL); }
      const w = fill * pw * mag, h = w * face.H / face.W, pxPerPoster = w / face.W;
      // the window frames this much of the poster's height; the default view centres the page's middle
      const visPx = ph * mag / pxPerPoster;
      const mid = an && an.summary && an.complexity ? (an.summary.y0 + an.complexity.y1) / 2 : (an && an.dist ? (an.dist.y0 + an.dist.y1) / 2 : face.H / 2);
      Object.assign(rm, { W: face.W, H: face.H, depth, centre, w, h, pxPerPoster, visPx, mid, fill, scrollable: true,
                          scroll: keepScroll != null ? keepScroll : 0, scrollT: keepScroll != null ? keepScroll : 0 });
      rm.layers.push({ el, W: face.W, H: face.H, role: "sign", cornersAt: (r) => signCorners(r, r.scroll), last: "" });
    }
    prev.appendChild(room);
    prev.classList.add("pt-room-live");
    S.rooms.set(view, rm);
    S.stats.rooms++;
    updateRooms();
    return true;
  }
  function removeRoom(view) {
    const rm = S.rooms.get(view);
    if (!rm) return;
    for (const L of rm.layers) {
      if (L.role === "side" || L.role === "top") { if (L.el.parentNode === rm.room) rm.room.removeChild(L.el); }   // the walls survive the room
      else if (rm.face === "poster" && S.poster && S.poster.el && S.poster.el.parentNode === L.el) L.el.removeChild(S.poster.el);   // so does the poster
    }
    rm.room.remove();
    rm.prev.classList.remove("pt-room-live");
    S.rooms.delete(view);
  }
  // the sign's corners (card-local, z = −depth) with the page scrolled by `scroll` poster px
  function signCorners(rm, scroll) {
    const cx = rm.centre.x, cy = rm.centre.y;
    const cPx = clamp(rm.mid + (scroll || 0), Math.min(rm.visPx / 2, rm.H / 2), Math.max(rm.H - rm.visPx / 2, rm.H / 2));
    const x0 = cx - rm.w / 2, y0 = cy - cPx * rm.pxPerPoster, z = -rm.depth;
    return [{ x: x0, y: y0, z }, { x: x0 + rm.w, y: y0, z }, { x: x0 + rm.w, y: y0 + rm.h, z }, { x: x0, y: y0 + rm.h, z }];
  }
  const scrollLimits = (rm) => ({ lo: Math.min(rm.visPx / 2, rm.H / 2) - rm.mid, hi: Math.max(rm.H - rm.visPx / 2, rm.H / 2) - rm.mid });
  const scrolling = () => [...S.rooms.values()].some((rm) => rm.scrollable && Math.abs(rm.scrollT - rm.scroll) > 0.05);
  const leanNow = () => { const w = win(); return w && w.active && w.lean ? w.lean : { x: 0, y: 0 }; };
  function updateRooms() {
    const P = pt();
    if (!P) return;
    const atRest = !(S.pose.yaw || S.pose.pitch) && !(S.target.yaw || S.target.pitch) && !S.drag;
    const lean = leanNow();
    const rebase = [];
    for (const [view, rm] of S.rooms) {
      if (!rm.room.isConnected) continue;
      const quad = P.window.quadNow(rm.geom, lean);
      if (!quad || !quad.M) continue;
      // layout moved the card (centring shift, resize) while the gallery rests: the room is re-based
      // on the card where it stands now (after the loop, at most every 300 ms — a card mid-transition
      // is left alone until it settles)
      if (atRest && performance.now() - rm.built > 300 && (Math.abs(quad.M.m41 - rm.geom.M.m41) > 0.5 || Math.abs(quad.M.m42 - rm.geom.M.m42) > 0.5)) { rebase.push(view); continue; }
      // the card's hover/focus lift is layout motion: the room moves with the frame (the walls' hinges stay on it)
      const Wm = P.window.worldOf(rm.geom.slot, quad.M).translate(quad.lift ? quad.lift.x : 0, quad.lift ? quad.lift.y : 0);
      const pm = P.window.planeMap(quad, rm.pw, rm.ph);
      if (!pm) continue;
      const eye = { D: rm.geom.D, po: { x: rm.geom.po.x + lean.x, y: rm.geom.po.y + lean.y }, Rp: rm.geom.Rp };
      for (const L of rm.layers) {
        const st = P.window.roomLayerStyle(cornersOf(rm, L), Wm, eye, pm.Hs, L.W, L.H);
        if (st && st !== L.last) { L.el.style.transform = st; L.last = st; }
      }
    }
    for (const view of rebase) { if (buildRoom(view)) wake(MOTION_TAIL_MS); }
  }
  // for the transition's clone (portaltransition.js roomsOf): each layer's rest corners, its own box,
  // its role and — for a wall — the corners of the region the real viewer element corresponds to
  // `opts.scroll`: the sign's corners with the page scrolled by that many poster px instead of now
  const roomCorners = (view, opts) => {
    const rm = S.rooms.get(view);
    if (!rm) return null;
    const scroll = opts && Number.isFinite(opts.scroll) ? opts.scroll : null;
    return rm.layers.map((L) => ({ corners: scroll != null && L.cornersAt ? L.cornersAt({ ...rm, scroll }) : cornersOf(rm, L), W: L.W, H: L.H, role: L.role, ui: L.ui || null, uiRect: L.uiRect || null }));
  };
  // The standing QC sign's geometry for the entry (portaltransition.js lands the camera in front of
  // it): poster size, card px per poster px, where poster (0, 0) sits in card space at scroll 0, depth.
  function signInfo() {
    const rm = S.rooms.get("qc");
    if (!rm || rm.face !== "poster" || !S.poster) return null;
    const c0 = signCorners(rm, 0)[0];
    return { W: rm.W, H: rm.H, pxPerPoster: rm.pxPerPoster, origin: { x: c0.x, y: c0.y }, depth: rm.depth, scroll: rm.scroll, metricCount: S.poster.el ? Number(S.poster.el.getAttribute("data-metric-count")) || 3 : 3 };
  }
  // the wheel over a window scrolls the page on its sign
  function hitRoom(x, y) {
    const P = pt();
    for (const rm of S.rooms.values()) {
      if (!rm.scrollable) continue;
      const q = P && P.window.quadNow(rm.geom, null);
      if (!q) continue;
      let pos = 0, neg = 0;
      for (let i = 0; i < 4; i++) { const a = q[i], b = q[(i + 1) % 4]; const c = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x); if (c > 0) pos++; else if (c < 0) neg++; }
      if (!(pos && neg)) return rm;
    }
    return null;
  }
  function onWheel(e) {
    if (!S.open || busy()) return;
    const rm = hitRoom(e.clientX, e.clientY);
    if (!rm) return;
    e.preventDefault();
    const lim = scrollLimits(rm);
    const step = (e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? rm.visPx : 1) * e.deltaY * SCROLL_GAIN;
    rm.scrollT = clamp(rm.scrollT + step, lim.lo, lim.hi);
    wake(0);
  }

  // ---- lifecycle ----------------------------------------------------------------------------
  function listen(on) {
    if (on && !S.listeners) {
      const L = { down: (e) => onDown(e), tr: () => wake(MOTION_TAIL_MS), resize: () => { for (const v of [...S.rooms.keys()]) buildRoom(v); wake(300); },
        // the cursor says what a drag would do: grab over the live window, the card's own pointer elsewhere
        hover: (e) => { if (S.drag) return; const over = !!(win() && win().active && win().hitWindow(e.clientX, e.clientY)); const card = document.getElementById("chooser-spatial"); if (card) card.classList.toggle("is-over-window", over); } };
      L.wheel = (e) => onWheel(e);
      S.body.addEventListener("pointerdown", L.down);
      S.body.addEventListener("pointermove", L.hover, { passive: true });
      S.body.addEventListener("wheel", L.wheel, { passive: false });
      for (const t of ["transitionstart", "transitionend"]) S.panels.addEventListener(t, L.tr);
      window.addEventListener("resize", L.resize);
      if ("MutationObserver" in window) {
        S.observer = new MutationObserver((ms) => { if (ms.some((m) => m.target !== S.panels || m.attributeName !== "style")) wake(MOTION_TAIL_MS); });
        S.observer.observe(S.panels, { attributes: true, attributeFilter: ["data-active", "class", "style"], subtree: true });
      }
      S.listeners = L;
    } else if (!on && S.listeners) {
      const L = S.listeners;
      S.body.removeEventListener("pointerdown", L.down);
      S.body.removeEventListener("pointermove", L.hover);
      S.body.removeEventListener("wheel", L.wheel);
      document.getElementById("chooser-spatial")?.classList.remove("is-over-window");
      for (const t of ["transitionstart", "transitionend"]) S.panels.removeEventListener(t, L.tr);
      window.removeEventListener("resize", L.resize);
      if (S.observer) { S.observer.disconnect(); S.observer = null; }
      S.listeners = null;
      onUp(null);
    }
  }
  // Called by openViewChooser once the chooser is on screen (two-card layout only). `entry` is the
  // dataset's manifest entry (its kind decides whether the Spatial room gets walls).
  function open(name, entry) {
    // a capture that arrived between the chooser's reset (close) and now — from the cache, before the
    // chooser is on screen — is kept: it becomes the room as soon as the stage stands; so are the
    // poster and the walls when they were built for this very dataset
    const pending = new Map(S.pending);
    const poster = S.poster && S.poster.name === name ? S.poster : null;
    const wings = S.wings && S.wings.name === name ? S.wings : null;
    close();
    for (const [v, img] of pending) S.pending.set(v, img);
    S.name = name || null; S.entry = entry || null; S.poster = poster; S.wings = wings;
    S.kind2d = !!(entry && entry.spatial_mode === "2d" && !entry.atlas);
    const panels = document.querySelector("#view-chooser .chooser-panels");
    const body = document.querySelector("#view-chooser .chooser-body");
    if (!panels || !body || panels.classList.contains("has-atlas") || !pt() || !pt().window) return false;
    S.panels = panels; S.body = body; S.open = true;
    S.pose = { yaw: 0, pitch: 0, tilt: 0 }; S.target = { yaw: 0, pitch: 0, tilt: 0 };
    panels.classList.add("pt-no-transition"); setVars(0, 0); void panels.offsetWidth; panels.classList.remove("pt-no-transition");
    listen(true);
    // the sign's face: the real QC page, built once per dataset (qcposter.js); the capture meanwhile
    requestPoster(S.name);
    // the Spatial room's walls, built once per dataset (portalwings.js)
    requestWings(S.name, S.entry);
    // the chooser's layout may still be settling: pending rooms are tried over a few frames
    let tries = 0;
    const build = () => { if (!S.open) return; let left = false; for (const v of new Set([...S.pending.keys(), ...(S.poster ? ["qc"] : []), ...(S.wings ? ["spatial"] : [])])) if (!S.rooms.has(v) && !buildRoom(v)) left = true; if (left && ++tries < 12) requestAnimationFrame(build); };
    build();
    wake(300);
    return true;
  }
  function close() {
    if (S.panels) { listen(false); for (const v of [...S.rooms.keys()]) removeRoom(v); S.panels.style.removeProperty("--stage-yaw"); S.panels.style.removeProperty("--stage-pitch"); }
    if (S.raf) cancelAnimationFrame(S.raf);
    S.raf = 0; S.last = 0; S.open = false; S.panels = null; S.body = null; S.pending.clear();
    S.pose = { yaw: 0, pitch: 0, tilt: 0 }; S.target = { yaw: 0, pitch: 0, tilt: 0 }; S.kind2d = false;
    S.posterToken++; S.wingsToken++; S.name = null; S.entry = null; S.poster = null; S.wings = null;
    if (typeof QCPOSTER !== "undefined") QCPOSTER.cancel();
    if (typeof PORTALWINGS !== "undefined") PORTALWINGS.cancel();
  }
  function syncVisibility() { if (S.open && chooserActive()) wake(300); }

  return {
    open, close, roomFrom, roomCorners, signInfo, syncVisibility, windowLive, windowDark,
    get active() { return S.open; },
    get pose() { return { ...S.pose }; },
    stats: S.stats,
    test: {
      get state() { return { open: S.open, pose: { ...S.pose }, target: { ...S.target }, dragging: !!(S.drag && S.drag.active), dragSpin: !!(S.drag && S.drag.spin), dragged: S.dragged, rooms: [...S.rooms.keys()], raf: !!S.raf, spins: S.stats.spins || 0 }; },
      setPose(yaw, pitch, tilt = S.pose.tilt) { S.target = { yaw, pitch, tilt }; S.pose = { yaw, pitch, tilt }; setVars(yaw, pitch); if (S.kind2d && win()) win().setTilt(tilt); updateRooms(); },
      room(view) {
        const rm = S.rooms.get(view);
        if (!rm) return null;
        const layers = rm.layers.map((L) => ({ role: L.role, W: L.W, H: L.H, corners: cornersOf(rm, L), ui: L.ui || null, transform: L.el.style.transform, depth: rm.depth }));
        return rm.scrollable
          ? { pw: rm.pw, ph: rm.ph, face: rm.face, W: rm.W, H: rm.H, depth: rm.depth, w: rm.w, h: rm.h, visPx: rm.visPx, mid: rm.mid, scroll: rm.scroll, limits: scrollLimits(rm), layers }
          : { pw: rm.pw, ph: rm.ph, face: rm.face, scale: rm.scale, layers, consts: { side: WING_SIDE_DEG, top: WING_TOP_DEG } };
      },
      setScroll(view, px) { const rm = S.rooms.get(view); if (!rm || !rm.scrollable) return false; const lim = scrollLimits(rm); rm.scrollT = rm.scroll = clamp(px, lim.lo, lim.hi); updateRooms(); return true; },
      get poster() { return S.poster ? { name: S.poster.name, width: S.poster.width, height: S.poster.height, anchors: S.poster.anchors } : null; },
      get wings() { return S.wings ? { name: S.wings.name, side: { W: S.wings.side.W, H: S.wings.side.H, rows: S.wings.side.rows }, top: { W: S.wings.top.W, H: S.wings.top.H } } : null; },
      updateRooms,
    },
  };
})();
