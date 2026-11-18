// PointillViz — small helpers shared across modules.

const $  = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

function fmtNum(n) { return n.toLocaleString(); }
function fmtBytes(b) {
  if (b > 1e9) return (b / 1e9).toFixed(1) + " GB";
  if (b > 1e6) return (b / 1e6).toFixed(1) + " MB";
  if (b > 1e3) return (b / 1e3).toFixed(1) + " KB";
  return b + " B";
}
function fmtCells(n) {
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return (n / 1e3).toFixed(1) + "K";
  return String(n);
}

// A chart axis that holds [lo, hi]: a step of 1, 2, 2.5 or 5 × 10^k cutting
// the span into about `target` parts, and the ends widened to whole steps, so
// the axis ends on a labelled tick instead of past the last one. `label(v)`
// writes a tick with as many decimals as the step needs ("0.25", "2.5", "10").
function niceAxis(lo, hi, target) {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  if (!(hi > lo)) hi = lo + (Math.abs(lo) || 1);
  const raw = (hi - lo) / Math.max(1, target || 5);
  const e = Math.floor(Math.log10(raw));
  const r = raw / Math.pow(10, e);
  const m = r <= 1 ? 1 : r <= 2 ? 2 : r <= 2.5 ? 2.5 : r <= 5 ? 5 : 10;
  const step = m * Math.pow(10, e);
  const a = Math.floor(lo / step + 1e-9), b = Math.ceil(hi / step - 1e-9);
  const ticks = [];
  for (let k = a; k <= b; k++) ticks.push(k === 0 ? 0 : k * step);
  const dec = Math.max(0, -Math.floor(Math.log10(step) + 1e-9)) + (m === 2.5 ? 1 : 0);
  return { lo: a * step, hi: b * step, step, ticks, label: (v) => String(+(+v).toFixed(dec)) };
}

// Benjamini–Hochberg in −log10 space: −log10 p in, −log10 p adj out, in the
// same order. Working on −log10 p keeps the correction exact where p itself
// has underflowed to 0 (an Infinity stays Infinity: p adj 0). One copy for
// the app: the Compare panel's gene ranking and the Atlas tab's differential
// abundance both call it.
function bhAdjustNegLog10(negLog10Pvals) {
  const n = negLog10Pvals.length;
  const indexed = negLog10Pvals.map((v, i) => ({ v, i }));
  indexed.sort((a, b) => a.v - b.v); // ascending -log10p = descending p
  const adjusted = new Array(n);
  let cumMin = 0;
  for (let rank = 0; rank < n; rank++) {
    // BH: p adj = p * n / k, k = the p-value's rank counted from the SMALLEST p.
    // This loop starts at the largest p, so k = n - rank.
    let adj = indexed[rank].v - Math.log10(n) + Math.log10(n - rank);
    if (adj < 0) adj = 0;
    if (adj < cumMin) adj = cumMin;
    cumMin = adj;
    adjusted[indexed[rank].i] = adj;
  }
  return adjusted;
}

// One in-memory copy of a dataset binary (cells.bin, qc_percell.bin) per URL for the page's life,
// shared by every reader — the QC page's cards and its violin: a second reader gets the same bytes
// instead of a second download (the preview server sends no-store). Readers only VIEW
// the bytes. A few entries, the oldest out; a reply that is not 2xx is handed on
// (callers check the length) but not kept.
const SHARED_BUFFERS = new Map(), SHARED_BUFFERS_MAX = 6;
function fetchSharedBuffer(url) {
  if (SHARED_BUFFERS.has(url)) return SHARED_BUFFERS.get(url);
  const p = fetch(url).then(async (r) => { const b = await r.arrayBuffer(); if (!r.ok) SHARED_BUFFERS.delete(url); return b; });
  p.catch(() => SHARED_BUFFERS.delete(url));
  SHARED_BUFFERS.set(url, p);
  while (SHARED_BUFFERS.size > SHARED_BUFFERS_MAX) SHARED_BUFFERS.delete(SHARED_BUFFERS.keys().next().value);
  return p;
}

