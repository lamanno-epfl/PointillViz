// PointillViz — `image_map`: a matplotlib figure with clickable regions.
//
// The escape hatch for plots composed_chart cannot express. The script drew
// the figure with matplotlib, registered artists with agent_kit.link(), and
// agent_kit.save_clickable_figure() measured each artist's pixel region at
// the exact resolution it wrote the PNG at (validated by figure_schema and,
// at publish, against the PNG's real size). This shows the PNG and lays an
// SVG of those regions over it, in the image's own pixel space, so every
// region scales with the picture.
//
// It plugs into FIGURE_CHARTS.render() as `_draw_image_map`, so a region
// behaves like any chart element: tooltip on hover, Cell View preview, click
// to pin or paint, keyboard activation, pinned outline.
//
// The image is the run directory's own file, through the same artifact
// route (and its realpath containment) every figure uses; `spec.image` was
// checked to be a relative .png path with no "..". No fetch, no innerHTML.
(function () {
  if (typeof FIGURE_CHARTS === "undefined") return;

  FIGURE_CHARTS._draw_image_map = function (spec, width, elements, legendHost, state) {
    const FC = this;
    const ctx = (state && state.ctx) || {};
    const wrap = document.createElement("div");
    wrap.className = "asst-imagemap";
    const img = document.createElement("img");
    img.className = "asst-imagemap-img";
    img.alt = spec.alt || spec.title || "Figure";
    img.draggable = false;
    if (ctx.sessionId) {
      const dir = String(ctx.fileRef || "").split("/").slice(0, -1);
      const rel = dir.concat(spec.image.split("/")).join("/");
      img.src = `/api/agent/artifact/${encodeURIComponent(ctx.sessionId)}/` +
        rel.split("/").map(encodeURIComponent).join("/");
    }
    const svg = FC._el("svg", { class: "asst-imagemap-overlay", viewBox: `0 0 ${spec.width} ${spec.height}`,
                               preserveAspectRatio: "none", role: "group",
                               "aria-label": spec.title || "Clickable figure" });
    spec.regions.forEach((r, i) => {
      const id = `rg:${i}`;
      let node;
      if (r.shape === "rect") {
        const [x0, y0, x1, y1] = r.box;
        node = FC._el("rect", { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) });
      } else if (r.shape === "circle") {
        node = FC._el("circle", { cx: r.center[0], cy: r.center[1], r: r.r });
      } else {
        const pts = r.points.map(p => `${p[0]},${p[1]}`).join(" ");
        node = r.shape === "polygon" ? FC._el("polygon", { points: pts })
          : FC._el("polyline", { points: pts, class: "is-polyline" });
      }
      node.classList.add("asst-imagemap-region");
      if (r.shape === "polyline") node.classList.add("is-polyline");
      const tip = r.tooltip || "";
      node.setAttribute("data-el", id);
      if (r.link) {
        node.classList.add("is-link");
        node.setAttribute("role", "button");
        node.setAttribute("tabindex", "0");
        node.setAttribute("aria-pressed", "false");
        if (tip) node.setAttribute("aria-label", tip.split("\n")[0]);
      }
      elements.set(id, { links: r.link ? [r.link] : [], key: id, tip });
      svg.appendChild(node);
    });
    wrap.append(img, svg);
    return wrap;
  };
})();
