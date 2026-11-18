// PointillViz: Example Datasets (#view-examples), the page Home's Example Datasets opens.
//
// GET /api/examples (backend/examples.py) is the catalog with each entry's local state.
// The page lays it out by category, in the catalog's order, one card per dataset: its
// picture, its name, its facts in one order (species, tissue, technology, cells,
// features), its layers, and one action that follows the entry:
//
//   available     Download (its archive's size beside it, when the catalog has it)
//   a job runs    the phase and its progress: bytes of total, percent and speed while
//                 the archive downloads, the phase's own share after that; Cancel
//   converting    the same, and Watch, which shows the conversion
//   ready         Open: the dataset's views, as a card on Home opens them
//   error         the message, and Retry
//
// A job is POST /api/examples/download, read back with GET /api/examples/job (brief)
// three times a second while this page or its conversion is on screen, once a second
// elsewhere in the app. When a job started here reaches its convert phase, the wizard's
// convert step shows it: the Wires board an import draws (WIZ_STEP3, from the job's own
// schema and introspection), the job's progress under the clock, and at the end the
// import's own action, Choose view. The picture on the card fills with colour as the
// whole job advances.
const EXAMPLES = (function () {
  "use strict";

  const $id = (id) => document.getElementById(id);
  const list = (x) => (Array.isArray(x) ? x : []);

  const POLL_MS = 330;                       // about three reads a second, on screen
  const POLL_AWAY_MS = 1000;                 // elsewhere in the app
  const RETRY_MS = [500, 1000, 2000, 4000];  // after a read that failed
  const LOST_AFTER = 6;                      // failed reads in a row before the card says so
  const SPEED_WINDOW_MS = 4000;

  // The categories this page knows, in their order, and their icons. A catalog's own
  // categories come first, in its order and with its labels.
  const CATEGORIES = [
    { id: "2d", label: "2D", icon: "texture" },
    { id: "3d", label: "3D", icon: "view_in_ar" },
    { id: "atlas", label: "Multi-section (Atlas)", icon: "stacks" },
    { id: "multimodal", label: "Multimodal", icon: "layers" },
  ];
  const FACTS = [["species", "Species"], ["tissue", "Tissue"], ["technology", "Technology"],
    ["cells", "Cells"], ["features", "Features"]];

  // A job's phases (backend/examples.py) in the page's words, and the part of the job's
  // `fraction` each covers (its SPANS): the bar shows the phase's own share.
  const PHASE_WORD = {
    start: "Starting", download: "Downloading", verify: "Checking", extract: "Unpacking",
    describe: "Reading", convert: "Converting", done: "Ready", error: "Failed", cancelled: "Cancelled",
  };
  const SPANS = { download: [0, 0.70], verify: [0.70, 0.74], extract: [0.74, 0.80], describe: [0.80, 0.83], convert: [0.83, 1] };
  const TERMINAL = new Set(["done", "error", "cancelled"]);
  // Cancel stops these at once; a conversion runs on to its end.
  const CANCELLABLE = new Set(["start", "download", "verify", "extract", "describe"]);

  const S = {
    wired: false,
    fieldOn: false,
    items: [],               // the listing's datasets, in the catalog's order
    categories: [],
    bySlug: new Map(),
    cards: new Map(),        // slug -> { li, art, act, kind, refs }
    runs: new Map(),         // slug -> the job this page follows
    loading: null,           // the listing being read
    shown: null,             // { slug, run, s3, schema, live, logged }: the conversion on the convert step
    autoShow: new Set(),     // jobs started here: their conversion comes on screen when it starts
  };

  // ---- Small things --------------------------------------------------------------------
  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function icon(name, cls) {
    const s = el("span", `material-symbols-outlined${cls ? ` ${cls}` : ""}`, name);
    s.setAttribute("aria-hidden", "true");
    return s;
  }
  // Bytes the way the server says them (1 kB = 1000 bytes).
  function bytesText(n) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return "";
    for (const [unit, scale] of [["GB", 1e9], ["MB", 1e6], ["kB", 1e3]]) {
      if (v >= scale) return `${(v / scale).toFixed(v / scale >= 100 ? 0 : 1)} ${unit}`;
    }
    return `${Math.round(v)} B`;
  }
  const nameOf = (slug) => ((S.bySlug.get(slug) || {}).name || slug);
  // A share as a whole percent, down, but not below what it is (0.4 is 40%, not 39%).
  const percent = (f) => Math.floor(f * 100 + 1e-6);
  const onPage = () => !!($id("view-examples") && $id("view-examples").classList.contains("active"));
  const onConversion = () => !!(S.shown && $id("view-wizard") && $id("view-wizard").classList.contains("active")
    && $id("view-wizard").dataset.example === S.shown.slug);
  function announce(text) { const live = $id("ex-live"); if (live) live.textContent = text; }

  // What the server answered, in its own words, without the route and status in front.
  function plainError(e) {
    if (e && e.status === undefined && /fetch|network|load failed/i.test(String(e.message))) return "The server did not answer.";
    const p = e && e.payload;
    const raw = String((p && (p.error || p.message)) || (e && e.message) || e || "Something went wrong.").trim();
    return raw.replace(/^.*?HTTP \d+:\s*/, "") || raw;
  }

  // ---- The phase's own share, 0..1, or null when unknown ---------------------------------
  function phaseFraction(job) {
    if (!job) return null;
    if (Number.isFinite(job.phase_fraction)) return Math.max(0, Math.min(1, job.phase_fraction));
    if (job.phase === "download") {
      const total = Number(job.total);
      return total > 0 ? Math.max(0, Math.min(1, (Number(job.bytes) || 0) / total)) : null;
    }
    const span = SPANS[job.phase];
    const f = Number(job.fraction);
    if (!span || !Number.isFinite(f)) return null;
    return Math.max(0, Math.min(1, (f - span[0]) / (span[1] - span[0])));
  }
  // The whole job's share, for the picture.
  function jobFraction(job) {
    if (!job) return 0;
    if (job.phase === "done") return 1;
    const f = Number(job.fraction);
    if (job.phase === "download") {
      const p = phaseFraction(job);
      if (p != null) return SPANS.download[1] * p;
    }
    return Number.isFinite(f) ? Math.max(0, Math.min(1, f)) : 0;
  }

  // ---- The listing ------------------------------------------------------------------------
  function load() {
    if (S.loading) return S.loading;
    const shelves = $id("ex-shelves");
    S.loading = (async () => {
      try {
        const data = await apiGET("/api/examples");
        S.categories = list(data.categories);
        S.items = list(data.datasets).filter((d) => d && typeof d.slug === "string");
        S.bySlug = new Map(S.items.map((d) => [d.slug, d]));
        note(null);
        render();
        // A job the server is running for an entry, from before this page was loaded.
        for (const d of S.items) {
          const run = S.runs.get(d.slug);
          if (d.job && !(run && (run.id === d.job || !run.id))) follow(d.slug, d.job, null);
        }
      } catch (e) {
        note(plainError(e));
      } finally {
        S.loading = null;
        if (shelves) shelves.removeAttribute("aria-busy");
      }
    })();
    return S.loading;
  }

  // The page's one message of its own: the listing could not be read.
  function note(text) {
    const box = $id("ex-note");
    if (!box) return;
    box.hidden = !text;
    $id("ex-note-text").textContent = text ? `The example datasets could not be listed. ${text}` : "";
  }

  // The catalog's categories in its order with this page's icons, then any it does not
  // list that an entry names.
  function categories() {
    const known = new Map(CATEGORIES.map((c) => [c.id, c]));
    const out = [], seen = new Set();
    const add = (id, label) => {
      if (seen.has(id)) return;
      seen.add(id);
      const k = known.get(id) || {};
      out.push({ id, label: label || k.label || String(id), icon: k.icon || "dataset" });
    };
    for (const c of S.categories) if (c && c.id) add(String(c.id), c.label);
    for (const c of CATEGORIES) if (S.items.some((d) => d.category === c.id)) add(c.id, c.label);
    for (const d of S.items) add(String(d.category || "other"), null);
    return out;
  }

  function render() {
    const host = $id("ex-shelves");
    if (!host) return;
    const sig = S.items.map((d) => `${d.category}:${d.slug}:${d.name}`).join("|");
    if (host.dataset.sig !== sig) {
      const hadFocus = host.contains(document.activeElement);
      S.cards.clear();
      host.replaceChildren(...categories().map(shelf).filter(Boolean));
      host.dataset.sig = sig;
      if (hadFocus) focusTitle();
    }
    for (const d of S.items) updateCard(d.slug);
  }

  function shelf(cat, i) {
    const items = S.items.filter((d) => String(d.category || "other") === cat.id);
    if (!items.length) return null;
    const sec = el("section", "ex-shelf");
    sec.dataset.case = cat.id;
    sec.dataset.count = String(items.length);
    sec.classList.toggle("is-single", items.length === 1);
    sec.classList.toggle("is-wide", items.length > 2);
    sec.style.setProperty("--ex-i", String(i));
    const hid = `ex-cat-${cat.id.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
    sec.setAttribute("aria-labelledby", hid);
    const head = el("header", "ex-shelf-head");
    const h2 = el("h2", "ex-shelf-name", cat.label);
    h2.id = hid;
    const rule = el("span", "ex-shelf-rule");
    rule.setAttribute("aria-hidden", "true");
    head.append(icon(cat.icon, "ex-shelf-icon"), h2, rule);
    const grid = el("ul", "ex-cards");
    grid.setAttribute("aria-labelledby", hid);
    items.forEach((d, k) => grid.append(card(d, k)));
    sec.append(head, grid);
    return sec;
  }

  function card(d, k) {
    const li = el("li", "ex-card-slot");
    const art = el("article", "ex-card");
    art.dataset.slug = d.slug;
    art.style.setProperty("--ex-k", String(k));
    const nameId = `ex-name-${d.slug}`;
    art.setAttribute("aria-labelledby", nameId);

    // The listing names the picture when the app has one (frontend/assets/examples/).
    const pic = el("div", "ex-art");
    pic.setAttribute("aria-hidden", "true");
    if (d.image) {
      for (const cls of ["ex-art-img", "ex-art-fill"]) {
        const img = el("img", cls);
        img.alt = "";
        img.decoding = "async";
        img.draggable = false;
        img.addEventListener("error", () => pic.classList.add("is-missing"), { once: true });
        img.src = d.image;
        pic.append(img);
      }
    } else {
      pic.classList.add("is-missing");
    }
    pic.append(el("span", "ex-art-edge"));

    const info = el("div", "ex-info");
    const h = el("h3", "ex-name");
    h.id = nameId;
    const name = String(d.name || d.slug);
    const cut = name.lastIndexOf(" - ");
    if (cut > 0) { h.append(name.slice(0, cut)); h.append(el("span", "ex-name-src", name.slice(cut))); }
    else h.textContent = name;
    info.append(h, facts(d));
    const layers = list(d.facts && d.facts.layers).filter(Boolean);
    if (layers.length) {
      const ul = el("ul", "ex-layers");
      ul.setAttribute("aria-label", "Layers");
      for (const l of layers) ul.append(el("li", "ex-layer", String(l)));
      info.append(ul);
    }
    const act = el("div", "ex-act");
    info.append(act);
    art.append(pic, info);
    li.append(art);
    S.cards.set(d.slug, { li: art, art: pic, act, kind: null, refs: {} });
    return li;
  }

  // The facts, always in one order; a fact the catalog leaves out is left out.
  function facts(d) {
    const f = d.facts || {};
    const dl = el("dl", "ex-facts");
    for (const [key, label] of FACTS) {
      let v = f[key];
      if (v == null || v === "") continue;
      if (key === "cells" && Number.isFinite(Number(v))) v = Number(v).toLocaleString("en-US");
      const row = el("div", "ex-fact");
      row.dataset.fact = key;
      row.append(el("dt", null, label), el("dd", null, String(v)));
      dl.append(row);
    }
    return dl;
  }

  // ---- A card's state ------------------------------------------------------------------------
  function stateOf(slug) {
    const d = S.bySlug.get(slug) || {};
    const run = S.runs.get(slug);
    if (run && !run.ended) {
      if (run.lost) return { kind: "lost", run };
      return { kind: "busy", run, job: run.job || { phase: "start", message: "Starting" } };
    }
    if (run && run.job && run.job.phase === "error") return { kind: "error", message: run.job.error || run.job.message, run };
    const job = run && run.job;
    if (d.state === "ready" && d.dataset) return { kind: "ready", dataset: d.dataset };
    if (job && job.dataset && (job.phase === "done" || job.phase === "cancelled")) return { kind: "ready", dataset: job.dataset };
    if (d.state === "error" && !(job && job.phase === "cancelled")) return { kind: "error", message: d.error };
    // The listing's word for a job not read yet (one that has ended here is over).
    if ((d.state === "downloading" || d.state === "converting") && d.job && !(run && run.id === d.job)) {
      return { kind: "busy", run: null, job: { phase: d.state === "downloading" ? "download" : "convert", message: "" } };
    }
    if (d.downloadable === false) return { kind: "unpublished" };
    return { kind: "available" };
  }

  function updateCard(slug) {
    const c = S.cards.get(slug);
    if (!c) return;
    const d = S.bySlug.get(slug) || {};
    const st = stateOf(slug);
    c.li.dataset.state = st.kind;
    if (c.kind !== st.kind || (st.kind === "error" && c.refs.message !== st.message)) {
      const had = c.act.contains(document.activeElement);
      buildAct(c, st, d);
      c.kind = st.kind;
      // Focus stays on the card: on its progress while a job runs (never on Cancel,
      // where a second press would land), else on its new action.
      if (had) {
        const next = st.kind === "busy" ? c.refs.prog : c.act.querySelector("button:not([disabled]):not([hidden])");
        if (next) next.focus({ preventScroll: true });
      }
    }
    if (st.kind === "busy") fillBusy(c, st, d);
    const p = st.kind === "busy" ? jobFraction(st.job) : 1;
    c.art.style.setProperty("--p", p.toFixed(4));
  }

  function button(cls, act, label, glyph, slug, after) {
    const b = el("button", cls);
    b.type = "button";
    b.dataset.act = act;
    b.dataset.slug = slug;
    if (glyph && !after) b.append(icon(glyph));
    b.append(el("span", null, label));
    if (glyph && after) b.append(icon(glyph));
    return b;
  }
  // A button's accessible name: its own words and the dataset's name.
  function labelFor(b, slug, words) {
    b.setAttribute("aria-label", `${words} ${nameOf(slug)}`);
  }

  function buildAct(c, st, d) {
    const slug = d.slug;
    const act = c.act;
    act.replaceChildren();
    c.refs = {};
    const size = Number(d.size) > 0 ? bytesText(d.size) : "";
    if (st.kind === "available" || st.kind === "unpublished") {
      const meta = el("span", "ex-meta");
      if (st.kind === "unpublished") {
        meta.append(icon("schedule"), el("span", null, "Not published yet"));
      } else if (size) {
        meta.append(icon("download"), el("span", null, size));
      }
      const b = button("hero-cta-btn ex-btn", "download", "Download", "download", slug);
      labelFor(b, slug, "Download");
      if (st.kind === "unpublished") {
        b.disabled = true;
        b.title = "This dataset's archive is not published yet.";
      }
      act.append(meta, b);
    } else if (st.kind === "busy") {
      const prog = el("div", "ex-prog");
      prog.tabIndex = -1;
      prog.setAttribute("role", "progressbar");
      prog.setAttribute("aria-valuemin", "0");
      prog.setAttribute("aria-valuemax", "100");
      prog.setAttribute("aria-label", `Preparing ${nameOf(slug)}`);
      const top = el("div", "ex-prog-top");
      const phase = el("span", "ex-phase");
      const pct = el("span", "ex-pct");
      top.append(phase, pct);
      const bar = el("div", "ex-bar");
      const fill = el("i");
      bar.append(fill);
      const sub = el("div", "ex-prog-sub");
      const amount = el("span", "ex-amount");
      const speed = el("span", "ex-speed");
      sub.append(amount, speed);
      prog.append(top, bar, sub);
      const btns = el("div", "ex-act-btns");
      const watch = button("hero-cta-btn ghost ex-btn ex-watch", "watch", "Watch", "arrow_forward", slug, true);
      labelFor(watch, slug, "Watch the conversion of");
      watch.hidden = true;
      const cancel = el("button", "ex-icon-btn");
      cancel.type = "button";
      cancel.dataset.act = "cancel";
      cancel.dataset.slug = slug;
      cancel.append(icon("close"));
      cancel.title = "Cancel";
      labelFor(cancel, slug, "Cancel");
      btns.append(watch, cancel);
      act.append(prog, btns);
      c.refs = { prog, phase, pct, bar, fill, amount, speed, watch, cancel, said: "" };
    } else if (st.kind === "ready") {
      const meta = el("span", "ex-meta ex-here");
      meta.append(icon("check_circle"), el("span", null, "On this computer"));
      const b = button("hero-cta-btn ex-btn", "open", "Open", "north_east", slug, true);
      labelFor(b, slug, "Open");
      act.append(meta, b);
    } else {
      // error, or lost: the server stopped answering about a running job.
      const lost = st.kind === "lost";
      const msg = el("p", "ex-err");
      // Said aloud when it happens here, not for an old failure the listing reports.
      if (st.run) msg.setAttribute("role", "alert");
      msg.append(icon(lost ? "cloud_off" : "error"), el("span", null,
        lost ? "The server stopped answering. It may still be working." : (st.message || "The download failed.")));
      const b = button("hero-cta-btn ghost ex-btn", lost ? "resume" : "retry", "Retry", "refresh", slug);
      labelFor(b, slug, "Retry");
      act.append(msg, b);
      c.refs = { message: st.message };
    }
  }

  function fillBusy(c, st, d) {
    const r = c.refs;
    if (!r.prog) return;
    const job = st.job || {};
    const phase = job.phase || "start";
    const f = phaseFraction(job);
    let word = PHASE_WORD[phase] || "Working";
    if (job.cancel_requested) word = phase === "convert" ? "Finishing, then cancelling" : "Cancelling";
    else if (/^Waiting/.test(String(job.message || ""))) word = "Waiting";
    if (r.phase.textContent !== word) r.phase.textContent = word;
    const pct = f == null ? "" : `${percent(f)}%`;
    if (r.pct.textContent !== pct) r.pct.textContent = pct;
    r.bar.classList.toggle("is-unknown", f == null);
    r.fill.style.width = f == null ? "" : `${(f * 100).toFixed(2)}%`;
    let amount = "", speed = "";
    if (phase === "download") {
      const total = Number(job.total) > 0 ? Number(job.total) : (Number(d.size) > 0 ? Number(d.size) : 0);
      amount = total ? `${bytesText(job.bytes || 0)} of ${bytesText(total)}` : bytesText(job.bytes || 0);
      const v = st.run ? speedOf(st.run, job) : 0;
      speed = v > 0 ? `${bytesText(v)}/s` : "";
    } else if (job.message && !TERMINAL.has(phase)) {
      amount = String(job.message);
    }
    if (r.amount.textContent !== amount) { r.amount.textContent = amount; r.amount.title = amount; }
    if (r.speed.textContent !== speed) r.speed.textContent = speed;
    if (f != null) r.prog.setAttribute("aria-valuenow", String(percent(f)));
    else r.prog.removeAttribute("aria-valuenow");
    const said = [word, amount, pct && `${pct.replace("%", " percent")}`, speed && speed.replace("/s", " per second")].filter(Boolean).join(", ");
    if (r.said !== said) { r.said = said; r.prog.setAttribute("aria-valuetext", said); }
    const run = st.run;
    const canWatch = phase === "convert" && !!(run && run.describe && run.describe.schema);
    r.watch.hidden = !canWatch;
    r.cancel.hidden = !CANCELLABLE.has(phase) || !!job.cancel_requested;
  }

  // ---- Following a job --------------------------------------------------------------------------
  function newRun(slug, id) {
    return { slug, id, job: null, describe: null, result: null, timer: 0, fails: 0, samples: [],
      ended: false, lost: false, convertT0: 0, describing: false, autoPending: false };
  }

  function follow(slug, id, job) {
    let run = S.runs.get(slug);
    if (!run || run.id !== id) {
      if (run) clearTimeout(run.timer);
      run = newRun(slug, id);
      S.runs.set(slug, run);
    }
    if (job) take(run, job).then(() => tick(run, pace()));
    else tick(run, 0);
    updateCard(slug);
    return run;
  }

  function tick(run, ms) {
    clearTimeout(run.timer);
    if (run.ended) return;
    run.timer = setTimeout(() => poll(run), ms);
  }
  const pace = () => (onPage() || onConversion() ? POLL_MS : POLL_AWAY_MS);

  async function readJob(id, brief) {
    const r = await apiGET(`/api/examples/job?id=${encodeURIComponent(id)}${brief ? "&brief=1" : ""}`);
    return (r && r.job) || r;
  }

  async function poll(run) {
    if (S.runs.get(run.slug) !== run || run.ended) return;
    let job;
    try {
      job = await readJob(run.id, true);
    } catch (e) {
      if (S.runs.get(run.slug) !== run || run.ended) return;
      if (e && e.status === 404) {
        // The server no longer knows the job (it restarted): the listing says what is left.
        run.ended = true;
        S.runs.delete(run.slug);
        updateCard(run.slug);
        load();
        return;
      }
      run.fails++;
      if (run.fails >= LOST_AFTER && !run.lost) { run.lost = true; updateCard(run.slug); }
      tick(run, RETRY_MS[Math.min(run.fails, RETRY_MS.length) - 1]);
      return;
    }
    if (S.runs.get(run.slug) !== run || run.ended) return;
    run.fails = 0;
    if (run.lost) run.lost = false;
    await take(run, job);
    tick(run, pace());
  }

  async function take(run, job) {
    if (!job || typeof job !== "object") return;
    const was = run.job ? run.job.phase : null;
    run.job = job;
    sample(run, job);
    if (job.phase === "convert" && !run.convertT0) {
      run.convertT0 = Number.isFinite(job.phase_started) ? job.phase_started : Date.now();
    }
    if (was !== job.phase) {
      phaseChanged(run, was, job.phase);
      // A job started here shows its conversion when that starts (also when it began and
      // ended between two reads), if this page is still where the person is.
      if (S.autoShow.has(run.id) && (job.phase === "convert" || (job.phase === "done" && was !== "convert"))) {
        run.autoPending = onPage();
      }
    }
    // The board is drawn from the job's describe: read the job in full once it has one.
    if (job.has_describe && !run.describe && !run.describing && (!TERMINAL.has(job.phase) || run.autoPending)) {
      run.describing = true;
      try {
        const full = await readJob(run.id, false);
        if (full && full.describe) run.describe = full.describe;
        if (full && full.result) run.result = full.result;
      } catch (_) { /* the next read tries again */ } finally { run.describing = false; }
    }
    // Never in place of another example's conversion still running on the board.
    if (run.autoPending) {
      const busyBoard = !!(S.shown && S.shown.live && S.shown.run !== run);
      if (!onPage()) run.autoPending = false;
      else if (run.describe && !busyBoard && showConversion(run.slug)) { run.autoPending = false; S.autoShow.delete(run.id); }
    }
    if (TERMINAL.has(job.phase) && !run.ended) await end(run);
    updateCard(run.slug);
    feedShown(run);
  }

  // The speed: the server's, else the change of bytes over the last few seconds.
  function sample(run, job) {
    if (job.phase !== "download") { run.samples = []; return; }
    const now = performance.now();
    run.samples.push([now, Number(job.bytes) || 0]);
    while (run.samples.length > 2 && now - run.samples[0][0] > SPEED_WINDOW_MS) run.samples.shift();
  }
  function speedOf(run, job) {
    const own = Number(job.speed);
    if (own > 0) return own;
    const s = run.samples;
    if (s.length < 2) return 0;
    const [t0, b0] = s[0], [t1, b1] = s[s.length - 1];
    return t1 > t0 ? Math.max(0, (b1 - b0) / ((t1 - t0) / 1000)) : 0;
  }

  function phaseChanged(run, from, to) {
    const name = nameOf(run.slug);
    if (to === "download" && from == null) announce(`Downloading ${name}.`);
    else if (to === "convert") announce(`Converting ${name}.`);
  }

  async function end(run) {
    run.ended = true;
    clearTimeout(run.timer);
    const job = run.job || {};
    const name = nameOf(run.slug);
    S.autoShow.delete(run.id);
    if (job.phase === "done" || (job.phase === "cancelled" && job.dataset)) {
      // The board ends on the conversion's own result: the job in full.
      if (S.shown && S.shown.run === run && !run.result) {
        try { const full = await readJob(run.id, false); if (full && full.result) run.result = full.result; } catch (_) { /* the board ends without its numbers */ }
      }
    }
    if (job.phase === "done") announce(`${name} is ready.`);
    else if (job.phase === "error") announce(`${name} failed. ${job.error || job.message || ""}`);
    else if (job.phase === "cancelled") announce(`${name}: ${job.message || "cancelled"}`);
    if (job.phase !== "error") await load();
    if ((job.phase === "done" || job.dataset) && typeof refreshDatasetList === "function") refreshDatasetList({ skeleton: false });
    // Somewhere else in the app: one line to say so, and the way in.
    if (!onPage() && !onConversion() && typeof toast === "function") {
      if (job.phase === "done" && job.dataset) toast(`${name} is ready.`, null, { label: "Open", onClick: () => openExample(job.dataset) });
      else if (job.phase === "error") toast(`${name}: ${job.error || job.message || "the download failed."}`, "err");
    }
  }

  // ---- Actions --------------------------------------------------------------------------------------
  async function download(slug) {
    const old = S.runs.get(slug);
    if (old && !old.ended) return;
    if (old) clearTimeout(old.timer);
    // At once, while the server starts the job.
    const run = newRun(slug, null);
    S.runs.set(slug, run);
    updateCard(slug);
    announce(`Starting ${nameOf(slug)}.`);
    let reply;
    try {
      reply = await apiJSON("/api/examples/download", { slug });
    } catch (e) {
      if (S.runs.get(slug) !== run) return;
      run.ended = true;
      run.job = { phase: "error", error: plainError(e) };
      // A job of this example is still running somewhere: follow that one.
      const busy = e && e.payload && e.payload.job;
      if (busy && busy.id && !TERMINAL.has(busy.phase)) { S.runs.delete(slug); follow(slug, busy.id, busy); return; }
      updateCard(slug);
      announce(`${nameOf(slug)} could not start. ${run.job.error}`);
      return;
    }
    if (S.runs.get(slug) !== run) return;
    const job = (reply && reply.job) || {};
    S.runs.delete(slug);
    const next = newRun(slug, job.id);
    S.runs.set(slug, next);
    S.autoShow.add(job.id);
    await take(next, job);
    tick(next, POLL_MS);
  }

  async function cancel(slug) {
    const run = S.runs.get(slug);
    if (!run || run.ended || !run.id) return;
    // Said at once; the server's answer follows.
    if (run.job) { run.job = { ...run.job, cancel_requested: true }; updateCard(slug); }
    announce(`Cancelling ${nameOf(slug)}.`);
    try {
      const r = await apiJSON("/api/examples/cancel", { job: run.id });
      if (r && r.job) await take(run, r.job);
    } catch (e) {
      const job = e && e.payload && e.payload.job;
      if (job) await take(run, job);
      else if (typeof toast === "function") toast(`Could not cancel: ${plainError(e)}`, "err");
    }
    tick(run, 0);
  }

  function resume(slug) {
    const run = S.runs.get(slug);
    if (!run) return;
    run.fails = 0;
    run.lost = false;
    updateCard(slug);
    tick(run, 0);
  }

  // The dataset's views, as a card on Home opens them.
  function openExample(name) {
    if (!name) return;
    if (typeof openViewChooser === "function") openViewChooser(name);
  }

  function onAct(e) {
    const b = e.target.closest("button[data-act]");
    if (!b || b.disabled || !$id("ex-shelves").contains(b)) return;
    const slug = b.dataset.slug;
    switch (b.dataset.act) {
      case "download":
      case "retry": download(slug); break;
      case "cancel": cancel(slug); break;
      case "resume": resume(slug); break;
      case "watch": showConversion(slug); break;
      case "open": openExample(stateOf(slug).dataset); break;
      default: break;
    }
  }

  // ---- The conversion, on the wizard's convert step ------------------------------------------------
  // The wizard's own header gives way to the example's: the way back to this page, the
  // dataset's name, and its two steps.
  function enterMode(slug) {
    const view = $id("view-wizard");
    if (!view) return;
    view.dataset.example = slug;
    const own = view.querySelector(":scope > .app-header:not(#wizard-ex-header)");
    if (own) own.hidden = true;
    $id("wizard-ex-header").hidden = false;
    const title = $id("wizard-ex-title");
    title.textContent = nameOf(slug);
    title.title = nameOf(slug);
    markConvert(null);
  }
  function exitMode() {
    const view = $id("view-wizard");
    if (!view || view.dataset.example === undefined) return;
    delete view.dataset.example;
    const own = view.querySelector(":scope > .app-header:not(#wizard-ex-header)");
    if (own) own.hidden = false;
    $id("wizard-ex-header").hidden = true;
    if (S.shown) S.shown.live = false;
    S.shown = null;
  }
  function markConvert(state) {
    const chip = document.querySelector('#wizard-ex-header [data-ex-step="convert"]');
    if (!chip) return;
    chip.classList.toggle("done", state === "done");
    chip.classList.toggle("active", state !== "done");
  }

  function showConversion(slug) {
    const run = S.runs.get(slug);
    const desc = run && run.describe;
    if (!desc || !desc.schema || typeof WIZ_STEP3 === "undefined" || typeof setWizardStep !== "function") return false;
    // The wizard's own conversion keeps its page.
    if (typeof PB !== "undefined" && PB.isConverting && PB.isConverting()) {
      if (typeof toast === "function") toast("An import is converting: its page stays on screen until it ends.", "warn");
      return false;
    }
    const again = S.shown && S.shown.run === run;
    enterMode(slug);
    if (typeof ATMOS !== "undefined" && ATMOS.stop) ATMOS.stop();
    switchView("wizard");
    setWizardStep("convert");
    if (again) {
      markConvert(S.shown.live ? null : "done");
      return true;
    }
    const s3 = WIZ_STEP3.run({ back: { label: "Back to Example Datasets", onClick: () => open() } });
    const go = $id("convert-open");
    go.style.display = "none";
    go.onclick = null;
    const schema = desc.schema;
    const log = $id("convert-log");
    log.textContent = `▸ ${nameOf(slug)}\n` + JSON.stringify(schema, null, 2) + "\n\n";
    S.shown = { slug, run, s3, schema, live: true, logged: "" };
    s3.begin(schema, {
      introspection: desc.introspection || null,
      transcripts: desc.transcripts || null,
      since: run.convertT0 || Date.now(),
    });
    feedShown(run);
    return true;
  }

  function feedShown(run) {
    const sh = S.shown;
    if (!sh || sh.run !== run || !sh.live) return;
    const job = run.job || {};
    const log = $id("convert-log");
    const msg = String(job.message || "").trim();
    if (msg && msg !== sh.logged && !TERMINAL.has(job.phase)) {
      sh.logged = msg;
      const f = phaseFraction(job);
      log.textContent += `${f == null ? "" : `[${String(percent(f)).padStart(3)}%] `}${msg}\n`;
    }
    if (job.phase === "convert") sh.s3.progress(phaseFraction(job), msg);
    if (job.phase === "done" || (job.phase === "cancelled" && job.dataset)) finishShown(sh, run);
    else if (job.phase === "error" || job.phase === "cancelled") failShown(sh, run);
  }

  function finishShown(sh, run) {
    sh.live = false;
    const job = run.job || {};
    const name = job.dataset || (S.bySlug.get(sh.slug) || {}).dataset;
    const reply = { status: "ok", result: run.result || {}, warnings: list(job.warnings) };
    const dt = ((Date.now() - (run.convertT0 || Date.now())) / 1000).toFixed(1);
    const log = $id("convert-log");
    try {
      if (typeof convertReport === "function") log.textContent += "\n" + convertReport(sh.schema, reply, dt).join("\n") + "\n";
    } catch (_) { /* the log only */ }
    if (job.phase === "cancelled" && job.message) log.textContent += `\n▸ ${job.message}\n`;
    const go = $id("convert-open");
    go.style.display = "";
    go.textContent = "Choose view →";
    go.onclick = () => openExample(name);
    markConvert("done");
    sh.s3.reply(sh.schema, reply, dt);
  }

  function failShown(sh, run) {
    sh.live = false;
    const job = run.job || {};
    const message = job.error || job.message || "The conversion did not finish.";
    $id("convert-log").textContent += `\n[ERROR] ${message}\n`;
    sh.s3.failed({ status: 500, message, payload: { error: message } });
  }

  // ---- The page -------------------------------------------------------------------------------------
  function focusTitle() {
    const t = $id("ex-title");
    if (t) t.focus({ preventScroll: true });
  }

  function startField() {
    const host = $id("ex-field");
    if (S.fieldOn || !host || !window.HOME_FIELD || !host.getClientRects().length) return;
    S.fieldOn = true;
    HOME_FIELD.start(host, { settled: true });
  }

  function open() {
    wire();
    if (typeof ATMOS !== "undefined" && ATMOS.stop) ATMOS.stop();
    switchView("examples");
    startField();
    focusTitle();
    load();
    // Back on screen: the reads go at the page's pace again.
    for (const run of S.runs.values()) if (!run.ended && !run.lost) tick(run, 0);
  }

  function goHome() {
    switchView("home");
    if (typeof ATMOS !== "undefined" && ATMOS.resume) ATMOS.resume();
    if (typeof refreshDatasetList === "function") refreshDatasetList({ skeleton: false });
    const b = $id("hero-cta-examples");
    if (b) b.focus({ preventScroll: true });
  }

  // The light under the pointer on a card, at most once a frame.
  function wireLight(host) {
    let frame = 0, last = null;
    host.addEventListener("pointermove", (e) => {
      if (e.pointerType !== "mouse") return;
      last = e;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const c = last && last.target.closest && last.target.closest(".ex-card");
        if (!c) return;
        const r = c.getBoundingClientRect();
        c.style.setProperty("--mx", `${Math.round(last.clientX - r.left)}px`);
        c.style.setProperty("--my", `${Math.round(last.clientY - r.top)}px`);
      });
    }, { passive: true });
  }

  function wire() {
    if (S.wired) return;
    S.wired = true;
    const view = $id("view-examples");
    $id("ex-home").addEventListener("click", goHome);
    $id("ex-reload").addEventListener("click", () => { note(null); load(); });
    $id("ex-shelves").addEventListener("click", onAct);
    wireLight($id("ex-shelves"));
    // Escape goes Home from anywhere on the page, or with nothing focused; not from the
    // app's own controls beside it (the Assistant, Close).
    document.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || !onPage()) return;
      const t = e.target;
      if (t !== document.body && !(t && view.contains(t))) return;
      if (t && t.matches && t.matches("input, textarea, select, [contenteditable]")) return;
      e.preventDefault();
      goHome();
    });
    const back = $id("wizard-ex-back");
    if (back) back.addEventListener("click", () => open());
  }

  // The wizard taken back by an import, or a step of its own: the example's header goes.
  function hookWizard() {
    if (typeof PB === "undefined" || !PB.on) return;
    PB.on("step", ({ step }) => { if (step !== "convert") exitMode(); });
    PB.on("convert", ({ phase }) => { if (phase === "start") exitMode(); });
  }
  if (window.PB && window.PB.ready) window.PB.ready(hookWizard);

  return {
    open,
    // For the page's tests: the state behind each card, and the conversion on screen.
    _state: () => ({ items: S.items, runs: S.runs, shown: S.shown }),
    _stateOf: stateOf,
  };
})();
