/* ==========================================================================
   plinthAssets.js — what the home Showcase's lit specimen is drawn from
   --------------------------------------------------------------------------
   The server builds, once per dataset, a decal / point cloud / tray into
   datasets/<name>/plinth/ (backend/plinth.py) and reports on it at
   GET /api/datasets/<name>/plinth. This module is the page's side of that:
   asking (and, while a build runs, asking again), and turning the files into
   three.js textures and typed arrays. It draws nothing.

   Textures are shared and reference-counted: an object built by the scene
   holds its textures until it is disposed, and a texture is freed on the GPU
   when its last holder lets go (see plinthScene.js's object cache).
   ========================================================================== */
(function () {
  "use strict";

  const POLL_MIN = 700, POLL_MAX = 2500;   // ms between polls while building

  const statusCache = new Map();   // name -> ready payload (for this page's life)
  const textures = new Map();      // url -> {promise, tex, refs}

  const url = (st, file) => st.base + encodeURIComponent(file) + "?v=" + encodeURIComponent(st.version);

  /**
   * The dataset's asset status. Resolves with the server's payload:
   *   {status:"ready", version, base, asset}
   *   {status:"error"|"unavailable", error}
   *   {status:"cancelled"}              — `signal` aborted while waiting
   * With `wait`, a build in progress is polled until it settles, reporting
   * {pct, msg} through `onProgress`. Without it, one request (which is enough
   * to queue the build server-side) and a {status:"building"} answer.
   */
  async function status(name, { wait = true, signal = null, onProgress = null } = {}) {
    if (statusCache.has(name)) return statusCache.get(name);
    let delay = POLL_MIN;
    for (;;) {
      if (signal && signal.aborted) return { status: "cancelled" };
      let r, body;
      try {
        r = await fetch(`/api/datasets/${encodeURIComponent(name)}/plinth`, { signal: signal || undefined });
        body = await r.json();
      } catch (e) {
        if (signal && signal.aborted) return { status: "cancelled" };
        return { status: "error", error: String(e && e.message || e) };
      }
      if (r.status === 200 && body.status === "ready") {
        statusCache.set(name, body);
        return body;
      }
      if (r.status !== 202) return Object.assign({ status: "error" }, body);
      if (onProgress) onProgress(body);
      if (!wait) return body;
      await new Promise((res) => {
        const t = setTimeout(res, delay);
        if (signal) signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true });
      });
      delay = Math.min(POLL_MAX, delay * 1.35);
    }
  }

  /** Forget cached statuses (one dataset, or all) so the next ask re-checks
   *  freshness — a palette edit or re-import makes the server rebuild. */
  function forget(name) { if (name == null) statusCache.clear(); else statusCache.delete(name); }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.decoding = "async";
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("could not load " + src));
      img.src = src;
    });
  }

  function share(key, make) {
    let e = textures.get(key);
    if (!e) {
      e = { refs: 0, tex: null, promise: null };
      e.promise = make().then((tex) => { e.tex = tex; return tex; },
                              (err) => { textures.delete(key); throw err; });
      textures.set(key, e);
    }
    e.refs++;
    return e.promise;
  }

  /** Drop one reference; the GPU copy goes with the last one. */
  function release(tex) {
    if (!tex) return;
    for (const [key, e] of textures) {
      if (e.tex !== tex) continue;
      if (--e.refs <= 0) { textures.delete(key); tex.dispose(); }
      return;
    }
    tex.dispose();   // not shared (built by the scene itself)
  }

  /**
   * A tissue decal: the colour PNG (each pixel's dominant cell type, exact
   * palette) with the alpha PNG's coverage folded in on a canvas. The canvas
   * holds premultiplied pixels and is uploaded as such, so mip levels never
   * darken antialiased edges (the scene blends ONE / ONE_MINUS_SRC_ALPHA).
   */
  /** The decal's composite canvas (colour with the alpha folded in, straight alpha): also what the
   *  Split View's live 2D window draws (portalwindow.js, a deck.gl BitmapLayer). Not shared/cached:
   *  the window keeps its own for the chooser's life. */
  async function decalCanvas(st, role) {
    const files = st.asset.files;
    const cUrl = url(st, files[role + "_color"]), aUrl = url(st, files[role + "_alpha"]);
    const [ci, ai] = await Promise.all([loadImage(cUrl), loadImage(aUrl)]);
    const c = document.createElement("canvas");
    c.width = ci.naturalWidth; c.height = ci.naturalHeight;
    const g = c.getContext("2d");
    g.drawImage(ci, 0, 0);
    g.globalCompositeOperation = "destination-in";
    g.drawImage(ai, 0, 0, c.width, c.height);
    g.globalCompositeOperation = "source-over";
    return c;
  }
  function decal(st, role, anisotropy) {
    const cUrl = url(st, st.asset.files[role + "_color"]);
    return share(cUrl, async () => {
      const c = await decalCanvas(st, role);
      const tex = new THREE.CanvasTexture(c);
      tex.premultiplyAlpha = true;
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.anisotropy = anisotropy || 1;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.userData = { width: c.width, height: c.height };
      return tex;
    });
  }

  /** A baked shadow or footprint: grey PNG, grey value = shadow alpha. */
  function shadow(st, role) {
    const u = url(st, st.asset.files[role]);
    return share(u, async () => {
      const img = await loadImage(u);
      const tex = new THREE.Texture(img);
      tex.minFilter = THREE.LinearMipmapLinearFilter;
      tex.magFilter = THREE.LinearFilter;
      tex.generateMipmaps = true;
      tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      return tex;
    });
  }

  /** points.bin → {n, x, y, z (0–1 across the real ranges), t (65535 = none)}. */
  async function points(st) {
    const r = await fetch(url(st, st.asset.files.points));
    if (!r.ok) throw new Error("points.bin: HTTP " + r.status);
    const buf = await r.arrayBuffer();
    const n = Math.floor(buf.byteLength / 8);
    const dv = new DataView(buf);
    const x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n), t = new Uint16Array(n);
    for (let i = 0, o = 0; i < n; i++, o += 8) {
      x[i] = dv.getUint16(o, true) / 65535;
      y[i] = dv.getUint16(o + 2, true) / 65535;
      z[i] = dv.getUint16(o + 4, true) / 65535;
      t[i] = dv.getUint16(o + 6, true);
    }
    return { n, x, y, z, t };
  }

  /* ---------------------------------------------------------------- copy --- */

  function fmtMm(um) { const mm = um / 1000; return mm >= 100 ? mm.toFixed(0) : mm.toFixed(1); }

  /**
   * The museum label's dimension line: real physical extents from the
   * sidecar, or the dataset's kind alone when its scale is unknown. Before the
   * assets exist it is built from the manifest entry, so the label never
   * waits on a build.
   */
  function dimLine(entry, asset) {
    const a = asset || {};
    const kind = a.kind || kindOf(entry);
    if (kind === "2d") {
      return a.dims_um ? `2D SECTION · ${fmtMm(a.dims_um[0])} × ${fmtMm(a.dims_um[1])} MM` : "2D SECTION";
    }
    if (kind === "3d") {
      if (!a.dims) return "3D VOLUME";
      const unit = !a.units || a.units === "µm" || a.units === "um" ? "µm" : a.units;
      return `3D VOLUME · ${a.dims.map((v) => Math.round(v)).join(" × ")} ${unit}`;
    }
    if (kind === "atlas") {
      const n = a.n_sections || entry.n_sections;
      return n ? `ATLAS · ${n} SECTIONS` : "ATLAS";
    }
    return "NO SPATIAL PREVIEW";
  }

  /** The kind the manifest entry implies (the sidecar's own word wins). */
  function kindOf(entry) {
    if (!entry) return "none";
    if (entry.atlas) return "atlas";
    return entry.spatial_mode === "3d" ? "3d" : entry.spatial_mode === "2d" ? "2d" : "none";
  }

  window.PLINTH_ASSETS = { status, forget, decal, decalCanvas, shadow, points, release, dimLine, kindOf, fmtMm };
})();
