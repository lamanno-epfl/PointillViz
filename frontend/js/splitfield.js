// PointillViz: the Split View's masthead and its light. Starts the page's field of
// points (homefield.js) the first time the page is on screen, fits a long title to its
// line, and lets the light in a half follow the pointer (splitview.css draws it).
(function () {
  "use strict";

  const view = document.getElementById("view-chooser");
  if (!view) return;
  const host = document.getElementById("chooser-field");
  const title = document.getElementById("chooser-dataset");
  let started = false, px = 0, py = 0;

  // The title stays on its line, clear of the field's strongest points: a long one
  // comes down in size, to a floor, and only then ends in an ellipsis. Its tooltip has
  // the raw name. Measured again after each step: the face's width follows its optical
  // size, not its font size alone.
  function fitTitle() {
    if (!title || !view.classList.contains("active")) return;
    const line = title.parentElement;
    title.style.fontSize = "";
    const full = parseFloat(getComputedStyle(line).fontSize);
    const room = line.clientWidth;
    let size = full;
    for (let i = 0; i < 4 && room > 0 && title.scrollWidth > room; i++) {
      size = Math.max(full * 0.5, size * (room / title.scrollWidth) * 0.995);
      title.style.fontSize = `${size.toFixed(2)}px`;
    }
  }

  function shown() {
    if (!view.classList.contains("active")) return;
    // Not before: the field cannot be measured while the page is display:none.
    if (!started && host && window.HOME_FIELD) { started = true; HOME_FIELD.start(host, { settled: true }); }
    fitTitle();
    place();
  }

  new MutationObserver(shown).observe(view, { attributes: true, attributeFilter: ["class"] });
  if (title) new MutationObserver(fitTitle).observe(title, { childList: true, characterData: true, subtree: true });
  window.addEventListener("resize", fitTitle, { passive: true });
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitTitle);

  // The cloud is a canvas, drawn for one theme: it follows a change of theme.
  new MutationObserver(() => {
    const cloud = view.querySelector(".sv-cloud canvas");
    if (cloud && window.SPLITVIEW) SPLITVIEW._drawCloud(cloud);
  }).observe(document.body, { attributes: true, attributeFilter: ["class"] });

  // The light: where the pointer is, also when the page opens under a pointer at rest
  // (it is still on Home's Open then).
  function place() {
    view.style.setProperty("--sv-px", `${Math.round(px)}px`);
    view.style.setProperty("--sv-py", `${Math.round(py)}px`);
  }
  window.addEventListener("pointermove", (e) => {
    px = e.clientX; py = e.clientY;
    if (view.classList.contains("active")) place();
  }, { passive: true });
})();
