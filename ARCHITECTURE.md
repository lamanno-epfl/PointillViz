# PointillViz — Architecture

## High-level

```
   .h5ad on disk ┐  chosen in the file dialog (/api/file_dialog), the in-page browser (/api/browse) or by path
       │         │
       ▼         │
   introspect.py ┘── /api/introspect (POST), /api/datasets (GET)
       │
       ▼  introspect (obs/var/obsm/layers)
       │
   wizard UI  ── user maps fields → UI tabs
       │
       ▼  convert.py
   datasets/<name>/
     meta.json           dataset name, provenance, sections, cell types, palettes,
                         and record_layout (per-field {name, dtype, offset, role})
                         describing exactly how cells.bin is laid out
     cells.bin           variable-width per-cell record (see below)
     gene_counts.bin     sparse CSC, one packed block per gene (backend/genecodec.py; see below)
     gene_index.json     per-gene byte offsets, lengths, nnz, escapes, max; "layout": "packed", checksum
     qc_source.npz       only after a gene transform: the true totals QC reads (see gene_counts.bin below)
     obsm_<name>.bin     optional dense per-cell matrices (any numeric channels, 2 to 32,768)
     obsm_<name>_index.json
     embedding_<name>.csv  optional 2D embedding (UMAP, t-SNE) as CSV
     plinth/             home Showcase assets, a rebuildable cache (see below)
     ../manifest.json    (one per `datasets/` root) lists all converted datasets

   serve.py  -- HTTP Range-aware static server + small JSON API
        │
        ▼
   frontend/ (vanilla JS + vendored deck.gl 9)
       │
       ├── atmosphere.js   — particle constellation + plate spotlight tracking
       ├── app.js          — bootstrap: plate grid, theme, count-up stats
       ├── specimen.js     — home Showcase surface (Plinth), with
       │                     plinthScene.js (three.js r128) + plinthAssets.js
       ├── viewer.js       — tab-aware paint engine
       │                     · 2D: OrthographicView + ScatterplotLayer
       │                     · 3D: OrbitView      + ScatterplotLayer (3-coord pos)
       │                     · CPU-side Z-slab mask
       │                     · scale bar (adaptive units) + mini-map (with viewport rect)
       ├── tabs.js         — dynamic tab registry (one per data type):
       │                     Types / Cats / Conts / Genes / Obsm /
       │                     Stats / Slab / Embed.
       │                     Genes has 3 sub-modes: Raw, Multi-RGB, Pathway.
       ├── polygon.js      — lasso (2D data-coords, 3D screen-projected) →
       │                     /api/region_summary → side panel
       ├── lens.js         — "Under the lens": live readout of the cells in view
       │                     (live.js bus · cellgrid.js exact index · livecharts.js)
       └── assistant.js    — the Assistant notebook (Claude Code, server-side)
```

The viewer is **data-driven**: nothing about cell types / genes /
neighborhoods is hardcoded. `viewer.js` only knows the tab registry;
each tab decides whether it's visible for the current dataset and
provides a per-cell paint function. New data type → new tab module.

## Import wizard: the Map step's two views

One set of native controls (their ids are in `frontend/index.html`, and
`WIZARD.buildSchema()` reads only them), two ways to see them, switched on the
step's top strip and remembered in `localStorage` (`pv-wizard-map-view`).
`wizardStep2.js` draws them as tiles. `wizardMapWires.js`, on the wire engine `PB`
in `wizardWires.js`, draws the file's entries and the tabs as two columns with one
wire per assignment of the model (`WIZARD._ovModel`). A patch is one write to a
native control with a real change event, and the board redraws from the model, so
neither view holds any mapping of its own and they cannot disagree. A destination
opens its field through `WIZ_BENCH.openField(id, { anchor })`: there is no second
form. While Wires is on the tiles have no height and `visibility: hidden`, never
`display: none`, because the sheets that open from them live inside them. A field
with no sheet or picker of its own, and the Space and Genes tiles for their main
field, then rises as a card over the page (`.bn2-raised`).

A field may sit inside another (`partOf` in `wizardFieldRegistry.js`): the three
sources of Cell Boundaries (`polygons-list`, `boundaries-list`, `polygon-files`) and
Pixel size under Units (`map-pixel-size`). Each keeps its own `?` and its own schema
key (`polygons`, `boundaries`, `polygon_files`, `spatial.pixel_size_um`); the tile,
the field list and Remove act on the outer field.

## Home Showcase (Plinth)

The right half of the home page's Showcase row shows the carousel's selection
as one lit object in a dark gallery: a glass slide for a 2D section, a point
cloud at its real z for a 3D volume, a tray of identical slides for an atlas.
It turns slowly; the pointer leans the camera, a drag turns it, and hovering a
tray names the section under the pointer.

```
backend/plinth.py                 GET /api/datasets/<name>/plinth
  reads meta.json + cells.bin       200 ready {version, base, asset}
  (or the atlas shards)             202 building {pct, msg}   ← one worker,
  writes datasets/<name>/plinth/        most recently asked first
    plinth.json   sidecar + fingerprint of its inputs
    composite-{color,alpha}.png  2D: dominant cell type (indexed, exact
                                     palette) + coverage, 2048 px
    shadow-{soft,crisp}.png      2D: baked from the coverage
    points.bin + footprint.png   3D: ≤80k u16 records (x, y, z, type)
    tray-{color,alpha}.png       atlas: one identical cell per section; a section
                                 too dense to resolve is splatted at 1.8× its
                                 drawn cells' spacing, as dense as a 2D decal
        │
frontend/js/plinthAssets.js   polls the route, recombines colour + coverage on
        │                     a canvas, shares textures by reference count
frontend/js/plinthScene.js    the room: unlit data marks (palette colours reach
        │                     the screen untouched), lit chrome, swept-cylinder
        │                     camera fit, at most six built objects cached
frontend/js/specimen.js       SPECIMEN.show(entry) from app.js; label, turntable,
                              pointer, theme, visibility, fallbacks
```

The assets are a cache of the converted dataset, like its thumbnail: a
palette edit (meta.json) or a re-import changes the fingerprint and the next
request rebuilds them; `python -m backend.plinth --all` backfills. They need
numpy; without it (or without WebGL, or while a build runs) the surface shows
the dataset's thumbnail instead.

**A cell is drawn as large as it is.** Where cells lie closer together than a
decal resolves (every large section), they are splatted at one fixed radius and
merge into tissue. Where they do not — a spot array, a section of a few
thousand cells — that radius leaves specks on bare glass, so each cell is
stamped as a disc of its own size instead: the radius the dataset declares
(`meta.display.cell_radius`, the one the viewer draws), else half its
nearest-neighbour distance. `_lay_out` in `backend/plinth.py` decides, frames
the section by its discs so the outer row is whole, and records the choice in
the sidecar's `mark`. A slide stands on nothing: any support would lie under
the section and show through wherever the section leaves its slide bare.

The generator is loaded once per server process, so a change to
`backend/plinth.py` (and its `GENERATOR_VERSION`) reaches the page only after
the server is restarted; the assets then rebuild on their next request.

## Atlas datasets (many harmonized sections)

An **atlas** is a second on-disk shape for a dataset, produced by
`backend/atlas.py` from a *directory* of harmonized sections (`.h5ad` files and
SpatialData stores), or from ONE file or store whose sections are the values of
an `.obs` column, rather than a single upload. It exists because the ordinary format does not survive
cohort scale: a cohort of millions of cells as one `cells.bin` is a single large
download, decoded by a `DataView` loop over every record before the first pixel.

```
datasets/<name>/
  meta.json                     atlas: true — cohort-level schema
  qc.json                       cohort QC, computed over EVERY cell
  thumbnail.png
  obsm_<name>_index.json        a channel matrix's channels, ranges over every section
  sections/<section_id>/
    cells.bin                   section-local coords, SHUFFLED row order
    gene_counts.bin             CSC over this section's cells, packed like gene_counts.bin
    gene_index.json             per-gene ranges + LOD cut table
    embedding_<name>.bin        interleaved f32 xy (not CSV — see below)
    obsm_<name>.bin             a dense channel matrix, one f32 block per channel
    obsm_<name>_index.json      its channels, offsets and ranges in this section
    thumbnail.png               rail tile image
    section.json
```

Three properties carry the feature:

1. **Sharding.** Only the selected sections are fetched.

2. **Section-local coordinates + runtime layout.** Shard coordinates have
   their own bbox moved to the origin and carry **no** grid offset — unlike
   `convert.py`, which bakes `offset_x/offset_y` into `cells.bin`
   (`convert.py:857-865`). `ATLAS.computeLayout()` recomputes the montage for
   whatever is selected *now*, so adding or removing a section re-flows the
   grid instead of leaving a hole.

3. **Deterministic shuffled row order ⇒ free level of detail.** Rows are
   written in a seeded permutation, so *any prefix of a shard is a uniform
   random sample of that section*. Thirty sections at once costs a prefix read
   per shard. Because per-gene CSC indices are sorted ascending, the cells of
   a prefix are the first `cut` entries of each gene column, and
   `gene_index.json` stores that cut per gene per LOD level (`lod_cuts`). In
   the packed layout those entries decode from the block's header and escapes
   plus the first `cut` bytes of its gaps and of its values (the index's
   `n_esc_idx` / `n_esc_val` say where each part starts), so a subsampled gene
   fetch is still two Range requests, not a download-and-filter.