// A short key for the CONTENT something describes, for `?v=` on URLs whose
// bytes can change in place. Dataset binaries (atlas shards, qc_percell.bin)
// are served with a one-day cache and fetched with Range requests a browser
// may answer from that cache, so rebuilding a dataset without a key leaves a
// warm browser decoding the previous build's bytes against the new meta.
// Pass what the build wrote about the file (sizes, layout, statistics), not a
// timestamp, so an identical rebuild keeps the cache. FNV-1a, 32-bit, as the
// tile keys in imagetiles.js / boundaries.js.
function contentKey(...parts) {
  const src = JSON.stringify(parts);
  let h = 2166136261;
  for (let i = 0; i < src.length; i++) {
    h ^= src.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

// A non-2xx reply THROWS, and the reply is not thrown away on the way out:
// `status` and the parsed `payload` ride along on the Error.
//
// Several backend routes answer failure with a structured body the user needs
// to read — /api/diffexp's "too few cells", /api/communities' "scikit-learn is
// not installed" — at HTTP 400 or 503. A caller that only saw an Error could
// not tell that apart from the server being down, and would say "could not be
// reached" about a server that had just answered in detail. The same reasoning
// plugins.js's pluginFetch documents; this keeps ONE transport rather
// than adding a second one beside it.
//
// The discrimination callers want:
//   err.status  — set (and non-zero) => the server answered; show err.payload
//   err.status  — undefined          => fetch itself failed; genuinely offline
function apiError(path, status, payload) {
  const detail = (payload && (payload.error || payload.message)) || "";
  const err = new Error(`${path} → HTTP ${status}${detail ? ": " + detail : ""}`);
  err.status = status;
  err.payload = payload || null;
  err.code = (payload && payload.code) || null;
  return err;
}

async function apiJSON(path, body, method = "POST") {
  const init = { method, headers: { "Content-Type": "application/json" } };
  if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(path, init);
  if (!r.ok) {
    let payload = null;
    try { payload = await r.json(); } catch {}
    throw apiError(path, r.status, payload);
  }
  return r.json();
}

async function apiGET(path) {
  const r = await fetch(path);
  if (!r.ok) {
    // apiError adds a detail suffix to the message only when the body actually
    // carries `error`/`message`; a bodiless reply keeps the plain message.
    let payload = null;
    try { payload = await r.json(); } catch {}
    throw apiError(path, r.status, payload);
  }
  return r.json();
}

// True while the Spatial Workspace (#view-viewer) is the active application
// view. Viewer-owned panels consult this before showing themselves, so a
// delayed async result (fetch/compute/timer/promise) can never pop a panel
// back open after the user has already left the workspace.
function isViewerActive() {
  const v = document.getElementById("view-viewer");
  return !!v && v.classList.contains("active");
}

// The outgoing view's exit: if something disappears one way, we expect it to
// emerge from where it came. Without it, dropping `.active` from the outgoing
// view while the incoming one fades in would make every navigation, including
// going back, read as "the old screen vanishes, the new one rises".
//
// Three constraints shape the implementation:
//   * `.active` must come OFF the outgoing view immediately. isViewerActive()
//     is keyed on it, and viewer-owned panels consult that before showing
//     themselves — leaving it on for the length of an exit would reopen the
//     window in which a late async result can pop a panel over Home. So the
//     leaving view is held visible by an INLINE display instead.
//   * The two views must overlap, or the incoming one would be pushed a full
//     100vh down the flow and the exit would cost the user 320ms of latency.
//     The leaving view is taken out of flow at exactly its own box —
//     `.view` is already height:100vh, body is overflow:hidden with no
//     scrollbar, so position:fixed inset:0 is geometrically a no-op and the
//     deck.gl canvas never changes size.
//   * The viewer leaves on OPACITY ONLY, mirroring its opacity-only entrance.
//     Nothing may transform a view containing the GL canvas (motion.js:13),
//     and a transform there would also turn the view into a containing block
//     for its position:fixed analysis panels.
let _viewExit = null;
function _finishViewExit() {
  if (!_viewExit) return;
  const { el, tween } = _viewExit;
  _viewExit = null;
  // GSAP's kill() does not fire onComplete, so a superseded exit can never
  // reach back in and clean up the one that replaced it.
  if (tween) tween.kill();
  if (window.gsap) gsap.set(el, { clearProps: "opacity,transform" });
  el.style.display = "";
  el.style.position = "";
  el.style.inset = "";
  el.style.pointerEvents = "";
}

// Switch top-level views (home / wizard / viewer).
// Routes through PVMotion for a cinematic entrance + ambient pause/resume;
// degrades to a plain class toggle when motion is unavailable/reduced.
//
// Lifecycle: deactivate the PREVIOUS view before activating the next. Leaving
// the Spatial Workspace deactivates every viewer-owned panel/overlay through
// the ONE central hook below (PANEL_REGISTRY.deactivateScope) — never through
// per-button cleanup scattered across Home/QC/chooser/wizard navigation.
//
// `opts.transition === "none"` skips the generic entrance/exit tweens below. It
// exists for callers that stage their OWN transition on top of the navigation
// (the Split View portal, portaltransition.js) and must not fight this one.
// Every state change (active class, panel deactivation, ambient pause) still
// happens; a one-argument call gets the generic tweens.
function switchView(name, opts) {
  const animate = !(opts && opts.transition === "none");
  // A second navigation while an exit is still running lands the first one
  // instantly rather than leaving a ghost pinned over the app.
  _finishViewExit();
  const prev = document.querySelector(".view.active");
  const next = document.getElementById(`view-${name}`);
  const changed = prev !== next;
  // Leaving the workspace: hide viewer panels, drop transient overlays, cancel
  // active drag/resize, and move focus out — BEFORE the class toggle below, so
  // no viewer-owned UI is ever left orphaned over Home/chooser/QC/wizard.
  if (changed && prev && prev.id === "view-viewer" && typeof PANEL_REGISTRY !== "undefined") {
    PANEL_REGISTRY.deactivateScope("viewer");
  }
  if (changed && window.PVMotion) PVMotion.clearView(prev);

  $$(".view").forEach(v => v.classList.toggle("active", v.id === `view-${name}`));

  // The home specimen panel animates on a rAF loop; it must not keep running
  // once home is off screen (nothing there to see, and it competes with the
  // viewer's own render loop for the frame budget).
  if (typeof SPECIMEN !== "undefined") SPECIMEN.syncVisibility();

  if (window.PVMotion) {
    // CSS owns the ambient scan-beam (auto-idles when home is display:none);
    // only pause/resume a JS ambient timeline if one was created.
    if (PVMotion.ambient) { if (name === "home") PVMotion.ambient.resume(); else PVMotion.ambient.pause(); }

    if (animate && changed && next && PVMotion.enabled) {
      // opacity-only on the viewer so the deck.gl canvas is never transformed
      if (name === "viewer") {
        gsap.fromTo(next, { opacity: 0 }, { opacity: 1, duration: PVMotion.D.fast, clearProps: "opacity" });
      } else {
        gsap.fromTo(next, { opacity: 0, y: 8 },
          { opacity: 1, y: 0, duration: PVMotion.D.base, ease: PVMotion.EASE, clearProps: "opacity,transform" });
      }
    }

    // …and the mirror of it on the way out: same duration, same distance,
    // the inverse curve (PVMotion.EASE_IN is the JS twin of --ease-in). Runs
    // concurrently with the entrance above, so the return path costs nothing.
    if (animate && changed && prev && PVMotion.enabled) {
      prev.style.display = "flex";
      prev.style.position = "fixed";
      prev.style.inset = "0";
      prev.style.pointerEvents = "none";
      const leavingViewer = prev.id === "view-viewer";
      const vars = { opacity: 0, duration: PVMotion.D.base, ease: PVMotion.EASE_IN,
                     onComplete: _finishViewExit };
      if (!leavingViewer) vars.y = 8;
      _viewExit = { el: prev, tween: null };
      _viewExit.tween = gsap.to(prev, vars);
    }
  }
}

function showModal(id, open) {
  const m = document.getElementById(id);
  if (!m) return;
  if (window.PVMotion && PVMotion.enabled) {
    if (open) PVMotion.panelIn(m); else PVMotion.panelOut(m);
  } else {
    m.style.display = open ? "block" : "none";
  }
}

// Is a stored embedding (UMAP / t-SNE / …) meaningful for the CURRENT view?
//
// An atlas stores each embedding cut into its sections (backend/atlas.py), as
// one of two kinds (meta.embeddings[i].shared, chosen at import). A SHARED
// embedding is one fit over every section — a UMAP of the whole cohort — so
// the pieces ATLAS.fetchEmbedding puts together form one coordinate system,
// for any selection of sections. A PER-SECTION embedding was fitted on each
// section alone: put together, unrelated coordinate systems would land on top
// of each other (cluster 3 of section A wherever its own UMAP put it, cluster 3
// of section B wherever its own put it), so it is shown only while a single
// section is. ATLAS._composeMeta lists in meta.embeddings only the ones that
// apply to the current selection.
//
// Consulted by the Embed tab (whether to offer the tab) and the docked UMAP
// inset (whether to show itself); with `name`, for that embedding alone.
// Ordinary, non-atlas datasets have one embedding fitted over all their cells
// at once.
function embeddingIsMeaningful(meta, name) {
  const embs = ((meta && meta.embeddings) || [])
    .filter(e => e && (name == null || e.name === name || e === name));
  if (!embs.length) return false;
  if (!meta.atlas) return true;
  return embs.some(e => e.shared === true || (meta.n_sections || 1) === 1);
}

// Per-cell columns the Continuous tab must not offer.
//
// PointillHist writes its own label-confidence scores next to the real per-cell
// measurements: `ph_prob` (the winning class probability — also spelled
// `ph_probability` / `ph_probabilities`) and `ph_top1_top2` (its margin over
// the runner-up).
// They are model diagnostics, not observations: painting a section by one shows
// where the classifier was unsure, which reads as biology to anyone who does not
// know the pipeline. They stay in the file and in the region/QC summaries; they
// are only kept out of the Continuous overlays.
function isModelScoreField(c) {
  const key = String((c && (c.source_obs || c.name)) || "").trim();
  return /^(cont_)?ph_?prob(abilit(y|ies))?$/i.test(key) ||
         /^(cont_)?ph_top\d+_top\d+$/i.test(key);
}

// The continuous obs columns the Continuous tab paints with.
function paintableContinuous(meta) {
  return ((meta && meta.extra_continuous) || []).filter(c => !isModelScoreField(c));
}

// What the UI calls a dense obsm matrix: its meta.obsm_matrices[i].label when
// the import gave it one ("Multi-dimensional", or what the person typed; the
// converter keeps these unique), else its key. Display only — the key stays
// the id in file names, routes, paint keys and saved feature specs.
function obsmMatrixLabel(meta, name) {
  const m = ((meta && meta.obsm_matrices) || []).find(x => x && x.name === name);
  const label = m && typeof m.label === "string" ? m.label.trim() : "";
  return label || name;
}

// `text` as HTML for a place set in capitals by CSS (text-transform), with
// Greek letters (and µ) kept in their own case: "β3-Tubulin" would otherwise
// show as "Β3-TUBULIN", whose capital beta reads as a B.
function capsSafeHTML(text) {
  const esc = String(text).replace(/[&<>"']/g, c =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  return esc.replace(/[\u00b5\u03b1-\u03c9]+/g, s => `<span style="text-transform:none">${s}</span>`);
}

// Pure helper — point-in-polygon ray casting test (2D)
function pointInPolygon(px, py, polygon) {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0], yi = polygon[i][1];
    const xj = polygon[j][0], yj = polygon[j][1];
    const intersect = ((yi > py) !== (yj > py)) &&
      (px < (xj - xi) * (py - yi) / (yj - yi + 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

// Bounding box on a list of [x, y] points
function bboxOf(pts) {
  let xmin = Infinity, ymin = Infinity, xmax = -Infinity, ymax = -Infinity;
  for (const [x, y] of pts) {
    if (x < xmin) xmin = x;
    if (x > xmax) xmax = x;
    if (y < ymin) ymin = y;
    if (y > ymax) ymax = y;
  }
  return [xmin, ymin, xmax, ymax];
}

// LocalStorage shorthand
const STORE = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  },
  set(key, v) { localStorage.setItem(key, JSON.stringify(v)); },
  del(key)    { localStorage.removeItem(key); },
};
