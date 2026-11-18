"use strict";

// DOMCAPTURE.capture() — rasterize a live DOM subtree (plus explicitly
// supplied canvas overrides) into a same-size off-screen <canvas>.
//
// WHY html2canvas: a from-scratch technique with no third-party code —
// clone the subtree, swap live <canvas> content in as data-URI <img>s,
// serialize the clone into an SVG <foreignObject>, and draw that as an <img>
// onto a canvas — fails at the last step: ANY canvas that has had a
// foreignObject-based SVG image drawn onto it is permanently treated as
// tainted by Chromium/WebKit — getImageData()/toDataURL()/toBlob() all throw
// — REGARDLESS of whether the foreignObject's content was same-origin,
// cross-origin, or empty of any external reference whatsoever. This is a
// long-standing, documented platform security behavior, and there is no
// same-origin-only workaround for it (createImageBitmap() on the same blob
// fails even earlier — it cannot decode a foreignObject SVG at all).
//
// html2canvas (vendored at frontend/vendor/html2canvas/, MIT, version
// pinned — see NOTICE.md there) sidesteps this because it does NOT use
// foreignObject: with its default `foreignObjectRendering: false`, it walks
// the DOM itself and paints each element's resolved background/border/
// shadow/text onto its OWN internal canvas via ordinary 2D drawing calls,
// so nothing about its output canvas is ever foreignObject-tainted.
//
// WHAT html2canvas IS DELIBERATELY NOT TRUSTED FOR HERE: html2canvas's
// built-in <canvas>-element handling is used for QC's plain 2D chart
// canvases, which it reproduces correctly (see viewpreview.js) — and NEVER
// for the deck.gl WebGL canvas, whose live pixel content this module always
// captures separately (via SCREENSHOT._captureCanvasTransparent(), the
// SAME primitive frontend/js/screenshot.js itself uses for a canvas-only
// snapshot) and composites on top afterwards. That
// override mechanism (`opts.overrides`) exists for exactly this and can
// cover any other element html2canvas turns out not to reproduce reliably
// without needing a second capture technique.
const DOMCAPTURE = {
  /**
   * @param {HTMLElement} rootEl - element to rasterize (its own current
   *   on-screen box, in the CURRENT document — always called from inside
   *   the offscreen capture iframe's own document, never cross-document).
   * @param {{
   *   width:number, height:number, backgroundColor?:string,
   *   overrides?: Array<{element:HTMLElement, dataUrl:string, fillBackground?:string}>
   * }} opts
   *   `overrides` are drawn AFTER html2canvas's own render, at that
   *   element's live on-screen rect (relative to rootEl) — replacing
   *   whatever html2canvas drew there. `fillBackground`, if given, is
   *   filled first (for a canvas — like deck.gl's — whose own pixels carry
   *   real transparency where nothing was drawn).
   * @returns {Promise<HTMLCanvasElement>}
   */
  async capture(rootEl, opts) {
    const { width, height } = opts;
    if (typeof html2canvas !== "function") throw new Error("domcapture: html2canvas is not loaded");
    if (!rootEl || !width || !height) throw new Error("domcapture: missing root/width/height");

    // Capture-specific correction (not a generic DOM renderer): html2canvas
    // 1.4.1 predates the CSS Color 4 `color()` function, and Chrome
    // serializes every color-mix() result — used throughout this app's CSS
    // for accent glows, disabled/hover tints, glass-surface gradients, etc.
    // — as exactly that (`color(srgb r g b / a)`), never as plain rgb().
    // Left alone, html2canvas throws ("unsupported color function 'color'")
    // the instant it meets one. html2canvas reads style information from
    // the LIVE document up front (stripping the offending rules from its
    // internal CLONE afterwards, via `onclone`, has no effect at all) — so
    // the fix has to change what the LIVE document's cascade actually
    // resolves to, not the clone. A temporary
    // override <style> (removed in a `finally` below) is injected with one
    // `!important` rule per (selector, property) pair that resolves through
    // a color-mix(), each holding the plain rgb()/rgba() equivalent — every
    // other declaration on that selector is untouched, and nothing about
    // this is visible: it exists only inside the disposable offscreen
    // capture iframe, never the page a person is looking at.
    const restoreCss = DOMCAPTURE._installColorOverrides(rootEl.ownerDocument);
    let canvas;
    try {
      canvas = await html2canvas(rootEl, {
        width, height, windowWidth: width, windowHeight: height,
        backgroundColor: opts.backgroundColor || null,
        scale: 1, useCORS: false, allowTaint: false, foreignObjectRendering: false,
        logging: false, removeContainer: true,
      });
    } finally {
      restoreCss();
    }

    const overrides = opts.overrides || [];
    if (overrides.length) {
      const ctx = canvas.getContext("2d");
      const rootRect = rootEl.getBoundingClientRect();
      for (const ov of overrides) {
        if (!ov.element || !ov.dataUrl) continue;
        const r = ov.element.getBoundingClientRect();
        const x = r.left - rootRect.left, y = r.top - rootRect.top;
        const w = r.width, h = r.height;
        if (w <= 0 || h <= 0) continue;
        if (ov.fillBackground) { ctx.fillStyle = ov.fillBackground; ctx.fillRect(x, y, w, h); }
        try {
          const img = await DOMCAPTURE._loadImage(ov.dataUrl);
          ctx.drawImage(img, x, y, w, h);
        } catch (e) {
          console.error("[domcapture] override draw failed", e);   // non-fatal — html2canvas's own render stays underneath
        }
      }
    }
    return canvas;
  },

  // `color(srgb R G B [/ A])` uses 0-1 floats in the SAME gamma-encoded sRGB
  // space as rgb()'s 0-255 integers (the CSS Color 4 "srgb" predefined color
  // space) — this is a direct, lossless-enough-for-a-preview conversion, not
  // an approximation. Colors using any OTHER color() space (display-p3 etc.)
  // do not occur anywhere in this app's own CSS, so they are intentionally
  // left unhandled — they would make html2canvas throw the same error,
  // surfacing loudly rather than silently mis-coloring.
  _COLOR_FN_RE: /color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/g,
  _sanitizeColorValue(str) {
    return str.replace(DOMCAPTURE._COLOR_FN_RE, (m, r, g, b, a) => {
      const R = Math.round(parseFloat(r) * 255), G = Math.round(parseFloat(g) * 255), B = Math.round(parseFloat(b) * 255);
      const A = a !== undefined ? parseFloat(a) : 1;
      return A < 1 ? `rgba(${R}, ${G}, ${B}, ${A})` : `rgb(${R}, ${G}, ${B})`;
    });
  },
  // kebab-case (getComputedStyle().getPropertyValue() form) — the practical
  // set of properties that can ever legally hold a <color>/gradient in this
  // app's CSS. box-shadow can carry several colors at once (multi-layer
  // shadows); _sanitizeColorValue's regex is global, so all of them are
  // caught in one pass.
  _COLOR_PROPS: [
    "background-color", "background-image", "border-top-color", "border-right-color",
    "border-bottom-color", "border-left-color", "box-shadow", "color", "outline-color",
  ],
  // Scans every accessible (same-origin) stylesheet rule in `doc` and
  // resolves EVERY declaration through a throwaway probe element to see
  // what it actually computes to. This is deliberately NOT pre-filtered to
  // declarations whose own text literally contains "color-mix(" — this
  // app's CSS mostly assigns color-mix() to a --custom-property ONCE
  // (tokens.css) and everything else consumes it via var(--that-name), so
  // the consuming rule's own authored text never contains the substring
  // "color-mix(" at all, only "var(--…)"; resolving through the probe
  // (which inherits the real custom-property cascade, since it is appended
  // into the real document) is what actually follows that indirection,
  // exactly the same way the browser's own real rendering does. For each
  // declaration that resolves to a `color(...)` (the CSS Color 4 syntax
  // Chrome serializes every color-mix() result as, which is what
  // html2canvas 1.4.1 cannot parse), sanitizes it to plain rgb()/rgba() and
  // re-declares the SAME selector + property with `!important` so it wins
  // regardless of the original rule's own specificity — this also
  // transparently covers ::before/::after (their selector text already
  // carries the pseudo) without any separate pseudo-element handling.
  //
  // Returns a zero-argument `restore()` that removes the injected <style>.
  _installColorOverrides(doc) {
    const probe = doc.createElement("span");
    probe.style.cssText = "position:absolute; visibility:hidden; pointer-events:none;";
    (doc.body || doc.documentElement).appendChild(probe);

    let css = "";
    const visitRule = (rule) => {
      // @media/@supports/@layer nest their own rule LIST — recurse into it
      // rather than skipping, or a color-mix() only used inside e.g. a
      // prefers-reduced-motion block would silently go unfixed. NOT just
      // `if (rule.cssRules)`: with CSS Nesting support, an ordinary
      // CSSStyleRule ALSO carries a `cssRules` property — an EMPTY
      // CSSRuleList when the rule uses no nested selectors (which is true
      // of every plain rule in this app's CSS), and an empty list object is
      // still truthy. That would silently make EVERY plain style rule look
      // like a container and `return` before ever reaching its own `.style`
      // below. A rule can legitimately have BOTH its own declarations and real
      // nested rules, so this does not early-return after recursing.
      if (rule.cssRules && rule.cssRules.length) {
        for (const inner of Array.from(rule.cssRules)) visitRule(inner);
      }
      if (!rule.style || !rule.selectorText || !rule.style.cssText) return;   // @font-face and similar non-style rules
      // Apply the WHOLE declaration block at once, exactly as authored
      // (rather than re-setting one longhand at a time from the RULE's own
      // `.style.getPropertyValue(longhand)`): for a longhand the browser
      // decomposed from a gradient-bearing shorthand — e.g. `background:
      // linear-gradient(...)` decomposing into `background-image` —
      // `rule.style.item()` DOES list that longhand's name, but
      // `rule.style.getPropertyValue()` for it returns an empty string at
      // the RULE level (a CSSOM quirk, not present for the SAME property read
      // off a live element's inline style or off getComputedStyle). Setting
      // the whole block via cssText sidesteps that quirk entirely; only the
      // READ side (getComputedStyle, reliable per-longhand) is trusted for
      // the actual color values below.
      probe.style.cssText = "";
      probe.style.cssText = rule.style.cssText;
      let decls = "";
      for (const prop of DOMCAPTURE._COLOR_PROPS) {
        const resolved = getComputedStyle(probe).getPropertyValue(prop);
        if (resolved && resolved.indexOf("color(") !== -1) {
          decls += `${prop}: ${DOMCAPTURE._sanitizeColorValue(resolved)} !important; `;
        }
      }
      if (decls) css += `${rule.selectorText} { ${decls} }\n`;
    };
    for (const sheet of Array.from(doc.styleSheets)) {
      let rules;
      try { rules = sheet.cssRules; } catch (e) { continue; }   // cross-origin sheet — see domcapture's own doc comment
      for (const rule of Array.from(rules)) visitRule(rule);
    }
    probe.remove();

    if (!css) return () => {};
    const styleEl = doc.createElement("style");
    styleEl.setAttribute("data-pv-capture-override", "1");
    styleEl.textContent = css;
    (doc.head || doc.documentElement).appendChild(styleEl);
    return () => styleEl.remove();
  },

  _loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("domcapture: override image failed to load"));
      img.src = src;
    });
  },
};
