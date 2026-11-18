// PointillViz — "Depth from Surface" 3D slab-selection mode.
//
// Filters cells by their estimated inward distance from the reconstructed outer
// tissue surface (a concavity-aware 3D alpha-shape, computed once per dataset
// on the backend — see backend/surface_depth.py). This is an ALTERNATIVE to the
// X/Y/Z clip box, not a second global filter: VIEWER routes both through the
// shared isCellInsideActiveSlabSelection() interface, and exactly one is ever
// consulted (VIEWER.slabSelectionMode).
//
// Everything the feature owns lives here — network fetch + dedup + caching,
// the central min/max mutation pathway, the surface-shell + depth-ruler
// overlays, and dataset-switch cleanup — so viewer.js does not grow a second
// filter pipeline.

const SURFACE_DEPTH = {
  // ---- central state (single source of truth) ------------------------------
  status: "idle",          // "idle" | "loading" | "ready" | "error"
  values: null,            // Float32Array(n_cells); NaN where a cell has no depth
  full: [0, 0],            // [0, maxDepth]
  min: 0,
  max: 0,
  method: null,
  units: "units",
  nComponents: 0,
  unitsScaled: false,
  error: null,
  mesh: null,              // {vertices:[[x,y,z]], triangles:[[i,j,k]]} — display only
  datasetKey: null,        // meta.name the current result belongs to

  _token: 0,               // bumped on dataset switch; stale fetches are ignored
  _rulerWired: false,
  _drag: null,             // active ruler-handle drag, or null
  _rafOverlay: false,

  // ---- lifecycle -----------------------------------------------------------
  init() {
    this._wireRuler();     // idempotent — one-time DOM listeners on the ruler
  },

  // Dataset switch: drop every result/timer/request belonging to the previous
  // dataset. Bumping _token makes any in-flight fetch a no-op when it resolves,
  // so a slow reconstruction from dataset A can never paint into dataset B.
  resetForDatasetSwitch() {
    this._token++;
    this.status = "idle";
    this.values = null;
    this.full = [0, 0]; this.min = 0; this.max = 0;
    this.method = null; this.units = "units"; this.nComponents = 0;
    this.unitsScaled = false; this.error = null; this.mesh = null;
    this.datasetKey = null;
    this._drag = null;
    this._renderOverlay();
    this._uiRefresh();
  },

  // Called by VIEWER.setSlabSelectionMode after the active mode flips.
  onModeChanged() {
    if (VIEWER.slabSelectionMode === "surface") this.ensureComputed();
    this._renderOverlay();
    this._uiRefresh();
  },

  // ---- membership (the two methods VIEWER's shared interface calls) --------
  isCellInside(i) {
    if (this.status !== "ready" || !this.values) return true;   // nothing computed → nothing hidden
    const v = this.values[i];
    if (!Number.isFinite(v)) return false;                      // no valid depth → excluded in surface mode
    return v >= this.min && v <= this.max;
  },
  anyActive() {
    if (this.status !== "ready") return false;
    return this.min > this.full[0] || this.max < this.full[1];
  },

  // ---- reconstruction fetch (dedup + cache + stale-guard) ------------------
  // Runs at most once per dataset: a warm result short-circuits, and a
  // concurrent second activation is absorbed by the status==="loading" guard.
  // Only min/max changes afterwards, which never refetch.
  ensureComputed() {
    if (this.status === "ready" || this.status === "loading") return;
    const meta = VIEWER.meta;
    if (!meta || VIEWER.geometryMode !== "spatial" || !VIEWER.view3D) {
      this.status = "error";
      this.error = "Surface depth is only available for 3D spatial datasets.";
      this._uiRefresh();
      return;
    }
    const key = meta.name;
    const token = this._token;
    this.status = "loading";
    this.datasetKey = key;
    this.error = null;
    this._uiRefresh();

    const body = { dataset: key };
    // Pass the SAME anisotropic axis scale used for spatial distance elsewhere,
    // so reconstruction/distance/placement share one metric (null → identity).
    if (VIEWER.axisScale) body.axis_scale = VIEWER.axisScale;

    apiJSON("/api/surface_depth", body).then((res) => {
      if (token !== this._token || this.datasetKey !== key) return;   // stale — dataset switched
      if (!res || res.status !== "ok") {
        this.status = "error";
        this.error = (res && res.reason) || "Surface reconstruction failed.";
        this._uiRefresh(); this._renderOverlay();
        return;
      }
      this.values = _decodeF32(res.depth_b64, res.n_cells);
      this.full = [0, res.max_depth || 0];
      this.min = 0; this.max = res.max_depth || 0;
      this.method = res.method;
      this.units = res.units || "units";
      this.nComponents = res.n_components || 1;
      this.unitsScaled = !!res.units_scaled;
      this.mesh = res.mesh || null;
      this.status = "ready";
      VIEWER.repaint();               // depth filter now has data
      this._uiRefresh();
      this._renderOverlay();
    }).catch((e) => {
      if (token !== this._token) return;
      this.status = "error";
      this.error = (e && e.message) || "Surface reconstruction request failed.";
      this._uiRefresh(); this._renderOverlay();
    });
  },

  // ---- central mutation pathway (slider + ruler funnel here) ---------------
  // The ONE place min/max change. Clamps to the full range, forbids crossing,
  // repaints, and refreshes every dependent surface (slider, ruler, shell).
  // Nothing here recomputes the reconstruction.
  setRange(min, max) {
    if (this.status !== "ready") return;
    const [lo, hi] = this.full;
    min = Math.max(lo, Math.min(hi, min));
    max = Math.max(lo, Math.min(hi, max));
    if (min > max) { const t = min; min = max; max = t; }   // never let them cross
    this.min = min; this.max = max;
    VIEWER.repaint();
    this._uiRefresh();
    this._renderOverlay();
    // Same single notification the Box mutations use, so a published slab
    // region is marked outdated by a depth change too — see
    // VIEWER._notifySlabSelectionChanged.
    VIEWER._notifySlabSelectionChanged?.();
  },
  setMin(v) { this.setRange(Math.min(v, this.max), this.max); },
  setMax(v) { this.setRange(this.min, Math.max(v, this.min)); },
  reset() { this.setRange(this.full[0], this.full[1]); },

  // ---- UI refresh hook (the Slab tab registers _slabModeRefresh) -----------
  _uiRefresh() {
    if (typeof VIEWER !== "undefined" && VIEWER._slabModeRefresh) VIEWER._slabModeRefresh();
  },

  // ---- overlays: surface shell (3D SVG) + screen-space depth ruler ---------
  _overlayActive() {
    return typeof TABS !== "undefined" && TABS.activeId === "slab"
      && VIEWER.view3D && VIEWER.slabSelectionMode === "surface";
  },

  _renderOverlay() {
    // Coalesce bursts (camera drag fires many view-change callbacks per second)
    // into one redraw per frame.
    if (this._rafOverlay) return;
    this._rafOverlay = true;
    requestAnimationFrame(() => { this._rafOverlay = false; this._drawOverlayNow(); });
  },

  _drawOverlayNow() {
    const shell = document.getElementById("surface-shell");
    const ruler = document.getElementById("surface-depth-ruler");
    const active = this._overlayActive();
    if (shell && (!active || this.status !== "ready" || !this.mesh)) shell.setAttribute("d", "");
    if (ruler) ruler.hidden = !(active && this.status === "ready");
    if (!active || this.status !== "ready") return;

    // Surface shell: project each display triangle's edges to screen. Decimated
    // on the backend to ≤4000 tris; we draw a subset of edges as a thin
    // translucent wireframe so cells stay dominant and it never occludes them.
    if (shell && this.mesh && this.mesh.triangles.length) {
      const V = this.mesh.vertices, T = this.mesh.triangles;
      const proj = new Array(V.length);
      let path = "";
      const stride = T.length > 1500 ? 2 : 1;             // display-only thinning for very large meshes
      for (let ti = 0; ti < T.length; ti += stride) {
        const t = T[ti];
        for (let e = 0; e < 3; e++) {
          const a = t[e], b = t[(e + 1) % 3];
          let pa = proj[a], pb = proj[b];
          if (pa === undefined) { pa = proj[a] = VIEWER.projectToScreen(V[a][0], V[a][1], V[a][2]); }
          if (pb === undefined) { pb = proj[b] = VIEWER.projectToScreen(V[b][0], V[b][1], V[b][2]); }
          if (pa && pb) path += `M${pa[0].toFixed(1)},${pa[1].toFixed(1)}L${pb[0].toFixed(1)},${pb[1].toFixed(1)}`;
        }
      }
      shell.setAttribute("d", path);
    }
    this._drawRuler();
  },

  // A fixed screen-space ruler: Surface ●───────● Interior. Handles carry the
  // min/max depth; the track shows the selected band and a depth gradient.
  _drawRuler() {
    const ruler = document.getElementById("surface-depth-ruler");
    if (!ruler || !ruler._built) return;
    const span = this.full[1] - this.full[0] || 1;
    const t0 = (this.min - this.full[0]) / span;
    const t1 = (this.max - this.full[0]) / span;
    ruler._band.style.left = (t0 * 100) + "%";
    ruler._band.style.width = ((t1 - t0) * 100) + "%";
    ruler._hMin.style.left = (t0 * 100) + "%";
    ruler._hMax.style.left = (t1 * 100) + "%";
    ruler._hMin.setAttribute("aria-valuenow", this.min.toFixed(1));
    ruler._hMax.setAttribute("aria-valuenow", this.max.toFixed(1));
    ruler._maxLbl.textContent = `${this.full[1].toFixed(0)} ${this.units}`;
    // The ruler DOM is built once (before a dataset loads), so refresh the
    // unit-bearing labels here now that this.units is known.
    if (ruler._minLbl) ruler._minLbl.textContent = `0 ${this.units}`;
  },

  _wireRuler() {
    if (this._rulerWired) return;
    const ruler = document.getElementById("surface-depth-ruler");
    if (!ruler) return;
    this._rulerWired = true;
    ruler.innerHTML = `
      <div class="sdr-ends"><span>Surface</span><span>Interior</span></div>
      <div class="sdr-track">
        <div class="sdr-grad"></div>
        <div class="sdr-band"></div>
        <div class="sdr-handle sdr-min" role="slider" tabindex="0" aria-label="Minimum surface depth" aria-valuemin="0"></div>
        <div class="sdr-handle sdr-max" role="slider" tabindex="0" aria-label="Maximum surface depth" aria-valuemin="0"></div>
      </div>
      <div class="sdr-scale"><span class="sdr-min-lbl">0 ${this.units}</span><span class="sdr-max-lbl">—</span></div>`;
    ruler._built = true;
    ruler._band = ruler.querySelector(".sdr-band");
    ruler._hMin = ruler.querySelector(".sdr-min");
    ruler._hMax = ruler.querySelector(".sdr-max");
    ruler._track = ruler.querySelector(".sdr-track");
    ruler._maxLbl = ruler.querySelector(".sdr-max-lbl");
    ruler._minLbl = ruler.querySelector(".sdr-min-lbl");

    const startDrag = (which) => (e) => {
      if (this.status !== "ready") return;
      e.preventDefault(); e.stopPropagation();
      this._drag = { which, pointerId: e.pointerId };
      // Freeze the camera for the drag only, via the SAME infrastructure the
      // clip box uses — released on the very next pointerup/cancel.
      VIEWER._setCameraInteractive(false);
      const h = which === "min" ? ruler._hMin : ruler._hMax;
      try { h.setPointerCapture(e.pointerId); } catch (_) {}
    };
    ruler._hMin.addEventListener("pointerdown", startDrag("min"));
    ruler._hMax.addEventListener("pointerdown", startDrag("max"));

    const onMove = (e) => {
      if (!this._drag || (e.pointerId != null && this._drag.pointerId != null && e.pointerId !== this._drag.pointerId)) return;
      const r = ruler._track.getBoundingClientRect();
      const t = Math.max(0, Math.min(1, (e.clientX - r.left) / (r.width || 1)));
      const val = this.full[0] + t * (this.full[1] - this.full[0]);
      if (this._drag.which === "min") this.setMin(val); else this.setMax(val);
    };
    const endDrag = () => {
      if (!this._drag) return;
      this._drag = null;
      VIEWER._setCameraInteractive(true);          // restore camera immediately
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", endDrag);
    window.addEventListener("pointercancel", endDrag);
    window.addEventListener("blur", endDrag);

    // Keyboard: arrows nudge a focused handle by 2% of the range.
    const keyNudge = (which) => (e) => {
      if (this.status !== "ready") return;
      const step = (this.full[1] - this.full[0]) * 0.02 || 1;
      let d = 0;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") d = step;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") d = -step;
      else return;
      e.preventDefault();
      if (which === "min") this.setMin(this.min + d); else this.setMax(this.max + d);
    };
    ruler._hMin.addEventListener("keydown", keyNudge("min"));
    ruler._hMax.addEventListener("keydown", keyNudge("max"));
  },
};

// base64 → Float32Array
function _decodeF32(b64, n) {
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  const f = new Float32Array(buf);
  return (n && f.length !== n) ? f.subarray(0, n) : f;
}
