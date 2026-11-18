// PointillViz — post-hoc layers: add an image, cell boundaries or a transcripts
// table to the open dataset, after it was converted.
//
// A "+" joined to each of the three header buttons (#btn-image-add,
// #btn-boundaries-add, #btn-transcripts-add) opens one sheet: a server path,
// Inspect, then the import wizard's own fields for that kind of file
// (wizardFiles.js for images and label masks, wizard.js for transcripts) and
// one action. Every description sits behind a "?" (PARAM_HELP), in the
// wizard's words; status, errors and progress are status lines.
//
// The work is a job on the server (serve.py):
//   GET  /api/datasets/<name>/layers              what it holds, why it cannot take a layer, a job running
//   POST /api/introspect_image | /api/introspect_table | /api/datasets/<name>/inspect_boundaries
//   POST /api/datasets/<name>/attach              -> {job_id}
//   GET  /api/attach/job?id=<job_id>              polled every POLL_MS
//   POST /api/attach/cancel {job_id}              stops a job while its record says `cancellable`
// The sheet may be closed while a job runs: its "+" fills as a ring and a toast
// says how it ended. On "done", VIEWER.refreshLayers() brings the layer in
// without a reload — unless another dataset is open by then: a toast only.
(function () {
  "use strict";

  const POLL_MS = 700;
  const LAYERS = ["image", "boundaries", "transcripts"];

  // ---- words ---------------------------------------------------------------
  // The wizard's (wizardFieldRegistry.js: image-files, cell-boundaries,
  // polygon-files, transcripts; wizardFiles.js and wizard.js for the rows),
  // with what only the import step says left out.
  const HELP = {
    image: "Give the server path of an image, such as a morphology OME-TIFF, an H&E scan or an OME-Zarr, and select Inspect. PointillViz reads TIFF, OME-TIFF and QPTIFF (one file of a multi-file set stands for the set), OME-Zarr, PNG and JPEG. Channel names, pixel size and display windows come from the file when it has them. Inspect reads only the file's metadata.\n\n"
      + "PointillViz converts the file into zoomable tiles, one layer per channel, available in the Image controls of the 2D spatial viewer. The file stays where it is. Scale and Offset place the image over the cells; its pixels are not resampled. Images are shown only in the 2D spatial viewer.",
    boundaries: "Give the server path of a label mask, a SpatialData store or an .h5ad, and select Inspect. A label mask is an image with one channel holding one whole number per cell, 0 for background, as a TIFF, OME-TIFF or OME-Zarr: PointillViz traces each label into an outline. A store's shapes and an .h5ad's polygons are read as they are. A file may hold several kinds, such as cell and nucleus: add one kind at a time.\n\n"
      + "A cell with no label gets no outline. A label with no cell is left out and counted. A label in several pieces keeps its largest piece, and a hole inside a label is covered by the outer outline.\n\n"
      + "In the 2D spatial viewer, each kind can be shown as outlines, fills, or both, and takes the color of its cell. Cell Boundaries are not shown in 3D, embedding, or Expression Landscape views.",
    transcripts: "Give the server path of a separate table in which each row represents one detected transcript, with its spatial x and y position and gene name, and select Inspect. The same gene or cell may occur in many rows; this is not a summary table with one row per cell or gene. Typical examples are Xenium transcripts.parquet, MERSCOPE detected_transcripts.csv, and CosMx *_tx_file.csv.gz. Set Scale if the transcript and cell coordinates use different units.\n\n"
      + "PointillViz recognizes common Xenium, MERSCOPE, CosMx, and generic x, y, and gene column names. The x, y, and QV columns must be numeric; x, y, and gene must be three different columns. QV and Cell id are optional and remain empty when no matching column is found.\n\n"
      + "PointillViz converts every valid table row into a transcript point positioned over the cells. In the Transcripts tab, you can display all molecules, highlight selected genes in different colors, and filter them by minimum QV. Transcripts are shown only in the 2D spatial viewer, not in 3D, embedding, or Expression Landscape views.",
  };
  const REPLACE_NOTE = "\n\nA dataset holds one transcripts table: this one replaces the table it has now.";
  const ROW_HELP = {
    channels: "Which channels to import, by name or number, separated by commas. Empty imports all of them.",
    imgScale: "Cell coordinates per image pixel. 1 means one image pixel is one unit of the cells' coordinates.",
    imgOffset: "Where the image's top-left corner sits, in the cells' coordinates.",
    kind: "What these outlines are. Each kind can be shown on its own in the viewer: cell and nucleus, or any name you type.",
    link: "How a label finds its cell. A column: an .obs column holding each cell's label id. Cell position: the label under each cell's coordinates. Row order: the first label is the first cell, and so on; there must be exactly as many labels as cells. Obs rows: an .h5ad's outlines, one per cell row, which needs that .h5ad to be the one this dataset was made from. The percent is how many of the sampled cells this option puts on the right label.",
    maskScale: "Cell coordinates per mask pixel. 1 means one mask pixel is one unit of the cells' coordinates.",
    maskOffset: "Where the mask's top-left corner sits, in the cells' coordinates.",
    shapeScale: "Cell coordinates per unit of the outlines' own coordinates. 1 means the outlines already use the cells' coordinates.",
    shapeOffset: "Added to the outlines' coordinates after Scale, in the cells' coordinates.",
    storeKeep: "Left as Inspect proposed them, or empty, Scale and Offset keep the store's own placement of these outlines, a turn or a shear included.",
    txScale: "Multiplies the table's x and y into the cells' coordinates. 1 keeps them as they are.",
  };

  const KINDS = {
    image: {
      icon: "image", title: "Add an image", action: "Add image", about: "adding an image",
      placeholder: "/mnt/…/morphology.ome.tif", pathLabel: "Server path of an image file",
      busy: "An image is", running: "Adding an image",
    },
    boundaries: {
      icon: "shape_line", title: "Add cell boundaries", action: "Add boundaries", about: "adding cell boundaries",
      placeholder: "/mnt/…/cell_masks.ome.tif", pathLabel: "Server path of a label mask, a SpatialData store or an .h5ad",
      busy: "Cell boundaries are", running: "Adding cell boundaries",
    },
    transcripts: {
      icon: "grain", title: "Add transcripts", action: "Add transcripts", about: "adding transcripts",
      placeholder: "/mnt/…/transcripts.parquet", pathLabel: "Server path of the transcripts table",
      busy: "Transcripts are", running: "Adding transcripts",
    },
  };

  // The three refusals, in the server's words and order; the
  // server's own sentence replaces this one as soon as /layers answers.
  function localRefusal(meta) {
    if (!meta) return "";
    if (meta.atlas) {
      return "This dataset is an atlas: each section has its own coordinate frame, and a layer has one. Add layers to a single-section dataset.";
    }
    const mode = meta.spatial && meta.spatial.mode;
    if (mode !== "2d") {
      return `PointillViz shows images, cell boundaries and transcripts only in the 2D spatial viewer, and this dataset is ${mode === "3d" ? "3D" : "not spatial"}.`;
    }
    const nLev = (meta.section_levels || []).length, nSec = (meta.sections || []).length;
    if (nLev > 1 && nSec > 1) {
      return `This dataset lays out ${nSec} sections side by side, while a layer has one coordinate frame. Import one section at a time to add layers.`;
    }
    return "";
  }

  const TX_TABLE_RE = /\.(parquet|csv|csv\.gz)$/i;
  // Arrow type names the builder can read as a coordinate / QV (wizard.js).
  const TX_NUMERIC_RE = /^(dictionary<)?(u?int(8|16|32|64)|halffloat|float|double|decimal)/;
  const TX_ROLES = [["x", "x column"], ["y", "y column"], ["gene", "Gene column"],
                    ["qv", "Quality (QV) column"], ["cell_id", "Cell id column"]];
  const TX_ROLE_LABELS = { x: "x", y: "y", gene: "gene", qv: "quality (QV)" };
  const TX_VENDORS = { xenium: "Xenium", merscope: "MERSCOPE", cosmx: "CosMx" };
  const FLAVORS = { "ome-tiff": "OME-TIFF", "ome-zarr": "OME-Zarr", qptiff: "QPTIFF", imagej: "TIFF", tiff: "TIFF",
                    png: "PNG", jpg: "JPEG", jpeg: "JPEG" };

  // ---- small helpers ---------------------------------------------------------
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const num = (n) => (typeof fmtNum === "function" ? fmtNum(Number(n)) : Number(n).toLocaleString());
  const bytes = (b) => (typeof fmtBytes === "function" ? fmtBytes(Number(b) || 0) : `${b} B`);
  const sig = (v, n) => String(Number(Number(v).toPrecision(n)));
  const base = (p) => String(p || "").replace(/\/+$/, "").split("/").filter(Boolean).pop() || String(p || "");
  // Whole percents, as the wizard writes them, but never "100%" for a share
  // that is not all of them.
  const pct = (v) => {
    const p = 100 * v;
    return p > 99 && p < 100 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`;
  };
  const help = (about, text, id) => {
    const H = globalThis.PARAM_HELP;
    return H ? H.html(about, text, id ? { id } : undefined) : "";
  };
  // apiJSON / apiGET put the route and the status before the server's sentence.
  const plain = (e) => (e && e.payload && e.payload.error) ? String(e.payload.error)
    : String((e && e.message) || e).replace(/^.*?HTTP \d+:\s*/, "");
  const sentence = (w) => {
    const s = String(w || "").trim();
    return s ? s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? "" : ".") : "";
  };
  const finite = (v) => String(v).trim() !== "" && Number.isFinite(Number(v));
  // A kind is a folder name: the server's rule (boundaryattach._normal_kind).
  const normKind = (k) => String(k || "").toLowerCase().replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  const viewer = () => (typeof VIEWER !== "undefined" ? VIEWER : null);

  function say(msg, variant) {
    if (typeof toast === "function") { try { toast(msg, variant); return; } catch (_) {} }
    const V = viewer();
    if (V && typeof V.toast === "function") V.toast(msg, variant === "err" ? "err" : variant === "warn" ? "warn" : "ok", 4000);
  }

  // One image's (or label mask's) line, as the wizard writes it.
  function rasterSummary(info, extra) {
    const px = info.pixel_size_um ? ` · ${sig(info.pixel_size_um, 4)} µm/px` : "";
    const flavor = FLAVORS[info.flavor] || String(info.flavor || "").toUpperCase();
    const file = base(info.path) + (info.label_image ? `/labels/${info.label_image}` : "");
    const size = info.width && info.height ? ` · ${num(info.width)} × ${num(info.height)} px` : "";
    return `${file}${flavor ? ` · ${flavor}` : ""}${size}${info.dtype ? ` · ${info.dtype}` : ""}${extra}${px}`;
  }

  function sourceSummary(s) {
    const what = s.type === "mask" ? "labels" : "outlines";
    const n = s.n_labels != null ? ` · ${s.n_labels_exact === false ? "about " : ""}${num(s.n_labels)} ${what}` : "";
    if (s.type === "mask") return rasterSummary(s, n);
    // The element inside the file, as the server names it: shapes/<name> of a
    // store, uns/polygons/<kind> of an .h5ad.
    const inner = s.name || (s.type === "shapes" ? `shapes/${s.shapes || ""}` : `uns/polygons/${s.h5ad_kind || ""}`);
    return `${base(s.path)}/${inner}${n}`;
  }

  // ---- the module --------------------------------------------------------------
  const LAYER_ATTACH = {
    POLL_MS,
    RETRY_MS: 2000,         // between polls the server did not answer
    MAX_FAILS: 15,          // unanswered polls before the job is given up as lost
    RECOVER_MS: 10000,      // a lost job: /layers asked again this often...
    RECOVER_TRIES: 30,      // ...this many times, to pick it up if it still runs
    dataset: null,          // name of the dataset the header follows
    title: "",
    info: null,             // GET /layers for `dataset`, once it answered
    refusal: "",            // why `dataset` cannot take a layer ("" = it can)
    jobs: new Map(),        // job_id -> job
    forms: {},              // layer -> what the sheet holds for it, for `dataset`
    openState: null,        // { layer, dataset, opener } while the sheet is open
    _el: null,
    _layersSeq: 0,

    // ---- the header --------------------------------------------------------
    // Called by VIEWER.open() once the dataset's buttons are wired.
    onDatasetOpen(meta) {
      const name = (meta && meta.name) || null;
      if (this.openState && this.openState.dataset !== name) this.close();
      if (name !== this.dataset) this.forms = {};
      this.dataset = name;
      this.title = (meta && (meta.title || meta.name)) || "";
      this.info = null;
      this.refusal = localRefusal(meta);
      this.syncHeader();
      this.loadLayers();
    },

    // What the server says about the dataset: its refusal (authoritative), the
    // images / kinds / transcripts it holds, and a job adding a layer to it.
    async loadLayers() {
      const name = this.dataset;
      if (!name) return null;
      const seq = ++this._layersSeq;
      let info;
      try { info = await apiGET(`/api/datasets/${encodeURIComponent(name)}/layers`); }
      catch (e) { return null; }       // an older server: the header keeps the local refusal
      if (seq !== this._layersSeq || name !== this.dataset || !info) return null;
      this.info = info;
      if (info.refusal !== undefined) this.refusal = info.refusal || "";
      const b = info.busy;
      if (b && b.job_id) {
        const j = this.jobs.get(b.job_id);
        if (!j) this._track(b.job_id, { dataset: name, layer: b.layer || null });
        // Given up after polls that went unanswered, yet still holding the
        // dataset: it runs, so it is polled again (the "+" shows it, Add waits).
        else if (j.ended && j.lost) this._resume(j, b);
      }
      this.syncHeader();
      if (this.openState) this.render();
      return info;
    },

    // The "+" of each layer: enabled, refused (the reason behind its "?"), or a
    // ring showing the job adding that layer to this dataset.
    syncHeader() {
      const name = this.dataset;
      const job = name ? this._running(name) : null;
      for (const layer of LAYERS) {
        const add = typeof document !== "undefined" ? document.getElementById(`btn-${layer}-add`) : null;
        if (!add) continue;
        if (!add._latWired) {
          add._latWired = true;
          add.addEventListener("click", () => this.open(layer, add));
        }
        const K = KINDS[layer];
        const mine = job && job.layer === layer ? job : null;
        const refusal = name ? this.refusal : "";
        add.disabled = !name || !!refusal;
        add.classList.toggle("is-busy", !!mine);
        add.style.setProperty("--lat-pct", String(mine ? Math.round(mine.pct || 0) : 0));
        if (mine) add.setAttribute("aria-busy", "true"); else add.removeAttribute("aria-busy");
        add.title = refusal || (mine
          ? (mine.status === "queued" ? `${K.running}: waiting for another layer to finish`
            : `${K.running}… ${Math.round(mine.pct || 0)}%`)
          : K.title);
        const why = document.querySelector(`.lat-why[data-layer="${layer}"]`);
        if (why) {
          why.hidden = !refusal;
          if (globalThis.PARAM_HELP) globalThis.PARAM_HELP.set(why, refusal);
          else why.setAttribute("data-help", refusal);
        }
      }
    },

    // ---- the sheet -------------------------------------------------------------
    isOpen() { return !!this.openState; },

    open(layer, opener) {
      if (!KINDS[layer] || !this.dataset || this.refusal) return false;
      const el = this._ensure();
      if (!el) return false;
      if (this.openState && this.openState.layer !== layer) this.close({ keepFocus: true });
      this.openState = { layer, dataset: this.dataset, opener: opener || document.getElementById(`btn-${layer}-add`) };
      const f = this._form(layer);
      el.querySelector(".lat-path").value = f.path || "";
      this.render();
      if (typeof showModal === "function") showModal(el.id, true);
      else el.style.display = "";
      const first = f.img || f.bnd || f.tx ? el.querySelector(".lat-go:not(:disabled)") : null;
      (first || el.querySelector(".lat-path")).focus();
      this.loadLayers();
      return true;
    },

    close(opts) {
      const el = this._el, st = this.openState;
      if (!el || !st) return false;
      this.openState = null;
      if (globalThis.PARAM_HELP) globalThis.PARAM_HELP.close();
      if (typeof showModal === "function") showModal(el.id, false);
      else el.style.display = "none";
      // A finished job's notes have been read once the sheet that showed them closes.
      const f = this.forms[st.layer];
      if (f && f.doneJob && f.doneShown) f.doneJob = null;
      const o = st.opener;
      if (!(opts && opts.keepFocus) && o && o.isConnected && !o.disabled) o.focus();
      return true;
    },

    _form(layer) {
      let f = this.forms[layer];
      if (!f || f.dataset !== this.dataset) {
        f = this.forms[layer] = { dataset: this.dataset, layer, path: "", inspected: "", status: "", cls: "",
                                  seq: 0, inspecting: false, submitting: false, img: null, bnd: null, tx: null,
                                  jobId: null, doneJob: null, doneShown: false, finishing: false };
      }
      return f;
    },

    _ensure() {
      if (this._el && this._el.isConnected) return this._el;
      if (typeof document === "undefined" || !document.body) return null;
      const m = document.createElement("div");
      m.id = "layer-attach-modal";
      m.className = "modal lat-modal";
      m.style.display = "none";
      m.innerHTML = `
        <div class="modal-backdrop"></div>
        <div class="modal-dialog lat-sheet" role="dialog" aria-modal="true" aria-labelledby="lat-title" tabindex="-1">
          <div class="bn-sheet-head">
            <span class="material-symbols-outlined bn-tile-icon lat-icon" aria-hidden="true"></span>
            <span class="bn-sheet-title" id="lat-title"></span>
            <span class="bn-tile-end"><span class="lat-head-help"></span><button type="button" class="bn-iconbtn lat-close" aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button></span>
          </div>
          <div class="bn-sheet-body">
            <div class="tx-source">
              <input type="text" class="input lat-path" spellcheck="false" autocomplete="off">
              <button type="button" class="bn-btn lat-inspect">Inspect</button>
            </div>
            <div class="status tx-status lat-status" role="status" aria-live="polite"></div>
            <datalist id="lat-kinds"><option value="cell"></option><option value="nucleus"></option></datalist>
            <div class="lat-rows"></div>
            <div class="lat-run" hidden>
              <p class="lat-run-head"><span class="lat-run-msg"></span><span class="lat-run-pct"></span></p>
              <div class="lat-bar" role="progressbar" aria-label="Progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i></i></div>
              <ul class="lat-run-warn" aria-label="Warnings"></ul>
            </div>
          </div>
          <div class="bn-sheet-foot">
            <span class="lat-foot-note"></span>
            <button type="button" class="bn-btn bn-btn--ghost lat-cancel" hidden>Cancel</button>
            <button type="button" class="bn-btn bn-btn--go lat-go" disabled></button>
          </div>
        </div>`;
      document.body.appendChild(m);
      this._el = m;
      m.querySelector(".lat-close").addEventListener("click", () => this.close());
      m.querySelector(".modal-backdrop").addEventListener("click", () => this.close());
      m.querySelector(".lat-inspect").addEventListener("click", () => this.inspect());
      m.querySelector(".lat-go").addEventListener("click", () => this._primary());
      m.querySelector(".lat-cancel").addEventListener("click", () => this.cancel());
      const path = m.querySelector(".lat-path");
      path.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); this.inspect(); } });
      path.addEventListener("input", () => {
        const f = this.openState && this._form(this.openState.layer);
        if (f) { f.path = path.value; path.removeAttribute("aria-invalid"); }
      });
      const rows = m.querySelector(".lat-rows");
      rows.addEventListener("input", (e) => this._onField(e.target, false));
      rows.addEventListener("change", (e) => this._onField(e.target, true));
      rows.addEventListener("click", (e) => {
        const b = e.target.closest && e.target.closest("button[data-act]");
        if (b && !b.disabled) this._onAct(b.dataset.act, b);
      });
      // Every key stays in the sheet: the viewer's shortcuts (T, F, S, P, L, C,
      // and Escape, which would leave for Home) must not act on the page under
      // it. Escape closes the sheet; Tab keeps to it. The dialog takes focus
      // itself (tabindex -1), so a click on its text keeps the keys here
      // instead of handing them to <body>.
      m.addEventListener("keydown", (e) => {
        e.stopPropagation();
        if (e.key === "Escape") { e.preventDefault(); this.close(); return; }
        if (e.key === "Tab") this._trapTab(e);
      });
      return m;
    },

    _trapTab(e) {
      const dlg = this._el && this._el.querySelector(".lat-sheet");
      if (!dlg) return;
      const items = Array.from(dlg.querySelectorAll("button, input, select, textarea, [tabindex]"))
        .filter(x => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length);
      if (!items.length) return;
      const first = items[0], last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    },

    // ---- rendering ---------------------------------------------------------------
    _hasTranscripts() {
      if (this.info && this.info.name === this.dataset) return !!this.info.transcripts;
      const V = viewer();
      return !!(V && V.meta && V.meta.name === this.dataset && V.meta.transcripts);
    },

    // A job adding a layer to `name` that has not ended, or null.
    _running(name) {
      for (const j of this.jobs.values()) if (j.dataset === name && !j.ended) return j;
      return null;
    },

    // Why nothing can be added right now ("" when it can): a job (or a rename)
    // holds the dataset.
    _blocked(layer) {
      const j = this._running(this.dataset);
      if (j) return j.layer === layer ? "" : `${(KINDS[j.layer] || KINDS.image).busy} being added to this dataset. Another layer can be added once it is in.`;
      const b = this.info && this.info.busy;
      if (b && !b.job_id) return sentence(b.reason || "This dataset is busy. Try again in a moment.");
      return "";
    },

    render() {
      const st = this.openState, el = this._el;
      if (!st || !el) return;
      const f = this._form(st.layer), K = KINDS[st.layer];
      const running = this._running(this.dataset);
      // A job found running (after a reload, or started from another tab) is
      // this sheet's job when it adds this layer.
      const mine = f.jobId ? this.jobs.get(f.jobId) : null;
      if (running && running.layer === st.layer && f.jobId !== running.id && (!mine || mine.ended)) {
        f.jobId = running.id; f.doneJob = null;
      }
      const job = f.jobId ? this.jobs.get(f.jobId) : null;
      // A finished job keeps its own title: once a first table is in, the
      // dataset "has transcripts", but what was done was an Add.
      const replace = st.layer === "transcripts"
        && (f.doneJob && !f.jobId ? !!f.doneJob.replace : this._hasTranscripts());
      const blocked = this._blocked(st.layer);
      const dis = running || f.submitting ? " disabled" : "";

      el.querySelector(".lat-icon").textContent = K.icon;
      el.querySelector("#lat-title").textContent = replace ? "Replace transcripts" : K.title;
      el.querySelector(".lat-head-help").innerHTML = help(replace ? "replacing transcripts" : K.about,
        HELP[st.layer] + (replace ? REPLACE_NOTE : ""), "lat-help-head");
      const path = el.querySelector(".lat-path");
      path.placeholder = K.placeholder;
      path.setAttribute("aria-label", K.pathLabel);
      path.disabled = !!dis;
      el.querySelector(".lat-inspect").disabled = !!dis || f.inspecting;

      const status = el.querySelector(".lat-status");
      const msg = f.status || (blocked && !job ? blocked : "");
      status.className = "status tx-status lat-status" + (f.status && f.cls ? ` ${f.cls}` : "");
      status.textContent = msg;

      // The rows are rebuilt: whoever was typing or choosing in one stays there.
      const rows = el.querySelector(".lat-rows");
      const act = document.activeElement;
      const keep = act && rows.contains(act) && act.dataset && act.dataset.k
        ? { k: act.dataset.k, i: act.dataset.i || "", role: act.dataset.role || "",
            pos: typeof act.selectionStart === "number" ? act.selectionStart : null } : null;
      rows.innerHTML = st.layer === "image" ? this._imageHtml(f, dis)
        : st.layer === "boundaries" ? this._boundsHtml(f, dis) : this._txHtml(f, dis);
      if (keep) {
        const sel = `[data-k="${keep.k}"]${keep.i !== "" ? `[data-i="${keep.i}"]` : ""}${keep.role ? `[data-role="${keep.role}"]` : ""}`;
        const again = rows.querySelector(sel);
        if (again && !again.disabled) {
          again.focus();
          if (keep.pos != null) { try { again.setSelectionRange(keep.pos, keep.pos); } catch (_) {} }
        }
      }
      el.querySelector(".lat-foot-note").textContent = this.title;
      el.querySelector(".lat-foot-note").title = this.title;
      this._renderRun();
    },

    // The job of this sheet (running, failed, or done with warnings to read),
    // and the action button, which follows it.
    _renderRun() {
      const st = this.openState, el = this._el;
      if (!st || !el) return;
      const f = this._form(st.layer), K = KINDS[st.layer];
      const job = f.jobId ? this.jobs.get(f.jobId) : f.doneJob;
      const box = el.querySelector(".lat-run");
      box.hidden = !job;
      if (job) {
        // A cancel ends a job as an error does, but it is no alarm.
        const cancelled = job.ended && job.status === "error" && !!job.cancelled;
        const failed = job.ended && job.status === "error" && !job.cancelled;
        const done = job.ended && job.status === "done";
        if (done) f.doneShown = true;
        box.classList.toggle("is-error", failed);
        box.classList.toggle("is-cancelled", cancelled);
        const p = done ? 100 : Math.max(0, Math.min(100, Math.round(job.pct || 0)));
        box.querySelector(".lat-run-msg").textContent = done
          ? (job.result && job.result.summary ? `Added: ${job.result.summary}.` : "Added.")
          : (failed || cancelled) ? (sentence(job.error) || (cancelled ? "Cancelled." : "Stopped."))
          : job.cancelling ? "Cancelling…"
          : job.status === "queued" ? (sentence(job.msg) || "Waiting for another layer to finish.")
          : (sentence(job.msg) || "Starting…");
        box.querySelector(".lat-run-pct").textContent = failed || cancelled ? "" : `${p}%`;
        box.querySelector(".lat-bar > i").style.width = `${failed ? 100 : p}%`;
        box.querySelector(".lat-bar").setAttribute("aria-valuenow", String(p));
        box.querySelector(".lat-run-warn").innerHTML = (job.warnings || [])
          .map(w => `<li>${esc(sentence(w))}</li>`).join("");
      }
      // Cancel: there while this sheet's job runs, usable while the server can
      // still stop it (not once the layer is being written into the dataset).
      const cancel = el.querySelector(".lat-cancel");
      const live = job && !job.ended ? job : null;
      cancel.hidden = !live;
      cancel.disabled = !live || !live.cancellable || !!live.cancelling;
      cancel.title = live && !live.cancellable && !live.cancelling && live.status === "running"
        ? "The layer is being written into the dataset: it can no longer be stopped." : "";
      const go = el.querySelector(".lat-go");
      const replace = st.layer === "transcripts" && this._hasTranscripts();
      const running = job && !job.ended;
      const finished = !!(f.doneJob && !f.jobId);
      go.textContent = finished ? "Done" : running ? `${K.running}…` : (replace ? "Replace transcripts" : K.action);
      go.disabled = !finished && (running || f.submitting || f.inspecting || f.finishing || !!this._blocked(st.layer)
        || !!this._running(this.dataset) || !(f.img || f.bnd || f.tx) || !!this.refusal);
    },

    // ---- image ---------------------------------------------------------------
    _imageHtml(f, dis) {
      const r = f.img;
      if (!r) return "";
      const info = r.info;
      const chs = info.channels || [];
      const names = chs.map(c => c.name || `#${c.index}`);
      const nCh = info.kind === "brightfield" ? "colour" : `${chs.length} channel${chs.length === 1 ? "" : "s"}`;
      const list = names.length ? `\nThis image has: ${names.join(", ")}.` : "";
      const one = info.kind === "brightfield" || chs.length < 2;
      const notes = (info.notes || []).map(n => `<p>${esc(sentence(n))}</p>`).join("");
      return `<div class="tx-mapping lat-row" data-row="image">
        <p class="tx-summary">${esc(rasterSummary(info, ` · ${nCh}`))}</p>
        <div class="tx-cols">
          <label>Name <input type="text" class="input" data-k="name" value="${esc(r.name)}" spellcheck="false"${dis}></label>
          <label>Channels${one ? "" : help("Channels", ROW_HELP.channels + list, "lat-help-channels")}
            <input type="text" class="input" data-k="channels" value="${esc(r.channels)}" placeholder="All" spellcheck="false"${one || dis ? " disabled" : ""}></label>
          <label>Scale${help("Scale", ROW_HELP.imgScale, "lat-help-iscale")} <input type="number" class="input" data-k="scale" min="0" step="any" value="${esc(r.scale)}"${dis}></label>
          <label>Offset x${help("Offset", ROW_HELP.imgOffset, "lat-help-ioffset")} <input type="number" class="input" data-k="ox" step="any" value="${esc(r.ox)}"${dis}></label>
          <label>Offset y <input type="number" class="input" data-k="oy" step="any" value="${esc(r.oy)}"${dis}></label>
        </div>
        <div class="tx-hints">${notes}${this._scaleHint(info, r.scale, dis, "")}</div>
      </div>`;
    },

    // "Use scale X" when the file suggests one (wizardFiles.js _hintHtml).
    _scaleHint(info, scale, dis, i) {
      const s = info.suggested_scale;
      if (s == null || s === 1 || Number(scale) === s) return "";
      const why = info.pixel_size_um && s === info.pixel_size_um
        ? `The file's pixels are ${s} µm, and the cells fit the file at that scale.`
        : info.ratio != null ? `The cells span ${sig(info.ratio, 2)}× this file's size. They may use other units.`
        : "The cells may use other units than this file.";
      return `<p class="tx-scale-hint">${esc(why)} <button type="button" class="bn-btn bn-btn--sm" data-act="use-scale"${i !== "" ? ` data-i="${i}"` : ""}${dis}>Use scale ${esc(String(s))}</button></p>`;
    },

    _imageNames() {
      const out = new Set();
      for (const im of (this.info && this.info.images) || []) {
        if (im && im.id != null) out.add(String(im.id).toLowerCase());
        if (im && im.label != null) out.add(String(im.label).toLowerCase());
      }
      const IT = typeof window !== "undefined" ? window.PVImageTiles : null;
      if (IT && IT.datasetName === this.dataset) {
        for (const g of IT.groups || []) { out.add(String(g.id).toLowerCase()); out.add(String(g.label || "").toLowerCase()); }
      }
      out.delete("");
      return out;
    },

    _uniqueName(baseName) {
      const taken = this._imageNames();
      let name = baseName || "Image", k = 2;
      while (taken.has(name.toLowerCase())) name = `${baseName} ${k++}`;
      return name;
    },

    // ---- boundaries ------------------------------------------------------------
    _kindsTaken(f) {
      const out = new Set((f && f.bnd && f.bnd.kinds_taken) || []);
      for (const k of (this.info && this.info.polygon_kinds) || []) out.add(k);
      const V = viewer();
      if (V && V.meta && V.meta.name === this.dataset) for (const k of V._boundaryKindNames?.() || []) out.add(k);
      return out;
    },

    // A kind the dataset does not have yet: the guess, else cell or nucleus.
    _freeKind(guess, taken) {
      if (guess && !taken.has(guess)) return guess;
      for (const k of ["cell", "nucleus"]) if (!taken.has(k)) return k;
      return guess || "cell";
    },

    // How the sample fits, in the wizard's words for a mask; outlines are
    // counted the same way (backend/boundaryattach.py), but an .h5ad's agree is
    // already "inside their own outline" of every sampled cell.
    _alignment(r) {
      const a = r.info.alignment, type = r.info.type;
      if (!a || !a.n_cells || r.stale) return "";
      if (type === "h5ad") {
        return a.agree != null ? `Of the ${num(a.n_cells)} sampled cells, ${pct(a.agree)} fall inside their own outline.` : "";
      }
      const on = type === "mask" ? "on a label" : "inside an outline";
      if (a.agree != null) {
        return `Of the ${num(a.n_on_label)} sampled cells ${on}, ${pct(a.agree)} are ${type === "mask" ? "on their own" : "inside their own"}.`;
      }
      if (a.on_label != null && String(r.link) === "position") {
        return `Of the ${num(a.n_cells)} sampled cells, ${pct(a.on_label)} fall ${type === "mask" ? "on a label" : "inside an outline"}.`;
      }
      return "";
    },

    _boundsHtml(f, dis) {
      const b = f.bnd;
      if (!b) return "";
      const multi = b.rows.length > 1;
      const reason = b.source_table && b.source_table.reason ? `\n\n${sentence(b.source_table.reason)}` : "";
      const taken = this._kindsTaken(f);
      return b.rows.map((r, i) => {
        const info = r.info, chosen = i === b.chosen;
        const summary = esc(sourceSummary(info));
        // A source whose kind the dataset has already: said, so the choice of
        // the other one is not a mystery.
        const has = info.kind_guess && taken.has(normKind(info.kind_guess))
          ? `<span class="lat-src-taken">in this dataset</span>` : "";
        const head = multi
          ? `<label class="lat-src-head"><input type="radio" class="lat-src-radio" name="lat-src" data-k="choose" data-i="${i}"${chosen ? " checked" : ""}${dis}><span class="tx-summary">${summary}</span>${has}</label>`
          : `<div class="lat-src-head"><p class="tx-summary">${summary}</p>${has}</div>`;
        if (!chosen) return `<div class="tx-mapping lat-src" data-i="${i}">${head}</div>`;
        const mask = info.type === "mask";
        const opts = [...(r.link ? [] : [{ value: "", label: "— choose —" }]),
                      ...(info.link_options || []).map(o => ({ value: o.value, label: `${o.label}${o.agree == null ? "" : ` (${pct(o.agree)})`}` }))];
        const sel = opts.map(o => `<option value="${esc(o.value)}"${o.value === r.link ? " selected" : ""}>${esc(o.label)}</option>`).join("");
        const fit = info.fitted && !r.stale && (Number(r.scale) !== 1 || r.offset.some(v => Number(v) !== 0))
          ? `<p>Scale and offset were fitted from the cells this link matches.</p>` : "";
        const al = this._alignment(r);
        const notes = (info.warnings || []).map(w => `<p>${esc(sentence(w))}</p>`).join("");
        return `<div class="tx-mapping lat-src is-chosen" data-i="${i}">
          ${head}
          <div class="tx-cols">
            <label>Kind${help("Kind", ROW_HELP.kind, "lat-help-kind")} <input type="text" class="input" data-k="kind" data-i="${i}" list="lat-kinds" value="${esc(r.kind)}" spellcheck="false"${dis}></label>
            <label>Link cells by${help("Link cells by", ROW_HELP.link + reason, "lat-help-link")}
              <select class="input" data-k="link" data-i="${i}"${dis}>${sel}</select></label>
            <label>Scale${help("Scale", mask ? ROW_HELP.maskScale : ROW_HELP.shapeScale + (info.type === "shapes" ? `\n${ROW_HELP.storeKeep}` : ""), "lat-help-bscale")} <input type="number" class="input" data-k="scale" data-i="${i}" min="0" step="any" value="${esc(r.scale)}"${dis}></label>
            <label>Offset x${help("Offset", mask ? ROW_HELP.maskOffset : ROW_HELP.shapeOffset + (info.type === "shapes" ? `\n${ROW_HELP.storeKeep}` : ""), "lat-help-boffset")} <input type="number" class="input" data-k="ox" data-i="${i}" step="any" value="${esc(r.offset[0])}"${dis}></label>
            <label>Offset y <input type="number" class="input" data-k="oy" data-i="${i}" step="any" value="${esc(r.offset[1])}"${dis}></label>
          </div>
          <div class="tx-hints">${r.error ? `<p class="err">${esc(r.error)}</p>` : ""}${r.checking ? "<p>Checking…</p>" : ""}${al ? `<p class="lat-align">${esc(al)}</p>` : ""}${r.stale ? "<p>Changed. Check to see how it fits.</p>" : ""}${fit}${notes}${this._scaleHint(info, r.scale, dis, i)}</div>
          <div class="tx-actions"><button type="button" class="bn-btn bn-btn--sm" data-act="check" data-i="${i}"${r.checking || dis ? " disabled" : ""}>Check</button></div>
        </div>`;
      }).join("");
    },

    // Ask again how this source fits, with the row's own link, scale and offset.
    // Only the latest question of a row may answer (wizardFiles.js recheck).
    async recheck(i) {
      const st = this.openState;
      if (!st || st.layer !== "boundaries") return;
      const f = this._form("boundaries"), b = f.bnd, r = b && b.rows[i];
      if (!r) return;
      const seq = r.seq = (r.seq || 0) + 1;
      const src = r.info;
      const body = { path: src.path || b.path };
      const place = this._placement(r);
      if (place) { body.scale = place.scale; body.offset = place.offset; }
      if (r.link) body.link = r.link;
      for (const k of ["label_image", "shapes", "h5ad_kind"]) if (src[k]) body[k] = src[k];
      r.checking = true;
      this.render();
      try {
        const reply = await apiJSON(`/api/datasets/${encodeURIComponent(f.dataset)}/inspect_boundaries`, body);
        if (seq !== r.seq || this.forms.boundaries !== f) return;
        const same = (reply.sources || []).find(s => s.type === src.type && (s.label_image || null) === (src.label_image || null)
          && (s.shapes || null) === (src.shapes || null) && (s.h5ad_kind || null) === (src.h5ad_kind || null));
        r.info = same || (reply.sources || [])[0] || r.info;
        if (Array.isArray(reply.kinds_taken)) b.kinds_taken = reply.kinds_taken;
        if (reply.source_table) b.source_table = reply.source_table;
        r.stale = false;
        r.error = "";
      } catch (e) {
        if (seq !== r.seq || this.forms.boundaries !== f) return;
        r.error = plain(e);
      }
      r.checking = false;
      this.render();
    },

    // ---- transcripts -------------------------------------------------------------
    _txHtml(f, dis) {
      const t = f.tx;
      if (!t) return "";
      const info = t.info;
      const cols = (info.columns || []).map(c => ({ value: c.name, label: `${c.name}  (${c.type})` }));
      const selects = TX_ROLES.map(([role, label]) => {
        const optional = role === "qv" || role === "cell_id";
        const opts = [{ value: "", label: optional ? "— none —" : "— pick a column —" }, ...cols];
        const html = opts.map(o => `<option value="${esc(o.value)}"${o.value === (t.cols[role] || "") ? " selected" : ""}>${esc(o.label)}</option>`).join("");
        return `<label>${label} <select class="input" data-k="col" data-role="${role}"${dis}>${html}</select></label>`;
      }).join("");
      const notes = t.notes.map(w => `<p>${esc(sentence(w))}</p>`).join("");
      const hint = t.use != null && Number(t.scale) !== t.use
        ? `<p class="tx-scale-hint">${esc(t.useWhy)} <button type="button" class="bn-btn bn-btn--sm" data-act="use-scale"${dis}>Use scale ${esc(String(t.use))}</button></p>` : "";
      return `<div class="tx-mapping lat-row" data-row="transcripts">
        <p class="tx-summary">${esc(t.summary)}</p>
        <div class="tx-cols">
          ${selects}
          <label>Scale${help("Scale", ROW_HELP.txScale, "lat-help-tscale")} <input type="number" class="input" data-k="scale" min="0" step="any" value="${esc(t.scale)}"${dis}></label>
        </div>
        <div class="tx-hints">${notes}${hint}</div>
      </div>`;
    },

    // The inspector's notes, plus one line with a one-click scale whenever the
    // spans disagree (wizard.js fillTranscriptsMapping, word for word).
    _txState(info, path) {
      const rows = info.n_rows_exact ? num(info.n_rows) : `~${num(info.n_rows)}`;
      const vendor = TX_VENDORS[info.vendor] ? ` · ${TX_VENDORS[info.vendor]} columns` : "";
      const summary = `${base(info.path || path)} · ${String(info.format || "").toUpperCase()} · ${rows} rows · `
        + `${(info.columns || []).length} columns${vendor} · ${bytes(info.size_bytes || 0)}`;
      const sug = info.suggested || {};
      const names = new Set((info.columns || []).map(c => c.name));
      const cols = {};
      for (const [role] of TX_ROLES) cols[role] = sug[role] && names.has(sug[role]) ? sug[role] : "";
      const s = info.suggested_scale, r = info.ratio;
      const units = s != null && s !== 1;
      const use = units ? s : (r != null && (r < 0.9 || r > 1.1) ? r : null);
      const notes = (info.warnings || []).filter(w => !(use != null && /the cells' extent/.test(w)));
      let useWhy = "";
      if (use != null) {
        const share = 100 / use;
        useWhy = use > 1
          ? `The table spans about ${share >= 1 ? Math.round(share) : sig(share, 2)}% of the cells’ coordinate range. Its coordinates may use different units.${units ? "" : " It may also be a crop; in that case keep Scale at 1."}`
          : `The table spans ${sig(1 / use, 2)}× the cells’ coordinate range. This may indicate a crop or different units: keep Scale at 1 for a crop, or apply the suggested conversion.`;
      }
      return { info, path, summary, cols, scale: "1", notes, use: use != null ? Number(sig(use, 4)) : null, useWhy };
    },

    // ---- edits -------------------------------------------------------------------
    _onField(el, committed) {
      const st = this.openState;
      if (!st || !el || !el.dataset || !el.dataset.k) return;
      const f = this._form(st.layer), k = el.dataset.k;
      el.removeAttribute("aria-invalid");
      if (f.cls === "err" && f.status) { f.status = ""; f.cls = ""; this._syncStatus(f); }
      if (st.layer === "image" && f.img) {
        if (k in { name: 1, channels: 1, scale: 1, ox: 1, oy: 1 }) f.img[k] = el.value;
        if (k === "scale" && committed) this.render();
        return;
      }
      if (st.layer === "transcripts" && f.tx) {
        if (k === "col") f.tx.cols[el.dataset.role] = el.value;
        else if (k === "scale") { f.tx.scale = el.value; if (committed) this.render(); }
        return;
      }
      if (st.layer === "boundaries" && f.bnd) {
        const i = Number(el.dataset.i), r = f.bnd.rows[i];
        if (k === "choose") { if (committed && el.checked) { f.bnd.chosen = i; this.render(); } return; }
        if (!r) return;
        if (k === "kind") r.kind = el.value;
        else if (k === "link") { if (committed) { r.link = el.value; this.recheck(i); } }
        else if (k === "scale" || k === "ox" || k === "oy") {
          if (k === "scale") r.scale = el.value; else r.offset[k === "ox" ? 0 : 1] = el.value;
          // A change makes the alignment line old news until Check asks again.
          // Said in place, as the wizard does: no rebuild under the caret.
          if (!r.stale) {
            r.stale = true;
            const hints = el.closest(".lat-src") && el.closest(".lat-src").querySelector(".tx-hints");
            if (hints) {
              const al = hints.querySelector(".lat-align");
              if (al) al.remove();
              const p = document.createElement("p");
              p.textContent = "Changed. Check to see how it fits.";
              hints.prepend(p);
            }
          }
        }
      }
    },

    _onAct(act, btn) {
      const st = this.openState;
      if (!st) return;
      const f = this._form(st.layer);
      if (act === "use-scale") {
        if (st.layer === "image" && f.img) { f.img.scale = String(f.img.info.suggested_scale); this.render(); }
        else if (st.layer === "transcripts" && f.tx) { f.tx.scale = String(f.tx.use); this.render(); }
        else if (st.layer === "boundaries" && f.bnd) {
          const i = Number(btn.dataset.i), r = f.bnd.rows[i];
          if (r) { r.scale = String(r.info.suggested_scale); this.recheck(i); }
        }
      } else if (act === "check") {
        this.recheck(Number(btn.dataset.i));
      }
    },

    _syncStatus(f) {
      const el = this._el;
      if (!el || !this.openState) return;
      const status = el.querySelector(".lat-status");
      status.className = "status tx-status lat-status" + (f.status && f.cls ? ` ${f.cls}` : "");
      status.textContent = f.status || this._blocked(this.openState.layer) || "";
    },

    // ---- inspect -----------------------------------------------------------------
    _extent() {
      const ce = this.info && this.info.cell_extent;
      if (ce && Array.isArray(ce.x) && Array.isArray(ce.y)) return { x: ce.x.slice(0, 2), y: ce.y.slice(0, 2) };
      const V = viewer(), r = V && V.meta && V.meta.spatial && V.meta.spatial.ranges;
      if (r && Array.isArray(r.x) && Array.isArray(r.y)) return { x: r.x.slice(0, 2), y: r.y.slice(0, 2) };
      return null;
    },
    _units() {
      if (this.info && this.info.units) return this.info.units;
      const V = viewer();
      return (V && V.meta && V.meta.spatial && V.meta.spatial.units) || null;
    },

    async inspect() {
      const st = this.openState, el = this._el;
      if (!st || !el) return;
      const layer = st.layer, f = this._form(layer);
      const input = el.querySelector(".lat-path");
      const path = input.value.trim();
      f.path = input.value;
      input.removeAttribute("aria-invalid");
      const fail = (msg) => { f.status = msg; f.cls = "err"; input.setAttribute("aria-invalid", "true"); this.render(); input.focus(); };
      if (!path) return fail("Give the server path of a file, then select Inspect.");
      if (layer === "transcripts" && !TX_TABLE_RE.test(path.replace(/\/+$/, ""))) {
        return fail("Only .parquet, .csv or .csv.gz tables are accepted.");
      }
      const token = ++f.seq;
      f.inspecting = true;
      f.img = f.bnd = f.tx = null;     // nothing stale is ever sent while the new file is read
      f.inspected = "";
      f.jobId = null; f.doneJob = null;
      f.status = `Inspecting ${base(path)}…`; f.cls = "";
      this.render();
      const name = f.dataset;
      try {
        let reply;
        if (layer === "image") {
          const body = { path };
          const ext = this._extent(), units = this._units();
          if (ext) body.cell_extent = ext;
          if (units) body.units = units;
          reply = await apiJSON("/api/introspect_image", body);
        } else if (layer === "transcripts") {
          const body = { path };
          const ext = this._extent();
          if (ext) body.cell_extent = ext;
          reply = await apiJSON("/api/introspect_table", body);
        } else {
          reply = await apiJSON(`/api/datasets/${encodeURIComponent(name)}/inspect_boundaries`, { path });
        }
        if (token !== f.seq || this.forms[layer] !== f) return;
        if (layer === "image") {
          f.img = { info: reply, name: this._uniqueName(reply.default_name || base(path)), channels: "",
                    scale: "1", ox: "0", oy: "0" };
        } else if (layer === "transcripts") {
          f.tx = this._txState(reply, path);
        } else {
          const sources = Array.isArray(reply.sources) ? reply.sources : [];
          if (!sources.length) throw new Error(`${base(path)} holds no cell boundaries PointillViz can read.`);
          const b = { path, kinds_taken: Array.isArray(reply.kinds_taken) ? reply.kinds_taken : [],
                      source_table: reply.source_table || null, rows: [], chosen: 0 };
          f.bnd = b;
          const taken = this._kindsTaken(f);
          // A mask's kind is a guess from its name, so a guess the dataset has
          // already is more likely the other kind (wizardFiles.js _freeKind). A
          // store's shapes and an .h5ad's polygons are named: their name stands,
          // and Add says so if the dataset has that kind.
          b.rows = sources.map(src => ({ info: src,
                                         kind: src.type === "mask" || !src.kind_guess ? this._freeKind(src.kind_guess, taken) : src.kind_guess,
                                         link: src.link || "", scale: String(src.scale ?? 1),
                                         offset: (Array.isArray(src.offset) ? src.offset : [0, 0]).map(v => String(v)),
                                         prop: { scale: String(src.scale ?? 1),
                                                 offset: (Array.isArray(src.offset) ? src.offset : [0, 0]).map(v => String(v)) },
                                         stale: false, checking: false, error: "", seq: 0 }));
          // The first source whose kind is still free.
          const free = b.rows.findIndex(r => !taken.has(r.kind));
          b.chosen = free >= 0 ? free : 0;
        }
        f.inspected = path;
        f.status = ""; f.cls = "";
      } catch (e) {
        if (token !== f.seq || this.forms[layer] !== f) return;
        f.img = f.bnd = f.tx = null;
        f.status = plain(e); f.cls = "err";
      }
      f.inspecting = false;
      this.render();
      const go = el.querySelector(".lat-go");
      if (this.openState && (f.img || f.bnd || f.tx) && go && !go.disabled && document.activeElement === input) {
        const first = el.querySelector(".lat-rows .input:not(:disabled)");
        if (first) first.focus();
      }
    },

    // ---- submit --------------------------------------------------------------------
    // The attach body, or null after showing the first thing to fix (the
    // wizard's own checks, plus what this dataset already holds).
    _body(f) {
      const el = this._el;
      const fail = (sel, msg) => {
        f.status = msg; f.cls = "err";
        this._syncStatus(f);
        const ctl = sel ? el.querySelector(`.lat-rows ${sel}`) : null;
        if (ctl) { ctl.setAttribute("aria-invalid", "true"); ctl.focus(); }
        return null;
      };
      if (f.layer === "image") {
        const r = f.img;
        if (!r) return null;
        const name = String(r.name || "").trim();
        if (!name) return fail('[data-k="name"]', "The image needs a name.");
        if (this._imageNames().has(name.toLowerCase())) {
          return fail('[data-k="name"]', `This dataset already has an image called “${name}”. Give this one another name.`);
        }
        if (!(Number(r.scale) > 0 && finite(r.scale))) return fail('[data-k="scale"]', "Scale must be a positive number (1 = same units as the cells).");
        if (!finite(r.ox)) return fail('[data-k="ox"]', "Offset must be a number.");
        if (!finite(r.oy)) return fail('[data-k="oy"]', "Offset must be a number.");
        const wanted = String(r.channels || "").split(",").map(s => s.trim()).filter(Boolean);
        const chs = r.info.channels || [];
        const missing = wanted.filter(w => !chs.some(c => String(c.index) === w || String(c.name || "").toLowerCase() === w.toLowerCase()));
        if (missing.length) return fail('[data-k="channels"]', `${missing[0]} is not a channel of this image.`);
        return { layer: "image", path: r.info.path || f.path.trim(), name,
                 ...(wanted.length ? { channels: wanted } : {}),
                 scale: Number(r.scale), offset: [Number(r.ox), Number(r.oy)] };
      }
      if (f.layer === "transcripts") {
        const t = f.tx;
        if (!t) return null;
        const picked = {};
        for (const role of ["x", "y", "gene"]) {
          const v = t.cols[role];
          if (!v) return fail(`[data-role="${role}"]`, `Pick the transcripts table's ${role} column.`);
          const twin = Object.keys(picked).find(k => picked[k] === v);
          if (twin) return fail(`[data-role="${role}"]`, `“${v}” is already the ${twin} column: x, y and gene must be three different columns.`);
          picked[role] = v;
        }
        const types = new Map((t.info.columns || []).map(c => [c.name, String(c.type)]));
        for (const role of ["x", "y", "qv"]) {
          const v = t.cols[role], type = types.get(v);
          if (v && type && !TX_NUMERIC_RE.test(type)) {
            return fail(`[data-role="${role}"]`, `The ${TX_ROLE_LABELS[role]} column “${v}” holds ${type}, not numbers: pick a numeric column.`);
          }
        }
        if (!(Number(t.scale) > 0 && finite(t.scale))) return fail('[data-k="scale"]', "Scale must be a positive number (1 = same units as the cells).");
        return { layer: "transcripts", path: t.info.path || t.path,
                 columns: { x: t.cols.x, y: t.cols.y, gene: t.cols.gene, qv: t.cols.qv || null, cell_id: t.cols.cell_id || null },
                 scale: Number(t.scale) };
      }
      const b = f.bnd;
      if (!b) return null;
      const i = b.chosen, r = b.rows[i];
      if (!r) return null;
      const at = (k) => `[data-k="${k}"][data-i="${i}"]`;
      const kind = normKind(r.kind);
      if (!kind) return fail(at("kind"), "These boundaries need a kind, such as cell or nucleus.");
      if (this._kindsTaken(f).has(kind)) return fail(at("kind"), `This dataset already has “${kind}” boundaries. Give these another kind.`);
      if (!r.link) return fail(at("link"), "Choose how these outlines link to the cells.");
      const place = this._placement(r);
      if (place !== null) {
        if (!(Number(r.scale) > 0 && finite(r.scale))) return fail(at("scale"), "Scale must be a positive number (1 = same units as the cells).");
        if (!finite(r.offset[0])) return fail(at("ox"), "Offset must be a number.");
        if (!finite(r.offset[1])) return fail(at("oy"), "Offset must be a number.");
      }
      const src = r.info;
      return { layer: "boundaries", path: src.path || b.path, kind,
               label_image: src.label_image || null, shapes: src.shapes || null, h5ad_kind: src.h5ad_kind || null,
               link: r.link, scale: place ? place.scale : null, offset: place ? place.offset : null };
    },

    // Scale and Offset as the request carries them, or null for "the store's
    // own placement". A store's shapes keep their transform (a turn or a shear
    // included, which Scale and Offset cannot say) unless the user changed
    // Inspect's proposal; emptied, they keep it too. Every other source sends
    // its numbers, as the wizard does.
    _placement(r) {
      const vals = [r.scale, r.offset[0], r.offset[1]];
      if (r.info.type === "shapes" && r.prop) {
        const same = (a, b) => String(a).trim() !== "" && Number(a) === Number(b);
        const untouched = same(r.scale, r.prop.scale) && same(r.offset[0], r.prop.offset[0]) && same(r.offset[1], r.prop.offset[1]);
        if (untouched || vals.every(v => String(v).trim() === "")) return null;
      }
      return { scale: Number(r.scale), offset: [Number(r.offset[0]), Number(r.offset[1])] };
    },

    // POST /api/attach/cancel. The job then ends through the poll, as an error
    // that reads "Cancelled. The dataset is unchanged."; a 409 says it is being
    // written into the dataset (no longer stoppable) or has finished.
    async cancel() {
      const st = this.openState;
      if (!st) return false;
      const f = this._form(st.layer);
      const job = f.jobId ? this.jobs.get(f.jobId) : null;
      if (!job || job.ended || !job.cancellable || job.cancelling) return false;
      job.cancelling = true;
      f.status = ""; f.cls = "";
      this.render();
      try {
        await apiJSON("/api/attach/cancel", { job_id: job.id });
        job.cancelRequested = true;
      } catch (e) {
        job.cancelling = false;
        const reason = e && e.payload && e.payload.reason;
        if (reason === "committing" || reason === "finished") job.cancellable = false;
        // Said in the status line until the job ends (see _end).
        if (this.forms[f.layer] === f) { f.status = plain(e); f.cls = reason === "finished" ? "" : "err"; f.cancelNote = true; }
      }
      if (this.openState) this.render();
      return !!job.cancelRequested;
    },

    _primary() {
      const st = this.openState;
      if (!st) return;
      const f = this._form(st.layer);
      if (f.doneJob && !f.jobId) { f.doneJob = null; this.close(); return; }
      this.submit();
    },

    async submit() {
      const st = this.openState;
      if (!st || this.refusal) return false;
      const f = this._form(st.layer);
      if (f.submitting || f.inspecting || this._running(f.dataset)) return false;
      const el = this._el;
      // A path typed but not inspected is not what would be sent (as in wizard.js).
      const typed = el.querySelector(".lat-path").value.trim();
      if (f.inspected && typed !== f.inspected) {
        f.status = `The path field names ${base(typed) || "nothing"}, but the file below is ${base(f.inspected)}. Inspect the new path, or put back the one that was inspected.`;
        f.cls = "err";
        el.querySelector(".lat-path").setAttribute("aria-invalid", "true");
        this._syncStatus(f);
        return false;
      }
      const body = this._body(f);
      if (!body) return false;
      f.submitting = true;
      f.status = ""; f.cls = "";
      this.render();
      const meta = { dataset: f.dataset, layer: f.layer, kind: body.kind || null, label: body.name || null,
                     replace: f.layer === "transcripts" && this._hasTranscripts(), title: this.title };
      try {
        const reply = await apiJSON(`/api/datasets/${encodeURIComponent(f.dataset)}/attach`, body);
        if (!reply || !reply.job_id) throw new Error("The server did not start a job.");
        const job = this._track(reply.job_id, meta);
        f.jobId = job.id;
        f.doneJob = null;
      } catch (e) {
        f.status = plain(e); f.cls = "err";
      }
      f.submitting = false;
      if (this.forms[f.layer] === f) this.render();
      this.syncHeader();
      return !!f.jobId;
    },

    // ---- jobs ------------------------------------------------------------------------
    _track(id, meta) {
      if (this.jobs.has(id)) {
        const j = this.jobs.get(id);
        for (const k of ["layer", "kind", "label", "replace", "title"]) if (meta[k] != null && j[k] == null) j[k] = meta[k];
        return j;
      }
      const job = { id, dataset: meta.dataset, layer: meta.layer || null, kind: meta.kind || null,
                    label: meta.label || null, replace: !!meta.replace, title: meta.title || meta.dataset,
                    status: "queued", pct: 0, msg: "", warnings: [], error: null, result: null,
                    ended: false, timer: 0, fails: 0 };
      this.jobs.set(id, job);
      this.syncHeader();
      this._poll(job);
      return job;
    },

    async _poll(job) {
      clearTimeout(job.timer);
      job.timer = 0;
      if (job.ended) return;
      let rec;
      try {
        rec = await apiGET(`/api/attach/job?id=${encodeURIComponent(job.id)}`);
        job.fails = 0;
      } catch (e) {
        if (job.ended) return;
        if (e && e.status === 404) { this._end(job, "gone"); return; }
        if (++job.fails > this.MAX_FAILS) {
          job.error = "The server stopped answering about this job.";
          job.status = "error";
          job.lost = true;
          this._end(job, "error");
          return;
        }
        job.timer = setTimeout(() => this._poll(job), this.RETRY_MS);
        return;
      }
      if (job.ended || !rec) return;
      job.status = rec.status || job.status;
      // Monotonic, as the server's own is: a cancelled or failed job's bar
      // rests where it stopped.
      if (Number.isFinite(Number(rec.pct))) job.pct = Math.max(job.pct || 0, Number(rec.pct));
      job.msg = rec.msg || "";
      job.warnings = Array.isArray(rec.warnings) ? rec.warnings : [];
      job.result = rec.result || null;
      job.error = rec.error || null;
      job.cancellable = !!rec.cancellable;
      if (job.status === "error") {
        job.cancelled = !!job.cancelRequested || /^cancelled\b/i.test(String(rec.msg || ""))
          || /^cancelled\b/i.test(String(rec.error || ""));
      }
      if (rec.layer && !job.layer) job.layer = rec.layer;
      this.syncHeader();
      if (this._sheetShows(job)) this._renderRun();
      if (job.status === "done" || job.status === "error") { this._end(job, job.status); return; }
      job.timer = setTimeout(() => this._poll(job), POLL_MS);
    },

    _sheetShows(job) {
      const st = this.openState;
      if (!st || st.dataset !== job.dataset) return false;
      const f = this.forms[st.layer];
      return !!(f && (f.jobId === job.id || st.layer === job.layer));
    },

    _viewerOn(name) {
      const V = viewer();
      const active = typeof isViewerActive !== "function" || isViewerActive();
      return !!(V && V.meta && V.meta.name === name && active);
    },

    _doneText(job, here) {
      const what = job.layer === "image" ? (job.label ? `Image “${job.label}”` : "The image")
        : job.layer === "boundaries" ? (job.kind ? `${job.kind.charAt(0).toUpperCase()}${job.kind.slice(1)} boundaries` : "Cell boundaries")
        : "Transcripts";
      const verb = job.layer === "transcripts" && job.replace ? "replaced" : "added";
      const where = here ? "" : ` to ${job.title || job.dataset}`;
      const n = (job.warnings || []).length;
      return `${what} ${verb}${where}${n ? `, with ${n} warning${n === 1 ? "" : "s"}` : ""}.`;
    },

    async _end(job, how) {
      if (job.ended) return;
      job.ended = true;
      clearTimeout(job.timer);
      job.timer = 0;
      const here = this._viewerOn(job.dataset);
      const f = this.forms[job.layer];
      const own = f && f.dataset === job.dataset && f.jobId === job.id ? f : null;
      // A refused cancel's sentence was about this job, which is over now.
      if (own && own.cancelNote) { own.status = ""; own.cls = ""; own.cancelNote = false; }
      if (how === "done" || how === "gone") {
        // "gone": the record expired before we read the end. Whatever was
        // written is in meta.json; re-reading it shows it if it is there.
        // The action stays held while the layer comes in, so it is not sent twice.
        if (own) { own.finishing = true; if (this._sheetShows(job)) this._renderRun(); }
        let res = null;
        if (here) {
          try { res = await viewer().refreshLayers({ show: job.layer, kind: job.kind, name: job.label }); }
          catch (e) { console.warn("layer refresh failed:", e); }
        }
        if (how === "gone") {
          if (own) { own.jobId = null; own.finishing = false; }
          this.syncHeader();
          if (this.openState) this.render();
          if (!res || !res.changed || !res.changed.length) {
            const what = { image: "an image", boundaries: "cell boundaries", transcripts: "transcripts" }[job.layer] || "a layer";
            say(`The job adding ${what} ended without a report. Reopen the dataset to see what it holds.`, "warn");
          } else say(this._doneText(job, here));
          this.loadLayers();
          return;
        }
        const sheetHere = !!(this.openState && this.openState.dataset === job.dataset && this.openState.layer === job.layer);
        if (own) {
          // The form's file is in: a fresh form, the path kept (a second kind
          // from the same file is one Inspect away).
          const keepPath = own.path;
          const fresh = { ...own, img: null, bnd: null, tx: null, inspected: "", status: "", cls: "", jobId: null,
                          finishing: false, doneJob: (job.warnings || []).length ? job : null, doneShown: false,
                          path: keepPath };
          this.forms[job.layer] = fresh;
          if (sheetHere && this._el) this._el.querySelector(".lat-path").value = keepPath || "";
        }
        this.syncHeader();
        if (sheetHere && (job.warnings || []).length) {
          this.render();
          say(this._doneText(job, here), "warn");
        } else {
          if (sheetHere) this.close();
          say(this._doneText(job, here), (job.warnings || []).length ? "warn" : undefined);
        }
        // A sheet open on another layer was held by this job: free it.
        if (this.openState) this.render();
        this.loadLayers();
        return;
      }
      // error (or cancel): the form stays as it was, to be fixed and tried again.
      const why = job.error || (job.cancelled ? "Cancelled. The dataset is unchanged." : "The job stopped without saying why.");
      job.error = why;
      job.cancelling = false;
      this.syncHeader();
      const sheetHere = !!(this.openState && this.openState.dataset === job.dataset && this.openState.layer === job.layer);
      if (this.openState) this.render();
      if (!sheetHere) {
        const what = { image: "the image", boundaries: "the cell boundaries", transcripts: "the transcripts" }[job.layer] || "the layer";
        const where = here ? "" : ` to ${job.title || job.dataset}`;
        if (job.cancelled) say(`Cancelled: ${what} ${job.layer === "image" ? "was" : "were"} not added${where}.`);
        else say(`Could not add ${what}${where}: ${why}`, "err");
      }
      if (job.lost) this._recover(job);
      else this.loadLayers();
    },

    // A job given up as lost is asked after through /layers for a while: when
    // it still holds the dataset, it is polled again (loadLayers -> _resume).
    _recover(job, n) {
      const tries = n || 0;
      clearTimeout(job.recoverTimer);
      if (tries >= this.RECOVER_TRIES) return;
      const go = () => {
        if (!job.lost || !job.ended) return;
        if (this.dataset !== job.dataset) { job.recoverTimer = setTimeout(go, this.RECOVER_MS); return; }
        this.loadLayers().then(() => { if (job.lost && job.ended) this._recover(job, tries + 1); });
      };
      if (tries === 0) go(); else job.recoverTimer = setTimeout(go, this.RECOVER_MS);
    },

    _resume(job, busy) {
      clearTimeout(job.recoverTimer);
      job.ended = false; job.lost = false; job.fails = 0;
      job.status = (busy && busy.status) || "running";
      job.error = null; job.cancelling = false;
      this.syncHeader();
      if (this.openState) this.render();
      this._poll(job);
    },

    // For tests and the Assistant: what the module holds, without its DOM.
    _state() {
      return {
        dataset: this.dataset, refusal: this.refusal, open: this.openState && this.openState.layer,
        jobs: Array.from(this.jobs.values()).map(j => ({ id: j.id, dataset: j.dataset, layer: j.layer, status: j.status,
                                                          pct: j.pct, ended: j.ended, error: j.error,
                                                          cancellable: !!j.cancellable, cancelled: !!j.cancelled,
                                                          lost: !!j.lost })),
      };
    },
    _localRefusal: localRefusal,
  };

  if (typeof window !== "undefined") window.LAYER_ATTACH = LAYER_ATTACH;
  if (typeof globalThis !== "undefined") globalThis.LAYER_ATTACH = LAYER_ATTACH;
  // The "+" are in index.html above this script: wired now, disabled until a
  // dataset opens.
  if (typeof document !== "undefined" && document.getElementById) LAYER_ATTACH.syncHeader();
})();
