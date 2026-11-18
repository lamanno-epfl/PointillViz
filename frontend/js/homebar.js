// PointillViz: the home page's top bar. Starts its field of points (homefield.js) and
// raises the scrim once specimens are passing under the bar. The controls' own actions
// are in app.js.
(function () {
  "use strict";

  const bar = document.getElementById("home-bar");
  if (!bar) return;

  const main = document.querySelector("#view-home main");
  if (main) {
    const sync = () => bar.classList.toggle("is-under", main.scrollTop > 2);
    main.addEventListener("scroll", sync, { passive: true });
    sync();
  }

  // The Assistant opens lower on this page than on the others, below the controls
  // (homebar.css), and it can be open while the page changes: unless it has been
  // moved by hand, it goes where it would have opened.
  const home = document.getElementById("view-home");
  new MutationObserver(() => {
    if (window.PANEL_INTERACTIONS) window.PANEL_INTERACTIONS._reclampAll();
  }).observe(home, { attributes: true, attributeFilter: ["class"] });

  if (window.HOME_FIELD) window.HOME_FIELD.start(bar);
})();