An atlas has **one value dtype** for all its shards, `meta.genes.value_dtype`,
which the browser reads for every shard. Each section's worker writes its shard
in the requested dtype (`u16` by default) and keeps `u16` only if it keeps every
value (see gene_counts.bin below); if one shard has to be `f32`, `build_atlas`
writes the shards still in `u16` again as `f32` from their own values, which are
exact. `sections[].genes` (and `section.json`) record each shard's `total_nnz`,
`file_size`, `checksum` (its gene_counts.bin's SHA-1, as in its gene_index.json),
`value_dtype` and `layout`; the browser keys a shard's URLs on that entry, so they
change with the content.

Harmonization is checked, not assumed: categorical levels are **unioned**
across sections (a section may lack a level entirely), gene lists are
**unioned** too (sections of different technologies
keep every gene: a gene a section did not measure is an empty column in its
shard plus an entry in its `unmeasured_genes`, and every reader turns that into
"not measured" — NaN, never zero; see `diffexp.GenePanels`), columns carrying
one value per file are lifted out as **section covariates** (condition,
subject, genotype …) rather than encoded per cell, and identifier-like columns
(`cell_id`, one level per cell) are reported but never materialized.

**Embeddings and channel matrices, shared or per section.** A shard keeps its
embeddings (`embedding_<name>.bin`) and dense channel matrices
(`obsm_<name>.bin`, convert.py's layout: one f32 block per channel) in its own
row order, so a section's cells at any level of detail are the first `count`
values of each block. The browser reads a channel with one Range request per
section shown (`ATLAS.fetchObsmChannel`, offsets in `sections[].obsm[name]`) and
puts an embedding together the same way (`ATLAS.fetchEmbedding`). Each embedding
and matrix is marked `shared` in meta.json. A shared one is one fit over every
section — a UMAP of the whole cohort, a panel measured alike everywhere — and
applies to any selection; a per-section one was fitted on each section alone and
applies only while a single section is shown, since several of them would put
unrelated coordinate systems on one axis. `ATLAS._composeMeta` lists in
`meta.embeddings` and `meta.obsm_matrices` only the entries that apply to the
current selection (`embeddingIsMeaningful`, util.js). The import defaults to
shared for one file split into sections and to per section for a folder of
files. A matrix's channel names are read from `.uns` as for a single dataset, or
from each section's own `.uns` sub-dictionary in a file that keeps one per
section; `obsm_<name>_index.json` at the atlas root holds the channels and each
channel's range over every section (the lowest 1st and the highest 99th
percentile, as for continuous fields).

### How it reaches the existing viewer

`frontend/js/atlas.js` concatenates the loaded shards into exactly the dense,
canonically-indexed `fields`/`positions` arrays `VIEWER` already expects, and
publishes a **derived meta** (`n_cells`, `sections`, `section_levels` all
describing the *current composition*) as `VIEWER.meta`. Every existing tab,
the lasso, hover, the minimap and the screenshot path therefore work on an
atlas unchanged. Four seams in `viewer.js` branch on `ATLAS.active`:
`open()`, `_loadCellsBin()`, `fetchGene()`, `fetchEmbedding()`.

**Section covariates become per-cell fields.** Condition / batch / genotype are
section-level facts, but every categorical consumer in the app (Cats tab,
Stats, Alluvial, cross-tab focus) works on per-cell arrays. `_composeMeta`
therefore synthesizes an `extra_categorical` entry per *grouping* covariate and
`fillFields` stamps each section's value across its cells — which is what lets
a user colour a joint UMAP by condition and see batch structure. One `u8` per
cell per covariate.

Backend analyses that memmap a root `cells.bin` (`region.py`,
`colocalize.py`) call `atlas.compose_cells()` instead. Requests attach
`atlas_composition` (`ATLAS.tag()`). A request that sends or returns per-cell
indices (a region, the neighbourhood preview, a hotspot comparison) is answered
in that composition's own index space, so index *i* means the same cell on both
sides. Statistics run on every cell of the shown sections, whatever Detail draws
(see "Statistics over the shown sections" below).

**Tool runs read every cell.** `/api/plugins/run` on an atlas takes the
browser's composition (its sections at its level of detail) and runs the tool on
`atlas.full_detail_composition` of it (`plugins.full_detail_scope`): the lasso
subset moves to the same cells with `loaded_to_full_indices`, and with
`selection_geometry` (the outline from `POLYGON.selectionGeometry()`, viewer
coordinates) the undrawn cells inside it join the subset, tested by the
viewer's own even-odd rule on its float32 coordinates. The reply carries
`composition` (section ids and every row of each), the index space of every
per-cell array of the result. The panel maps `cells` and `labels` back to the
drawn cells (each section's drawn rows are the first rows of its rows);
`values_all` keeps the tool's own array, over which the colour ramp and the
category counts are taken, so colours and legends are the same at every Detail.
Other result kinds are not indexed by cells and pass unchanged.

**The Assistant's scope.** `agent_tools._turn_scope` decides the cells every
Assistant statistic reads on an atlas: the view_context's composition at full
detail, laid out as the viewer draws it; with a bound selection, the sections it
was drawn on at full detail, its indices moved with `loaded_to_full_indices`;
with no view of the atlas, every section, each in its own coordinates. A
selection that carries its outline (`atlas.geometry`, from
`POLYGON.selectionGeometry()`, checked by `agent._bind_atlas_selection`) holds
every cell inside it (`plugins.full_detail_scope`). One drawn below full detail
without an outline keeps only the drawn cells (`Space.drawn` marks them), so a
region's background and a `rest` group beside it are read at that sample.
`spatial_tools.load_space(dataset_dir, composition, *, laid_out, drawn, scope)`
holds those cells; a shape (circle, rect, polygon) is read in viewer
coordinates on a laid-out space and refused without `section` on an atlas with
no layout. `run_plugin` passes the full composition, maps an index array given
in atlas order into it, and returns `cells` / `labels` in atlas order (null
outside the sections read), the order `agent_kit.dataset(name)` and
`paint_values` use. Every result carries `scope`.

### UI

* **Chooser** — the Split View has the same two halves for an atlas as for any
  dataset (*Quality Control* | *Tissue*). The Tissue half shows the cohort
  montage, counts the sections, and enters the viewer on the user's last
  selection (the first section by default); the strip's *All* composes the
  whole cohort.
* **Section strip** — a docked, horizontally scrollable rail of section
  thumbnails under the canvas (grab-to-scroll included). Click = show only
  that section; Ctrl/⌘-click or **Multi** mode = add or remove; Shift-click =
  range from the last clicked tile; hover = focus it on the canvas; `[` / `]`
  step through the cohort. Multi-mode clicks are deferred by
  `ATLAS.COMMIT_DELAY_MS` so a burst costs one recomposition. Group-by a
  covariate to get colour-coded group
  headers that select a whole group in one click. Controls for **Columns** and
  **Detail**, plus the `Capped` chip, live in its header.
  It is a real layout row inside the `#viewer-stage` column flex, so deck.gl
  re-fits and the canvas overlays stay pinned to the canvas.
* **Detail** opens at Full on every visit (`ATLAS.quality = "full"` in
  `begin()`), so one section, a few or the whole cohort are drawn in full while
  they fit the ceiling below — except an atlas of more than
  `ATLAS.LARGE_ATLAS_CELLS` (5 M) cells, which opens at its 50% LOD level
  (`_openingQuality`). A sample picked in the strip (50% … 5%, an LOD
  level) holds for the rest of the visit and is not stored.
* **Composed-cell ceiling** — `ATLAS.MAX_CELLS` (16 M) bounds every Detail
  setting. Over it, `resolveLod` demotes to the finest LOD level that fits and
  `_loadSelected` trims whatever overshoot remains by a common factor, so each
  shard stays a uniform prefix and composition is preserved; a trimmed slice's
  gene fetch keeps only the entries of its composed rows. The shortfall is
  published as `ATLAS.cap` / `meta.atlas_capped` and surfaced in the strip, the
  header and the Atlas tab. deck.gl picks at most 2^24 − 1 = 16,777,215
  instances in one layer, so the ceiling stays under that.
* **Per-section embeddings** — each shard carries its own independently-fitted
  embedding, so a joint plot across sections is meaningless. `embeddingIsMeaningful`
  (util.js) gates both the Embed tab and the docked UMAP inset on a
  single-section composition; `ATLAS.recompose` unwinds embedding geometry
  before refilling the fields and re-enters it when the new composition is still
  one section.
* **Atlas tab** — cohort composition per section or per covariate group,
  differential abundance between two groups (**volcano plot** + Welch's t-test
  on the logit of *section-level* shares, 0.5 added to every count, then
  Benjamini–Hochberg over the cell types shown — replicates are sections, never
  cells; `_welchT` / `_tTwoSided` in tabs.js, `bhAdjustNegLog10` in util.js,
  shared with the Compare panel). All of it reads
  `meta.section_stats`, computed at import over every cell, and iterates
  `ATLAS.atlasMeta.sections` — the WHOLE cohort — rather than the composed
  selection, so neither Detail nor the current selection changes a number. A
  **Statistics over** control can narrow the scope to the composed sections
  explicitly. The DA group drop-downs count `_daReplicates(ctx, cov, g)`, the
  very sections the test takes (the scope's sections of the group with counted
  cells).
* **Import** — `frontend/js/atlasImport.js` adds a directory picker to the
  wizard's import step: browse server-side directories, scan (metadata only),
  review what harmonized, then run the import as a
  background job with progress. The picker lists a folder's `.h5ad` files and
  stores beside its subfolders; one chosen is scanned on its own and split into
  sections (**Sections from**). The report has the Map step's Tiles | Wires switch and
  remembered choice: `atlasWires.js` draws the report's own controls as a board, with
  wires from `buildSchema()` and patching through `PB.patchbay`, and shows the job on it.
  Import moves to the Convert step (`wizardStep3.js`), as an example dataset's server job
  does: `begin()` takes the report as an introspection, the split column as the section
  column (a folder's files as `sections`), and `/api/atlas/preview_points` (a few points
  per section, read from the files) for the tissue; the job's poll feeds `progress()`,
  and its result `reply()`.
* **Sources** — `scan_directory` reads every `.h5ad` file and every SpatialData
  store of a folder as one section; a store's table is read through the `.h5ad`
  copy the regular import uses (`spatialstore.materialize`), in one table and
  coordinate system for all stores. `scan_source` splits one file or store by an
  `.obs` column (`split_candidates`, `scan_split`): each value is a section
  described over its own cells, so a column with one value per section is a
  section covariate, as in a folder. At build time each split section reads only
  its rows (`_read_matrix`: windows of a row-major matrix; a column-major one is
  copied by rows once), store copies are made again on the server, and every
  copy is removed when the build ends.

### API

| Method | Path | Purpose |
|--------|------|---------|
| GET  | `/api/atlas/browse?path=` | List subfolders, section counts, `.h5ad` files and SpatialData stores. The Up button uses `parent`, which is null at the top. |
| POST | `/api/atlas/scan` | `{source_dir, pattern?}` or `{source_file, split_obs?}`, each with `{table?, coordinate_system?}` for stores → harmonization report |
| POST | `/api/atlas/build` | `{schema, workers?}` → `{job_id}` |
| POST | `/api/atlas/preview_points` | `{schema, keys}` → `{points: {key: points preview}, sections: [points preview or null]}`: a few points of each section, for the Convert step's picture |
| GET  | `/api/atlas/job?id=` | `{status, pct, msg, log, result, error}` |

The import browsers start at `POINTILLVIZ_ROOT` when set. The server checks
resolved paths against that folder, including files and stores discovered
during atlas scans and builds. Atlas patterns then match filenames in the
selected directory. Only previews and validation can reuse a cached table
from a store the server has opened within the root (`backend/fileroot.py`).
Without a root, the server accepts any path its account can read.

CLI equivalents:

```bash
python -m backend.atlas scan /path/to/sections --out report.json
python -m backend.atlas build --schema schema.json --workers 13
```

### Statistics over the shown sections

One rule set decides which cells every analysis reads in an atlas
(`backend/atlas.py`, `frontend/js/atlas.js`).

- **The shown sections.** A request carries the browser's composition,
  `atlas_composition` (`ATLAS.tag(body)`: section ids in display order, the
  `count` of rows drawn of each, layout offsets). Hidden sections never enter. A
  request without one (an API or script caller) reads every section.
- **Every cell.** A statistic runs on `statistics_meta(meta, body)`: the meta
  bound (`bind_composition`) to `full_detail_composition(meta, comp)`, the same
  sections in the same order with every row of each, whatever Detail draws.
  Other datasets pass through unchanged. The readers (`diffexp._load_cells_bin`,
  `compose_cells`, the gene readers) read the rows `meta["_composition"]` names;
  composed cells carry `section_idx`. A cell index drawn in the browser maps to
  the same cell with `loaded_to_full_indices(indices, loaded, full)` (a
  section's drawn rows are the first rows of its shard); per-cell answers for
  the browser come back in its own index space.
- **Caches.** Every result cache of a statistic includes
  `composition_key(comp)` of the rows read (section ids and row counts, layout
  offsets left out): two choices of sections never share an entry, and Detail
  never forks one.
- **Like with like.** When the cells come from several sections (an atlas, or a
  flat dataset whose cells carry `section_idx`), references, expected counts and
  centring are taken per section and combined, never pooled: the region's and
  the Lens's reference shares (Σ_s n_s · p_s), niche expected counts
  (Σ_s rows_s · cols_s / N_s), Moran's I and Local Moran's I, Moran's R, Pearson
  r and Lee's L centred per section, colocalization neighbours within a
  section, and differential expression with the sections as replicates
  (`backend/diffexp.py`, "Across sections"). A dataset of one section gives the
  unstratified numbers.
- **Labels.** Each panel says what it compares against, and what counts
  `VIEWER.fields` (violin, ridgeline, marker dot plot, gating, cell-type
  distribution, alluvial, the Stats tab's bar charts, the Lens, a region
  without a 2D shape) counts the cells drawn and says so. The words come from
  `ATLAS.scopeText({allCells})` ("3 of 9 sections" or "all 9 sections", with
  ", all cells" for a statistic the server computes from every cell of them),
  `ATLAS.sampleFraction()` (the drawn share of the shown sections' cells,
  `meta.atlas_lod_fraction`, a trim under the ceiling included) and
  `ATLAS.sampleText()` ("50% sample", or "" at full detail); all three return
  the neutral value outside an atlas. The QC page's violins
  (`QCVIOLINCORE.load(name, qc, {sections})`, cached per name and sections,
  `scope = {atlas, nSections, nAllSections, nCells, n}`) sample the sections the
  viewer shows when that atlas is open there, every section otherwise. An
  export's atlas fingerprint (`exportRegistry.js` `_atlasFingerprint`) records
  `lod_level` (`meta.atlas_lod_level`, the level loaded), `lod_fraction`
  (`ATLAS.sampleFraction()`) and `lod_level_requested`.
- **The shape of a selection.** `POLYGON.selectionGeometry()`
  is the published selection's 2D shape, `{kind: "polygon", points}` in viewer
  coordinates (the frame of `VIEWER.fields.x/y`, layout offsets included), or
  `null` when it has none (a slab, a volume, a lasso drawn in 3D or on an
  embedding, a selection combined from several). Producers pass it to
  `POLYGON.publishSelection(indices, {source, geometry})`: the lasso and its
  shapes (`POLYGON.geometryOf(vertices)`), the Lens's Freeze (the view's
  rectangle), and an array `selectByDataPolygon()` returned, published unchanged
  (the Assistant's polygon or rectangle). The server tests cells against it by
  the viewer's `pointInPolygon` arithmetic (`region.points_in_polygon`,
  `plugins._in_polygon`) on the coordinates the browser holds (a section's
  float32 coordinates plus its offset, added in float64 and stored as float32,
  as `fillFields` does: `region.viewer_xy`), so a drawn cell is inside on both
  sides or on neither. Consumers: `/api/region_summary`, `/api/region_compare`,
  `/api/plugins/run` (`selection_geometry`) and the Assistant's bound selection
  (`atlas.geometry`).
- **A change of the shown sections.** `ATLAS.recompose`
  resets every module that keeps a result per dataset. In order: it calls
  `POLYGON.closeSession()`, the `resetForDatasetSwitch()` of VOLSEL, VIOLIN,
  ALLUVIAL, PATHWAY_GALLERY, CELL_TYPE_DISTRIBUTION and PVVectorGlyphs,
  `PLUGINS.onCompositionChanged()` (drops every tool window's result and run;
  each window asks for a new run) and `GATING.onCompositionChanged()` (reloads
  both channels), then the
  hooks below, each in its own try/catch, then `TABS.build`, and after it
  `EMBEDINSET.onCompositionChanged()`. A module whose panel is on screen asks
  again for the new composition:

| Hook (`onCompositionChanged`) | What it does |
|---|---|
| `DIFFEXP` | drops the result, the violins and the totals histograms and runs again when its panel is on screen; a change of Detail alone keeps everything and returns false |
| `MORAN` | drops every result and ignores replies in flight; ranks again once its view is on screen (at once, when shown, or on the next mount) and picks the gene again when it is still ranked |
| `LIGAND_RECEPTOR` | drops the ranking and a scored pair, with its paint; an open tab ranks the new sections, a closed one when next mounted |
| `COLOCALIZATION` | drops the matrix and the reference cell's neighbours; asks for the new limits, and computes the matrix again when one had been asked for |
| `COMPARE` | cancels its requests and closes: both regions are indices of the previous composition |
| `LENS` | drops its index and the sections' shares; an open lens rebuilds them on its next frame |
| `NICHE_ENRICHMENT` | drops what it drew; on screen, draws the same niche resolution for the new sections |
| `MARKER_DOTPLOT` | drops its per-(grouping, gene) aggregates, points its controls at the new view and fetches its genes again when on screen; the aggregates are also keyed on the cells summed (`_cellsKey`) |
| `RIDGELINE` | drops its models, rebuilds its groupings and fetches its gene again for the new cells |

## Example datasets

The home page's Example Datasets: each is one zip archive on Zenodo and one
conversion script in `scripts/examples/`, whose README is the contract (the
catalog, the archive's layout, `describe()` and `run()`). `backend/examples.py`
turns a Download into a job on a thread of its own, which the page polls
(`/api/examples/job`); `fraction` runs 0..1 over the whole job.

| phase | what happens | `fraction` |
|---|---|---|
| `download` | streamed to `uploads/examples/<slug>/<zip>.part`, renamed to `<zip>` when complete; every request sends `User-Agent: PointillViz/1.0 (example datasets)`. A `.part` left by an earlier job, and a dropped connection (5 tries), resume with a Range request. A web page in place of the archive (text/html on any status, or a body that does not begin as a zip does), a 429, or a size other than the catalog's ends the job at once, keeping nothing | 0–0.70 |
| `verify` | md5 against the catalog's, else the server's (an ETag `"md5:<hex>"`, as Zenodo sends, or Content-MD5); size; a zip | 0.70–0.74 |
| `extract` | into `uploads/examples/<slug>/extract/`; an absolute path, `..`, a link or special file, a repeated or encrypted entry, or an expansion past 100× the archive or the free disk refuses the archive | 0.74–0.80 |
| `describe` | the script's `describe(source)` with `introspection`, what `/api/introspect` answers for its `.h5ad`, and `transcripts`, what `/api/introspect_table` answers for the table its schema attaches | 0.80–0.83 |
| `convert` | the script's `run(source, ROOT, unique_name=True, progress, manifest_lock, on_name)` in a spawned process of its own (its image and boundary builds fork worker pools, which can hang when forked from the threaded server), one example at a time; the server relays its progress, holds the manifest lock for it and claims the dataset's name as the wizard's import does, and kills it when the server closes | 0.83–1 |
| `done` | the dataset's name is recorded in `uploads/examples/built.json`; the archive and the extracted files are removed, except the `.h5ad` the dataset records as its source | 1 |

`error` or `cancelled` ends a job in place of any phase, `error` holding a
sentence to act on. A cancel stops a download, check or extraction at once and
removes what it wrote. A conversion cannot stop part-way, so a cancel during it
ends the job `cancelled` when the conversion returns, its dataset kept and
recorded. After an error the verified archive (or the `.part`) stays for the
next Download; one that is not the archive, is damaged or is unsafe goes. An
example is `ready` while a dataset it built has its folder; a rename carries the
record along, a delete ends it. Jobs live in memory only. The two POST routes
take the dataset-write routes' rule (`Host` names loopback, same-origin), and
the archive's URL always comes from the catalog: `zenodo.file_url` with
`zenodo.record` and the entry's `zip`, or the entry's own `url`.

| variable | for development |
|---|---|
| `PV_EXAMPLES_CATALOG` | another `catalog.json` |
| `PV_EXAMPLES_SCRIPTS` | another folder of `<slug>.py` scripts |
| `PV_EXAMPLES_KEEP=1` | keep the archive and the extracted folder after success; a later Download uses the archive again |

An entry's `url` may be `file://`.

## On-disk binary format

### cells.bin

A packed array of `n_cells` records, each `record_size` bytes wide. The
record layout is declared inside `meta.json` under `record_layout` (an
ordered list of `{name, dtype, offset, role}`). The wizard chooses the
layout from the user's tab mapping; the viewer reads it back at load
time to slice each field into its own typed array. A 2D dataset with
several sections and a cell-type column:

| Offset | Type | Field            |
|--------|------|------------------|
| 0      | f32  | x                |
| 4      | f32  | y                |
| 8      | u8   | section_idx      |
| 9      | u8   | cell_type_idx    |
| 10...  | u8   | extra categorical fields (variable) |
| ...    | f32  | extra continuous fields (variable) |

For 3D datasets, `z` follows `y`:

| Offset | Type | Field            |
|--------|------|------------------|
| 0      | f32  | x                |
| 4      | f32  | y                |
| 8      | f32  | z                |
| 12     | u8   | section_idx      |
| 13     | u8   | cell_type_idx    |
| 14...  | u8   | extra categorical fields (variable) |
| ...    | f32  | extra continuous fields (variable) |

Each field carries `{name, dtype, offset, role}` where `role` is one of
`x | y | z | section | categorical | continuous | padding`. The record
is 4-byte-aligned via padding bytes at the tail.

#### Categorical width and the missing sentinel

A categorical code column is `u8` while it has **at most 254 levels**, and
is promoted to `u16` above that. The missing-value sentinel is the top
value of the dtype — **255 for `u8`, 65535 for `u16`** — which is why 254,
not 255, is the `u8` ceiling: index 255 is reserved.

The promotion matters because above 254 levels **index 255 becomes a
legitimate cell type**. Code that tests `v !== 255` to skip unlabelled
cells will silently drop that entire type. Always read the sentinel:

- `meta.cell_type_missing_idx` — for the cell-type column
- `meta.extra_categorical[i].missing_idx` — for every other categorical

Readers take 255 when a key is absent (`?? 255` / `.get(..., 255)`).
`backend/convert.py`'s `_missing_idx_for()` is the single source of truth
on the writing side.

Note that a `u16` field can land on an **odd** offset (the 2D layout puts
`cell_type_idx` at offset 9), so record fields must be read with
`DataView.getUint16(off, true)` — a `Uint16Array` view over the buffer
would throw on the unaligned start.

### gene_counts.bin

One block per gene, back to back in gene order, in the **packed layout**.
`backend/genecodec.py` is its specification, encoder and decoder;
`frontend/js/genecodec.js` decodes it in the browser and
`sdk/pointillviz_tool/_genecodec.py` is the tool SDK's copy. A block holds the
gene's `nnz` (cell index, value) entries: a header (`u32` counts of escaped gaps
and of escaped values), the escaped cell indices (`u32`) and values (`u16`), one
byte per entry for the gap to the previous cell index, then the values — one byte
each for `u16` data, whole `f32`s (4-byte aligned) for `f32` data. A gap or a
`u16` value of 255 or more is escaped, so any index order and every `u16` value
decode exactly as written. Counts take about 2 bytes per entry, `f32` data
about 5. A gene with no entry has an empty block.

`gene_index.json` gives each block's `offsets` and `lengths` and, per gene,
`nnz`, `n_esc_idx`, `n_esc_val` and `max_counts` (the gene's largest *finite*
value, 0 when it has none), with `"layout": "packed"`, `value_dtype`, `total_nnz`,
`file_size` and `checksum`: the lowercase hex SHA-1 of the whole counts file,
hashed while it is written. The file is served with a day's cache and read by
Range, so the browser builds its cache key from the checksum (two conversions
under one name can share every size). The index is strict JSON (written with
`allow_nan=False`): NaN and ±inf are stored in an `f32` file as they are, bit for
bit, but never reach the JSON, which the browser's `JSON.parse` would refuse.
Every reader checks the layout (`genecodec.check_index`): a dataset in another
layout is refused, with a message to convert it again from its source. Python
readers do not use the checksum; the browser's `checkIndex` requires it.

`value_dtype` is `u16` for integer counts and `f32` for normalized / log1p
matrices. The converter takes `u16` from the schema or from a sample of the matrix
(`_auto_value_dtype`), then checks every value as it writes
(`convert._write_gene_counts`): `u16` is kept only if each value is a finite whole
number from 0 to 65,535. On the first gene with anything else — a fraction, a
negative, a value above 65,535, NaN or infinity — the whole file is written again
as `f32`, a WARN in the import log names the gene and the reason, and
`meta.genes.value_dtype` (for a modality, `product.value_dtype` and `counts`) says
`f32`. `schema_input` keeps what was asked.

Per-gene byte ranges are fetched via HTTP `Range` requests. The frontend
keeps an LRU cache of recently-fetched genes.

**The gene transform.** `schema.genes.transform = {cp10k, log1p}` takes the chosen
source through CP10K and / or log1p, per cell, before it is written as `f32`
(`convert._transform_gene_matrix`), and `meta.genes.transform` and `gene_index.json`
say so. The zeros stay where they are. What the values no longer being counts means:

- **Quality control** reads `qc_source.npz` instead of the file: per-cell genes
  detected and totals and per-gene totals, summed from the untransformed matrix in the
  same conversion, by one definition (`qc.SourceCounts`, the scan's f32 path). 12 bytes
  per cell and 8 per gene, against a second copy of the counts, and it stays, so a
  backfill gives the same answer: `qc.json` and `qc_percell.bin` are the bytes of a run
  without the transform. Without the file the scan runs and calls the matrix not
  count-like, so a sum of logs is never reported as transcripts.
- **The viewer** asks the vector. `VIEWER._tagGeneVector` is the one place that says
  what a stored value is (`logOf`, `linearOf` — expm1, or 2^v − 1 for a base-2 log —
  `logMax`, `scale`, and the labels: CP10K, CPM); the Genes tab, Landscape, gating,
  violin, sections, dot plot, ridgeline and the pathway store read those, an
  atlas's vectors as a plain dataset's. None of the keys exists without a transform,
  and every reader then treats the stored values as counts.
- **The analyses** read one scale, log1p(CP10K) (next section), so they get the linear
  value: `diffexp._read_gene` undoes the log, and `_total_counts` gives values
  normalised per cell the total they were normalised to. Differential expression,
  Moran's I, Cell Communication, similar genes, communities and the region summary then
  give the numbers of a run without the transform, up to f32 rounding. Multi-omics takes
  the matrix as stored, like any other normalised one, and names it (`log1p(CP10K)`,
  `log1p`, `CP10K`). The tool SDK has its own readers (`sdk/pointillviz_tool/_format.py`,
  from the registry) and reads the same record: a tool's `ds.gene(name, "cp10k" |
  "log1p")` and `ds.total_counts()` give these numbers whatever the dataset stores,
  `ds.gene_values` says what `"raw"` returns, and scaled values are refused with
  `PluginError("scaled_values")`.

**What the matrix holds: one analysis scale.** Every statistic reads expression as
log1p(CP10K) — Scanpy's `normalize_total(target_sum=1e4)` then `log1p` — whatever the
dataset stores (`backend/expression.py`). What it stores is recorded as
`meta.genes.values = {kind, target_sum?, log_base?, origin}`: `kind` one of `counts`,
`cp10k`, `log1p_cp10k`, `log1p_counts`, `scaled`; `target_sum` the per-cell total of the
cp10k kinds (10,000; 1,000,000 for CPM); `log_base` `"e"` or `2`; `origin` `import` (the
converter's own CP10K / log1p) or `file`. The wizard's **Values** field sets it; without
it the converter reads it off a sample of whole cells (`detect_matrix`: a quarter or more negative →
scaled; whole numbers, 99% of them → counts; a reading under which every cell has the
same total within 1% → that normalisation; a log whose undoing gives whole numbers → the
log of counts; otherwise a best guess). An atlas records it the same way (u16 shards are
counts). A matrix normalised in the file also gets the transform record with `in_file:
true`, in `meta.genes.transform` and `gene_index.json`, so every reader above undoes it
unchanged; the converter refuses its own CP10K / log1p on a matrix that is not counts.
`scripts/record_value_kind.py` writes the record for a converted dataset that has none
(read off the stored matrix; nothing converted again; backups beside the datasets
folder). The rules every reader shares:

- a value is made linear (a stored log undone), times the cell's scale, then logged once:
  `x = log1p(linear · 10,000 / total)`;
- values normalised per cell keep their own normalisation: the total is the target sum,
  not the sum over the genes that happen to be stored (a matrix cut to a panel after
  normalising is not normalised again);
- a cell that expresses nothing (total 0) is in no group;
- fold changes are Scanpy's, `log2(expm1(mean_A) + 1e-9) − log2(expm1(mean_B) + 1e-9)`;
- scaled values cannot be taken back to expression: every analysis that needs it refuses
  with a sentence (`require_expression`, code `scaled_values`).

The browser gets each cell's scale (for the cells it holds) and each gene's mean
log1p(CP10K) over every cell of the sections shown (an atlas: `atlas.statistics_meta`,
so the means do not depend on Detail) from `POST /api/expression/norm`
(`norm_stats(dataset_dir, meta, means_meta)`; `(scale, means)` kept in memory per
composition key of the rows read, and in `de_cache/expression_norm_v1.npz` for the
whole dataset, keyed on the value record). Below Full the drawn cells' scale is
computed for them alone. One module, `EXPRESSION_NORM`
(`frontend/js/expressionNorm.js`), hands it out: the marker dot plot's and radar's
means, the pathway score and the Genes tab's log1p(CP10K) colours all read it, and
agree with the backend to rounding. The scale alone is computed in the browser
whenever the server would take the totals from a stored column
(`EXPRESSION_NORM.getScale`: the first usable one of `cont_transcript_counts`,
`cont_total_counts`, `cont_n_counts`, for values not normalised per cell), with the
server's arithmetic, so it is the same float32 array at once; the colours and the
dot plot read it, and only the pathway score, which needs the per-gene means, waits
for the server. The region
summary returns two readings of one scan —
`top_differential_genes` on log1p(CP10K) (`top_genes_scale`) and
`top_differential_genes_raw` on the stored values (`top_genes_raw_unit`: counts, CP10K,
CPM or values) — and the panel switches between them.

### The pixel size

`schema.spatial.pixel_size_um` says how many µm one unit of the file's coordinates is.
Every layer is placed in the file's coordinates exactly as it is without one, and the
pixel size then multiplies the whole world, so nothing that registers a layer knows about
it: `coords`, `sections_info`, the layout, each builder and each hint work in the file's
coordinates. What changes is what is written about the world, each layer by its own
contract (the section "The pixel size" in `convert.py`): the values of `cells.bin` and
`boundaries.bin`; a group's affine in `meta.images` (a uns image gets one, in a group
written out as the viewer would infer it); `world_scale`, `world_offset`, `tile_size`,
`margin_px` and `min_scale` in `meta.polygons`; `quant`, `t0`, `side` and `world_offset` in
`meta.transcripts`, whose records are fractions of those. No tile is rewritten, so each
layer scales by exactly the pixel size. A layer's own `scale` stays relative to the file,
`meta.spatial.units` is `µm`, and `meta.spatial.pixel_size_um` records it. Embeddings keep
their own space, and without the key every layer stays in the file's coordinates.

### meta.json — extensions

```jsonc
{
  "name": "user-given dataset name",
  "provenance": {
    "h5ad_path": "/abs/path/to/source.h5ad",
    "organism": "Mus musculus",
    "tissue": "...",
    "modality": "Xenium 5K",
    "uns_dump": { ... }                // selected uns fields surfaced verbatim
  },
  "schema": {                          // wizard output — drives all UI
    "tabs": [
      { "name": "Cell types", "type": "categorical", "field": "cluster", "palette": "auto" },
      { "name": "Genes",      "type": "genes",       "matrix": "X",      "value_dtype": "u16" },
      { "name": "Multi-dimensional", "type": "obsm", "field": "IFQUANT", "channels": [...] },
      { "name": "UMAP",       "type": "embedding",   "field": "X_umap",  "ndim": 2 }
    ]
  },
  "spatial": {
    "mode": "2d" | "3d" | "none",
    "units": "µm",
    "ranges": {"x": [...], "y": [...], "z": [...]}
  },
  "sections": [ ... ],                 // single-section datasets get one entry
  "cell_types": [ ... ],
  "cell_type_colors": { ... },
  "hierarchies": { ... },              // OPTIONAL — see "Hierarchical cell types and niches"
  "layout": { ... }                    // grid layout (multi-section only)
}
```

## API surface (backend dev server)

| Method | Path                            | Purpose |
|--------|----------------------------------|---------|
| GET    | `/`                              | Serve frontend/index.html |
| GET    | `/api/datasets`                  | List converted datasets (manifest.json) |
| GET    | `/api/file_dialog`               | Returns `{available, reason}`. The native picker requires a local page, Tk, a display and no configured root. Otherwise the wizard uses `frontend/js/serverBrowser.js`. |
| GET    | `/api/browse?path=&kind=`        | Returns `{path, parent, root, dirs, files}` for `h5ad`, `store` or `table`. Omit `path` to start at the configured root or the home folder. |
| POST   | `/api/file_dialog`               | Body: `{kind: "h5ad" \| "table" \| "store", multiple?}` → `{id}` at once; shows the system's file dialog in its own process (`backend/filedialog.py`), or its folder dialog for `store` (a SpatialData `.zarr` store is a folder). A dialog still open is closed first |
| GET    | `/api/file_dialog/result?id=&wait=` | `{state: open \| done \| cancelled \| failed \| gone, paths?, error?}`; while the dialog is open, waits up to `wait` seconds (at most 25) for it to close. The wizard reads the paths as typed paths |
| POST   | `/api/file_dialog/cancel`        | Body: `{id?}` → `{closed}`: closes the open dialog, whose result then reads cancelled |
| POST   | `/api/convert`                   | Body: `{dataset_id, schema_mapping, name}` — runs conversion. Returns location of converted dataset. |
| GET    | `/api/examples`                  | The example datasets (see "Example datasets"): `{status, categories, datasets}`, each catalog entry with `state` (`available` \| `downloading` \| `converting` \| `ready` \| `error`), `job` (the running job's id), `dataset` (the one it built, while its folder is there), `image` (`/static/assets/examples/<slug>.webp\|png\|jpg` when the frontend has one), `downloadable`, and `error` in the error state |
| POST   | `/api/examples/download`         | Body: `{slug}` → `{status, job, started}`: the example's job (as below), started now or the one already running. 400 without a slug, 404 for one the catalog does not list, 409 `unpublished` while it has no URL |
| GET    | `/api/examples/job`              | `?id=…[&brief=1]` → `{status, job: {id, slug, name, phase: download \| verify \| extract \| describe \| convert \| done \| error \| cancelled, bytes, total, fraction, phase_fraction, phase_started, speed, message, warnings, cancel_requested, has_describe, describe?, dataset?, result?, error?}}`; `phase_fraction` is the share of the current phase (null when unknown), `phase_started` when it began (ms since the epoch); `describe` arrives with the describe phase, `dataset` and `result` when done; `brief` leaves out `describe` and `result`. 404 for an unknown job |
| POST   | `/api/examples/cancel`           | Body: `{job}` → `{status, job}`: a download, check or extraction stops and its files go; a conversion ends first. 409 `finished` (with the job) once it has ended |
| GET    | `/datasets/<name>/<file>`        | Static dataset files (HTTP Range supported on `cells.bin` / `gene_counts.bin` / `obsm_*.bin`). |
| POST   | `/api/region_summary`            | Body: `{dataset, cell_indices: [...], geometry?, atlas_composition?}` — structured summary (composition, top genes, continuous stats) for one cell selection, rendered into the lasso region panel. `geometry` = `{kind: "polygon", points}` in viewer coordinates: in an atlas every cell of the shown sections inside it is read, at full detail, after checking that the indices lie inside it; without it (or when it disagrees) the indices are read over the composition they were drawn in. Adds `reference` (`{sections, stratified}`: the sections compared with, `[]` = the whole dataset), `detail` (`full` / `sample`), `selection` (`geometry` / `indices`), `sampled`, `sample_fraction`, `n_cells_loaded`, `geometry_rejected`. `frac_tissue` is the level's share in the region's own sections, stratified (Σ_s n_region,s · share_s / n_region); a gene's `mean_other` / `pct_other` are over the same sections' cells outside the region, each section weighted by the region's cells in it; `tissue_mean` is the column's mean over those sections, weighted the same way (backend/region.py). |
| POST   | `/api/region_compare`            | Body: `{dataset, a: {cell_indices, geometry?}, b: {cell_indices, geometry?}, part: "groups" \| "genes", atlas_composition?}` — region A vs region B, read like `/api/region_summary` (full detail in an atlas when both have a shape). `groups`: `n_a`, `n_b`, `n_overlap`, per categorical column the count of each level in A and in B, per continuous column each region's mean. `genes`: the payload of `/api/diffexp` (`compute_diffexp`) over every gene detected in A or B; a cell in both regions is in both groups (`region._diffexp_overlapping` when they share cells). 400 `empty_region`, `too_few_cells`, `scaled_values`. |
| POST   | `/api/lr_pairs`                  | Body: `{dataset, resource?, min_pct?, include_low?, k?, section_filter?, atlas_composition?}` — ranks EVERY ligand-receptor pair measurable on the panel, non-spatially; on an atlas over the shown sections, every cell. One call per dataset and composition; see below. |
| POST   | `/api/lr_score`                  | Body: `{dataset, ligand, receptor, statistic?, k?, radius?, atlas_composition?}` — one pair, scored spatially, on demand. Returns the number, a sender × receiver matrix and one value per cell (base64 float32 over every cell). For `exposure` the per-cell payload is radius-free — each receiver's nearest-ligand distance and that source's type code — so the client scrubs the radius itself; `radius` only sets the summary and matrix this response also carries. On an atlas: scored over every row of the shown sections; below full detail `view_b64` gives each drawn cell's place in the per-cell arrays (and, for `exposure`, `recv_b64` every row's type code). |
| POST   | `/api/moran`                     | Body: `{dataset, k?, min_pct?, section_filter?, atlas_composition?}` — Global Moran's I of every eligible gene, centred per section (backend/moran.py); on an atlas over the shown sections, every cell. |
| POST   | `/api/annotation_match`          | Body: `{dataset, gene, k?, min_pct?, alpha?, metric?, atlas_composition?}` — the annotation levels that match the gene's hotspot (backend/annotation_match.py), over the same cells. |
| POST   | `/api/similar_genes`             | Body: `{dataset, gene, k?, min_pct?, alpha?, candidates?, metric?, atlas_composition?}` — genes whose hotspot overlaps this one's (backend/similar_genes.py), over the same cells. |
| POST   | `/api/similar_genes_overlap`     | Body: `{dataset, gene, candidate, ..., atlas_composition?}` — the two hotspots' classes, one per cell of the request's composition, in its order (`loaded_to_full_indices`); `counts` over every cell read. |
| POST   | `/api/colocalize`                | Body: `{dataset, mode, k?, max_distance?, radius?, section_filter?, atlas_composition?}` — the colocalization matrix, per section (one KD-tree each, counts pooled); on an atlas over the shown sections at full detail. |
| POST   | `/api/colocalization_limits`     | Body: `{dataset, section_filter?, atlas_composition?}` — the K and radius slider limits of that population. |
| POST   | `/api/neighborhood`              | Body: `{dataset, reference_index, mode, k?, max_distance?, radius?, section_filter?, atlas_composition?}` — one reference cell's neighbours, within its own section, in the request's own composition. |
| POST   | `/api/colocalize_ladder`         | Body: `{dataset, mode, k_max?, k_step?, max_distance?, radius_max?, radius_step?, section_filter?, atlas_composition?}` — the colocalization matrix at EVERY rung of a K or radius slider, from one neighbour search; each rung is exactly `/api/colocalize`'s matrix there, per section (one KD-tree each, counts pooled), on an atlas over the shown sections at full detail. Rung-major base64 counts + `counts_per_type`. See "Scrubbing a scale" below. |
| POST   | `/api/communities`               | Body: `{dataset, embedding, detail, atlas_composition?}` — exploratory HDBSCAN groups over a STORED 2D embedding. Cached answer inline; otherwise `{status:"running", job_id}`. Per-cell labels + confidence as base64 typed arrays. |
| GET    | `/api/communities/job`           | `?id=…` — progress for the above. Never carries the payload; on `done` the client re-POSTs `/api/communities` and is served from the cache. |
| POST   | `/api/diffexp`                   | Body: `{dataset, field, group_a, group_b, min_total?, method?, section_filter?, within_field?, within_level?, atlas_composition?}` — differential expression between two levels of a categorical column or of a section covariate (`cat_sec_<name>`). In an atlas it reads the sections `atlas_composition` shows, every cell of each (`statistics_meta`); without one, every section. `section_filter` keeps one section (an id, or its position among those sections); `within_field` / `within_level` keep one level of another category; `min_total` keeps, in both groups, the cells whose total expression is at least that value (backend/diffexp.py, Minimum total). `method`: `"auto"` (default) or `"wilcoxon"` (per cell). `summary.test` is `"wilcoxon"`, `"pseudobulk_paired_t"` or `"pseudobulk_welch"`, with `n_sections_a`, `n_sections_b` and `scope` (backend/diffexp.py, Across sections). |
| POST   | `/api/diffexp_values`            | Body: `/api/diffexp`'s plus `genes` — the violin counterpart, on the cells `/api/diffexp` compares for the same body (in a pseudobulk, those of the replicate sections). |
| POST   | `/api/diffexp_totals`            | Body: `{dataset, field, group_a, group_b, section_filter?, within_field?, within_level?, atlas_composition?}` — each group's per-cell total expression as a histogram over shared log1p edges, for the minimum-total control, over the same scope. |
| POST   | `/api/community_diffexp`         | Body: `{dataset, key, community}` — marker genes for one community vs every other cell the embedding placed, through the SAME statistical core as `/api/diffexp`. |
| POST   | `/api/community_diffexp_values`  | Body: `{dataset, key, community, genes}` — the violin counterpart, on the same two masks. |
| POST   | `/api/introspect_table`          | Body: `{path, cell_extent?}` — a transcripts table's format, rows, columns, suggested column mapping and scale. |
| POST   | `/api/multiomics/features`       | Body: `{dataset}` — the modalities and the union of their feature names, one modality bitmask per name. |
| POST   | `/api/multiomics/feature`        | Body: `{dataset, feature, smooth?}` — one feature in every modality as per-cell arrays, plus the Pearson r and Lee's L matrices between them. |
| POST   | `/api/multiomics/coupling`       | Body: `{dataset, a, b, smooth?}` — every shared feature of two modalities ranked by the correlation of their maps. |
| GET    | `/api/pathways/search`           | `?source=reactome\|go&q=…` — Reactome human pathways or GO biological processes whose name (or ID) matches, plus the release. Fetched by the server; see "Pathways — the gene sets". |
| GET    | `/api/pathways/genes`            | `?source=…&id=…&species=human\|mouse&evidence=curated\|all` — one pathway's genes in that species (Reactome mapped to mouse through HCOP), with its description, link and release. |
| GET    | `/api/pathways/aliases`          | `?dataset=…&species=…` — the symbols that should find each of the dataset's genes: renamed genes' current symbols and unambiguous aliases (NCBI Gene). |
| POST   | `/api/expression/norm`           | Body: `{dataset, atlas_composition?}` — the one analysis scale (backend/expression.py): each cell's CP10K scale for the cells the browser holds (base64 f32, in its composition's order), each gene's mean log1p(CP10K) over every cell of the sections shown (`atlas.statistics_meta`, whatever Detail draws; base64 f64), `means_n_cells`, and the value record. 400 `scaled_values`; 400 `bad_composition` for a section the atlas lacks. |
| POST   | `/api/niche_counts`              | Body: `{dataset, field, atlas_composition?}` — the joint (niche × cell type) counts of the niche column `field`, one table per section, over every cell of the sections shown (`atlas.statistics_meta`; every section without a composition; a flat dataset per section of its `section_idx`, else one table): `{status, field, niches, cell_types, n_cells, n_counted, composition_key, sections: [{section_id, n_cells, n_counted, counts (niche-major, n_niches × n_types)}]}` (backend/nicheenrichment.py, cached per composition key). 400 `unknown_field`, `no_cell_types`, `bad_composition`. |
| POST   | `/api/validate_hierarchy`        | Body: `{h5ad_path \| h5ad_paths: [...], leaf?, columns}` — orders the columns coarse → fine and checks that they nest; `{ok, chain, n_categories, n_cells, errors, links, too_fine?, shared, fix?, tree?}` (`links`: how each level sits under the one above, `ok` / `shared` / `orphans`; `shared`/`fix`: a cell-type category under more than one parent, and what splitting it or dropping its cells would do; `tree`: the tree a hierarchy that nests makes, in the `meta.hierarchies` shape plus the finest labels and their cells, at most `TREE_MAX_LEAVES` leaves — each repair in `fix` carries its own). Reads `.obs` only (codes only, with h5py, across many files). |

`/api/region_summary` and `/api/region_compare` need every cell of the regions,
so they run on the server; the region panel and the Region comparison window
render what they return.

## The Assistant — Claude Code in the browser

The Assistant is a real **Claude Code session** running as a subprocess of
this server, using the user's own login, with tools, a filesystem and a shell.

```
   browser                    serve.py                agent.py              CLI
   ────────────────────────────────────────────────────────────────────────────
   GET  /api/agent/models ──►  thin handler  ──►  the runtime's own catalog ► ●
   POST /api/agent/send  ──►  thin handler   ──►  Session.send()  ──query──►  ●
   GET  /api/agent/events ◄── cursor poll    ◄──  event list      ◄─receive──
   POST /api/agent/permission ──────────────►  resolves an asyncio.Future
   GET  /api/agent/artifact/<session>/<file>  ──►  runs/<session>/
```

**Threading.** One background thread runs one asyncio loop; every
`ClaudeSDKClient` lives on it. `serve.py` is thread-per-connection and
synchronous, so handlers hand work over with `run_coroutine_threadsafe` and
never await — the same division as `_ATLAS_JOBS` / `_QC_JOBS` /
`_COMMUNITY_JOBS`.

**Transport is a cursor poll, not SSE.** Events are append-only with a monotonic
index, so a dropped request costs one round trip and never a message. SSE would
park an OS thread per open tab under `ThreadingMixIn`, and `AtlasHandler.timeout`
is 30 s so a quiet stream needs a heartbeat to survive. The event list is already
the right shape for SSE if that ever pays for itself.

**The output contract is the whole design.** `publish_panel` is the only way
anything reaches the user's screen — four kinds (`figure`, `markdown`, `table`,
`metrics`), validated in `agent_tools._normalise`, rendered in `assistant.js`.
The alternative, scraping results out of the transcript, gives the figure that
answers the question the same weight as a log line about a font cache.

**One panel, and it is a notebook.** That contract is expressed as one panel of
numbered ENTRIES — prompt, the model's lines each followed by a folded list of
the tool calls it led to, the published results, a receipt — with a
`Trace`/`Readouts` filter and an
`R01…` index over the same DOM tree, so a result cannot be closed independently
of the question that produced it. The publish/don't-publish distinction is
carried by typography and disclosure: a published result is a rule-topped
section with a handle, an unpublished tool call is a dimmed line inside a closed
drawer.

**The model list is asked for, never tabulated.** A hardcoded list of model
names is wrong the week after it is written, and wrong invisibly: it offers a
retired model and hides a shipped one. `GET /api/agent/models` asks the
installed runtime instead — the Claude SDK's session-initialization catalog,
or Codex's paginated `model/list` — and each entry brings **its own** supported
effort levels, which differ per model (`gpt-5.4-mini` stops at `xhigh`,
`gpt-6-astra` reaches `ultra`, Claude tops out at `max`). Neither read starts a
thread, a turn or any inference. It is a separate route from `status` on
purpose: the probe runs on every panel open and must stay cheap, and opening a
launcher should not spawn two SDKs. Results are cached five minutes per
provider; failures are not cached, so **Refresh** recovers immediately. The
model itself is validated as a *shape*, not against the catalog — a whitelist
would restore the stale table this exists to avoid — while the effort, a closed
per-model vocabulary the runtime enumerates, is checked and refused with a 400
before any session is allocated. The chosen pair is stamped on every event
beside the provider, is `RESERVED` against forgery, and is left absent, never
guessed, on a record that does not carry it.

**MCP is in-process.** `create_sdk_mcp_server` runs the tools on the server's own
loop, so `run_plugin` reaches the same registry the Tools tab reads. A stdio
server would need a second copy of that, kept in sync by hand.

**Two things worth knowing before changing this code:**

* The `@tool` shorthand (`{"body": object}`) cannot express "string here, array
  there", so the model is left to guess the shape of a polymorphic argument.
  Schemas for polymorphic arguments must be written out as explicit JSON Schema.
* `max_buffer_size` must be raised well above the SDK's 1 MB default. The model
  routinely `Read`s the PNG it just produced to check the plot came out — worth
  keeping, it catches its own label collisions — and an 850 kB figure base64s
  past the frame reader, ending the session with `CLIJSONDecodeError`.

Security: `main()` always binds `127.0.0.1`, because the feature is remote code
execution as the user and this server has no authentication to put in front of
one. No runtime starts until somebody asks a question.

The loopback bind is **not** sufficient on its own, for two reasons. A loopback
port is shared by every account on the computer, so `_Server.finish_request` asks
the kernel who opened each new connection and refuses it unless that is the
account that started the server, or root (`backend/connection_owner.py`).

The other reason is the non-obvious one. An attacking page runs in the victim's
own browser, so `127.0.0.1` is precisely where it can reach; combined with the
viewer's ordinary `Access-Control-Allow-Origin: *`, that would make the
Assistant remotely executable by any tab the user has open.
`AtlasHandler._guard_agent_route` therefore refuses `/api/agent/*` unless
`Sec-Fetch-Site` is `same-origin` or
`none` and any `Origin` matches this server's, refuses the preflight outright,
and suppresses the wildcard CORS header on those routes so even a request that
slipped through returns something the page cannot read. Containment of run-dir
paths uses `realpath`, not `abspath`, for the symlink case.
See **[ASSISTANT.md](ASSISTANT.md)**.

## Frontend tab architecture

`viewer.js` is the data engine; `tabs.js` is the UI surface. Each tab is
a module with:

```js
const TAB_X = {
  id: "x",                        // string, used in DOM ids and STATE
  icon: "material_symbol_name",
  label: "X",
  visible(meta)        { return /* boolean — appear in strip? */; },
  build(panelEl, ctx)  { /* mount tab UI into panelEl (lazy, first activation) */ },
  onActivate(ctx)      { /* called every activation; usually re-set paint */ },
  paint(ctx)           { /* optional convenience — see setPaint() below */ },
  hover(idx, ctx)      { /* return small HTML string for hover tooltip */ },
};
```

`ctx = { meta, fields, viewer, geneIndex, obsmIndices }`.

To drive the canvas, a tab calls `VIEWER.setPaint(tabId, fn)` with
`fn(cellIdx) → [r, g, b, a]` (or null to hide). The viewer composes the
color buffer, applies the Z-slab mask (3D), and re-uploads to the deck.gl
`ScatterplotLayer`. Slider / filter / search updates inside the tab call
`setPaint` again with a new closure — no per-frame work in the hot path.

The "painting" tab (the one driving colors) is tracked separately from
the "active" tab (the one whose panel is shown), so a user can open Stats
without losing their gene-expression coloring. The phosphor dot on a tab
strip button means "this tab is the current paint source".

### Tabs shipped

| id        | icon          | visible when                                | shows                                          |
|-----------|---------------|---------------------------------------------|------------------------------------------------|
| `types`   | cell_tower    | `meta.cell_types.length > 0`                | celltype legend (filter / all-none / counts); a tree + dendrogram when `meta.hierarchies.cell_types` exists; Density (2D): the smoothed density of the shown types' cells (see below) |
| `cats`    | category      | extra categorical obs columns exist         | select → categorical legend                    |
| `conts`   | linear_scale  | extra continuous obs columns exist          | Ridgeline Plot over a continuous column **or one gene** (see below) |
| `genes`   | genetics      | `meta.genes.n_genes > 0`                    | Raw / Multi-RGB / Pathway sub-modes (see below)|
| `obsm`    | science       | `meta.obsm_matrices.length > 0`             | matrix select (by `label`, else `name`) → channel list (above 2,048 channels 200 rows, the search finds the rest) → plasma colorbar |
| `lr`      | handshake     | genes **and** coordinates **and** cell types | Cell Communication: ranked ligand-receptor pairs → one pair scored spatially (see below) |
| `transcripts` | grain     | `meta.transcripts` (not atlas, 2D)           | molecules of up to 12 genes, or all of them, as a glowing overlay (see below) |
| `image`   | contrast      | `meta.images`                                | which images and channels are drawn, and each channel's colour, window and gamma on its histogram (see below) |
| `multiomics`  | layers    | ≥ 2 `meta.modalities` (not atlas)            | one feature across modalities: 4 views, 4 cross-modal tools (see below) |
| `stats`   | bar_chart     | always                                      | cell-type + section bar charts                 |
| `slab`    | view_in_ar    | 3D dataset                                  | Z-range sliders (CPU-side filter)              |
| `embed`   | scatter_plot  | `meta.embeddings.length > 0`                | embedding picker, Show on UMAP / Back to spatial, View Setup (main view and MiniMap layout) |

### Genes tab sub-modes

1. **Raw** — single gene. Top-200-by-`nnz`
   gene list with live filter; click loads via HTTP Range + LRU; current
   pill + colorbar; sparse hover lookup via binary search. The
   **Values** switch (`_geneScaleOptions`, offered only where it changes
   something) sets the scale: the stored counts on a linear ramp (`counts`,
   only where the stored values are raw counts), the stored values logged
   once (`_geneRamp`, the default), or log1p(CP10K) (`_normPaintOf`,
   `EXPRESSION_NORM`). The colorbar and the paint's readout values
   (`VIEWER.paintValues`) are in the chosen scale's units.
   The **colour range** under the colorbar (`colorRange.js`, `COLOR_RANGE`:
   a slider with two handles plus two number fields, which only reports
   windows) sets the window `[lo, hi]` of that scale the colormap spans:
   `_applyRawPaint` / `_applyNormPaint` map `(x − lo) / (hi − lo)` through the
   LUT, which clamps, so values below the window take its first colour and
   values above it the last, while measured zeros and unmeasured cells keep
   their greys. The paint's `lo`/`hi` are the window, so the colorbar labels,
   the lens and an exported legend follow it. `_geneWindow` keys the window
   by dataset, gene and Values option and drops it when the key changes;
   Density repaints with `{ whole: true }` and shows no control. The Obsm tab
   (`_paintChannel`) uses the same control over the channel's min..max, its
   default window the 1st..99th percentile.
2. **Multi-RGB** — three slots, each a gene name. Each gene's
   log1p-normalized expression goes into its color channel (R/G/B);
   channels combine additively for co-expression visualization.
3. **Pathway** — Scanpy's `score_genes` (Scanpy 1.10+), in the browser:
   - The data as Scanpy holds it after `normalize_total(target_sum=1e4)` and
     `log1p`: every stored count x becomes log1p(x · 10,000 / the cell's
     total counts). The server computes each cell's scale and each gene's
     mean of that over every cell of the sections shown (whatever Detail
     draws), once per dataset and composition (`POST /api/expression/norm`,
     `backend/expression.py norm_stats`, the totals Differential Expression
     uses; cached in `de_cache/`), shared by every browser tool through
     `EXPRESSION_NORM`.
   - Genes ranked by that mean and cut into 25 bins (pandas rank "min", every
     round(n / 24) ranks); for each bin holding a pathway gene, 50 of the
     bin's genes drawn (pathway genes removed after the draw) — the control
     set. The draw is seeded by a hash of the gene list, so a list always
     gets the same controls; it is not numpy's generator, so the controls
     differ from a Scanpy run's while the method is the same.
   - Per-cell score = mean of log1p(CP10K) over the pathway genes − the same
     over the controls. On the same genes it equals Scanpy's arithmetic to
     float32 rounding.
   - Visualization on the **icefire diverging palette**
     (cyan → blue → muted center → red → orange → yellow), on the colour
     scale `PATHWAY_COLOR` (`frontend/js/pathwayColor.js`) sets for the tab,
     the gallery and the report: −1 … +1 for every map by default, or Auto,
     each map to its own 99th percentile of |score|. A viewing setting: no
     score is recomputed.
   - `pathwayGenes.js` holds the matrix packed and adds log1p(x · scale) per
     non-zero, reading counts of 1 … 16 from a per-cell table of the same
     f64 values.
   - The gene sets: the 50 MSigDB Hallmarks built in, Reactome and GO
     searched online, and the person's own (see "Pathways — the gene sets").

## Pathways — the gene sets, their species, and their names

`frontend/js/pathways.js`, `frontend/js/pathwaySources.js`,
`backend/pathways.py`, the Pathways tab in `tabs.js`, and
`scripts/build_pathway_library.py`.

The Pathways tab takes its gene sets from four places, one source tab each:

| tab | what | where it comes from |
|-----|------|---------------------|
| Hallmark | the 50 MSigDB Hallmark gene sets, release 2026.2, in Liberzon et al.'s eight process categories | built in: `window.PATHWAY_HALLMARKS`, human H and mouse MH, generated by `scripts/build_pathway_library.py` from pinned downloads (never edited by hand) |
| Reactome | Reactome's expert-curated human pathways | searched online: `GET /api/pathways/search` and `/genes`, fetched by the server from the ContentService |
| GO | Gene Ontology biological processes | searched online through QuickGO (EMBL-EBI); a term's genes include those of its more specific terms; curated evidence by default, a switch adds the electronic annotations |
| Mine | My Pathways: typed lists, customized Hallmarks, saved Reactome / GO pathways | `localStorage` per dataset (`pv_pathways_<name>`); a saved pathway keeps its genes, ID, release, species and evidence, so it scores offline |

`getPathwayGroups()` is the one collection the tab and the Pathway Gallery
read: the Hallmarks by category, then My Pathways. The gallery shows exactly
those; Reactome and GO results join it once saved.

**Species.** Every list is handed out in the dataset's species: the
organism the import named, else the gene names (Title-case mouse, UPPER
human — the rule Cell Communication uses), unless the person switched it
(kept per dataset). The Hallmarks are MSigDB's own mouse lists for mouse
data; GO has annotations per species (QuickGO filters by NCBI taxon).
Reactome curates human pathways and *infers* the others, and its inferred
mouse pathways are far thinner (the unfolded protein response keeps 11 of
94 genes, the TCA cycle 10 of 34), so the server takes the human pathway and
maps each gene to its mouse orthologs from HGNC HCOP
(`backend/resources/orthologs_human_mouse.tsv.gz`, pairs predicted by at
least 3 resources). Human genes with no mouse ortholog are reported.

**Names.** Databases use today's official symbols; a panel may carry older
ones (Tmem173 for Sting1, Arntl for Bmal1).
`GET /api/pathways/aliases` reads NCBI Gene's synonyms
(`backend/resources/gene_synonyms_{human,mouse}.tsv.gz`) against the
dataset's gene list and returns the symbols that should find each of its
genes: a renamed gene's current symbol, and every unambiguous alias (CD25
finds Il2ra). A synonym shared by two genes, or another gene's official
symbol, is never used. `_lookupGene` in `tabs.js` is THE matcher — case
folded, then these aliases — for scoring, the editor, the chips and every
count, so a gene is never found in one place and missing in another.

**Cards.** Choosing a pathway shows its card: the source line, a "?" with
its description and citation, and one chip per gene — measured, measured
under an older name (the panel's name after an arrow), or not on this panel.

**Lookups** are cached in the server's memory for a day; nothing is written
to disk. An unreachable service is a 503 with a sentence the panel shows,
with Retry. Licences: `THIRD_PARTY_DATA.md`.

## Spatial gene patterns — Moran's I, section by section

`backend/moran.py` (Global and Local Moran's I), `backend/annotation_match.py`,
`backend/similar_genes.py` + `frontend/js/moran.js`.

Global Moran's I is stratified by section (`moran.py`, "Several sections"): z is
centred per section and scaled to unit norm over all cells; with
c_s = Σ_{i∈s} z_i² (Σ_s c_s = 1), I = Σ_s c_s I_s, E[I] = Σ_s c_s E[I_s] and
Var[I] = Σ_s c_s² Var[I_s], each from the Cliff–Ord randomisation formula with
section s's n, S0, S1, S2 and kurtosis (the graph's per-row terms summed per
section). A section of fewer than 4 cells, or where the gene is constant, has no
term. One section gives the unstratified statistic exactly. A difference between
the sections' means is no part of z, and the graph never joins two sections, so
it cannot pass for a spatial pattern. Local Moran's I (the hotspots Annotation
match and Similar genes compare) centres, scales and tests each cell within its
section; Benjamini–Hochberg runs over all cells. `CACHE_VERSION` 3.

`/api/moran`, `/api/annotation_match`, `/api/similar_genes` and
`/api/similar_genes_overlap` read the shown sections of an atlas at full detail
(`moran._scope`: `statistics_meta` and the `composition_key` every cache holds).
The overlap's classes come back in the request's own cell order, one per cell
the browser holds (`loaded_to_full_indices`), with `counts` over every cell.
`moran_local` has no route; on an atlas it answers only in-process callers that
read its classes over the same cells (`_same_index_space`).

## Cell Communication (ligand-receptor) — two tiers, and why

`backend/lr.py` + `frontend/js/ligandreceptor.js`.

The pair database is long — 3,989 mouse interactions in LIANA's
`mouseconsensus` — so the user has to be able to SEE which pairs are worth
opening before opening one. That is the whole reason for the split:

| tier | endpoint | scope | cost |
|------|----------|-------|------|
| ranking | `/api/lr_pairs` | every measurable pair, NON-spatially (NATMI expression specificity) | one call per dataset |
| evidence | `/api/lr_score` | ONE pair, spatially | one call per pair, on demand |

The ranking is affordable because it depends on nothing pair-specific: two
cell-type × gene matrices (mean expression, fraction expressing), computed once
per composition and cached in-process, after which scoring the whole resource is
a gather and a multiply.

**Nothing spatial is ever precomputed.** Sweeping the usable database would be
slow and large, and would be invalidated by any change to `k`, the section
filter or the atlas composition, to save little over scoring one pair on demand.

### Two statistics, because they answer different questions

- **`morans`** — bivariate Moran's R, `R = z_receptor · (W z_ligand)`, the
  statistic SpatialDM and LIANA+ use. Does a cell's receptor level track the
  ligand level *around* it? Significance is SpatialDM's closed-form z-test by
  default, as `backend/moran.py` does for Global Moran's I; LIANA+'s
  permutation test is a setting (see "Co-variation settings").
- **`exposure`** — of the cells expressing the receptor, what share has a
  ligand-expressing cell within `radius`, and which cell type is that nearest
  source. More literal, easier to state in a legend, no closed-form null — so it
  reports none rather than an unjustified one.

Both reuse `moran.py`'s `_get_graph` (per-section kNN, row-standardised) and
`_lag_at`, and `diffexp.py`'s gene readers and CP10K + log1p normalisation, so a
score here is comparable with every other analysis in the app.

Several sections: both sides of R are centred per section, and the null
variance is Σ_s a_s² Var[R_s] with a_s = |l_s| |r_s| / (|l| |r|), each Var[R_s]
SpatialDM's formula over section s's graph; one section gives SpatialDM's
formula itself. `/api/lr_pairs` reads the shown sections of an atlas at full detail
(`moran._scope`); `_group_stats` and the disk cache key on the rows read.
`/api/lr_score` reads the same rows and keys its cache on them; its per-cell
arrays cover those rows, and the browser paints the cells it draws through
`view_b64` (below full detail), so every number stays the full-detail one.

The LR picker requests `include_low: true` so measurable pairs below the
expression gate remain searchable, with `low_expression` explicitly marked.
The API default returns only pairs passing the gate. Exact symbols and
complex subunits match exactly; other queries match symbol prefixes. Filtering
is local, and remounts restore both visible search fields.

The score cache keeps receptor-only distances for proximity (`NaN` at
non-receivers, `+inf` for a receiver with no ligand+ source at all) and
normalized Moran contributions in the matrix, matching the map's units; it
ships every per-cell array as base64 over the full cell index, and keys the
exposure file WITHOUT the radius (see "Scrubbing a scale").
Matrix metadata names the grouping `field` and value `label` so
axes use that field's colors. The responsive canvas has a minimum readable
cell pitch for large selections, and both matrix and map legends sample their
respective painters. Clearing or superseding a score invalidates the pending
request and removes the old map while the next one loads.

### Resource, complexes, species

The pair table is vendored at `backend/resources/lr_pairs.csv.gz` (33 kB,
`consensus` + `mouseconsensus`, extracted from LIANA+ 1.9.0's
`omni_resource.csv`; LIANA+ is BSD-3, the interactions themselves come from
OmniPath and carry its per-source licensing).

A complex is subunits joined by `_`. LIANA's convention is followed: present
only if EVERY subunit is in the panel, and the per-cell value is the MINIMUM
across subunits.

Species is inferred from gene-symbol casing (`Dll1` → mouse, `DLL1` → human),
judged over the whole panel.

### Verified against LIANA+

Moran's R and NATMI agree with LIANA+ 1.9.0 on identical inputs (same matrix,
same graph, same pairs) up to float32 accumulation inside LIANA+'s own
`_zscore`, whose output leaves `‖z‖²` slightly above 1; this module carries
float64.

LIANA+ is deliberately not called at request time. Beyond the per-call
overhead, its analytic p-value path cannot run at this scale at all —
`_zscore_pvals` does `np.array(weight.todense())`, a dense cells × cells
matrix. The null here is computed from the sparse graph instead.

**Panel coverage, not speed, is the limit.** How much of the resource a dataset
can measure depends on its gene panel: a panel of a few thousand genes covers
much of it, one of a few hundred genes little. The tab states this in its own
status line.

### Co-variation settings

Each setting is a parameter of LIANA+'s `li.mt.bivariate` or
`li.pp.spatial_neighbors`, computed with the same formula. The defaults are the
request above: 6 nearest neighbours, each cell's contribution to R as the map,
the closed-form p-value, every pair scored. Each control has a "?".

- **Neighbours**: the kNN graph (`k`), or LIANA+'s distance kernel (`kernel`
  gaussian, exponential, linear or misty_rbf; `bandwidth`, by default the
  distance holding about 6 cells around each cell; `cutoff`; at most 100
  neighbours per cell). The kernel's rows show only when it is chosen.
- **Map**: Moran's R (each cell's contribution; the cells sum to R) or a LIANA+
  local score: local Moran's R, cosine, Pearson, Spearman, masked Spearman,
  Jaccard, product, normalised product. A bounded score is drawn on its own
  range, an unbounded one on the far-tail rule; the colormap is the tab's.
- **Hide low–low** (`mask_negatives`): cells that are not high–high score 0 and
  the p-value is one-sided. **Categories**: LIANA+'s high–high, one high and one
  low, low–low; they come with every result, so showing them sends no request.
- **P-value**: analytic, or 100 or 1,000 permutations with LIANA+'s seed, drawn
  in LIANA+'s order and scored in blocks on worker threads.
- **Min. non-zero** (`nz_prop`): a pair whose ligand or receptor is non-zero in
  fewer cells is refused.
- Proximity takes **Min. expression**: a cell expresses the ligand or the
  receptor above this log1p(CP10K) value (0 by default).

The server keeps what a setting does not change: the weight matrix and its
Moran constants per graph, the pair's values, the global R with its p-value,
and the pair's categories and sender × receiver matrix. Switching the map or
the masking recomputes only the map. The kernel graph is built from a parallel
tree query, straight into CSR.

## UMAP Communities — HDBSCAN over the embedding, and why not Leiden

`backend/communities.py` + `frontend/js/communities.js`. Derives exploratory
groups from the 2D coordinates of a stored embedding.

**Not in the viewer's UI.** `index.html` does not load
`frontend/js/communities.js`, and the Embed tab shows the embedding only
(picker, UMAP ↔ spatial, View Setup). The backend endpoints below and their
caches stay available, and the Assistant's `list_analyses` / `read_analysis`
read the results cached there. Where the rest of this section describes a
panel, it is the one in `communities.js`.

**Why not Leiden.** Leiden is the established single-cell community detection,
but it needs a kNN graph in an expression or PCA space. A converted PointillViz
dataset stores raw counts, the per-cell columns and whatever 2D embeddings the
ingest was given — no PCA, no neighbour graph. Building one per request (load
the matrix, pick HVGs, fit a PCA, fit a kNN graph) is a different feature.
HDBSCAN needs no cluster count, marks low-density points as noise instead of
forcing them into a group, and reports a per-point membership probability, all
of which fit "find the visible blobs in this scatter plot". The UI says exactly
that and never calls the result cell types or Leiden communities.

**Presets, not knobs.** Coarse / Medium / Fine map to `min_cluster_size` as a
FRACTION of the valid cell count (2% / 0.5% / 0.125%, floored and capped), to
`min_samples` as a share of that, and to HDBSCAN's own
`cluster_selection_method` (`eom`, `eom`, `leaf`). Fixed cell counts would mean
different things on a dataset of ten thousand cells and one of hundreds of
thousands. The resolved numbers are shown in the method line, so nothing is
hidden behind the label.

**One index space.** Labels and confidence are arrays over the canonical
0-based cell index, as long as the dataset — `-1` is HDBSCAN noise
("Unassigned"), `-2` is a cell the embedding never placed ("Missing
embedding"), and those two are deliberately never merged. Community ids are
re-numbered by descending size on the server, which is what makes ids and
therefore colours identical between two runs of the same data. Nothing
downstream re-sorts or re-clusters: "Show in tissue" is `VIEWER.setGeometry`
and nothing else, and the paint function is indexed by cell index, so the same
cells keep the same colours in both geometries.

**Reuse rather than parallel implementations.** The paint goes through
`VIEWER.setPaint`; the community selection goes through `VIEWER.setHighlight`
and never touches `POLYGON.selectedIndices` or the lasso selection mask (a
community is a spotlight, not a region); colours come from `paletteForN`, the
same per-index palette cell types and sections use; the annotation dropdown is
`getAlluvialDescriptors`, the same gate every other categorical chooser uses,
with the Alluvial plot's Top-N + "Other" column convention; and marker genes
open the EXISTING Genes → Analysis panel with a named community comparison
injected, so there is no second volcano, violin or significance table.

For that last point, `backend/diffexp.py`'s `compute_diffexp` /
`compute_diffexp_values` take two boolean cell masks and know nothing about
where they came from, so the normalisation, the Wilcoxon rank-sum, the BH
correction and the log2FC sign convention have exactly one implementation
whether the groups are two levels of a stored column or a community and its
complement.

`compute_pseudobulk_diffexp(dataset_dir, meta, sections, mask_a, mask_b, totals,
*, design, labels, section_ids)` is its across-section counterpart: the same masks
plus each cell's section. `design="paired"` tests the per-section differences of
mean log1p(CP10K) with a paired t-test; `design="welch"` compares two disjoint sets
of sections with Welch's t-test. One pass over the matrix (`_scan_genes`, many
genes per decode) sums log1p(CP10K) per gene × section × group with two
bincounts. Same normalisation, BH correction, log2FC formula (on the means of the
section means) and result shape. `diffexp()` decides which core runs (module
docstring, "Across sections"). `compute_diffexp`'s positional signature and
output keys are a contract: the Region comparison calls it directly
(`/api/region_compare`). The field comparison's cache key holds
`composition_key` of the full-detail composition, `design` (`DESIGN_VERSION`),
`within` and `section_filter` as a section id, so requests at different Detail of
the same sections share one entry. In the browser (`frontend/js/diffexp.js`) the
run and the totals carry `ATLAS.tag(body)`, and the violins the composition their
result was computed over (`ranAs.composition`). `agent_kit.wilcoxon` takes keyword
`section_filter`, `composition`, `min_total` and `method`.

**Cost.** HDBSCAN's MST is the memory peak and scales with the point count, so
runs happen on a background thread with a polling endpoint (the same shape as
the QC backfill), two at a time, and above 1,000,000 valid cells the request is
refused rather than accepted and left to thrash. Results are cached under
`datasets/<name>/community_cache/<key>.{json,bin}`, keyed by dataset,
embedding, the embedding file's fingerprint, the resolved parameters and the
algorithm version — so switching to the tissue and back never recomputes.

## Floating panels and the minimize rail

Every floating analysis panel opens at the SAME anchor
(`--analysis-panel-default-top` / `--analysis-panel-default-right`), so a second
tool lands squarely on top of the first.

`frontend/js/panelRail.js` tucks a panel the new one would COVER into a rounded
tab on a 40px strip at the right edge. Measured, not assumed: a panel the user
has dragged aside does not overlap and stays open, so two panels can still be
read side by side.

It saves nothing. Position and size already live in PANEL_INTERACTIONS'
`--pv-left` / `--pv-top` / `--pv-w` / `--pv-h` custom properties, which
`display: none` does not disturb, so "restore it as it was" needs only a promise
NOT to re-place it — `PANEL_INTERACTIONS.suppressAutoPlacement`, which stops the
"became visible" observer reading a restore as a fresh open.

Three details make it work:

- **Dockable panels are watched too.** `_wireStacking` observes the four
  static `.analysis-popup` panels that exist at init; every dockable panel is
  built later by its own tool and floats into `document.body`, so
  `_observeStacking` also runs from `_tryWire` and `ensureWired`.
- **The rail outranks the panel band.** Panels are 21..28, the rail 29, popovers
  30 — a tab expanding leftwards to reveal its label crosses the open panel's
  box, and a control that brings a hidden panel back must never be the thing
  that ends up hidden. The z-counter is clamped so it cannot walk into the
  popover tier however many panels are open.
- **The hide is a timer, not a frame.** `requestAnimationFrame` does not fire in
  a background or occluded tab, and it is cancellable — a restore arriving
  mid-exit takes the pending hide with it.

`--pv-rail-width` is `0px` whenever the rail is empty, so a session that never
minimizes anything lays out as if there were no rail.

## Community tools — a manifest, one Python or R file, and an environment

The tool contract lives in the public registry
(github.com/lamanno-epfl/pointillviz-registry): its SDK, the `pointillviz_tool`
package, holds the `ds` API, the runners for Python and R, the fixture and the
gates, and its CONTRIBUTING.md is the author's guide. PointillViz runs a
byte-for-byte copy of that SDK under `sdk/` (`scripts/sync_sdk.sh`); the
`backend/plugin_*.py` modules only re-export it. `PLUGINS.md` is the host side.
This section is why the contract has the shape it does.

The store lets people publish spatial-analysis tools and install them without
either side trusting the other very far. The design follows from one rule:
**a tool supplies no UI and no wire-format access.**

  * A manifest declares typed parameters and the viewer GENERATES the form
    (`frontend/js/plugins.js`). A result declares data in shapes the viewer
    knows — `summary`, `cells`, `labels`, `vectors`, `table`, `series`,
    `matrix`, `chord`, `images` among them — and the viewer draws it. So there
    is no third-party JavaScript to sandbox, and a tool cannot be broken by a
    change to the app's markup.
  * A tool brings its own dependencies as a pixi.toml and pixi.lock, and is
    installed either into an environment of its own (`plugins/<id>/.pixi`) or
    into PointillViz's, as a feature `tool-<id>` of the app's pixi.toml. The
    person installing it chooses, and a shared install is first solved against
    what PointillViz already has, so it warns only when the two cannot agree.
  * A tool never touches `cells.bin` or `gene_counts.bin`. It gets
    the SDK's `Dataset`, whose every accessor returns dense
    NumPy of a documented shape. That is what makes a tool written against one
    section work unchanged on a multi-million-cell atlas — the record
    layout and the value dtype are per-dataset and would otherwise leak into
    every tool.
  * One convention carries the whole thing: **every per-cell array is length
    `n_cells`, in dataset order, NaN where there is no value.** The viewer
    applies the same rule to a tool's `cells` output, dimming NaN rather than
    ramping it, because "unmeasured" and "measured zero" are different claims.
  * `vectors` is the one kind that breaks that shape, knowingly: an arrow is a
    measurement AT A PLACE that is not a cell, so it carries its own anchor
    coordinates. That makes it the one payload whose meaning rests on the
    viewer and the tool agreeing about a coordinate FRAME rather than about an
    index, and `frontend/js/vectorglyphs.js` therefore withholds the overlay in
    the modes where they do not — an atlas composition, embedding geometry, 3D
    and the Landscape — with a sentence in the panel saying which. A plausible
    overlay in the wrong place is the failure this whole layer is arranged to
    avoid.

### Sweeps: many values, one subprocess

A tool cannot be re-run per slider tick — every run is a fresh subprocess that
pays interpreter and import start-up before the tool does anything. So a
manifest may mark ONE `int`/`float` parameter `"sweep": true`, and
`/api/plugins/run` then takes `sweep: {param, from, to, steps}`: the host picks
the values (`plugin_manifest.sweep_values` — evenly spaced, clamped to the
declared range, snapped to the declared step, so each is a value the form could
have sent), and `plugin_runner` runs the tool at every one of them in ONE child,
against one `Dataset`, validating each step exactly as it validates a single
run. The reply is `{"sweep": {param, values, steps}}`; the viewer folds the form
into one summary line (`.pvt-sweeping`; Edit unfolds it), puts the step slider
directly above the output, and draws each step with the ordinary renderers.
A `PluginError` at
one value is that step's answer (a radius that finds no pair), not a failed
sweep; a malformed return value at any value fails it, as it would a single run.
A tool returning `cells`, `labels` or `vectors` cannot declare a sweep — the
reply would grow by the step count — and at most 12 steps run.

The gates exercise the promise: when a manifest declares a sweep, the `fixture`
gate also runs a 3-step sweep across the parameter's whole declared range and
checks every step against the declared outputs. It rides inside that gate, so
the report has nine gates either way. `celltype-cooccurrence` 1.2.0 sweeps its
radius this way.

### Why a separate process

Every run is a child process: `pointillviz_tool.launch` starts the SDK's
runner (Python, or R through two private pipes) in the tool's environment —
through `pixi run` for an environment of its own — on the device the person
chose. There is exactly ONE launcher: the gates use it too, so they certify the
path production runs. A tool that hangs, leaks or segfaults costs one request,
and Cancel ends the run's whole process group.

There is no time or memory limit. A tool runs as long as it needs, and the
person can cancel it; managing time and memory is the author's job (a manifest
with `timeout_s` or `memory_mb` is refused).

### The gates are a compatibility contract, not a security boundary

The SDK's `validate` runs nine gates against its synthetic fixture before
anything can be installed (here, in the tool's own environment) or published
(in the registry's CI). They always run on the CPU, a GPU tool included: CI has
no GPU, so a GPU method must fall back to the CPU, and that is the path the
gates can test. They exist because the store's promise is "this will work on
your data", and that is checkable: does its environment build from its lock,
does it run, does it return what its manifest declared, does it survive its own
parameter minimums, does it leave the dataset alone. The fixture is deliberately awkward — cells with no coordinates,
a cell type with zero members, a gene expressed nowhere, two sections — because
a tool validated against a clean rectangle passes and then fails on the first
real slide.

One gate guards against a failure that neither crashes nor refuses. A tool can
return a full-length array of NaN — structurally legal, since NaN is the
documented "no value" marker — under a summary reading "0 cells (0.0%) sit in a
significant hotspot", and `check_result` cannot see that. So `result` requires
at least one finite value in a declared output **at the tool's own defaults**,
where there is no competing explanation. At a CORNER the same blankness is
merely reported, because a threshold no cell can reach is legitimate — the
SDK's starter tool does exactly
that at the top of its range — and only the author can tell that
apart from a statistic gone undefined.

The `imports` gate is a DISCLOSURE surface and never blocks. A tool is arbitrary
Python run with the server's privileges; the gate reports what it imports and
touches, with file:line, so a human can decide. Nothing here is a sandbox and
the docs say so in those words. `ok` and "reaches the network" are independent
facts and a store card must show both.

### Caches are bounded, and every cache write is atomic

`Dataset.knn` caches the neighbour graph under `datasets/<name>/plugin_cache/`,
because the tree query is the expensive part of most tools. Two properties keep
it safe on a disk that fills up:

  * **Bounded.** An entry is `n_cells x k x 12` bytes, so it is k that drives
    the size, and a conformance run sweeps a tool's whole parameter range.
    `KNN_CACHE_BUDGET_BYTES` caps the cache and evicts least-recently-USED — the
    largest file is often the one about to be asked for again.
  * **Atomic.** A write that runs out of room truncates its target and fails
    second. Every cache write goes to a temp file and is `os.replace`d, so the
    cache is either absent or complete, never a truncated prefix. The temp name
    must keep the `.npz` suffix, because `np.savez` appends one otherwise and
    the rename then targets a file that was never created.

## Hierarchical cell types and niches

`backend/hierarchy.py` (the check and the meta builder) +
`frontend/js/hierarchy.js` (`HIERARCHY`: model, tree, dendrogram) + the
`hierarchy` option of `makeCategoricalTab` in `tabs.js`.

**Import.** The wizard offers two optional hierarchy editors: up to 4 coarser
columns above the cell-type column (`celltype_hierarchy_obs`) and 2–5 niche
columns (`niche_hierarchy_obs`); the atlas form offers the first as a list of
toggles. Order does not matter: `resolve_hierarchy()` sorts them coarse → fine
by category count and accepts them only if every category maps to exactly one
category of the level above, over the cells that carry a finest-level label.
That single rule is the whole gate, and the refusal names the categories that
break it. The wizard asks as levels are added (`/api/validate_hierarchy`) and
shows the answer in each editor's sheet (wizard.js `syncHierarchyEditor`,
`renderHierarchyPreview`): the chosen columns as a ladder, coarse → fine, closed
by the cell-type column, each step marked with how it nests (`links`); every
other candidate as a chip that adds it; and the tree the levels make, drawn from
the reply's `tree` by `HIERARCHY.fromTree` / `renderPreview` (a labelled variant
of the viewer's dendrogram that condenses hundreds of leaves into the sheet's
width). The bench tile shows the same tree, small, with the levels. The
converter runs the same check again and drops a failing hierarchy with a WARN —
it never blocks an import.

One break is repaired instead, for cell types: a category under more than one
category of the level above (an `Unspecified` subtype under several types).
The verdict lists them (`shared`) with what each policy does (`fix`), and the
schema's `celltype_hierarchy_shared` picks one: `"split"` (the default) makes
one category per parent, `"<category> - <parent>"`; `"drop"` leaves their
cells out of the import. The repair runs on the label combinations first
(`resolve_hierarchy(..., shared=policy)`), then on the cells, before any field
is encoded: `split_leaf` relabels the cell-type column, `drop_mask` gives the
rows kept (the converter subsets the AnnData and re-indexes the outlines
stored by obs row; the atlas narrows each section's rows). A split coarser
level is renamed in the hierarchy only. `hierarchies.cell_types.shared`
records what changed. Niche hierarchies have no repair. Across many files only each file's DISTINCT label
combinations are read (categorical codes, h5py) and unioned, so an atlas check
covers every cell of every section in seconds.

**Nothing per cell is written.** The finest level is already a per-cell field,
and because every step is a function, each coarser label follows from it:

```jsonc
"hierarchies": {
  "cell_types": {                        // leaves = meta.cell_types
    "leaf_field": "cell_type_idx",
    "chain": ["class", "subclass", "cell_type"],          // coarse -> fine
    "n_categories": [7, 42, 415],
    "levels": [{"source_obs": "class", "labels": [...], "colors": {...}},
               {"source_obs": "subclass", "labels": [...], "colors": {...}}],
    "parents": [[0, 0, 1, ...], [3, 4, 4, ...]]   // parents[k][leaf] -> levels[k] index
  },
  "niches": {                            // leaves = that niche field's levels
    "leaf_field": "cat_niche_fine",
    "levels": [{"source_obs": "niche_coarse", "field": "cat_niche_coarse"}],
    "parents": [[...]], ...
  }
}
```

A cell-type level carries its own labels and colours (a colour column the user
paired, else the automatic palette in size order). A niche level is a niche
field in its own right, so it only points there: its labels and colours stay in
that `extra_categorical` entry, where every other view of the niche reads them.
The key exists only when a hierarchy was asked for and passed. `meta_patch` has a
`hierarchies: [{kind, level, colors?, labels?}]` branch for the cell-type levels
(rename in place — the parents arrays index labels, so nothing is remapped).

**Viewer.** `HIERARCHY.model(meta, kind)` resolves the meta against the live
labels (held by reference, so an in-place rename is seen) and returns null for
anything that does not hold together — the tab then falls back to the flat
legend. With a model, `makeCategoricalTab` keeps ALL of its flat-legend state —
`VIEWER.visibleSets[id]` is a Set of leaf indices, so pinned focus, All / None,
Reset and every consumer work as with a flat legend — and swaps two things: the
rows become a `role=tree` (groups with a caret and a tri-state checkbox,
collapsed descendants `hidden`, never removed), and `_setPaint` takes its
palette from `HIERARCHY.leafPalette(model, colorBy)`: painting by a coarser
level is a different palette over the same leaf codes. The dendrogram
(`_renderDendro`) draws up to four tiers: leaf colour bar, one band per level,
bracket tree; band / leaf clicks isolate, empty space resets. Types adds a
**Color by** select (starting at the coarsest
level, so the collapsed tree and the canvas show the same groups); Niches uses
its Resolution picker for that, with the hierarchy's fields listed first, and
keeps `niches:<field>` as the paint id so Sections / Enrichment still follow
the chosen level. Screenshots ask the Types tab for `legendDescriptor()`, which
answers while Density draws the canvas (its colour bar) or a coarser level paints.

**Niche enrichment.** The Niches tab's Enrichment (`frontend/js/nicheenrichment.js`)
draws log₂((O + 1) / (E + 1)) with O = Σ_s O_s and E = Σ_s rows_s · cols_s / N_s
over per-section joint counts. An atlas takes them from `POST /api/niche_counts`
(every cell of the shown sections); any other dataset counts them from
`ctx.fields`, per section of `section_idx` when it has more than one section (one
section gives exactly the product of the marginals). Results are cached per
`dataset:field:cells counted` (an atlas's shown section ids, so a Detail change
alone reuses them and a section change never shows another composition's
numbers); `currentResult()` is the result on screen, which the export
(`table.niche_enrichment`) carries with its field, sections and formula.

**Cell-type levels as groupings.** A coarser cell-type level has no per-cell
column on disk, so every reader derives one per level from `cell_type_idx`:
`cell_type_level_<k>` (k = 0 the coarsest) holds each cell's group,
`parents[k][cell_type_idx]`, and the level's missing sentinel (255, 65535 past
254 groups) where the cell has no type. The browser
(`HIERARCHY.addLevelFields`, run where `VIEWER.fields` is built: the flat loader
and `ATLAS.fillFields`) puts them on the fields object as non-enumerable
properties; the backend (`backend/hierarchy.py cell_type_level_codes`, through
`diffexp._load_cells_bin`, and the spatial tools' own loader) and the tool SDK
(`_format.py`) add them to their field dicts. `getCategoricalDescriptors` and
`categorical_fields` list them after the cell types (family `cell_types`, key
`cell_types:<field>`, `level`, `levelLabel`), so every grouping menu offers them.
Three tools pick a level with a control of their own: the Marker Dot Plot
(**Level**), Cell Communication (`field` on `/api/lr_pairs` and `/api/lr_score`,
keyed into their caches only when not the cell types) and the Atlas tab
(`_typeSpace` folds each section's per-type counts into the level's groups).
The Types tab exposes `paintLevel()` / `setPaintLevel(k)`; Section Series and
the Assistant's categorical paint use them so the canvas paints the level
analysed.

**Types → Density** (2D) draws the same `HeatmapLayer` as Genes → Density, from a
category source instead of a gene vector: `VIEWER.setCategoryDensity({field,
setKey, missing, cmap, radiusPixels})` puts it in `VIEWER.geneDensity.category`
(clearing `vector`; `setGeneDensityVector` clears `category`), and
`_buildCategoryDensityWeights` gives every visible cell of a shown category weight
1 — shown as the legend's paint decides it: a focus pinned on the field, else
`VIEWER.visibleSets[setKey]`, read on each repaint, so a row click reshapes the
density with no extra wiring. The legend stays on screen in Density; the tab keeps
its own colormap and smoothing radius. Leaving a tab calls its
`_deactivateViewMode()` (`TABS.activate`, for every tab), and an Assistant paint
calls them all.
## Scrubbing a scale — the whole curve, once

`frontend/js/scaleScrub.js`, used by the Cell Communication Proximity radius
(`ligandreceptor.js`) and the Colocalization K / radius
(`colocalization.js`). Both statistics depend on a scale — a radius, a k.
One request returns the statistic at EVERY scale the slider can reach, and
the slider only indexes it: the numbers, the heatmaps and the painted map
follow the pointer on the next animation frame, and the whole curve stays on
screen with a playhead at the current value. Every scale is visible, not only the one that looked best — the
"evaluating a hypothesis, not data-mining" guard.

The rules both follow:

* **One request, then none.** No request per slider tick, for the statistic
  or for anything around it (the Colocalization reference-cell outline is
  fetched once at the top of the slider and sliced per frame: a prefix for k,
  a distance cut for the radius).
* **Exact, never interpolated.** The client re-derives with the server's own
  arithmetic (`backend/lr.py _exposure_at`, `backend/colocalize.py
  colocalize()`). Where the server works on rungs, the slider is laid out ON
  the rungs, so it cannot stop between two, where nothing is exact.
* **One application per frame.** `SCALE_SCRUB.coalesce` books at most one
  `requestAnimationFrame` per burst of input and applies the LATEST value;
  `frameMeter` records what each frame costs.
* **n behind every number.** The readouts carry `96/225`, the tooltips
  `1,234/1,681`, the curve titles `n 1,681`.
* **Control and output together, no scroll.** At the panel's default size, at
  1280x800 and up, the slider and everything it drives are on screen at once:
  the Cell Communication pair list folds into a one-line pill once a pair is
  picked, the CDF sits under the Within slider and the matrix fits the panel's
  width (names while a square is at least 11 px, colour strips below that); the
  Colocalization heatmap is solved for the width AND the height left in its
  panel (floating: the panel's max height; docked: the tab panel), with names
  while a cell is at least 10 px and fractional, pixel-snapped cells with
  colour strips below that, and the pair curve under the slider; a sweep
  folds its form. Words are kept to labels, units and n.

### Cell Communication Proximity: nothing expensive depends on the radius

The nearest ligand+ cell of every receiver in its own section, and its
distance, are one tree query per section; the radius only ever enters at
`distance <= radius`. So `/api/lr_score`
returns, per cell, the float32 distance (NaN = not a receiver, +inf = no
source) and the uint16 category code of that nearest source, and the client
sorts the receivers by distance once: the state at any radius is a prefix of
that order. The share reached is its empirical CDF, drawn whole (0 to the
slider's max) with the playhead on it; the curve is also a drag handle. The
sender x receiver matrix at r is a count over the same prefix; its populations
and colour scale are fixed at the slider's maximum so squares fill in as the
radius grows rather than re-normalising under the pointer.

Thresholds are applied to the float32 wire values (promoted to float64 and
compared with the float64 radius — what JavaScript does) on the server too, so
server and client agree by construction. The cache key drops the radius: one
`score_*` file answers every radius, and the at-radius summary is derived from
it per request.

### Colocalization: one search, every rung

`colocalize_ladder()` answers `/api/colocalize` for every rung at once. One
neighbour search at the largest rung answers every smaller one: the k nearest
are a prefix of the k_max nearest, the pairs within r a subset of those within
r_max. For each cell and each type B, the first rung at which a B neighbour
appears is found once; a histogram of first-rungs per (A, B), summed
cumulatively over the rungs, is `present[r][A][B]`, and `present / n_A` is
the matrix at rung r. The client forms that fraction in float64 with
colocalize()'s own rules (diagonal forced to 1, empty types 0), so the counts
travel, not fractions: same bytes as float32, exact, and the n for the
tooltip.

Exactness has three traps, each handled:

* **Population.** One function, `_population`, serves both endpoints.
* **The radius boundary.** A pair is placed by `d^2 <= r^2`, with `d^2`
  summed dimension by dimension in index order and `r^2` formed as
  `r * r` — exactly cKDTree's own leaf test in `query_ball_point` — so a pair
  at exactly the radius falls on the same side.
* **KNN ties.** cKDTree orders equal distances by its heap, which can differ
  between a query for k+1 and the prefix of a query for k_max+1. A row whose
  tie straddles a rank boundary, or with a zero-distance duplicate (making
  "drop column 0 as self" ambiguous), is re-queried at exactly that k, as
  colocalize() queries it, and the difference applied to that rung only.

The rungs are the slider's own positions: k = 1..k_max, or radius = step,
2 step, ... up to the radius slider's max (the dataset-safe limits already
computed by `/api/colocalization_limits`). The one search runs per section — one
KD-tree each, so no neighbour ever crosses a section and the layout offsets never
change a number — and in chunks of query rows (`_CHUNK_ENTRIES`, 4M rows ×
columns at a time), so memory is bounded per chunk, and k by `_KNN_K_MAX` (50) and
by a total of 250M edges over the sections read (`_LIMITS_KNN_EDGE_BUDGET`, a
bound on time), not by the number of cells. Radius: at most 5M directed pairs in
one section and 100M over the sections (`_RADIUS_PAIR_CAP`,
`_RADIUS_TOTAL_PAIR_CAP`), with colocalize()'s error codes; the slider limits keep
one section within 4M pairs and all within 80M. A section of n cells offers at
most n − 1 neighbours. The counts are pooled: present[A][B] and n_A are sums over
the sections. Rungs — never types — are thinned by an integer factor when
T x T x R would pass 1.5M counts, and the slider is then re-laid on the
thinned rungs. Pairs are binned in 2M-pair chunks, and only the (cell, type)
entries that ever appear are histogrammed, not the full grid. Cached as
`coloc_cache/ladder-v1-<sha1>.json`, written atomically; the Analysis Ledger
indexes these as their own kind, `coloc_ladder`.

Compute stays a click. Stats mounts this panel on every visit, a ladder is
seconds of server CPU, and every ladder becomes a ledger entry the Assistant
would present as something the user computed. The Tools launcher
auto-computes; once a ladder has been asked for, changing mode or max
distance reloads it (one request).

## Transcripts — a second point cloud, not a cell property

`backend/transcripts.py` (builder, `inspect` / `attach` CLI) +
`frontend/js/transcripts.js` (tab + `PVTranscripts` layer delegate). The
module docstrings are the format reference.

deck.gl draws about a million points at 60 fps and a single allocation dies
between 10 M and 100 M items, while a Xenium 5K slide carries 10⁸. So the GPU
never gets the whole table; the builder writes two views of it under
`datasets/<name>/transcripts/` (format `TXB1`, raw little-endian, served
`immutable` with Range):

* **`genes.bin`** — gene-major, 6 B per molecule (`u16 x, u16 y, u8 qv,
  u8 flags`), each gene's run in one seeded random order. A gene is ONE Range
  request, and any prefix of it is a uniform subsample — the `gene_counts.bin`
  pattern applied to molecules. This is what the tab draws for picked genes,
  so a gene picked while zoomed out shows all its molecules (a subsampled
  pyramid cannot).
* **`tiles/L<L>/<tx>_<ty>.bin`** — the "all transcripts" pyramid, 8 B per
  molecule (`+ u16 gene`). Level L holds the first ⌈n/4^L⌉ molecules of the
  same random order, so levels nest exactly (Xenium Explorer's ¼-per-level
  scheme) and a tile's prefix is again a uniform sample; the client cuts every
  visible tile to one global point budget. Tile side doubles per level from
  the largest power of two whose p99 tile holds ≤ 131 072 molecules.

On the client each picked gene is one `ScatterplotLayer` with a constant
colour (0 bytes of colour per molecule); zoomed out, a dense gene is thinned
to its own share of a density target and the instance count is cut to the
kept prefix (`setInstanceCount`, pixel-identical). The glow is one
`LayerExtension` injecting a radial falloff at `fs:DECKGL_FILTER_COLOR`; the
core keeps the gene's literal colour. On a dark ground it blends additively with alpha added too (the
canvas is premultiplied, so this is the only additive mode whose output
stays valid for the screenshot and transparent exports); on the light theme
and over RGB histology it uses normal blending with a deeper palette. All
`pv-tx-*` layers are emitted in every `repaint()` branch, toggled by
`visible`, unpickable, joined to `_waitForTilesIdle`, and hidden in 3D, the
embedding view and the Landscape. They are also hidden while switched off
(`PVTranscripts.shown`): `TABS.activate` turns them on when the Transcripts
tab is entered and off when it is left, and the header toggle
`#btn-transcripts` flips them over any tab.

