// PointillViz — PARAM_HELP: the one "?" for what a parameter means.
//
// The rule, app-wide: a parameter shows a short label, and its description is
// read only through a small round "?" beside that label — never as a line of
// text under the control. Every panel, dock, dialog, tool form and wizard step
// builds its "?" here, so they all look and behave the same:
//
//   * a click or a tap on the "?" — or Enter / Space, since it is a real
//     <button> — opens the description; the same "?" again closes it;
//   * Escape, a press anywhere else, or focus moving on closes it (Escape
//     returns focus to the "?" and goes no further, so it never also closes
//     the panel or the dialog around it);
//   * one popover at a time, PORTALED to <body> and positioned fixed, so no
//     overflow:hidden panel, scrolling dock or modal can clip it; it is placed
//     below the "?" (above when there is no room) and kept on screen;
//   * it follows its "?" while open (the panel scrolls, is dragged, resizes or
//     re-renders), and closes when the "?" goes away or scrolls out of view. A
//     "?" with an id is found again after a re-render of its panel.
//
// The markup carries the text, so a template literal and a DOM builder both
// make one, and nothing needs wiring per panel:
//
//   PARAM_HELP.html("Neighbours (k)", "How many nearest cells…")   -> string
//   PARAM_HELP.button("Neighbours (k)", "How many nearest cells…") -> <button>
//
//   <button type="button" class="pv-help" data-help="How many nearest cells…"
//           aria-label="About Neighbours (k)" aria-expanded="false"
//           aria-controls="pv-help-pop">?</button>
//
// The description is plain text (never markup): a "\n" in it is a line break.
// While open, the "?" is aria-expanded="true" and aria-describedby the popover.
(function () {
  "use strict";

  const POP_ID = "pv-help-pop";
  const MAX_W = 300;     // px; the popover's widest line
  const MARGIN = 8;      // px kept clear of the viewport edge
  const GAP = 6;         // px between the "?" and the popover

  const hasDom = () => typeof document !== "undefined" && typeof document.createElement === "function";

  function escAttr(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  // Runs of spaces collapse and each line is trimmed; a "\n" the author wrote
  // stays a line break (white-space: pre-line in the popover).
  function clean(text) {
    return String(text == null ? "" : text).split("\n")
      .map(l => l.replace(/\s+/g, " ").trim()).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  const state = {
    btn: null,           // the "?" whose description is open
    pop: null,           // the one popover element (created on first use)
    clips: [],           // the "?"'s scrolling / clipping ancestors, found on open
    raf: 0,
    last: "",            // the anchor box the popover was last placed against
  };

  function ensurePop() {
    if (state.pop && state.pop.isConnected) return state.pop;
    let pop = document.getElementById(POP_ID);
    if (!pop) {
      pop = document.createElement("div");
      pop.id = POP_ID;
      pop.className = "pv-help-pop";
      pop.setAttribute("role", "tooltip");
      pop.hidden = true;
      const text = document.createElement("div");
      text.className = "pv-help-pop-text";
      pop.appendChild(text);
      document.body.appendChild(pop);
    }
    state.pop = pop;
    return pop;
  }
  const popText = () => state.pop.querySelector(".pv-help-pop-text") || state.pop;

  // Every ancestor that can hide part of the "?" (overflow other than
  // visible): the popover closes once the "?" has scrolled out of one of them.
  function clippingAncestors(btn) {
    const out = [];
    for (let p = btn.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const cs = getComputedStyle(p);
      if (cs.overflowX !== "visible" || cs.overflowY !== "visible") out.push(p);
    }
    return out;
  }

  function anchorVisible(btn, r) {
    if (!btn.isConnected || !btn.getClientRects().length) return false;      // removed, or display:none
    if (r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) return false;
    const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
    for (const c of state.clips) {
      if (!c.isConnected) continue;
      const cr = c.getBoundingClientRect();
      if (cx < cr.left || cx > cr.right || cy < cr.top || cy > cr.bottom) return false;
    }
    return true;
  }

  // Below the "?" when it fits, otherwise above when that fits, otherwise on
  // the roomier side; centred on the "?" and clamped to the viewport. The
  // arrow keeps pointing at the "?" however far the box had to move.
  function place() {
    const btn = state.btn, pop = state.pop;
    if (!btn || !pop) return;
    const r = btn.getBoundingClientRect();
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    pop.style.maxWidth = `${Math.max(120, Math.min(MAX_W, vw - 2 * MARGIN))}px`;
    pop.style.left = "0px";
    pop.style.top = "0px";
    const pw = pop.offsetWidth, ph = pop.offsetHeight;
    const below = vh - MARGIN - (r.bottom + GAP), above = (r.top - GAP) - MARGIN;
    const side = ph <= below || below >= above ? "below" : "above";
    let top = side === "below" ? r.bottom + GAP : r.top - GAP - ph;
    top = Math.max(MARGIN, Math.min(vh - MARGIN - ph, top));
    const cx = r.left + r.width / 2;
    const left = Math.max(MARGIN, Math.min(vw - MARGIN - pw, cx - pw / 2));
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
    pop.dataset.side = side;
    pop.style.setProperty("--pv-help-arrow-x", `${Math.round(Math.max(10, Math.min(pw - 10, cx - left)))}px`);
    state.last = `${r.left},${r.top},${r.width},${r.height},${vw},${vh}`;
  }

  // While open, once a frame: follow the "?" (a scroll, a drag, a resize, a
  // re-render), and close when it is gone or out of view. Costs one box read
  // a frame, and only while a description is open.
  function watch() {
    state.raf = 0;
    let btn = state.btn;
    if (!btn) return;
    if (!btn.isConnected) {
      // Re-rendered: a "?" with the same id is the same parameter.
      const again = btn.id ? document.getElementById(btn.id) : null;
      if (again && again !== btn && again.classList.contains("pv-help")) {
        adopt(again);
        btn = again;
      } else { close(); return; }
    }
    const r = btn.getBoundingClientRect();
    if (!anchorVisible(btn, r)) { close(); return; }
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    if (`${r.left},${r.top},${r.width},${r.height},${vw},${vh}` !== state.last) place();
    state.raf = requestAnimationFrame(watch);
  }

  function setOpenAttrs(btn, on) {
    btn.setAttribute("aria-expanded", String(on));
    const ids = (btn.getAttribute("aria-describedby") || "").split(/\s+/).filter(x => x && x !== POP_ID);
    if (on) ids.push(POP_ID);
    if (ids.length) btn.setAttribute("aria-describedby", ids.join(" "));
    else btn.removeAttribute("aria-describedby");
  }

  function adopt(btn) {
    if (state.btn && state.btn !== btn) setOpenAttrs(state.btn, false);
    state.btn = btn;
    setOpenAttrs(btn, true);
    state.clips = clippingAncestors(btn);
    popText().textContent = clean(btn.getAttribute("data-help"));
    place();
  }

  function open(btn) {
    if (!hasDom() || !btn || !btn.isConnected) return false;
    if (state.btn && state.btn !== btn) close();
    const pop = ensurePop();
    pop.hidden = false;
    adopt(btn);
    if (!state.raf) state.raf = requestAnimationFrame(watch);
    return true;
  }

  // `focus`: hand focus back to the "?" (Escape, or a click in the popover).
  function close(opts) {
    const btn = state.btn;
    if (state.raf) { cancelAnimationFrame(state.raf); state.raf = 0; }
    state.btn = null;
    state.clips = [];
    state.last = "";
    if (state.pop) { state.pop.hidden = true; popText().textContent = ""; }
    if (!btn) return false;
    setOpenAttrs(btn, false);
    if (opts && opts.focus && btn.isConnected) { try { btn.focus(); } catch (_) {} }
    return true;
  }

  function wire() {
    // Capture, so a "?" inside a card, a <summary>, a <label> or a header
    // that reacts to clicks does only this: open or close its description.
    document.addEventListener("click", (e) => {
      const t = e.target;
      const btn = t && t.closest ? t.closest(".pv-help") : null;
      if (btn) {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled) return;
        if (state.btn === btn) close(); else open(btn);
        return;
      }
      // A click on the text itself puts it away — unless it was a drag to
      // select some of it.
      if (state.btn && state.pop && state.pop.contains(t)) {
        const sel = typeof getSelection === "function" ? getSelection() : null;
        if (!sel || sel.isCollapsed) close({ focus: true });
      }
    }, true);
    document.addEventListener("pointerdown", (e) => {
      if (!state.btn) return;
      const t = e.target;
      if (state.btn.contains(t) || (state.pop && state.pop.contains(t))) return;
      close();
    }, true);
    document.addEventListener("focusin", (e) => {
      if (!state.btn) return;
      const t = e.target;
      if (t === state.btn || (state.pop && state.pop.contains(t))) return;
      close();
    }, true);
    // Window, capture: ahead of every Escape the app answers itself, so the
    // one press only puts the description away.
    window.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !state.btn) return;
      e.preventDefault();
      e.stopPropagation();
      close({ focus: true });
    }, true);
  }

  const PARAM_HELP = {
    POP_ID,

    // The "?" as markup. `about` names the parameter (its accessible name is
    // "About <about>"), `text` is the description. opts.id gives the "?" an id
    // so an open description survives its panel re-rendering; opts.cls adds
    // classes. Nothing at all for an empty description.
    html(about, text, opts) {
      const t = clean(text);
      if (!t) return "";
      const o = opts || {};
      const name = clean(about).replace(/\n/g, " ");
      return `<button type="button" class="pv-help${o.cls ? ` ${escAttr(o.cls)}` : ""}"`
        + `${o.id ? ` id="${escAttr(o.id)}"` : ""} data-help="${escAttr(t)}"`
        + ` aria-label="${escAttr(name ? `About ${name}` : "About this setting")}"`
        + ` aria-expanded="false" aria-controls="${POP_ID}">?</button>`;
    },

    // The same "?" as an element, for panels built node by node. Null for an
    // empty description.
    button(about, text, opts) {
      const t = clean(text);
      if (!hasDom() || !t) return null;
      const o = opts || {};
      const name = clean(about).replace(/\n/g, " ");
      const b = document.createElement("button");
      b.type = "button";
      b.className = `pv-help${o.cls ? ` ${o.cls}` : ""}`;
      if (o.id) b.id = o.id;
      b.setAttribute("data-help", t);
      b.setAttribute("aria-label", name ? `About ${name}` : "About this setting");
      b.setAttribute("aria-expanded", "false");
      b.setAttribute("aria-controls", POP_ID);
      b.textContent = "?";
      return b;
    },

    // Swap a "?"'s description in place (e.g. it depends on a mode); an open
    // popover shows the new text at once.
    set(btn, text) {
      if (!btn) return;
      btn.setAttribute("data-help", clean(text));
      if (state.btn === btn && state.pop) { popText().textContent = clean(text); place(); }
    },

    open(btn) { return open(btn); },
    close(opts) { return close(opts); },
    isOpen() { return !!state.btn; },
    current() { return state.btn; },
    _clean: clean,
  };

  // Modules reach it as globalThis.PARAM_HELP, which is window in a page.
  if (typeof window !== "undefined") window.PARAM_HELP = PARAM_HELP;
  if (typeof globalThis !== "undefined") globalThis.PARAM_HELP = PARAM_HELP;
  if (hasDom() && typeof document.addEventListener === "function" && typeof window !== "undefined"
      && typeof window.addEventListener === "function") wire();
})();
