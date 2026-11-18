// PointillViz — shared Specimen-preview renderer (THUMBS).
//
// ONE place that renders every Specimen preview (Grid card, Table row, View
// Chooser) at the correct orientation for its dataset. There is exactly one
// stored PNG per dataset (datasets/<name>/thumbnail.png, captured at some
// `base_angle`); this module presents that SAME image at the user's current
// per-dataset 2D Viewer rotation — it never creates or uploads another image,
// and a rotation change never alters thumbnail_version.
//
//   displayedAngle = ((savedViewerRotation - capturedBaseAngle) mod 360)
//
// where savedViewerRotation is the persistent per-dataset preference stored by
// the Viewer's rotation feature (STORE / pv_rot2d_<name>, values 0/90/180/270)
// and capturedBaseAngle is the angle recorded when the PNG was captured (0 for
// the generated fallback and for a first-open auto capture). 3D previews are
// never rotated.
//
// ---------------------------------------------------------------------------
// Fitting the SPECIMEN, not the screenshot rectangle
// ---------------------------------------------------------------------------
// A captured thumbnail is a 640x400 frame in which the tissue often occupies
// only part of the area, with wide empty margins. Fitting that whole
// rectangle would scale the empty margins rather than the specimen, and
// because the aperture is also 1.6:1, a 90/270 display would compound it with
// a further 0.625x shrink (min(W/H, H/W) for equal aspects), making the
// rotated tissue small.
//
// So this module measures the VISIBLE CONTENT BOUNDS of each PNG once, then:
//   1. re-renders the cropped content into a canvas at the preview's own size
//      times devicePixelRatio — margins are removed by cropping, and the bitmap
//      is resampled at display resolution rather than being blown up by CSS;
//   2. fits THAT content (its rotated width/height for the current angle) to
//      the live preview box with a small, consistent padding, scaling up as
//      readily as down, aspect preserved, centred.
// Rotation itself stays a CSS transform, so the 0.6 s rotate animation, the
// hover zoom (--thumb-hover) and all card styling still apply.
const THUMBS = {
  BASE_W: 640,
  BASE_H: 400,
  PAD_FRAC: 0.035,        // padding as a fraction of the preview's shorter side
  MAX_PAD: 10,            // ...clamped, so large cards don't gain a wide gutter
  BLEED: 0.015,           // keep a sliver around the content so edges aren't shaved
  CONTENT_TOL: 24,        // per-pixel colour distance that counts as "not background"
  MAX_CROPS: 24,          // LRU bound on cached crops (object URLs are revoked)
  MAX_BOUNDS: 64,         // LRU bound on measured content boxes (no URLs held)

  _els: new Set(),        // tracked <img> elements (carry data-ds / data-base-angle / data-is3d)
  _ro: null,              // ResizeObserver — refit when a card changes size
  _bounds: new Map(),     // src -> Promise<{x0,y0,cw,ch,W,H}|null>   (content bbox)
  _crops: new Map(),      // cacheKey -> Promise<{url,w,h}|null>      (cropped raster)
  _winWired: false,

  _observer() {
    if (this._ro || typeof ResizeObserver === "undefined") return this._ro;
    // Coalesce to at most ONE pass per animation frame: a resize storm (or a
    // Grid/Table switch) otherwise triggers a refit per entry per event.
    this._roPending = new Set();
    this._roRaf = 0;
    this._ro = new ResizeObserver((entries) => {
      for (const e of entries) if (e.target.__thumbImg) this._roPending.add(e.target.__thumbImg);
      if (this._roRaf) return;
      this._roRaf = requestAnimationFrame(() => {
        this._roRaf = 0;
        const batch = [...this._roPending];
        this._roPending.clear();
        for (const img of batch) this._applyOne(img);
      });
    });
    return this._ro;
  },

  // Viewport changes can alter a preview's box without resizing its own
  // element (layout reflow), so refit everything on window resize too.
  _wireWindow() {
    if (this._winWired || typeof window === "undefined") return;
    this._winWired = true;
    let raf = 0;
    window.addEventListener("resize", () => {
      if (raf) return;
      raf = requestAnimationFrame(() => { raf = 0; this.refreshAll(); });
    });
  },

  _savedAngle(name) {
    const v = (typeof STORE !== "undefined") ? STORE.get("pv_rot2d_" + name, 0) : 0;
    return [0, 90, 180, 270].includes(v) ? v : 0;
  },

  // Register an <img> for a dataset and apply the current orientation.
  //   baseAngle: the angle the stored PNG was captured at (0 for generated).
  //   is3d:      3D previews are shown without any CSS rotation.
  apply(img, name, baseAngle, is3d) {
    if (!img) return;
    // The ORIGINAL source is remembered separately: once a cropped render is
    // swapped in, img.src is no longer the stored PNG, and every later fit /
    // measurement must still refer back to the original.
    //
    // It is RE-DERIVED on every registration, not only on the first one. Grid
    // cards and Table rows are rebuilt per render, but the View Chooser
    // reuses ONE persistent <img> (#chooser-spatial-thumb) for every dataset:
    // a sticky origSrc would keep measuring, cropping and finally DISPLAYING
    // the first dataset ever previewed, painting a foreign specimen over the
    // correct PNG below.
    // `cropSrc` records the render this module installed itself, so its own
    // blob URL is never mistaken for a stored PNG.
    const cur = img.getAttribute("src") || "";
    const ownCrop = !!cur && cur === img.dataset.cropSrc;
    if (img.dataset.ds !== name) {            // element re-bound to another dataset
      delete img.dataset.origSrc;
      delete img.dataset.cropSrc;
    }
    if (!ownCrop) img.dataset.origSrc = cur;
    img.dataset.ds = name;
    img.dataset.baseAngle = String(baseAngle || 0);
    img.dataset.is3d = is3d ? "1" : "0";
    img.classList.add("pv-thumb");
    this._els.add(img);
    const container = img.parentElement;
    if (container && this._observer()) {
      container.__thumbImg = img; img.__thumbHost = container; this._ro.observe(container);
    }
    this._wireWindow();
    this._applyOne(img);
  },

  // Un-register a preview whose owner is emptying it (the View Chooser blanks
  // its single shared <img> on every dataset switch). Without this the element
  // stays tracked under the PREVIOUS dataset, and a later refreshAll() — a
  // window resize is enough — would re-crop that dataset's PNG and install it
  // as the src again, behind the fallback. In-flight fits are superseded via
  // the token, so a pending _measure/_crop can't write to it either.
  clear(img) {
    if (!img) return;
    img.__thumbToken = (img.__thumbToken || 0) + 1;
    this._els.delete(img);
    const host = img.__thumbHost;
    if (host && this._ro) { this._ro.unobserve(host); host.__thumbImg = null; }
    img.__thumbHost = null;
    delete img.dataset.ds;
    delete img.dataset.origSrc;
    delete img.dataset.cropSrc;
  },

  // =======================================================================
  // Content bounds — measured ONCE per source image.
  //
  // Background is taken from the median of the four corners (a capture always
  // has background there), and any pixel differing from it by more than
  // CONTENT_TOL, with non-trivial alpha, counts as specimen. Returns null when
  // nothing stands out, in which case the whole frame is fitted.
  // =======================================================================
  _measure(src) {
    if (this._bounds.has(src)) return this._bounds.get(src);
    const p = new Promise((resolve) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => {
        try {
          const W = im.naturalWidth, H = im.naturalHeight;
          if (!W || !H) return resolve(null);
          const c = document.createElement("canvas");
          c.width = W; c.height = H;
          const g = c.getContext("2d", { willReadFrequently: true });
          g.drawImage(im, 0, 0);
          const d = g.getImageData(0, 0, W, H).data;
          const at = (x, y) => { const o = (y * W + x) * 4; return [d[o], d[o + 1], d[o + 2]]; };
          const cor = [at(0, 0), at(W - 1, 0), at(0, H - 1), at(W - 1, H - 1)];
          const bg = [0, 1, 2].map(i => cor.map(v => v[i]).sort((a, b) => a - b)[1]);
          const dist = (c) => Math.abs(c[0] - bg[0]) + Math.abs(c[1] - bg[1]) + Math.abs(c[2] - bg[2]);
          // GUARD 1 — the background must be identifiable with confidence. If a
          // corner disagrees with the others, either the frame has a gradient
          // background or specimen reaches a corner; in both cases the derived
          // background is untrustworthy, so keep the ENTIRE original image
          // rather than risk cropping tissue.
          if (cor.some(c => dist(c) > this.CONTENT_TOL)) return resolve(null);
          let x0 = W, x1 = -1, y0 = H, y1 = -1, hits = 0;
          for (let y = 0; y < H; y++) {
            for (let x = 0; x < W; x++) {
              const o = (y * W + x) * 4;
              if (d[o + 3] <= 8) continue;
              const diff = Math.abs(d[o] - bg[0]) + Math.abs(d[o + 1] - bg[1]) + Math.abs(d[o + 2] - bg[2]);
              if (diff <= this.CONTENT_TOL) continue;
              hits++;
              if (x < x0) x0 = x; if (x > x1) x1 = x;
              if (y < y0) y0 = y; if (y > y1) y1 = y;
            }
          }
          if (x1 < 0 || y1 < 0) return resolve(null);
          // GUARD 2 — too little clearly-foreground signal to trust the bounds.
          if (hits < W * H * 0.002) return resolve(null);
          // GUARD 3 — content already reaches an edge: it may continue beyond
          // the captured frame, so there is no redundant margin to remove.
          if (x0 === 0 || y0 === 0 || x1 === W - 1 || y1 === H - 1) return resolve(null);
          // GUARD 4 — nothing meaningful to gain; don't re-encode for <5%.
          if (((x1 - x0 + 1) * (y1 - y0 + 1)) / (W * H) > 0.95) return resolve(null);
          // A small bleed keeps anti-aliased specimen edges intact.
          const bx = Math.round((x1 - x0 + 1) * this.BLEED), by = Math.round((y1 - y0 + 1) * this.BLEED);
          x0 = Math.max(0, x0 - bx); y0 = Math.max(0, y0 - by);
          x1 = Math.min(W - 1, x1 + bx); y1 = Math.min(H - 1, y1 + by);
          resolve({ x0, y0, cw: x1 - x0 + 1, ch: y1 - y0 + 1, W, H });
        } catch (_) { resolve(null); }   // tainted canvas etc. — fall back
      };
      im.onerror = () => resolve(null);
      im.src = src;
    });
    this._bounds.set(src, p);
    return p;
  },

  // =======================================================================
  // Cropped raster at display resolution.
  //
  // Keyed by every value that changes the result: source (which carries the
  // dataset AND its thumbnail_version), the target box, and devicePixelRatio.
  // An unrotated or differently sized cached render can therefore never be
  // reused as a final preview — rotation is applied afterwards, in CSS, from
  // the freshly computed fit.
  // =======================================================================
  _crop(src, b, boxW, boxH) {
    const dpr = Math.min(3, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
    // Quantise the box so a few px of layout jitter doesn't thrash the cache.
    const qw = Math.max(32, Math.round(boxW / 16) * 16);
    const qh = Math.max(32, Math.round(boxH / 16) * 16);
    const key = `${src}|${qw}x${qh}|${dpr}`;
    if (this._crops.has(key)) {
      const hit = this._crops.get(key);            // refresh LRU position
      this._crops.delete(key); this._crops.set(key, hit);
      return hit;
    }
    this._evict();
    const p = new Promise((resolve) => {
      const im = new Image();
      im.crossOrigin = "anonymous";
      im.onload = () => {
        try {
          // Render the content at the resolution it will actually occupy: the
          // longer preview edge (either orientation may be shown) x dpr, but
          // never beyond 4x the source's own pixels — upsampling past that only
          // enlarges a low-resolution bitmap without adding detail.
          const target = Math.max(qw, qh) * dpr;
          const scale = Math.min(target / Math.max(b.cw, b.ch), 4);
          const w = Math.max(1, Math.round(b.cw * scale));
          const h = Math.max(1, Math.round(b.ch * scale));
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          // A CPU-backed canvas, like _measure's. toBlob() on a GPU-backed one
          // reads the pixels back synchronously, and that readback queues
          // behind whatever the GPU is already drawing: next to the Home
          // Showcase's WebGL scene a single crop can block the main thread
          // and stall the carousel's slide.
          const g = c.getContext("2d", { willReadFrequently: true });
          g.imageSmoothingEnabled = true;
          g.imageSmoothingQuality = "high";
          g.drawImage(im, b.x0, b.y0, b.cw, b.ch, 0, 0, w, h);
          c.toBlob((blob) => {
            if (!blob) return resolve(null);
            resolve({ url: URL.createObjectURL(blob), w, h });
          }, "image/png");
        } catch (_) { resolve(null); }
      };
      im.onerror = () => resolve(null);
      im.src = src;
    });
    this._crops.set(key, p);
    return p;
  },

  // Bound the crop cache. Repeated window resizing produces a new
  // (size x dpr) key each time, so without eviction the canvases and their
  // object URLs would accumulate for the life of the session.
  _evict() {
    while (this._crops.size >= this.MAX_CROPS) {
      const oldest = this._crops.keys().next().value;         // Map keeps insertion order
      const p = this._crops.get(oldest);
      this._crops.delete(oldest);
      Promise.resolve(p).then(v => { if (v && v.url) URL.revokeObjectURL(v.url); }).catch(() => {});
    }
    while (this._bounds.size > this.MAX_BOUNDS) {
      this._bounds.delete(this._bounds.keys().next().value);
    }
  },

  // =======================================================================
  // Fit + orient one preview.
  // =======================================================================
  _applyOne(img) {
    // renderGrid() registers a preview while its card is still DETACHED (the
    // plate is appended afterwards), so "not connected" must not mean "drop
    // it" — that would empty _els and make refreshForDataset() a no-op, so
    // Home would never follow the Viewer's rotation. Only prune an
    // element that WAS live and has since been removed.
    if (!img.isConnected) {
      if (img.__thumbSeen) {
        this._els.delete(img);
        // Release the observer for a preview that has left the document —
        // Grid/Table switches replace every row and card wholesale.
        const host = img.__thumbHost;
        if (host && this._ro) { this._ro.unobserve(host); host.__thumbImg = null; }
        img.__thumbHost = null;
      }
      return;
    }
    img.__thumbSeen = true;
    const name = img.dataset.ds || "";
    const is3d = img.dataset.is3d === "1";
    const baseAngle = parseInt(img.dataset.baseAngle || "0", 10) || 0;
    const display = is3d ? 0 : ((((this._savedAngle(name) - baseAngle) % 360) + 360) % 360);
    img.style.setProperty("--thumb-rot", display + "deg");
    img.classList.toggle("pv-thumb-rot", display === 90 || display === 270);

    const c = img.parentElement;
    const W = c ? c.clientWidth : 0, H = c ? c.clientHeight : 0;
    const src = img.dataset.origSrc || img.getAttribute("src") || "";
    if (!W || !H || !src) { img.style.setProperty("--thumb-scale", "1"); return; }

    img.__thumbToken = (img.__thumbToken || 0) + 1;
    const token = img.__thumbToken;
    this._measure(src).then((b) => {
      if (img.__thumbToken !== token || !img.isConnected) return;     // superseded
      if (!b) { this._fit(img, display, this.BASE_W, this.BASE_H, W, H); return; }
      return this._crop(src, b, W, H).then((cr) => {
        if (img.__thumbToken !== token || !img.isConnected) return;
        if (cr) {
          // Remember it as OUR render, so a later apply() re-registration does
          // not mistake this blob URL for the dataset's stored PNG.
          img.dataset.cropSrc = cr.url;
          if (img.getAttribute("src") !== cr.url) img.setAttribute("src", cr.url);
          this._fit(img, display, cr.w, cr.h, W, H);
        } else {
          // Crop unavailable: still fit the measured CONTENT, not the frame.
          this._fit(img, display, b.cw, b.ch, W, H);
        }
      });
    });
  },

  // Scale so the content's ROTATED footprint fits the box minus padding.
  // For a w x h box at angle t the rotated extent is
  //   w' = |w·cos t| + |h·sin t|,   h' = |w·sin t| + |h·cos t|
  // exact for the 90/180/270 steps the UI offers, and correct for any
  // intermediate angle it might gain later.
  _fit(img, angleDeg, cw, ch, boxW, boxH) {
    // NOTHING is written to the element's width/height here. The preview is
    // pinned absolutely to its host in CSS, so its size can never feed back
    // into the host's intrinsic size — which would grow Table View rows on
    // every refit. Only the transform scale is set.
    const t = (angleDeg * Math.PI) / 180;
    const ct = Math.abs(Math.cos(t)), st = Math.abs(Math.sin(t));
    // The element is laid out `contain` inside the box, so its on-screen size
    // before our scale is the contain fit of cw x ch.
    const base = Math.min(boxW / cw, boxH / ch);
    const lw = cw * base, lh = ch * base;
    const rw = lw * ct + lh * st, rh = lw * st + lh * ct;
    const pad = Math.min(this.MAX_PAD, Math.min(boxW, boxH) * this.PAD_FRAC);
    const availW = Math.max(1, boxW - pad * 2), availH = Math.max(1, boxH - pad * 2);
    const s = Math.min(availW / rw, availH / rh);       // >1 scales up, <1 down
    img.style.setProperty("--thumb-scale", String(Number.isFinite(s) && s > 0 ? s : 1));
  },

  // Re-apply orientation to every tracked preview of one dataset — called when
  // the Viewer rotation changes, so Home stays in sync without a re-render or a
  // new capture.
  refreshForDataset(name) {
    for (const img of this._els) if (img.dataset.ds === name) this._applyOne(img);
  },

  // Refit every tracked preview (viewport change, layout reflow).
  refreshAll() {
    for (const img of this._els) this._applyOne(img);
  },

  // After a successful capture upload: point every tracked preview of this
  // dataset at the fresh PNG (new ?v= version busts the cache AND the crop
  // cache key), record the new base angle, and re-fit.
  onCaptureSaved(name, resp) {
    if (!resp) return;
    if (typeof updateDatasetEntry === "function") {
      updateDatasetEntry(name, {
        has_thumbnail: true,
        thumbnail_version: resp.thumbnail_version,
        thumbnail_source: resp.thumbnail_source || "viewer_capture",
        thumbnail_base_angle: resp.thumbnail_base_angle ?? 0,
      });
    }
    const bust = resp.thumbnail_version ? `?v=${resp.thumbnail_version}` : "";
    const base = String(resp.thumbnail_base_angle ?? 0);
    for (const img of this._els) {
      if (img.dataset.ds !== name) continue;
      img.dataset.baseAngle = base;
      img.dataset.origSrc = `/datasets/${encodeURIComponent(name)}/thumbnail.png${bust}`;
      delete img.dataset.cropSrc;             // the crop below is rebuilt from the new PNG
      img.setAttribute("src", img.dataset.origSrc);
      this._applyOne(img);
    }
  },
};

window.THUMBS = THUMBS;