## Images — channels are layers, levels are uniforms

`backend/imagepyramid.py` (rasters inside an .h5ad) and `backend/imagefiles.py`
(TIFF / OME-TIFF, OME-Zarr, PNG / JPEG; `probe` / `attach` / `remove` CLI) write
the tiles; `frontend/js/imagetiles.js` (`PVImageTiles`, the layer delegate and
the state) draws them and `frontend/js/imagepanel.js` is the Image tab. The
module docstrings are the format reference.

One contract on disk, whoever built it: `images/<layer>/<level>/<x>_<y>.jpg`,
one 8-bit pyramid per **layer**, everything else in `meta.images`. A layer is
one channel. What groups channels into a picture is `meta.images.groups` — a
*brightfield* image is one RGB layer, a *fluorescence* image is N single-channel
layers that add. Without groups, each RGB layer is an image and single-channel
layers of one size are the channels of one.

A multiplexed stain does not fit in an .h5ad: a whole-slide protein run can
hold tens of channels of over a gigapixel each. So the file stays a file and
is tiled in place.

**The tile code.** Tiles stay 8-bit JPEG; what the 8 bits are spent on is the
design. The *range* is fitted to the channel, not to its dtype: a stain's useful
window can be a small part of its observed range, which a linear code over that
range would cover with a handful of grey levels. The *curve* is a square
root with a floor, solved so that the measured pixel noise spans two code steps
at the black end — fine where a stain is dim, coarse where it is bright and
noisy anyway, and unit-free, so a float image scaled 0–1 gets the same code.
Levels are halved in **intensity** and coded afterwards: averaged codes would
dim a punctate stain fourfold per level. `layer.encoding` records the code, the
shader undoes it first, and every window is set, shown and stored in source
units. The histogram in meta is the exact count of level-0 codes.

