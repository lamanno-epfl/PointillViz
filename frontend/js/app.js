// PointillViz — bootstrap: cmdbar, dashboard manager, delete, toasts, theme.

// ---------- module-level state ----------
const PV = {
  items: [],                           // last manifest fetch
  meta: new Map(),                     // name -> meta.json (fetched lazily)
  metaPending: new Map(),              // name -> Promise<meta>
  filterText: "",
  // "carousel" | "grid" | "table"; the showcase carousel by default.
  density: STORE.get("ui.density2", "carousel"),
  carouselIndex: 0,                    // index into the FILTERED list
  sort:    STORE.get("ui.sort", "recent"),    // "recent" | "cells" | "sections" | "genes"
  modeFilters: new Set(["all"]),       // multi-select; "all" wins
  refreshing: false,
  refreshAgain: false,                 // a refresh asked for while one ran: run once more after it
  refreshAgainRevalidate: false,       // …and whether that one checks the Showcase's assets
  // Bumped by every dataset rename: a /api/datasets answer requested before it
  // may still carry the old name, so refreshDatasetList() asks again.
  listGen: 0,
  // The dataset the carousel centres on at the next render, by NAME: a rename
  // or a refresh can renumber the list under the index (see render()).
  followName: null,
  // A render skipped while a dataset name is being edited in place (render()
  // would rebuild the plate under the input); done when the edit ends.
  renderDeferred: false,
};

// Datasets whose next Viewer open should FORCE a fresh capture (explicit
// "Update Preview" clicks). Cleared as it is consumed in openDataset().
const PENDING_PREVIEW_REFRESH = new Set();

// Merge a small patch into the in-memory manifest entry (used after a capture
// upload so a later Home re-render already carries the new version/source/angle
// without a server round-trip).
function updateDatasetEntry(name, patch) {
  const e = PV.items.find(d => d.name === name);
  if (e) Object.assign(e, patch);
}

// The entry a viewer capture should consult for eligibility (source) + display.
function datasetEntry(name) { return PV.items.find(d => d.name === name) || null; }

// ---------- toast helper ----------
// The app's ONE transient status surface, never window.alert(): a native
// modal dialog dropped into the middle of a designed interface blocks the
// page until it is dismissed.
function ensureToastStack() {
  let stack = document.querySelector(".pv-toast-stack");
  if (!stack) {
    stack = document.createElement("div");
    stack.className = "pv-toast-stack";
    document.body.appendChild(stack);
  }
  return stack;
}

// How long a toast lives. A plain confirmation is read at a glance; one that
// carries an ACTION has to survive long enough to be noticed, read, aimed at
// and clicked, so it gets a much larger budget.
const TOAST_MS = 3000;
const TOAST_ACTION_MS = 8000;

/**
 * toast(msg)                                  — 3s status line
 * toast(msg, "err" | "warn")                  — same, coloured rail
 * toast(msg, variant, { label, onClick, timeout })
 *                                             — one action button, held ~8s
 *
 * Returns `{ el, dismiss }` so a caller can retire its own toast early — e.g.
 * an Undo offer that a second rename has already superseded.
 *
 * The action button is a plain `.btn-mini`: the app's existing small-control
 * vocabulary, so it inherits the shared press / disabled / focus rules in
 * system.css instead of inventing a fifth button style for one use.
 */
function toast(msg, variant, action) {
  const stack = ensureToastStack();
  const hasAction = !!(action && action.label && typeof action.onClick === "function");

  const t = document.createElement("div");
  t.className = "pv-toast" + (variant ? " " + variant : "");
  // Announced without stealing focus. role="status" implies aria-live="polite";
  // both are written because support for the implicit mapping is uneven. Polite
  // is right even for the err variant — the user did not ask for this message,
  // so interrupting whatever they are reading is worse than waiting for a gap.
  t.setAttribute("role", "status");
  t.setAttribute("aria-live", "polite");

  const line = document.createElement("span");
  line.className = "pv-toast-msg";
  line.textContent = msg;
  t.appendChild(line);

  let timer = 0;
  let done = false;
  const dismiss = () => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    t.classList.add("out");
    setTimeout(() => t.remove(), 320);
  };

  if (hasAction) {
    // Layout only. Colour, radius, type and the entry animation all come
    // from .pv-toast; the button is entirely .btn-mini. These three lines
    // belong in a `.pv-toast.has-action` rule in home.css; the class is
    // already applied, so that rule can replace them without a JS change.
    t.classList.add("has-action");
    t.style.display = "flex";
    t.style.alignItems = "center";
    t.style.gap = "var(--sp-3)";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-mini pv-toast-action";
    btn.textContent = action.label;
    btn.addEventListener("click", () => {
      dismiss();
      try { action.onClick(); }
      catch (err) { console.error("[toast] action failed", err); }
    });
    t.appendChild(btn);

    // An auto-dismissing control is a trap for anyone who needs longer than the
    // timer allows. Hovering or tab-focusing the toast holds it open, and the
    // clock only restarts — at the short budget — once attention leaves again.
    const hold = () => clearTimeout(timer);
    const resume = () => { if (!done) timer = setTimeout(dismiss, TOAST_MS); };
    t.addEventListener("pointerenter", hold);
    t.addEventListener("pointerleave", resume);
    t.addEventListener("focusin", hold);
    t.addEventListener("focusout", resume);
  }

  stack.appendChild(t);
  const ms = (action && Number.isFinite(action.timeout))
    ? action.timeout
    : (hasAction ? TOAST_ACTION_MS : TOAST_MS);
  timer = setTimeout(dismiss, ms);
  return { el: t, dismiss };
}

// ---------- accent helpers ----------
function accentForMode(mode) {
  if (mode === "3d") return "var(--phosphor)";
  if (mode === "none") return "var(--edition)";
  return "var(--indigo)";
}
function modeLabel(mode) {
  if (mode === "3d") return "3D";
  if (mode === "none") return "—";
  return "2D";
}

// ---------- meta.json lazy fetch ----------
function fetchMeta(name) {
  if (PV.meta.has(name)) return Promise.resolve(PV.meta.get(name));
  if (PV.metaPending.has(name)) return PV.metaPending.get(name);
  // A request a rename has since superseded (appDatasetRenamed drops its
  // pending entry) still resolves for whoever awaits it, but is not cached
  // under a name the dataset no longer has.
  const current = () => PV.metaPending.get(name) === p;
  const p = fetch(`/datasets/${encodeURIComponent(name)}/meta.json`)
    .then(r => r.ok ? r.json() : null)
    .then(m => { if (current()) { if (m) PV.meta.set(name, m); PV.metaPending.delete(name); } return m; })
    .catch(() => { if (current()) PV.metaPending.delete(name); return null; });
  PV.metaPending.set(name, p);
  return p;
}

// ---------- display name vs raw identity ----------
// The importer writes `title = name` whenever it had nothing better, so
// `d.title || d.name` regularly puts a 30-character underscore token into a
// serif headline and the browser breaks it wherever it runs out of room
// ("sample-A1_rep1_R7_pointill|viz"). Two measures, and neither one
// invents a nicer name than the dataset actually has:
//
//   * the headline gets explicit <wbr> break opportunities at the separators
//     the string already contains, so a raw name breaks at "_" / "-" / "." —
//     somewhere meaningful — instead of mid-token;
//   * the mono line below carries the raw `name` whenever the headline is
//     showing something else and there is no provenance competing for it, so
//     the exact identity is never only in a tooltip.
const NAME_BREAK_RE = /([_\-.]+)/g;
function titleWithBreaks(s) {
  return escapeHtml(String(s == null ? "" : s)).replace(NAME_BREAK_RE, "$1<wbr>");
}

