// PointillViz — PVPlayer: play / speed / scrub for a replay (the Depth replay).
//
// A player owns TIME and nothing else: which position is current, whether it
// is advancing, and how fast. The caller draws the true state for every
// position it is handed through onSeek(index, cause); nothing is interpolated
// between positions.
//
// Playing, position = start + floor(elapsed · rate): a slow frame skips
// positions instead of stretching the sweep, and onSeek runs once per position
// actually reached. The end pauses; play at the end starts from the top.
//
// A scrub pauses playback, and input events are coalesced to one onSeek per
// animation frame. Space plays / pauses anywhere in the player, and a panel
// hosting it forwards its own Space through handleKey(e). The scrubber is a
// native range input, so arrows, Page Up/Down, Home and End step it. The
// readout names what it counts: `label` sits above the formatted position.
(function () {
  "use strict";

  // ---- pure helpers (exported on PVPlayer._lib for the tests) --------------
  function clampIndex(i, count) {
    const n = Math.max(1, count | 0);
    const v = Math.round(+i);
    return Number.isFinite(v) ? Math.max(0, Math.min(n - 1, v)) : 0;
  }

  // The position reached `elapsedMs` after starting at i0.
  function timeIndex(i0, elapsedMs, rate, count) {
    const steps = Math.floor(Math.max(0, elapsedMs) * Math.max(0, rate) / 1000);
    return clampIndex(i0 + steps, count);
  }

  const DEFAULT_SPEEDS = [
    { value: 0.5, label: "½×" }, { value: 1, label: "1×" },
    { value: 2, label: "2×" }, { value: 4, label: "4×" },
  ];

  function hasDom() { return typeof document !== "undefined" && typeof document.createElement === "function"; }

  class Player {
    constructor(opts) {
      const o = Object.assign({
        host: null,
        count: 2,
        index: 0,
        speeds: DEFAULT_SPEEDS,
        speed: 1,
        rate: (s) => s,               // positions per second at speed s
        label: "Position",
        format: (i) => String(i + 1),
        onSeek: null,                 // (index, cause) => void
        now: () => (typeof performance !== "undefined" ? performance.now() : Date.now()),
        raf: (typeof requestAnimationFrame === "function") ? (f) => requestAnimationFrame(f) : (f) => setTimeout(() => f(Date.now()), 16),
        caf: (typeof cancelAnimationFrame === "function") ? (h) => cancelAnimationFrame(h) : (h) => clearTimeout(h),
      }, opts || {});
      this.o = o;
      this.count = Math.max(1, o.count | 0);
      this.index = clampIndex(o.index, this.count);
      this.speeds = (o.speeds && o.speeds.length) ? o.speeds : DEFAULT_SPEEDS;
      this.speed = this.speeds.some(s => s.value === o.speed) ? o.speed : this.speeds[0].value;
      this.playing = false;
      this._tok = 0;                  // bumps on every play/pause: a stale frame lands nowhere
      this._raf = 0;
      this._t0 = 0; this._i0 = 0;     // the clock
      this._scrubPending = null;
      this._scrubRaf = 0;
      this.el = null;
      if (o.host && hasDom()) this._build(o.host);
      this._syncDom();
    }

    // ---- public API --------------------------------------------------------
    isPlaying() { return this.playing; }

    play() {
      if (this.playing || this.count < 2) return;
      this.playing = true;
      const tok = ++this._tok;
      if (this.index >= this.count - 1) this._set(0, "play");
      this._t0 = this.o.now();
      this._i0 = this.index;
      this._raf = this.o.raf(() => this._tick(tok));
      this._syncDom();
    }

    pause() {
      if (!this.playing) return;
      this.playing = false;
      this._tok++;
      if (this._raf) { this.o.caf(this._raf); this._raf = 0; }
      this._syncDom();
    }

    toggle() { if (this.playing) this.pause(); else this.play(); }

    // A user- or caller-initiated jump: pauses playback (the user took control).
    seek(i, cause) {
      if (this.playing) this.pause();
      this._set(clampIndex(i, this.count), cause || "api");
    }

    // Show a position without asking the caller to draw it (it already does).
    setIndex(i) {
      this.index = clampIndex(i, this.count);
      this._syncDom();
    }

    setCount(n) {
      this.count = Math.max(1, n | 0);
      this.index = clampIndex(this.index, this.count);
      if (this.count < 2) this.pause();
      this._syncDom();
    }

    setSpeed(v) {
      if (!this.speeds.some(s => s.value === v) || v === this.speed) return;
      this.speed = v;
      // Re-base the clock on where the sweep is now: a speed change never jumps.
      if (this.playing) { this._t0 = this.o.now(); this._i0 = this.index; }
      this._syncDom();
    }

    // Space anywhere in a hosting panel. Returns true when it acted, so the
    // caller can preventDefault. Buttons, selects and text fields keep theirs.
    handleKey(e) {
      if (!e || (e.key !== " " && e.key !== "Spacebar")) return false;
      // Already answered further in (the player's own listener runs before a
      // hosting panel's): one press, one toggle.
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return false;
      const t = e.target;
      const tag = t && t.tagName ? String(t.tagName).toUpperCase() : "";
      if (tag === "BUTTON" || tag === "SELECT" || tag === "TEXTAREA" || (t && t.isContentEditable)) return false;
      if (tag === "INPUT" && String(t.type || "").toLowerCase() !== "range") return false;
      this.toggle();
      return true;
    }

    destroy() {
      this.pause();
      if (this._scrubRaf) { this.o.caf(this._scrubRaf); this._scrubRaf = 0; }
      if (this.el && this.el.parentNode) this.el.parentNode.removeChild(this.el);
      this.el = null;
    }

    // ---- internals ---------------------------------------------------------
    _set(i, cause) {
      this.index = i;
      this._syncDom();
      if (typeof this.o.onSeek !== "function") return;
      try { this.o.onSeek(i, cause); } catch (e) { console.warn(e); }
    }

    // One rAF per frame; onSeek only when the position changed.
    _tick(tok) {
      this._raf = 0;
      if (tok !== this._tok || !this.playing) return;
      const i = timeIndex(this._i0, this.o.now() - this._t0, this.o.rate(this.speed), this.count);
      if (i !== this.index) this._set(i, "play");
      if (tok !== this._tok || !this.playing) return;   // onSeek may have paused us
      if (i >= this.count - 1) { this.pause(); return; }
      this._raf = this.o.raf(() => this._tick(tok));
    }

    // ---- DOM ---------------------------------------------------------------
    _build(host) {
      const root = document.createElement("div");
      root.className = "pvp";
      root.setAttribute("role", "group");
      root.setAttribute("aria-label", `${this.o.label} player`);
      root.innerHTML = `
        <button type="button" class="pvp-play" aria-label="Play" title="Play (Space)">
          <span class="material-symbols-outlined" aria-hidden="true">play_arrow</span>
        </button>
        <div class="pvp-speed" role="radiogroup" aria-label="Speed">
          ${this.speeds.map(s => `<button type="button" class="pvp-speed-btn" role="radio" aria-checked="false" data-v="${s.value}" title="${s.title || `${s.label} speed`}">${s.label}</button>`).join("")}
        </div>
        <input type="range" class="pvp-scrub" min="0" step="1" aria-label="${this.o.label}">
        <div class="pvp-readout"><span class="pvp-label">${this.o.label}</span><output class="pvp-read"></output></div>`;
      host.appendChild(root);
      this.el = root;
      root.querySelector(".pvp-play").onclick = () => this.toggle();
      const btns = [...root.querySelectorAll(".pvp-speed-btn")];
      btns.forEach((b, k) => {
        b.onclick = () => this.setSpeed(+b.dataset.v);
        b.onkeydown = (e) => {
          if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
          e.preventDefault();
          const nb = btns[(k + (e.key === "ArrowRight" ? 1 : btns.length - 1)) % btns.length];
          nb.focus(); nb.click();
        };
      });
      const scrub = root.querySelector(".pvp-scrub");
      // A scrub pauses at the first touch, not at the first value change: a
      // press that does not move must still stop playback.
      scrub.addEventListener("pointerdown", () => { if (this.playing) this.pause(); });
      scrub.addEventListener("input", () => {
        if (this.playing) this.pause();
        this._scrubPending = clampIndex(+scrub.value, this.count);
        if (this._scrubRaf) return;
        this._scrubRaf = this.o.raf(() => {
          this._scrubRaf = 0;
          const i = this._scrubPending;
          this._scrubPending = null;
          if (i != null) this._set(i, "scrub");
        });
      });
      root.addEventListener("keydown", (e) => { if (this.handleKey(e)) e.preventDefault(); });
    }

    _syncDom() {
      const root = this.el;
      if (!root) return;
      const play = root.querySelector(".pvp-play");
      if (play) {
        play.setAttribute("aria-label", this.playing ? "Pause" : "Play");
        play.title = this.playing ? "Pause (Space)" : "Play (Space)";
        play.setAttribute("aria-pressed", String(this.playing));
        play.classList.toggle("is-playing", this.playing);
        const ic = play.querySelector(".material-symbols-outlined");
        const glyph = this.playing ? "pause" : "play_arrow";
        if (ic && ic.textContent !== glyph) ic.textContent = glyph;
        play.disabled = this.count < 2;
      }
      for (const b of root.querySelectorAll(".pvp-speed-btn")) {
        const on = +b.dataset.v === this.speed;
        b.setAttribute("aria-checked", String(on));
        b.classList.toggle("active", on);
        b.tabIndex = on ? 0 : -1;
      }
      const scrub = root.querySelector(".pvp-scrub");
      const text = this._format(this.index);
      if (scrub) {
        const max = String(Math.max(0, this.count - 1));
        if (scrub.max !== max) scrub.max = max;
        // Never write the value under an active drag: the thumb is the user's.
        if (this._scrubPending == null && +scrub.value !== this.index) scrub.value = String(this.index);
        scrub.setAttribute("aria-valuetext", text);
        scrub.disabled = this.count < 2;
      }
      const read = root.querySelector(".pvp-read");
      if (read && read.textContent !== text) read.textContent = text;
    }

    _format(i) {
      try { return String(this.o.format(i)); } catch (e) { return String(i + 1); }
    }
  }

  const PVPlayer = {
    create(opts) { return new Player(opts); },
    _lib: { clampIndex, timeIndex, Player },
  };

  if (typeof window !== "undefined") window.PVPlayer = PVPlayer;
  else if (typeof globalThis !== "undefined") globalThis.PVPlayer = PVPlayer;
})();
