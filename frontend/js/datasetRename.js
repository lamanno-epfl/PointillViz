// PointillViz — renaming a dataset from the home page (DATASET_RENAME).
//
// An edit icon sits beside a dataset's name wherever Home shows it: the plate
// headline (createPlate in app.js, shared by the Grid and the Showcase
// carousel, where only the centre plate is interactive) and the Table's Title
// cell. Pressing it turns the name into an input in place:
//
//   * Enter saves, Escape cancels and hands focus back to the edit icon;
//   * a click (or Tab) outside CANCELS. A rename moves the dataset's folder and
//     changes the address of its links, so it happens only on a deliberate
//     Enter, never because the pointer wandered off. Losing the window's focus
//     (another app, another tab) keeps the edit;
//   * unchanged text (after the server's own trimming and whitespace collapse)
//     sends nothing and simply closes the editor;
//   * while the request runs the input is read-only (not `disabled`, which
//     would drop focus to <body>) and marked aria-busy, with a small spinner.
//     Escape or a click away then puts the name back without stopping the
//     request: the dataset's edit icon turns into a spinner ("Saving the new
//     name…", aria-busy, presses ignored) until the server answers, and the
//     answer is applied as usual (a refusal arrives as a toast). The page
//     gives up waiting after saveTimeoutMs (60 s) with a status sentence;
//     a rename the server finishes later shows in the list once refreshed;
//   * a refusal keeps the input and the typed text, with the server's sentence
//     as a status line under it (`.status.err`, role=status), and focus stays
//     in the input. What a name does is behind the editor's "?" (PARAM_HELP),
//     never as text under the control.
//   * the input shows the name in its real case (text-transform: none) with the
//     headline's font, size, weight and spacing: the title is stored as typed
//     and the id made from it keeps case, so an all-capitals input would hide
//     what is being written.
//
// API (backend/serve.py):
//   POST /api/datasets/<name>/rename {title}
//     -> 200 {status:"ok", old, name, title}
//     -> 400 {error, reason:"invalid"} | 404 | 409 {error, reason:"taken"|"busy"}
// The server sets title = the typed text (trimmed, whitespace collapsed) and
// derives the new id from it; the same id means a title-only change.
//
// After a rename, everything client-side keyed on the name moves to the new
// one. The tab that renamed migrates localStorage ONCE (migrateStorage), then
// tells every other tab on BroadcastChannel("pointillviz"):
//   {type: "dataset-renamed", old, name, title}
// and every tab (this one too, via applyRename) moves its in-memory state:
//
//   localStorage keys built from a dataset id (exact builders, never substring
//   matching; a key of another dataset is never touched):
//     atlas.<name>.columns | quality | multi | selected | collapsed | group
//                                  atlas.js (ATLAS.begin reads; the strip writes)
//     viewer.style.<name>          viewer.js _styleKey() (Style panel);
//                                  read too by portalwindow.js styleFor()
//     viewer.images.<name>         imagetiles.js _storeKey() (image channels, looks)
//     pv_rot2d_<name>              viewer.js rotate2D / _restoreRotation2D;
//                                  read too by thumbs.js _savedAngle()
//     pv_pathways_<name>           tabs.js PATHWAY_STORE (My Pathways); its value
//                                  carries `datasetKey`, rewritten to the new id
//                                  (list() ignores a value whose key disagrees)
//   Global keys that merely share a prefix (viewer.style.collapsed) are never
//   moved, overwritten or dropped. When the old id had nothing saved for a
//   key, a value under the new id is dropped: it can only belong to a dataset
//   that no longer exists (the server refuses an id another dataset has), and
//   the renamed dataset must not inherit a stranger's rotation or style.
//   Nothing else in frontend/js keeps a dataset id in localStorage,
//   sessionStorage or IndexedDB.
//
//   In-memory state (moved in every tab; anything already held under the NEW
//   name came from a dataset renamed away or deleted, and is dropped):
//     app.js        PV.items entry (name, title), PV.meta / PV.metaPending,
//                   PENDING_PREVIEW_REFRESH, CHOOSER, QC, QC_JSON_CACHE,
//                   QC_COMPUTE.jobs, the delete dialog's target, the carousel
//                   slot's key and the carousel's selection (appDatasetRenamed)
//     thumbs.js     THUMBS registrations (data-ds, the original src) — the
//                   chooser's and the Showcase card's persistent <img> included
//     specimen.js   SPECIMEN.state.name / .ready and the object on the bed, so
//                   the Showcase keeps its specimen and only relabels it;
//                   plinthAssets.js's status cache forgets both names
//     qcviolincore.js  QCVIOLINCORE._cache (decoded per-cell QC, by name)
//     util.js       SHARED_BUFFERS (downloaded binaries, by /datasets/<name>/ URL)
//     viewer        VIEWER.meta.name / .title, ATLAS.name / atlasMeta / meta and
//                   its composition fingerprint (hashes the name; recomputed),
//                   PVImageTiles.datasetName, PVBoundaries.dsName,
//                   PVTranscripts.datasetName, VIEWER._initialOrbit, the header
//                   title (#viewer-name); a #dataset/<old> hash is replaced
//                   (history.replaceState: no hashchange, so no reopen). A
//                   #dataset/<old> link opened later (the server still answers
//                   the old name) gets the same treatment: adoptAlias().
//     layerAttach.js   LAYER_ATTACH.dataset / title / info / openState / forms /
//                   jobs (or its own onDatasetRenamed(old, name, title) hook)
//   Caches keyed by "<name>@<version>" (plinthScene.js objects, SPLITVIEW's
//   decals) or by URL (THUMBS' crops) are LRU-bounded and simply age out.
const DATASET_RENAME = (() => {
  "use strict";

  const CHANNEL = "pointillviz";
  const MSG_TYPE = "dataset-renamed";
  // What a dataset id is made of (serve.py _NAME_SAFE_RE).
  const ID_RE = /^[A-Za-z0-9_.-]+$/;

  // The editor's "?". The first two sentences follow the import wizard's
  // wording for the Title (wizardFieldRegistry.js, map-title).
  const HELP_TEXT =
    "The name is shown on the Home specimen cards, in the dataset chooser, Quality Control, " +
    "the Spatial Data Explorer header, exports, and reports. Spaces and punctuation are allowed.\n" +
    "The dataset's folder and the address of its links take the name too, with every run of " +
    "characters other than letters, digits, \u201c.\u201d, \u201c-\u201d and \u201c_\u201d written as \u201c_\u201d.";

  // ------------------------------------------------------------ storage ---
  const STORAGE_KEYS = [
    { key: (n) => `atlas.${n}.columns` },
    { key: (n) => `atlas.${n}.quality` },
    { key: (n) => `atlas.${n}.multi` },
    { key: (n) => `atlas.${n}.selected` },
    { key: (n) => `atlas.${n}.collapsed` },
    { key: (n) => `atlas.${n}.group` },
    { key: (n) => `viewer.style.${n}` },
    { key: (n) => `viewer.images.${n}` },
    { key: (n) => `pv_rot2d_${n}` },
    {
      key: (n) => `pv_pathways_${n}`,
      rewrite: (v, n) => (v && typeof v === "object" && !Array.isArray(v) ? { ...v, datasetKey: n } : v),
    },
  ];
  // App-wide keys that one of the patterns above can produce for an unlucky id
  // (a dataset called "collapsed"). They belong to no dataset.
  const RESERVED_KEYS = new Set(["viewer.style.collapsed"]);

  /**
   * Move every localStorage value saved under `oldName` to `newName`. Called
   * once, by the tab that renamed. New value first, then the old key goes, so
   * a full or blocked storage leaves the old value where it was.
   * Returns {moved: [[from, to]...], dropped: [key...]}.
   */
  function migrateStorage(oldName, newName) {
    const report = { moved: [], dropped: [] };
    if (!oldName || !newName || oldName === newName) return report;
    let ls = null;
    try { ls = window.localStorage; } catch (_) { ls = null; }
    if (!ls) return report;
    for (const spec of STORAGE_KEYS) {
      const from = spec.key(oldName), to = spec.key(newName);
      if (from === to || RESERVED_KEYS.has(from) || RESERVED_KEYS.has(to)) continue;
      try {
        const raw = ls.getItem(from);
        if (raw === null) {
          if (ls.getItem(to) !== null) { ls.removeItem(to); report.dropped.push(to); }
          continue;
        }
        let out = raw;
        if (spec.rewrite) {
          try { out = JSON.stringify(spec.rewrite(JSON.parse(raw), newName)); } catch (_) { out = raw; }
        }
        ls.setItem(to, out);
        ls.removeItem(from);
        report.moved.push([from, to]);
      } catch (_) { /* storage full or disabled: the old value stays, nothing is lost */ }
    }
    return report;
  }

  // ------------------------------------------------------------ helpers ---
  const esc = (s) => (typeof escapeHtml === "function"
    ? escapeHtml(String(s == null ? "" : s))
    : String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]));
  // The server's normalisation of a title, for the "nothing changed" test only.
  const normTitle = (s) => String(s == null ? "" : s).trim().replace(/\s+/g, " ");
  const displayOf = (d) => (d && (d.title || d.name)) || "";
  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));
  const visible = (el) => !!(el && el.isConnected && el.getClientRects().length);

  function errorText(err) {
    const p = err && err.payload;
    if (p && typeof p.error === "string" && p.error.trim()) return p.error.trim();
    if (err && err.status) return `The dataset could not be renamed (HTTP ${err.status}).`;
    return "The server could not be reached, so the dataset was not renamed.";
  }

  // -------------------------------------------------------- the editor ----
  let active = null;          // the one open editor (see begin)
  let lastDown = null;        // target of the latest pointerdown (capture)
  let swallow = null;         // {name, t}: a click-away inside the edited plate/row
  // Renames whose request is still running, by dataset name. Escape, a click
  // away or the ring moving takes the editor away while one runs; the request
  // goes on, and the dataset's edit icon says so until the server answers.
  const pending = new Map();

  // ---------------------------------------------------------- the icon ----
  const SAVING_TITLE = "Saving the new name…";
  /** The edit icon's markup. `variant` "row" is the Table's smaller one. */
  function buttonHtml(d, variant) {
    const shown = esc(displayOf(d));
    const saving = pending.has(d.name);
    return `<button type="button" class="pv-rename-btn${variant === "row" ? " pv-rename-btn--row" : ""}${saving ? " is-saving" : ""}"`
      + ` data-ds="${esc(d.name)}" title="${saving ? SAVING_TITLE : "Rename"}"`
      + ` aria-label="${saving ? `Saving the new name for ${shown}` : `Rename ${shown}`}"`
      + `${saving ? ' aria-busy="true" aria-disabled="true"' : ""}>`
      + `<span class="material-symbols-outlined" aria-hidden="true">edit</span>`
      + `<span class="pv-rename-spinner" aria-hidden="true"></span></button>`;
  }

  // The icons on screen for `name` take (or leave) the saving state.
  function markSaving(name, on) {
    const entry = typeof PV !== "undefined" && PV.items ? PV.items.find((e) => e.name === name) : null;
    const shown = displayOf(entry) || name;
    for (const b of document.querySelectorAll(`.pv-rename-btn[data-ds="${cssEsc(name)}"]`)) {
      b.classList.toggle("is-saving", on);
      b.title = on ? SAVING_TITLE : "Rename";
      b.setAttribute("aria-label", on ? `Saving the new name for ${shown}` : `Rename ${shown}`);
      if (on) { b.setAttribute("aria-busy", "true"); b.setAttribute("aria-disabled", "true"); }
      else { b.removeAttribute("aria-busy"); b.removeAttribute("aria-disabled"); }
    }
  }

  /** Wire the icon app.js drew into `container` (a .plate or a table row). */
  function wire(container, d, kind) {
    const btn = container && container.querySelector(".pv-rename-btn");
    if (!btn) return;
    btn.addEventListener("click", (e) => {
      // The plate's / row's own click opens the dataset; this one must not.
      e.stopPropagation();
      e.preventDefault();
      if (pending.has(d.name)) return;       // its new name is still being saved
      begin(btn, d, kind === "row" ? "row" : "plate", container);
    });
  }

  function begin(btn, d, kind, container) {
    if (pending.has(d.name)) return;
    if (live()) {
      if (active.btn === btn) { active.input.focus({ preventScroll: true }); return; }
      cancel({ focus: false });
      // Ending that edit ran the render it had held back, which may have
      // rebuilt this plate or row: carry on with its new icon.
      if (!btn.isConnected) {
        btn = findButton(d.name);
        if (!btn) return;
        container = btn.closest(kind === "row" ? "tr" : ".plate");
        d = (typeof PV !== "undefined" && PV.items.find((e) => e.name === d.name)) || d;
        if (!container) return;
      }
    }
    const host = btn.parentElement;
    const nameEl = host && host.querySelector(kind === "row" ? ".cell-title-text" : ".plate-name");
    if (!host || !nameEl) return;
    // The plates' ⋯ menus close on any outside click, which this button's
    // stopPropagation keeps from reaching their document listener.
    document.querySelectorAll(".plate-menu-pop.open, .plate-menu.open").forEach((o) => o.classList.remove("open"));

    const display = displayOf(d);
    const editor = document.createElement("span");
    editor.className = `pv-rename-editor pv-rename-editor--${kind}`;
    const input = document.createElement("input");
    input.type = "text";
    input.className = "pv-rename-input";
    input.value = display;
    input.spellcheck = false;
    input.autocomplete = "off";
    input.setAttribute("autocapitalize", "off");
    input.setAttribute("enterkeyhint", "done");
    input.setAttribute("aria-label", "Dataset name");
    const spinner = document.createElement("span");
    spinner.className = "pv-rename-spinner";
    spinner.setAttribute("aria-hidden", "true");
    editor.append(input, spinner);
    const help = (typeof PARAM_HELP !== "undefined" && PARAM_HELP.button)
      ? PARAM_HELP.button("Dataset name", HELP_TEXT, { cls: "pv-rename-help pv-help-flush" }) : null;
    if (help) editor.appendChild(help);

    const status = document.createElement(kind === "row" ? "span" : "p");
    status.className = "status err pv-rename-status";
    status.id = `pv-rename-status-${Date.now().toString(36)}`;
    status.setAttribute("role", "status");
    status.hidden = true;

    host.insertBefore(editor, btn);
    host.classList.add("is-editing");
    host.after(status);
    container.classList.add("is-renaming");

    const a = { d, name: d.name, display, kind, container, host, nameEl, btn, editor, input, status,
                saving: false, elsewhere: null };
    active = a;

    // Escape anywhere in the editor (the input or its "?"; an open description
    // takes the first Escape itself, see paramHelp.js); Enter in the input only,
    // since on the "?" it opens the description. Escape while the request runs
    // puts the name back and leaves the request to finish (see save()).
    editor.addEventListener("keydown", (e) => {
      if (e.isComposing || e.keyCode === 229) return;          // an IME is still composing
      if (e.key === "Escape") {
        e.preventDefault(); e.stopPropagation();
        cancel({ focus: true });
      } else if (e.key === "Enter" && e.target === input) {
        e.preventDefault(); e.stopPropagation();
        save();
      }
    });
    input.addEventListener("input", () => {
      if (!a.status.hidden) showStatus(a, "");
      if (kind === "row") sizeRowInput(input);
    });
    editor.addEventListener("focusout", (e) => {
      if (active !== a) return;
      const to = e.relatedTarget;
      if (to && a.editor.contains(to)) return;
      // Decided once focus has landed: a press on the "?"'s open description
      // (portaled to <body>) blurs to <body> before its click hands focus back.
      setTimeout(() => {
        if (active !== a) return;
        if (!document.hasFocus()) return;                       // the window lost focus: keep editing
        const now = document.activeElement;
        if (now && a.editor.contains(now)) return;
        const pop = typeof PARAM_HELP !== "undefined" ? document.getElementById(PARAM_HELP.POP_ID) : null;
        if (pop && !pop.hidden && lastDown && pop.contains(lastDown)) return;
        cancel({ focus: false });
      }, 0);
    });

    if (kind === "row") sizeRowInput(input);
    input.focus({ preventScroll: true });
    input.select();
  }

  // The Table's input grows with its text (mono face: one ch per character,
  // plus the headline tracking the cell uses), within reason.
  function sizeRowInput(input) {
    const n = Math.max(12, Math.min(48, (input.value || "").length + 2));
    input.style.width = `calc(${n}ch + ${n} * var(--tracking-eye, 0.18em) + 14px)`;
  }

  function showStatus(a, text) {
    a.status.textContent = text || "";
    a.status.hidden = !text;
    if (text) {
      a.input.setAttribute("aria-invalid", "true");
      a.input.setAttribute("aria-describedby", a.status.id);
    } else {
      a.input.removeAttribute("aria-invalid");
      a.input.removeAttribute("aria-describedby");
    }
  }

  function setBusy(a, on) {
    a.saving = !!on;
    a.input.readOnly = !!on;
    if (on) {
      a.input.setAttribute("aria-disabled", "true");
      a.editor.setAttribute("aria-busy", "true");
    } else {
      a.input.removeAttribute("aria-disabled");
      a.editor.removeAttribute("aria-busy");
    }
    a.editor.classList.toggle("is-busy", !!on);
  }

  // Take the editor away and put the name and the icon back as they were.
  function teardown(a) {
    if (a.editor.isConnected) a.editor.remove();
    if (a.status.isConnected) a.status.remove();
    a.host.classList.remove("is-editing");
    a.container.classList.remove("is-renaming");
    if (active === a) active = null;
  }

  // The open editor, or null. An editor something else took out of the page
  // is let go of, so it can never hold Home's renders back for good (a
  // request it started runs on regardless, see save()).
  function live() {
    if (active && !active.editor.isConnected) {
      const a = active;
      teardown(a);
      setTimeout(flushRender, 0);
    }
    return active;
  }

  // A render Home skipped while the editor was open (see app.js render()).
  function flushRender() {
    if (typeof flushDeferredRender === "function") flushDeferredRender();
  }
  // An edit a press ended (a click away) lets that press finish first: the
  // render would rebuild the plates under the pointer and the click it makes
  // (on another plate, another icon) would land on nothing.
  let pointerDown = false, flushAfterPress = false;
  function flushSoon() {
    if (!pointerDown) { flushRender(); return; }
    flushAfterPress = true;
    setTimeout(() => { if (flushAfterPress) { flushAfterPress = false; flushRender(); } }, 1500);
  }
  const pressEnded = () => {
    pointerDown = false;
    if (flushAfterPress) { flushAfterPress = false; setTimeout(flushRender, 0); }   // after its click
  };
  document.addEventListener("pointerup", pressEnded, true);
  document.addEventListener("pointercancel", pressEnded, true);

  /** The visible edit icon of dataset `name`, if Home shows one. */
  function findButton(name) {
    const all = document.querySelectorAll(`.pv-rename-btn[data-ds="${cssEsc(name)}"]`);
    for (const b of all) if (visible(b)) return b;
    return null;
  }

  function focusButton(name, fallback) {
    const b = (fallback && visible(fallback)) ? fallback : findButton(name);
    if (b) { try { b.focus({ preventScroll: true }); } catch (_) {} }
    return !!b;
  }

  // The editor goes and the name and icon come back. A request already sent
  // keeps running: its icon shows the saving state until the server answers,
  // and save() applies that answer (the rename, or a toast with its refusal).
  function cancel(opts) {
    const a = active;
    if (!a) return false;
    teardown(a);
    flushSoon();
    if (opts && opts.focus) focusButton(a.name, a.btn);
    return true;
  }

  // The rename request, with apiJSON's error shape (util.js apiError) and an
  // abort signal for the timeout.
  async function renameRequest(name, title, signal) {
    const path = `/api/datasets/${encodeURIComponent(name)}/rename`;
    const r = await fetch(path, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title }), signal: signal || undefined,
    });
    if (!r.ok) {
      let payload = null;
      try { payload = await r.json(); } catch (_) { payload = null; }
      if (typeof apiError === "function") throw apiError(path, r.status, payload);
      throw Object.assign(new Error(`${path} → HTTP ${r.status}`), { status: r.status, payload });
    }
    return r.json();
  }

  const timeoutText = () => `No answer from the server after ${Math.round(API.saveTimeoutMs / 1000)} seconds, `
    + "so the page stopped waiting. The rename may still finish: refresh the list in a moment to see.";
  // Whether focus sits on dataset `name`'s edit icon (a detached save's owner).
  const onIconOf = (name) => {
    const el = document.activeElement;
    return !!(el && el.classList && el.classList.contains("pv-rename-btn") && el.dataset.ds === name);
  };

  async function save() {
    const a = active;
    if (!a || a.saving) return;
    const typed = a.input.value;
    if (normTitle(typed) === normTitle(a.display)) { cancel({ focus: true }); return; }
    setBusy(a, true);
    showStatus(a, "");
    pending.set(a.name, a);
    markSaving(a.name, true);           // hidden behind the editor; shows if the editor goes first
    let res = null, err = null, timedOut = false;
    const ctl = typeof AbortController === "function" ? new AbortController() : null;
    const timer = ctl ? setTimeout(() => { timedOut = true; ctl.abort(); }, API.saveTimeoutMs) : 0;
    try { res = await renameRequest(a.name, typed, ctl && ctl.signal); }
    catch (e) { err = e; }
    clearTimeout(timer);
    if (pending.get(a.name) === a) pending.delete(a.name);
    markSaving(a.name, false);
    setBusy(a, false);
    // Is the editor still on screen, or did Escape / a click away take it?
    const open = active === a && a.editor.isConnected;
    if (err || !res || typeof res.name !== "string" || !ID_RE.test(res.name)) {
      if (a.elsewhere) {                 // another tab renamed it while this request ran
        const hadFocus = open ? a.editor.contains(document.activeElement) : onIconOf(a.name);
        if (open) teardown(a);
        flushRender();
        if (typeof toast === "function") toast("This dataset was just renamed in another tab.", "warn");
        if (hadFocus) focusButton(a.elsewhere.name);
        return;
      }
      const sentence = timedOut ? timeoutText()
        : errorText(err || { status: 200, payload: { error: "The server's answer named no dataset." } });
      if (open) { showStatus(a, sentence); a.input.focus({ preventScroll: true }); }
      else if (typeof toast === "function") toast(sentence, "err");
      return;
    }
    // The server renamed it: whatever happened to the editor, the page follows.
    // Focus moves to the renamed icon only from the editor, or from the icon
    // that was showing the save; anywhere else the person has moved on.
    const hadFocus = open ? (a.editor.contains(document.activeElement) || document.activeElement === document.body)
      : onIconOf(a.name);
    if (open) teardown(a);
    const msg = {
      type: MSG_TYPE,
      old: typeof res.old === "string" && res.old ? res.old : a.name,
      name: res.name,
      title: typeof res.title === "string" ? res.title : normTitle(typed),
    };
    if (msg.old !== msg.name) migrateStorage(msg.old, msg.name);
    applyRename(msg, { local: true });
    post(msg);
    if (hadFocus || (open && document.activeElement === document.body)) focusButton(msg.name);
  }

  // Blur, Tab, a click outside, the ring moving: the edit goes (never saves;
  // a request already sent finishes on its own, see cancel()).
  function cancelActive() { return cancel({ focus: false }); }

  /**
   * True when a click on a plate / table row belongs to the rename UI and must
   * not open the dataset: a press on the icon, the editor or its status line,
   * or the click-away that ended an edit of that same dataset.
   */
  function ownsClick(e, name) {
    const t = e && e.target;
    if (t && t.closest && t.closest(".pv-rename-btn, .pv-rename-editor, .pv-rename-status")) return true;
    if (swallow && swallow.name === name && performance.now() - swallow.t < 2000) { swallow = null; return true; }
    return false;
  }

  document.addEventListener("pointerdown", (e) => {
    lastDown = e.target;
    pointerDown = true;
    swallow = null;
    const a = active;
    if (a && !a.editor.contains(e.target) && a.container.contains(e.target)) {
      swallow = { name: a.name, t: performance.now() };
    }
  }, true);

  // ------------------------------------------------ applying a rename -----
  // THUMBS keeps every preview <img> under the dataset it shows (data-ds) and
  // the stored PNG it came from; the chooser's and the Showcase card's <img>
  // persist across renders, so they are moved rather than waiting for a rebuild.
  function rekeyThumbs(old, name) {
    if (typeof THUMBS === "undefined" || !THUMBS._els) return;
    const from = `/datasets/${encodeURIComponent(old)}/`, to = `/datasets/${encodeURIComponent(name)}/`;
    let hit = false;
    for (const img of THUMBS._els) {
      if (!img || !img.dataset || img.dataset.ds !== old) continue;
      hit = true;
      img.dataset.ds = name;
      const o = img.dataset.origSrc || "";
      if (o.startsWith(from)) img.dataset.origSrc = to + o.slice(from.length);
    }
    if (hit && typeof THUMBS.refreshForDataset === "function") THUMBS.refreshForDataset(name);
  }

  // Decoded or downloaded copies kept for the page's life under the name (or a
  // URL holding it) move with it. Whatever already sat under the NEW name came
  // from a dataset that has since been renamed away or deleted, and is dropped
  // rather than served as this one's.
  function rekeyCaches(old, name) {
    const C = typeof QCVIOLINCORE !== "undefined" ? QCVIOLINCORE._cache : null;
    if (C instanceof Map) {
      const hit = C.get(old);
      C.delete(name);
      if (hit) { C.delete(old); C.set(name, hit); }
    }
    if (typeof SHARED_BUFFERS !== "undefined" && SHARED_BUFFERS instanceof Map) {
      const from = `/datasets/${encodeURIComponent(old)}/`, to = `/datasets/${encodeURIComponent(name)}/`;
      for (const k of [...SHARED_BUFFERS.keys()]) if (k.startsWith(to)) SHARED_BUFFERS.delete(k);
      for (const [k, v] of [...SHARED_BUFFERS]) {
        if (!k.startsWith(from)) continue;
        SHARED_BUFFERS.delete(k);
        SHARED_BUFFERS.set(to + k.slice(from.length), v);
      }
    }
  }

  // The Showcase compares the selection by name: told the same specimen under
  // a new name, it would set it down again. Moving its record first makes the
  // next SPECIMEN.show() relabel the specimen in place.
  function rekeySpecimen(old, name) {
    if (typeof PLINTH_ASSETS !== "undefined" && PLINTH_ASSETS.forget) { PLINTH_ASSETS.forget(old); PLINTH_ASSETS.forget(name); }
    if (typeof SPECIMEN === "undefined" || !SPECIMEN.state) return;
    const st = SPECIMEN.state;
    if (st.name === old) st.name = name;
    if (st.ready === old) st.ready = name;
    try { const o = SPECIMEN.object; if (o && o.name === old) o.name = name; } catch (_) {}
    const t = document.getElementById("pl-title");
    if (t && t.getAttribute("title") === old) t.setAttribute("title", name);
  }

  // A viewer (this tab's, even behind Home) holding the dataset follows it:
  // its identity, the header, and where its modules build URLs and storage
  // keys from. Every file still answers under the old name for the rest of the
  // server's run, so nothing has to reload.
  function followInViewer(old, name, title) {
    if (typeof VIEWER === "undefined" || !VIEWER || !VIEWER.meta || VIEWER.meta.name !== old) return false;
    VIEWER.meta.name = name;
    VIEWER.meta.title = title;
    followModules(old, name, title);
    const el = document.getElementById("viewer-name");
    if (el) { el.textContent = title || name; el.title = title || name; }
    return true;
  }

  // The viewer's modules that keep the dataset's name for themselves (URLs,
  // storage keys), once VIEWER.meta carries the new one.
  function followModules(old, name, title) {
    if (old === name) {
      if (typeof ATLAS !== "undefined" && ATLAS && ATLAS.name === name) {
        for (const m of [ATLAS.atlasMeta, ATLAS.meta]) if (m) m.title = title;
      }
      return;
    }
    if (typeof ATLAS !== "undefined" && ATLAS && ATLAS.name === old) {
      // A recomposition rebuilds VIEWER.meta from atlasMeta: it has to carry
      // the new name too, or the next section change would bring the old back.
      ATLAS.name = name;
      for (const m of [ATLAS.atlasMeta, ATLAS.meta]) {
        if (m && (typeof VIEWER === "undefined" || m !== VIEWER.meta)) { m.name = name; if (title != null) m.title = title; }
      }
      // The composition fingerprint the Assistant's atlas selections carry
      // hashes the dataset's name, and the cached one was made with the old
      // name for this same composition version: drop it (null reads as "not
      // ready", never a stale value) and compute it afresh.
      if (typeof ATLAS._refreshFingerprint === "function") {
        ATLAS._fingerprintCache = { version: -1, value: null };
        ATLAS._refreshFingerprint();
      }
    }
    const IT = window.PVImageTiles, B = window.PVBoundaries, T = window.PVTranscripts;
    if (IT && IT.datasetName === old) IT.datasetName = name;
    if (B && B.dsName === old) B.dsName = name;
    if (T && T.datasetName === old) T.datasetName = name;
    if (typeof VIEWER !== "undefined" && VIEWER && VIEWER._initialOrbit && VIEWER._initialOrbit.name === old) {
      VIEWER._initialOrbit.name = name;
    }
  }

  /**
   * A #dataset/<asked> link to a name the dataset no longer has opened it all
   * the same (the server answers an old name for the rest of its run), and
   * VIEWER.meta, read from its meta.json, carries the current name. The rest of
   * the viewer follows that name, and so does the address bar: once the server
   * restarts, only the current name answers.
   */
  function adoptAlias(asked, name) {
    if (!asked || !name || asked === name || !ID_RE.test(name)) return false;
    followModules(asked, name, null);           // (layerAttach.js took the name from meta.json itself)
    replaceHash(asked, name);
    return true;
  }

  // The viewer header's "+" (layerAttach.js) follows the open dataset by name
  // and checks it against VIEWER.meta.name. Its own hook wins when it has one;
  // otherwise the name is moved where it keeps it, nothing is closed or reset.
  function followInLayers(old, name, title) {
    const LA = window.LAYER_ATTACH;
    if (!LA) return;
    if (typeof LA.onDatasetRenamed === "function") { LA.onDatasetRenamed(old, name, title); return; }
    if (LA.dataset !== old) return;
    LA.dataset = name;
    LA.title = title || name;
    if (LA.info && LA.info.name === old) { LA.info.name = name; LA.info.title = title; }
    if (LA.openState && LA.openState.dataset === old) LA.openState.dataset = name;
    for (const f of Object.values(LA.forms || {})) if (f && f.dataset === old) f.dataset = name;
    if (LA.jobs instanceof Map) for (const j of LA.jobs.values()) if (j && j.dataset === old) j.dataset = name;
    try {
      if (typeof LA.syncHeader === "function") LA.syncHeader();
      if (LA.openState && typeof LA.render === "function") LA.render();
    } catch (_) { /* its next own redraw catches up */ }
  }

  // #dataset/<old>[...] -> #dataset/<new>[...]. replaceState fires neither
  // hashchange nor popstate, so app.js's syncHash() never reopens the viewer.
  function replaceHash(old, name) {
    if (old === name) return false;
    const m = (location.hash || "").match(/^#dataset\/([^/]+)(.*)$/);
    if (!m) return false;
    let cur;
    try { cur = decodeURIComponent(m[1]); } catch (_) { return false; }
    if (cur !== old) return false;
    try {
      history.replaceState(history.state, "", `${location.pathname}${location.search}#dataset/${encodeURIComponent(name)}${m[2]}`);
      return true;
    } catch (_) { return false; }
  }

  /**
   * Move this tab's state from `old` to `name` (see the list at the top).
   * `local`: this tab did the rename (it already migrated localStorage).
   */
  function applyRename(msg, opts) {
    const { old, name, title } = msg;
    const local = !!(opts && opts.local);
    const renamed = old !== name;
    // A rename of the same dataset started here: its name is gone from under
    // it. A request in flight learns it (save() says so when it is refused);
    // an editor still being typed in closes.
    if (!local) {
      const p = pending.get(old);
      if (p) p.elsewhere = msg;
      if (active && active.name === old && !active.saving) {
        const hadFocus = active.editor.contains(document.activeElement);
        teardown(active);
        if (typeof toast === "function") toast("This dataset was just renamed in another tab.", "warn");
        if (hadFocus) setTimeout(() => focusButton(name), 0);
      }
    }
    if (renamed) { rekeyThumbs(old, name); rekeySpecimen(old, name); rekeyCaches(old, name); }
    followInViewer(old, name, title);
    followInLayers(old, name, title);
    replaceHash(old, name);
    // app.js state and the home page (renders, then asks the server again).
    if (typeof appDatasetRenamed === "function") appDatasetRenamed(old, name, title, { local });
  }

  // ------------------------------------------------------- the channel ----
  let channel = null;
  function post(msg) {
    try { if (channel) channel.postMessage({ type: MSG_TYPE, old: msg.old, name: msg.name, title: msg.title }); }
    catch (_) { /* a tab that cannot hear it picks the rename up on its next list refresh */ }
  }
  function valid(m) {
    return !!m && m.type === MSG_TYPE
      && typeof m.old === "string" && ID_RE.test(m.old)
      && typeof m.name === "string" && ID_RE.test(m.name)
      && typeof m.title === "string";
  }
  try {
    if (typeof BroadcastChannel === "function") {
      channel = new BroadcastChannel(CHANNEL);
      channel.addEventListener("message", (ev) => {
        const m = ev && ev.data;
        if (valid(m)) applyRename({ old: m.old, name: m.name, title: m.title }, { local: false });
      });
    }
  } catch (_) { channel = null; }

  const API = {
    buttonHtml, wire, begin, cancelActive, ownsClick, migrateStorage, applyRename, adoptAlias,
    // How long a rename request may run before the page stops waiting for it.
    saveTimeoutMs: 60000,
    isEditing: () => !!live(),
    /** Names whose rename request is still running. */
    pendingNames: () => [...pending.keys()],
    /** The dataset whose edit icon has focus right now (app.js keeps it across a re-render). */
    focusedButton() {
      const el = document.activeElement;
      return el && el.classList && el.classList.contains("pv-rename-btn") ? el.dataset.ds || null : null;
    },
    refocus(name) {
      const el = document.activeElement;
      if (el && el !== document.body && el.isConnected) return false;
      return focusButton(name);
    },
    STORAGE_KEYS, RESERVED_KEYS, HELP_TEXT,
    get active() { return active ? { name: active.name, kind: active.kind, saving: active.saving } : null; },
  };
  return API;
})();
window.DATASET_RENAME = DATASET_RENAME;
