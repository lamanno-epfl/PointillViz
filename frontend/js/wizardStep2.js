// Import wizard, Step 2: the bench. Your file laid out as tiles, one per viewer
// tab, each a small picture of what that tab will show.
//
// The native controls in #wstep-map stay the single source of truth. This module
// only reads them and draws (render), and writes back through the same real events
// a person would fire:
//
//   render()         redraws every tile from the controls; WIZARD.updateOverview()
//                    calls it after every edit, so a tile can never disagree with
//                    the schema. Idle tiles cost a string compare.
//   the picker       every <select> in the step opens one searchable picker (name,
//                    tiny picture, count, keyboard) instead of its native list.
//   the sheets       a tile's long list lives in a .bn-sheet inside its field.
//                    reveal(el) opens whatever closed thing a control sits in, so
//                    _focusMappingTarget and the validators can reach it.
//   the tray         fields that are not on the bench, as "+" chips; the drawer has
//                    the whole list, with statuses, Add and Remove (WIZ_FIELD_MENU).
//
// In jsdom (no ResizeObserver) there is nothing to draw and render() returns at
// once; the controls, reveal() and every other module work the same.
const WIZ_BENCH = (function () {
  "use strict";

  const B = () => window.BENCH;
  const live = () => typeof ResizeObserver !== "undefined" && !!window.BENCH;
  const $id = (id) => document.getElementById(id);
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const intro = () => (typeof WIZARD !== "undefined" && WIZARD.introspection) || null;
  const icon = (name) => `<span class="material-symbols-outlined" aria-hidden="true">${name}</span>`;
  const reduced = () => !!(B() && B().reduced());
  const fmt = (n) => B().fmt(n);
  const face = (name) => document.querySelector(`#wiz-main [data-face="${name}"]`);
  const tileOf = (name) => document.querySelector(`#wiz-main [data-tile="${name}"]`);

  // Fills a host only when what it shows has changed.
  function paint(host, key, fn) {
    if (!host || host._bn2key === key) return false;
    host._bn2key = key;
    fn(host);
    return true;
  }

  function setNative(sel, value) {
    if (sel.value === value) return;
    sel.value = value;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  // ---- The picker ---------------------------------------------------------------
  //
  // One panel for every select of the step. The select stays focused while closed and
  // is the panel's anchor, so Escape hands focus back to the control itself.

  const NONE_WORDS = { "— none —": "None", "— automatic palette —": "Automatic palette", "— pick a column —": "Choose a column", "— choose —": "Choose" };

  function colorDots(host, c) {
    const top = (c && c.preview && c.preview.top) || [];
    const safe = typeof _wizSafeCssColor === "function" ? _wizSafeCssColor : (x) => x;
    host.innerHTML = `<span class="bn-swatches" aria-hidden="true">${top.slice(0, 6).map((t) =>
      `<i class="bn-sw" style="background:${esc(safe(t[0]))}"></i>`).join("")}</span>`;
  }

  // What one <option> looks like in the picker, from what the file says about it.
  function describe(sel, o) {
    const label = o.textContent.trim(), v = o.value;
    const d = { value: v, name: label, n: "", pic: null, none: false };
    const intr = intro();
    if (Object.prototype.hasOwnProperty.call(NONE_WORDS, label)) { d.name = NONE_WORDS[label]; d.none = true; return d; }
    if (sel.id === "map-celltype" || sel.id === "map-section") {
      const c = B().obs(v);
      d.name = v;
      if (c) {
        d.n = fmt(c.cardinality);
        if (c.preview && c.preview.kind === "categories") d.pic = (h) => B().strip(h, c.preview, { total: intr.n_cells, max: 10 });
      }
    } else if (sel.id === "map-celltype-color" || sel.classList.contains("cb-color")) {
      const c = B().obs(v);
      d.name = v;
      if (c) { d.n = fmt(c.n_distinct_colors || c.cardinality); d.pic = (h) => colorDots(h, c); }
    } else if (sel.id === "map-spatial-key") {
      const m = B().obsm(v);
      d.name = v;
      if (m) {
        d.n = `${fmt(m.shape[0])} × ${m.shape[1]}`;
        const pts = B().points(v);
        // Every fourth point: at this size more would be a blot.
        if (pts) d.pic = (h) => { h.classList.add("bn-pic"); B().dots(h, pts.filter((_, k) => k % 4 === 0), { pad: 1, r: 0.6, shade: false, y: /umap|tsne|pca|embed/i.test(v) ? "up" : undefined }); };
      }
    } else if (sel.id === "map-genes-source") {
      const parts = /^(.*?)\s*\[(.*)\]$/.exec(label);
      d.name = parts ? parts[1] : label;
      d.n = parts ? parts[2].replace(/\s*✓\s*/, " · ") : "";
      if (v === "X" && intr.X && intr.X.preview) d.pic = (h) => B().hist(h, intr.X.preview, { bins: 10 });
    } else if (/^tx-col-/.test(sel.id)) {
      const parts = /^(.*?)\s+\(([^()]*)\)$/.exec(label);
      if (parts) { d.name = parts[1]; d.n = parts[2]; }
    } else if (sel.id === "map-genes-values") {
      // What the matrix holds; the one read off the data says so as its count.
      const parts = /^(.*?)(?: · (detected|best guess))?$/.exec(label);
      d.name = parts[1]; d.n = parts[2] || "";
    }
    return d;
  }

  const Picker = {
    panel: null, sel: null, rows: [], active: -1, timer: 0,

    _make() {
      if (this.panel) return this.panel;
      const p = document.createElement("div");
      p.className = "bn-pop bn-picker bn2-picker";
      p.hidden = true;
      p.addEventListener("keydown", (e) => this._key(e));
      p.addEventListener("pointermove", (e) => {
        const r = e.target.closest && e.target.closest(".bn-opt");
        if (r && r._i !== this.active && r.getAttribute("aria-disabled") !== "true") this._setActive(r._i, false);
      });
      p.addEventListener("click", (e) => {
        const r = e.target.closest && e.target.closest(".bn-opt");
        if (r) this._choose(r);
      });
      // A press on the panel keeps the focus where it is.
      p.addEventListener("mousedown", (e) => { if (e.target.tagName !== "INPUT") e.preventDefault(); });
      document.body.appendChild(p);
      this.panel = p;
      return p;
    },

    isOpenFor(sel) { return !!(B().pop.isOpen() && this.sel === sel); },

    // `anchor`: what the panel sits beside when the select's own chip is not on screen
    // (the Wires view keeps the tiles in the DOM, out of sight).
    open(sel, typed, anchor) {
      const pop = B().pop;
      const p = this._make();
      pop.close("switch");
      this.sel = sel;
      this.anchor = anchor || null;
      const opts = Array.from(sel.options);
      const searchable = opts.length > 8;
      const label = (sel.closest("label") && sel.closest("label").textContent.trim()) || sel.getAttribute("aria-label") || "Options";
      const nameOf = label.split("\n")[0].trim().replace(/\s+/g, " ");
      p.innerHTML = (searchable
        ? `<div class="bn-picker-search">${icon("search")}<input class="bn-picker-input" type="search" placeholder="Search ${opts.length} columns" aria-label="Search" role="combobox" aria-expanded="true" aria-autocomplete="list" spellcheck="false"></div>`
        : "") + `<div class="bn-picker-list" role="listbox" tabindex="-1" aria-label="${esc(nameOf)}"></div>`;
      p.dataset.for = sel.id || sel.className.split(" ")[0] || "";
      const list = p.querySelector(".bn-picker-list");
      list.id = "bn2-picker-list";
      this.rows = [];
      let selected = -1;
      opts.forEach((o) => {
        const d = describe(sel, o);
        const row = document.createElement("div");
        row.className = "bn-opt" + (d.none ? " bn-opt--none" : "");
        row.setAttribute("role", "option");
        row.id = `bn2-opt-${this.rows.length}`;
        const isSel = o.selected;
        row.setAttribute("aria-selected", String(isSel));
        if (o.disabled) row.setAttribute("aria-disabled", "true");
        row.innerHTML = `<span class="material-symbols-outlined bn-opt-tick" aria-hidden="true">check</span>`
          + `<span class="bn-opt-name" title="${esc(d.name)}">${esc(d.name)}</span>`
          + `<span class="bn-opt-pic"></span><span class="bn-opt-n" title="${esc(d.n)}">${esc(d.n)}</span>`
          + (o.disabled && o.title ? `<span class="bn2-opt-why">${esc(o.title)}</span>` : "");
        row._i = this.rows.length;
        row._d = d;
        row._value = o.value;
        list.appendChild(row);
        if (isSel) selected = row._i;
        this.rows.push(row);
      });
      const input = p.querySelector("input");
      if (input) {
        input.setAttribute("aria-controls", list.id);
        input.addEventListener("input", () => this._filter(input.value));
      }
      // A wider panel when the counts are long: shapes, dtypes.
      p.classList.toggle("bn2-picker--wide", sel.id === "map-spatial-key" || sel.id === "map-genes-source" || /^tx-col-/.test(sel.id));
      pop.open(anchor || sel, p, {
        focus: input || list, width: "anchor",
        onClose: (why) => { this._endPeek(); this._closed = { sel: this.sel, why, at: performance.now() }; this.sel = null; },
      });
      // The panel has its size now, so the pictures can be drawn.
      this.rows.forEach((r) => { if (r._d.pic) r._d.pic(r.querySelector(".bn-opt-pic")); });
      this._setActive(selected >= 0 ? selected : this._next(-1, 1), true, true);
      if (input && typed) { input.value = typed; this._filter(typed); }
    },

    _visible() { return this.rows.filter((r) => !r.hidden && r.getAttribute("aria-disabled") !== "true"); },
    _next(from, dir) {
      const vis = this._visible();
      if (!vis.length) return -1;
      const at = vis.findIndex((r) => r._i === from);
      if (at < 0) return dir > 0 ? vis[0]._i : vis[vis.length - 1]._i;
      return vis[(at + dir + vis.length) % vis.length]._i;
    },
    _setActive(i, scroll, quiet) {
      this.rows.forEach((r) => r.classList.toggle("is-active", r._i === i));
      this.active = i;
      const row = this.rows[i];
      const host = this.panel.querySelector("input") || this.panel.querySelector(".bn-picker-list");
      if (row) host.setAttribute("aria-activedescendant", row.id); else host.removeAttribute("aria-activedescendant");
      if (row && scroll) row.scrollIntoView({ block: "nearest" });
      if (row && !quiet) this._peek(row._value);
    },
    _filter(q) {
      const needle = q.trim().toLowerCase();
      let any = false;
      this.rows.forEach((r) => {
        const show = !needle || r._d.name.toLowerCase().includes(needle);
        r.hidden = !show;
        if (show) any = true;
      });
      const list = this.panel.querySelector(".bn-picker-list");
      let none = list.querySelector(".bn-picker-empty");
      if (!any && !none) { none = document.createElement("div"); none.className = "bn-picker-empty"; none.textContent = "No match"; list.appendChild(none); }
      if (none) none.hidden = any;
      const cur = this.rows[this.active];
      if (!cur || cur.hidden) this._setActive(this._next(-1, 1), true, true);
    },
    _key(e) {
      const k = e.key;
      if (k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); this._setActive(this._next(this.active, k === "ArrowDown" ? 1 : -1), true); }
      else if (k === "Home" && !this.panel.querySelector("input")) { e.preventDefault(); this._setActive(this._next(-1, 1), true); }
      else if (k === "End" && !this.panel.querySelector("input")) { e.preventDefault(); this._setActive(this._next(-1, -1), true); }
      else if (k === "Enter") { e.preventDefault(); const r = this.rows[this.active]; if (r) this._choose(r); }
      else if (k === "Tab") { e.preventDefault(); const s = this.anchor || this.sel; B().pop.close("tab"); if (s) s.focus(); }
      e.stopPropagation();
    },
    _choose(row) {
      if (row.getAttribute("aria-disabled") === "true") return;
      const s = this.sel, back = this.anchor || s;
      const v = row._value;
      B().pop.close("choose");
      // Focus first: what the change does may take it on (Custom… goes to its text input).
      if (s) { B().quietFocus(back); setNative(s, v); }
    },

    // While the active row moves, the tile behind paints that option: the column's
    // legend, the matrix's tissue. Nothing is written until a row is chosen.
    _peek(value) {
      const s = this.sel;
      if (!s || (s.id !== "map-celltype" && s.id !== "map-spatial-key")) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => { peeking = { id: s.id, value }; render(); }, 70);
    },
    _endPeek() {
      clearTimeout(this.timer);
      if (peeking) { peeking = null; if (intro()) render(); }
    },
  };
  let peeking = null;
  const peekValue = (id, native) => (peeking && peeking.id === id ? peeking.value : native);

  // ---- Value chips -----------------------------------------------------------------

  function chip(sel, text, n, state) {
    const c = sel && sel.parentElement && sel.parentElement.querySelector(":scope > .bn-chip");
    if (!c) return;
    const key = `${text}|${n}|${state || ""}`;
    if (c._bn2key === key) return;
    c._bn2key = key;
    c.classList.toggle("is-empty", state === "empty");
    c.classList.toggle("is-req", state === "req");
    c.innerHTML = `${state === "req" ? '<i class="bn-dot bn-dot--err"></i>' : ""}<span class="bn-chip-val">${esc(text)}</span>`
      + (n ? `<span class="bn-chip-n">${esc(n)}</span>` : "")
      + `<span class="material-symbols-outlined bn-chip-caret" aria-hidden="true">unfold_more</span>`;
    // Its full reading, for when a narrow tile cuts the count short.
    if (!sel.classList.contains("cb-color")) sel.title = state === "empty" || state === "req" ? "" : (n ? `${text} · ${n}` : text);
  }

  // ---- The strip ---------------------------------------------------------------------

  function renderStrip(s) {
    const i = intro();
    const name = (WIZARD.upload && WIZARD.upload.filename) || "";
    const n = $id("bn2-file-name");
    if (n && n.textContent !== name) { n.textContent = name; n.title = name; }
    const set = (id, text) => { const e = $id(id); if (e && e.textContent !== text) e.textContent = text; };
    set("bn2-n-cells", fmt(i.n_cells));
    set("bn2-n-genes", fmt(i.n_genes));
    set("bn2-mode-tag", s.mode === "3d" ? "3D" : s.mode === "2d" ? "2D" : "Non-spatial");
    const nSec = (WIZARD.sections || []).length;
    const tag = $id("bn2-sections-tag");
    if (tag) { tag.hidden = nSec < 2; tag.textContent = nSec > 1 ? `${nSec} sections` : ""; }
    document.querySelectorAll("#wiz-store-bar select").forEach((sel) => chip(sel, sel.value, "", ""));
  }

  // ---- Space ---------------------------------------------------------------------------

  const ctrl = { space: null, spaceKey: null, embed: null, embedKey: null, card: null, cardKey: null };
  const LABELS = { "2d": "2D", "3d": "3D", none: "None" };

  function renderMode(native) {
    const seg = $id("bn2-mode-seg");
    if (!seg) return;
    if (!seg.children.length) {
      seg.setAttribute("aria-hidden", "true");
      seg.innerHTML = Array.from(native.options).map((o) =>
        `<button type="button" class="bn-seg-opt" tabindex="-1" data-v="${esc(o.value)}">${esc(LABELS[o.value] || o.value)}</button>`).join("");
      seg.addEventListener("click", (e) => {
        const b = e.target.closest(".bn-seg-opt");
        if (!b) return;
        const help = typeof PARAM_HELP !== "undefined" ? PARAM_HELP : null;
        if (b.getAttribute("aria-disabled") === "true") {
          // A disabled option says why, where it was asked.
          if (help) { if (help.current() === b) help.close(); else help.open(b); }
          return;
        }
        if (help) help.close();
        setNative(native, b.dataset.v);
        native.focus({ preventScroll: true });
      });
    }
    Array.from(seg.children).forEach((b) => {
      const o = Array.from(native.options).find((x) => x.value === b.dataset.v);
      b.setAttribute("aria-pressed", String(native.value === b.dataset.v));
      const off = !!(o && o.disabled);
      if (off) { b.setAttribute("aria-disabled", "true"); b.setAttribute("data-help", o.title || ""); }
      else { b.removeAttribute("aria-disabled"); b.removeAttribute("data-help"); }
    });
  }

  // A round length for the scale bar: the viewer's own idea of it, from the sample. A
  // pixel size multiplies the whole world, so the bar measures that world.
  function scaleBar(host, pts, unitsShown) {
    const bar = $id("bn2-scale");
    if (!bar) return;
    if (!pts || !pts.length || pts[0].length !== 2 || !host.clientWidth) { bar.hidden = true; return; }
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
    for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
    const span = Math.max(x1 - x0, y1 - y0);
    if (!(span > 0)) { bar.hidden = true; return; }
    const pad = PAD.space, rx = (x1 - x0) / span, ry = (y1 - y0) / span;
    const fit = Math.min((host.clientWidth - 2 * pad) / rx, (host.clientHeight - 2 * pad) / ry);
    const perUnit = fit / span / (pixelSizeUm() || 1);
    const target = Math.min(96, host.clientWidth * 0.16) / perUnit, mag = Math.pow(10, Math.floor(Math.log10(target)));
    const round = [1, 2, 5, 10].map((m) => m * mag).reduce((a, b) => (Math.abs(b - target) < Math.abs(a - target) ? b : a));
    const px = Math.round(round * perUnit);
    bar.hidden = !unitsShown;
    bar.firstElementChild.style.width = `${px}px`;
    bar.lastElementChild.textContent = String(Number(round.toPrecision(3)));
  }
  const PAD = { space: 14 };

  // ---- The units popover: Pixel size -----------------------------------------------------

  // A small sheet with no scrim, placed by hand above its button, so the scale bar
  // stays in sight while a number is typed. A press outside puts it away.
  let unitsOutside = null;
  function placeUnits() {
    const pop = $id("bn2-units-pop"), btn = $id("bn2-px-open");
    if (!pop || !btn) return;
    const r = btn.getBoundingClientRect();
    const de = document.documentElement;
    pop.style.right = `${Math.max(8, Math.round(de.clientWidth - r.right))}px`;
    pop.style.bottom = `${Math.max(8, Math.round(de.clientHeight - r.top + 8))}px`;
  }
  // In the Wires view the Space tile is itself raised as a sheet, and there is one sheet at
  // a time: there the popover opens inside it, and answers to Escape by itself.
  let unitsNested = null;
  function unitsOpen() { const pop = $id("bn2-units-pop"); return !!pop && pop.classList.contains("is-open"); }
  function closeUnits(reason) {
    const pop = $id("bn2-units-pop"), btn = $id("bn2-px-open");
    if (!unitsOpen()) return;
    if (B().sheet.isOpen(pop)) { B().sheet.close(reason); return; }
    pop.classList.remove("is-open");
    unitsDone();
    if (unitsNested) { document.removeEventListener("keydown", unitsNested, true); unitsNested = null; }
    if (reason !== "outside" && btn && btn.isConnected) B().quietFocus(btn);
  }
  function unitsDone() {
    const btn = $id("bn2-px-open");
    document.removeEventListener("pointerdown", unitsOutside, true);
    window.removeEventListener("resize", placeUnits);
    if (btn) btn.setAttribute("aria-expanded", "false");
    scheduleRender();
  }
  function openUnits(focusEl) {
    const pop = $id("bn2-units-pop"), btn = $id("bn2-px-open"), S = B().sheet;
    if (!pop) return;
    if (unitsOpen()) { if (focusEl) focusEl.focus({ preventScroll: true }); return; }
    const tile = pop.closest("[data-tile]");
    // Tiles out of sight (Wires) and the Space tile not raised yet: raise it first, or the
    // popover would hang in the air with nothing under it.
    if (tilesHidden() && tile && !tile.classList.contains("bn2-raised")) raiseTile(tile);
    placeUnits();
    unitsOutside = (e) => {
      const t = e.target;
      if (pop.contains(t) || (btn && btn.contains(t)) || (t.closest && t.closest(".pv-help-pop, #pv-help-pop, .wiz-fd"))) return;
      closeUnits("outside");
    };
    const first = focusEl || $id("map-pixel-size");
    if (tile && tile.classList.contains("bn2-raised")) {
      pop.classList.add("is-open");
      unitsNested = (e) => {
        if (e.key !== "Escape" || (typeof PARAM_HELP !== "undefined" && PARAM_HELP.isOpen())) return;
        if (typeof WIZ_FIELD_DETAILS !== "undefined" && WIZ_FIELD_DETAILS.openId) return;
        e.stopPropagation();
        closeUnits("escape");
      };
      document.addEventListener("keydown", unitsNested, true);
      if (first) first.focus({ preventScroll: true });
    } else {
      S.open(pop, { scrim: false, focus: first, returnFocus: btn, onClose: unitsDone });
    }
    document.addEventListener("pointerdown", unitsOutside, true);
    window.addEventListener("resize", placeUnits);
    if (btn) btn.setAttribute("aria-expanded", "true");
  }

  // The button says the value while one is in force; the popover says what it comes to:
  // the size of the tissue in µm, from the file's own coordinate range.
  function renderUnits(s) {
    const px = pixelSizeUm(), val = $id("bn2-px-val"), btn = $id("bn2-px-open"), read = $id("bn2-px-read");
    if (!btn || !val || !read) return;
    const text = px != null ? String(Number(px.toPrecision(5))) : "";
    if (val.textContent !== text) val.textContent = text;
    btn.classList.toggle("is-on", px != null);
    btn.disabled = s.mode === "none";
    const m = B().obsm(s.spatialKey);
    let out = "";
    if (px != null && m && Array.isArray(m.min) && Array.isArray(m.max) && m.min.length >= 2) {
      const dims = m.min.slice(0, s.mode === "3d" ? 3 : 2).map((lo, k) => fmtNum(Math.round((m.max[k] - lo) * px)));
      out = `${dims.join(" × ")} µm`;
    }
    if (read.textContent !== out) read.textContent = out;
  }

  // A 3D sample turns slowly while the pointer is on its tile: that is what says 3D.
  let spinPts = null, spinRaf = 0, spinT = 0;
  const spinOpts = { pad: PAD.space, yaw: 0.62, pitch: 0.5 };
  function spinStep(now) {
    spinRaf = 0;
    if (!spinPts || !ctrl.space) return;
    if (now - spinT > 40) { spinT = now; spinOpts.yaw += 0.012; ctrl.space.set(spinPts); }
    spinRaf = requestAnimationFrame(spinStep);
  }
  function spin(on) {
    if (on && spinPts && !reduced()) { if (!spinRaf) spinRaf = requestAnimationFrame(spinStep); }
    else if (spinRaf) { cancelAnimationFrame(spinRaf); spinRaf = 0; }
  }

  function renderSpace(s) {
    const key = $id("map-spatial-key"), mode = $id("map-spatial-mode");
    renderMode(mode);
    const tile = tileOf("space"), pic = $id("bn2-space-pic");
    const v = peekValue("map-spatial-key", key.value);
    const m = B().obsm(v);
    const req = requiredFields().has("map-coordinate-system");
    chip(key, key.value || "Required", "", key.value ? "" : "req");
    // Non-spatial: positions come from the first ticked embedding (convert.py), so
    // that is the picture.
    let pts, up = false, drawKey;
    if (s.mode === "none" && !(peeking && peeking.id === "map-spatial-key")) {
      const emb = s.embeddings[0];
      if (emb) { pts = B().points(emb); up = true; drawKey = `emb:${emb}`; }
      else { pts = B().points(v); drawKey = `unused:${v}`; }   // not on: drawn in grey, not used
    } else {
      pts = B().points(v); up = !!(m && /umap|tsne|pca|embed/i.test(v) && !/spatial/i.test(v)); drawKey = `key:${v}`;
    }
    if (ctrl.spaceKey !== drawKey) {
      const had = ctrl.space;
      if (had && pts && !up && ctrl.spaceUp === up) had.morph(pts, 700);
      else {
        if (had) had.destroy();
        // The 3D sample keeps its options object: spin() turns it by changing the yaw.
        ctrl.space = pts ? B().dots(pic, pts, pts[0].length >= 3 ? spinOpts : { pad: PAD.space, y: up ? "up" : undefined }) : null;
      }
      ctrl.spaceKey = drawKey; ctrl.spaceUp = up;
    }
    spinPts = s.mode === "3d" && pts && pts[0] && pts[0].length >= 3 ? pts : null;
    const on = s.mode === "none" ? s.embeddings.length > 0 : !!(key.value && !req);
    const look = lookRows().some((r) => r.target && r.target.sel === "#map-spatial-key");
    tile.classList.toggle("is-on", on && !req);
    tile.classList.toggle("is-err", req);
    tile.classList.toggle("is-warn", !req && (look || (s.mode === "none" && !s.embeddings.length)));
    tile.classList.toggle("is-nonspatial", s.mode === "none");
    if (ctrl.space) ctrl.space.redraw();
    scaleBar(pic, s.mode === "2d" ? pts : null, !$id("map-spatial-units").closest("[data-wiz-field]").hidden);
    const unitsField = document.querySelector('[data-wiz-field="map-spatial-units"]');
    unitsField.classList.toggle("is-look", lookRows().some((r) => /Units/.test(r.note || "")));
    renderUnits(s);
  }

  // ---- The Home card ---------------------------------------------------------------------

  function renderCard(s) {
    for (const id of ["map-title", "map-organism", "map-tissue", "map-modality"]) {
      const e = $id(id);
      if (e && e.title !== e.value) e.title = e.value;
    }
    // A long title steps down in size before it has to truncate, by what it measures
    // in this tile; the length is a floor in case the input cannot say.
    const t = $id("map-title"), len = t.value.length, fitKey = `${t.value}|${t.clientWidth}`;
    if (t._bn2fit !== fitKey) {
      t._bn2fit = fitKey;
      const steps = ["", "mid", "long"];
      for (let k = len > 44 ? 2 : len > 32 ? 1 : 0; k < steps.length; k++) {
        t.dataset.len = steps[k];
        if (t.scrollWidth <= t.clientWidth + 1) break;
      }
    }
    const pic = $id("bn2-card-pic");
    const pts = s.mode === "none" ? (s.embeddings[0] ? B().points(s.embeddings[0]) : null) : B().points(s.spatialKey);
    const key = s.mode === "none" ? `e:${s.embeddings[0]}` : `k:${s.spatialKey}`;
    if (ctrl.cardKey !== key) {
      if (ctrl.card) ctrl.card.destroy();
      ctrl.card = pts ? B().dots(pic, pts, { pad: 6, r: 0.75, y: s.mode === "none" ? "up" : undefined }) : null;
      ctrl.cardKey = key;
    }
    tileOf("card").classList.toggle("is-on", !!$id("map-title").value.trim());
    if (ctrl.card) ctrl.card.redraw();
  }

  // ---- Cell types --------------------------------------------------------------------------

  function ghostRows(n) {
    const widths = [62, 48, 74, 40, 56, 34, 46, 30];
    return `<div class="bn2-ghost" aria-hidden="true">${Array.from({ length: n }, (_, i) =>
      `<div class="bn2-ghost-row"><i></i><b style="width:${widths[i % widths.length]}%"></b></div>`).join("")}</div>`;
  }

  function renderTypes(s) {
    const sel = $id("map-celltype");
    const host = face("types"), tile = tileOf("types");
    const v = peekValue("map-celltype", sel.value);
    const c = v ? B().obs(v) : null;
    chip(sel, sel.value || "Choose", sel.value ? "" : String(Math.max(0, sel.options.length - 1)), sel.value ? "" : "empty");
    const on = !!sel.value;
    tile.classList.toggle("is-on", on);
    tile.classList.toggle("bn-tile--empty", !on && !c);
    // As many legend rows as the tile has room for; the rest are in the count.
    const ROW = 26, TOP = 76;
    const fit = Math.max(2, Math.floor(((host.clientHeight || 300) - TOP) / ROW));
    paint(host, `${v}|${fit}`, () => {
      if (!c) { host.innerHTML = ghostRows(Math.min(fit, 7)); return; }
      const p = c.preview && c.preview.kind === "categories" ? c.preview : null;
      const colors = p ? B().catColors(p) : [];
      const all = p ? p.top : [];
      const top = all.filter((t) => t[1] > 0);
      const shown = top.slice(0, fit);
      // Levels come by count: one at zero means nothing further down is used either.
      const more = Math.max(0, (top.length < all.length ? top.length : (p ? p.n_categories : c.cardinality)) - shown.length);
      host.innerHTML = `<div class="bn2-types-top"><span class="bn-num">${esc(fmt(c.cardinality))}</span></div>`
        + `<div class="bn2-types-strip"></div>`
        + `<div class="bn2-legend">${shown.map((t, i) => `<div class="bn2-leg"><i class="bn-sw" style="background:${colors[i]}"></i>`
          + `<span class="bn2-leg-name" title="${esc(t[0])}">${esc(t[0])}</span><span class="bn-row-n">${esc(fmt(t[1]))}</span></div>`).join("")}`
        + (more ? `<div class="bn2-leg bn2-leg--more"><span class="bn-swatches-more">+${more}</span></div>` : "") + `</div>`;
      if (p) B().strip(host.querySelector(".bn2-types-strip"), p, { total: intro().n_cells });
    });
  }

  // ---- Genes -----------------------------------------------------------------------------------

  function renderGenes() {
    const sel = $id("map-genes-source"), dtype = $id("map-genes-dtype");
    const i = intro(), host = face("genes"), tile = tileOf("genes");
    const v = sel.value;
    const opt = sel.selectedOptions[0];
    const parts = opt ? /^(.*?)\s*\[(.*)\]$/.exec(opt.textContent.trim()) : null;
    const dt = parts ? parts[2].replace(/\s*✓\s*/, " · ") : "";
    chip(sel, v ? (parts ? parts[1] : v) : "None", dt, v ? "" : "empty");
    chip(dtype, dtype.selectedOptions[0] ? dtype.selectedOptions[0].textContent.trim() : "", "", "");
    // Values: what the matrix holds, "detected" or "best guess" when read off the data.
    const vals = $id("map-genes-values"), vo = vals && vals.selectedOptions[0];
    const vk = vo ? /^(.*?)(?: · (detected|best guess))?$/.exec(vo.textContent.trim()) : null;
    if (vals) chip(vals, v && vk ? vk[1] : "None", v && vk && vk[2] ? vk[2] : "", v ? "" : "empty");
    tile.classList.toggle("is-on", !!v);
    tile.classList.toggle("bn-tile--empty", !v);
    // The transforms write f32. The dtype control shows that when it is on the bench.
    const f32 = $id("bn2-transform-f32");
    if (f32) f32.hidden = !geneTransform() || !dtype.closest("[data-wiz-field]").hidden;
    let n = i.n_genes;
    if (v === "raw" && i.raw && i.raw.n_vars) n = i.raw.n_vars;
    const layer = /^layers\/(.+)$/.exec(v || "");
    if (layer) { const l = (i.layers || []).find((x) => x.name === layer[1]); if (l && l.shape) n = l.shape[1]; }
    const prev = v === "X" && i.X ? i.X.preview : null;
    paint(host, `${v}|${n}|${dt}`, () => {
      if (!v) { host.innerHTML = `<div class="bn2-num-line"><span class="bn-num">–</span></div>${ghostBars()}`; return; }
      const ends = prev && prev.min != null ? `<div class="bn2-hist-ends"><span>${esc(fmt(prev.min))}</span><span>${esc(fmt(prev.max))}</span></div>` : "";
      host.innerHTML = `<div class="bn2-num-line"><span class="bn-num">${esc(fmt(n))}</span></div>`
        + (prev ? `<div class="bn2-hist"></div>${ends}` : "");
      if (prev) B().hist(host.querySelector(".bn2-hist"), prev, { bins: 16, label: `${v}: value histogram` });
    });
  }
  function ghostBars() {
    return `<div class="bn2-ghost-bars" aria-hidden="true">${[80, 44, 28, 18, 12, 8, 6, 4].map((h) => `<i style="height:${h}%"></i>`).join("")}</div>`;
  }

  // ---- Multi-dimensional matrices -------------------------------------------------------------------

  const MATRIX_DEFAULT = "Multi-dimensional";
  function channelNames(key) {
    const typed = document.querySelector(`.obsm-channel-names[data-obsm="${CSS.escape(key)}"]`);
    if (typed && typed.value.trim()) return typed.value.split(/\s*,\s*/).filter(Boolean);
    const m = B().obsm(key);
    return (m && m.channel_names) || null;
  }
  function matrixLabel(key) {
    const l = document.querySelector(`.obsm-label[data-obsm="${CSS.escape(key)}"]`);
    return (l && l.value.trim()) || key;
  }
  function chansHtml(names, max) {
    const shown = names.slice(0, max);
    return shown.map((n) => `<span class="bn2-mini" title="${esc(n)}">${esc(n)}</span>`).join("")
      + (names.length > max ? `<span class="bn-swatches-more">+${names.length - max}</span>` : "");
  }

  function renderMatrices(s) {
    const i = intro(), host = face("obsm"), tile = tileOf("obsm");
    const cands = i.dense_matrix_candidates || [];
    const on = s.matrices;
    tile.classList.toggle("is-on", on.length > 0);
    tile.classList.toggle("bn-tile--empty", !on.length);
    const label = tile.querySelector("[data-label]");
    const text = on.length === 1 ? matrixLabel(on[0]) : MATRIX_DEFAULT;
    if (label.textContent !== text) { label.textContent = text; label.title = text; }
    listChip(tile, on[0] || "", on.length > 1 ? `+${on.length - 1}` : "", on.length ? "" : "Choose", cands.length);
    tile.querySelector("[data-chip]").classList.toggle("is-listed", on.length > 1);
    const fit = Math.min(6, Math.floor(((host.clientHeight || 120) - 42) / 24) * 3);
    const rowsFit = Math.max(1, Math.floor(((host.clientHeight || 90) + 2) / 24));
    const keyStr = on.map((k) => `${k}:${matrixLabel(k)}:${(channelNames(k) || []).length}`).join("|") + `|${cands.length}|${fit}|${rowsFit}`;
    paint(host, keyStr, () => {
      if (!on.length) { host.innerHTML = ""; return; }
      if (on.length === 1) {
        const d = cands.find((c) => c.obsm_key === on[0]);
        const names = channelNames(on[0]);
        host.innerHTML = `<div class="bn2-num-line"><span class="bn-num">${esc(fmt(d ? d.n_channels : 0))}</span></div>`
          + (names && fit > 0 ? `<div class="bn2-minis">${chansHtml(names, fit)}</div>` : "");
        return;
      }
      // Several share the default label until someone names them: the key tells them apart.
      const shown = on.length > rowsFit ? on.slice(0, Math.max(1, rowsFit - 1)) : on;
      host.innerHTML = `<div class="bn2-rows">${shown.map((k) => { const d = cands.find((c) => c.obsm_key === k);
        const name = matrixLabel(k) === MATRIX_DEFAULT ? k : matrixLabel(k);
        return `<div class="bn2-rowline"><span class="bn2-rowline-name" title="${esc(k)}">${esc(name)}</span><span class="bn-row-n">${esc(fmt(d ? d.n_channels : 0))}</span></div>`; }).join("")}`
        + (shown.length < on.length ? `<span class="bn-swatches-more">+${on.length - shown.length}</span>` : "") + `</div>`;
    });
  }

  // ---- Embedding ------------------------------------------------------------------------------------

  function renderEmbed(s) {
    const i = intro(), tile = tileOf("embed");
    const cands = i.embedding_candidates || [];
    const on = s.embeddings;
    const first = on[0] || (cands[0] && cands[0].obsm_key) || null;
    tile.classList.toggle("is-on", on.length > 0);
    tile.classList.toggle("bn-tile--empty", !on.length);
    const nameEl = first ? document.querySelector(`.emb-name[data-emb="${CSS.escape(first)}"]`) : null;
    const label = tile.querySelector("[data-label]");
    const text = (nameEl && nameEl.value.trim()) || first || "Embedding";
    if (label.textContent !== text) { label.textContent = text; label.title = text; }
    const meta = tile.querySelector("[data-meta]");
    const mt = on.length > 1 ? `+${on.length - 1}` : "";
    if (meta.textContent !== mt) meta.textContent = mt;
    if (ctrl.embedKey !== first) {
      if (ctrl.embed) ctrl.embed.destroy();
      const pts = first ? B().points(first) : null;
      ctrl.embed = pts ? B().dots($id("bn2-embed-pic"), pts, { y: "up", pad: 4 }) : null;
      ctrl.embedKey = first;
    }
    if (ctrl.embed) ctrl.embed.redraw();
  }

  // ---- Niches, categories ---------------------------------------------------------------------------

  function stripRows(host, names, fit) {
    const shown = names.slice(0, fit);
    const more = names.length - shown.length;
    // How many more: a line of its own if one fits, else on the last row.
    const below = more > 0 && (host.clientHeight || 90) - shown.length * 36 >= 14;
    host.innerHTML = `<div class="bn2-striprows">${shown.map((n, k) => { const c = B().obs(n);
      const last = more > 0 && !below && k === shown.length - 1 ? `<span class="bn-swatches-more">+${more}</span>` : "";
      return `<div class="bn2-striprow"><div class="bn2-rowline"><span class="bn2-rowline-name" title="${esc(n)}">${esc(n)}</span>${last}<span class="bn-row-n">${esc(c ? fmt(c.cardinality) : "")}</span></div><div class="bn2-striprow-bar" data-k="${k}"></div></div>`; }).join("")}`
      + (below ? `<span class="bn-swatches-more">+${more}</span>` : "") + `</div>`;
    shown.forEach((n, k) => {
      const c = B().obs(n);
      const b = host.querySelector(`[data-k="${k}"]`);
      if (c && c.preview && c.preview.kind === "categories") B().strip(b, c.preview, { total: intro().n_cells });
    });
  }

  // The value chip of a tile whose control is its sheet: it reads like the others,
  // the whole tile is the button.
  function listChip(tile, val, more, emptyWord, total) {
    const c = tile.querySelector("[data-chip]");
    if (!c) return;
    const key = `${val}|${more}|${emptyWord}|${total}`;
    if (c._bn2key === key) return;
    c._bn2key = key;
    c.classList.toggle("is-empty", !val);
    c.title = val || "";
    c.innerHTML = val
      ? `<span class="bn-chip-val">${esc(val)}</span>${more ? `<span class="bn-chip-n">${esc(more)}</span>` : ""}<span class="material-symbols-outlined bn-chip-caret" aria-hidden="true">unfold_more</span>`
      : `<span class="bn-chip-val">${esc(emptyWord)}</span><span class="bn-chip-n">${esc(String(total))}</span>`;
  }

  function renderChecklist(name, listId, s) {
    const host = face(name), tile = tileOf(name);
    const on = typeof checkboxValues === "function" ? checkboxValues(listId) : [];
    const meta = tile.querySelector("[data-meta]");
    const total = document.querySelectorAll(`#${listId} .cb-row`).length;
    tile.classList.toggle("is-on", on.length > 0);
    tile.classList.toggle("bn-tile--empty", !on.length);
    const hasChip = !!tile.querySelector("[data-chip]");
    // With its rows named on the face, the tile needs no count or chip to say them again.
    if (meta) { const t = on.length > 1 && !hasChip ? String(on.length) : ""; if (meta.textContent !== t) meta.textContent = t; }
    listChip(tile, on[0] || "", on.length > 1 ? `+${on.length - 1}` : "", "Choose", total);
    if (hasChip) tile.querySelector("[data-chip]").classList.toggle("is-listed", on.length > 1);
    const fit = Math.max(1, Math.floor(((host.clientHeight || 90) + 6) / 38));
    paint(host, `${on.join("\u0001")}|${fit}|${total}|${host.clientHeight}`, () => {
      if (!on.length) { host.innerHTML = hasChip ? "" : `<div class="bn2-emptychip"><span class="bn-chip is-empty">Choose<span class="bn-chip-n">${total}</span></span></div>`; return; }
      if (hasChip && on.length === 1) {
        const c = B().obs(on[0]);
        host.innerHTML = `<div class="bn2-num-line"><span class="bn-num">${esc(c ? fmt(c.cardinality) : "")}</span></div><div class="bn2-types-strip"></div><div class="bn2-swatches"></div>`;
        if (c && c.preview && c.preview.kind === "categories") {
          B().strip(host.querySelector(".bn2-types-strip"), c.preview, { total: intro().n_cells });
          B().swatches(host.querySelector(".bn2-swatches"), c.preview, { max: 8 });
        }
        return;
      }
      stripRows(host, on, fit);
    });
    return on;
  }

  // ---- Overlays --------------------------------------------------------------------------------------

  function renderOverlays(s) {
    const host = face("overlays"), tile = tileOf("overlays");
    const on = s.conts;
    const total = document.querySelectorAll("#map-cont-list .cb-row").length;
    tile.classList.toggle("is-on", on.length > 0);
    tile.classList.toggle("bn-tile--empty", !on.length);
    const meta = tile.querySelector("[data-meta]");
    const mt = total ? `${on.length}/${total}` : "";
    if (meta.textContent !== mt) meta.textContent = mt;
    const W = host.clientWidth || 600, H = host.clientHeight || 100;
    const cols = Math.max(1, Math.floor((W + 10) / 122)), rows = Math.max(1, Math.floor((H + 8) / 48));
    const cap = cols * rows;
    paint(host, `${on.join("\u0001")}|${cap}|${cols}|${total}`, () => {
      if (!on.length) { host.innerHTML = `<div class="bn2-emptychip"><span class="bn-chip is-empty">Choose<span class="bn-chip-n">${total}</span></span></div>`; return; }
      const fits = on.length > cap ? cap - 1 : on.length;
      host.style.setProperty("--cols", Math.min(cols, on.length));
      host.innerHTML = `<div class="bn2-sparks">${on.slice(0, fits).map((n, k) =>
        `<div class="bn2-spark"><div class="bn2-spark-pic" data-k="${k}"></div><span class="bn2-spark-name" title="${esc(n)}">${esc(n)}</span></div>`).join("")}`
        + (on.length > fits ? `<div class="bn2-spark bn2-spark--more"><span class="bn-swatches-more">+${on.length - fits}</span></div>` : "") + `</div>`;
      on.slice(0, fits).forEach((n, k) => {
        const c = B().obs(n);
        if (c && c.preview && c.preview.counts) B().spark(host.querySelector(`[data-k="${k}"]`), c.preview, { bins: 14 });
      });
    });
  }

  // ---- Section, colours ----------------------------------------------------------------------------------

  function renderSection() {
    const sel = $id("map-section"), host = face("section"), tile = tileOf("section");
    const c = sel.value ? B().obs(sel.value) : null;
    chip(sel, sel.value || "Choose", c ? fmt(c.cardinality) : String(Math.max(0, sel.options.length - 1)), sel.value ? "" : "empty");
    tile.classList.toggle("is-on", !!sel.value);
    tile.classList.toggle("bn-tile--empty", !sel.value);
    paint(host, sel.value, () => {
      host.innerHTML = c ? `<div class="bn2-section-strip"></div>` : "";
      if (c && c.preview && c.preview.kind === "categories") B().strip(host.firstChild, c.preview, { total: intro().n_cells });
    });
  }

  function renderColors() {
    const sel = $id("map-celltype-color"), host = face("colors"), tile = tileOf("colors");
    const c = sel.value ? B().obs(sel.value) : null;
    chip(sel, sel.value || "Automatic", c ? fmt(c.n_distinct_colors || c.cardinality) : "", sel.value ? "" : "empty");
    tile.classList.toggle("is-on", !!sel.value);
    paint(host, sel.value, () => {
      if (c) { host.innerHTML = `<div class="bn2-colordots"></div>`; colorDots(host.firstChild, c); }
      else {
        // The automatic palette: the colours the Types tab would paint.
        const ct = $id("map-celltype").value ? B().obs($id("map-celltype").value) : null;
        host.innerHTML = `<div class="bn2-colordots"></div>`;
        if (ct && ct.preview && ct.preview.kind === "categories") B().swatches(host.firstChild, ct.preview, { max: 8 });
      }
    });
  }

  // ---- Hierarchies -------------------------------------------------------------------------------------------

  // The tile is a small picture of the tree the viewer will draw: the dendrogram of
  // the server's verdict (dotted before there is one, and while it is being checked),
  // the levels coarse → fine with their sizes under it, and what is wrong, if anything.
  // Everything comes from hierarchyView (wizard.js), which the sheet reads too.
  function renderHier(kind) {
    const name = kind === "ct" ? "cthier" : "nichehier";
    const host = face(name), tile = tileOf(name);
    if (!host || typeof hierarchyView !== "function") return;
    const v = hierarchyView(kind), st = v.status;
    tile.classList.toggle("is-on", st === "ok" || st === "shared");
    tile.classList.toggle("is-warn", st === "bad" || st === "noleaf" || st === "partial" || st === "error");
    tile.classList.toggle("bn-tile--empty", st === "empty");
    // A cell-type category under more than one parent is repaired as chosen in the
    // sheet: the hierarchy is kept, and the tile says how.
    const note = st === "shared" ? hierarchySharedChip(v.res, v.policy)
      : { bad: "Does not nest", noleaf: "Choose cell types", partial: "Add a level", error: "Not checked" }[st] || "";
    const why = st === "shared" ? `${hierarchySharedHead(v.res)} ${hierarchySharedDetail(v.res, v.policy)}`
      : st === "bad" ? ["Not a hierarchy, so it is left out of the import.", ...(v.res.errors || [])].join("\n")
      : st === "noleaf" ? "The cell-type column is the finest level of the hierarchy: choose one in Cell types."
      : st === "partial" ? "A hierarchy has at least two levels."
      : st === "error" ? v.error || "The hierarchy could not be checked." : "";
    const W = host.clientWidth || 160, H = host.clientHeight || 90;
    const key = `${st}|${v.chain.map((c) => `${c.name}:${c.n}`).join("\u0001")}|${v.seq}|${v.policy}|${note}|${why}|${W}|${H}`;
    paint(host, key, () => {
      const dendro = typeof HIERARCHY !== "undefined" ? HIERARCHY : null;
      if (st === "empty") {
        host.innerHTML = `<div class="bn2-hier is-empty"><div class="bn2-hier-pic is-ghost"></div>`
          + `<div class="bn2-emptychip"><span class="bn-chip is-empty">Choose levels</span></div></div>`;
        const pic = host.querySelector(".bn2-hier-pic");
        if (dendro && H - 36 >= 20) { pic.style.height = `${Math.min(56, H - 36)}px`; dendro.renderGhost(pic, 2); } else pic.remove();
        return;
      }
      const glyph = st !== "shared" ? "warning" : v.policy === "drop" ? "remove_circle" : "call_split";
      const msg = note ? `<div class="bn-msg bn-msg--warn bn2-msg-inline">${icon(glyph)}<span class="bn-msg-text">${esc(note)}</span>`
        + `${PARAM_HELP.html(kind === "ct" ? "Cell Type Hierarchy" : "Niche levels", why)}</div>` : "";
      // One level: its name and size. As a step (k given), indented and with its dot.
      const node = (c, k) => `<span class="bn2-chain-node${k == null ? "" : " bn2-hier-step"}${c.leaf ? " is-leaf" : ""}"`
        + `${k == null ? "" : ` style="--d:${k}"`} title="${esc(c.name)}${c.n != null ? ` · ${esc(fmt(c.n))}` : ""}">`
        + `${k == null ? "" : `<i class="bn2-hier-dot" aria-hidden="true"></i>`}`
        + `<span class="bn2-chain-name">${esc(c.name)}</span><span class="bn-row-n">${esc(c.n != null ? fmt(c.n) : "")}</span></span>`;
      // A wide tile: the tree (and what is wrong) on the left, its levels as a small
      // staircase on the right.
      if (W >= 420 && v.chain.length * 18 <= H && H - (note ? 38 : 0) >= 24) {
        host.innerHTML = `<div class="bn2-hier is-wide"><div class="bn2-hier-main">`
          + `<div class="bn2-hier-pic" style="height:${Math.min(72, H - (note ? 38 : 0))}px"></div>${msg}</div>`
          + `<div class="bn2-hier-steps">${v.chain.map((c, k) => node(c, k)).join("")}</div></div>`;
      } else {
        const room = H - 22 - (note ? 38 : 0);
        host.innerHTML = `<div class="bn2-hier">${room >= 20 ? `<div class="bn2-hier-pic" style="height:${Math.min(64, room)}px"></div>` : ""}`
          + `<div class="bn2-chain">${v.chain.map((c, k) => `${k ? `<span class="material-symbols-outlined bn2-chain-sep" aria-hidden="true">chevron_right</span>` : ""}${node(c)}`).join("")}</div>`
          + msg + `</div>`;
      }
      const pic = host.querySelector(".bn2-hier-pic");
      const drawn = typeof hierarchyDrawn === "function" ? hierarchyDrawn(kind, v) : null;
      if (pic && dendro) {
        if (drawn) dendro.renderDendrogram(pic, drawn.tree, drawn.model);
        else { pic.classList.add("is-ghost"); dendro.renderGhost(pic, Math.max(1, v.chain.length - 1)); }
      }
      // Names while they fit on one line; the sizes alone when they do not.
      const ch = host.querySelector(".bn2-chain");
      if (ch && ch.scrollWidth > ch.clientWidth + 1) ch.classList.add("is-compact");
    });
  }

  // ---- Modalities -----------------------------------------------------------------------------------------------

  const KIND_ICON = { rna: "genetics", protein: "science", chromatin: "polymer", other: "layers" };

  function renderModalities() {
    const field = $id("modalities-fieldset");
    const host = face("modalities"), tile = tileOf("modalities");
    if (field.hidden) return;
    const rows = checkedModalityRows();
    const total = document.querySelectorAll("#modalities-list .mod-row[data-source]").length;
    tile.classList.toggle("is-dormant", rows.length === 0);
    tile.classList.toggle("is-on", rows.length >= 2);
    const note = $id("modalities-note");
    const bad = note && !note.hidden;
    tile.classList.toggle("is-warn", !!bad);
    const meta = tile.querySelector("[data-meta]");
    const mt = `${rows.length}/${total}`;
    if (meta.textContent !== mt) meta.textContent = mt;
    const kindOf = (r) => modalityType(r.querySelector(".mod-kind").value).kind;
    const key = rows.map((r) => `${kindOf(r)}:${r.querySelector(".mod-name").value}`).join("|") + `|${bad ? note.textContent : ""}`;
    paint(host, key, () => {
      host.innerHTML = `<div class="bn2-rows">${rows.map((r) => {
        const cand = (intro().modality_candidates || []).find((c) => c.source === r.dataset.source);
        return `<div class="bn2-rowline"><span class="bn2-rowline-name has-icon">${icon(KIND_ICON[kindOf(r)] || "layers")}${esc(r.querySelector(".mod-name").value)}</span><span class="bn-row-n">${esc(cand ? fmt(cand.n_features) : "")}</span></div>`;
      }).join("")}</div>` + (bad ? `<div class="bn-msg bn-msg--warn bn2-msg-inline">${icon("warning")}<span class="bn-msg-text">${rows.length === 1 ? "Select at least two" : "Check the names"}</span>${PARAM_HELP.html("Modalities", note.textContent)}</div>` : "");
    });
  }

  // ---- Images -----------------------------------------------------------------------------------------------------

  function renderDetected(name, list, attr, describeFn, modeNoteId) {
    const host = face(name), tile = tileOf(name);
    const field = tile.querySelector("[data-wiz-field]");
    if (field.hidden) return;
    const cands = (list || []);
    const ticked = cands.filter((c) => {
      const cb = document.querySelector(`#${name}-list input[data-${attr}="${CSS.escape(describeFn.src(c))}"]`);
      return cb && cb.checked;
    });
    const note = $id(modeNoteId);
    const blocked = note && !note.hidden;
    tile.classList.toggle("is-on", ticked.length > 0 && !blocked);
    tile.classList.toggle("is-warn", !!blocked);
    tile.classList.toggle("bn-tile--empty", !ticked.length);
    const meta = tile.querySelector("[data-meta]");
    const mt = cands.length > 1 ? `${ticked.length}/${cands.length}` : "";
    if (meta.textContent !== mt) meta.textContent = mt;
    const fit = Math.max(1, Math.floor(((host.clientHeight || 90) - (blocked ? 34 : 0)) / 24));
    const key = ticked.map(describeFn.src).join("\u0001") + `|${blocked}|${fit}`;
    paint(host, key, () => {
      const rows = ticked.slice(0, fit).map((c) => {
        const d = describeFn.row(c);
        return `<div class="bn2-rowline"><span class="bn2-rowline-name has-icon" title="${esc(d.title || d.name)}">${d.glyph || ""}<span class="bn2-rowline-text">${esc(d.name)}</span></span><span class="bn-row-n">${esc(d.n)}</span></div>`;
      }).join("");
      host.innerHTML = (ticked.length ? `<div class="bn2-rows">${rows}</div>` : `<div class="bn2-emptychip"><span class="bn-chip is-empty">Choose<span class="bn-chip-n">${cands.length}</span></span></div>`)
        + (blocked ? `<div class="bn-msg bn-msg--warn bn2-msg-inline">${icon("warning")}<span class="bn-msg-text">2D only</span>${PARAM_HELP.html("2D only", note.textContent)}</div>` : "");
    });
  }

  // An image's own proportions, and an outline with as many dots as the file's median
  // polygon has vertices: small, and from the file.
  function frameGlyph(w, h) {
    if (!(w > 0 && h > 0)) return "";
    const s = 14 / Math.max(w, h);
    return `<i class="bn2-frame" style="width:${Math.max(4, Math.round(w * s))}px;height:${Math.max(4, Math.round(h * s))}px" aria-hidden="true"></i>`;
  }
  function ringGlyph(n) {
    const k = Math.max(5, Math.min(n || 16, 36)), c = 2 * Math.PI * 6;
    return `<svg class="bn2-ring" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-dasharray="0 ${(c / k).toFixed(3)}"/></svg>`;
  }

  const IMG = {
    src: (c) => (typeof WIZ_OVERVIEW !== "undefined" ? WIZ_OVERVIEW.imageSource(c) : c.source),
    row: (c) => {
      const sh = Array.isArray(c.shape) ? c.shape : [];
      const planar = sh.length === 3 && sh[0] < sh[1] && sh[0] < sh[2];
      const n = planar ? `${sh[0]} planes` : sh.length > 2 && sh[2] === 3 ? "RGB" : sh.length > 2 && sh[2] > 1 ? `${sh[2]} ch` : "gray";
      const [h, w] = planar ? [sh[1], sh[2]] : [sh[0], sh[1]];
      return { name: c.key || c.source, title: `${c.source}, ${sh.join(" × ")}`, n, glyph: frameGlyph(w, h) };
    },
  };
  const POLY = {
    src: (c) => (typeof WIZ_OVERVIEW !== "undefined" ? WIZ_OVERVIEW.polygonSource(c) : c.source),
    row: (c) => ({ name: c.kind || c.label || c.source, title: c.label || c.source, n: c.n_rows != null ? fmt(c.n_rows) : "", glyph: ringGlyph(c.verts_per_poly_p50) }),
  };
  const BOUND = {
    src: (c) => (typeof WIZ_OVERVIEW !== "undefined" ? WIZ_OVERVIEW.boundarySource(c) : c.source),
    row: (c) => ({ name: String(c.source || "boundaries").replace("<section_id>", "<section>"), n: c.n_polys_total != null ? fmt(c.n_polys_total) : "", glyph: ringGlyph(c.vertices_per_poly_p50) }),
  };

  // ---- Cell Boundaries: one tile, three sources ---------------------------------------------

  // A tile when the file has something or something is attached; otherwise the tray's
  // one chip, which still opens the sheet (is-dormant). Everything ticked or attached is
  // one list on its face. Each source writes its own notes in the sheet.
  function renderBounds() {
    const host = face("bounds"), tile = tileOf("bounds");
    const i = intro();
    const ticked = (listId, attr, list, D) => list.filter((c) => {
      const cb = document.querySelector(`#${listId} input[data-${attr}="${CSS.escape(D.src(c))}"]`);
      return cb && cb.checked;
    });
    const polys = i.polygon_candidates || [], bounds = (i.boundaries_candidates || []).filter((c) => !c.todo);
    const tickedRows = [...ticked("polygons-list", "polygon", polys, POLY).map(POLY.row), ...ticked("boundaries-list", "boundary", bounds, BOUND).map(BOUND.row)];
    const masks = typeof WIZ_FILES !== "undefined" ? WIZ_FILES.masks : [];
    const rows = [...tickedRows, ...masks.map((r) => ({ name: r.kind, title: r.path, n: fmt(r.info.n_labels), glyph: ringGlyph(0) }))];
    const inFile = polys.length + bounds.length;
    const st = $id("polyf-status");
    const err = !!(st && st.classList.contains("err") && st.textContent.trim());
    const busy = typeof WIZ_FILES !== "undefined" && !!WIZ_FILES.pending.polyf;
    const typed = $id("polyf-path").value.trim();
    const noteOf = (id) => { const n = $id(id); return n && !n.hidden && n.textContent ? n.textContent : ""; };
    const blockedBy = noteOf("polygons-mode-note") || noteOf("boundaries-mode-note") || (masks.length ? noteOf("polyf-blocked") : "");
    tile.classList.toggle("is-dormant", !inFile && !masks.length && !busy && !err && !typed);
    tile.classList.toggle("is-on", rows.length > 0 && !blockedBy && !err);
    tile.classList.toggle("is-warn", !!blockedBy && !err);
    tile.classList.toggle("is-err", err);
    tile.classList.toggle("bn-tile--empty", !rows.length);
    const meta = tile.querySelector("[data-meta]");
    const total = inFile + masks.length;
    const mt = total > 1 ? `${rows.length}/${total}` : "";
    if (meta.textContent !== mt) meta.textContent = mt;
    const fit = Math.max(1, Math.floor(((host.clientHeight || 90) - (blockedBy || err ? 34 : 0)) / 24));
    const key = rows.map((r) => `${r.name}|${r.n}`).join("\u0001") + `|${busy}|${err ? st.textContent : ""}|${blockedBy}|${fit}|${inFile}`;
    paint(host, key, () => {
      const shown = rows.length > fit ? rows.slice(0, Math.max(1, fit - 1)) : rows;
      host.innerHTML = (busy ? `<span class="bn-working" role="status" aria-label="Working"><i></i><i></i><i></i><i></i><i></i></span>` : "")
        + (rows.length ? `<div class="bn2-rows">${shown.map((r) => `<div class="bn2-rowline"><span class="bn2-rowline-name has-icon" title="${esc(r.title || r.name)}">${r.glyph || ""}<span class="bn2-rowline-text">${esc(r.name)}</span></span><span class="bn-row-n">${esc(r.n)}</span></div>`).join("")}`
            + (shown.length < rows.length ? `<span class="bn-swatches-more">+${rows.length - shown.length}</span>` : "") + `</div>`
          : inFile ? `<div class="bn2-emptychip"><span class="bn-chip is-empty">Choose<span class="bn-chip-n">${inFile}</span></span></div>` : "")
        + (err ? `<div class="bn-msg bn-msg--err bn2-msg-inline">${icon("error")}<span class="bn-msg-text">${esc(shortNote(st.textContent.trim()))}</span>${PARAM_HELP.html("This mask", st.textContent)}</div>` : "")
        + (blockedBy ? `<div class="bn-msg bn-msg--warn bn2-msg-inline">${icon("warning")}<span class="bn-msg-text">2D only</span>${PARAM_HELP.html("2D only", blockedBy)}</div>` : "");
    });
  }

  // ---- Files attached by path ---------------------------------------------------------------------------------

  function renderAttached(name, fieldId, field, rows, statusId, blockedId, pending, big) {
    const host = face(name), tile = tileOf(name);
    const typed = $id(`${field}-path`) ? $id(`${field}-path`).value.trim() : "";
    const st = $id(statusId);
    const err = !!(st && st.classList.contains("err") && st.textContent.trim());
    const busy = !!pending;
    const blocked = $id(blockedId) && !$id(blockedId).hidden;
    const has = rows.length > 0;
    tile.classList.toggle("is-dormant", !has && !busy && !err && !typed);
    tile.classList.toggle("is-on", has && !blocked && !err);
    tile.classList.toggle("is-warn", (has && !!blocked));
    tile.classList.toggle("is-err", err);
    tile.classList.toggle("bn-tile--empty", !has);
    const meta = tile.querySelector("[data-meta]");
    const mt = rows.length > 1 ? String(rows.length) : "";
    if (meta.textContent !== mt) meta.textContent = mt;
    const key = rows.map((r) => `${r.name}|${r.n}`).join("\u0001") + `|${busy}|${err ? st.textContent : ""}|${blocked}`;
    paint(host, key, () => {
      host.innerHTML = (busy ? `<span class="bn-working" role="status" aria-label="Working"><i></i><i></i><i></i><i></i><i></i></span>` : "")
        + (big ? `<div class="bn2-num-line"><span class="bn-num bn-num--m">${esc(big.num)}</span><span class="bn-unit">${esc(big.unit)}</span></div><div class="bn2-minis">${chansHtml(big.minis, 6)}</div>`
          : has ? `<div class="bn2-rows">${rows.map((r) => `<div class="bn2-rowline"><span class="bn2-rowline-name" title="${esc(r.title || r.name)}">${esc(r.name)}</span><span class="bn-row-n">${esc(r.n)}</span></div>`).join("")}</div>` : "")
        + (err ? `<div class="bn-msg bn-msg--err bn2-msg-inline">${icon("error")}<span class="bn-msg-text">${esc(shortNote(st.textContent.trim()))}</span>${PARAM_HELP.html("This file", st.textContent)}</div>` : "")
        + (blocked ? `<div class="bn-msg bn-msg--warn bn2-msg-inline">${icon("warning")}<span class="bn-msg-text">${blockShort($id(blockedId).textContent).replace(/^(Skipped)(: .*)$/, '$1<span class="bn2-msg-more">$2</span>')}</span>${PARAM_HELP.html("Skipped", $id(blockedId).textContent)}</div>` : "");
    });
  }

  function blockShort(text) {
    if (/non-spatial/i.test(text)) return "Skipped: non-spatial";
    if (/2D/.test(text)) return "Skipped: 3D";
    if (/section column/i.test(text)) return "Skipped: several sections";
    if (/files/.test(text)) return "Skipped: several files";
    return "Skipped";
  }

  function renderFiles() {
    if (typeof WIZ_FILES === "undefined") return;
    renderAttached("imgfiles", "image-files", "imgf",
      WIZ_FILES.images.map((r) => ({ name: r.name, title: r.path, n: `${fmt(r.info.width)} × ${fmt(r.info.height)}` })),
      "imgf-status", "imgf-blocked", WIZ_FILES.pending.imgf);
  }

  function renderTranscripts() {
    const t = WIZARD.transcripts, info = t && t.info;
    const cols = info ? ["x", "y", "gene"].map((k) => $id(`tx-col-${k}`).value).filter(Boolean) : [];
    const rows = info ? [{ name: cols.join(" · ") || "Columns", n: "" }] : [];
    const big = info ? { num: `${info.n_rows_exact ? "" : "~"}${fmt(info.n_rows)}`, unit: "Rows", minis: cols } : null;
    renderAttached("transcripts", "transcripts", "tx", rows, "tx-status", "tx-blocked", WIZARD.txPending, big);
    const scale = $id("tx-scale");
    if (scale && scale.closest("label")) scale.closest("label").classList.toggle("bn2-hidden", !!scale.closest("label").hidden);
  }

  // ---- What needs a look ------------------------------------------------------------------------------------------

  // The model's "review" covers every unused entry that could be used: those are simply
  // not connected. Only an active assignment PointillViz is unsure of is worth a look.
  function lookRows() {
    const m = WIZARD._ovModel;
    if (!m) return [];
    return m.groups.flatMap((g) => g.rows).filter((r) => r.action === "review" && r.assignment !== "unused");
  }
  function requiredRows() {
    const m = WIZARD._ovModel;
    if (!m) return [];
    return m.groups.flatMap((g) => g.rows).filter((r) => r.action === "required");
  }
  function requiredFields() {
    return typeof WIZ_FIELD_MENU !== "undefined" ? WIZ_FIELD_MENU._required(WIZARD._ovModel) : new Set();
  }

  // ---- Tiles on and off the bench -----------------------------------------------------------------------------------

  function syncTiles() {
    document.querySelectorAll("#wiz-main [data-tile]").forEach((t) => {
      // By its own fields: a field inside a field (a source of Cell Boundaries) does not count.
      const shown = Array.from(t.querySelectorAll("[data-wiz-field]")).some((f) => !f.hidden && !f.parentElement.closest("[data-wiz-field]"));
      t.classList.toggle("is-off", !shown);
      // Tiles cannot be size containers (a container would capture their fixed sheets).
      if (shown) {
        t.classList.toggle("is-tight", t.clientWidth > 0 && t.clientWidth < 190);
        t.classList.toggle("is-short", t.clientHeight > 0 && t.clientHeight < 190);
        if (t.dataset.tile === "genes") {
          const body = t.querySelector(".bn-tile-body");
          if (body && body.clientHeight) t.classList.toggle("is-nohist", body.clientHeight < 86);
        }
        // The count in a head gives way before the name does. The name's scrollWidth is
        // its whole width whether or not it fits, so this cannot flicker.
        const label = t.querySelector(".bn-tile-head .bn-tile-label"), meta = t.querySelector(".bn-tile-head [data-meta]");
        const head = label && label.parentElement;
        if (head && head.clientWidth) t.classList.toggle("is-nometa", !!meta && !!meta.textContent && label.scrollWidth + meta.textContent.length * 7 + 8 > head.clientWidth - 58);
        // A name too long for its head takes two lines. By its length, since a wrapped
        // name's own width no longer says.
        if (head && head.clientWidth) t.classList.toggle("is-longname", label.textContent.length * 7 > head.clientWidth - 58);
      }
    });
    document.querySelectorAll("#wiz-main .bn2-col").forEach((c) => {
      c.hidden = !c.querySelector(":scope > [data-tile]:not(.is-off):not(.is-dormant)");
    });
    const lower = document.querySelector("#wiz-main .bn2-lower");
    if (!lower) return;
    const tiles = Array.from(lower.querySelectorAll(":scope > [data-tile]:not(.is-off):not(.is-dormant)"));
    lower.classList.toggle("is-empty", !tiles.length);
    // Up to three small tiles share a line with Overlays. More: Overlays takes a line,
    // and the rest divide theirs evenly, so no lone tile stretches across the bench.
    const extras = tiles.filter((t) => t.dataset.tile !== "overlays");
    const hasOverlays = extras.length < tiles.length;
    // Also when they would not share one line in this window: a wrap would leave a lone
    // tile on a line of its own, and cost a whole tile's height.
    lower.removeAttribute("data-many");
    const need = tiles.reduce((a, t) => a + (parseFloat(getComputedStyle(t).flexBasis) || 0), 0) + (tiles.length - 1) * 12;
    const many = (hasOverlays ? extras.length > 3 : extras.length > 4) || (lower.clientWidth > 0 && need > lower.clientWidth);
    lower.toggleAttribute("data-many", many);
    if (many) {
      const fit = Math.max(2, Math.floor(((lower.clientWidth || 880) + 12) / 162));
      const per = Math.min(fit, extras.length <= 5 ? extras.length : Math.ceil(extras.length / 2));
      lower.style.setProperty("--per", per);
    }
  }

  // ---- The tray -------------------------------------------------------------------------------------------------------

  // The order chips stand in, and how each one reads when the file has no data for it.
  const TRAY = [
    { id: "map-celltype", label: "Cell types", icon: "cell_tower" },
    { id: "map-section", label: "Section", icon: "view_agenda" },
    { id: "map-celltype-color", label: "Colors", icon: "palette" },
    { id: "map-ct-hier-list", label: "Cell Type Hierarchy", icon: "account_tree", list: true },
    { id: "map-niches-list", label: "Niches", icon: "hub", list: true },
    { id: "map-niche-hier-list", label: "Niche levels", icon: "account_tree", list: true },
    { id: "map-cont-list", label: "Overlays", icon: "linear_scale", list: true },
    { id: "map-extra-cat-list", label: "Categories", icon: "category", list: true },
    { id: "embedding-list", label: "Embedding", icon: "scatter_plot", rows: "#embedding-list .map-grid-row" },
    { id: "obsm-matrix-list", label: "Multi-dimensional", icon: "science", rows: "#obsm-matrix-list .map-grid-row" },
    { id: "map-spatial-units", label: "Units", icon: "straighten" },
    { id: "modalities-list", label: "Multi-omics", icon: "layers", dormant: true },
    { id: "transcripts", label: "Transcripts", icon: "grain", dormant: true },
    { id: "image-files", label: "Image files", icon: "image", dormant: true },
    { id: "cell-boundaries", label: "Cell Boundaries", icon: "hexagon", dormant: true },
    { id: "images-list", label: "Images", icon: "image" },
  ];

  function renderTray() {
    const tray = $id("bn2-tray");
    if (!tray || typeof WIZ_FIELD_MENU === "undefined") return;
    const req = requiredFields();
    const defs = typeof FIELD_REGISTRY !== "undefined" ? FIELD_REGISTRY : [];
    const adds = [], absent = [];
    for (const t of TRAY) {
      const def = defs.find((d) => d.id === t.id);
      if (!def) continue;
      const st = WIZ_FIELD_MENU.status(def, req);
      const row = WIZ_FIELD_MENU._row(t.id);
      if (st === "absent") { absent.push({ ...t, name: def.label }); continue; }
      const dormant = t.dormant && row && row.closest("[data-tile]").classList.contains("is-dormant");
      if (st === "off" || dormant) {
        // A list with nothing in it has nothing to add.
        const nothing = (t.list && !document.querySelector(`#${t.id} .cb-row`)) || (t.rows && !document.querySelector(t.rows));
        if (nothing) absent.push({ ...t, name: def.label });
        else adds.push(t);
      }
    }
    const key = adds.map((t) => t.id).join() + "|" + absent.map((t) => t.id).join();
    paint(tray, key, () => {
      const why = absent.length ? `Not in your data: ${absent.map((t) => t.name).join(", ")}.` : "";
      tray.innerHTML = adds.map((t) => `<button type="button" class="bn-add" data-add-for="${t.id}" aria-label="Add ${esc(t.label)}">${icon("add")}${esc(t.label)}</button>`).join("")
        + (absent.length ? `<span class="bn2-absent" role="group" aria-label="Not in your data">${absent.map((t) =>
          `<span class="bn2-absent-glyph" title="${esc(t.label)}">${icon(t.icon)}</span>`).join("")}${PARAM_HELP.html("Not in your data", why)}</span>` : "");
    });
    // The chips come first. No room for the small glyphs of what the file lacks as well:
    // they go, and the "?" that lists them stays, rather than a second line of their own.
    tray.classList.remove("is-crowded");
    const last = tray.lastElementChild;
    if (last && last.classList.contains("bn2-absent") && tray.firstElementChild !== last && last.offsetTop > tray.firstElementChild.offsetTop + 4) tray.classList.add("is-crowded");
  }

  // ---- The action bar --------------------------------------------------------------------------------------------------

  function renderSummary(s) {
    const host = $id("bn2-summary");
    if (!host) return;
    const tabs = [];
    const add = (cond, ic, label) => { if (cond) tabs.push([ic, label]); };
    add(s.celltype, "cell_tower", "Types");
    add(s.genesEnabled, "genetics", "Genes");
    add(s.niches.length, "hub", "Niches");
    add(s.conts.length, "linear_scale", "Cont.");
    add(s.extraCats.length, "category", "Cat.");
    add(s.matrices.length, "science", "Obsm");
    add(s.embeddings.length, "scatter_plot", "Embed");
    add(s.images.length || (typeof WIZ_FILES !== "undefined" && WIZ_FILES.images.length), "image", "Image");
    add(s.polygons.length || s.boundaries.length || (typeof WIZ_FILES !== "undefined" && WIZ_FILES.masks.length), "hexagon", "Cell Boundaries");
    add(WIZARD.transcripts && WIZARD.transcripts.info && !transcriptsBlocker(), "grain", "Transcripts");
    add(s.modalities.length, "layers", "Multi-omics");
    const look = lookRows(), reqs = requiredRows();
    const key = tabs.map((t) => t[0]).join() + `|${look.length}|${reqs.length}`;
    paint(host, key, () => {
      host.innerHTML = `<span class="bn2-tabs">${tabs.map((t) => `<span class="bn2-tab" title="${esc(t[1])}">${icon(t[0])}</span>`).join("")}</span>`
        + (look.length ? `<button type="button" class="bn2-flag" data-bn2-jump="look"><i class="bn-dot bn-dot--warn"></i>${look.length} to look at</button>` : "")
        + (reqs.length ? `<button type="button" class="bn2-flag bn2-flag--err" data-bn2-jump="req"><i class="bn-dot bn-dot--err"></i>${reqs.length} required</button>` : "");
    });
    const go = $id("map-go");
    if (go) { go.classList.toggle("bn-btn--go", !reqs.length); go.classList.toggle("bn-btn--ink", !!reqs.length); }
  }

  // ---- The message lane: a real problem stays on screen while it exists -----------------------------------------------

  function renderMsgs() {
    const host = $id("bn2-msgs");
    if (!host) return;
    const report = $id("map-color-report");
    const lines = [];
    const refused = WIZARD._storeRefusal;
    if (refused && refused.store === WIZARD.store) {
      lines.push(`<div class="bn-msg bn-msg--err" role="alert">${icon("error")}<span class="bn-msg-text">That choice could not be read</span>${PARAM_HELP.html("This store", refused.text)}</div>`);
    }
    // Entries of a store table's .uns that could not be read: the import goes on without them.
    const skipped = (WIZARD.store && WIZARD.store.left_out) || [];
    if (skipped.length) {
      const one = skipped.length === 1;
      const names = skipped.map((s) => String(s.entry).replace(/^uns\//, ""));
      const text = `.uns ${one ? "entry" : "entries"} skipped: ${names.length <= 2 ? names.join(", ") : names.length}`;
      const help = `${one ? "This entry" : "These entries"} of the table's .uns could not be read, so the import goes on without ${one ? "it" : "them"}.\n\n`
        + skipped.map((s) => `${s.entry}: ${s.reason}`).join("\n");
      lines.push(`<div class="bn-msg bn-msg--warn" role="status">${icon("warning")}<span class="bn-msg-text">${esc(text)}</span>${PARAM_HELP.html("Skipped .uns entries", help)}</div>`);
    }
    if (report && !report.hidden && report.textContent.trim()) {
      const conflict = report.querySelector(".has-conflict");
      const who = report.querySelector(".color-report-head strong");
      const text = conflict ? `Color conflict${who ? `: ${who.textContent}` : ""}` : "Color column has a problem";
      lines.push(`<div class="bn-msg bn-msg--warn" role="status">${icon("warning")}<span class="bn-msg-text">${esc(text)}</span><button type="button" class="bn-btn bn-btn--sm" data-bn2-open-sheet="bn2-colors">Review</button></div>`);
    }
    const key = lines.join("");
    paint(host, key, () => { host.innerHTML = key; host.hidden = !key; });
  }

  // ---- Sheets, drawer -------------------------------------------------------------------------------------------------

  function decorate(sheet) {
    if (!sheet || !live()) return;
    sheet.querySelectorAll(".cb-row").forEach((row) => {
      if (row._bn2) return;
      row._bn2 = 1;
      const c = B().obs(row.dataset.value);
      const meta = row.querySelector(".cb-meta");
      const pic = document.createElement("span");
      pic.className = "bn2-rowpic";
      row.insertBefore(pic, meta || row.querySelector(".cb-color"));
      if (!c || !c.preview) return;
      if (c.preview.kind === "categories") B().strip(pic, c.preview, { total: intro().n_cells, max: 10 });
      else if (c.preview.counts) {
        B().hist(pic, c.preview, { bins: 16 });
        if (meta) meta.textContent = `${fmt(c.min || 0)} – ${fmt(c.max || 0)}`;
      }
    });
    sheet.querySelectorAll("[data-bn2-points]").forEach((host) => {
      if (host._bn2) return;
      const pts = B().points(host.dataset.bn2Points);
      if (pts) host._bn2 = B().dots(host, pts, { y: "up", pad: 4 });
    });
    sheet.querySelectorAll("[data-bn2-chans]").forEach((host) => {
      const names = channelNames(host.dataset.bn2Chans);
      paint(host, (names || []).join(), () => { host.innerHTML = names ? chansHtml(names, 60) : ""; });
    });
    sheet.querySelectorAll(".cb-color").forEach((sel) => chip(sel, sel.value || "Automatic", "", sel.value ? "" : "empty"));
    // A row's on/off state may have changed the embedding's mint.
    sheet.querySelectorAll("[data-bn2-points]").forEach((host) => {
      const row = host.closest(".map-grid-row");
      const cb = row && row.querySelector('input[type="checkbox"]');
      if (row && cb) row.classList.toggle("is-on", cb.checked);
      if (host._bn2) host._bn2.redraw();
    });
    syncNotes(sheet);
  }

  // A long notice keeps its whole sentence in the element (tests and screen readers
  // read it there); on screen it is one short line, with the sentence behind a "?".
  function syncNotes(root) {
    root.querySelectorAll(".bn2-note, .mod-note, .tx-status").forEach((p) => {
      // A status line is the same thing once it reports a refusal; "Inspecting…" stays as it is.
      const status = p.classList.contains("tx-status");
      const text = status && !p.classList.contains("err") ? "" : p.textContent.trim();
      let help = p.nextElementSibling && p.nextElementSibling.classList.contains("bn2-note-help") ? p.nextElementSibling : null;
      if (!help && !text) return;
      if (!help) {
        help = document.createElement("span");
        help.className = "bn2-note-help";
        p.insertAdjacentElement("afterend", help);
      }
      help.hidden = p.hidden || !text;
      if (help._text !== text) { help._text = text; help.innerHTML = text ? PARAM_HELP.html("This notice", text) : ""; }
      if (text) p.dataset.short = shortNote(text); else delete p.dataset.short;
    });
  }
  function shortNote(text) {
    if (/only with 2D spatial/.test(text)) return "2D spatial only";
    if (/several sections/.test(text)) return "Only one section is imported";
    if (/disables this polygon display/.test(text)) return "Too many to display";
    if (/cannot be attached/.test(text)) return blockShort(text);
    if (/no feature names/.test(text)) return "No feature names";
    if (/Only one modality/.test(text)) return "Select at least two";
    if (/Enter a name/.test(text)) return "Name every modality";
    if (/are named “/.test(text)) return `Two named “${/“(.*?)”/.exec(text)[1]}”`;
    // A refused table, image or mask.
    if (/has not been inspected/.test(text)) return "Not inspected yet";
    if (/Wait for it to finish/.test(text)) return "Still inspecting";
    if (/already attached/.test(text)) return "Already attached";
    if (/different columns/.test(text)) return "Column used twice";
    if (/not numbers/.test(text)) return "Not a numeric column";
    if (/^Pick the /.test(text)) return text.replace("transcripts table's ", "").replace(/\.$/, "");
    if (/^Scale must/.test(text)) return "Scale must be positive";
    if (/are ticked too/.test(text)) return "Kind already ticked";
    if (/^Two masks give/.test(text)) return "Two masks of one kind";
    if (/^Every mask needs/.test(text)) return "A mask needs a kind";
    if (/^Choose how this mask/.test(text)) return "Choose its link";
    if (/^Pixel size must/.test(text)) return "Must be a positive number";
    if (/does not look like counts/.test(text)) return "Not counts";
    if (/\.parquet, \.csv or \.csv\.gz/.test(text)) return "Not a .parquet or .csv";
    if (/not a file|no such file|does not exist|not found/i.test(text)) return "Not found";
    if (/^Could not read/.test(text)) return "Could not read this";
    return text.length > 60 ? `${text.slice(0, 57)}…` : text;
  }

  // A refusal with nothing left behind it (an upload of the wrong kind): closing the
  // sheet lets it go, or the tile could never leave the bench.
  function sheetClosed() {
    const st = $id("tx-status");
    if (st && st.classList.contains("err") && !$id("tx-path").value.trim() && !WIZARD.transcripts && !WIZARD.txPending) {
      st.className = "status tx-status";
      st.textContent = "";
    }
    scheduleRender();
  }

  function openSheet(sheet) {
    if (!sheet) return;
    if (sheet.id === "bn2-units-pop") { openUnits(); return; }
    const S = B().sheet;
    if (S.isOpen(sheet)) return;
    S.open(sheet, { onClose: sheetClosed });
    decorate(sheet);
  }

  function setFileView(view) {
    const d = $id("bn2-file");
    if (!d) return;
    d.dataset.view = view;
    d.querySelectorAll("#bn2-file-seg .bn-seg-opt").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.view === view)));
  }
  function openFile(view) {
    const d = $id("bn2-file");
    if (!d) return;
    setFileView(view || d.dataset.view || "file");
    const S = B() && B().sheet;
    if (S && !S.isOpen(d)) S.open(d, { onClose: () => {
      if (typeof WIZ_ADATA_PREVIEW !== "undefined" && WIZ_ADATA_PREVIEW.selectedPath()) WIZ_ADATA_PREVIEW.close();
    } });
  }

  // ---- Reveal: a control in something closed ---------------------------------------------------------------------------

  function reveal(el) {
    if (!el || !el.closest) return;
    const S = window.BENCH && window.BENCH.sheet;
    if (!S) return;
    if (window.BENCH.pop.isOpen()) window.BENCH.pop.close("reveal");
    if (typeof WIZ_FIELD_DETAILS !== "undefined" && WIZ_FIELD_DETAILS.openId) WIZ_FIELD_DETAILS.close();
    // In the Wires view the tiles are hidden: the control's field opens as its row would open it.
    if (typeof WIZ_MAP_WIRES !== "undefined" && WIZ_MAP_WIRES.reveal(el)) return;
    const sheet = el.closest(".bn-sheet");
    if (sheet && sheet.id === "bn2-units-pop") { if (live()) openUnits(el); return; }
    if (sheet) { if (!S.isOpen(sheet)) { S.open(sheet, { onClose: sheetClosed, focus: el }); decorate(sheet); } }
    else if (S.isOpen()) S.close("jump");
  }

  // ---- Opening a field from outside ------------------------------------------------------------------------------------
  //
  // openField(id, { anchor }) is the one way in for anything that is not the bench itself:
  // the Wires view, a future jump. id is a data-wiz-field. A field off the bench comes back
  // first. Then: its sheet (its own, or the one it sits in), else its picker, else its own
  // control, focused. The same native controls answer in both views.
  //
  // While the tiles are out of sight (the Wires view: #bn2-grid at visibility: hidden,
  // never display: none, or the sheets inside could not open), a sheet still opens where
  // it always does, a picker sits beside opts.anchor, and a field with no sheet or picker
  // of its own raises its tile as a card over the page. So do the Space and Genes tiles
  // for their main field, since their other controls have no other home there.
  // Returns false if nothing answers to that id.
  const RAISED_MAIN = new Set(["map-coordinate-system", "map-genes-source"]);
  function tilesHidden() {
    const g = $id("bn2-grid");
    return !g || !g.getClientRects().length || getComputedStyle(g).visibility === "hidden";
  }
  function raiseTile(tile, focusEl) {
    const S = B().sheet;
    if (S.isOpen(tile)) { if (focusEl) focusEl.focus({ preventScroll: true }); return; }
    tile.classList.add("bn2-raised");
    const hadRole = tile.hasAttribute("role");
    S.open(tile, { focus: focusEl || undefined, onClose: () => {
      if (unitsOpen()) closeUnits("close");
      tile.classList.remove("bn2-raised");
      if (!hadRole) tile.removeAttribute("role");
      sheetClosed();
    } });
    scheduleRender();
  }
  function openField(id, opts) {
    const o = opts || {};
    const row = Array.from(document.querySelectorAll("#wiz-main [data-wiz-field]")).find((r) => r.dataset.wizField === String(id));
    const b = window.BENCH;
    if (!row || !b) return false;
    if (live() && intro()) wire();
    if (b.pop.isOpen()) b.pop.close("field");
    if (typeof WIZ_FIELD_DETAILS !== "undefined" && WIZ_FIELD_DETAILS.openId) WIZ_FIELD_DETAILS.close();
    // A field (or the field it is part of) that is off the bench comes back first.
    if (typeof WIZ_FIELD_MENU !== "undefined") {
      for (let f = row; f; f = f.parentElement && f.parentElement.closest("[data-wiz-field]")) {
        if (WIZ_FIELD_MENU.isRemoved(f.dataset.wizField)) WIZ_FIELD_MENU.add(f.dataset.wizField, { quiet: true });
      }
    }
    if (live() && intro()) render();
    const control = () => (typeof WIZ_FIELD_MENU !== "undefined" ? WIZ_FIELD_MENU._controls(row)[0] : row.querySelector("input, select, textarea"));
    const hidden = tilesHidden();
    const tile = row.closest("[data-tile]");

    const own = Array.from(row.querySelectorAll(".bn-sheet")).find((x) => x.closest("[data-wiz-field]") === row);
    const inside = row.closest(".bn-sheet");
    // A row's own popover (Pixel size, under Units) is not its main thing.
    if (own && !own.classList.contains("bn2-units-pop")) { openSheet(own); return true; }
    if (inside) {
      const c = control();
      reveal(c || row);
      if (c && !c.disabled) c.focus({ preventScroll: true });
      if (typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "nearest" });
      return true;
    }
    const sel = Array.from(row.querySelectorAll("select")).find((x) => !x.classList.contains("cb-color") && x.id !== "map-spatial-mode");
    if (hidden && tile && (!sel || RAISED_MAIN.has(id))) { raiseTile(tile, sel && !RAISED_MAIN.has(id) ? sel : control()); return true; }
    if (sel && !sel.disabled) {
      if (b.sheet.isOpen()) b.sheet.close("field");
      if (!hidden) sel.focus({ preventScroll: true });
      if (live()) Picker.open(sel, undefined, o.anchor || (hidden ? document.activeElement : null));
      return true;
    }
    const c = control();
    if (c && !c.disabled) { reveal(c); c.focus({ preventScroll: true }); if (typeof c.select === "function" && c.type === "text") c.select(); }
    return true;
  }

  // ---- Wiring -----------------------------------------------------------------------------------------------------------

  let wired = false;
  function wire() {
    if (wired) return;
    wired = true;
    const root = $id("wstep-map"), main = $id("wiz-main");

    // Every select opens the picker, not its native list.
    root.addEventListener("mousedown", (e) => {
      const s = e.target.closest && e.target.closest("select");
      if (!s || s.id === "map-spatial-mode") return;
      e.preventDefault();
      if (s.disabled) return;
      if (Picker.isOpenFor(s)) { B().pop.close("toggle"); return; }
      s.focus({ preventScroll: true });
      Picker.open(s);
    }, true);
    root.addEventListener("keydown", (e) => {
      const s = e.target;
      if (s.tagName !== "SELECT" || s.id === "map-spatial-mode" || s.disabled) return;
      const k = e.key;
      if (k === "Enter" || k === " " || k === "ArrowDown" || k === "ArrowUp") { e.preventDefault(); Picker.open(s); }
      else if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); Picker.open(s, k); }
    });

    main.addEventListener("click", (e) => {
      const t = e.target;
      if (!t.closest) return;
      if (t.closest("#bn2-px-open")) {
        if (unitsOpen()) closeUnits("toggle"); else openUnits();
        return;
      }
      const info = t.closest(".bn2-info");
      if (info) { e.preventDefault(); if (typeof WIZ_FIELD_DETAILS !== "undefined") WIZ_FIELD_DETAILS.toggle(info.dataset.infoFor, info); return; }
      if (t.closest("[data-bn2-close]")) { B().sheet.close("close"); return; }
      const open = t.closest(".bn2-open");
      if (open) { openSheet(open.closest("[data-tile]").querySelector(".bn-sheet")); return; }
      const rm = t.closest("[data-bn2-remove]");
      if (rm) {
        const id = rm.dataset.bn2Remove;
        WIZ_FIELD_MENU.remove(id);
        const chipEl = document.querySelector(`[data-add-for="${id}"]`);
        if (chipEl) chipEl.focus(); else { const f = $id("bn2-open-file"); if (f) f.focus(); }
        return;
      }
      const add = t.closest("[data-add-for]");
      if (add) { addField(add.dataset.addFor); return; }
      // A tile whose one control is a select: a press on its picture opens that select.
      const body = t.closest(".bn-tile-body");
      if (body && !t.closest("a, button, input, select, label")) {
        const tile = body.closest("[data-tile]");
        const sel = tile && tile.querySelector(".bn-tile-foot select");
        // A second press only puts the picker away: that press closed it a moment ago.
        const was = Picker._closed;
        if (was && was.sel === sel && was.why === "outside" && performance.now() - was.at < 600) return;
        if (sel && !sel.disabled && !sel.closest(".bn2-space")) { sel.focus({ preventScroll: true }); Picker.open(sel); }
      }
    });

    const seg = $id("bn2-file-seg");
    if (seg) {
      seg.addEventListener("click", (e) => { const b = e.target.closest(".bn-seg-opt"); if (b) setFileView(b.dataset.view); });
      seg.addEventListener("keydown", (e) => {
        if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
          const next = $id("bn2-file").dataset.view === "file" ? "fields" : "file";
          setFileView(next);
          seg.querySelector(`[data-view="${next}"]`).focus();
          e.preventDefault();
        }
      });
    }
    const openBtn = $id("bn2-open-file");
    if (openBtn) openBtn.addEventListener("click", () => openFile("file"));
    const allBtn = $id("bn2-all-fields");
    if (allBtn) allBtn.addEventListener("click", () => openFile("fields"));
    const help = $id("bn2-file-help");
    if (help) help.innerHTML = PARAM_HELP.html("Your file", "A filled dot is an entry PointillViz uses; a ring is one it does not. Click a name to preview its data. Click the icon at the end of a row to go to the field that uses it, or that could.\nPointillViz fields lists everything the viewer can read, with Add and Remove.");

    const bar = $id("bn2-summary");
    if (bar) bar.addEventListener("click", (e) => {
      const b = e.target.closest("[data-bn2-jump]");
      if (!b) return;
      const rows = b.dataset.bn2Jump === "req" ? requiredRows() : lookRows();
      if (!rows.length) return;
      const r = rows[0];
      if (/Units/.test(r.note || "")) { const u = $id("map-spatial-units"); if (u && !u.disabled) { reveal(u); u.focus(); u.select(); return; } }
      WIZARD._focusMappingTarget(r);
    });
    const msgs = $id("bn2-msgs");
    if (msgs) msgs.addEventListener("click", (e) => {
      const b = e.target.closest("[data-bn2-open-sheet]");
      if (b) openSheet($id(b.dataset.bn2OpenSheet));
    });

    // A tile's own remove button, for the fields that can leave the bench.
    if (typeof WIZ_FIELD_MENU !== "undefined") {
      document.querySelectorAll("#wiz-main [data-tile] [data-wiz-field]").forEach((row) => {
        const id = row.dataset.wizField;
        if (WIZ_FIELD_MENU.LOCKED.has(id)) return;
        const end = row.querySelector(":scope > .bn-tile-head .bn-tile-end");
        const def = (typeof FIELD_REGISTRY !== "undefined" ? FIELD_REGISTRY : []).find((d) => d.id === id);
        const b = document.createElement("button");
        b.type = "button";
        b.className = "bn-iconbtn bn2-remove";
        b.dataset.bn2Remove = id;
        b.setAttribute("aria-label", `Remove ${def ? def.label : id}`);
        b.innerHTML = icon("close");
        if (end) end.insertBefore(b, end.firstChild);
        else if (row.classList.contains("bn2-subfield")) row.appendChild(b);
      });
    }

    const spaceTile = tileOf("space");
    if (spaceTile) {
      spaceTile.addEventListener("pointerenter", () => spin(true));
      spaceTile.addEventListener("pointerleave", () => spin(false));
    }

    // Sizes: how many legend rows, sparks and so on a tile has room for.
    const grid = $id("bn2-grid");
    if (grid) new ResizeObserver(() => { if (intro()) scheduleRender(); }).observe(grid);

    // What wizard.js writes without a change event: verdicts, notes, table state.
    if (typeof MutationObserver === "function") {
      const mo = new MutationObserver(() => scheduleRender());
      for (const id of ["map-ct-hier-report", "map-niche-hier-report", "map-color-report", "tx-status", "tx-blocked", "tx-mapping", "tx-actions", "imgf-status", "polyf-status", "imgf-blocked", "polyf-blocked", "modalities-note", "modalities-names-note", "images-mode-note", "images-sections-warn", "boundaries-mode-note", "boundaries-size-warn", "polygons-mode-note"]) {
        const e = $id(id);
        if (e) mo.observe(e, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden", "class"] });
      }
    }
    document.querySelectorAll("#wiz-main [data-tile]").forEach((t, i) => {
      t.style.setProperty("--i", i);
      const label = t.querySelector(".bn-tile-label");
      if (label && label.textContent.trim()) { t.setAttribute("aria-label", label.textContent.trim()); label.title = label.textContent.trim(); }
    });
  }

  function addField(id) {
    const row = WIZ_FIELD_MENU._row(id);
    if (!row) return;
    if (WIZ_FIELD_MENU.isRemoved(id)) WIZ_FIELD_MENU.add(id);
    else {
      const sheet = row.querySelector(".bn-sheet");
      if (sheet) openSheet(sheet);
    }
    render();
    const sel = row.querySelector(":scope > .bn-tile-foot select, :scope > label select");
    if (sel && !row.querySelector(".bn-sheet")) { sel.focus({ preventScroll: true }); if (!sel.value) Picker.open(sel); }
  }

  // ---- render ---------------------------------------------------------------------------------------------------------------

  let lastIntro = null;
  function forget() {
    for (const k of ["space", "embed", "card"]) { if (ctrl[k]) ctrl[k].destroy(); ctrl[k] = null; ctrl[`${k}Key`] = null; }
    document.querySelectorAll("#wiz-main [data-face], #bn2-tray, #bn2-summary, #bn2-msgs").forEach((e) => { e._bn2key = undefined; });
    document.querySelectorAll("#wiz-main [data-bn2-points]").forEach((e) => { if (e._bn2 && e._bn2.destroy) e._bn2.destroy(); e._bn2 = null; });
  }

  function render() {
    if (!live() || !intro()) return;
    wire();
    if (lastIntro !== intro()) { forget(); lastIntro = intro(); }
    const s = WIZARD._readOverviewState();
    renderStrip(s);
    renderSpace(s);
    renderCard(s);
    renderTypes(s);
    renderGenes();
    renderMatrices(s);
    renderEmbed(s);
    renderChecklist("niches", "map-niches-list", s);
    renderChecklist("cats", "map-extra-cat-list", s);
    renderOverlays(s);
    renderSection();
    renderColors();
    renderHier("ct");
    renderHier("niche");
    renderModalities();
    const i = intro();
    renderDetected("images", i.images_candidates, "image", IMG, "images-mode-note");
    renderBounds();
    renderFiles();
    renderTranscripts();
    syncTiles();
    renderTray();
    renderSummary(s);
    renderMsgs();
    const open = B().sheet.current();
    if (open) decorate(open);
    syncNotes($id("wiz-main"));
  }
  let queued = 0;
  function scheduleRender() {
    if (queued || !live()) return;
    queued = requestAnimationFrame(() => { queued = 0; render(); });
  }

  // ---- The step ------------------------------------------------------------------------------------------------------------

  let enterTimer = 0;
  function onStepShown() {
    if (!live()) return;
    // Title gets the caret when the step opens, without lighting up: nobody asked yet.
    const t = $id("map-title");
    if (t) {
      t.classList.add("bn2-quiet");
      const wake = () => { t.classList.remove("bn2-quiet"); t.removeEventListener("keydown", wake); t.removeEventListener("pointerdown", wake); t.removeEventListener("blur", wake); };
      t.addEventListener("keydown", wake); t.addEventListener("pointerdown", wake); t.addEventListener("blur", wake);
    }
    // Coming from the tray, the tissue flies over in one piece. Otherwise (Back, then
    // forward) its dots draw together once. The classes all leave in one tick, once
    // everything has finished: taking one off early would restart an animation.
    const tray = window.BENCH_TRAY && BENCH_TRAY.takeFlight ? BENCH_TRAY.takeFlight() : null;
    // The Wires view has no hero tile to land on: the tissue lands on its own row.
    if (typeof WIZ_MAP_WIRES !== "undefined" && WIZ_MAP_WIRES.isOn()) { render(); WIZ_MAP_WIRES.arrive(tray); return; }
    const grid = $id("bn2-grid"), step = $id("wstep-map");
    const still = reduced();
    if (grid && step && !still) {
      clearTimeout(enterTimer);
      grid.classList.remove("bn2-enter");
      step.classList.remove("bn2-arriving", "bn2-flying");
      void grid.offsetWidth;
      grid.classList.add("bn2-enter");
      step.classList.add("bn2-arriving");
      if (tray) step.classList.add("bn2-flying");
      enterTimer = setTimeout(() => {
        grid.classList.remove("bn2-enter");
        step.classList.remove("bn2-arriving", "bn2-flying");
      }, 900);
    }
    render();
    if (!ctrl.space || still) return;
    const box = tray ? ctrl.space.box() : null;
    const pic = $id("bn2-space-pic");
    if (box && pic && box.w > 0) {
      const dx = tray.x + tray.w / 2 - (box.x + box.w / 2), dy = tray.y + tray.h / 2 - (box.y + box.h / 2);
      pic.animate(
        [{ transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${(tray.w / box.w).toFixed(4)})` }, { transform: "none" }],
        { duration: 560, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
    } else {
      if (step) step.classList.remove("bn2-flying");
      ctrl.space.to({ loose: 0.22 }, 0); ctrl.space.to({ loose: 0 }, 900);
    }
  }
  function onStepHidden() {
    const b = window.BENCH;
    if (!b) return;
    if (b.pop.isOpen()) b.pop.close("step");
    if (b.sheet.isOpen()) b.sheet.close("step");
  }
  function onPreviewChange(open) {
    const d = $id("bn2-file");
    if (!d) return;
    d.classList.toggle("has-preview", !!open);
    if (open && live()) openFile("file");
    else if (open && d) d.dataset.view = "file";
  }

  return { render, reveal, openField, openFile, openSheet, addField, onStepShown, onStepHidden, onPreviewChange, Picker };
})();
