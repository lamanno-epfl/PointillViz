// Import wizard, Step 1 (upload or path: the tray).
// Shared pictures and shells are in wizardDesign.js (window.BENCH).
//
// The step has three views, on #wstep-upload[data-view]:
//   tray   one tile with three ways in (Browse, Path, Multiple sections), the same size in all
//   multi  several files: one tile per dataset, holding its sections
//   atlas  a scanned folder: the report built by atlasImport.js
//
// Reading logic stays in wizard.js and atlasImport.js. This file is what those calls
// look like: BENCH_TRAY.reading(), .phase(), .dialog(), .arrive(), .renderSections(),
// and it reads #upload-status (still the source of truth) to show its errors.
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const reduced = () => typeof BENCH !== "undefined" && BENCH.reduced();
  const hash01 = (i, salt) => {
    const x = Math.sin((i + 1) * 12.9898 + (salt || 0) * 78.233) * 43758.5453;
    return x - Math.floor(x);
  };
  const baseName = (p) => String(p || "").replace(/\/+$/, "").split("/").pop() || String(p || "");

  const HELP = {
    upload: ["choosing files",
      "Choose files opens your computer's own file dialog. Choose one or more .h5ad files: they are read where they are, so nothing is copied and their size has no limit.\n"
      + "Choose a .zarr store opens the folder dialog, for a SpatialData store, which is a folder on disk. A store is imported on its own.\n"
      + "With several files you group them into datasets next: one tissue is one dataset, and a tissue can have several sections."],
    uploadInPage: ["choosing files",
      "Choose files opens a browser of the server's folders. Open folders, select one or more .h5ad files, then Open: they are read where they are, so nothing is copied and their size has no limit. The arrow at the start of the path goes up a folder.\n"
      + "Choose a .zarr store does the same for a SpatialData store, which is a folder on disk. A store is imported on its own.\n"
      + "With several files you group them into datasets next: one tissue is one dataset, and a tissue can have several sections."],
    path: ["server paths",
      "Absolute paths on this machine, one per line: .h5ad files, or one SpatialData .zarr store on its own."],
    folder: ["importing several sections as an atlas",
      "One atlas dataset that the viewer shows one section at a time, or several together.\n"
      + "Open a folder: every .h5ad in it becomes one section. Or choose one file whose cells belong to several sections, told apart by an .obs column.\n"
      + "Click the path to type one."],
  };

  const S = {
    way: "upload",     // "upload" (Browse) | "path" | "folder"
    view: "tray",      // "tray" | "multi" | "atlas"
    field: null,
    reading: null,     // { name, k, t0, timer } while something is being read
    browse: { native: true, reason: "" },   // the computer's file dialog, else the in-page browser
    dialog: false,     // the file dialog is open
    folderN: 0,        // .h5ad files in the folder on show
    genes: null,       // { union, common } of a multi-file load
    cards: [],         // one element per section of a multi-file load
    thumbs: [],        // their dot controllers
    tiles: new Map(),  // dataset key -> its tile
    renaming: null,    // the dataset name a rename is moving to
    lifted: null,      // the section being dragged between tiles
  };

  const tray = () => $("drop-zone");
  const onStep = () => {
    const v = $("view-wizard");
    return !!v && (v.dataset.step || "upload") === "upload";
  };

  // ---- The tray's dots ---------------------------------------------------------
  //
  // BENCH.dots fits its points to its host, which is right for a picture of data.
  // The tray moves dots around a fixed tile instead: one big ring, a ring per file in
  // a part of the tile, the file's real tissue at the end. So this keeps its own canvas
  // and works in tile pixels. It costs nothing at rest: the loop only runs while
  // something moves. Rings are a drawing; only the tissue layout is data.
  function createField(host, tile) {
    const N = 2200;
    const canvas = document.createElement("canvas");
    canvas.className = "bn-dots";
    host.appendChild(canvas);
    const ctx = canvas.getContext("2d");
    const x = new Float32Array(N), y = new Float32Array(N);     // where each dot is
    const fx = new Float32Array(N), fy = new Float32Array(N);   // where it set off from
    const tx = new Float32Array(N), ty = new Float32Array(N);   // where it is going
    const phi = new Float32Array(N);    // 0..1 along its ring, clockwise from the top
    const group = new Uint16Array(N);   // which ring it is on
    const lum = new Float32Array(N);    // brightness from how central it is in the band
    const size = new Float32Array(N), delay = new Float32Array(N);
    for (let i = 0; i < N; i++) { size[i] = 0.78 + 0.5 * hash01(i, 7); delay[i] = hash01(i, 5) * 0.35; }
    const BUCKETS = 8;
    const buckets = Array.from({ length: BUCKETS }, () => new Int32Array(N));
    const counts = new Int32Array(BUCKETS);
    const KEYS = ["tight", "bright", "dim", "r"];
    const V = { tight: 0, bright: 0, dim: 0, r: 1.2 };
    const T = { tight: 0, bright: 0, dim: 0, r: 1.2 };
    let layout = { kind: "big" }, moving = null, raf = 0, last = 0, placed = false;
    let sweeping = false, progress = null, tissue = null;

    function boxOf(el) {
      const a = tile.getBoundingClientRect(), b = el.getBoundingClientRect();
      return { x: b.left - a.left - tile.clientLeft, y: b.top - a.top - tile.clientTop, w: b.width, h: b.height };
    }

    // A stippled band, a little uneven the way a tissue section is.
    function placeRing(list, g, cx, cy, R, w) {
      const seed = g * 1.7;
      for (let j = 0; j < list.length; j++) {
        const i = list[j];
        const t = (j * 0.6180339887 + 0.13) % 1;      // the golden angle spreads them evenly
        const a = t * TAU - Math.PI / 2;
        const b = (hash01(i, 1) + hash01(i, 2) + hash01(i, 3)) / 1.5 - 1;
        const stray = hash01(i, 4) > 0.955 ? 1.8 : 1;
        const wobble = 1 + 0.03 * Math.sin(2 * a + 0.7 + seed) + 0.024 * Math.sin(3 * a + 2.1 - seed) + 0.012 * Math.sin(7 * a + 0.4 + seed);
        const breadth = w * (0.86 + 0.3 * Math.sin(3 * a + 1.3 + seed) * Math.sin(5 * a - 0.6));
        const rho = R * wobble + b * breadth * stray;
        tx[i] = cx + Math.cos(a) * rho;
        ty[i] = cy + Math.sin(a) * rho;
        phi[i] = t; group[i] = g;
        lum[i] = 0.34 + 0.66 * Math.pow(1 - Math.min(1, Math.abs(b)), 0.8);
      }
    }

    function indices(fn) { const out = []; for (let i = 0; i < N; i++) if (fn(i)) out.push(i); return out; }

    function bestGrid(k, w, h) {
      let best = { cols: 1, rows: k, cell: 0 };
      for (let cols = 1; cols <= k; cols++) {
        const rows = Math.ceil(k / cols), cell = Math.min(w / cols, h / rows);
        if (cell > best.cell) best = { cols, rows, cell };
      }
      return best;
    }

    // The same turn of the camera as BENCH.dots, for a 3D sample.
    function flatten(pts) {
      if (!pts.length || pts[0].length < 3) return pts;
      const n = pts.length; let mx = 0, my = 0, mz = 0;
      for (const p of pts) { mx += p[0]; my += p[1]; mz += p[2]; }
      mx /= n; my /= n; mz /= n;
      const yaw = 0.62, pitch = 0.5;
      const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
      return pts.map((p) => {
        const a = p[0] - mx, b = p[1] - my, c = p[2] - mz;
        return [a * cy - c * sy, (a * sy + c * cy) * sp + b * cp];
      });
    }

    function compute() {
      const W = tile.clientWidth, H = tile.clientHeight;
      if (!W || !H) return false;
      const L = layout;
      const b = L.box ? (typeof L.box === "function" ? L.box(W, H) : boxOf(L.box)) : { x: 0, y: 0, w: W, h: H };
      if (L.kind === "big") {
        const R = Math.min(W, H) * 0.355;
        placeRing(indices(() => true), 0, W / 2, H / 2, R, R * 0.19);
        T.r = clamp(Math.min(W, H) / 520, 0.95, 1.2);
      } else if (L.kind === "rings") {
        const k = Math.max(1, L.k), g = bestGrid(k, b.w, b.h);
        const R = g.cell * 0.37;
        for (let r = 0; r < k; r++) {
          const row = Math.floor(r / g.cols);
          const inRow = row === g.rows - 1 ? k - g.cols * (g.rows - 1) : g.cols;
          const gx = b.x + b.w / 2 + ((r % g.cols) - (inRow - 1) / 2) * g.cell;
          const gy = b.y + b.h / 2 + (row - (g.rows - 1) / 2) * g.cell;
          placeRing(indices((i) => i % k === r), r, gx, gy, R, R * 0.2);
        }
        T.r = clamp(g.cell / 150, 0.72, 1.2);
      } else if (L.kind === "layers") {
        // A store holds several things: a ring inside a ring inside a ring.
        const R = Math.min(b.w, b.h) * 0.39, cx = b.x + b.w / 2, cy = b.y + b.h / 2;
        placeRing(indices((i) => i % 6 < 3), 0, cx, cy, R, R * 0.09);
        placeRing(indices((i) => i % 6 === 3 || i % 6 === 4), 1, cx, cy, R * 0.66, R * 0.075);
        placeRing(indices((i) => i % 6 === 5), 2, cx, cy, R * 0.33, R * 0.06);
        T.r = clamp(R / 140, 0.72, 1.1);
      } else if (L.kind === "tissue") {
        const pts = flatten(L.pts), m = pts.length;
        let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
        for (const p of pts) { if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1]; }
        const pad = Math.min(W, H) * 0.09;
        const fit = Math.min((W - 2 * pad) / Math.max(x1 - x0, 1e-9), (H - 2 * pad) / Math.max(y1 - y0, 1e-9));
        tissue = { x: W / 2 - (x1 - x0) * fit / 2, y: H / 2 - (y1 - y0) * fit / 2, w: (x1 - x0) * fit, h: (y1 - y0) * fit };
        for (let i = 0; i < N; i++) {
          const p = pts[i % m];
          tx[i] = W / 2 + (p[0] - (x0 + x1) / 2) * fit;
          ty[i] = H / 2 + (p[1] - (y0 + y1) / 2) * fit;
          lum[i] = 0.9;
        }
        T.r = 1.5;
      }
      return true;
    }

    function paint(now) {
      const W = canvas.clientWidth, H = canvas.clientHeight;
      if (!W || !H) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
        canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      ctx.fillStyle = getComputedStyle(canvas).color;
      const cx = W / 2, cy = H / 2, shrink = 1 - 0.12 * V.tight;
      const common = (0.74 + 0.26 * V.bright) * (1 - 0.62 * V.dim);
      const head = (now / 1900) % 1;
      counts.fill(0);
      for (let i = 0; i < N; i++) {
        let a = lum[i] * common;
        if (progress != null) {
          a *= group[i] + phi[i] <= progress ? 1.25 : 0.24;
        } else if (sweeping) {
          // A brightness going round each ring, always the same speed: motion that
          // says something is happening and claims nothing about how far along it is.
          const d = (((head + group[i] * 0.11 - phi[i]) % 1) + 1) % 1;
          a *= 0.3 + 0.95 * Math.pow(1 - d, 2.6);
        }
        const b = Math.min(BUCKETS - 1, Math.floor(clamp(a, 0, 1) * BUCKETS));
        buckets[b][counts[b]++] = i;
      }
      for (let b = 0; b < BUCKETS; b++) {
        if (!counts[b]) continue;
        ctx.globalAlpha = (b + 0.6) / BUCKETS;
        ctx.beginPath();
        const list = buckets[b];
        for (let c = 0; c < counts[b]; c++) {
          const i = list[c];
          const px = cx + (x[i] - cx) * shrink, py = cy + (y[i] - cy) * shrink, r = V.r * size[i];
          ctx.moveTo(px + r, py);
          ctx.arc(px, py, r, 0, TAU);
        }
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    }

    function frame(now) {
      raf = 0;
      const dt = last ? Math.min(64, now - last) : 16;
      last = now;
      let more = false;
      for (const k of KEYS) {
        const d = T[k] - V[k];
        if (Math.abs(d) < 0.004) V[k] = T[k];
        else { V[k] += d * (1 - Math.exp(-dt / 110)); more = true; }
      }
      if (moving) {
        const p = Math.min(1, (now - moving.t0) / moving.ms);
        for (let i = 0; i < N; i++) {
          const e = easeOut(clamp((p - delay[i]) / (1 - delay[i]), 0, 1));
          x[i] = fx[i] + (tx[i] - fx[i]) * e;
          y[i] = fy[i] + (ty[i] - fy[i]) * e;
        }
        if (p >= 1) moving = null; else more = true;
      }
      if (sweeping && progress == null) more = true;
      paint(now);
      if (more) kick(); else last = 0;
    }
    function kick() { if (!raf) raf = requestAnimationFrame(frame); }

    const ctrl = {
      canvas,
      tissueBox() {
        if (!tissue) return null;
        const a = tile.getBoundingClientRect();
        return { x: a.left + tile.clientLeft + tissue.x, y: a.top + tile.clientTop + tissue.y, w: tissue.w, h: tissue.h };
      },
      // Dots travel to a new arrangement. `L`: {kind:"big"}, {kind:"rings", k, box},
      // {kind:"layers", box}, {kind:"tissue", pts}.
      show(L, ms) {
        layout = L;
        if (!compute()) return ctrl;
        if (!placed || reduced() || !ms) { x.set(tx); y.set(ty); placed = true; moving = null; V.r = T.r; kick(); return ctrl; }
        fx.set(x); fy.set(y);
        moving = { t0: performance.now(), ms };
        kick();
        return ctrl;
      },
      set(target) {
        Object.assign(T, target);
        if (reduced()) Object.assign(V, target);
        kick();
        return ctrl;
      },
      sweep(on) { sweeping = !!on && !reduced(); kick(); return ctrl; },
      progress(v) { progress = v; kick(); return ctrl; },
      relayout() { if (compute()) { x.set(tx); y.set(ty); moving = null; placed = true; V.r = T.r; kick(); } return ctrl; },
      redraw() { paint(performance.now()); return ctrl; },
    };

    if (typeof ResizeObserver === "function") new ResizeObserver(() => ctrl.relayout()).observe(tile);
    new MutationObserver(() => ctrl.redraw()).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    return ctrl;
  }

  // ---- Ways in ---------------------------------------------------------------

  // Exactly the split wizard.js's #server-path-go uses.
  function readPaths() {
    const raw = $("server-paths").value.trim();
    const paths = raw ? raw.split(/\r?\n+/).map((s) => s.trim()).filter(Boolean) : [];
    const stores = paths.filter((p) => /\.zarr\/*$/i.test(p)).length;
    let kind = "none";
    if (paths.length && stores && paths.length > 1) kind = "mixed";
    else if (stores) kind = "store";
    else if (paths.length > 1) kind = "files";
    else if (paths.length) kind = /\.h5ad$/i.test(paths[0]) ? "h5ad" : "other";
    return { paths, kind, n: paths.length, stores };
  }

  function wayLayout() {
    if (S.way === "path") {
      const p = readPaths(), box = document.querySelector(".bn1-face--path .bn1-pic");
      if (p.kind === "store") return { kind: "layers", box };
      return { kind: "rings", k: clamp(p.n, 1, 60), box };
    }
    if (S.way === "folder") {
      return { kind: "rings", k: clamp(S.folderN, 1, 120), box: document.querySelector(".bn1-face--folder .bn1-pic") };
    }
    return { kind: "big" };
  }

  function wayDim() {
    if (S.way === "path") return readPaths().n ? 0 : 1;
    if (S.way === "folder") return S.folderN ? 0 : 1;
    return 0;
  }

  function renderHelp() {
    const [about, text] = HELP[S.way === "upload" && !S.browse.native ? "uploadInPage" : S.way];
    $("bn1-tray-help").innerHTML = PARAM_HELP.html(about, text);
  }

  function setWay(way, opts) {
    const o = opts || {};
    const path = $("bn1-way-path"), folder = $("atlas-import-block");
    if (path.open !== (way === "path")) path.open = way === "path";
    if (folder.open !== (way === "folder")) folder.open = way === "folder";
    const changed = S.way !== way;
    S.way = way;
    tray().dataset.way = way;
    document.querySelectorAll(".bn1-ways .bn-seg-opt").forEach((b) => {
      const on = b.dataset.way === way;
      b.setAttribute("aria-checked", on ? "true" : "false");
      b.tabIndex = on ? 0 : -1;
    });
    renderHelp();
    if (changed) clearMsg();
    if (way === "path") paintPathTag();
    syncResume();
    if (S.field && !S.reading) {
      S.field.show(wayLayout(), changed ? 620 : 0);
      S.field.set({ dim: wayDim() });
    }
    if (o.focus && way === "path") $("server-paths").focus({ preventScroll: true });
  }

  function wireWays() {
    const seg = document.querySelector(".bn1-ways");
    seg.addEventListener("click", (e) => {
      const b = e.target.closest(".bn-seg-opt");
      if (!b || b.getAttribute("aria-disabled") === "true") return;
      setWay(b.dataset.way, { focus: true });
    });
    seg.addEventListener("keydown", (e) => {
      const order = ["upload", "path", "folder"];
      const d = e.key === "ArrowRight" || e.key === "ArrowDown" ? 1 : e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 0;
      if (!d || S.reading || S.dialog) return;
      e.preventDefault();
      const next = order[(order.indexOf(S.way) + d + order.length) % order.length];
      setWay(next);
      seg.querySelector(`[data-way="${next}"]`).focus();
    });
    // The two <details> are the faces. Whoever opens one, the switch follows.
    [["bn1-way-path", "path"], ["atlas-import-block", "folder"]].forEach(([id, way]) => {
      const d = $(id);
      d.addEventListener("toggle", () => {
        if (d.open && S.way !== way) setWay(way);
        else if (!d.open && S.way === way) setWay(defaultWay());
      });
    });
  }

  function defaultWay() { return "upload"; }

  function lockWays(on) {
    document.querySelectorAll(".bn1-ways .bn-seg-opt").forEach((b) => {
      if (on) b.setAttribute("aria-disabled", "true"); else b.removeAttribute("aria-disabled");
    });
  }

  function browse(a) {
    S.browse = { native: !!(a && a.available), reason: (a && a.reason) || "" };
    if (S.way === "upload") renderHelp();
  }

  // The two Choose buttons: their words at rest, and while their dialog is open.
  const CHOOSE = {
    h5ad: ["wizard-choose-files", "Choose files", "Choose in the file dialog"],
    store: ["wizard-choose-store", "Choose a .zarr store", "Choose in the folder dialog"],
  };

  // While a dialog is open (`kind` h5ad or store): both buttons wait, the one that
  // opened it says where to choose, Cancel closes it, and the ways stay put.
  function dialog(on, kind) {
    S.dialog = !!on;
    const t = tray(), cancel = $("wizard-dialog-cancel");
    if (on) t.dataset.dialog = "1"; else delete t.dataset.dialog;
    for (const [k, [id, rest, busy]] of Object.entries(CHOOSE)) {
      const b = $(id);
      if (!b) continue;
      const mine = !!on && k === (kind || "h5ad");
      b.disabled = !!on;
      b.setAttribute("aria-busy", mine ? "true" : "false");
      const label = b.querySelector(".bn1-choose-label");
      if (label) label.textContent = mine ? busy : rest;
    }
    if (cancel) cancel.hidden = !on;
    if (on) clearMsg();
    lockWays(!!on || !!S.reading);
  }

  // ---- Path mode ---------------------------------------------------------------

  function paintPathTag() {
    const host = $("bn1-path-tag"), p = readPaths();
    const go = $("server-path-go");
    go.disabled = !p.n;
    let html = "";
    if (p.kind === "h5ad") html = `<span class="bn-tag">.h5ad</span>`;
    else if (p.kind === "store") html = `<span class="bn-tag">SpatialData</span>`;
    else if (p.kind === "files") html = `<span class="bn-tag">${p.n} files</span>`;
    else if (p.kind === "mixed") {
      const others = p.n - p.stores;
      const words = others ? `Store + ${others} file${others > 1 ? "s" : ""}` : `${p.stores} stores`;
      html = `<span class="bn-tag bn1-tag--err"><i class="bn-dot bn-dot--err"></i>${words}</span>`;
    } else if (p.kind === "other") {
      const ext = (baseName(p.paths[0]).match(/\.[A-Za-z0-9]+$/) || [""])[0];
      html = `<span class="bn-tag bn1-tag--unsure">${BENCH.esc(ext || "Folder")}</span>`;
    }
    host.innerHTML = html;
  }

  function sizePathBox() {
    const ta = $("server-paths");
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 196)}px`;
  }

  function onPathInput() {
    sizePathBox();
    paintPathTag();
    clearMsg();
    // A long path: the file name at its end is the part worth seeing. The tag can have
    // just narrowed the box, so the browser's own scroll to the caret may fall short.
    const ta = $("server-paths");
    if (ta.selectionEnd === ta.value.length) ta.scrollLeft = ta.scrollWidth;
    if (S.way === "path" && S.field && !S.reading) {
      S.field.show(wayLayout(), 460);
      S.field.set({ dim: wayDim() });
    }
  }

  function wirePath() {
    const ta = $("server-paths");
    ta.addEventListener("input", onPathInput);
    ta.addEventListener("blur", () => { ta.scrollLeft = ta.scrollWidth; });
  }

  // ---- Problems ----------------------------------------------------------------

  // A plain line for what went wrong, and the whole story for its "?".
  function plain(raw) {
    const long = String(raw || "").replace(/^Error:\s*/, "").trim();
    const http = long.match(/→ HTTP \d+(?::\s*([\s\S]*))?$/);
    const detail = http ? (http[1] || "").trim() : long;
    const paths = (long.match(/\/[^\s:'"(),]+/g) || []).filter((p) => !p.startsWith("/api/"));
    const lines = long.split("\n").filter(Boolean);
    // Name the file when the message names one; several are counted instead.
    const file = lines.length > 1 && paths.length > 1 ? `${lines.length} files` : baseName(paths[paths.length - 1] || "");
    const rules = [
      [/^Dropped files/i, "Use Choose files", "A web page is given a dropped file's contents, never where the file is on disk, and PointillViz reads files where they are. Choose files lets you pick the file where it is instead."],
      [/no screen|no Tk|opens only on (this|the) computer|answers only PointillViz/i, "No file dialog here", "This server cannot show your computer's file dialog, for example when it runs on another computer. Type the file's path instead."],
      [/file dialog could not/i, "The file dialog did not open", ""],
      [/on its own/i, "One store at a time", "A SpatialData store is imported on its own. Give one path at a time."],
      [/not a SpatialData store|not an \.h5ad/i, "Not an .h5ad or .zarr", "Give an .h5ad file or a SpatialData .zarr store."],
      [/file signature not found|Unable to synchronously open/i, "Not a valid .h5ad", "The file reached the server, but it is not an HDF5 file an .h5ad could be."],
      [/Not a directory/i, "Not a folder", "The server cannot find this folder."],
      [/the only folder this PointillViz opens/i, "Outside the allowed folder", "This PointillViz opens files only inside one folder, named in the message. Choose a file in it."],
      [/No files matching/i, "No .h5ad here", "This folder holds no .h5ad file. Open a folder that does."],
      [/Every file failed/i, "No file could be read", ""],
      [/too large/i, "Too large", ""],
      [/could not be read/i, "Could not be read", ""],
      [/Failed to fetch|NetworkError|interrupted/i, "The server did not answer", "The connection dropped. Check that the server is still running."],
    ];
    const noFile = new Set(["One store at a time", "Too large", "Use Choose files", "No file dialog here", "The file dialog did not open"]);
    for (const [re, short, why] of rules) {
      if (re.test(long)) return { short, file: noFile.has(short) ? "" : file, why, long };
    }
    // A missing file reaches us as a bare path, the text of a FileNotFoundError.
    if (/^\/\S*$/.test(detail) || /Not a file|No such file/i.test(detail)) {
      return { short: "Not found", file, why: "The server cannot find this path. It must be absolute and readable on this machine.", long };
    }
    return { short: "Could not read this", file, why: "", long };
  }

  function msgHTML(p) {
    const reason = p.why && p.why !== p.long ? `${p.why}\n\n${p.long}` : p.long;
    return `<div class="bn-msg bn-msg--err" role="alert">
      <span class="material-symbols-outlined" aria-hidden="true">error</span>
      <span class="bn-msg-text">${p.file ? `<span class="bn1-msg-file" title="${BENCH.esc(p.file)}">${BENCH.esc(p.file)}</span>` : ""}${BENCH.esc(p.short)}</span>
      ${reason ? PARAM_HELP.html("this problem", reason) : ""}
    </div>`;
  }

  function showMsg(raw, way) {
    const w = way || S.way;
    const slot = document.querySelector(`.bn1-msg-slot[data-for="${w}"]`);
    if (!slot) return;
    clearMsg();
    slot.innerHTML = msgHTML(plain(raw));
    tray().dataset.msg = w;
  }

  function clearMsg() {
    document.querySelectorAll(".bn1-msg-slot").forEach((s) => { s.innerHTML = ""; });
    delete tray().dataset.msg;
  }

  // #upload-status stays the record of what happened; this shows it.
  function onUploadStatus() {
    const st = $("upload-status");
    if (st.classList.contains("err") && st.textContent.trim()) {
      endReading();
      setView("tray");
      showMsg(st.textContent);
      // The control that was hidden while reading gets the cursor back.
      if (onStep() && (!document.activeElement || document.activeElement === document.body)) {
        const back = S.way === "path" ? $("server-paths") : S.way === "upload" ? $("wizard-choose-files") : null;
        if (back) back.focus({ preventScroll: true });
      }
    } else clearMsg();
    syncResume();
  }

  // ---- Reading -----------------------------------------------------------------

  function tick() {
    const r = S.reading;
    if (!r) return;
    const s = Math.round((performance.now() - r.t0) / 1000);
    if (s < 2) return;
    $("bn1-reading-time").textContent = s < 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function readingLayout(k) {
    if (k <= 1) return { kind: "big" };
    return { kind: "rings", k: Math.min(k, 60), box: (W, H) => ({ x: W * 0.1, y: H * 0.1, w: W * 0.8, h: H * 0.62 }) };
  }

  // opts: k (how many files), phase (the word to show), way (the way in it came from)
  function reading(name, opts) {
    if (!onStep() || !S.field) return;
    const o = opts || {};
    clearMsg();
    if (S.reading) clearInterval(S.reading.timer);
    if (o.way && o.way !== S.way) setWay(o.way);
    // Whatever opened it, the path being read is the one in the field.
    if (o.path && !$("server-paths").value.trim()) { $("server-paths").value = o.path; paintPathTag(); sizePathBox(); }
    const k = o.k || 1;
    S.reading = { name, k, t0: performance.now(), timer: setInterval(tick, 500) };
    setView("tray");
    const t = tray();
    t.dataset.reading = k > 1 ? "many" : "one";
    t.classList.remove("is-on");
    $("bn1-reading").hidden = false;
    $("bn1-arrive").hidden = true;
    const el = $("bn1-reading-name");
    el.textContent = name; el.title = name;
    $("bn1-reading-phase").textContent = o.phase || "Reading";
    $("bn1-reading-time").textContent = "";
    lockWays(true);
    S.field.progress(null).sweep(true);
    S.field.show(readingLayout(k), 620);
    S.field.set({ dim: 0, tight: 0, bright: 0.7 });
  }

  // The words wizard.js already passes to showProgress(). Its percentages are not shown.
  function phase(msg) {
    if (!S.reading || !msg) return;
    if (/^Done/i.test(msg)) return;
    $("bn1-reading-phase").textContent = "Reading";
    S.field.progress(null).sweep(true);
  }

  function endReading() {
    const r = S.reading;
    if (r) clearInterval(r.timer);
    S.reading = null;
    const t = tray();
    delete t.dataset.reading;
    t.classList.remove("is-on");
    $("bn1-reading").hidden = true;
    $("bn1-arrive").hidden = true;
    lockWays(false);
    if (S.field) {
      S.field.sweep(false).progress(null);
      S.field.set({ tight: 0, bright: 0, dim: wayDim() });
      if (r) S.field.show(wayLayout(), 420);
    }
    syncResume();
  }

  // The reply is in. The ring becomes this file's own tissue, then the Map step opens.
  async function arrive() {
    if (!S.reading) return;
    if (!onStep() || reduced()) { endReading(); return; }
    try {
      const i = typeof WIZARD !== "undefined" ? WIZARD.introspection : null;
      const pts = i && i.spatial_mode !== "none" ? BENCH.spatialPoints() : null;
      const t = tray();
      t.classList.add("is-on");
      t.dataset.reading = "arrive";
      $("bn1-reading").hidden = true;
      const cap = $("bn1-arrive");
      cap.hidden = false;
      $("bn1-arrive-name").textContent = S.reading.name;
      $("bn1-arrive-name").title = S.reading.name;
      $("bn1-arrive-n").textContent = i ? `${BENCH.fmt(i.n_cells)} × ${BENCH.fmt(i.n_genes)}` : "";
      S.field.sweep(false).progress(null);
      S.field.set({ bright: 1, tight: 0, dim: 0 });
      if (pts && pts.length) S.field.show({ kind: "tissue", pts }, 560);
      // Everything the reply could fail on has already happened by now. This is only the
      // ring becoming the tissue; a press or a key anywhere skips it.
      await skippable(pts && pts.length ? 600 : 200);
      // The Map step takes the tissue over from here, in the same place.
      if (pts && pts.length) S.flight = S.field.tissueBox();
    } catch (e) { console.warn("[wizard step 1]", e); }
    endReading();
    // The dots go back to their ring out of sight, so Back finds the tray as it was.
    if (S.field) S.field.show(wayLayout(), 0);
  }

  function skippable(ms) {
    return new Promise((res) => {
      let t = 0;
      const end = () => {
        clearTimeout(t);
        document.removeEventListener("pointerdown", end, true);
        document.removeEventListener("keydown", end, true);
        res();
      };
      t = setTimeout(end, ms);
      document.addEventListener("pointerdown", end, true);
      document.addEventListener("keydown", end, true);
    });
  }

  // Where the tissue lay in the tray, in window pixels. Once.
  function takeFlight() { const f = S.flight; S.flight = null; return f || null; }

  // After Back from the Map step the file is still loaded: a way forward again.
  function syncResume() {
    const b = $("bn1-resume");
    if (!b) return;
    const W = typeof WIZARD !== "undefined" ? WIZARD : null;
    const has = !!(W && W.introspection && W.upload && !(W.sections && W.sections.length > 1));
    const show = has && !S.reading && S.view === "tray" && S.way !== "folder" && !tray().dataset.msg
      && $("upload-status").classList.contains("ok");
    b.hidden = !show;
    if (show) {
      $("bn1-resume-name").textContent = W.upload.filename || "";
      b.title = W.upload.filename || "";
      $("bn1-resume-n").textContent = `${BENCH.fmt(W.introspection.n_cells)} × ${BENCH.fmt(W.introspection.n_genes)}`;
    }
  }

  // ---- Views -------------------------------------------------------------------

  function setView(v) {
    S.view = v;
    $("wstep-upload").dataset.view = v;
    if (v === "tray" && S.field && !S.reading) requestAnimationFrame(() => S.field.relayout());
  }

  function onReset() {
    if (!tray()) return;
    endReading();
    S.cards = []; S.tiles.clear();
    S.thumbs.forEach((t) => t.destroy()); S.thumbs = [];
    const host = $("multi-section-table");
    if (host) host.innerHTML = "";
    setWay(defaultWay());
    setView("tray");
    clearMsg();
    if (S.field) S.field.show(wayLayout(), 0).set({ dim: 0 });
  }

  // ---- A file dropped on the step ---------------------------------------------------
  //
  // A drop hands the page the file's contents but not where it is, so it cannot be
  // read in place. The drop is taken (the browser would otherwise open the file in
  // place of the app) and answered with the way that works.

  function wireDrop() {
    const here = () => {
      const v = $("view-wizard");
      return v && v.classList.contains("active") && onStep();
    };
    const hasFiles = (e) => {
      const t = e.dataTransfer && e.dataTransfer.types;
      return !!t && Array.from(t).includes("Files");
    };
    const over = (e) => {
      if (!here() || !hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = S.reading || S.dialog ? "none" : "copy";
    };
    document.addEventListener("dragenter", over);
    document.addEventListener("dragover", over);
    document.addEventListener("drop", (e) => {
      if (!here() || !hasFiles(e)) return;
      e.preventDefault();
      if (S.reading || S.dialog) return;
      setView("tray");
      setWay(defaultWay());
      showMsg("Dropped files cannot be read where they are. Choose them with Choose files.");
    });
  }

  // ---- A picker. BENCH.pop places it; the keyboard is here. -----------------------

  // o: label, items [{value, name, n, preview}], value (current), onPick(value),
  //    allowNew (typing a name offers it), placeholder
  function openPicker(anchor, o) {
    const panel = document.createElement("div");
    panel.className = "bn-pop bn-picker bn1-picker";
    panel.hidden = true;
    const id = "bn1-picker-list";
    panel.innerHTML = `<div class="bn-picker-search">
        <span class="material-symbols-outlined" aria-hidden="true">search</span>
        <input class="bn-picker-input" type="search" placeholder="${BENCH.esc(o.placeholder || "Search")}"
               aria-label="${BENCH.esc(o.placeholder || "Search")}" role="combobox" aria-expanded="true" aria-controls="${id}" aria-autocomplete="list">
      </div>
      <div class="bn-picker-list" id="${id}" role="listbox" aria-label="${BENCH.esc(o.label || "Choose")}"></div>`;
    const input = panel.querySelector("input"), list = panel.querySelector(".bn-picker-list");
    let shown = [], active = 0;
    const paint = () => {
      const q = input.value.trim().toLowerCase();
      shown = o.items.filter((it) => !q || String(it.name).toLowerCase().includes(q));
      if (o.allowNew && q && !o.items.some((it) => String(it.name).toLowerCase() === q)) {
        shown.push({ value: input.value.trim(), name: input.value.trim(), isNew: true });
      }
      active = Math.max(0, shown.findIndex((it) => it.value === o.value));
      list.innerHTML = shown.map((it, i) => `<div class="bn-opt${it.none ? " bn-opt--none" : ""}" role="option" id="${id}-${i}" data-i="${i}" aria-selected="${it.value === o.value}">
          <span class="material-symbols-outlined bn-opt-tick" aria-hidden="true">check</span>
          <span class="bn-opt-name" title="${BENCH.esc(it.name)}">${it.isNew ? `<span class="material-symbols-outlined bn1-opt-new" aria-hidden="true">add</span>` : ""}${BENCH.esc(it.name)}</span>
          <span class="bn-opt-pic"></span>
          <span class="bn-opt-n">${it.n != null ? BENCH.esc(it.n) : ""}</span>
        </div>`).join("") || `<div class="bn-picker-empty">None</div>`;
      shown.forEach((it, i) => {
        if (it.preview) BENCH.strip(list.querySelector(`[data-i="${i}"] .bn-opt-pic`), it.preview, { total: it.total });
      });
      mark();
    };
    const mark = () => {
      list.querySelectorAll(".bn-opt").forEach((el, i) => {
        el.classList.toggle("is-active", i === active);
        if (i === active) { input.setAttribute("aria-activedescendant", el.id); el.scrollIntoView({ block: "nearest" }); }
      });
    };
    const pick = (i) => {
      const it = shown[i];
      if (!it) return;
      BENCH.pop.close("pick");
      BENCH.quietFocus(anchor);
      o.onPick(it.value, it);
    };
    input.addEventListener("input", paint);
    input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") { e.preventDefault(); active = Math.min(shown.length - 1, active + 1); mark(); }
      else if (e.key === "ArrowUp") { e.preventDefault(); active = Math.max(0, active - 1); mark(); }
      else if (e.key === "Enter") { e.preventDefault(); pick(active); }
    });
    list.addEventListener("mousemove", (e) => {
      const el = e.target.closest(".bn-opt");
      if (el && +el.dataset.i !== active) { active = +el.dataset.i; mark(); }
    });
    list.addEventListener("click", (e) => {
      const el = e.target.closest(".bn-opt");
      if (el) pick(+el.dataset.i);
    });
    paint();
    BENCH.pop.open(anchor, panel, { focus: input, width: "anchor", onClose() { panel.remove(); } });
  }

  // A value chip standing in for a native <select>, which stays the source of truth:
  // the chip reads from it, and writes to it with a real change event.
  // describe(value) -> {name, n, preview?, total?}
  // chip.openPicker(anchor) opens the same picker beside another element (a Wires row).
  function bindSelectChip(chip, select, describe, label) {
    const paint = () => {
      const d = describe(select.value);
      const none = !select.value;
      chip.classList.toggle("is-empty", none);
      chip.title = none ? "" : d.name;
      chip.querySelector(".bn-chip-val").textContent = d.name;
      chip.querySelector(".bn-chip-n").textContent = d.n != null ? d.n : "";
    };
    chip.addEventListener("click", () => {
      if (BENCH.pop.isOpen() && BENCH.pop.current() && chip.getAttribute("aria-expanded") === "true") { BENCH.pop.close("toggle"); return; }
      pick(chip);
    });
    const pick = (anchor) => {
      const items = Array.from(select.options).map((op) => {
        const d = describe(op.value);
        return { value: op.value, name: d.name, n: d.n, preview: d.preview, total: d.total, none: !op.value };
      });
      openPicker(anchor, {
        label, items, value: select.value,
        placeholder: "Search",
        onPick(v) {
          if (select.value === v) return;
          select.value = v;
          select.dispatchEvent(new Event("input", { bubbles: true }));
          select.dispatchEvent(new Event("change", { bubbles: true }));
        },
      });
    };
    chip.openPicker = pick;
    select.addEventListener("change", paint);
    paint();
    return paint;
  }

  // ---- Several files: one tile per dataset ------------------------------------------

  // The key runConvert groups on: what really becomes one dataset.
  const keyOf = (s) => sanitizeName(s.tissue_code || s.section_id);

  function samplePoints(s) {
    const i = s.intro;
    if (!i) return null;
    const c = (i.spatial_candidates || [])[0];
    const key = c && (c.obsm_key || c.key || c.name);
    const m = (i.obsm || []).find((o) => o.name === key) || (i.obsm || []).find((o) => o.preview && o.preview.kind === "points");
    return m && m.preview && m.preview.kind === "points" && m.preview.sample ? m.preview.sample : null;
  }

  function buildCard(s, i) {
    const intro = s.intro || {};
    const card = document.createElement("article");
    card.className = "bn1-sec";
    card.dataset.i = String(i);
    card.innerHTML = `
      <div class="bn1-sec-pic" draggable="true" aria-hidden="true" title="${BENCH.esc(s.path)}"></div>
      <button type="button" class="bn-iconbtn bn1-sec-move" aria-label="Move ${BENCH.esc(s.section_id)} to another dataset" aria-haspopup="listbox" aria-expanded="false">
        <span class="material-symbols-outlined" aria-hidden="true">drive_file_move</span>
      </button>
      <input type="text" class="bn-input bn-input--bare bn-input--mono ms-sid" data-i="${i}" value="${BENCH.esc(s.section_id)}" title="${BENCH.esc(s.section_id)}" aria-label="Section name" spellcheck="false">
      <input type="text" class="ms-tissue bn-sr" data-i="${i}" value="${BENCH.esc(s.tissue_code)}" tabindex="-1" aria-hidden="true">
      <div class="bn-stats bn1-sec-stats">
        <div class="bn-stat"><span class="bn-num bn-num--m">${BENCH.fmt(intro.n_cells || 0)}</span><span class="bn-unit">Cells</span></div>
        <div class="bn-stat"><span class="bn-num bn-num--m">${BENCH.fmt(intro.n_genes || 0)}</span><span class="bn-unit">Genes</span></div>
      </div>
      <div class="ms-fname bn-cap${s.filename === `${s.section_id}.h5ad` ? " is-same" : ""}" title="${BENCH.esc(s.path)}">${BENCH.esc(s.filename)}</div>`;
    const sid = card.querySelector(".ms-sid");
    sid.addEventListener("input", () => { sid.title = sid.value; });
    sid.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); sid.blur(); } });
    card.querySelector(".bn1-sec-move").addEventListener("click", (e) => openMove(e.currentTarget, i));
    const pic = card.querySelector(".bn1-sec-pic");
    pic.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("application/x-pv-section", String(i));
      e.dataTransfer.effectAllowed = "move";
      S.lifted = i;
      card.classList.add("is-lifted");
      showNewTile(true);
    });
    pic.addEventListener("dragend", () => {
      S.lifted = null;
      card.classList.remove("is-lifted");
      showNewTile(false);
      document.querySelectorAll(".bn1-ds.is-target").forEach((t) => t.classList.remove("is-target"));
    });
    return card;
  }

  function setTissue(i, name) {
    const inp = S.cards[i].querySelector(".ms-tissue");
    inp.value = name;
    inp.dispatchEvent(new Event("input", { bubbles: true }));   // wizard.js updates the section
  }

  function datasets() {
    const order = [];
    const by = new Map();
    WIZARD.sections.forEach((s, i) => {
      const k = keyOf(s);
      if (!by.has(k)) { by.set(k, []); order.push(k); }
      by.get(k).push(i);
    });
    return order.map((key) => ({ key, members: by.get(key) }));
  }

  function openMove(anchor, i) {
    const here = keyOf(WIZARD.sections[i]);
    const items = datasets().map((d) => ({
      value: d.key, name: d.key, n: String(d.members.length),
    }));
    openPicker(anchor, {
      label: "Dataset", items, value: here, allowNew: true, placeholder: "Dataset",
      onPick(v) { if (sanitizeName(v) !== here) setTissue(i, sanitizeName(v)); },
    });
  }

  function dropTarget(el, onDrop) {
    const isSection = (e) => Array.from(e.dataTransfer.types || []).includes("application/x-pv-section");
    el.addEventListener("dragover", (e) => {
      if (!isSection(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      // Only ever one lit tile, and never the one the section is already on.
      document.querySelectorAll(".bn1-ds.is-target").forEach((t) => { if (t !== el) t.classList.remove("is-target"); });
      const home = S.lifted != null && WIZARD.sections[S.lifted] && keyOf(WIZARD.sections[S.lifted]) === el.dataset.key;
      el.classList.toggle("is-target", !home);
    });
    el.addEventListener("dragleave", (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove("is-target"); });
    el.addEventListener("drop", (e) => {
      if (!isSection(e)) return;
      e.preventDefault();
      el.classList.remove("is-target");
      const i = +e.dataTransfer.getData("application/x-pv-section");
      onDrop(i);
    });
  }

  function buildTile(key) {
    const t = document.createElement("section");
    t.className = "bn-tile bn1-ds bn-rise";
    t.addEventListener("animationend", () => t.classList.remove("bn-rise"), { once: true });
    t.dataset.key = key;
    t.innerHTML = `<div class="bn-tile-head">
        <span class="material-symbols-outlined bn-tile-icon" aria-hidden="true">stacks</span>
        <input type="text" class="bn-input bn-input--bare bn1-ds-name" aria-label="Dataset name" spellcheck="false">
        <span class="bn-tile-end"><span class="bn-tile-meta bn1-ds-meta"></span></span>
      </div>
      <div class="bn1-ds-secs"></div>`;
    const name = t.querySelector(".bn1-ds-name");
    name.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); name.blur(); }
      else if (e.key === "Escape") { name.value = t.dataset.key; name.blur(); }
    });
    name.addEventListener("change", () => {
      const was = t.dataset.key;
      const raw = name.value.trim();
      if (!raw) { name.value = was; return; }
      const next = sanitizeName(raw);
      name.value = next; name.title = next;
      if (next === was) return;
      const members = datasets().find((d) => d.key === was);
      S.renaming = next;
      (members ? members.members : []).forEach((i) => {
        const inp = S.cards[i].querySelector(".ms-tissue");
        inp.value = next;
        inp.dispatchEvent(new Event("input", { bubbles: false }));
      });
      regroup();
      S.renaming = null;
    });
    dropTarget(t, (i) => {
      if (keyOf(WIZARD.sections[i]) !== t.dataset.key) setTissue(i, t.dataset.key);
    });
    return t;
  }

  // While a section is being dragged, a dotted place for a new dataset of its own.
  function showNewTile(on) {
    const host = $("multi-section-table");
    let t = host.querySelector(".bn1-ds-new");
    if (!on) { if (t) t.remove(); return; }
    if (t) return;
    t = document.createElement("section");
    t.className = "bn-tile bn-tile--empty bn1-ds bn1-ds-new";
    t.innerHTML = `<span class="material-symbols-outlined" aria-hidden="true">add</span><span class="bn-tile-label">New dataset</span>`;
    host.appendChild(t);
    dropTarget(t, (i) => {
      const taken = new Set(datasets().map((d) => d.key));
      const stem = sanitizeName(WIZARD.sections[i].section_id);
      let name = stem, n = 2;
      while (taken.has(name)) name = `${stem}_${n++}`;
      setTissue(i, name);
    });
  }

  // Move the cards into one tile per dataset. The cards themselves stay, so their
  // inputs and pictures survive, and they travel to the new place.
  function regroup(animate) {
    const host = $("multi-section-table");
    if (!host) return;
    const first = new Map();
    if (animate !== false && !reduced()) S.cards.forEach((c, i) => first.set(i, c.getBoundingClientRect()));
    const ds = datasets();
    const focused = document.activeElement;
    const keep = new Set(ds.map((d) => d.key));
    ds.forEach(({ key, members }) => {
      let t = S.tiles.get(key);
      if (!t) { t = buildTile(key); S.tiles.set(key, t); }
      t.style.setProperty("--n", String(members.length));
      host.appendChild(t);
      const name = t.querySelector(".bn1-ds-name");
      if (name !== focused) { name.value = key; name.title = key; }
      const cells = members.reduce((a, i) => a + ((WIZARD.sections[i].intro || {}).n_cells || 0), 0);
      const meta = t.querySelector(".bn1-ds-meta");
      meta.textContent = members.length > 1 ? `${members.length} · ${BENCH.fmt(cells)}` : "";
      meta.title = members.length > 1 ? `${members.length} sections · ${BENCH.fmt(cells)} cells` : "";
      const holder = t.querySelector(".bn1-ds-secs");
      members.forEach((i) => holder.appendChild(S.cards[i]));
    });
    for (const [key, t] of Array.from(S.tiles.entries())) {
      if (!keep.has(key)) { t.remove(); S.tiles.delete(key); }
    }
    host.dataset.count = String(ds.length);
    // A rename that merged into another tile: the cursor goes with it. Anything else
    // that was moved keeps it: moving an element in the DOM drops focus.
    if (S.renaming && S.tiles.has(S.renaming) && (!focused || !focused.isConnected)) {
      S.tiles.get(S.renaming).querySelector(".bn1-ds-name").focus({ preventScroll: true });
    } else if (focused && focused !== document.activeElement && focused.isConnected) {
      focused.focus({ preventScroll: true });
    }
    if (first.size) {
      S.cards.forEach((c, i) => {
        const a = first.get(i), b = c.getBoundingClientRect();
        if (!a || (Math.abs(a.left - b.left) < 1 && Math.abs(a.top - b.top) < 1)) return;
        c.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: "none" }],
          { duration: 320, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
      });
    }
    paintMultiSum(ds);
  }

  function paintMultiSum(ds) {
    const el = $("bn1-multi-sum");
    if (!el) return;
    const secs = WIZARD.sections || [];
    const cells = secs.reduce((a, s) => a + ((s.intro || {}).n_cells || 0), 0);
    const g = S.genes;
    const nDs = ds.length, nSec = secs.length;
    const parts = [
      `${nDs} dataset${nDs === 1 ? "" : "s"}`,
      `${nSec} sections`,
      `${BENCH.fmt(cells)} cells`,
    ];
    if (g) parts.push(`${BENCH.fmt(g.union)} genes`);
    if (g && g.union !== g.common) parts.push(`${BENCH.fmt(g.common)} in all`);
    el.innerHTML = parts.map((t) => `<span>${BENCH.esc(t)}</span>`).join("");
  }

  // Called by WIZARD._renderGroupingTable with the sections to show. Builds .ms-sid and
  // .ms-tissue, one of each per section; wizard.js wires their edits.
  function renderSections(host, sections) {
    S.thumbs.forEach((t) => t.destroy());
    S.thumbs = [];
    S.tiles.clear();
    host.innerHTML = "";
    host.dataset.size = sections.length <= 4 ? "l" : sections.length <= 12 ? "m" : "s";
    S.cards = sections.map(buildCard);
    if (!host._wired) {
      host._wired = true;
      host.addEventListener("input", (e) => { if (e.target.matches(".ms-tissue")) regroup(); });
    }
    endReading();
    setView("multi");
    regroup(false);
    S.cards.forEach((card, i) => {
      const pic = card.querySelector(".bn1-sec-pic");
      const pts = samplePoints(sections[i]);
      const ring = BENCH.ringPoints(Math.min(pts ? pts.length : 200, 260));
      const dots = BENCH.dots(pic, ring, { pad: 8 });
      if (pts) dots.morph(pts, 820);
      S.thumbs.push(dots);
    });
    const go = $("multi-section-continue");
    if (go && BENCH.usingKeys()) go.focus({ preventScroll: true });
  }

  function setGenes(union, common) { S.genes = { union, common }; }

  // ---- Folder face, from atlasImport.js --------------------------------------------

  function folderShown(n) {
    S.folderN = n || 0;
    if (S.way === "folder" && S.field && !S.reading) {
      S.field.show(wayLayout(), 560);
      S.field.set({ dim: wayDim() });
    }
  }

  // ---- Set-up ----------------------------------------------------------------------

  function init() {
    if (!tray() || S.field) return;
    S.field = createField($("bn1-field"), tray());
    // Pointing at the empty tray wakes it a little.
    tray().addEventListener("pointerenter", () => {
      if (S.way === "upload" && !S.reading) S.field.set({ bright: 0.45 });
    });
    tray().addEventListener("pointerleave", () => {
      if (!S.reading) S.field.set({ bright: 0 });
    });
    renderHelp();
    wireWays();
    wirePath();
    wireDrop();
    new MutationObserver(onUploadStatus).observe($("upload-status"), { attributes: true, attributeFilter: ["class"], childList: true, characterData: true, subtree: true });
    new MutationObserver(() => {
      if ($("wstep-upload").classList.contains("active")) {
        syncResume();
        if (S.field && S.view === "tray" && !S.reading) {
          requestAnimationFrame(() => { S.field.relayout(); S.field.set({ dim: wayDim() }); });
        }
      }
    }).observe($("wstep-upload"), { attributes: true, attributeFilter: ["class"] });
    $("multi-section-continue").addEventListener("click", () => setWizardStep("map"));
    $("bn1-multi-back").addEventListener("click", () => {
      const way = S.way;
      WIZARD.reset();
      setWay(way);
    });
    $("bn1-resume").addEventListener("click", () => setWizardStep("map"));
    S.field.show(wayLayout(), 0);
  }

  window.BENCH_TRAY = {
    init, onReset, reading, phase, dialog, browse, arrive, takeFlight, endReading, showMsg, clearMsg, setView, setWay,
    renderSections, setGenes, folderShown, openPicker, bindSelectChip,
    relayout() { if (S.field) S.field.relayout(); },
    get way() { return S.way; },
  };
})();