function provenanceLine(meta) {
  if (!meta) return null;
  const p = meta.provenance || {};
  const parts = [p.organism, p.tissue, p.modality].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

// ---------- skeletons ----------
function renderSkeletons() {
  const grid = document.getElementById("plate-grid");
  grid.innerHTML = "";
  for (let i = 0; i < 4; i++) {
    const sk = document.createElement("div");
    sk.className = "plate-skeleton";
    grid.appendChild(sk);
  }
}

// ---------- filter + sort ----------
// A dataset is an "atlas" for filtering purposes only when it is BOTH sharded
// as one (meta.atlas, set by backend/atlas.py at import) and actually holds a
// cohort. A one-section atlas is a single specimen that happens to use the
// sharded layout, and listing it under Atlas would misrepresent it.
function isAtlasCohort(d) {
  return !!(d && d.atlas && (d.n_sections || 1) > 1);
}

function applyFilterSort(items) {
  const fl = PV.filterText.trim().toLowerCase();
  const modes = PV.modeFilters;
  // "atlas" lives in the same chip set but is a different axis from 2D/3D/
  // non-spatial (kind of dataset vs geometry). Mode chips OR among themselves;
  // Atlas ANDs over the result, so Atlas alone means "every cohort" and
  // Atlas + 2D means "2D cohorts" rather than "2D sets plus cohorts".
  const wantAtlas = modes.has("atlas");
  const modeWanted = new Set([...modes].filter(f => f !== "atlas" && f !== "all"));
  let out = items.filter(d => {
    if (wantAtlas && !isAtlasCohort(d)) return false;
    if (!modes.has("all") && modeWanted.size) {
      const m = d.spatial_mode || "2d";
      if (!modeWanted.has(m)) return false;
    }
    if (fl) {
      const meta = PV.meta.get(d.name);
      const provBlob = meta ? Object.values(meta.provenance || {}).join(" ") : "";
      const blob = `${d.name} ${d.title || ""} ${d.spatial_mode} ${provBlob}`.toLowerCase();
      if (!blob.includes(fl)) return false;
    }
    return true;
  });
  const num = (d, k) => Number(d[k] || 0);
  switch (PV.sort) {
    case "cells":    out.sort((a, b) => num(b, "n_cells") - num(a, "n_cells")); break;
    case "sections": out.sort((a, b) => num(b, "n_sections") - num(a, "n_sections")); break;
    case "genes":    out.sort((a, b) => num(b, "n_genes") - num(a, "n_genes")); break;
    case "recent":   /* manifest order = alphabetic; fine */ break;
  }
  return out;
}

// ---------- summary text ----------
function updateSummary(visible, total) {
  const totalCells = visible.reduce((s, d) => s + (d.n_cells || 0), 0);
  const label = total === visible.length
    ? `${total} specimen${total === 1 ? "" : "s"} · ${fmtCells(totalCells)} cells`
    : `${visible.length} / ${total} specimens · ${fmtCells(totalCells)} cells`;
  const sum = document.getElementById("pv-toolbar-summary");
  if (sum) sum.textContent = label;
}

// ---------- sparkline ----------
function sparklineSVG(meta, accentVar) {
  if (!meta || !Array.isArray(meta.sections) || meta.sections.length <= 1) return "";
  const counts = meta.sections.map(s => Number(s.n_cells || 0));
  const max = Math.max(...counts, 1);
  const W = 100, H = 18, bw = Math.max(2, Math.min(8, (W - (counts.length - 1) * 2) / counts.length));
  const gap = counts.length > 1 ? (W - bw * counts.length) / (counts.length - 1) : 0;
  let bars = "";
  counts.forEach((c, i) => {
    const h = Math.max(2, (c / max) * H);
    const x = i * (bw + gap);
    const y = H - h;
    bars += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}" rx="0.5"/>`;
  });
  return `<svg class="plate-sparkline" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
}

// ---------- plate factory ----------
// ONE plate implementation, used by both the grid and the showcase carousel.
// They differ in how plates are laid out and what a click means, never in what
// a plate IS — so the ⋯ menu, Update Preview, spotlight and rotation wiring
// cannot drift between the two views.
function createPlate(d, i) {
  {
    const meta = PV.meta.get(d.name);
    const accent = accentForMode(d.spatial_mode);
    const prov = provenanceLine(meta);
    // Headline = the dataset's title; mono line = provenance, falling back to
    // the raw name when the headline is not already showing it. See
    // titleWithBreaks() for why the headline needs explicit break points.
    const display = d.title || d.name;
    // `PV.meta.has` gates the fallback so the line does not show the raw name
    // for one frame and then swap it for provenance the moment meta.json lands.
    const idLine = prov || (PV.meta.has(d.name) && display !== d.name ? d.name : "");
    const plate = document.createElement("div");
    plate.className = "plate pv-glass-surface";   // shared Liquid-Glass material
    plate.dataset.flipId = d.name;   // stable key so GSAP Flip can morph on sort/filter
    plate.style.setProperty("--plate-accent", accent);

    // The edit icon beside the headline (datasetRename.js renames in place).
    const renameBtn = typeof DATASET_RENAME !== "undefined" ? DATASET_RENAME.buttonHtml(d) : "";

    const apertureInner = d.has_thumbnail
      ? `<img class="plate-thumb" alt="${(d.title || d.name).replace(/"/g, "&quot;")} thumbnail"
            src="/datasets/${encodeURIComponent(d.name)}/thumbnail.png${d.thumbnail_version ? `?v=${d.thumbnail_version}` : ""}"
            onerror="this.outerHTML='<span class=&quot;plate-aperture-placeholder&quot;>⊕ &nbsp; preview</span>'">`
      : `<span class="plate-aperture-placeholder">⊕ &nbsp; preview</span>`;

    plate.innerHTML = `
      <span class="plate-spot"></span>
      <button class="plate-menu" type="button" title="Actions" aria-label="Actions for ${escapeHtml(d.name)}">
        <span class="material-symbols-outlined">more_horiz</span>
      </button>
      <div class="plate-menu-pop" role="menu"></div>
      <div class="plate-head">
        <span class="plate-num">№ ${String(i + 1).padStart(3, "0")}</span>
        <span class="plate-code-group">
          <span class="plate-code">${(d.spatial_mode || "").toUpperCase() || "—"}</span>
          <button class="plate-preview-btn" type="button" data-act="refresh-preview"
                  title="Update preview" aria-label="Update preview for ${(d.title || d.name).replace(/"/g, "&quot;")}">
            <span class="material-symbols-outlined">refresh</span>
          </button>
        </span>
      </div>
      <div class="plate-aperture">${apertureInner}<span class="plate-corners" aria-hidden="true"></span><span class="plate-sweep" aria-hidden="true"></span></div>
      <div class="plate-name-row">
        <h3 class="plate-name" title="${escapeHtml(display)}">${titleWithBreaks(display)}</h3>${renameBtn}
      </div>
      <p class="plate-prov ${idLine ? "" : "pending"}" title="${escapeHtml(idLine)}">${escapeHtml(idLine) || "—"}</p>
      <span class="plate-accent-rule" aria-hidden="true"></span>
      <div class="plate-divider" aria-hidden="true"></div>
      <div class="plate-stats">
        <div class="plate-stat"><span class="plate-stat-num">${fmtCells(d.n_cells || 0)}</span><span class="plate-stat-lbl">cells</span></div>
        ${d.n_sections > 1 ? `<div class="plate-stat"><span class="plate-stat-num">${d.n_sections}</span><span class="plate-stat-lbl">sections</span></div>` : ""}
        ${d.n_genes ? `<div class="plate-stat"><span class="plate-stat-num">${fmtCells(d.n_genes)}</span><span class="plate-stat-lbl">genes</span></div>` : ""}
        ${d.has_obsm ? `<div class="plate-stat"><span class="plate-stat-num">●</span><span class="plate-stat-lbl">obsm</span></div>` : ""}
      </div>
      ${sparklineSVG(meta, accent)}
    `;

    // click-to-open everywhere EXCEPT the overflow menu / its popover / the
    // Update-Preview button (which has its own isolated handler below) and the
    // rename icon, its editor, and the click-away that ends an edit here.
    plate.addEventListener("click", (e) => {
      if (e.target.closest(".plate-menu, .plate-menu-pop, .plate-preview-btn")) return;
      if (typeof DATASET_RENAME !== "undefined" && DATASET_RENAME.ownsClick(e, d.name)) return;
      // Card / preview / title → the view chooser (not the Viewer directly).
      openViewChooser(d.name);
    });
    if (typeof DATASET_RENAME !== "undefined") DATASET_RENAME.wire(plate, d, "plate");

    // Update Preview: isolated from the card's open action, the ⋯ menu, and
    // delete. Marks a forced refresh and opens the Spatial Viewer, which
    // captures a fresh canonical base image once fully rendered (see openDataset
    // → VIEWER.captureThumbnailIfNeeded).
    const previewBtn = plate.querySelector(".plate-preview-btn");
    if (previewBtn) {
      previewBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        PENDING_PREVIEW_REFRESH.add(d.name);
        openDataset(d.name);
      });
    }

    // Register the preview image for shared 2D rotation display (no-op for 3D).
    const thumbImg = plate.querySelector(".plate-thumb");
    if (thumbImg && typeof THUMBS !== "undefined") {
      THUMBS.apply(thumbImg, d.name, d.thumbnail_base_angle || 0, (d.spatial_mode === "3d"));
    }

    wirePlateMenu(plate, d);
    return plate;
  }
}

/**
 * Show one browse mode and EMPTY the other two.
 *
 * Hiding alone is not enough: a hidden container keeps its plates in the
 * document, so `document.querySelectorAll(".plate")` still finds the previous
 * mode's cards — stale, duplicated, and holding on to their images and
 * spotlight listeners. Emptying makes the DOM say exactly what is on screen.
 */
function showBrowseMode(mode) {
  const grid = document.getElementById("plate-grid");
  const carousel = document.getElementById("pv-carousel");
  const table = document.getElementById("pv-table-wrap");
  grid.style.display = mode === "grid" ? "" : "none";
  carousel.style.display = mode === "carousel" ? "" : "none";
  table.style.display = mode === "table" ? "" : "none";
  if (mode !== "grid") grid.innerHTML = "";
  if (mode !== "carousel") {
    document.getElementById("pv-carousel-stage").innerHTML = "";
    document.getElementById("pv-carousel-rail").innerHTML = "";
  }
  if (mode !== "table") document.getElementById("pv-tbody").innerHTML = "";
}

// ---------- grid render ----------
function renderGrid(items) {
  showBrowseMode("grid");
  const grid = document.getElementById("plate-grid");
  grid.innerHTML = "";
  items.forEach((d, i) => grid.appendChild(createPlate(d, i)));
  initPlateSpotlights("#plate-grid");
}

// ---------- showcase carousel ----------
// Five plates at a time: two shrinking flankers each side of the selected one.
// The window is a MODULAR slice of the filtered list, so the ends join up and
// there is no dead edge to bump into — with fewer than five specimens the ring
// simply renders as many as exist, each at most once.
const CAROUSEL_SLOTS = [-2, -1, 0, 1, 2];

// Exactly three specimens is the one size where the outer slots collide with
// the inner ones: (center - 2) and (center + 1) are the SAME specimen mod 3,
// and so are (center - 1) and (center + 2). Walking the slots from the far
// left therefore hands the next specimen slot -2 and the previous one slot -1,
// and the de-duplication below then drops both right-hand slots — leaving both
// flankers stacked on the left, the outer one all but off the frame, and the
// right side empty. Taking the three NEAREST slots instead gives one plate per
// side. One and two specimens fail the same walk worse: slot -2 comes first and
// is the selected specimen itself (center - 2 ≡ center), so the only card would
// sit at the far left as a bare flanker — no centre card, no name, nothing to
// open it by. Nearest first serves every short ring: 1 → {0}, 2 → {0, -1},
// 3 → {0, -1, 1}, 4 → {0, -1, 1, -2}.
const CAROUSEL_SLOTS_NEAR = [0, -1, 1, -2, 2];

function carouselWindow(n, center) {
  if (n <= 0) return [];
  const seen = new Set();
  const out = [];
  for (const slot of (n < 5 ? CAROUSEL_SLOTS_NEAR : CAROUSEL_SLOTS)) {
    if (out.length >= n) break;
    const idx = ((center + slot) % n + n) % n;
    if (seen.has(idx)) continue;      // n < 5: never show one specimen twice
    seen.add(idx);
    out.push({ idx, slot });
  }
  return out;
}

// How long a slot takes to travel, in ms. Must match the transition on
// .carousel-slot in home.css — it is what decides when a departed plate can
// safely be removed from the DOM.
const CAROUSEL_SLIDE_MS = 520;

/**
 * Render the ring by RECONCILING the stage, never by rebuilding it.
 *
 * Rebuilding would make stepping through specimens snap instead of slide: a
 * freshly created element already has its final `--slot-x`, so there is no
 * previous value for the CSS transition to animate from. Keeping each plate's
 * element alive across a move and only changing its `data-slot` gives the
 * browser both ends of the journey, and the transition does the rest.
 *
 * Plates leaving the window travel one slot PAST the edge and are removed once
 * they get there; plates arriving are mounted just outside the opposite edge and
 * moved in on the next frame. A plate that leaves and comes straight back (a
 * fast reversal) is caught mid-exit and reused, so it flies back rather than
 * being destroyed and reborn.
 *
 * Plates are matched by DATASET, never by position. A search or a filter
 * renumbers the list, and matching by index would leave every surviving
 * element showing whichever dataset sat at that index before: the centre card
 * would fall out of step with the selection and the Showcase surface beside
 * it, and a click on it would open the wrong dataset. A kept plate
 * is also rebuilt when what it shows changes (its number, its manifest entry,
 * or its meta.json arriving after the first render, which is what fills in the
 * provenance line that would otherwise stay "—").
 */
function plateSignature(d, i) {
  return JSON.stringify([i, d, PV.meta.has(d.name)]);
}

function renderCarousel(items) {
  showBrowseMode("carousel");
  const stage = document.getElementById("pv-carousel-stage");
  const rail = document.getElementById("pv-carousel-rail");

  const n = items.length;
  PV.carouselIndex = n ? ((PV.carouselIndex % n) + n) % n : 0;
  const center = PV.carouselIndex;

  const want = new Map();                       // name -> { idx, slot }
  for (const { idx, slot } of carouselWindow(n, center)) want.set(items[idx].name, { idx, slot });

  // What is already on stage, including anything mid-exit (so it can be
  // reclaimed rather than duplicated).
  const present = new Map();                    // name -> slot element
  for (const el of stage.querySelectorAll(".carousel-slot")) {
    const k = el.dataset.name;
    if (!present.has(k) || el.dataset.exiting !== "1") present.set(k, el);
  }

  const dress = (el, idx, slot) => {
    el.dataset.slot = String(slot);
    el.dataset.idx = String(idx);
    el.setAttribute("aria-current", slot === 0 ? "true" : "false");
    // Only the centre plate is exposed to AT; the flankers are navigation
    // targets whose content is announced once they arrive.
    if (slot === 0) el.removeAttribute("aria-hidden");
    else el.setAttribute("aria-hidden", "true");
  };

  // ---- 1. plates leaving the window --------------------------------------
  for (const [name, el] of present) {
    if (want.has(name)) continue;
    if (el.dataset.exiting === "1") continue;   // already on its way
    const from = Number(el.dataset.slot) || 0;
    el.dataset.exiting = "1";
    el.setAttribute("aria-hidden", "true");
    el.dataset.slot = from <= 0 ? "-3" : "3";   // continue in the same direction
    clearTimeout(el._pvExit);
    el._pvExit = setTimeout(() => el.remove(), CAROUSEL_SLIDE_MS + 60);
  }

  // ---- 2. plates that stay, moving to their new slot ----------------------
  for (const [name, { idx, slot }] of want) {
    const el = present.get(name);
    if (!el) continue;
    if (el.dataset.exiting === "1") {           // reclaim a reversing plate
      clearTimeout(el._pvExit);
      delete el.dataset.exiting;
    }
    const sig = plateSignature(items[idx], idx);
    if (el.dataset.sig !== sig) {               // same dataset, new content
      el.replaceChildren(createPlate(items[idx], idx));
      el.dataset.sig = sig;
    }
    dress(el, idx, slot);
  }

  // ---- 3. plates arriving from beyond the edge ----------------------------
  for (const [name, { idx, slot }] of want) {
    if (present.has(name)) continue;
    const el = document.createElement("div");
    el.className = "carousel-slot";
    el.dataset.name = name;
    // The slot transform lives on this WRAPPER, never on the plate itself.
    // Plates carry inline transforms of their own (the hover lift, and GSAP
    // Flip's during a reflow), and an inline transform beats any class rule, so
    // a slot transform on the plate is silently discarded.
    dress(el, idx, slot <= 0 ? -3 : 3);         // mount outside the frame
    el.appendChild(createPlate(items[idx], idx));
    el.dataset.sig = plateSignature(items[idx], idx);
    stage.appendChild(el);
    // Force layout so the browser records the off-stage position as the
    // transition's starting point; without this the element is only ever seen
    // at its final slot and slides nowhere.
    void el.offsetWidth;
    dress(el, idx, slot);
  }

  // A click on a flanker MOVES the ring; only the centre plate opens. Capture
  // phase, so this decision is made before the plate's own open handler runs.
  if (!stage._pvWired) {
    stage._pvWired = true;
    stage.addEventListener("click", (e) => {
      // A gesture that travelled is a drag, not a click: swallow the click the
      // browser synthesizes on release so the plate under the pointer does not
      // also open. Set by wireCarouselDrag(); consumed exactly once.
      if (stage._pvDragged) {
        stage._pvDragged = false;
        e.stopPropagation(); e.preventDefault();
        return;
      }
      const slotEl = e.target.closest(".carousel-slot");
      if (!slotEl || slotEl.dataset.slot === "0") return;
      if (e.target.closest(".plate-menu, .plate-menu-pop, .plate-preview-btn, " + RENAME_UI)) return;
      e.stopPropagation();
      e.preventDefault();
      carouselGo(Number(slotEl.dataset.idx), true);
    }, true);
  }

  // The rail is rebuilt only when the specimen list itself changed; on a plain
  // move just the lit tick changes, which keeps its scroll position steady.
  // "Changed" is the list of names, not its length: a filter that swaps one
  // three-item list for another would otherwise keep the old tick titles.
  const ticks = rail.querySelectorAll(".pv-carousel-tick");
  const listKey = items.map(d => d.name).join("\n");
  if (ticks.length !== n || rail._pvListKey !== listKey) {
    rail._pvListKey = listKey;
    rail.innerHTML = items.map((d, i) =>
      `<button type="button" class="pv-carousel-tick${i === center ? " is-on" : ""}"
               role="tab" aria-selected="${i === center}" data-idx="${i}"
               title="${(d.title || d.name).replace(/"/g, "&quot;")}"></button>`).join("");
  } else {
    ticks.forEach((t, i) => {
      t.classList.toggle("is-on", i === center);
      t.setAttribute("aria-selected", String(i === center));
    });
  }
  if (!rail._pvWired) {
    rail._pvWired = true;
    rail.addEventListener("click", (e) => {
      const t = e.target.closest(".pv-carousel-tick");
      if (t) carouselGo(Number(t.dataset.idx), true);
    });
  }
  // Keep the active tick in view when a cohort has dozens of specimens.
  // Written as a direct scrollLeft rather than scrollIntoView: that API walks
  // EVERY scrollable ancestor, and #view-home main is one (style.css's
  // `overflow-y: auto`). Even with `block: "nearest"` it can nudge main down
  // on first paint, sliding the hero wordmark under the fixed cmdbar.
  // Scrolling the rail itself touches one axis of one element and cannot
  // reach an ancestor.
  const activeTick = rail.querySelector(".pv-carousel-tick.is-on");
  if (activeTick) {
    rail.scrollLeft = activeTick.offsetLeft
      - (rail.clientWidth - activeTick.offsetWidth) / 2;
  }

  initPlateSpotlights("#pv-carousel-stage");
  syncSpecimenPanel(items[center] || null);
}

/** Move the ring to `idx` (absolute, wraps). `absolute:false` steps by delta. */
function carouselGo(idx, absolute) {
  // Moving the ring abandons a name being edited on the centre plate.
  if (typeof DATASET_RENAME !== "undefined") DATASET_RENAME.cancelActive();
  const items = applyFilterSort(PV.items);
  const n = items.length;
  if (!n) return;
  PV.carouselIndex = absolute
    ? ((idx % n) + n) % n
    : ((PV.carouselIndex + idx) % n + n) % n;
  renderCarousel(items);
}

/**
 * 1:1 drag on the showcase ring.
 *
 * Gives the ring a gesture that tracks the pointer for its whole length and
 * decides the step from where the user actually let go.
 *
 * The whole STAGE is translated, never the slots: each slot already carries a
 * `--slot-x` transform plus its own transition, and each plate carries inline
 * transforms of its own (hover lift, GSAP Flip), so a second transform written
 * onto either would be discarded. Translating their common ancestor composites
 * on the GPU and leaves both untouched.
 *
 * The ring is modular — there is no first or last specimen — so no rubber-band
 * applies here: there is no edge to resist against.
 */
// The rename icon, its inline editor and its status line (datasetRename.js):
// a press or click there is never a carousel gesture or an open.
const RENAME_UI = ".pv-rename-btn, .pv-rename-editor, .pv-rename-status";

const CAROUSEL_DRAG_THRESHOLD = 4;    // px before a press becomes a drag
const CAROUSEL_DRAG_COMMIT = 0.35;    // fraction of one slot that commits a step

