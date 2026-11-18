// PointillViz — schematic previews for the Tools-tab launcher cards.
//
// Each launcher card has an 86x64 preview box. This module fills it with a
// small, DECORATIVE diagram of what the tool produces.
//
// Rules these previews follow:
//   * Schematic, never data-driven. Every shape comes from a fixed literal or
//     a seeded PRNG, so a preview NEVER implies anything about the loaded
//     dataset and never changes between renders.
//   * Colours are pulled from the REAL tool's own colour source at render
//     time — viridis/icefire/paletteForN from colors.js, SECTOR_PALETTE and
//     A_VS_OUTLINE_COLOR from gradient.js, VOLCANO_COLORS from compare.js,
//     VIOLIN_NEUTRALS from violin.js. If one of those palettes changes, the
//     matching preview follows automatically. There is deliberately NO
//     preview-specific palette.
//   * Inline SVG only: no canvas, no listeners, no observers, no tooltips,
//     no axes or dense labels. `pointer-events: none` in CSS keeps the whole
//     card's click/selection behaviour untouched.
//   * Theme-dependent neutrals are emitted as CSS custom properties on the
//     <svg> root and switched by a CSS rule, so a live theme toggle updates
//     them without re-rendering.

const TOOL_PREVIEWS = {
  W: 86,
  H: 64,

  // Deterministic PRNG (LCG). Same seed -> same layout, every render.
  _rand(seed) {
    let s = (seed >>> 0) || 1;
    return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; };
  },
  _rgb(c) { return `rgb(${c[0]},${c[1]},${c[2]})`; },

  _svg(inner, vars) {
    const style = vars ? ` style="${vars}"` : "";
    return `<svg class="tlp" viewBox="0 0 ${this.W} ${this.H}" preserveAspectRatio="xMidYMid meet"` +
           ` focusable="false" aria-hidden="true"${style}>${inner}</svg>`;
  },

  // Fills every empty preview box in a freshly built Tools panel. Safe to call
  // again: it only writes into boxes that are still empty, so a rebuild can
  // never stack two diagrams.
  mount(panel) {
    if (!panel) return;
    panel.querySelectorAll(".tool-launcher-card").forEach(card => {
      const box = card.querySelector(".tool-launcher-preview");
      if (!box || box.firstChild) return;
      const key = [...card.classList]
        .map(c => c.replace(/^tool-launcher-/, ""))
        .find(c => typeof this[c] === "function" && c !== "card");
      if (key) box.innerHTML = this[key]();
    });
  },

  // =========================================================================
  // EXPANDED VARIANTS — labelled drawings for the Tools gallery's detail pane.
  //
  // A card's normal preview is a schematic small enough to read as a mark. In
  // the Tools gallery's detail pane the same plate is four times the area,
  // which is enough room to say what the rows, the columns, the dots and the
  // bars actually mean — so a tool's schematic gets a labelled version of
  // itself. Everything it adds is static and explanatory: no control, no
  // selection, no dataset value, no interaction of any kind.
  //
  // Why a second drawing rather than labels laid over the first: a label has
  // to line up with a row, and the only place that alignment is guaranteed is
  // inside the same coordinate system as the row. So each variant is
  // redrawn once at EXP_W x EXP_H — deliberately EXACTLY twice the normal box,
  // so the aspect ratio is unchanged and the plate is still filled edge to
  // edge — with the matrix inset to leave gutters for the labels.
  //
  // Every colour, ratio and literal below is the one the normal preview or the
  // real tool already uses: viridis() for both heatmaps, paletteForN() for the
  // distribution bars, the 4:8:14 dot ratio and the 10/40/100% stops from
  // markerdotplot.js' own legend, and the same off-diagonal table the small
  // colocalization preview is drawn from. Nothing here computes anything, and
  // the placeholder names are Roman numerals precisely so no preview can ever
  // be mistaken for something read out of the loaded dataset.
  // =========================================================================

  // THE STANDING DUPLICATE-ID CONSTRAINT, recorded here because the optional
  // destination of mountExpanded() below is what puts it at risk.
  //
  // This whole file emits exactly two element ids: rc-view, a clipPath inside
  // the expanded lasso-comparison drawing, and tlp-pw, a linearGradient inside
  // the SMALL pathway-gallery emitter. They belong to disjoint emitter
  // families, so no single card can put both in the document.
  //
  // An expanded variant can be drawn somewhere other than the card it
  // describes, so a tool's small drawing and its own expanded drawing can be
  // in the document at the same time. A new expanded emitter that reuses an
  // id from its own small emitter therefore produces two identical ids, both
  // url(#…) references resolve to whichever came first, and one of the two
  // drawings silently loses its clip or its gradient — no error, no console
  // output.
  // The rule: an expanded emitter must not reuse any id its small counterpart
  // emits. _expRamp() below documents the cheaper habit: it is drawn as abutting
  // slices rather than a <linearGradient> precisely so it needs no id at all.

  EXP_W: 172,
  EXP_H: 128,

  // The three violin centres of expanded.violin(), in viewBox user units.
  // EXPORTED because the gallery's caption row aligns each caption to its own
  // violin by reading them (TOOLS_GALLERY.violinPreview._alignCaptions). One
  // array for the drawing and the captions, so a caption cannot drift off the
  // violin it names. The plate carries exactly this viewBox's aspect ratio
  // (padding-top 74.4186% = 128/172) and the SVG is xMidYMid meet, so it fills
  // the plate without letterboxing and x_user/EXP_W is the on-screen fraction.
  EXP_VIOLIN_CX: [62, 104, 146],

  _expSvg(inner) {
    return `<svg class="tlp tlp-exp" viewBox="0 0 ${this.EXP_W} ${this.EXP_H}"` +
           ` preserveAspectRatio="xMidYMid meet" focusable="false" aria-hidden="true">${inner}</svg>`;
  },

  // A horizontal continuous ramp, drawn as abutting slices rather than a
  // <linearGradient> so it needs no document-unique id and samples exactly the
  // LUT the matrix above it is filled from. The slight overlap hides the
  // hairline seams sub-pixel rounding would otherwise leave between slices.
  _expRamp(lut, x, y, w, h, n) {
    const step = w / n;
    let s = "";
    for (let i = 0; i < n; i++) {
      const t = n === 1 ? 0 : i / (n - 1);
      s += `<rect x="${(x + i * step).toFixed(2)}" y="${y}" width="${(step + 0.4).toFixed(2)}"` +
           ` height="${h}" fill="${this._rgb(lut(t))}"/>`;
    }
    return s;
  },

  // The pointer both explanatory loops draw. Shared so the two animations
  // cannot end up with different hands: `cls` is only the animation hook, the
  // glyph and its styling are one definition. Decorative — the whole plate is
  // pointer-events:none, and nothing here listens for anything.
  _animCursor(cls) {
    return `<g class="${cls}"><path class="tlp-anim-cursor"` +
           ` d="M0 0 L0 9.5 L2.4 7.3 L4.1 11 L5.9 10.1 L4.2 6.6 L7.4 6.3 Z"/></g>`;
  },

  _expText(x, y, cls, anchor, str) {
    return `<text class="${cls}" x="${x}" y="${y}" text-anchor="${anchor}">${str}</text>`;
  },

  // =========================================================================
  // THE SHARED SECTION SPECIMEN — one object, cut once, used by BOTH Section
  // Comparison cards.
  //
  // The whole point of the two loops is that a 3D cut, a 2D section image and
  // one bar/one point are three views of the SAME cells. That only holds if
  // there is literally one cloud, so it is generated here, from a fixed seed,
  // and both cards read it. Same cells, same camera, same three slabs — the
  // two previews differ only in what the cells are coloured by and in which
  // chart the sections end up in.
  //
  // A cell is (u, v, w) inside the unit sphere, stretched onto an ellipsoid:
  //   * u, v are the IN-PLANE coordinates. The 2D section image plots exactly
  //     these, which is what makes it a view of that slab and not a fourth,
  //     unrelated point cloud — the same relationship sections.js's own
  //     thumbnails have to the series (they plot section.px / section.py, the
  //     in-plane projection of the very cells the slab contains).
  //   * w is the SECTION AXIS. A slab is a w-band, so the three cuts are
  //     parallel planes through one object and their order along w is their
  //     order everywhere else: in the cloud, in the strip of images, and on
  //     the chart's x-axis.
  // Cells outside every slab stay in the picture as context, dimmed, so the
  // slabs read as cuts THROUGH something rather than as three floating discs.
  // =========================================================================
  SEC_SLABS: [[-0.80, -0.42], [-0.18, 0.18], [0.42, 0.80]],
  SEC_SHEAR_X: 0.17,
  SEC_SHEAR_Y: 0.60,

  _secSpecimen() {
    if (this._secCache) return this._secCache;
    const rnd = this._rand(20260214);
    const cells = [];
    // Rejection-sampled inside the unit sphere and spaced in 3D, so the points
    // stay countable once projected instead of merging into a mass.
    for (let g = 0; g < 90000 && cells.length < 190; g++) {
      const u = rnd() * 2 - 1, v = rnd() * 2 - 1, w = rnd() * 2 - 1;
      if (u * u + v * v + w * w > 1) continue;
      let ok = true;
      for (const c of cells) {
        if ((c.u - u) ** 2 + (c.v - v) ** 2 + (c.w - w) ** 2 < 0.0125) { ok = false; break; }
      }
      if (!ok) continue;
      const sec = this.SEC_SLABS.findIndex(([lo, hi]) => w >= lo && w < hi);
      cells.push({ u, v, w, sec });
    }
    // Painter's order along the viewing depth, so nearer cells cover farther
    // ones — the same back-to-front rule the small section preview uses.
    cells.sort((a, b) => a.w - b.w);
    this._secCache = cells;
    return cells;
  },

  // The oblique camera. One projection for the cloud and for the slab faces,
  // so a face sits in the cloud rather than beside it.
  _secProject(c, cx, cy, rx, ry) {
    return [
      cx + c.u * rx + c.w * rx * this.SEC_SHEAR_X,
      cy + c.v * ry - c.w * ry * this.SEC_SHEAR_Y,
    ];
  },

  // A cut through an ellipsoid is an ELLIPSE, and its radius shrinks towards
  // the poles — drawing the faces as equal rectangles would make the object
  // read as a box. r(w) = sqrt(1 - w²) is that radius.
  _secFace(k, cx, cy, rx, ry, cls) {
    const [lo, hi] = this.SEC_SLABS[k];
    const w = (lo + hi) / 2;
    const r = Math.sqrt(Math.max(0, 1 - w * w));
    const [x, y] = this._secProject({ u: 0, v: 0, w }, cx, cy, rx, ry);
    return `<ellipse class="${cls}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}"` +
           ` rx="${(rx * r).toFixed(1)}" ry="${(ry * r).toFixed(1)}"/>`;
  },

  // The 2D section image: the slab's own cells, plotted at their in-plane
  // (u, v). Nothing is re-sampled and nothing is re-ordered, so the shape in
  // the panel is the shape of that cut. `fill(cell, i)` is the only thing the
  // two cards do differently here — categorical colours or the continuous
  // ramp — and it is passed in rather than branched on.
  _secPanel(k, x, y, w, h, fill) {
    const [lo, hi] = this.SEC_SLABS[k];
    const wm = (lo + hi) / 2;
    const r = Math.sqrt(Math.max(0, 1 - wm * wm));
    // The panel frames the slab's own ellipse, so a wider cut fills more of
    // its panel than a narrow one — the size difference between the sections
    // survives into the strip instead of being normalised away.
    const rx = (w / 2) * 0.86, ry = (h / 2) * 0.86;
    const cx = x + w / 2, cy = y + h / 2;
    let s = `<rect class="sc-panel-box" x="${x}" y="${y}" width="${w}" height="${h}" rx="1.5"/>`;
    for (const c of this._secSpecimen()) {
      if (c.sec !== k) continue;
      s += `<circle class="sc-2d-cell" cx="${(cx + c.u * rx).toFixed(1)}"` +
           ` cy="${(cy - c.v * ry).toFixed(1)}" r="0.85" fill="${fill(c)}"/>`;
    }
    // The cut's own outline, so the panel is visibly the face seen flat on.
    s += `<ellipse class="sc-panel-rim" cx="${cx}" cy="${cy}"` +
         ` rx="${(rx * r).toFixed(1)}" ry="${(ry * r).toFixed(1)}"/>`;
    return s;
  },

  // Section identity, spelled the same way in every layer of both loops.
  SEC_ROMAN: ["I", "II", "III"],

  expanded: {
    // -------------------------------------------------------------------
    // Distance Gradient — the real Line transect, explained as a loop.
    //
    // What gradient.js actually does in its default "line" mode:
    //   1. the tool is armed and the "Distance gradient" popup opens on the
    //      Line tab (A->B linear transect);
    //   2. the user drags one line, whose ends are drawn as A and B markers;
    //   3. _computeLineProj() projects every cell onto that line —
    //      t = ((c-a)·(b-a)) / |b-a|² — and KEEPS only the cells with
    //      0 <= t <= 1 whose perpendicular distance is within bandHalf,
    //      which is Band% (10 by default) of the line's own length;
    //   4. those t values are binned (Bins, 30), the Metric is taken per bin
    //      (Mean by default, or % expressing), Whittaker-Eilers smoothed and
    //      drawn as a Catmull-Rom curve;
    //   5. the curve goes into #gradient-svg ANCHORED TO THE GEOMETRY, so the
    //      profile stands along the line the user drew rather than in a
    //      separate chart window. That is the tool's whole idea, and it is
    //      what this loop spends its time on;
    //   6. the popup's own "Close" x ends it.
    //
    // Colours are the overlay's: --accent for the line, its endpoint dots and
    // the single-series curve, and the band as an 8% fill with the dashed 40%
    // edge .grad-band-fill describes. A drawn cursor, no state touched, no
    // value computed, and all motion is CSS keyframes on one 12s cycle.
    // -------------------------------------------------------------------
    "distance-gradient"(opts) {
      const rnd = this._rand(20260901);
      const A = [30, 78], B = [150, 42];
      const dx = B[0] - A[0], dy = B[1] - A[1];
      const len = Math.hypot(dx, dy);
      const ux = dx / len, uy = dy / len;      // along the transect
      const nx = -uy, ny = ux;                 // perpendicular
      const BAND = len * 0.10;                 // Band = 10% of the line length
      const at = (t, off) => [
        (A[0] + dx * t + nx * off).toFixed(1),
        (A[1] + dy * t + ny * off).toFixed(1),
      ];
      // One cloud, round points, spaced so they stay countable.
      const cells = [];
      for (let g = 0; g < 40000 && cells.length < 120; g++) {
        const x = 12 + rnd() * 148, y = 24 + rnd() * 74;
        const cx = (x - 86) / 76, cy = (y - 61) / 38;
        if (cx * cx + cy * cy > 1) continue;
        let ok = true;
        for (const c of cells) if ((c[0] - x) ** 2 + (c[1] - y) ** 2 < 36) { ok = false; break; }
        if (ok) cells.push([x, y]);
      }
      // The tool's own membership test, applied to the schematic cloud.
      const inBand = (c) => {
        const vx = c[0] - A[0], vy = c[1] - A[1];
        const t = (vx * dx + vy * dy) / (len * len);
        if (t < 0 || t > 1) return false;
        return Math.abs(vx * dy - vy * dx) / len <= BAND;
      };
      let s = `<g class="gr-scene">`;
      for (const c of cells) s += `<circle class="gr-cell" cx="${c[0].toFixed(1)}" cy="${c[1].toFixed(1)}" r="0.9"/>`;
      // The cells the projection keeps, drawn again so they can light up at
      // the moment the band appears.
      for (const c of cells) if (inBand(c)) {
        s += `<circle class="gr-cell-in" cx="${c[0].toFixed(1)}" cy="${c[1].toFixed(1)}" r="0.9"/>`;
      }
      // The band: bandHalf either side of the line, dashed like .grad-band-fill.
      s += `<path class="gr-band" d="M${at(0, BAND).join(" ")} L${at(1, BAND).join(" ")}` +
           ` L${at(1, -BAND).join(" ")} L${at(0, -BAND).join(" ")} Z"/>`;
      // The transect itself, drawn as the cursor drags it.
      s += `<path class="gr-line" d="M${A.join(" ")} L${B.join(" ")}"` +
           ` style="--gr-len:${len.toFixed(1)}" stroke-dasharray="${len.toFixed(1)}"/>`;
      // Bin boundaries across the band — where the projected t values are cut.
      let ticks = "";
      for (let i = 1; i < 8; i++) {
        ticks += `<path d="M${at(i / 8, BAND).join(" ")} L${at(i / 8, -BAND).join(" ")}"/>`;
      }
      s += `<g class="gr-bins">${ticks}</g>`;
      // A and B endpoint markers.
      s += `<g class="gr-ends">` +
           `<circle class="gr-dot" cx="${A[0]}" cy="${A[1]}" r="2.2"/>` +
           `<circle class="gr-dot" cx="${B[0]}" cy="${B[1]}" r="2.2"/>` +
           this._expText(A[0] - 4, A[1] + 7, "tlp-gr-axis", "end", "A") +
           this._expText(B[0] + 4, B[1] - 3, "tlp-gr-axis", "start", "B") +
           `</g>`;
      // THE RESULT, standing on the line it was measured along: one series,
      // one colour, the profile of the metric across the binned distance.
      const prof = (t) => 0.18 + 0.82 * Math.exp(-((t - 0.63) ** 2) / (2 * 0.21 * 0.21))
                        + 0.16 * Math.exp(-((t - 0.18) ** 2) / (2 * 0.10 * 0.10));
      const AMP = 30, LIFT = 3;
      let curve = "", area = `M${at(0, -LIFT).join(" ")}`;
      for (let i = 0; i <= 40; i++) {
        const t = i / 40, off = -(LIFT + Math.min(1, prof(t)) * AMP);
        const p = at(t, off);
        curve += (i ? " L" : "M") + p.join(" ");
        area += ` L${p.join(" ")}`;
      }
      area += ` L${at(1, -LIFT).join(" ")} Z`;
      s += `<g class="gr-result"><path class="gr-area" d="${area}"/>` +
           `<path class="gr-curve" d="${curve}"/></g>`;
      s += `</g>`;

      // The popup, reduced to what the story needs: its title, the Line tab it
      // opens on (then the Curve and Polygon tabs, in the popup's own order),
      // the Metric it defaults to, and the close control.
      s += `<g class="gr-popup">` +
        `<rect class="gr-popup-box" x="10" y="6" width="152" height="13" rx="2"/>` +
        this._expText(15, 15, "tlp-gr-title", "start", "Distance gradient") +
        `<rect class="gr-chip gr-chip-on" x="64" y="8.5" width="18" height="8" rx="1.5"/>` +
        this._expText(73, 14.4, "tlp-gr-chip", "middle", "Line") +
        `<rect class="gr-chip" x="84" y="8.5" width="18" height="8" rx="1.5"/>` +
        this._expText(93, 14.4, "tlp-gr-chip", "middle", "Curve") +
        `<rect class="gr-chip" x="104" y="8.5" width="24" height="8" rx="1.5"/>` +
        this._expText(116, 14.4, "tlp-gr-chip", "middle", "Polygon") +
        `<g class="gr-close"><path class="gr-close-x" d="M152 9.5 L157 14.5 M157 9.5 L152 14.5"/></g>` +
        `</g>`;
      // The two settings the result depends on, in the tool's own words.
      s += `<g class="gr-meta">` +
        this._expText(12, 122, "tlp-exp-sm", "start", "Metric: Mean") +
        this._expText(160, 122, "tlp-exp-sm", "end", "Feature: Gene I") +
        `</g>`;
      s += this._animCursor("gr-cursor");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Region Comparison — the real workflow, explained as a loop.
    //
    // It follows what the code actually does, in order:
    //   1. lasso a first region;
    //   2. compare.js injectCompareCTA() puts "Draw region B to compare" into
    //      #region-panel, the aside on the RIGHT of the viewer;
    //   3. POLYGON.beginRegionB() freezes A and re-arms drawing;
    //   4. B is drawn somewhere else and confirmed with "Compare regions";
    //   5. the comparison panel opens on its first tab, Cell types, which is a
    //      Region A / Region B legend over paired bars.
    // Both button labels are the strings in compare.js, not paraphrases. The
    // two colours are --cmp-a / --cmp-b, the tokens cmpColor() reads.
    //
    // It is a PICTURE, not a rehearsal: no POLYGON, COMPARE or viewer state is
    // touched, nothing is selected, nothing is computed, and the cursor is a
    // drawn glyph rather than a simulated pointer. All motion is CSS keyframes
    // on one 9s cycle (see toolsgallery.css), so removing the element is the
    // whole teardown — there is no timer and no rAF loop to stop.
    // -------------------------------------------------------------------
    "lasso-comparison"() {
      const rnd = this._rand(20260826);
      // The two contours. Separate in x, so B can never be read as a redraw
      // of the same cells.
      const A = [[54, 31], [69, 37], [75, 53], [67, 67], [53, 73], [39, 65], [33, 51], [41, 37]];
      const B = [[122, 57], [137, 63], [143, 78], [136, 92], [122, 98], [108, 92], [102, 78], [109, 63]];
      const ring = (pts) => `M${pts.map(p => p.join(" ")).join(" L")} Z`;
      const perim = (pts) => pts.reduce((t, p, i) => {
        const q = pts[(i + 1) % pts.length];
        return t + Math.hypot(q[0] - p[0], q[1] - p[1]);
      }, 0);
      const inside = (x, y, pts) => {
        let hit = false;
        for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
          const [xi, yi] = pts[i], [xj, yj] = pts[j];
          if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi + 1e-9) + xi) hit = !hit;
        }
        return hit;
      };
      // One cloud, spaced so the dots stay countable, exactly as the pathway
      // preview's cells are.
      const cells = [];
      const MIN_SEP = 6.4;
      for (let guard = 0; guard < 40000 && cells.length < 110; guard++) {
        const x = 10 + rnd() * 152, y = 22 + rnd() * 82;
        const nx = (x - 86) / 78, ny = (y - 63) / 42;
        if (nx * nx + ny * ny > 1) continue;
        let ok = true;
        for (const c of cells) {
          if ((c[0] - x) ** 2 + (c[1] - y) ** 2 < MIN_SEP * MIN_SEP) { ok = false; break; }
        }
        if (ok) cells.push([x, y]);
      }
      const dot = (c, cls) => `<circle class="${cls}" cx="${c[0].toFixed(1)}" cy="${c[1].toFixed(1)}" r="0.9"/>`;
      let s = "";
      s += `<g class="rc-scene">`;
      for (const c of cells) s += dot(c, "rc-cell");
      // The cells each region captures, drawn once more on top so they can be
      // revealed at the moment their contour closes.
      for (const c of cells) if (inside(c[0], c[1], A)) s += dot(c, "rc-cell-a");
      for (const c of cells) if (inside(c[0], c[1], B)) s += dot(c, "rc-cell-b");
      s += `<path class="rc-fill-a" d="${ring(A)}"/>`;
      s += `<path class="rc-fill-b" d="${ring(B)}"/>`;
      s += `<path class="rc-line-a" d="${ring(A)}" style="--rc-len:${perim(A).toFixed(1)}"` +
           ` stroke-dasharray="${perim(A).toFixed(1)}"/>`;
      s += `<path class="rc-line-b" d="${ring(B)}" style="--rc-len:${perim(B).toFixed(1)}"` +
           ` stroke-dasharray="${perim(B).toFixed(1)}"/>`;
      s += `</g>`;

      // The region panel's call to action, on the right where #region-panel is.
      s += `<g class="rc-panel">` +
           `<rect class="rc-panel-box" x="100" y="20" width="66" height="26" rx="2"/>` +
           this._expText(133, 31, "tlp-rc-btn", "middle", "DRAW REGION B") +
           this._expText(133, 39, "tlp-rc-btn", "middle", "TO COMPARE") +
           `</g>`;
      // The confirmation the flow asks for once B exists.
      s += `<g class="rc-confirm">` +
           `<rect class="rc-confirm-box" x="56" y="106" width="60" height="14" rx="2"/>` +
           this._expText(86, 115.4, "tlp-rc-btn", "middle", "COMPARE REGIONS") +
           `</g>`;

      // The comparison window itself. Its header, its tab strip and its first
      // tab are the real ones: title "Region comparison", a close control,
      // "Cell types" and "Diff genes" from .cmp-tabs, and for Cell types the
      // Region A / Region B legend over paired bars compare.js renders.
      // The body is clipped, so the later scroll happens INSIDE this window
      // and moves nothing else.
      const VX = 16, VY = 50, VW = 140, VH = 58;
      let a = `<g class="rc-analysis">` +
        `<rect class="rc-analysis-box" x="12" y="20" width="148" height="94" rx="3"/>` +
        `<text class="tlp-rc-title" x="19" y="31" text-anchor="start">Region comparison</text>` +
        `<g class="rc-close"><rect class="rc-close-hit" x="146" y="24" width="10" height="10" rx="1.5"/>` +
        `<path class="rc-close-x" d="M148.5 26.5 L153.5 31.5 M153.5 26.5 L148.5 31.5"/></g>` +
        // The tab strip. Both names are strings from index.html's .cmp-tabs.
        `<g class="rc-tabs">` +
          `<rect class="rc-tab-box rc-tab-ct" x="18" y="37" width="34" height="9" rx="1.5"/>` +
          this._expText(35, 43.2, "tlp-rc-tab", "middle", "Cell types") +
          `<rect class="rc-tab-box rc-tab-dg" x="55" y="37" width="34" height="9" rx="1.5"/>` +
          this._expText(72, 43.2, "tlp-rc-tab", "middle", "Diff genes") +
        `</g>` +
        `<clipPath id="rc-view"><rect x="${VX}" y="${VY}" width="${VW}" height="${VH}"/></clipPath>` +
        `<g clip-path="url(#rc-view)">`;

      // Tab 1 — Cell types: the legend plus paired A/B bars.
      a += `<g class="rc-view-ct">` +
        `<rect class="rc-badge-a" x="20" y="54" width="4.5" height="4.5" rx="1"/>` +
        this._expText(27, 58.2, "tlp-exp-sm", "start", "Region A") +
        `<rect class="rc-badge-b" x="62" y="54" width="4.5" height="4.5" rx="1"/>` +
        this._expText(69, 58.2, "tlp-exp-sm", "start", "Region B");
      [[0.86, 0.34], [0.42, 0.78], [0.55, 0.61]].forEach(([pa, pb], i) => {
        const y = 66 + i * 13;
        a += `<rect class="rc-bar-a" x="20" y="${y}" width="${(126 * pa).toFixed(1)}" height="3.6" rx="1"/>`;
        a += `<rect class="rc-bar-b" x="20" y="${y + 4.6}" width="${(126 * pb).toFixed(1)}" height="3.6" rx="1"/>`;
      });
      a += `</g>`;

      // Tab 2 — Diff genes, the part that scrolls: the legend compare.js
      // prints ("Enriched in A" / "Enriched in B"), gene rows whose bars
      // DIVERGE from a centre line the way .diff-bar-center does, and the
      // volcano below them. Roman gene names — nothing is computed and no real
      // result is ever loaded here.
      a += `<g class="rc-view-dg"><g class="rc-doc">` +
        `<rect class="rc-badge-a" x="20" y="54" width="4.5" height="4.5" rx="1"/>` +
        this._expText(27, 58.2, "tlp-exp-sm", "start", "Enriched in A") +
        `<rect class="rc-badge-b" x="76" y="54" width="4.5" height="4.5" rx="1"/>` +
        this._expText(83, 58.2, "tlp-exp-sm", "start", "Enriched in B");
      const CEN = 96;                       // the centre line the bars grow from
      [["Gene I", 0.92], ["Gene II", -0.58], ["Gene III", 0.41]].forEach(([name, lfc], i) => {
        const y = 65 + i * 9;
        a += this._expText(20, y + 3.2, "tlp-exp-sm", "start", name);
        const w = Math.abs(lfc) * 44;
        a += lfc >= 0
          ? `<rect class="rc-diff-a" x="${CEN}" y="${y}" width="${w.toFixed(1)}" height="3.6" rx="1"/>`
          : `<rect class="rc-diff-b" x="${(CEN - w).toFixed(1)}" y="${y}" width="${w.toFixed(1)}" height="3.6" rx="1"/>`;
        a += `<path class="rc-diff-center" d="M${CEN} ${y - 0.6} L${CEN} ${y + 4.2}"/>`;
      });
      // The volcano: significance up, log2 fold change across, neutral points
      // in the middle and the two region colours out at the flanks — the split
      // VOLCANO_COLORS describes.
      a += this._expText(20, 103, "tlp-exp-cap", "start", "VOLCANO PLOT");
      const VOX = 96, VOY = 138;            // centre x, baseline y (inside rc-doc)
      a += `<path class="rc-vol-axis" d="M40 ${VOY} L152 ${VOY} M${VOX} ${VOY} L${VOX} 108"/>`;
      const vr = this._rand(90210);
      for (let i = 0; i < 54; i++) {
        const t = vr() * 2 - 1;                       // fold change, -1..1
        const sig = Math.pow(vr(), 0.6) * Math.abs(t);
        const x = VOX + t * 52, y = VOY - 4 - sig * 26;
        const cls = Math.abs(t) < 0.42 || sig < 0.22 ? "rc-vol-n" : (t > 0 ? "rc-vol-a" : "rc-vol-b");
        a += `<circle class="${cls}" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1"/>`;
      }
      a += `</g></g></g>`;
      s += a;

      // A drawn pointer. Decorative: pointer-events are off for the whole
      // plate, and nothing here listens for anything.
      s += this._animCursor("rc-cursor");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Section Comparison — the two loops, built from ONE scene builder.
    //
    // Both cards tell the same three-layer story and differ only at the end,
    // so the cloud, the slabs, the strip of 2D images, the popup chrome, the
    // connectors and the cursor are produced here once. What each card passes
    // in is what its cells are coloured by and what its chart is.
    //
    // The story, in the order the real tool works:
    //   1. the 3D Section Series popup is open on a generated series — one
    //      specimen, parallel cutting planes through it (sections.js's
    //      `plane` + thickness/spacing);
    //   2. each slab is highlighted and drawn slightly apart, so the cuts read
    //      as ordered planes through one object;
    //   3. sections.js's _buildThumbGrid() draws every section as its own
    //      small canvas of that slab's cells at their in-plane coordinates —
    //      that is the strip of 2D images;
    //   4. the linked analysis below the strip summarises those same sections:
    //      the stacked composition chart, or the gene metric chart;
    //   5. the popup's own close control ends it.
    //
    // A PICTURE, not a rehearsal: no SECTIONS state is read or written, no
    // series is generated, nothing is computed, and every movement is a CSS
    // keyframe on one 16s cycle — so removing the element is the whole
    // teardown, with no timer and no rAF loop to stop.
    // -------------------------------------------------------------------
    _secScene(fill, chart) {
      const cells = this._secSpecimen();
      const R = this.SEC_ROMAN;
      // Full-size cloud, and the strip it shrinks aside for.
      const CX = 86, CY = 68, RX = 46, RY = 26;
      const PW = 36, PH = 30, PY = 18;
      const PX = [46, 88, 130];
      const PC = PX.map(x => x + PW / 2);          // panel centres: also the
                                                   // chart's x positions.
      let s = "";

      // ---- layer 1: the specimen, with its cuts -----------------------
      s += `<g class="sc-cloud">`;
      // Context cells first, then each slab in its own group so a slab can be
      // lit and pulled apart without the rest of the object moving.
      for (const c of cells) {
        if (c.sec >= 0) continue;
        const [x, y] = this._secProject(c, CX, CY, RX, RY);
        s += `<circle class="sc-cell" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="0.85"/>`;
      }
      for (let k = 0; k < 3; k++) {
        s += `<g class="sc-slab sc-slab-${k}">`;
        s += this._secFace(k, CX, CY, RX, RY, "sc-face");
        for (const c of cells) {
          if (c.sec !== k) continue;
          const [x, y] = this._secProject(c, CX, CY, RX, RY);
          s += `<circle class="sc-cell-in" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}"` +
               ` r="0.85" fill="${fill(c)}"/>`;
        }
        // The cut's Roman numeral, riding with its own slab.
        const [lx, ly] = this._secProject({ u: -1, v: 0, w: (this.SEC_SLABS[k][0] + this.SEC_SLABS[k][1]) / 2 },
                                          CX, CY, RX, RY);
        s += this._expText(lx - 4, ly + 1.2, "tlp-exp-lbl", "end", R[k]);
        s += `</g>`;
      }
      s += `</g>`;

      // ---- layer 2: the same slabs, lifted out as 2D images ------------
      s += `<g class="sc-strip">`;
      for (let k = 0; k < 3; k++) {
        s += `<g class="sc-pan sc-pan-${k}">`;
        s += this._secPanel(k, PX[k], PY, PW, PH, fill);
        s += this._expText(PC[k], PY + PH + 5, "tlp-exp-cap", "middle", `SECTION ${R[k]}`);
        s += `</g>`;
      }
      s += `</g>`;

      // ---- the links: image k -> chart element k ----------------------
      // A short line each, drawn at the moment the chart arrives, so which
      // bar or which point belongs to which image is stated rather than
      // implied by position alone.
      s += `<g class="sc-links">`;
      for (let k = 0; k < 3; k++) {
        s += `<path class="sc-link sc-link-${k}" d="M${PC[k]} ${PY + PH + 7} L${PC[k]} 60"/>`;
      }
      s += `</g>`;

      // ---- layer 3: whatever this card summarises them with ------------
      s += `<g class="sc-chart">${chart(PC)}</g>`;

      // The popup, reduced to its title, its section badge and its close.
      s += `<g class="sc-popup">` +
        `<rect class="sc-popup-box" x="8" y="3" width="156" height="11" rx="2"/>` +
        this._expText(12, 11, "tlp-gr-title", "start", "3D Section Series") +
        this._expText(120, 10.6, "tlp-exp-sm", "end", "3 sections") +
        `<g class="sc-close"><path class="sc-close-x" d="M154 5.5 L159 10.5 M159 5.5 L154 10.5"/></g>` +
        `</g>`;
      s += this._animCursor("sc-cursor");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Categorical Composition.
    //
    // The chart is what sections.js's _renderCompChart() actually draws: ONE
    // STACKED BAR PER SECTION, segments in the active descriptor's own
    // category colours, stacked from the baseline up.
    //
    // NORMALISATION IS THE REAL ONE. SECTIONS.analysis.valueMode defaults to
    // "percentage", where a segment's height is c / validTypedCount[s] of the
    // plot height — i.e. each bar is normalised WITHIN ITS OWN SECTION. So
    // every bar here reaches exactly the same total height and the axis reads
    // 0% / 50% / 100%, which are the very ticks that chart prints. Sections
    // with different cell counts are deliberately NOT drawn at different
    // heights: in this mode the tool does not either, and a bar whose length
    // meant "more cells" would be a claim the chart never makes.
    //
    // Colours are _sectionCats() — the three categorical entries the small
    // section previews already use — so a cell in a 2D image and its segment
    // in a bar are the same population, in the same colour.
    // -------------------------------------------------------------------
    "section-comparison"() {
      const cat = this._sectionCats();
      // The three populations, as fractions WITHIN each section (they sum to
      // 1, which is what "percentage" mode guarantees). One recedes while
      // another takes over and a third arrives, so the strip reads as an
      // ordered pass through the object rather than three unrelated samples.
      const COMP = [
        [0.62, 0.28, 0.10],
        [0.38, 0.42, 0.20],
        [0.17, 0.46, 0.37],
      ];
      // A cell's category, decided once from its own position, so the colour
      // it has in the cloud is the colour it has in its 2D image.
      const catOf = (c) => {
        const k = c.sec < 0 ? 1 : c.sec;
        const rad = Math.sqrt(c.u * c.u + c.v * c.v);
        const cum = COMP[k];
        // Inner cells take the leading category, the rim the trailing one, so
        // each panel's mix is visibly the mix its bar reports.
        return rad < cum[0] ? cat[0] : (rad < cum[0] + cum[1] ? cat[1] : cat[2]);
      };
      const fill = (c) => catOf(c);

      const chart = (PC) => {
        const BASE = 112, TOP = 64, H = BASE - TOP, BW = 20;
        let s = "";
        // The 0 / 50 / 100% axis the real chart prints in percentage mode.
        [[0, "0%"], [50, "50%"], [100, "100%"]].forEach(([pct, label]) => {
          const y = BASE - (pct / 100) * H;
          s += this._expText(40, y + 1.2, "tlp-exp-sm", "end", label);
          s += `<path class="sc-axis-tick" d="M42 ${y} L44 ${y}"/>`;
        });
        s += `<path class="sc-axis" d="M44 ${TOP} L44 ${BASE}"/>`;
        // The stacked bars in their own group: it grows out of the baseline,
        // which is where a stacked bar is read from. Labels and axis stay
        // outside it so they are not scaled with it.
        s += `<g class="sc-bars">`;
        PC.forEach((cx, k) => {
          const x = cx - BW / 2;
          let yCursor = BASE;
          COMP[k].forEach((f, t) => {
            const segH = f * H;                       // fraction of THIS section
            const y = yCursor - segH;
            s += `<rect class="sc-seg" x="${x}" y="${y.toFixed(1)}" width="${BW}"` +
                 ` height="${segH.toFixed(1)}" fill="${cat[t]}"/>`;
            yCursor = y;
          });
        });
        s += `</g>`;
        PC.forEach((cx, k) => {
          s += this._expText(cx, BASE + 5, "tlp-exp-lbl", "middle", this.SEC_ROMAN[k]);
        });
        s += this._expText(44, 122, "tlp-exp-cap", "start", "COMPOSITION · % OF SECTION");
        return s;
      };

      return this.expanded._secScene.call(this, fill, chart);
    },

    // -------------------------------------------------------------------
    // Gene Expression.
    //
    // The chart is sections.js's _renderExpressionChart(): one point per
    // section along the section order, joined into a line. The metrics are the
    // three SECTIONS_METRIC_INFO defines, and this preview draws the two that
    // share ONE scale — Mean expression and Median expression, both tagged
    // group:"expr" there. % expressing is the third, but it has its own 0-100%
    // axis (group:"pct"), and putting it on this one would need a second axis
    // the preview has no room to label honestly, so it is left to the tool.
    // Colours and the dashed median are SECTIONS_METRIC_INFO's own values.
    //
    // What the metrics mean, from _computeGeneProfile(): mean is the mean of
    // log1p values with the non-expressing cells INCLUDED in the denominator,
    // and median is the zero-aware quantile of the same values — which is why
    // the median line here runs below the mean line rather than tracking it.
    //
    // The 2D images are painted with viridis, the continuous ramp the viewer
    // uses for a continuous paint (see screenshot.js's legend), never the
    // categorical palette.
    // -------------------------------------------------------------------
    "section-gene-comparison"() {
      const lut = (typeof viridis === "function") ? viridis : () => [70, 180, 140];
      const SER = (typeof SECTIONS_METRIC_INFO !== "undefined") ? SECTIONS_METRIC_INFO
        : { mean: { color: "#6FE0BD", dash: false }, median: { color: "#9b59b6", dash: true } };
      // Per-section metric values, on the shared "expr" scale. Median below
      // mean everywhere, as a zero-inflated distribution gives.
      const VALS = { mean: [0.34, 0.86, 0.55], median: [0.20, 0.63, 0.38] };
      const MAXV = 1;

      // A cell's expression, decided once so the colour it has in the cloud is
      // the colour it has in its 2D image, and so a section that reads bright
      // in the strip is the section that stands high on the line.
      const exprOf = (c) => {
        const k = c.sec < 0 ? 1 : c.sec;
        const rad = Math.sqrt(c.u * c.u + c.v * c.v);
        return Math.max(0, Math.min(1, VALS.mean[k] * (1.25 - 0.55 * rad)));
      };
      const fill = (c) => this._rgb(lut(exprOf(c)));

      const chart = (PC) => {
        const BASE = 112, TOP = 64, H = BASE - TOP;
        const yOf = (v) => BASE - (v / MAXV) * H;
        let s = "";
        s += `<path class="sc-axis" d="M44 ${TOP} L44 ${BASE} L164 ${BASE}"/>`;
        s += this._expText(40, TOP + 1.2, "tlp-exp-sm", "end", "high");
        s += this._expText(40, BASE + 1.2, "tlp-exp-sm", "end", "low");
        for (const key of ["mean", "median"]) {
          const info = SER[key], vals = VALS[key];
          if (!info || !vals) continue;
          const pts = PC.map((x, i) => [x, yOf(vals[i])]);
          const d = pts.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(" ");
          s += `<path class="sc-line" d="${d}" fill="none" stroke="${info.color}"` +
               ` stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"` +
               `${info.dash ? ' stroke-dasharray="2.5 2"' : ""}/>`;
          pts.forEach(([x, y]) => {
            s += `<circle class="sc-pt" cx="${x.toFixed(1)}" cy="${y.toFixed(1)}"` +
                 ` r="1.8" fill="${info.color}"/>`;
          });
        }
        PC.forEach((cx, k) => {
          s += `<path class="sc-axis-tick" d="M${cx} ${BASE} L${cx} ${BASE + 2.5}"/>`;
          s += this._expText(cx, BASE + 7, "tlp-exp-lbl", "middle", this.SEC_ROMAN[k]);
        });
        // The two series, named in the tool's own words, and the axis they
        // share — so the picture says which number is being plotted.
        s += `<g class="sc-legend">` +
          `<path d="M46 121 L54 121" stroke="${SER.mean.color}" stroke-width="1.4"/>` +
          this._expText(56, 122.4, "tlp-exp-sm", "start", "Mean") +
          `<path d="M74 121 L82 121" stroke="${SER.median.color}" stroke-width="1.4"` +
          ` stroke-dasharray="2.5 2"/>` +
          this._expText(84, 122.4, "tlp-exp-sm", "start", "Median") +
          this._expText(164, 122.4, "tlp-exp-sm", "end", "Gene I · log1p") +
          `</g>`;
        return s;
      };

      return this.expanded._secScene.call(this, fill, chart);
    },

    // -------------------------------------------------------------------
    // Spatial Gene Patterns — the real workflow, explained as a loop.
    //
    // It follows what the panel actually offers, in its own words and in the
    // order it offers them (moran.js):
    //   1. "Calculate spatial gene patterns" — the one button that starts it;
    //      while it runs the label is "Calculating…";
    //   2. the top gene of the ranking is the "Selected gene", and its
    //      expression is painted in viridis, as the Genes tab paints it: one
    //      bright region (its hotspot) and a weaker second one;
    //   3. "Annotation match" reports the "Best match" — which existing
    //      annotation level lies where the hotspot lies. So the tissue is
    //      recoloured categorically, over regions that clearly RESEMBLE the
    //      bright ones without coinciding with them: a match is a
    //      resemblance, and drawing it as identical would overstate it;
    //   4. "Similar spatial genes" — "genes with significant expression
    //      hotspots in similar spatial locations" — and picking one previews
    //      its expression. Two are picked here, each peaked near the first
    //      gene's hotspot but displaced, which is what "similar" means.
    //   5. the panel's close control ends it.
    //
    // ONE CLOUD, FIVE COLOURINGS. Every phase repaints the SAME cells at the
    // SAME coordinates — that is what makes the regions comparable from step
    // to step rather than five unrelated pictures. The colourings are decided
    // by fixed zone geometry, so a hotspot is somewhere, not scattered.
    //
    // A PICTURE, not a rehearsal: no MORAN state is read or written, no
    // analysis runs, no request is made, no gene is loaded, no viewer paint is
    // touched, and the cursor is a drawn glyph. All motion is CSS keyframes on
    // one 18s cycle, so removing the element is the whole teardown — there is
    // no timer and no rAF loop to stop. The menu scrolls by translating a
    // group INSIDE the drawing; the gallery itself never scrolls.
    // -------------------------------------------------------------------
    "spatial-gene-patterns"() {
      const rnd = this._rand(20260311);
      const lut = (typeof viridis === "function") ? viridis : (t) => [40 + 180 * t, 180, 140];
      const cat = (typeof paletteForN === "function") ? paletteForN(6)
        : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4"];
      // The grey backdrop of an unpainted cell.
      const NS = "rgb(120,124,138)";

      // ---- the specimen ------------------------------------------------
      // One organic footprint, sampled once. u,v in [-1,1]; the same cells are
      // redrawn in every phase.
      const CX = 50, CY = 64, RX = 44, RY = 50;
      const shape = (a) => 0.88 + 0.10 * Math.cos(2 * a + 0.5) + 0.07 * Math.sin(3 * a - 1.1);
      const cells = [];
      // MIN_SEP is what actually sets the count: rejection sampling saturates
      // long before the cap. 0.0062 gives ~250 cells over this footprint, which
      // is the density at which a zone reads as a REGION rather than as a few
      // scattered dots — the whole point of the picture.
      for (let g = 0; g < 90000 && cells.length < 300; g++) {
        const u = rnd() * 2 - 1, v = rnd() * 2 - 1;
        if (Math.hypot(u, v) > shape(Math.atan2(v, u))) continue;
        let ok = true;
        for (const c of cells) if ((c[0] - u) ** 2 + (c[1] - v) ** 2 < 0.0062) { ok = false; break; }
        if (ok) cells.push([u, v]);
      }
      const at = (u, v) => [CX + u * RX, CY + v * RY];

      // ---- the zones ---------------------------------------------------
      // Fixed geometry, so every colouring is a REGION and never a scatter.
      const near = (u, v, zx, zy, r) => Math.hypot(u - zx, v - zy) < r;
      // The best-matching annotation: the hotspot's place, shifted and
      // resized, so the resemblance is visible and the coincidence is not
      // claimed.
      const annot = (u, v) =>
        near(u, v, -0.34, -0.34, 0.44) ? cat[2]                 // yellow, the match
        : near(u, v, 0.52, 0.22, 0.44) ? cat[4]
        : near(u, v, 0.02, -0.66, 0.34) ? cat[5] : NS;
      // A gene's expression: a continuous field peaked at (or, for the similar
      // genes, NEAR) the selected gene's hotspot. dx = dy = 0 is the selected
      // gene itself; the two similar genes are displaced a little, then more.
      const expr = (u, v, dx, dy, s) => {
        const t = Math.exp(-(((u + 0.42 + dx) ** 2 + (v + 0.26 + dy) ** 2)) / (2 * s * s))
                + 0.45 * Math.exp(-(((u - 0.3) ** 2 + (v - 0.45) ** 2)) / (2 * 0.30 * 0.30));
        return this._rgb(lut(Math.max(0, Math.min(1, t))));
      };

      const layer = (cls, fill, r) => {
        let o = `<g class="${cls}">`;
        for (const [u, v] of cells) {
          const [x, y] = at(u, v);
          o += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"` +
               ` fill="${fill(u, v)}"/>`;
        }
        return o + `</g>`;
      };

      let s = "";
      // Phase colourings, each its own group so a keyframe only has to fade it.
      s += layer("sg-neutral", () => NS, 1);
      s += layer("sg-gene", (u, v) => expr(u, v, 0, 0, 0.30), 1.1);
      s += layer("sg-annot", annot, 1.1);
      s += layer("sg-g2", (u, v) => expr(u, v, 0.10, 0.08, 0.34), 1.1);
      s += layer("sg-g3", (u, v) => expr(u, v, -0.16, 0.18, 0.30), 1.1);

      // ---- the panel ---------------------------------------------------
      // The tool's own section, reduced to the four things the story needs.
      const PX = 102, PW = 68, PY = 5, PH = 118;
      s += `<g class="sg-panel">`;
      s += `<rect class="sg-panel-box" x="${PX}" y="${PY}" width="${PW}" height="${PH}" rx="2"/>`;

      // The scrolling part. It translates INSIDE the panel; two cover bars in
      // the panel's own fill hide what leaves the viewport, so no clip path
      // and no document-unique id is needed.
      const VY = PY + 26;                       // viewport top
      const row = (y, label, cls) =>
        this._expText(PX + 10, y, cls || "tlp-exp-sm", "start", label);
      s += `<g class="sg-scroll">`;
      // "Selected gene" — its name and the expression ramp it is painted in.
      s += this._expText(PX + 4, VY + 4, "tlp-exp-cap", "start", "SELECTED GENE");
      s += row(VY + 11, "Gene I");
      [0, 0.25, 0.5, 0.75, 1].forEach((t, i) => {
        s += `<rect x="${(PX + 10 + i * 6).toFixed(1)}" y="${VY + 15}" width="6" height="3"` +
             ` fill="${this._rgb(lut(t))}"/>`;
      });
      s += row(VY + 25, "low → high");
      // "Annotation match" and its "Best match" tag.
      s += this._expText(PX + 4, VY + 36, "tlp-exp-cap", "start", "ANNOTATION MATCH");
      s += `<g class="sg-match">` +
        `<rect class="sg-tag" x="${PX + 4}" y="${VY + 39}" width="20" height="6" rx="1"/>` +
        this._expText(PX + 14, VY + 43.4, "tlp-exp-sm", "middle", "Best match") +
        `<circle cx="${PX + 29}" cy="${VY + 42.2}" r="1.6" fill="${cat[2]}"/>` +
        // After the tag and its swatch, not at the row's own indent, which
        // would put it on top of the tag.
        this._expText(PX + 32.5, VY + 43.4, "tlp-exp-sm", "start", "Region I") +
        `</g>`;
      // "Similar spatial genes" and the two the cursor picks.
      s += this._expText(PX + 4, VY + 56, "tlp-exp-cap", "start", "SIMILAR SPATIAL GENES");
      s += `<g class="sg-sim">`;
      [["Gene II", "sg-pick2"], ["Gene III", "sg-pick3"]].forEach(([g, cls], i) => {
        const y = VY + 63 + i * 8;
        s += `<g class="${cls}"><rect class="sg-row" x="${PX + 4}" y="${(y - 5).toFixed(1)}"` +
             ` width="${PW - 8}" height="7" rx="1"/></g>`;
        s += row(y, g);
      });
      s += `</g></g>`;
      // The cover bars, in the panel's own fill. The top one is the whole fixed
      // header, so what scrolls up passes UNDER it; the header is drawn on it.
      s += `<rect class="sg-mask" x="${PX + 1}" y="${PY + 1}" width="${PW - 2}" height="25"/>`;
      s += `<rect class="sg-mask" x="${PX + 1}" y="${PY + PH - 4}" width="${PW - 2}" height="3"/>`;
      // Fixed header: the panel's own <h4> and the one button.
      s += this._expText(PX + 4, PY + 8, "tlp-exp-cap", "start", "SPATIAL GENE PATTERNS");
      s += `<g class="sg-run">` +
        `<rect class="sg-btn" x="${PX + 4}" y="${PY + 12}" width="${PW - 8}" height="10" rx="1.5"/>` +
        this._expText(PX + PW / 2, PY + 18.6, "tlp-exp-sm", "middle", "Calculate spatial gene patterns") +
        `</g>`;
      s += `<g class="sg-running">` +
        `<rect class="sg-btn sg-btn-off" x="${PX + 4}" y="${PY + 12}" width="${PW - 8}" height="10" rx="1.5"/>` +
        this._expText(PX + PW / 2, PY + 18.6, "tlp-exp-sm", "middle", "Calculating…") +
        `</g>`;
      // The close control the cursor ends on.
      s += `<g class="sg-close"><path class="sg-close-x"` +
           ` d="M${PX + PW - 9} ${PY + 3} L${PX + PW - 4} ${PY + 8}` +
           ` M${PX + PW - 4} ${PY + 3} L${PX + PW - 9} ${PY + 8}"/></g>`;
      s += `</g>`;
      s += this._animCursor("sg-cursor");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Expression Landscape — THE SAME PICTURE, LARGER, IN THE MODE THE TOOL
    // IS IN.
    //
    // The small card's drawing is not replaced and not re-invented: the cells
    // come from _landscapeCells(), the one cached lattice the small card uses,
    // and _landscapeCellsBody() draws them here through the same routine. All
    // that changes is the camera — {CX, CY, SX, SY, HZ} scaled by 172/86 = 2 —
    // so the specimen, the viewing angle, the footprint, the peaks, the
    // category colours and the brightness tiers are literally the same values
    // at twice the size. Nothing is stretched, cropped or re-randomised.
    //
    // `opts.mode` is the tool's own mode id, "cells" or "smooth"
    // (VIEWER.landscape.mode / VIEWER.setLandscapeMode). Smooth resamples the
    // SAME height field on a regular grid and draws it as a connected surface
    // — see _landscapeSmoothBody. Both views are one field, so a hill in one
    // is a tall column in the other, at the same place.
    //
    // Static: no keyframe, no timer, no cursor. The segmented switch that
    // chooses the mode is a sibling overlay owned by the gallery, never a
    // control inside this picture.
    // -------------------------------------------------------------------
    landscape(opts) {
      // 2x the small card's camera, and 2x its height, so the drawing fills
      // the expanded plate at exactly the ratio it has at 86x64.
      const K = this.EXP_W / this.W;
      const geo = { CX: 43 * K, CY: 46 * K, SX: 28 * K, SY: 10.4 * K, HZ: 23 * K };
      const smooth = opts && opts.mode === "smooth";
      // The sigma the real tool defaults to, in the grid cells it measures in.
      const sigma = (typeof VIEWER !== "undefined" && VIEWER.landscape
        && VIEWER.landscape.smoothSigma) || 1.0;
      return this._expSvg(smooth
        ? this._landscapeSmoothBody(geo, sigma)
        : this._landscapeCellsBody(geo));
    },

    // -------------------------------------------------------------------
    // Pathway Gallery — THE SAME SPECIMEN, FOUR TIMES.
    //
    // That is the whole point of the real gallery: one cell population, one
    // camera, one layout, re-coloured per pathway so the maps are comparable.
    // So exactly one point cloud is generated here, from one seeded PRNG, and
    // the four panels plot THAT cloud at the same scale in the same order —
    // cell k sits at the same place in all four. Only its colour changes.
    //
    // Colour is the real thing: icefire, the diverging colormap
    // pathwayGallery.js paints its cards with, sampled exactly as it samples
    // it — icefire((t + 1) / 2) for a score t clamped to [-1, 1] — so cool is
    // a negative score, the dark middle is zero and warm is positive. The bar
    // underneath carries the gallery's own three labels. There is no second
    // palette and no "neutral grey + orange" invented for the preview.
    //
    // The four pathways are real built-ins, MSigDB Hallmarks (pathways.js),
    // and their four score fields are written to be spatially DIFFERENT rather
    // than one mask relabelled four times: Hypoxia peaks in the interior,
    // Oxidative phosphorylation is high toward the rim where Hypoxia is low,
    // Wnt/β-catenin signaling is a single off-centre zone, and G2/M checkpoint
    // is scattered. The two metabolic fields are
    // anti-correlated but deliberately NOT exact mirrors — an angular term
    // keeps some overlap, because a perfect complement would be a claim no
    // preview should make. Nothing here says anything about a loaded dataset.
    // -------------------------------------------------------------------
    "pathway-gallery"() {
      const ice = (typeof icefire === "function") ? icefire : () => [128, 128, 128];
      const rnd = this._rand(20250826);
      // ONE cloud: unit coordinates inside an organic footprint, generated once
      // and plotted four times. MIN_SEP is the reason a dense pathway never
      // reads as a filled shape — no two cells are allowed closer than a dot
      // diameter, so even where every cell is warm they are still countable.
      // Rejection sampling, capped, and fed by a seeded PRNG, so the cloud is
      // identical on every render and on every machine.
      // MIN_SEP, not MAX_CELLS, is what sets the count: rejection sampling
      // saturates a footprint this size at roughly 125 cells for this spacing,
      // so the cap is only there to bound the loop. Measured at a 336px card:
      // a 4.2px dot with 1.05px of ground between the closest pair — dense
      // enough to read as one specimen, never dense enough to close up.
      const cells = [];
      const MIN_SEP = 0.115, MAX_CELLS = 200;
      const radiusAt = (a) => 0.86 + 0.11 * Math.cos(2 * a + 0.7) + 0.06 * Math.sin(3 * a - 1.1);
      for (let guard = 0; guard < 40000 && cells.length < MAX_CELLS; guard++) {
        const u = rnd() * 2 - 1, v = rnd() * 2 - 1;
        const r = Math.hypot(u, v);
        if (r > radiusAt(Math.atan2(v, u))) continue;
        let ok = true;
        for (const c of cells) {
          if ((c.u - u) * (c.u - u) + (c.v - v) * (c.v - v) < MIN_SEP * MIN_SEP) { ok = false; break; }
        }
        if (ok) cells.push({ u, v, r });
      }
      // Four score fields over that same cloud, each in [-1, 1].
      const bell = (d, w) => Math.exp(-(d * d) / (2 * w * w)) * 2 - 1;
      const FIELDS = [
        { name: "Hypoxia", f: (c) => bell(c.r, 0.42) },
        { name: "Oxidative phosphorylation",
          f: (c) => Math.max(-1, Math.min(1, (c.r - 0.45) * 2.4 + 0.18 * Math.cos(2 * Math.atan2(c.v, c.u)))) },
        { name: "Wnt/β-catenin signaling",
          f: (c) => bell(Math.hypot(c.u + 0.48, c.v - 0.34), 0.36) },
        { name: "G2/M checkpoint",
          f: (c) => Math.max(-1, Math.min(1,
            -0.55 + 1.9 * Math.max(0,
              Math.cos(5.1 * c.u + 1.3) * Math.cos(4.7 * c.v - 0.6) - 0.42))) },
      ];
      // Panels sized so the round footprint is not stranded in a wide box:
      // the cloud is scaled UNIFORMLY, exactly as the real cards scale theirs,
      // so a panel much wider than tall would only add dead margin.
      const PX = [26, 90], PY = [22, 70], PW = 56, PH = 44;
      // Round points, like the viewer's own ScatterplotLayer — never a tile, a
      // square or a filled region. DOT_R against MIN_SEP above leaves visible
      // ground between neighbours at the densest spot in the cloud.
      const TITLE_H = 7, DOT_R = 0.8;
      let s = "";
      FIELDS.forEach((field, i) => {
        const px = PX[i % 2], py = PY[i >> 1];
        const cx = px + PW / 2, top = py + TITLE_H;
        const half = Math.min(PW / 2, (PH - TITLE_H) / 2) * 0.94;
        const midY = top + (PH - TITLE_H) / 2;
        s += `<rect class="tlp-pw-panel" x="${px}" y="${py}" width="${PW}" height="${PH}" rx="2"/>`;
        s += this._expText(cx, py + 5.4, "tlp-exp-sm", "middle", field.name);
        for (const c of cells) {
          const t = Math.max(-1, Math.min(1, field.f(c)));
          // HUE IS THE TOOL'S, UNTOUCHED: the same icefire sample the real
          // cards take. Only the ALPHA follows the score, so a quiet cell stays
          // a legible context point instead of competing with an active one —
          // the app's own dim-the-context idiom (--hl-dim-alpha), not a second
          // colour scale. The top of the ramp is 0.85, the exact alpha the
          // gallery's own cards draw at.
          const col = this._rgb(ice((t + 1) / 2));
          const alpha = (0.30 + 0.55 * (t + 1) / 2).toFixed(2);
          s += `<circle cx="${(cx + c.u * half).toFixed(2)}"` +
               ` cy="${(midY + c.v * half).toFixed(2)}"` +
               ` r="${DOT_R}" fill="${col}" opacity="${alpha}"/>`;
        }
      });
      // The gallery's own scale and its own three words, kept small against
      // the four maps above it.
      const bx = 52, bw = 68, by = 119;
      s += this._expText(bx - 4, by + 5.2, "tlp-exp-sm", "end", "Negative");
      s += this._expRamp(ice, bx, by, bw, 5, 28);
      s += this._expText(bx + bw / 2, by - 1.5, "tlp-exp-sm", "middle", "0");
      s += this._expText(bx + bw + 4, by + 5.2, "tlp-exp-sm", "start", "Positive");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Alluvial — four categories on each side, joined by ribbons whose widths
    // are the schematic flow between them. `opts.leftBase` / `opts.rightBase`
    // are the caption words the gallery's two field controls are showing
    // ("Cell Type", "Niche", ...); the rows are numbered I to IV and are never
    // a dataset's real level names.
    // The top band is left empty on purpose: the two field controls live
    // there, and nothing is drawn under them. No title and no axis captions —
    // the two controls already say what is being compared.
    // The flow matrix is a fixed literal whose row and column sums are what
    // give the nodes their differing heights, so the picture reads as a real
    // alluvial without computing anything. Colours: paletteForN(4), the same
    // categorical palette the small preview and the real plot use, with the
    // ribbons at the plot's own 0.3.
    // -------------------------------------------------------------------
    alluvial(opts) {
      const lBase = (opts && opts.leftBase) || "Cell Type";
      const rBase = (opts && opts.rightBase) || "Niche";
      const p = (typeof paletteForN === "function") ? paletteForN(4)
        : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
      const ROMAN = ["I", "II", "III", "IV"];
      // rows = left category, columns = right category.
      const F = [
        [10, 6, 2, 2],
        [3, 9, 2, 1],
        [4, 5, 8, 5],
        [1, 2, 2, 8],
      ];
      const N = 4, TOP = 38, GAP = 4, LX = 44, RX = 122, NW = 6;
      const lTot = F.map(r => r.reduce((a, b) => a + b, 0));
      const rTot = F[0].map((_, c) => F.reduce((a, r) => a + r[c], 0));
      const total = lTot.reduce((a, b) => a + b, 0);
      const SCALE = (128 - TOP - 10 - (N - 1) * GAP) / total;
      const tops = (totals) => {
        const out = []; let y = TOP;
        totals.forEach(t => { out.push(y); y += t * SCALE + GAP; });
        return out;
      };
      const lY = tops(lTot), rY = tops(rTot);
      let s = "";
      // Ribbons first, so the nodes and the labels sit on top of them.
      const lRun = lY.slice(), rRun = rY.slice();
      for (let i = 0; i < N; i++) {
        for (let c = 0; c < N; c++) {
          const h = F[i][c] * SCALE;
          if (h <= 0) continue;
          const y0 = lRun[i], y1 = rRun[c];
          const x0 = LX + NW, x1 = RX;
          const cA = x0 + (x1 - x0) * 0.45, cB = x0 + (x1 - x0) * 0.55;
          s += `<path d="M${x0} ${y0.toFixed(1)} C${cA.toFixed(1)} ${y0.toFixed(1)},` +
               `${cB.toFixed(1)} ${y1.toFixed(1)},${x1} ${y1.toFixed(1)} ` +
               `L${x1} ${(y1 + h).toFixed(1)} C${cB.toFixed(1)} ${(y1 + h).toFixed(1)},` +
               `${cA.toFixed(1)} ${(y0 + h).toFixed(1)},${x0} ${(y0 + h).toFixed(1)} Z" ` +
               `fill="${p[i]}" opacity="0.3"/>`;
          lRun[i] += h; rRun[c] += h;
        }
      }
      for (let i = 0; i < N; i++) {
        s += `<rect x="${LX}" y="${lY[i].toFixed(1)}" width="${NW}"` +
             ` height="${(lTot[i] * SCALE).toFixed(1)}" rx="1" fill="${p[i]}" opacity="0.9"/>`;
        s += `<rect x="${RX}" y="${rY[i].toFixed(1)}" width="${NW}"` +
             ` height="${(rTot[i] * SCALE).toFixed(1)}" rx="1" fill="${p[i]}" opacity="0.9"/>`;
        s += this._expText(LX - 4, lY[i] + lTot[i] * SCALE / 2 + 1.3,
                           "tlp-exp-lbl", "end", `${lBase} ${ROMAN[i]}`);
        s += this._expText(RX + NW + 4, rY[i] + rTot[i] * SCALE / 2 + 1.3,
                           "tlp-exp-lbl", "start", `${rBase} ${ROMAN[i]}`);
      }
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Ridgeline — four stacked distributions with the category each one
    // belongs to named beside it. `opts.base` is the SCHEMATIC caption word
    // the gallery's category control is showing ("Cell Type", "Niche", ...);
    // the four rows are numbered I to IV and are never a dataset's real level
    // names.
    // The top band is left empty on purpose: the two field controls the
    // gallery lays over this plate live there, and nothing is drawn under
    // them. The x axis carries LOW and HIGH and no numbers — the value's own
    // name is in the control above, so an axis title would only repeat it.
    // The three-layer row (hairline baseline, opaque backing so a nearer ridge
    // occludes the one above it, translucent shape) and the palette are the
    // small preview's own.
    // -------------------------------------------------------------------
    "ridgeline-plot"(opts) {
      const base = (opts && opts.base) || "Cell Type";
      const p = (typeof paletteForN === "function") ? paletteForN(4)
        : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
      const ROMAN = ["I", "II", "III", "IV"];
      const X0 = 48, W = 118, AMP = 20, SAMPLES = 30;
      // [mode, spread] per row, in 0..1 of the axis — fixed literals, so the
      // picture never implies anything about a loaded dataset.
      const rows = [[0.34, 0.13], [0.50, 0.11], [0.42, 0.17], [0.62, 0.12]];
      const bell = (t, c, w) => Math.exp(-((t - c) * (t - c)) / (2 * w * w));
      let s = "";
      rows.forEach(([mode, spread], i) => {
        const baseline = 62 + i * 16;
        let d = `M${X0} ${baseline.toFixed(1)}`;
        for (let k = 0; k < SAMPLES; k++) {
          const t = k / (SAMPLES - 1);
          d += ` L${(X0 + t * W).toFixed(1)} ${(baseline - bell(t, mode, spread) * AMP).toFixed(1)}`;
        }
        d += ` L${(X0 + W).toFixed(1)} ${baseline.toFixed(1)}Z`;
        s += `<line class="tlp-ridge-base" x1="${X0}" y1="${baseline.toFixed(1)}"` +
             ` x2="${X0 + W}" y2="${baseline.toFixed(1)}"/>` +
             `<path class="tlp-ridge-back" d="${d}"/>` +
             `<path class="tlp-ridge-shape" d="${d}" fill="${p[i]}" stroke="${p[i]}"/>`;
        s += this._expText(44, baseline - 1, "tlp-exp-lbl", "end", `${base} ${ROMAN[i]}`);
      });
      s += this._expText(X0, 122, "tlp-exp-cap", "start", "LOW");
      s += this._expText(X0 + W, 122, "tlp-exp-cap", "end", "HIGH");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Violin — the same three illustrative shapes, given the axis they are
    // read against. The y axis is DELIBERATELY unnumbered: the real plot's
    // scale depends on the gene the user has not chosen yet, so a tick would
    // be a number this preview cannot honestly print. A direction and a name
    // is the whole axis.
    // The band below the baseline is left empty on purpose — the grouping
    // control the gallery lays over this plate sits there, and nothing is
    // drawn under it.
    // Colours and neutrals are the small preview's own: paletteForN(3) and
    // VIOLIN_NEUTRALS, so the two never drift.
    // -------------------------------------------------------------------
    violin() {
      const p = (typeof paletteForN === "function") ? paletteForN(3) : ["#e6194b", "#3cb44b", "#ffe119"];
      const N = (typeof VIOLIN_NEUTRALS === "object" && VIOLIN_NEUTRALS) ? VIOLIN_NEUTRALS : {
        iqrDark: "rgba(255,255,255,0.16)", iqrLight: "rgba(0,0,0,0.14)",
        contrastDark: "#f5f5f5", contrastLight: "#1a1a1a",
      };
      const hex = (h) => { const n = h.replace("#", "");
        return n.length === 3 ? n.split("").map(c => parseInt(c + c, 16))
                              : [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)); };
      // The small preview's own half-width profiles, at twice the scale.
      const shapes = [
        [1.5, 4, 7.5, 9, 7, 4.5, 2.5, 1.5],
        [2, 5, 6, 5, 6.5, 8, 5, 2],
        [1.5, 3, 5, 8.5, 9, 6, 3, 1.5],
      ];
      const cx = this.EXP_VIOLIN_CX, top = 30, bot = 92, ax = 30;
      let s = "";
      // The axis: a line, an arrowhead for the direction, and a baseline.
      s += `<path class="tlp-exp-axis" d="M${ax} 96 L${ax} 25"/>`;
      s += `<path class="tlp-exp-axis-head" d="M${ax} 21 L${ax - 2.6} 26.5 L${ax + 2.6} 26.5 Z"/>`;
      s += `<path class="tlp-exp-axis" d="M${ax} 96 L166 96"/>`;
      // The axis name, over three short lines so it stays inside the gutter.
      ["Expression", "of selected", "gene"].forEach((line, i) => {
        s += this._expText(4, 9 + i * 4.6, "tlp-exp-sm", "start", line);
      });
      shapes.forEach((prof, i) => {
        const step = (bot - top) / (prof.length - 1);
        const left = prof.map((w, k) => `${(cx[i] - w * 2).toFixed(1)} ${(top + k * step).toFixed(1)}`);
        const right = prof.map((w, k) => `${(cx[i] + w * 2).toFixed(1)} ${(top + k * step).toFixed(1)}`).reverse();
        const [r, g, b] = hex(p[i]);
        s += `<path d="M${left.join(" L")} L${right.join(" L")} Z" fill="rgba(${r},${g},${b},0.35)"` +
             ` stroke="rgba(${r},${g},${b},0.95)" stroke-width="1.4"/>`;
        const q3 = top + 2.2 * step, q1 = top + 4.6 * step, med = top + 3.4 * step;
        s += `<rect class="tlp-iqr" x="${cx[i] - 5.2}" y="${q3.toFixed(1)}" width="10.4" height="${(q1 - q3).toFixed(1)}"/>`;
        s += `<line class="tlp-contrast" x1="${cx[i] - 5.2}" y1="${med.toFixed(1)}"` +
             ` x2="${cx[i] + 5.2}" y2="${med.toFixed(1)}" stroke-width="2.2"/>`;
      });
      return `<svg class="tlp tlp-exp" viewBox="0 0 ${this.EXP_W} ${this.EXP_H}"` +
             ` preserveAspectRatio="xMidYMid meet" focusable="false" aria-hidden="true"` +
             ` style="--tlp-iqr-d:${N.iqrDark};--tlp-iqr-l:${N.iqrLight};` +
             `--tlp-con-d:${N.contrastDark};--tlp-con-l:${N.contrastLight}">${s}</svg>`;
    },

    // -------------------------------------------------------------------
    // Colocalization — the same matrix, with its two axes named.
    // Row = the reference type, column = the neighbour type, which is the
    // real tool's reading of "row A, column B is A colocalised with B"; the
    // off-diagonal table is deliberately asymmetric so that direction stays
    // visible. The diagonal keeps the 0.95 that makes the self-neighbour band
    // unmistakably the strongest part of the picture.
    // -------------------------------------------------------------------
    colocalization() {
      const lut = (typeof viridis === "function") ? viridis : () => [70, 180, 140];
      // The top-left 3x3 of the small preview's own table — same literals.
      const off = [
        [0, 0.18, 0.07],
        [0.13, 0, 0.28],
        [0.09, 0.31, 0],
      ];
      const names = ["Cell Type I", "Cell Type II", "Cell Type III"];
      const x0 = 42, y0 = 16, cw = 42, ch = 30, n = 3;
      let s = "";
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          const v = r === c ? 0.95 : off[r][c];
          s += `<rect x="${x0 + c * cw}" y="${y0 + r * ch}" width="${cw - 1.6}"` +
               ` height="${ch - 1.6}" rx="1.2" fill="${this._rgb(lut(v))}"/>`;
        }
        // Row label, vertically centred on its own row.
        s += this._expText(38, y0 + r * ch + (ch - 1.6) / 2 + 1.3, "tlp-exp-lbl", "end", names[r]);
        // Column label, horizontally centred over its own column.
        s += this._expText(x0 + r * cw + (cw - 1.6) / 2, 11, "tlp-exp-lbl", "middle", names[r]);
      }
      // The scale: low on the left, high on the right, and a fraction of the
      // matrix's footprint so the matrix stays the subject.
      const bx = 60, bw = 64, by = 116;
      s += this._expText(bx - 4, by + 5.2, "tlp-exp-sm", "end", "low");
      s += this._expRamp(lut, bx, by, bw, 6, 28);
      s += this._expText(bx + bw + 4, by + 5.2, "tlp-exp-sm", "start", "high");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Marker Dot Plot — TRANSPOSED against the small preview, on purpose.
    // markerdotplot.js draws "GENES" across the top and "CELL TYPES" down the
    // left gutter, so the expanded illustration follows the real tool: one row
    // per cell type, one column per gene. Dot area is the share of cells
    // expressing, dot colour the mean expression, exactly as the tool encodes
    // them.
    // -------------------------------------------------------------------
    "marker-dotplot"() {
      const lut = (typeof viridis === "function") ? viridis : () => [70, 180, 140];
      const genes = ["Gene I", "Gene II", "Gene III"];
      const types = ["Cell Type I", "Cell Type II", "Cell Type III"];
      // [colour t, size t] per (cell-type row, gene column). The small
      // preview's own literals, read the other way round.
      const cells = [
        [[0.92, 1.0], [0.35, 0.45], [0.15, 0.25]],
        [[0.20, 0.30], [0.85, 0.9], [0.30, 0.4]],
        [[0.12, 0.2], [0.28, 0.35], [0.95, 1.0]],
      ];
      const x0 = 44, cw = 42, y0 = 16, rh = 24;
      let s = "";
      types.forEach((t, r) => {
        const cy = y0 + r * rh + rh / 2;
        s += this._expText(40, cy + 1.3, "tlp-exp-lbl", "end", t);
        cells[r].forEach(([ct, st], c) => {
          const cx = x0 + c * cw + cw / 2;
          s += `<circle cx="${cx}" cy="${cy}" r="${(3.0 + st * 6.0).toFixed(2)}"` +
               ` fill="${this._rgb(lut(ct))}"/>`;
        });
      });
      genes.forEach((g, c) => {
        s += this._expText(x0 + c * cw + cw / 2, 11, "tlp-exp-lbl", "middle", g);
      });

      // The two legends SIDE BY SIDE in one band under the plot, each a
      // fraction of its height, so neither competes with the matrix.
      // Size: the tool's own 10 / 40 / 100% stops at its own 4:8:14 ratio.
      s += this._expText(4, 102, "tlp-exp-cap", "start", "SIZE · CELLS EXPRESSING");
      [[10, 0.8], [40, 1.6], [100, 2.8]].forEach(([pct, r], i) => {
        const cx = 10 + i * 26;
        s += `<circle class="tlp-exp-dot" cx="${cx}" cy="115" r="${r}"/>`;
        s += this._expText(cx + 5, 116.6, "tlp-exp-sm", "start", `${pct}%`);
      });
      // Colour: the tool's default z-score range, over the same viridis ramp.
      s += this._expText(92, 102, "tlp-exp-cap", "start", "COLOR · MEAN EXPRESSION");
      s += this._expText(110, 116.6, "tlp-exp-sm", "end", "−2.5σ");
      s += this._expRamp(lut, 113, 111, 34, 6, 20);
      s += this._expText(150, 116.6, "tlp-exp-sm", "start", "+2.5σ");
      return this._expSvg(s);
    },

    // -------------------------------------------------------------------
    // Cell-Type Distribution — the same descending bars, with the type each
    // one belongs to named beside it, its own palette swatch, and the share
    // it stands for. Descending is the real tool's order.
    // -------------------------------------------------------------------
    "celltype-distribution"() {
      const p = (typeof paletteForN === "function") ? paletteForN(4)
        : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
      const rows = [
        ["Cell Type I", 48.2],
        ["Cell Type II", 30.5],
        ["Cell Type III", 15.7],
        ["Cell Type IV", 5.6],
      ];
      const x0 = 58, maxW = 94, y0 = 30, rh = 25, bh = 12;
      const top = rows[0][1];
      let s = this._expText(x0, 14, "tlp-exp-cap", "start", "NUMBER / SHARE OF CELLS  →");
      rows.forEach(([name, pct], i) => {
        const y = y0 + i * rh;
        const cy = y + bh / 2;
        s += this._expText(40, cy + 1.3, "tlp-exp-lbl", "end", name);
        s += `<rect x="${44}" y="${cy - 4}" width="8" height="8" rx="1.2" fill="${p[i]}"/>`;
        s += `<rect x="${x0}" y="${y}" width="${(maxW * pct / top).toFixed(1)}"` +
             ` height="${bh}" rx="1.5" fill="${p[i]}" opacity="0.85"/>`;
        s += this._expText(170, cy + 1.3, "tlp-exp-sm", "end", `${pct.toFixed(1)}%`);
      });
      return this._expSvg(s);
    },
  },

  // Which expanded variant, if any, this card has. Same class-to-key
  // resolution mount() uses, asked of the expanded table instead.
  _expandedKey(card) {
    if (!card || !card.classList) return null;
    return [...card.classList]
      .map(c => c.replace(/^tool-launcher-/, ""))
      .find(c => c !== "card" && typeof this.expanded[c] === "function") || null;
  },

  // Swap in the labelled drawing, remembering the small one verbatim so
  // unmountExpanded() can put back exactly the markup that was there. Cards
  // without an expanded variant are left completely alone.
  // `opts` reaches the variant that wants it — only the ridgeline does, whose
  // row captions follow the category its own preview control is showing.
  // Calling this again with new opts redraws in place; the small markup was
  // remembered on the first call and is never overwritten by a redraw.
  //
  // `box` is the optional destination; omitting it means the card's own
  // plate. It exists because `card` answers two different questions here and
  // only one of them is about the card. WHICH drawing is a property of the
  // card (_expandedKey reads its classes, and it is the only thing that can);
  // WHERE to put it need not be a descendant of the card at all. Separating
  // the two is the whole of this parameter.
  //
  // The remembered small markup rides on whichever node was written, not on
  // the card, so two boxes showing the same tool cannot overwrite each other's
  // stash — and unmountExpanded(card), which looks the card's own plate up,
  // restores the one it stashed and leaves any other box alone.
  mountExpanded(card, opts, box) {
    const key = this._expandedKey(card);
    if (!key) return false;
    const target = box || card.querySelector(".tool-launcher-preview");
    if (!target) return false;
    if (target._tlpNormal == null) target._tlpNormal = target.innerHTML;
    // `.call(this, opts)` rather than a detached reference: all 14 expanded
    // variants reach back through `this` (_expSvg, _rand, _rgb, the LUTs), so
    // every one of them would throw on an unbound call.
    target.innerHTML = this.expanded[key].call(this, opts);
    return true;
  },

  unmountExpanded(card) {
    const box = card && card.querySelector && card.querySelector(".tool-launcher-preview");
    if (!box || box._tlpNormal == null) return;
    box.innerHTML = box._tlpNormal;
    box._tlpNormal = null;
  },

  // =======================================================================
  // Alluvial — two category columns joined by ribbons.
  // Colours: paletteForN() / HC_COLORS, the categorical palette the real
  // alluvial rows use (plus ALLUVIAL_OTHER_COLOR for the muted "Other" band).
  // =======================================================================
  alluvial() {
    const p = (typeof paletteForN === "function") ? paletteForN(4) : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
    const other = (typeof ALLUVIAL_OTHER_COLOR === "string") ? ALLUVIAL_OTHER_COLOR : "#7a7f96";
    const L = [[8, 20], [30, 14], [46, 12]];      // [y, height] left nodes
    const R = [[10, 16], [28, 12], [42, 18]];     // right nodes
    let s = "";
    L.forEach(([y, h], i) => { s += `<rect x="6" y="${y}" width="5" height="${h}" rx="1" fill="${p[i]}" opacity="0.9"/>`; });
    R.forEach(([y, h], i) => { s += `<rect x="75" y="${y}" width="5" height="${h}" rx="1" fill="${i === 2 ? other : p[i]}" opacity="0.9"/>`; });
    const ribbon = (y0, h0, y1, h1, fill) =>
      `<path d="M11 ${y0} C40 ${y0},46 ${y1},75 ${y1} L75 ${y1 + h1} C46 ${y1 + h1},40 ${y0 + h0},11 ${y0 + h0} Z" fill="${fill}" opacity="0.3"/>`;
    s += ribbon(8, 13, 10, 16, p[0]);
    s += ribbon(21, 7, 28, 12, p[1]);
    s += ribbon(30, 14, 42, 18, p[2]);
    return this._svg(s);
  },

  // =======================================================================
  // Violin — three decorative violins in category colours, each with the
  // real plot's neutral IQR box and high-contrast median tick.
  // Colours: paletteForN() for the bodies (fill 0.35 / stroke 0.95, exactly
  // the real plot's opacities), VIOLIN_NEUTRALS for the box + median.
  // =======================================================================
  violin() {
    const p = (typeof paletteForN === "function") ? paletteForN(3) : ["#e6194b", "#3cb44b", "#ffe119"];
    const N = (typeof VIOLIN_NEUTRALS === "object" && VIOLIN_NEUTRALS)
      ? VIOLIN_NEUTRALS
      : { iqrDark: "rgba(255,255,255,0.16)", iqrLight: "rgba(0,0,0,0.14)", contrastDark: "#f5f5f5", contrastLight: "#1a1a1a" };
    const hex = (h) => { const n = h.replace("#", "");
      const v = n.length === 3 ? n.split("").map(c => parseInt(c + c, 16)) : [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16));
      return v; };
    // Fixed half-width profiles (top -> bottom). Illustrative only.
    const shapes = [
      [1.5, 4, 7.5, 9, 7, 4.5, 2.5, 1.5],
      [2, 5, 6, 5, 6.5, 8, 5, 2],
      [1.5, 3, 5, 8.5, 9, 6, 3, 1.5],
    ];
    const cx = [17, 43, 69], top = 8, bot = 56;
    let s = "";
    shapes.forEach((prof, i) => {
      const step = (bot - top) / (prof.length - 1);
      const left = prof.map((w, k) => `${(cx[i] - w).toFixed(1)} ${(top + k * step).toFixed(1)}`);
      const right = prof.map((w, k) => `${(cx[i] + w).toFixed(1)} ${(top + k * step).toFixed(1)}`).reverse();
      const [r, g, b] = hex(p[i]);
      s += `<path d="M${left.join(" L")} L${right.join(" L")} Z" fill="rgba(${r},${g},${b},0.35)"` +
           ` stroke="rgba(${r},${g},${b},0.95)" stroke-width="1"/>`;
      // Neutral IQR box + median tick, mirroring the real plot's markers.
      const q3 = top + 2.2 * step, q1 = top + 4.6 * step, med = top + 3.4 * step;
      s += `<rect class="tlp-iqr" x="${cx[i] - 2.6}" y="${q3.toFixed(1)}" width="5.2" height="${(q1 - q3).toFixed(1)}"/>`;
      s += `<line class="tlp-contrast" x1="${cx[i] - 2.6}" y1="${med.toFixed(1)}" x2="${cx[i] + 2.6}" y2="${med.toFixed(1)}" stroke-width="1.6"/>`;
    });
    return this._svg(s,
      `--tlp-iqr-d:${N.iqrDark};--tlp-iqr-l:${N.iqrLight};--tlp-con-d:${N.contrastDark};--tlp-con-l:${N.contrastLight}`);
  },

  // =======================================================================
  // Marker Dot Plot — gene labels beside a dot matrix.
  // Colours: viridis (colors.js), the exact LUT the real dot plot samples.
  // Dot radius suggests percent-expressing, as in the real plot.
  // =======================================================================
  "marker-dotplot"() {
    const lut = (typeof viridis === "function") ? viridis : () => [70, 180, 140];
    const genes = ["MKI67", "CD3D", "EPCAM"];
    // [colour t, size t] per (gene row, group column) — fixed, illustrative.
    const cells = [
      [[0.92, 1.0], [0.35, 0.45], [0.15, 0.25]],
      [[0.20, 0.30], [0.85, 0.9], [0.30, 0.4]],
      [[0.12, 0.2], [0.28, 0.35], [0.95, 1.0]],
    ];
    let s = "";
    genes.forEach((g, r) => {
      const y = 15 + r * 17;
      s += `<text class="tlp-lbl" x="3" y="${y + 2.4}">${g}</text>`;
      cells[r].forEach(([ct, st], c) => {
        const x = 48 + c * 14;
        s += `<circle cx="${x}" cy="${y}" r="${(2.2 + st * 3.6).toFixed(2)}" fill="${this._rgb(lut(ct))}"/>`;
      });
    });
    return this._svg(s);
  },

  // =======================================================================
  // Expression Landscape — the tool's own default "Cells" view: one column per
  // expression-positive cell, standing at that cell's own spatial coordinate
  // over the flat tissue footprint, while zero-expression cells stay as flat
  // baseline points. HEIGHT is the selected gene's expression; COLOUR is the
  // categorical field (cell type) and never the height. That is exactly the
  // split VIEWER.enterLandscape paints: elevation from the gene buffer,
  // colour from the shared categorical paint pipeline.
  //
  // Colours: paletteForN() / HC_COLORS from colors.js — the same categorical
  // palette the real landscape resolves through its "Color by" descriptor.
  // The only thing that varies with expression is a lift toward white on the
  // cell caps, so a bright cap always means a tall column and nothing else.
  //
  // Construction: a fixed jittered lattice of cells, obliquely projected. All
  // cells of one category share ONE stroked path — ordinary segments for the
  // shafts, zero-length round-capped segments for the caps — so the whole
  // cloud costs a couple of dozen elements instead of one per cell. Cells are
  // emitted back to front inside a category, and the categories themselves are
  // emitted back to front, so a nearer group covers the ones behind it. The
  // categories are spatially coherent, which is what makes that enough.
  // =======================================================================
  // Seeds of the spatial domains that carry the categorical colour. Fixed
  // literals: a preview must never imply anything about a loaded dataset.
  _LS_SEEDS: [[-0.55, -0.28], [0.42, 0.12], [0.02, -0.64],
              [-0.18, 0.58], [0.64, -0.46], [-0.66, 0.26]],
  _LS_ZERO: 0.10,                 // below this a cell has no column at all
  _LS_TIERS: [0.62, 0.30],        // cap-brightness breakpoints, high -> low
  _LS_LIFT: [0.55, 0.28, 0.08],   // how far each tier is lifted toward white

  // Expression of the selected gene at a lattice point, 0..1. Three separated
  // peaks, so the preview shows what the real landscape shows: several
  // spatially distinct high-expression regions, not one hill.
  _landscapeH(u, v) {
    const g = (du, dv, s) => Math.exp(-(du * du + dv * dv) / (2 * s * s));
    const h = 1.00 * g(u + 0.46, v + 0.34, 0.26)     // main peak
            + 0.88 * g(u - 0.44, v - 0.30, 0.23)     // second peak, nearer
            + 0.60 * g(u - 0.14, v + 0.66, 0.19)     // third peak, right
            + 0.04 * Math.cos(3.4 * u + 1.1) * Math.cos(3.1 * v - 0.4);
    return Math.max(0, Math.min(1, h));
  },
  // Organic tissue footprint, so the cloud never reads as a rectangle.
  _landscapeR(a) {
    return 0.86 + 0.10 * Math.cos(2 * a + 0.6) + 0.06 * Math.sin(3 * a - 1.2);
  },
  _landscapeIn(u, v) {
    return Math.hypot(u, v) <= this._landscapeR(Math.atan2(v, u));
  },
  // Spatial domain -> category index: nearest seed, so categories come out as
  // coherent regions the way cell types do in a real section.
  _landscapeCat(u, v) {
    let best = 0, bd = Infinity;
    this._LS_SEEDS.forEach(([sx, sy], i) => {
      const d = (u - sx) ** 2 + (v - sy) ** 2;
      if (d < bd) { bd = d; best = i; }
    });
    return best;
  },

  // THE ONE SET OF CELLS. Pulled out of the small preview so the expanded card
  // can draw the SAME specimen without a second, slightly different copy of
  // it: one seed, one jittered lattice, one height field, one category map,
  // cached. A renderer projects it; nothing regenerates it.
  _landscapeCells() {
    if (this._lsCache) return this._lsCache;
    const rnd = this._rand(20260816);
    const N = 17, step = 2 / N;
    const cells = [];
    for (let j = 0; j < N; j++) {
      for (let i = 0; i < N; i++) {
        const u = -1 + (i + 0.5 + (rnd() - 0.5) * 0.9) * step;
        const v = -1 + (j + 0.5 + (rnd() - 0.5) * 0.9) * step;
        if (!this._landscapeIn(u, v)) continue;
        cells.push({ u, v, d: u + v, h: this._landscapeH(u, v), t: this._landscapeCat(u, v) });
      }
    }
    cells.sort((a, b) => a.d - b.d);          // back to front
    this._lsCache = cells;
    return cells;
  },

  // The category palette and the two colour helpers both landscape renderers
  // need, in one place.
  _landscapePalette() {
    const NT = this._LS_SEEDS.length;
    const pal = (typeof paletteForN === "function") ? paletteForN(NT)
      : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4"];
    const hex = (h) => { const n = h.replace("#", "");
      return n.length === 3 ? n.split("").map(c => parseInt(c + c, 16))
                            : [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)); };
    return { NT, pal, hex, lift: (c, t) => this._rgb(c.map(x => Math.round(x + (255 - x) * t))) };
  },

  // THE CELLS VIEW, drawn into whatever projection it is handed. `geo` is only
  // the camera — {CX, CY, SX, SY, HZ} — so the small card and the expanded one
  // differ by a scale factor and by nothing else: same cells, same angle, same
  // footprint, same colours, same tiers.
  _landscapeCellsBody(geo) {
    const { NT, pal, hex, lift } = this._landscapePalette();
    const { CX, CY, SX, SY, HZ } = geo;
    const px = (u, v) => CX + (u - v) * SX;
    const py = (u, v, h) => CY + (u + v) * SY - h * HZ;
    const at = (u, v, h) => `${px(u, v).toFixed(1)} ${py(u, v, h).toFixed(1)}`;
    const cells = this._landscapeCells();
    // Stroke widths scale with the camera. `+(...).toFixed(2)` yields a NUMBER,
    // so at the small card's own k = 1 it prints the unscaled widths exactly.
    const k = SX / 28, sw = (w) => +(w * k).toFixed(2);

    // Category groups, themselves ordered back to front by their mean depth.
    const groups = [];
    for (let t = 0; t < NT; t++) {
      const own = cells.filter(c => c.t === t);
      if (!own.length) continue;
      groups.push({ t, own, d: own.reduce((s, c) => s + c.d, 0) / own.length });
    }
    groups.sort((a, b) => a.d - b.d);

    let body = "";
    // 1. Zero-expression cells: flat points on the tissue plane, drawn first
    //    and dim, exactly as the real view's baseline PointCloudLayer reads.
    for (const g of groups) {
      const flat = g.own.filter(c => c.h < this._LS_ZERO);
      if (!flat.length) continue;
      const d = flat.map(c => `M${at(c.u, c.v, 0)}L${at(c.u, c.v, 0)}`).join("");
      body += `<path d="${d}" fill="none" stroke="${this._rgb(hex(pal[g.t]))}"` +
              ` stroke-opacity="0.5" stroke-width="${sw(1.1)}" stroke-linecap="round"/>`;
    }
    // 2. Columns, one shaft path plus one cap path per brightness tier.
    for (const g of groups) {
      const col = g.own.filter(c => c.h >= this._LS_ZERO);
      if (!col.length) continue;
      const base = hex(pal[g.t]);
      const shafts = col.map(c => `M${at(c.u, c.v, 0)}L${at(c.u, c.v, c.h)}`).join("");
      body += `<path d="${shafts}" fill="none" stroke="${this._rgb(base)}"` +
              ` stroke-opacity="0.85" stroke-width="${sw(0.9)}"/>`;
      this._LS_LIFT.forEach((t, ti) => {
        const hi = ti === 0 ? Infinity : this._LS_TIERS[ti - 1];
        const lo = ti < this._LS_TIERS.length ? this._LS_TIERS[ti] : 0;
        const caps = col.filter(c => c.h < hi && c.h >= lo);
        if (!caps.length) return;
        const d = caps.map(c => `M${at(c.u, c.v, c.h)}L${at(c.u, c.v, c.h)}`).join("");
        body += `<path d="${d}" fill="none" stroke="${lift(base, t)}"` +
                ` stroke-width="${sw(1.45)}" stroke-linecap="round"/>`;
      });
    }
    return body;
  },

  // The small card: the cells view in its own 86x64 camera.
  // SX/SY are tuned so the widest footprint diagonal and the tallest column
  // both stay inside the box.
  landscape() {
    return this._svg(this._landscapeCellsBody(
      { CX: 43, CY: 46, SX: 28, SY: 10.4, HZ: 23 }));
  },

  // THE SMOOTH VIEW — the same specimen, the same camera, the same height
  // field, rendered the way the real Smooth Landscape renders.
  //
  // NOT A BLUR OF THE CELLS PICTURE. VIEWER's own description of the mode is
  // "local Gaussian-weighted MEAN expression on a regular grid", so that is
  // what is built here: the field is resampled on a REGULAR lattice (the
  // jittered cell positions are exactly what smoothing replaces), a separable
  // Gaussian is run over that grid in GRID CELLS — which is the unit
  // VIEWER.landscape.smoothSigma is measured in — and the result is drawn as
  // one connected surface of quads rather than as free-standing columns.
  //
  // The peaks therefore stand where the tall columns stand, because both read
  // _landscapeH; the footprint is the same _landscapeIn; the colours are the
  // same category palette. Only the representation differs, which is exactly
  // what the real switch changes.
  _landscapeSmoothBody(geo, sigmaCells) {
    const { pal, hex, lift } = this._landscapePalette();
    const { CX, CY, SX, SY, HZ } = geo;
    const px = (u, v) => CX + (u - v) * SX;
    const py = (u, v, h) => CY + (u + v) * SY - h * HZ;
    const G = 26, step = 2 / G;
    const uAt = (i) => -1 + (i + 0.5) * step;
    // 1. resample the field on the regular grid, inside the footprint only.
    const raw = [], inside = [];
    for (let j = 0; j <= G; j++) {
      raw[j] = []; inside[j] = [];
      for (let i = 0; i <= G; i++) {
        const u = uAt(i), v = uAt(j);
        inside[j][i] = this._landscapeIn(u, v);
        raw[j][i] = inside[j][i] ? this._landscapeH(u, v) : 0;
      }
    }
    // 2. separable Gaussian over the grid, sigma in GRID CELLS. Weights are
    //    renormalised per sample over the taps that fall inside the footprint,
    //    so the rim is not dragged down towards zero by outside grid points —
    //    the same reason a weighted local mean is a mean and not a sum.
    const sg = Math.max(0.35, sigmaCells || 1);
    const R = Math.max(1, Math.ceil(sg * 2.5));
    const w = [];
    for (let d = -R; d <= R; d++) w.push(Math.exp(-(d * d) / (2 * sg * sg)));
    const pass = (src) => {
      const out = [];
      for (let j = 0; j <= G; j++) {
        out[j] = [];
        for (let i = 0; i <= G; i++) {
          let acc = 0, wt = 0;
          for (let d = -R; d <= R; d++) {
            const k = i + d;
            if (k < 0 || k > G || !inside[j][k]) continue;
            acc += src[j][k] * w[d + R]; wt += w[d + R];
          }
          out[j][i] = wt ? acc / wt : 0;
        }
      }
      return out;
    };
    const transpose = (m) => m[0].map((_, i) => m.map(r => r[i]));
    const smooth = transpose(pass(transpose(pass(raw))));
    // 3. one quad per grid cell whose four corners are inside, painted back to
    //    front so the surface occludes itself the way a solid would.
    const quads = [];
    for (let j = 0; j < G; j++) {
      for (let i = 0; i < G; i++) {
        if (!(inside[j][i] && inside[j][i + 1] && inside[j + 1][i] && inside[j + 1][i + 1])) continue;
        const u0 = uAt(i), u1 = uAt(i + 1), v0 = uAt(j), v1 = uAt(j + 1);
        const h = (smooth[j][i] + smooth[j][i + 1] + smooth[j + 1][i] + smooth[j + 1][i + 1]) / 4;
        quads.push({
          d: u0 + v0, h,
          t: this._landscapeCat((u0 + u1) / 2, (v0 + v1) / 2),
          pts: [[u0, v0, smooth[j][i]], [u1, v0, smooth[j][i + 1]],
                [u1, v1, smooth[j + 1][i + 1]], [u0, v1, smooth[j + 1][i]]],
        });
      }
    }
    quads.sort((a, b) => a.d - b.d);
    const k = SX / 28;
    let body = "";
    for (const q of quads) {
      const d = q.pts.map(([u, v, h], n) =>
        `${n ? "L" : "M"}${px(u, v).toFixed(1)} ${py(u, v, h).toFixed(1)}`).join("") + "Z";
      // Height lifts the facet towards white on the SAME tier breakpoints the
      // columns' caps use, so a high place looks high in both views.
      const t = q.h >= this._LS_TIERS[0] ? this._LS_LIFT[0]
              : (q.h >= this._LS_TIERS[1] ? this._LS_LIFT[1] : this._LS_LIFT[2]);
      body += `<path d="${d}" fill="${lift(hex(pal[q.t]), t)}" fill-opacity="0.95"` +
              ` stroke="${lift(hex(pal[q.t]), t)}" stroke-width="${+(0.25 * k).toFixed(2)}"` +
              ` stroke-linejoin="round"/>`;
    }
    return body;
  },

  // =======================================================================
  // Niche Enrichment — schematic log2 fold-enrichment heatmap.
  // Colours: icefire (colors.js), the diverging LUT the real enrichment
  // heatmap uses, centred on 0.5 = no enrichment.
  // =======================================================================
  "niche-enrichment"() {
    const lut = (typeof icefire === "function") ? icefire : () => [128, 128, 128];
    const t = [
      [0.92, 0.30, 0.55, 0.15],
      [0.20, 0.85, 0.45, 0.62],
      [0.50, 0.40, 0.10, 0.95],
    ];
    const cw = 18, ch = 15, x0 = 8, y0 = 8;
    let s = "";
    t.forEach((row, r) => row.forEach((v, c) => {
      s += `<rect x="${x0 + c * cw}" y="${y0 + r * ch}" width="${cw - 1.5}" height="${ch - 1.5}" rx="1" fill="${this._rgb(lut(v))}"/>`;
    }));
    return this._svg(s);
  },

  // =======================================================================
  // Section Comparison — shared upper half for BOTH launcher cards: a cell
  // cloud with the cutting plane through it. The lower half is what each card
  // actually produces, so the two previews read as one family that differs
  // only in its output.
  //
  // The cloud is drawn in shells — core, middle, rim — so the plane visibly
  // cuts through a layered object rather than a uniform blob. Cells are drawn
  // back to front, so nearer ones cover the ones behind.
  // =======================================================================
  // The three populations both section previews share. Entries 0, 1 and 3 of
  // the categorical palette rather than its first three: adjacent entries 1
  // (green) and 2 (yellow) sit close enough in luminance that at 0.9px per
  // cell the middle and outer shells stop separating. Skipping one keeps the
  // colours inside the real palette while staying legible at 86x64.
  _sectionCats() {
    const p = (typeof paletteForN === "function") ? paletteForN(4)
            : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
    return [p[0], p[1], p[3]];
  },

  _sectionCloud(cx, cy, rx, ry, n, cols) {
    const rnd = this._rand(7311);
    const cells = [];
    for (let i = 0; i < n; i++) {
      // Rejection-sampled inside the unit sphere, then stretched onto the
      // ellipsoid: sampling the cube directly would pile cells into the
      // corners and the shells would stop reading as shells.
      let x, y, z, q;
      do { x = rnd() * 2 - 1; y = rnd() * 2 - 1; z = rnd() * 2 - 1; q = x * x + y * y + z * z; }
      while (q > 1);
      const rad = Math.sqrt(q);
      cells.push({ x, y, z, f: cols[rad < 0.4 ? 0 : (rad < 0.78 ? 1 : 2)] });
    }
    cells.sort((a, b) => a.z - b.z);
    let s = "";
    for (const p of cells) {
      s += `<circle cx="${(cx + p.x * rx + p.z * rx * 0.18).toFixed(1)}"` +
           ` cy="${(cy + p.y * ry - p.z * ry * 0.36).toFixed(1)}" r="0.9" fill="${p.f}"/>`;
    }
    // The cutting plane, in the same oblique projection as the cells.
    const q = [[-1.15, -1], [1.15, -1], [1.15, 1], [-1.15, 1]]
      .map(([u, w]) => `${(cx + u * rx + w * rx * 0.18).toFixed(1)} ${(cy - w * ry * 0.36).toFixed(1)}`);
    return s + `<path class="tlp-sec-plane" d="M${q.join("L")}Z"/>`;
  },

  // Categorical Composition — one stacked bar per section. That is literally
  // what the tool draws (see sections.js's stacked-bar composition chart).
  // Colours: paletteForN(), the categorical palette the real chart paints its
  // segments from, and the same three the cloud's shells use — so a shell in
  // the cloud and a segment in a bar are the same population.
  "section-comparison"() {
    const c = this._sectionCats();
    let s = this._sectionCloud(43, 20, 25, 13, 90, c);
    // One category recedes while another takes over and a third appears, so
    // the four bars read as an ordered pass THROUGH the object rather than
    // four unrelated samples.
    const comp = [
      [[0.72, 0], [0.28, 1]],
      [[0.44, 0], [0.56, 1]],
      [[0.12, 0], [0.55, 1], [0.33, 2]],
      [[0.00, 0], [0.82, 1], [0.18, 2]],
    ];
    comp.forEach((bar, i) => {
      let x = 10;
      bar.forEach(([f, ci]) => {
        const w = f * 66;
        if (w > 0.2) {
          s += `<rect x="${x.toFixed(1)}" y="${40 + i * 6}" width="${w.toFixed(1)}"` +
               ` height="4" fill="${c[ci]}"/>`;
        }
        x += w;
      });
    });
    return this._svg(s);
  },

  // Gene Expression — the same cloud, but the lower half is the metric chart:
  // one point per section joined into a smooth curve, in the Gradient tool's
  // line-chart idiom.
  // Colours AND the dashed median come from SECTIONS_METRIC_INFO in
  // sections.js — the real chart's single source of truth for its three
  // metrics — and the smoothing is gradient.js's own catmullRomSample2D, so
  // the curve bends exactly like the chart it stands for.
  "section-gene-comparison"() {
    const SER = (typeof SECTIONS_METRIC_INFO !== "undefined") ? SECTIONS_METRIC_INFO
      : { mean: { color: "#6FE0BD", dash: false }, median: { color: "#9b59b6", dash: true },
          pctExpr: { color: "#FFB74D", dash: false } };
    const ORDER = (typeof SECTIONS_METRIC_ORDER !== "undefined") ? SECTIONS_METRIC_ORDER
      : ["mean", "median", "pctExpr"];
    // Mean and median rise together and peak late; % expressing peaks earlier
    // and falls away — three metrics that do NOT simply track one another.
    const VALS = { mean: [0.30, 0.62, 0.88, 0.45], median: [0.22, 0.50, 0.72, 0.38],
                   pctExpr: [0.55, 0.80, 0.58, 0.24] };
    const X0 = 12, X1 = 74, Y0 = 58, HH = 19;
    const xs = [0, 1, 2, 3].map((i) => X0 + (i / 3) * (X1 - X0));

    const c = this._sectionCats();
    let s = this._sectionCloud(43, 19, 25, 12, 90, c);
    s += `<path class="tlp-sec-axis" d="M${X0 - 3} ${Y0}L${X1 + 3} ${Y0}"/>`;
    xs.forEach((x) => { s += `<path class="tlp-sec-axis" d="M${x} ${Y0}L${x} ${Y0 + 2.5}"/>`; });

    for (const key of ORDER) {
      const info = SER[key], vals = VALS[key];
      if (!info || !vals) continue;
      const pts = vals.map((val, i) => [xs[i], Y0 - val * HH]);
      const sm = (typeof catmullRomSample2D === "function")
        ? catmullRomSample2D(pts, 6) : pts;
      const d = sm.map((p, i) => `${i ? "L" : "M"}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join("");
      s += `<path d="${d}" fill="none" stroke="${info.color}" stroke-width="1.4"` +
           ` stroke-linecap="round" stroke-linejoin="round"` +
           `${info.dash ? ' stroke-dasharray="2.5 2"' : ""}/>`;
      // A marker per section, so the four samples stay countable under the
      // smoothing.
      pts.forEach((p) => {
        s += `<circle cx="${p[0].toFixed(1)}" cy="${p[1].toFixed(1)}" r="1.3" fill="${info.color}"/>`;
      });
    }
    return this._svg(s);
  },

  // =======================================================================
  // Ridgeline Plot — stacked density curves, one per cell group.
  //
  // Geometry and paint are taken from the real renderer in tabs.js so the card
  // reads as the same picture:
  //   * one baseline per group, stacked top to bottom at a constant `step`;
  //   * amplitude = step * 1.55 (CONTINUOUS_RIDGE_AMP_RATIO), which is what
  //     makes the ridges OVERLAP by (amplitude - step);
  //   * two paths per row — an opaque backing filled with the card background
  //     first, then the translucent shape. That backing is what makes a nearer
  //     ridge occlude the one above it instead of showing through;
  //   * fill-opacity 0.28 with a same-colour stroke, as .cont-ridge-shape;
  //   * every curve normalised to its OWN peak, exactly as the plot's own note
  //     states, so height never encodes group size.
  //
  // Colours: paletteForN() / HC_COLORS, the fallback palette the real plot
  // uses when a descriptor brings no colours of its own.
  //
  // The six curves are fixed literals differing in position, width and shape
  // (one bimodal, one skewed) — the three things the card's own text promises.
  // No axis, labels or counts: at 86x64 they would be unreadable.
  // =======================================================================
  "ridgeline-plot"() {
    const N = 6, TOP = 5, STEP = 8, AMP = 8 * 1.55;
    const X0 = 6, W = 74, SAMPLES = 28;
    const p = (typeof paletteForN === "function") ? paletteForN(N)
      : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4"];
    // [centre, width, secondary centre, secondary weight] in 0..1 of the axis.
    const shapes = [
      [0.30, 0.11, null, 0],
      [0.44, 0.09, null, 0],
      [0.55, 0.17, null, 0],      // broad and flat
      [0.38, 0.08, 0.68, 0.75],   // bimodal
      [0.62, 0.07, 0.74, 0.35],   // skewed by a shoulder
      [0.70, 0.12, null, 0],
    ];
    const bell = (t, c, w) => Math.exp(-((t - c) * (t - c)) / (2 * w * w));

    let s = "";
    shapes.forEach(([c1, w1, c2, k], row) => {
      const baseline = TOP + row * STEP + AMP;
      const ys = [];
      let peak = 0;
      for (let i = 0; i < SAMPLES; i++) {
        const t = i / (SAMPLES - 1);
        const v = bell(t, c1, w1) + (c2 == null ? 0 : k * bell(t, c2, w1 * 1.2));
        ys.push(v);
        if (v > peak) peak = v;
      }
      let d = `M${X0} ${baseline.toFixed(1)}`;
      for (let i = 0; i < SAMPLES; i++) {
        const x = X0 + (i / (SAMPLES - 1)) * W;
        const y = baseline - (ys[i] / peak) * AMP;
        d += `L${x.toFixed(1)} ${y.toFixed(1)}`;
      }
      d += `L${(X0 + W).toFixed(1)} ${baseline.toFixed(1)}Z`;
      s += `<line class="tlp-ridge-base" x1="${X0}" y1="${baseline.toFixed(1)}"` +
           ` x2="${X0 + W}" y2="${baseline.toFixed(1)}"/>` +
           `<path class="tlp-ridge-back" d="${d}"/>` +
           `<path class="tlp-ridge-shape" d="${d}" fill="${p[row]}" stroke="${p[row]}"/>`;
    });
    return this._svg(s);
  },

  // =======================================================================
  // Colocalization — compact matrix with a visibly stronger diagonal.
  // Colours: viridis (colors.js), the same LUT + `.viridis` colourbar the
  // real colocalization heatmap uses.
  // =======================================================================
  colocalization() {
    const lut = (typeof viridis === "function") ? viridis : () => [70, 180, 140];
    // Off-diagonal values stay well below the diagonal so the self-neighbour
    // band is unmistakably the strongest part of the matrix.
    const off = [
      [0, 0.18, 0.07, 0.24],
      [0.13, 0, 0.28, 0.05],
      [0.09, 0.31, 0, 0.16],
      [0.21, 0.04, 0.14, 0],
    ];
    const n = 4, cs = 13, x0 = 17, y0 = 6;
    let s = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
      const v = r === c ? 0.95 : off[r][c];
      s += `<rect x="${x0 + c * cs}" y="${y0 + r * cs}" width="${cs - 1.4}" height="${cs - 1.4}" rx="1" fill="${this._rgb(lut(v))}"/>`;
    }
    return this._svg(s);
  },

  // =======================================================================
  // Distance Gradient — an A-to-B path plus two smooth profile curves.
  // Colours: A_VS_OUTLINE_COLOR and SECTOR_PALETTE from gradient.js.
  // =======================================================================
  "distance-gradient"() {
    const axis = (typeof A_VS_OUTLINE_COLOR === "string") ? A_VS_OUTLINE_COLOR : "#3d5afe";
    const pal = (typeof SECTOR_PALETTE !== "undefined" && SECTOR_PALETTE) ? SECTOR_PALETTE : ["#e74c3c", "#f39c12", "#f1c40f", "#2ecc71"];
    let s = "";
    // A -> B path across the top, with the real tool's endpoint styling.
    s += `<line x1="12" y1="14" x2="74" y2="14" stroke="${axis}" stroke-width="1.4" stroke-dasharray="3 2.5"/>`;
    s += `<circle cx="12" cy="14" r="3.2" fill="${axis}" stroke="#fff" stroke-width="1.2"/>`;
    s += `<circle cx="74" cy="14" r="3.2" fill="#fff" stroke="${axis}" stroke-width="1.6"/>`;
    // Two smooth profiles along that axis.
    const curve = (d, col) => `<path d="${d}" fill="${col}" opacity="0.18"/>` +
                              `<path d="${d.replace(/ L74 56 L12 56 Z$/, "")}" fill="none" stroke="${col}" stroke-width="1.5"/>`;
    s += curve("M12 50 C28 30,36 26,48 34 C58 41,64 46,74 44 L74 56 L12 56 Z", pal[0]);
    s += curve("M12 44 C26 46,34 50,46 44 C58 38,64 30,74 32 L74 56 L12 56 Z", pal[3]);
    return this._svg(s);
  },

  // =======================================================================
  // Region Comparison — a small volcano-shaped point distribution.
  // Colours: VOLCANO_COLORS from compare.js (neutral / enriched-in-A /
  // enriched-in-B), the exact values the real volcano paints with.
  // =======================================================================
  "lasso-comparison"() {
    const V = (typeof VOLCANO_COLORS === "object" && VOLCANO_COLORS) ? VOLCANO_COLORS : {
      neutralDark: "rgba(100,100,120,0.5)", neutralLight: "rgba(160,160,175,0.5)",
      upA: "rgba(61,90,254,0.85)", upB: "rgba(255,152,0,0.85)",
    };
    const rnd = this._rand(20260731);
    let s = "";
    // Neutral cloud: low significance, centred on zero fold-change.
    for (let i = 0; i < 34; i++) {
      const fc = (rnd() + rnd() + rnd() - 1.5) * 15;         // ~normal about 0
      const y = 54 - Math.abs(fc) * 0.5 - rnd() * 14;
      s += `<circle class="tlp-vol-n" cx="${(43 + fc).toFixed(1)}" cy="${Math.max(20, y).toFixed(1)}" r="1.3"` +
           ` style="--d:${V.neutralDark};--l:${V.neutralLight}"/>`;
    }
    // Significant wings.
    const wing = (sign, col) => {
      let o = "";
      for (let i = 0; i < 7; i++) {
        const fc = 17 + rnd() * 16, y = 30 - rnd() * 18;
        o += `<circle cx="${(43 + sign * fc).toFixed(1)}" cy="${Math.max(5, y).toFixed(1)}" r="1.7" fill="${col}"/>`;
      }
      return o;
    };
    s += wing(-1, V.upA) + wing(1, V.upB);
    return this._svg(s);
  },

  // =======================================================================
  // Pathway Scoring — a tissue-like cloud coloured by the module score,
  // with a compact scale strip.
  // Colours: icefire (colors.js) — the same LUT `_renderPathway` paints with
  // and the same `.icefire` colourbar it shows.
  // =======================================================================
  "pathway-gallery"() {
    const lut = (typeof icefire === "function") ? icefire : () => [128, 128, 128];
    const rnd = this._rand(7723);
    let s = "";
    for (let i = 0; i < 78; i++) {
      const a = rnd() * Math.PI * 2, rr = Math.sqrt(rnd());
      const x = 43 + Math.cos(a) * rr * 34, y = 27 + Math.sin(a) * rr * 19;
      // Score varies smoothly with position — schematic, not computed.
      const t = Math.max(0, Math.min(1, 0.5 + (x - 43) / 80 + (rnd() - 0.5) * 0.18));
      s += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="1.7" fill="${this._rgb(lut(t))}"/>`;
    }
    // Compact scale indicator, built from the same LUT.
    s += `<defs><linearGradient id="tlp-pw"><stop offset="0%" stop-color="${this._rgb(lut(0))}"/>` +
         `<stop offset="25%" stop-color="${this._rgb(lut(0.25))}"/><stop offset="50%" stop-color="${this._rgb(lut(0.5))}"/>` +
         `<stop offset="75%" stop-color="${this._rgb(lut(0.75))}"/><stop offset="100%" stop-color="${this._rgb(lut(1))}"/>` +
         `</linearGradient></defs>`;
    s += `<rect x="18" y="54" width="50" height="4" rx="1.5" fill="url(#tlp-pw)"/>`;
    return this._svg(s);
  },

  // =======================================================================
  // Cell-Type Distribution — ranked composition bars.
  // Colours: paletteForN() / HC_COLORS, the categorical palette the real
  // distribution bars are tinted with.
  // =======================================================================
  "celltype-distribution"() {
    const p = (typeof paletteForN === "function") ? paletteForN(5) : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231"];
    const w = [66, 50, 37, 24, 14];
    let s = "";
    w.forEach((width, i) => {
      const y = 8 + i * 10;
      s += `<rect x="8" y="${y}" width="${width}" height="6" rx="1.5" fill="${p[i]}" opacity="0.85"/>`;
    });
    return this._svg(s);
  },

  // =======================================================================
  // Spatial Gene Patterns — the ONE raster preview.
  //
  // Every other preview here is inline SVG because it can be drawn from the
  // real tool's own palette. This one is a rendered illustration of the
  // k-nearest-neighbour neighbourhood the analysis is built on, which is not
  // reducible to a handful of primitives, so it is served as a file rather
  // than redrawn badly. It goes through the SAME mount() and the SAME preview
  // box; only the returned element differs.
  //
  // The source is 1290x960 — exactly 15x the 86x64 box, so the aspect ratio
  // matches to the pixel and object-fit never has to crop or stretch. 15x also
  // leaves it sharp far beyond any real device pixel ratio.
  //
  // Path is relative to the served root (serve.py maps /static/<rel> to
  // frontend/<rel>). Image names carry a ?v= because PNGs are served with a
  // one-day cache; scripts and stylesheets are served no-store and need none.
  PREVIEW_IMG_BASE: "/static/assets/tool-previews/",

  // Decorative like every other preview: empty alt + role="presentation" keep
  // it out of the accessible name, which the card's aria-label already owns.
  _img(file) {
    return `<img class="tlp tlp-img" src="${this.PREVIEW_IMG_BASE}${file}"` +
           ` alt="" role="presentation" draggable="false" decoding="async" loading="lazy">`;
  },

  "spatial-gene-patterns"() {
    return this._img("neighbourhood-graph.png?v=1");
  },

  // =======================================================================
  // Split Distribution — the same geometry diffexp.js draws, at box scale.
  //
  // The real plot (diffexp.js _violinsHtml) gives each gene a slot with a
  // vertical centre axis and mirrors two KDE half-densities around it: group A
  // to the left with colour A, group B to the right with colour B, each path
  // running from the baseline at expression 0 up to the top of the shared y
  // domain and closed back onto the axis, so the two halves share the centre
  // line exactly. This redraws that at 86x64 with two genes.
  //
  // Colours: paletteForN(2) — the shared categorical palette the analysis
  // itself falls back to for its two groups (diffexp.js _colorFor). Fill
  // opacity and stroke width mirror .de-v-half via .tlp-dev-half in the CSS.
  //
  // The half widths are fixed literals, not statistics: two genes with clearly
  // different position, spread and shape per side. Nothing here is computed
  // from data and no number the real plot does not show is implied.
  // =======================================================================
  "split-violin-plot"() {
    const p = (typeof paletteForN === "function") ? paletteForN(2) : ["#e6194b", "#3cb44b"];
    const N = 24;                       // KDE samples per half, as a polyline
    const top = 7, bottom = 51;         // the shared y domain, 0 at the BOTTOM
    const H = bottom - top;
    // Per gene: the centre x, the half width, and one lobe per side given as
    // [mode, spread, peak]. Gene 1 is a POSITION difference — the two modes sit
    // at clearly different expression levels. Gene 2 is a SPREAD difference —
    // both centred, but A is broad and shallow while B is concentrated.
    const genes = [
      { cx: 26, hw: 15, a: [0.30, 0.15, 1.00], b: [0.62, 0.17, 0.95] },
      { cx: 62, hw: 15, a: [0.46, 0.30, 0.55], b: [0.44, 0.12, 1.00] },
    ];
    const lobe = (t, [mode, spread]) => Math.exp(-((t - mode) ** 2) / (2 * spread * spread));
    const half = (g, side, sign, peak) => {
      let d = `M ${g.cx} ${bottom}`;
      for (let k = 0; k < N; k++) {
        const t = k / (N - 1);
        // Divided by the SHARED peak, exactly as the real renderer does
        // (`arr[k] / peak`, where peak is the maximum over BOTH halves). That
        // is what makes a shallower distribution genuinely narrower here
        // instead of both sides filling the same width.
        const x = g.cx + sign * (side[2] * lobe(t, side)) / peak * g.hw;
        d += ` L ${x.toFixed(2)} ${(bottom - t * H).toFixed(2)}`;
      }
      return d + ` L ${g.cx} ${top} Z`;
    };
    let s = "";
    for (const g of genes) {
      const peak = Math.max(g.a[2], g.b[2]);
      s += `<path class="tlp-dev-half" d="${half(g, g.a, -1, peak)}" fill="${p[0]}" stroke="${p[0]}"/>`;
      s += `<path class="tlp-dev-half" d="${half(g, g.b, 1, peak)}" fill="${p[1]}" stroke="${p[1]}"/>`;
      // The centre axis, drawn last so it reads as the shared spine.
      s += `<line class="tlp-dev-axis" x1="${g.cx}" y1="${top}" x2="${g.cx}" y2="${bottom}"/>`;
    }
    // The baseline the halves stand on, mirroring the plot's zero line.
    s += `<line class="tlp-dev-axis" x1="6" y1="${bottom}" x2="80" y2="${bottom}"/>`;
    return this._svg(s);
  },

  // =======================================================================
  // Gating (gating.js): a two-channel density plot with a gate on it.
  //
  // Three seeded point clouds — a large double-negative population, a
  // double-positive one and a small intermediate — coloured from viridis, the
  // ramp the real plot bins with (GENE_CMAP), denser toward each cloud's
  // centre as the real log-density is. The gate is the accent rectangle round
  // the double-positive cloud, the default a new gate starts from. Nothing is
  // read from the dataset; the axes are bare, as in every other preview.
  // =======================================================================
  gating() {
    const r = this._rand(7);
    let dots = "";
    const cloud = (cx, cy, sx, sy, n) => {
      for (let k = 0; k < n; k++) {
        const u = r() + r() + r() - 1.5, v = r() + r() + r() - 1.5;   // ~normal, bounded
        const t = Math.max(0, 1 - Math.hypot(u, v) / 1.4);
        const c = (typeof GENE_CMAP !== "undefined") ? GENE_CMAP.color(0.3 + 0.7 * t, "viridis") : [72, 160, 150];
        dots += `<circle cx="${(cx + u * sx).toFixed(1)}" cy="${(cy + v * sy).toFixed(1)}" r="1.3" fill="${this._rgb(c)}"/>`;
      }
    };
    cloud(24, 46, 9, 7, 70);
    cloud(60, 20, 8, 7, 45);
    cloud(58, 48, 6, 5, 18);
    return this._svg(
      `<line x1="8" y1="58" x2="80" y2="58" style="stroke: var(--border)"/>` +
      `<line x1="8" y1="6" x2="8" y2="58" style="stroke: var(--border)"/>` +
      dots +
      `<rect x="47" y="9" width="30" height="24" rx="1" fill="none" style="stroke: var(--accent)" stroke-width="1.4"/>`);
  },

  // =======================================================================
  // Multi-omics Analysis (multiomics.js): one feature in modality A against
  // modality B. Left, seeded spots along a coupled band, each coloured by its
  // joint state; right, the nine-state legend those colours come from, A high
  // at the top and B high at the right, as the States result draws it. The
  // colours are MO_MATH.bivariateColor, the palette States paints with.
  // =======================================================================
  "multiomics-analysis"() {
    const col = (k) => {
      if (typeof MO_MATH !== "undefined" && MO_MATH.bivariateColor) return MO_MATH.bivariateColor(k, false);
      const a = Math.floor(k / 3) / 2, b = (k % 3) / 2;
      return [52 + a * 184 + b * 20, 54 + a * 78 + b * 118, 68 + a * 14 + b * 186].map(Math.round);
    };
    const lv = (x) => (x < 1 / 3 ? 0 : x < 2 / 3 ? 1 : 2);
    const r = this._rand(11);
    let dots = "";
    for (let i = 0; i < 64; i++) {
      const t = r();
      const a = Math.min(1, Math.max(0, t + (r() - 0.5) * 0.34));
      const b = Math.min(1, Math.max(0, t + (r() - 0.5) * 0.34));
      const c = col(3 * lv(a) + lv(b));
      dots += `<circle cx="${(10 + b * 30).toFixed(1)}" cy="${(55 - a * 46).toFixed(1)}" r="1.5" fill="${this._rgb(c)}"/>`;
    }
    let grid = "";
    for (let row = 0; row < 3; row++) {          // A high at the top
      for (let c3 = 0; c3 < 3; c3++) {
        const k = 3 * (2 - row) + c3;
        grid += `<rect x="${50 + c3 * 10.5}" y="${15 + row * 10.5}" width="9.5" height="9.5" rx="1" fill="${this._rgb(col(k))}"/>`;
      }
    }
    return this._svg(
      `<line x1="7" y1="58" x2="43" y2="58" style="stroke: var(--border)"/>` +
      `<line x1="7" y1="6" x2="7" y2="58" style="stroke: var(--border)"/>` +
      dots + grid);
  },

  // =======================================================================
  // A schematic tissue for the cards below: cells sampled in an organic
  // outline from a seeded PRNG, in unit coordinates (the outline spans about
  // -1..1), no two closer than `sep`. Cached per seed, so every render of a
  // card draws the same cells.
  // =======================================================================
  _tissue(seed, sep, max) {
    const key = `${seed}:${sep}:${max}`;
    if (!this._tissueCache) this._tissueCache = {};
    if (this._tissueCache[key]) return this._tissueCache[key];
    const rnd = this._rand(seed);
    const edge = (a) => 0.9 + 0.07 * Math.cos(2 * a + 0.6) + 0.05 * Math.sin(3 * a - 1.2);
    const cells = [];
    for (let g = 0; g < 12000 && cells.length < max; g++) {
      const u = rnd() * 2 - 1, v = rnd() * 2 - 1;
      if (Math.hypot(u, v) > edge(Math.atan2(v, u))) continue;
      let ok = true;
      for (const c of cells) if ((c[0] - u) ** 2 + (c[1] - v) ** 2 < sep * sep) { ok = false; break; }
      if (ok) cells.push([u, v]);
    }
    this._tissueCache[key] = cells;
    return cells;
  },

  // One cell. A paint that is a CSS expression (a var() or a color-mix())
  // goes into style, so it follows the theme; a literal colour is an
  // attribute.
  _dot(x, y, r, paint, opacity) {
    const p = /^(var|color-mix)\(/.test(paint) ? ` style="fill:${paint}"` : ` fill="${paint}"`;
    return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r}"${p}` +
           `${opacity != null && opacity < 1 ? ` opacity="${opacity}"` : ""}/>`;
  },

  // =======================================================================
  // Annotation Match (moran.js): which annotation level explains a gene's
  // hotspot. The hotspot is the dashed outline, its cells in the gene
  // colormap (GENE_CMAP's default, the Genes tab paint); the best-matching
  // level is in the panel's own highlight pair, HIGHLIGHT_ON over
  // HIGHLIGHT_OFF in moran.js, copied here because a preview stays out of the
  // analysis module. Cells in both are the largest. The tissue is the one
  // Similar Spatial Genes draws, as both answers come from the same panel.
  // =======================================================================
  "annotation-match"() {
    const on = this._rgb([255, 214, 0]);
    const off = this._rgb([120, 124, 138]);
    const gene = (t) => this._rgb((typeof GENE_CMAP !== "undefined")
      ? GENE_CMAP.color(t, GENE_CMAP.DEFAULT) : [200, 60, 110]);
    const CX = 43, CY = 32, RX = 37, RY = 27;
    const HOT = { u: 0.22, v: -0.12, a: 0.44, b: 0.5 };
    const LVL = { u: -0.14, v: 0.06, a: 0.5, b: 0.58 };
    const q = (e, u, v) => ((u - e.u) / e.a) ** 2 + ((v - e.v) / e.b) ** 2;
    let s = "";
    for (const [u, v] of this._tissue(5101, 0.105, 220)) {
      const x = CX + u * RX, y = CY + v * RY, h = q(HOT, u, v), l = q(LVL, u, v);
      if (h < 1 && l < 1) s += this._dot(x, y, 1.45, on);
      else if (l < 1) s += this._dot(x, y, 1, on, 0.55);
      else if (h < 1) s += this._dot(x, y, 1.1, gene(0.72 - 0.3 * h));
      else s += this._dot(x, y, 0.95, off, 0.45);
    }
    s += `<ellipse cx="${(CX + HOT.u * RX).toFixed(1)}" cy="${(CY + HOT.v * RY).toFixed(1)}"` +
         ` rx="${(HOT.a * RX + 1.8).toFixed(1)}" ry="${(HOT.b * RY + 1.8).toFixed(1)}" fill="none"` +
         ` stroke="${gene(0.62)}" stroke-width="0.85" stroke-dasharray="1.8 1.3"/>`;
    return this._svg(s);
  },

  // =======================================================================
  // Similar Spatial Genes (moran.js): two genes whose hotspots sit in
  // similar places, painted as the panel's hotspot comparison paints them,
  // in the four overlap classes of moran.js (OVERLAP_CLASSES, copied here
  // because a preview stays out of the analysis module): both hotspots, the
  // selected gene's only, the candidate's only, and neither. "Neither" is
  // drawn at a higher alpha than on the canvas, so the tissue still reads at
  // card size.
  // =======================================================================
  "similar-spatial-genes"() {
    const C = [
      { key: "other", rgb: [120, 124, 138], alpha: 40 },
      { key: "both", rgb: [255, 214, 0], alpha: 245 },
      { key: "sel", rgb: [214, 39, 40], alpha: 235 },
      { key: "cand", rgb: [31, 119, 180], alpha: 235 },
    ];
    const cls = {};
    C.forEach(c => { cls[c.key] = c; });
    const CX = 43, CY = 32, RX = 37, RY = 27;
    const SEL = { u: -0.24, v: -0.04, a: 0.5, b: 0.56 };
    const CAND = { u: 0.22, v: 0.08, a: 0.48, b: 0.54 };
    const inside = (e, u, v) => ((u - e.u) / e.a) ** 2 + ((v - e.v) / e.b) ** 2 < 1;
    let s = "";
    for (const [u, v] of this._tissue(5101, 0.105, 220)) {
      const a = inside(SEL, u, v), b = inside(CAND, u, v);
      const k = a && b ? "both" : a ? "sel" : b ? "cand" : "other";
      const c = cls[k] || cls.other;
      s += this._dot(CX + u * RX, CY + v * RY, k === "both" ? 1.3 : k === "other" ? 0.95 : 1.1,
        this._rgb(c.rgb), k === "other" ? 0.42 : +(c.alpha / 255).toFixed(2));
    }
    return this._svg(s);
  },

  // =======================================================================
  // Depth from Surface (surfaceDepth.js, the Slab tab): a specimen cut in
  // half and seen from above, its cells coloured by inward depth from the
  // outer surface — the cells of the bowl sit on the surface, and the cut
  // face shows the depth running inward to the core. The ramp is the depth
  // ruler's own, var(--phosphor) at the surface to var(--cmp-a) in the
  // interior (.sdr-grad), and the ruler sits underneath with its two
  // handles. The faint lines are the surface shell, in the shell overlay's
  // muted ink.
  // =======================================================================
  "depth-from-surface"() {
    const CX = 43, CY = 21, RX = 31, RZ = 27;     // centre of the cut face, radii
    const E = 32 * Math.PI / 180, SE = Math.sin(E), CE = Math.cos(E);   // camera elevation
    // World (x across, y away from the viewer, z up) on the unit sphere, to the plate.
    const P = (x, y, z) => [CX + x * RX, CY - z * RZ * CE - y * RZ * SE];
    const depth = (d) => `color-mix(in srgb, var(--cmp-a) ${Math.round(Math.max(0, Math.min(1, d)) * 100)}%, var(--phosphor))`;
    const arc = (pts) => pts.map(([x, y], i) => `${i ? "L" : "M"}${x.toFixed(1)} ${y.toFixed(1)}`).join("");
    const ring = (z, from, to, n) => {
      const r = Math.sqrt(1 - z * z), out = [];
      for (let i = 0; i <= n; i++) {
        const a = from + (to - from) * i / n;
        out.push(P(Math.cos(a) * r, Math.sin(a) * r, z));
      }
      return out;
    };
    let s = "";
    // The bowl: the near half of the sphere's outline below the cut, closed
    // along the near rim of the face.
    const limb = [];
    for (let i = 0; i <= 32; i++) {
      const a = Math.PI * i / 32;
      limb.push([CX - Math.cos(a) * RX, CY + Math.sin(a) * RZ]);
    }
    const rimNear = ring(0, 0, -Math.PI, 32);
    s += `<path d="${arc(limb)}${arc(rimNear).replace(/^M/, "L")}Z"` +
         ` style="fill:color-mix(in srgb, var(--text-secondary) 7%, transparent)"/>`;
    // Cells on the bowl's visible surface, all at depth 0.
    const N = 520, GA = Math.PI * (3 - Math.sqrt(5));
    for (let i = 0; i < N; i++) {
      const z = 1 - 2 * (i + 0.5) / N, r = Math.sqrt(1 - z * z), a = i * GA;
      const x = Math.cos(a) * r, y = Math.sin(a) * r;
      if (z > -0.06 || -y * CE + z * SE < 0.1) continue;
      const [px, py] = P(x, y, z);
      s += this._dot(px, py, 0.85, depth(0));
    }
    // The shell: two latitudes and two meridians, each only where it faces
    // the viewer.
    for (const z of [-0.45, -0.8]) {
      const a0 = Math.asin(Math.min(1, -z * SE / (Math.sqrt(1 - z * z) * CE)));
      s += `<path d="${arc(ring(z, -a0, -Math.PI + a0, 24))}" fill="none" style="stroke:var(--text-muted)"` +
           ` stroke-width="0.4" stroke-opacity="0.45"/>`;
    }
    for (const x0 of [-0.5, 0.5]) {
      const m = [], zEnd = Math.sqrt(1 - x0 * x0) * CE;
      for (let i = 0; i <= 16; i++) {
        const z = -zEnd * i / 16, yy = -Math.sqrt(Math.max(0, 1 - x0 * x0 - z * z));
        m.push(P(x0, yy, z));
      }
      s += `<path d="${arc(m)}" fill="none" style="stroke:var(--text-muted)" stroke-width="0.4" stroke-opacity="0.45"/>`;
    }
    s += `<path d="${arc(limb)}" fill="none" style="stroke:var(--text-muted)" stroke-width="0.5" stroke-opacity="0.7"/>`;
    // The cut face, and its cells by inward depth: surface at the rim, core
    // at the centre. Sampled evenly on the plate, so the foreshortened face
    // is not crowded.
    const face = ring(0, 0, 2 * Math.PI, 48);
    s += `<path d="${arc(face)}Z" style="fill:color-mix(in srgb, var(--text-secondary) 13%, var(--bg-card))"/>`;
    const rnd = this._rand(6151), pts = [];
    for (let g = 0; g < 9000 && pts.length < 120; g++) {
      const px = CX + (rnd() * 2 - 1) * RX, py = CY + (rnd() * 2 - 1) * RZ * SE;
      const r = Math.hypot((px - CX) / RX, (py - CY) / (RZ * SE));
      if (r > 0.93 || pts.some(([qx, qy]) => (qx - px) ** 2 + (qy - py) ** 2 < 8.4)) continue;
      pts.push([px, py]);
      s += this._dot(px, py, 0.95, depth(1 - r));
    }
    s += `<path d="${arc(face)}Z" fill="none" style="stroke:var(--text-muted)" stroke-width="0.5" stroke-opacity="0.8"/>`;
    // The ruler: Surface on the left, Interior on the right.
    const X0 = 14, X1 = 72, Y = 57.5, NS = 24, step = (X1 - X0) / NS;
    s += `<g opacity="0.55">`;
    for (let i = 0; i < NS; i++) {
      s += `<rect x="${(X0 + i * step).toFixed(2)}" y="${Y - 1.1}" width="${(step + 0.3).toFixed(2)}"` +
           ` height="2.2" style="fill:${depth(i / (NS - 1))}"/>`;
    }
    s += `</g>`;
    s += `<circle cx="${X0}" cy="${Y}" r="2" style="fill:var(--phosphor);stroke:var(--bg-card)" stroke-width="0.7"/>`;
    s += `<circle cx="${X1}" cy="${Y}" r="2" style="fill:var(--cmp-a);stroke:var(--bg-card)" stroke-width="0.7"/>`;
    return this._svg(s);
  },

  // =======================================================================
  // Cell Communication (ligandreceptor.js): ligand+ senders and the
  // receptor+ cells they reach. Within the proximity radius (dashed) a
  // receiver takes the tab's colormap — GENE_CMAP's default, the map the tab
  // starts on — brighter the nearer it is to its source, and a spoke joins
  // it to that nearest source; every other cell is tissue context in the
  // theme's muted ink. Senders and spokes are the accent, as the tab's
  // ligand → receptor arrow is.
  // =======================================================================
  "cell-communication"() {
    const ramp = (t) => this._rgb((typeof GENE_CMAP !== "undefined")
      ? GENE_CMAP.color(t, GENE_CMAP.DEFAULT) : [Math.round(60 + 190 * t), Math.round(20 + 150 * t), 90]);
    const CX = 43, CY = 32, RX = 38, RY = 27, R = 12.5;
    const S = [[29, 25], [60, 38]];
    const rnd = this._rand(4519);
    let ctx = "", rec = "";
    const hits = S.map(() => []);
    for (const [u, v] of this._tissue(7207, 0.11, 200)) {
      const x = CX + u * RX, y = CY + v * RY;
      const ds = S.map(([sx, sy]) => Math.hypot(x - sx, y - sy));
      const d = Math.min(...ds), k = ds.indexOf(d);
      if (d < 2.6) continue;
      if (d < R && rnd() < 0.62) {
        rec += this._dot(x, y, 1.3, ramp(0.4 + 0.6 * (1 - d / R)));
        hits[k].push({ x, y, d });
      } else {
        ctx += this._dot(x, y, 0.95, "var(--text-muted)", 0.35);
      }
    }
    let s = ctx;
    S.forEach(([x, y]) => {
      s += `<circle cx="${x}" cy="${y}" r="${R}" fill="none" style="stroke:var(--text-muted)"` +
           ` stroke-width="0.5" stroke-dasharray="1.4 1.2" stroke-opacity="0.8"/>`;
    });
    let spokes = "";
    S.forEach(([sx, sy], k) => {
      for (const h of hits[k]) {
        spokes += `M${sx} ${sy}L${(h.x - (h.x - sx) * 1.2 / h.d).toFixed(1)} ${(h.y - (h.y - sy) * 1.2 / h.d).toFixed(1)}`;
      }
    });
    s += `<path d="${spokes}" fill="none" style="stroke:var(--accent)" stroke-width="0.45" stroke-opacity="0.6"/>`;
    s += rec;
    S.forEach(([x, y]) => {
      s += `<circle cx="${x}" cy="${y}" r="2.2" style="fill:var(--accent);stroke:var(--bg-card)" stroke-width="0.6"/>`;
    });
    return this._svg(s);
  },

  // =======================================================================
  // Pathway Scores (the Pathways tab): one pathway's module score painted
  // over the tissue on icefire, sampled as the tab samples it —
  // icefire((t + 1) / 2) for a score t in [-1, 1], at the paint's 220/255
  // alpha — under the pathway's gene chips. Chips are drawn as .pp-chip
  // draws them; the dashed one is a gene the panel does not measure.
  // =======================================================================
  "pathway-scores"() {
    const ice = (typeof icefire === "function") ? icefire : () => [128, 128, 128];
    let s = "";
    [[8, 15, 0], [25, 12, 0], [39, 17, 1], [58, 13, 0]].forEach(([x, w, miss]) => {
      s += `<rect x="${x}" y="4" width="${w}" height="5.6" rx="1.4"` +
           ` style="fill:${miss ? "none" : "var(--bg-card)"};stroke:var(--${miss ? "text-muted" : "border"})"` +
           ` stroke-width="0.5"${miss ? ' stroke-dasharray="1.2 0.9"' : ""}/>`;
      s += `<line x1="${x + 2.6}" y1="6.8" x2="${x + w - 2.6}" y2="6.8"` +
           ` style="stroke:var(--text-${miss ? "muted" : "secondary"})" stroke-width="1.1" stroke-linecap="round"/>`;
    });
    const CX = 43, CY = 37, RX = 36, RY = 21;
    const bell = (du, dv, w) => Math.exp(-(du * du + dv * dv) / (2 * w * w));
    for (const [u, v] of this._tissue(3313, 0.1, 220)) {
      const t = Math.max(-1, Math.min(1, -0.62 + 1.75 * bell(u - 0.28, v + 0.05, 0.3) + 1.1 * bell(u + 0.5, v - 0.3, 0.2)));
      s += this._dot(CX + u * RX, CY + v * RY, 1.2, this._rgb(ice((t + 1) / 2)), 0.86);
    }
    return this._svg(s);
  },

  // =======================================================================
  // Under the Lens (lens.js): the loupe over the tissue and the floating
  // readout of the cells under it. The loupe is .lens-loupe-ring's accent
  // ring on var(--accent-soft); the panel has the in-view sparkline in the
  // accent and composition bars in the cell-type colours (paletteForN), each
  // with a tick at that type's overall share. The bars count the cells
  // drawn here, so they agree with the loupe.
  // =======================================================================
  "under-the-lens"() {
    const pal = (typeof paletteForN === "function") ? paletteForN(4) : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
    const SEEDS = [[-0.5, -0.42], [0.46, -0.36], [-0.38, 0.5], [0.5, 0.46]];
    const CX = 29, CY = 32, RX = 25, RY = 26;
    const LX = 32, LY = 27, LR = 10.5;
    const cat = (u, v) => {
      let best = 0, bd = Infinity;
      SEEDS.forEach(([a, b], i) => { const d = (u - a) ** 2 + (v - b) ** 2; if (d < bd) { bd = d; best = i; } });
      return best;
    };
    const inN = [0, 0, 0, 0], allN = [0, 0, 0, 0];
    let out = "", inside = "";
    for (const [u, v] of this._tissue(4421, 0.105, 220)) {
      const x = CX + u * RX, y = CY + v * RY, k = cat(u, v), lit = Math.hypot(x - LX, y - LY) < LR;
      allN[k]++;
      if (lit) { inN[k]++; inside += this._dot(x, y, 1.15, pal[k]); }
      else out += this._dot(x, y, 1, pal[k], 0.5);
    }
    let s = out +
      `<circle cx="${LX}" cy="${LY}" r="${LR}" style="fill:var(--accent-soft)"/>` + inside +
      `<circle cx="${LX}" cy="${LY}" r="${LR}" fill="none" style="stroke:var(--accent)" stroke-width="0.9"/>`;
    // The floating panel.
    s += `<rect x="57" y="6" width="26" height="52" rx="2" style="fill:var(--bg-card);stroke:var(--border)" stroke-width="0.6"/>`;
    const spark = [0.35, 0.42, 0.38, 0.5, 0.62, 0.58, 0.7, 0.66, 0.78, 0.74, 0.86, 0.82];
    const sx = (i) => 60 + i * (20 / (spark.length - 1)), sy = (v) => 20 - v * 8;
    const line = spark.map((v, i) => `${i ? "L" : "M"}${sx(i).toFixed(1)} ${sy(v).toFixed(1)}`).join("");
    s += `<path d="${line}L80 21L60 21Z" style="fill:var(--accent-soft)"/>` +
         `<path d="${line}" fill="none" style="stroke:var(--accent)" stroke-width="0.8" stroke-linejoin="round"/>` +
         `<circle cx="80" cy="${sy(spark[spark.length - 1]).toFixed(1)}" r="0.9" style="fill:var(--accent)"/>`;
    s += `<line x1="60" y1="25" x2="80" y2="25" style="stroke:var(--border)" stroke-width="0.5"/>`;
    const nIn = inN.reduce((a, b) => a + b, 0) || 1, nAll = allN.reduce((a, b) => a + b, 0) || 1;
    [0, 1, 2, 3].sort((a, b) => inN[b] - inN[a]).forEach((k, row) => {
      const y = 29 + row * 6.6, share = inN[k] / nIn, ref = allN[k] / nAll;
      s += `<rect x="60" y="${y}" width="2.4" height="2.4" rx="0.5" fill="${pal[k]}"/>` +
           `<rect x="64" y="${y + 0.5}" width="16" height="1.4" rx="0.5" style="fill:var(--border)"/>` +
           `<rect x="64" y="${y + 0.5}" width="${(16 * share).toFixed(1)}" height="1.4" rx="0.5" fill="${pal[k]}"/>` +
           `<line x1="${(64 + 16 * ref).toFixed(1)}" y1="${y - 0.3}" x2="${(64 + 16 * ref).toFixed(1)}" y2="${y + 2.7}"` +
           ` style="stroke:var(--text-secondary)" stroke-width="0.6"/>`;
    });
    return this._svg(s);
  },

  // =======================================================================
  // Section Comparison / Per-Section Breakdown (the Stats tab): grouped
  // horizontal bars, one block per category and one bar per section, with
  // the legend of section badges above. One palette entry per section,
  // paletteForN(n), as the Stats tab and the Layout popover assign them.
  // =======================================================================
  "stats-section-comparison"() {
    const p = (typeof paletteForN === "function") ? paletteForN(3) : ["#e6194b", "#3cb44b", "#ffe119"];
    const V = [[0.86, 0.58, 0.32], [0.42, 0.66, 0.5], [0.2, 0.28, 0.74]];
    let s = "";
    p.forEach((c, k) => {
      const x = 8 + k * 24;
      s += `<rect x="${x}" y="5" width="3.2" height="3.2" rx="0.6" fill="${c}"/>` +
           `<line x1="${x + 5.4}" y1="6.6" x2="${x + 15}" y2="6.6" style="stroke:var(--text-muted)"` +
           ` stroke-width="1" stroke-linecap="round"/>`;
    });
    V.forEach((row, ci) => {
      const y0 = 15 + ci * 15;
      s += `<line x1="6" y1="${y0 + 5.5}" x2="16" y2="${y0 + 5.5}" style="stroke:var(--text-secondary)"` +
           ` stroke-width="1.1" stroke-linecap="round"/>`;
      row.forEach((v, k) => {
        s += `<rect x="21" y="${y0 + k * 4}" width="${(58 * v).toFixed(1)}" height="3" rx="0.6" fill="${p[k]}"/>`;
      });
    });
    return this._svg(s);
  },

  // =======================================================================
  // Atlas Composition (the Atlas tab): one 100% bar per section of the
  // cohort, the top cell types in their colours (paletteForN) and the rest
  // pooled as Other in var(--text-muted), as the tab pools it. The phosphor
  // rule on the left marks the sections currently on the canvas.
  // =======================================================================
  "atlas-composition"() {
    const p = (typeof paletteForN === "function") ? paletteForN(4) : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8"];
    const ROWS = [
      [0.34, 0.26, 0.16, 0.10], [0.31, 0.28, 0.15, 0.12], [0.36, 0.22, 0.18, 0.09],
      [0.20, 0.30, 0.12, 0.24], [0.18, 0.33, 0.10, 0.26], [0.22, 0.29, 0.13, 0.22],
    ];
    const X0 = 18, W = 62, H = 4.6;
    let s = "";
    ROWS.forEach((row, i) => {
      const y = 7 + i * 8.6;
      s += `<line x1="5" y1="${(y + H / 2).toFixed(1)}" x2="12" y2="${(y + H / 2).toFixed(1)}"` +
           ` style="stroke:var(--text-muted)" stroke-width="1" stroke-linecap="round"/>`;
      if (i < 3) s += `<rect x="14.4" y="${y}" width="0.9" height="${H}" style="fill:var(--phosphor)"/>`;
      let x = X0;
      row.forEach((f, k) => {
        s += `<rect x="${x.toFixed(2)}" y="${y}" width="${(f * W).toFixed(2)}" height="${H}" fill="${p[k]}"/>`;
        x += f * W;
      });
      s += `<rect x="${x.toFixed(2)}" y="${y}" width="${(X0 + W - x).toFixed(2)}" height="${H}" style="fill:var(--text-muted)"/>`;
    });
    return this._svg(s);
  },

  // =======================================================================
  // Differential Abundance (the Atlas tab): the volcano of cell types,
  // log2 ratio across and -log10 adjusted p up, with the dashed p-adj cut and
  // the zero line. Colours are the volcano's own tokens: var(--da-up) and
  // var(--da-down) above the cut, var(--text-secondary) below it, each mark
  // ringed in var(--bg-secondary).
  // =======================================================================
  "atlas-differential-abundance"() {
    const X = (lfc) => 46 + lfc * 12.5, Y = (nlp) => 53 - nlp * 10.5;
    const CUT = 1.3;
    // [log2 ratio, -log10 p adj] per cell type: most below the cut, a few
    // types higher in each group above it.
    const PTS = [
      [-0.35, 0.25], [0.15, 0.4], [-0.75, 0.8], [0.55, 0.62], [0.05, 1.0], [-0.25, 0.65], [0.85, 0.95],
      [-1.05, 0.5], [0.38, 0.18], [-0.55, 1.12], [1.25, 0.42], [-1.4, 0.3], [0.7, 0.25], [-0.1, 0.12],
      [1.35, 2.2], [2.3, 4.2], [1.05, 1.75], [1.8, 3.0],
      [-1.6, 2.7], [-2.35, 3.7], [-0.95, 1.65], [-1.9, 2.0],
    ];
    let s = `<path d="M9 5L9 56L82 56" fill="none" style="stroke:var(--border)" stroke-width="0.7"/>` +
            `<line x1="${X(0)}" y1="5" x2="${X(0)}" y2="56" style="stroke:var(--border)" stroke-width="0.5"/>` +
            `<line x1="9" y1="${Y(CUT).toFixed(1)}" x2="82" y2="${Y(CUT).toFixed(1)}" style="stroke:var(--text-muted)"` +
            ` stroke-width="0.6" stroke-dasharray="1.6 1.4"/>`;
    for (const [lfc, nlp] of PTS) {
      const sig = nlp > CUT;
      const fill = !sig ? "var(--text-secondary)" : (lfc > 0 ? "var(--da-up, #ef5350)" : "var(--da-down, #5b7bff)");
      s += `<circle cx="${X(lfc).toFixed(1)}" cy="${Y(nlp).toFixed(1)}" r="${sig ? 2 : 1.3}"` +
           ` style="fill:${fill};stroke:var(--bg-secondary)" stroke-width="0.4"/>`;
    }
    return this._svg(s);
  },

  // =======================================================================
  // Multi-omics View (multiomics.js): one feature across two modalities,
  // side by side — the same spots of the same tissue in two linked maps,
  // each scaled to its own range and painted with the Genes tab's colormap
  // (GENE_CMAP's default) at the paint's 230/255 alpha.
  // =======================================================================
  "multiomics-view"() {
    const ramp = (t) => this._rgb((typeof GENE_CMAP !== "undefined")
      ? GENE_CMAP.color(t, GENE_CMAP.DEFAULT) : [Math.round(40 + 210 * t), Math.round(20 + 180 * t), 100]);
    const bell = (du, dv, w) => Math.exp(-(du * du + dv * dv) / (2 * w * w));
    const FEATURE = [
      (u, v) => 0.95 * bell(u + 0.25, v + 0.2, 0.35) + 0.55 * bell(u - 0.35, v - 0.45, 0.25),
      (u, v) => 0.8 * bell(u + 0.15, v + 0.1, 0.42) + 0.35 * bell(u - 0.3, v - 0.5, 0.3),
    ];
    const edge = (a) => 0.92 + 0.06 * Math.cos(2 * a + 0.4) + 0.04 * Math.sin(3 * a - 0.9);
    const PX = [5, 45], PY = 7, PW = 36, PH = 50, FX = 15, FY = 21, DX = 3.1, DY = 2.7;
    let s = "";
    PX.forEach((px, m) => {
      const cx = px + PW / 2, cy = PY + PH / 2;
      s += `<rect x="${px}" y="${PY}" width="${PW}" height="${PH}" rx="1.5" fill="none"` +
           ` style="stroke:var(--border)" stroke-width="0.5"/>`;
      for (let j = -8; j <= 8; j++) {
        for (let i = -6; i <= 6; i++) {
          const x = cx + (i + (j & 1) * 0.5) * DX, y = cy + j * DY;
          const u = (x - cx) / FX, v = (y - cy) / FY;
          if (Math.hypot(u, v) > edge(Math.atan2(v, u))) continue;
          const t = Math.max(0, Math.min(1, FEATURE[m](u, v)));
          s += this._dot(x, y, 1.2, ramp(0.12 + 0.88 * t), 0.9);
        }
      }
    });
    return this._svg(s);
  },

  // =======================================================================
  // QC by Annotation (qcviolin.js): violins of one QC metric per annotation
  // group on a shared axis. Group colours are paletteForN, the QC card's own
  // fallback; fill 0.30 and outline 0.95 are its opacities. The narrow IQR
  // bar and the median tick carry the neutrals QCVIOLINCORE.paintForLevel
  // picks for each theme. It computes them at draw time and exports no
  // constant, so both pairs are written here and the .tlp-iqr /
  // .tlp-contrast rules switch them with the theme.
  // =======================================================================
  "qc-by-annotation"() {
    const p = (typeof paletteForN === "function") ? paletteForN(6)
      : ["#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231", "#911eb4"];
    const rgb = (h) => { const n = h.replace("#", ""); return [0, 2, 4].map(i => parseInt(n.slice(i, i + 2), 16)); };
    // [mode, lower spread, upper spread] in 0..1 of the axis: right-skewed,
    // as count metrics are.
    const SHAPES = [[0.22, 0.07, 0.2], [0.35, 0.09, 0.18], [0.17, 0.05, 0.14],
                    [0.42, 0.1, 0.2], [0.28, 0.07, 0.26], [0.52, 0.11, 0.17]];
    const TOP = 7, BOT = 54, H = BOT - TOP, SAMPLES = 32;
    let s = `<path d="M7 6L7 55L82 55" fill="none" style="stroke:var(--text-muted)" stroke-width="0.6" stroke-opacity="0.7"/>`;
    [0.33, 0.66].forEach(f => {
      s += `<line x1="7" y1="${(BOT - f * H).toFixed(1)}" x2="82" y2="${(BOT - f * H).toFixed(1)}"` +
           ` style="stroke:var(--border)" stroke-width="0.4"/>`;
    });
    SHAPES.forEach(([m, lo, hi], i) => {
      const cx = 14.5 + i * 12.4, half = 4.6;
      const dens = (t) => Math.exp(-((t - m) ** 2) / (2 * (t < m ? lo : hi) ** 2));
      const left = [], right = [];
      for (let k = 0; k < SAMPLES; k++) {
        const t = k / (SAMPLES - 1), d = dens(t);
        if (d < 0.03) continue;
        const y = (BOT - t * H).toFixed(1);
        left.push(`${(cx - d * half).toFixed(1)} ${y}`);
        right.push(`${(cx + d * half).toFixed(1)} ${y}`);
      }
      const [r, g, b] = rgb(p[i]);
      s += `<path d="M${left.join(" L")} L${right.reverse().join(" L")} Z" fill="rgba(${r},${g},${b},0.30)"` +
           ` stroke="rgba(${r},${g},${b},0.95)" stroke-width="0.7" stroke-linejoin="round"/>`;
      const q1 = m - 0.55 * lo, q3 = m + 0.7 * hi, med = m + 0.18 * hi;
      s += `<rect class="tlp-iqr" x="${(cx - 0.45).toFixed(2)}" y="${(BOT - q3 * H).toFixed(1)}" width="0.9"` +
           ` height="${((q3 - q1) * H).toFixed(1)}"/>` +
           `<line class="tlp-contrast" x1="${(cx - 2.3).toFixed(1)}" y1="${(BOT - med * H).toFixed(1)}"` +
           ` x2="${(cx + 2.3).toFixed(1)}" y2="${(BOT - med * H).toFixed(1)}" stroke-width="0.9"/>`;
    });
    return this._svg(s,
      "--tlp-iqr-d:rgb(45,45,45);--tlp-iqr-l:rgb(120,120,120);--tlp-con-d:rgb(255,255,255);--tlp-con-l:rgb(20,20,20)");
  },

  // =======================================================================
  // Depth Replay (depthReplay.js): saturation curves — the share of cells
  // detecting each gene as sequencing depth grows on a log axis — with the
  // playhead and the player's scrubber below. Curves are in the transcript
  // genes' own colours (PVTranscripts._lib.PALETTE) and carry .txd-line, the
  // chart's class, which switches dark and light ink with the theme; the
  // playhead and scrubber are the accent.
  // =======================================================================
  "depth-replay"() {
    const PAL = (typeof PVTranscripts !== "undefined" && PVTranscripts._lib && PVTranscripts._lib.PALETTE) || {
      dark: ["#3DF57A", "#FF4FD8", "#3CD7FF"], light: ["#0A8C43", "#B0158E", "#0879A0"],
    };
    const X0 = 10, X1 = 78, Y0 = 46, YH = 36;
    let s = `<line x1="${X0}" y1="${Y0}" x2="${X1}" y2="${Y0}" style="stroke:var(--border)" stroke-width="0.6"/>` +
            `<line x1="${(X0 + X1) / 2}" y1="8" x2="${(X0 + X1) / 2}" y2="${Y0}" style="stroke:var(--border)" stroke-width="0.4"/>`;
    // [detections per cell at full depth, share of cells that express it]
    [[9, 0.92], [3, 0.74], [1.1, 0.5]].forEach(([lam, cap], k) => {
      let d = "";
      for (let i = 0; i <= 40; i++) {
        const xn = i / 40, depth = 0.01 * Math.pow(100, xn);
        d += `${i ? "L" : "M"}${(X0 + xn * (X1 - X0)).toFixed(1)} ${(Y0 - cap * (1 - Math.exp(-lam * depth)) * YH).toFixed(1)}`;
      }
      s += `<path class="txd-line" d="${d}" fill="none" stroke="${PAL.dark[k]}"` +
           ` style="--tx-c:${PAL.dark[k]};--tx-c-light:${PAL.light[k]};stroke-width:1.2"/>`;
    });
    const at = Math.log(30) / Math.log(100);       // the playhead at 30% depth
    const hx = (X0 + at * (X1 - X0)).toFixed(1);
    s += `<line x1="${hx}" y1="6" x2="${hx}" y2="${Y0 + 2}" style="stroke:var(--accent)" stroke-width="0.9"/>`;
    const SX0 = 18, SX1 = 78, SY = 56, tx = (SX0 + at * (SX1 - SX0)).toFixed(1);
    s += `<path d="M8 53.4L12.6 56L8 58.6Z" style="fill:var(--text-secondary)"/>` +
         `<line x1="${SX0}" y1="${SY}" x2="${SX1}" y2="${SY}" style="stroke:var(--border)" stroke-width="1.2" stroke-linecap="round"/>` +
         `<line x1="${SX0}" y1="${SY}" x2="${tx}" y2="${SY}" style="stroke:var(--accent)" stroke-width="1.2" stroke-linecap="round"/>` +
         `<circle cx="${tx}" cy="${SY}" r="1.7" style="fill:var(--accent)"/>`;
    return this._svg(s);
  },

};
