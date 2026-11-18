// PointillViz — plot parameters of an export item.
//
// A plot item is edited where the plot lives, in the edit mode of
// exportFrame.js — the plot's own panel stays usable and everything else is
// greyed and made inert, so there is one place to look and no extra window
// on top.
//
// What other parts ask of a plot item:
//   canOpen(item)   the plot can be brought back (it has a dock key, declared
//                   fields, or an opener for after a reload) — the sheet then
//                   marks its saved parameters "Open to change";
//   fieldsOf(item)  the declared fields, for the labels the sheet lists the
//                   saved parameters under;
//   open(itemId)    the same as EXPORT_FRAME.open(itemId).
const EXPORT_PARAMS = {
  isOpen() { return false; },
  item() { return null; },

  canOpen(item) {
    if (!item || !item.recipe || item.recipe.module !== "plot" || typeof EXPORT_ADD === "undefined") return false;
    const spec = EXPORT_ADD._plots.get(item.recipe.plot);
    if (spec) return !!(spec.dockKey || typeof spec.fields === "function");
    const op = EXPORT_ADD.openerOf(item.recipe.plot);
    return !!(op && op.window);
  },
  fieldsOf(item) {
    if (!item || !item.recipe || item.recipe.module !== "plot" || typeof EXPORT_ADD === "undefined") return [];
    const spec = EXPORT_ADD._plots.get(item.recipe.plot);
    if (!spec || typeof spec.fields !== "function") return [];
    try { return spec.fields() || []; } catch (_) { return []; }
  },
  open(itemId) { return (typeof EXPORT_FRAME !== "undefined") ? EXPORT_FRAME.open(itemId) : false; },
  _closed() {},
};

// Borrows a DOCKABLE_PANELS-backed panel's own live element for `host`,
// through the exact transitions its undock/dock buttons already use —
// never a rebuild, never a copy. Returns a restorer that puts it back
// exactly where it was (docked at its previous host, or floating at its
// previous screen position); returns null when the panel does not exist on
// the page right now (its tab or tool was never opened this session).
//
// Mechanics, case by case:
//   already docked   setDockHost(host) reparents it immediately (a docked
//                     panel moves the moment its target changes — the same
//                     path a rebuilt sidebar already uses).
//   already floating  setDockHost(host) only remembers the target (a
//                     floating panel never moves on its own); dock() then
//                     performs the move, through the same code its own
//                     "Dock" button runs.
// The restorer reverses whichever path was taken, and for the floating case
// goes through undock() with the exact {left, top} it was taken from, so a
// panel the user had dragged somewhere does not snap to the default spot.
function embedDockablePanel(dockKey, host) {
  if (typeof DOCKABLE_PANELS === "undefined" || !dockKey || !host) return null;
  const ctl = DOCKABLE_PANELS.get(dockKey);
  if (!ctl || typeof ctl.panel !== "function" || typeof ctl.dockHostConfig !== "function") return null;
  const panel = ctl.panel();
  if (!panel || !panel.isConnected) return null;
  const wasFloating = ctl.isFloating();
  const prevHost = ctl.dockHostConfig();
  const rect = wasFloating ? panel.getBoundingClientRect() : null;
  // No destination that means anything from inside `host` — hidden for as
  // long as the panel sits there, restored by the real dock()/undock() calls
  // below (syncDom() puts the right one back on its own).
  const hideBtn = (sel) => { const b = sel && panel.querySelector(sel); if (b) b.hidden = true; return b; };
  const undockBtn = panel.querySelector('[class$="-undock"]');
  const dockBtn = panel.querySelector('[class$="-dock"]');
  if (undockBtn) undockBtn.hidden = true;
  if (dockBtn) dockBtn.hidden = true;
  ctl.setDockHost(host);
  if (wasFloating) ctl.dock();
  if (panel.parentNode !== host) {
    // Did not actually move (no usable host, or an edge case the controller
    // refused) — leave everything as it was and report failure.
    if (undockBtn) undockBtn.hidden = ctl.isFloating();
    if (dockBtn) dockBtn.hidden = !ctl.isFloating();
    return null;
  }
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (!panel.isConnected) return;     // the dataset/panel is gone already
    if (wasFloating) {
      ctl.undock(rect ? { left: rect.left, top: rect.top } : undefined);
      ctl.setDockHost(prevHost);
    } else {
      ctl.setDockHost(prevHost);
    }
  };
}

if (typeof window !== "undefined") window.EXPORT_PARAMS = EXPORT_PARAMS;
