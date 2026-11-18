// PointillViz — LIVE: a tiny, frame-coalesced event bus for live panels.
//
// The viewer has no event bus. Every "something changed" path is a single hook
// slot (onColorsChanged, onHighlightChange, onDatasetReady, …) or a
// hard-coded fan-out (VIEWER._notifyOverlaysViewChanged). Both are right for
// what they do — an overlay that must move in the SAME frame as the cells has
// to be called synchronously — and neither is touched by this module. LIVE is
// for the other kind of consumer: a panel that re-reads the view, the hover or
// the paint and re-derives numbers from it, where one answer per displayed
// frame is exactly enough and more would be wasted work.
//
//   LIVE.on(topic, fn)  -> unsubscribe()      LIVE.off(topic, fn)
//   LIVE.emit(topic, payloadOrThunk)          LIVE.flush()   (synchronous)
//   LIVE.last(topic)                          LIVE.has(topic)
//
// Topics the viewer emits (see viewer.js / atlas.js):
//   "dataset"  a dataset opened, the geometry changed (tissue <-> embedding,
//              Landscape), or an atlas composition / layout changed.
//              {reason, name, n}
//   "paint"    the painting function changed (tab, gene, column, channel, …).
//              {paintTabId, paintHash}
//   "view"     pan / zoom / rotate / resize / slab change.
//              {viewState, width, height, rect: {x0,y0,x1,y1} | null, view3D,
//               geometry, rotation, landscape}   (rect is null in 3D/Landscape)
//   "highlight" the spotlight (VIEWER.setHighlight / clearHighlight) changed.
//              {size (cells highlighted, 0 when cleared)} — read
//              VIEWER.highlight for the set itself. Lets several consumers
//              notice a spotlight they put up being replaced, where the
//              single onHighlightChange slot can serve only one.
//   "hover"    the pointer moved over the canvas.
//              {index (cell or null), sx, sy (canvas px, null when it left),
//               x, y (data coordinates, null when unknown)}
//   "frame"    META topic, delivered once per flush AFTER every other topic,
//              with {topics: [...]} naming what fired. A consumer that derives
//              one picture from several inputs subscribes here and does its
//              work once per frame, whatever combination arrived.
//
// Coalescing. emit() only records the LATEST payload per topic and asks for
// one requestAnimationFrame; the flush delivers each topic at most once, in a
// fixed order (dataset -> paint -> view -> hover, then anything else), so a
// consumer always sees the context before the position that depends on it.
// A payload may be a function: it is evaluated once, at flush time, so an
// emitter on a hot path (every pointer event) never pays for building a
// payload that a later event in the same frame would replace.
//
// Zero cost when unused. emit() returns before touching anything when nobody
// listens to that topic (or to "frame"), so wiring it into pan/zoom/hover
// costs one Map lookup per event for a user who never opens a live panel.
//
// Delivery is guarded: a throwing subscriber is logged and skipped, never
// allowed to stop the flush for everyone else.

const LIVE = (function () {
  "use strict";

  const ORDER = ["dataset", "paint", "view", "hover"];
  const subs = new Map();      // topic -> Set<fn>
  const pending = new Map();   // topic -> payload | thunk
  const lastSeen = new Map();  // topic -> last DELIVERED payload
  let rafId = 0;
  let inFlush = false;
  const stats = { emits: 0, dropped: 0, flushes: 0, delivered: 0 };

  function has(topic) {
    const s = subs.get(topic);
    return !!(s && s.size);
  }

  function on(topic, fn) {
    if (typeof fn !== "function") throw new TypeError("LIVE.on: fn must be a function");
    let s = subs.get(topic);
    if (!s) { s = new Set(); subs.set(topic, s); }
    s.add(fn);
    return () => off(topic, fn);
  }

  function off(topic, fn) {
    const s = subs.get(topic);
    if (!s) return false;
    const ok = s.delete(fn);
    if (!s.size) subs.delete(topic);
    return ok;
  }

  const raf = (typeof requestAnimationFrame === "function")
    ? (cb) => requestAnimationFrame(cb)
    : (cb) => setTimeout(cb, 16);
  const caf = (typeof cancelAnimationFrame === "function")
    ? (id) => cancelAnimationFrame(id)
    : (id) => clearTimeout(id);

  function schedule() {
    if (rafId || inFlush) return;
    rafId = raf(() => { rafId = 0; flush(); });
  }

  function emit(topic, payload) {
    if (!has(topic) && !has("frame")) { stats.dropped++; return false; }
    stats.emits++;
    pending.set(topic, payload);
    schedule();
    return true;
  }

  function deliver(topic, payload) {
    const s = subs.get(topic);
    if (!s || !s.size) return;
    // Copy: a subscriber may unsubscribe (itself or another) while we iterate.
    for (const fn of Array.from(s)) {
      try { fn(payload); stats.delivered++; }
      catch (e) { if (typeof console !== "undefined") console.error(`[LIVE] ${topic} subscriber threw`, e); }
    }
  }

  function flush() {
    if (rafId) { caf(rafId); rafId = 0; }
    if (!pending.size) return;
    inFlush = true;
    stats.flushes++;
    const fired = [];
    try {
      // Fixed topics first, in order; then any custom topic, in emit order.
      const topics = ORDER.filter(t => pending.has(t))
        .concat(Array.from(pending.keys()).filter(t => !ORDER.includes(t) && t !== "frame"));
      const batch = new Map();
      for (const t of topics) batch.set(t, pending.get(t));
      pending.clear();
      for (const t of topics) {
        let p = batch.get(t);
        if (typeof p === "function") {
          try { p = p(); }
          catch (e) { console.error(`[LIVE] ${t} payload threw`, e); p = null; }
        }
        lastSeen.set(t, p);
        fired.push(t);
        deliver(t, p);
      }
      if (fired.length) deliver("frame", { topics: fired });
    } finally {
      inFlush = false;
      // Something emitted DURING delivery: next frame, never recursively.
      if (pending.size) schedule();
    }
  }

  function last(topic) { return lastSeen.get(topic); }

  // Teardown helper: drop every subscriber and anything pending.
  function _reset() {
    if (rafId) { caf(rafId); rafId = 0; }
    subs.clear(); pending.clear(); lastSeen.clear();
    stats.emits = stats.dropped = stats.flushes = stats.delivered = 0;
  }

  return { on, off, emit, flush, has, last, stats, ORDER, _reset };
})();

if (typeof window !== "undefined") window.LIVE = LIVE;
