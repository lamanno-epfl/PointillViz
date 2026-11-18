// PointillViz — cold Open: how to bring each plot back after a page reload.
//
// An export item outlives the page. A plot hooks itself into the export
// (EXPORT_ADD.plot) when its panel draws, so right after a reload most plots
// are simply not there, and Open on their item has nothing to restore into.
// This file says, per plot, how to make it draw from the item's own state
// (EXPORT_ADD.opener, see exportAdd.js). An opener only has to make the plot
// APPEAR; the plot's own restore() then puts every setting back, exactly as
// for an Open in the same session. Keeping them together here, rather than in
// each module, is deliberate: exportAdd.js loads after the modules, and one
// place that reads "how do I get this plot back" is easier to keep complete.
//
// `window` (dock | fields) tells the sheet that the parameter window can edit
// the plot once it is back, so it offers Open as the window straight away.
(function () {
  if (typeof EXPORT_ADD === "undefined") return;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (test, ms) => { for (let t = 0; t < (ms || 15000); t += 200) { try { if (test()) return true; } catch (_) {} await sleep(200); } return false; };

  // ---- Genes tab -------------------------------------------------------------------
  EXPORT_ADD.opener("genes.violin", async (st, ctx) => { if (st.gene) VIOLIN.open(st.gene, ctx); }, { tab: "genes", window: "fields" });

  EXPORT_ADD.opener("genes.split_violins", async (st, ctx) => {
    // The split violins are the differential-expression result: bring that
    // panel back, put its comparison in, and run it.
    await EXPORT_ADD.ensurePlot("genes.diffexp", st, { tab: "genes" });
    const de = EXPORT_ADD._plots.get("genes.diffexp");
    if (de && typeof de.restore === "function") await de.restore(st);
    if (!DIFFEXP._state.result) await DIFFEXP.run();
  }, { tab: "genes" });

  // ---- Types / Stats ------------------------------------------------------------------
  EXPORT_ADD.opener("types.dotplot", async (st, ctx) => {
    const M = MARKER_DOTPLOT;
    await M.openFromTools(ctx);
    const genes = (st.genes || []).slice();
    for (const g of genes) await M._ensurePerGene(g, ctx);
    if (genes.length) { M._genes = genes; M._renderChips(M._panelEl, ctx); M._drawDotPlot(M._panelEl, ctx, genes); }
  }, { tab: "types", window: "dock" });

  EXPORT_ADD.opener("stats.alluvial", async (st, ctx) => {
    ALLUVIAL.openFromTools({ leftKey: st.left, rightKey: st.right });
    await sleep(300);
    ALLUVIAL.compute();
  }, { tab: "stats" });

  // ---- floating tools -----------------------------------------------------------------
  EXPORT_ADD.opener("lens.view", async () => { LENS.setActive(true); }, {});
  EXPORT_ADD.opener("gating.density", async (st, ctx) => { GATING.open(ctx); }, {});
  EXPORT_ADD.opener("gradient.transect", async () => { GRADIENT.setActive(true); }, { window: "fields" });

  EXPORT_ADD.opener("transcripts.depth_replay", async () => { if (typeof DEPTH_REPLAY !== "undefined") DEPTH_REPLAY.open(); }, {});

  // ---- section series (3D) --------------------------------------------------------------
  const sectionSeries = async (st) => {
    // The "Analyze by" fields are collected when the Sections tab first opens;
    // after a reload nobody has opened it, so collect them here.
    if (!(SECTIONS._availableDescriptors || []).length) SECTIONS._rebuildDescriptors();
    if (!SECTIONS.series) {
      // The plane the series was cut from. An item without angles carries
      // only the plane's vectors, so the angles are rebuilt from them.
      if (SECTIONS.plane) {
        if (st.angles && st.angles.az != null) SECTIONS.setAngles(st.angles.az, st.angles.el, st.angles.roll || 0);
        else if (st.plane && st.plane.normal) {
          const a = SECTIONS._anglesFromNormal(st.plane.normal);
          SECTIONS.plane = Object.assign({}, st.plane, { azimuth: a.azimuth, elevation: a.elevation, roll: (st.angles && st.angles.roll) || 0 });
          SECTIONS._afterPlaneChanged();
        }
      }
      SECTIONS.generate(st.nSections || 6, st.thickness);
      await until(() => SECTIONS.series, 15000);
    }
    SECTIONS.openSeriesPopup();
    if (typeof SECTIONS._ensureDescriptorActive === "function") SECTIONS._ensureDescriptorActive();
  };
  EXPORT_ADD.opener("sections.composition", sectionSeries, { tab: "sections" });
  EXPORT_ADD.opener("sections.expression", async (st) => {
    await sectionSeries(st);
    SECTIONS._setAnalysisType("gene");
    if (st.gene) { SECTIONS.geneState.gene = st.gene; SECTIONS._renderGeneControls(); await SECTIONS._computeAndRenderGeneProfile(); }
  }, { tab: "sections" });

  // ---- region comparison window ---------------------------------------------------------
  const compareOpen = async (st) => { COMPARE.init(); COMPARE._restoreRegions(st); };
  for (const id of ["compare.celltypes", "compare.niches", "compare.cont", "compare.obsm"]) EXPORT_ADD.opener(id, compareOpen, {});
  EXPORT_ADD.opener("compare.volcano", async (st) => { await compareOpen(st); COMPARE.switchTab("diffgenes"); await COMPARE._renderDiffGenes(); }, {});

  // ---- the selected gene's Annotation match and Similar spatial genes ----------------------
  // The ranking and the gene come back first; the part's own request then
  // draws its table and the "+" in its heading.
  for (const [id, part] of [["genes.annotation_match", "match"], ["genes.similar_genes", "similar"]]) {
    EXPORT_ADD.opener(id, async (st) => { if (typeof MORAN !== "undefined") await MORAN.openGene(st, part); }, { tab: "genes" });
  }

  // ---- multi-omics analyses ----------------------------------------------------------------
  // The tab fetches its modalities when it mounts; the analysis then runs for
  // the item's pair (and feature), which draws the result and its "+".
  const multiomicsOpen = async (st) => {
    if (typeof MULTIOMICS === "undefined") return;
    await until(() => !!MULTIOMICS._info, 10000);
    await MULTIOMICS.openAnalysis(st);
  };
  for (const id of ["multiomics.coupling", "multiomics.states", "multiomics.leadlag"]) EXPORT_ADD.opener(id, multiomicsOpen, { tab: "multiomics" });

  // ---- pathway gallery cards ("pathways.gallery:<pathway id>") ---------------------------
  EXPORT_ADD.opener("pathways.gallery", async (st) => { PATHWAY_GALLERY.open(); }, { tab: "pathways" });

  // ---- Tool-Store tools ("plugin:<tool>:<kind>") -----------------------------------------
  EXPORT_ADD.opener("plugin", async (st) => {
    // The list is fetched when the Tools tab first opens; after a reload nobody
    // has opened it, so ask for it here, for this dataset, if the tool is missing.
    const has = () => (PLUGINS._list || []).some((e) => e.manifest.id === st.tool);
    if (!has()) {
      if (VIEWER.meta && VIEWER.meta.name) PLUGINS._datasetName = VIEWER.meta.name;
      await PLUGINS._loadInstalled();
      await until(has, 5000);
    }
    await PLUGINS._exportRestore(st);
  }, { window: "fields" });
})();
