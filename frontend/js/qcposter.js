"use strict";

// QCPOSTER — the Sample Quality Control page as a free-standing sign.
//
// The Split View chooser's QC window shows a billboard standing in the dark room behind the frame
// (chooserstage.js). Its face is the REAL QC page content — the dataset summary cards, the per-cell
// distributions, the Cell Complexity row with the top genes, the distributions by annotation —
// rendered by the very modules the QC page uses (QCCARDS, the distribution cards, CELLQC, QCVIOLIN)
// into an off-screen host at the page's own width, then frozen: the DOM is cloned (crisp text at
// any size, no raster), every drawn <canvas> is copied pixel for pixel, and the live modules are
// released so the real page can mount them again untouched. The poster is a picture of the page
// in DOM form; it reacts to nothing itself — the room moves it.
//
// Nothing of the viewer is loaded for it: qc.json is the chooser's cached copy; the complexity and
// annotation cards read cells.bin and the QC sidecar, which the chooser's QC preview already holds
// in the browser's cache. When the real QC page already shows the dataset, its content is cloned
// instead and no module is touched.
const QCPOSTER = (() => {
  const HOST_WIDTH = 1600;            // room for the widest shell layout: the shell takes its own width (.qc-shell[data-metric-count], 720 / 1020 / 1200 px) — the real page's at this count, so the entry can land the poster 1:1 on it
  const SETTLE_FRAMES = 3;            // frames the live modules get to draw their canvases
  const S = { token: 0, host: null, mounted: false };

  const settle = (n) => new Promise((res) => { const step = (k) => (k <= 0 ? res() : requestAnimationFrame(() => step(k - 1))); step(n); });

  // Pixels of a drawn <canvas> survive cloneNode only by copying them.
  function freezeCanvases(src, dst) {
    const a = src.querySelectorAll("canvas"), b = dst.querySelectorAll("canvas");
    for (let i = 0; i < a.length && i < b.length; i++) {
      const s = a[i], d = b[i];
      if (!(s.width > 0 && s.height > 0)) continue;
      d.width = s.width; d.height = s.height;
      d.style.width = s.style.width || getComputedStyle(s).width; d.style.height = s.style.height || getComputedStyle(s).height;
      try { d.getContext("2d").drawImage(s, 0, 0); } catch (_) { /* tainted or lost: stays blank */ }
    }
  }
  // (only what the poster itself mounted is released — the modules are singletons, and the real
  //  page's own mount must stay untouched)
  function releaseModules() {
    if (!S.mounted) return;
    S.mounted = false;
    for (const m of ["CELLQC", "QCVIOLIN", "QCCARDS"]) { try { if (window[m] && typeof window[m].destroy === "function") window[m].destroy(); } catch (_) { /* ignore */ } }
  }
  // The real QC page, when it already shows this very dataset (visited before): its content is
  // cloned as it stands, so no module is mounted or released for the poster and the page keeps its
  // own canvases and listeners.
  function realPage(name) {
    if (typeof QC === "undefined" || !QC || QC.name !== name || QC.readyPhase !== "ready") return null;
    const sum = document.getElementById("qc-summary"), content = document.getElementById("qc-content");
    if (!sum || !content || !sum.children.length || !content.querySelector(":scope > .qc-section")) return null;
    return { sum, content, mount: QC.mountPromise || null };
  }

  /**
   * Builds the poster for `name`. Resolves with { el, width, height, anchors } — `el` a detached,
   * static element as wide as the page's shell is for its metric count (its height is the
   * content's), `anchors` the y-ranges (px from the
   * poster's top) of the summary cards, the distributions and the complexity row, so the room can
   * frame the default view on them — or null when the dataset has no QC metrics or the page's
   * helpers are not around (the capture then stays the window's picture).
   */
  async function build(name) {
    if (!name || typeof ensureQc !== "function" || typeof qcMetricList !== "function" || typeof qcMetricCard !== "function") return null;
    const my = ++S.token;
    const st = await ensureQc(name);
    if (my !== S.token) return null;
    const qc = st && st.phase === "ready" ? st.qc : null;
    const metrics = qc ? qcMetricList(qc) : [];
    if (!qc || !metrics.length) return null;
    // The violin card and the chooser's own QC preview share one per-cell load (qcviolincore): it is
    // awaited here first, so the complexity card's own read of cells.bin does not run beside it (two
    // parallel reads of a large file slow each other down).
    if (typeof QCVIOLINCORE !== "undefined" && typeof QCVIOLINCORE.load === "function") { try { await QCVIOLINCORE.load(name, qc); } catch (_) { /* the card shows its own state */ } }
    if (my !== S.token) return null;
    let page = realPage(name);
    if (page && page.mount) { try { await page.mount; } catch (_) { /* a failed card is its own placeholder */ } if (my !== S.token) return null; page = realPage(name); }
    const meta = (typeof PV !== "undefined" && PV.meta && PV.meta.get(name)) || null;
    const title = (typeof CHOOSER !== "undefined" && CHOOSER.name === name && CHOOSER.title) || (meta && meta.title) || name;

    // the page's own structure, at the page's width, laid out off screen (fixed and far left:
    // display:none would give the canvases no size)
    if (S.host) S.host.remove();
    const host = document.createElement("div");
    host.className = "qc-poster-host";
    host.setAttribute("aria-hidden", "true");
    host.style.cssText = `position:fixed;left:-20000px;top:0;width:${HOST_WIDTH}px;visibility:hidden;pointer-events:none;z-index:-1;`;
    host.innerHTML = `
      <div class="qc-poster qc-shell" data-metric-count="${Math.min(3, metrics.length)}">
        <header class="qc-shell-header">
          <div class="qc-shell-topline">
            <div class="qc-shell-titles">
              <span class="qc-heading">SAMPLE QUALITY CONTROL</span>
              <h1 class="qc-dataset-title"></h1>
            </div>
            <div class="qc-shell-actions">
              <span class="btn qc-explore"><span class="material-symbols-outlined" aria-hidden="true">north_east</span><span>EXPLORE TISSUE</span></span>
              <span class="btn qc-close"><span class="material-symbols-outlined" aria-hidden="true">close</span></span>
            </div>
          </div>
          <div class="qc-summary qc-poster-summary" aria-label="Dataset summary"></div>
        </header>
        <div class="qc-shell-divider" aria-hidden="true"></div>
        <div class="qc-shell-body"><div class="qc-content qc-poster-content"></div></div>
      </div>`;
    host.querySelector(".qc-dataset-title").textContent = title;
    document.body.appendChild(host);
    S.host = host;
    const sumHost = host.querySelector(".qc-poster-summary"), content = host.querySelector(".qc-poster-content");
    if (page) {
      // the page as it stands: the summary grid and every QC section but the data-model panel
      const sc = page.sum.cloneNode(true);
      sc.removeAttribute("id"); sc.classList.add("qc-poster-summary");
      sumHost.replaceWith(sc);
      freezeCanvases(page.sum, sc);
      let first = true;
      for (const n of Array.from(page.content.children)) {
        if (!n.classList.contains("qc-section") || n.classList.contains("adm-section")) continue;
        const c = n.cloneNode(true);
        if (first) { c.classList.add("qc-poster-dist"); first = false; }
        content.appendChild(c);
        freezeCanvases(n, c);
      }
      await settle(1);
      if (my !== S.token) { host.remove(); if (S.host === host) S.host = null; return null; }
    } else {
      content.innerHTML = `
        <section class="qc-section qc-poster-dist">
          <div class="qc-section-head">
            <h2 class="qc-section-title">PER-CELL DISTRIBUTIONS</h2>
            <span class="qc-section-sub">${typeof qcFmt === "function" ? qcFmt(qc.n_cells) : qc.n_cells} cells · all cells</span>
          </div>
          <div class="qc-cards qc-cards-${metrics.length}">${metrics.map(qcMetricCard).join("")}</div>
        </section>`;
      const jobs = [];
      S.mounted = true;
      try {
        if (typeof QCCARDS !== "undefined") jobs.push(QCCARDS.mount(sumHost, qc, name, meta));
        if (typeof CELLQC !== "undefined") jobs.push(CELLQC.mount(content, qc, name));
        if (typeof QCVIOLIN !== "undefined") jobs.push(QCVIOLIN.mount(content, qc, name));
        await Promise.all(jobs.map((p) => Promise.resolve(p).catch(() => null)));
        await settle(SETTLE_FRAMES);
      } catch (_) { /* a card that fails leaves its own placeholder */ }
      if (my !== S.token) { releaseModules(); host.remove(); if (S.host === host) S.host = null; return null; }
      // (QCCARDS.mount renames its host to .qc-sumgrid — the anchor class goes back on)
      sumHost.classList.add("qc-poster-summary");
    }
    const face = host.firstElementChild;
    const WIDTH = Math.round(face.getBoundingClientRect().width) || HOST_WIDTH;   // the shell's own width for this metric count
    // The sign's default view is the summary, the distributions and the Cell Complexity row: on the
    // page the top-genes ranking sits between the last two; on the sign the row comes first.
    const row = content.querySelector(".cqc-row-section"), rank = content.querySelector(".cqc-rank-section");
    if (row && rank && rank.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) content.insertBefore(row, rank);
    await settle(1);
    const H = Math.ceil(face.getBoundingClientRect().height) || face.offsetHeight;
    const top = face.getBoundingClientRect().top;
    const range = (sel) => { const n = face.querySelector(sel); if (!n) return null; const r = n.getBoundingClientRect(); return { y0: r.top - top, y1: r.bottom - top }; };
    const anchors = { summary: range(".qc-poster-summary"), dist: range(".qc-poster-dist"), complexity: range(".cqc-row-section"), genes: range(".cqc-rank-section"), violin: range(".qcv-section") };
    const el = face.cloneNode(true);
    freezeCanvases(face, el);
    el.querySelectorAll("[id]").forEach((n) => n.removeAttribute("id"));
    el.querySelectorAll("[tabindex], button, a").forEach((n) => { n.removeAttribute("tabindex"); n.setAttribute("tabindex", "-1"); });
    releaseModules();                        // (nothing to release when the page was cloned)
    host.remove(); if (S.host === host) S.host = null;
    return { el, width: WIDTH, height: H, anchors, source: page ? "page" : "modules" };
  }
  function cancel() { S.token++; releaseModules(); if (S.host) { S.host.remove(); S.host = null; } }

  window.QCPOSTER = { build, cancel, HOST_WIDTH };
  return window.QCPOSTER;
})();