**Drawing.** Every layer is a `TileLayer` that is always in the array and
switched with `visible`; a hidden one never fetches (with dozens of channels,
that is the difference between one viewport of requests and dozens). A
fluorescence image is drawn as light on black: an opaque plate the size of the
image (`pv-imgplate-<id>`), then its channels with additive colour blending
that leaves alpha to the plate. The plate is what makes the picture the same on
the light theme, and what makes "opacity 0.5" mean half the picture over half
of what is behind it. Several images stack, brightfield under
fluorescence, each with its own opacity.

**Levels are a redraw, never a repaint.** A channel's colour, window and gamma
and an image's opacity are uniforms that one shared `LayerExtension` reads from
`PVImageTiles` at draw time (`fs:DECKGL_FILTER_COLOR`, like the transcripts'
glow). A handle drag therefore refetches nothing, re-uploads nothing and —
the expensive part — rebuilds no cell colours: zero `VIEWER.repaint()` calls
across a drag. Only what changes *which* tiles are wanted — an image or a
channel switched on or off — repaints.

**Registration.** By default an image pixel is a unit of the cells'
coordinates. An image attached at another scale or offset carries a 2×3 affine
in its group; the pixels are not resampled. The affine becomes the layers'
model matrix (composed under the view rotation), tiles are selected and placed
in image pixels, and deck's level choice is corrected by
`zoomOffset = ceil(log2(scale))`.

