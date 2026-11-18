// PointillViz — the Image tab: which images show, which of their channels,
// and each channel's colour, window and gamma.
//
// The picture itself is drawn by imagetiles.js (window.PVImageTiles), which
// also owns every value this tab edits. This file is only the instrument
// panel: it reads that state, writes it back through PVImageTiles' setters,
// and re-reads it when the module says it changed — so the header's Image
// dropdown, a restored session and this tab can never disagree.
//
// One card per VISIBLE channel, because that is what there is to adjust: a
// histogram of the channel with three handles on it — black point, white point
// and, between them, gamma (the intensity that is drawn at half brightness).
// The histogram's axis is the tile CODE, which for a deep image is a square
// root of intensity (see backend/imagefiles.py): the dim end, where a
// fluorescence window is nearly always set, gets most of the width. Every
// number shown, typed or stored is in the image's own units.
//
// Dragging a handle is a deck redraw, never a repaint (PVImageTiles reads the
// state at draw time), so it is as fast with many cells on screen as with none.
(function () {
  "use strict";

  // Why the current view draws no image ("" when it does), as the Transcripts
  // tab words the same three cases.
  const BLOCK_NOTE = {
    "3d": "Tissue images are not drawn in the 3D view (2D only).",
    embedding: "Tissue images are not drawn in the embedding view — switch back to spatial.",
    landscape: "Tissue images are not drawn in the Expression Landscape.",
  };
  const HIST_H = 34;                 // CSS px of the histogram strip
  // Half-brightness position of the gamma handle between the two others:
  // out = v^gamma  ⇒  out = 0.5 at v = 0.5^(1/gamma).
  const gammaToPos = (g) => Math.pow(0.5, 1 / g);
  const posToGamma = (p) => Math.log(0.5) / Math.log(p);

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const IT = () => (typeof window !== "undefined" && window.PVImageTiles) || null;

  // A value in the image's units, at the precision its range calls for.
  function fmtValue(v, span) {
    if (!Number.isFinite(v)) return "";
    if (span >= 50) return String(Math.round(v));
    const digits = span >= 5 ? 1 : span >= 0.5 ? 2 : 3;
    return String(+v.toFixed(digits));
  }

  const PVImagePanel = {
    _panel: null,
    _dataset: null,
    sel: null,                      // id of the image whose controls are shown
    _raf: 0,
    _drag: null,

    // ---- mount / refresh ---------------------------------------------------
    mount(panel) {
      this._panel = panel;
      const T = IT();
      if (!T || !T.groups.length) {
        panel.innerHTML = `${panelHead("Image", "")}<p class="muted">No image in this dataset.</p>`;
        return;
      }
      if (this._dataset !== T.datasetName) { this._dataset = T.datasetName; this.sel = null; }
      const nCh = T.groups.reduce((a, g) => a + (g.kind === "fluorescence" ? g.layers.length : 0), 0);
      const sub = `${T.groups.length} image${T.groups.length > 1 ? "s" : ""}`
        + (nCh ? ` · ${nCh} channel${nCh > 1 ? "s" : ""}` : "");
      panel.innerHTML = `
        ${panelHead("Image", sub)}
        <p class="muted imv-status"></p>
        <p class="muted imv-note" hidden></p>
        <div class="panel-section imv-images" role="list" aria-label="Images"></div>
        <div class="panel-section imv-body"></div>`;
      if (!this._wired) {
        this._wired = true;
        T.onChange((kind) => this._onChange(kind));
        // The histograms are drawn in theme colours.
        if (typeof MutationObserver === "function") {
          new MutationObserver(() => this._syncCards(true))
            .observe(document.body, { attributes: true, attributeFilter: ["class"] });
        }
        document.addEventListener("mousedown", (e) => {
          if (this._pop && !this._pop.contains(e.target) && !e.target.closest?.(".imv-sw")) this._closeColors();
        }, true);
        document.addEventListener("keydown", (e) => {
          if (e.key === "Escape" && this._pop) { e.stopPropagation(); this._closeColors(true); }
        }, true);
      }
      this._render();
    },

    // Entering the tab: with nothing on yet, show the image the dataset
    // nominates — a tab opened to adjust a picture should show the picture.
    // For the same reason the cells are dimmed unless somebody chose otherwise:
    // on a dense slide they cover every pixel of it. (An image switched on from
    // the header, with this tab never opened, keeps its cells as they were.)
    onActivate() {
      const T = IT();
      if (!T || !T.groups.length || typeof VIEWER === "undefined") return;
      if (!T.cellsChosen) T.setCells("dim");
      T.syncPrimary(VIEWER.imageLayerName);
      if (!VIEWER.imageLayerName && !this._viewBlock()) {
        const g = T.groupOf(T.defaultLayer) || T.groups[0];
        VIEWER.setImageLayer(g.id);
      }
      this._follow();
      this._render();
    },

    // The controls are for an image that is on screen: when the selected one is
    // not and another is, the panel moves to it.
    _follow() {
      const T = IT();
      if (!T || (this.sel && this._shown(this.sel))) return false;
      const g = typeof VIEWER !== "undefined" ? T.groupOf(VIEWER.imageLayerName) : null;
      if (!g || g.id === this.sel) return false;
      this.sel = g.id;
      return true;
    },

    _viewBlock() {
      const V = typeof VIEWER !== "undefined" ? VIEWER : null;
      if (!V) return "";
      return V.view3D ? "3d" : V.geometryMode === "embedding" ? "embedding"
        : (V.landscape && V.landscape.active) ? "landscape" : "";
    },

    // Each kind of change redraws only what it can have moved. In particular a
    // channel toggle must not rebuild the list it was clicked in: that would
    // empty the search box and scroll a long list back to its top.
    _onChange(kind) {
      const panel = this._panel;
      if (!panel || !panel.isConnected) return;
      if (kind === "look") { this._syncCards(); return; }
      if (kind === "cells") { this._syncControls(); return; }
      if (kind === "channels") {
        this._renderCards();
        this._renderList();
        this._syncStatus();
        this._syncCards(true);
        return;
      }
      // "stack": which images are on. Switched from the header's dropdown, the
      // panel follows to the image now shown; switched with this panel's own
      // eye, it stays where the reader put it (an image is often flicked off
      // and on again to compare).
      if (!this._ownToggle && this._follow()) { this._render(); return; }
      this._renderImages();
      this._syncStatus();
    },

    _render() {
      const panel = this._panel, T = IT();
      if (!panel || !panel.isConnected || !T || !T.groups.length) return;
      if (!this.sel || !T.group(this.sel)) {
        this.sel = (typeof VIEWER !== "undefined" && T.groupOf(VIEWER.imageLayerName)
          ? T.groupOf(VIEWER.imageLayerName).id : null) || T.primary() || T.groups[0].id;
      }
      this._renderImages();
      this._renderBody();
      this._syncStatus();
    },

    // ---- the images --------------------------------------------------------
    _shown(id) {
      const T = IT();
      const name = typeof VIEWER !== "undefined" ? VIEWER.imageLayerName : null;
      return T._shownGroups(name).has(id);
    },

    _renderImages() {
      const host = this._panel.querySelector(".imv-images"), T = IT();
      host.innerHTML = "";
      for (const g of T.groups) {
        const on = this._shown(g.id);
        const row = document.createElement("div");
        row.className = "imv-image" + (g.id === this.sel ? " selected" : "") + (on ? " on" : "");
        row.setAttribute("role", "listitem");
        row.dataset.id = g.id;
        const meta = g.kind === "fluorescence"
          ? `${g.layers.length} channel${g.layers.length > 1 ? "s" : ""}` : "colour";
        row.innerHTML = `
          <button type="button" class="imv-eye" role="switch" aria-checked="${on}"
            aria-label="Show ${esc(g.label)}" title="${on ? "Hide" : "Show"} ${esc(g.label)}">
            <span class="material-symbols-outlined" aria-hidden="true">${on ? "visibility" : "visibility_off"}</span>
          </button>
          <button type="button" class="imv-image-pick" aria-pressed="${g.id === this.sel}"
            title="${esc(this._imageTitle(g))}">
            <span class="imv-image-name">${esc(g.label)}</span>
            <span class="imv-image-meta">${meta}</span>
          </button>`;
        row.querySelector(".imv-eye").onclick = () => this._toggleImage(g.id);
        row.querySelector(".imv-image-pick").onclick = () => {
          if (this.sel === g.id) return;
          this.sel = g.id;
          this._render();
        };
        host.appendChild(row);
      }
    },

    _imageTitle(g) {
      const l = g.layers[0];
      const mpp = l.micronsPerPixel ? ` · ${+l.micronsPerPixel.toFixed(4)} µm/px` : "";
      return `${l.width.toLocaleString()} × ${l.height.toLocaleString()} px${mpp}`
        + (g.source && g.source.file ? ` · ${g.source.file}` : "");
    },

    _toggleImage(id) {
      const T = IT();
      const block = this._viewBlock();
      if (block) { try { VIEWER.toast(BLOCK_NOTE[block], "warn"); } catch (e) {} return; }
      // The stack must describe what is drawn before one image is flipped in it.
      T.syncPrimary(VIEWER.imageLayerName);
      this._ownToggle = true;
      try { T.setGroupOn(id, !T.isGroupOn(id)); } finally { this._ownToggle = false; }
    },

    // ---- the selected image's controls -------------------------------------
    _renderBody() {
      const body = this._panel.querySelector(".imv-body"), T = IT();
      const g = T.group(this.sel);
      this._closeColors();
      const seg = `
        <div class="pv-seg imv-cells" role="radiogroup" aria-label="Cells over the image">
          ${[["show", "Show", "Cells at their normal opacity"],
             ["dim", "Dim", "Cells faded so the image shows through; segmentation outlines stay"],
             ["hide", "Hide", "The image only (cells still answer hover)"]]
            .map(([v, text, title]) => `<button type="button" class="pv-seg-btn" data-v="${v}" role="radio" aria-checked="false" title="${title}">${text}</button>`).join("")}
        </div>`;
      const common = `
        <div class="ctrl-row tune-row">
          <label class="tune"><span>Opacity</span><input type="range" class="imv-opacity" min="0" max="1" step="0.01" aria-label="Image opacity"><span class="tune-val imv-opacity-val"></span></label>
        </div>
        <span class="imv-label">Cells</span>
        ${seg}`;
      if (g.kind === "brightfield") {
        body.innerHTML = `${common}
          <span class="imv-label">Levels</span>
          <div class="imv-cards"></div>
          <div class="ctrl-row tune-row">
            <label class="tune"><span>Saturation</span><input type="range" class="imv-sat" min="0" max="2" step="0.01" aria-label="Saturation"><span class="tune-val imv-sat-val"></span></label>
          </div>`;
        body.querySelector(".imv-cards").appendChild(this._card(g, null));
        const sat = body.querySelector(".imv-sat");
        sat.oninput = () => T.setGroupLook(g.id, { saturation: +sat.value });
      } else if (g.layers.length === 1) {
        // One channel: nothing to pick, so no list — the card is the image.
        body.innerHTML = `${common}
          <span class="imv-label">Levels</span>
          <div class="imv-cards"></div>`;
        body.querySelector(".imv-cards").appendChild(this._card(g, g.layers[0]));
      } else {
        body.innerHTML = `${common}
          <div class="imv-cards" role="list" aria-label="Visible channels"></div>
          <div class="imv-list-head">
            <span class="imv-label">Channels</span>
            <span class="imv-count"></span>
            <button type="button" class="btn-mini imv-auto-all" title="Fit the window of every shown channel to what is on screen (2nd to 99.8th percentile)">Auto</button>
            <button type="button" class="btn-mini imv-reset-all" title="Every channel of this image back to its default colour, window and gamma">Reset</button>
          </div>
          ${g.layers.length > 8 ? `<input class="input imv-search" placeholder="Search channel…" autocomplete="off" spellcheck="false" aria-label="Search channels">` : ""}
          <ul class="legend imv-list"></ul>`;
        const search = body.querySelector(".imv-search");
        if (search) search.oninput = () => this._renderList();
        const list = body.querySelector(".imv-list");
        if (typeof pvListbox === "function") pvListbox(list, { label: "Image channels", multiselect: true });
        body.querySelector(".imv-reset-all").onclick = () => T.resetGroup(g.id);
        body.querySelector(".imv-auto-all").onclick = () => this._auto(T.visibleChannels(g.id));
        this._renderCards();
        this._renderList();
      }
      const op = body.querySelector(".imv-opacity");
      op.oninput = () => T.setGroupLook(g.id, { opacity: +op.value });
      const btns = [...body.querySelectorAll(".imv-cells .pv-seg-btn")];
      btns.forEach((b, i) => {
        b.onclick = () => T.setCells(b.dataset.v);
        b.onkeydown = (e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const next = btns[(i + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
          next.focus(); next.click();
        };
      });
      this._syncControls();
      this._syncCards(true);
    },

    _syncControls() {
      const body = this._panel && this._panel.querySelector(".imv-body"), T = IT();
      if (!body || !T) return;
      const g = T.group(this.sel);
      if (!g) return;
      const look = T.groupLook(g.id);
      const set = (sel, val, out, text) => {
        const el = body.querySelector(sel);
        if (!el) return;
        if (document.activeElement !== el) el.value = String(val);
        el.setAttribute("aria-valuetext", text);
        const o = body.querySelector(out);
        if (o) o.textContent = text;
      };
      set(".imv-opacity", look.opacity, ".imv-opacity-val", look.opacity.toFixed(2));
      set(".imv-sat", look.saturation, ".imv-sat-val", `×${look.saturation.toFixed(2)}`);
      body.querySelectorAll(".imv-cells .pv-seg-btn").forEach((b) => {
        const on = b.dataset.v === T.cells;
        b.classList.toggle("active", on);
        b.setAttribute("aria-checked", String(on));
        b.tabIndex = on ? 0 : -1;
      });
    },

    _syncStatus() {
      const el = this._panel && this._panel.querySelector(".imv-status"), T = IT();
      if (!el || !T) return;
      const g = T.group(this.sel);
      const note = this._panel.querySelector(".imv-note");
      const block = this._viewBlock();
      if (note) { note.hidden = !block; note.textContent = block ? BLOCK_NOTE[block] : ""; }
      if (!g) { el.textContent = ""; return; }
      const l = g.layers[0];
      const size = `${l.width.toLocaleString()} × ${l.height.toLocaleString()} px`;
      const mpp = l.micronsPerPixel ? ` · ${+l.micronsPerPixel.toFixed(4)} µm/px` : "";
      el.textContent = size + mpp;
      const count = this._panel.querySelector(".imv-count");
      if (count && g.kind === "fluorescence") {
        const n = T.visibleChannels(g.id).length;
        count.textContent = `${n} of ${g.layers.length} shown`
          + (g.layers.length > T.MAX_CHANNELS ? ` · up to ${T.MAX_CHANNELS}` : "");
      }
    },

    // ---- channel cards -----------------------------------------------------
    _renderCards() {
      const host = this._panel.querySelector(".imv-cards"), T = IT();
      const g = T.group(this.sel);
      if (!host || !g || g.kind !== "fluorescence" || g.layers.length === 1) return;
      host.innerHTML = "";
      const on = T.visibleChannels(g.id);
      for (const layer of on) host.appendChild(this._card(g, layer));
      if (!on.length) {
        const p = document.createElement("p");
        p.className = "muted imv-empty";
        p.textContent = "No channel shown. Pick channels below.";
        host.appendChild(p);
      }
    },

    // One levels card: a fluorescence channel (`layer`), or — layer null — the
    // black point / white point / gamma of a colour picture.
    _card(g, layer) {
      const T = IT();
      const card = document.createElement("div");
      card.className = "imv-card" + (layer ? "" : " imv-card-bf");
      card.setAttribute("role", "listitem");
      card.dataset.name = layer ? layer.name : "";
      card.dataset.group = g.id;
      const label = layer ? layer.label : g.label;
      const info = layer && layer.info ? layer.info : null;
      const title = info ? [info.long_name, info.purpose, info.subpanel].filter(Boolean).join(" · ") : "";
      card.innerHTML = `
        <div class="imv-card-head">
          ${layer ? `<button type="button" class="imv-sw" aria-label="Colour of ${esc(label)}" aria-haspopup="true" title="Colour"></button>` : ""}
          <span class="imv-card-name" title="${esc(title || label)}">${esc(label)}</span>
          ${layer ? `<button type="button" class="imv-ib" data-act="auto" title="Auto: fit the window to what is on screen (2nd to 99.8th percentile)" aria-label="Auto window for ${esc(label)}"><span class="material-symbols-outlined" aria-hidden="true">auto_fix_high</span></button>` : ""}
          <button type="button" class="imv-ib" data-act="reset" title="Reset window and gamma" aria-label="Reset ${esc(label)}"><span class="material-symbols-outlined" aria-hidden="true">restart_alt</span></button>
          ${layer && g.layers.length > 1 ? `<button type="button" class="imv-ib" data-act="hide" title="Hide this channel" aria-label="Hide ${esc(label)}"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>` : ""}
          <span class="imv-card-actions" data-pv-plot-actions></span>
        </div>
        <div class="imv-levels">
          <canvas class="imv-hist" height="${HIST_H}" aria-hidden="true"></canvas>
          <div class="imv-track">
            <button type="button" class="imv-h imv-h-lo" data-h="lo" role="slider" aria-label="Black point of ${esc(label)}"></button>
            <button type="button" class="imv-h imv-h-mid" data-h="mid" role="slider" aria-label="Gamma of ${esc(label)}" title="Gamma: the level drawn at half brightness"></button>
            <button type="button" class="imv-h imv-h-hi" data-h="hi" role="slider" aria-label="White point of ${esc(label)}"></button>
          </div>
        </div>
        <div class="imv-nums">
          <input class="imv-num" data-f="lo" type="number" inputmode="decimal" aria-label="Black point of ${esc(label)}" title="Black point">
          <span class="imv-gamma" title="Gamma"></span>
          <input class="imv-num imv-num-hi" data-f="hi" type="number" inputmode="decimal" aria-label="White point of ${esc(label)}" title="White point">
        </div>`;
      const act = (a) => card.querySelector(`[data-act="${a}"]`);
      if (layer) {
        card.querySelector(".imv-sw").onclick = (e) => this._openColors(e.currentTarget, layer);
        act("auto").onclick = () => this._auto([layer]);
        if (act("hide")) act("hide").onclick = () => T.setChannelOn(layer.name, false);
        act("reset").onclick = () => T.resetChannel(layer.name);
      } else {
        act("reset").onclick = () => T.setGroupLook(g.id, { lo: 0, hi: 1, gamma: 1, saturation: 1 });
      }
      this._wireLevels(card, g, layer);
      // The histogram arrives once (meta, or counted from a coarse level).
      const first = layer || g.layers[0];
      T.histogram(first.name).then((h) => {
        card._hist = h || null;
        if (card.isConnected) this._syncCard(card, true);
      });
      return card;
    },

    // Auto: each channel's window to the 2nd-99.8th percentile of what is on
    // screen; of the whole image where no tile of it is loaded yet.
    _auto(layers) {
      const T = IT();
      let done = 0;
      for (const l of layers) if (T.autoChannel(l.name, T.viewHistogram(l.name))) done++;
      if (!done && layers.length) { try { VIEWER.toast("Nothing on screen to fit the window to yet", "warn"); } catch (e) {} }
    },

    // The model of one card, in the two spaces it lives in: `t` along the track
    // (0..1, the tile code) and `v` in the image's units.
    _model(card) {
      const T = IT();
      const g = T.group(card.dataset.group);
      if (!g) return null;
      if (!card.dataset.name) {
        const k = T.groupLook(g.id);
        return { bf: true, g, lo: k.lo * 255, hi: k.hi * 255, gamma: k.gamma, span: 255,
                 min: 0, max: 255, toT: (v) => v / 255, toV: (t) => t * 255, color: null,
                 set: (p) => T.setGroupLook(g.id, { lo: p.lo != null ? p.lo / 255 : undefined,
                                                    hi: p.hi != null ? p.hi / 255 : undefined,
                                                    gamma: p.gamma }) };
      }
      const layer = T.layer(card.dataset.name);
      if (!layer) return null;
      const c = T.channelState(layer.name), enc = layer.encoding, L = T._lib;
      return { bf: false, g, layer, lo: c.lo, hi: c.hi, gamma: c.gamma, span: enc.hi - enc.lo,
               min: enc.lo, max: enc.hi, color: c.color,
               toT: (v) => L.valueToCode(enc, v), toV: (t) => L.codeToValue(enc, t),
               set: (p) => T.setChannel(layer.name, p) };
    },

    _wireLevels(card, g, layer) {
      const track = card.querySelector(".imv-levels");
      const posOf = (e) => {
        const r = track.getBoundingClientRect();
        return Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
      };
      const apply = (which, t) => {
        const m = this._model(card);
        if (!m) return;
        if (which === "mid") {
          const a = m.toT(m.lo), b = m.toT(m.hi);
          // The handle's position is in CODE space; gamma is defined on the
          // window in intensity, so go through the value it points at.
          const v = m.toV(Math.max(a, Math.min(b, t)));
          const p = Math.max(0.03, Math.min(0.88, (v - m.lo) / Math.max(m.hi - m.lo, 1e-12)));
          m.set({ gamma: posToGamma(p) });
        } else {
          m.set({ [which]: m.toV(t) });
        }
      };
      for (const h of card.querySelectorAll(".imv-h")) {
        const which = h.dataset.h;
        h.addEventListener("pointerdown", (e) => {
          if (e.button !== 0) return;
          e.preventDefault();
          h.focus();
          h.setPointerCapture(e.pointerId);
          this._drag = { card, which };
          card.classList.add("dragging");
        });
        h.addEventListener("pointermove", (e) => {
          if (!this._drag || this._drag.card !== card || this._drag.which !== which) return;
          apply(which, posOf(e));
        });
        const end = () => { this._drag = null; card.classList.remove("dragging"); };
        h.addEventListener("pointerup", end);
        h.addEventListener("pointercancel", end);
        h.addEventListener("lostpointercapture", end);
        h.addEventListener("dblclick", () => { if (which === "mid") { const m = this._model(card); if (m) m.set({ gamma: 1 }); } });
        h.addEventListener("keydown", (e) => {
          const m = this._model(card);
          if (!m) return;
          const dir = e.key === "ArrowRight" || e.key === "ArrowUp" ? 1
            : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -1 : 0;
          if (e.key === "Home" || e.key === "End") {
            e.preventDefault();
            if (which === "mid") m.set({ gamma: 1 });
            else apply(which, e.key === "Home" ? 0 : 1);
            return;
          }
          if (!dir) return;
          e.preventDefault();
          const step = (e.shiftKey ? 10 : 1) / 255;
          if (which === "mid") {
            // Right brightens nothing: it moves the half-brightness level up.
            const p = gammaToPos(m.gamma) + dir * (e.shiftKey ? 0.1 : 0.02);
            m.set({ gamma: posToGamma(Math.max(0.03, Math.min(0.88, p))) });
          } else {
            apply(which, m.toT(m[which]) + dir * step);
          }
        });
      }
      // A click on the histogram moves the nearer of the two ends there.
      card.querySelector(".imv-hist").addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        const m = this._model(card);
        if (!m) return;
        const t = posOf(e);
        const which = Math.abs(t - m.toT(m.lo)) <= Math.abs(t - m.toT(m.hi)) ? "lo" : "hi";
        apply(which, t);
        card.querySelector(`.imv-h-${which}`).focus();
      });
      for (const inp of card.querySelectorAll(".imv-num")) {
        const commit = () => {
          const m = this._model(card);
          const v = parseFloat(inp.value);
          if (!m || !Number.isFinite(v)) { this._syncCard(card); return; }
          m.set({ [inp.dataset.f]: v });
          this._syncCard(card);
        };
        inp.addEventListener("change", commit);
        inp.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); inp.blur(); } });
      }
    },

    // Coalesced: a drag fires a change per pointer event, the DOM moves once a
    // frame.
    _syncCards(redrawHist) {
      if (redrawHist) this._histDirty = true;
      if (this._raf) return;
      const run = () => {
        this._raf = 0;
        const panel = this._panel;
        if (!panel || !panel.isConnected) return;
        const force = this._histDirty;
        this._histDirty = false;
        for (const card of panel.querySelectorAll(".imv-card")) this._syncCard(card, force);
        this._syncControls();
        this._syncDots();
      };
      this._raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : setTimeout(run, 16);
    },

    _syncCard(card, force) {
      const m = this._model(card);
      if (!m) return;
      this._mountAdd(card);
      const a = m.toT(m.lo), b = m.toT(m.hi);
      const mid = m.toT(m.lo + (m.hi - m.lo) * gammaToPos(m.gamma));
      const pct = (t) => `${(100 * t).toFixed(3)}%`;
      const set = (cls, t, now, text) => {
        const h = card.querySelector(cls);
        h.style.left = pct(t);
        h.setAttribute("aria-valuenow", String(now));
        h.setAttribute("aria-valuetext", text);
      };
      const f = (v) => fmtValue(v, m.span);
      set(".imv-h-lo", a, f(m.lo), f(m.lo));
      set(".imv-h-hi", b, f(m.hi), f(m.hi));
      set(".imv-h-mid", mid, m.gamma.toFixed(2), `gamma ${m.gamma.toFixed(2)}`);
      for (const h of card.querySelectorAll(".imv-h-lo, .imv-h-hi")) {
        h.setAttribute("aria-valuemin", f(m.min));
        h.setAttribute("aria-valuemax", f(m.max));
      }
      card.querySelector(".imv-gamma").textContent = `γ ${m.gamma.toFixed(2)}`;
      card.querySelector(".imv-gamma").classList.toggle("set", Math.abs(m.gamma - 1) > 0.005);
      for (const inp of card.querySelectorAll(".imv-num")) {
        if (document.activeElement === inp) continue;
        inp.value = f(m[inp.dataset.f]);
        inp.min = f(m.min); inp.max = f(m.max);
        inp.step = m.span >= 50 ? "1" : "any";
      }
      // Above the coded range the tiles saturate: say where, on the control
      // that would otherwise look as if it simply stopped.
      const hiInp = card.querySelector(".imv-num-hi");
      const st = m.layer && m.layer.stats;
      hiInp.title = (st && Number.isFinite(+st.max) && +st.max > m.max + 1e-9)
        ? `White point — the tiles saturate at ${f(m.max)} (the image goes up to ${f(+st.max)})`
        : "White point";
      if (m.color) card.style.setProperty("--imv-c", m.color);
      const key = `${a.toFixed(4)}|${b.toFixed(4)}|${m.gamma.toFixed(3)}|${m.color}`;
      if (force || card._drawn !== key) { card._drawn = key; this._drawHist(card, m, a, b); }
    },

    // The histogram: log counts per code, the window lit in the channel's
    // colour and the rest in the muted ink, with the transfer curve over it.
    // "+" (EXPORT_ADD.plot) on a channel card: the histogram of the channel as
    // a table, the levels strip as the picture, the window and gamma as the
    // settings Open puts back on the channel.
    _mountAdd(card) {
      if (typeof EXPORT_ADD === "undefined" || !card || !card.dataset.name) return;
      const name = card.dataset.name;
      const model = () => this._model(card);
      EXPORT_ADD.plot(card, {
        id: `image.levels:${name}`, tab: "image", label: "this channel's levels",
        key: () => { const m = model(); return m && card._hist ? `img.levels:${name}:${m.lo}:${m.hi}:${m.gamma}:${m.color || ""}` : null; },
        title: () => { const m = model(); return `${m && m.layer ? m.layer.label : name} · levels`; },
        data: () => {
          const m = model(), h = card._hist || [];
          const rows = [];
          for (let t = 0; t < h.length; t++) if (h[t]) rows.push([t, m ? m.toV(t / Math.max(1, h.length - 1)) : null, h[t]]);
          return { tables: [{ name: `image_histogram_${String(name).replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}`, columns: ["code", "value", "pixels"], rows }],
                   objects: { [`image_levels_${String(name).replace(/[^A-Za-z0-9]+/g, "_").toLowerCase()}`]: { channel: name, lo: m.lo, hi: m.hi, gamma: m.gamma, color: m.color || null, group: card.dataset.group || null } } };
        },
        picture: () => card.querySelector(".imv-hist"),
        params: () => { const m = model(); return m ? { channel: name, black: m.lo, white: m.hi, gamma: m.gamma, color: m.color || null } : null; },
        state: () => { const m = model(); return m ? { channel: name, lo: m.lo, hi: m.hi, gamma: m.gamma, color: m.color || null, group: card.dataset.group || null } : null; },
        restore: (st) => {
          const T = IT();
          if (!st || !T.layer(st.channel || name)) throw new Error(`the channel “${st && st.channel || name}” is not in this dataset`);
          const ch = st.channel || name;
          if (st.group && typeof T.setGroupOn === "function") T.setGroupOn(st.group, true);
          if (typeof T.setChannelOn === "function") T.setChannelOn(ch, true);
          T.setChannel(ch, { lo: st.lo, hi: st.hi, gamma: st.gamma, color: st.color || undefined });
          this._syncCards(true);
          const live = document.querySelector(`.imv-card[data-name="${CSS.escape(ch)}"]`);
          if (live && live.scrollIntoView) live.scrollIntoView({ block: "nearest" });
        },
      });
    },

    _drawHist(card, m, a, b) {
      const cv = card.querySelector(".imv-hist");
      const w = Math.max(1, Math.round(cv.clientWidth || 280));
      const dpr = Math.min(2, (typeof devicePixelRatio === "number" && devicePixelRatio) || 1);
      if (cv.width !== Math.round(w * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(HIST_H * dpr); }
      const cx = cv.getContext("2d");
      if (!cx) return;
      const W = cv.width, H = cv.height;
      cx.clearRect(0, 0, W, H);
      const css = getComputedStyle(document.body);
      const muted = (css.getPropertyValue("--text-muted") || "#666").trim();
      const ink = (css.getPropertyValue("--text-primary") || "#ddd").trim();
      const lit = m.color || ink;
      const hist = card._hist;
      if (hist && hist.length > 1) {
        const n = hist.length;
        let peak = 0;
        // The first and last bins hold the padding and the saturated pixels;
        // scaled in, they would flatten everything between them.
        for (let i = 1; i < n - 1; i++) if (hist[i] > peak) peak = hist[i];
        const top = Math.log1p(peak || 1);
        // Bin i is the code i, so it sits where a handle at that code sits.
        const bw = W / (n - 1);
        let wasIn = null;
        for (let i = 0; i < n; i++) {
          const t = i / (n - 1);
          const inside = t >= a && t <= b;
          if (inside !== wasIn) {
            cx.fillStyle = inside ? lit : muted;
            cx.globalAlpha = inside ? 0.9 : 0.45;
            wasIn = inside;
          }
          const hgt = Math.min(1, Math.log1p(hist[i]) / top) * (H - 2 * dpr);
          if (hgt > 0) cx.fillRect(t * W - bw / 2, H - hgt, Math.max(1, bw + 0.5), hgt);
        }
      }
      // Transfer curve: 0 at the black point, 1 at the white point, v^gamma
      // between (drawn against INTENSITY, so on this axis it bends with the
      // code as well as with gamma).
      cx.globalAlpha = 0.9;
      cx.strokeStyle = ink;
      cx.lineWidth = dpr;
      cx.beginPath();
      const steps = 48;
      cx.moveTo(0, H - 0.5 * dpr);
      cx.lineTo(a * W, H - 0.5 * dpr);
      for (let i = 1; i <= steps; i++) {
        const t = a + (b - a) * (i / steps);
        const v = (m.toV(t) - m.lo) / Math.max(m.hi - m.lo, 1e-12);
        const y = Math.pow(Math.max(0, Math.min(1, v)), m.gamma);
        cx.lineTo(t * W, H - 0.5 * dpr - y * (H - 2 * dpr));
      }
      cx.lineTo(W, 1.5 * dpr);
      cx.stroke();
      cx.globalAlpha = 1;
    },

    // ---- the channel list --------------------------------------------------
    _renderList() {
      const panel = this._panel, T = IT();
      const list = panel && panel.querySelector(".imv-list");
      const g = T && T.group(this.sel);
      if (!list || !g) return;
      const fl = (panel.querySelector(".imv-search")?.value || "").trim().toLowerCase();
      const rows = g.layers.filter((l) => !fl || l.label.toLowerCase().includes(fl)
        || (l.info && String(l.info.long_name || "").toLowerCase().includes(fl)));
      // A toggle rebuilds the list. Keyboard focus and scroll stay on the row
      // the user is on, as in the Transcripts gene list.
      const active = document.activeElement;
      const hadFocus = list.contains(active);
      const focusName = hadFocus ? active.closest?.('li[role="option"]')?.dataset.name : undefined;
      const scroll = list.scrollTop;
      list.innerHTML = "";
      const full = T.visibleChannels(g.id).length >= T.MAX_CHANNELS;
      for (const l of rows) {
        const c = T.channelState(l.name);
        const li = document.createElement("li");
        li.dataset.name = l.name;
        if (c.on) li.classList.add("selected"); else if (full) li.classList.add("disabled");
        const tag = l.info && l.info.purpose ? String(l.info.purpose) : "";
        li.title = [l.info && l.info.long_name, l.info && l.info.subpanel].filter(Boolean).join(" · ") || l.label;
        li.innerHTML = `<span class="imv-dot${c.on ? " on" : ""}" style="--imv-c:${esc(c.color)}" aria-hidden="true"></span>`
          + `<span class="label">${esc(l.label)}</span>`
          + (tag ? `<span class="count imv-tag">${esc(tag)}</span>` : "");
        li.onclick = (e) => {
          // Alt-click: this channel alone.
          if (e.altKey) { T.soloChannel(l.name); return; }
          if (!T.setChannelOn(l.name, !c.on)) {
            try { VIEWER.toast(`Up to ${T.MAX_CHANNELS} channels at once — hide one first`, "warn"); } catch (err) {}
          }
        };
        if (typeof pvListRow === "function") pvListRow(li, c.on);
        list.appendChild(li);
      }
      if (!rows.length) list.innerHTML = `<li class="muted">No channel matches.</li>`;
      if (typeof pvSyncRoving === "function") pvSyncRoving(list);
      list.scrollTop = scroll;
      if (hadFocus) {
        const els = [...list.querySelectorAll('li[role="option"]')];
        const row = focusName !== undefined ? els.find((r) => r.dataset.name === focusName) : null;
        if (row) for (const r of els) r.tabIndex = r === row ? 0 : -1;
        (row || list.querySelector('li[tabindex="0"]'))?.focus({ preventScroll: true });
      }
    },

    // A colour changed: the dots in the list follow without a rebuild.
    _syncDots() {
      const list = this._panel && this._panel.querySelector(".imv-list"), T = IT();
      if (!list || !T) return;
      for (const li of list.querySelectorAll("li[data-name]")) {
        const dot = li.querySelector(".imv-dot");
        if (dot) dot.style.setProperty("--imv-c", T.channelState(li.dataset.name).color);
      }
    },

    // ---- colour ------------------------------------------------------------
    _openColors(anchor, layer) {
      const T = IT();
      if (this._pop && this._popFor === layer.name) { this._closeColors(true); return; }
      this._closeColors();
      const L = T._lib;
      const cur = T.channelState(layer.name).color;
      const colours = ["#ffffff", L.NUCLEAR_COLOR.toLowerCase(), ...L.PALETTE.map((c) => c.toLowerCase())];
      const pop = document.createElement("div");
      pop.className = "glass-panel imv-colors";
      pop.setAttribute("role", "dialog");
      pop.setAttribute("aria-label", `Colour of ${layer.label}`);
      pop.innerHTML = `<div class="imv-colors-grid">${colours.map((c) =>
        `<button type="button" class="imv-color${c === cur ? " current" : ""}" data-c="${c}" style="--imv-c:${c}" title="${c}" aria-label="${c}"></button>`).join("")}</div>
        <button type="button" class="btn-mini imv-color-custom">Custom…</button>`;
      document.body.appendChild(pop);
      const r = anchor.getBoundingClientRect();
      const pw = pop.offsetWidth, ph = pop.offsetHeight;
      pop.style.left = `${Math.max(8, Math.min(window.innerWidth - pw - 8, r.left))}px`;
      pop.style.top = `${(r.bottom + 6 + ph > window.innerHeight - 8) ? Math.max(8, r.top - ph - 6) : r.bottom + 6}px`;
      for (const b of pop.querySelectorAll(".imv-color")) {
        b.onclick = () => { T.setChannel(layer.name, { color: b.dataset.c }); this._closeColors(true); };
      }
      pop.querySelector(".imv-color-custom").onclick = () => {
        this._closeColors();
        if (typeof COLORPICKER === "undefined") return;
        COLORPICKER.open({ title: layer.label, currentHex: T.channelState(layer.name).color, anchorEl: anchor,
                           onApply: (hex) => T.setChannel(layer.name, { color: hex }) });
      };
      this._pop = pop; this._popFor = layer.name; this._popAnchor = anchor;
      (pop.querySelector(".imv-color.current") || pop.querySelector(".imv-color")).focus();
    },
    _closeColors(refocus) {
      if (!this._pop) return;
      this._pop.remove();
      if (refocus && this._popAnchor && this._popAnchor.isConnected) this._popAnchor.focus();
      this._pop = null; this._popFor = null; this._popAnchor = null;
    },
  };

  PVImagePanel._lib = { gammaToPos, posToGamma, fmtValue, BLOCK_NOTE };
  if (typeof window !== "undefined") window.PVImagePanel = PVImagePanel;
  else if (typeof globalThis !== "undefined") globalThis.PVImagePanel = PVImagePanel;

  // The tab. Loaded after tabs.js (TABS must exist) and imagetiles.js; the
  // strip is only built when a dataset opens, so registering here is in time.
  // It paints nothing: the cells keep whatever the previous tab painted.
  if (typeof TABS !== "undefined" && TABS && typeof TABS.register === "function") {
    TABS.register({
      id: "image", icon: "contrast", label: "Image",
      priority: 35,             // after Transcripts (34): the two overlays sit together
      visible(meta) { const T = IT(); return !!(T && T.available(meta)); },
      build(panel) { PVImagePanel.mount(panel); },
      onActivate() { PVImagePanel.onActivate(); },
    });
  }
})();
