// PointillViz — the built-in export providers.
//
// Each entry reads ONE module's already-computed state and describes it. This
// file holds no privilege: it calls the same public EXPORT_REGISTRY.register()
// any other module can call, and the registry never names a module. A new
// analysis ships its own provider next to itself rather than editing this file.
//
// THE ONE RULE EVERY PROVIDER KEEPS
//   available() answers from what the session ALREADY holds. It never starts a
//   computation, never issues a request, never touches the module it reads.
//   A result that is not on screen is reported as unavailable — the export
//   must never become a back door that silently runs an expensive analysis.
//
// COORDINATE SPACES
//   Lasso vertices are dataset world coordinates (polygon.js unprojects every
//   point through VIEWER.unprojectToData), and volsel.js stores its centre and
//   radius in dataset units too. Both are therefore reproducible descriptions,
//   not screen artefacts, and are exported as such.
(function () {
  const R = () => EXPORT_REGISTRY;
  const A = () => EXPORT_ARCHIVE;

  // Module lookup, spelled out one accessor per module ON PURPOSE.
  // Every module in this app is a top-level `const` in a classic script, which
  // creates a script-scoped binding and NOT a property of window — so a
  // dynamic `window[name]` would silently resolve to undefined and every
  // provider would report itself unavailable forever. `typeof X !== "undefined"`
  // against the bare identifier is the pattern the rest of the codebase uses
  // for exactly this reason, and it cannot be written generically.
  const MODULES = {
    VIEWER:                  () => (typeof VIEWER !== "undefined" ? VIEWER : null),
    POLYGON:                 () => (typeof POLYGON !== "undefined" ? POLYGON : null),
    COMPARE:                 () => (typeof COMPARE !== "undefined" ? COMPARE : null),
    VOLSEL:                  () => (typeof VOLSEL !== "undefined" ? VOLSEL : null),
    SURFACE_DEPTH:           () => (typeof SURFACE_DEPTH !== "undefined" ? SURFACE_DEPTH : null),
    PATHWAY_GALLERY:         () => (typeof PATHWAY_GALLERY !== "undefined" ? PATHWAY_GALLERY : null),
    PATHWAY_SCORES:          () => (typeof PATHWAY_SCORES !== "undefined" ? PATHWAY_SCORES : null),
    GRADIENT:                () => (typeof GRADIENT !== "undefined" ? GRADIENT : null),
    PLUGINS:                 () => (typeof PLUGINS !== "undefined" ? PLUGINS : null),
    CELL_TYPE_DISTRIBUTION:  () => (typeof CELL_TYPE_DISTRIBUTION !== "undefined" ? CELL_TYPE_DISTRIBUTION : null),
    NICHE_ENRICHMENT:        () => (typeof NICHE_ENRICHMENT !== "undefined" ? NICHE_ENRICHMENT : null),
    COLOCALIZATION:          () => (typeof COLOCALIZATION !== "undefined" ? COLOCALIZATION : null),
    DIFFEXP:                 () => (typeof DIFFEXP !== "undefined" ? DIFFEXP : null),
  };
  const mod = (name) => { const get = MODULES[name]; return get ? get() : null; };
  const f = (v) => A().fmtFloat(v);
  const num = (v) => (Number.isFinite(v) ? v : null);

  // A column name safe for a CSV header and for a later importer's field map.
  const colName = (s) => String(s || "value")
    .trim().replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase() || "value";

  // ==========================================================================
  // GROUP: reference — what the dataset already holds
  // ==========================================================================

  R().register({
    id: "cells.coordinates",
    group: "reference", kind: "cells",
    label: "Coordinates and section",
    detail: (ctx) => {
      const m = ctx.meta.spatial && ctx.meta.spatial.mode;
      const nSec = (ctx.meta.section_levels || []).length;
      return `${m === "3d" ? "x, y, z" : "x, y"}`
           + (ctx.fields.section_idx ? ` · ${nSec} section${nSec === 1 ? "" : "s"}` : "")
           + (ctx.meta.spatial && ctx.meta.spatial.units ? ` · ${ctx.meta.spatial.units}` : "");
    },
    available: (ctx) => (ctx.fields.x && ctx.fields.y)
      ? true : { reason: "This dataset has no spatial coordinates." },
    collect: (ctx) => {
      const F = ctx.fields;
      const units = (ctx.meta.spatial && ctx.meta.spatial.units) || null;
      const cols = [
        { name: "x", type: "float", unit: units, values: F.x, format: (i) => f(F.x[i]) },
        { name: "y", type: "float", unit: units, values: F.y, format: (i) => f(F.y[i]) },
      ];
      if (F.z) cols.push({ name: "z", type: "float", unit: units, values: F.z, format: (i) => f(F.z[i]) });
      if (F.section_idx) {
        const levels = ctx.meta.section_levels || [];
        cols.push({
          name: "section", type: "category", categories: levels, values: F.section_idx,
          format: (i) => { const v = F.section_idx[i]; return (v < levels.length) ? levels[v] : ""; },
        });
      }
      return {
        columns: cols,
        provenance: {
          what: "Spatial coordinates as stored in the dataset.",
          source: "cells.bin record_layout",
          spatial_mode: (ctx.meta.spatial && ctx.meta.spatial.mode) || "none",
          units,
          note: "Verbatim dataset values. Not affected by camera, rotation or the current projection.",
        },
      };
    },
  });

  R().register({
    id: "cells.annotations",
    group: "reference", kind: "cells",
    label: "Cell types and categories",
    detail: (ctx) => {
      const c = ctx.categoricalFields();
      return c.length ? c.map(x => `${x.sourceObs || x.name} (${x.levels.length})`).join(" · ")
                      : "none";
    },
    available: (ctx) => ctx.categoricalFields().length
      ? true : { reason: "This dataset has no categorical annotations." },
    collect: (ctx) => {
      const cols = [];
      const per = [];
      for (const c of ctx.categoricalFields()) {
        const arr = ctx.fields[c.name];
        if (!arr) continue;
        const levels = c.levels, missing = c.missing;
        cols.push({
          name: colName(c.sourceObs || c.name), type: "category",
          categories: levels, values: arr,
          // Missing is read from metadata (missing_idx, else the dtype's own
          // top value), so a u16 column with 65535 is handled exactly like a
          // u8 column with 255 — no hardcoded sentinel anywhere.
          format: (i) => { const v = arr[i]; return (v === missing || v >= levels.length) ? "" : levels[v]; },
        });
        per.push({ column: colName(c.sourceObs || c.name), field: c.name,
                   source_obs: c.sourceObs, dtype: c.dtype,
                   n_levels: levels.length, missing_index: missing, is_niche: c.isNiche });
      }
      return {
        columns: cols,
        provenance: {
          what: "Categorical annotations, decoded from their stored integer codes to level names.",
          source: "meta.extra_categorical + cells.bin",
          fields: per,
          missing_rule: "The per-field missing_idx from metadata (dtype default 255 for u8, 65535 for u16) is written as an empty field.",
          note: "Level names reflect any renames applied in PointillViz (meta_patch), i.e. what is on screen.",
        },
      };
    },
  });

  R().register({
    id: "cells.measurements",
    group: "reference", kind: "cells",
    label: "Continuous and QC values",
    detail: (ctx) => {
      const c = ctx.continuousFields();
      return c.length ? c.map(x => x.sourceObs || x.name).join(" · ") : "none";
    },
    available: (ctx) => ctx.continuousFields().length
      ? true : { reason: "This dataset has no continuous columns." },
    collect: (ctx) => {
      const cols = [], per = [];
      for (const c of ctx.continuousFields()) {
        const arr = ctx.fields[c.name];
        if (!arr) continue;
        cols.push({ name: colName(c.sourceObs || c.name), type: "float", values: arr,
                    format: (i) => f(arr[i]) });
        per.push({ column: colName(c.sourceObs || c.name), field: c.name,
                   source_obs: c.sourceObs, dtype: c.dtype, min: num(c.min), max: num(c.max) });
      }
      return {
        columns: cols,
        provenance: {
          what: "Continuous per-cell columns as stored (QC metrics, areas, counts).",
          source: "meta.extra_continuous + cells.bin",
          fields: per,
          missing_rule: "Non-finite values are written as an empty field.",
        },
      };
    },
  });

  // ==========================================================================
  // GROUP: user — decisions a person made in this session
  // ==========================================================================

  // The single choke point for every region: polygon.js's publishSelection is
  // where the lasso, the slab and the 3D volume all deliver their indices, so
  // one provider covers all three sources.
  const regionState = () => {
    const P = mod("POLYGON"), C = mod("COMPARE");
    const a = (C && C.selectedA) || (P && P.selectedIndices) || null;
    const b = (C && C.selectedB) || null;
    return { P, C, a: (a && a.length) ? a : null, b: (b && b.length) ? b : null,
             source: (P && P.selectionSource) || null };
  };

  R().register({
    id: "cells.region_membership",
    group: "user", kind: "cells",
    label: "Region membership",
    detail: () => {
      const s = regionState();
      if (!s.a) return "";
      const via = s.source === "volume" ? "3D volume" : s.source === "slab" ? "slab" : "lasso";
      return s.b ? `A: ${s.a.length} · B: ${s.b.length} cells · via ${via}`
                 : `${s.a.length} cells · via ${via}`;
    },
    available: () => regionState().a
      ? true : { reason: "No region has been drawn or published in this session." },
    collect: (ctx) => {
      const s = regionState();
      // One pass over the index lists, not over the cells: a region of 400
      // cells in a million-cell dataset costs 400 writes, not a million.
      const role = new Uint8Array(ctx.nCells);
      let nA = 0, nB = 0, outOfRange = 0;
      for (let k = 0; k < s.a.length; k++) {
        const i = s.a[k];
        if (i >= 0 && i < ctx.nCells) { role[i] = 1; nA++; } else outOfRange++;
      }
      if (s.b) {
        for (let k = 0; k < s.b.length; k++) {
          const i = s.b[k];
          if (i >= 0 && i < ctx.nCells) { role[i] = 2; nB++; } else outOfRange++;
        }
      }
      // An index outside the current cell space means the selection belongs to
      // a different composition than the one on screen. Refusing beats writing
      // a membership column that is quietly wrong.
      if (outOfRange) {
        throw new Error(`${outOfRange} selected cell indices fall outside this dataset's `
                      + `${ctx.nCells} cells — the selection belongs to a different composition.`);
      }
      return {
        columns: [{
          name: "region", type: "category", categories: s.b ? ["A", "B"] : ["A"],
          values: role,
          format: (i) => (role[i] === 1 ? "A" : role[i] === 2 ? "B" : ""),
        }],
        provenance: {
          what: "Which published region each cell belongs to.",
          source: s.source === "volume" ? "VOLSEL 3D volume via POLYGON.publishSelection"
                : s.source === "slab" ? "Slab tab via POLYGON.publishSelection"
                : "Lasso via POLYGON.publishSelection",
          selection_source: s.source,
          n_region_a: nA, n_region_b: s.b ? nB : null,
          empty_means: "not in any published region",
          note: "The geometry that produced this membership is exported separately as regions/region.geometry.json.",
        },
      };
    },
  });

  R().register({
    id: "region.geometry",
    group: "user", kind: "object",
    label: "Region geometry",
    detail: () => {
      const P = mod("POLYGON"), V = mod("VOLSEL");
      const bits = [];
      if (P && P.shape) bits.push(P.shape.kind);
      if (P && P.shapeA) bits.push("+ frozen A");
      if (V && (V.vol || V.volA)) bits.push("3D volume");
      return bits.join(" ") || "";
    },
    available: () => {
      const P = mod("POLYGON"), V = mod("VOLSEL");
      const any = (P && (P.shape || P.shapeA)) || (V && (V.vol || V.volA));
      return any ? true : { reason: "No lasso contour or 3D volume exists in this session." };
    },
    collect: (ctx) => {
      const P = mod("POLYGON"), V = mod("VOLSEL");
      const units = (ctx.meta.spatial && ctx.meta.spatial.units) || null;

      // A projected contour. `pts`/`vertices` are already dataset world
      // coordinates, so this is a description that can be re-evaluated, not a
      // picture of a camera position.
      const contour = (shape, verts) => {
        if (!shape && !(verts && verts.length)) return null;
        const o = { kind: shape ? shape.kind : "freehand" };
        if (shape && shape.kind === "circle") {
          o.center = shape.c ? shape.c.slice() : null;
          o.radius = num(shape.r);
        }
        const pts = (shape && shape.pts) || verts || [];
        o.vertices = pts.map(p => [num(p[0]), num(p[1])]);
        o.n_vertices = o.vertices.length;
        return o;
      };
      // A deformable sphere: base radius plus every bump (direction, amplitude,
      // width), which is exactly what volsel.js needs to reproduce the surface.
      const volume = (v) => v ? {
        kind: v.kind,
        centre: Array.isArray(v.centre) ? v.centre.slice() : null,
        radius: num(v.radius),
        bumps: (v.bumps || []).map(b => ({
          direction: Array.isArray(b.dir) ? b.dir.slice() : null,
          amplitude: num(b.amp), width: num(b.width),
        })),
        n_bumps: (v.bumps || []).length,
      } : null;

      const out = {
        coordinate_space: {
          frame: "dataset world coordinates",
          units,
          dimensions: (ctx.meta.spatial && ctx.meta.spatial.mode) === "3d" ? 3 : 2,
          note: "Not screen pixels. Independent of camera, zoom and rotation.",
        },
        projection: {
          // Which projection the contour was drawn against. A 2D outline drawn
          // over a 3D scene only reproduces under the same geometry mode.
          geometry_mode: ctx.viewer.geometryMode || null,
          embedding: ctx.viewer.embedName || null,
        },
        regions: {},
        provenance: {
          what: "The user-drawn objects that produced the region membership.",
          source: "POLYGON (contours) and VOLSEL (deformable 3D volumes)",
          selection_source: (P && P.selectionSource) || null,
          edit_phase: (P && P.editPhase) || null,
          volume_phase: (V && V.phase) || null,
          note: "Geometry only. Cell membership is a separate column in cells.csv; "
              + "re-evaluating this geometry against a different dataset would produce a different membership.",
        },
      };
      // While region B is being drawn POLYGON freezes A into shapeA/_verticesA
      // and keeps the live contour in shape/vertices — read both so a
      // comparison in progress exports both halves.
      const aContour = P ? (P.shapeA ? contour(P.shapeA, P._verticesA) : contour(P.shape, P.vertices)) : null;
      const bContour = (P && P.shapeA) ? contour(P.shape, P.vertices) : null;
      const aVol = V ? volume(V.volA || V.vol) : null;
      const bVol = (V && V.volA) ? volume(V.vol) : null;
      if (aContour || aVol) out.regions.A = { contour: aContour, volume: aVol };
      if (bContour || bVol) out.regions.B = { contour: bContour, volume: bVol };
      return out;
    },
  });

  R().register({
    id: "slab.configuration",
    group: "user", kind: "object",
    label: "Slab / 3D box bounds",
    detail: () => {
      const V = mod("VIEWER");
      if (!V || !V.slabs) return "";
      const on = ["x", "y", "z"].filter(k => {
        const s = V.slabs[k];
        return s && (s.min > s.full[0] || s.max < s.full[1]);
      });
      return on.length ? `restricting ${on.join(", ").toUpperCase()}` : "full extent";
    },
    available: () => {
      const V = mod("VIEWER");
      return (V && V.slabs) ? true
        : { reason: "Slabs exist only for 3D datasets." };
    },
    collect: (ctx) => {
      const V = ctx.viewer;
      const axes = {};
      let restricting = false;
      for (const k of ["x", "y", "z"]) {
        const s = V.slabs[k];
        if (!s) continue;
        const active = s.min > s.full[0] || s.max < s.full[1];
        if (active) restricting = true;
        axes[k] = { full_min: num(s.full[0]), full_max: num(s.full[1]),
                    min: num(s.min), max: num(s.max), restricting: active };
      }
      return {
        axes, restricting,
        units: (ctx.meta.spatial && ctx.meta.spatial.units) || null,
        provenance: {
          what: "The axis-aligned slab bounds currently applied to the 3D view.",
          source: "VIEWER.slabs (the same state the 3D box handles drag)",
          note: "Bounds only. Which cells fall inside is not written here; publish a slab "
              + "region to get that as a membership column.",
        },
      };
    },
  });

  R().register({
    id: "categories.names_and_colors",
    group: "user", kind: "object",
    label: "Category names and colours",
    detail: (ctx) => {
      const c = ctx.categoricalFields();
      const n = c.reduce((a, x) => a + x.levels.length, 0);
      return c.length ? `${c.length} field${c.length === 1 ? "" : "s"} · ${n} levels` : "";
    },
    available: (ctx) => ctx.categoricalFields().length
      ? true : { reason: "This dataset has no categorical fields." },
    collect: (ctx) => ({
      fields: ctx.categoricalFields().map(c => ({
        field: c.name, source_obs: c.sourceObs, dtype: c.dtype,
        missing_index: c.missing, is_niche: c.isNiche,
        // Level order is the stored order — the same order the integer codes
        // index into, so this doubles as the code -> name table.
        levels: c.levels.map((name, code) => ({
          code, name, color: (c.colors && c.colors[name]) || null,
        })),
      })),
      cell_type_colors: ctx.meta.cell_type_colors || null,
      provenance: {
        what: "The display name and colour of every category level, including renames and colour picks made in PointillViz.",
        source: "meta.extra_categorical / meta.cell_type_colors (persisted server-side via meta_patch)",
        note: "`code` is the integer stored in cells.bin for that level. Levels are listed in stored order.",
      },
    }),
  });

  // ==========================================================================
  // GROUP: derived — results this session already computed
  // ==========================================================================

  R().register({
    id: "cells.surface_depth",
    group: "derived", kind: "cells",
    label: "Surface depth",
    detail: () => {
      const S = mod("SURFACE_DEPTH");
      return (S && S.values) ? `${S.values.length} values` : "";
    },
    available: () => {
      const S = mod("SURFACE_DEPTH");
      return (S && S.values && S.values.length)
        ? true : { reason: "Surface depth has not been computed in this session." };
    },
    collect: (ctx) => {
      const S = mod("SURFACE_DEPTH");
      const v = S.values;
      return {
        columns: [{ name: "surface_depth", type: "float",
                    unit: (ctx.meta.spatial && ctx.meta.spatial.units) || null,
                    values: v, format: (i) => f(v[i]) }],
        provenance: {
          what: "Distance from each cell to the reconstructed tissue surface.",
          source: "SURFACE_DEPTH.values (/api/surface_depth)",
          parameters: S.params || S._params || null,
          missing_rule: "Cells with no depth carry NaN and are written as an empty field.",
        },
      };
    },
  });

  // Every already-computed pathway score for the open dataset, from the ONE
  // shared register (pathwayScores.js). Both producers — the Pathways tab and
  // the Pathway Gallery — write there, so a score is available here whichever
  // surface computed it. Nothing is computed here: that would stream the gene
  // matrix — exactly the expensive work the export must not trigger.
  //
  // The register is keyed by pathway id and scoped to the open dataset, so a
  // pathway cannot appear twice and there is nothing to deduplicate.
  const pathwayEntries = () => {
    const S = mod("PATHWAY_SCORES");
    return S ? S.list() : [];
  };

  // Column names come from the pathway's display name, which two different
  // pathways can normalise to the same string ("TNF-α signaling" and
  // "TNF α signaling" both give pathway_tnf_signaling). Rather than ship a
  // default selection that refuses to export, the second and later collisions
  // get their pathway id appended — deterministic, still readable, and the
  // original name stays in the manifest either way.
  const pathwayColumnNames = (entries) => {
    const used = new Set();
    const out = new Map();
    for (const e of entries) {
      let name = colName("pathway_" + (e.name || e.id));
      if (used.has(name)) name = colName(name + "_" + e.id);
      let n = 2;
      while (used.has(name)) name = colName(name + "_" + n++);
      used.add(name);
      out.set(e.id, name);
    }
    return out;
  };

  R().register({
    id: "cells.pathway_scores",
    group: "derived", kind: "cells",
    label: "Pathway scores",
    detail: () => {
      const e = pathwayEntries();
      return e.length ? `${e.length} calculated pathway${e.length === 1 ? "" : "s"}` : "";
    },
    available: () => pathwayEntries().length
      ? true
      : { reason: "No calculated pathways are available. Calculate a pathway in the Pathways tab to add it." },
    // One selectable entry per already-calculated pathway. This is what lets
    // the builder offer them individually; the provider stays one provider.
    subItems: () => {
      const all = pathwayEntries();
      const names = pathwayColumnNames(all);
      return all.map(e => ({
        id: e.id,
        label: e.name,
        detail: `${e.usedGenes.length}/${(e.definedGenes || e.usedGenes).length} genes`,
        columnName: names.get(e.id),
      }));
    },
    // `opts.subIds` is the user's pathway selection; null means "all of them",
    // which is what a caller without a selection passes.
    collect: (ctx, opts) => {
      const all = pathwayEntries();
      const names = pathwayColumnNames(all);
      const wanted = opts && Array.isArray(opts.subIds) ? new Set(opts.subIds) : null;
      const entries = wanted ? all.filter(e => wanted.has(e.id)) : all;
      const cols = [], per = [];
      for (const e of entries) {
        const vals = e.values;
        const name = names.get(e.id);
        cols.push({ name, type: "float", values: vals, subId: e.id, format: (i) => f(vals[i]) });
        per.push({
          column: name, pathway_id: e.id, pathway_name: e.name,
          source: e.source || null,
          genes: e.definedGenes ? e.definedGenes.slice() : null,
          n_genes: e.definedGenes ? e.definedGenes.length : null,
          used_genes: e.usedGenes.slice(),
          missing_genes: e.missingGenes.slice(),
          max_abs: num(e.maxAbs),
          // Which surface produced the score. Recorded because a reader may
          // want to know it; it has no effect on the numbers, which are the
          // same calculation either way.
          computed_in: e.origin,
          computed_at: e.computedAt,
        });
      }
      return {
        columns: cols,
        provenance: {
          what: "Per-cell pathway module scores.",
          source: "PATHWAY_SCORES — the shared register both the Pathways tab and the Pathway Gallery write to",
          method: "Scanpy-style module score: mean log1p expression of the signature genes "
                + "minus the mean of a control set sampled from the same expression bins.",
          control_set: "50 genes per signature gene, drawn from that gene's own nnz bin, "
                     + "excluding the signature. The RNG is seeded from the gene list, so the "
                     + "same signature always draws the same controls.",
          normalisation: "Each gene's log1p values are divided by that gene's maximum before summing.",
          colour_scale: "icefire, symmetric about zero, with each pathway's own max_abs "
                      + "(the 99th percentile of |score|) — the same scale the Pathways tab shows.",
          pathways: per,
          note: "Only pathways already calculated in this session are included, and only those the "
              + "user selected; nothing was recomputed for the export.",
          identity_note: "A score is registered under a pathway id only when it was calculated from "
              + "that pathway's own gene list. A freely edited gene list is never filed under a "
              + "stored pathway's identity, and each pathway appears exactly once however often or "
              + "wherever it was calculated.",
        },
      };
    },
  });

  R().register({
    id: "cells.gradient_position",
    group: "derived", kind: "cells",
    label: "Gradient position",
    detail: () => {
      const G = mod("GRADIENT");
      return (G && G.proj) ? `${G.proj.mode} transect` : "";
    },
    available: () => {
      const G = mod("GRADIENT");
      const p = G && G.proj;
      if (!p) return { reason: "No distance-gradient transect is drawn in this session." };
      return (p.tArr || p.sdist) ? true : { reason: "The transect carries no per-cell projection." };
    },
    collect: (ctx) => {
      const G = mod("GRADIENT");
      const p = G.proj;
      const units = (ctx.meta.spatial && ctx.meta.spatial.units) || null;
      const cols = [];
      if (p.tArr) {
        const t = p.tArr;
        cols.push({ name: "gradient_t", type: "float", values: t, format: (i) => f(t[i]) });
      }
      // A curve's position in data units: the arc length from A to the cell's
      // nearest point of the curve (the panel chart's x-axis).
      if (p.mode === "curve" && p.tArr) {
        const t = p.tArr, L = p.len;
        const s = new Float32Array(t.length);
        for (let i = 0; i < t.length; i++) s[i] = t[i] * L;
        cols.push({ name: "gradient_arc_length", type: "float", unit: units,
                    values: s, format: (i) => f(s[i]) });
      }
      if (p.sdist) {
        const d = p.sdist;
        cols.push({ name: "gradient_signed_distance", type: "float",
                    unit: units,
                    values: d, format: (i) => f(d[i]) });
      }
      if (p.inBand) {
        const b = p.inBand;
        cols.push({ name: "gradient_in_band", type: "bool", values: b,
                    format: (i) => (b[i] ? "1" : "0") });
      }
      const pt = (x, y) => [num(x), num(y)];
      const curveGeometry = (c) => ({
        curve: Array.from(c.xs, (x, i) => pt(x, c.ys[i])),
        control_points: (c.control || []).map(q => pt(q.x, q.y)),
        total_length: num(c.total),
        smoothing: "the drawn points simplified (Douglas–Peucker, 2.5 screen px), "
          + "splined (centripetal Catmull–Rom) and resampled into equal arcs",
      });
      return {
        columns: cols,
        provenance: {
          what: "Each cell's position relative to the drawn distance-gradient transect.",
          source: "GRADIENT.proj",
          mode: p.mode,
          band_percent: num(p.mode === "curve" ? G.curveBandPct : G.bandPct),
          transect_length: num(p.len),
          band_half_width: num(p.bandHalf),
          geometry: p.mode === "line" ? { a: p.a, b: p.b }
                  : p.mode === "curve" ? curveGeometry(p.curve)
                  : { closed_polygon: true },
          coordinate_space: "dataset world coordinates",
          projection: p.mode === "curve"
            ? "each cell within band_half_width of the curve is projected onto its nearest point of the curve "
              + "(nearest stretch wins where the curve comes back near itself); cells whose nearest point is "
              + "an end of the curve and that lie beyond it are excluded, as beyond A or B on a line"
            : undefined,
          columns_meaning: {
            gradient_t: "fractional position along the transect, 0 at the start, 1 at the end; 0 outside the band",
            gradient_arc_length: "curve only: arc length from A to the cell's nearest point of the curve, in dataset units; 0 outside the band",
            gradient_signed_distance: "signed distance to the contour; negative inside",
            gradient_in_band: "1 if the cell lies within the analysed band",
          },
          note: "Valid only for the transect currently drawn. Closing the Gradient tool discards it.",
        },
      };
    },
  });

  // A community tool's per-cell answers: `cells` (one number per cell) and
  // `labels` (one category per cell). Either or both, as the last run returned.
  // Each tool has a window of its own; the one taken is the window whose map
  // is on the canvas, else the latest per-cell result (PLUGINS.perCellWindow).
  const toolWindow = (P) => (P && typeof P.perCellWindow === "function") ? P.perCellWindow() : P;
  const toolPerCell = (P) => {
    const r = P && P._result;
    const has = (x) => x && Array.isArray(x.values) && x.values.length;
    return { cells: r && has(r.cells) ? r.cells : null, labels: r && has(r.labels) ? r.labels : null };
  };

  R().register({
    id: "cells.tool_result",
    group: "derived", kind: "cells",
    label: "Community tool result",
    detail: () => {
      const P = toolWindow(mod("PLUGINS"));
      const { cells, labels } = toolPerCell(P);
      return [cells && (cells.label || P._openId), labels && (labels.label || P._openId)]
        .filter(Boolean).join(" · ");
    },
    available: () => {
      const { cells, labels } = toolPerCell(toolWindow(mod("PLUGINS")));
      return (cells || labels)
        ? true : { reason: "No community tool has produced a per-cell result in this session." };
    },
    collect: (ctx) => {
      const P = toolWindow(mod("PLUGINS"));
      const { cells: c, labels: lab } = toolPerCell(P);
      const columns = [];
      if (c) {
        const vals = c.values;
        columns.push({ name: colName(c.label || P._openId || "tool_result"), type: "float",
                       unit: c.units || null, values: vals, format: (i) => f(vals[i]) });
      }
      if (lab) {
        const cats = (lab.categories || []).map(String), codes = lab.values;
        let name = colName(lab.label || P._openId || "tool_labels");
        if (columns.some(col => col.name === name)) name += "_label";
        columns.push({
          name, type: "category", categories: cats, values: codes,
          // A cell with no category is an empty field, never the first one.
          format: (i) => {
            const v = codes[i];
            return (Number.isInteger(v) && v >= 0 && v < cats.length) ? cats[v] : "";
          },
        });
      }
      return {
        columns,
        provenance: {
          what: (c && c.label) || (lab && lab.label) || "Per-cell result from a community tool.",
          source: [c && "PLUGINS._result.cells", lab && "PLUGINS._result.labels"].filter(Boolean).join(" + "),
          tool_id: (P && P._openId) || null,
          // What the run behind these values sent (a sweep: at the step shown),
          // not the form: the form keeps answers a run never sent — a column
          // after a gene run — and whatever was moved since.
          parameters: P && typeof P.resultParams === "function" ? P.resultParams() : null,
          units: (c && c.units) || null,
          domain: c && Array.isArray(c.domain) ? c.domain.slice() : null,
          contract: "Community tools return exactly n_cells values in dataset order: numbers with NaN " +
                    "where there is no value (cells), or category codes with null where there is none (labels).",
          note: "The tool is third-party code; PointillViz does not verify what the numbers mean.",
        },
      };
    },
  });

  // ==========================================================================
  // GROUP: table — results whose rows are not cells
  // ==========================================================================

  R().register({
    id: "table.cell_type_distribution",
    group: "table", kind: "table",
    label: "Cell-type distribution",
    detail: () => {
      const D = mod("CELL_TYPE_DISTRIBUTION");
      return (D && D._data) ? `${D._data.rows.length} types · ${D._data.total} cells` : "";
    },
    available: () => {
      const D = mod("CELL_TYPE_DISTRIBUTION");
      return (D && D._data && D._data.rows && D._data.rows.length)
        ? true : { reason: "The cell-type distribution has not been built in this session." };
    },
    collect: () => {
      const D = mod("CELL_TYPE_DISTRIBUTION");
      const d = D._data;
      return {
        columns: ["cell_type", "n_cells", "percent", "color"],
        rows: d.rows.map(r => [
          r.t, r.c, f(d.total > 0 ? (r.c / d.total) * 100 : 0), r.col || "",
        ]),
        provenance: {
          what: "How many cells carry each cell type.",
          source: "CELL_TYPE_DISTRIBUTION._data (counted locally from the resident cell-type column)",
          total_cells_counted: d.total,
          order: "descending by count, as displayed",
        },
      };
    },
  });

  R().register({
    id: "table.niche_enrichment",
    group: "table", kind: "table",
    label: "Niche enrichment",
    // The niche resolution on screen, over the cells it was counted on
    // (NICHE_ENRICHMENT.currentResult) — never another cached field.
    detail: () => {
      const N = mod("NICHE_ENRICHMENT");
      const cur = N && typeof N.currentResult === "function" ? N.currentResult() : null;
      const e = cur && cur.data;
      return e ? `${e.niches.length} niches × ${e.typesOrder.length} cell types` : "";
    },
    available: () => {
      const N = mod("NICHE_ENRICHMENT");
      const cur = N && typeof N.currentResult === "function" ? N.currentResult() : null;
      if (!cur) return { reason: "No niche enrichment has been drawn in this session." };
      const e = cur.data;
      return (e && e.matrix && e.matrix.length)
        ? true : { reason: "The niche enrichment result is empty." };
    },
    collect: () => {
      const N = mod("NICHE_ENRICHMENT");
      // Long format rather than a wide matrix: it survives a rename, it is
      // trivially pivotable, and it carries the counts the ratio came from.
      const { key, data: e, field } = N.currentResult();
      const s = e.scope || {};
      const rows = [];
      for (let k = 0; k < e.niches.length; k++) {
        for (const t of e.typesOrder) {
          rows.push([
            e.niches[k], e.types[t],
            e.observed && e.observed[k] ? e.observed[k][t] : "",
            e.expected && e.expected[k] ? f(e.expected[k][t]) : "",
            e.matrix && e.matrix[k] ? f(e.matrix[k][t]) : "",
          ]);
        }
      }
      return {
        columns: ["niche", "cell_type", "observed_cells", "expected_cells", "log2_enrichment"],
        rows,
        provenance: {
          what: "Enrichment of each cell type within each niche.",
          niche_field: field,
          source: s.atlas
            ? "POST /api/niche_counts: per-section counts over every cell of the shown sections"
            : "NICHE_ENRICHMENT: per-section counts over the resident columns (every cell)",
          cache_key: key,
          sections: Array.isArray(s.sections) ? s.sections.slice() : null,
          n_cells_read: Number.isFinite(s.nCells) ? s.nCells : null,
          n_cells_counted: e.N,
          statistic: "log2((observed + 1) / (expected + 1)). observed = the cells of the niche and cell type, " +
            "summed over sections; expected = for each section, its niche total × its cell-type total ÷ its " +
            "cells, summed over sections.",
          note: "Cells missing either the niche or the cell-type value are excluded from every count.",
        },
      };
    },
  });

  R().register({
    id: "table.colocalization",
    group: "table", kind: "table",
    label: "Colocalization matrix",
    detail: () => {
      const C = mod("COLOCALIZATION");
      const h = C && C._heatmap;
      return h ? `${h.types.length} × ${h.types.length}` : "";
    },
    available: () => {
      const C = mod("COLOCALIZATION");
      const h = C && C._heatmap;
      return (h && h.matrix && h.types && h.types.length)
        ? true : { reason: "No colocalization matrix has been computed in this session." };
    },
    collect: () => {
      const C = mod("COLOCALIZATION");
      const h = C._heatmap;
      const rows = [];
      for (let r = 0; r < h.types.length; r++) {
        for (let c = 0; c < h.types.length; c++) {
          const v = h.matrix[r] ? h.matrix[r][c] : undefined;
          rows.push([h.types[r], h.types[c], typeof v === "number" ? f(v) : ""]);
        }
      }
      return {
        columns: ["cell_type_a", "cell_type_b", "value"],
        rows,
        provenance: {
          what: "Pairwise spatial colocalization between cell types.",
          source: "COLOCALIZATION._heatmap (/api/colocalize)",
          n_types: h.types.length,
          counts_per_type: Array.isArray(h.counts) ? h.counts.slice() : null,
          note: "Emitted in long format; row and column order follow the matrix as computed.",
        },
      };
    },
  });

  R().register({
    id: "table.differential_expression",
    group: "table", kind: "table",
    label: "Differential expression ranking",
    detail: () => {
      const D = mod("DIFFEXP");
      const s = D && D._state;
      if (!s || !s.result || !s.ranAs) return "";
      return s.ranAs.source ? `community ${s.ranAs.source.community}`
                            : `${s.ranAs.groupA} vs ${s.ranAs.groupB}`;
    },
    available: () => {
      const D = mod("DIFFEXP");
      const s = D && D._state;
      return (s && s.result && Array.isArray(s.result.genes) && s.result.genes.length)
        ? true : { reason: "No differential expression has been run in this session." };
    },
    collect: () => {
      const D = mod("DIFFEXP");
      const s = D._state;
      const genes = s.result.genes;
      // Columns are taken from the payload itself rather than a hardcoded list,
      // so a backend that adds a statistic is carried through instead of
      // silently dropped. "gene" is pinned first; the rest are sorted for a
      // deterministic header.
      const keys = new Set();
      for (const g of genes) for (const k of Object.keys(g)) keys.add(k);
      keys.delete("gene");
      const cols = ["gene"].concat(Array.from(keys).sort());
      return {
        columns: cols,
        rows: genes.map(g => cols.map(k => {
          const v = g[k];
          return typeof v === "number" ? f(v) : (v == null ? "" : v);
        })),
        provenance: {
          what: "Ranked differential expression for the comparison currently on screen.",
          source: "DIFFEXP._state.result (/api/diffexp or /api/community_diffexp)",
          comparison: s.ranAs ? {
            kind: s.ranAs.source ? "community" : "category",
            field: s.ranAs.field || null,
            group_a: s.ranAs.groupA || null,
            group_b: s.ranAs.groupB || null,
            min_total: s.ranAs.source ? null : (s.ranAs.minTotal || 0),
            community: s.ranAs.source ? s.ranAs.source.community : null,
            community_key: s.ranAs.source ? s.ranAs.source.key : null,
            atlas_composition: s.ranAs.source ? (s.ranAs.source.atlas || null) : null,
          } : null,
          row_order: "as returned by the backend, before any table sorting applied in the panel",
          note: "The ranking only. Per-cell expression values for the chipped genes are not included — "
              + "they exist only for those genes and only over the two compared groups.",
        },
      };
    },
  });

  // The distance-gradient profile on screen — the numbers behind the chart,
  // whether it is drawn on the tissue or in the popup's profile panel. One row
  // per bin (per sector and bin for a polygon), smoothed as plotted and as
  // measured.
  R().register({
    id: "table.gradient_profile",
    group: "table", kind: "table",
    label: "Distance-gradient profile",
    detail: () => {
      const G = mod("GRADIENT");
      const t = G && G.transect;
      if (!t || !t.bins) return "";
      const nb = t.bins.mean ? t.bins.mean.length : t.bins.perAngle.mean[0].length;
      return `${t.proj.mode} · ${t.label || "feature"} · ${nb} bins`;
    },
    available: () => {
      const G = mod("GRADIENT");
      const t = G && G.transect;
      return (t && t.bins && (t.bins.mean || t.bins.perAngle))
        ? true : { reason: "No distance-gradient profile has been computed in this session." };
    },
    collect: (ctx) => {
      const G = mod("GRADIENT");
      const t = G.transect, p = t.proj;
      const units = (ctx.meta.spatial && ctx.meta.spatial.units) || null;
      const rows = [];
      let columns, xAxis;
      // As in the panel: a smoothed value only between the first and last bin
      // that hold cells (outside them the smoother can only extrapolate), and
      // a measured value only for a bin that holds cells.
      const spanOf = (total) => {
        let a = -1, b = -1;
        for (let i = 0; i < total.length; i++) if (total[i] > 0) { if (a < 0) a = i; b = i; }
        return [a, b];
      };
      if (p.mode === "polygon") {
        const pa = t.bins.perAngle, nb = pa.mean[0].length;
        const inner = p.direction === "inner";
        const span = inner ? 1 : p.outerRadius;
        columns = ["sector", "bin", "bin_start", "bin_end", "bin_centre", "n_cells", "n_expressing",
                   "mean", "pct_expressing", "mean_unsmoothed", "pct_expressing_unsmoothed"];
        for (let k = 0; k < pa.mean.length; k++) {
          const [a, b] = spanOf(pa.total[k]);
          for (let i = 0; i < nb; i++) {
            const drawn = a >= 0 && i >= a && i <= b, measured = pa.total[k][i] > 0;
            rows.push([k, i, f(i / nb * span), f((i + 1) / nb * span), f((i + 0.5) / nb * span),
                       pa.total[k][i], pa.expr ? pa.expr[k][i] : "",
                       drawn ? f(pa.mean[k][i]) : "", drawn ? f(pa.pct[k][i]) : "",
                       pa.raw && measured ? f(pa.raw.mean[k][i]) : "", pa.raw && measured ? f(pa.raw.pct[k][i]) : ""]);
          }
        }
        xAxis = inner
          ? "fraction of the way from the polygon edge (0) to its centroid (1), along each sector's ray"
          : `distance outward from the polygon edge, in ${units || "dataset units"}`;
      } else {
        const b = t.bins, nb = b.mean.length, L = p.len;
        const [a0, b0] = spanOf(b.total);
        columns = ["bin", "bin_start", "bin_end", "bin_centre", "n_cells", "n_expressing",
                   "mean", "pct_expressing", "mean_unsmoothed", "pct_expressing_unsmoothed"];
        for (let i = 0; i < nb; i++) {
          const drawn = a0 >= 0 && i >= a0 && i <= b0, measured = b.total[i] > 0;
          rows.push([i, f(i / nb * L), f((i + 1) / nb * L), f((i + 0.5) / nb * L),
                     b.total[i], b.expr[i], drawn ? f(b.mean[i]) : "", drawn ? f(b.pct[i]) : "",
                     b.raw && measured ? f(b.raw.mean[i]) : "", b.raw && measured ? f(b.raw.pct[i]) : ""]);
        }
        xAxis = p.mode === "curve"
          ? `arc length along the curve from A, in ${units || "dataset units"}`
          : `distance along the line from A, in ${units || "dataset units"}`;
      }
      return {
        columns,
        rows,
        provenance: {
          what: "The distance-gradient profile currently on screen, one row per bin.",
          source: "GRADIENT.transect",
          mode: p.mode,
          feature: t.label || null,
          feature_kind: t.kind || null,
          bins: (p.mode === "polygon" ? t.bins.perAngle.mean[0] : t.bins.mean).length,
          bin_axis: xAxis,
          smoothing: G.smooth > 0
            ? `Whittaker–Eilers, lambda = ${G.smooth}; empty bins carry no weight`
            : "none (lambda = 0): the bins as measured",
          band_percent: p.mode === "polygon" ? null : num(p.mode === "curve" ? G.curveBandPct : G.bandPct),
          band_half_width: p.mode === "polygon" ? null : num(p.bandHalf),
          transect_length: p.mode === "polygon" ? null : num(p.len),
          polygon: p.mode === "polygon" ? {
            direction: p.direction, outer_radius: num(p.outerRadius),
            sector_tolerance_percent: num(G.polyBandPct), n_sectors: p.nRays,
            sector_bisector_degrees: Array.from({ length: p.nRays }, (_, k) => num((k + 0.5) * 360 / p.nRays)),
          } : null,
          shown_in: (p.mode === "curve" || G.profileWhere === "panel") ? "profile panel" : "on the tissue",
          columns_meaning: {
            n_cells: "cells in the bin (cells without a value for the feature are not counted)",
            n_expressing: "cells in the bin whose value is above zero",
            mean: "mean value of the feature in the bin, smoothed as plotted; empty before the first "
                + "and after the last bin that holds cells, where nothing is plotted",
            pct_expressing: "share of the bin's cells above zero, in percent, smoothed as plotted; empty where mean is",
            mean_unsmoothed: "the bin's measured mean; empty for a bin without cells",
            pct_expressing_unsmoothed: "the bin's measured share above zero, in percent; empty for a bin without cells",
          },
          note: "Valid only for the transect currently drawn. Per-cell positions are exported "
              + "separately as Gradient position.",
        },
      };
    },
  });
})();
