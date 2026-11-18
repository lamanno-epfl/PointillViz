"use strict";

// PORTALTRANSITION — "walk through the frame" entry from the two-card Split View
// chooser into the chosen real view, modelled on PMNDRS "Enter Portals"
// (MeshPortalMaterial + CameraControls.setLookAt).
//
// WHAT THE REFERENCE DOES, AND WHAT THIS DOES INSTEAD
//   reference                              here
//   framed windows in ONE 3D scene         the two chooser slots are planes in ONE CSS-3D
//                                          world (a clone of .chooser-panels, same
//                                          perspective, same matrices as the real cards)
//   the camera moves + turns to the        a CAMERA matrix C(q) is applied to the whole
//   frame (setLookAt), side cards swing    world: it rotates about the chosen portal's
//   out of view                            axis (straightening it) and moves toward it, so
//                                          the other card leaves the view because the
//                                          camera moves, never because it is faded
//   MeshPortalMaterial: the portal scene   the portal window contains the REAL target view
//   is a live render inside the frame      (the app's own #view-viewer / #view-qc element,
//                                          laid out at full viewport size and scaled into
//                                          the aperture); until it is ready the window shows
//                                          the existing full-view capture
//   `blend` dissolves the frame, the       the window grows with the camera until its edges
//   portal scene fills the screen          leave the viewport; the card's own chrome (frame,
//                                          title) passes the screen edges first
//   real 3D content ⇒ real parallax        3D datasets: the live deck.gl OrbitView camera is
//                                          animated during the approach (a swoop that returns
//                                          exactly to the normal start camera), so near and
//                                          far cells shift relative to each other. 2D
//                                          datasets stay flat (no invented Z); QC is DOM.
//
// ONE WebGL context is used (the viewer's own deck.gl); the portal adds none. The
// camera is a sampled CSS 3D matrix animated through Web Animations, i.e. on the
// compositor — it keeps moving while the main thread is busy opening the target.
//
// The hand-off is geometric identity: at q = 1 the live view sits 1:1 on the
// viewport, so "finishing" only moves the same element back to its normal parent.
//
// STATE MACHINE (also owns the select → arm → enter interaction semantics)
//   idle ─reset→ selected ⇄ armed ─→ entering ─→ committed
//                                        └──────→ failed | cancelled
//   pointer/touch: the FIRST activation of a card selects+arms it, the SECOND
//     activation of the same selected card enters (so a native double-click is
//     exactly one entry and two plain taps work on touch).
//   keyboard (click.detail === 0): Enter/Space on the selected card enters, on an
//     inactive card only selects it.
//   Every cleanup goes through finish(): at most one world, one status node, one
//   target navigation. Atlas datasets never reach this module.
const PORTALTRANSITION = (() => {
  // ---- timing / camera shape ------------------------------------------------
  const TRAVEL_MS = 1800;           // whole camera move (3D, 2D, QC): a calm ride at even steps (buildPace)
  const TRAVEL_2D_MS = 1800;        // 2D Spatial without a live window (the tilt "breath" fallback)
  // 2D Spatial "breath": the flat cell plane tilts BACK (its far side recedes) by TILT_DEG and the
  // view zooms in by TILT_ZOOM, both on ONE hump that is 0 at both ends and peaks mid-move:
  //   0–15 %  still flat · 15–50 % tilt + zoom in · 50–85 % back · 85–100 % exactly the normal view
  const TILT_DEG = 10, TILT_ZOOM = 0.12, TILT_Q0 = 0.15, TILT_Q1 = 0.85;
  // 3D Spatial CANONICAL CAMERA (see the CANON section): ONE camera per q drives both the CSS
  // world (the clone of the chooser) and the deck.gl view. Its intrinsics are the fit camera's:
  // FOVY_DEG over the FINAL canvas height, principal point at the final canvas centre.
  const FOVY_DEG = 50;              // deck.gl OrbitView default; the viewer never overrides it
  const START_PITCH_DEG = 26;       // start pose: this much HIGHER elevation than the fit view ("obliquely from above")
const TILT2D_DEG = 60;            // 2D Spatial: in the window the cell plane stands this far from the screen's plane (seen from 30° above); the flight lays it flat
  const START_FIT = 0.78;           // the object's projected box fills at most this fraction of the window at q = 0
  const DEPTH_MIN = 1.05;           // …and sits at least this many fit distances behind the window, so the approach never backs off
  const UI_IN = { header: [0.72, 0.92], sidebar: [0.76, 0.97], hud: [0.86, 1.0] };   // q windows of the UI slide-in (no walls) and of the HUD
const FOLD_MIN = 0.15, FOLD_END_MAX = 0.96;   // a wall's fold into the real UI: at least this long, over by then
const EARLY_MAX_CELLS = 120000;   // the ride starts at the click when the dataset is this small (its first frame blocks the thread briefly); larger ones ride once the view is ready
  const SIZE_MIN_PX = 1.6;          // perspective point-size floor (drawn diameter) during the flight — viewer.js PVPortalSize
  const SIZE_FADE_MS = 300;         // its strength → 0 after an ABORTED flight (a completed one fades it over SIZE_Q0..1)
  const SIZE_Q0 = 0.8;              // the size floor is withdrawn over the last fifth of the move: q = 1 draws plain pixel sizes
  const MASK_OPEN = [0.82, 0.95];   // a layout whose window never swallows the viewport: the mask opens to the screen here
  const EASE_K = 3.6;               // exponential damping: fast start, soft landing
  const Q_HOLD = 0;                 // 3D only: the camera waits AT REST until the live view exists —
                                    // one uninterrupted move afterwards, never move-stop-move
  const STATUS_DELAY_MS = 350;
  // CAMERA RIG presets — see rigPose() (outer world) and deckPose() (deck.gl camera).
  //   outer: rise1/rise2 raise the camera's two Bézier control points (fraction of the panel
  //          height, screen-up), dip1/dip2 lower the look-at's control points, deep pushes the
  //          look-at behind the portal plane (fraction of the perspective distance)
  //   deck:  up = how high the camera climbs, back = how far it hangs back, deep = how far the
  //          look-at travels into the scene, down = how far it sinks — all fractions of the data
  //          extent, so the same preset reads the same on any dataset
  const RIGS = {
    A: { label: "near the Tea reference", outer: { rise1: 0.06, rise2: 0.04, dip1: 0.06, dip2: 0.05, deep: 0.30 },
         deck: { up: 0.10, back: 0.06, deep: 0.30, down: 0.12 } },
    B: { label: "slightly higher arc, gentle dive", outer: { rise1: 0.14, rise2: 0.08, dip1: 0.12, dip2: 0.08, deep: 0.50 },
         deck: { up: 0.22, back: 0.10, deep: 0.45, down: 0.22 } },
  };
  const config = { readyTimeoutMs: 45000, rig: "B", mask: true, playMaxDt: 50 };   // mask:false = measurement only (no aperture clip); playMaxDt: the ride's clock counts at most this per frame (PLAY_MAX_DT; the headless test harness lifts it — software GL draws frames slowly)
  const rig = () => RIGS[config.rig] || RIGS.A;

  const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
  const lerp = (a, b, t) => a + (b - a) * t;
  const norm = 1 - Math.exp(-EASE_K);
  const easeQ = (t) => (1 - Math.exp(-EASE_K * clamp01(t))) / norm;          // time → camera progress
  const easeInv = (q) => -Math.log(1 - clamp01(q) * norm) / EASE_K;          // camera progress → time
  const T_HOLD = easeInv(Q_HOLD);
  const smooth = (x) => { x = clamp01(x); return x * x * (3 - 2 * x); };
  // ---- PACING: equal perceptual steps. The move is parametrised by the camera's progress q (pure
  // geometry); TIME is mapped onto q so that every frame changes the picture by the same amount.
  // The "distance" between two camera poses is the change of the object's apparent size (log of
  // its distance), the camera's turn (rad) and the object's shift across the screen (viewport
  // heights), summed along the path; time covers that length at constant speed, with short speed
  // ramps at both ends (PACE_RAMP of the duration). Built per run once the camera is solved
  // (buildPace); until then, and where no camera exists, the exponential ease applies.
  const PACE_RAMP = 0.15, PACE_SAMPLES = 240, PACE_W_SHIFT = 1.5;
  function paceProfile(t) {           // distance fraction covered by time fraction t (trapezoidal speed)
    t = clamp01(t); const a = PACE_RAMP, total = 1 - a;
    let s; if (t < a) s = t * t / (2 * a); else if (t < 1 - a) s = a / 2 + (t - a); else { const u = 1 - t; s = total - u * u / (2 * a); }
    return s / total;
  }
  function paceProfileInv(s) { let lo = 0, hi = 1; for (let i = 0; i < 40; i++) { const m = (lo + hi) / 2; if (paceProfile(m) < s) lo = m; else hi = m; } return (lo + hi) / 2; }
  function buildPace(r) {
    r.pace = null;
    const target = r.canon ? r.canon.O : (r.cam ? r.cam.P : null);
    if (!target) return;
    const N = PACE_SAMPLES, Vh = window.innerHeight || 900;
    const poseOf = (q) => { if (r.canon) { const p = canonPose(r, q); return { E: p.E, cols: p.R }; } const p = rigPose(r, q); return { E: p.E, cols: [p.basis.xc, p.basis.yc, p.basis.zc] }; };
    const screenOf = (q) => { const W = cameraAt(r, q); const p = new DOMPoint(target.x, target.y, target.z).matrixTransform(W); const depth = r.D - p.z; const k = depth > 1e-6 ? r.D / depth : 1e6; return { x: r.po.x + (p.x - r.po.x) * k, y: r.po.y + (p.y - r.po.y) * k }; };
    const S = new Float64Array(N + 1);
    let prev = null;
    for (let i = 0; i <= N; i++) {
      const q = i / N, P = poseOf(q), sc = screenOf(q), d = Math.max(1e-6, vlen(vsub(P.E, target)));
      if (prev) {
        const tr = vdot(prev.cols[0], P.cols[0]) + vdot(prev.cols[1], P.cols[1]) + vdot(prev.cols[2], P.cols[2]);
        const ang = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
        const shift = Math.hypot(sc.x - prev.sc.x, sc.y - prev.sc.y) / Vh;
        S[i] = S[i - 1] + Math.hypot(Math.log(d / prev.d), ang, PACE_W_SHIFT * shift);
      }
      prev = { cols: P.cols, sc, d };
    }
    const total = S[N];
    if (!(total > 1e-9) || !Number.isFinite(total)) return;
    const qOfS = (sv) => { let lo = 0, hi = N; while (hi - lo > 1) { const m = (lo + hi) >> 1; if (S[m] <= sv) lo = m; else hi = m; } const span = S[hi] - S[lo]; return (lo + (span > 1e-12 ? (sv - S[lo]) / span : 0)) / N; };
    const sOfQ = (q) => { const x = clamp01(q) * N, i = Math.min(N - 1, Math.floor(x)); return S[i] + (S[i + 1] - S[i]) * (x - i); };
    r.pace = { total, qOfT: (t) => qOfS(paceProfile(t) * total), tOfQ: (q) => paceProfileInv(sOfQ(q) / total) };
  }
  const qOfT = (r, t) => (r && r.pace ? r.pace.qOfT(clamp01(t)) : easeQ(t));
  const tOfQ = (r, q) => (r && r.pace ? r.pace.tOfQ(clamp01(q)) : easeInv(q));
  // Two single-hump profiles over the live part of the move (q ≥ Q_HOLD) with DIFFERENT phases:
  // the camera rises early, the look-at dives later — that phase difference is what turns a
  // "there and back" into a crane-up-then-dive-in.
  const live01 = (q) => clamp01((q - Q_HOLD) / (1 - Q_HOLD));
  const riseProfile = (q) => Math.sin(Math.PI * Math.pow(live01(q), 0.75)) ** 2;
  const diveProfile = (q) => Math.sin(Math.PI * Math.pow(live01(q), 1.25)) ** 2;
  // cubic Bézier on 3-vectors
  const bez3 = (P0, P1, P2, P3, t) => {
    const u = 1 - t, a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    return { x: a * P0.x + b * P1.x + c * P2.x + d * P3.x, y: a * P0.y + b * P1.y + c * P2.y + d * P3.y, z: a * P0.z + b * P1.z + c * P2.z + d * P3.z };
  };
  const vsub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
  const vadd = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
  const vmul = (a, k) => ({ x: a.x * k, y: a.y * k, z: a.z * k });
  const vlen = (a) => Math.hypot(a.x, a.y, a.z);
  const vnorm = (a) => { const l = vlen(a) || 1; return { x: a.x / l, y: a.y / l, z: a.z / l }; };
  const vcross = (a, b) => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
  const vdot = (a, b) => a.x * b.x + a.y * b.y + a.z * b.z;
  const hump = (q) => { const x = (q - TILT_Q0) / (TILT_Q1 - TILT_Q0); return x <= 0 || x >= 1 ? 0 : Math.sin(Math.PI * smooth(x)); };   // h(0)=0, h(.5)=1, h(1)=0 — EXACT zeros at both ends
  // 3×3 matrices as three column vectors [c0, c1, c2]; 4×4 as column-major Array(16) (deck / math.gl layout)
  const m3 = (c0, c1, c2) => [c0, c1, c2];
  const m3mulv = (M, v) => ({ x: M[0].x * v.x + M[1].x * v.y + M[2].x * v.z, y: M[0].y * v.x + M[1].y * v.y + M[2].y * v.z, z: M[0].z * v.x + M[1].z * v.y + M[2].z * v.z });
  const m3tmulv = (M, v) => ({ x: vdot(M[0], v), y: vdot(M[1], v), z: vdot(M[2], v) });                 // Mᵀ·v
  const m3mul = (A, B) => [m3mulv(A, B[0]), m3mulv(A, B[1]), m3mulv(A, B[2])];
  const m3t = (M) => m3({ x: M[0].x, y: M[1].x, z: M[2].x }, { x: M[0].y, y: M[1].y, z: M[2].y }, { x: M[0].z, y: M[1].z, z: M[2].z });
  // rotation of v about the unit axis a by t (Rodrigues), and the matrix of it
  const rotv = (a, t, v) => { const c = Math.cos(t), sn = Math.sin(t); return vadd(vadd(vmul(v, c), vmul(vcross(a, v), sn)), vmul(a, vdot(a, v) * (1 - c))); };
  const m3rot = (a, t) => m3(rotv(a, t, { x: 1, y: 0, z: 0 }), rotv(a, t, { x: 0, y: 1, z: 0 }), rotv(a, t, { x: 0, y: 0, z: 1 }));
  const m3axisAngle = (R) => {                       // of a proper rotation (columns)
    const tr = R[0].x + R[1].y + R[2].z;
    const ang = Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2)));
    if (ang < 1e-9) return { axis: { x: 0, y: 0, z: 1 }, angle: 0 };
    const s2 = 2 * Math.sin(ang);
    return { axis: vnorm({ x: (R[1].z - R[2].y) / s2, y: (R[2].x - R[0].z) / s2, z: (R[0].y - R[1].x) / s2 }), angle: ang };
  };
  const m4mul = (A, B) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let t = 0; for (let k = 0; k < 4; k++) t += A[k * 4 + r] * B[c * 4 + k]; o[c * 4 + r] = t; } return o; };
  const m4mulv = (A, v) => [0, 1, 2, 3].map((r) => A[r] * v[0] + A[4 + r] * v[1] + A[8 + r] * v[2] + A[12 + r] * v[3]);
  const m4translate = (x, y, z) => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
  // point inside a convex polygon (either winding)
  const insideConvex = (poly, p) => { let pos = 0, neg = 0; for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; const c = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x); if (c > 1e-9) pos++; else if (c < -1e-9) neg++; } return !(pos && neg); };

  // ---- interaction state machine --------------------------------------------
  const EDGES = {
    idle: ["selected", "idle"],
    selected: ["selected", "armed", "entering", "idle"],
    armed: ["selected", "armed", "entering", "idle"],
    entering: ["committed", "failed", "cancelled"],
    committed: ["idle", "selected"],
    failed: ["idle", "selected"],
    cancelled: ["idle", "selected"],
  };
  let state = "idle";
  let armedView = null;
  const history = [];
  function go(next, why) {
    if (!EDGES[state].includes(next)) { console.warn(`[portal] illegal transition ${state} → ${next}`); return false; }
    if (state !== next) { history.push(`${state}>${next}${why ? ":" + why : ""}`); if (history.length > 60) history.shift(); }
    state = next;
    return true;
  }
  function force(next, why) { state = "idle"; go(next, why); }   // reset path only

  let run = null;
  let runCounter = 0;
  const test = { hold: false, suppressOpen: false, _release: null, _heldRun: null };
  const stats = { entered: 0, targetOpens: 0, overlaysBuilt: 0, failed: 0, cancelled: 0, lastBuildMs: 0, lastOpenAt: 0 };

  const reducedMotion = () => !!(window.matchMedia && matchMedia("(prefers-reduced-motion: reduce)").matches);
  const supportsWaapi = () => typeof Element !== "undefined" && typeof Element.prototype.animate === "function";
  const rectOf = (n) => { const r = n.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const css = (m) => m.toString();                       // DOMMatrix → "matrix3d(...)"
  const px = (v) => parseFloat(v) || 0;

  function el(tag, cls, parent) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (parent) parent.appendChild(e);
    return e;
  }
  function stripIds(root) {
    root.removeAttribute("id");
    root.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    root.querySelectorAll("[tabindex]").forEach((n) => n.removeAttribute("tabindex"));
    root.querySelectorAll("[for]").forEach((n) => n.removeAttribute("for"));
  }

  // ---- camera geometry --------------------------------------------------------
  // The world's coordinates are those of the clone of .chooser-panels (container
  // coords, px, z toward the viewer). Slot i maps a slot-local point p to
  //   c = L + O + M·(p − O)          (L: slot box offset, O: transform origin, M: its matrix)
  // and a camera C acting on container coordinates therefore replaces M by
  //   M' = T(−(L+O)) · C · T(L+O) · M
  function worldMatrix(slot, C) {
    const a = new DOMMatrix().translate(-(slot.Lx + slot.Ox), -(slot.Ly + slot.Oy));
    return a.multiply(C).translate(slot.Lx + slot.Ox, slot.Ly + slot.Oy).multiply(slot.M);
  }
  // THE OUTER CAMERA. The CSS eye sits at E0 = (perspective-origin, +D) looking down −z. A
  // camera with world position E and orientation R (columns = its x/y/z axes) is applied to the
  // world as  W = T(E0) · Rᵀ · T(−E)  — the world is brought in front of the fixed CSS eye.
  // Position and look-at follow SEPARATE cubic Bézier paths (rigPose), so the camera can climb a
  // little and look down into the scene while it approaches; at q = 1 it is exactly the solved
  // final pose (frontal to the portal, plane 1:1 on the viewport).
  function lookAtBasis(E, L) {
    const zc = vnorm(vsub(E, L));                              // camera looks down −z
    const xc = vnorm(vcross({ x: 0, y: 1, z: 0 }, zc));
    const yc = vcross(zc, xc);
    return { xc, yc, zc };
  }
  function rigPose(r, q) {
    const g = r.cam, k = rig().outer;
    const H = r.Rp.h, D = r.D;
    const E = bez3(g.E0, vadd(g.E1c1, { x: 0, y: -k.rise1 * H, z: 0 }), vadd(g.E1c2, { x: 0, y: -k.rise2 * H, z: 0 }), g.E1, q);
    const L = bez3(g.L0, vadd(g.L1c1, { x: 0, y: k.dip1 * H, z: -k.deep * D }), vadd(g.L1c2, { x: 0, y: k.dip2 * H, z: -k.deep * 0.5 * D }), g.L1, q);
    const b = lookAtBasis(E, L);
    const fwd = vmul(b.zc, -1);
    return { E, L, pitchDeg: (Math.asin(-fwd.y) * 180) / Math.PI, yawDeg: (Math.atan2(fwd.x, -fwd.z) * 180) / Math.PI, basis: b };
  }
  function cameraAt(r, q) {
    if (r.canon) return canonCamera(r, q);                      // 3D Spatial: the canonical camera
    if (!r.cam || !r.cam.E1) return new DOMMatrix();           // at rest (3D before its solve)
    if (q >= 1 - 1e-9) return r.cam.W1;                        // the exact solved end pose
    const { E, basis: b } = rigPose(r, q);
    const Rt = new DOMMatrix([b.xc.x, b.yc.x, b.zc.x, 0, b.xc.y, b.yc.y, b.zc.y, 0, b.xc.z, b.yc.z, b.zc.z, 0, 0, 0, 0, 1]);
    return new DOMMatrix().translate(r.cam.E0.x, r.cam.E0.y, r.cam.E0.z).multiply(Rt).translate(-E.x, -E.y, -E.z);
  }
  // Yaw of the chosen slot about Y, recovered from where its X axis points.
  function yawOf(M) { return (Math.atan2(-M.m13, M.m11) * 180) / Math.PI; }

  // QC with the SIGN standing (chooserstage.js, the real page as a poster behind the window): the
  // camera flies THROUGH the frame and lands in front of the sign where one poster px is k screen
  // px (k = 1 when the page's shell is as wide as the poster) and poster (0, 0) sits where the real
  // page's shell begins — the page then fades in over its own content: the shell's glass, the top
  // bar and the rest of the chrome appear around it (a scrolled sign rolls back to the top in flight).
  function signLanding(r) {
    const view = r.live && r.live.el, g = r.sign.info;
    const Vw = window.innerWidth, Vh = window.innerHeight;
    let padL = 0, padR = 0, padT = 0, padB = 0, shellMax = g.W;
    if (view) {
      const cs = getComputedStyle(view);     // (resolves with the view still display:none — lengths only)
      padL = px(cs.paddingLeft) || 0; padR = px(cs.paddingRight) || 0; padT = px(cs.paddingTop) || 0; padB = px(cs.paddingBottom) || 0;
      const shell = view.querySelector(".qc-shell");
      if (shell) {
        shell.setAttribute("data-metric-count", String(g.metricCount));   // (the render sets the same)
        const m = px(getComputedStyle(shell).getPropertyValue("--qc-shell-max"));
        if (m > 0) shellMax = m;
      }
    }
    const availW = Math.max(1, Vw - padL - padR), availH = Math.max(1, Vh - padT - padB);
    const shellW = Math.min(shellMax, availW), k = shellW / g.W;
    const shellH = Math.min(g.H * k, availH);                            // the shell is centred, capped to the view
    return { left: padL + (availW - shellW) / 2, top: padT + (availH - shellH) / 2, k, shellW, shellH };
  }
  // THE FREE SIGN. The camera flies through the window's plane on its way to the sign — a plane the
  // sign's card cannot survive (a CSS layer behind the eye is undefined). So once the window has
  // swallowed the viewport (nothing left for the frame to clip) the sign leaves the card: a second
  // copy stands as a plane of its own in the world, at the very same place and scale — the picture
  // does not change — and the cards are hidden. The copy is what the camera lands on.
  function signFree(r) {
    const sl = r.slots.qc, g = r.sign.info;
    const free = r.sign.el.cloneNode(true);
    copyCanvases(r.sign.el.querySelectorAll("canvas"), free.querySelectorAll("canvas"));
    free.classList.add("pt-sign-free");
    free.style.cssText = `position:absolute;left:0;top:0;width:${g.W}px;height:${g.H}px;transform-origin:0 0;visibility:hidden;pointer-events:none;`;
    r.clone.appendChild(free);
    r.sign.free = free;
    const Vw = window.innerWidth, Vh = window.innerHeight, corners = [[0, 0], [Vw, 0], [Vw, Vh], [0, Vh]];
    const at = (q) => { const quad = windowQuadRun(r, q, null); return !quad || corners.every(([x, y]) => insideConvex(quad, { x, y })); };
    let lo = 0, hi = 1;
    if (at(0)) hi = 0; else if (!at(1)) hi = 1; else for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (at(m)) hi = m; else lo = m; }
    r.sign.qSwitch = hi;
  }
  // the free sign's placement at q: the slot's world matrix, then the poster's top-left on the sign's
  // plane (slot-local, the page rolled back toward its top), then poster px → card px
  function signFreeStyle(r, q) {
    const sl = r.slots.qc, g = r.sign.info, cs = typeof CHOOSERSTAGE !== "undefined" ? CHOOSERSTAGE : null;
    const scroll = Math.abs(g.scroll) > 0.5 ? g.scroll * (1 - smooth(q)) : 0;
    const c = cs ? cs.roomCorners("qc", { scroll }) : null, o = c && c[0] && c[0].corners ? c[0].corners[0] : g.origin;
    const M = new DOMMatrix().translate(sl.Lx + sl.Ox, sl.Ly + sl.Oy).multiply(worldMatrix(sl, cameraAt(r, q))).translate(o.x - sl.Ox, o.y - sl.Oy, -g.depth).scale(g.pxPerPoster, g.pxPerPoster, 1);
    return css(M);
  }
  // The real page rides with the free sign over the last part of the flight: its shell is mapped
  // onto the sign's screen quad (identity when the camera has landed) while it fades in over
  // SIGN_FADE_Q0 … 1 — the shell's glass, the chrome and the rest of the page appear around the
  // content that is already there.
  const SIGN_FADE_Q0 = 0.75;
  const pageFadeAt = (q) => smooth((q - SIGN_FADE_Q0) / (1 - SIGN_FADE_Q0));
  function signScreenQuad(r, q) {
    const g = r.sign.info, M = new DOMMatrix(signFreeStyle(r, q));
    const pts = [[0, 0], [g.W, 0], [g.W, g.H], [0, g.H]].map(([x, y]) => { const p = new DOMPoint(x, y, 0).matrixTransform(M); const depth = r.D - p.z; if (depth < 0.02 * r.D) return null; const k = r.D / depth; return { x: r.Rp.x + r.po.x + (p.x - r.po.x) * k, y: r.Rp.y + r.po.y + (p.y - r.po.y) * k }; });
    return pts.every(Boolean) ? pts : null;
  }
  function pageStyleAt(r, q) {
    if (!r.sign || !r.sign.land) return "none";
    if (q >= 1 - 1e-9) return "none";
    const quad = signScreenQuad(r, q);
    if (!quad) return "none";
    const g = r.sign.info, L = r.sign.land, W = g.W * L.k, H = g.H * L.k;
    const h = homography([{ x: L.left, y: L.top }, { x: L.left + W, y: L.top }, { x: L.left + W, y: L.top + H }, { x: L.left, y: L.top + H }], quad);
    return h ? matrix3dFromH(h) : "none";
  }
  const pageRides = (r) => !!(r.sign && r.sign.free && r.live && r.liveReady);
  function applySign(r, q) {
    if (!r.sign || !r.sign.free) return;
    const on = q >= r.sign.qSwitch - 1e-9;
    r.sign.free.style.transform = signFreeStyle(r, q);
    r.sign.free.style.visibility = on ? "" : "hidden";
    for (const sl of [r.slots.qc, r.slots.spatial]) sl.el.style.visibility = on ? "hidden" : "";
    if (pageRides(r)) { r.live.el.style.transform = pageStyleAt(r, q); r.live.el.style.opacity = String(pageFadeAt(q)); }
  }
  function solveCamera(r) {
    const sel = r.slots[r.o.view];
    const D = r.D, V = { x: window.innerWidth / 2 - r.Rp.x, y: window.innerHeight / 2 - r.Rp.y };
    // the point of the content plane that lands under the viewport's centre, slot-local: the
    // window's centre on the card's plane — or, with the sign standing, the poster point that the
    // page shows there, on the sign's plane
    let at = { x: sel.a.x, y: sel.a.y, z: 0 };
    if (r.sign) {
      const g = r.sign.info, L = signLanding(r);
      r.sign.land = L;
      const u = (window.innerWidth / 2 - L.left) / L.k, v = (window.innerHeight / 2 - L.top) / L.k;
      at = { x: g.origin.x + u * g.pxPerPoster, y: g.origin.y + v * g.pxPerPoster, z: -g.depth };
      r.cl = g.pxPerPoster / L.k;                                         // card px per screen px at the landing
    }
    const local = new DOMPoint(at.x - sel.Ox, at.y - sel.Oy, at.z).matrixTransform(sel.M);
    const P = { x: sel.Lx + sel.Ox + local.x, y: sel.Ly + sel.Oy + local.y, z: local.z };
    let theta = yawOf(sel.M);
    // make sure the sign really straightens the slot (its m13 → 0)
    const probe = (t) => Math.abs(new DOMMatrix().rotateAxisAngle(0, 1, 0, -t).multiply(sel.M).m13);
    if (probe(-theta) < probe(theta)) theta = -theta;
    const sLin = Math.hypot(sel.M.m11, sel.M.m12, sel.M.m13);
    // the rotation that makes the card frontal AND level — the gallery's pitch (chooserstage.js) as
    // well as the yaw: the inverse of M's rotation part (uniform scale sLin taken out)
    const m = sel.M, Rm = new DOMMatrix([m.m11 / sLin, m.m12 / sLin, m.m13 / sLin, 0, m.m21 / sLin, m.m22 / sLin, m.m23 / sLin, 0, m.m31 / sLin, m.m32 / sLin, m.m33 / sLin, 0, 0, 0, 0, 1]);
    const Mrot = Rm.inverse();
    // end state: the content plane (viewport-sized, scale cl in slot units) must land
    // 1:1 on the viewport  ⇒  D/(D−Z) = 1/(sLin·cl)
    const Z = D * (1 - sLin * r.cl);
    const ox = r.po.x, oy = r.po.y;
    const Xc = ox + (V.x - ox) * (D - Z) / D;
    const Yc = oy + (V.y - oy) * (D - Z) / D;
    r.cam = { P, theta, Mrot, tx: Xc - P.x, ty: Yc - P.y, tz: Z - P.z };
    solveRig(r);
    const oth = r.slots[r.o.view === "qc" ? "spatial" : "qc"];
    const lo = new DOMPoint(oth.a.x - oth.Ox, oth.a.y - oth.Oy, 0).matrixTransform(oth.M);
    r.otherDir = Math.sign(oth.Lx + oth.Ox + lo.x - P.x) || (r.o.view === "qc" ? 1 : -1);
  }

  // Turns the solved end state (dolly t + yaw θ about the portal centre P) into a camera pose and
  // lays out the two Bézier paths between the rest pose and it.
  function solveRig(r) {
    const g = r.cam, D = r.D;
    const Mrot = g.Mrot || new DOMMatrix().rotateAxisAngle(0, 1, 0, -g.theta);
    g.W1 = new DOMMatrix().translate(g.tx, g.ty, g.tz).translate(g.P.x, g.P.y, g.P.z).multiply(Mrot).translate(-g.P.x, -g.P.y, -g.P.z);
    const R1 = Mrot.inverse();                                   // camera orientation at the end
    g.E0 = { x: r.po.x, y: r.po.y, z: D };
    g.L0 = { x: r.po.x, y: r.po.y, z: 0 };
    const e = new DOMPoint(g.E0.x - g.tx - g.P.x, g.E0.y - g.ty - g.P.y, g.E0.z - g.tz - g.P.z).matrixTransform(R1);
    g.E1 = { x: e.x + g.P.x, y: e.y + g.P.y, z: e.z + g.P.z };
    const f = new DOMPoint(0, 0, -1, 0).matrixTransform(R1);
    const fwd = vnorm({ x: f.x, y: f.y, z: f.z });
    // On the final look ray, well BEHIND the portal (one perspective distance deeper than the plane):
    // the look-at then recedes into the scene behind the frame, and the yaw toward the portal's
    // normal builds up evenly along the move instead of only in its last few percent.
    g.L1 = vadd(g.E1, vmul(fwd, vdot(vsub(g.P, g.E1), fwd) + D));
    g.E1c1 = vadd(g.E0, vmul(vsub(g.E1, g.E0), 1 / 3)); g.E1c2 = vadd(g.E0, vmul(vsub(g.E1, g.E0), 2 / 3));
    g.L1c1 = vadd(g.L0, vmul(vsub(g.L1, g.L0), 1 / 3)); g.L1c2 = vadd(g.L0, vmul(vsub(g.L1, g.L0), 2 / 3));
  }

  // The real card may sit 1px "lifted" (hover / focus). That lift scales with the camera, so it
  // is eased out early — the window must land on the viewport with no residual offset.
  // (the slot matrix divides by F again about the button's corner, so the lift is pre-multiplied by F)
  const liftAt = (slot, q) => { const f = 1 - smooth(q / 0.3); return `translate(${slot.lift.x * f * slot.F}px, ${slot.lift.y * f * slot.F}px) scale(${slot.F})`; };

  // The chosen card is PAINTED F times larger (its button is scaled by F about its TOP-LEFT corner,
  // so the scaled content only overflows to the right/bottom — Chromium clips negative overflow of a
  // 3D-transformed layer) and the slot matrix carries the compensating 1/F about that same corner.
  // Net geometry is unchanged, but Chrome rasterises a layer under perspective at scale 1 —
  // painting it large is what keeps the live view sharp once the camera has scaled it up 2x.
  // (quadOf() and the geometry tests use the net matrix.)
  const slotMatrix = (slot, C) => worldMatrix(slot, C)
    .translate(slot.bx - slot.Ox, slot.by - slot.Oy, 0).scale(1 / slot.F, 1 / slot.F, 1).translate(slot.Ox - slot.bx, slot.Oy - slot.by, 0);
  const slotCss = (slot, C) => css(slotMatrix(slot, C));
  // At q = 1 the chosen card is frontal and (thanks to the F pre-scale) its net scale is ~1 in the
  // layer's own pixels, i.e. the whole 3D matrix is a translation (+ a residual scale m ≈ 1).
  // Expressing it as a plain 2D transform (no perspective) lets Chrome rasterise the layer with
  // that translation baked in — the live view is then crisp instead of sub-pixel resampled.
  function flatFinal(r) {
    const sel = r.slots[r.o.view];
    const M = slotMatrix(sel, cameraAt(r, 1));
    const proj = (vx, vy) => {
      const p = new DOMPoint(vx, vy, 0).matrixTransform(M);
      const k = r.D / (r.D - p.z);
      return { x: r.po.x + (sel.Lx + sel.Ox + p.x - r.po.x) * k, y: r.po.y + (sel.Ly + sel.Oy + p.y - r.po.y) * k };
    };
    const P0 = proj(0, 0), P1 = proj(100, 0);
    return { x: P0.x - (sel.Lx + sel.Ox), y: P0.y - (sel.Ly + sel.Oy), m: Math.hypot(P1.x - P0.x, P1.y - P0.y) / 100 };
  }

  // The neighbour swings toward the camera when the camera turns to face the chosen portal; left
  // alone it would end up hanging in front of the live view's corner. It is therefore carried a
  // little further out sideways as the camera arrives (quadratic: it is untouched for the first
  // half of the move, so it is still plainly there), and leaves the view because of the camera.
  function slotStyles(r, q) {
    const C = cameraAt(r, q);
    const other = r.o.view === "qc" ? "spatial" : "qc";
    // (canonical 3D mode: the neighbour is just a plane in the world — the camera flies past it)
    const Co = r.canonMode ? C : new DOMMatrix().translate((r.otherDir || 1) * 0.28 * r.Rp.w * q * q, 0, 0).multiply(C);
    const out = {};
    out[r.o.view] = (q >= 1 - 1e-9 && r.flat) ? `translate(${r.flat.x}px, ${r.flat.y}px) scale(${r.flat.m})` : slotCss(r.slots[r.o.view], C);
    out[other] = slotCss(r.slots[other], Co);
    return out;
  }

  // Projected screen quad (viewport px) of a slot-local rectangle at camera progress q —
  // the same maths the browser applies, exposed so tests can measure perspective.
  function quadOf(r, slot, q, rect) {
    const Wm = worldMatrix(slot, cameraAt(r, q));
    const pts = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x + rect.w, rect.y + rect.h], [rect.x, rect.y + rect.h]];
    return pts.map(([x, y]) => {
      const p = new DOMPoint(x - slot.Ox, y - slot.Oy, 0).matrixTransform(Wm);
      const X = slot.Lx + slot.Ox + p.x, Y = slot.Ly + slot.Oy + p.y, Z = p.z;
      const k = r.D / (r.D - Z);
      return { x: r.Rp.x + r.po.x + (X - r.po.x) * k, y: r.Rp.y + r.po.y + (Y - r.po.y) * k };
    });
  }

  // ---- build the world ------------------------------------------------------------
  // a cloned <canvas> is blank: its pixels are copied, pair by pair
  function copyCanvases(srcList, dstList) {
    const src = Array.from(srcList), dst = Array.from(dstList);
    for (let i = 0; i < src.length && i < dst.length; i++) {
      const a = src[i], b = dst[i];
      if (!(a.width > 0 && a.height > 0)) continue;
      b.width = a.width; b.height = a.height;
      try { b.getContext("2d").drawImage(a, 0, 0); } catch (_) { /* stays blank */ }
    }
  }
  function build(o) {
    const panels = document.querySelector("#view-chooser .chooser-panels");
    const card = o.sourceCard, img = o.sourceImage;
    if (!panels || panels.classList.contains("has-atlas") || !card || !img) return null;
    // the window's picture: the capture, or the live window (portalwindow.js) when it is showing
    const imgLoaded = img.classList.contains("is-loaded") && img.complete && img.naturalWidth > 0;
    if (!imgLoaded && !windowLive(o)) return null;
    if (!supportsWaapi() || typeof DOMMatrix === "undefined") return null;
    if (o.canon) applyRestPerspective();                           // the clone inherits the canonical perspective
    const Rp = rectOf(panels);
    if (!(Rp.w > 0 && Rp.h > 0)) return null;
    const pcs = getComputedStyle(panels);
    const D = px(pcs.perspective) || 1400;
    const po = pcs.perspectiveOrigin.split(" ").map(px);
    const origSlots = { qc: panels.querySelector(".chooser-slot-qc"), spatial: panels.querySelector(".chooser-slot-spatial") };
    if (!origSlots.qc || !origSlots.spatial) return null;

    const shield = el("div", "pt-shield");                         // input lock
    const world = el("div", "pt-world");
    world.setAttribute("aria-hidden", "true");
    world.setAttribute("inert", "");
    world.dataset.state = "entering";
    Object.assign(world.style, { left: Rp.x + "px", top: Rp.y + "px", width: Rp.w + "px", height: Rp.h + "px" });
    const clone = panels.cloneNode(true);
    stripIds(clone);
    clone.classList.add("pt-clone");
    clone.querySelectorAll(".sr-only").forEach((n) => n.remove());
    clone.querySelectorAll(".pt-window").forEach((n) => n.remove());   // a cloned <canvas> is blank: the real one moves in (attachWindow)
    clone.querySelectorAll(".pt-window-live").forEach((n) => n.classList.remove("pt-window-live"));   // …so until then the capture shows (the other card keeps it)
    // …and the QC sign's drawn plots (the poster's canvases, chooserstage.js) are copied pixel for pixel
    copyCanvases(panels.querySelectorAll(".pt-room canvas"), clone.querySelectorAll(".pt-room canvas"));
    world.appendChild(clone);
    document.body.appendChild(shield);
    document.body.appendChild(world);
    const status = el("div", "pt-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    document.body.appendChild(status);

    const slots = {};
    for (const view of ["qc", "spatial"]) {
      const orig = origSlots[view];
      const elc = clone.querySelector(view === "qc" ? ".chooser-slot-qc" : ".chooser-slot-spatial");
      const ocs = getComputedStyle(orig);
      // freeze the CURRENT look of the real card (it may still be mid-selection-transition)
      elc.style.transition = "none";
      elc.style.opacity = ocs.opacity;
      elc.style.filter = ocs.filter;
      const M = new DOMMatrix(ocs.transform === "none" ? undefined : ocs.transform);
      elc.style.transform = "none";
      const O = ocs.transformOrigin.split(" ").map(px);
      const prev = elc.querySelector(".chooser-preview");
      const btn = elc.querySelector(".chooser-panel");
      const wr = rectOf(world);
      const pr = rectOf(prev);
      const L = { x: elc.offsetLeft, y: elc.offsetTop };
      const aCont = { x: pr.x - wr.x + pr.w / 2, y: pr.y - wr.y + pr.h / 2 };       // measured with transform:none
      // keep the card button's own current state (hover / focus lift) identical to the real one
      const ob = orig.querySelector(".chooser-panel");
      let lift = null;
      if (ob && btn) { const bt = getComputedStyle(ob).transform; if (bt && bt !== "none") { const m = new DOMMatrix(bt); lift = { x: m.e, y: m.f }; btn.style.transform = bt; } }
      slots[view] = {
        el: elc, M, Lx: L.x, Ly: L.y, Ox: O[0], Oy: O[1], prev, btn, lift, F: 1, bx: btn.offsetLeft, by: btn.offsetTop,
        a: { x: aCont.x - L.x, y: aCont.y - L.y },                                    // aperture centre, slot-local
        pw: prev.clientWidth, ph: prev.clientHeight,
      };
      elc.style.transform = css(M);
      // (no will-change: a promoted layer keeps its ORIGINAL raster scale, which would leave the
      //  live view blurry and clipped once the camera has scaled it up 2x)
    }
    stats.overlaysBuilt++;
    return { shield, world, clone, status, slots, Rp, D, po: { x: po[0], y: po[1] }, panels };
  }

  // The real target view becomes the window's content: same element, same layout
  // size as in the normal app (so deck.gl measures the real viewport), scaled into
  // the aperture. It is put back by restoreLive().
  function mountLive(r) {
    const view = r.o.targetView && r.o.targetView();
    if (!view) return false;
    const sel = r.slots[r.o.view];
    const Vw = window.innerWidth, Vh = window.innerHeight;
    r.live = { el: view, parent: view.parentNode, next: view.nextSibling, style: view.getAttribute("style") };
    r.cl = Math.min(sel.pw / Vw, sel.ph / Vh);
    const ox = (sel.pw - Vw * r.cl) / 2, oy = (sel.ph - Vh * r.cl) / 2;
    sel.prev.classList.add("pt-live-host");
    r.liveImg = sel.prev.querySelector(".chooser-viewpreview-img");   // the capture: fades OUT as the live view fades in
    r.liveRoom = sel.prev.querySelector(".pt-room");                  // …and the QC room built from it (chooserstage.js)
    Object.assign(view.style, {
      position: "absolute", left: "0px", top: "0px", width: Vw + "px", height: Vh + "px", margin: "0",
      transformOrigin: "0 0", transform: `translate(${ox}px, ${oy}px) scale(${r.cl})`, opacity: "0", pointerEvents: "none", zIndex: "2",
    });
    sel.prev.appendChild(view);
    // An invisible twin of the live plane that is ALWAYS laid out (the real view is display:none
    // until it is the active view): used to measure where the plane lands, to the sub-pixel.
    const probe = document.createElement("div");
    probe.setAttribute("aria-hidden", "true");
    probe.style.cssText = `position:absolute;left:0;top:0;width:${Vw}px;height:${Vh}px;margin:0;transform-origin:0 0;` +
      `transform:translate(${ox}px, ${oy}px) scale(${r.cl});visibility:hidden;pointer-events:none`;
    sel.prev.appendChild(probe);
    r.probe = probe;
    return true;
  }
  function restoreLive(r) {
    if (!r.live) return;
    const { el: view, parent, next, style } = r.live;
    if (style == null) view.removeAttribute("style"); else view.setAttribute("style", style);
    if (parent && parent.isConnected) parent.insertBefore(view, next && next.parentNode === parent ? next : null);
    r.live = null;
  }

  // ======================= CANON: the canonical camera (3D Spatial) ===========================
  // The chooser's cards are planes in a virtual world (CSS px, container coords of .chooser-panels,
  // y down, z toward the viewer). The cell object is FIXED in that world behind the chosen window,
  // and ONE camera (position E, orientation R = columns right / up / back) is sampled per q:
  //   · the CSS world is shown through it (W = T(E0)·Rcssᵀ·T(−E), E0 = the fixed CSS eye),
  //   · the deck.gl view matrix is V(q) = [R_relᵀ | −R_relᵀ e_rel] · V_fit, the same camera expressed
  //     relative to the fit camera (R_rel = R1ᵀR, e_rel = R1ᵀ(E − E1)/H_c; 1 view unit = H_c px).
  // Intrinsics are the fit camera's: f = (H_c/2)/tan(fovy/2) px, principal point = final canvas
  // centre — set on the resting chooser as perspective / perspective-origin (applyRestPerspective),
  // and equal to deck's projection over the final canvas. Nothing is scaled: the live viewer sits
  // in its final screen geometry under the world and is masked to the projected window.
  //   q = 0  : the rest camera (E0, frontal). The object is seen through the window from a higher
  //            elevation (START_PITCH_DEG above the fit view), its centre at the window's centre,
  //            backed off so its box fits START_FIT of the window.
  //   q = 1  : exactly the fit camera. (E1, R1) are DERIVED from the start view: the object's
  //            depth behind the plane is whatever the fit distance leaves (never hard-coded).
  //   path   : E0 → P (through the window's centre) → E1, two C¹ Hermite segments by arc fraction;
  //            orientation by a single axis–angle rotation, both monotone — no hump, no return.
  function finalCanvasRect() {
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (wrap) { const b = wrap.getBoundingClientRect(); if (b.width > 0 && b.height > 0) return { x: b.left, y: b.top, w: b.width, h: b.height, measured: true }; }
    const cs = getComputedStyle(document.documentElement);
    const x0 = px(cs.getPropertyValue("--tabstrip-width")) + px(cs.getPropertyValue("--sidebar-width"));
    const y0 = px(cs.getPropertyValue("--header-height"));
    return { x: x0, y: y0, w: Math.max(1, window.innerWidth - x0), h: Math.max(1, window.innerHeight - y0), measured: false };
  }
  function canonIntrinsics() {
    const cv = finalCanvasRect();
    return { canvas: cv, f: (cv.h / 2) / Math.tan((FOVY_DEG / 2) * Math.PI / 180), c: { x: cv.x + cv.w / 2, y: cv.y + cv.h / 2 } };
  }
  // The resting chooser is viewed through the same camera, so the entry starts exactly where the
  // chooser rests. Called when the chooser opens and on resize (app.js / below).
  function applyRestPerspective(opts) {
    const panels = document.querySelector("#view-chooser .chooser-panels");
    if (!panels) return null;
    const clear = () => { panels.style.perspective = ""; panels.style.perspectiveOrigin = ""; panels.style.removeProperty("--pt-center-shift"); };
    if (panels.classList.contains("has-atlas")) { clear(); return null; }
    const K = canonIntrinsics(), Rp = rectOf(panels);
    if (!(Rp.w > 0 && Rp.h > 0)) return null;
    // the view may still be sliding in (switchView's entrance moves it by a few px): the origin is
    // set for the resting layout, so that transform is taken out of the panels' position
    const view = panels.closest(".view");
    if (view) { const vr = view.getBoundingClientRect(); Rp.x -= vr.left; Rp.y -= vr.top; }
    // a layout without a real canvas (phone widths: the sidebar covers it) keeps the stylesheet's
    // perspective; the 3D entry then falls back to a plain crossfade (solveCanon sees the mismatch)
    if (K.canvas.w < 200 || K.canvas.h < 200 || K.c.x > window.innerWidth || K.c.y > window.innerHeight) { clear(); return null; }
    panels.style.perspective = K.f.toFixed(3) + "px";
    panels.style.perspectiveOrigin = `${(K.c.x - Rp.x).toFixed(3)}px ${(K.c.y - Rp.y).toFixed(3)}px`;
    centerShift(panels, Rp, !!(opts && opts.animate));
    return K;
  }
  // The perspective origin sits right of the middle, which would push the projected pair of cards
  // off-centre: a horizontal shift of both slots (--pt-center-shift, inside their transform) puts
  // the pair's projected box back at the viewport's centre. Measured on a hidden clone laid out
  // exactly like the panels (transitions off), so the END state of a selection toggle is used,
  // then set on the real panels: animated along with the toggle, or applied without motion.
  function centerShift(panels, Rp, animate) {
    const slots = panels.querySelectorAll(":scope > .chooser-slot");
    if (slots.length !== 2 || typeof panels.cloneNode !== "function") return;
    const clone = panels.cloneNode(true);
    stripIds(clone);
    clone.classList.add("pt-measure");
    clone.setAttribute("aria-hidden", "true");
    const host = document.createElement("div");
    Object.assign(host.style, { position: "fixed", left: Rp.x + "px", top: Rp.y + "px", width: Rp.w + "px", height: Rp.h + "px", visibility: "hidden", pointerEvents: "none", zIndex: "-1", overflow: "visible" });
    Object.assign(clone.style, { position: "absolute", inset: "0", margin: "0", width: "100%", height: "100%", maxWidth: "none", minHeight: "0" });
    host.appendChild(clone);
    document.body.appendChild(host);
    const target = window.innerWidth / 2;
    let shift = 0;
    try {
      for (let i = 0; i < 3; i++) {
        clone.style.setProperty("--pt-center-shift", shift.toFixed(2) + "px");
        // (the Atlas panel is in the DOM but display:none on a two-card chooser: its empty rect at 0,0
        //  must not count as the group's left edge)
        const bs = Array.from(clone.querySelectorAll(".chooser-panel")).map(rectOf).filter((b) => b.w > 0 && b.h > 0);
        if (!bs.length) break;
        const l = Math.min(...bs.map((b) => b.x)), rr = Math.max(...bs.map((b) => b.x + b.w));
        shift += target - (l + rr) / 2;
      }
    } finally { host.remove(); }
    if (!Number.isFinite(shift)) return;
    const prev = panels.style.getPropertyValue("--pt-center-shift");
    if (!animate) panels.classList.add("pt-no-transition");
    panels.style.setProperty("--pt-center-shift", shift.toFixed(2) + "px");
    if (!animate) { void panels.offsetWidth; panels.classList.remove("pt-no-transition"); }
  }
  const restFollow = () => {
    const ch = document.getElementById("view-chooser");
    if (ch && ch.classList.contains("active") && !run) applyRestPerspective();
  };
  window.addEventListener("resize", restFollow);
  // the panels' box also moves when the chooser's own content settles (captures decoding, the QC
  // summary mounting): the origin follows, to the sub-pixel
  if (typeof ResizeObserver !== "undefined") {
    const watch = () => { const p = document.querySelector("#view-chooser .chooser-panels"); if (p) new ResizeObserver(restFollow).observe(p); };
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watch); else watch();
  }

  let PortalView = null;
  function portalViewClass() {
    const d = window.deck;
    if (PortalView || !d || !d.Viewport || !d.OrbitView) return PortalView;
    // A view with explicit view / projection matrices on the SAME deck instance (deck.gl 9.0.36:
    // ViewportType is a getter, so the viewport class is swapped by subclassing OrbitView).
    class PortalViewport extends d.Viewport {
      constructor(p) { super(Object.assign({}, p, { viewMatrix: p.viewMatrix, projectionMatrix: p.projectionMatrix })); }
    }
    class PV extends d.OrbitView { get ViewportType() { return PortalViewport; } }
    PortalView = PV;
    return PV;
  }

  // `src`: where the fit camera comes from — the open viewer (its viewport), or, before it exists,
  // the live window's object: { vs, kind, range, canvas } — the same fit by construction, so the
  // flight can start at the click and the viewer joins it later with the same camera.
  function solveCanon(r, src = null) {
    const V = viewer(), d = window.deck;
    if (!r.canonMode || !d || !portalViewClass()) return null;
    if (!src && (!r.deck || !V || !V.deck)) return null;
    let vp = null, vs, two, rg;
    if (src) {
      vs = src.vs; two = src.kind === "2d"; rg = src.range;
      if (!vs || !(src.canvas && src.canvas.w > 0 && src.canvas.h > 0)) return null;
      vp = new d.OrbitView({ id: "pt-canon-src", orbitAxis: "Z" }).makeViewport({ width: src.canvas.w, height: src.canvas.h, viewState: vs });
    } else {
      try { vp = V.deck.getViewports()[0]; } catch (_) { return null; }
      if (!vp || !(vp.width > 0 && vp.height > 0)) return null;
      two = r.deck.kind === "2d"; vs = r.deck.vs; rg = V._dataRange ? V._dataRange() : null;
    }
    let Mx = null;
    if (two) {   // the 2D view as the top-down OrbitView with the data mirrored (orbit2d / mirrorAbout, see solveObject)
      vs = orbit2d(vs); Mx = mirrorAbout(vs.target);
      vp = new d.OrbitView({ id: "pt-canon-2d", orbitAxis: "Z" }).makeViewport({ width: vp.width, height: vp.height, viewState: vs });
    }
    if (!vp.viewMatrix || !vp.projectionMatrix) return null;
    const K = canonIntrinsics();
    const Hc = vp.height, fN = vp.focalDistance || vp.projectionMatrix[5] / 2;
    const fPx = vp.projectionMatrix[5] * Hc / 2;                 // deck's focal length in px
    if (Math.abs(fPx - r.D) > 1 || Math.abs(K.c.x - (r.Rp.x + r.po.x)) > 1 || Math.abs(K.c.y - (r.Rp.y + r.po.y)) > 1) {
      console.warn("[portal] canonical intrinsics mismatch", { fPx, D: r.D, c: K.c, po: r.po, Rp: r.Rp });
      return null;
    }
    const sel = r.slots[r.o.view];
    // the window as it is at q = 0, hover/focus lift included (the capture on the card moves with
    // the card, so the live object must sit where the LIFTED window's centre is at the gate)
    const lift = sel.lift ? { x: sel.lift.x, y: sel.lift.y } : { x: 0, y: 0 };
    const local = new DOMPoint(sel.a.x + lift.x - sel.Ox, sel.a.y + lift.y - sel.Oy, 0).matrixTransform(sel.M);
    const P = { x: sel.Lx + sel.Ox + local.x, y: sel.Ly + sel.Oy + local.y, z: local.z };      // window centre (container)
    const E0 = { x: r.po.x, y: r.po.y, z: r.D };
    const kP = r.D / (r.D - P.z);
    const Ps = { x: r.Rp.x + r.po.x + (P.x - r.po.x) * kP, y: r.Rp.y + r.po.y + (P.y - r.po.y) * kP };   // on screen
    const rx0 = two ? 90 - TILT2D_DEG : Math.min(85, (vs.rotationX || 0) + START_PITCH_DEG);
    const ref = new d.OrbitView({ id: "pt-canon-ref", orbitAxis: "Z" }).makeViewport({ width: vp.width, height: vp.height, viewState: Object.assign({}, vs, { rotationX: rx0 }) });
    const Vrot = Mx ? m4mul(Array.from(ref.viewMatrix), Mx) : Array.from(ref.viewMatrix);
    const Vfit = Mx ? m4mul(Array.from(vp.viewMatrix), Mx) : Array.from(vp.viewMatrix);
    const T = [vs.target[0], vs.target[1], vs.target[2] || 0];
    const corners = rg ? [0, 1].flatMap((i) => [0, 1].flatMap((j) => [0, 1].map((k) => [rg.x[i], rg.y[j], rg.z ? rg.z[k] : 0]))) : [T];
    const aperture = { x: sel.a.x - sel.pw / 2, y: sel.a.y - sel.ph / 2, w: sel.pw, h: sel.ph };
    const quad0 = quadOf(r, sel, 0, { x: aperture.x + lift.x, y: aperture.y + lift.y, w: aperture.w, h: aperture.h });
    // the live window (portalwindow.js) shows an object already placed — possibly turned with the
    // card by the gallery's orbit — and the flight must start from exactly that picture
    // (at rest the window's object IS this solve, to ~1e-4 px; its own V0 is taken only when the
    //  gallery is turned, where the object stands where the orbit carried it)
    const sv = r.win && r.win.obj && r.win.obj.V0 && r.win.obj.turned ? { V0: r.win.obj.V0, delta: r.win.obj.delta, deltaFit: r.win.obj.deltaFit, fromWindow: true }
                                                                    : solveStartView({ fPx, fN, c: K.c, Ps, quad: quad0, corners, Vrot });
    const { delta, V0 } = sv, hi = sv.deltaFit;
    // the rest camera's pose in the fit camera's frame: M0 = Vfit · V0⁻¹
    const V0inv = m4inv(V0);
    if (!V0inv) return null;
    const M0 = m4mul(Vfit, V0inv);
    const Rrel0 = m3({ x: M0[0], y: M0[1], z: M0[2] }, { x: M0[4], y: M0[5], z: M0[6] }, { x: M0[8], y: M0[9], z: M0[10] });
    const erel0 = { x: M0[12], y: M0[13], z: M0[14] };
    const R0 = m3({ x: 1, y: 0, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 });   // rest camera: right, up (= −y), back
    const R1 = m3mul(R0, m3t(Rrel0));                                                   // the fit camera, in the world
    const E1 = vsub(E0, vmul(m3mulv(R1, erel0), Hc));
    const aa = m3axisAngle(m3mul(m3t(R0), R1));                                          // camera 0 → camera 1
    // the object centre (on the line E0 → P, by construction) and the plane normal
    const tv = m4mulv(V0, [T[0], T[1], T[2], 1]);
    const O = vadd(E0, vmul(m3mulv(R0, { x: tv[0], y: tv[1], z: tv[2] }), Hc));
    // POSITION PATH: straight along that line to the window's centre P, then around the object
    // (direction turning from O→P to O→E1 with a smoothstep, distance shrinking linearly to the fit
    // distance): the distance to the object decreases strictly, the elevation falls monotonically,
    // and the final approach is a plain dolly.
    const dir0 = vnorm(vsub(P, O)), dir1 = vnorm(vsub(E1, O));
    const rho0 = vlen(vsub(P, O)), rho1 = vlen(vsub(E1, O));
    const tc = vcross(dir0, dir1), tsn = vlen(tc);
    const turn = { axis: tsn > 1e-9 ? vmul(tc, 1 / tsn) : { x: 1, y: 0, z: 0 }, angle: Math.atan2(tsn, vdot(dir0, dir1)) };
    const L1 = vlen(vsub(P, E0)), L2 = Math.hypot(rho0 - rho1, (rho0 + rho1) / 2 * turn.angle);
    const qCross = L1 / (L1 + L2);
    const n = (() => { const a = new DOMPoint(1, 0, 0, 0).matrixTransform(sel.M), b = new DOMPoint(0, 1, 0, 0).matrixTransform(sel.M); const nn = vnorm(vcross({ x: a.x, y: a.y, z: a.z }, { x: b.x, y: b.y, z: b.z })); return nn.z < 0 ? vmul(nn, -1) : nn; })();
    const depthBehindPlane = -vdot(vsub(O, P), n);
    return { K, Hc, fN, fPx, Vfit, V0, delta, rx0, P, Ps, E0, E1, R0, R1, aa, O, n, depthBehindPlane, qCross, L1, L2, dir0, dir1, rho0, rho1, turn, aperture,
             deltaFit: hi, proj: Array.from(vp.projectionMatrix), near: vp.near, far: vp.far, width: vp.width, height: vp.height };
  }
  // THE START VIEW (shared with the capture frame, see `capture` below): V0 = T(δ)·Vrot puts the
  // object centre at the window's centre Ps and backs off by Δ (view units) so that its box fits
  // START_FIT of the window quad and the window lies ≥ DEPTH_MIN fit distances in front of it
  // (|P − O| ≈ H_c·Δ / cos φ with E0, P, O collinear; a nearer window would force the end camera,
  // one fit distance from the object, beyond the window — and the approach to back off again).
  function solveStartView({ fPx, fN, c, Ps, quad, corners, Vrot }) {
    const qc = { x: quad.reduce((a, p) => a + p.x, 0) / 4, y: quad.reduce((a, p) => a + p.y, 0) / 4 };
    const shrunk = quad.map((p) => ({ x: qc.x + (p.x - qc.x) * START_FIT, y: qc.y + (p.y - qc.y) * START_FIT }));
    const deltaOf = (D) => { const dep = fN + D; return { x: (Ps.x - c.x) * dep / fPx, y: -(Ps.y - c.y) * dep / fPx, z: -D }; };
    const V0of = (D) => { const t = deltaOf(D); return m4mul(m4translate(t.x, t.y, t.z), Vrot); };
    const proj = (M, X) => { const p = m4mulv(M, [X[0], X[1], X[2], 1]); const w = -p[2]; return { x: c.x + fPx * p[0] / w, y: c.y - fPx * p[1] / w, w }; };
    const fits = (D) => { const M = V0of(D); return corners.every((X) => { const s = proj(M, X); return s.w > 0 && insideConvex(shrunk, s); }); };
    let lo = 0, hi = fN * 0.5;
    while (!fits(hi) && hi < fN * 64) hi *= 2;
    for (let i = 0; i < 44; i++) { const m = (lo + hi) / 2; if (fits(m)) hi = m; else lo = m; }
    const cosPhi = fPx / Math.hypot(fPx, Ps.x - c.x, Ps.y - c.y);
    const delta = Math.max(hi, DEPTH_MIN * fN * cosPhi);
    return { delta, deltaFit: hi, dl: deltaOf(delta), V0: V0of(delta) };
  }
  // the pointer's lean at the moment of the click (portalwindow.js), fading out over the first 30 %:
  // the deck camera starts from the leaned eye the window was drawn from (the CSS world's eye is
  // where it is: the frame is not leaned)
  const leanAt = (r, q) => { const l = r.win && r.win.lean; if (!l || (!l.x && !l.y)) return null; const f = 1 - smooth(q / 0.3); return f > 0 ? { x: l.x * f, y: l.y * f } : null; };
  function canonPose(r, q, forDeck = false) {
    const base = canonPoseRaw(r, q);
    if (!forDeck) return base;
    const L = leanAt(r, q);
    return L ? { E: vadd(base.E, { x: L.x, y: L.y, z: 0 }), R: base.R } : base;
  }
  function canonPoseRaw(r, q) {
    const g = r.canon;
    if (q >= 1 - 1e-9) return { E: g.E1, R: g.R1 };
    if (q <= 1e-9) return { E: g.E0, R: g.R0 };
    let E;
    if (q <= g.qCross) E = vadd(g.E0, vmul(vsub(g.P, g.E0), q / g.qCross));
    else {
      const u = (q - g.qCross) / (1 - g.qCross);
      const dir = g.turn.angle < 1e-9 ? g.dir0 : rotv(g.turn.axis, g.turn.angle * smooth(u), g.dir0);
      E = vadd(g.O, vmul(dir, lerp(g.rho0, g.rho1, u)));
    }
    const Rlin = m3mul(g.R0, m3rot(g.aa.axis, g.aa.angle * q));
    // ANCHORING: the object's centre crosses the screen on the straight line from the window's
    // centre (q = 0) to the canvas centre (q = 1). The linear rotation alone would let it swing
    // (the camera descends through the window before it has pitched up), so the orientation gets
    // the minimal correction that puts the centre on that line — identity at both ends.
    const s = { x: lerp(g.Ps.x, g.K.c.x, q), y: lerp(g.Ps.y, g.K.c.y, q) };
    const vt = vnorm({ x: (s.x - g.K.c.x) / g.fPx, y: -(s.y - g.K.c.y) / g.fPx, z: -1 });
    const dcam = vnorm(m3tmulv(Rlin, vsub(g.O, E)));
    const ax = vcross(vt, dcam), sn = vlen(ax), cs = vdot(vt, dcam);
    const R = sn < 1e-9 ? Rlin : m3mul(Rlin, m3rot(vmul(ax, 1 / sn), Math.atan2(sn, cs)));
    return { E, R };
  }
  function canonCamera(r, q) {
    const { E, R } = canonPose(r, q);
    const xc = R[0], yc = vmul(R[1], -1), zc = R[2];                     // right, DOWN, back (CSS y points down)
    const Rt = new DOMMatrix([xc.x, yc.x, zc.x, 0, xc.y, yc.y, zc.y, 0, xc.z, yc.z, zc.z, 0, 0, 0, 0, 1]);
    return new DOMMatrix().translate(r.canon.E0.x, r.canon.E0.y, r.canon.E0.z).multiply(Rt).translate(-E.x, -E.y, -E.z);
  }
  function canonDeckView(r, q) {
    const g = r.canon, { E, R } = canonPose(r, q, true);
    const Rrel = m3mul(m3t(g.R1), R);                                     // camera q in the fit frame
    const e = vmul(m3tmulv(g.R1, vsub(E, g.E1)), 1 / g.Hc);
    const Rt = m3t(Rrel), t = vmul(m3mulv(Rt, e), -1);
    const M = [Rt[0].x, Rt[0].y, Rt[0].z, 0, Rt[1].x, Rt[1].y, Rt[1].z, 0, Rt[2].x, Rt[2].y, Rt[2].z, 0, t.x, t.y, t.z, 1];
    return m4mul(M, g.Vfit);
  }
  // Data point → screen (viewport px) through the canonical camera, by the CSS pinhole (NOT deck):
  // used by the projection tests against deck's own viewport.project().
  function canonProject(r, q, X) {
    const g = r.canon, { E, R } = canonPose(r, q, true), L = leanAt(r, q) || { x: 0, y: 0 };
    const pv = m4mulv(g.Vfit, [X[0], X[1], X[2] || 0, 1]);
    const Xw = vadd(g.E1, vmul(m3mulv(g.R1, { x: pv[0], y: pv[1], z: pv[2] }), g.Hc));
    const pc = m3tmulv(R, vsub(Xw, E));
    const depth = -pc.z;
    return { x: g.K.c.x + L.x + g.fPx * pc.x / depth, y: g.K.c.y + L.y - g.fPx * pc.y / depth, depth };
  }
  // deck's projection with the principal point shifted by the lean (NDC: +x right, +y up)
  function canonProjection(r, q) {
    const g = r.canon, L = leanAt(r, q);
    if (!L) return g.proj;
    const P = g.proj.slice();
    P[8] += -2 * L.x / g.width; P[9] += 2 * L.y / g.height;
    return P;
  }
  // The projected window at q, with near-plane handling: `through` once the camera reaches the
  // plane, `covers` once the quad contains the whole viewport — in both cases no mask is needed.
  function apertureQuad(r, q) {
    const sel = r.slots[r.o.view], a = r.canon.aperture;
    // the card's hover/focus lift (eased out over the first 30 %, see liftAt) moves the window too
    const lf = sel.lift ? 1 - smooth(q / 0.3) : 0;
    const rect = { x: a.x + (sel.lift ? sel.lift.x * lf : 0), y: a.y + (sel.lift ? sel.lift.y * lf : 0), w: a.w, h: a.h };
    const Wm = worldMatrix(sel, cameraAt(r, q));
    const pts = [[rect.x, rect.y], [rect.x + rect.w, rect.y], [rect.x + rect.w, rect.y + rect.h], [rect.x, rect.y + rect.h]];
    const quad = [];
    for (const [x, y] of pts) {
      const p = new DOMPoint(x - sel.Ox, y - sel.Oy, 0).matrixTransform(Wm);
      const X = sel.Lx + sel.Ox + p.x, Y = sel.Ly + sel.Oy + p.y, depth = r.D - p.z;
      if (depth < 0.02 * r.D) return { quad: null, through: true, covers: true };
      const k = r.D / depth;
      quad.push({ x: r.Rp.x + r.po.x + (X - r.po.x) * k, y: r.Rp.y + r.po.y + (Y - r.po.y) * k });
    }
    const Vw = window.innerWidth, Vh = window.innerHeight;
    const covers = [[0, 0], [Vw, 0], [Vw, Vh], [0, Vh]].every(([x, y]) => insideConvex(quad, { x, y }));
    return { quad, through: false, covers };
  }
  function applyMask(r, q) {
    if (!r.canon || !r.live) return;
    let m = r.maskDropped ? { quad: null, through: !!r.maskThrough, covers: true } : apertureQuad(r, q);
    let quad = m.quad;
    if (quad && !m.covers && q > MASK_OPEN[0]) {
      // a layout whose window never swallows the viewport (very narrow canvases): the mask opens to
      // the screen's corners over MASK_OPEN, so the arrival is never clipped
      const t = smooth((q - MASK_OPEN[0]) / (MASK_OPEN[1] - MASK_OPEN[0]));
      const Vw = window.innerWidth, Vh = window.innerHeight, corner = [[0, 0], [Vw, 0], [Vw, Vh], [0, Vh]];
      quad = quad.map((p, i) => ({ x: lerp(p.x, corner[i][0], t), y: lerp(p.y, corner[i][1], t) }));
      if (t >= 1) m = { quad: null, through: false, covers: true };
    }
    const drop = m.through || m.covers;
    if (drop && !r.maskDropped) { r.maskDropped = true; r.maskThrough = !!m.through; }   // latched: never re-applied
    const masked = !drop && config.mask !== false;
    r.live.el.style.clipPath = masked ? `polygon(${quad.map((p) => `${p.x.toFixed(2)}px ${p.y.toFixed(2)}px`).join(", ")})` : "none";
    // once the window fills the screen the world has done its job (its frame is outside the
    // viewport, the other card behind the window): hidden, so the camera never passes through it
    r.world.style.visibility = drop ? "hidden" : "";
    r.masked = masked;
    r.maskQuad = masked ? quad : null;
  }
  // The viewer's chrome is not part of the scene — it is the ROOM's walls. The Spatial window's
  // room (chooserstage.js, portalwings.js) has the sidebar as its left wall, hinged on the window's
  // left edge and slanted into the room, and the header as its ceiling. In flight the real sidebar
  // and header stand exactly where those walls are seen (the same corners through the same camera,
  // so the capture → live crossfade shows one wall), then fold flat into their own places — each
  // over the stretch in which the window's edge it hinges on passes the screen's edge, so the hinge
  // arrives where the flat element's edge is. The HUD fades in last. Without walls (no live window)
  // the header slides down and the sidebar in from the left (1.02 → 1). Transform/opacity only.
  const win01 = (q, w) => smooth((q - w[0]) / (w[1] - w[0]));
  const slideStyles = (q) => ({
    header: `translateY(${(-(1 - win01(q, UI_IN.header)) * 100).toFixed(3)}%)`,
    sidebar: `translateX(${(-(1 - win01(q, UI_IN.sidebar)) * 100).toFixed(3)}%) scale(${(1.02 - 0.02 * win01(q, UI_IN.sidebar)).toFixed(4)})`,
  });
  // the clone's wall layers (roomsOf) the real header / sidebar correspond to, or null
  function wingsOf(r) {
    const rooms = roomsOf(r);
    const w = { header: rooms.find((rm) => rm.role === "top") || null, sidebar: rooms.find((rm) => rm.role === "side") || null };
    return w.header || w.sidebar ? w : null;
  }
  // The screen quad of a wall's UI region at q (null once it has reached the eye).
  function wingQuad(r, rm, q) {
    const sl = rm.slot, lf = sl.lift ? 1 - smooth(q / 0.3) : 0;
    const lx = sl.lift ? sl.lift.x * lf : 0, ly = sl.lift ? sl.lift.y * lf : 0;   // (the lift, as roomStyleAt applies it)
    const Wm = new DOMMatrix().translate(sl.Lx + sl.Ox, sl.Ly + sl.Oy).multiply(worldMatrix(sl, cameraAt(r, q))).translate(lx - sl.Ox, ly - sl.Oy);
    return projectLayer(rm.ui || rm.corners, Wm, { D: r.D, po: r.po, Rp: r.Rp });
  }
  // The fold runs from the moment the live view has fully replaced the capture (the real walls then
  // stand exactly where the clone's are) to the moment the window's projected box holds the whole
  // viewport (bisection), at least FOLD_MIN long. Until then the window's frame clips the live
  // view, so a wall folds INSIDE the window's box: its hinge stays on the frame's edge and the box
  // grows out past the screen's edges as the camera arrives — nothing is ever cut by the frame, and
  // the flat element is reached continuously (the box no longer binds once it holds the viewport).
  function foldWindows(r) {
    const q0 = 0;                                    // from the click: the clone's walls fold with the real UI (one picture through the crossfade)
    const Vw = window.innerWidth, Vh = window.innerHeight, corners = [[0, 0], [Vw, 0], [Vw, Vh], [0, Vh]];
    const at = (q) => { const quad = windowQuadRun(r, q, null); return !quad || corners.every(([x, y]) => insideConvex(quad, { x, y })); };
    let lo = q0, hi = 1;
    if (at(lo)) hi = lo; else for (let i = 0; i < 24; i++) { const m = (lo + hi) / 2; if (at(m)) hi = m; else lo = m; }
    const f = [q0, Math.min(FOLD_END_MAX, Math.max(q0 + FOLD_MIN, hi))];
    return { sidebar: f, header: f, covers: hi };
  }
  const foldOf = (r) => { if (!r.ui.fold) r.ui.fold = foldWindows(r); return r.ui.fold; };
  // The window's screen quad at q, in which the folding walls are kept (a point is pushed inside
  // its four edges): released as the mask opens (MASK_OPEN, a window that never swallows the
  // viewport), none once the camera is through the window's plane.
  function foldBounds(r, q) {
    const quad = windowQuadRun(r, q, null);
    if (!quad) return null;
    const t = win01(q, MASK_OPEN);
    const along = (A, B, v, byX) => { const d = byX ? B.x - A.x : B.y - A.y; if (Math.abs(d) < 1e-6) return byX ? A.y : A.x; const u = ((byX ? v - A.x : v - A.y)) / d; return byX ? A.y + (B.y - A.y) * u : A.x + (B.x - A.x) * u; };
    return (p) => {
      let x = p.x, y = p.y;
      for (let i = 0; i < 3; i++) {   // (the edges are slanted: a point past a corner needs both clamps again)
        x = Math.min(along(quad[1], quad[2], y, false), Math.max(along(quad[0], quad[3], y, false), x));   // between the left and right edges at this height
        y = Math.min(along(quad[3], quad[2], x, true), Math.max(along(quad[0], quad[1], x, true), y));     // under the top edge, above the bottom edge
      }
      return { x: lerp(x, p.x, t), y: lerp(y, p.y, t) };
    };
  }
  // The screen quad a folding wall's UI region occupies at q (null without walls or past the eye):
  // the wall as seen through the camera, opened toward the element's own flat box over the fold,
  // kept inside the window's quad. Shared by the real header / sidebar (uiStyles) and the clone's
  // wall layers (roomStyleAt), so both show one and the same wall through the crossfade.
  function foldQuad(r, role, q, bounds) {
    const u = r.ui && r.ui[role], rm = r.ui && r.ui.wings && r.ui.wings[role];
    if (!u || !u.box || !rm) return null;
    const w = foldOf(r)[role], s = smooth((q - w[0]) / (w[1] - w[0]));
    let scr = wingQuad(r, rm, q);
    if (scr) rm.lastQuad = scr; else scr = rm.lastQuad;
    if (!scr) return null;
    const bd = bounds !== undefined ? bounds : foldBounds(r, q), keep = bd || ((p) => p);
    const b = u.box, flat = [{ x: b.x, y: b.y }, { x: b.x + b.w, y: b.y }, { x: b.x + b.w, y: b.y + b.h }, { x: b.x, y: b.y + b.h }];   // the element's own place
    const dst = new Array(4);
    if (role === "sidebar") {
      // each row: the hinge corner (on the frame's left edge) and the far corner, which opens out
      // from the hinge — from the wall's seen width to the sidebar's own
      for (const [h, f] of [[0, 1], [3, 2]]) {
        const hp = keep({ x: lerp(scr[h].x, flat[h].x, s), y: lerp(scr[h].y, flat[h].y, s) });
        dst[h] = hp;
        dst[f] = keep({ x: hp.x + lerp(scr[f].x - scr[h].x, flat[f].x - flat[h].x, s), y: lerp(scr[f].y, flat[f].y, s) });
      }
      // the sidebar sits under the header, never behind it: its top edge follows the ceiling's far edge
      const ceiling = foldQuad(r, "header", q, bd);
      if (ceiling) for (const i of [0, 1]) { const A = ceiling.dst[3], B = ceiling.dst[2], u2 = Math.abs(B.x - A.x) < 1e-6 ? 0 : (dst[i].x - A.x) / (B.x - A.x); dst[i] = { x: dst[i].x, y: Math.max(dst[i].y, A.y + (B.y - A.y) * u2) }; }
    } else {
      // each column: the hinge corner (on the frame's top edge) and the far corner below it
      for (const [h, f] of [[0, 3], [1, 2]]) {
        const hp = keep({ x: lerp(scr[h].x, flat[h].x, s), y: lerp(scr[h].y, flat[h].y, s) });
        dst[h] = hp;
        dst[f] = keep({ x: lerp(scr[f].x, flat[f].x, s), y: hp.y + lerp(scr[f].y - scr[h].y, flat[f].y - flat[h].y, s) });
      }
    }
    return { dst, s, box: b };
  }
  function uiStyles(r, q) {
    const st = { hud: win01(q, UI_IN.hud).toFixed(4) };
    const wings = r.ui ? r.ui.wings : null, slide = slideStyles(q);
    let bounds;
    for (const role of ["header", "sidebar"]) {
      const u = r.ui && r.ui[role], rm = wings && wings[role];
      if (!u) continue;
      if (!rm || !u.box) { st[role] = slide[role]; continue; }
      if (bounds === undefined) bounds = foldBounds(r, q);
      const fq = foldQuad(r, role, q, bounds);
      if (!fq) { st[role] = "none"; continue; }
      const b = fq.box, local = fq.dst.map((p) => ({ x: p.x - b.x, y: p.y - b.y }));
      const isFlat = local.every((p, i) => Math.abs(p.x - (i === 1 || i === 2 ? b.w : 0)) < 0.01 && Math.abs(p.y - (i >= 2 ? b.h : 0)) < 0.01);
      st[role] = isFlat ? "none" : (matrix3dFor(local, b.w, b.h) || "none");
    }
    return st;
  }
  // Header and sidebar move by inline transforms (compositor keyframes). The HUD — every overlay in
  // the canvas wrap — is faded through ONE custom property on the view (`--pt-hud`, see the
  // `.pt-canon` rule in style.css): the viewer's own show/hide code writes inline opacity on those
  // overlays while it initialises, so an inline value here would not survive.
  function collectUi(r, view) {
    const header = view.querySelector(":scope > .viewer-header");
    const sidebar = view.querySelector("#viewer-sidebar");
    const wings = wingsOf(r);
    const keep = (n, role) => {
      const k = { el: n, transform: n.style.transform, origin: n.style.transformOrigin, position: n.style.position, zIndex: n.style.zIndex, box: null };
      n.style.transform = "none";
      const b = n.getBoundingClientRect();                       // its own box in the final layout (the view is full-screen already)
      if (b.width > 0 && b.height > 0) k.box = { x: b.left, y: b.top, w: b.width, h: b.height };
      else {                                                     // not laid out yet (display:none until the view is active): the final layout from the tokens
        const cs = getComputedStyle(document.documentElement), hh = px(cs.getPropertyValue("--header-height")) || 54;
        const sw = (px(cs.getPropertyValue("--tabstrip-width")) || 56) + (px(cs.getPropertyValue("--sidebar-width")) || 340);
        k.box = role === "header" ? { x: 0, y: 0, w: window.innerWidth, h: hh } : { x: 0, y: hh, w: sw, h: window.innerHeight - hh };
      }
      return k;
    };
    view.classList.add("pt-canon");
    const hd = header ? keep(header, "header") : null, sb = sidebar ? keep(sidebar, "sidebar") : null;
    if (hd) header.style.transformOrigin = wings ? "0 0" : "";
    if (sb) sidebar.style.transformOrigin = wings ? "0 0" : "100% 50%";    // the slide-in's 1.02 → 1 scale must not poke past its own right edge
    // stacking: the folding walls paint over the canvas stage (a later sibling), the ceiling over the wall's top band
    if (sb && wings) { sidebar.style.position = "relative"; sidebar.style.zIndex = "2"; }
    if (hd && wings) { header.style.position = "relative"; header.style.zIndex = "3"; }
    return { view, header: hd, sidebar: sb, hud: [], wings, fold: null, foldKey: null };
  }
  function applyUi(r, q) {
    if (!r.ui) return;
    const st = uiStyles(r, q);
    if (r.ui.header) r.ui.header.el.style.transform = st.header;
    if (r.ui.sidebar) r.ui.sidebar.el.style.transform = st.sidebar;
    r.ui.view.style.setProperty("--pt-hud", st.hud);
  }
  function restoreUi(r) {
    if (!r.ui) return;
    for (const role of ["header", "sidebar"]) { const u = r.ui[role]; if (!u) continue; u.el.style.transform = u.transform; u.el.style.transformOrigin = u.origin; u.el.style.position = u.position; u.el.style.zIndex = u.zIndex; }
    r.ui.view.classList.remove("pt-canon");
    r.ui.view.style.removeProperty("--pt-hud");
    r.ui = null;
  }
  // The viewer's own background (--bg-primary) differs from the canvas's elevated black: after the
  // mask has gone, the header band and the strip the sidebar will slide into would show as a
  // different shade next to the canvas. The view therefore wears the canvas's background, with
  // its radial lift re-centred on the canvas so the two are one surface (inline; restoreLive drops it).
  function matchCanvasBackground(view) {
    const wrap = view.querySelector("#viewer-canvas-wrap");
    if (!wrap) return;
    const cs = getComputedStyle(wrap), cv = wrap.getBoundingClientRect(), vr = view.getBoundingClientRect();
    const m = /^radial-gradient\(\s*([\d.]+)%\s+([\d.]+)%\s+at\s+([\d.]+)%\s+([\d.]+)%\s*,(.*)\)$/s.exec(cs.backgroundImage || "");
    if (m && cv.width > 0) {
      const rx = cv.width * px(m[1]) / 100, ry = cv.height * px(m[2]) / 100;
      const cx = cv.left - vr.left + cv.width * px(m[3]) / 100, cy = cv.top - vr.top + cv.height * px(m[4]) / 100;
      view.style.background = `radial-gradient(${rx.toFixed(1)}px ${ry.toFixed(1)}px at ${cx.toFixed(1)}px ${cy.toFixed(1)}px,${m[5]}) ${cs.backgroundColor}`;
    } else {
      view.style.background = cs.backgroundColor;
    }
  }
  // The live viewer in its FINAL screen geometry, fixed under… no: ABOVE the world (so its own
  // window is simply the mask; the frame around the window is outside it), invisible until the
  // gate shows it, pointer-inert, masked to the window. Put back by restoreLive().
  function mountLiveCanon(r) {
    const view = r.o.targetView && r.o.targetView();
    if (!view) return false;
    const sel = r.slots[r.o.view];
    const Vw = window.innerWidth, Vh = window.innerHeight;
    r.live = { el: view, parent: view.parentNode, next: view.nextSibling, style: view.getAttribute("style") };
    r.cl = Math.min(sel.pw / Vw, sel.ph / Vh);
    const z = px(getComputedStyle(document.documentElement).getPropertyValue("--z-modal")) || 100;
    Object.assign(view.style, {
      position: "fixed", left: "0px", top: "0px", width: Vw + "px", height: Vh + "px", margin: "0",
      opacity: "0", pointerEvents: "none", zIndex: String(z + 55), clipPath: "polygon(0px 0px, 0px 0px, 0px 0px, 0px 0px)",
    });
    document.body.appendChild(view);
    r.liveImg = null;                       // the capture stays put: the live view paints over it inside the window
    r.ui = null;                            // collected once the target is open (its DOM is static; see seg2)
    return true;
  }
  // The live QC page for the sign landing: fixed over the whole viewport above the world, unmasked
  // (the frame is out of sight when it shows), invisible until the camera has landed.
  function mountLiveSign(r) {
    const view = r.o.targetView && r.o.targetView();
    if (!view) return false;
    const Vw = window.innerWidth, Vh = window.innerHeight;
    r.live = { el: view, parent: view.parentNode, next: view.nextSibling, style: view.getAttribute("style") };
    const z = px(getComputedStyle(document.documentElement).getPropertyValue("--z-modal")) || 100;
    Object.assign(view.style, { position: "fixed", left: "0px", top: "0px", width: Vw + "px", height: Vh + "px", margin: "0", opacity: "0", pointerEvents: "none", zIndex: String(z + 55), transformOrigin: "0 0" });
    document.body.appendChild(view);
    r.liveImg = null; r.liveRoom = null; r.ui = null;
    return true;
  }
  // Bounded perspective point sizes while the camera is far from the object (viewer.js PVPortalSize).
  function portalSize(strength, redraw = true) {
    const V = viewer();
    if (!V) return;
    V._portalSize = strength > 0 ? { strength, minPx: SIZE_MIN_PX } : null;
    if (redraw && V.deck) { try { V.deck.redraw("portal-size"); } catch (_) { /* no frame yet */ } }
  }
  const sizeStrengthAt = (q) => 1 - smooth((q - SIZE_Q0) / (1 - SIZE_Q0));     // 1 … then withdrawn, exactly 0 at q = 1
  // An aborted flight may leave the floor in force: continuous return over SIZE_FADE_MS.
  let sizeFadeSeq = 0;
  function fadePortalSize() {
    const V = viewer(), seq = ++sizeFadeSeq, t0 = performance.now();
    const s0 = (V && V._portalSize && V._portalSize.strength) || 0;
    if (s0 <= 0) { if (V) V._portalSize = null; return; }
    const tick = (t) => {
      if (seq !== sizeFadeSeq) return;
      const k = s0 * (1 - clamp01((t - t0) / SIZE_FADE_MS));
      portalSize(k);
      if (k > 0) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ---- static render / playback -------------------------------------------------------
  // The QC room's layers in the clone (chooserstage.js built them on the real card; cloned DOM, with
  // their rest corners re-read by index): per q, each layer is seen through the moving window.
  function roomsOf(r) {
    if (r.rooms) return r.rooms;
    r.rooms = [];
    const cs = typeof CHOOSERSTAGE !== "undefined" ? CHOOSERSTAGE : null;
    if (!cs || !r.slots) return r.rooms;
    for (const view of ["qc", "spatial"]) {
      const sl = r.slots[view], layers = sl && sl.prev ? Array.from(sl.prev.querySelectorAll(".pt-room-layer")) : [];
      const corners = layers.length ? cs.roomCorners(view) : null;
      if (!corners || corners.length !== layers.length) continue;
      layers.forEach((el, i) => {
        const rm = { el, slot: sl, corners: corners[i].corners || corners[i], W: corners[i].W || sl.pw, H: corners[i].H || sl.ph, role: corners[i].role || null, ui: corners[i].ui || null, uiRect: corners[i].uiRect || null, lastQuad: null };
        // the sign the camera lands on: a scrolled page rolls back to its top on the way
        if (r.sign && view === "qc" && rm.role === "sign" && Math.abs(r.sign.info.scroll) > 0.5) {
          const s0 = r.sign.info.scroll;
          rm.cornersAt = (q) => { const c = cs.roomCorners("qc", { scroll: s0 * (1 - smooth(q)) }); return c && c[i] ? c[i].corners : rm.corners; };
        }
        r.rooms.push(rm);
      });
    }
    return r.rooms;
  }
  function roomStyleAt(r, rm, q) {
    const sl = rm.slot, lf = sl.lift ? 1 - smooth(q / 0.3) : 0;
    const x0 = sl.a.x - sl.pw / 2 + (sl.lift ? sl.lift.x * lf : 0), y0 = sl.a.y - sl.ph / 2 + (sl.lift ? sl.lift.y * lf : 0);
    // the full slot-local → container map (worldMatrix() is the slot's replacement transform, about its origin);
    // the card's lift (eased out) carries the room with the frame, as chooserstage.js does at rest
    const Wm = new DOMMatrix().translate(sl.Lx + sl.Ox, sl.Ly + sl.Oy).multiply(worldMatrix(sl, cameraAt(r, q))).translate(x0 - (sl.a.x - sl.pw / 2) - sl.Ox, y0 - (sl.a.y - sl.ph / 2) - sl.Oy);
    const quad = quadOf(r, sl, q, { x: x0, y: y0, w: sl.pw, h: sl.ph });
    if (quad.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) return null;
    const pm = planeMap(quad, sl.pw, sl.ph);
    if (!pm) return null;
    const W = rm.W || sl.pw, H = rm.H || sl.ph;
    // a wall of the Spatial room folds in the clone exactly as the real header / sidebar does
    // (foldQuad): the layer's UI region goes onto the fold's screen quad, mapped into the window's
    // plane; the rest of the layer (the band under the ceiling) follows the same homography
    if (r.ui && r.ui.wings && (rm.role === "side" || rm.role === "top") && rm.uiRect) {
      const fq = foldQuad(r, rm.role === "side" ? "sidebar" : "header", q);
      if (fq && fq.s > 0) {
        const plane = fq.dst.map((p) => { const w = pm.Hs[6] * p.x + pm.Hs[7] * p.y + pm.Hs[8]; return { x: (pm.Hs[0] * p.x + pm.Hs[1] * p.y + pm.Hs[2]) / w, y: (pm.Hs[3] * p.x + pm.Hs[4] * p.y + pm.Hs[5]) / w }; });
        const u = rm.uiRect, sub = [{ x: u.x0, y: u.y0 }, { x: u.x1, y: u.y0 }, { x: u.x1, y: u.y1 }, { x: u.x0, y: u.y1 }];
        const h = homography(sub, plane);
        if (h) {
          const full = imageCorners(W, H).map((p) => { const w = h[6] * p.x + h[7] * p.y + h[8]; return { x: (h[0] * p.x + h[1] * p.y + h[2]) / w, y: (h[3] * p.x + h[4] * p.y + h[5]) / w }; });
          return matrix3dFor(full, W, H);
        }
      }
    }
    return roomLayerStyle(rm.cornersAt ? rm.cornersAt(q) : rm.corners, Wm, { D: r.D, po: r.po, Rp: r.Rp }, pm.Hs, W, H);
  }
  function applyRooms(r, q) { for (const rm of roomsOf(r)) { const st = roomStyleAt(r, rm, q); if (st) rm.el.style.transform = st; } }

  function render(r, q) {
    r.q = q;
    const st = slotStyles(r, q);
    r.slots.qc.el.style.transform = st.qc;
    r.slots.spatial.el.style.transform = st.spatial;
    for (const sl of [r.slots.qc, r.slots.spatial]) if (sl.lift) sl.btn.style.transform = liftAt(sl, q);
    for (const n of r.fades) n.style.opacity = String(1 - smooth(q / 0.4));
    if (r.blend && r.live) { r.live.el.style.opacity = String(blendAt(r, q)); for (const n of [r.liveImg, r.liveRoom]) if (n) n.style.opacity = String(1 - blendAt(r, q)); }
    applyRooms(r, q);
    applySign(r, q);
    if (r.canon) { applyUi(r, q); applyMask(r, q); }
  }
  // Capture → live inside the window, driven by the SAME progress as the camera (3D gated path).
  const blendAt = (r, q) => smooth((q - r.blend.q0) / (r.blend.q1 - r.blend.q0));
  // The ride is driven per frame from one clock that counts at most PLAY_MAX_DT per frame: when the
  // main thread is busy (the real view digesting its first frame) the ride PAUSES — the picture is
  // whole in every frame it draws (frame, walls, cells, the deck camera: all from the same q) — and
  // goes on from where it stopped; nothing jumps ahead of anything. (Compositor keyframes would
  // run on while the cells, drawn per frame, stand still.)
  const PLAY_MAX_DT = 50;
  function stopAnims(r) {
    if (r.playRaf) cancelAnimationFrame(r.playRaf);
    r.playRaf = 0; r.playId = (r.playId || 0) + 1; r.playFinish = null;
    const end = r.playEnd; r.playEnd = null;
    if (end) end(false);
    if (r.anims && r.anims.length) { for (const a of r.anims) { try { a.cancel(); } catch (_) { /* gone */ } } }
    r.anims = [];
  }
  function qNow(r) { return r.q; }
  function play(r, t0, t1, ms) {
    stopAnims(r);
    const id = r.playId;
    r.seg = { t0, t1, ms };
    render(r, qOfT(r, t0));
    return new Promise((resolve) => {
      let acc = 0, last = performance.now();
      const finish = (ran) => { if (r.playId !== id) return; r.playRaf = 0; r.playEnd = null; r.playFinish = null; r.playId++; resolve(ran); };
      r.playEnd = resolve;                                        // (a later play / finish lets this one go: false)
      r.playFinish = () => { if (r.playId !== id) return; r.q = qOfT(r, t1); render(r, r.q); finish(true); };   // (the page is hidden: land at once)
      const tick = (now) => {
        if (r.playId !== id || r.done) return;
        acc += Math.min(config.playMaxDt || PLAY_MAX_DT, Math.max(0, now - last)); last = now;
        const f = ms > 0 ? clamp01(acc / ms) : 1;
        r.q = qOfT(r, lerp(t0, t1, f));
        render(r, r.q);
        if (r.deck) applyDeck(r, r.q); if (r.tilt) applyTilt(r, r.q);   // (one frame, one q: the view's camera with the world)
        if (f >= 1) { finish(true); return; }
        r.playRaf = requestAnimationFrame(tick);
      };
      r.playRaf = requestAnimationFrame(tick);
    });
  }

  // VIEWER is a top-level const (a global lexical binding, not a window property).
  const viewer = () => (typeof VIEWER !== "undefined" ? VIEWER : null);

  // THE deck.gl CAMERA (3D datasets only; null for 2D / QC). deck's OrbitView is a camera that
  // always looks at `target`; its position is target + spherical(rotationX, rotationOrbit) at a
  // distance set by zoom (distance = f·H / 2^zoom, f from the field of view). So a free camera
  // path is expressed by moving the TARGET (the look-at) and the POSITION on separate paths and
  // converting each sample back into {target, zoom, rotationX, rotationOrbit}.
  //   position: climbs (+Z, the orbit axis) and hangs back a little, early  (riseProfile)
  //   look-at:  travels deeper into the scene along the view direction and sinks, later (diveProfile)
  // Both start and end EXACTLY on the normal fit camera: the capture seen before the live view
  // appears and the full view after the hand-off are that camera, so there is no jump at either
  // end. rotationOrbit is never driven on its own — the whole move lies in the vertical plane of
  // the view direction, so the cells are not spun on a turntable. The cell geometry is untouched:
  // only the view state changes.
  function deckBase(r) {
    const V = viewer();
    // 2D through the canonical camera: the flight ends on the 2D view's own state (no rig)
    if (r.o.canon && V && !V.view3D && V.deck && V.viewState) return { vs: Object.assign({}, V.viewState), kind: "2d" };
    if (!r.o.swoop || !V || !V.view3D || !V.deck || !V.viewState) return null;
    let vp; try { vp = V.deck.getViewports()[0]; } catch (_) { return null; }
    if (!vp || !vp.cameraPosition) return null;
    const vs = Object.assign({}, V.viewState);
    const T = { x: vs.target[0], y: vs.target[1], z: vs.target[2] || 0 };
    const E = { x: vp.cameraPosition[0], y: vp.cameraPosition[1], z: vp.cameraPosition[2] };
    const dist = vlen(vsub(E, T));
    const rg = V._dataRange ? V._dataRange() : null;
    const extent = rg ? Math.max(rg.x[1] - rg.x[0], rg.y[1] - rg.y[0], (rg.z ? rg.z[1] - rg.z[0] : 0)) || dist : dist;
    const look = vnorm(vsub(T, E));
    const h = vnorm({ x: look.x, y: look.y, z: 0 });
    return { vs, T, E, dist, fH: dist * Math.pow(2, vs.zoom || 0), extent, look, h };
  }
  function deckPose(r, q) {
    const b = r.deck, k = rig().deck;
    const rs = riseProfile(q), dv = diveProfile(q), R = b.extent;
    const E = vadd(b.E, vadd({ x: 0, y: 0, z: k.up * R * rs }, vmul(b.h, -k.back * R * rs)));
    const L = vadd(b.T, vadd(vmul(b.look, k.deep * R * dv), { x: 0, y: 0, z: -k.down * R * dv }));
    const d = vsub(E, L), dist = vlen(d);
    return {
      E, L, dist,
      viewState: Object.assign({}, b.vs, {
        target: [L.x, L.y, L.z],
        zoom: Math.log2(b.fH / dist),
        rotationX: (Math.asin(d.z / dist) * 180) / Math.PI,
        rotationOrbit: (Math.atan2(-d.x, -d.y) * 180) / Math.PI,
      }),
    };
  }
  function applyDeck(r, q) {
    const V = viewer();
    if (!r.deck || !V || !V.deck) return;
    if (r.canon) {
      const d = window.deck, g = r.canon;
      if (q >= 1 - 1e-9) {
        // exactly the fit camera, on the ordinary view, plain pixel sizes (the controller comes back in unlockDeck)
        V.viewState = Object.assign({}, r.deck.vs);
        portalSize(0, false);
        V.deck.setProps({ views: [ordinaryView(r)], initialViewState: V.viewState });
        r.canonViewSet = false;
      } else {
        const PV = portalViewClass();
        portalSize(sizeStrengthAt(q), false);
        V.deck.setProps({ views: [new PV({ id: r.deck.kind === "2d" ? "2d" : "3d", controller: false, orbitAxis: "Z", viewMatrix: canonDeckView(r, q), projectionMatrix: canonProjection(r, q), focalDistance: g.fN, near: g.near, far: g.far })] });
        r.canonViewSet = true;
      }
      return;
    }
    V.viewState = q >= 1 - 1e-9 || q <= Q_HOLD + 1e-9 ? Object.assign({}, r.deck.vs) : deckPose(r, q).viewState;
    V.deck.setProps({ initialViewState: V.viewState });
  }
  // The viewer's own view for the dataset's kind (the controller comes back in unlockDeck)
  const ordinaryView = (r) => (r.deck && r.deck.kind === "2d" ? new window.deck.OrthographicView({ id: "2d", controller: false, flipY: true }) : new window.deck.OrbitView({ id: "3d", controller: false, orbitAxis: "Z" }));
  // The transition owns the camera: deck's own controller (wheel / drag) and any camera spring are
  // off until finish() restores them.
  function lockDeck(r) {
    const V = viewer();
    if (!(r.deck || r.tilt) || !V || r.deckLocked) return;
    r.deckLocked = true;
    if (window.PVMotion && PVMotion._camTween) { PVMotion._camTween.kill(); PVMotion._camTween = null; }
    if (typeof V._setCameraInteractive === "function") V._setCameraInteractive(false);
  }
  function unlockDeck(r) {
    const V = viewer();
    if (!r.deckLocked || !V) return;
    r.deckLocked = false;
    if (typeof V._setCameraInteractive === "function") V._setCameraInteractive(true);
  }
  // THE 2D TILT (2D Spatial datasets only). The cell plane is viewed, for the duration of the move,
  // through an OrbitView on the SAME deck instance, same layers, same buffers — no Landscape mode,
  // no columns, no heights, no Z. deck's OrbitView (orbitAxis Z) is top-down at rotationX = 90 but
  // mirrored against the 2D OrthographicView(flipY): with rotationOrbit = 180 only X is mirrored,
  // and an X-mirrored projection matrix undoes that — at rotationX = 90 the picture is then
  // pixel-identical to the 2D view (deck's zoom means the same pixel scale at the target plane
  // in both views). The tilt is rotationX = 90 ± TILT_DEG·h(q): the sign that makes the TOP of
  // the screen recede is measured, not assumed. Zoom-in is log2(1 + TILT_ZOOM·h(q)). finish()
  // restores the OrthographicView and the exact saved 2D view state.
  function tiltBase(r) {
    const V = viewer(), d = window.deck;
    if (!r.o.tilt || !V || V.view3D || (V.landscape && V.landscape.active) || !V.deck || !V.viewState || !d) return null;
    let vp; try { vp = V.deck.getViewports()[0]; } catch (_) { return null; }
    if (!vp || !(vp.width > 0 && vp.height > 0)) return null;
    const vs0 = Object.assign({}, V.viewState);
    const T = [vs0.target[0], vs0.target[1], 0];
    const base = { target: T, zoom: vs0.zoom, rotationX: 90, rotationOrbit: 180, minZoom: -10, maxZoom: 12 };
    const ref = new d.OrbitView({ id: "pt-tilt-ref", orbitAxis: "Z" }).makeViewport({ width: vp.width, height: vp.height, viewState: base });
    const P = Array.from(ref.projectionMatrix);
    for (const i of [0, 4, 8, 12]) P[i] = -P[i];                       // mirror screen X
    const mk = (rotationX) => new d.OrbitView({ id: "pt-tilt", controller: false, orbitAxis: "Z", projectionMatrix: P })
      .makeViewport({ width: vp.width, height: vp.height, viewState: Object.assign({}, base, { rotationX }) });
    // which sign tilts the plane BACK (far side = top of the screen)? the far side projects smaller
    const rg = V._dataRange ? V._dataRange() : null;
    let sign = -1;
    if (rg) {
      const yTop = vp.project([T[0], rg.y[0], 0])[1] < vp.project([T[0], rg.y[1], 0])[1] ? rg.y[0] : rg.y[1];   // the data row at the screen top
      const yBot = yTop === rg.y[0] ? rg.y[1] : rg.y[0];
      const w = (v, y) => Math.abs(v.project([T[0] + 100, y, 0])[0] - v.project([T[0] - 100, y, 0])[0]);
      const vm = mk(90 - TILT_DEG);
      sign = w(vm, yTop) < w(vm, yBot) ? -1 : 1;
    }
    // The zoom-in is capped so that the cell plane's projected footprint still fits the canvas at
    // the full tilt (the near edge already grows by perspective): "no cropped cells" outranks
    // "about 12 %". Never below 1 (no zoom-out), never above 1 + TILT_ZOOM.
    let zoomCap = 1 + TILT_ZOOM;
    if (rg) {
      const vt = mk(90 + sign * TILT_DEG);
      const pts = [[rg.x[0], rg.y[0]], [rg.x[1], rg.y[0]], [rg.x[0], rg.y[1]], [rg.x[1], rg.y[1]]].map(([x, y]) => vt.project([x, y, 0]));
      const bw = Math.max(...pts.map((p) => p[0])) - Math.min(...pts.map((p) => p[0]));
      const bh = Math.max(...pts.map((p) => p[1])) - Math.min(...pts.map((p) => p[1]));
      zoomCap = Math.max(1, Math.min(1 + TILT_ZOOM, 0.995 * Math.min(vp.width / bw, vp.height / bh)));
    }
    const view = new d.OrbitView({ id: "pt-tilt", controller: false, orbitAxis: "Z", projectionMatrix: P });
    return { vs0, base, view, sign, zoomCap, range: rg, width: vp.width, height: vp.height };
  }
  const tiltState = (r, q) => {
    const h = hump(q);
    return Object.assign({}, r.tilt.base, { rotationX: 90 + r.tilt.sign * TILT_DEG * h, zoom: r.tilt.base.zoom + Math.log2(1 + (r.tilt.zoomCap - 1) * h) });
  };
  function applyTilt(r, q) {
    const V = viewer();
    if (!r.tilt || !V || !V.deck) return;
    if (!r.tiltViewSet) { r.tiltViewSet = true; V.deck.setProps({ views: [r.tilt.view] }); }
    V.viewState = tiltState(r, q);
    V.deck.setProps({ initialViewState: V.viewState });
  }
  function restoreTilt(r) {
    const V = viewer();
    if (!r.tilt || !V) return;
    const t = r.tilt; r.tilt = null; r.tiltViewSet = false;
    if (!V.deck) return;
    // the exact saved 2D camera, on the ordinary 2D view (controller comes back in unlockDeck)
    V.viewState = Object.assign({}, t.vs0);
    V.deck.setProps({ views: [new window.deck.OrthographicView({ id: "2d", controller: false, flipY: true })], initialViewState: V.viewState });
  }

  function deckLoop(r) {
    cancelAnimationFrame(r.deckRaf);
    const tick = () => {
      if (r.done || !(r.deck || r.tilt)) return;
      const q = qNow(r);
      if (r.deck) applyDeck(r, q);
      if (r.tilt) applyTilt(r, q);
      if (r.canon) applyMask(r, q);
      if (r.playRaf) r.deckRaf = requestAnimationFrame(tick);          // (as long as the ride runs)
    };
    r.deckRaf = requestAnimationFrame(tick);
  }

  // ---- input lock / cleanup -------------------------------------------------------------
  function swallowKeys(e) { e.preventDefault(); e.stopPropagation(); }

  function finish(r, outcome, why) {
    if (!r || r.done) return;
    r.done = true;
    stopAnims(r);
    cancelAnimationFrame(r.deckRaf);
    clearTimeout(r.statusTimer); clearTimeout(r.timeoutTimer);
    window.removeEventListener("keydown", swallowKeys, true);
    window.removeEventListener("resize", r.onResize);
    document.removeEventListener("visibilitychange", r.onVis);
    // the 3D camera must land exactly on its normal start state, and its controller comes back
    if (r.deck && viewer() && viewer().deck) {
      VIEWER.viewState = Object.assign({}, r.deck.vs);
      if (r.canonViewSet) { r.canonViewSet = false; VIEWER.deck.setProps({ views: [ordinaryView(r)], initialViewState: VIEWER.viewState }); }
      else VIEWER.deck.setProps({ initialViewState: VIEWER.viewState });
    }
    if (r.canon) fadePortalSize();
    restoreUi(r);
    // the 2D plane must be exactly flat again, on the ordinary 2D view, before the controller returns
    restoreTilt(r);
    unlockDeck(r);
    // one task: live view back to its normal place, then the world disappears
    if (r.probe) r.probe.remove();
    detachWindow(r, outcome === "committed");
    restoreLive(r);
    if (r.world) { r.world.remove(); r.shield.remove(); r.status.remove(); }
    if (r.fades) for (const n of r.fades) n.style.opacity = "";
    if (r.panels) r.panels.style.visibility = "";
    if (r.chooser) { r.chooser.inert = false; r.chooser.classList.remove("pt-hold"); }
    if (run === r) run = null;
    if (test._heldRun === r) { test._heldRun = null; test._release = null; }
    if (outcome === "cancelled" && why === "superseded" && typeof switchView === "function") {
      const active = document.querySelector(".view.active");
      if (active && active.id !== "view-chooser") switchView("chooser", { transition: "none" });
    }
    if (outcome === "committed") { stats.entered++; go("committed", why); }
    else if (outcome === "cancelled") { stats.cancelled++; go("cancelled", why); }
    else { stats.failed++; go("failed", why); }
    r.resolve({ ok: outcome === "committed", reason: why || outcome });
  }

  function focusTarget(r) {
    let t = null;
    try { t = r.o.focusTarget && r.o.focusTarget(); } catch (_) { /* best effort */ }
    if (!t) return;
    if (!t.matches("button,a[href],input,select,textarea,[tabindex]")) t.setAttribute("tabindex", "-1");
    try { t.focus({ preventScroll: true }); } catch (_) { /* detached */ }
  }

  // ---- public: enter ------------------------------------------------------------------------
  function enter(o) {
    if (state === "entering" || run) return Promise.resolve({ ok: false, reason: "busy" });
    if (!o || !o.dataset || typeof o.openTarget !== "function") return Promise.resolve({ ok: false, reason: "bad-args" });
    go("entering", o.view);
    const r = { o, id: ++runCounter, done: false, q: 0, opened: false, anims: [] };
    run = r;
    const promise = new Promise((res) => { r.resolve = res; });
    r.chooser = document.getElementById("view-chooser");
    const isCurrent = () => !r.done && run === r && (!o.isCurrent || o.isCurrent());

    const motion = !reducedMotion() && typeof window.gsap !== "undefined" && supportsWaapi();
    const tBuild = performance.now();
    const dom = motion ? build(o) : null;
    stats.lastBuildMs = performance.now() - tBuild;

    const openOnce = () => {
      if (r.opened || r.done) return;
      r.opened = true;
      stats.targetOpens++;
      stats.lastOpenAt = performance.now();
      let p;
      try { p = o.openTarget({ transition: dom ? "none" : undefined }); } catch (e) { p = Promise.reject(e); }
      r.openPromise = Promise.resolve(p).then(
        (ok) => { if (ok === false && isCurrent()) finish(r, "failed", "open-failed"); },
        (e) => {
          if (!isCurrent()) return;
          if (typeof window.toast === "function") toast("Failed to open view: " + ((e && e.message) || e), "err");
          if (typeof switchView === "function") switchView("chooser");
          finish(r, "failed", "open-threw");
        });
      r.readyPromise = Promise.resolve().then(() => (o.waitUntilReady ? o.waitUntilReady() : "ready")).catch(() => "error");
    };
    r.openOnce = openOnce;

    // PLAIN navigation: reduced motion, no GSAP gate, no loaded capture, Atlas layout…
    if (!dom) {
      openOnce();
      focusTarget(r);
      finish(r, "committed", reducedMotion() ? "reduced" : "plain");
      return promise;
    }

    Object.assign(r, dom);
    attachWindow(r);
    // chooser chrome that is not part of the 3D world recedes with the camera
    r.fades = Array.from(r.chooser.querySelectorAll(".chooser-instructions, :scope > .app-header"));
    for (const v of ["qc", "spatial"]) { const tg = r.slots[v].btn.querySelector(".chooser-selected-tag"); if (tg) r.fades.push(tg); }   // the "selected" caption leaves first
    r.canonMode = !!o.canon;
    // QC with the sign standing (the real page as a poster, chooserstage.js): the camera lands in front of it
    if (!r.canonMode && o.view === "qc" && typeof CHOOSERSTAGE !== "undefined" && CHOOSERSTAGE.signInfo) {
      const info = CHOOSERSTAGE.signInfo(), el = r.slots.qc.prev.querySelector(".pt-sign-poster");
      if (info && el) r.sign = { info, el, land: null };
    }
    r.signMode = !!r.sign;
    if (!(r.canonMode ? mountLiveCanon(r) : r.signMode ? mountLiveSign(r) : mountLive(r))) r.cl = Math.min(r.slots[o.view].pw / window.innerWidth, r.slots[o.view].ph / window.innerHeight);
    r.panels.style.visibility = "hidden";
    r.chooser.inert = true;
    r.chooser.classList.add("pt-hold");        // stays on screen although #view-viewer/#view-qc become the active view
    window.addEventListener("keydown", swallowKeys, true);
    if (r.canonMode) {
      // The camera is solved once the live view exists (seg2); until then it rests. The card is
      // painted large enough for the moment its window fills the screen (see slotMatrix / F).
      const sel = r.slots[o.view];
      const sLin = Math.hypot(sel.M.m11, sel.M.m12, sel.M.m13) || 1;
      sel.F = Math.min(4, Math.max(1, window.innerWidth / (sel.pw * sLin)));
      sel.btn.style.transformOrigin = "0 0";
      sel.btn.style.transform = sel.lift ? liftAt(sel, 0) : `scale(${sel.F})`;
      r.flat = null;
    } else solveCamera(r);
    if (r.sign) signFree(r);
    // The flight starts at the click: with a live window the canonical camera is solved from the
    // window's own object (the fit the viewer opens with — its orbit included), the window carries
    // the picture, and the real viewer blends in over it whenever it is ready (flyCanon).
    if (r.canonMode && r.win && r.win.obj && (r.win.nCells || 0) <= EARLY_MAX_CELLS) {
      const w = windowModule(), ob = r.win.obj;
      const vs = ob.kind === "2d" || !w || !Number.isFinite(w.orbit) ? ob.viewState : Object.assign({}, ob.viewState, { rotationOrbit: w.orbit });
      r.canon = solveCanon(r, { vs, kind: ob.kind || "3d", range: ob.range, canvas: ob.K.canvas });
      if (r.canon) { r.ui = r.live ? collectUi(r, r.live.el) : null; portalSize(1); buildPace(r); applyUi(r, 0); applyMask(r, 0); }
    }
    if (!r.canonMode) {
      const sel = r.slots[o.view];
      const sLin = Math.hypot(sel.M.m11, sel.M.m12, sel.M.m13);
      const net = sLin * r.D / (r.D - (r.cam.P.z + r.cam.tz));            // the card's scale at q = 1
      sel.F = Math.min(8, Math.max(1, net));        // exactly the final scale: the bitmap then lands 1:1 on the pixels
            sel.btn.style.transformOrigin = "0 0";
      sel.btn.style.transform = sel.lift ? liftAt(sel, 0) : `scale(${sel.F})`;
    }
    // Land the plane on the viewport to the SUB-PIXEL (a fractional offset would resample the live
    // view's text): measure the probe at q = 1 and nudge the camera's final translation. (With the
    // sign standing it is the sign's poster that lands, on the page's shell.)
    const landing = r.probe ? { el: r.probe, x: 0, y: 0 } : r.sign && r.sign.land ? { el: r.sign.free, x: r.sign.land.left, y: r.sign.land.top } : null;
    if (landing && !r.canonMode) {
      for (let i = 0; i < 3; i++) {
        render(r, 1);
        const b = landing.el.getBoundingClientRect();
        if (Math.abs(b.left - landing.x) < 0.02 && Math.abs(b.top - landing.y) < 0.02) break;
        const k = r.D / (r.D - (r.cam.P.z + r.cam.tz));
        r.cam.tx -= (b.left - landing.x) / k; r.cam.ty -= (b.top - landing.y) / k;
        solveRig(r);
      }
    }
    if (!r.canonMode && !r.signMode) r.flat = flatFinal(r);   // (the sign is placed by its own matrix3d inside the card: the 3D form stays)
    if (r.probe) {     // the flat form must land on the same pixel; correct once if it does not
      render(r, 1);
      const b = r.probe.getBoundingClientRect();
      if (Math.abs(b.left) > 0.02 || Math.abs(b.top) > 0.02) { r.flat.x -= b.left; r.flat.y -= b.top; }
    }
    render(r, 0);

    r.onResize = () => { if (!r.done) { stopAnims(r); finish(r, "committed", "resized"); focusTarget(r); } };
    window.addEventListener("resize", r.onResize);
    r.onVis = () => {
      if (document.hidden && !r.done && !test.hold && r.playFinish) r.playFinish();
    };
    document.addEventListener("visibilitychange", r.onVis);

    // Capture → live inside the window (same plane, same size): 140ms crossfade.
    r.showLive = () => {
      if (!r.live || r.liveShown) return;
      r.liveShown = true;
      const v = r.live.el;
      const a = v.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 140, fill: "forwards", easing: "linear" });
      a.finished.then(() => { if (!r.done) { v.style.opacity = "1"; a.cancel(); } }, () => {});
      for (const n of [r.liveImg, r.liveRoom]) if (n) { const b = n.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 140, fill: "forwards", easing: "linear" }); b.finished.then(() => { if (!r.done) { n.style.opacity = "0"; b.cancel(); } }, () => {}); }
    };

    const arrive = () => {
      if (!isCurrent()) return;
      finish(r, "committed", "portal");
      focusTarget(r);               // after the cleanup: the target sat inside the inert world until now
    };

    // Waits for the real target (status hint after a moment, timeout, error paths). Resolves
    // with "ready" or null when the run ended instead.
    const awaitReady = async () => {
      if (!r.opened) openOnce();
      r.statusTimer = setTimeout(() => { if (!r.done && r.status) r.status.textContent = `Opening ${o.label || "view"}…`; }, STATUS_DELAY_MS);
      const timeout = new Promise((res) => { r.timeoutTimer = setTimeout(() => res("timeout"), config.readyTimeoutMs); });
      const how = await Promise.race([r.readyPromise, timeout]);
      clearTimeout(r.statusTimer); clearTimeout(r.timeoutTimer);
      if (!isCurrent()) return null;
      if (how === "timeout" && typeof window.toast === "function") toast("The view is still loading…", "warn");
      if (how === "aborted") { finish(r, "cancelled", "target-aborted"); return null; }
      if (how === "error") {
        if (typeof window.toast === "function") toast("Failed to open view.", "err");
        if (typeof switchView === "function") switchView("chooser");
        finish(r, "failed", "ready-threw");
        return null;
      }
      r.status.textContent = "";
      return how;
    };

    // 3D datasets: the camera waits (almost at its start) until the live view exists, because the
    // part of the move that follows is where the real deck.gl camera creates the parallax.
    const travelMs = o.tilt ? TRAVEL_2D_MS : TRAVEL_MS;
    const seg2 = (ready) => {
      r.deck = deckBase(r);
      r.tilt = r.deck ? null : tiltBase(r);
      if (r.canonMode) {
        r.canon = ready && r.deck ? solveCanon(r) : null;
        if (!r.canon) {
          // No canonical camera (no deck, no viewport, intrinsics off): the world stays at rest,
          // the live view simply fades in unmasked and we are there — never a half-built flight.
          if (r.live) { r.live.el.style.clipPath = "none"; }
          r.world.style.visibility = "hidden";
          r.canonFallback = true;
          r.deck = null; r.tilt = null;
          if (ready) { r.showLive(); setTimeout(() => { if (isCurrent()) arrive(); }, 220); }
          else arrive();
          return;
        }
        r.ui = r.live ? collectUi(r, r.live.el) : null;
        if (r.live) matchCanvasBackground(r.live.el);
        portalSize(1);
        applyUi(r, r.q); applyMask(r, r.q);
        if (r.live) r.live.el.style.visibility = "";
      }
      if (r.deck || r.tilt) lockDeck(r);
      const from = r.seg ? r.seg.t1 : T_HOLD;
      // one clock for everything: outer camera, deck camera, capture→live blend, arrival
      if (ready && r.live && !r.liveShown) { const q0 = qOfT(r, from); r.blend = { q0, q1: Math.min(1, q0 + 0.10) }; r.liveShown = true; }
      if (r.canon && !r.pace) buildPace(r);
      play(r, from, 1, travelMs * (1 - from)).then((ran) => { if (ran && isCurrent()) { if (r.deck) applyDeck(r, 1); if (r.tilt) applyTilt(r, 1); if (r.canon) applyMask(r, 1); arrive(); } });
      if (r.deck || r.tilt) deckLoop(r);
    };
    // The view may be "ready" while the main thread is still digesting it (the first full-size frame
    // of a large dataset blocks it for seconds). The deck camera and the 2D tilt are driven per rAF,
    // so a move started into that block would run on the compositor only — the plane would fly
    // while the cells stay frozen. The camera therefore stays at rest until frames flow again.
    const untilResponsive = (maxMs = 2500) => new Promise((res) => {
      const t0 = performance.now(); let last = t0, good = 0;
      const tick = (t) => {
        if (r.done) return res(false);
        good = t - last < 60 ? good + 1 : 0; last = t;
        if (good >= 3 || t - t0 > maxMs) return res(true);
        requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });
    const gate = async () => {
      const how = await awaitReady();
      if (!how) return;
      if (how === "ready") { await untilResponsive(); if (!isCurrent()) return; }
      seg2(how === "ready");
    };

    // 3D / 2D with a live window: the camera is solved and the flight runs from the click; the real
    // view joins at whatever q it is ready — a 10 % crossfade from the window's picture to the
    // viewer's, both drawn by the same camera — or, when it is later than the arrival, over the
    // last picture (the window holds it meanwhile).
    const settle = () => { if (!r.flightDone || !r.liveReady || !isCurrent()) return; if (r.deck) applyDeck(r, 1); if (r.canon) applyMask(r, 1); arrive(); };
    const liveJoins = () => {
      r.deck = deckBase(r);
      if (r.deck) lockDeck(r);
      if (r.live) { matchCanvasBackground(r.live.el); r.live.el.style.visibility = ""; }
      r.liveReady = true;
      const q0 = qNow(r);
      if (r.flightDone || q0 >= 1 - 1e-9) { if (r.deck) applyDeck(r, 1); r.showLive(); setTimeout(() => { if (isCurrent()) settle(); }, 170); return; }
      r.blend = { q0, q1: Math.min(1, q0 + 0.10) }; r.liveShown = true;
      if (r.deck) applyDeck(r, q0);                           // the view's camera is the ride's before its first visible frame
      const t = tOfQ(r, q0);
      stopAnims(r);
      play(r, t, 1, travelMs * (1 - t)).then((ran) => { if (ran && isCurrent()) { r.flightDone = true; settle(); } });
      if (r.deck) deckLoop(r);
    };
    const flyCanon = (from) => {
      play(r, from, 1, travelMs * (1 - from)).then((ran) => { if (ran && isCurrent()) { r.flightDone = true; settle(); } });
      awaitReady().then((how) => {
        if (!how || !isCurrent()) return;
        if (how === "ready") liveJoins();
        else { r.liveReady = true; if (r.live) r.live.el.style.visibility = ""; r.showLive(); settle(); }   // (timeout: there with what we have)
      });
    };

    // 2D / QC: nothing to wait for before the perspective part — the whole move runs at once and
    // the live view fades in over the same window whenever it is ready (before, during or after
    // the arrival). If it is later than the arrival, the camera rests on the capture meanwhile.
    const flyThrough = (from) => {
      const afterFlight = async () => {
        r.flightDone = true;
        const how = await awaitReady();
        if (!how) return;
        if (how === "ready") {
          if (r.signMode && r.liveReady) { r.liveShown = true; r.live.el.style.opacity = "1"; r.live.el.style.transform = "none"; }   // (it rode in with the sign)
          else { r.showLive(); await new Promise((res) => setTimeout(res, 170)); }
        }
        arrive();
      };
      if (r.readyPromise && !r.signMode) r.readyPromise.then((how) => { if (how === "ready" && isCurrent()) r.showLive(); });
      // the sign: once the page is ready it rides with the sign and fades in over the last quarter
      // (pageStyleAt); ready after the arrival, it fades in over the landed sign
      if (r.readyPromise && r.signMode) r.readyPromise.then((how) => {
        if (how !== "ready" || !isCurrent() || r.flightDone) return;
        r.liveReady = true; r.live.el.style.visibility = "";
        const t = tOfQ(r, qNow(r));
        stopAnims(r);
        play(r, t, 1, travelMs * (1 - t)).then((ran) => { if (ran && isCurrent()) afterFlight(); });
      });
      play(r, from, 1, travelMs * (1 - from)).then((ran) => { if (ran && isCurrent()) afterFlight(); });
    };

    const travel = () => {
      // The target starts opening at once, behind the first part of the move.
      if (!test.suppressOpen) openOnce();
      const from = r.q > 0 ? tOfQ(r, r.q) : 0;
      if (!o.gate) { flyThrough(from); return; }
      if (r.canon) { flyCanon(from); return; }                    // solved from the live window: no waiting
      if (from >= T_HOLD) { gate(); return; }
      play(r, from, T_HOLD, travelMs * (T_HOLD - from)).then((ran) => { if (ran && isCurrent()) gate(); });
    };

    if (test.hold) {
      test._heldRun = r;
      test._release = () => { test._release = null; test._heldRun = null; if (isCurrent()) travel(); };
    } else {
      travel();
    }
    return promise;
  }

  // ======================= CAPTURE (viewpreview.js, 3D Spatial captures) =======================
  // A 3D Spatial capture is what the start camera sees through the resting chooser's window —
  // rendered straight into the window's PLANE coordinates (a projective map of the screen image,
  // folded into deck's projection matrix), so the picture on the card and the live view at q = 0
  // are the same pixels and the gate's crossfade is invisible. Reference layout: the capture
  // frame's 1440×900; other viewport sizes show the same picture scaled (the window geometry is
  // nearly viewport-independent — the object fills START_FIT of it from the same elevation).
  //
  // The resting chooser's selected window, measured from the REAL chooser DOM (the chooser must be
  // the active view): screen quads of the window's padding box and of the capture image as it is
  // displayed in it (object-fit: cover, left top), and the window's centre.
  function measureRestWindow(view = "spatial", imgW = 1440, imgH = 900) {
    const panels = document.querySelector("#view-chooser .chooser-panels");
    const slot = panels && panels.querySelector(view === "qc" ? ".chooser-slot-qc" : ".chooser-slot-spatial");
    const prev = slot && slot.querySelector(".chooser-preview");
    if (!panels || !slot || !prev || panels.classList.contains("has-atlas")) return null;
    const pcs = getComputedStyle(panels);
    const D = px(pcs.perspective) || 1400, po = pcs.perspectiveOrigin.split(" ").map(px);
    const cs = getComputedStyle(slot);
    const M = new DOMMatrix(cs.transform === "none" ? undefined : cs.transform);
    const O = cs.transformOrigin.split(" ").map(px);
    // slot-local window box, measured with the slot flat (transitions off so nothing animates back)
    // and the card's own hover/focus lift off too (the selected card is focused, hence lifted, at
    // rest; the lift is read live by quadNow() and must not be baked into the box)
    const btn0 = slot.querySelector(".chooser-panel");
    const savedT = slot.style.transform, savedTr = slot.style.transition, savedB = btn0 ? btn0.style.transform : "", savedBTr = btn0 ? btn0.style.transition : "";
    slot.style.transition = "none"; slot.style.transform = "none";
    if (btn0) { btn0.style.transition = "none"; btn0.style.transform = "none"; }
    const Rp = rectOf(panels), sr = rectOf(slot), pr = rectOf(prev);
    slot.style.transform = savedT; if (btn0) btn0.style.transform = savedB; void slot.offsetWidth; slot.style.transition = savedTr; if (btn0) btn0.style.transition = savedBTr;
    const vr = panels.closest(".view") ? panels.closest(".view").getBoundingClientRect() : { left: 0, top: 0 };
    const L = { x: slot.offsetLeft, y: slot.offsetTop };
    const pw = prev.clientWidth, ph = prev.clientHeight, bl = prev.clientLeft, bt = prev.clientTop;
    const a = { x: pr.x - sr.x + bl, y: pr.y - sr.y + bt };                      // padding box, slot-local
    const scale = Math.max(pw / imgW, ph / imgH), iw = imgW * scale, ih = imgH * scale;   // cover, left top
    const project = (x, y) => {
      const p = new DOMPoint(x - O[0], y - O[1], 0).matrixTransform(M);
      const X = L.x + O[0] + p.x, Y = L.y + O[1] + p.y, k = D / (D - p.z);
      return { x: Rp.x - vr.left + po[0] + (X - po[0]) * k, y: Rp.y - vr.top + po[1] + (Y - po[1]) * k };
    };
    const quadOfRect = (x, y, w, h) => [project(x, y), project(x + w, y), project(x + w, y + h), project(x, y + h)];
    return { quad: quadOfRect(a.x, a.y, pw, ph), imgQuad: quadOfRect(a.x, a.y, iw, ih), Ps: project(a.x + pw / 2, a.y + ph / 2),
             rect: { pw, ph, iw, ih }, D, po: { x: po[0], y: po[1] }, Rp: { x: Rp.x - vr.left, y: Rp.y - vr.top, w: Rp.w, h: Rp.h },
             // the slot's static geometry, so quadNow() can re-project the window from its LIVE transforms,
             // and the pose it was measured in (the rest pose of deltaCam / the QC room)
             M, slot: { el: slot, btn: slot.querySelector(".chooser-panel"), L, O: { x: O[0], y: O[1] }, a, pw, ph } };
  }
  // Homography mapping four source points onto four destination points (DLT; row-major 3×3).
  function homography(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = src[i], { x: u, y: v } = dst[i];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const n = 8, M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      [M[c], M[p]] = [M[p], M[c]];
      const d = M[c][c]; if (Math.abs(d) < 1e-12) return null;
      for (let k = c; k <= n; k++) M[c][k] /= d;
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    const h = M.map((row) => row[n]);
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }
  const m3x3mul = (A, B) => { const o = new Array(9).fill(0); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) for (let k = 0; k < 3; k++) o[r * 3 + c] += A[r * 3 + k] * B[k * 3 + c]; return o; };
  // deck.gl projection matrix (column-major) that renders the canonical pinhole (f px, principal
  // point c, viewport-px screen) THROUGH the homography Hs (screen → image px of a W×H image):
  // clip = A·Hs·K·(x, y, −z); depth keeps the ordinary perspective z, scaled by 0.75 so the
  // per-pixel w rescaling (≈ ±20 % across a yawed window) never pushes it past the far plane.
  function planeProjection({ Hs, fPx, c, W, H, near, far }) {
    if (!Number.isFinite(near)) near = 0.1;          // deck.gl's OrbitView defaults (the viewport does not keep them)
    if (!Number.isFinite(far)) far = 1000;
    const K = [fPx, 0, c.x, 0, -fPx, c.y, 0, 0, 1];
    const A = [2 / W, 0, -1, 0, -2 / H, 1, 0, 0, 1];
    const C = m3x3mul(A, m3x3mul(Hs, K));
    // (x, y, −z) → the matrix acts on (x, y, z): negate the third column
    const Cz = [C[0], C[1], -C[2], C[3], C[4], -C[5], C[6], C[7], -C[8]];
    const zs = -0.75 * (far + near) / (far - near), zt = -0.75 * 2 * far * near / (far - near);
    // column-major: index = col * 4 + row
    const P = new Array(16).fill(0);
    P[0] = Cz[0]; P[4] = Cz[1]; P[8] = Cz[2]; P[12] = 0;          // row 0 (x')
    P[1] = Cz[3]; P[5] = Cz[4]; P[9] = Cz[5]; P[13] = 0;          // row 1 (y')
    P[2] = 0;     P[6] = 0;     P[10] = zs;   P[14] = zt;         // row 2 (z')
    P[3] = Cz[6]; P[7] = Cz[7]; P[11] = Cz[8]; P[15] = 0;         // row 3 (w')
    return P;
  }
  // The OBJECT behind a resting window: the start view V0 that puts the dataset's centre at the
  // window's centre, backed off so its box fits START_FIT of the window (solveStartView), for a
  // given fit camera `src` = { viewState, range } (default: the open viewer's). Shared by the
  // capture frame (captureCamera3d) and the chooser's live window (portalwindow.js), which renders
  // the plinth point cloud through exactly this camera — so capture, live window and the gate's
  // own solve (solveCanon) agree on where the object sits.
  // 2D DATASETS through the same camera. The viewer's 2D view is an OrthographicView(flipY); deck's
  // OrbitView seen top-down (rotationX 90) at rotationOrbit 180 shows the same picture with X
  // mirrored (tiltBase undoes that in the projection). Here the DATA is mirrored about the target
  // inside the view matrix instead (Mx, folded into V0 and V_fit): every camera formula stays as it
  // is, deck renders the plane through the ordinary perspective projection, and at the end of the
  // flight the top-down picture is the 2D view's, pixel for pixel. In the window the plane stands
  // TILT2D_DEG from the screen's plane (rotationX 90 − TILT2D_DEG).
  const orbit2d = (vs) => ({ target: [vs.target[0], vs.target[1], 0], zoom: vs.zoom, rotationX: 90, rotationOrbit: 180, minZoom: -10, maxZoom: 12 });
  const mirrorAbout = (t) => [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2 * t[0], 0, 0, 1];   // x' = 2·tx − x (column-major)
  function solveObject(win, K = null, src = null) {
    const V = viewer(), d = window.deck;
    if (!win || !d || !portalViewClass()) return null;
    const two = !!(src && src.kind === "2d");
    let vs = (src && src.viewState) || (V && V.view3D && V.viewState) || null;
    const rg = (src && src.range) || (V && V._dataRange ? V._dataRange() : null);
    if (!vs) return null;
    if (two) vs = orbit2d(vs);
    const Mx = two ? mirrorAbout(vs.target) : null;
    if (!K) K = canonIntrinsics();
    const mk = (rx) => new d.OrbitView({ id: "pt-capture-ref", orbitAxis: "Z" }).makeViewport({ width: K.canvas.w, height: K.canvas.h, viewState: Object.assign({}, vs, { rotationX: rx }) });
    const fitVp = mk(vs.rotationX || 0);
    const fN = fitVp.focalDistance, fPx = fitVp.projectionMatrix[5] * K.canvas.h / 2;
    const rx0 = two ? 90 - TILT2D_DEG : Math.min(85, (vs.rotationX || 0) + START_PITCH_DEG);
    let Vrot = Array.from(mk(rx0).viewMatrix);
    if (Mx) Vrot = m4mul(Vrot, Mx);
    const T = [vs.target[0], vs.target[1], vs.target[2] || 0];
    const corners = rg ? [0, 1].flatMap((i) => [0, 1].flatMap((j) => [0, 1].map((k) => [rg.x[i], rg.y[j], rg.z ? rg.z[k] : 0]))) : [T];
    const sv = solveStartView({ fPx, fN, c: K.c, Ps: win.Ps, quad: win.quad, corners, Vrot });
    const near = Number.isFinite(fitVp.near) ? fitVp.near : 0.1, far = Number.isFinite(fitVp.far) ? fitVp.far : 1000;
    return { V0: sv.V0, fPx, fN, near, far, rx0, delta: sv.delta, deltaFit: sv.deltaFit, K, viewState: vs, range: rg, kind: two ? "2d" : "3d", Mx };
  }
  // Least-squares affine fit of four source points onto four destination points: image = [a c e; b d f] · screen
  function affineFit(src, dst) {
    const n = 4;
    let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0, su = 0, sv2 = 0, sxu = 0, syu = 0, sxv = 0, syv = 0;
    for (let i = 0; i < n; i++) { const { x, y } = src[i], { x: u, y: v } = dst[i]; sx += x; sy += y; sxx += x * x; sxy += x * y; syy += y * y; su += u; sv2 += v; sxu += x * u; syu += y * u; sxv += x * v; syv += y * v; }
    const Mx = [[sxx, sxy, sx], [sxy, syy, sy], [sx, sy, n]];
    const solve = (r) => { const M = Mx.map((row, i) => row.concat([r[i]])); for (let c = 0; c < 3; c++) { let p = c; for (let q = c + 1; q < 3; q++) if (Math.abs(M[q][c]) > Math.abs(M[p][c])) p = q; [M[c], M[p]] = [M[p], M[c]]; const dd = M[c][c]; if (Math.abs(dd) < 1e-12) return [0, 0, 0]; for (let k = c; k <= 3; k++) M[c][k] /= dd; for (let q = 0; q < 3; q++) if (q !== c) { const f = M[q][c]; for (let k = c; k <= 3; k++) M[q][k] -= f * M[c][k]; } } return M.map((row) => row[3]); };
    const a = solve([sxu, syu, su]), b = solve([sxv, syv, sv2]);
    return { a: a[0], b: b[0], c: a[1], d: b[1], e: a[2], f: b[2] };
  }
  const imageCorners = (W, H) => [{ x: 0, y: 0 }, { x: W, y: 0 }, { x: W, y: H }, { x: 0, y: H }];
  // Screen quad (viewport px) → a W×H picture of the window's plane: the homography, oriented so the
  // quad's centre has positive w, and the scale of plane px per screen px (for the point sizes).
  function planeMap(quad, W, H) {
    const Hs = homography(quad, imageCorners(W, H));
    if (!Hs) return null;
    const cen = { x: quad.reduce((a, p) => a + p.x, 0) / 4, y: quad.reduce((a, p) => a + p.y, 0) / 4 };
    if (Hs[6] * cen.x + Hs[7] * cen.y + Hs[8] < 0) for (let i = 0; i < 9; i++) Hs[i] = -Hs[i];
    const affine = affineFit(quad, imageCorners(W, H));
    return { Hs, affine, sizeScale: Math.sqrt(Math.abs(affine.a * affine.d - affine.b * affine.c)) || 1 };
  }
  // The start camera for a capture of the current VIEWER (3D, at its fit view state), given the
  // measured resting window: deck view and projection matrices for a W×H image of the window's
  // plane, plus the numbers the tests check.
  // `K` = the intrinsics of the FINAL layout (canonIntrinsics() taken while the viewer still has its
  // chrome — the capture frame hides the chrome before rendering, which would otherwise be measured).
  function captureCamera3d(win, W = 1440, H = 900, K = null) {
    const V = viewer();
    if (!win || !V || !V.view3D || !V.viewState) return null;
    const obj = solveObject(win, K);
    if (!obj) return null;
    const pm = planeMap(win.imgQuad, W, H);
    if (!pm) return null;
    const projectionMatrix = planeProjection({ Hs: pm.Hs, fPx: obj.fPx, c: obj.K.c, W, H, near: obj.near, far: obj.far });
    return { viewMatrix: obj.V0, projectionMatrix, focalDistance: obj.fN, near: obj.near, far: obj.far, minPx: SIZE_MIN_PX,
             info: { delta: obj.delta, deltaFit: obj.deltaFit, rx0: obj.rx0, fPx: obj.fPx, fN: obj.fN, K: obj.K, Ps: win.Ps, Hs: pm.Hs, affine: pm.affine } };
  }
  const capture = { measureRestWindow, captureCamera3d, portalViewClass, homography, planeProjection, canonIntrinsics, solveObject };

  // ======================= WINDOW: the live window (portalwindow.js) ==========================
  // At rest the chooser's Spatial card shows the plinth point cloud (≤ 80k cells, built once per
  // dataset for the Home page) on its own small deck.gl canvas — the same object, in the same place
  // behind the same window, as the capture and the gate's canonical camera. The object is FIXED in
  // the world: when the card turns (selection) or lifts (hover), and when the eye leans with the
  // pointer, the content is re-projected through the window (a window into a room). The maths
  // lives here, next to the canonical camera it must agree with; portalwindow.js owns the canvas,
  // the data and the loop. During an entry the canvas moves into the clone (attachWindow) and is
  // fed the run's camera (runCamera) until the real viewer has faded in over it.
  //
  // The eye may LEAN by (dx, dy) screen px: the CSS eye stays where it is (the card is drawn by
  // CSS), the content is seen from the leaned eye through the window's world-space corners.
  function projectCorners(P3, lean, D, po, Rp) {
    const ex = po.x + (lean ? lean.x : 0), ey = po.y + (lean ? lean.y : 0);
    const quad = [];
    for (const p of P3) {
      const depth = D - p.z;
      if (depth < 0.02 * D) return null;
      const k = D / depth;
      quad.push({ x: Rp.x + ex + (p.x - ex) * k, y: Rp.y + ey + (p.y - ey) * k });
    }
    return quad;
  }
  // ---- the ROOM behind a window: content attached to the card -------------------------------
  // The reference attaches each portal's scene to its frame (the scene's world matrix is the
  // frame's), so orbiting the gallery turns room and frame together. Here the card's rigid motion
  // since its rest pose, Δ = W(M_now)·W(M_rest)⁻¹ in container coordinates, is applied to what is
  // behind the window: the live window's object (deck view units, camera-0 frame) and the QC
  // room's layers (card-local corners, projected through the window's plane).
  // 4×4 inverse (column-major, general)
  function m4inv(m) {
    const inv = new Array(16);
    inv[0] = m[5] * m[10] * m[15] - m[5] * m[11] * m[14] - m[9] * m[6] * m[15] + m[9] * m[7] * m[14] + m[13] * m[6] * m[11] - m[13] * m[7] * m[10];
    inv[4] = -m[4] * m[10] * m[15] + m[4] * m[11] * m[14] + m[8] * m[6] * m[15] - m[8] * m[7] * m[14] - m[12] * m[6] * m[11] + m[12] * m[7] * m[10];
    inv[8] = m[4] * m[9] * m[15] - m[4] * m[11] * m[13] - m[8] * m[5] * m[15] + m[8] * m[7] * m[13] + m[12] * m[5] * m[11] - m[12] * m[7] * m[9];
    inv[12] = -m[4] * m[9] * m[14] + m[4] * m[10] * m[13] + m[8] * m[5] * m[14] - m[8] * m[6] * m[13] - m[12] * m[5] * m[10] + m[12] * m[6] * m[9];
    inv[1] = -m[1] * m[10] * m[15] + m[1] * m[11] * m[14] + m[9] * m[2] * m[15] - m[9] * m[3] * m[14] - m[13] * m[2] * m[11] + m[13] * m[3] * m[10];
    inv[5] = m[0] * m[10] * m[15] - m[0] * m[11] * m[14] - m[8] * m[2] * m[15] + m[8] * m[3] * m[14] + m[12] * m[2] * m[11] - m[12] * m[3] * m[10];
    inv[9] = -m[0] * m[9] * m[15] + m[0] * m[11] * m[13] + m[8] * m[1] * m[15] - m[8] * m[3] * m[13] - m[12] * m[1] * m[11] + m[12] * m[3] * m[9];
    inv[13] = m[0] * m[9] * m[14] - m[0] * m[10] * m[13] - m[8] * m[1] * m[14] + m[8] * m[2] * m[13] + m[12] * m[1] * m[10] - m[12] * m[2] * m[9];
    inv[2] = m[1] * m[6] * m[15] - m[1] * m[7] * m[14] - m[5] * m[2] * m[15] + m[5] * m[3] * m[14] + m[13] * m[2] * m[7] - m[13] * m[3] * m[6];
    inv[6] = -m[0] * m[6] * m[15] + m[0] * m[7] * m[14] + m[4] * m[2] * m[15] - m[4] * m[3] * m[14] - m[12] * m[2] * m[7] + m[12] * m[3] * m[6];
    inv[10] = m[0] * m[5] * m[15] - m[0] * m[7] * m[13] - m[4] * m[1] * m[15] + m[4] * m[3] * m[13] + m[12] * m[1] * m[7] - m[12] * m[3] * m[5];
    inv[14] = -m[0] * m[5] * m[14] + m[0] * m[6] * m[13] + m[4] * m[1] * m[14] - m[4] * m[2] * m[13] - m[12] * m[1] * m[6] + m[12] * m[2] * m[5];
    inv[3] = -m[1] * m[6] * m[11] + m[1] * m[7] * m[10] + m[5] * m[2] * m[11] - m[5] * m[3] * m[10] - m[9] * m[2] * m[7] + m[9] * m[3] * m[6];
    inv[7] = m[0] * m[6] * m[11] - m[0] * m[7] * m[10] - m[4] * m[2] * m[11] + m[4] * m[3] * m[10] + m[8] * m[2] * m[7] - m[8] * m[3] * m[6];
    inv[11] = -m[0] * m[5] * m[11] + m[0] * m[7] * m[9] + m[4] * m[1] * m[11] - m[4] * m[3] * m[9] - m[8] * m[1] * m[7] + m[8] * m[3] * m[5];
    inv[15] = m[0] * m[5] * m[10] - m[0] * m[6] * m[9] - m[4] * m[1] * m[10] + m[4] * m[2] * m[9] + m[8] * m[1] * m[6] - m[8] * m[2] * m[5];
    let det = m[0] * inv[0] + m[1] * inv[4] + m[2] * inv[8] + m[3] * inv[12];
    if (Math.abs(det) < 1e-18) return null;
    det = 1 / det;
    for (let i = 0; i < 16; i++) inv[i] *= det;
    return inv;
  }
  // The slot's world matrix (container coords) for a slot matrix M: c = L + O + M·(p − O)
  const worldOf = (g, M) => new DOMMatrix().translate(g.L.x + g.O.x, g.L.y + g.O.y).multiply(M).translate(-g.O.x, -g.O.y);
  // The card's rigid motion since rest, as deck sees it (camera-0 frame, view units): S·Δ·S⁻¹ with
  // S the container → camera-0 map (origin at the eye, x right, y UP, 1 unit = Hc px).
  function deltaCam(geom, Mrest, Mnow, Hc) {
    const Wn = worldOf(geom.slot, Mnow), Wr = worldOf(geom.slot, Mrest);
    return toCam(geom, Wn.multiply(Wr.inverse()), Hc);
  }
  // The gallery's ORBIT alone (chooserstage.js: yaw about the stage's vertical centre line, pitch
  // about its horizontal one — the pivot CSS turns the slots about), as deck sees it. Layout
  // movements of the card (the centring shift, a hover lift) are not world motion and show no
  // parallax; this is what the live window and the QC room follow.
  function deltaCamOrbit(geom, yaw, pitch, Hc) {
    const g = geom.slot;
    const P = { x: g.L.x, y: g.L.y + g.O.y };                // the slot sits at left:50%: its box origin IS the stage's centre line
    const D = new DOMMatrix().translate(P.x, P.y, 0).rotateAxisAngle(0, 1, 0, yaw || 0).rotateAxisAngle(1, 0, 0, pitch || 0).translate(-P.x, -P.y, 0);
    return toCam(geom, D, Hc);
  }
  function toCam(geom, D, Hc) {
    const S = new DOMMatrix().scale(1 / Hc, -1 / Hc, 1 / Hc).translate(-geom.po.x, -geom.po.y, -geom.D);
    return Array.from(S.multiply(D).multiply(S.inverse()).toFloat64Array());
  }
  // A layer of a QC room: its card-local corners are fixed once at rest — the points where the
  // eye's rays through the window's corners meet the plane `depth` px behind the card — so at
  // rest it projects exactly onto the window (pixel-identical to the capture), and from any other
  // pose or camera it is seen in perspective through the window.
  function roomCornersAtRest(geom, depth) {
    const g = geom.slot, M = geom.M;
    const W = worldOf(g, M), Wi = W.inverse();
    const E = new DOMPoint(geom.po.x, geom.po.y, geom.D).matrixTransform(Wi);        // the eye, card-local
    const pts = [[g.a.x, g.a.y], [g.a.x + g.pw, g.a.y], [g.a.x + g.pw, g.a.y + g.ph], [g.a.x, g.a.y + g.ph]];
    return pts.map(([x, y]) => {
      const t = (-depth - E.z) / (0 - E.z);
      return { x: E.x + t * (x - E.x), y: E.y + t * (y - E.y), z: E.z + t * (0 - E.z) };
    });
  }
  // matrix3d (CSS) that places a layer's own W×H box on the plane quad `dst` (plane px)
  function matrix3dFor(dst, W, H) {
    const h = homography(imageCorners(W, H), dst);
    return h ? matrix3dFromH(h) : null;
  }
  // 2D projective transform (row-major 3×3 homography) as a CSS matrix3d: column-major, z row/column identity
  function matrix3dFromH(h) {
    const m = [h[0], h[3], 0, h[6], h[1], h[4], 0, h[7], 0, 0, 1, 0, h[2], h[5], 0, h[8]];
    return `matrix3d(${m.map((v) => (Math.abs(v) < 1e-12 ? 0 : v).toPrecision(9)).join(",")})`;
  }
  // Where a room layer (card-local corners) appears in the window's plane: through the world
  // matrix Wm (container coords), the eye, and the window's screen→plane homography Hs.
  // A layer's card-local corners on the screen (viewport px) through the world matrix Wm and the
  // eye; null once a corner has reached the eye.
  function projectLayer(corners, Wm, eye) {
    const scr = [];
    for (const c of corners) {
      const p = new DOMPoint(c.x, c.y, c.z).matrixTransform(Wm);
      const depth = eye.D - p.z;
      if (depth < 0.02 * eye.D) return null;
      const k = eye.D / depth;
      scr.push({ x: eye.Rp.x + eye.po.x + (p.x - eye.po.x) * k, y: eye.Rp.y + eye.po.y + (p.y - eye.po.y) * k });
    }
    return scr;
  }
  function roomLayerStyle(corners, Wm, eye, Hs, W, H) {
    const scr = projectLayer(corners, Wm, eye);
    if (!scr) return null;
    const dst = scr.map((s) => { const w = Hs[6] * s.x + Hs[7] * s.y + Hs[8]; return { x: (Hs[0] * s.x + Hs[1] * s.y + Hs[2]) / w, y: (Hs[3] * s.x + Hs[4] * s.y + Hs[5]) / w }; });
    return matrix3dFor(dst, W, H);
  }
  // The resting window's screen quad NOW (the real card, live computed transforms: a selection
  // transition or a hover lift in progress is seen mid-way), from the eye leaned by `lean`.
  function quadNow(geom, lean) {
    const g = geom && geom.slot;
    if (!g || !g.el || !g.el.isConnected) return null;
    const cs = getComputedStyle(g.el);
    const M = new DOMMatrix(cs.transform === "none" ? undefined : cs.transform);
    let lx = 0, ly = 0;
    if (g.btn) { const bt = getComputedStyle(g.btn).transform; if (bt && bt !== "none") { const m = new DOMMatrix(bt); lx = m.e; ly = m.f; } }
    const pts = [[g.a.x + lx, g.a.y + ly], [g.a.x + lx + g.pw, g.a.y + ly], [g.a.x + lx + g.pw, g.a.y + ly + g.ph], [g.a.x + lx, g.a.y + ly + g.ph]];
    const P3 = pts.map(([x, y]) => { const p = new DOMPoint(x - g.O.x, y - g.O.y, 0).matrixTransform(M); return { x: g.L.x + g.O.x + p.x, y: g.L.y + g.O.y + p.y, z: p.z }; });
    const quad = projectCorners(P3, lean, geom.D, geom.po, geom.Rp);
    if (quad) { quad.M = M; quad.lift = { x: lx, y: ly }; }     // the pose it was read from (deltaCam, the QC room)
    return quad;
  }
  // deck matrices that draw the object `obj` (solveObject) seen from the eye leaned by `lean`
  // through `quad`, into a W×H canvas lying in the window's plane.
  // `delta` (deltaCam): the card's motion since rest — the object is attached to the card.
  // `pre`: a data-space transform applied before V0 (the window's own turn of the object).
  function cameraThrough({ obj, quad, lean, W, H, delta, pre }) {
    if (!obj || !quad || !(W > 0 && H > 0)) return null;
    const K = obj.K, Hc = K.canvas.h;
    const dx = lean ? lean.x : 0, dy = lean ? lean.y : 0;
    let viewMatrix = pre ? m4mul(obj.V0, pre) : obj.V0;
    if (delta) viewMatrix = m4mul(delta, viewMatrix);
    if (dx || dy) viewMatrix = m4mul(m4translate(-dx / Hc, dy / Hc, 0), viewMatrix);   // camera right = +x, up = −y (CSS)
    const pm = planeMap(quad, W, H);
    if (!pm) return null;
    const projectionMatrix = planeProjection({ Hs: pm.Hs, fPx: obj.fPx, c: { x: K.c.x + dx, y: K.c.y + dy }, W, H, near: obj.near, far: obj.far });
    return { viewMatrix, projectionMatrix, focalDistance: obj.fN, near: obj.near, far: obj.far, sizeScale: pm.sizeScale, strength: 1, affine: pm.affine };
  }
  // The window's screen quad at camera progress q of a run (hover lift eased out as in liftAt),
  // from the eye leaned by `lean`; null once the camera reaches the plane.
  function windowQuadRun(r, q, lean) {
    const sel = r.slots[r.o.view];
    const lf = sel.lift ? 1 - smooth(q / 0.3) : 0;
    const x0 = sel.a.x - sel.pw / 2 + (sel.lift ? sel.lift.x * lf : 0), y0 = sel.a.y - sel.ph / 2 + (sel.lift ? sel.lift.y * lf : 0);
    const Wm = worldMatrix(sel, cameraAt(r, q));
    const pts = [[x0, y0], [x0 + sel.pw, y0], [x0 + sel.pw, y0 + sel.ph], [x0, y0 + sel.ph]];
    const P3 = pts.map(([x, y]) => { const p = new DOMPoint(x - sel.Ox, y - sel.Oy, 0).matrixTransform(Wm); return { x: sel.Lx + sel.Ox + p.x, y: sel.Ly + sel.Oy + p.y, z: p.z }; });
    return projectCorners(P3, lean, r.D, r.po, r.Rp);
  }
  // The live window's camera during a run: at rest (before the gate) the window's own object seen
  // from the leaned eye; in flight the canonical camera through the moving window (what the real
  // viewer shows inside the mask), until the viewer has faded in — then null (the window idles).
  // `force` ignores the idle rule (tests inspect the flight camera in hold mode, where the viewer
  // is shown at once).
  const liveCovers = (r) => {
    if (!r.liveShown || !r.live || !r.live.el) return false;
    if (r.blend) return qNow(r) >= r.blend.q1;
    return parseFloat(getComputedStyle(r.live.el).opacity) >= 0.999;
  };
  function runCamera(r, q, lean, W, H, force) {
    if (!r || r.done || !r.win) return null;
    if (r.canonFallback) return null;
    if (r.canon) {
      if (!force && liveCovers(r)) return null;
      const g = r.canon, quad = windowQuadRun(r, q, null);
      if (!quad) return null;
      const pm = planeMap(quad, W, H);
      if (!pm) return null;
      const L = leanAt(r, q) || { x: 0, y: 0 };
      const projectionMatrix = planeProjection({ Hs: pm.Hs, fPx: g.fPx, c: { x: g.K.c.x + L.x, y: g.K.c.y + L.y }, W, H, near: g.near, far: g.far });
      return { viewMatrix: canonDeckView(r, q), projectionMatrix, focalDistance: g.fN, near: g.near, far: g.far, sizeScale: pm.sizeScale, strength: sizeStrengthAt(q), affine: pm.affine };
    }
    const quad = windowQuadRun(r, q, lean);
    return quad ? cameraThrough({ obj: r.win.obj, quad, lean, W, H }) : null;
  }
  const windowModule = () => (typeof PORTALWINDOW !== "undefined" ? PORTALWINDOW : null);
  const windowLive = (o) => { const w = windowModule(); return !!(w && o && w.liveFor(o.dataset, o.view)); };
  // The live window's canvas moves into the clone's window and is driven by the run from now on.
  function attachWindow(r) {
    const w = windowModule();
    if (!w || !windowLive(r.o) || !r.slots || !r.slots[r.o.view]) return;
    const sel = r.slots[r.o.view];
    const att = w.attach(sel.prev, (lean, W, H, force) => runCamera(r, qNow(r), lean, W, H, force));
    if (att) r.win = { obj: att.obj, lean: att.lean || null, nCells: att.nCells || 0 };          // att.obj.V0 already includes the card's pose at entry; the lean fades out in flight
  }
  function detachWindow(r, committed) {
    if (!r.win) return;
    r.win = null;
    const w = windowModule();
    if (w) w.detach(!!committed);
  }
  const windowApi = { quadNow, cameraThrough, solveObject, planeMap, deltaCam, deltaCamOrbit, worldOf, roomCornersAtRest, roomLayerStyle, matrix3dFor, m4inv, m4mul, m4translate, restGeometry: (view) => measureRestWindow(view),
                      fitViewState: (range, name) => { const V = viewer(); if (!V || typeof V._fitViewState3d !== "function" || !range) return null; const K = canonIntrinsics(); return V._fitViewState3d(range, K.canvas.w, K.canvas.h, name); } };

  // ---- public: interaction semantics ---------------------------------------------------------
  function interpret({ view, selectedView, keyboard, qcSelectable }) {
    if (state === "entering") return { action: "ignore" };
    if (view === "qc" && !qcSelectable) return { action: "ignore" };
    if (view !== selectedView) return { action: "select", arm: !keyboard };
    if (keyboard || armedView === view) return { action: "enter" };
    return { action: "arm" };
  }
  function select(view) { if (state === "entering") return; armedView = null; go("selected", view); }
  function arm(view) { if (state === "entering") return; armedView = view; go("armed", view); }
  function reset(opts) {
    if (run) finish(run, "cancelled", "superseded");
    armedView = null;
    force(opts && opts.atlas ? "idle" : "selected", "reset");
  }

  return {
    enter, interpret, select, arm, reset, applyRestPerspective, capture, window: windowApi,
    busy: () => state === "entering",
    get state() { return state; },
    get armedView() { return armedView; },
    config, stats, history,
    // Deterministic hooks for tests; inert in normal use.
    test: {
      get hold() { return test.hold; }, set hold(v) { test.hold = !!v; },
      get suppressOpen() { return test.suppressOpen; }, set suppressOpen(v) { test.suppressOpen = !!v; },
      // Renders camera progress q (0..1) without time passing (3D swoop included once live).
      seek(q) {
        const r = test._heldRun || run;
        if (!r || r.done || !r.world) return null;
        stopAnims(r);
        if (clamp01(q) < r.q) { r.maskDropped = false; r.maskThrough = false; }   // the mask latch is a forward-only thing
        render(r, clamp01(q));
        if (r.deck) applyDeck(r, clamp01(q));
        if (r.tilt) applyTilt(r, clamp01(q));
        return this.snapshot();
      },
      // Hold mode: open the real target now, wait until it is ready and show it in the window.
      async openAndShow() {
        const r = test._heldRun || run;
        if (!r) return null;
        r.openOnce();
        const how = await r.readyPromise;
        r.deck = deckBase(r);
        r.tilt = r.deck ? null : tiltBase(r);
        if (r.canonMode) {
          if (!r.canon) r.canon = how === "ready" && r.deck ? solveCanon(r) : null;
          if (r.canon) { if (!r.ui) r.ui = r.live ? collectUi(r, r.live.el) : null; if (!r.pace) buildPace(r); if (r.live) { matchCanvasBackground(r.live.el); r.live.el.style.visibility = ""; } portalSize(1); applyUi(r, r.q); applyMask(r, r.q); }
          else { r.canonFallback = true; r.world.style.visibility = "hidden"; if (r.live) r.live.el.style.clipPath = "none"; r.deck = null; r.tilt = null; }
        }
        r.liveReady = true;
        if (r.deck || r.tilt) lockDeck(r);
        if (r.signMode) { r.live.el.style.visibility = ""; applySign(r, r.q); } else r.showLive();
        await new Promise((res) => setTimeout(res, 250));
        return how;
      },
      release() { if (test._release) test._release(); },
      // Hold mode: land exactly as the real timeline does at its end (3D camera restored, view back in place).
      commit() {
        const r = test._heldRun || run;
        if (!r || r.done) return false;
        stopAnims(r);
        finish(r, "committed", "test-commit");
        focusTarget(r);
        return true;
      },
      snapshot() {
        const r = run;
        if (!r || !r.world) return null;
        const sel = r.slots[r.o.view], oth = r.slots[r.o.view === "qc" ? "spatial" : "qc"];
        return {
          q: qNow(r), viewport: { w: window.innerWidth, h: window.innerHeight },
          aperture: rectOf(sel.prev), card: rectOf(sel.btn), other: rectOf(oth.btn), otherAperture: rectOf(oth.prev),
          otherOpacity: parseFloat(getComputedStyle(oth.el).opacity),
          live: r.live ? rectOf(r.live.el) : null,
          liveOpacity: r.live ? parseFloat(getComputedStyle(r.live.el).opacity) : null,
          quad: quadOf(r, sel, qNow(r), { x: sel.a.x - sel.pw / 2, y: sel.a.y - sel.ph / 2, w: sel.pw, h: sel.ph }),
          cam: r.cam || null, cl: r.cl, held: !!test._heldRun, win: r.win ? { turned: !!r.win.obj.turned } : null,
          signMode: !!r.signMode, sign: r.sign && r.sign.land ? { left: r.sign.land.left, top: r.sign.land.top, k: r.sign.land.k, scroll: r.sign.info.scroll, qSwitch: r.sign.qSwitch, free: !!(r.sign.free && r.q >= r.sign.qSwitch - 1e-9), rect: (() => { const b = (r.sign.free && r.q >= r.sign.qSwitch - 1e-9 ? r.sign.free : r.sign.el).getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height }; })() } : null,
          canonMode: !!r.canonMode, masked: !!r.masked, maskQuad: r.maskQuad || null, clipPath: r.live ? r.live.el.style.clipPath : null,
          maskDropped: !!r.maskDropped, maskThrough: !!r.maskThrough, canonFallback: !!r.canonFallback, sizeStrength: viewer() && viewer()._portalSize ? viewer()._portalSize.strength : 0,
          worldHidden: r.world.style.visibility === "hidden",
          canon: r.canon ? { delta: r.canon.delta, deltaFit: r.canon.deltaFit, rho0: r.canon.rho0, rho1: r.canon.rho1, rx0: r.canon.rx0, qCross: r.canon.qCross, depthBehindPlane: r.canon.depthBehindPlane, fPx: r.canon.fPx, Hc: r.canon.Hc, fN: r.canon.fN, E0: r.canon.E0, E1: r.canon.E1, P: r.canon.P, Ps: r.canon.Ps, O: r.canon.O, K: r.canon.K } : null,
          ui: r.ui ? { header: r.ui.header && r.ui.header.el.style.transform, sidebar: r.ui.sidebar && r.ui.sidebar.el.style.transform, hud: r.ui.view.style.getPropertyValue("--pt-hud") } : null,
        };
      },
      // Canonical 3D mode: data points → screen through the canonical camera (CSS pinhole) and
      // through deck's own current viewport, at the current q. Tests compare the two.
      project(points) {
        const r = run, V = viewer();
        if (!r || !r.canon || !V || !V.deck) return null;
        const q = r.q, vp = V.deck.getViewports()[0], cv = finalCanvasRect();
        return {
          q, viewportType: vp && vp.constructor && vp.constructor.name, canvas: cv,
          css: points.map((X) => canonProject(r, q, X)),
          deck: points.map((X) => { const s = vp.project([X[0], X[1], X[2] || 0]); return { x: cv.x + s[0], y: cv.y + s[1] }; }),
          aperture: apertureQuad(r, q), apertureDom: rectOf(r.slots[r.o.view].prev), apertureImgDom: (() => { const im = r.slots[r.o.view].prev.querySelector(".chooser-viewpreview-img"); return im ? rectOf(im) : null; })(),
          deckView: Array.from(vp.viewMatrix), fitView: r.canon.Vfit,
          pose: (() => { const p = canonPose(r, q); return { E: p.E, right: p.R[0], up: p.R[1], back: p.R[2] }; })(),
        };
      },
      canonIntrinsics, finalCanvasRect, applyRestPerspective,
      // 3D only: drive the deck camera to progress q (false when the dataset has no deck rig).
      swoopAt(q) { const r = run; if (!r) return false; r.deck = r.deck || deckBase(r); if (!r.deck) return false; lockDeck(r); applyDeck(r, q); return true; },
      // The camera rig at progress q: outer camera (container px) and, for 3D, the deck camera.
      rig(q) {
        const r = run;
        if (!r || !(r.canon || (r.cam && r.cam.E1))) return null;
        const o = r.canon ? { E: canonPose(r, clamp01(q)).E, L: r.canon.O, pitchDeg: 0, yawDeg: 0 } : rigPose(r, clamp01(q));
        const out = { outer: { E: o.E, L: o.L, pitchDeg: o.pitchDeg, yawDeg: o.yawDeg }, deck: null };
        if (r.canon) {
          const p = canonPose(r, clamp01(q)), fwd = vmul(p.R[2], -1);
          out.canon = { E: p.E, forward: fwd, up: p.R[1], pitchDeg: (Math.asin(-fwd.y) * 180) / Math.PI, yawDeg: (Math.atan2(fwd.x, -fwd.z) * 180) / Math.PI, qCross: r.canon.qCross, O: r.canon.O, distToObject: vlen(vsub(r.canon.O, p.E)) };
          out.deck = { viewState: r.deck.vs, viewMatrix: canonDeckView(r, clamp01(q)) };
          return out;
        }
        if (r.tilt) {
          const h = hump(clamp01(q)), st = tiltState(r, clamp01(q));
          out.tilt = { h, tiltDeg: r.tilt.sign * TILT_DEG * h, sign: r.tilt.sign, zoomFactor: Math.pow(2, st.zoom - r.tilt.base.zoom), zoomCap: r.tilt.zoomCap, viewState: st, base2d: r.tilt.vs0 };
        }
        if (r.deck) {
          const d = clamp01(q) >= 1 - 1e-9 || clamp01(q) <= Q_HOLD + 1e-9 ? { E: r.deck.E, L: r.deck.T, dist: r.deck.dist, viewState: r.deck.vs } : deckPose(r, clamp01(q));
          out.deck = { E: d.E, L: d.L, dist: d.dist, viewState: d.viewState, lookDir: vnorm(vsub(d.L, d.E)) };
        }
        return out;
      },
      consts: { Q_HOLD, TRAVEL_MS, TRAVEL_2D_MS, T_HOLD, RIGS, TILT_DEG, TILT_ZOOM, TILT_Q0, TILT_Q1, FOVY_DEG, START_PITCH_DEG, START_FIT, UI_IN, SIZE_MIN_PX, SIZE_FADE_MS, SIZE_Q0, MASK_OPEN },
    },
  };
})();
