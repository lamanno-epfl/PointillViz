// closeApp.js — the Close button, in the top-left corner of every page.
//
// Close opens a Yes / No panel (#close-app-modal, the same modal the dataset
// delete uses). Yes sends POST /api/shutdown, and the server stops the way
// Ctrl+C in its terminal stops it, so `pixi run serve` hands the terminal back.
//
// The tab itself cannot be closed: browsers ignore window.close() for a tab
// the user opened. Once the server has stopped, #app-closed covers the page
// and says so, with the command that starts PointillViz again.
//
// The server answers this route only for the PointillViz page on this
// computer (serve.py's APP_CONTROL_ROUTES); a refusal is shown in the panel.
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);

  function setOpen(open) {
    if (typeof showModal === "function") showModal("close-app-modal", open);
    else $("close-app-modal").style.display = open ? "block" : "none";
  }

  function open() {
    const status = $("close-app-status");
    status.textContent = "";
    status.className = "status";
    $("close-app-yes").disabled = false;
    setOpen(true);
    // No is the safe default, so it takes the focus.
    setTimeout(() => $("close-app-no").focus(), 60);
  }

  function close() {
    setOpen(false);
  }

  async function confirm() {
    const yes = $("close-app-yes");
    const status = $("close-app-status");
    yes.disabled = true;
    status.textContent = "Closing…";
    status.className = "status";
    let res;
    try {
      res = await fetch("/api/shutdown", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
    } catch (e) {
      // No answer at all: nothing is listening any more, which is the goal.
      return stopped();
    }
    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).error || ""; } catch (e) { /* not JSON */ }
      status.textContent = detail || `PointillViz could not be closed (HTTP ${res.status}).`;
      status.className = "status err";
      yes.disabled = false;
      return;
    }
    stopped();
  }

  function stopped() {
    setOpen(false);
    // The command that starts it again, on the port this tab used.
    const port = location.port && location.port !== "8090" ? ` ${location.port}` : "";
    $("app-closed-cmd").textContent = `pixi run serve${port}`;
    document.body.classList.add("pv-app-closed");
    $("app-closed").hidden = false;
    document.title = "PointillViz · stopped";
  }

  function wire() {
    const btn = $("btn-close-app");
    const modal = $("close-app-modal");
    if (!btn || !modal) return;
    btn.addEventListener("click", open);
    $("close-app-no").addEventListener("click", close);
    $("close-app-yes").addEventListener("click", confirm);
    modal.querySelector(".close-app-x").addEventListener("click", close);
    modal.querySelector(".modal-backdrop").addEventListener("click", close);
    modal.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", wire);
  else wire();

  window.PVCloseApp = { open, close, confirm };
})();
