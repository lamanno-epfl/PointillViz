// PointillViz — Hi-DPI screenshot + PDF + SVG + colorbar export.
//
// The Screenshot button opens a Capture dialog offering:
//   - DPI multiplier  (1× / 2× / 4× / 8×)
//   - Format          (PNG / PDF / SVG)
//   - Include legend  (cell-type swatches OR active-paint colorbar)
//   - Custom filename
//
// Keyboard:
//   - S       → opens the dialog (wired in app.js).
//   - Shift+S → quick 1× PNG capture (no dialog).
//   - C       → keeps the view on screen for later (captures.js).
//
// The dialog is also where views kept with "Capture view" are exported.
// captures.js builds its gallery and preview and decides what is ticked; this
// file owns the form, and saves ONE view on screen itself (_run). Anything
// else — a kept view, or several as a figure — it hands to PVCaptures.run().
//
// jsPDF is loaded from /static/vendor/jspdf.umd.min.js. If only the shim is
// present (window.jspdf.__isShim === true), the PDF radio is disabled with
// an explanatory tooltip and the dialog gracefully falls back to PNG / SVG.

const SCREENSHOT = {
  _inited: false,
  _busy: false,

  // ----------------------- public API --------------------------------------
  open() {
    if (typeof isViewerActive === "function" && !isViewerActive()) return;
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    this._syncDialog();
    dlg.style.display = "flex";
    // The views and the preview (captures.js). After the form is in step, so
    // what it reads from the form is already this dataset's.
    const C = this._captures();
    if (C) C.onDialogOpen();
    // Auto-focus filename for keyboard users — unless something inside the
    // dialog (a view's title, say) has been focused in the meantime: taking
    // the focus away from a field someone is already typing into would send
    // their keystrokes into the filename.
    const f = dlg.querySelector(".capture-filename");
    if (f) setTimeout(() => {
      const a = document.activeElement;
      if (!a || a === document.body || !dlg.contains(a)) f.focus();
    }, 50);
  },

  close() {
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    const was = dlg.style.display !== "none";
    // Focus goes back to where the dialog came from. Left on a field that is
    // about to be hidden, it would swallow the next shortcut (S, C, F…) — the
    // global key handler rightly ignores keys aimed at an input.
    const held = was && dlg.contains(document.activeElement);
    dlg.style.display = "none";
    if (held) {
      const btn = document.getElementById("btn-screenshot");
      if (btn && btn.offsetParent !== null) btn.focus();
      else if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
    }
    const C = this._captures();
    if (C && was) C.onDialogClose();
  },

  // The kept views and the dialog's gallery — absent only if captures.js
  // failed to load, in which case the dialog is a one-view form.
  _captures() {
    return (typeof PVCaptures !== "undefined" && PVCaptures && PVCaptures.ready) ? PVCaptures : null;
  },

  async captureQuick() {
    // 1× PNG, no legend, default filename. Mirrors VIEWER.screenshot()
    // BUT composites onto the viewer's solid background first so the PNG isn't
    // transparent (which renders as white in most image viewers).
    if (!VIEWER.deck) return;
    try {
      const url = await this._captureCanvasAtDPI(1);
      this._download(url, this._defaultFilename() + ".png");
    } catch (e) {
      // The app's own status surface, not window.alert(): a quick capture is a
      // background action, and a blocking native dialog for it is out of all
      // proportion to what the user asked for.
      toast("Screenshot failed: " + (e?.message || e), "err");
    }
  },

  // The deck.gl WebGL canvas renders with a transparent background — its
  // visible appearance comes from the CSS background of `#viewer-canvas-wrap`
  // underneath. `toDataURL("image/png")` captures only the GL framebuffer,
  // so the exported PNG has alpha=0 pixels which most image viewers render
  // as white. Read the live wrap's background and use it as the fill color.
  _viewerBgColor() {
    // Fallback when the wrap is missing or paints nothing: --canvas-bg is the
    // token that decides the viewer's ground in both themes (obsidian #0A0C10 /
    // cream #fdfaf0), so it is read rather than re-typed. The literals behind it
    // are only there for the case where no stylesheet has applied at all.
    const fallback = () => {
      const v = getComputedStyle(document.body).getPropertyValue("--canvas-bg").trim();
      return v || (document.body.classList.contains("theme-light") ? "#fdfaf0" : "#000000");
    };
    const wrap = document.getElementById("viewer-canvas-wrap");
    if (!wrap) return fallback();
    const bg = getComputedStyle(wrap).backgroundColor;
    // Defensive: getComputedStyle returns "rgba(0, 0, 0, 0)" only if unset.
    if (!bg || bg === "rgba(0, 0, 0, 0)" || bg === "transparent") return fallback();
    return bg;
  },

  // ----------------------- internal ----------------------------------------
  _defaultFilename() {
    const parts = [VIEWER.meta?.name || "pointillviz"];
    if (VIEWER.paintTabId) parts.push(VIEWER.paintTabId);
    return parts.join("_");
  },

  // PDF is offered ONLY when a genuine jsPDF is present AND actually usable.
  // All four conditions must hold: window.jspdf exists; window.jspdf.jsPDF is a
  // function; it is not the bundled shim; and a basic in-memory construction
  // succeeds. Any failure (script missing, load error, broken build) leaves the
  // result false — the caller then keeps PDF disabled with a tooltip and never
  // throws. The trial construct is cheap; result is memoized so repeated dialog
  // opens don't rebuild a document each time.
  _isJsPdfReal() {
    if (this._jsPdfOk !== undefined) return this._jsPdfOk;
    const root = (typeof window !== "undefined") ? window : globalThis;
    let ok = !!(root.jspdf && typeof root.jspdf.jsPDF === "function" && !root.jspdf.__isShim);
    if (ok) {
      try {
        const probe = new root.jspdf.jsPDF();
        ok = !!(probe && probe.internal && typeof probe.output === "function");
      } catch (_) {
        ok = false;
      }
    }
    this._jsPdfOk = ok;
    return ok;
  },

  _syncDialog() {
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    // Pre-fill the filename input each open with a fresh default.
    const f = dlg.querySelector(".capture-filename");
    if (f && !f.dataset.userEdited) f.value = this._defaultFilename();
    // Disable the PDF radio if only the shim is loaded.
    const pdfRadio = dlg.querySelector("[name='capture-format'][value='pdf']");
    if (pdfRadio) {
      const real = this._isJsPdfReal();
      pdfRadio.disabled = !real;
      const wrap = pdfRadio.closest("label");
      if (wrap) {
        wrap.classList.toggle("disabled", !real);
        wrap.title = real ? "Save as PDF (A4)" :
          "PDF export requires jsPDF — drop the real jspdf.umd.min.js into frontend/vendor/ (see HOWTO.md).";
      }
      if (!real && pdfRadio.checked) {
        // Switch back to PNG if PDF was previously selected.
        const pngRadio = dlg.querySelector("[name='capture-format'][value='png']");
        if (pngRadio) pngRadio.checked = true;
      }
    }
    this._setToggle(".capture-legend", !!this._legendDescriptor());
    this._setToggle(".capture-scalebar", !!this._canScale());
    const legendRow = dlg.querySelector(".capture-legend-row");
    if (legendRow) legendRow.classList.toggle("disabled", !this._legendDescriptor());
    this._setAutoScaleValue();
    this._syncScaleControlState();
    // Clear status text.
    const st = dlg.querySelector(".capture-status");
    if (st) st.textContent = "";
  },

  // Side-panel toggles. Every VALID overlay defaults to on; an overlay the
  // views being exported cannot support is disabled and unchecked rather than
  // silently producing an empty or fabricated section. A box the user set
  // themselves keeps their choice for as long as it stays valid.
  _setToggle(sel, ok) {
    const dlg = document.getElementById("capture-dialog");
    const cb = dlg && dlg.querySelector(sel);
    if (!cb) return;
    const row = cb.closest(".capture-checkbox") || cb.parentElement;
    cb.disabled = !ok;
    if (row) row.classList.toggle("disabled", !ok);
    if (!ok) cb.checked = false;
    else if (cb.dataset.userSet !== "1") cb.checked = true;
  },

  // Is there a meaningful spatial scale? Non-spatial datasets and embeddings
  // have none, and a unit is never fabricated.
  _canScale() {
    if (typeof EXPORTPANEL === "undefined") return false;
    try {
      return !!this._scaleModelForCurrentView();
    } catch (_) { return false; }
  },

  // Auto scale bars target roughly 14% of the visualization width: compact
  // enough for a lower-left annotation, but still readable across datasets.
  // Custom values may use the remaining width, minus the overlay margins and
  // padding. Both paths use the same viewport derivative and physical units.
  _scaleModelForImage(widthPx, factor = 1, requestedUnits = null) {
    if (typeof EXPORTPANEL === "undefined") return null;
    let vp = null;
    try { vp = VIEWER.deck?.getViewports?.()[0]; } catch (_) {}
    const logicalW = widthPx / Math.max(factor, 1e-9);
    const maxPx = Math.max(1, widthPx - 60 * factor);
    const targetLogical = Math.min(160, Math.max(72, logicalW * 0.14));
    const options = { targetPx: targetLogical * factor };
    if (requestedUnits != null) options.requestedUnits = requestedUnits;
    return EXPORTPANEL.scaleModel(vp, factor, maxPx, options);
  },

  _scaleModelForCurrentView(requestedUnits = null) {
    const cv = VIEWER.deck && VIEWER.deck.canvas;
    const width = (cv && (cv.clientWidth || cv.width)) || 0;
    if (!(width > 0)) return null;
    return this._scaleModelForImage(width, 1, requestedUnits);
  },

  _formatScaleInput(units) {
    return Number.isInteger(units) ? String(units) : String(Number(units.toPrecision(8)));
  },

  _setAutoScaleValue() {
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    const input = dlg.querySelector(".capture-scale-value");
    const unit = dlg.querySelector(".capture-scale-unit");
    const model = this._scaleModelForCurrentView();
    if (unit) unit.textContent = VIEWER.meta?.spatial?.units || "";
    if (input) input.value = model ? this._formatScaleInput(model.units) : "";
  },

  _syncScaleControlState() {
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    const cb = dlg.querySelector(".capture-scalebar");
    const input = dlg.querySelector(".capture-scale-value");
    const auto = dlg.querySelector(".capture-scale-auto");
    const enabled = !!(cb && cb.checked && !cb.disabled);
    if (input) input.disabled = !enabled;
    if (auto) auto.disabled = !enabled;
    const row = dlg.querySelector(".capture-scale-row");
    if (row) row.classList.toggle("disabled", !enabled);
  },

  _readForm() {
    const dlg = document.getElementById("capture-dialog");
    const fmt = dlg.querySelector("[name='capture-format']:checked")?.value || "png";
    // "max" exists only for kept views (captures.js): every pixel they hold.
    const dpiRaw = dlg.querySelector("[name='capture-dpi']:checked")?.value || "1";
    const dpi = dpiRaw === "max" ? "max" : parseInt(dpiRaw, 10);
    const legend = !!dlg.querySelector(".capture-legend")?.checked;
    const scaleCb = dlg.querySelector(".capture-scalebar");
    const scale = !!(scaleCb && scaleCb.checked && !scaleCb.disabled);
    const scaleInput = dlg.querySelector(".capture-scale-value");
    const scaleUnits = Number.parseFloat(scaleInput?.value || "");
    const legendSize = dlg.querySelector("[name='capture-legend-size']:checked")?.value || "medium";
    const fnInput = dlg.querySelector(".capture-filename");
    const filename = (fnInput?.value || this._defaultFilename()).trim() || this._defaultFilename();
    // What a figure adds to the form (ignored when one view is saved).
    const gap = dlg.querySelector("[name='capture-gap']:checked")?.value || "normal";
    const labels = dlg.querySelector("[name='capture-labels']:checked")?.value || "lower";
    const titles = !!dlg.querySelector(".capture-titles")?.checked;
    return { fmt, dpi, legend, scale, scaleUnits, legendSize, filename, gap, labels, titles,
             includeLegend: legend };   // alias of `legend`
  },

  _setStatus(msg) {
    const st = document.querySelector("#capture-dialog .capture-status");
    if (st) st.textContent = msg || "";
  },

  // Capture the deck canvas at `dpi×` and return a dataURL ("image/png").
  // Composites the GL canvas (transparent background) onto the viewer's
  // solid background color so the exported PNG matches what the user sees.
  // Resolve the configured viewer background (any CSS color — hex/rgb/theme
  // fallback) to a concrete [r,g,b], so content validation compares against the
  // ACTUAL background rather than assuming "black".
  _bgRGB() {
    const c = document.createElement("canvas"); c.width = c.height = 1;
    const x = c.getContext("2d");
    x.fillStyle = "#000"; x.fillStyle = this._viewerBgColor();  // 2nd set wins iff parseable
    x.fillRect(0, 0, 1, 1);
    const d = x.getImageData(0, 0, 1, 1).data;
    return [d[0], d[1], d[2]];
  },

  // True when a rendered capture contains genuine, non-background cell pixels —
  // used to REJECT a blank/black frame before it overwrites a good thumbnail.
  //
  // Robust for sparse datasets AND both themes:
  //   * "background" is the ACTUAL configured bg color (dark OR light), and a
  //     fully-transparent pixel counts as background (the composite shows bg
  //     through it) — so a failed capture (uniform bg / cleared buffer) has ~0
  //     content pixels on any theme;
  //   * content is an ABSOLUTE count (MIN_CONTENT), not a percentage, so a
  //     sparse but real capture (a few hundred colored cell pixels over a mostly
  //     empty field) still passes;
  //   * a single-cell-type sparse capture is NOT rejected — we do not require
  //     multiple distinct cell colors;
  //   * a uniform frame of ANY single color (e.g. an opaque all-black buffer on
  //     a light theme) is rejected via the distinct-color count — a blank frame
  //     is ONE color, while any frame with real cells is background + at least
  //     one cell color (≥ 2 quantized colors). Crucially this does NOT use the
  //     background's share, because in a genuinely sparse capture the background
  //     legitimately covers ~99.9% of the frame yet the thumbnail is valid.
  // Thresholds (documented + covered by tests): TOL=24 per-channel bg distance;
  // MIN_CONTENT=60 sampled non-background pixels (absolute, so ~0.05%-content
  // sparse frames like the 10-cell fixture still pass); distinctColors ≥ 2.
  _hasContentPixels(canvas) {
    const W = canvas.width, H = canvas.height;
    if (!W || !H) return false;
    const data = canvas.getContext("2d").getImageData(0, 0, W, H).data;
    const [br, bg_, bb] = this._bgRGB();
    const TOL = 24, MIN_CONTENT = 60;
    const stride = Math.max(1, Math.floor((W * H) / 200000));  // cap sampled pixels
    let content = 0;
    const colors = new Set();       // distinct quantized colors seen
    for (let i = 0; i < data.length; i += 4 * stride) {
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      const isBg = a === 0 ||
        (Math.abs(r - br) <= TOL && Math.abs(g - bg_) <= TOL && Math.abs(b - bb) <= TOL);
      if (!isBg) content++;
      // 4-bit-per-channel quantization; channel ranges don't overlap so the key
      // is collision-free. A uniform frame collapses to a single key.
      colors.add((r >> 4) * 4096 + (g >> 4) * 256 + (b >> 4) * 16 + (a >> 6));
    }
    return content >= MIN_CONTENT && colors.size >= 2;
  },

  // Alpha-based content validator for the TRANSPARENT Specimen thumbnail.
  // Theme/background independent — it inspects the alpha channel + genuine
  // rendered content, never a background color, so black or single-color cells
  // on any theme are accepted. Rejects:
  //   * a completely transparent frame (no rendered pixels);
  //   * a cleared/invalid all-black OPAQUE frame (no transparency AND a single
  //     uniform color — indistinguishable from a wiped buffer).
  // Accepts sparse datasets (absolute MIN_CONTENT, not a percentage) and treats
  // the transparent contain-fit letterbox as background, never as content.
  // Thresholds (documented + covered by tests): A_MIN=16 alpha to count as a
  // rendered pixel; MIN_CONTENT=60 such pixels; and either some fully
  // transparent pixel exists OR ≥ 2 distinct colors (guards the uniform-opaque
  // cleared-frame case without rejecting a genuinely sparse capture).
  _hasThumbnailContent(canvas) {
    const W = canvas.width, H = canvas.height;
    if (!W || !H) return false;
    const data = canvas.getContext("2d").getImageData(0, 0, W, H).data;
    const A_MIN = 16, MIN_CONTENT = 60;
    const stride = Math.max(1, Math.floor((W * H) / 200000));  // cap sampled pixels
    let content = 0, transparent = 0;
    const colors = new Set();
    for (let i = 0; i < data.length; i += 4 * stride) {
      const r = data[i], g = data[i + 1], b = data[i + 2], a = data[i + 3];
      if (a === 0) transparent++;
      if (a > A_MIN) content++;
      // 4-bit-per-channel + alpha bucket; channel ranges don't overlap so the
      // key is collision-free. A uniform frame collapses to a single key.
      colors.add((r >> 4) * 4096 + (g >> 4) * 256 + (b >> 4) * 16 + (a >> 6));
    }
    return content >= MIN_CONTENT && (transparent > 0 || colors.size >= 2);
  },

  // Persistent-preview capture: the CURRENT viewer's rendered cells — with their
  // original colors AND alpha — contain-fitted into a standardized 640×400 PNG
  // on a fully TRANSPARENT background (no baked theme/dark/light color; the
  // card UI supplies the preview surface behind the PNG). The deck GL canvas
  // contains no header/sidebar/overlays/tooltips/cursor. Consistent centering,
  // no non-uniform stretch, transparent letterbox padding. Returns a PNG Blob
  // (what the /api/datasets/<name>/thumbnail endpoint wants).
  //
  // NB: this is deliberately SEPARATE from _captureCanvasAtDPI() (the normal
  // Screenshot/Capture path), which keeps its solid _viewerBgColor() background.
  async _captureThumbnail640x400() {
    return this._captureThumbnail(640, 400);
  },

  // The capture above at any output size. The assistant's capture_view
  // (viewerControl.js) asks for 1280x800 as well as 640x400; the contain-fit,
  // the transparent letterbox and the blank-frame rejection are the same.
  async _captureThumbnail(OW, OH) {
    if (!(Number.isInteger(OW) && OW > 0 && Number.isInteger(OH) && OH > 0)) {
      throw new Error("The capture size must be two positive integers.");
    }
    const d = VIEWER.deck;
    if (!d || !d.canvas) throw new Error("No deck.gl canvas available.");
    const cv = d.canvas;
    if (!(cv.width > 0 && cv.height > 0)) throw new Error("Canvas has zero dimensions.");
    // 1) Copy the deck GL canvas (cells + their alpha) onto a TRANSPARENT
    //    intermediate — no background fill, so background pixels stay alpha 0.
    const comp = document.createElement("canvas");
    comp.width = cv.width; comp.height = cv.height;
    const cc = comp.getContext("2d");
    cc.drawImage(cv, 0, 0);
    // 2) Contain-fit into a fully TRANSPARENT OW×OH output, centered — the
    //    letterbox padding is never painted, so it stays transparent.
    const out = document.createElement("canvas");
    out.width = OW; out.height = OH;
    const oc = out.getContext("2d");
    const scale = Math.min(OW / comp.width, OH / comp.height);
    const dw = Math.max(1, Math.round(comp.width * scale));
    const dh = Math.max(1, Math.round(comp.height * scale));
    const dx = Math.round((OW - dw) / 2), dy = Math.round((OH - dh) / 2);
    oc.imageSmoothingQuality = "high";
    oc.drawImage(comp, dx, dy, dw, dh);
    // Reject a blank/cleared frame BEFORE producing a blob — the caller must not
    // upload it, so the previous valid thumbnail is left untouched.
    if (!this._hasThumbnailContent(out)) {
      const err = new Error("blank-capture");
      err.code = "blank-capture";
      throw err;
    }
    return await new Promise((resolve, reject) =>
      out.toBlob(b => b ? resolve(b) : reject(new Error("toBlob returned null")), "image/png"));
  },

  // The same fast path as _captureCanvasAtDPI(1) with ONE difference: no
  // background is filled in, so the pixels around the cells keep alpha 0 and
  // the PNG carries a real alpha channel — antialiasing edges and
  // semi-transparent points included.
  //
  // WHY A SECOND ENTRY POINT rather than a flag on the one above: that one's
  // whole job is "what the user sees, on the viewer's own ground", and every
  // caller depends on the opaque result. This is for a composition where the
  // background is drawn separately — the pathway report frames, which paint
  // their own colour behind the picture (REPORT_TEMPLATE.BACKGROUNDS). The
  // thumbnail path does exactly this at a fixed 640×400; this is the same
  // idea at the canvas's own size.
  async _captureCanvasTransparent() {
    const d = VIEWER.deck;
    if (!d || !d.canvas) throw new Error("No deck.gl canvas available.");
    const cv = d.canvas;
    if (!(cv.width > 0 && cv.height > 0)) throw new Error("Canvas has zero dimensions.");
    const out = document.createElement("canvas");
    out.width = cv.width; out.height = cv.height;
    // No fillRect: whatever deck did not draw stays transparent.
    out.getContext("2d").drawImage(cv, 0, 0);
    return out.toDataURL("image/png");
  },

  async _captureCanvasAtDPI(dpi) {
    return (await this._captureToCanvas(dpi)).toDataURL("image/png");
  },

  // The same capture as a canvas rather than a PNG data URL: captures.js keeps
  // views in memory and has no use for a base64 copy of each.
  async _captureToCanvas(dpi) {
    const d = VIEWER.deck;
    if (!d || !d.canvas) throw new Error("No deck.gl canvas available.");
    const cv = d.canvas;
    const bg = this._viewerBgColor();
    if (dpi === 1) {
      // Fast-path: composite the deck canvas onto a solid-fill canvas of the
      // same pixel dimensions. The deck canvas's intrinsic .width/.height
      // already reflect device-pixel scaling (devicePixelRatio), so use those.
      const out = document.createElement("canvas");
      out.width = cv.width; out.height = cv.height;
      const oc = out.getContext("2d");
      oc.fillStyle = bg;
      oc.fillRect(0, 0, out.width, out.height);
      oc.drawImage(cv, 0, 0);
      return out;
    }

    // Hi-DPI capture. This vendored (luma.gl device-based) deck.gl ignores
    // setProps({width,height}) for the drawing buffer, so instead we raise its
    // native hi-DPI knob, `useDevicePixels`: deck re-renders the framebuffer at
    // a higher device-pixel density WITHOUT touching the canvas CSS size, so the
    // on-screen layout, camera target/zoom, rotation, 3D orientation and the
    // whole composition/field-of-view stay identical — only the raster gets
    // denser (real re-render, not a 2D upscale). Everything else (dataset,
    // colors, gene/pathway, focus, Slab/Depth, filters, theme, point size) is
    // untouched, and useDevicePixels is restored in `finally`.
    const cssW = cv.clientWidth || cv.width;
    const cssH = cv.clientHeight || cv.height;
    const baseFactor = cv.width / cssW;         // current buffer:CSS ratio (≈ devicePixelRatio)
    const targetFactor = baseFactor * dpi;
    const targetW = Math.round(cssW * targetFactor);
    const targetH = Math.round(cssH * targetFactor);

    // ---- Memory / device-limit gate (before allocating a larger target) ----
    // Account for the real GPU/canvas ceilings; deck keeps color + depth targets
    // at this size and we add a 2D composite copy + a PNG dataURL on top, so an
    // over-limit request must fail loudly rather than freeze or silently 1×.
    const gl = cv.getContext("webgl2") || cv.getContext("webgl");
    let maxDim = 16384; // conservative browser per-side canvas cap
    if (gl) {
      const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS) || [maxDim, maxDim];
      maxDim = Math.min(
        maxDim,
        gl.getParameter(gl.MAX_TEXTURE_SIZE) || maxDim,
        gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) || maxDim,
        vp[0] || maxDim, vp[1] || maxDim);
    }
    const MAX_AREA = 268000000; // ~ total canvas pixel cap across browsers
    const fits = (w, h) => w <= maxDim && h <= maxDim && (w * h) <= MAX_AREA;
    if (!fits(targetW, targetH)) {
      // Name the highest multiplier that WOULD be safe, so the message is actionable.
      let safe = 1;
      for (const k of [8, 4, 2, 1]) {
        if (fits(Math.round(cssW * baseFactor * k), Math.round(cssH * baseFactor * k))) { safe = k; break; }
      }
      const err = new Error(
        `${dpi}× capture (${targetW}×${targetH}) is too large for this device. Try ${safe}×.`);
      err.code = "capture-too-large";
      throw err;   // no target allocated, no file produced; caller keeps the dialog usable
    }

    const origUDP = (d.props && d.props.useDevicePixels !== undefined) ? d.props.useDevicePixels : true;
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      try {
        d.setProps({ useDevicePixels: origUDP });
        // Re-render the layers into the restored (reallocated) buffer — see the
        // note below: a bare resize leaves the new buffer BLACK on real GPUs, so
        // the visible Viewer must be repainted after shrinking back too.
        this._repaintDeck();
      } catch (_) {}
    };
    try {
      d.setProps({ useDevicePixels: targetFactor });
      // CRITICAL: resizing the drawing buffer via useDevicePixels REALLOCATES it,
      // but deck does not automatically re-issue the existing layers into it on a
      // real GPU, which then produces a BLACK 2×/4× frame (SwiftShader does
      // re-issue them, so headless tests do not show this). Force a full layer
      // re-render so the new, larger buffer is actually drawn. deck.redraw()
      // alone is NOT enough — the layers must be rebuilt (VIEWER.repaint()).
      this._repaintDeck();
      // Raising useDevicePixels also changed the drawing-buffer size, which
      // changes which pyramid / boundary tiles the layers want. Their loads are
      // async and the single onAfterRender gate below fires on the FIRST frame
      // after the repaint — which is the one that still shows blank or stale
      // tiles. Wait for both tile products to settle first. No-op (and no
      // added latency) on a dataset without them.
      if (typeof VIEWER._waitForTilesIdle === "function") await VIEWER._waitForTilesIdle(8000);
      // Then wait for a CONFIRMED higher-resolution rendered frame (deck's
      // onAfterRender via VIEWER._waitForRenderFrame), plus a rAF so the
      // resized buffer is definitely drawn before we read it.
      // preserveDrawingBuffer keeps those pixels readable.
      if (typeof VIEWER._waitForRenderFrame === "function") await VIEWER._waitForRenderFrame(4000);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Verify the browser ACTUALLY delivered the requested buffer size. Even
      // when the GL texture limits allow it, the browser may silently CLAMP the
      // canvas below the request due to a memory / total-canvas-area cap.
      // Producing a file labelled "8×" that is really lower resolution would
      // be misleading, so we reject instead — naming the largest multiplier
      // the device did deliver.
      if (cv.width < targetW * 0.98 || cv.height < targetH * 0.98) {
        const achieved = Math.max(1, Math.floor(cv.width / (cssW * baseFactor)));
        const err = new Error(
          `${dpi}× capture is too large for this device (only ${cv.width}×${cv.height} available). Try ${achieved}×.`);
        err.code = "capture-too-large";
        throw err;   // finally restores normal density
      }
      // Composite the hi-res buffer onto a solid background, at its full size.
      const out = document.createElement("canvas");
      out.width = cv.width; out.height = cv.height;
      const oc = out.getContext("2d");
      oc.fillStyle = bg;
      oc.fillRect(0, 0, out.width, out.height);
      oc.drawImage(cv, 0, 0);
      return out;
    } finally {
      // Always restore normal density — on success OR failure — and verify a
      // normal-resolution frame so the visible Viewer is never left hi-res/black.
      restore();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
  },

  // Force deck to re-render its layers into the current (possibly just-resized)
  // drawing buffer. VIEWER.repaint() rebuilds the ScatterplotLayer from the live
  // positions/colors — preserving every bit of viewer state — which is what
  // actually populates a reallocated buffer; a plain deck.redraw() does not.
  _repaintDeck() {
    if (typeof VIEWER.repaint === "function") { VIEWER.repaint(); return; }
    try { VIEWER.deck && VIEWER.deck.redraw && VIEWER.deck.redraw(true); } catch (_) {}
  },

  // Decide what legend to draw: the painting tab's, and the transcripts'
  // genes whenever molecules are on screen, whichever tab is in front.
  // Returns null if there's nothing meaningful to overlay.
  _legendDescriptor() {
    const base = this._paintLegendDescriptor();
    const T = (typeof PVTranscripts !== "undefined") ? PVTranscripts : null;
    const ctx = T && VIEWER._tileLayerCtx?.(null, null, null, 1, null, false);
    const tx = (T && !VIEWER._suppressTranscriptsForCapture && T.isShowing?.(ctx))
      ? T.legendDescriptor() : null;
    if (!tx) return base;
    // Under Dim the cells are grey and under Hide they are gone, so the
    // painting legend would describe colours the image does not show.
    const cellF = typeof VIEWER._transcriptCellFactor === "function" ? VIEWER._transcriptCellFactor(ctx) : 1;
    if (!base || cellF < 1) return tx;
    // Both on screen: the transcripts get a section of their own below.
    return { ...base, extra: [tx] };
  },

  // The active paint tab's legend alone.
  _paintLegendDescriptor() {
    const meta = VIEWER.meta || {};
    const tab = VIEWER.paintTabId;
    if (tab === "types") {
      // A cell-type hierarchy painting by a coarser level knows its own
      // legend (its groups, in their colours); otherwise the leaves', below.
      const typesTab = (typeof TABS !== "undefined" && TABS.built || []).find(t => t.id === "types");
      const hier = typesTab && typesTab.mod.legendDescriptor && typesTab.mod.legendDescriptor();
      if (hier) return hier;
      const levels = meta.cell_types || [];
      if (!levels.length) return null;
      const colors = meta.cell_type_colors || {};
      const visible = VIEWER.visibleSets?.types;
      const swatches = [];
      const palette = (function () {
        // Reuse paletteForN if available, else just generate index-based hex.
        if (typeof paletteForN === "function") return paletteForN(levels.length);
        return levels.map((_, i) => `#${(((i * 0x9e3779) & 0xffffff)).toString(16).padStart(6, "0")}`);
      })();
      for (let i = 0; i < levels.length; i++) {
        if (visible && visible.size > 0 && !visible.has(i)) continue;
        const lvl = levels[i];
        const hex = (colors && colors[lvl]) || palette[i] || "#888";
        swatches.push({ label: lvl, color: hex });
      }
      if (!swatches.length) return null;
      return { kind: "swatches", title: "Cell types", swatches };
    }
    if (tab === "conts") {
      return this._bar({ palette: "viridis", title: VIEWER.paintLabel || "Continuous", range: VIEWER.paintRange });
    }
    // A community tool's category map knows its own key: the categories that
    // have cells, in the colours they are drawn in. (A tool's ramp has none.)
    if (tab === "tools") {
      return (typeof PLUGINS !== "undefined" && PLUGINS.legendDescriptor)
        ? PLUGINS.legendDescriptor() : null;
    }
    if (tab === "obsm") {
      return this._bar({ palette: "plasma", title: VIEWER.paintLabel || "Obsm", range: VIEWER.paintRange });
    }
    if (tab === "genes") {
      // Three genes blended as red, green and blue have no colour bar: each
      // channel is one gene, and the legend is which.
      const mg = VIEWER.multiGene;
      if (mg && mg.active && Array.isArray(mg.slots) && mg.slots.some(Boolean)) {
        const hues = ["#ff4444", "#44ff44", "#4488ff"];       // the tab's own R / G / B chips
        const swatches = mg.slots.map((g, ch) => g && g.name ? { label: g.name, color: hues[ch] } : null).filter(Boolean);
        if (swatches.length) return { kind: "swatches", title: "Genes (RGB)", swatches };
      }
      // Distinguish pathway (icefire) from raw (viridis).
      const isPathway = !!VIEWER.pathway;
      return this._bar({
        palette: isPathway ? "icefire" : "viridis",
        title: VIEWER.paintLabel || (isPathway ? "Pathway score" : "Gene"),
        range: VIEWER.paintRange,
      });
    }
    return null;
  },

  // A colour bar that says what it encodes. A tab that paints one number per
  // cell tags its paint with that number's name, its domain, how the scale
  // maps it and the ramp itself (VIEWER.tagPaintValues). When the paint on
  // screen carries that tag the bar is drawn FROM it — the gene's own name,
  // its real limits, the colormap the cells are actually drawn in. `base` is
  // what is known without it: a category for the heading and a palette name.
  _bar(base) {
    const bar = Object.assign({ kind: "bar" }, base);
    let d = null;
    try { d = (typeof VIEWER.paintValues === "function") ? VIEWER.paintValues() : null; } catch (_) {}
    if (!d) return bar;
    if (d.label) bar.label = String(d.label);
    if (Number.isFinite(d.lo) && Number.isFinite(d.hi) && d.hi > d.lo) bar.range = [d.lo, d.hi];
    if (d.scale === "log1p") bar.scale = "log1p";
    if (d.unit) bar.unit = String(d.unit);
    if (typeof d.ramp === "function") {
      try {
        const stops = [];
        for (let k = 0; k <= 32; k++) { const c = d.ramp(k / 32); stops.push([c[0] | 0, c[1] | 0, c[2] | 0]); }
        bar.stops = stops;
      } catch (_) {}
    }
    // A gene some visible section did not measure: its cells are drawn in the
    // not-measured grey (viewer.js NOT_MEASURED_RGBA), so the exported legend
    // names it, as the Genes tab's does.
    if (d.missing && d.key && d.key.startsWith("gene:") && typeof VIEWER.geneCoverage === "function") {
      const cov = VIEWER.geneCoverage(d.key.slice(5), true);
      if (cov.missing.length && typeof notMeasuredRGBA === "function") {
        const c = notMeasuredRGBA();
        bar.notMeasured = { label: `Not measured (${cov.total - cov.measured} of ${cov.total} sections)`,
                            color: [c[0], c[1], c[2]] };
      }
    }
    return bar;
  },

  // Render the legend onto a freshly allocated canvas.
  // Returns { canvas, width, height } or null.
  _renderLegendCanvas(scale = 1) {
    let desc = this._legendDescriptor();
    if (!desc) return null;
    // One list here: any `extra` legend's rows (the transcripts' genes) follow.
    if (desc.kind === "swatches" && Array.isArray(desc.extra)) {
      desc = { ...desc, swatches: [...desc.swatches, ...desc.extra.flatMap(e => (e && e.swatches) || [])] };
    }
    const pad = 12 * scale;
    if (desc.kind === "swatches") {
      // Two-column layout with truncation.
      const swCount = desc.swatches.length;
      const cols = swCount > 24 ? 2 : 1;
      const rowH = 18 * scale;
      const swSide = 12 * scale;
      const labelW = 160 * scale;
      const titleH = 24 * scale;
      const rows = Math.ceil(swCount / cols);
      const W = Math.round(pad * 2 + cols * (swSide + 6 * scale + labelW));
      const H = Math.round(pad * 2 + titleH + rows * rowH);
      const c = document.createElement("canvas");
      c.width = W; c.height = H;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
      ctx.fillStyle = "#222";
      ctx.font = `${Math.round(14 * scale)}px "DM Sans", sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(desc.title || "Legend", pad, pad);
      ctx.font = `${Math.round(11 * scale)}px "DM Sans", sans-serif`;
      for (let i = 0; i < swCount; i++) {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x0 = pad + col * (swSide + 6 * scale + labelW);
        const y0 = pad + titleH + row * rowH;
        ctx.fillStyle = desc.swatches[i].color || "#888";
        ctx.fillRect(x0, y0 + 1 * scale, swSide, swSide);
        ctx.fillStyle = "#222";
        let label = String(desc.swatches[i].label || "");
        if (label.length > 28) label = label.slice(0, 26) + "…";
        ctx.fillText(label, x0 + swSide + 4 * scale, y0);
      }
      return { canvas: c, width: W, height: H };
    }
    if (desc.kind === "bar") {
      const W = Math.round(220 * scale);
      const nmRowH = desc.notMeasured ? Math.round(18 * scale) : 0;
      const H = Math.round(60 * scale) + nmRowH;
      const c = document.createElement("canvas");
      c.width = W; c.height = H;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, W, H);
      // Title
      ctx.fillStyle = "#222";
      ctx.font = `${Math.round(11 * scale)}px "DM Sans", sans-serif`;
      ctx.textBaseline = "top";
      const title = String(desc.title || "value").slice(0, 32);
      ctx.fillText(title, pad, pad / 2);
      // Bar
      const barX = pad, barY = Math.round(24 * scale);
      const barW = W - pad * 2, barH = Math.round(14 * scale);
      const sampler = (desc.palette === "plasma") ? (typeof plasma === "function" ? plasma : null) :
                      (desc.palette === "icefire") ? (typeof icefire === "function" ? icefire : null) :
                      (typeof viridis === "function" ? viridis : null);
      if (sampler) {
        for (let x = 0; x < barW; x++) {
          const t = x / Math.max(1, barW - 1);
          const rgb = sampler(t);
          ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
          ctx.fillRect(barX + x, barY, 1, barH);
        }
      } else {
        // Fallback: CSS-like linear gradient.
        const grad = ctx.createLinearGradient(barX, 0, barX + barW, 0);
        grad.addColorStop(0, "#440154");
        grad.addColorStop(1, "#fde725");
        ctx.fillStyle = grad;
        ctx.fillRect(barX, barY, barW, barH);
      }
      // Ticks (min / mid / max).
      const range = desc.range && Array.isArray(desc.range) && desc.range.length === 2 ? desc.range : null;
      const fmt = (v) => {
        if (v == null || !Number.isFinite(v)) return "—";
        const a = Math.abs(v);
        if (a >= 1000 || (a > 0 && a < 0.01)) return v.toExponential(2);
        return v.toFixed(2);
      };
      const lo = range ? fmt(range[0]) : "min";
      const hi = range ? fmt(range[1]) : "max";
      const mid = range ? fmt((range[0] + range[1]) / 2) : "";
      ctx.fillStyle = "#222";
      ctx.font = `${Math.round(10 * scale)}px "JetBrains Mono", monospace`;
      ctx.textBaseline = "top";
      ctx.fillText(lo, barX, barY + barH + 2 * scale);
      if (mid) {
        ctx.textAlign = "center";
        ctx.fillText(mid, barX + barW / 2, barY + barH + 2 * scale);
        ctx.textAlign = "start";
      }
      ctx.textAlign = "end";
      ctx.fillText(hi, barX + barW, barY + barH + 2 * scale);
      ctx.textAlign = "start";
      if (desc.notMeasured) {
        // One swatch row under the ticks: the grey those cells are drawn in.
        const y = Math.round(60 * scale) - 2 * scale;
        const sw = Math.round(10 * scale);
        const [r, g, b] = desc.notMeasured.color;
        ctx.fillStyle = `rgb(${r},${g},${b})`;
        ctx.fillRect(barX, y, sw, sw);
        ctx.fillStyle = "#222";
        ctx.font = `${Math.round(10 * scale)}px "DM Sans", sans-serif`;
        ctx.textBaseline = "top";
        ctx.fillText(String(desc.notMeasured.label).slice(0, 40), barX + sw + 6 * scale, y);
      }
      return { canvas: c, width: W, height: H };
    }
    return null;
  },

  // Build the legend side panel and report its geometry, or null when the
  // legend is disabled (the scale bar is an image overlay, not a section).
  _panelPlan(imgW, imgH, opts) {
    if (typeof EXPORTPANEL === "undefined") return null;
    const wantLegend = opts.legend && !!this._legendDescriptor();
    const legend = wantLegend ? this._legendDescriptor() : null;
    if (!legend) return null;
    // Export factor: output pixels per LOGICAL pixel. Typography, swatches and
    // spacing are all authored in logical px and multiplied by this, so 1x-8x
    // are proportionally identical and text is rasterized, never upscaled.
    const cv = VIEWER.deck && VIEWER.deck.canvas;
    const cssW = (cv && (cv.clientWidth || cv.width)) || imgW;
    const cssH = (cv && (cv.clientHeight || cv.height)) || imgH;
    const factor = imgW / Math.max(1, cssW);

    // Measure at the selected size against a scratch context so column widths
    // are correct BEFORE the output canvas exists.
    const m = document.createElement("canvas").getContext("2d");
    const T = EXPORTPANEL.theme();
    const measureText = (text, fontPx) => {
      m.font = `${fontPx}px ${T.sans}`;
      return m.measureText(String(text)).width;
    };
    const L = EXPORTPANEL.layout({ legend, sizeName: opts.legendSize,
      visCSSW: cssW, visCSSH: cssH, measureText });
    const panelPx = Math.round(L.panelCSS * factor);
    return { L, factor, panelPx, legend, cssW, cssH };
  },

  _scalePlan(imgW, opts) {
    if (!opts.scale) return null;
    const cv = VIEWER.deck && VIEWER.deck.canvas;
    const cssW = (cv && (cv.clientWidth || cv.width)) || imgW;
    const factor = imgW / Math.max(1, cssW);
    const scale = this._scaleModelForImage(imgW, factor, opts.scaleUnits);
    if (!scale) {
      const unit = VIEWER.meta?.spatial?.units || "dataset units";
      const err = new Error(`${opts.scaleUnits} ${unit} does not fit in the current view. Use a smaller scale bar length or zoom out.`);
      err.code = "capture-scale-invalid";
      throw err;
    }
    return { scale, factor };
  },

  // Compose: visualization at the left, UNSCALED and uncropped, information
  // panel appended to its right. Final height always equals the visualization
  // height — the panel widens rather than making the export taller.
  async _compositePNG(canvasDataURL, opts) {
    const o = (opts && typeof opts === "object") ? opts
      : { legend: !!opts, scale: false, legendSize: "medium" };
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const plan = this._panelPlan(img.width, img.height, o);
          const scalePlan = this._scalePlan(img.width, o);
          const W = img.width + (plan ? plan.panelPx : 0);
          const H = img.height;                      // never grows
          const out = document.createElement("canvas");
          out.width = W; out.height = H;
          const ctx = out.getContext("2d");
          ctx.fillStyle = this._viewerBgColor();     // deterministic, theme-appropriate
          ctx.fillRect(0, 0, W, H);
          ctx.drawImage(img, 0, 0);                  // 1:1, no rescale
          if (scalePlan) {
            EXPORTPANEL.drawScaleOverlay(ctx, { scale: scalePlan.scale,
              factor: scalePlan.factor, visW: img.width, visH: H });
          }
          if (plan) {
            EXPORTPANEL.draw(ctx, { L: plan.L, factor: plan.factor, x0: img.width,
              panelPx: plan.panelPx, heightPx: H,
              legend: plan.legend });
          }
          resolve(out.toDataURL("image/png"));
        } catch (e) { reject(e); }
      };
      img.onerror = () => reject(new Error("Failed to load PNG snapshot."));
      img.src = canvasDataURL;
    });
  },

  // Encode the composed snapshot (visualization + side panel) into an SVG
  // envelope. The panel is rendered at export resolution first, so the SVG
  // carries exactly the same pixels as the PNG.
  async _toSVG(canvasDataURL, opts) {
    return this._wrapSVG(await this._compositePNG(canvasDataURL, opts), { gradient: true });
  },

  // An already composed PNG in its SVG envelope. `gradient` adds the live
  // distance-gradient overlay, which belongs to the view on screen and so to
  // nothing else — a kept view or a figure is wrapped without it.
  _wrapSVG(composed, o) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          let extraSVG = "";
          const gradSVG = (o && o.gradient) ? document.getElementById("gradient-svg") : null;
          if (gradSVG && gradSVG.children && gradSVG.children.length > 0 && gradSVG.style.display !== "none") {
            try {
              const ser = new XMLSerializer();
              const cloned = Array.from(gradSVG.children).map(ch => ser.serializeToString(ch)).join("");
              extraSVG = `<g class="gradient-overlay">${cloned}</g>`;
            } catch {}
          }
          const svg = [
            `<?xml version="1.0" encoding="UTF-8"?>`,
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${img.width} ${img.height}" width="${img.width}" height="${img.height}">`,
            `<image href="${composed}" x="0" y="0" width="${img.width}" height="${img.height}"/>`,
            extraSVG,
            `</svg>`,
          ].join("");
          const blob = new Blob([svg], { type: "image/svg+xml" });
          resolve(URL.createObjectURL(blob));
        } catch (e) { reject(e); }
      };
      img.onerror = () => reject(new Error("Failed to load composed image for SVG."));
      img.src = composed;
    });
  },

  // Wrap the canvas PNG in a PDF page using jsPDF.
  async _toPDF(canvasDataURL, opts) {
    if (!this._isJsPdfReal()) {
      throw new Error("PDF export requires jsPDF — see HOWTO.md.");
    }
    // Composite the PNG + optional legend first, then wrap.
    return this._wrapPDF(await this._compositePNG(canvasDataURL, opts));
  },

  // An already composed PNG on a PDF page. By default the page is A4 and the
  // picture is fitted inside its margins. `tight`
  // makes the page the picture — 180 mm wide, no margin — which is what a
  // figure wants: it is placed in a document, not printed on its own sheet.
  _wrapPDF(compositedURL, o) {
    if (!this._isJsPdfReal()) {
      return Promise.reject(new Error("PDF export requires jsPDF — see HOWTO.md."));
    }
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        try {
          const Ctor = window.jspdf.jsPDF;
          const aspect = img.width / img.height;
          if (o && o.tight) {
            const wMM = 180, hMM = wMM / aspect;
            const tight = new Ctor({ orientation: aspect > 1 ? "landscape" : "portrait", unit: "mm", format: [wMM, hMM] });
            tight.addImage(compositedURL, "PNG", 0, 0, wMM, hMM, undefined, "FAST");
            resolve(URL.createObjectURL(tight.output("blob")));
            return;
          }
          // A4 portrait (210 x 297 mm) by default. Fit to content if smaller.
          const A4_W_MM = 210, A4_H_MM = 297;
          const margin = 12; // mm
          const maxW = A4_W_MM - margin * 2;
          const maxH = A4_H_MM - margin * 2;
          let w = maxW, h = maxW / aspect;
          if (h > maxH) { h = maxH; w = h * aspect; }
          const pdf = new Ctor({ orientation: aspect > 1 ? "landscape" : "portrait", unit: "mm", format: "a4" });
          // For landscape, recompute fit.
          const pageW = pdf.internal.pageSize.getWidth();
          const pageH = pdf.internal.pageSize.getHeight();
          const m2 = 12;
          const mw = pageW - m2 * 2;
          const mh = pageH - m2 * 2;
          w = mw; h = mw / aspect;
          if (h > mh) { h = mh; w = h * aspect; }
          const x = (pageW - w) / 2;
          const y = (pageH - h) / 2;
          pdf.addImage(compositedURL, "PNG", x, y, w, h, undefined, "FAST");
          const blob = pdf.output("blob");
          resolve(URL.createObjectURL(blob));
        } catch (e) { reject(e); }
      };
      img.onerror = () => reject(new Error("Failed to load composited image for PDF."));
      img.src = compositedURL;
    });
  },

  _download(url, filename) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // For object URLs, revoke later.
    if (url.startsWith("blob:")) {
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 4000);
    }
  },

  async _run() {
    if (this._busy) return;
    this._busy = true;
    try {
      const form = this._readForm();
      const { fmt, dpi, filename } = form;
      let outURL, ext;
      const C = this._captures();
      if (C && !C.liveOnly()) {
        // A kept view, or several as a figure: composed from what was kept.
        ({ url: outURL, ext } = await C.run(form, (msg) => this._setStatus(msg)));
      } else {
        if (form.scale && !(Number.isFinite(form.scaleUnits) && form.scaleUnits > 0)) {
          const err = new Error("Enter a scale bar length greater than zero.");
          err.code = "capture-scale-invalid";
          throw err;
        }
        if (form.scale && !this._scaleModelForCurrentView(form.scaleUnits)) {
          const unit = VIEWER.meta?.spatial?.units || "dataset units";
          const err = new Error(`${form.scaleUnits} ${unit} does not fit in the current view. Use a smaller scale bar length or zoom out.`);
          err.code = "capture-scale-invalid";
          throw err;
        }
        const panelOpts = { legend: form.legend, scale: form.scale,
                            scaleUnits: form.scaleUnits, legendSize: form.legendSize };
        const anyDecoration = form.legend || form.scale;
        this._setStatus(`Capturing @ ${dpi}× …`);
        const snapshotURL = await this._captureCanvasAtDPI(dpi);
        if (fmt === "png") {
          this._setStatus("Composing PNG…");
          outURL = anyDecoration ? await this._compositePNG(snapshotURL, panelOpts) : snapshotURL;
          ext = "png";
        } else if (fmt === "svg") {
          this._setStatus("Encoding SVG…");
          outURL = await this._toSVG(snapshotURL, panelOpts);
          ext = "svg";
        } else if (fmt === "pdf") {
          this._setStatus("Wrapping PDF…");
          outURL = await this._toPDF(snapshotURL, panelOpts);
          ext = "pdf";
        } else {
          throw new Error("Unknown format: " + fmt);
        }
      }
      const fn = filename.replace(/\.(png|pdf|svg)$/i, "") + "." + ext;
      this._download(outURL, fn);
      this._setStatus("Done.");
      // Close shortly after a successful run so the download isn't blocked by overlay clicks.
      setTimeout(() => this.close(), 250);
    } catch (e) {
      // An oversized-resolution request is an expected user-input condition, not
      // an application error: log it as a warning and show its actionable
      // message verbatim (no "Failed:" prefix). Nothing is downloaded (the throw
      // skipped _download). Genuine failures still log as errors.
      const expected = e && (e.code === "capture-too-large" || e.code === "capture-scale-invalid"
        || e.code === "capture-empty");
      if (expected) console.warn("Capture skipped:", e.message || e);
      else console.error("Capture failed:", e);
      this._setStatus(expected
        ? (e.message || "The capture settings are not valid for this view.")
        : "Failed: " + (e?.message || e));
    } finally {
      this._busy = false;
    }
  },

  // Replace the existing #btn-screenshot wiring.
  // Remember an explicit user toggle so _syncDialog's "default everything valid
  // to on" never overrides a deliberate choice while the dialog is reopened.
  _wirePanelToggles() {
    const dlg = document.getElementById("capture-dialog");
    if (!dlg || this._toggleWired) return;
    this._toggleWired = true;
    dlg.querySelectorAll(".capture-legend, .capture-scalebar")
      .forEach(cb => cb.addEventListener("change", () => {
        cb.dataset.userSet = "1";
        if (cb.classList.contains("capture-scalebar")) this._syncScaleControlState();
      }));
  },

  init() {
    if (this._inited) return;
    this._inited = true;
    this._wirePanelToggles();
    // Without captures.js the button opens the dialog; with it,
    // PVCaptures.init() replaces this with the button's two-mode menu.
    const btn = document.getElementById("btn-screenshot");
    if (btn) btn.onclick = (e) => { e.preventDefault(); this.open(); };
    const dlg = document.getElementById("capture-dialog");
    if (!dlg) return;
    // Backdrop & explicit "Cancel" close.
    const backdrop = dlg.querySelector(".capture-backdrop");
    if (backdrop) backdrop.addEventListener("click", () => this.close());
    const cancelBtn = dlg.querySelector(".capture-cancel");
    if (cancelBtn) cancelBtn.addEventListener("click", () => this.close());
    const okBtn = dlg.querySelector(".capture-ok");
    if (okBtn) okBtn.addEventListener("click", () => this._run());
    // Track manual filename edits so we don't overwrite them on reopen.
    const fnInput = dlg.querySelector(".capture-filename");
    if (fnInput) fnInput.addEventListener("input", () => { fnInput.dataset.userEdited = "1"; });
    const scaleInput = dlg.querySelector(".capture-scale-value");
    if (scaleInput) scaleInput.addEventListener("input", () => this._setStatus(""));
    const scaleAuto = dlg.querySelector(".capture-scale-auto");
    if (scaleAuto) scaleAuto.addEventListener("click", () => {
      this._setAutoScaleValue();
      this._setStatus("");
      scaleInput?.focus();
    });
    // Escape closes the dialog (don't propagate to the global Escape handler).
    dlg.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.stopPropagation(); this.close(); }
      if (e.key === "Enter" && e.target.tagName !== "TEXTAREA" && !e.target.closest("button")) {
        e.preventDefault(); this._run();
      }
    });
  },
};

SCREENSHOT.init();
if (typeof window !== "undefined") window.SCREENSHOT = SCREENSHOT;