function wireCarouselDrag(stage) {
  if (stage._pvDragWired) return;
  stage._pvDragWired = true;

  let dragging = false, startX = 0, dx = 0, raf = 0, pid = null;

  // Distance between two adjacent slot centres, measured from the live layout
  // so it follows the responsive slot sizing rather than guessing at it.
  const stepPx = () => {
    const a = stage.querySelector('.carousel-slot[data-slot="0"]');
    const b = stage.querySelector('.carousel-slot[data-slot="1"]');
    if (a && b) {
      const ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const d = Math.abs((rb.left + rb.width / 2) - (ra.left + ra.width / 2));
      if (d > 8) return d;
    }
    return Math.max(80, stage.clientWidth * 0.3);
  };

  const paint = () => {
    raf = 0;
    stage.style.transform = `translate3d(${dx.toFixed(1)}px,0,0)`;
  };

  const end = (commit) => {
    if (!dragging) return;
    dragging = false;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    if (pid != null && stage.hasPointerCapture?.(pid)) stage.releasePointerCapture(pid);
    pid = null;

    const moved = Math.abs(dx) > CAROUSEL_DRAG_THRESHOLD;
    // Where the ring lands. Dragging right (+dx) pulls it toward the PREVIOUS
    // specimen, the same sign convention the prev/next buttons use.
    //
    // Round to the nearest slot, but treat anything past CAROUSEL_DRAG_COMMIT of
    // one slot as at least one step: a short deliberate flick that snapped all
    // the way back to where it started would read as the gesture having been
    // ignored. This is a displacement rule, not momentum.
    let steps = 0;
    if (commit && moved) {
      const per = stepPx();
      const n = Math.abs(dx) / per;
      if (n >= CAROUSEL_DRAG_COMMIT) steps = -Math.sign(dx) * Math.max(1, Math.round(n));
    }

    // Ride back to rest over exactly the slot travel time, so the stage and the
    // slots underneath it finish together. CAROUSEL_SLIDE_MS is the existing
    // constant that mirrors .carousel-slot's transition in home.css — a token
    // duration here would silently desync the two halves of one movement.
    stage.style.transition = `transform ${CAROUSEL_SLIDE_MS}ms var(--ease-out)`;
    stage.style.transform = "translate3d(0,0,0)";
    setTimeout(() => { stage.style.transition = ""; stage.style.transform = ""; },
               CAROUSEL_SLIDE_MS + 40);

    // A drag that ended on a plate must not also open it. Consumed by the
    // capture-phase click handler in renderCarousel().
    stage._pvDragged = moved;
    if (steps) carouselGo(steps, false);
    dx = 0;
  };

  stage.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    // The ⋯ menu, its popover and Update Preview own their own gestures; so do
    // the rename icon and its input (a press-and-drag there selects text).
    if (e.target.closest(".plate-menu, .plate-menu-pop, .plate-preview-btn, " + RENAME_UI)) return;
    dragging = true; startX = e.clientX; dx = 0; pid = null;
    stage._pvDragged = false;
    stage.style.transition = "";
    // NOTE: no setPointerCapture here, deliberately. Capturing on pointerdown
    // retargets the click the browser synthesizes on release to the CAPTURING
    // element, so every plain click on a plate would arrive on the stage with
    // e.target === stage — the flanker handler's closest('.carousel-slot') finds
    // nothing and the plate's own open handler never runs at all. Capture is
    // taken below, the moment the gesture is actually a drag; by then the click
    // is one we intend to swallow anyway.
  });

  stage.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    dx = e.clientX - startX;
    if (Math.abs(dx) <= CAROUSEL_DRAG_THRESHOLD) return;
    if (pid == null) {
      // From here on the ring keeps following the pointer even if it leaves
      // the rail, instead of dropping the gesture at the boundary.
      pid = e.pointerId;
      try { stage.setPointerCapture(pid); } catch (_) { pid = null; }
    }
    if (!raf) raf = requestAnimationFrame(paint);
  });

  // Plate previews are <img>, and an <img> is natively draggable: pulling one
  // sideways starts an HTML5 drag, which fires pointercancel and would kill
  // the whole gesture one move in (capturing the pointer on pointerdown is
  // not an option, see the note above). Cancelling
  // dragstart while our own drag is live suppresses it without taking
  // drag-the-image-out away from anyone the rest of the time.
  stage.addEventListener("dragstart", (e) => { if (dragging) e.preventDefault(); });

  stage.addEventListener("pointerup", () => end(true));
  stage.addEventListener("pointercancel", () => end(false));
  stage.addEventListener("lostpointercapture", () => end(true));
}

function syncSpecimenPanel(entry) {
  if (typeof SPECIMEN !== "undefined") SPECIMEN.show(entry);
}

function wirePlateMenu(plate, d) {
  const btn = plate.querySelector(".plate-menu");
  const pop = plate.querySelector(".plate-menu-pop");
  pop.innerHTML = `
    <button class="plate-menu-item" data-act="open"><span class="material-symbols-outlined">open_in_new</span><span>Choose view</span></button>
    <button class="plate-menu-item" data-act="copy"><span class="material-symbols-outlined">content_copy</span><span>Copy name</span></button>
    <button class="plate-menu-item" data-act="schema"><span class="material-symbols-outlined">schema</span><span>Show schema</span></button>
    <div class="plate-menu-sep"></div>
    <button class="plate-menu-item danger" data-act="delete"><span class="material-symbols-outlined">delete</span><span>Delete…</span></button>
  `;
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    document.querySelectorAll(".plate-menu-pop.open").forEach(o => { if (o !== pop) o.classList.remove("open"); });
    document.querySelectorAll(".plate-menu.open").forEach(o => { if (o !== btn) o.classList.remove("open"); });
    pop.classList.toggle("open");
    btn.classList.toggle("open", pop.classList.contains("open"));
  });
  pop.addEventListener("click", (e) => {
    e.stopPropagation();
    const item = e.target.closest(".plate-menu-item");
    if (!item) return;
    const act = item.dataset.act;
    pop.classList.remove("open"); btn.classList.remove("open");
    handleAction(act, d);
  });
}

async function handleAction(act, d) {
  switch (act) {
    case "open":   openViewChooser(d.name); break;
    case "copy":
      try { await navigator.clipboard.writeText(d.name); toast(`Copied "${d.name}"`); }
      catch { toast("Clipboard blocked", "warn"); }
      break;
    case "schema": {
      const meta = await fetchMeta(d.name);
      if (!meta) { toast("No meta.json available", "warn"); break; }
      const json = JSON.stringify(meta, null, 2);
      const w = window.open("", "_blank");
      if (w) {
        w.document.title = `${d.name} · schema`;
        // A blank window loads none of our stylesheets, so var() cannot be used
        // there — but the RESOLVED token values can be carried across, so the
        // schema dump follows whichever theme the app is in.
        const css = getComputedStyle(document.body);
        const tok = (n, fb) => (css.getPropertyValue(n) || "").trim() || fb;
        w.document.body.style.cssText =
          `margin:0;background:${tok("--bg-primary", "#0c0e14")};` +
          `color:${tok("--text-primary", "#e4e6f0")};` +
          `font-family:ui-monospace,Menlo,monospace;font-size:12px;padding:18px;white-space:pre-wrap`;
        w.document.body.textContent = json;
      }
      break;
    }
    case "delete": openDeleteModal(d.name); break;
  }
}

// ---------- table render ----------
function renderTable(items) {
  showBrowseMode("table");
  const tbody = document.getElementById("pv-tbody");
  tbody.innerHTML = "";

  items.forEach((d) => {
    const meta = PV.meta.get(d.name);
    const modality = meta?.provenance?.modality || "—";
    const tr = document.createElement("tr");
    tr.dataset.name = d.name;
    // Fixed-size positioned host: THUMBS pins the preview absolutely inside it,
    // so a rotated/fitted image can never feed its own size back into the cell
    // (which would grow the row on every refit).
    const thumb = d.has_thumbnail
      ? `<span class="pv-table-thumb-box"><img class="pv-table-thumb" alt="" src="/datasets/${encodeURIComponent(d.name)}/thumbnail.png${d.thumbnail_version ? `?v=${d.thumbnail_version}` : ""}"
            onerror="this.style.visibility='hidden'"></span>`
      : `<span class="pv-table-thumb-box"><span class="pv-table-thumb"></span></span>`;
    // Row actions, deliberately UNEQUAL: the destructive action must not carry
    // the same weight as the primary one (Choose view). Delete is icon-only,
    // with its label in title/aria-label, which keeps it keyboard-reachable and
    // screen-reader-explicit while making it read as a secondary affordance.
    // .pv-row-actions fades the whole group in on row hover; .pv-row-act-icon
    // is the hook for a square-padding rule, which belongs in the stylesheet.
    // Every text cell is escaped: the title is free text (and renamed here),
    // the modality comes from meta.json, and the server lists a folder copied
    // into datasets/ under whatever name it has (serve.py _adopt_unlisted).
    const renameBtn = typeof DATASET_RENAME !== "undefined" ? DATASET_RENAME.buttonHtml(d, "row") : "";
    tr.innerHTML = `
      <td class="pv-th-thumb">${thumb}</td>
      <td class="cell-name">${escapeHtml(d.name)}</td>
      <td class="cell-title"><span class="pv-rename-cell"><span class="cell-title-text">${escapeHtml(d.title || "")}</span>${renameBtn}</span></td>
      <td class="num cell-mode">${modeLabel(d.spatial_mode)}</td>
      <td class="num">${fmtCells(d.n_cells || 0)}</td>
      <td class="num">${d.n_genes ? fmtCells(d.n_genes) : "—"}</td>
      <td class="num">${d.n_sections || 1}</td>
      <td>${escapeHtml(modality)}</td>
      <td class="pv-th-actions">
        <span class="pv-row-actions">
          <button type="button" class="pv-row-act" data-act="open">Choose view</button>
          <button type="button" class="pv-row-act danger pv-row-act-icon" data-act="delete"
                  title="Delete ${escapeHtml(d.name)}…" aria-label="Delete ${escapeHtml(d.name)}">
            <span class="material-symbols-outlined" aria-hidden="true"
                  style="font-size:var(--fs-14);line-height:1;display:block">delete</span>
          </button>
        </span>
      </td>
    `;
    tr.addEventListener("click", (e) => {
      const btn = e.target.closest(".pv-row-act");
      if (btn) { e.stopPropagation(); handleAction(btn.dataset.act, d); return; }
      if (typeof DATASET_RENAME !== "undefined" && DATASET_RENAME.ownsClick(e, d.name)) return;
      // Table row → the view chooser (not the Viewer directly).
      openViewChooser(d.name);
    });
    if (typeof DATASET_RENAME !== "undefined") DATASET_RENAME.wire(tr, d, "row");
    tbody.appendChild(tr);
    const timg = tr.querySelector("img.pv-table-thumb");
    if (timg && typeof THUMBS !== "undefined") {
      THUMBS.apply(timg, d.name, d.thumbnail_base_angle || 0, (d.spatial_mode === "3d"));
    }
  });
}

// ---------- master render ----------
// Skipped while a dataset name is being edited in place: each browse mode
// rebuilds its plates or rows, which would take the input away mid-word. The
// edit's end (save, cancel, a click away) calls flushDeferredRender().
function render() {
  if (typeof DATASET_RENAME !== "undefined" && DATASET_RENAME.isEditing()) {
    PV.renderDeferred = true;
    return;
  }
  PV.renderDeferred = false;
  // A focused edit icon stays focused across the rebuild (its dataset's new icon).
  const keepFocus = typeof DATASET_RENAME !== "undefined" ? DATASET_RENAME.focusedButton() : null;
  renderNow();
  if (keepFocus) DATASET_RENAME.refocus(keepFocus);
}

function flushDeferredRender() {
  if (!PV.renderDeferred) return;
  PV.renderDeferred = false;
  render();
}

// The dataset the carousel is centred on (the index is into the FILTERED list).
function carouselCentreName() {
  const f = applyFilterSort(PV.items);
  if (!f.length) return null;
  const e = f[((PV.carouselIndex % f.length) + f.length) % f.length];
  return e ? e.name : null;
}

function renderNow() {
  const filtered = applyFilterSort(PV.items);
  // Keep the centred dataset centred by name when the list under the index
  // changed (a rename, a refresh that added or removed datasets).
  if (PV.followName) {
    const i = filtered.findIndex(d => d.name === PV.followName);
    if (i >= 0) PV.carouselIndex = i;
    PV.followName = null;
  }
  updateSummary(filtered, PV.items.length);
  const empty = document.getElementById("datasets-empty");
  const showcase = document.getElementById("home-showcase");
  // The specimen panel belongs to the Showcase, which is the only mode with a
  // single selected specimen for it to show. Grid and Table are both surveys of
  // the whole list, so they take the full width and the panel steps aside.
  if (showcase) showcase.classList.toggle("is-wide", PV.density !== "carousel");

  if (filtered.length === 0) {
    document.getElementById("plate-grid").innerHTML = "";
    document.getElementById("pv-tbody").innerHTML = "";
    document.getElementById("pv-table-wrap").style.display = "none";
    document.getElementById("pv-carousel").style.display = "none";
    document.getElementById("plate-grid").style.display = "";
    empty.style.display = "";
    empty.textContent = PV.items.length
      ? "⊕   No specimens match these filters."
      : "⊕   No specimens yet. Press Upload, or open one of the Example Datasets.";
    syncSpecimenPanel(null);
    return;
  }
  empty.style.display = "none";
  if (PV.density === "table") { renderTable(filtered); syncSpecimenPanel(null); }
  else if (PV.density === "grid") { renderGrid(filtered); syncSpecimenPanel(null); }
  else renderCarousel(filtered);
}

// ---------- count-up stat ----------
function setStat(id, target) {
  const el = document.getElementById(id);
  if (!el) return;
  el.innerHTML = `<em>${fmtCells(target)}</em>`;
  if (target < 10) return;
  const span = el.querySelector("em");
  let cur = 0;
  const dur = 700, started = performance.now();
  function tick(t) {
    const k = Math.min(1, (t - started) / dur);
    const eased = 1 - Math.pow(1 - k, 3);
    cur = Math.round(target * eased);
    span.textContent = fmtCells(cur);
    if (k < 1) requestAnimationFrame(tick);
    else span.textContent = fmtCells(target);
  }
  requestAnimationFrame(tick);
}

// ---------- dataset list refresh ----------
// opts.revalidate: false skips the Showcase's asset check (a rename: the
// assets are the same files, though their version token changes with meta.json,
// and the check would set the same specimen down again).
async function refreshDatasetList(opts = {}) {
  const revalidate = opts.revalidate !== false;
  // One request at a time; one asked for meanwhile runs right after it, so a
  // refresh that matters (a rename's) is never swallowed by one already going.
  const again = () => { PV.refreshAgain = true; PV.refreshAgainRevalidate = PV.refreshAgainRevalidate || revalidate; };
  if (PV.refreshing) { again(); return; }
  PV.refreshing = true;
  const refreshBtn = document.getElementById("pv-refresh");
  if (refreshBtn) refreshBtn.classList.add("spinning");
  if (opts.skeleton !== false && PV.items.length === 0) renderSkeletons();

  try {
    const gen = PV.listGen;
    const data = await apiGET("/api/datasets");
    // A rename landed while this was in flight: the answer may predate it and
    // would put the old name back. Ask again instead (see finally).
    if (gen !== PV.listGen) { again(); return; }
    const centre = carouselCentreName();
    PV.items = data.datasets || [];
    if (centre && !PV.followName) PV.followName = centre;

    render();
    // Coming back from the Viewer after a palette edit, or refreshing after a
    // re-import: the Showcase's assets may be stale, and only the server can
    // say (it rebuilds them on the next ask).
    if (revalidate && typeof SPECIMEN !== "undefined" && SPECIMEN.revalidate) SPECIMEN.revalidate();

    // Lazy-fetch meta.json for provenance in parallel; re-render incrementally.
    const toFetch = PV.items.filter(d => !PV.meta.has(d.name));
    if (toFetch.length) {
      const batchSize = toFetch.length < 30 ? toFetch.length : 30;
      let pending = 0, scheduled = false;
      const scheduleRerender = () => {
        if (scheduled) return;
        scheduled = true;
        requestAnimationFrame(() => { scheduled = false; render(); });
      };
      for (const d of toFetch) {
        pending++;
        fetchMeta(d.name).then(() => { scheduleRerender(); });
        if (pending >= batchSize && toFetch.length > 30) {
          await new Promise(r => setTimeout(r, 0));
          pending = 0;
        }
      }
    }
  } catch (e) {
    const grid = document.getElementById("plate-grid");
    grid.innerHTML = `<p class="status err">Failed to list datasets: ${e.message}</p>`;
    toast(`Failed to load datasets: ${e.message}`, "err");
  } finally {
    setTimeout(() => refreshBtn?.classList.remove("spinning"), 700);
    PV.refreshing = false;
    if (PV.refreshAgain) {
      const rv = PV.refreshAgainRevalidate;
      PV.refreshAgain = false;
      PV.refreshAgainRevalidate = false;
      refreshDatasetList({ skeleton: false, revalidate: rv });
    }
  }
}