**What the tab adds.** One card per visible channel: its histogram on the
code axis with three handles (black point, white point, gamma as the level
drawn at half brightness), the two ends as typed numbers. *Auto* fits the
window to the pixels on screen, counted off the tile bitmaps deck already
holds. Colours are handed out as channels are switched on (the first palette
colour free among the visible ones), so three markers are green, magenta and
cyan whichever three they are. At most 8 channels show at once, and the tile
cache (deck's default is five viewports per layer) is shared out between them.

## Multi-omics — named matrices over the same cells

A modality is a named cells × features matrix: `meta.modalities[i] = {name,
kind, mark, kind_label?, source, product, counts, aliases?}`, written by convert
stage 7b from `schema.modalities` (or `"auto"` = `uns['modalities']`). `kind` is
behaviour (`protein` means CLR) and comes only from a declaration, the person's
in the wizard or the file's `uns['modalities']`, never from what a matrix is
called; `kind_label` is the words the viewer shows for it (Metabolome, a free
text). The product
reuses `gene_counts.bin` for the gene matrix, the dense obsm format for small
panels, and the same packed per-feature layout under `mod_<key>_counts.bin` +
`mod_<key>_index.json` for wide or sparse matrices (a chromatin mark over tens
of thousands of genes, densified, runs to gigabytes), with its own value dtype in
`product.value_dtype`, by the same `u16` rule. Features match across modalities by name, case-insensitively, or
through a protein → gene alias.

Everything cross-modal is computed in `backend/multiomics.py` over cell index
*i* and comes back as per-cell `float32` arrays the tab paints with
`setPaint` (paint key `multiomics`). Counts are normalised per modality
(log1p CP10K; CLR for protein); maps are smoothed over each cell's 6 spatial
neighbours by default, because a single DBiT pixel of chromatin holds a few
hundred fragments. Results cache under `multiomics_cache/` keyed on the product
files' size and mtime. A non-spatial import gets no smoothing and no Lee's L. In
a dataset whose cells carry `section_idx` with several sections, Pearson r and
Lee's L centre each value within its section (r is then the pooled
within-section correlation), and the k-NN graph never joins two sections
(`CACHE_VERSION` 3).

