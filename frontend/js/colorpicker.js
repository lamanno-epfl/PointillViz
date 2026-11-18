// PointillViz — HSV color picker (single categorical color).
//
// A Procreate/Photoshop-style picker: an outer hue wheel around an inner
// saturation/value square, current-vs-proposed preview swatches, an editable
// hex field, and explicit Cancel/Apply.
//
// Scope: this edits ONE color at a time. It is not a colormap editor and has
// nothing to do with the continuous gene-expression colormaps (GENE_CMAP in
// colors.js).
//
// Draft/commit contract: everything the user does inside the dialog mutates
// only this module's private `draft` state. Nothing outside is touched until
// Apply fires the caller's onApply(hex); Cancel/Escape simply drops the
// draft, so the application is left exactly as it was before opening.
//
// Deliberately persistent: the dialog closes ONLY via Cancel/Apply (or
// Escape, which is Cancel). Backdrop clicks are swallowed, so a stray click
// can never silently discard or commit a color edit.
//
// All color math lives in colors.js (hsvToRgb/rgbToHsv/rgbToHex/normalizeHex/
// hexToRgb) so the wheel, the square, the swatches and the hex field can
// never disagree.

const COLORPICKER = {
  _el: null,          // root overlay element (built once, reused)
  _open: false,       // exactly one instance may be open at a time
  _state: null,       // live per-session state; nulled on close

  // Geometry (CSS px). The wheel is an annulus; the SV square is inscribed.
  SIZE: 208,
  RING: 18,           // hue-ring thickness
  _svRect() {
    // Largest axis-aligned square inscribed in the inner disc, with a small
    // inset so the SV corners don't touch the ring.
    const inner = this.SIZE / 2 - this.RING - 3;
    const side = Math.floor(inner * Math.SQRT2) - 2;
    const off = (this.SIZE - side) / 2;
    return { x: off, y: off, side };
  },

  // -----------------------------------------------------------------------
  // Public API
  // -----------------------------------------------------------------------
  // open({ title, currentHex, anchorEl, onApply })
  //   title      — accessible dialog title (identifies what is being edited)
  //   currentHex — the color to initialize from (also shown as "Current")
  //   anchorEl   — element focus returns to on close (the clicked swatch)
  //   onApply    — called with the normalized "#rrggbb" ONLY on Apply
  open({ title, currentHex, anchorEl, onApply }) {
    if (this._open) return false;         // one instance at a time
    const startHex = normalizeHex(currentHex) || "#888888";
    const [h, s, v] = rgbToHsv(...hexToRgb(startHex));
    this._buildOnce();
    this._state = {
      title: title || "color",
      currentHex: startHex,
      h, s, v,
      hexValid: true,
      onApply: typeof onApply === "function" ? onApply : null,
      restoreFocus: anchorEl || null,
      cleanup: [],
    };
    this._open = true;
    this._render(true);
    this._show();
    return true;
  },

  cancel() { this._close(); },

  apply() {
    const st = this._state;
    if (!st || !st.hexValid) return;      // Apply is inert while hex is invalid
    const hex = rgbToHex(...hsvToRgb(st.h, st.s, st.v));
    const cb = st.onApply;
    this._close();
    if (cb) cb(hex);                       // fires AFTER close, so callers can
                                           // safely re-render the swatch
  },

  // -----------------------------------------------------------------------
  // DOM
  // -----------------------------------------------------------------------
  _buildOnce() {
    if (this._el) return;
    const el = document.createElement("div");
    el.className = "cpk-overlay";
    el.style.display = "none";
    el.innerHTML = `
      <div class="cpk-backdrop"></div>
      <div class="cpk-dialog" role="dialog" aria-modal="true" aria-labelledby="cpk-title">
        <h2 class="cpk-title" id="cpk-title"></h2>
        <div class="cpk-wheel-wrap">
          <canvas class="cpk-wheel" aria-hidden="true"></canvas>
          <canvas class="cpk-sv" aria-hidden="true"></canvas>
          <div class="cpk-hue-knob" role="slider" tabindex="0"
               aria-label="Hue" aria-valuemin="0" aria-valuemax="359" aria-valuenow="0"></div>
          <div class="cpk-sv-knob" role="slider" tabindex="0"
               aria-label="Saturation and brightness" aria-valuemin="0" aria-valuemax="100"
               aria-valuenow="0" aria-valuetext=""></div>
        </div>
        <div class="cpk-compare">
          <div class="cpk-chip">
            <span class="cpk-chip-lbl">Current</span>
            <span class="cpk-sw cpk-sw-cur" role="img" aria-label="Current color"></span>
          </div>
          <div class="cpk-chip">
            <span class="cpk-chip-lbl">New</span>
            <span class="cpk-sw cpk-sw-new" role="img" aria-label="Proposed color"></span>
          </div>
          <label class="cpk-hex-lbl" for="cpk-hex">Hex</label>
          <input class="cpk-hex input" id="cpk-hex" type="text" spellcheck="false"
                 autocomplete="off" aria-describedby="cpk-hex-err" maxlength="7">
        </div>
        <p class="cpk-err" id="cpk-hex-err" role="alert"></p>
        <div class="cpk-actions">
          <button type="button" class="btn-mini cpk-cancel">Cancel</button>
          <button type="button" class="btn btn-primary btn-mini cpk-apply">Apply</button>
        </div>
      </div>`;
    document.body.appendChild(el);
    this._el = el;

    // Backdrop clicks are swallowed on purpose — the dialog is persistent.
    el.querySelector(".cpk-backdrop").addEventListener("mousedown", (e) => {
      e.preventDefault(); e.stopPropagation();
    });

    el.querySelector(".cpk-cancel").addEventListener("click", () => this.cancel());
    el.querySelector(".cpk-apply").addEventListener("click", () => this.apply());
    this._wireHex(el.querySelector(".cpk-hex"));
    this._wireWheel();
    this._wireSV();
  },

  _show() {
    const el = this._el;
    el.style.display = "";
    const dlg = el.querySelector(".cpk-dialog");
    // Focus into the dialog, and trap it there while open.
    const onKey = (e) => this._onKeydown(e);
    document.addEventListener("keydown", onKey, true);
    this._state.cleanup.push(() => document.removeEventListener("keydown", onKey, true));
    // Re-render canvases on resize/DPR change so the wheel stays sharp.
    const onResize = () => this._paintWheel();
    window.addEventListener("resize", onResize);
    this._state.cleanup.push(() => window.removeEventListener("resize", onResize));
    requestAnimationFrame(() => {
      (dlg.querySelector(".cpk-hue-knob") || dlg).focus();
    });
  },

  _close() {
    if (!this._open) return;
    const st = this._state;
    (st?.cleanup || []).forEach(fn => { try { fn(); } catch (_) {} });
    this._el.style.display = "none";
    this._open = false;
    this._state = null;
    // Return focus to the swatch that opened us.
    const back = st?.restoreFocus;
    if (back && document.contains(back)) {
      if (!back.hasAttribute("tabindex")) back.setAttribute("tabindex", "-1");
      try { back.focus(); } catch (_) {}
    }
  },

  // -----------------------------------------------------------------------
  // Keyboard: Escape = Cancel, Enter = Apply, Tab trapped inside the dialog.
  // -----------------------------------------------------------------------
  _onKeydown(e) {
    if (!this._open) return;
    const dlg = this._el.querySelector(".cpk-dialog");
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); this.cancel(); return; }
    if (e.key === "Enter") {
      // Enter in the hex field means "commit this hex", which is the same
      // thing Apply does — so it applies too (when the value is valid).
      e.preventDefault(); e.stopPropagation(); this.apply(); return;
    }
    if (e.key === "Tab") {
      const f = [...dlg.querySelectorAll('[tabindex="0"], button, input')]
        .filter(el => !el.disabled && el.offsetParent !== null);
      if (!f.length) return;
      const first = f[0], last = f[f.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !dlg.contains(active))) {
        e.preventDefault(); last.focus();
      } else if (!e.shiftKey && (active === last || !dlg.contains(active))) {
        e.preventDefault(); first.focus();
      }
    }
  },

  // -----------------------------------------------------------------------
  // Rendering
  // -----------------------------------------------------------------------
  _render(full) {
    const st = this._state; if (!st) return;
    const el = this._el;
    el.querySelector(".cpk-title").textContent = `Color · ${st.title}`;
    if (full) {
      el.querySelector(".cpk-sw-cur").style.background = st.currentHex;
      const hex = el.querySelector(".cpk-hex");
      hex.value = st.currentHex;
      hex.setAttribute("aria-invalid", "false");
      el.querySelector(".cpk-err").textContent = "";
      this._paintWheel();
    }
    this._paintSV();
    this._syncIndicators();
  },

  // Hue ring: drawn once per open/resize (it never changes with s/v).
  _paintWheel() {
    const st = this._state; if (!st) return;
    const cv = this._el.querySelector(".cpk-wheel");
    const size = this.SIZE, dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(size * dpr); cv.height = Math.round(size * dpr);
    cv.style.width = `${size}px`; cv.style.height = `${size}px`;
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, size, size);
    const cx = size / 2, cy = size / 2;
    const rOut = size / 2, rIn = size / 2 - this.RING;
    // 1-degree wedges: cheap, and at this radius the seams are invisible.
    for (let d = 0; d < 360; d++) {
      const a0 = (d - 0.7) * Math.PI / 180, a1 = (d + 0.7) * Math.PI / 180;
      const [r, gg, b] = hsvToRgb(d, 1, 1);
      g.beginPath();
      g.arc(cx, cy, rOut, a0, a1, false);
      g.arc(cx, cy, rIn, a1, a0, true);
      g.closePath();
      g.fillStyle = `rgb(${r},${gg},${b})`;
      g.fill();
    }
  },

  // Saturation/value square for the current hue: x = saturation, y = value.
  _paintSV() {
    const st = this._state; if (!st) return;
    const cv = this._el.querySelector(".cpk-sv");
    const { x, y, side } = this._svRect();
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(side * dpr); cv.height = Math.round(side * dpr);
    cv.style.width = `${side}px`; cv.style.height = `${side}px`;
    cv.style.left = `${x}px`; cv.style.top = `${y}px`;
    const g = cv.getContext("2d");
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    // Pure hue, then white (saturation) and black (value) ramps — the same
    // construction Photoshop's SV box uses, and it matches hsvToRgb exactly
    // at the corners.
    const [hr, hg, hb] = hsvToRgb(st.h, 1, 1);
    g.fillStyle = `rgb(${hr},${hg},${hb})`;
    g.fillRect(0, 0, side, side);
    const gw = g.createLinearGradient(0, 0, side, 0);
    gw.addColorStop(0, "rgba(255,255,255,1)");
    gw.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = gw; g.fillRect(0, 0, side, side);
    const gb = g.createLinearGradient(0, 0, 0, side);
    gb.addColorStop(0, "rgba(0,0,0,0)");
    gb.addColorStop(1, "rgba(0,0,0,1)");
    g.fillStyle = gb; g.fillRect(0, 0, side, side);
  },

  // Moves the two knobs + refreshes preview/hex/ARIA from the draft.
  _syncIndicators(skipHexField) {
    const st = this._state; if (!st) return;
    const el = this._el, size = this.SIZE;
    const rMid = size / 2 - this.RING / 2;
    const a = st.h * Math.PI / 180;
    const hk = el.querySelector(".cpk-hue-knob");
    hk.style.left = `${size / 2 + rMid * Math.cos(a)}px`;
    hk.style.top  = `${size / 2 + rMid * Math.sin(a)}px`;
    hk.style.background = rgbToHex(...hsvToRgb(st.h, 1, 1));
    hk.setAttribute("aria-valuenow", String(Math.round(st.h)));
    hk.setAttribute("aria-valuetext", `${Math.round(st.h)} degrees`);

    const { x, y, side } = this._svRect();
    const sk = el.querySelector(".cpk-sv-knob");
    sk.style.left = `${x + st.s * side}px`;
    sk.style.top  = `${y + (1 - st.v) * side}px`;
    const hex = rgbToHex(...hsvToRgb(st.h, st.s, st.v));
    sk.style.background = hex;
    sk.setAttribute("aria-valuenow", String(Math.round(st.s * 100)));
    sk.setAttribute("aria-valuetext",
      `saturation ${Math.round(st.s * 100)}%, brightness ${Math.round(st.v * 100)}%`);

    el.querySelector(".cpk-sw-new").style.background = hex;
    el.querySelector(".cpk-sw-new").setAttribute("aria-label", `Proposed color ${hex}`);
    if (!skipHexField) {
      const f = el.querySelector(".cpk-hex");
      if (document.activeElement !== f) f.value = hex;
      st.hexValid = true;
      f.setAttribute("aria-invalid", "false");
      el.querySelector(".cpk-err").textContent = "";
    }
    el.querySelector(".cpk-apply").disabled = !st.hexValid;
  },

  // -----------------------------------------------------------------------
  // Interaction
  // -----------------------------------------------------------------------
  // Pointer events cover mouse, pen and touch in one path; setPointerCapture
  // keeps a drag alive when it leaves the canvas.
  _dragify(el, onMove) {
    const move = (e) => { onMove(e); e.preventDefault(); };
    el.addEventListener("pointerdown", (e) => {
      if (!this._open) return;
      el.setPointerCapture?.(e.pointerId);
      move(e);
      const up = () => {
        el.removeEventListener("pointermove", move);
        el.removeEventListener("pointerup", up);
        el.removeEventListener("pointercancel", up);
      };
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerup", up);
      el.addEventListener("pointercancel", up);
    });
    el.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false });
  },

  _wireWheel() {
    const wrap = this._el.querySelector(".cpk-wheel-wrap");
    const wheel = this._el.querySelector(".cpk-wheel");
    // Hue from the pointer angle about the center — radius is ignored, so a
    // drag that wanders off the ring still tracks hue smoothly.
    const setFromEvent = (e) => {
      const st = this._state; if (!st) return;
      const r = wrap.getBoundingClientRect();
      const dx = e.clientX - (r.left + this.SIZE / 2);
      const dy = e.clientY - (r.top + this.SIZE / 2);
      let deg = Math.atan2(dy, dx) * 180 / Math.PI;
      if (deg < 0) deg += 360;
      st.h = deg;
      this._paintSV();
      this._syncIndicators();
    };
    this._dragify(wheel, setFromEvent);
    const knob = this._el.querySelector(".cpk-hue-knob");
    this._dragify(knob, setFromEvent);
    knob.addEventListener("keydown", (e) => {
      const st = this._state; if (!st) return;
      const step = e.shiftKey ? 10 : 1;
      let d = 0;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") d = step;
      else if (e.key === "ArrowLeft" || e.key === "ArrowDown") d = -step;
      else if (e.key === "Home") { st.h = 0; }
      else if (e.key === "End") { st.h = 359; }
      else return;
      e.preventDefault(); e.stopPropagation();
      if (d) st.h = ((st.h + d) % 360 + 360) % 360;
      this._paintSV();
      this._syncIndicators();
    });
  },

  _wireSV() {
    const sv = this._el.querySelector(".cpk-sv");
    const setFromEvent = (e) => {
      const st = this._state; if (!st) return;
      const { side } = this._svRect();
      const r = sv.getBoundingClientRect();
      st.s = Math.max(0, Math.min(1, (e.clientX - r.left) / side));
      st.v = Math.max(0, Math.min(1, 1 - (e.clientY - r.top) / side));
      this._syncIndicators();
    };
    this._dragify(sv, setFromEvent);
    const knob = this._el.querySelector(".cpk-sv-knob");
    this._dragify(knob, setFromEvent);
    knob.addEventListener("keydown", (e) => {
      const st = this._state; if (!st) return;
      const step = e.shiftKey ? 0.1 : 0.01;
      let ds = 0, dv = 0;
      if (e.key === "ArrowRight") ds = step;
      else if (e.key === "ArrowLeft") ds = -step;
      else if (e.key === "ArrowUp") dv = step;
      else if (e.key === "ArrowDown") dv = -step;
      else return;
      e.preventDefault(); e.stopPropagation();
      st.s = Math.max(0, Math.min(1, st.s + ds));
      st.v = Math.max(0, Math.min(1, st.v + dv));
      this._syncIndicators();
    });
  },

  // Typing a hex drives the wheel/square; an invalid value blocks Apply but
  // is otherwise harmless (the draft h/s/v simply doesn't move).
  _wireHex(input) {
    input.addEventListener("input", () => {
      const st = this._state; if (!st) return;
      const norm = normalizeHex(input.value);
      const err = this._el.querySelector(".cpk-err");
      if (!norm) {
        st.hexValid = false;
        input.setAttribute("aria-invalid", "true");
        err.textContent = "Enter a 3- or 6-digit hex color, e.g. #4a90d9";
        this._el.querySelector(".cpk-apply").disabled = true;
        return;
      }
      st.hexValid = true;
      input.setAttribute("aria-invalid", "false");
      err.textContent = "";
      const [h, s, v] = rgbToHsv(...hexToRgb(norm));
      // Keep the existing hue when the typed color is achromatic — rgbToHsv
      // reports h=0 for grays, which would otherwise snap the wheel to red.
      if (s > 0) st.h = h;
      st.s = s; st.v = v;
      this._paintSV();
      this._syncIndicators(true);   // don't fight the user's caret
    });
  },
};