// ---------- dataset renamed (datasetRename.js) ----------
// Everything this file keys on a dataset's name moves from `old` to `name`;
// `title` is the new display name. Called in every tab: the one that renamed
// (opts.local) and the others, from the "dataset-renamed" broadcast. The same
// id with a new title (a title-only change) updates the title alone.
function appDatasetRenamed(old, name, title, opts = {}) {
  const renamed = old !== name;
  PV.listGen++;
  const centre = carouselCentreName();
  // The manifest entry, mutated in place: the carousel, the Showcase and any
  // pending callback holding it see the new name at once.
  let entry = null;
  for (const d of PV.items) if (d.name === old) { entry = d; d.name = name; d.title = title; }
  if (entry && renamed) PV.items = PV.items.filter(d => d === entry || d.name !== name);
  // meta.json: the cached copy moves; one fetched under the old name and still
  // in flight is dropped (fetchMeta caches only its current request). A copy
  // left under the new name belonged to a dataset that no longer exists.
  const meta = PV.meta.get(old);
  if (renamed) { PV.meta.delete(old); PV.meta.delete(name); PV.metaPending.delete(old); }
  if (meta) { meta.name = name; meta.title = title; PV.meta.set(name, meta); }
  if (renamed && PENDING_PREVIEW_REFRESH.delete(old)) PENDING_PREVIEW_REFRESH.add(name);

  // The Split View and the QC page, if one of them shows the dataset.
  const shown = (typeof SPLITVIEW !== "undefined" && SPLITVIEW.titleOf)
    ? (SPLITVIEW.titleOf({ name, title }, PV.meta.get(name) || null) || name) : (title || name);
  if (CHOOSER.name === old) {
    CHOOSER.name = name;
    CHOOSER.title = shown;
    const el = document.getElementById("chooser-dataset");
    if (el) { el.textContent = shown; el.title = name; }
  }
  if (QC.name === old) {
    QC.name = name;
    for (const id of ["qc-dataset", "qc-dataset-title"]) {
      const el = document.getElementById(id);
      if (el) el.textContent = shown;
    }
  }
  // QC answers move with the dataset; one held under the new name belonged to
  // a dataset since renamed away or deleted, and is forgotten.
  if (renamed && QC_JSON_CACHE.name === name) { QC_JSON_CACHE.name = null; QC_JSON_CACHE.data = null; }
  if (QC_JSON_CACHE.name === old) QC_JSON_CACHE.name = name;
  if (renamed) {
    const job = QC_COMPUTE.jobs.get(old);
    QC_COMPUTE.jobs.delete(name);
    if (job) { QC_COMPUTE.jobs.delete(old); QC_COMPUTE.jobs.set(name, job); }
  }
  // The Delete dialog open on it (in another tab): it now asks for the new name.
  if (renamed && deleteTarget === old) {
    deleteTarget = name;
    const nm = document.getElementById("delete-target-name");
    const inp = document.getElementById("delete-confirm-input");
    const btn = document.getElementById("delete-confirm");
    if (nm) nm.textContent = name;
    if (inp) inp.placeholder = name;
    if (btn && inp) btn.disabled = inp.value.trim() !== name;
  }

  // The carousel matches its plates by dataset: re-key the slot so the renamed
  // plate is rebuilt where it stands instead of leaving and arriving again,
  // and keep the ring on the dataset it was showing.
  if (renamed) {
    for (const el of document.querySelectorAll("#pv-carousel-stage .carousel-slot")) {
      if (el.dataset.name === old) el.dataset.name = name;
    }
  }
  if (centre) PV.followName = centre === old ? name : centre;

  // Home draws now and then asks the server for the authoritative list. Behind
  // another view nothing is drawn: going back to Home refreshes the list.
  if (document.getElementById("view-home")?.classList.contains("active")) {
    render();
    // A rename the current search no longer matches would just vanish.
    if (opts.local && entry && !applyFilterSort(PV.items).includes(entry)) {
      toast(`Renamed to “${title}” — hidden by the current search.`);
    }
    refreshDatasetList({ skeleton: false, revalidate: false });
  }
}

// ---------- delete flow ----------
let deleteTarget = null;
function openDeleteModal(name) {
  deleteTarget = name;
  document.getElementById("delete-target-name").textContent = name;
  const inp = document.getElementById("delete-confirm-input");
  const btn = document.getElementById("delete-confirm");
  const status = document.getElementById("delete-status");
  inp.value = ""; inp.placeholder = name;
  btn.disabled = true;
  status.textContent = ""; status.className = "status";
  showModal("delete-modal", true);
  setTimeout(() => inp.focus(), 60);
}
function closeDeleteModal() {
  showModal("delete-modal", false);
  deleteTarget = null;
}
async function confirmDelete() {
  if (!deleteTarget) return;
  const name = deleteTarget;
  const btn = document.getElementById("delete-confirm");
  const status = document.getElementById("delete-status");
  btn.disabled = true;
  status.textContent = "Deleting…"; status.className = "status";
  try {
    const r = await fetch(`/api/datasets/${encodeURIComponent(name)}`, { method: "DELETE" });
    if (!r.ok) {
      let detail = "";
      try { detail = (await r.json()).error || ""; } catch {}
      throw new Error(`HTTP ${r.status}${detail ? ": " + detail : ""}`);
    }
    closeDeleteModal();
    PV.meta.delete(name);
    toast(`Deleted ${name}`);
    await refreshDatasetList({ skeleton: false });
  } catch (e) {
    status.textContent = `Failed to delete: ${e.message}`;
    status.className = "status err";
    btn.disabled = false;
  }
}
function wireDeleteModal() {
  const modal = document.getElementById("delete-modal");
  if (!modal) return;
  const inp = document.getElementById("delete-confirm-input");
  const btn = document.getElementById("delete-confirm");
  inp.addEventListener("input", () => { btn.disabled = inp.value.trim() !== deleteTarget; });
  inp.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !btn.disabled) confirmDelete();
    if (e.key === "Escape") closeDeleteModal();
  });
  btn.addEventListener("click", confirmDelete);
  document.getElementById("delete-cancel").addEventListener("click", closeDeleteModal);
  modal.querySelector(".delete-close").addEventListener("click", closeDeleteModal);
  modal.querySelector(".modal-backdrop").addEventListener("click", closeDeleteModal);
}

// ---------- toolbar wiring ----------
function wireToolbar() {
  // Re-render with a GSAP Flip morph — plates slide to new positions / fade in
  // and out — when the result set changes from the toolbar. Falls back to a
  // plain render when motion is unavailable. (Live search keeps instant render.)
  const reflow = () => (window.PVMotion ? PVMotion.crossfadeFlip(".plate, .pv-table tbody tr", render) : render());

  // density segmented
  document.querySelectorAll(".pv-seg").forEach(seg => {
    if (seg.dataset.density === PV.density) seg.classList.add("active");
    else seg.classList.remove("active");
    seg.addEventListener("click", () => {
      PV.density = seg.dataset.density;
      STORE.set("ui.density2", PV.density);
      document.querySelectorAll(".pv-seg").forEach(s => s.classList.toggle("active", s === seg));
      reflow();
    });
  });

  // carousel navigation — buttons, arrow keys, horizontal wheel/trackpad
  document.getElementById("pv-carousel-prev")?.addEventListener("click", () => carouselGo(-1, false));
  document.getElementById("pv-carousel-next")?.addEventListener("click", () => carouselGo(+1, false));
  window.addEventListener("keydown", (e) => {
    if (PV.density !== "carousel") return;
    const home = document.getElementById("view-home");
    if (!home || !home.classList.contains("active")) return;
    if (e.target?.matches?.("input, textarea, select, [contenteditable]")) return;
    if (e.key === "ArrowLeft") { e.preventDefault(); carouselGo(-1, false); }
    else if (e.key === "ArrowRight") { e.preventDefault(); carouselGo(+1, false); }
  });
  const stage = document.getElementById("pv-carousel-stage");
  if (stage) {
    let wheelLock = 0;
    stage.addEventListener("wheel", (e) => {
      // Only claim clearly-horizontal gestures; a vertical scroll over the
      // showcase must still scroll the page. A sideways scroll inside the name
      // being edited scrolls its text, not the ring.
      if (Math.abs(e.deltaX) <= Math.abs(e.deltaY)) return;
      if (e.target && e.target.closest && e.target.closest(".pv-rename-editor")) return;
      e.preventDefault();
      const now = performance.now();
      if (now - wheelLock < 260) return;      // one step per flick
      wheelLock = now;
      carouselGo(e.deltaX > 0 ? +1 : -1, false);
    }, { passive: false });
    wireCarouselDrag(stage);
  }

  // sort
  const sortSel = document.getElementById("pv-sort-select");
  if (sortSel) {
    sortSel.value = PV.sort;
    sortSel.addEventListener("change", () => {
      PV.sort = sortSel.value;
      STORE.set("ui.sort", PV.sort);
      reflow();
    });
  }

  // filter chips (multi-select; "all" is exclusive)
  document.querySelectorAll(".pv-chip").forEach(chip => {
    chip.addEventListener("click", () => {
      const f = chip.dataset.filter;
      if (f === "all") {
        PV.modeFilters = new Set(["all"]);
      } else {
        PV.modeFilters.delete("all");
        if (PV.modeFilters.has(f)) PV.modeFilters.delete(f);
        else PV.modeFilters.add(f);
        if (PV.modeFilters.size === 0) PV.modeFilters.add("all");
      }
      document.querySelectorAll(".pv-chip").forEach(c => c.classList.toggle("active", PV.modeFilters.has(c.dataset.filter)));
      reflow();
    });
  });

  // refresh
  const refreshBtn = document.getElementById("pv-refresh");
  if (refreshBtn) refreshBtn.addEventListener("click", () => refreshDatasetList({ skeleton: false }));
}

// ---------- help modal ----------
function openHelpModal() { showModal("help-modal", true); }
function closeHelpModal() { showModal("help-modal", false); }
function wireHelpModal() {
  const btn = document.getElementById("btn-help");
  if (btn) btn.addEventListener("click", openHelpModal);
  const m = document.getElementById("help-modal");
  if (!m) return;
  m.querySelector(".help-close")?.addEventListener("click", closeHelpModal);
  m.querySelector(".modal-backdrop")?.addEventListener("click", closeHelpModal);
}

// ---------- close popovers on outside click ----------
function wireGlobalClose() {
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".plate-menu, .plate-menu-pop")) {
      document.querySelectorAll(".plate-menu-pop.open").forEach(o => o.classList.remove("open"));
      document.querySelectorAll(".plate-menu.open").forEach(o => o.classList.remove("open"));
    }
    // Lasso selection-shape menu: close on any click outside the button/menu
    // itself. Don't yank focus here — whatever the user actually clicked
    // should keep it; focus is only forced back to the button on Escape or
    // an explicit shape selection (see POLYGON.closeShapeMenu callers).
    if (typeof POLYGON !== "undefined" && POLYGON.shapeMenuOpen &&
        !e.target.closest("#lasso-shape-menu, #btn-polygon")) {
      POLYGON.closeShapeMenu(false);
    }
    // Header dropdowns (Image / Boundaries / Capture): same outside-click
    // rule, for whichever menus VIEWER.HEADER_MENUS lists.
    if (typeof VIEWER !== "undefined" && VIEWER.closeHeaderMenus && VIEWER.HEADER_MENUS &&
        !e.target.closest(VIEWER.HEADER_MENUS.map(([m, b]) => `#${m}, #${b}`).join(", "))) {
      VIEWER.closeHeaderMenus();
    }
  });
}

// ---------- viewer/home transitions ----------
// Resolves true once the viewer opened, false when it failed (the failure has
// already been reported and the app is back on Home). `opts.transition: "none"`
// is for callers that stage their own transition.
let OPEN_DATASET_SEQ = 0;
async function openDataset(name, opts) {
  const seq = ++OPEN_DATASET_SEQ;
  ATMOS.stop();
  switchView("viewer", opts && opts.transition === "none" ? { transition: "none" } : undefined);
  // Was this open explicitly requested as a preview refresh (card button)?
  const manual = PENDING_PREVIEW_REFRESH.delete(name);
  try {
    const opened = await VIEWER.open(name);
    // A newer open (another dataset, or the user went back) took over while this
    // one was loading: it must not touch the thumbnail or report success.
    if (opened === false || seq !== OPEN_DATASET_SEQ) return false;
    // A #dataset/ link to a name the dataset has since been renamed from: the
    // server answered it, and meta.json carries the current name, which the
    // rest of the viewer and the address bar take too (datasetRename.js).
    const current = (VIEWER.meta && VIEWER.meta.name) || name;
    if (current !== name && typeof DATASET_RENAME !== "undefined") DATASET_RENAME.adoptAlias(name, current);
    // Replace the generated fallback with a real Viewer capture once fully
    // rendered. Auto only when no valid capture exists yet (source !==
    // viewer_capture); manual always. Non-blocking + non-fatal — the viewer is
    // already usable regardless of capture outcome.
    if (typeof VIEWER.captureThumbnailIfNeeded === "function") {
      const entry = datasetEntry(current);
      VIEWER.captureThumbnailIfNeeded(current, {
        manual,
        source: entry ? entry.thumbnail_source : undefined,
      });
    }
    return true;
  }
  // Failure reports through the app's own status surface, never window.alert():
  // the user is already being bounced back to Home, and a native modal on top of
  // that is a second, blocking interruption for the same event.
  catch (e) {
    // A superseded open that fails late must not yank the user home from the
    // dataset they are now looking at.
    if (seq !== OPEN_DATASET_SEQ) return false;
    toast("Failed to open dataset: " + e.message, "err"); switchView("home"); ATMOS.resume(); return false;
  }
}

// ---------- view chooser ----------
// The chooser is the normal user-facing entry point for a dataset: home cards,
// previews, titles, table rows, the menu "Choose view" action, the random-
// specimen button, and the post-conversion "Choose view →" button all route
// here via openViewChooser(). The Tissue half then calls openDataset()
// directly (never back through openViewChooser — that would loop). The Viewer is
// NOT initialized until the user picks the Tissue.
//
// Transient in-memory identity — the chooser deliberately has no hash/deep-link
// (a refresh returns to normal home / #dataset routing). A direct
// #dataset/<name> URL opens the Viewer directly via syncHash() →
// openDataset(), bypassing the chooser, so bookmarks of the Viewer work.
//
// The page is two halves, Quality Control and Tissue, for every dataset (an
// atlas included): one activation of a half opens its view.
const CHOOSER = { name: null, title: null };
// Stable identity of the dataset currently shown in the QC view, used by the
// "EXPLORE TISSUE" action to open the Spatial Viewer for the same dataset.
const QC = { name: null };

// Single-slot qc.json cache, shared by the Split View preview and the QC page
// so entering QC straight from the chooser does not re-download the same
// file. Only the most recent dataset is held; `fresh: true` always bypasses
// it.
const QC_JSON_CACHE = { name: null, data: null };
async function loadQcJson(name, opts) {
  if (!name) return null;
  if (!(opts && opts.fresh) && QC_JSON_CACHE.name === name) return QC_JSON_CACHE.data;
  let data = null;
  try {
    const r = await fetch(`/datasets/${encodeURIComponent(name)}/qc.json`, { cache: "no-store" });
    if (r.ok) data = await r.json();
  } catch (_) { /* callers render their own unavailable state */ }
  QC_JSON_CACHE.name = name; QC_JSON_CACHE.data = data;
  return data;
}

// ===== lazy QC computation ==================================================
// A dataset may have no qc.json at all, and reporting that as "no recognized
// quality-control metrics" would read as a statement about the DATA.
// backend/qc.py needs nothing but the converted binaries
// (gene_counts.bin + cells.bin) to produce it, so a miss is not an answer:
// it is a job to start.
//
// This client owns exactly one thing — turning "qc.json is missing" into
// "qc.json exists, or we know why it never will" — against the two endpoints
// the backend exposes:
//
//   POST /api/qc/compute {dataset}  -> {status:"ready"} | {status:"running",job_id}
//   GET  /api/qc/job?id=<job_id>    -> {status:"running",pct,msg} | {status:"done"} | {status:"error",error}
//
// The job endpoint never carries the payload: on "done" we re-fetch
// qc.json, so the file stays the single source of truth on both sides.
//
// ONE registry keyed by dataset name, because two surfaces ask the same
// question about the same dataset (the chooser preview on selection, and the
// QC page if the user clicks through before the job lands) and neither may
// start a second run of a computation the server is already doing.
const QC_COMPUTE = {
  POLL_FAST_MS: 600,        // small sections finish inside a couple of ticks …
  POLL_MS: 1500,            // … atlas-scale ones run for minutes; stop hammering
  FAST_WINDOW_MS: 8000,
  // A job that never reaches a terminal state must not leave the panel spinning
  // for the rest of the session. Six minutes leaves ample room, the sharded
  // atlas path included.
  CEILING_MS: 6 * 60 * 1000,
  MAX_POLL_ERRORS: 5,       // tolerate a blip; give up on a pattern
  // dataset name -> job record. TERMINAL records are kept on purpose: without
  // them, flipping back to a dataset whose QC genuinely yielded nothing would
  // POST a fresh compute every single time. A page reload is the retry, plus
  // the explicit one the QC page's error state offers.
  jobs: new Map(),
};

