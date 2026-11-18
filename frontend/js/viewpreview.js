"use strict";

// VIEWPREVIEW — Choose-a-View full-screen preview manager.
//
// Gives the chooser real static captures of the initial Spatial Viewer /
// Sample Quality Control screens as its previews. Deliberately its OWN
// module, separate from QCPREVIEW (the small 2x2 metric-chart renderer, used
// as the fallback while a capture doesn't exist yet) and from THUMBS/the Home
// carousel.
//
// ARCHITECTURE
//   A single OFFSCREEN, same-origin <iframe> (position far outside the
//   viewport, never display:none — WebGL/layout do not render reliably in a
//   display:none frame) loads THIS SAME app (index.html) a second time, with
//   a `?pv_capture=1&pv_view=…&pv_dataset=…&pv_theme=…` query string. That
//   query string is the ONLY signal the capture frame acts on: it applies
//   the requested theme, opens the requested dataset directly into the
//   requested view (bypassing the chooser entirely — see the "CAPTURE MODE"
//   section below), waits for that view's own readiness gates, rasterizes it
//   (frontend/js/domcapture.js), uploads the result to the backend, and
//   posts ONE message back to the parent with the outcome. The parent never
//   navigates its own visible window anywhere — the user stays on the
//   chooser throughout, with no flicker, no visible navigation.
//
//   Only one capture frame job runs at a time (a global queue below), and it
//   always processes the CURRENTLY SELECTED chooser card first. A cache hit
//   never touches the iframe at all — it resolves from the status endpoint
//   alone.
//
// SECURITY
//   The capture frame communicates results via window.postMessage. The
//   parent's listener accepts a message only when ALL of these hold:
//     - event.origin === location.origin (same-origin; this app is never
//       framed cross-origin and never expects a cross-origin capture frame)
//     - event.source === the exact iframe.contentWindow this manager created
//     - event.data.source === MESSAGE_SOURCE (a private, unguessable-in-
//       practice tag; still not treated as authorization by itself — origin
//       + source are what actually gate trust)
//   The capture frame likewise never trusts anything from window.opener /
//   parent beyond its own URL — there is no parent-to-frame message channel
//   at all, only frame-to-parent.
//
// RECURSION GUARD
//   window.PV_CAPTURE is set (module scope, read once at parse time from
//   location.search) whenever THIS document itself was loaded as a capture
//   frame. VIEWPREVIEW.request() checks it and no-ops immediately — a
//   capture frame opening Spatial or QC must never itself try to generate
//   (and therefore load a THIRD nested capture frame for) a preview.
if (typeof window.PV_CAPTURE === "undefined") {
  window.PV_CAPTURE = (() => {
    const p = new URLSearchParams(location.search);
    if (p.get("pv_capture") !== "1") return null;
    const view = p.get("pv_view");
    const dataset = p.get("pv_dataset");
    const theme = p.get("pv_theme");
    if ((view !== "spatial" && view !== "qc") || !dataset ||
        (theme !== "dark" && theme !== "light")) return null;
    return { view, dataset, theme };
  })();
}

const VIEW_PREVIEW_SCHEMA_VERSION = 1;
// 3D Spatial captures are the Split View portal's START view (portaltransition.js, CAPTURE): what
// the start camera sees through the resting window, in the window's plane, without the viewer's
// chrome. This tag is stored with each such capture; a capture without it (or with an older tag)
// is stale FOR 3D SPATIAL ONLY — 2D Spatial and QC captures are untouched by it.
const VIEW_PREVIEW_SPATIAL3D_COMPOSITION = "spatial3d-canon-6";
// Capture at a sharp, deterministic 16:10 size; store/serve a smaller one of
// the same ratio (1440x900 → 960x600).
const VIEW_PREVIEW_CAPTURE_W = 1440, VIEW_PREVIEW_CAPTURE_H = 900;
const VIEW_PREVIEW_OUT_W = 960, VIEW_PREVIEW_OUT_H = 600;
const VIEW_PREVIEW_MESSAGE_SOURCE = "pv-view-preview-capture-v1";
const VIEW_PREVIEW_CAPTURE_TIMEOUT_MS = 25000;

function pvSleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function pvNextFrame() { return new Promise(r => requestAnimationFrame(r)); }
async function pvNextFrames(n) { for (let i = 0; i < n; i++) await pvNextFrame(); }