## Under the lens — the viewport is the selection

`frontend/js/lens.js` (panel), `live.js` (event bus), `cellgrid.js` (index),
`livecharts.js` (chart kit), `frontend/css/lens.css`.

A floating instrument panel, **off by default** (header **Lens**, key `L`),
that re-reads what the canvas shows once per displayed frame while the user
pans, zooms or hovers — no server call. It reports: cells in view (exact) with a
sparkline of the camera's recent history; the composition of the active
categorical field (cell types, or the painting tab's own field when Niches or
Cats paint) **at the hierarchy level the canvas is coloured by**, with share in
view vs the share the sections in view give it (stratified: Σ_s n_s · p_s,k over
the sections in view, n_s their labelled cells in view, p_s,k each section's share
among its labelled cells), log2 enrichment and a binomial z against it (variance
Σ_s n_s · p_s,k · (1 − p_s,k)), a dataset of one section reading the overall share
exactly; the distribution of the paint
when it is one number per cell (histograms in view vs everywhere on the canvas's
own colour scale, mean / median / fraction > 0); PointillHist confidence
medians; sections in view (atlas); leader-line **callouts** on the most enriched
types; a hover **loupe**; and **Freeze**, which hands the cells in view to the
Region panel.

The panel is built so the live readouts never need a scroll at its default
size: labels of one to three words, no sentences, notes or footer,
explanations in tooltips of at most eight words. Sections stack by priority —
count (with the sparkline inline), loupe, the composition rows, paint (only
for a value paint), confidence (one line), sections (top three) — and the row
areas have fixed heights, so the panel does not jump while the numbers change.