// The state every QC surface renders from. `phase` is the only thing they
// branch on, and it has four values on purpose — "error" must never be
// collapsed into "unavailable", because telling someone their data has no QC
// when the computation merely failed misreports their data.
function qcJobState(job) {
  return { phase: job.phase, pct: job.pct, msg: job.msg, qc: job.qc, error: job.error };
}
function qcJobEmit(job, patch) {
  Object.assign(job, patch);
  const st = qcJobState(job);
  // Array copy: a listener may unsubscribe itself on the terminal state.
  for (const fn of Array.from(job.listeners)) {
    try { fn(st); } catch (e) { console.warn("[qc] listener failed:", e); }
  }
  return st;
}

function qcStartJob(name) {
  const job = {
    name, phase: "computing", pct: 0, msg: "Starting", qc: null, error: null,
    listeners: new Set(), promise: null,
  };
  QC_COMPUTE.jobs.set(name, job);
  job.promise = qcRunJob(job);
  return job;
}

// Drives one dataset's computation to a terminal state. Resolves — never
// rejects — so a caller awaiting it always gets something renderable.
async function qcRunJob(job) {
  const name = job.name;
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  let res;
  try {
    res = await apiJSON("/api/qc/compute", { dataset: name });
  } catch (e) {
    // 400 (unsafe/unknown name, or not converted), 503 (no numpy/scipy) and a
    // dead server all land here. None of them is "this dataset has no QC".
    return qcJobEmit(job, { phase: "error", error: String((e && e.message) || e) });
  }

  // "ready" means the file appeared without us — either it was always there and
  // our cache slot was stale, or another client's job finished first. Either
  // way the answer is on disk, so skip straight to the re-fetch below.
  if (res && res.status !== "ready") {
    const id = res && res.job_id;
    if (!id) return qcJobEmit(job, { phase: "error", error: "server returned no job id" });
    const t0 = Date.now();
    let pollErrors = 0;
    for (;;) {
      const elapsed = Date.now() - t0;
      if (elapsed > QC_COMPUTE.CEILING_MS) {
        return qcJobEmit(job, {
          phase: "error",
          error: `still running after ${Math.round(QC_COMPUTE.CEILING_MS / 60000)} minutes`,
        });
      }
      await sleep(elapsed < QC_COMPUTE.FAST_WINDOW_MS ? QC_COMPUTE.POLL_FAST_MS : QC_COMPUTE.POLL_MS);
      let j;
      // A 404 ("unknown job") throws here too. It is counted with the transient
      // failures rather than special-cased: the server restarting mid-job and
      // the network dropping are indistinguishable from the client, and both
      // end the same way once the retries run out.
      try { j = await apiGET(`/api/qc/job?id=${encodeURIComponent(id)}`); }
      catch (e) {
        if (++pollErrors > QC_COMPUTE.MAX_POLL_ERRORS) {
          return qcJobEmit(job, { phase: "error", error: String((e && e.message) || e) });
        }
        continue;
      }
      pollErrors = 0;
      if (j && j.status === "done") break;
      if (j && j.status === "error") {
        return qcJobEmit(job, { phase: "error", error: String(j.error || "computation failed") });
      }
      if (!j || j.status !== "running") {
        return qcJobEmit(job, { phase: "error", error: "unexpected job status" });
      }
      const pct = Number(j.pct);
      qcJobEmit(job, {
        pct: Number.isFinite(pct) ? Math.max(0, Math.min(100, pct)) : job.pct,
        msg: String(j.msg || ""),
      });
    }
  }

  // Terminal: read what was actually written. `fresh` is mandatory — the cache
  // slot is holding the null that started all this.
  const qc = await loadQcJson(name, { fresh: true });
  if (!qc) {
    return qcJobEmit(job, { phase: "error", pct: 100, error: "no qc.json was written" });
  }
  // A file with zero renderable metrics is the honest "nothing to compute"
  // answer, resolved through the SAME helper the chooser gate and the QC page
  // use so all three agree on what counts as a metric.
  return qcJobEmit(job, {
    phase: qcMetricList(qc).length ? "ready" : "unavailable", pct: 100, msg: "", qc,
  });
}

/**
 * Resolve a dataset's QC, computing it on demand when the importer never did.
 *
 * `onState` is called with every state the resolution passes through, ending
 * on exactly one terminal state; the same terminal state is also the resolved
 * value. Callers that only paint are expected to do it all from the callback —
 * a caller that awaits must re-check its own dataset identity afterwards,
 * because minutes can pass.
 *
 * Never throws, and never starts a second job for a dataset already in flight.
 */
async function ensureQc(name, onState) {
  const emit = (st) => {
    if (onState) { try { onState(st); } catch (e) { console.warn("[qc] listener failed:", e); } }
    return st;
  };
  const idle = { phase: "unavailable", pct: 0, msg: "", qc: null, error: null };
  if (!name) return emit(idle);

  // Anything already on disk wins outright: no request, no job, no spinner for
  // a dataset that ships with qc.json.
  const existing = await loadQcJson(name);
  if (existing) {
    return emit({ phase: qcMetricList(existing).length ? "ready" : "unavailable",
                  pct: 100, msg: "", qc: existing, error: null });
  }

  const job = QC_COMPUTE.jobs.get(name) || qcStartJob(name);
  if (job.phase !== "computing") return emit(qcJobState(job));   // memoized answer

  const listener = (st) => emit(st);
  job.listeners.add(listener);
  emit(qcJobState(job));               // paint "computing" now, not one poll later
  try { return await job.promise; }
  finally { job.listeners.delete(listener); }
}

// Forget a dataset's memoized failure so the next ensureQc() genuinely retries.
// Only the QC page's error state calls this — an automatic retry would turn a
// backend that is down into a poll loop nobody asked for.
function qcForget(name) {
  if (!name) return;
  QC_COMPUTE.jobs.delete(name);
  if (QC_JSON_CACHE.name === name) { QC_JSON_CACHE.name = null; QC_JSON_CACHE.data = null; }
}

// Blank the Tissue half's picture. The <img> is ONE persistent element shared by
// every dataset, so anything left in it belongs to the dataset one is leaving:
// called synchronously before the /api/datasets round-trip, so switching never
// shows the previous specimen while the new one is still being resolved.
function resetChooserSpatialPreview() {
  const img = document.getElementById("chooser-spatial-thumb");
  const fallback = document.getElementById("chooser-spatial-fallback");
  if (!img || !fallback) return;
  img.onload = img.onerror = null;
  if (typeof THUMBS !== "undefined") THUMBS.clear(img);   // drop the old dataset's bookkeeping
  img.removeAttribute("src");
  img.style.display = "none";
  fallback.style.display = "";
}

// Each call supersedes the one before it: everything after the /api/datasets
// await checks this token, so the SLOWEST response can never paint over the
// dataset the user actually chose (its title, its pictures, its QC).
let CHOOSER_SEQ = 0;

// opts.transition: passed to switchView.
async function openViewChooser(name, opts = {}) {
  const seq = ++CHOOSER_SEQ;
  CHOOSER.name = name;
  CHOOSER.title = name;
  // Everything on screen belongs to the dataset being left, so both halves are
  // emptied on this synchronous tick, before the /api/datasets round-trip:
  // switching never shows the previous specimen, or the previous dataset's
  // metrics or progress bar, attributed to the new one.
  resetChooserSpatialPreview();
  const tissueBtn = document.getElementById("chooser-spatial");
  const statsHost = document.getElementById("chooser-spatial-stats");
  const qcHost = document.getElementById("chooser-qc-visual");
  const qcSum = document.getElementById("chooser-qc-summary");
  if (statsHost) statsHost.replaceChildren();
  setChooserQcBusy(false);
  setChooserQcAvailability();
  if (typeof SPLITVIEW !== "undefined") SPLITVIEW.renderQc(qcHost, { phase: "loading" });
  if (qcSum) qcSum.textContent = "";

  // Reuse the existing small /api/datasets payload for the title, the numbers
  // and the thumbnail state/version (no cell data). Non-fatal if unavailable.
  let entry = null;
  try {
    const data = await apiGET("/api/datasets");
    entry = (data.datasets || []).find(e => e.name === name) || null;
  } catch (_) { /* fall back to name-only below */ }
  if (seq !== CHOOSER_SEQ) return;
  // Dataset identity is carried explicitly (never inferred from visible text).
  // The title is the one on Home's showcase; the raw name stays as its tooltip.
  const titleEl = document.getElementById("chooser-dataset");
  const showTitle = (meta) => {
    CHOOSER.title = SPLITVIEW.titleOf(entry, meta) || name;
    titleEl.textContent = CHOOSER.title;
    titleEl.title = name;
  };
  showTitle(PV.meta.get(name) || null);

  // The Tissue field takes the dataset's spatial-mode colour, the same
  // three-way encoding its Home card carries (accentForMode).
  if (tissueBtn) tissueBtn.dataset.mode = (entry && entry.spatial_mode) || "2d";

  // Tissue: the stored specimen preview (decorative only — no deck.gl, no
  // coordinates, no cell arrays), with the stable thumbnail_version cache-bust.
  // For an atlas it is the cohort montage. The load handlers carry the dataset
  // identity: a late event from the previous dataset's PNG must not toggle the
  // new one's visibility.
  const img = document.getElementById("chooser-spatial-thumb");
  const fallback = document.getElementById("chooser-spatial-fallback");
  const showThumb = !!(entry && entry.has_thumbnail);
  if (showThumb) {
    const v = entry.thumbnail_version ? `?v=${entry.thumbnail_version}` : "";
    img.onerror = () => { if (CHOOSER.name !== name) return; img.style.display = "none"; fallback.style.display = ""; };
    img.onload = () => { if (CHOOSER.name !== name) return; img.style.display = ""; fallback.style.display = "none"; };
    img.src = `/datasets/${encodeURIComponent(name)}/thumbnail.png${v}`;
  }
  // (no `else` — resetChooserSpatialPreview() already left the fallback showing)

  // The Tissue half's three numbers. Cells and genes come with the entry; the
  // cell-type count needs meta.json, which Home has usually fetched already.
  if (typeof SPLITVIEW !== "undefined" && statsHost) {
    const statEntry = entry || { name };
    SPLITVIEW.renderStats(statsHost, statEntry, PV.meta.get(name) || null);
    if (!PV.meta.has(name)) {
      fetchMeta(name).then((meta) => {
        if (CHOOSER.name === name && meta) { SPLITVIEW.renderStats(statsHost, statEntry, meta); showTitle(meta); }
      });
    }
  }

  // Quality Control: the dataset's qc.json, drawn by SPLITVIEW. Opening the
  // page, not the click on the half, is the trigger for a missing qc.json:
  // starting here overlaps the computation with the seconds spent on this
  // page, so by the time the half is picked the metrics are usually on disk.
  // ensureQc() dedupes, so the click joins this job rather than starting a
  // second one.
  //
  // The status region is written ONLY when a computation actually ran. The
  // overwhelmingly common path is a qc.json that already exists, and
  // narrating "quality control ready" on every visit would be noise.
  let wasComputing = false;
  ensureQc(name, (st) => {
    if (CHOOSER.name !== name) return;            // dataset switched while loading
    if (typeof SPLITVIEW !== "undefined") {
      SPLITVIEW.renderQc(qcHost, { ...st, name });   // the name lets it add the per-cell layer
      const sentence = SPLITVIEW.qcSummary(st);
      // Part of the half's accessible name: rewritten only when it changes,
      // never once per poll.
      if (qcSum && qcSum.textContent !== sentence) qcSum.textContent = sentence;
    }
    if (st.phase === "computing") {
      if (!wasComputing) qcAnnounce(`Computing quality control for ${CHOOSER.title}.`);
      wasComputing = true;
      setChooserQcBusy(true);
      return;
    }
    setChooserQcBusy(false);
    // A FAILED computation is not "this dataset has no QC": the gate stays
    // open (it fails open on null), so opening the half can retry.
    if (st.phase !== "error") setChooserQcAvailability(st.qc);
    if (wasComputing) {
      qcAnnounce(st.phase === "ready"
        ? `Quality control ready for ${CHOOSER.title}.`
        : (st.phase === "error"
            ? `Quality control could not be computed for ${CHOOSER.title}.`
            : `No quality-control metrics for ${CHOOSER.title}.`));
    }
  });

  ATMOS.stop();
  switchView("chooser", opts.transition ? { transition: opts.transition } : undefined);
  // The arrow keys move between the halves (the #view-chooser keydown listener
  // wired once in initApp), which needs focus already INSIDE the page —
  // switchView() never moves focus on its own (util.js). The Tissue half takes
  // it, as the usual way in. `preventScroll` avoids a jump, and a pointer-
  // driven open paints no focus ring (browsers only show :focus-visible for a
  // programmatic focus() after keyboard input), so this never reads as a focus
  // steal for pointer users.
  if (tissueBtn) tissueBtn.focus({ preventScroll: true });

  // Orientation + fit LAST, once the chooser is actually on screen: THUMBS
  // measures the live frame, which is still 0x0 while the view is
  // display:none — the fit would silently fall back to scale 1 and only
  // recover on the next ResizeObserver pass. (No-op rotation for 3D.)
  if (showThumb && typeof THUMBS !== "undefined") {
    THUMBS.apply(img, name, entry.thumbnail_base_angle || 0, (entry.spatial_mode === "3d"));
  }
  // A 2D section's sharper picture (the Home specimen's decal, every cell at
  // 2048 px) replaces the thumbnail in place once it is fitted — see
  // SPLITVIEW.sharpen. 3D datasets and atlases keep their thumbnail.
  if (typeof SPLITVIEW !== "undefined") SPLITVIEW.sharpen(img, entry, () => seq === CHOOSER_SEQ);
}

// ===== QC availability ======================================================
// ONE resolver, used by BOTH the chooser gate and the QC page, so the panel can
// never advertise a destination the page then refuses to draw. `qc.defaults`
// alone is not enough: an id listed there with no entry under `qc.metrics`
// renders as a section containing zero cards — the empty page the gate
// exists to keep people out of.
function qcMetricList(qc) {
  const metrics = (qc && qc.metrics && typeof qc.metrics === "object") ? qc.metrics : {};
  // `defaults` is an ORDERING hint, not the inventory. Keying the list off it
  // alone would hide every metric on any dataset whose qc.json ships a short or
  // empty `defaults` while `metrics` is fully populated — and take both the
  // chooser gate and the QC page down together, since they resolve through
  // here. The inventory is what `metrics` actually holds; defaults and
  // `available` only decide what comes first.
  const seen = new Set();
  return [
    ...(Array.isArray(qc && qc.defaults) ? qc.defaults : []),
    ...(Array.isArray(qc && qc.available) ? qc.available : []),
    ...Object.keys(metrics),
  ]
    .filter(id => !seen.has(id) && seen.add(id))
    .map(id => (metrics[id] ? { id, ...metrics[id] } : null))
    .filter(Boolean);
}