async function pvWaitImagesDecoded(root) {
  const imgs = Array.from(root.querySelectorAll("img"));
  await Promise.all(imgs.map(img => {
    if (img.complete && img.naturalWidth > 0) return Promise.resolve();
    if (img.decode) return img.decode().catch(() => {});
    return new Promise(res => {
      img.addEventListener("load", res, { once: true });
      img.addEventListener("error", res, { once: true });
    });
  }));
}

// ============================================================================
// CAPTURE MODE — runs only inside the offscreen capture frame itself.
// ============================================================================
if (window.PV_CAPTURE) {
  const post = (payload) => {
    try { parent.postMessage({ source: VIEW_PREVIEW_MESSAGE_SOURCE, ...payload }, location.origin); }
    catch (e) { /* parent gone (job already timed out / frame being torn down) — nothing to do */ }
  };

  // 3D Spatial: the portal's start view, rendered into the resting window's plane. `win` is the
  // window measured from the chooser DOM beforehand (pvRunCapture). Resolves null when the
  // canonical camera is unavailable, and the plain composition is used instead.
  async function pvCaptureSpatial3dCanon(dataset, win) {
    const P = typeof PORTALTRANSITION !== "undefined" && PORTALTRANSITION.capture;
    if (!P || !win || !VIEWER.view3D) return null;
    const W = VIEW_PREVIEW_CAPTURE_W, H = VIEW_PREVIEW_CAPTURE_H;
    const root = document.getElementById("view-viewer");
    const K = P.canonIntrinsics ? P.canonIntrinsics() : null;     // the FINAL layout's intrinsics, before the chrome goes
    // UI start state: no header, no sidebar, no HUD — the canvas takes the whole frame
    root.classList.add("pt-canon"); root.style.setProperty("--pt-hud", "0");
    const header = root.querySelector(":scope > .viewer-header"), sidebar = document.getElementById("viewer-sidebar");
    if (header) header.style.display = "none";
    if (sidebar) sidebar.style.display = "none";
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !(VIEWER.deck && VIEWER.deck.canvas && Math.abs(VIEWER.deck.canvas.clientWidth - W) <= 1 && Math.abs(VIEWER.deck.canvas.clientHeight - H) <= 1)) await pvSleep(50);
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    const cam = P.captureCamera3d(win, W, H, K);
    if (!cam) return null;
    const PV = P.portalViewClass();
    // the window's plane has ~1.8 px per screen px at 1440×900: cells are drawn that much larger
    // (and the size floor is a screen-px floor), so they land on screen at their live size
    const af = cam.info.affine, sizeScale = Math.sqrt(Math.abs(af.a * af.d - af.b * af.c)) || 1;
    VIEWER._portalSize = { strength: 1, minPx: cam.minPx * sizeScale, sizeScale };
    VIEWER.deck.setProps({ views: [new PV({ id: "3d", controller: false, orbitAxis: "Z", viewMatrix: cam.viewMatrix, projectionMatrix: cam.projectionMatrix, focalDistance: cam.focalDistance, near: cam.near, far: cam.far })] });
    try { VIEWER.deck.redraw("portal-capture"); } catch (e) { /* no frame yet */ }
    await VIEWER._waitForRenderFrame(3000); await pvNextFrames(2); await VIEWER._waitForRenderFrame(3000);
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    const dataUrl = await SCREENSHOT._captureCanvasTransparent();
    const out = document.createElement("canvas"); out.width = W; out.height = H;
    const ctx = out.getContext("2d");
    // the canvas's background, warped into the window's plane (its radial lift by the affine part of the map)
    const wrap = document.getElementById("viewer-canvas-wrap");
    const wcs = wrap ? getComputedStyle(wrap) : null;
    const m = wcs && /^radial-gradient\(\s*([\d.]+)%\s+([\d.]+)%\s+at\s+([\d.]+)%\s+([\d.]+)%\s*,\s*(.+?)\s+0%\s*,\s*(.+?)\s+([\d.]+)%\s*\)$/s.exec(wcs.backgroundImage || "");
    ctx.fillStyle = (m ? m[6] : (wcs && wcs.backgroundColor)) || "#000";
    ctx.fillRect(0, 0, W, H);
    if (m && wrap) {
      const r = wrap.getBoundingClientRect(), af = cam.info.affine;
      const rx = r.width * parseFloat(m[1]) / 100, ry = r.height * parseFloat(m[2]) / 100;
      const cx = r.left + r.width * parseFloat(m[3]) / 100, cy = r.top + r.height * parseFloat(m[4]) / 100;
      ctx.save();
      ctx.setTransform(af.a, af.b, af.c, af.d, af.e, af.f);     // screen → image
      ctx.translate(cx, cy); ctx.scale(1, ry / rx);
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, rx);
      g.addColorStop(0, m[5]); g.addColorStop(parseFloat(m[7]) / 100, m[6]); g.addColorStop(1, m[6]);
      ctx.fillStyle = g; ctx.fillRect(-4 * rx, -4 * rx, 8 * rx, 8 * rx);
      ctx.restore();
    }
    const img = await new Promise((res, rej) => { const im = new Image(); im.onload = () => res(im); im.onerror = () => rej(new Error("canvas image failed")); im.src = dataUrl; });
    // blank guard: deck must have drawn SOMETHING (a ten-cell dataset is a handful of pixels — the
    // whole-image content test of the plain composition would call that blank)
    const probe = document.createElement("canvas"); probe.width = 180; probe.height = 112;
    probe.getContext("2d").drawImage(img, 0, 0, 180, 112);
    const pd = probe.getContext("2d").getImageData(0, 0, 180, 112).data;
    let drawn = 0; for (let i = 3; i < pd.length; i += 4) if (pd[i] > 0) drawn++;
    if (drawn === 0) throw new Error("3D portal capture looks blank (deck drew nothing)");
    ctx.drawImage(img, 0, 0, W, H);
    return { canvas: out, composition: VIEW_PREVIEW_SPATIAL3D_COMPOSITION, info: Object.assign({ sizeScale }, cam.info) };
  }

  async function pvCaptureSpatial(dataset, win) {
    await openDataset(dataset);
    const okNow = () => typeof VIEWER !== "undefined" && VIEWER._captureReadinessOk &&
      VIEWER._captureReadinessOk(dataset, false);
    const deadline = Date.now() + VIEW_PREVIEW_CAPTURE_TIMEOUT_MS;
    while (Date.now() < deadline && !okNow()) await pvSleep(50);
    if (!okNow()) throw new Error("spatial viewer did not reach readiness in time");
    if (VIEWER._waitForRenderFrame) await VIEWER._waitForRenderFrame(3000);
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    await pvNextFrames(2);
    if (!(VIEWER._captureReadinessOk && VIEWER._captureReadinessOk(dataset, true))) {
      throw new Error("spatial viewer lost readiness after render wait");
    }
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const root = document.getElementById("view-viewer");
    await pvWaitImagesDecoded(root);
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    await pvNextFrames(2);
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");

    if (VIEWER.view3D && win) {
      const canon = await pvCaptureSpatial3dCanon(dataset, win);
      if (canon) return canon;
    }

    const wrap = document.getElementById("viewer-canvas-wrap");
    const bg = wrap ? getComputedStyle(wrap).backgroundColor : "";
    // The deck.gl WebGL canvas is deliberately NOT left to html2canvas's own
    // <canvas> handling (unreliable for a live WebGL context) — captured
    // instead through the same primitive SCREENSHOT itself uses for a plain
    // canvas-only snapshot, then composited on top of html2canvas's
    // DOM/chrome render at the canvas's own on-screen position. The canvas's
    // own pixels carry real transparency where deck drew nothing, so its
    // screen rect is filled with the viewer's actual background colour first.
    const overrides = [];
    if (typeof SCREENSHOT !== "undefined" && SCREENSHOT._captureCanvasTransparent &&
        VIEWER.deck && VIEWER.deck.canvas) {
      try {
        const dataUrl = await SCREENSHOT._captureCanvasTransparent();
        overrides.push({ element: VIEWER.deck.canvas, dataUrl, fillBackground: bg });
      } catch (e) { console.error("[viewpreview] deck.gl canvas capture failed", e); }
    }
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    const canvas = await DOMCAPTURE.capture(root, {
      width: VIEW_PREVIEW_CAPTURE_W, height: VIEW_PREVIEW_CAPTURE_H, backgroundColor: bg, overrides,
    });
    if (VIEWER.meta?.name !== dataset) throw new Error("dataset changed during capture");
    if (typeof SCREENSHOT !== "undefined" && SCREENSHOT._hasContentPixels && !SCREENSHOT._hasContentPixels(canvas)) {
      throw new Error("capture looks blank");
    }
    return { canvas, composition: null };
  }

  // For a 3D Spatial capture the resting chooser's window is measured first (the chooser opens in
  // this frame exactly as it does for the user: same layout, same canonical perspective).
  async function pvMeasureRestWindow(dataset) {
    let entry = null;
    try { entry = ((await apiGET("/api/datasets")).datasets || []).find((e) => e.name === dataset) || null; } catch (e) { entry = null; }
    if (!entry || entry.spatial_mode !== "3d" || typeof openViewChooser !== "function") return null;
    if (typeof PORTALTRANSITION === "undefined" || !PORTALTRANSITION.capture) return null;
    await openViewChooser(dataset);
    await pvNextFrames(2); await pvSleep(450);     // the view's entrance
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    // the chooser's layout settles as its content arrives (QC summary charts, fonts): wait until the
    // window's box has been still for a while — the same box the user's chooser shows at rest
    const prev = document.querySelector("#chooser-spatial .chooser-preview");
    let last = "", still = 0; const t0 = Date.now();
    while (Date.now() - t0 < 8000) {
      const b = prev ? prev.getBoundingClientRect() : null;
      const sig = b ? [b.left, b.top, b.width, b.height].map((v) => v.toFixed(2)).join(",") : "";
      still = sig === last ? still + 1 : 0; last = sig;
      if (still >= 6) break;        // ~600 ms unchanged
      await pvSleep(100);
    }
    await pvNextFrames(2);
    return PORTALTRANSITION.capture.measureRestWindow("spatial", VIEW_PREVIEW_CAPTURE_W, VIEW_PREVIEW_CAPTURE_H);
  }

  async function pvCaptureQc(dataset) {
    await openQualityControl(dataset);
    const deadline = Date.now() + VIEW_PREVIEW_CAPTURE_TIMEOUT_MS;
    while (Date.now() < deadline && !(QC.name === dataset && QC.readyPhase)) await pvSleep(50);
    if (QC.name !== dataset || !QC.readyPhase) throw new Error("QC did not reach a terminal state in time");
    if (QC.readyPhase !== "ready") throw new Error(`QC phase '${QC.readyPhase}' is not capturable`);
    if (QC.mountPromise) await QC.mountPromise;
    if (QC.name !== dataset) throw new Error("dataset changed during capture");
    if (document.fonts && document.fonts.ready) await document.fonts.ready;
    const root = document.getElementById("view-qc");
    await pvWaitImagesDecoded(root);
    if (QC.name !== dataset) throw new Error("dataset changed during capture");
    await pvNextFrames(2);
    if (QC.name !== dataset) throw new Error("dataset changed during capture");

    const canvas = await DOMCAPTURE.capture(root, {
      width: VIEW_PREVIEW_CAPTURE_W, height: VIEW_PREVIEW_CAPTURE_H,
    });
    if (QC.name !== dataset) throw new Error("dataset changed during capture");
    if (typeof SCREENSHOT !== "undefined" && SCREENSHOT._hasContentPixels && !SCREENSHOT._hasContentPixels(canvas)) {
      throw new Error("capture looks blank");
    }
    return canvas;
  }

  function pvDownscale(canvas, w, h) {
    const out = document.createElement("canvas");
    out.width = w; out.height = h;
    out.getContext("2d").drawImage(canvas, 0, 0, w, h);
    return out;
  }

  // Flattens a capture onto a solid, fully-opaque fill of the CURRENT
  // theme's own page background before it is ever saved. html2canvas's
  // output here is NOT reliably fully opaque end-to-end — its alpha can fall
  // short of 255 uniformly across the whole image, not only at edges, even
  // though every element involved resolves a fully opaque
  // `background-color` in the live DOM (#view-qc, body). A translucent PNG
  // would let the decorative preview mounted underneath (QCPREVIEW's
  // mini-charts — see the chooser's `.chooser-viewpreview-img` overlay in
  // style.css) show through even at the overlay's full CSS opacity. Baking a
  // solid background into the saved file — once, here, before upload —
  // removes the possibility entirely, for every consumer of this file.
  // Cheap no-op for an already-opaque capture (the Spatial path): drawing an
  // opaque image over a same-color solid fill reproduces the same pixels.
  function pvFlattenOpaque(canvas) {
    const out = document.createElement("canvas");
    out.width = canvas.width; out.height = canvas.height;
    const ctx = out.getContext("2d");
    ctx.fillStyle = getComputedStyle(document.body).backgroundColor;
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0);
    return out;
  }

  async function pvRunCapture() {
    const { view, dataset, theme } = window.PV_CAPTURE;
    try {
      // Deliberately NOT the shared applyTheme(theme): that function's side
      // effects include `STORE.set("ui.theme", theme)` — since the capture
      // frame is same-origin, that would silently overwrite the REAL user's
      // stored theme preference with whatever theme this one capture job
      // happened to be generating, the next time anything in this app calls
      // applyTheme(STORE.get("ui.theme")) (initApp() does, on every real
      // page load). All that's actually needed to make CSS resolve
      // correctly for the capture is the class toggle those rules key off.
      document.body.classList.toggle("theme-light", theme === "light");
      const win = view === "spatial" ? await pvMeasureRestWindow(dataset) : null;
      const res = view === "spatial" ? await pvCaptureSpatial(dataset, win) : await pvCaptureQc(dataset);
      const rawFull = res && res.canvas ? res.canvas : res;
      const composition = (res && res.composition) || null;
      const full = pvFlattenOpaque(rawFull);
      const out = pvDownscale(full, VIEW_PREVIEW_OUT_W, VIEW_PREVIEW_OUT_H);
      const blob = await new Promise((resolve, reject) =>
        out.toBlob(b => b ? resolve(b) : reject(new Error("toBlob returned null")), "image/png"));
      const resp = await fetch(
        `/api/datasets/${encodeURIComponent(dataset)}/view-previews/${view}/${theme}` + (composition ? `?composition=${encodeURIComponent(composition)}` : ""),
        { method: "POST", headers: { "Content-Type": "image/png" }, body: blob });
      const j = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(j.error || `HTTP ${resp.status}`);
      post({ ok: true, dataset, view, theme, cacheVersion: j.cache_version });
    } catch (e) {
      post({ ok: false, dataset, view, theme, error: (e && e.message) || String(e) });
    }
  }

  // Run once the app's own boot (initApp, registered earlier in the same
  // DOMContentLoaded queue) has finished — in particular after its own
  // applyTheme(STORE theme) call, which pvRunCapture's applyTheme(theme)
  // must be the LAST word on, not the first.
  document.addEventListener("DOMContentLoaded", () => { pvRunCapture(); });
}

