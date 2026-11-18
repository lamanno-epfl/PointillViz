/* ==========================================================================
   embedinset.js — the linked-brushing overview inset ("MiniMap")
   --------------------------------------------------------------------------
   A small always-visible scatter docked top-left of the viewer canvas.
   Coordinated views (Vitessce-style): box-brush the inset to spotlight those
   cells in the main canvas, and any highlight set elsewhere (legend hover,
   lasso) is mirrored here live. Index i is the same cell in both views
   (VIEWER.positions and VIEWER.embedPositions are aligned 1:1).

   LAYOUT is chosen per view. The inset carries its own layout (spatial or
   embedding), set from the Embed tab's VIEW SETUP, so main and inset can show
   any of the four combinations. Both layouts run through the SAME projection
   and the SAME render(): only where the coordinates come from differs.

   COLOURING is not computed here. Every drawn cell's RGBA comes from
   VIEWER._lastColors — the exact buffer the main view just painted — so paint
   mode, normalization, missing values and every visibility rule are shared by
   construction. The one exception is a PINNED colouring: the user can hold the
   current colouring on this inset and then re-colour the main view. That is
   still not a second colour implementation — it is VIEWER.buildColorsWith(),
   i.e. the same _buildColors() with the paint function swapped, so selection,
   highlight, slab, section and lasso rules stay identical between the two
   views and only the base colouring differs. See viewer.js.

   Pure vanilla JS, no deck — a single 2D canvas drawn via ImageData for speed.
   VIEWER is a bare top-level global (NOT on window).
   ========================================================================== */