/**
 * Gate the Quality Control half on whether QC actually exists.
 *
 * Called with NO ARGUMENT this means "not resolved yet" and restores the live
 * state — loadQcJson() returns `null` for a missing or unreadable qc.json, so
 * null is a real answer here and cannot double as the pending sentinel.
 *
 * Disabled rather than merely dimmed: the half is a <button>, and a
 * live-looking control that leads to a blank page is exactly what this gate
 * prevents. `disabled` also drops it from the tab order. The reason is drawn in
 * the half itself and is its sr-only summary, so it stays part of the
 * accessible name (see openViewChooser).
 */
function setChooserQcAvailability(qc) {
  const btn = document.getElementById("chooser-qc");
  if (!btn) return;
  // FAIL OPEN. Only a qc.json that loaded and genuinely has no metrics closes
  // this gate. `undefined` (not resolved yet) and `null` (fetch or parse failed)
  // both leave the route open: a transient failure silently greying out Quality
  // Control is far worse than the occasional empty page it prevents,
  // because nothing on screen tells the user it is a failure rather than a fact
  // about their data.
  const has = (qc === undefined) || (qc === null) || qcMetricList(qc).length > 0;
  // A half that is about to refuse focus hands it to its neighbour first, so a
  // keyboard user is never left on a disabled control (or on <body>).
  if (!has && document.activeElement === btn) {
    document.getElementById("chooser-spatial")?.focus({ preventScroll: true });
  }
  btn.disabled = !has;
  btn.classList.toggle("is-unavailable", !has);
}

/**
 * Mark the Quality Control half as BUSY — deliberately not as disabled.
 *
 * Busy and unavailable are different facts and must not share a vocabulary.
 * The gate above disables a half because its destination has nothing to draw;
 * a half whose metrics are seconds away has to stay fully lit and fully
 * clickable — clicking it early is a legitimate thing to do, and the QC page
 * shows the same computing state when it happens. So this only adds
 * `aria-busy` (the assistive-tech signal for "working") and a class; the
 * progress itself is drawn in the half. It never touches `disabled`, which
 * keeps the fail-open gate the sole owner of that bit.
 */
function setChooserQcBusy(busy) {
  const btn = document.getElementById("chooser-qc");
  if (!btn) return;
  btn.classList.toggle("is-computing", !!busy);
  if (busy) btn.setAttribute("aria-busy", "true");
  else btn.removeAttribute("aria-busy");
}

// The chooser's polite status region (#chooser-qc-status, a visually-hidden
// role="status" in index.html). Used ONLY for the transitions of a computation
// that actually ran — see the call sites in openViewChooser().
function qcAnnounce(msg) {
  const el = document.getElementById("chooser-qc-status");
  if (el) el.textContent = msg || "";
}

