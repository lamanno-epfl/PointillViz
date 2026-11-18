"use strict";

// PORTALWINGS — the viewer's chrome as the walls of the Spatial window's room.
//
// The Split View chooser's Spatial window looks into a room: the cell object stands in it
// (portalwindow.js), and its walls are the viewer's own chrome — the sidebar with its tab rail and
// the Cell Types legend as the LEFT wall, hinged on the window's left edge and slanted into the
// room; the header as the CEILING, hinged on the top edge. chooserstage.js places them (card-local
// corners, re-projected through the window whenever the card moves), so orbiting the gallery shows
// more or less of them, and on entry the real sidebar and header fold out of exactly these walls
// (portaltransition.js uiStyles).
//
// Both walls are built here as static DOM in the capture's reference layout (1440 × 900: a 54 px
// header, a 56 px tab rail, a 340 px panel) from what the chooser already has — meta.json for the
// tabs and the cell types, the plinth sample for their counts — never from the viewer, which is not
// open. The real CSS classes are used, so the walls look like the viewer will.
const PORTALWINGS = (() => {
  const REF = { W: 1440, H: 900, header: 54, strip: 56, panel: 340 };   // style.css --header-height / --tabstrip-width / --sidebar-width
  const S = { token: 0, ctl: null };

  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const fmt = (n) => (typeof fmtCells === "function" ? fmtCells(n) : String(n));
  const fmtN = (n) => (typeof fmtNum === "function" ? fmtNum(n) : String(n));

  // The tab rail the viewer would build for this dataset (tabs.js TABS.build: by priority, the
  // pinned Stats/Tools last behind a spacer), from each module's own visibility rule.
  function tabList(meta) {
    const T = typeof TABS !== "undefined" ? TABS : null;
    const fallback = [{ id: "types", icon: "cell_tower", label: "Types" }, { id: "genes", icon: "genetics", label: "Genes" }, { id: "stats", icon: "bar_chart", label: "Stats" }, { id: "tools", icon: "construction", label: "Tools" }];
    if (!T || !Array.isArray(T.registry) || !T.registry.length) return fallback;
    const ordered = T.registry.slice().sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999));
    const ctx = { meta, fields: {}, geneIndex: null };
    const visible = ordered.filter((mod) => { try { return !mod.visible || mod.visible(meta, ctx); } catch (_) { return false; } });
    const pinned = new Set(["stats", "tools"]);
    const layout = [...visible.filter((m) => !pinned.has(m.id)), ...visible.filter((m) => pinned.has(m.id))];
    return layout.map((m) => ({ id: m.id, icon: m.icon, label: m.label, pinned: pinned.has(m.id) }));
  }

  // The left wall: the whole sidebar column of the reference layout, the header's band above it
  // (the ceiling hides that band at rest; the real sidebar starts below it).
  function sidebar(meta, counts) {
    const el = document.createElement("div");
    el.className = "pt-wing pt-wing-side";
    el.style.width = (REF.strip + REF.panel) + "px"; el.style.height = REF.H + "px";
    const band = document.createElement("div");
    band.className = "pt-wing-band";
    band.innerHTML = `<span></span><span></span>`;
    const body = document.createElement("div");
    body.className = "pt-wing-body";
    const tabs = tabList(meta);
    const strip = document.createElement("nav");
    strip.className = "tab-strip";
    const firstPinned = tabs.find((t) => t.pinned);
    for (const t of tabs) {
      if (t === firstPinned && tabs[0] !== t) {
        const sp = document.createElement("div");
        sp.className = "tab-strip-spacer";
        sp.style.cssText = "flex:1 1 auto; min-height:8px; margin-top:8px; border-top:1px solid var(--border)";
        strip.appendChild(sp);
      }
      const b = document.createElement("button");
      b.type = "button"; b.tabIndex = -1;
      b.className = "tab-strip-btn" + (t.id === "types" ? " active" : "");
      b.innerHTML = `<span class="material-symbols-outlined">${esc(t.icon)}</span><span>${esc(t.label)}</span>`;
      strip.appendChild(b);
    }
    const panel = document.createElement("div");
    panel.className = "tab-panel active";
    const types = Array.isArray(meta.cell_types) ? meta.cell_types : [], colors = meta.cell_type_colors || {};
    const rows = types.map((name, i) => {
      const c = Array.isArray(colors) ? colors[i] : colors[name];
      const n = counts && Number.isFinite(counts[i]) ? counts[i] : null;
      return `<li><span class="swatch" style="background:${esc(c || "var(--border)")}"></span><span class="label">${esc(name)}</span><span class="count">${n != null ? fmt(n) : ""}</span></li>`;
    }).join("");
    panel.innerHTML = `
      <div class="panel-head"><span class="title">Cell types</span>${meta.celltype_obs ? `<span class="sub">obs.${esc(meta.celltype_obs)}</span>` : ""}</div>
      <div class="panel-actions" style="gap:4px"><button type="button" tabindex="-1" class="btn-mini active" aria-pressed="true">Cells</button><button type="button" tabindex="-1" class="btn-mini" aria-pressed="false">Markers</button></div>
      <div class="panel-head"><span class="title">Cell types</span></div>
      <div class="panel-actions"><button type="button" tabindex="-1" class="btn-mini">All</button><button type="button" tabindex="-1" class="btn-mini">None</button><input class="input filter" tabindex="-1" readonly placeholder="Search cell types…"></div>
      <ul class="legend">${rows}</ul>`;
    body.appendChild(strip); body.appendChild(panel);
    el.appendChild(band); el.appendChild(body);
    return { el, W: REF.strip + REF.panel, H: REF.H, ui: { x0: 0, y0: REF.header, x1: REF.strip + REF.panel, y1: REF.H }, rows: types.length };
  }

  // The ceiling: the viewer's header, as it stands in the document (its DOM is static), with this
  // dataset's name and figures (viewer.js writes the same line when it opens).
  function header(meta) {
    const el = document.createElement("div");
    el.className = "pt-wing pt-wing-top";
    el.style.width = REF.W + "px"; el.style.height = REF.header + "px";
    const src = document.querySelector("#view-viewer > .viewer-header");
    const title = meta.title || meta.name || "";
    const stats = [
      Number.isFinite(meta.n_cells) ? `${fmt(meta.n_cells)} cells` : "",
      meta.spatial && meta.spatial.mode ? (meta.spatial.mode === "none" ? "non-spatial" : meta.spatial.mode) : "",
      meta.n_sections > 1 ? `${meta.n_sections} sections` : "",
      meta.genes && meta.genes.n_genes ? `${fmtN(meta.genes.n_genes)} genes` : "",
    ].filter(Boolean);
    if (src) {
      const c = src.cloneNode(true);
      c.querySelectorAll("[id]").forEach((n) => { n.dataset.wingOf = n.id; n.removeAttribute("id"); });
      c.querySelectorAll("button, a, input, select, [tabindex]").forEach((n) => { n.tabIndex = -1; });
      const nm = c.querySelector("[data-wing-of='viewer-name']"), st = c.querySelector("[data-wing-of='viewer-stats']");
      if (nm) nm.textContent = title;
      if (st) st.textContent = stats.length ? "·  " + stats.join("  ·  ") : "";
      const chip = c.querySelector("[data-wing-of='celltype-focus-chip']");
      if (chip) chip.style.display = "none";
      el.appendChild(c);
    } else {
      el.innerHTML = `<header class="app-header viewer-header"><span class="pv-logo viewer-pv-logo" aria-hidden="true">PointillViz</span><div class="viewer-title"><span>${esc(title)}</span><span class="dim">${esc(stats.length ? "·  " + stats.join("  ·  ") : "")}</span></div></header>`;
    }
    return { el, W: REF.W, H: REF.header, ui: { x0: 0, y0: 0, x1: REF.W, y1: REF.header } };
  }

  // Cells per type from the plinth sample (its own type order, by name), scaled to the dataset.
  function countTypes(pts, asset, meta) {
    const names = Array.isArray(asset.cell_types) ? asset.cell_types : [];
    const types = Array.isArray(meta.cell_types) ? meta.cell_types : [];
    if (!names.length || !types.length || !pts || !pts.t) return null;
    const raw = new Float64Array(names.length);
    for (let i = 0; i < pts.n; i++) { const t = pts.t[i]; if (t < names.length) raw[t]++; }
    const k = asset.n_cells && pts.n ? asset.n_cells / pts.n : 1;
    const byName = new Map(names.map((n, i) => [n, raw[i]]));
    return types.map((n) => (byName.has(n) ? Math.round(byName.get(n) * k) : NaN));
  }

  /**
   * Builds both walls for `name`. Resolves with { name, side, top } — each { el, W, H, ui } with
   * `el` a detached static element of W×H reference px and `ui` the rectangle of it (reference px)
   * the real viewer element corresponds to — or null when nothing is known about the dataset.
   * A later build or cancel() drops a build in flight (results are matched by token).
   */
  async function build(name, entry) {
    if (!name) return null;
    const my = ++S.token;
    if (S.ctl) { try { S.ctl.abort(); } catch (_) { /* already */ } }
    S.ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const signal = S.ctl && S.ctl.signal;
    let meta = null;
    try { meta = typeof fetchMeta === "function" ? await fetchMeta(name) : null; } catch (_) { meta = null; }
    if (my !== S.token) return null;
    if (!meta) {
      if (!entry) return null;
      meta = { name, title: entry.title, n_cells: entry.n_cells, n_sections: entry.n_sections, cell_types: [], spatial: { mode: entry.spatial_mode }, genes: entry.n_genes ? { n_genes: entry.n_genes } : null };
    }
    let counts = null;
    const A = window.PLINTH_ASSETS;
    if (A && Array.isArray(meta.cell_types) && meta.cell_types.length) {
      try {
        const st = await A.status(name, { wait: true, signal });
        if (my !== S.token) return null;
        if (st && st.status === "ready" && st.asset && st.asset.files && st.asset.files.points) {
          const pts = await A.points(st);
          if (my !== S.token) return null;
          counts = countTypes(pts, st.asset, meta);
        }
      } catch (_) { counts = null; }
    }
    if (my !== S.token) return null;
    return { name, side: sidebar(meta, counts), top: header(meta) };
  }
  function cancel() { S.token++; if (S.ctl) { try { S.ctl.abort(); } catch (_) { /* already */ } S.ctl = null; } }

  window.PORTALWINGS = { build, cancel, REF };
  return window.PORTALWINGS;
})();