**How many composition rows.** Five by default (`TOP_ROWS`); the **Top** box in
the composition's header takes any whole number from 1 to every category of
the field at the painted level, applied while it is typed and stored under
`lens.topRows`. The rows sit in a box `min(n, 5)` rows high: past five the list
scrolls inside it, so the panel is exactly as tall with every category listed
as with five. The column heads are outside that box; while it scrolls both
take `scrollbar-gutter: stable`, so the heads lose the same width as the rows
in every engine (Chromium draws this app's 6 px bar, Firefox its own). The
loupe's *near* column is computed for the listed rows, in one ring search for
all of them (`CELLGRID.nearestCellsByCat`).

### A live bus beside the existing hooks

Beside `LIVE`, the viewer keeps single hook slots (`onColorsChanged`,
`onDatasetReady`, …) and one hard-coded synchronous fan-out,
`_notifyOverlaysViewChanged`: an overlay that must move in the same frame as the
cells has to be called synchronously. `LIVE` is for the other kind of consumer —
one that re-derives numbers, for which one answer per displayed frame is exactly
enough.

* `LIVE.on(topic, fn) → off`, `LIVE.emit(topic, payloadOrThunk)`. An emit only
  records the latest payload per topic and asks for one `requestAnimationFrame`;
  the flush delivers each topic at most once, in the fixed order `dataset →
  paint → view → hover`, then a `frame` meta topic naming what fired. A payload
  may be a function, evaluated once at flush, so a pointer-rate emitter never
  builds a payload a later event replaces.
* Emit points: `"view"` from `_notifyOverlaysViewChanged` (every gesture, Fit
  spring frame, rotation and resize passes through it) and from slab changes;
  `"hover"` from `_onHover`; `"paint"` from `repaint()` whenever the paint
  **function** changed (so `flashCellType`'s and `exitLandscape`'s restores,
  which bypass `setPaint`, count); `"dataset"` from `open()`, `setGeometry()`,
  Landscape enter/exit and `ATLAS.recompose()` / relayout.
* **Zero cost when unused**: `emit` returns before scheduling anything when
  nobody listens.

`VIEWER.liveViewPayload()` gives the data rectangle the canvas shows, from the
same rotation-aware maths every overlay uses (`unprojectToData`, never deck's
viewport, which lags a frame); `null` in 3D and the Landscape.

### The values behind a paint

A paint function maps a cell to a colour and a colour cannot be turned back into
the number it encodes (alpha, focus dimming, clamping). So a tab that paints one
number per cell attaches the dense values to the function it hands to `setPaint`
— `VIEWER.tagPaintValues(fn, {key, label, unit, values, lo, hi, scale, ramp,
zero})` — and `VIEWER.paintValues()` reads them back for whatever is painting
now. Genes (raw / density), Pathways, Obsm and the Continuous painter (column or
gene) do. Keyed on the function (a `WeakMap`), so any restore of an earlier paint
restores its values and a stale answer is unreachable.

### CELLGRID — exact, not bin-approximated

A uniform grid over the positions being DRAWN (`VIEWER.positions`: tissue, atlas
montage or embedding), with a CSR cell list per bin (cell ids and their
coordinates copied in bin order) and, per categorical field, a summed-area table
(SAT) with one Uint32 slot per category plus one for "unlabelled".

**Why rectangle counts are exact.** A query splits into interior bins, answered
from the SAT in O(#categories), and the ring of border bins, whose cells are
tested one by one with the same inclusive comparison a brute force uses. The bin
function `clamp(floor((x − minX)·invW), 0, gx − 1)` is monotone non-decreasing
under IEEE arithmetic, so a cell in a column strictly right of `bin(x0)` has
`x > x0` and one strictly left of `bin(x1)` has `x < x1`; cells and query corners
are binned by the same expression in the same arithmetic, which makes this an
identity. A side with `x0 <= minX` is "open" and needs no test.

* **Missing sentinel**: read, never assumed — `meta.cell_type_missing_idx` /
  `extra_categorical[i].missing_idx` (255 for u8, 65535 for u16); out-of-range
  codes are "unlabelled" too. On a u16 field category 255 is an ordinary category
  and is counted as one.
* **Resolution**: tables cost `layers × (gx+1)(gy+1) × 4 B`. `chooseBins` keeps
  every layer the index can hold at once under 64 MB — tens of categories get the
  full 256² grid, a ~1,200-category u16 field ~110² — and the grid never exceeds
  ~1 bin per 16 cells (the border scan only needs bins small against a view).
  Bins are square in data units (an atlas montage can be 4:1).
* **NaN coordinates** are simply not indexed — exactly the cells a brute-force
  comparison can never accept.
* **Continuous layers** (the paint, confidence columns): a display-histogram SAT
  (equal-width bins on the colour scale), a RANK-histogram SAT (≤ 32
  equal-frequency bins from the column's own quantiles), count > 0 and Float64
  sum SATs, and the values stored as one run per (spatial bin, rank bin). n,
  fraction > 0 and histograms are exact; the mean is exact to floating-point
  rounding (exact for integer counts); the **median is exact**: the rank histogram
  locates the bin holding the middle rank, only that bin's in-view values are
  gathered and quick-selected (skipped when the bin holds one distinct value, e.g.
  a gene's zeros). Rank bins exist because a heavy-tailed column can put nearly
  all of its cells in one equal-width bin, and the median would then gather
  nearly the whole view.
* **Loupe**: exact circle counts through the same CSR lists; the distance to the
  nearest cell of each listed type by an expanding ring search that stops only
  once no unscanned bin can hold anything closer.
* **Callout anchors**: the centroid of the type's in-view cells (edges and small
  interiors exact; large interiors from SAT blocks, within 1/64 of the view),
  snapped to the cell of that type nearest it — the centroid of a ring or of two
  patches can fall where no such cell is, and a leader line must end on the thing
  it names.

### At the painted hierarchy level

A hierarchical cell-type field (or a niche hierarchy) is painted at a chosen
level through `HIERARCHY.leafPalette`, while the codes stored per cell stay the
leaves. The index stays per leaf too: the categorical SAT is keyed on the leaf
field, and `_catView()` asks the painting inner tab for `_hier()` and
`_colorBy()`. When the level is coarser than the leaves, each frame's leaf
counts are summed to it through `meta.hierarchies[...].parents[k][leaf]`
(`_agg`, O(#leaves) — nothing is rebuilt when the level changes), and the rows
take that level's labels and colours. The loupe does the same with its circle
counts; its nearest distance for a group is the minimum over the group's leaves
(one ring search over all of them). A callout anchor for a group is the
count-weighted centroid of its leaves' in-view centroids, snapped to the cell of
any of its leaves nearest it (kept at the centroid if that cell is off-view).

### The reference, per section

The per-section shares are built once per field and composition (`_buildStrata`,
one pass over the placed cells: in 2D the grid's, in 3D every cell). When some
cells of the field are unlabelled, a categorical layer of the labelled cells'
sections counts them per section in view, over the same cells the shares are
taken of. A coarser hierarchy level sums its leaves (`_strataOf`). The loupe's
tick is the same reference over the cells under it (`_strataShares`). Until the
shares are built the composition waits rather than show shares against the pooled
cells.

### Thresholds (in `lens.js`)

| constant | value | why |
|---|---|---|
| `MIN_EXPECTED` | 5 | log2 enrichment and z are shown dimmed unless the expected count from the sections in view, and n minus it, are both ≥ 5 — the textbook condition for the normal approximation behind the binomial z (n = labelled cells in view) |
| `MIN_N_STATS` | 30 | in-view mean / median / fraction > 0 and confidence medians are dimmed below 30 cells with a value |
| `CALLOUT_Z`, `CALLOUT_MIN_FOLD` | 3, 1.5× | a callout needs z ≥ 3 (one-sided p ≈ 0.0013) **and** 1.5× the share the sections in view give it — with hundreds of thousands of cells in view, z ≥ 3 alone calls out a slight enrichment of a rare type |
| `CALLOUT_MAX` | 3 | strongest enrichment first |
| `DEFER_N` | 100 K cells | above it, index layers are built in tasks after the frame (below) |

### The loupe radius

A continuous slider and a number box, in the scale bar's units (none in an
embedding). The slider is logarithmic, `r = lo · (hi/lo)^(v/1000)` with
`lo = span/20000`, `hi = span/2` (span = the data's larger extent), so each of
its 1000 steps changes the radius by under 1% and nothing snaps; the box takes
any positive number, beyond the slider's range too. Until a value is set the
radius follows the zoom (48 screen px, rounded to two significant digits); a
set radius holds in the dataset and geometry it was set in (another one
follows the zoom again), and ↺ returns to following the zoom. When the pointer
leaves the canvas the loupe is parked at its last data
position (dashed ring) and keeps counting there, so dragging the slider in the
panel shows the circle and the counts change.

### What "in view" means

* **2D** (tissue, atlas montage, embedding): cells whose drawn position lies in
  the rectangle the canvas shows. A cell dimmed by a legend toggle or a focus is
  still under the lens; a cell with no position in this geometry (no UMAP
  coordinate) never is, and the share's tooltip says how many. The panel is on the
  right lane, so the canvas ends at its left edge and it never covers cells it
  counts.
* **3D**: the cells inside the active slab selection whose projection falls on
  the canvas, in front of the camera and between the near and far planes —
  occluded ones included. An O(n) scan per frame through a viewport built for the
  current viewState; loupe and callouts, which need a flat view, have their
  toggles disabled.
* **Landscape** (a tilted orbit over 2D data): a short state, no numbers.
* **Atlas**: whenever level of detail or the 16 M cap makes the composition a
  sample, a "sample 25%" badge sits in the panel header. Every reference (each
  section's shares, the paint "everywhere") is taken over the composition, i.e.
  that sample. Sections in view come from a second SAT over `section_idx`, with
  their grouping covariates.

### Staying live without lying

* A frame reads layout first (canvas size, chrome to avoid), computes, then
  writes DOM; chart sizes come from a ResizeObserver and projection takes the
  pre-measured size (reading `clientWidth` after a write would force a layout per
  call). CSS containment keeps the relayout in the panel.
* Builds are heavy and rare, queries cheap and constant. Above `DEFER_N` a frame
  never builds: a stale layer is **dropped** — the panel says "Indexing", never
  shows the previous paint's numbers under the new name — and a task queued after
  the frame builds one layer and asks for another frame. The canvas repaints first.
* While `VIEWER.open()` is mid-way (new meta, old cells or old Deck) the lens says
  "Loading…" rather than read new cells through the old camera.
* The per-frame cost is measured (`LENS.snapshot().perf`) but not shown in the
  panel.
* The global **L** key ignores auto-repeat and focus in inputs, drop-downs and
  editable text, so type-ahead in the Gating or Replays selects cannot toggle it.

## Gating — flow cytometry on the tissue

`frontend/js/gatingMath.js` (pure gate arithmetic, no DOM) +
`frontend/js/gating.js` (the panel, the channel loads and the tissue highlight)
+ `frontend/css/gating.css`. Opened from the header's **Gating** button or
**Tools → Expression → Gating**; a float-only dockable panel built like
Export data (`DOCKABLE_PANELS.create()` with no dock host, `undock()` on open),
listed in `FLOATING_ANALYSIS` (z-order, minimize rail) and — unlike Export data
— in `VIEWER.RIGHT_LANE_PANELS`, because the tissue lighting up beside it is
the point. Nothing here is computed on the server.

**One value space.** Both channels live in one interleaved `Float32Array`
`xy` = (x₀, y₀, x₁, y₁, …) holding each cell's TRANSFORMED value, or `MISSING`
(−1e30) where the cell has none (an obsm/obs NaN, or log1p of x ≤ −1). The same
array is the GPU attribute. Gate bounds are rounded to float32 before any
comparison, and every gate is half-open (`[lo, hi)` per axis; a quadrant cut
puts a value on it on the `+` side), so the CPU count and the shader compare the
same float32 numbers by the same rule: every cell counted in the gate is a cell
the tissue shows lit. The polygon is the one exception — its edge test is
float64 on the CPU and float32 on the GPU, so a cell within ~1e-7 of an edge
can differ; counts are the float64 side. A cell counts only when both channels
have a value; missing cells enter no gate and no denominator, and the panel says
how many were left out.

**Channels.** Any column of an obsm matrix (`VIEWER.fetchObsmChannel`; a
`<select>` up to 2,048 channels, above that a search box over 200 suggestions,
because a matrix can hold 32,768 and a `<select>` that long takes seconds), any
gene (`VIEWER.fetchGene`, the same Range fetch + LRU cache as the Genes tab,
densified here; on an atlas, the per-shard merge), or any continuous obs
column. Per axis: linear, `log1p` (the Genes tab's colour scale — the default
for `u16` gene counts; diffexp's CP10K normalisation is not used, because it
needs every gene's counts per cell) or `asinh(x / c)` (the cytometry
convention, default for obsm intensities, `c` = the median of the channel's
positive values to one significant figure). The display range is the 0.5–99.5th
percentile (a zero-inflated channel takes its upper edge from above the floor)
or the full range; cells beyond an edge are drawn in the edge bin and counted
under the plot. **Gates are stored in RAW channel units** and compiled to
transformed bounds on use, so a transform or cofactor change keeps the gate on
the same thresholds; picking a new channel resets that axis' side of the gate.

**One frame of a drag** (rAF-coalesced pointer moves; nothing is tweened):
compile the gate → count (`GATING_MATH.count`: one branchless pass, per-label
and per-group accumulators indexed by the code itself — the missing sentinel
lands in its own slot and is never read, so a u16 column with level 255 needs
no special case) → blit the density bitmap baked once per channel pair /
transform / range / size (log-scaled counts per 2-px bin, the cellqc pattern)
and draw the gate on it → rewrite the readouts in place → re-issue the cell
layer with the new uniforms. Release runs one more exact frame and announces the
verdict to `aria-live`.

**The tissue highlight is GPU-only.** `PVGate`, a `LayerExtension` on the
`cells-2d` / `cells-3d` layer (the `PVTxCellMute` pattern), reads `xy` as an
instanced `vec2` attribute (`getGateXY`, uploaded once per channel change — a
new `{value, size}` descriptor object is what makes deck.gl upload it) and the
gate as uniforms (mode, a rectangle, or up to 24 polygon vertices packed two per
`vec4`). Outside the gate, `vs:DECKGL_FILTER_COLOR` multiplies alpha by 0.14
and removes 70% of the saturation; inside, the painted colour is untouched, so
gating never takes the paint from whichever tab owns it. A drag frame calls
`VIEWER.refreshGateLayers()`, which `clone()`s that one layer with new uniform
props: same data object, same attributes, nothing rebuilt or uploaded. Two
deck.gl 9.0.36 facts shaped this: an extension's `initializeState` (where the
attribute is registered) runs only when a layer is CREATED, so the layer id
carries a `~gate` suffix while a gate is live (`VIEWER._isCellLayerId` maps
picks from either id); and uniforms are written into `params.uniforms` in the
extension's `draw()`, which the layer then hands to `model.setUniforms()`.
With the panel shut, `_gateCellProps` returns null and both cell layers are
exactly as without gating — no suffix, no extension, no attribute.

**The verdict.** For a reference type T: precision = gated cells called T /
gated cells; recall = gated cells of T / all cells of T; Cohen's κ for
"in the gate" against "is T" over the eligible cells (NaN — shown as "—" — when
chance agreement is total). The automatic T is the largest term p·ln(p/q) of the
gate's divergence from the sample (p = T's share of the gate, q = its share of
all cells; enriched types with ≥ 10 cells only). The raw ratio p/q is not used:
it would let a type making up a small share of the gate beat one making up much
of it at a nearly equal ratio. Any statistic resting on fewer than 30 cells is
dimmed.

**Layout: no scroll, little text.** At the panel's default size (380 px wide,
`--analysis-panel-max-height` tall) the plot, the one-line verdict
(`12,416 · 5.3% · B cell 31% · recall 14% · κ 0.13`) and the top six types
are on screen together in a 1280×800 window with nothing scrolled: one row per
axis, one mode row, a plot capped at 240 px, one bounds row, and the per-group
breakdown collapsed (`<details>`, drawn only while open). Denominators, the
off-scale counts and what a column means live in ≤ 8-word tooltips, not in the
panel.

**Hierarchy.** While the Cell types tab paints a coarser level of its
hierarchy (`hierarchy.js`; the tab's `_hierarchy` model and `_colorBy()`), the
breakdown and the verdict's reference are that level's groups:
`GATING_MATH.regroup` sums the per-leaf counts through the level's parents map
(nothing per cell). A type pinned at one level is ignored at another. Every
repaint asks `cellLayerProps`, which notices a level change and redraws the
readouts on the next frame.

**Atlases.** Above `SAMPLE_OVER` (1M) composed cells, a drag frame counts a
uniform sample: the first 400k/N of every section's rows, which is a uniform
sample because shard rows are a seeded permutation (see "Atlas datasets").
Counts are scaled to the composition and marked `≈`, shares are the sample's
own, and a `sample 14%` badge says so. Release counts every cell drawn, and below
Full Detail a second badge (`ATLAS.sampleText()`, "50% sample") says those are a
sample of the shown sections. The density plot is always baked from every cell drawn. A
recomposition keeps the panel open and reloads both channels for the new
index space (`GATING.onCompositionChanged`, called from `ATLAS.recompose`).

**Not covered.** The UMAP inset, the minimap and the segmentation-boundary
tiles draw from the CPU colour buffer and do not show the gate; the Expression
Landscape and the `boundaries.bin` polygons have no layer that takes it
(the panel still counts). A non-atlas dataset is always counted exactly — its
rows are in spatial order, so a prefix is not a sample — which over several
million cells costs more than a frame.
## Depth replay — watching evidence accumulate

`frontend/js/depthReplay.js` (panel + thinning), `replayPlayer.js` (play /
speed / scrub), `frontend/css/replays.css`; the cut itself lives in
`transcripts.js`. A floating panel from the Transcripts tab plays the
sequencing depth from 1% to 100% (201 log-spaced steps): the canvas draws only
the molecules a run that deep would have detected, and four sparklines per
picked gene show when the readouts stop changing. Every frame is a true state;
nothing is interpolated.

**The cut.** `PVTranscripts.depth = p` keeps the first `ceil(p·n)` of each
gene's molecules in their seeded random order — a uniform, nested
p-subsample — then the QV floor applies (a per-1024-record table answers any
raw prefix). A pyramid tile at level L keeps `min(1, p·4^L)`. The cut is read
in the glow extension's `draw()`, like the zoom, so a depth change is a deck
redraw, never `VIEWER.repaint()`. Both cuts are prefixes of one order, so the
screen draws the shorter: `drawn(p, zoom) = n · min(p, f(zoom))` — what the
viewer would draw for a dataset sequenced p times as deep. Past f the panel
shows a "screen full" badge (zoom in).

**The curves: nested binomial thinning.** Every count unit j of cell i gets a
fixed rank `u = mix32(mix32(seed(gene) ^ mix32(i + φ)) + (j + 1)·C) / 2^32`
(gene by name, one constant seed) and is kept while `u < p`: kept is
Binomial(count, p), monotone and nested in p, `E[kept] = p·count` — the
binomial limit of the hypergeometric thinning a molecule prefix applies to a
cell. One pass bins every unit by the first grid depth that keeps it; prefix
sums give, exactly at every depth: cells detecting the gene, kept counts per
detecting cell, the Pearson r of `log1p(kept)` against `log1p(count)` over all
cells, and genes detected per cell. `u16` matrices only (a badge says so for
`f32`). Optional **Paint cells**: one gene's kept count per cell on a fixed
full-depth scale, one repaint per frame, only while the replay owns the paint.

**Layout.** 360 px wide, ~410 px tall with three genes: the player, the four
sparklines with their playhead and the per-gene numbers share one screenful
at 1280×800. Past four genes the table collapses behind a toggle; state is a
short badge with a tooltip.

**Saying what each part is.** Every chart's x axis carries its title,
*Depth*, under the 1% · 10% · 100% ticks, and the player shows its label,
*Depth*, over the percentage it reads out. A 12 px **?** before each chart
title opens one sentence on what that chart shows (`CHARTS[].help`): one note
at a time, laid over its row of charts so nothing below it moves, kept across
a re-render of the charts, and closed by the note itself, the same **?** or
Escape (which goes no further than the panel).

The curves are computed once per gene and cached. A depth step costs one deck
redraw and no repaint, except while Paint cells is on (one repaint).

### Atlas section switches

Every section switch (a strip click, `[` / `]`, Single, All) relies on three
things:

- **One repaint per recomposition.** `recompose` holds repaints
  (`VIEWER.holdRepaints()` … `releaseRepaints()`); `VIEWER._lastColors` is an
  accessor that settles an owed repaint when read, so no reader sees stale
  colours.
- **Shared in-flight shard loads.** A composition that needs a shard a
  superseded one is still fetching waits for that fetch; the rows stay cached.
- **A bounded shard cache.** LRU at `SHARD_CACHE_ROWS` (4 M rows); the
  composition on screen is never evicted.

## The Export workspace — folders, items, one file

Export is a FOLDER someone packs over a session and writes once. The
toolbar's folder button (`#btn-data-export`, `frontend/js/dataexport.js`)
names the active folder and counts its items (the counter bumps on every
item added); it opens the **Export workspace** (`frontend/js/exportSheet.js`,
`frontend/css/export.css`). The workspace is a MODE, not a side sheet: it
takes the whole window, header included, behind its own accent bar — an
Export badge, the views of the folder (*Items* · *AnnData file*, plus a
written file when one is picked) and a large *Back to the
viewer* (Esc). Left: the folders with their counters and the files written
so far. *Items*: the list (thumbnail, title, kind, time taken, cells; drag
to reorder) and an inspector — a four-step guide while nothing is selected
(collect, go back, see where it lands, save it), else the picture (for a
plot that froze only tables, named *Table*: its first rows),
Open, *Compare with…* for a selection (Region comparison against another
kept selection or the cells selected on screen: `_compareMenu` reads both
frozen 1/0 columns and calls `COMPARE._restoreRegions`), Remove and the
facts. Footer: the expression-matrix switch, *Save .h5ad* and the status
line, which shows a save's progress. Nothing is downloaded: the files are
written into the dataset's `exports/` folder, and the footer then says which
files and the folder they are in (`last_export` on the folder: `h5ad`,
`file`, `dir`). Every "+" can open the workspace on
the new item (preference `openOnAdd`).

```
backend/export_folders.py      the store: datasets/<name>/exports/folders.json
        │                      (shape-validated, versioned, atomic) and the
        │                      assets under exports/assets/<id>.<ext>
frontend/js/exportFolders.js   EXPORT_FOLDERS, the DOM-free model: folders,
        │                      items, settings; one debounced save per burst,
        │                      409 → reload + "conflict"
frontend/js/exportAdd.js       EXPORT_ADD, the "+" button and the freezer:
        │                      per-cell columns → typed-array assets (category
        │                      codes re-encoded so "code ≥ n_categories" is
        │                      missing for every provider; categories in the
        │                      order they occur, or the column's own order
        │                      with `keepOrder`), tables and geometry
        │                      → JSON, pictures → one full-size PNG
frontend/js/exportFrame.js     EXPORT_FRAME: the edit mode — reopening an item
        │                      puts the app back into its state, a mode bar
        │                      over the toolbar, everything but the live zones
        │                      greyed and inert; Save changes re-freezes it
        │                      (one restorer per module)
frontend/js/exportSheet.js     the workspace: folders · Items (list +
        │                      inspector) · AnnData file (wired) · Save
backend/export_build.py        the writer: one folder → <folder>.zip with the
                               .h5ad, figures/, manifest.json,
                               pointillviz_schema.json, README.txt
```

**An item is frozen on the way in.** `{ kind, title, recipe, payload,
assets, meta, status }` — `kind` is view · selection · result · plot ·
figure · document; `payload` describes every asset (name, dtype, length,
categories) and that is what the writer reads; `recipe` is the state to
restore (camera and colouring, a contour, a gene list, a plot's
parameters) and is what makes an item reopenable — an item without one is
"frozen": exportable, not reopenable. Nothing
is ever recomputed for an export; a module that computes anew only makes its
kept items read **stale** (`EXPORT_ADD.sync` compares each button's current
key with the items of that provider).

**The folder's settings are not items.** *Cells* (All · Visible now — frozen
the moment it is chosen, as two assets: the indices and each cell's alpha ·
a selection in this folder), *Columns* (the dataset's own columns, by the
registry's names), *Save as*, the expression-matrix switch. They stand in the
folder's header, above the list; items in the list are things one collected.

**The file view shows the file before it exists, wired to the items.** The
*AnnData file* view (also opened by the Columns chip) is a board: on the left
one card per item with what it adds, on the right the file as a tree, and a
green wire (SVG, `_wire`) from each card to every row it lands in — obs
columns, uns tables, figures — redrawn on scroll, resize and when a preview
opens; hovering either end lights that item's wires and rows, and rows an
item adds are tinted green.
It renders `export_build.plan` — the writer's own functions run without
writing: `adata · n cells × n genes · from the original file`, then `obs`
(every column in the order the file will carry, with its dtype, the first
values — a dataset column's from the registry's `format()`, a frozen
column's from the `sample` EXPORT_ADD took when it froze it — and the item
it comes from), `obsm`, `var`, `uns`, `X`, `figures/`. In each part the
dataset's own entries fold into one *Original data and metadata* row,
standing where the first of them stands; *View* lays them out one per row.
What the folder adds stays in sight, in the file's order, and ▲▼ moves a
column past the folded row as one block. The view of a written file
(`exportFileBrowser.js`) folds the same way, with `pv_` naming what the
export added. Tick to include,
drag or ▲▼ to order, click a `pv_` name to rename; the folder keeps
`columns = { excluded, renames, order, excluded_var, order_var, excluded_obsm }`
and the writer honours exactly that. The same ticks work for the other parts
of the file that are lists of independent entries: `var` columns (tick, ▲▼ or
drag to order; the gene names are never touched) and `obsm` matrices (tick).
`X`, `layers` and `uns` stay whole: a matrix has no independent columns to
choose from, and an item's own tables belong to the item. Default names never collide: a second lasso is `in_lasso_2` from the
moment it is added (`EXPORT_ADD._freeColumnName`, the title reads
"Lasso 2 · …"), and the plan and the writer number a default name the dataset
or an earlier item already uses (`planned_item_columns(folder, taken)`,
`auto`). Only names the user chose are left alone: two renames onto one name
are a problem in the plan, shown red, and disable Export.

**The writer builds from the original `.h5ad`** (`meta.provenance.source_h5ad`,
sliced to the scope so X, var, layers and the original uns come along) and
falls back to the converted binaries (cells.bin, gene_counts.bin, the
embeddings: every column the viewer shows and the matrix, but no var
metadata) when that file is gone — the manifest and the sheet's status say
which. The folder's columns land in `obs` under `pv_` (collisions suffixed
and noted), every selection as a 1/0 column plus `pv_region` when the
selections do not overlap, `pv_opacity` for a frozen Visible scope; result
tables and geometry go to `uns`; every picture to `figures/`;
`uns["pointillviz"]` mirrors the manifest. One build per dataset runs on a
thread (`POST …/exports/build`, polled, cancellable, estimated beforehand).
The build's answer names the files and their folder
(`file`, `h5ad`, `dir`). The registry's CSV bundle (`exportRegistry.js`) is
made in the page and saved beside the bundles through
`POST …/exports/save?name=<file>.zip` (`export_folders.save_file`: a bare
name, never over an existing file, written whole and renamed into place);
the folder's menu offers it.

**The edit mode (`exportFrame.js`).** Opening an item puts the app back into
the state it was taken from and turns the app into an edit mode that cannot be
mistaken for normal use. A mode bar (`.xf-mode`) lies over the toolbar, edge
to edge: an Editing badge, the item's thumbnail, title and folder, one line on
what to do, and three large exits — *Discard* (Esc), *Save as new*, *Save
changes*; a selection also gets *Draw a new lasso* there, since the toolbar's
lasso lies under the bar. Then FOCUS: each kind names its live zones
(`_liveZones`: a view → stage + sidebar; a selection → stage + region panel,
+ sidebar for a slab; a plot → the panel its "+" lives in, plus the stage when
the plot is drawn there; the panel modules → sidebar + stage + their panel).
`_focus` walks down from `<body>` and greys (`.xf-dim`) and makes `inert`
every branch that holds no live zone; the live zones keep their colour and
get the accent edge (`.xf-live`). Menus, toasts and dropdowns opened later
are left alone. It is a visit: leaving — whichever way — wakes everything,
puts back what was on screen before Open (tab, camera, colouring, hidden
categories, transcripts, the module's own state) and, when the visit started
in the workspace, reopens the workspace on the item (or on the new item after
Save as new).

**Design: a figure canvas for the folder's pictures.** The sheet's Design
button opens a full-window workspace (`frontend/js/reportWorkspace.js`, mode
classes `#viewer-body.pv-report-mode` / `body.pv-report-mode`) hosting the
canvas (`frontend/js/reportDesigner.js`): the folder's pictures on the left
(views with their colour key and scale, plot pictures, figures), the page in
the middle, the inspector on the right (the page, or what is selected).
- The model is `frontend/js/designModel.js`: a page in millimetres (journal
  column widths, A4, Letter, a slide; height that follows the content) and
  its elements. A picture carries its parts — panel letter (reading order),
  title, colour key (gene names in italics, long type lists cut to the most
  abundant), scale bar (a round length recomputed from the view's CSS px per
  unit whenever the picture is resized or cropped) — anchored to it and
  dragged as `<id>/<part>`. A picture with `insetOf` is a zoom of another one,
  drawn on it as a region box joined by two lines. Text and shapes (arrow,
  line, box, ellipse) complete it. Snapping, align/distribute, same size or
  scale, and a grid live in the model; every change is one undo step.
- `frontend/js/designDraw.js` turns a design into one display list, drawn on
  screen and into the PNG (`toCanvas`), and written as SVG (`toSVG`) and PDF
  (`toPDF`, jsPDF, Helvetica; text a standard PDF font cannot write is set as
  a picture). It also removes a view's ground (colour to alpha) and finds the
  margin Trim cuts.
- Save keeps the figure in the folder as a `figure` item — its PNG, the SVG as
  its vector, and the design as `recipe: {module: "design", design}` (Edit
  design in the sheet opens it again) — and writes the chosen PNG, PDF and SVG
  into the dataset's exports/ folder through `POST …/exports/save`, the footer
  saying what was saved where. A draft lives in this browser's localStorage
  until it is saved.

**Every plot has the same "+" (`EXPORT_ADD.plot(hostEl, spec)`).** A module
hands over one object: `key()` (null while the plot has nothing to freeze;
otherwise the settings of the moment, so the same settings read as "in the
folder" and a change marks the kept item stale), `title()`, `data()` (the
numbers it draws — `tables`, `columns`, `objects` or a registry `provider`),
`picture()` (a canvas → PNG; an SVG → vector *and* PNG; a DOM block → through
DOMCAPTURE; `"stage"` → the main canvas), `params()` (the parameters shown in
the item), `state()` and `restore(state)`. The button lands in the panel's
`.pv-panel-actions` / `[data-pv-plot-actions]` slot (or `spec.slot`), else as
a corner on the plot. The item carries `recipe = {module:"plot", plot, tab,
state}`; the frame's `plot` restorer goes to the tab and calls the module's
`restore` with the state, so Open brings the plot back under the settings of
that moment in the normal view; Done re-freezes through `specFor`. **Open is
a visit.** Before restoring, the frame remembers what the app shows (the
tab, camera and colouring, and the module's own state through the
restorer's `before()` — for a plot, `spec.state()` when its "+" would have
been enabled); Done, Keep both and Discard all put that back (`after()`,
for a plot `restorePlot(…, {quiet:true})`, or the module's `leave()` when
nothing was showing before — the comparison window, violin, gate, lens,
gradient, section series, gallery and a tool panel close again). Open also
scrolls the plot's block into view and flashes it and its controls
(`EXPORT_ADD.flash`, `.pv-flash` / `.pv-flash-ctl`).

**Selections other than the lasso.** The region panel's "+" covers lasso,
slab, 3D volume and lens (a lens selection is titled "Lens", column
`in_lens`). Everything else that is a set of cells has its own "+" made with
`EXPORT_ADD.cellsButton(host, {id, source, key, cells, extra})`, which builds
`selectionSpec(cells, source, extra)` (`extra`: via, label, sourceKey, origin,
tables, objects): the cells inside a gate (`GATING._gatedCells`, the same
`contains()` the count uses), the cells of the shown categories of a legend,
the selected community, region A and region B (compare header), and the
classes shown in Spatial patterns. Each has its own provider
(`selection.<source>`) so adding one never marks the lasso item stale. A
selection of the region on screen also freezes the region summary (cell-type
composition, top genes, sections) as tables when it belongs to those cells.

**What a view or selection keeps besides camera and colouring.** The hidden
categories (`recipe.hidden`, per categorical legend, through
`_exportSetVisible` on the legend; `_catMods()` finds the legends, including
the one a Types/Niches wrapper holds) and the transcript molecules on show
(`recipe.transcripts`: genes, show-all, style, depth). Open puts both back and
leaving the visit restores what was there before; items without the field
leave both untouched. Gene views keep the hidden categories in
their state too.

**Cold Open (after a page reload).** Items outlive the page, but a plot only
registers its "+" hook (`EXPORT_ADD.plot`) when its panel draws, so right
after a reload most plots are absent and Open would have nothing to restore
into. `EXPORT_ADD.opener(id, fn,
{tab, window})` says how to make a plot appear from an item's own state;
`EXPORT_ADD.ensurePlot` activates the tab, runs the opener and waits for the
hook, and `restorePlot` then puts the settings back as usual. An id falls
back to its prefix before the first colon (`plugin:<tool>:<kind>`,
`pathways.gallery:<id>`). All openers live in `frontend/js/exportOpeners.js`
because `exportAdd.js` loads after the modules. Things an opener has to do
itself because only a tab open normally does them: load the Tool-Store list
(`PLUGINS._loadInstalled`), collect the section "Analyze by" fields
(`SECTIONS._rebuildDescriptors`), rebuild the section plane from the saved
plane vectors.

**A plot is edited where it lives.** A plot item opens in the edit mode like
every other item, with no extra window: its tab or tool comes up, the plot's
own panel is the live zone, the rest sleeps. `exportParams.js` holds
`canOpen` / `fieldsOf` (the labels the inspector lists saved parameters
under) and an `open()` that forwards to `EXPORT_FRAME.open`.
`embedDockablePanel()` serves anything that wants to move a docked panel
through its own dock controller.

The item preview lists the saved parameters ("Saved with this plot · Open to
change"), under the fields' labels where the plot has `fields()` (`param`
maps a field onto the `params()` key when the names differ), or the raw
parameter key otherwise. A plot item is never marked stale — it carries
its own settings — only its "+" reads filled or hollow.

Wired to the "+" and the edit mode:
colocalization, niche enrichment, cell-type distribution, differential
expression, marker dot plot, alluvial, ridgeline, violin, ligand–receptor,
the dendrogram, the comparison window (every panel and the volcano), the
gate, the embedding overview, the section charts, the pathway gallery cards,
multi-omics (coupling, states and lead–lag in the result panel, whose one
"+" follows the analysis shown; side-by-side maps), image channel levels,
the lens, the spatial gene patterns with the selected gene's annotation match
and similar spatial genes (each a table, its "+" in its heading), the gene
views of the Genes tab (Raw, Density and Multi-RGB: each shown gene's per-cell
expression as an obs column, the stage as the picture; gene, colormap, values
scale and smoothing radius come back), the slab, depth from surface (each
cell's depth as an obs column), the expression landscape and the distance
gradient (line, curve or polygon: the binned table plus each cell's position
— fraction and distance from A in the band, or signed distance to the
polygon). Tool-Store tools get it with no work of their own:
`PLUGINS._mountExportButtons` puts a "+" on every kind a run returned
(cells → an obs column with the map; labels → a category obs column with the
map; vectors, series, matrix, radar, chord → tables with the chart; a table
as is, with no picture) and keeps the run's values and, when
small, its result in the recipe, so Open reopens the tool as it was without
a second run.

## Capture and Export — a kept view is pixels, a figure is a layout

One camera button, offered as the Image and Lasso buttons offer theirs (an
anchored menu, `VIEWER.HEADER_MENUS`): **Capture view** keeps the view on
screen in memory AND puts it into the active export folder as a view item,
**Open export** opens the Export sheet, **Figure from kept views…** opens the
dialog where one view is saved or several are set out as the panels of a
figure. The sheet composes figures from its own view items the same way
(`EXPORT_SHEET._composeFigure`, Cmd/Ctrl-click to gather views → "Combine
into a figure").

```
frontend/js/screenshot.js      the canvas capture (1× instant, 2–8× re-rendered),
        │                      the dialog's form, and the ONE-VIEW-ON-SCREEN
        │                      export: SCREENSHOT._run
frontend/js/captures.js        PVCaptures: the kept views, the camera menu, the
        │                      dialog's two panes (views · preview), and the
        │                      export of anything that is not "the view on
        │                      screen" — PVCaptures.run
frontend/js/captureFigure.js   PVFigure: layout + drawing of N views, pure
        │                      (no DOM, no VIEWER): the preview and the file
        │                      are the same call at two sizes
frontend/js/exportpanel.js     EXPORTPANEL: the legend panel and the scale bar,
                               shared by a screenshot and a figure
```

**A kept view is pixels, not a recipe.** `{ blob (PNG), thumb, cssW, cssH,
pxW, pxH, bg, legend, scale, title, dataset }` — the composited canvas exactly
as `_captureToCanvas(1)` returns it, plus what is needed to annotate it later
without the viewer: its legend descriptor as plain data, and its scale as CSS
px per data unit. Re-rendering a stored *state* would allow any resolution,
but restoring a state faithfully (paint, filters, slabs, image levels,
transcripts, a dataset that is no longer open) is exactly what cannot be
guaranteed; the pixels were on screen. The price is stated in the UI rather
than hidden: a figure's Resolution stops at `L.maxFactor`, the factor past
which the sharpest view would be enlarged, and offers it as `Max`.

**One view is laid out bare**, at a screenshot's geometry (image, legend
panel at its right, scale bar over its lower-left), so a kept view saved
alone is pixel for pixel the screenshot it would have been. **Several share
a grid `PVFigure.FIG_W` logical px wide whatever the number of columns.**
Type, scale bars and the legend are authored against that width, so a
twelve-panel figure and a two-panel one carry the same lettering once both
are set to a page; sizing them against each panel's own pixels would shrink
every label with every column. Cells take the first view's shape; another
shape is fitted inside, on its own ground, never stretched.

**Each distinct legend is drawn once**, in a rail at the right, tagged with
the panels it belongs to (`CELL TYPES  a, d` · `GENE  Sox2  b, c`). Two
legends are the same when a reader could not tell them apart
(`PVFigure.legendKey`). For that to be true of colour bars they have to say
what they encode, so `SCREENSHOT._bar` builds a bar from
`VIEWER.paintValues()` — the tag every one-number-per-cell paint already
carries for the Lens: the gene's own name (in its own case: `Sox2` is not
`SOX2`), its real limits, `log` when the scale is, and the ramp the cells are
actually drawn in. A single screenshot gets the same bar.

**A scale bar per panel** is the bar a screenshot of that view would carry:
`PVFigure.scaleFor` is `EXPORTPANEL.scaleModel`'s arithmetic on the stored px
per unit, at the size the panel is drawn.

Kept views are in-memory only (PNG blobs, not canvases: a canvas costs four
bytes a pixel for as long as it lives), capped at `PVCaptures.MAX`, and
outlive the dataset they were taken in. Titles nobody typed are derived — the
colouring, plus the specimen once the views on hand come from more than one.

## Design system

- **Fonts.** JetBrains Mono (display — every title, uppercase at
  --tracking-eye — and code/eyebrow text), DM Sans (body /
  UI labels), JetBrains Mono (data / mono labels), Material Symbols
  Outlined (icons). Load all four via Google Fonts in `index.html`.
- **Tokens.** Dark theme defaults; `body.theme-light` overrides every
  surface / text / border var to a cream-paper palette. No hard-coded
  colors in components — always reference a CSS variable.
- **Atmosphere.** Home view layers corner registration brackets, fine
  grain, vignette, drifting meridians, scan beam, and a particle
  constellation canvas that gathers toward the cursor. `viewer-view`
  has none — deck.gl owns the canvas.
- **Motion.** `--transition: 0.2s cubic-bezier(0.4, 0, 0.2, 1)` for
  micro-interactions; `--spring: 0.46s cubic-bezier(0.22, 1, 0.36, 1)`
  for plate hover, modal entrance, scanline sweep.

---

## deck.gl notes — 3D

- **Layer:** `ScatterplotLayer` for both 2D and 3D (`ScatterplotLayer`
  accepts 3-component positions under `OrbitView`), with binary attributes
  (`{value: Float32Array, size: 3}`). `PointCloudLayer` renders blank without
  explicit lighting setup.
- **View:** `OrbitView` + `OrbitController({orbitAxis: 'Z'})`. Center data
  at origin; normalize extent so default zoom is sane.
- **Z-slab:** applied CPU-side (alpha=0 outside the range, rebuilt on slider
  update). `DataFilterExtension` is broken in deck.gl 9 — it emits a luma
  warning about `filter_categoryBitMask undefined` and refuses to draw.
- **Color attributes for ScatterplotLayer:** must use `getFillColor` (NOT
  `getColor` — that's PointCloudLayer's name); and Uint8Array color
  attributes must be passed with `normalized: true` so the shader
  divides by 255. Missing either of these silently renders cells black or
  white.
- **Lasso in 3D:** SVG polyline overlay during drag; on release, iterate
  cells and call `viewport.project([x,y,z]) → [px, py, depth]` then do
  classic 2D point-in-polygon. Cull by Z-slab first.
- **Screenshots:** `Deck({glOptions: {preserveDrawingBuffer: true}})` then
  `deck.canvas.toDataURL('image/png')`.
- **Picking caveat:** for small `pointSize`, hover hit-test misses. A common
  trick is a `LayerExtension` that temporarily increases `pointSize` during
  the picking pass.