// Compact number formatting for QC axis/summary labels.
function qcFmt(n) {
  if (!isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + "M";
  if (a >= 1e4) return (n / 1e3).toFixed(a >= 1e5 ? 0 : 1) + "k";
  if (a >= 100 || Number.isInteger(n)) return String(Math.round(n));
  return n.toFixed(a >= 10 ? 1 : 2);
}

// Map a registry accent colour (from qc.json) to a controlled semantic accent
// name; CSS owns the actual token. Arbitrary/unrecognized values → "neutral"
// (never injects a raw colour string into the interface).
const QC_ACCENT_BY_COLOR = {
  "#6fe0bd": "mint",     // --phosphor
  "#5b7bff": "indigo",   // --indigo
  "#e2b25a": "gold",     // --edition
};
function qcAccentName(color) {
  return QC_ACCENT_BY_COLOR[String(color || "").trim().toLowerCase()] || "neutral";
}

// Controlled per-metric UI descriptors (singular/plural noun + integer-range
// formatting) for the SHARED histogram component. Unknown/future metrics fall
// back to their persisted qc.json `unit` (continuous formatting) — no per-metric
// conditional blocks in the render/interaction code.
const QC_METRIC_UI = {
  genes_per_cell:       { one: "gene",       many: "genes",       integer: true },
  transcripts_per_cell: { one: "transcript", many: "transcripts", integer: true },
  cell_area:            { one: "µm²",        many: "µm²",         integer: false },
};
function qcMetricUI(m) {
  const d = QC_METRIC_UI[m && m.id];
  if (d) return d;
  const unit = (m && m.unit) ? String(m.unit) : "";
  return { one: unit, many: unit, integer: false };   // future metrics via qc.json unit
}

// Format a single bin edge. Integer metrics → full locale integer (no -0);
// continuous → the compact house formatter.
function qcEdgeFmt(x, integer) {
  if (!isFinite(x)) return "—";
  if (integer) { let r = Math.round(x); if (Object.is(r, -0)) r = 0; return r.toLocaleString(); }
  return qcFmt(x);
}
// Human range label for bin i. Data-driven overflow/underflow: the last bin
// holds the clamped ≥hi tail (→ "≥"), the first bin the ≤lo tail (→ "≤");
// interior bins are half-open [lo,hi) shown as "a–b" (upper exclusive).
// `spoken=true` yields an assistive-tech phrasing ("a to b" / "at least a").
function qcBinLabel(ctx, i, spoken) {
  const { lo, hi, n, ui, stats } = ctx;
  const w = (hi - lo) / n;
  const e = lo + i * w, e1 = lo + (i + 1) * w;
  const F = x => qcEdgeFmt(x, ui.integer);
  if (i === n - 1 && stats.max > hi) return (spoken ? "at least " : "≥ ") + F(e);
  if (i === 0 && stats.min < lo)     return (spoken ? "up to " : "≤ ") + F(e1);
  const a = F(e), b = F(e1);
  if (a === b) return a;
  return spoken ? `${a} to ${b}` : `${a}–${b}`;
}
function qcCountLabel(c) {
  return c === 1 ? "1 cell" : `${Number(c || 0).toLocaleString()} cells`;
}
// Median position as a 0..1 fraction of the [lo,hi] plot span, or null.
function qcMedianPos(median, lo, hi) {
  if (!isFinite(median) || !isFinite(lo) || !isFinite(hi) || hi <= lo) return null;
  return Math.min(1, Math.max(0, (median - lo) / (hi - lo)));
}
function qcMedianBin(ctx) {
  const p = qcMedianPos(ctx.stats.median, ctx.lo, ctx.hi);
  if (p == null) return Math.floor(ctx.n / 2);
  return Math.min(ctx.n - 1, Math.max(0, Math.floor(p * ctx.n)));
}

// Precomputed-bin histogram → SVG bars (no per-cell data; bins come from qc.json).
// Bar fill is inherited from the panel's --qc-accent (set via data-accent in CSS).
// Each bar carries data-bin so the shared interaction layer can highlight it.
// Shared SVG layout constants (viewBox units). TOP_PAD reserves a clear top band
// so the median label sits above the bars with breathing room; bars occupy the
// lower PLOT_H band only. The top band affects only the vertical
// placement/scale, never bar x/width/data.
const QC_HIST_W = 100, QC_HIST_PLOT_H = 40, QC_HIST_TOP_PAD = 12;
const QC_HIST_H = QC_HIST_TOP_PAD + QC_HIST_PLOT_H;   // total viewBox height (52)
function qcHistogramSVG(hist) {
  const counts = (hist && hist.counts) || [];
  const n = counts.length;
  if (!n) return "";
  const max = Math.max(...counts, 1);
  const gap = 0.4;
  const bw = (QC_HIST_W - gap * (n - 1)) / n;
  let bars = "";
  for (let i = 0; i < n; i++) {
    const h = counts[i] > 0 ? Math.max(0.6, (counts[i] / max) * QC_HIST_PLOT_H) : 0;
    if (h <= 0) continue;
    const x = i * (bw + gap);
    const y = QC_HIST_TOP_PAD + (QC_HIST_PLOT_H - h);   // baseline at bottom, top band reserved
    bars += `<rect data-bin="${i}" x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${bw.toFixed(2)}" height="${h.toFixed(2)}"/>`;
  }
  return `<svg class="qc-hist" viewBox="0 0 ${QC_HIST_W} ${QC_HIST_H}" preserveAspectRatio="none" aria-hidden="true">${bars}</svg>`;
}

// A histogram inside a reusable rounded framed data panel (.pv-data-panel):
// interactive plot (bars + median marker), axis, stats, description, plus a
// clamped tooltip and an AT live region. Interaction wired by qcWireHistograms.
function qcMetricCard(m) {
  const s = m.stats || {}, a = m.availability || {}, h = m.histogram || {};
  const unit = m.unit ? ` ${escapeHtml(m.unit)}` : "";
  const medPos = qcMedianPos(s.median, h.lo, h.hi);
  const median = medPos == null ? "" :
    `<div class="qc-median" style="left:${(medPos * 100).toFixed(2)}%" aria-hidden="true">
       <span class="qc-median-label">med ${escapeHtml(qcFmt(s.median))}</span>
     </div>`;
  return `
    <article class="pv-data-panel qc-card" data-accent="${qcAccentName(m.color)}">
      <div class="qc-card-head">
        <h3 class="qc-card-title">${escapeHtml(m.label)}</h3>
        <span class="qc-card-median" title="median">median ${qcFmt(s.median)}${unit}</span>
      </div>
      <div class="qc-plot" tabindex="0" role="group"
           aria-label="${escapeHtml(m.label)} distribution, ${h.n_bins || 0} bins; arrow keys to inspect bins">
        ${qcHistogramSVG(h)}
        ${median}
      </div>
      <div class="qc-card-axis"><span>${qcFmt(h.lo)}</span><span>${qcFmt(h.hi)}</span></div>
      <div class="qc-card-stats">
        <span><b>${qcFmt(s.min)}</b><i>min</i></span>
        <span><b>${qcFmt(s.median)}</b><i>median</i></span>
        <span><b>${qcFmt(s.max)}</b><i>max</i></span>
        <span><b>${qcFmt(a.n_valid)}</b><i>cells</i></span>
      </div>
      <div class="qc-tooltip" hidden aria-hidden="true">
        <span class="qc-tt-range"></span><span class="qc-tt-count"></span>
      </div>
      <span class="qc-live sr-only" role="status" aria-live="polite"></span>
    </article>`;
}

// ===== Shared histogram interaction (hover / keyboard / touch) ==============
// One active bin across all QC charts. Re-rendering QC replaces the DOM (and its
// listeners) so nothing leaks; the only persistent listener is a single guarded
// document dismiss handler.
let qcActive = null;          // { ctx, bin }
let qcDocDismissWired = false;

function qcClearActive() {
  if (!qcActive) return;
  const ctx = qcActive.ctx;
  if (ctx.svg) {
    ctx.svg.classList.remove("has-active");
    const r = ctx.svg.querySelector("rect.is-active");
    if (r) r.classList.remove("is-active");
  }
  if (ctx.tooltip) ctx.tooltip.hidden = true;
  if (ctx.live) ctx.live.textContent = "";
  qcActive = null;
}

function qcPositionTooltip(ctx, bin) {
  const { plot, tooltip, card, n } = ctx;
  const ttW = tooltip.offsetWidth, ttH = tooltip.offsetHeight;
  const barCenter = plot.offsetLeft + (bin + 0.5) / n * plot.clientWidth;
  let left = barCenter - ttW / 2;
  left = Math.max(6, Math.min(left, card.clientWidth - ttW - 6));   // clamp inside the panel
  let top = plot.offsetTop - ttH - 8;                               // prefer above the bars
  if (top < 4) top = plot.offsetTop + plot.clientHeight + 8;        // else below (no clipping)
  tooltip.style.left = `${Math.round(left)}px`;
  tooltip.style.top = `${Math.round(top)}px`;
}

function qcSetActive(ctx, bin) {
  if (qcActive && qcActive.ctx !== ctx) qcClearActive();   // moving to another chart
  bin = Math.min(ctx.n - 1, Math.max(0, bin | 0));
  qcActive = { ctx, bin };
  if (ctx.svg) {
    ctx.svg.classList.add("has-active");
    const prev = ctx.svg.querySelector("rect.is-active");
    if (prev) prev.classList.remove("is-active");
    const r = ctx.svg.querySelector(`rect[data-bin="${bin}"]`);
    if (r) r.classList.add("is-active");
  }
  const count = ctx.counts[bin] || 0;
  ctx.ttRange.textContent = `${qcBinLabel(ctx, bin, false)} ${ctx.ui.many}`;
  ctx.ttCount.textContent = qcCountLabel(count);
  ctx.live.textContent = `${qcBinLabel(ctx, bin, true)} ${ctx.ui.many}, ${qcCountLabel(count)}`;
  ctx.tooltip.hidden = false;
  qcPositionTooltip(ctx, bin);
}

function qcBinFromClientX(ctx, clientX) {
  const r = ctx.plot.getBoundingClientRect();
  if (r.width <= 0) return 0;
  return Math.min(ctx.n - 1, Math.max(0, Math.floor((clientX - r.left) / r.width * ctx.n)));
}

// Keep the median label inside the plot bounds (no left/right clipping).
function qcClampMedianLabel(card) {
  const med = card.querySelector(".qc-median");
  if (!med) return;
  const label = med.querySelector(".qc-median-label");
  const plot = card.querySelector(".qc-plot");
  if (!label || !plot || !plot.clientWidth) return;
  const center = (parseFloat(med.style.left) || 0) / 100 * plot.clientWidth;
  const lw = label.offsetWidth;
  if (center - lw / 2 < 2) label.style.transform = "translateX(0)";
  else if (center + lw / 2 > plot.clientWidth - 2) label.style.transform = "translateX(-100%)";
  else label.style.transform = "translateX(-50%)";
}

function qcWireHistograms(container, metrics) {
  const cards = container.querySelectorAll(".qc-card");
  cards.forEach((card, idx) => {
    const m = metrics[idx];
    if (!m) return;
    const h = m.histogram || {};
    const n = h.n_bins || (h.counts || []).length;
    const plot = card.querySelector(".qc-plot");
    if (!plot || !n) return;
    const ctx = {
      card, plot,
      svg: card.querySelector(".qc-hist"),
      tooltip: card.querySelector(".qc-tooltip"),
      ttRange: card.querySelector(".qc-tt-range"),
      ttCount: card.querySelector(".qc-tt-count"),
      live: card.querySelector(".qc-live"),
      n, lo: h.lo, hi: h.hi, counts: h.counts || [], stats: m.stats || {},
      ui: qcMetricUI(m),
    };
    qcClampMedianLabel(card);
    // Mouse hover + touch tap/drag (unified pointer events).
    plot.addEventListener("pointermove", e => qcSetActive(ctx, qcBinFromClientX(ctx, e.clientX)));
    plot.addEventListener("pointerdown", e => qcSetActive(ctx, qcBinFromClientX(ctx, e.clientX)));
    plot.addEventListener("pointerleave", e => { if (e.pointerType === "mouse") qcClearActive(); });
    // Keyboard: arrows/Home/End navigate bins from the median; Escape/blur clears.
    plot.addEventListener("keydown", e => {
      let bin = (qcActive && qcActive.ctx === ctx) ? qcActive.bin : qcMedianBin(ctx);
      let handled = true;
      switch (e.key) {
        case "ArrowRight": case "ArrowUp":   bin = Math.min(ctx.n - 1, bin + 1); break;
        case "ArrowLeft":  case "ArrowDown": bin = Math.max(0, bin - 1); break;
        case "Home": bin = 0; break;
        case "End":  bin = ctx.n - 1; break;
        case "Escape": qcClearActive(); break;
        default: handled = false;
      }
      if (!handled) return;
      e.preventDefault();
      if (e.key !== "Escape") qcSetActive(ctx, bin);
    });
    plot.addEventListener("focusout", () => qcClearActive());
  });
  if (!qcDocDismissWired) {
    qcDocDismissWired = true;
    document.addEventListener("pointerdown", e => {
      if (!e.target.closest(".qc-plot")) qcClearActive();   // tap/click outside → dismiss
    });
  }
}

// Shared dataset summary chips (same manifest data the Specimen cards show).
function qcSummaryChips(name) {
  const d = PV.items.find(e => e.name === name);
  if (!d) return "";
  const chips = [];
  if (d.n_cells) chips.push(`<span class="qc-stat"><b>${fmtCells(d.n_cells)}</b> cells</span>`);
  if (d.n_genes) chips.push(`<span class="qc-stat"><b>${fmtCells(d.n_genes)}</b> genes</span>`);
  if (d.n_sections > 1) chips.push(`<span class="qc-stat"><b>${d.n_sections}</b> sections</span>`);
  if (d.has_obsm) chips.push(`<span class="qc-stat"><b>●</b> obsm</span>`);
  return chips.join("");
}

// What quality control is made of, stated once. This is the page's answer to
// "why is there nothing here", and it has to be true: a dataset with no
// qc.json has one computed on selection from the converted binaries alone
// (see ensureQc), so reaching this state means the underlying COLUMN is
// absent, not that nobody has run the numbers yet. No metric, count or
// distribution is ever invented to fill the space.
const QC_REQUIREMENTS_TEXT =
  "Quality control is derived from the converted data: a count-like expression " +
  "matrix (transcripts and genes per cell) and any per-cell area or depth " +
  "column carried over from the source .h5ad. Datasets imported before quality " +
  "control existed have it computed the first time they are opened, so a metric " +
  "still missing after that is one the source file does not carry.";

/**
 * The QC page's empty state.
 *
 * The rule it follows is that an empty state owes the user three things —
 * what is missing, why it is missing for THIS dataset, and somewhere else to
 * go — and owes them no invented data at all. The per-metric chips are read
 * straight out of `availability.reason`, which the backend writes ("no finite
 * values", "expression source is not count-like", …); when qc.json is absent
 * altogether there are no chips, because we do not know which check failed.
 *
 * `state` is the terminal ensureQc() state. It exists so a computation that
 * FAILED is never dressed up as data that does not exist: an error deserves
 * its own lede and its own way out (retry, not "go look at the tissue
 * instead").
 */
function qcEmptyStateHtml(qc, state) {
  const metrics = (qc && qc.metrics) || {};
  const entries = Object.keys(metrics).map(id => {
    const m = metrics[id] || {};
    const av = m.availability || {};
    return { label: String(m.label || id), reason: String(av.reason || "not available") };
  });
  const failed = !!(state && state.phase === "error");

  let lede;
  if (failed) {
    lede = "Quality control could not be computed for this dataset just now. " +
           "This says nothing about the data — only that the run did not finish: " +
           `<code>${escapeHtml(String(state.error || "unknown error"))}</code>.`;
  } else if (!qc) {
    lede = "No quality-control summary is available for this dataset, and none " +
           "could be produced from the converted data.";
  } else if (!entries.length) {
    lede = "No recognized per-cell quality-control column was found in this dataset.";
  } else {
    lede = "Every metric evaluated for this dataset came back unavailable.";
  }

  const chips = entries.length
    ? `<div class="qc-summary qc-empty-reasons" aria-label="Metrics evaluated at import">` +
      entries.map(e =>
        `<span class="qc-stat"><b>${escapeHtml(e.label)}</b> ${escapeHtml(e.reason)}</span>`
      ).join("") + `</div>`
    : "";

  // Only claimed when the file actually says so — this is the one reason that
  // explains several metrics at once, so it is worth surfacing on its own.
  const countsNote = (qc && qc.counts_like === false)
    ? `<p class="qc-placeholder qc-empty-note">The expression matrix for this dataset is not
         count-like, so transcript- and gene-per-cell metrics are withheld rather than computed
         from normalized values.</p>`
    : "";

  // A failed run gets the retry as its primary action; "go look at the tissue"
  // is the right offer only when there is genuinely nothing to come back for.
  const retry = failed
    ? `<button type="button" class="btn btn-primary" id="qc-empty-retry">
         <span class="material-symbols-outlined" aria-hidden="true">refresh</span>
         <span>Try again</span>
       </button>`
    : "";

  return `
    <div class="qc-empty">
      <span class="material-symbols-outlined qc-empty-icon" aria-hidden="true">monitoring</span>
      <h2 class="qc-section-title qc-empty-title">${
        failed ? "QUALITY CONTROL NOT COMPUTED" : "NO QUALITY-CONTROL METRICS"}</h2>
      <p class="qc-placeholder">${lede}</p>
      ${chips}
      ${countsNote}
      ${failed ? "" : `<p class="qc-placeholder qc-empty-note">${QC_REQUIREMENTS_TEXT}</p>`}
      <div class="qc-empty-actions">
        ${retry}
        <button type="button" class="btn" id="qc-empty-explore">
          <span class="material-symbols-outlined" aria-hidden="true">north_east</span>
          <span>Explore the tissue instead</span>
        </button>
      </div>
    </div>`;
}

/**
 * The QC page's COMPUTING state.
 *
 * Its whole reason for existing is that the empty state must not be shown while
 * a job is in flight. "No quality-control metrics" is a claim about the data;
 * rendering it during a computation would make the page state a falsehood.
 * Progress is whatever the job reports and nothing more — no synthetic creep,
 * no fake percentage while the server is silent.
 */
function qcComputingHtml() {
  return `
    <div class="qc-empty qc-computing" role="status" aria-live="polite">
      <span class="spinner qc-computing-spinner" aria-hidden="true"></span>
      <h2 class="qc-section-title qc-empty-title">COMPUTING QUALITY CONTROL</h2>
      <p class="qc-placeholder">This dataset was imported before quality control was
         computed automatically, so it is being derived now from the converted data.
         Nothing needs to be re-imported.</p>
      <!-- The bar is the shared .progress component, but its label is NOT:
           .progress positions its <span> at top:-18px inside an
           overflow:hidden box, so the text is clipped away. The label is a
           sibling below the bar instead.
           It is also aria-hidden INSIDE a live region on purpose — it changes
           on every poll, and a status region would read each tick aloud. The
           progressbar role carries the same value to assistive tech as an
           attribute, which is queried rather than announced. -->
      <div class="qc-computing-progress">
        <div class="progress" role="progressbar"
             aria-label="Quality-control computation progress"
             aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
          <div class="progress-bar" style="width:0%"></div>
        </div>
        <span class="qc-computing-pct" aria-hidden="true"></span>
      </div>
    </div>`;
}
// Patch the numbers only. Re-rendering the block on every poll would restart
// the spinner and re-announce the live region for each tick.
function qcComputingUpdate(root, st) {
  if (!root) return;
  const wrap = root.querySelector(".qc-computing-progress");
  if (!wrap) return;
  const meter = wrap.querySelector(".progress");
  const bar = wrap.querySelector(".progress-bar");
  const lab = wrap.querySelector(".qc-computing-pct");
  const pct = Math.max(0, Math.min(100, Number(st && st.pct) || 0));
  if (bar) bar.style.width = `${pct}%`;
  if (meter) meter.setAttribute("aria-valuenow", String(Math.round(pct)));
  if (lab) lab.textContent = `${Math.round(pct)}%${st && st.msg ? ` · ${st.msg}` : ""}`;
}

// Resolves true when the page rendered for `name`, false when a newer dataset
// superseded it mid-way. Note it does not resolve until a lazy QC computation
// finishes.
async function openQualityControl(name, opts) {
  qcClearActive();   // never carry a stale active bin/tooltip across datasets/views
  // Explicit QC-view state: the stable internal dataset name the "EXPLORE TISSUE"
  // action routes to (never inferred from DOM text / title / thumbnail URLs).
  QC.name = (typeof name === "string" && name) ? name : null;
  // Reset synchronously, same reasoning as everywhere else in this function:
  // a capture (or anything else) reading these while the new render is still
  // in flight must see "not ready yet", never the PREVIOUS dataset's terminal
  // phase / mount promise.
  QC.readyPhase = null;
  QC.mountPromise = null;
  const exploreBtn = document.getElementById("qc-explore");
  if (exploreBtn) exploreBtn.disabled = !QC.name;   // graceful failure: no dataset ⇒ disabled
  // Opened from a Tools card, the page is one of the open dataset's tools and
  // its way back is EXPLORE TISSUE, so the close button (to Home) is hidden.
  const closeBtn = document.getElementById("qc-back");
  if (closeBtn) closeBtn.hidden = !!(opts && opts.fromTools);

  const title = (CHOOSER.name === name && CHOOSER.title) || name;
  document.getElementById("qc-dataset").textContent = title;
  document.getElementById("qc-dataset-title").textContent = title;
  // Summary cards (see frontend/js/qccards.js). The registry+selector decide
  // which cards exist; this call only renders them.
  const sumHost = document.getElementById("qc-summary");
  if (typeof QCCARDS !== "undefined") QCCARDS.destroy();   // never show the previous dataset
  else sumHost.innerHTML = QC.name ? qcSummaryChips(QC.name) : "";
  const content = document.getElementById("qc-content");
  content.innerHTML = `<div class="qc-loading">Loading quality-control metrics…</div>`;
  // Reset the shell's metric-count width immediately so the previous dataset's
  // width never lingers during loading (falls back to the neutral default).
  const qcShell = document.querySelector("#view-qc .qc-shell");
  if (qcShell) qcShell.removeAttribute("data-metric-count");
  ATMOS.stop();
  switchView("qc", opts && opts.transition === "none" ? { transition: "none" } : undefined);

  // Precomputed summary only — no per-cell data, no deck.gl. qc.json is served
  // no-store, so it always reflects the latest (re)generation. Skip the fetch
  // entirely when there is no valid dataset name (avoids a spurious 404).
  // Served from the shared single-slot cache when the chooser just fetched
  // the same dataset; otherwise this is a plain no-store request.
  //
  // ensureQc() rather than loadQcJson(): arriving here with no qc.json means
  // either the chooser's job is still running (this JOINS it — no second
  // compute) or the user reached QC without passing through the chooser, in
  // which case the job starts now. Either way the page shows the computing
  // state until there is a real answer; it must never fall through to "no
  // metrics available" while work is in flight.
  //
  // The identity guards compare against QC.name's own NORMALIZED value, not
  // against `name` — those differ whenever `name` is not a usable string, and
  // comparing to the raw argument would abandon the render mid-way and leave
  // the loading line on screen forever.
  const target = QC.name;
  let state = null;
  if (target) {
    state = await ensureQc(target, (st) => {
      if (QC.name !== target) return;               // dataset switched under us
      if (st.phase !== "computing") return;         // terminal states render below
      const live = content.querySelector(".qc-computing");
      if (live) qcComputingUpdate(live, st);        // tick: patch, do not rebuild
      else { content.innerHTML = qcComputingHtml(); qcComputingUpdate(content, st); }
    });
  }
  // Minutes can separate the await above from the line below.
  if (QC.name !== target) return false;
  const qc = state ? state.qc : null;
  // Terminal phase for this render, and the Promise that resolves once every
  // module this function goes on to mount below has actually finished (they
  // are otherwise called fire-and-forget, by design — nothing here awaits
  // this). Existing only so a caller that needs to know "the QC page is
  // fully rendered" (the Choose-a-View full-screen capture in viewpreview.js
  // — see its QC readiness gate) has something to await instead of guessing
  // with a timer; it has no visible effect of its own.
  QC.readyPhase = state ? state.phase : "unavailable";
  const mountPromises = [];

  // Summary cards: mounted here so qc.json's aggregates are already in the
  // selector context. Its own token guard drops a stale dataset's result.
  if (typeof QCCARDS !== "undefined" && QC.name) {
    mountPromises.push(QCCARDS.mount(document.getElementById("qc-summary"), qc, QC.name));
  }

  // Resolved through the SAME helper the chooser gate uses — see qcMetricList().
  const metricList = qcMetricList(qc);
  if (!metricList.length) {
    if (qcShell) qcShell.setAttribute("data-metric-count", "0");   // compact unavailable shell
    if (typeof CELLQC !== "undefined") CELLQC.destroy();
    if (typeof QCVIOLIN !== "undefined") QCVIOLIN.destroy();
    if (typeof QCADATAMODEL !== "undefined") QCADATAMODEL.destroy();
    content.innerHTML = qcEmptyStateHtml(qc, state);
    const alt = content.querySelector("#qc-empty-explore");
    if (alt) alt.addEventListener("click", () => { if (QC.name) openDataset(QC.name); });
    // Retry exists only on the error state. Dropping the memoized failure is
    // what makes the next ensureQc() a real second attempt rather than a replay
    // of the recorded one.
    const again = content.querySelector("#qc-empty-retry");
    if (again) again.addEventListener("click", () => {
      if (!QC.name) return;
      const n = QC.name;
      qcForget(n);
      openQualityControl(n);
    });
    // The AnnData data-model panel's data source (the original h5ad) is
    // independent of qc.json — still worth rendering when per-cell metrics
    // are unavailable.
    if (typeof QCADATAMODEL !== "undefined" && QC.name) {
      mountPromises.push(QCADATAMODEL.mount(content, qc, QC.name));
    }
    QC.mountPromise = Promise.all(mountPromises).catch(() => {});
    return true;
  }

  // Render the ≤3 default metrics in their deterministic order, then wire the
  // shared histogram interaction (hover / keyboard / touch) once per render.
  content.innerHTML = `
    <section class="qc-section">
      <div class="qc-section-head">
        <h2 class="qc-section-title">PER-CELL DISTRIBUTIONS</h2>
        <span class="qc-section-sub">${qcFmt(qc.n_cells)} cells · all cells</span>
      </div>
      <div class="qc-cards qc-cards-${metricList.length}">${metricList.map(qcMetricCard).join("")}</div>
    </section>`;
  // Drive the shell (and its cards') max-width from the actual rendered count.
  if (qcShell) qcShell.setAttribute("data-metric-count", String(Math.min(3, metricList.length)));
  qcWireHistograms(content, metricList);
  // Cell Complexity + Top genes row, appended BELOW the existing distribution
  // cards. Self-unmounting, so re-rendering QC (or switching datasets) can
  // never leave a second canvas, observer or listener behind.
  // The Cell Complexity row comes BEFORE the top-genes ranking (cellqc.js appends the ranking first):
  // the Split View's QC sign shows the page in this order, and the entry lands the sign on the page.
  if (typeof CELLQC !== "undefined") mountPromises.push(Promise.resolve(CELLQC.mount(content, qc, QC.name)).then((v) => {
    const row = content.querySelector(".cqc-row-section"), rank = content.querySelector(".cqc-rank-section");
    if (row && rank && rank.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) content.insertBefore(row, rank);
    return v;
  }));
  // Bottom-most QC card: distributions of a per-cell QC metric by annotation.
  if (typeof QCVIOLIN !== "undefined") mountPromises.push(QCVIOLIN.mount(content, qc, QC.name));
  // Bottom-most of all: the AnnData data-model panel (reads the original
  // .h5ad, independent of everything above).
  if (typeof QCADATAMODEL !== "undefined") mountPromises.push(QCADATAMODEL.mount(content, qc, QC.name));
  QC.mountPromise = Promise.all(mountPromises).catch(() => {});
  return true;
}

function syncHash() {
  const m = (location.hash || "").match(/^#dataset\/([^/]+)/);
  if (m) openDataset(decodeURIComponent(m[1]));
}

function applyTheme(theme) {
  document.body.classList.toggle("theme-light", theme === "light");
  const icon = theme === "light" ? "dark_mode" : "light_mode";
  ["theme-icon", "viewer-theme-icon"].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.textContent = icon;
  });
  STORE.set("ui.theme", theme);
  if (VIEWER && VIEWER.deck) VIEWER.repaint();
  // The gallery's previews are baked into <canvas> pixels, including the
  // theme's canvas ground — they cannot restyle themselves the way CSS does.
  if (typeof PATHWAY_GALLERY !== "undefined" && PATHWAY_GALLERY._open) PATHWAY_GALLERY._redrawCards();
}
function toggleTheme() {
  const cur = STORE.get("ui.theme", "dark");
  applyTheme(cur === "light" ? "dark" : "light");
  if (window.PVMotion) {
    PVMotion.pulseOnce(document.getElementById("theme-icon"), { kind: "spin" });
    PVMotion.pulseOnce(document.getElementById("viewer-theme-icon"), { kind: "spin" });
  }
}