// ============================================================================
// PARENT-SIDE MANAGER — the public API app.js's chooser code calls.
// ============================================================================
const VIEWPREVIEW = (() => {
  const cache = new Map();          // `${dataset}|${view}|${theme}` -> status entry (see _normalizeVariant)
  const statusInFlight = new Map(); // dataset -> Promise<status JSON>, dedupes concurrent GETs
  const queue = [];                 // [{dataset, view, theme, resolveKey}]
  const listeners = new Map();      // key -> Set<fn(entry)>  (fn re-validates staleness itself before touching the DOM)
  let active = null;                // key currently generating, or null
  let iframe = null;
  let iframeHost = null;
  let pendingJob = null;            // {dataset, view, theme, resolve, reject, timer}

  function key(dataset, view, theme) { return `${dataset}|${view}|${theme}`; }

  function currentTheme() {
    return document.body.classList.contains("theme-light") ? "light" : "dark";
  }

  function notify(k) {
    const entry = cache.get(k) || { status: "missing" };
    const set = listeners.get(k);
    if (!set) return;
    for (const fn of Array.from(set)) { try { fn(entry); } catch (e) { console.error("[viewpreview]", e); } }
  }

  async function fetchStatus(dataset) {
    if (statusInFlight.has(dataset)) return statusInFlight.get(dataset);
    const p = (async () => {
      try {
        const resp = await fetch(`/api/datasets/${encodeURIComponent(dataset)}/view-previews`);
        if (!resp.ok) return null;
        return await resp.json();
      } catch (e) { return null; }
      finally { statusInFlight.delete(dataset); }
    })();
    statusInFlight.set(dataset, p);
    return p;
  }

  // A stored capture is usable iff: the file exists, its schema_version
  // matches the CURRENT VIEW_PREVIEW_SCHEMA_VERSION (a composition change
  // bumps this to invalidate every existing file at once — see the backend's
  // own copy of this constant, which is the one actually enforced; the
  // frontend copy here is only used for this display-side comparison), and
  // its recorded fingerprint matches the dataset's CURRENT fingerprint for
  // that view (cells.bin mtime for spatial, qc.json mtime for QC).
  function isFresh(variant, view, statusJson, composition) {
    if (!variant || !variant.available) return false;
    if (variant.schema_version !== VIEW_PREVIEW_SCHEMA_VERSION) return false;
    // a composition the caller requires (3D Spatial: the portal's start view) must match exactly;
    // callers that require none accept any stored capture of the current schema
    if (composition && variant.composition !== composition) return false;
    const currentFp = statusJson && statusJson.fingerprint && statusJson.fingerprint[view];
    if (currentFp == null) return false;            // unknown fingerprint ⇒ can't prove freshness ⇒ treat as stale
    return variant.fingerprint === currentFp;
  }

  // Once the queue has drained the capture frame is torn down: its deck.gl instance finalized, the
  // frame (and with it its WebGL context, timers and listeners) removed. The next request creates a
  // fresh one — nothing idles in the background between captures.
  const stats = { jobs: 0, lastMs: 0, teardowns: 0 };
  function releaseIframe() {
    if (!iframe) return;
    try { const V = iframe.contentWindow && iframe.contentWindow.VIEWER; if (V && V.deck && typeof V.deck.finalize === "function") V.deck.finalize(); } catch (e) { /* frame already gone */ }
    try { iframe.src = "about:blank"; } catch (e) { /* ignore */ }
    iframe.remove();
    iframe = null;
    window.removeEventListener("message", onMessage);
    if (iframeHost) { iframeHost.remove(); iframeHost = null; }
    stats.teardowns++;
  }
  function ensureIframe() {
    if (iframe) return iframe;
    iframeHost = document.getElementById("view-preview-capture-host");
    if (!iframeHost) {
      iframeHost = document.createElement("div");
      iframeHost.id = "view-preview-capture-host";
      // Far outside the viewport, never display:none (WebGL/layout need a
      // real box to render into), not reachable by keyboard or a screen
      // reader, and inert to pointer events.
      iframeHost.setAttribute("aria-hidden", "true");
      iframeHost.style.cssText =
        `position:fixed; left:-10000px; top:-10000px; width:${VIEW_PREVIEW_CAPTURE_W}px; ` +
        `height:${VIEW_PREVIEW_CAPTURE_H}px; overflow:hidden; pointer-events:none;`;
      document.body.appendChild(iframeHost);
    }
    iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.setAttribute("tabindex", "-1");
    try { iframe.inert = true; } catch (e) { /* older browsers — aria-hidden + tabindex still hold */ }
    iframe.style.cssText = `width:${VIEW_PREVIEW_CAPTURE_W}px; height:${VIEW_PREVIEW_CAPTURE_H}px; border:0;`;
    iframeHost.appendChild(iframe);
    window.addEventListener("message", onMessage);
    return iframe;
  }

  function onMessage(event) {
    if (event.origin !== location.origin) return;
    if (!iframe || event.source !== iframe.contentWindow) return;
    const d = event.data;
    if (!d || d.source !== VIEW_PREVIEW_MESSAGE_SOURCE) return;
    if (!pendingJob || pendingJob.dataset !== d.dataset || pendingJob.view !== d.view || pendingJob.theme !== d.theme) {
      return;   // a message for a job we've already timed out / moved past
    }
    clearTimeout(pendingJob.timer);
    const job = pendingJob;
    pendingJob = null;
    if (d.ok) job.resolve(d.cacheVersion);
    else job.reject(new Error(d.error || "capture failed"));
  }

  function runJob(dataset, view, theme) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingJob && pendingJob.dataset === dataset && pendingJob.view === view && pendingJob.theme === theme) {
          pendingJob = null;
        }
        reject(new Error("view-preview capture timed out"));
      }, VIEW_PREVIEW_CAPTURE_TIMEOUT_MS + 5000);
      pendingJob = { dataset, view, theme, resolve, reject, timer };
      const frame = ensureIframe();
      const qs = new URLSearchParams({
        pv_capture: "1", pv_view: view, pv_dataset: dataset, pv_theme: theme,
      });
      // A fresh navigation (not a hash/search-only change) so the frame's
      // whole app re-boots cleanly for every job — no state from a previous
      // capture can leak into the next one.
      frame.src = `${location.pathname}?${qs.toString()}`;
    });
  }

  async function pump() {
    if (active || queue.length === 0) return;
    const job = queue.shift();
    active = key(job.dataset, job.view, job.theme);
    cache.set(active, { status: "generating" });
    notify(active);
    const t0 = performance.now();
    try {
      const cacheVersion = await runJob(job.dataset, job.view, job.theme);
      cache.set(active, { status: "ready", cacheVersion });
      stats.jobs++; stats.lastMs = performance.now() - t0;
    } catch (e) {
      // A failed capture is retryable later (a later openViewChooser() call
      // sees "error", not "ready", and will re-enqueue) but must not spam —
      // see request()'s own re-check against the freshly-fetched status.
      cache.set(active, { status: "error", error: (e && e.message) || String(e) });
    }
    notify(active);
    active = null;
    if (queue.length) pump(); else releaseIframe();
  }

  function enqueue(dataset, view, theme, priority) {
    const k = key(dataset, view, theme);
    if (active === k) return;                              // already running
    if (queue.some(j => key(j.dataset, j.view, j.theme) === k)) return;  // already queued
    if (priority) queue.unshift({ dataset, view, theme });
    else queue.push({ dataset, view, theme });
    pump();
  }

  return {
    /**
     * Request the preview for (dataset, view) in the CURRENT theme. Calls
     * `onUpdate(entry)` zero or more times as the state changes — on a cache
     * hit, once, synchronously-ish, with {status:'ready', cacheVersion}; on
     * a miss, first with {status:'missing'} or {status:'generating'}, later
     * with {status:'ready', cacheVersion} or {status:'error', error}.
     *
     * `onUpdate` is called EVERY time this entry's state changes for as long
     * as the caller keeps this registration — the caller (app.js) is
     * responsible for re-checking its own "is this still the dataset/card
     * the user is looking at" condition before touching the DOM, the same
     * staleness discipline every other async path in this codebase already
     * follows (see openViewChooser's own `CHOOSER.name !== name` guards).
     * There is deliberately no dataset/theme comparison INSIDE this module —
     * it has no notion of "the current chooser selection", only of
     * (dataset, view, theme) keys, by design (kept decoupled from CHOOSER).
     *
     * Returns an `unsubscribe` function; call it when the caller stops
     * caring (dataset changed, chooser closed) so a late update never fires
     * into a detached callback.
     */
    request(dataset, view, onUpdate, opts = {}) {
      if (window.PV_CAPTURE) return () => {};   // never self-generate from inside a capture frame
      const theme = currentTheme();
      const k = key(dataset, view, theme);
      if (!listeners.has(k)) listeners.set(k, new Set());
      listeners.get(k).add(onUpdate);

      const cached = cache.get(k);
      if (cached && cached.status === "ready") onUpdate(cached);
      else onUpdate({ status: cached ? cached.status : "missing" });

      if (!cached || cached.status === "missing") {
        fetchStatus(dataset).then(statusJson => {
          if (!statusJson) { cache.set(k, { status: "error", error: "status fetch failed" }); notify(k); return; }
          const variant = statusJson.variants && statusJson.variants[`${view}-${theme}`];
          if (isFresh(variant, view, statusJson, opts.composition || null)) {
            cache.set(k, { status: "ready", cacheVersion: variant.cache_version });
            notify(k);
          } else {
            enqueue(dataset, view, theme, !!opts.priority);
          }
        });
      } else if (cached.status === "error" && opts.retry) {
        enqueue(dataset, view, theme, !!opts.priority);
      }

      return () => { const set = listeners.get(k); if (set) set.delete(onUpdate); };
    },

    /** URL for a ready cache entry, or null. Callers build this themselves
     * from the last {status:'ready', cacheVersion} update rather than
     * re-querying the manager, but this is offered for convenience/tests. */
    urlFor(dataset, view, theme, cacheVersion) {
      return `/datasets/${encodeURIComponent(dataset)}/view-previews/${view}-${theme}.png?v=${cacheVersion}`;
    },

    _debugState() {
      return { cache: new Map(cache), queue: queue.slice(), active, pendingJob: pendingJob && { ...pendingJob }, iframe: !!iframe, stats: { ...stats } };
    },
  };
})();
