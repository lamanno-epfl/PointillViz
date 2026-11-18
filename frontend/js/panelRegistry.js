// PointillViz — panel/floating-window registry + viewer-panel lifecycle.
//
// This file is the INVENTORY of every panel, popover, sidebar, and modal in
// PointillViz AND the single place that DEACTIVATES the viewer-owned ones when
// the user leaves the Spatial Workspace (see deactivateScope() at the bottom,
// called from switchView() in util.js). It is otherwise passive:
//   - the descriptive fields (`selector`, `category`, `availability`, ...) are
//     plain data, not live DOM references;
//   - it attaches no event listeners and starts nothing;
//   - the only DOM it touches is inside deactivateScope(), and only to HIDE
//     (never destroy) viewer panels on view exit, via each panel's own
//     `hide` callback (preserving its saved position/size/dock/collapsed
//     state) plus a display:none guarantee.
//
// Each panel's OWN open/close/show/hide logic (in viewer.js, gradient.js,
// compare.js, violin.js, sections.js, pathwayGallery.js, screenshot.js,
// assistant.js, tabs.js, app.js) remains the single source of truth for what
// happens on screen; deactivateScope() simply INVOKES those hide callbacks
// centrally. `scope` marks ownership: "viewer" (default — a Spatial Workspace
// panel, deactivated on exit) or "global" (the help modal and the Assistant,
// both reachable from Home).
//
// See TRANSIENT_UI at the bottom of this file for tooltips/toasts that
// deliberately have no full panel entries.
//
// `icon` (Material Symbols name) is carried by the floating analysis panels
// because the minimize rail (frontend/js/panelRail.js) has to stand for a
// hidden panel in 40px of screen, and only four of them carry an icon in their
// own header. It is descriptive data like `title`, not a live reference: the
// rail prefers whatever the panel's header actually shows and falls back here.
const PANEL_REGISTRY = {
  panels: [
    // ---- HUD readouts (always-on, non-interactive as "windows") ----------
    {
      key: "scaleBar2D",
      title: "Scale",
      selector: "#scale-bar",
      category: "hud",
      presence: "static",
      availability: "2D geometry mode only (hidden while view3D is true)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js", "frontend/js/panelInteractions.js"],
      notes: "Content refreshed every repaint via VIEWER._updateScaleBar(); no user-facing chrome beyond the live readout. Draggable from its <header class=\"sb2-header\"> (a direct child, so the shared manager's `:scope > header` picks it) via PANEL_INTERACTIONS — like scaleBar3D, and for the same reason: the readout is computed from the camera and the data range, never from the panel's own on-screen position, so moving it cannot change what it says. The two scale bars are two readouts of the same kind occupying the same corner in the two geometry modes, so both can be moved out of the way. Not resizable — its content is a single measured rule plus a label, with no second dimension to trade.",
    },
    {
      key: "scaleBar3D",
      title: "Scale & Orientation",
      selector: "#scale-bar-3d",
      category: "hud",
      presence: "static",
      availability: "3D geometry mode only (view3D === true)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js", "frontend/js/panelInteractions.js"],
      notes: "Contains the 3-axis scale rows plus the #orientation-gizmo canvas (VIEWER._update3DScaleBars / _updateOrientationGizmo) — both purely camera/view-matrix driven, independent of this panel's own on-screen position, so dragging it never affects the readouts. Draggable from its header via PANEL_INTERACTIONS (frontend/js/panelInteractions.js); not resizable (fixed-size HUD content, no resize handles).",
    },
    {
      key: "minimap",
      title: "MiniMap",
      selector: "#minimap-container",
      category: "hud",
      presence: "static",
      availability: "always, once a dataset with spatial coordinates is loaded",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js", "frontend/js/panelInteractions.js"],
      notes: "Updated via VIEWER._updateMinimap() on every camera move. Draggable (no distinct header element — the container's own padding ring around #minimap-canvas serves as the drag surface; the canvas itself is excluded) and resizable (corner handles resize the real #minimap-canvas buffer and re-trigger VIEWER._invalidateMinimapCache()+_updateMinimap(), never a second rendering path) via PANEL_INTERACTIONS.",
    },
    {
      key: "cellTypeFocusChip",
      title: "<field>: <category>",
      selector: "#celltype-focus-chip",
      category: "hud",
      presence: "static",
      availability: "only while a cross-tab CATEGORICAL focus is pinned (Cell Types, Niches, or a user-added Cats field — see VIEWER.categoricalFocus)",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js", "frontend/js/tabs.js"],
      notes: "A status pill, not a container panel — its own .ctf-clear action clears the pinned focus rather than hiding the chip as a 'window'. Element id/classes (#celltype-focus-chip, .ctf-*) predate the generalization from a Cell-Types-only feature and were kept stable rather than renamed (internal hooks only, no user-facing meaning). Included for completeness in case a later task wants consistent HUD/chip handling too.",
    },

    // ---- Floating analysis-style panels (the .analysis-popup family) ----
    {
      key: "panelRail",
      title: "Minimized analysis panels",
      icon: "chevron_right",
      selector: "#pv-panel-rail",
      category: "hud",
      presence: "dynamic",
      availability: "only while at least one floating analysis panel is minimized",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/panelRail.js", "frontend/css/panelRail.css", "frontend/js/panelInteractions.js"],
      notes: "Not a panel but the place panels go: one rounded tab per MINIMIZED floating analysis panel, on a 40px strip at the right edge. Created lazily by PANEL_RAIL inside #view-viewer, so the `.view` display cascade hides it on the way out to Home/QC and it needs no `hide` callback here — deactivateScope skips entries without one, which is the intended path, not an omission. Deliberately opts out of both capabilities so PANEL_INTERACTIONS._tryWire ignores it: it is chrome pinned to an edge, not a window. The minimizable SET is not defined here either — it is PANEL_INTERACTIONS.FLOATING_ANALYSIS, already the app's definition of \"panels that share the floating stack and the default anchor\", i.e. exactly the panels that can land on top of each other. What this registry contributes is `title` and `icon` per panel, used only when a panel's own header does not already show them. Sits at z-index 29, one step above the panel band (Z_BASE 20 .. Z_CEILING 28) and one below --z-popover, because a tab expanding leftwards to reveal its label crosses the open panel's box and a control that brings a hidden panel back must never be the thing that ends up hidden. It reserves its width from #viewer-canvas-wrap through --pv-rail-width, which is 0px whenever the rail is empty, so a session that never minimizes anything lays out exactly as before.",
    },
    {
      key: "styleWidget",
      title: "Style",
      selector: "#scatter-control",
      category: "floating-panel",
      presence: "static",
      availability: "always",
      capabilities: { closeable: false, collapsible: true, draggable: true, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js", "frontend/js/panelInteractions.js"],
      notes: "VIEWER._wireScatterControl() wires the .sc-collapse toggle; collapsed state persists per-browser via STORE (\"viewer.style.collapsed\"), not per-dataset. Draggable from its header via PANEL_INTERACTIONS (manually-chosen position persists across collapse/reopen and focus-wide width changes, since those only toggle CSS classes and never touch left/top); not resizable (its width is governed entirely by the existing normal/focus-wide/collapsed CSS classes, no resize handles).",
    },
    {
      key: "embedInset",
      title: "UMAP",
      selector: "#embed-inset",
      category: "floating-panel",
      presence: "dynamic",
      availability: "always once a dataset is open; it draws either the spatial layout or an embedding, and the embedding option needs at least one usable embedding (obsm coordinates) that embeddingIsMeaningful() accepts",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/js/embedinset.js", "frontend/js/panelInteractions.js"],
      notes: "Created ONCE (EMBEDINSET.init(), appended to #viewer-canvas-wrap) the first time onDatasetReady() fires; later dataset switches call show()/hide() rather than recreating the DOM. Its own internal mouse-drag draws a brush-selection box on the embedding canvas — that is not the panel itself being moved; PANEL_INTERACTIONS' header-drag/corner-resize is scoped away from the canvas entirely. Resizing calls the new EMBEDINSET.resize(cssW, cssH), which re-sizes the real canvas buffer, re-runs the existing _prep()/render() pathway, and never recomputes the embedding itself. Wired lazily by PANEL_INTERACTIONS chaining onto VIEWER.onDatasetReady (the same hook that creates this panel's DOM), since #embed-inset does not exist until then. Carries its own LAYOUT (spatial or embedding, EMBEDINSET.layout, set from the Embed tab's VIEW SETUP) independent of VIEWER.geometryMode, so main and overview can show any of the four combinations. Its header holds two actions: a Pin toggle (EMBEDINSET.togglePin) that holds the current colouring on this view via VIEWER.capturePaintRecipe/buildColorsWith while the main view is re-coloured, and the pre-existing close button. Both layout and pin are per-dataset and are dropped by onDatasetReady/onCompositionChanged.",
    },
    {
      key: "gradientPopup",
      title: "Distance gradient",
      icon: "linear_scale",
      selector: "#gradient-popup",
      scope: "viewer",
      hide: () => { if (typeof GRADIENT !== "undefined") GRADIENT.setActive(false); },
      category: "floating-panel",
      presence: "static",
      availability: "opened via the header Gradient tool button; visible only while GRADIENT.active",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/gradient.js", "frontend/js/panelInteractions.js"],
      notes: "Draggable and resizable through PANEL_INTERACTIONS like every other floating analysis panel: it opens pinned top-right, directly over the region being analysed, and the user needs to be able to move it off the thing it is describing. Its <header class=\"analysis-popup-head pv-panel-header\"> is a direct child, so the shared `:scope > header` drag handle resolves to it; verified against index.html. Not selfManaged and it implements no pointer handlers of its own — gradient.js's own listeners draw the transect overlay and drive the sliders. Needs no RESIZE_REDRAW entry: .analysis-controls is a flex child with overflow-y:auto, so shrinking the box scrolls the control stack rather than clipping it (a flex item that is its own scroll container has an automatic minimum size of zero), and it gives way before the profile panel under it (#gradient-profile: the Curve mode's chart, and the Line / Polygon chart when \"In panel\" is chosen), which scrolls only after the controls are gone and redraws its SVG at a new width through its own ResizeObserver. See MIN_SIZE.gradientPopup in panelInteractions.js for the floor.",
    },
    {
      key: "lensPanel",
      title: "Under the lens",
      icon: "center_focus_weak",
      selector: "#lens-panel",
      scope: "viewer",
      hide: () => { if (typeof LENS !== "undefined") LENS.setActive(false); },
      category: "floating-panel",
      presence: "static",
      availability: "opened by the header Lens toggle or the L key; visible only while LENS.active",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/lens.js", "frontend/js/cellgrid.js", "frontend/js/livecharts.js", "frontend/js/live.js", "frontend/css/lens.css"],
      notes: "A live readout of what the canvas shows: cells in view, composition, the paint's distribution, PointillHist confidence, sections (atlas), callouts and a hover loupe, recomputed once per animation frame from LIVE events with no server call. Its <header class=\"analysis-popup-head pv-panel-header\"> is a direct child, so the shared `:scope > header` drag handle resolves to it. It is in VIEWER.RIGHT_LANE_PANELS, so the canvas ends at its left edge and a panel never covers cells it is counting. Leaving the Spatial Workspace deactivates the lens entirely (LENS.setActive(false)), which also drops its index — it holds memory only while open. Needs no RESIZE_REDRAW entry: its canvases size themselves from their CSS box on every draw, and .lens-body is the scroll container. The composition rows scroll on their own inside it (.lens-rows-comp, at most five rows high whatever the Top box asks for), so listing more categories never makes the panel taller.",
    },
    {
      key: "comparePopup",
      title: "Region comparison",
      icon: "compare",
      selector: "#compare-popup",
      scope: "viewer",
      hide: () => { if (typeof COMPARE !== "undefined") COMPARE.close(); },
      category: "floating-panel",
      presence: "static",
      availability: "opened via the 'Draw region B to compare' CTA injected into #region-panel after a completed Lasso selection",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/compare.js", "frontend/js/panelInteractions.js"],
      notes: "Given the same drag/resize parity as gradientPopup and for the same reason: it is one of the two panels that cover the most canvas, and it opens over region A while the user is being asked to draw region B. Its <header class=\"analysis-popup-head pv-panel-header\"> is a direct child, so the shared `:scope > header` handle resolves to it; verified against index.html. Its OWN mousedown/drag handlers are for region-B canvas drawing and volcano-plot pan/zoom, not for moving the window — those live on <canvas> elements, which NON_DRAG_SELECTOR already excludes, so the two cannot collide and this panel is still not selfManaged. Needs no RESIZE_REDRAW entry: the visible .cmp-panel is a flex child with overflow-y:auto (automatic minimum size zero), so a shorter panel scrolls its tab body instead of clipping it, and the volcano canvas sizes itself to the panel's width through its own ResizeObserver (compare.js _fitVolcano).",
    },
    {
      key: "violinPopup",
      title: "Expression distribution · <gene>",
      icon: "graphic_eq",
      selector: "#violin-popup",
      scope: "viewer",
      hide: () => { if (typeof VIOLIN !== "undefined") VIOLIN.close(); },
      category: "floating-panel",
      presence: "static",
      availability: "Genes tab, Raw submode only, after a gene is selected — launched via the 'Expression distribution by cell type' button",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true, selfManaged: true },
      sourceFiles: ["frontend/index.html", "frontend/js/violin.js", "frontend/js/tabs.js", "frontend/js/viewer.js", "frontend/js/panelInteractions.js"],
      notes: "The ONLY floating panel with a complete, independent, working drag/resize implementation (violin.js's own _wireDrag/_wireResize/_wireReorder) — predates PANEL_INTERACTIONS (frontend/js/panelInteractions.js) and is deliberately marked `selfManaged: true` so that shared manager skips it entirely rather than attaching a second, competing set of listeners. All of its existing behavior (viewport clamping, min size, manual violin reordering, tooltips, dataset-switch reset) is untouched.",
    },
    {
      key: "sectionsPopup",
      title: "3D Section Series",
      icon: "stacks",
      selector: "#sections-popup",
      scope: "viewer",
      hide: () => { if (typeof SECTIONS !== "undefined") SECTIONS.closePopup(); },
      category: "floating-panel",
      presence: "static",
      availability: "opened via the Sections tab's 'Generate sections' or 'Open section series' actions, only for 3D spatial datasets",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/sections.js", "frontend/js/panelInteractions.js"],
      notes: "Reuses PANEL_INTERACTIONS' shared drag/resize (header-drag, 4 corner handles) rather than a second independent implementation, unlike violinPopup — not selfManaged. Resizing calls SECTIONS.onPopupResize(), which re-measures and redraws only the large selected-section canvas from its already-cached projected positions/colors; thumbnails use a fixed internal canvas resolution scaled by CSS and need no resize work. Never recomputes plane geometry or section membership on resize.",
    },
    {
      key: "alluvialPanel",
      title: "Categorical relationships",
      icon: "alt_route",
      selector: "#alluvial-panel",
      category: "floating-panel",
      presence: "dynamic",
      availability: "built inline in the Stats tab ONLY when the open dataset has >= 2 usable categorical annotation fields (getAlluvialDescriptors in tabs.js); with fewer, the whole section is omitted (its .alluvial-block host is emptied + display:none) and #alluvial-panel does not exist. When present it becomes a FLOATING panel only while the user has undocked it (ALLUVIAL.displayLocation === 'floating')",
      capabilities: { closeable: false, collapsible: true, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/alluvial.js", "frontend/js/tabs.js", "frontend/js/panelInteractions.js"],
      notes: "The only DOCKABLE panel: one single #alluvial-panel element that alluvial.js REPARENTS between its inline Stats host (.alluvial-block) and #viewer-canvas-wrap — never rebuilt, so listeners, the ResizeObserver, cached cross-table, rendered SVG, focus and the pinned highlight all survive the move. Not selfManaged: it reuses PANEL_INTERACTIONS' header-drag (its <header class=\"alluvial-header\"> is a direct child, so `:scope > header` picks it) and 4 corner handles. Docked, the panel ROOT carries `data-no-drag` — already part of NON_DRAG_SELECTOR — so the shared manager's drag bails out for any target inside the panel and the shared dock gestures' drag-OUT-to-undock is the only handler; undocking removes the attribute and hands dragging back. Needs no RESIZE_REDRAW entry: the module's own ResizeObserver measures the space actually available to the chart and redraws the SVG from the cached result, and never recomputes the cross-table. Wired lazily the first time it is appended to #viewer-canvas-wrap, via this manager's existing MutationObserver on that container, and deterministically on undock via PANEL_INTERACTIONS.ensureWired(). Its drag-out/drop-to-dock gesture and inline placeholder are not implemented here: alluvial.js configures the SHARED dock gestures (DOCKABLE_PANELS.enableDockGestures) and only supplies its broader drag surface (the whole panel, minus the .alluvial-svg plot) and its own wording. Returning it to Stats is a single explicit Dock control (there is deliberately no separate close action). While the section is eligible the panel is only ever relocated, never destroyed; the one exception is dataset-level eligibility — opening a dataset with < 2 usable categorical fields removes the panel entirely (mount() in alluvial.js), and opening an eligible one rebuilds it.",
    },
    {
      key: "colocalizationPanel",
      title: "Colocalization matrix",
      icon: "grid_on",
      // State-qualified on purpose: this panel only IS a floating panel while
      // it carries .pv-panel-floating. Docked it is ordinary Stats content, so
      // neither the shared drag/resize wiring nor deactivateScope's
      // belt-and-braces display:none must be able to reach it there.
      selector: "#colocalization-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof COLOCALIZATION !== "undefined") COLOCALIZATION.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "built inline in the Stats tab whenever the open dataset has a cell-type field or a non-trivial extra categorical column (Stats' hasColocalization in tabs.js); otherwise the .colocalization-block host is not emitted at all and #colocalization-panel does not exist. When present it becomes a FLOATING panel only while the user has undocked it (the panel then carries .pv-panel-floating)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/colocalization.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Second user of the shared dock controller (DOCKABLE_PANELS, frontend/js/dockablePanel.js) after alluvialPanel. Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #colocalization-panel element between its Stats host (.colocalization-block) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked and the dock/undock button visibility; PANEL_INTERACTIONS owns drag, 4 corner handles, viewport clamping, the shared default placement and the shared z-order; colocalization.js owns only the /api/colocalize request, the heatmap rendering, the canvas tooltip and the viewer neighborhood preview. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"coloc-h pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle. Docked, the panel ROOT carries `data-no-drag` (already part of NON_DRAG_SELECTOR) so the shared drag bails out, the corner handles are hidden by the generic .pv-panel-chrome:not(.pv-panel-floating) rule, and the panel is absent from FLOATING_ANALYSIS' `#colocalization-panel.pv-panel-floating` entry — it therefore takes no part in the floating stack while docked. Needs no RESIZE_REDRAW entry, but NOT because the plot is static: the module owns a single ResizeObserver on .coloc-canvas-wrap plus one rAF-coalesced layout pass, so every size source (panel resize, dock, undock, rebuilt host) already reaches the same redraw. That pass re-measures the axis labels and rescales cells, fonts and gutters from the stored result only — it never re-requests /api/colocalize. Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(), called by the dock controller. The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (COLOCALIZATION.resetForDatasetSwitch), and a rebuilt Stats host is handled by controller.setDockHost() rather than a new instance. Location can be changed by the two header buttons, by dragging the panel out of Stats by its header, or by dropping it back onto its inline placeholder — all three go through the SAME shared dock gestures (DOCKABLE_PANELS.enableDockGestures), which own the placeholder, the drop highlight, the movement threshold and the pointer bookkeeping. This module contributes only configuration: header-only drag surface, placeholder wording. There is deliberately no close action. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above, which calls COLOCALIZATION.hideForViewExit(): a FLOATING panel is hidden (never destroyed, so heatmap/controls/position/size and any in-flight request survive) and stops counting as active for VIEWER._colocalizationPreviewActive(); a DOCKED panel is untouched because the .view cascade already hides the whole Stats tab. Returning to the viewer keeps it closed; the Tools launcher reveals the same instance via showFromTools() without recomputing.",
    },
    {
      key: "markerDotPlotPanel",
      title: "Marker dot plot",
      icon: "scatter_plot",
      // State-qualified like colocalizationPanel: this panel only IS a floating
      // panel while it carries .pv-panel-floating. Docked it is ordinary Types
      // content, so neither the shared drag/resize wiring nor deactivateScope's
      // belt-and-braces display:none must be able to reach it there.
      selector: "#marker-dotplot-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof MARKER_DOTPLOT !== "undefined") MARKER_DOTPLOT.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "built inside the Types tab's Markers sub-mode whenever the open dataset has cell types, a cell_type_idx field and a loaded gene list (Types' hasMarkerDotPlot in tabs.js); otherwise it is never mounted. It becomes a FLOATING panel only while the user has undocked it (the panel then carries .pv-panel-floating)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/markerdotplot.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Third user of the shared dock controller (DOCKABLE_PANELS) after alluvialPanel and colocalizationPanel. Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #marker-dotplot-panel element between its Types host (.markers-mode) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked and the dock/undock button visibility; PANEL_INTERACTIONS owns drag, 4 corner handles, viewport clamping, the shared default placement and the shared z-order; markerdotplot.js owns only the curated gene list, the per-gene aggregate cache built from VIEWER.fetchGene, the canvas renderer, the legends and the tooltip. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"dp-header pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle. Docked, the panel ROOT carries `data-no-drag` (already part of NON_DRAG_SELECTOR) so the shared drag bails out, the corner handles are hidden by the generic .pv-panel-chrome:not(.pv-panel-floating) rule, and the panel is absent from FLOATING_ANALYSIS' `#marker-dotplot-panel.pv-panel-floating` entry — it therefore takes no part in the floating stack while docked. The plot is RESPONSIVE: the module owns a single ResizeObserver on .dp-canvas-wrap plus one rAF-coalesced layout pass, so every size source (panel resize, dock, undock, a rebuilt Types host) reaches the same redraw. That pass re-measures the visible axis labels and rescales the grid, the dot radii, the label type sizes and the gutters from the STORED plot model only — resize, dock and undock never call VIEWER.fetchGene and never reach the backend. It still needs no RESIZE_REDRAW entry precisely because that observer already exists inside the module; adding one would be a second redraw path. It opens floating at the same size as the Violin popup (the shared default width plus a 580px starting height). Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(), called by the dock controller. The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (MARKER_DOTPLOT.resetForDatasetSwitch, called from viewer.js's central cleanup so it also fires when the NEW dataset never mounts a dot plot). Leaving the Spatial Workspace runs the scope:\"viewer\" hide above, which calls MARKER_DOTPLOT.hideForViewExit(): a FLOATING panel is hidden (never destroyed, so plot, chips and normalization mode survive); a DOCKED panel is untouched because the .view cascade already hides the whole Types tab. Returning to the viewer keeps it closed; the Tools launcher reveals the same instance via showFromTools() without refetching. Location can be changed by the two header buttons, by dragging the panel out of the Types tab by its .dp-header, or by dropping it back onto its inline placeholder — all three go through the SAME shared dock gestures (DOCKABLE_PANELS.enableDockGestures), which own the placeholder, the drop highlight, the movement threshold and the pointer bookkeeping. This module contributes only configuration: a header-only drag surface (the body is search, chips, norm radios and the plot canvas, none of which may start a drag) and the placeholder wording, including a distinct aria-label naming the Types/Markers dock slot. There is deliberately no close action.",
    },
    {
      key: "ridgelinePanel",
      title: "Ridgeline plot",
      icon: "airwave",
      // State-qualified like the other dockable analysis panels: this is only
      // a floating panel while it carries .pv-panel-floating. Docked it is
      // ordinary Continuous-tab content, so neither the shared drag/resize
      // wiring nor deactivateScope's belt-and-braces display:none may reach it.
      selector: "#ridgeline-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof RIDGELINE !== "undefined") RIDGELINE.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "mounted into the Continuous tab whenever the dataset has at least one paintable continuous column AND at least one categorical grouping (RIDGELINE.isAvailable). It becomes a FLOATING panel when the user undocks it, drags it out by its header, or opens it from the Tools tab",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/ridgeline.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Sixth user of the shared dock controller (DOCKABLE_PANELS), and the second after markerDotPlotPanel to open FLOATING straight from Tools. Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #ridgeline-panel element between its Continuous host (.ridgeline-block) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked, the dock/undock button visibility and the drag-out/drop-to-dock gestures with their placeholder; PANEL_INTERACTIONS owns drag, the 4 corner handles, viewport clamping, the shared default placement, the shared z-order and the no-select state during a gesture; ridgeline.js owns only the value sources (a continuous obs column, or one gene), the binned density model with its per-(value, grouping, range) cache, the responsive SVG layout, the hover tooltip and the click-to-focus. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"ridge-header pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle, and the selects, the segmented switches, both searches, the gene list, the colourbar and the ridge rows all sit outside that surface. The whole plot travels with the panel — the selects, the Value-from and Shape-from switches, the gene picker, the group search, the colourbar, the tooltip and the note — because a floating plot the user cannot re-target would not be independently usable. PAINT PRIORITY IS DELIBERATELY NOT SEIZED: the continuous painter stays registered under the Continuous tab's own id and is applied only when it already owns the colouring or its tab is active (RIDGELINE._applyPaintIfOwned), so changing the value in a floating panel never steals the viewer from another tab; the tab's onActivate() re-applies it on return. The model is computed LOCALLY: a continuous column is already resident in ctx.fields, and a GENE costs exactly one VIEWER.fetchGene when it is picked (the same 32-entry cache the Genes tab paints from), densified once into the two zero policies. Nothing else reaches the backend — not a location change, a gesture, a resize, a grouping change, a search, the source switch or the zero switch. ONE ResizeObserver on .cont-ridge-plot, rAF-bundled with a box-identity loop guard, re-lays out and redraws from the cached model — never a recompute, and the outer panel size is never written back. Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(). The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (RIDGELINE.resetForDatasetSwitch), which also releases its categorical-focus listener by identity through VIEWER._clearCategoricalFocusListener. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above: a FLOATING panel is hidden, never destroyed; a DOCKED panel is untouched.",
    },
    {
      key: "differentialExpressionPanel",
      title: "Differential Expression",
      icon: "science",
      // State-qualified like every other dockable analysis panel: this only IS
      // a floating panel while it carries .pv-panel-floating. Docked it is
      // ordinary Genes > Analysis content, so neither the shared drag/resize
      // wiring nor deactivateScope's belt-and-braces display:none may reach it.
      selector: "#differential-expression-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof DIFFEXP !== "undefined") DIFFEXP.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "mounted into the Genes tab's Analysis sub-mode for every dataset; the panel exists whenever that tab is built. The Tools card that opens it is gated on DIFFEXP.isAvailable, which is exactly 'a default comparison can be named': a gene matrix plus a categorical column whose levels are COUNTED over ctx.fields and of which two carry at least MIN_GROUP_CELLS.",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/diffexp.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Seventh user of the shared dock controller (DOCKABLE_PANELS). Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #differential-expression-panel element between its Analysis host (.differential-expression-block) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked and the dock/undock button visibility; PANEL_INTERACTIONS owns drag, the 4 corner handles, viewport clamping, the shared default placement and the shared z-order; diffexp.js owns only the two requests (/api/diffexp for the ranking, /api/diffexp_values for the per-cell values of the SELECTED genes), the table, the thresholds and the split-distribution renderer. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"de-panel-header pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle. Docked, the panel ROOT carries `data-no-drag` so the shared drag bails out, the corner handles are hidden by the generic .pv-panel-chrome:not(.pv-panel-floating) rule, and the panel is absent from this entry's `.pv-panel-floating` selector — it therefore takes no part in the floating stack while docked. THE WHOLE WORKFLOW moves, not just the plot: the category and group selects, the Run button, the result table, the gene chips and the split violins are one element, because the plot's gene set is derived from the ranking and is toggled from the table, so a plot without its controls would not be operable. No location change can reach the backend: dock, undock, drag, drop, resize, a view exit and a rebuilt host all leave _state untouched and never call _render(), so the result, the selection, the chosen genes, the shape mode and the violin strip's horizontal scroll position survive. Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(), called by the dock controller. The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (DIFFEXP.resetForDatasetSwitch, called from viewer.js's central cleanup), which also bumps the ONE token both request paths compare against, so a late answer from either endpoint cannot land in the next dataset. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above (hideForViewExit): a FLOATING panel is hidden, never destroyed; a DOCKED panel is untouched because the .view cascade already hides the whole Genes tab. Returning to the viewer keeps it hidden. Drag-out-to-undock, drop-to-dock and the placeholder are enabled and come entirely from DOCKABLE_PANELS.enableDockGestures; this module contributes only configuration: a header-only drag surface (the body is selects, a Run button, a searchable table and the violin strip, none of which may start a drag) and the placeholder wording naming the Genes Analysis dock slot. There is deliberately no close action.",
    },
    {
      key: "pluginToolPanel",
      title: "Community tool",
      icon: "extension",
      // A FAMILY, by class: one window per opened tool, so the number of
      // elements is not known in advance and none of them owns the id. Each is
      // created detached and undocked immediately (no sidebar home), so it
      // always carries .pv-panel-floating; the qualifier keeps this entry from
      // ever matching a docked element.
      selector: ".plugin-tool-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof PLUGINS !== "undefined") PLUGINS.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "one window per community tool, created the first time that tool is opened from the Tools tab's Community Tools group, and only for a tool the server reported as `available` for the open dataset. All are destroyed on dataset switch (PLUGINS.reset); a tool's window is destroyed when the tool is uninstalled",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/js/plugins.js", "frontend/css/plugins.css", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "ONE WINDOW PER TOOL (plugins.js TOOL_WINDOW): each opened tool gets its own window with its own form, run, result and map, so two tools can be read side by side and a run keeps going while another tool is open. A window's element id carries its tool (plugin-tool-panel-<tool>), as do the ids inside it, so a label never reaches another window's control; data-panel-icon gives its minimize-rail tab the tool's own icon. The canvas holds one tool map and one arrow field: the window whose map was put on it last owns the map (PLUGINS._mapWindow, which hover and the capture legend read), and closing that window takes the map off while minimizing it does not; the arrows follow the same rule (PLUGINS._arrowsWindow). A run that ends while its window is closed, minimized, behind the Tools page or outside the Spatial Workspace paints nothing; its card in Tools carries Done or Failed until the window is seen, and a toast offers to open it. Each window is a float-ONLY user of the shared dock controller: DOCKABLE_PANELS.create() is called once per window, keyed pluginTool:<tool>, with no dockHost, and the window is undocked immediately, because undock() is the single code path in the app that appends to the shared floating layer, calls PANEL_INTERACTIONS.ensureWired, places at the shared anchor and raises. dock() consequently refuses (no usable host) and a window carries no dock button, only a close button of its own. Responsibility split as everywhere else: the CONTROLLER owns location, the .pv-panel-floating class and [data-no-drag]; PANEL_INTERACTIONS owns drag, the corner handles, clamping, the shared z-order and the minimize rail, and wires each window as an element of its own; plugins.js owns only the generated form, the /api/plugins/run request and the renderers. Its only pointer handler marks the window the user works in as the active one. Its <header class=\"pvt-header pv-panel-header\"> is a direct child, so `:scope > header` picks it and the form, the result canvases and the sortable table are all outside the drag surface. PAINT PRIORITY IS NOT SEIZED: a tool's per-cell values are registered under the TOOLS TAB's id rather than a private one, so TABS.hoverInfo routes the hover readout back through the Tools tab and a run that finishes while the user is on another tab repaints nothing (_applyPaintIfOwned); the Tools tab's onActivate puts the owning window's map back on return. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above — every window hidden, never destroyed, so the form values and the results survive; a dataset switch destroys them all outright, because a result indexed by one dataset's cells is meaningless over another's and keeping the elements would only preserve stale state behind familiar windows.",
    },
    {
      key: "exportFrame",
      title: "Export frame",
      icon: "edit_square",
      selector: "body > .xf-mode",
      scope: "viewer",
      hide: () => { if (typeof EXPORT_FRAME !== "undefined") EXPORT_FRAME.hideForViewExit(); },
      category: "mode",
      presence: "dynamic",
      availability: "opened from the Export workspace's Open (an item with a recipe); left by Save changes, Save as new, Discard or Escape (= Discard), on leaving the workspace and on dataset switch",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/exportFrame.js", "frontend/js/exportAdd.js", "frontend/css/export.css"],
      notes: "NOT A PANEL — an EDIT MODE of the whole app. A mode bar (.xf-mode, fixed, edge to edge) lies over the app header: Editing badge, the item's thumbnail, title and folder, a one-line hint from the restorer, and three large exits — Discard (Esc), Save as new, Save changes. Opening an item puts the app back into the state the item was taken from through a RESTORER keyed by recipe.module (view, selection, pathways, colocalization, diffexp, communities, plot). Then FOCUS: the restorer's live zones (a view: stage + sidebar; a selection: stage + region panel; a plot: the plot's own panel, plus the stage when it is drawn there) keep their colour and get the accent edge (.xf-live); every other branch of the page, walked down from <body>, is greyed and made inert (.xf-dim + the inert attribute) until the visit ends. No separate window: a plot is edited where it lives. Save changes re-freezes the item from the current state under the same title, keeping the previous version; Save as new adds the current state beside it; Discard leaves it. Leaving puts back what was on screen before Open and, when the visit started in the Export workspace, reopens the workspace on the item.",
    },
    {
      key: "exportSheet",
      title: "Export",
      icon: "folder",
      selector: "#export-sheet",
      scope: "viewer",
      hide: () => { if (typeof DATA_EXPORT !== "undefined") DATA_EXPORT.hideForViewExit(); },
      category: "sheet",
      presence: "dynamic",
      availability: "built the first time the header's folder button or a \"+\" beside a plot, result or view is pressed; the button is enabled by DATA_EXPORT.syncAvailability() for any open dataset and starts disabled in index.html. Closed on dataset switch (DATA_EXPORT.resetForDatasetSwitch, from viewer.js's central cleanup)",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/exportSheet.js", "frontend/js/exportFolders.js", "frontend/js/dataexport.js", "frontend/css/export.css", "backend/export_folders.py"],
      notes: "NOT A FLOATING PANEL — the EXPORT WORKSPACE, a mode that takes the whole window (header included) with its own bar: an Export badge, the views of a folder (Items · AnnData file · a written file when one is picked) and a large Back to the viewer (Esc). Two entrances: the toolbar's folder button and every \"+\" (EXPORT_SHEET.add, per the openOnAdd preference). Left: folders with item counters, New folder, and the files written so far. Items view: the folder's items in export order (thumbnail, title, kind, time taken, cells; drag to reorder) and an inspector — a guide while nothing is selected, else the picture (a Table item: its first rows), Open (into the edit mode of exportFrame.js), Compare with… for a selection (Region comparison against another kept selection or the one on screen), Remove, and the facts. AnnData file view: the server's plan of the .h5ad as a tree (obs to tick, order and rename, obsm, var, layers, uns, X, figures — each row with a preview; in each part the dataset's own entries fold into one Original data and metadata row that View lays out), with a board on its left: one card per item and a green wire from each to every place it lands. Footer: the expression-matrix switch, Save .h5ad (written into the dataset's exports/ folder) and the status line with a save's progress; the footer then says which files were written and where. Nothing is downloaded. Every edit goes through EXPORT_FOLDERS. Keys typed inside stop at the workspace.",
    },
    {
      key: "gatingPanel",
      title: "Gating",
      icon: "filter_alt",
      // State-qualified like dataExportPanel: float-only today, and it can never
      // start matching a docked element if it is ever given a dock host.
      selector: "#gating-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof GATING !== "undefined") GATING.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "created the first time the header's Gating button or Tools > Gating is used; both need two gateable channels (obsm matrix columns, genes or continuous obs columns) — GATING.isAvailable. Closed on dataset switch (GATING.resetForDatasetSwitch, from viewer.js's central cleanup); an atlas recomposition keeps it open and reloads its two channels for the new composition",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/js/gating.js", "frontend/js/gatingMath.js", "frontend/css/gating.css", "frontend/js/viewer.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Flow cytometry on the tissue: a two-channel density plot with a rectangle, quadrant or polygon gate, and live readouts (count, per-cell-type breakdown with enrichment, precision / recall / Cohen's kappa against the annotation, share gated per niche or section) recomputed every drag frame. Fourth float-ONLY user of the shared dock controller, built exactly like dataExportPanel: DOCKABLE_PANELS.create() with no dockHost, undock() on open. Listed in PANEL_INTERACTIONS.FLOATING_ANALYSIS (z-order, minimize rail) AND in VIEWER.RIGHT_LANE_PANELS, unlike Export data: the tissue lighting up beside it is the point, so it must not cover the cells. Minimizing it keeps the gate lit; closing it removes the highlight. It never takes the paint: the highlight is a LayerExtension on the cell layer (gating.js) that dims cells outside the gate on the GPU, so whatever tab is painting keeps its colours. Its canvas is its own and redrawn from its own ResizeObserver, so it needs no RESIZE_REDRAW entry.",
    },
    {
      key: "depthReplayPanel",
      title: "Depth replay",
      icon: "slow_motion_video",
      selector: "#tx-depth-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof DEPTH_REPLAY !== "undefined") DEPTH_REPLAY.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "created the first time Depth replay is pressed in the Transcripts tab (a dataset with meta.transcripts). Closed on dataset switch (DEPTH_REPLAY.resetForDatasetSwitch, from viewer.js's central cleanup)",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/js/depthReplay.js", "frontend/js/replayPlayer.js", "frontend/js/transcripts.js", "frontend/css/replays.css", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Float-only user of the shared dock controller (DOCKABLE_PANELS.create() with no dockHost, undock() on open), like the plugin and export panels: undock() is the one path that appends to the floating layer, wires drag/resize, places at the anchor and raises. It OWNS one number, PVTranscripts.depth, and gives it back: closing the panel (or leaving the workspace) returns the canvas to full depth. A depth frame is a deck redraw (layerManager.setNeedsRedraw), never VIEWER.repaint(): the cut is read in the glow extension's draw() like the zoom. The optional Paint cells is the one exception, one repaint per frame, and only while TABS.paintingId is still 'transcripts' — another tab taking the paint ends it. Sized so the player, the four sparklines with their playhead and the numbers share one screenful at the default size (360 px wide, ~410 px tall with three genes; past four genes the table collapses behind a toggle). Its SVG charts are redrawn to the measured width through RESIZE_REDRAW.depthReplayPanel. Not in VIEWER.RIGHT_LANE_PANELS: a replay is watched over the tissue, not beside a narrowed canvas.",
    },
    {
      key: "columnsWorkspace",
      title: "obs table",
      icon: "table_chart",
      selector: "#columns-workspace",
      scope: "viewer",
      hide: () => { if (typeof COLUMNS_WORKSPACE !== "undefined") COLUMNS_WORKSPACE.hideForViewExit(); },
      category: "workspace",
      presence: "dynamic",
      availability: "opened from the Export sheet's AnnData file view (Edit as table); needs an open dataset and a loaded folder. Left by Apply, Discard or Escape, and on dataset switch",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/columnsWorkspace.js", "frontend/js/exportSheet.js", "frontend/css/export.css"],
      notes: "A LAYOUT MODE (#viewer-body.pv-columns-mode / body.pv-columns-mode), the sidebar left operable. For the file's obs: on the left every column the file could carry with a tick (the dataset's own, each item's, the derived ones); on the right the HEADER STRIP — one chip per included column in the file's order, drag or ‹ › to move, type to rename a pv_ column, × to remove — the Removed row with a way back, and the DATA PREVIEW, the first rows under exactly that header, which follows every edit. Every edit goes through EXPORT_SHEET's column helpers into the folder's columns = {excluded, renames, order}, which the file view and the writer read too. STATE: open() snapshots the folder's columns; Apply keeps, Discard restores (asking when dirty), Escape is Discard; leaving the workspace keeps the edits; a dataset switch drops the snapshot.",
    },
    {
      key: "reportWorkspace",
      title: "Design",
      icon: "design_services",
      selector: "#report-workspace",
      scope: "viewer",
      hide: () => { if (typeof REPORT_WORKSPACE !== "undefined") REPORT_WORKSPACE.hideForViewExit(); },
      category: "workspace",
      presence: "dynamic",
      availability: "opened from the Export sheet's Design button, or Edit design on a figure it made; needs an open dataset and a loaded export folder. Left by its Export button or Escape (back to the sheet), and on dataset switch",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/reportWorkspace.js", "frontend/js/reportDesigner.js", "frontend/js/designModel.js", "frontend/js/designDraw.js", "frontend/css/design.css"],
      notes: "NOT A PANEL — a full-window workspace over the viewer, like the Export sheet, with the mode classes #viewer-body.pv-report-mode (the stage stands down) and body.pv-report-mode (floating panels, the rail and the Assistant stand down). Listed here because those classes outlive the `.view` display cascade, so leaving the Spatial Workspace has to drop them — which is what a scope:\"viewer\" hide() callback is for. It hosts the Design canvas (reportDesigner.js): the export folder's pictures on the left (views with their colour key and scale, plots, figures), the page in the middle, the inspector on the right. A design (designModel.js) is millimetres on a page; designDraw.js draws it on screen and into the PNG, SVG and PDF that Save writes into the dataset's exports/ folder, and the figure is kept in the folder as a figure item whose recipe is the design (module \"design\"), reopened by Edit design.",
    },
    {
      key: "cellTypeDistributionPanel",
      title: "Cell-type distribution",
      icon: "bar_chart",
      // State-qualified like colocalizationPanel, markerDotPlotPanel and
      // nicheEnrichmentPanel: this panel only IS a floating panel while it
      // carries .pv-panel-floating. Docked it is ordinary Stats content, so
      // neither the shared drag/resize wiring nor deactivateScope's
      // belt-and-braces display:none must be able to reach it there.
      selector: "#cell-type-distribution-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof CELL_TYPE_DISTRIBUTION !== "undefined") CELL_TYPE_DISTRIBUTION.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "mounted into the Stats tab for every dataset (it owns its own \"no cell types\" empty state). It becomes a FLOATING panel only while the user has undocked it through the header button (the panel then carries .pv-panel-floating)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/celltypedistribution.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Fifth user of the shared dock controller (DOCKABLE_PANELS). Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #cell-type-distribution-panel element between its Stats host (.celltype-distribution-block) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked and the dock/undock button visibility; PANEL_INTERACTIONS owns drag, the 4 corner handles, viewport clamping, the shared default placement and the shared z-order; celltypedistribution.js owns only the per-cell-type counting, the Top-25/All toggle and the bar renderer. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"ct-header pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle. Docked, the panel ROOT carries `data-no-drag` so the shared drag bails out, the corner handles are hidden by the generic .pv-panel-chrome:not(.pv-panel-floating) rule, and the panel is absent from this entry's `.pv-panel-floating` selector — it therefore takes no part in the floating stack while docked. The distribution is counted LOCALLY from ctx.fields, so no location change can ever reach the backend, and dock/undock/move/resize never recompute: the rows are cached and re-used. The bars are ordinary DOM that scrolls inside .ct-body, so there is no RESIZE_REDRAW entry and no ResizeObserver. Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(), called by the dock controller. The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (CELL_TYPE_DISTRIBUTION.resetForDatasetSwitch, called from the central atlas.js cleanup). THE TOOLS CONTRACT IS DELIBERATELY UNLIKE the other four: Tools never undocks and never opens this panel floating — it activates Stats, DOCKS a floating panel back, reveals a view-exit-hidden one, scrolls to it and focuses it. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above (hideForViewExit): a FLOATING panel is hidden, never destroyed; a DOCKED panel is untouched.",
    },
    {
      key: "nicheEnrichmentPanel",
      title: "Niche enrichment",
      icon: "hexagon",
      // State-qualified like colocalizationPanel and markerDotPlotPanel: this
      // panel only IS a floating panel while it carries .pv-panel-floating.
      // Docked it is ordinary Niches content, so neither the shared
      // drag/resize wiring nor deactivateScope's belt-and-braces display:none
      // must be able to reach it there.
      selector: "#niche-enrichment-panel.pv-panel-floating",
      scope: "viewer",
      hide: () => { if (typeof NICHE_ENRICHMENT !== "undefined") NICHE_ENRICHMENT.hideForViewExit(); },
      category: "floating-panel",
      presence: "dynamic",
      availability: "built inside the Niches tab's Enrichment sub-mode whenever the open dataset has a niche-like categorical field that overlaps the cell-type column (Niches' hasEnrichment in tabs.js); otherwise it is never mounted. It becomes a FLOATING panel only while the user has undocked it (the panel then carries .pv-panel-floating)",
      capabilities: { closeable: false, collapsible: false, draggable: true, resizable: true, dockable: true },
      sourceFiles: ["frontend/js/nicheenrichment.js", "frontend/js/dockablePanel.js", "frontend/js/panelInteractions.js"],
      notes: "Fourth user of the shared dock controller (DOCKABLE_PANELS) after alluvialPanel, colocalizationPanel and markerDotPlotPanel. Responsibility split: the CONTROLLER owns the docked/floating state, reparenting the one #niche-enrichment-panel element between its Niches host (.enrichment-host) and the shared floating layer (document.body), the .pv-panel-floating chrome class, [data-no-drag] while docked and the dock/undock button visibility; PANEL_INTERACTIONS owns drag, 4 corner handles, viewport clamping, the shared default placement and the shared z-order; nicheenrichment.js owns only the log2 fold-enrichment computation and its per-(dataset, niche field, cells counted) cache, the canvas renderer, the tooltip and the two flash interactions. Not selfManaged and it implements NO pointer handlers of its own. Its <header class=\"ne-header pv-panel-header\"> is a direct child, so the manager's `:scope > header` picks it as the drag handle. Docked, the panel ROOT carries `data-no-drag` (already part of NON_DRAG_SELECTOR) so the shared drag bails out, the corner handles are hidden by the generic .pv-panel-chrome:not(.pv-panel-floating) rule, and the panel is absent from FLOATING_ANALYSIS' `#niche-enrichment-panel.pv-panel-floating` entry — it therefore takes no part in the floating stack while docked. The counts are per section: an atlas's from POST /api/niche_counts (every cell of the shown sections), any other dataset's from ctx.fields; a dock, undock or remount redraws the stored result and never asks the server again. Wired lazily on first undock via PANEL_INTERACTIONS.ensureWired(), called by the dock controller. The element is only ever relocated, never rebuilt; it is destroyed exactly once per dataset switch (NICHE_ENRICHMENT.resetForDatasetSwitch, called from viewer.js's central cleanup so it also fires when the NEW dataset has no niche field). The module owns the FULL current niche descriptor, so dock/undock/remount redraw from it without asking the Niches tab and without recomputing. Leaving the Spatial Workspace runs the scope:\"viewer\" hide above (hideForViewExit): a FLOATING panel is hidden, never destroyed; a DOCKED panel is untouched. Location can be changed by the two header buttons, by dragging the panel out of the Niches tab by its .ne-header, or by dropping it back onto its inline placeholder — all three go through the SAME shared dock gestures (DOCKABLE_PANELS.enableDockGestures, configured in nicheenrichment.js::_enableDockGestures), exactly as Colocalization and the Marker Dot Plot do. This module contributes only configuration: a header-only drag surface (the body is the heatmap canvas, its tooltip and the colour scale, none of which may start a drag) and the placeholder wording. There is deliberately no close action.",
    },
    {
      key: "layoutPopover",
      title: "Layout",
      selector: "#layout-popover",
      category: "popover",
      presence: "static shell / dynamic content",
      availability: "only wired and shown when the dataset has more than one section (meta.section_levels.length > 1); both it and #btn-layout stay hidden otherwise",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js"],
      notes: "#layout-popover is an empty static container; VIEWER._wireLayoutPopover() injects its actual content via innerHTML the first time it's wired. Toggled from #btn-layout, plus click-outside-to-close.",
    },

    {
      key: "regionPanel",
      title: "Region",
      icon: "polyline",
      selector: "#region-panel",
      category: "floating-panel",
      presence: "static",
      availability: "shown when a region is published: a completed Lasso selection (Freehand, Rectangle, Circle or 3D Volume), the Slab tab's Analyze, or the Lens's Freeze",
      capabilities: { closeable: true, collapsible: false, draggable: true, resizable: true },
      sourceFiles: ["frontend/index.html", "frontend/js/polygon.js", "frontend/js/compare.js", "frontend/css/style.css"],
      notes: "The same window as every floating analysis panel: .analysis-popup + .pv-panel-chrome + .pv-panel-floating, with <header class=\"analysis-popup-head pv-panel-header\"> as a direct child, so the shared `:scope > header` drag handle resolves to it. It is in PANEL_INTERACTIONS.FLOATING_ANALYSIS (shared z-order, default anchor, raise on open, minimize rail) and in VIEWER.RIGHT_LANE_PANELS, so the canvas ends at its left edge and the region it describes stays in view. It lives inside #view-viewer, so the `.view` display cascade hides it on the way out and brings it back on return; it needs no `hide` callback. polygon.js shows and hides it through the inline display property; compare.js hides it while Region B is drawn and appends a '.region-compare-cta' button to it once a region is published (see TRANSIENT_UI notes below) — that CTA is not a separate panel. Its × ends the Lasso session (POLYGON.closeSession). #region-body is the scroll container.",
    },

    // ---- Small anchored popovers (not full panels, but not tooltips) -----
    {
      key: "lassoShapeMenu",
      title: "Selection shape",
      selector: "#lasso-shape-menu",
      category: "popover",
      presence: "static",
      availability: "opens automatically whenever the Lasso tool is armed; anchored near #btn-polygon",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/polygon.js"],
      notes: "Closes on outside click, Escape, or picking a shape — no dedicated × button. Position computed at open time (openShapeMenu), viewport-clamped, not a fixed-position panel.",
    },
    {
      key: "imageLayerMenu",
      title: "Background image",
      selector: "#image-layer-menu",
      category: "popover",
      presence: "static",
      availability: "opens on clicking #btn-image; only for datasets with meta.images",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js"],
      notes: "Radio list of 'No image' + every IMAGE of the dataset (a multi-channel stain is one row, '<label> · N channels'), then an 'Adjust channels and levels…' action that opens the Image tab. Rebuilt per dataset (VIEWER._buildImageMenu). A row shows that image alone; stacking two images is done with the switches in the tab, after which more than one row is checked. Closes on outside click, Escape, or picking a row. Position computed at open time (VIEWER.openHeaderMenu), viewport-clamped.",
    },
    {
      key: "boundariesKindMenu",
      title: "Segmentation boundaries",
      selector: "#boundaries-kind-menu",
      category: "popover",
      presence: "static",
      availability: "opens on clicking #btn-boundaries; only for datasets with meta.polygons",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/viewer.js"],
      notes: "One independently toggleable checkbox row per polygon kind (cell / nucleus); clearing every row turns boundaries off. Stays open while kinds are picked; closes on outside click or Escape.",
    },
    {
      key: "captureMenu",
      title: "Capture and export",
      selector: "#capture-menu",
      category: "popover",
      presence: "static",
      availability: "opens on clicking #btn-screenshot (the camera) in the Spatial Workspace",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/captures.js", "frontend/js/viewer.js", "frontend/css/capture.css"],
      notes: "The camera button's two modes, as two menu actions (role=menuitem, no checked state): 'Capture view' keeps the view on screen in memory (PVCaptures.capture, also C) and 'Export…' opens captureDialog (also S), with a note of how many views are kept. Static markup; opened, positioned and closed by VIEWER.openHeaderMenu / closeHeaderMenus through VIEWER.HEADER_MENUS, exactly as imageLayerMenu is — outside click, Escape, or picking a row. The count on the button's corner (.cap-count) is part of the button, not of this menu.",
    },
    {
      key: "imageChannelColors",
      title: null,
      selector: ".imv-colors",
      category: "popover",
      presence: "dynamic",
      availability: "opened by clicking the colour dot of a channel card in the Image tab (a dataset with meta.images)",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/js/imagepanel.js", "frontend/css/image.css"],
      notes: "Fourteen emission-like swatches plus 'Custom…', which hands over to the HSV dialog (COLORPICKER). Appended to <body> because the sidebar clips; positioned under the clicked dot, viewport-clamped. A swatch applies at once (a channel colour is a deck redraw, not a repaint). Closes on a pick, outside click or Escape; removed from the DOM when closed, and when the panel's body is rebuilt.",
    },
    {
      key: "colorPickerPopover",
      title: null,
      selector: "#color-picker-popover",
      category: "popover",
      presence: "static",
      availability: "opened by clicking any categorical legend swatch (Cell Types / Niches / extra-categorical tabs)",
      capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/tabs.js"],
      notes: "Resolved via its own .cpp-cancel/.cpp-apply buttons, or outside click. Positioned dynamically next to the clicked swatch (openColorPicker), viewport-clamped — the same technique lassoShapeMenu uses.",
    },

    // ---- Modals (centered, backdrop, blocking) ---------------------------
    {
      key: "pathwayGallery",
      title: "Pathway Gallery",
      selector: "#pathway-gallery-modal",
      scope: "viewer",
      hide: () => { if (typeof PATHWAY_GALLERY !== "undefined") PATHWAY_GALLERY.close(); },
      category: "modal",
      presence: "static",
      availability: "opened via the Pathways tab or the Tools launcher when genes and spatial coordinates are loaded",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/pathwayGallery.js", "frontend/js/tabs.js", "frontend/css/pathwayGallery.css"],
      notes: "Full-screen (96vw x 92vh) modal, NOT a floating/draggable/resizable analysis-popup — same .modal/.modal-backdrop/.modal-dialog family as captureDialog/helpModal below, just sized near-viewport instead of a fixed-width centered dialog. Deliberately excluded from PANEL_INTERACTIONS' drag/resize wiring (both capabilities false). Every preview card reuses the Pathways tab's existing _computeModuleScore/icefire coloring — this module never computes scores or colors independently.",
    },
    {
      key: "captureDialog",
      title: "Export",
      selector: "#capture-dialog",
      scope: "viewer",
      hide: () => { if (typeof SCREENSHOT !== "undefined") SCREENSHOT.close(); },
      category: "modal",
      presence: "static",
      availability: "opened via 'Export…' in the camera button's menu (captureMenu) or the 'S' keyboard shortcut",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/screenshot.js", "frontend/js/captures.js", "frontend/js/captureFigure.js", "frontend/css/capture.css", "frontend/css/analysis.css"],
      notes: "True modal (backdrop + centered dialog) — visually distinct family from the .analysis-popup floating panels above. Two panes around the form screenshot.js owns: the views (the one on screen, then every view kept with 'Capture view' — ticked in or out, renamed, reordered by drag or Alt+arrows, discarded with Undo) and a live preview of what Save will write. One view ticked and it is the one on screen: SCREENSHOT._run saves it as it always has. Otherwise PVCaptures.run composes the kept pixels through PVFigure — one view bare, several as the panels of a figure (columns, spacing, panel labels, titles; one legend rail with each distinct legend once; a scale bar per panel). Closing it drops the on-screen view's snapshot; kept views stay in memory until the page is reloaded.",
    },
    {
      key: "layerAttachSheet",
      title: "Add an image / cell boundaries / transcripts",
      selector: "#layer-attach-modal",
      scope: "viewer",
      hide: () => { if (typeof LAYER_ATTACH !== "undefined") LAYER_ATTACH.close(); },
      category: "modal",
      presence: "dynamic",
      availability: "opened by the \"+\" joined to #btn-image, #btn-boundaries or #btn-transcripts, for a single-section 2D dataset",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/layerAttach.js", "frontend/js/viewer.js", "frontend/css/layerAttach.css"],
      notes: "The app's .modal (scrim, showModal entrance) in the import wizard's sheet material: a server path, Inspect, the wizard's fields for that kind of file, one action. Built on first use and appended to <body>. Closing it while a job runs leaves the job running: the '+' shows a progress ring and a toast reports the end; on success VIEWER.refreshLayers() brings the layer in without a reload. Closed by its × button, the scrim or Escape; every key pressed inside it stops there, so the viewer's shortcuts never act under it.",
    },
    {
      key: "helpModal",
      title: "Help",
      selector: "#help-modal",
      scope: "global",   // reachable from Home (? shortcut) — not a viewer-owned panel
      category: "modal",
      presence: "static",
      availability: "opened via the '?' keyboard shortcut or a header help affordance",
      capabilities: { closeable: true, collapsible: false, draggable: false, resizable: false },
      sourceFiles: ["frontend/index.html", "frontend/js/app.js"],
      notes: null,
    },
  ],

  // ---- Read-only lookup — never mutates anything, never touches the DOM.
  get(key) {
    return this.panels.find((p) => p.key === key) || null;
  },

  // Passive registration hook for panel TYPES that only exist as unique DOM
  // subtrees created on demand and can't be usefully described by one static
  // entry above (e.g. a hypothetical future per-instance floating panel).
  // NOTHING in the codebase calls this yet — it exists so a new dynamic
  // panel instance can be registered without inventing its own separate
  // bookkeeping mechanism. Calling it does not create,
  // show, move, or otherwise affect any DOM element; it only appends a
  // metadata record to `panels`, mirroring the shape of the entries above.
  registerDynamic(entry) {
    if (!entry || typeof entry.key !== "string" || typeof entry.selector !== "string") {
      throw new Error("PANEL_REGISTRY.registerDynamic: entry needs at least {key, selector}");
    }
    if (this.get(entry.key)) return this.get(entry.key); // idempotent — no duplicate entries
    const record = {
      title: null, category: "floating-panel", presence: "dynamic",
      availability: null, capabilities: { closeable: false, collapsible: false, draggable: false, resizable: false },
      sourceFiles: [], notes: null,
      ...entry,
    };
    this.panels.push(record);
    return record;
  },

  // ---------------------------------------------------------------------------
  // Lifecycle — the ONE place that tears down viewer-owned UI when the user
  // leaves the Spatial Workspace (called from switchView() in util.js, before
  // the next view is activated). Every panel whose `scope` is "viewer" (the
  // default) is hidden through its OWN close/hide callback so its saved
  // position/size/dock/collapsed/selection state is preserved — hide, never
  // destroy. Panels marked scope:"global" (help/settings, reachable from Home)
  // are left alone. Panels that live INSIDE #view-viewer are already hidden by
  // the .view display cascade and simply have no `hide` callback here.
  //
  // FUTURE PLUGINS: a viewer-owned floating panel must register (statically
  // above, or via registerDynamic) with `scope: "viewer"` and a `hide()`
  // callback so it is deactivated automatically on view exit — do NOT add a
  // hard-coded selector to switchView or a per-navigation-button cleanup.
  deactivateScope(scope) {
    for (const p of this.panels) {
      if ((p.scope || "viewer") !== scope) continue;
      if (typeof p.hide !== "function") continue;   // view-internal panels: cascade hides them
      try {
        p.hide();
      } catch (e) {
        console.warn("[panel-registry] hide failed for", p.key, e);
      }
      // Guarantee no orphan even if the module's own hide threw or was a no-op:
      // display:none also removes it from the tab order and the accessibility
      // tree, so it can't receive focus or pointer events while inactive. Every
      // match: an entry can stand for a family of windows.
      for (const el of document.querySelectorAll(p.selector)) el.style.display = "none";
    }
    if (scope === "viewer") this._clearViewerInteractionState();
  },

  // Transient, non-panel state that must not survive into Home/QC/chooser:
  // an in-flight drag/resize gesture, its body classes / forced cursor /
  // pointer capture / disabled text-selection, hover tooltips, and any focus
  // still sitting inside now-hidden viewer content.
  _clearViewerInteractionState() {
    // Cancel any active shared-manager (or violin) drag/resize gesture; this
    // releases pointer capture and drops the gesture's body classes.
    try {
      if (typeof PANEL_INTERACTIONS !== "undefined") {
        PANEL_INTERACTIONS._cancelActive?.();
        PANEL_INTERACTIONS.endPanelGesture?.();
      }
    } catch (e) { /* best-effort */ }
    // Belt-and-suspenders: strip every gesture body class so Home can never
    // inherit a resize cursor or disabled selection, even if a gesture ended
    // in an unusual way.
    document.body.classList.remove(
      "pv-panel-noselect", "violin-noselect",
      "pv-panel-resizing-horizontal", "pv-panel-resizing-vertical", "pv-panel-resizing-diagonal",
    );
    // Dismiss transient viewer tooltips (their parent panels are already
    // hidden, but the main-canvas hover tooltip lives in #view-viewer and is
    // cleared here for good measure).
    for (const sel of ["#hover-tooltip", "#violin-tooltip", "#sections-comp-tooltip", ".alluvial-tooltip"]) {
      document.querySelectorAll(sel).forEach(t => { t.style.display = "none"; });
    }
    // Never leave keyboard focus inside hidden viewer content — move it out so
    // the destination view starts clean (focus falls to <body>; each view's own
    // entry logic can place it more specifically).
    const ae = document.activeElement;
    const viewer = document.getElementById("view-viewer");
    if (ae && ae !== document.body && viewer && viewer.contains(ae) && typeof ae.blur === "function") {
      ae.blur();
    }
  },
};

// ---------------------------------------------------------------------------
// TRANSIENT_UI — ordinary tooltips/toasts, documented separately rather than
// classified as full panels. Recorded here (metadata only, same non-invasive
// rule as above) so they are known, without pulling them into the panel
// lifecycle.
// ---------------------------------------------------------------------------
const TRANSIENT_UI = [
  {
    key: "hoverTooltip", kind: "tooltip", selector: "#hover-tooltip",
    sourceFiles: ["frontend/index.html", "frontend/js/viewer.js"],
    notes: "Main-canvas cell hover tooltip; ephemeral, positioned per pointer-move, no persistent chrome.",
  },
  {
    key: "dotplotTooltip", kind: "tooltip", selector: ".dp-tooltip",
    sourceFiles: ["frontend/js/tabs.js"],
    notes: "Hover tooltip for the Markers dot-plot canvas inside the sidebar (not floating over the 3D viewer).",
  },
  {
    key: "violinTooltip", kind: "tooltip", selector: "#violin-tooltip",
    sourceFiles: ["frontend/index.html", "frontend/js/violin.js"],
    notes: "Hover tooltip for the violin-plot canvas inside violinPopup.",
  },
  {
    key: "homeToastStack", kind: "toast", selector: ".pv-toast-stack",
    sourceFiles: ["frontend/js/app.js"],
    notes: "Lazily created (ensureToastStack()) on first toast(); auto-dismissing notification stack for the home/dashboard screen.",
  },
  {
    key: "viewerToast", kind: "toast", selector: ".viewer-toast",
    sourceFiles: ["frontend/js/viewer.js"],
    notes: "A SEPARATE ad-hoc toast mechanism (VIEWER.toast()) that appends directly into #viewer-canvas-wrap — used for save/patch confirmations inside the viewer. Worth unifying with homeToastStack in a future pass, but out of scope here.",
  },
];