(function () {
  "use strict";

  const DPR = Math.min(2, window.devicePixelRatio || 1);
  const CSS_W = 200, CSS_H = 168;

  const EMBEDINSET = {
    el: null, canvas: null, ctx: null,
    name: null, px: null, py: null, has: null,
    _box: null, _dragging: false,

    // ---- per-dataset view state ------------------------------------------
    // layout: which coordinates THIS inset draws; "embedding" is the default.
    // layoutExplicit: whether the user has actually touched the MiniMap layout
    //   control. Until they have, the auto-hide below applies — that is what
    //   keeps "first open of the Embed tab changes nothing" true while still
    //   allowing UMAP/UMAP once it is asked for.
    // pinned: a captured colouring recipe (see VIEWER.capturePaintRecipe) or
    //   null when this inset follows the main view.
    _datasetKey: null,
    layout: "embedding",
    layoutExplicit: false,
    pinned: null,
    _layoutDrawn: null,
    _hidden: false,               // the user closed it with the × button

    init() {
      if (this.el) return;
      const wrap = document.getElementById("viewer-canvas-wrap");
      if (!wrap) return;
      const div = document.createElement("div");
      div.id = "embed-inset";
      div.className = "glass-panel";
      div.style.display = "none";
      div.setAttribute("aria-label", "Overview - drag to spotlight cells");
      div.innerHTML =
        '<header>' +
          '<span class="material-symbols-outlined" aria-hidden="true">scatter_plot</span>' +
          '<span class="ei-title">UMAP</span>' +
          '<span class="ei-status" aria-live="polite"></span>' +
          // Pin sits with the other view actions, top right. `push_pin` is the
          // established Material Symbols glyph for exactly this idea, it is not
          // used by any other control in this app, and it cannot be confused
          // with the × next to it. Active state is the shared .btn-mini.active
          // treatment plus a filled variant of the same glyph, so it reads as
          // pressed with and without colour.
          '<button class="ei-pin btn-mini" type="button" aria-pressed="false"' +
            ' title="Pin the current colouring to this overview"' +
            ' aria-label="Pin the current colouring to this overview">' +
            '<span class="material-symbols-outlined" aria-hidden="true">push_pin</span>' +
          '</button>' +
          '<button class="ei-close btn-mini" title="Hide overview" aria-label="Hide overview">&times;</button>' +
        '</header>' +
        '<div class="ei-body"><canvas id="embed-inset-canvas"></canvas></div>';
      wrap.appendChild(div);
      this.el = div;
      this.canvas = div.querySelector("#embed-inset-canvas");
      // "+" (EXPORT_ADD.plot): the overview as a picture with the layout and
      // the colouring of the moment; Open puts the layout back.
      if (typeof EXPORT_ADD !== "undefined") {
        EXPORT_ADD.plot(div.querySelector(".ei-body"), {
          id: "embed.inset", tab: null, label: "this overview",
          key: () => (this.el && this.el.style.display !== "none" && this.px) ? `inset:${VIEWER.meta ? VIEWER.meta.name : ""}:${this.layout}:${this.name}:${this.pinned ? "pinned" : ""}` : null,
          title: () => `${this.layout === "spatial" ? "Spatial" : (this.name || "Embedding")} overview`,
          data: () => ({}),
          picture: () => this.canvas,
          params: () => ({ layout: this.layout, embedding: this.name || null, pinned: !!this.pinned, paint: (typeof VIEWER.describePaint === "function") ? VIEWER.describePaint() : null }),
          state: () => ({ layout: this.layout, camera: EXPORT_ADD._cameraRecipe(), paint: EXPORT_ADD._paintRecipe() }),
          restore: async (st) => {
            if (st.camera && typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME._camera(st.camera);
            this._hidden = false;
            await this.setLayout(st.layout || "embedding", { explicit: true });
          },
        });
      }
      this.canvas.width = Math.round(CSS_W * DPR);
      this.canvas.height = Math.round(CSS_H * DPR);
      this.canvas.style.width = CSS_W + "px";
      this.canvas.style.height = CSS_H + "px";
      this.ctx = this.canvas.getContext("2d", { willReadFrequently: true });
      div.querySelector(".ei-close").addEventListener("click", () => {
        this._hidden = true;
        this.hide();
      });
      // A plain <button>, so Enter/Space activate it and the focus ring comes
      // from the shared .btn-mini styling — no key handling of its own.
      div.querySelector(".ei-pin").addEventListener("click", () => this.togglePin());
      this._wirePointer();
      if (typeof VIEWER !== "undefined") {
        VIEWER.onDatasetReady = () => this.onDatasetReady();
        VIEWER.onHighlightChange = () => this.render();
        // Re-render whenever the main viewer's per-cell color buffer
        // changes (paint-mode switch, gene/protein/niche pick, style or
        // color-scale change, highlight, dataset load — anything that
        // calls VIEWER.repaint()). No independent color calculation lives
        // here; see render(). This slot is shared by more than one module
        // (e.g. Sections' Analyze-by composition chart, wired earlier in
        // the SAME VIEWER.open() call that later triggers this init() via
        // onDatasetReady — see viewer.js) — chain onto whatever handler is
        // already there instead of silently discarding it.
        const prevOnColorsChanged = VIEWER.onColorsChanged;
        VIEWER.onColorsChanged = () => {
          if (typeof prevOnColorsChanged === "function") prevOnColorsChanged();
          this.render();
        };
      }
    },

    // ---- layout ------------------------------------------------------------
    // Whether this inset can draw a given layout at all. An embedding needs one
    // to exist and to be meaningful; spatial coordinates always exist.
    canShowLayout(layout) {
      const m = (typeof VIEWER !== "undefined" && VIEWER.meta) || null;
      if (!m) return false;
      if (layout !== "embedding") return !!(VIEWER.fields && VIEWER.fields.x);
      const embs = m.embeddings || [];
      return !!embs.length && embeddingIsMeaningful(m);
    },

    // Called by the Embed tab's VIEW SETUP. Explicit: from here on this inset
    // shows what it was told to, including the redundant-looking UMAP/UMAP.
    setLayout(layout, opts) {
      const want = layout === "spatial" ? "spatial" : "embedding";
      if (!this.canShowLayout(want)) return Promise.resolve(false);
      this.layout = want;
      if (!opts || opts.explicit !== false) this.layoutExplicit = true;
      // An explicit choice also un-hides: asking for a layout is asking to see
      // it, and leaving the panel closed would read as the control being dead.
      if (this.layoutExplicit) this._hidden = false;
      this.px = null;
      return this._refresh().then(() => true);
    },

    // The layout this inset is meant to be drawing. Deliberately NOT
    // "whichever one happens to work": falling back to spatial when the
    // embedding is unavailable would show an overview panel for a dataset with
    // no embedding — or an atlas showing several independently fitted ones —
    // where by default there is none. _refresh() hides instead when the layout
    // cannot be drawn.
    _effectiveLayout() {
      return this.layout;
    },

    // The "both views show the same embedding, so this one adds nothing" rule.
    //
    // It is dormant in practice: the only caller is _refresh() by way of
    // onDatasetReady(), and VIEWER.open() sets geometryMode back to "spatial"
    // before firing that — so it cannot be true there. It states the intent
    // for a dataset that somehow opens in embedding mode, and it is suppressed
    // once the user has chosen a MiniMap layout, which is what makes an
    // explicit UMAP/UMAP pairing stick.
    _autoHidden() {
      if (this.layoutExplicit) return false;
      return typeof VIEWER !== "undefined" && VIEWER.geometryMode === "embedding";
    },

    // ---- colouring pin ------------------------------------------------------
    isPinned() { return !!this.pinned; },

    togglePin() {
      if (this.pinned) this.unpin();
      else this.pin();
    },

    // Capture the colouring the main view is showing RIGHT NOW. Only the
    // colouring: selection, filters, hover, highlight, lasso, camera, zoom,
    // layout, the active analysis population and the global cell size are all
    // deliberately absent from the recipe, so the inset keeps tracking every
    // one of them live.
    pin() {
      if (typeof VIEWER === "undefined") return false;
      const recipe = VIEWER.capturePaintRecipe ? VIEWER.capturePaintRecipe() : null;
      if (!recipe) {
        this._toast("There is no colouring to pin yet.");
        return false;
      }
      this.pinned = recipe;
      this._syncHeader();
      this.render();
      this._toast(`${recipe.label} colouring pinned to the overview.`);
      return true;
    },

    // Release the recipe. Dropping the reference is the whole cleanup: no
    // listener, observer or GPU resource is held by a pin (the inset draws to
    // its own 2D canvas, and the buffer is rebuilt per render, never retained),
    // so the captured closure and whatever value arrays it kept alive become
    // collectable the moment this field is nulled.
    unpin() {
      if (!this.pinned) return false;
      this.pinned = null;
      this._syncHeader();
      this.render();
      this._toast("Overview now follows the Main View colouring.");
      return true;
    },

    // A pinned recipe belongs to the dataset it was taken in. Cell indices,
    // gene arrays and category levels are all dataset-specific, so one that
    // somehow survived a switch would colour the new dataset by the old one's
    // data.
    _pinnedValidHere() {
      if (!this.pinned) return false;
      const ds = (typeof VIEWER !== "undefined" && VIEWER.meta) ? VIEWER.meta.name : null;
      return this.pinned.datasetKey === ds;
    },

    // The app's shared 3s status line (app.js). Guarded because this module is
    // also loaded by tests that stub the page: a missing toast costs nothing,
    // since the header status line states the pin state permanently anyway.
    _toast(msg) {
      if (typeof toast === "function") toast(msg);
    },

    // ---- header -------------------------------------------------------------
    // "UMAP · Cell Types · Pinned" / "Spatial · Col1a1 · Follows Main".
    // Three facts, one line, in the order the user asks them: what am I looking
    // at, coloured by what, and is that colouring mine or the main view's.
    _syncHeader() {
      if (!this.el) return;
      const layout = this._effectiveLayout();
      const layoutLabel = layout === "spatial"
        ? "Spatial"
        : (this.name ? String(this.name) : "UMAP");
      const pinned = this.isPinned() && this._pinnedValidHere();
      const colour = pinned
        ? (this.pinned.label || "Pinned colouring")
        : ((typeof VIEWER !== "undefined" && VIEWER.describePaint)
            ? VIEWER.describePaint() : "");
      const bits = [];
      if (colour) bits.push(colour);
      bits.push(pinned ? "Pinned" : "Follows Main");
      const statusText = bits.join(" · ");
      // render() calls this on every repaint so the live colouring stays
      // current, and most repaints do not change a word of it. Compare first
      // rather than rewriting four DOM properties each time.
      const memo = `${layoutLabel} ${statusText}`;
      if (this._headerMemo === memo) return;
      this._headerMemo = memo;

      const title = this.el.querySelector(".ei-title");
      const status = this.el.querySelector(".ei-status");
      if (title) title.textContent = layoutLabel.slice(0, 14);
      if (status) {
        status.textContent = statusText;
        status.title = `${layoutLabel} · ${statusText}`;
      }
      const pin = this.el.querySelector(".ei-pin");
      if (pin) {
        pin.classList.toggle("active", pinned);
        pin.setAttribute("aria-pressed", pinned ? "true" : "false");
        const label = pinned
          ? `Unpin the overview colouring (currently ${colour}) so it follows the Main View again`
          : "Pin the current colouring to this overview";
        pin.title = label;
        pin.setAttribute("aria-label", label);
      }
    },

    onDatasetReady() {
      this.init();
      const m = VIEWER.meta || {};
      const key = m.name || null;
      // A dataset switch invalidates the pin (dataset-specific arrays) and the
      // layout choice, and re-opens a panel the user had closed for the
      // previous dataset — the same "fresh open" treatment the rest of the
      // per-dataset state gets in VIEWER.open().
      if (key !== this._datasetKey) {
        this._datasetKey = key;
        this.pinned = null;
        this.layout = "embedding";
        this.layoutExplicit = false;
        this._hidden = false;
      }
      const embs = m.embeddings || [];
      // On an atlas, meta.embeddings lists only the embeddings that apply to
      // the current selection: a shared one always, a per-section one while a
      // single section is shown (`embeddingIsMeaningful`, util.js). Without
      // one, canShowLayout() refuses the layout and _effectiveLayout() falls
      // back to spatial rather than overplotting unrelated coordinate systems.
      this.name = (embs.length && embs[0])
        ? ((embs[0] && embs[0].name) ? embs[0].name : embs[0]) : null;
      this._refresh();
    },

    // Re-prepare the projection for the CURRENT layout and redraw. The one
    // place that decides whether this inset is on screen at all.
    async _refresh() {
      if (!this.el) return;
      const layout = this._effectiveLayout();
      if (this._hidden || this._autoHidden() || !this.canShowLayout(layout)) {
        this.px = null;
        this.hide();
        this._syncHeader();
        return;
      }
      await this._prep(layout);
      this._syncHeader();
      if (!this.px) { this.hide(); return; }
      this.show();
      this.render();
    },

    // Re-evaluate for a composition change WITHOUT a dataset switch — an atlas
    // section selection (ATLAS.recompose calls this). onDatasetReady only fires
    // from VIEWER.open(), so without this hook the inset would keep drawing a
    // `px` array sized to the PREVIOUS composition against the new, differently
    // sized color buffer.
    onCompositionChanged() {
      if (!this.el) return;
      this.px = null;
      // Recomposition rebuilds the cell index space, so a recipe captured
      // against the previous composition would colour the wrong cells.
      this.pinned = null;
      this.onDatasetReady();
    },

    // The MAIN view's geometry changed. Deliberately header-only.
    //
    // This inset's own layout is independent of the main view's, so there is
    // nothing to re-project. It must also NOT re-run _refresh(): _autoHidden()
    // would then fire on a mid-session switch to the embedding. That check
    // runs only from onDatasetReady(), and VIEWER.open() resets geometryMode
    // to "spatial" before calling it — so the auto-hide is dormant in
    // practice, and pressing "Show on UMAP" leaves this inset on screen.
    onMainGeometryChanged() {
      if (!this.el) return;
      this._syncHeader();
    },

    async _prep(layout) {
      const n = VIEWER.meta.n_cells;
      let getX, getY, has = null;
      if (layout === "spatial") {
        // fields.x/y are the canonical spatial coordinates — the same arrays
        // the tooltip, the lasso and every spatial tool read, already carrying
        // an atlas composition's per-section offsets. No second copy of the
        // positions is made.
        const xs = VIEWER.fields && VIEWER.fields.x;
        const ys = VIEWER.fields && VIEWER.fields.y;
        if (!xs || !ys) { this.px = null; return; }
        getX = (i) => xs[i];
        getY = (i) => ys[i];
      } else {
        const got = await VIEWER.fetchEmbedding(this.name);
        if (!got) { this.px = null; return; }
        const pos = got.positions;
        has = got.hasCoord;
        getX = (i) => pos[i * 3];
        getY = (i) => pos[i * 3 + 1];
      }
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 0; i < n; i++) {
        if (has && !has[i]) continue;
        const x = getX(i), y = getY(i);
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
      if (!Number.isFinite(minX) || !Number.isFinite(minY)) { this.px = null; return; }
      const W = this.canvas.width, H = this.canvas.height;
      const pad = 6 * DPR;
      const s = Math.min((W - 2 * pad) / ((maxX - minX) || 1), (H - 2 * pad) / ((maxY - minY) || 1));
      const ox = pad + (W - 2 * pad - s * (maxX - minX)) / 2;
      const oy = pad + (H - 2 * pad - s * (maxY - minY)) / 2;
      const px = new Int16Array(n), py = new Int16Array(n);
      for (let i = 0; i < n; i++) {
        if (has && !has[i]) { px[i] = -1; continue; }
        const x = getX(i), y = getY(i);
        if (!Number.isFinite(x) || !Number.isFinite(y)) { px[i] = -1; continue; }
        px[i] = (ox + (x - minX) * s) | 0;
        // Spatial coordinates come from an image whose row 0 is the TOP, so
        // they are drawn with y growing downward; an embedding is plotted with
        // y growing up (scanpy/matplotlib), which is the same flip the main
        // view applies in setGeometry(). Getting this wrong mirrors the inset
        // against the main canvas.
        py[i] = layout === "spatial"
          ? (oy + (y - minY) * s) | 0
          : (H - (oy + (y - minY) * s)) | 0;
      }
      this.px = px; this.py = py; this.has = has;
      this._layoutDrawn = layout;
    },

    // Is a pinned recipe actually in force right now?
    _pinnedActive() {
      return this.isPinned() && this._pinnedValidHere()
        && typeof VIEWER.buildColorsWith === "function";
    },

    // The per-cell RGBA this inset draws with.
    //
    // Unpinned (the default): the main view's own buffer, byte for byte.
    // Pinned: the same _buildColors() with the pinned paint function swapped
    // in, so the base colouring differs and NOTHING else does.
    //
    // Deliberately NOT cached against VIEWER.paintHash. That counter is bumped
    // by setPaint, the highlight setters, the categorical focus and the lasso
    // outline — but NOT by setSectionVisibility, setSectionFocus or a slab
    // change, which repaint() without touching it. Keyed on paintHash, this
    // buffer would keep drawing cells the main view had just hidden. Rebuilding
    // per render is one O(n) pass, it happens only while a colouring is pinned,
    // and it starts no expression or pathway work: the recipe is a closure over
    // arrays it already holds, so evaluating it is array lookups and nothing
    // else. That is what keeps a resize, a focus or a layout switch cheap.
    _colorBuffer() {
      if (!this._pinnedActive()) return VIEWER._lastColors || VIEWER._buildColors();
      const built = VIEWER.buildColorsWith(this.pinned.paintFn);
      return built || VIEWER._lastColors || VIEWER._buildColors();
    },

    render() {
      if (!this.el || this.el.style.display === "none" || !this.px) return;
      const W = this.canvas.width, H = this.canvas.height, ctx = this.ctx;
      const bg = getComputedStyle(document.body).getPropertyValue("--canvas-bg").trim() || "#0A0C10";
      ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H);
      const img = ctx.createImageData(W, H), data = img.data;
      const n = VIEWER.meta.n_cells, px = this.px, py = this.py;
      // Single source of color truth: either the exact per-cell RGBA buffer the
      // main view just painted with, or — while a colouring is pinned here —
      // that same pipeline evaluated with the pinned paint function. Either way
      // the palette, scale, normalization, missing-value alpha and the
      // highlight/dim state come from one implementation, in viewer.js.
      const colors = this._colorBuffer();
      // Kept for _brush(): the brush must be able to pick exactly what was
      // DRAWN, and recomputing colours on every pointer move would be an O(n)
      // pass per mousemove. Same object the loop below reads, so the two can
      // never disagree.
      this._drawnColors = colors;
      // The inset follows the MAIN VIEW's lasso policy rather than having one
      // of its own (VIEWER._lassoHidesUnselected / _lassoGreysUnselected):
      //   - lassoing in the spatial view greys the non-selected cells, and the
      //     inset shows that same grey context, so the selection is read
      //     against the whole embedding instead of floating in an empty frame;
      //   - lassoing in the full embedding view hard-filters, and the inset
      //     hard-filters with it.
      // The grey is not computed here: _buildColors already rewrote those
      // cells' RGB to the neutral context colour, so this reads the same
      // buffer as always and only decides WHICH entries are drawn.
      const selectionMask = VIEWER._selectionMask;
      const hideUnselected = !!selectionMask && VIEWER._lassoHidesUnselected();
      const plot = (i, r, g, b, a) => {
        const x = px[i]; if (x < 0) return;
        const y = py[i]; if (x >= W || y < 0 || y >= H) return;
        const o = (y * W + x) * 4;
        if (a >= data[o + 3]) { data[o] = r; data[o + 1] = g; data[o + 2] = b; data[o + 3] = a; }
      };
      // Two passes so the selection always wins the pixel: plot() keeps the
      // higher alpha, and context cells carry the SAME alpha as selected ones
      // (only their RGB differs), so a single pass would let whichever cell
      // came later in index order cover the other.
      const draw = (wantSelected) => {
        for (let i = 0; i < n; i++) {
          const selected = !selectionMask || !!selectionMask[i];
          if (selected !== wantSelected) continue;
          if (!selected && hideUnselected) continue;
          const a = colors[i * 4 + 3];
          if (a === 0) continue; // missing / masked / hidden — same treatment as the main view
          plot(i, colors[i * 4], colors[i * 4 + 1], colors[i * 4 + 2], a);
        }
      };
      if (selectionMask) draw(false);   // grey context underneath
      draw(true);                       // selection on top
      ctx.putImageData(img, 0, 0);
      if (this._box) {
        const b = this._box;
        ctx.strokeStyle = getComputedStyle(document.body).getPropertyValue("--phosphor").trim() || "#6FE0BD";
        ctx.lineWidth = Math.max(1, DPR);
        ctx.setLineDash([4 * DPR, 3 * DPR]);
        ctx.strokeRect(Math.min(b.x0, b.x1), Math.min(b.y0, b.y1), Math.abs(b.x1 - b.x0), Math.abs(b.y1 - b.y0));
        ctx.setLineDash([]);
      }
      // While unpinned the status line names the LIVE colouring, so it has to
      // be refreshed with the pixels rather than only on a state change.
      this._syncHeader();
    },

    _wirePointer() {
      const cv = this.canvas;
      const toDev = (e) => {
        const r = cv.getBoundingClientRect();
        return { x: (e.clientX - r.left) * (cv.width / r.width), y: (e.clientY - r.top) * (cv.height / r.height) };
      };
      cv.addEventListener("mousedown", (e) => {
        if (!this.px) return;
        this._dragging = true;
        const p = toDev(e);
        this._box = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
        e.preventDefault();
      });
      window.addEventListener("mousemove", (e) => {
        if (!this._dragging) return;
        const p = toDev(e);
        this._box.x1 = p.x; this._box.y1 = p.y;
        this._brush(false);
      });
      window.addEventListener("mouseup", () => {
        if (!this._dragging) return;
        this._dragging = false;
        const b = this._box;
        const tiny = b && Math.abs(b.x1 - b.x0) < 3 && Math.abs(b.y1 - b.y0) < 3;
        // brush BEFORE clearing _box (brush reads this._box).
        if (tiny || !b) { VIEWER.clearHighlight(); } else { this._brush(true); }
        this._box = null;
        this.render();
      });
    },

    // Brushing publishes a set of CELL INDICES, which is why it keeps working
    // when the two views show different coordinate systems: this inset decides
    // which cells the rectangle covers in ITS layout, and the main view
    // spotlights exactly those cells wherever they sit in its own. Nothing
    // about one view's camera is ever interpreted in the other's space, and no
    // camera rectangle is drawn here at all — only the user's own brush box.
    _brush() {
      const b = this._box; if (!b || !this.px) return;
      const x0 = Math.min(b.x0, b.x1), x1 = Math.max(b.x0, b.x1);
      const y0 = Math.min(b.y0, b.y1), y1 = Math.max(b.y0, b.y1);
      // A brush may only pick cells that are actually VISIBLE here. The final
      // alpha is the one place that already answers that: _buildColors() has
      // composed the slab, the section visibility, the embedding validity, the
      // categorical focus and the Lasso policy into it, so a zero means "not
      // drawn" for every one of those reasons at once. Without this, a brush
      // over a region hidden by an active slab would highlight the cells
      // underneath it.
      //
      // Reuses the buffer the last render actually drew with — no second slab
      // membership test, and no colour recomputation per pointer move. Falls
      // back to the viewer's shared buffer only if a brush somehow precedes
      // the first render.
      const colors = this._drawnColors || VIEWER._lastColors;
      const set = new Set(), px = this.px, py = this.py, n = VIEWER.meta.n_cells;
      for (let i = 0; i < n; i++) {
        const x = px[i]; if (x < 0) continue;
        if (colors && colors[i * 4 + 3] === 0) continue;
        const y = py[i];
        if (x >= x0 && x <= x1 && y >= y0 && y <= y1) set.add(i);
      }
      if (set.size) VIEWER.setHighlight(set); else VIEWER.clearHighlight();
    },

    show() { if (this.el) this.el.style.display = ""; },
    hide() { if (this.el) this.el.style.display = "none"; },

    // Called by PANEL_INTERACTIONS (frontend/js/panelInteractions.js) after
    // the user drags a corner handle to resize the #embed-inset panel —
    // `cssW`/`cssH` are the NEW available content-box size (already measured
    // from .ei-body, i.e. panel size minus header/padding). Resizes the
    // REAL canvas buffer (same DPR convention as init()) and re-runs the
    // existing _prep()/render() pathway so points, brush, and highlights
    // stay aligned with the new size — never recomputes the embedding
    // itself and never refetches expression.
    resize(cssW, cssH) {
      if (!this.canvas || cssW <= 0 || cssH <= 0) return;
      this.canvas.width = Math.round(cssW * DPR);
      this.canvas.height = Math.round(cssH * DPR);
      this.canvas.style.width = cssW + "px";
      this.canvas.style.height = cssH + "px";
      this._prep(this._effectiveLayout()).then(() => this.render());
    },
  };

  window.EMBEDINSET = EMBEDINSET;
  if (typeof VIEWER !== "undefined") {
    VIEWER.onDatasetReady = () => EMBEDINSET.onDatasetReady();
    VIEWER.onHighlightChange = () => EMBEDINSET.render();
    // Chain onto whatever handler already exists here (matches init()'s own
    // chaining above) rather than overwriting it outright — harmless at
    // this module-load-time point (nothing has chained yet), but keeps
    // both assignment sites in this file consistent.
    const prevOnColorsChanged0 = VIEWER.onColorsChanged;
    VIEWER.onColorsChanged = () => {
      if (typeof prevOnColorsChanged0 === "function") prevOnColorsChanged0();
      EMBEDINSET.render();
    };
  }
})();