// ---------- home command-center micro-motion ----------
function wireHomeMotion() {
  if (!window.PVMotion || !PVMotion.enabled) return;

  // Cmdbar + hero buttons: glow on hover / keyboard focus.
  document.querySelectorAll(".cmdbar-icon-btn, .hero-cta-btn").forEach(btn => {
    btn.classList.add("cc-glow-drop");
    const g = PVMotion.quickGlow(btn);
    btn.addEventListener("mouseenter", () => g(0.6));
    btn.addEventListener("mouseleave", () => g(0));
    btn.addEventListener("focus",      () => g(0.6));
    btn.addEventListener("blur",       () => g(0));
  });

  // Ambient parallax: drift the meridian SVG a few px with the cursor (depth).
  const svg = document.querySelector(".home-ambient-svg");
  if (svg && typeof gsap !== "undefined") {
    const qx = gsap.quickTo(svg, "x", { duration: 0.6, ease: "sine.out" });
    const qy = gsap.quickTo(svg, "y", { duration: 0.6, ease: "sine.out" });
    addEventListener("mousemove", (e) => {
      qx((e.clientX / innerWidth  - 0.5) * 14);
      qy((e.clientY / innerHeight - 0.5) * 14);
    });
  }
}

// ---------- bootstrap ----------
function initApp() {
  ATMOS.init();
  applyTheme(STORE.get("ui.theme", "dark"));
  if (typeof initWizard === "function") initWizard();
  if (typeof initWizardFieldDetails === "function") initWizardFieldDetails();
  if (typeof initWizardAdataPreview === "function") initWizardAdataPreview();
  if (typeof POLYGON !== "undefined") POLYGON.init();
  if (typeof GRADIENT !== "undefined") GRADIENT.init();
  if (typeof COMPARE !== "undefined") COMPARE.init();
  if (typeof VIOLIN !== "undefined") VIOLIN.init();
  if (typeof PANEL_INTERACTIONS !== "undefined") PANEL_INTERACTIONS.init();
  if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT.init();
  if (typeof ATLAS !== "undefined") ATLAS.init();
  if (typeof ATLAS_IMPORT !== "undefined") ATLAS_IMPORT.init();
  if (typeof LENS !== "undefined") LENS.init();

  // Hero CTAs
  document.getElementById("btn-add").onclick = () => { WIZARD.reset(); switchView("wizard"); };
  // Wizard step 1's file picker, a real .btn in the markup. The behaviour
  // lives here because index.html should not be carrying handlers, and this
  // file already owns the other cross-view wizard entry point (#btn-add).
  document.getElementById("wizard-choose-files")
    ?.addEventListener("click", () => WIZARD.chooseFiles());

  document.getElementById("btn-theme").onclick = toggleTheme;
  document.getElementById("btn-viewer-theme").onclick = toggleTheme;

  // Example Datasets: the page of ready-made datasets (examples.js).
  document.getElementById("hero-cta-examples").onclick = () => EXAMPLES.open();

  // Search filter (live)
  const searchEl = document.getElementById("home-search");
  if (searchEl) {
    searchEl.addEventListener("input", (e) => {
      PV.filterText = e.target.value || "";
      render();
    });
  }

  // Viewer header
  document.getElementById("viewer-back").onclick = () => {
    switchView("home"); location.hash = ""; ATMOS.resume(); refreshDatasetList({ skeleton: false });
  };

  // Post-conversion chooser + QC placeholder. The two halves are native
  // <button>s, so click / Enter / Space activation, focusability and the
  // accessible name come for free — no nested interactive elements.
  const goHome = () => {
    switchView("home"); location.hash = ""; ATMOS.resume(); refreshDatasetList({ skeleton: false });
  };
  // One activation of a half opens its view; the switch is switchView's plain
  // fade. Only while the Split View is the active view: during that fade the
  // page is still painted (pointer-events off), and a stray second click must
  // not open the view a second time.
  //
  // The QC half is disabled outright when the dataset is KNOWN to have no
  // metrics (see setChooserQcAvailability). It stays live while a computation
  // is in flight (setChooserQcBusy), because clicking early is legitimate: the
  // page joins the same job and shows the same computing state.
  const chooserOpen = (view) => {
    if (!CHOOSER.name || !document.getElementById("view-chooser")?.classList.contains("active")) return;
    if (view === "qc") openQualityControl(CHOOSER.name);
    else openDataset(CHOOSER.name);
  };
  document.getElementById("chooser-qc").onclick = () => chooserOpen("qc");
  document.getElementById("chooser-spatial").onclick = () => chooserOpen("spatial");
  document.getElementById("chooser-back").onclick = goHome;
  // The arrow keys move between the halves the way they lie on screen:
  // Left/Up to Quality Control, Right/Down to the Tissue (Up/Down for the
  // stacked phone layout). Tab order is the same pair. Scoped to #view-chooser
  // itself (not window), so it only fires while focus is inside the page,
  // and wired once here — reopening the chooser adds no second listener.
  document.getElementById("view-chooser")?.addEventListener("keydown", (e) => {
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const toQc = e.key === "ArrowLeft" || e.key === "ArrowUp";
    const toTissue = e.key === "ArrowRight" || e.key === "ArrowDown";
    if (!toQc && !toTissue) return;
    const target = document.getElementById(toQc ? "chooser-qc" : "chooser-spatial");
    if (!target || target.disabled) return;
    e.preventDefault();
    target.focus();
  });
  document.getElementById("qc-back").onclick = goHome;
  // QC → Spatial Viewer for the SAME dataset, via the authoritative opener
  // (never the chooser). Leaves QC; no loop; no second Viewer.
  document.getElementById("qc-explore").onclick = () => {
    if (QC.name) openDataset(QC.name);
    else console.warn("[qc] EXPLORE TISSUE: no current dataset");
  };
  document.getElementById("btn-fit").onclick = () => VIEWER.resetView();
  // Rotate the 2D view 90°: normal click clockwise, Shift-click counter-
  // clockwise (Enter/Space carry shiftKey on the synthesized click, so keyboard
  // activation gets the same behaviour). Visible only for 2D datasets.
  { const rb = document.getElementById("btn-rotate");
    if (rb) rb.onclick = (e) => VIEWER.rotate2D(e.shiftKey ? -1 : 1); }
  // Capture dialog. SCREENSHOT.init() (in screenshot.js) wires
  // #btn-screenshot.onclick = SCREENSHOT.open(). We leave a defensive fallback
  // here in case screenshot.js failed to load — keeps the button useful as a
  // quick capture in that scenario.
  if (typeof SCREENSHOT === "undefined") {
    document.getElementById("btn-screenshot").onclick = () => VIEWER.screenshot();
  }

  wireToolbar();
  wireDeleteModal();
  wireHelpModal();
  wireGlobalClose();
  wireHomeMotion();

  window.addEventListener("keydown", e => {
    if (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA") return;
    // Pathway Gallery is a full-screen overlay blocking the viewer — while
    // it's open, only Escape (handled below) should reach anything; every
    // other shortcut (theme toggle, Lasso, fit-view, screenshot, ...) must
    // not "accidentally" act on the hidden viewer underneath.
    const pgm = document.getElementById("pathway-gallery-modal");
    if (pgm && pgm.style.display !== "none" && e.key !== "Escape") return;
    // Same reasoning for the Design workspace and the Export sheet (both
    // cover the stage): the canvas shortcuts (Lasso, fit, screenshot, theme)
    // would act on a surface nobody can see. Escape still gets through, and
    // is answered below.
    const rwOpen = typeof REPORT_WORKSPACE !== "undefined" && REPORT_WORKSPACE.isOpen();
    const cwOpen = typeof COLUMNS_WORKSPACE !== "undefined" && COLUMNS_WORKSPACE.isOpen();
    const xsOpen = typeof EXPORT_SHEET !== "undefined" && EXPORT_SHEET.isOpen();
    if ((rwOpen || cwOpen || xsOpen) && e.key !== "Escape") return;
    if (e.key === "/") { e.preventDefault(); document.getElementById("home-search")?.focus(); }
    if (e.key === "t" || e.key === "T") toggleTheme();
    if (e.key === "p" || e.key === "P") POLYGON.toggleActive();
    if (e.key === "f" || e.key === "F") VIEWER.resetView();
    // Under the lens. Plain L only — Ctrl/⌘+L belongs to the browser — and
    // not while a select or an editable element has the key (type-ahead in the
    // gating / replay selects), nor on auto-repeat.
    if ((e.key === "l" || e.key === "L") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat
        && !(e.target && (e.target.tagName === "SELECT" || e.target.isContentEditable))
        && typeof LENS !== "undefined") LENS.toggle();
    // C keeps the view on screen for a later export (frontend/js/captures.js).
    // Plain C only — Ctrl/⌘+C is copy — and, like L, not on auto-repeat nor
    // while a select or an editable element has the key.
    if ((e.key === "c" || e.key === "C") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.repeat
        && !(e.target && (e.target.tagName === "SELECT" || e.target.isContentEditable))
        && typeof PVCaptures !== "undefined" && PVCaptures.ready) PVCaptures.capture();
    // S opens the Export sheet (dataexport.js); Shift+S is the quick 1× PNG.
    // The figure dialog (SCREENSHOT.open) is the fallback where the sheet
    // cannot open, and stays reachable from the camera menu.
    if (e.key === "s" || e.key === "S") {
      if (e.shiftKey) {
        if (typeof SCREENSHOT !== "undefined" && SCREENSHOT.captureQuick) SCREENSHOT.captureQuick();
        else VIEWER.screenshot();
      } else if (!(typeof DATA_EXPORT !== "undefined" && DATA_EXPORT.toggle())) {
        if (typeof SCREENSHOT !== "undefined" && SCREENSHOT.open) SCREENSHOT.open();
        else VIEWER.screenshot();
      }
    }
    if (e.key === "?" && e.shiftKey) { e.preventDefault(); openHelpModal(); return; }
    if (e.key === "Escape") {
      // close the Pathway Gallery first if open — it's the most "full-
      // screen" overlay of the group, and closing it never touches the
      // main viewer's camera or any other state.
      if (pgm && pgm.style.display !== "none") { if (typeof PATHWAY_GALLERY !== "undefined") PATHWAY_GALLERY.close(); return; }
      // Inside the Design workspace the canvas answers first: it stops typing,
      // cropping, a drawing tool or the selection before the workspace closes.
      // The Export sheet unwinds one layer per Escape (a menu, a title being
      // typed, then the sheet) and answers for itself when it is open.
      if (typeof REPORT_DESIGNER !== "undefined" && REPORT_DESIGNER.onEscape()) return;
      if (xsOpen) { EXPORT_SHEET.onEscape(); return; }
      // The export frame: Esc is Done (the item becomes what is on screen).
      if (typeof EXPORT_FRAME !== "undefined" && EXPORT_FRAME.onEscape()) return;
      if (rwOpen) { REPORT_WORKSPACE.onEscape(); return; }
      // The obs table workspace answers Escape as its Discard button does,
      // question included.
      if (cwOpen) { COLUMNS_WORKSPACE.onEscape(); return; }
      // close capture dialog first if visible
      const cd = document.getElementById("capture-dialog");
      if (cd && cd.style.display !== "none") {
        if (typeof SCREENSHOT !== "undefined" && SCREENSHOT.close) SCREENSHOT.close();
        else cd.style.display = "none";
        return;
      }
      // close help modal first if visible
      const hm = document.getElementById("help-modal");
      if (hm && hm.style.display !== "none") { closeHelpModal(); return; }
      // close delete modal first if visible
      const dm = document.getElementById("delete-modal");
      if (dm && dm.style.display !== "none") { closeDeleteModal(); return; }
      // close any open plate menu
      const openPop = document.querySelector(".plate-menu-pop.open");
      if (openPop) { openPop.classList.remove("open"); return; }
      // 3D Box: end an in-progress face drag first (releases pointer
      // capture, restores camera interaction) — mirrors the Lasso
      // session-close pattern just below.
      if (typeof VIEWER !== "undefined" && VIEWER._clipBoxDragFace) { VIEWER._endClipBoxDrag(); return; }
      // While Region B is being built, Escape is the Cancel button: it drops
      // only B and restores Region A through the existing restore path,
      // instead of tearing the whole Lasso session down.
      if (typeof COMPARE !== "undefined" && COMPARE.volPhase === "drawing-b"
          && !(typeof POLYGON !== "undefined" && POLYGON._edit)
          && !(typeof VOLSEL !== "undefined" && VOLSEL._gesture)) {
        COMPARE.cancelVolumeRegionB();
        return;
      }
      // An edit gesture in flight is undone first: the shape returns to what
      // it was before the drag, nothing is published, and the viewer is free
      // again. Only then do the menu / session stages below apply.
      if (typeof POLYGON !== "undefined" && POLYGON._edit) { POLYGON._abortEditGesture(); return; }
      // Staged: if the lasso shape-menu is open, Escape unwinds it one step
      // at a time. In 3D the menu has two levels, so from a sub-level the
      // first Escape goes BACK to Projection | 3D Object rather than throwing
      // the menu away; the next one closes the menu (Lasso session stays
      // active); a third then falls through to the full session-close below.
      // In 2D and the UMAP there is only one level, so escapeShapeMenu()
      // reports false immediately and the first Escape closes the menu.
      if (typeof POLYGON !== "undefined" && POLYGON.shapeMenuOpen) {
        if (POLYGON.escapeShapeMenu?.()) return;
        POLYGON.closeShapeMenu(true);
        return;
      }
      // Same staging for the header dropdowns (Image / Boundaries / Capture):
      // Escape closes the open one and hands focus back to its button.
      const openMenu = (typeof VIEWER !== "undefined" && VIEWER.openHeaderMenuPair) ? VIEWER.openHeaderMenuPair() : null;
      if (openMenu) {
        VIEWER.closeHeaderMenus(openMenu[1]);
        return;
      }
      // Setting Region B from the slab is a modal step with its own Cancel;
      // Escape is the keyboard equivalent of that button and restores Region A
      // through the SAME path. Only while the volume is being adjusted — once
      // the comparison window is open, Escape falls through to the stages
      // below.
      if (typeof COMPARE !== "undefined" && COMPARE.slabPhase === "drawing-b") {
        COMPARE.cancelSlabRegionB();
        return;
      }
      // Fully closes the Lasso session (armed/mid-drag/showing a completed
      // result — same end state in all three cases), same as clicking the
      // blue Lasso button again — see POLYGON.closeSession().
      if (POLYGON.sessionActive) POLYGON.closeSession();
      else if (document.getElementById("view-viewer").classList.contains("active")) {
        switchView("home"); location.hash = ""; ATMOS.resume(); refreshDatasetList({ skeleton: false });
      }
    }
  });

  refreshDatasetList();
  syncHash();
  window.addEventListener("hashchange", syncHash);
}

document.addEventListener("DOMContentLoaded", initApp);
// Registered after initApp, so it runs right after it: PB.ready() in the wizard's step files.
document.addEventListener("DOMContentLoaded", () => { if (typeof PB !== "undefined") PB._flushReady(); });
