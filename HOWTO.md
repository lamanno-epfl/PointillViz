# PointillViz — End-user guide

A step-by-step walkthrough for someone who has never touched this project.

## Prerequisites

- [pixi](https://pixi.sh), which installs PointillViz's environment and the
  environments of the community tools you install. (Without pixi, any Python
  3.10 or newer with `numpy`, `scipy`, `pandas`, `anndata` and `h5py` runs
  the server through `./serve.sh`; tools then run in that Python only.)
- (Optional, for the Assistant) `pip install claude-agent-sdk` and one
  `claude auth login`. Your own Claude account — no API key. See
  [ASSISTANT.md](ASSISTANT.md).

## 1. Start the server

```bash
cd PointillViz                   # the folder you cloned
pixi install                     # once: PointillViz's environment, from pixi.lock
pixi run serve                   # default: http://localhost:8090
pixi run serve 8123              # custom port
```

`pixi run serve` launches `python -m backend.serve` in PointillViz's own
environment. Leave it running in a terminal. Without pixi, `./serve.sh` (or
`./serve.sh 8123`) does the same with whichever `python3` is on your `PATH`.

Open `http://localhost:8090` in any modern browser (Chrome/Firefox/Edge).

> Running on a remote machine or in a dev container? `localhost` in your own
> browser is *your* machine. Forward the port first — in VS Code, the **PORTS**
> panel → *Forward a Port* → the port you launched on — then open the URL in
> that row's **Local Address** column. A forward can only be added once
> something is actually listening.

To restrict imports to one folder, set `POINTILLVIZ_ROOT` when starting PointillViz.

```bash
POINTILLVIZ_ROOT=/project pixi run serve
```

The in-page file browsers start in that folder and **Up** stops there.
Typed paths must stay inside it. Atlas scans skip links that lead outside.
Without `POINTILLVIZ_ROOT`, the in-page browsers start in the home folder
and you can import any file the server account can read.

### The home page

Every dataset appears in the **Showcase**: a ring of specimen cards with the
selected one enlarged in the middle and two shrinking neighbours on each side.
Move through it with the chevrons, the ← / → keys, a horizontal trackpad flick,
or the tick rail underneath. Clicking a neighbour brings it to the centre;
clicking the centre card opens it.

The right half is the selected specimen under a scanning beam — cells light up
in their own cell-type colours as it passes and fade behind it — with its title,
provenance and counts below, and **Enter specimen** to open it.

**Grid** and **Table** are in the toolbar too. Grid lays every match out
as cards; Table is the full manifest and takes the whole width. Search, sort and
the filter chips (2D / 3D / non-spatial / Atlas) apply to all three.

### Example Datasets

**Example Datasets**, beside Import, opens six ready-made datasets in four
groups: 2D, 3D, Multi-section (Atlas) and Multimodal. Each card shows the
species, tissue, technology, number of cells and features, the layers it has,
and the size of its archive.

**Download** fetches the archive from the PointillViz record on Zenodo. The card
shows how much has arrived, the percent and the speed, then the check, the
unpacking and the conversion. When the conversion starts, the convert page
opens with the same Wires board as an import, and ends with **Choose view**.
The download continues if you leave the page. A finished example's card says
**Open**, and the dataset is on Home with the others. If a download fails, the
card shows why and offers **Retry**.

## 2. Add a dataset

The home page starts empty. Press **Import** at the top of the page, or open one
of the **Example Datasets**.

### Step 1 — Import

**Browse** is the first way in: **Choose files** opens your computer's own file dialog.
Choose one or more `.h5ad` files and they are read where they are, so nothing is copied
and their size has no limit. **Choose a .zarr store** opens the folder dialog for a
SpatialData store, which is a folder on disk: see [A SpatialData store](#a-spatialdata-store).
If the native dialog is unavailable or `POINTILLVIZ_ROOT` is set, both buttons
open the in-page browser. Navigate to a folder, select files and press **Open**.
The up arrow takes you to the parent folder.

The switch above the tray offers two more options. **Path** accepts one file path per line or
a SpatialData `.zarr` store. **Multiple sections (Atlas view)** imports a directory or a single
file containing several sections as an atlas. Selecting several files opens a grouping view,
where a dataset can take several sections. **Continue** goes
on to the mapping.

### Step 2 — Map fields

One screen, one tile per tab, each drawn from your own file: the sample's dots, the
categories' colours, real histograms. The wizard guesses sensible defaults, so a typical
file needs nothing but **Convert**. To change something, click the tile's value: it opens a
searchable list of what fits. A `?` explains any field, the **+** chips under the tiles add
the optional fields, and **Your file** lists everything the file holds and what uses it.

**Tiles | Wires**, on the strip at the top, switches to a second view of the same mapping, and
the choice is remembered. Your file stands on the left, PointillViz's tabs on the right, with one
wire for each assignment. Drag from a port to a port, or click one and then the other, or use the
keyboard: Enter on a port, the arrow keys, Enter. Click a wire to take it out. A tab's name opens
the same list or sheet as its tile, an entry's name previews its data under the row, and a **+**
adds an optional field. Everything below can be set from either view.

| Section | What you pick |
|---------|---------------|
| **Title** | Free-form display text, on the **Home card** tile. It starts as the path's last part, without `.h5ad` or `.zarr`; an atlas starts from its folder's name. The folder under `datasets/` is named after the file. |
| **Space · mode** | `2D` / `3D` / `non-spatial`. Wizard auto-detects from `obsm` keys named `spatial` / `coord`. |
| **Space · obsm key** | Which `obsm[…]` matrix holds the coordinates. |
| **Space · pixel size** | Optional, beside Units in the Space tile: how many µm one unit of the file's coordinates is. Every layer is placed in the file's coordinates as usual, so a layer's own **Scale** stays relative to them; the whole world is then multiplied by it: the cells (x, y, z), tissue images, polygons, boundaries, image files, label masks and transcripts, so they stay aligned. Units read µm, the scale bar too. Embeddings are not scaled. |
| **Cells · Cell types** | The categorical `obs` column to color cells by. Wizard prefers `cluster` / `cell_type` / `predicted_cell_type`. |
| **Cells · Cell Type Hierarchy** | Optional. Add up to 4 coarser columns that group the cell types (`class`, `subclass`, …; 5 levels at most, the cell-type column being the finest): each candidate is a **+** chip under **Add a level**, and an added one joins the **Levels** ladder, sorted coarse → fine by its number of categories, above the cell-type column; its **×** takes it out. The one rule: every category must belong to exactly one category of the level above it. Each step of the ladder lights up when it nests (a diamond marks the one that does not), the **Preview** under it draws the tree as a dendrogram with the levels named (point at a group or a type to name it), and the tile shows the same tree, small; what breaks a hierarchy is said under the sheet, and a hierarchy that fails is simply ignored on import. The exception is a category under more than one parent, such as an `Unspecified` subtype under several types: the verdict says which ones and offers **Split by** the parent (the default: one category per parent, `Unspecified - enterocyte`) or **Drop these cells**, with how many cells that leaves out and which coarser categories it empties. A ticked level's colour column (e.g. `class_color`) is paired automatically when one exists. |
| **Cells · Niche levels** | Optional, the same for niches: add 2–5 niche columns that are nested resolutions of one niche map (`niche_coarse` › `niche_fine`); the finest is the leaf of the tree. Each added column is also imported as a niche. |
| **Cells · Section** | Optional categorical that splits cells into per-section sub-panels. |
| **Cells · Categories** | Any other categorical columns. Each becomes selectable inside the **Cats** tab in the viewer. |
| **Cells · Overlays** | Numeric columns (mapped to a Viridis colormap). |
| **Genes · enable** | Whether to write `gene_counts.bin` (skip for huge datasets you don't need gene queries on). |
| **Genes · source** | `.X` / `.raw.X` / `layers/<name>`. Auto-prefers a `raw_counts` layer if `.X` looks normalized. |
| **Genes · value dtype** | `auto` / `u16` (integer counts) / `f32` (normalized). Auto-picks `u16` when the matrix is integer. `u16` is kept only if it holds every value exactly (whole numbers from 0 to 65,535): one gene with a fraction, a negative, a value above 65,535 or a NaN makes the whole matrix `f32`, and the import log names that gene in a WARN. Nothing is rounded or clipped. |
| **Genes · Values** | What the chosen matrix holds: raw counts, CP10K, CPM, log1p of either, log2(CP10K+1), log1p(counts), or scaled values (z-scores, residuals). Read off a sample of whole cells and marked *detected*, or *best guess* when no reading gives every cell the same total (a matrix normalised and then cut to a panel, or linear values such as protein intensities); read again when Source changes. Every statistic reads expression on one scale, log1p(CP10K), whatever the matrix holds, so this is what tells the app how to get there; nothing is normalised or logged twice. With scaled values the statistics are unavailable and say why. |
| **Genes · CP10K, log1p** | Optional, per cell, on the chosen source, for raw counts only (unavailable when Values says otherwise): counts per 10,000 first, then log1p; each works alone, over all sections of a multi-file import. A zero stays a zero and the matrix stays sparse, written as `f32`. Quality Control keeps reporting the true counts. The viewer never logs a value twice, and each legend says what it shows (`log1p CP10K(Epcam)`). Every statistic gives the numbers of an import without the option. Depth Replay needs counts, so it is off for such a dataset. |
| **Multi-dimensional** | Every numeric `obsm` matrix with 2 to 32,768 columns is offered; those with 4 to 2,048 start ticked, so a coordinate matrix or a huge one is not imported unasked (it would take cells × columns × 4 bytes). All of them live in the one **Obsm** tab, behind its matrix dropdown. Tick to include, optionally type comma-separated channel names, and tick **z-score per channel** to scale each channel. Left empty, the names come from the file when it has them (`uns['<key>_names']`, or a stain panel such as `uns['IFQUANT_stainpanel']`; the placeholder says which), else `ch_0`, `ch_1`, …. **Label in the viewer** is what the app calls the matrix; it starts as "Multi-dimensional" whatever the matrix is called, and if several would read the same, the later ones are shown with their key: `Multi-dimensional (key)`. |
| **Embedding** | Each 2-column `obsm` (UMAP / t-SNE) becomes an embedding tab. |
| **Multi-omics** | Shown when the file holds two or more feature matrices: `.X`, `.raw`, `layers/…` and every non-coordinate `obsm` (dense, sparse or a DataFrame). Tick each one that is a measurement, give it a name (it starts as the matrix's key), a type (RNA, Proteins, Chromatin, Metabolome, Histone Modification, or your own words) and, for Chromatin and Histone Modification, a mark (accessibility / active / repressive). The Multi-omics tab shows the type as you wrote it. Names, types and marks are pre-filled from `adata.uns['modalities']` when the file carries it; nothing becomes Proteins from its name alone. Two or more ticked rows unlock the **Multi-omics** tab. |
| **Image files (optional)** | A server path to an image: TIFF, OME-TIFF, OME-Zarr, PNG or JPEG. **Inspect** reads its size, channels and pixel size; attach as many as you need. **Scale** (cell coordinates per image pixel) and **Offset** place it over the cells, and a one-click scale is offered when the cells would not fit at 1. Images inside the `.h5ad` stay under **Tissue images**. |
| **Cell Boundaries (optional)** | The outline of each cell, in one field with three sources, each shown when it applies: polygons in your file, boundaries in your file, and a label mask by path. Tick what belongs to these cells, or attach a mask; the viewer draws them in 2D only. A label mask is a server path: one channel holding one whole number per cell, 0 for background, as a TIFF, OME-TIFF or OME-Zarr (an OME-Zarr with `labels/` gives one row per label image). PointillViz traces each label into an outline, in the same tiles as polygons from the `.h5ad`. **Inspect** reads a sample, refuses what is no label mask (colour, several channels, a yes/no mask, decimals, a stain), and proposes how labels **link** to cells: a column holding the label ids (from which it also fits **Scale** and **Offset**), each cell's position in the mask, or row order. **Check** judges your own values. One mask per **kind**: cell, nucleus, or any name. See [Cell Boundaries from label masks](#cell-boundaries-from-label-masks). |
| **Transcripts (optional)** | A table of detected molecules: a server path, or **Choose…** to pick it in your computer's file dialog, in one of three formats — `.parquet`, `.csv` or `.csv.gz`. **Inspect** reads the header and pre-selects the x / y / gene / QV / cell-id columns from Xenium, MERSCOPE and CosMx names. **Scale** multiplies the table's coordinates into the cells' space; when the extents disagree (e.g. a µm table over pixel cells) the inspector offers the ratio in one click. |
| **Provenance** | Organism / tissue / modality, on the **Home card** tile. They start empty on every file, whatever `adata.uns` holds, and any of them can stay empty. Shown on the dataset's plate and in the viewer header. |

Click **Convert**, always at the bottom right.

### Step 3 — Convert

Conversion runs server-side, whichever view the Map step was in. The page shows your file
wired to the tabs it feeds, with a clock, and ticks each tab when the reply arrives; the full
log is behind **Log**. A multi-file import has one row per dataset.

When done, click **Choose view**, or a dataset's own arrow after a multi-file import. Something
asked for and not built has no tick and no wire on to the tissue; its **?** says why. If it
fails, the message says why and **Back to mapping** returns with every field as you left it.

## 2b. Add an ATLAS (many harmonized sections at once)

Use this when you have a *cohort* — one `.h5ad` per section, all sharing a gene
panel and annotation vocabulary — rather than a single specimen. The sections can
also be SpatialData `.zarr` stores (one store per section, mixed with `.h5ad`
files or not), or the cells of ONE file that holds several sections, told apart
by an `.obs` column. The files stay on the server; nothing is uploaded through
the browser.

1. **Add dataset → Multiple sections (Atlas view)**.
2. Browse to the directory (or paste its absolute path) and press **Scan**.
   To import one file that holds several sections, choose its row in the list
   (a store is chosen the same way) before pressing **Scan**.
   The scan reads metadata only, and reports what harmonized:
   * how many sections, cells and *shared* genes;
   * per-cell annotations, with their level counts, and whether the levels were
     identical in every section or had to be **unioned** (a section missing one
     cluster is normal and handled);
   * **section metadata** — obs columns holding one value per file (condition,
     subject, genotype, batch…). These become the strip's grouping options and
     the Atlas tab's comparison groups;
   * columns skipped as identifiers (e.g. a per-cell `cell_id`).

   For one file, **Sections from** names the `.obs` column whose values are the
   sections — suggested by its name (`section…`, `slide…`, `sample…`,
   `library…`); choose another to scan again, or **None** to keep the file as one
   section. Each section is named by its value. Cells with no value in that
   column belong to no section, and the report counts them. A column with one
   value per section (a condition, a batch) is section metadata, exactly as
   with separate files.

   For stores, each one is a section read from its table. **Table** and
   **Coordinate system** appear when the stores hold more than one; a choice
   applies to every store. An atlas holds cells, genes and annotations: the
   stores' images, cell outlines and transcripts are not imported.
3. Choose the cell-type column, pick the annotations / numbers / section
   metadata / embeddings / matrices you want, then **Import atlas**. Each
   embedding and matrix (a protein panel, a latent space) is **Shared** — one
   fit over every section, such as a UMAP computed on all cells together — or
   **Per section**, fitted on each section alone; the label on its chip
   switches between the two.
   One file split into sections starts at Shared, a folder of files at Per
   section. **Expression from** picks X or a layer; a layer of counts is
   chosen when X holds normalised values. Conversion runs as a
   background job, on the **Convert** step a single file's conversion uses:
   wires run from the file's entries to the tabs they feed, with the sections'
   tissue at the end, the job's progress below, and a tick on each tab once the
   atlas is written. **Back to mapping** returns to the report.
   On the **Cell types** tile, **Cell Type Hierarchy** takes up to 4 coarser annotations,
   exactly as in the wizard; the nesting is checked across *every* section, so
   one file that breaks it is named in the verdict, and a category under more
   than one parent is split by parent or has its cells dropped, as chosen there.
   **Tiles | Wires**, above the report, shows the same choices as a board, as in the
   single-file wizard and with the same remembered choice.
4. **Choose view →** on the Convert step (or **Open atlas →** on the report), or find
   it on the home grid.

CLI equivalent:

```bash
python -m backend.atlas scan /path/to/sections --out report.json
python -m backend.atlas scan /path/to/cohort.h5ad --split section --out report.json
# author a schema (see the wizard's output)
python -m backend.atlas build --schema schema.json --workers 13
```

### Browsing an atlas

Pick **TISSUE** (the right half of the view chooser) to open the atlas on your
last selection — the first section the first time; the strip's **All** button
then composes the whole cohort.

A **section strip** docks under the canvas:

| action | result |
|---|---|
| click a tile | show only that section |
| Ctrl/⌘-click a tile | add it to / remove it from the view |
| hover a tile | that section brightens on the canvas |
| `[` / `]` | step to the previous / next section |
| click a group header | show every section in that group |
| **Group** | order and colour-code tiles by a section covariate |
| **Columns** | how many sections per row in the montage |
| **Detail** | level of detail (see below) |
| **All** / **Single** | show everything / collapse to one section |
| the ⌄ button | collapse the strip |

Selected sections are laid out into a grid *live* — adding or removing one
re-flows the montage. Because the cohort is harmonized, every other tab (Types,
Genes, Cats, Stats, lasso, …) operates across all of the shown sections at once,
with one shared colour scale.

**Selecting several sections.** A plain click isolates one section. To build up
a set, either hold Ctrl/⌘ while clicking, or press **Multi** in the strip header
— while it is lit, every click adds or removes a section and each tile carries a
checkbox. **Shift-click** takes the whole range between the last section you
clicked and this one. Rapid clicks are batched: the montage reloads once, when
you stop clicking, not once per click.

**Colour by condition.** Every section covariate you imported also appears in
the **Cats** tab as a per-cell annotation, so you can colour the montage by
condition, batch or genotype. That is the quickest way to see whether a cluster
is real biology or a batch effect.

**UMAP and matrices.** A **Shared** embedding or matrix is shown for any
selection: the **Embed** tab, the docked UMAP inset and the **Obsm** tab draw it
over every section shown, and a UMAP stays on screen as sections are added or
removed. A **Per section** one appears only while a *single* section is shown:
each was fitted on its section alone, so several on the same axes would place
unrelated coordinate systems together — proximity in such a plot would mean
nothing. Isolate a section and it comes back; add a second and it withdraws
again.

**Detail.** Every visit opens at **Full**: each cell of the sections shown is
drawn, whether one section, a few or the whole cohort, up to the ceiling below.
An atlas of more than 5 million cells opens at **50%** instead, so it is quick to
open; pick Full in the strip to draw every cell.
Pick 50%, 25%, 10% or 5% for a lighter view; the header reports it (e.g. "10%
sample"). The sample is uniform and unbiased, so it keeps the cell-type
composition. Your choice holds while the atlas stays open; the
next visit starts at its opening level again.

**The cell ceiling.** At most **16 million cells** are drawn at once. If a Detail
setting asks for more, the view is trimmed uniformly across the selected
sections, the strip shows a `Capped` chip and the Atlas tab explains the
shortfall. Composition is unaffected — every section keeps its share — but for
genuinely full detail, select fewer sections.

**What the numbers count.** Every analysis works on the sections you show; a
hidden section never enters. Statistics computed on the server read every cell
of those sections, whatever Detail draws, so Detail never changes their numbers:
differential expression, spatial gene patterns, Cell Communication (the
ranking, and a pair's score and map, painted on the cells drawn), the
Colocalization Matrix, niche enrichment, the pathway score's control genes,
the summary and comparison of a region drawn on the tissue, and community tools.
Each says which cells it read ("3 of 9 sections, all cells"). Plots counted in
the browser — violins, ridgelines, the marker dot plot, gating, the cell-type
distribution, the alluvial plot, the Stats tab's bar charts and the lens — count
the cells drawn; below Full each says so beside its count ("50% sample"). When
the cells come from several sections, each section is compared with itself (its
own shares, expected counts and mean) and the sections are added up, so a
difference between sections never passes for a pattern inside them. Showing
other sections clears what was computed for the previous ones: an open panel
computes it again, a community tool asks to be run again, and a region
comparison closes.

### The Atlas tab

Everything here is computed from **all the cells of all the sections in the
atlas**, not from what is on the canvas: the numbers come from summaries built
over every cell at import time, and the section list covers the whole cohort even
when one section is displayed. Changing Detail or the selection changes what you
*see*, never what you *measure*. The **Statistics over** control at the top can
narrow the scope to just the sections currently shown if you want that instead.

* **Composition** — stacked cell-type bars per section, or pooled per covariate
  group. A phosphor rule marks the sections currently on the canvas; click a row
  to isolate one.
* **Differential abundance** — pick a covariate and two groups (e.g. control vs treated).
  A **volcano plot** puts log2 fold-change of each cell type's mean share against
  −log10 p adj: warm marks are higher in group A, cool marks higher in group B,
  and marks below the p adj = 0.05 line stay neutral. Hover any mark for its two
  percentages, its p and its p adj. Underneath, the same cell types are ranked
  with their fold-change and **p adj**. The test is Welch's t-test on each
  section's share on the logit scale (0.5 added to every count, so a type absent
  from a section stays finite), over **section-level** replicates — sections are
  the replicates, never cells, which would be pseudo-replication. p-values are
  then adjusted with Benjamini–Hochberg over the cell types shown. The heading's
  **?** says how many reach p adj < 0.05 for your groups. Sections from the same
  animal are not independent, so with several per animal p comes out too small.
  The number beside each group in the two drop-downs counts the sections the
  test takes: those of the scope with counted cells.

## 3. Use the viewer

The viewer has a **dynamic tab strip** on the left rail. Tabs appear only
when the dataset has the relevant data, so the same UI handles a section
with no obs columns, a 3D dataset, and a multi-section atlas with proteins.
The currently active "paint" tab gets a small phosphor dot on its strip
icon — that's the one driving the canvas colors.

### Tabs

| Icon | Tab | Shows when |
|------|-----|-----------|
| cell_tower    | **Types**  | `meta.cell_types.length > 0` |
| category      | **Cats**   | any extra categorical column was mapped |
| linear_scale  | **Cont.**  | any extra continuous column was mapped |
| genetics      | **Genes**  | `meta.genes.n_genes > 0` |
| science       | **Obsm**   | any imported `obsm[...]` matrix; one tab, with a dropdown of matrices |
| handshake     | **Cell Communication** | dataset has genes, coordinates and cell types |
| grain         | **Transcripts** | a transcripts table was imported (`meta.transcripts`) |
| contrast      | **Image**  | the dataset has a registered image (`meta.images`) |
| layers        | **Multi-omics** | two or more named modalities (`meta.modalities`) |
| bar_chart     | **Stats**  | always |
| view_in_ar    | **Slab**   | 3D datasets only |
| scatter_plot  | **Embed**  | dataset has 2D embeddings |

### Per-tab features

- **Types** / **Cats** — categorical legend (12 px swatch, label,
  per-level count). Click any row to toggle visibility; **All / None**
  buttons; live filter. Hover a cell on the canvas for its level.
- **Types → Density** (2D datasets) — the smoothed spatial density of the
  cells of the cell types the legend shows, drawn like a gene's density:
  **All** shows where cells are dense, a single type where that type
  gathers. Click rows (or **None**, then a type) to choose; the density
  follows at once. Its colormap and **Smoothing radius** sit above the
  legend, and a screenshot carries its colour bar.
- **Types** / **Niches** with a hierarchy (imported as above) — the legend
  becomes a tree, coarse → fine, with the hierarchy's **dendrogram** on top:
  a colour bar of the finest categories, one band per coarser level and the
  bracket tree above.
  - Click a band or a leaf in the dendrogram to show only that group; click
    empty space in it to show everything again. Hidden groups dim there too.
  - In the tree, the caret (or a click on a group row) opens a group; its
    checkbox shows or hides the whole group and reads *partial* when only
    some of it is shown. **Expand / Collapse** opens everything; the filter
    keeps each match with its ancestors.
  - **Color by** (Types) paints the canvas at any level — it starts at the
    coarsest, so the collapsed tree and the canvas show the same groups. On
    Niches the **Resolution** picker is that control, with the hierarchy's
    levels listed first.
  - Swatches and the pencil work on every row, groups included; hovering a
    cell shows its path (`L2/3 IT · Neuron › Glutamatergic`), and a screenshot
    taken while a coarser level paints carries that level's legend.
  - Keys: ↑/↓ move, → opens (or steps to the row's controls), ← closes or goes
    to the parent, Space shows / hides, F2 renames.
  - Each coarser level is coloured like any categorical: from its colour
    column when one was paired at import, otherwise the automatic palette in
    order of size — so the coarsest view gets the most distinct colours.
  - **The tools group by any cell-type level.** Wherever a tool asks for a
    category, each coarser level is offered after the cell types, as
    **Cell Types (Class)**: Differential Analysis, Ridgeline and Violin,
    Alluvial, Section Series and community tools. The Marker Dot Plot picks
    it with **Level** (beside Group by), Cell Communication with **Senders
    and receivers**, and the Atlas tab with **Cell types**, which composition
    and differential abundance then count. Niche levels are niche fields, so
    every niche picker already lists them.
- **Niches** — the niche columns, one at a time (**Resolution** picks one when
  there are several). **Cells** shows the legend. **Enrichment** shows, for
  every niche and cell type, log₂((observed + 1) / (expected + 1)). Expected is
  computed section by section — each section's niche total × its cell-type
  total ÷ its cells — and summed, so a niche is compared with the cell types of
  its own section, never with a pool of sections of different make-up. On an
  atlas it counts every cell of the sections shown, whatever Detail draws; a
  line above the heatmap says which cells were counted and what each niche is
  compared with. Showing other sections draws the new sections' numbers.
- **Cont.** — picks a numeric `.obs` column, maps to **Viridis** (1st–99th
  percentile). Colorbar shown above the canvas.
- **Genes** — sub-modes:
  - **Analysis** — two views behind one switch. **Differential Analysis** holds
    Differential Expression between two groups of cells. Once both groups are
    chosen, two histograms show each group's total expression per cell (the sum
    of its values), and the slider under them, or the number above, sets a
    minimum: cells below it are left out of the volcano plot, the table and the
    split distribution plot at the next run. Cells of one section are not
    independent samples, so when the cells come from several sections the
    sections are the replicates where they can be: two cell types (or niches,
    or any per-cell category) are compared with a paired t-test over the
    per-section means of log1p(CP10K) when at least 3 sections hold at least 10
    cells of each group, and cell by cell with the Wilcoxon rank-sum test
    otherwise. A section covariate (a condition, an embryo, a batch) is a
    category too: each section is one replicate, and the two sets of sections
    are compared with Welch's t-test, which needs 2 sections with at least 10
    cells on each side. The summary says which test ran and over how many
    sections ("Pseudobulk across 6 sections (paired t-test)", "Per-cell
    Wilcoxon (1 section)"), its **?** says why, and in an atlas a **Scope** row
    names the sections read ("3 of 9 sections, all cells"). Group sizes count
    the cells the test read. Changing Detail keeps the result; showing other
    sections clears it, and an open panel runs again.
    **Spatial Analysis** holds Spatial Gene Patterns: genes ranked by Moran's I;
    picking one paints its expression, and **Annotation match** and **Similar
    spatial genes** compare its hotspot (the cells where it is high and so are
    their neighbours) with the dataset's annotations and with other genes. Each
    section is centred on its own mean, so a gene that is only higher in one
    section than in another is not ranked as a spatial pattern. In an atlas the
    line under the ranking names the sections read ("3 of 9 sections, all
    cells"), and the **?** of Annotation match and of Similar spatial genes
    repeats it. Showing other sections clears the results; the ranking is
    computed again when you come back to it, and the gene you had picked is
    picked again when it is still ranked. A hotspot comparison (◫ in Similar
    spatial genes) is painted on the cells drawn. A view keeps its results
    while you look at the other one.
  - **Raw** — single gene. Search the top-200
    genes by `nnz`; click to load (HTTP Range); current
    pill + colorbar; sparse hover lookup via binary search.
    **Values** sets the colour scale: `counts`, the stored counts on a linear
    ramp (offered only when the dataset stores raw counts); `log1p(counts)`,
    the stored values logged once (the default); and log1p(CP10K), the scale
    every statistic reads:
    each cell scaled to 10,000 counts first, so a cell with more RNA in total
    no longer reads brighter for it. The colorbar runs over the chosen scale's
    own range. Shown only where the options differ.
    **Colour range**, under the colorbar, sets the contrast: drag the two
    handles (or press on the rail, or use the arrow keys) or type the minimum
    and maximum, in the units of the chosen Values option. The colormap then
    spans only that window: lower values take its first colour, higher ones
    its last, while cells with no expression keep their grey. The colorbar and
    an exported legend show the window. It is a view setting only, and it goes
    back to the whole scale (0 to the largest value) when you pick another gene
    or another Values option, or with the reset button. Not offered in Density
    or Multi-RGB.
  - **Multi-RGB** — assign up to 3 genes to R / G / B channels. Each is
    independently log-normalized; channels combine additively. Useful for
    co-expression patterns.
  - **Pathway** — Scanpy-style `score_genes` with matched-expression
    controls. Pick one of the 50 MSigDB Hallmark gene sets (built in),
    search Reactome or GO online, or paste your own gene list; genes are
    matched in the dataset's species (the Mouse / Human switch), and a
    gene the panel names by an older symbol still counts. The score is
    Scanpy's `score_genes` on log1p(CP10K): each cell's mean over the
    pathway's genes minus its mean over control genes drawn, 50 per bin, from
    the same 25 expression bins. The bins rank each gene by its mean
    log1p(CP10K) over every cell of the dataset — on an atlas, of the sections
    shown, whatever Detail draws — so the controls, and a cell's score, are the
    same at every Detail. Visualization uses an **icefire diverging**
    palette (cyan → blue → dark → red → yellow) from −1 to +1 for every map;
    the Colour scale switch (also in the gallery's Filters) shows each map
    stretched to its own 99th percentile of |score| instead.
- **Cell Communication** — ligand-receptor signalling, in two steps.
  1. **Pick a pair.** The tab lists every pair from the LIANA consensus
     resource that your gene panel can actually measure; the status line
     tells you how many that is for your panel. **Sort** offers three orders:
     - **Default**: the most specific pairs first, with pairs below the
       expression threshold (marked **Low expression**) after the rest.
     - **Expression**: the most expressed across all cells, whichever cell
       types express them. Both the ligand and the receptor must be there: it
       is the geometric mean of their mean expression over the tissue.
     - **Specificity**: how much a pair belongs to one sender and one receiver
       cell type, however few cells express it, so rare genes can lead.

     **Ligand** and **Receptor** filters combine, so "any Wnt onto Fzd7" is one
     query. Suggestions list symbols and complex subunits. A complete symbol
     matches exactly (`Wnt1` does not match `Wnt10a`); a prefix such as `Wnt`
     finds the family. Complexes appear under their full name
     (`Wnt6 → Fzd10_Lrp5`) and can be found by any subunit. **Show more pairs**
     reaches results beyond the first 200. No cell-type search is required.
     In an atlas the pairs are ranked over the sections you show, from every
     cell of them; the status line ends with the sections ("3 of 9 sections,
     all cells"). Showing other sections ranks them again.
  2. **Measure it.** Clicking a pair scores it spatially, in well under a
     second. Two measures, switchable:
     - **Co-variation** — bivariate Moran's R: does a cell's receptor level
       track the ligand level on the cells *around* it? Reported with a
       p-value. With several sections each is centred on its own mean, so a
       difference between sections is no co-variation.
     - **Proximity** — of the cells expressing the receptor, what share has
       a ligand-expressing cell of the same section within a radius you
       set with the slider, and how far is the nearest one.

  Once a pair is picked the list folds into one line — the pair and
  **Change** — so the slider, its curve, the readout and the heatmap fit the
  panel together, with no scrolling.

  **Drag the radius.** In Proximity, the **Within** slider is live: drag it
  and the share, the count behind it (`96/225`), the median distance, the
  heatmap and — if it is showing — the map follow as you drag, with nothing
  recomputed. Right under it, a curve shows the share reached at **every**
  radius from 0 to 300 (in the dataset's units), with a playhead at yours;
  press on the curve and drag to move the radius from there. The heatmap
  keeps its populations and colour scale fixed at the slider's maximum
  radius, so squares visibly fill in as you widen it.

  Both give a **sender → receiver** heatmap with cell-type colour strips on
  both axes, fitted to the panel's width. Choose the strongest 8, strongest
  16, or all returned types; when the names no longer fit only the strips
  remain. Hover a square for both names and its value, a strip or label for
  its type. The scale beside the menu reads contributions to Moran's R or
  receptor-positive cells reached, depending on the measure.

  **Show map** paints the per-cell values, with its own scale (labelled
  *Map*; hover it for what it measures). **Colormap**, right above that scale,
  is the Genes tab's control with the same maps (Viridis, Plasma, Inferno,
  Magma, Cividis) and the same default, Magma. It colours the map, the heatmap
  and both scales under either measure, redraws at once with nothing
  recomputed, and keeps your choice when you leave the tab or open another
  dataset; a reload starts at Magma again, as in Genes.
  Co-variation is signed, so it runs along the map: the strongest cell against
  the trend at the low end, zero in the middle, the strongest with the trend
  (matching patterns, jointly low expression included) at the top. A cell near
  zero is drawn faint and grows opaque with the size of its value, so weak
  contributions do not wash the tissue in the middle colour. The scale clips at
  the 99.9th percentile of absolute contributions, and never below 1/300 of the
  strongest cell, so a pair almost no cell carries stays faint instead of
  filling the tissue with colour.
  Proximity colors only receptor-positive cells: the top of the map next to a
  ligand-positive cell, down to its low end at the radius, and visible grey for
  other cells or beyond reach. Switching measure updates an already painted map;
  clearing a pair clears its map and cancels any pending result.

  Note the panel is the limit, not the method: a small targeted panel
  reaches only a small part of the resource, so the list will be short.
- **Obsm** — pick a matrix and a channel. Plasma colormap, percentile
  colorbar: it spans the channel's 1st to 99th percentile until you set its
  **Colour range** (the same control as in Genes → Raw: the slider runs from
  the channel's minimum to its maximum). Another channel starts again at its
  own percentiles. A matrix shows under its label (**Multi-dimensional** unless you
  renamed it at import, with its key added when several share a name; without
  a label, its key), here and in Gating, Compare and Gradient. Above 2,048
  channels, 200 rows are listed at a time and the search box finds the rest.
- **Transcripts** — individual molecules drawn over the cells.
  - **Genes**: pick up to 12 from the list (sorted by molecule count); each
    gets its own fluorophore-like colour and a legend chip with its count.
    Every molecule of a picked gene is loaded; when zoomed out a dense gene
    is thinned so dots stay separate, and the chip shows the ratio drawn
    (`1:691`). Zoom in and every molecule is drawn.
  - **Show all transcripts**: every molecule of every gene in a neutral
    colour, from a random pyramid, so the view never draws more than a few
    million points (the picked genes stay coloured on top).
  - **Style**: *Glow* (default) draws each molecule as a small fluorescent
    spot with a soft halo of the same colour — added light on the dark theme,
    ink on the light theme and on H&E; *Crisp* draws plain discs for figures.
    **Size**, **Intensity** and **Min QV** (default ≥ 20, hidden when the
    table has no quality column) tune it.
  - **Cells**: *Show* keeps the cells' own colours, *Dim* (default) greys
    and fades them so the molecules read, *Hide* shows molecules only.
- **Image** — which images are drawn under the cells, and how. The header's
  **Image** button is the quick switch (one image, or none); its last row,
  *Adjust channels and levels…*, opens this tab. The tab paints nothing: the
  cells keep whatever the previous tab painted.
  - **Images**: one row per image, with an eye to show or hide it. A
    brightfield picture (H&E) is one image; a fluorescence stain is one image
    with many channels. Several can be on at once, each with its own
    **Opacity** — an H&E with DAPI over it at 50% is how a registration is
    checked. Click a row's name to edit that image.
  - **Channels** (fluorescence): pick up to 8 from the list (search it when it
    is long; Alt-click shows one channel alone). Channels **add**, light on
    black, and each one switched on takes the most distinct colour still
    free; click the colour dot to choose another.
  - **Levels**: every visible channel has a card with its histogram and three
    handles — the **black point**, the **white point** and, between them,
    **gamma** (the level drawn at half brightness; double-click it for 1).
    Drag them, step them with the arrow keys (Shift for ten steps), click the
    histogram to bring the nearer end there, or type the two values under it.
    All numbers are in the image's own units (counts for a 16-bit stain).
    The wand fits the window to what is **on screen** (2nd to 99.8th
    percentile), so zoom to a region and press it; the arrow returns to the
    window the file suggested. *Auto* and *Reset* above the list do the same
    for every shown channel.
  - A colour picture has one card (black point, white point, gamma on all
    three channels) and a **Saturation** slider.
  - **Cells**: *Show*, *Dim* (the default once this tab has been opened:
    cells faded so the picture shows through, with segmentation outlines kept
    — the view for reading a stain against its cell boundaries) or *Hide*.
  - Colours, windows and the Cells choice are remembered per dataset; which
    image is on is not (a dataset opens with none).
  - The histogram's axis is the tile code, a square root of intensity for a
    deep image, so the dim end — where a fluorescence window is nearly always
    set — gets most of the width. Tiles are 8-bit: a white point cannot go
    above the range they were coded over, and the field's tooltip says where
    that is when the image itself goes higher.
  - Opening the tab draws the molecules and leaving it hides them, so the
    other tabs get their cells back. The **Transcripts** button in the top
    bar, left of Lasso, turns them on or off over any tab and keeps the
    genes and settings.
  - Transcripts are drawn in the 2D spatial view only (hidden in 3D, the
    embedding view and the Landscape), and exported figures carry their
    legend.
  - **Depth replay** (button under the gene list): press play (or Space) to
    replay the sequencing depth from 1% to 100%; the canvas draws only the
    molecules a run that deep would have detected. Drag the scrubber or click
    a curve to jump. Zoom in first — a "screen full" badge means more depth
    adds no dots at this zoom. Four curves per gene (detected, mean count,
    stability r, genes/cell) flatten where the answer stops changing; the
    **?** before a chart's title says in one sentence what it shows (click
    the note, the **?** again or press Escape to close it). Every chart's x
    axis is the depth, and the number at the end of the player (*Depth*) is
    the depth on screen. The table gives the values at the current depth.
    **Paint cells** colours the cells by one gene's count at that depth.
    Closing returns to full depth.
- **Multi-omics** — several measurements of the same spots, compared on
  the same feature. Two sub-tabs, as in Genes: **View** holds the first two
  blocks below and **Analysis** the third. **Tools → Modalities → Multi-omics
  Analysis** opens the tab on Analysis.
  1. **Feature**: search a gene (or a protein, through its gene alias) across
     every modality; the dots after each name show which modalities measure
     it. *Smooth* (default on) averages each spot with its 6 spatial
     neighbours, because single-pixel chromatin is too sparse to compare raw.
  2. **View**: *Single* (one modality on the canvas; chips or keys **1–9**
     switch), *Side by side* (a floating panel of linked mini-maps, one per
     modality, plus the Pearson r / Lee's L matrix between them), *Blend*
     (up to three modalities into R / G / B) and *Split* (modality A left of
     a divider, B right).
  3. **Analysis** of a pair A vs B. One **?** beside the three buttons says
     what the chosen analysis computes and how to read its result; the
     result panel carries the numbers.
     - *Coupling* — every shared gene ranked by the correlation of its two
       smoothed maps (which genes' chromatin tracks their expression, which
       are anti-coupled); click a row to load that gene. In a dataset of
       several sections every value is compared with its own section's mean,
       so a feature that is only higher in one section is not coupled.
     - *States* — the feature cut into low / mid / high thirds in A and in B
       (nine classes); with an active and a repressive mark the corners read
       Active / Repressed / Mixed / Unmarked.
     - *Lead–lag* — z(B) − z(A) of the smoothed feature: where B is high
       relative to its own range while A is not (e.g. chromatin open while
       RNA is still low).
- **Stats** — per-section bar chart + cell-type distribution bar chart, and
  the **Colocalization Matrix**: for each ordered pair of cell types (A, B),
  the share of A cells with at least one B cell in their neighbourhood. A
  cell's neighbours are always cells of its own section, however the sections
  are laid out, and the counts are added up over the sections. In an atlas the
  matrix is computed over the sections you show, from every cell of them,
  whatever Detail draws; the status line says which. The bar charts count the
  cells drawn: below Full, or with sections hidden, a line at the top of the
  tab says so ("Cell counts here are of the … cells loaded (3 of 9 sections,
  50% sample)"), and the **Atlas** tab counts every cell of the cohort.
  1. Choose **KNN** (the k nearest cells; optionally drop neighbours farther
     than *max distance*) or **Radius** (every cell within a distance). The
     slider ranges are already sized to what this dataset can afford: K
     reaches 50 except on the largest atlases, where the slider stops where
     the computation would take too long.
  2. Click **Compute** once. It computes the matrix at **every** K (or every
     radius) the slider can reach.
  3. **Drag K or R.** The heatmap follows as you drag, with nothing
     recomputed; the value sits next to the slider. Every slider position is
     computed exactly, so the slider cannot stop between two.
  4. **Hover a square** to see that pair at every K or radius in the curve
     right under the slider, with a playhead at the slider's value; its
     tooltip gives the value and the counts behind it. **Click** a square to
     pin its curve (and flash both cell types on the tissue); click again to
     unpin. With nothing hovered or pinned, the curve shows the largest
     population and the type it most often has among its neighbours.

  The heatmap is fitted to the panel, so the slider, the curve and the whole
  matrix are on screen together. With many types the names give way to
  cell-type colour strips — the tooltip and the curve name the pair. Docked
  in Stats, the panel scrolls itself into view on Compute.
  Statuses and warnings are short badges (*1 cell excluded*); hover one for
  the full sentence.
  5. Click a cell on the tissue to outline its neighbourhood; the outline
     follows the slider too. Switching mode or changing max distance reloads
     the matrix for the new setting by itself; **Reset** clears it.
- **Slab** (3D only) — two range sliders define a Z slab; cells outside
  fade to transparent. CPU-side mask is rebuilt on slider release so
  large datasets stay smooth.

### 3D mode

Datasets with 3D spatial automatically open in `OrbitView`. Drag to
rotate; shift/ctrl+drag to pan; scroll to zoom. The **Slab** tab in the
sidebar clips to a slab through the volume — adjust both sliders to trim
from top and bottom. The slab is applied CPU-side (alpha=0 outside the
range), not with deck.gl 9's `DataFilterExtension`, which emits a luma
`filter_categoryBitMask undefined` warning and refuses to draw; the color
buffer is rebuilt on slider release.

### Polygon lasso

Press **P** or click **Lasso** in the header. The cursor takes over from
deck.gl's view controller (panning is disabled while lasso is active).
Drag a freeform shape on the canvas; release to close.

The **Region** panel slides in from the right showing:
- its cells, and what it is compared with: *vs its section …*, *vs the 2
  sections it touches*, or *vs the whole dataset* for a dataset of one section
- Cell-type composition (counts, region %, log₂ enrichment vs. the share the
  region's own sections give: each section's share, weighted by the region's
  cells in it)
- Top differential genes (log₂FC of the region's mean vs the mean of the same
  sections' cells outside it), on **log1p(CP10K)** (the default, the scale every
  statistic reads) or **Raw**, the values as the dataset stores them; each
  reading ranks its own genes
- Section breakdown (for multi-section datasets)

In an atlas the region is read at full detail whatever the **Detail** setting: a
lasso, rectangle or circle drawn in 2D, a region the Assistant draws and the
Lens's **Freeze** count every cell of the shown sections inside their shape. A
selection without a 2D shape (a 3D slab or volume) is read over the cells drawn,
and the panel says so ("50% sample").

**Draw region B to compare** tests, on the server, every gene detected in either
region with the per-cell Wilcoxon rank-sum of Differential Analysis on
log1p(CP10K), BH-adjusted, and lists each side's genes by adjusted p. The
cell-type, niche and continuous bars come from the same server answer; in an
atlas both regions are read at full detail when both have a 2D shape. The window
gives each region's cells and, on **Diff genes**, the genes tested; **Cancel**
stops a test still running. A cell inside both regions is counted in both.

In 3D mode, the lasso runs on the screen-projected positions of all
cells inside the active Z slab — so you can lasso a structure visible
on one face without picking up cells behind it.

### Under the lens

Press **L** or click **Lens** in the header (next to Gradient). A panel opens on
the right and the canvas narrows to its left edge; from then on **the view is the
selection**: pan, zoom or hover and every number re-reads what the canvas shows,
every frame, without asking the server. Press **L** again (or ×) to close it.
It is off until you open it and costs nothing while closed. At its default size
everything fits without scrolling; hover a label or column head for a short
explanation.

- **In view** — the exact count, its share of all cells and a small trace of how
  it changed as you moved.
- **Composition** — the top categories in view of whatever categorical field
  is painting (cell types by default; niches or a Cats field when that tab
  paints), **at the level the canvas is coloured by**: colour Types by a coarser
  level of a hierarchy, or show a niche resolution, and the rows, the loupe and
  the callouts switch to that level's names and colours. The bar is the share in
  view, the tick the share the sections in view give it (each section's own
  share, weighted by its cells in view; with one section, that section's share);
  then %, log₂ enrichment (in view ÷ that share) and a binomial *z* against it.
  Grey values mean too few cells in view to test that share
  (fewer than 5 expected either way). Rows are ranked by count in view. The
  **Top** box sets how many are listed: five by default, anything from 1 to
  every category (the number after it); past five the rows scroll inside their
  own box, so the panel never gets taller. The number is remembered.
- **Paint** — only when the canvas shows one number per cell (a gene, a
  continuous column, an obsm channel, a pathway score): its histogram in view
  (filled) over its histogram everywhere (outline), on the canvas's own colour
  scale, and the mean, median and share above zero, in view and everywhere.
- **Confidence** — one line when the dataset carries cell-type label-confidence
  columns (`ph_prob`, `ph_entropy`, `ph_top1_top2`: max probability, entropy,
  margin): the median in view · the median overall.
- **Sections** — on an atlas, the sections on screen. A **sample** badge in the
  panel header means the atlas shows a sample of its cells (Detail or the
  16-million-cell ceiling) and the numbers are computed on that sample.
- **Callouts** (toggle) — labels on the canvas naming up to three types clearly
  enriched in view (at least 1.5× the share the sections in view give them, and
  statistically so), with a leader line to where they are.
- **Loupe** (toggle) — a circle under the cursor; the panel lists what is inside
  it and the composition gains a *near* column (distance to the nearest cell of
  each type). Drag the radius slider (continuous, log scale) or type any positive
  number in the box beside it, in the scale bar's units. Until you set it the
  radius follows the zoom; ↺ goes back to that. When the pointer leaves the
  canvas the loupe stays where it was (dashed ring), so you can drag the slider
  and watch the circle change.
- **Freeze** — sends the cells currently in view to the Region panel, like a
  lasso around the screen; in an atlas the panel reads every cell of the view's
  rectangle at full detail (the summary takes a second or so).

Every number is exact for what is on screen. In 3D the lens counts the cells
projected onto the canvas inside the slab, including hidden ones; the loupe and
callouts need a flat view. In the Expression Landscape the panel reads "Flat view
only". **L** does nothing while you type in a box or a drop-down.
### Gating — flow cytometry on the tissue

Click **Gating** in the header (or **Tools → Expression → Gating**). Gated cells
keep their colours on the tissue; the rest dim. Every number is recounted on
every frame of a drag.

- **Channels**: one row per axis — source (an obsm matrix under its label,
  **Gene** or **Obs**), channel (for a gene or a matrix of over 2,048 channels,
  type the name and press Enter), transform (`linear`, `log1p`, or `asinh` with
  its cofactor, e.g. `200k`).
- **Rect**: drag to draw, drag inside to move, drag an edge or corner to
  resize; an edge dragged onto the plot border opens that side. **Quad**: drag
  the cross, click a quadrant. **Poly**: click vertices, click the first one to
  close. **Escape** cancels. The `X`/`Y` fields under the plot take exact
  bounds (`150`, `2e5`, `200k`; empty = open).
- **Verdict**: `12,416 · 5.3% · B cell 31% · recall 14% · κ 0.13` — gated
  cells and share, the reference type's share of the gate, the share of that
  type inside the gate, and Cohen's κ. The type is automatic (the most
  over-represented one); click a type row to pin it (click again to unpin).
- **Types** below: bar = share of the gate, tick = share of all cells,
  × = enrichment. While the Cell types tab paints a coarser hierarchy level,
  they are that level's groups. **By …** (collapsed) shows the gated share per
  niche, or per section on an atlas.

Dimmed numbers rest on fewer than 30 cells. `sample 14%` means an atlas drag
frame counted a sample; releasing counts every cell drawn. On an atlas drawn
below Full, a `50% sample` badge says the counts are of that sample of the
shown sections. **Full** widens the axes
to every value; **Tissue** switches the highlight off.

### Screenshots and figures

The camera button in the header has two modes.

- **Capture view** (or **C**) keeps the view on screen: the pixels a screenshot
  would hold, with its legend, its scale and a title. Nothing is saved yet —
  the button counts the views you have kept. Change the colouring, zoom, open
  another dataset, and keep the next.
- **Export…** (or **S**) opens the views — the one on screen and every kept
  one — beside a preview of exactly what will be saved. Tick the ones to
  export.

| Ticked | What is saved |
|---|---|
| The view on screen | A screenshot: PNG, PDF or SVG, the legend at its side, a scale bar of any length, rendered again at 1× to 8×. |
| One kept view | The same picture, at the pixels it was kept at. |
| Several views | One figure with a panel per view. Set the **columns** and the spacing, **label** the panels (`a b c`, `A B C`, `1 2 3`) and show their **titles**. Every panel gets its own scale bar; each distinct legend is drawn once at the right, tagged with the panels it belongs to. |

In the list of views: click one to tick or untick it, Alt-click to export it
alone, drag it (or Alt+← / →) to reorder, click its name to rename it, × (or
Delete) to discard it, with Undo. A figure takes the views in the order the
list shows them.

**Resolution** for a figure stops where its views run out of pixels: `Max` is
every pixel they hold, and a larger choice is not offered because it would
only enlarge them. To get a sharper figure, keep the views in a larger window.

Kept views live in the page. They survive switching dataset — two specimens
can share a figure, and the titles then say which is which — and are gone when
the page is reloaded. **Shift+S** still saves a plain 1× PNG of the view on
screen at once.

### Keyboard shortcuts

| Key | Action |
|-----|--------|
| **/** | Focus dataset search (home) |
| **T** | Toggle dark / light theme |
| **P** | Toggle lasso (viewer) |
| **L** | Toggle the lens: live readout of the cells in view (viewer) |
| **F** | Fit view to data |
| **C** | Capture view: keep the view on screen for a figure (viewer) |
| **S** | Export: save the view on screen, a kept view, or a figure of several |
| **Shift+S** | Save a 1× PNG of the view on screen at once |
| **1–9** | Multi-omics tab: show modality 1–9 on the canvas |
| **Space** | In the Depth replay panel: play / pause |
| **Esc** | Cancel lasso; from viewer → back to home |

## 3b. Community tools (the tool store)

Tools other people wrote, installed into your viewer from the online store:
the public [pointillviz-registry](https://github.com/lamanno-epfl/pointillviz-registry),
also browsable at [store.pointillviz.com](https://store.pointillviz.com).

### Install one

1. In the viewer, open **Tools** and go down to **Community Tools**: the tools
   you have installed come first, and under them the **Tool Store**, read live
   from the registry (its refresh button reads it again). Each store card shows
   the tool's picture, its name, whether it is written in Python or R, whether
   it can use a GPU, and what it draws. The store lists only what you have not
   installed: when it has a newer version of a tool you have, that tool's own
   card shows a gold **Update** button. Tools marked *Coming soon* cannot be
   installed yet.
2. Read about a tool before you install it: the link on its card opens its page
   on the store website, with its README and its source. A tool runs on your
   machine with the privileges of whoever started the server, exactly like any
   script you download.
3. **Install**, and choose where it runs:
   - **Own environment (recommended).** pixi builds the tool its own
     environment, exactly as the tool's lock file pins it, inside
     `plugins/<id>/`. Nothing else changes.
   - **PointillViz's environment.** The tool's requirements join PointillViz's
     own pixi environment. PointillViz first works out what that would do and
     warns you only if it would change or remove a package it already has (or
     cannot be solved at all); then you choose **Install anyway** or **Use own
     environment**. Available only when PointillViz was started with
     `pixi run serve`.
4. The install shows its progress: the download, the environment being built,
   then the tool's gates, run on a synthetic dataset on the CPU. A tool that
   fails a gate is refused and the failing gate is named; a version you
   already had stays installed, untouched.

The tool's card then moves up, from the Tool Store to your installed tools
(uninstalling moves it back). If your dataset cannot support it, the card is
shown disabled with the reason ("needs cell-type annotation, which this dataset
does not have") rather than hidden.

You can also install a `.pvtool` file directly with **Install from file** (the
store website's **Download** gives you one), and remove anything with the
**Remove** button on its card, which also removes the environment it got.
A tool without an environment of its own (no `pixi.toml`) runs in
PointillViz's environment as it is.

### Run one

Click the card. The form is generated from the tool's manifest — sliders for
numbers, gene search for genes, dropdowns populated from your dataset's own
columns. Set the parameters and press Run.

What comes back depends on the tool: a per-cell value, a chart, a heatmap
and/or a table, in that order. If there is a per-cell value, a **Paint the map**
button applies it to the spatial view — it does not seize the colouring from
whatever you were looking at. Cells the tool had no answer for are drawn dim,
never at the bottom of the colour ramp.

The tool's own account of what it found is one click away rather than on top of
the picture: the **info** button in the panel's header opens **About this
tool** — what the tool does, who wrote it, a link to its store page, and the
summary it wrote for the last run. The button grows a dot when a summary arrives
while that drawer is shut.

**What a run reads.** A tool reads every cell of the dataset; on an atlas, every
cell of the sections you show, whatever Detail draws them, so a tool run at 50%
Detail gives the cells you see the same values as at Full. The line above
**Run** says so ("Runs on 3 of 9 sections, all cells."). A selection, if you
have one, is offered to the tool, and the line says that too; a tool decides
whether to use it. On an atlas drawn below Full, a lasso brings every cell
inside its outline, the cells not drawn included; a selection without an
outline on the tissue (a slab, a 3D volume) holds the cells drawn. If you
isolate one section, the tool is told which.

A tool that can use a GPU shows a **Device: CPU / GPU** switch. GPU is
unavailable on a machine without one; a tool marked as meant for a GPU starts
on GPU when there is one. Every tool also runs on the CPU.

There is no time limit: a run goes on until it finishes or you press
**Cancel**, which stops it and everything it started.

**Sweep a parameter.** A tool can let one numeric setting be swept — the
Cell-Type Co-occurrence radius, for one. Under that control a row reads *Sweep
… to … … steps*: set the range and press **Run sweep**. The tool runs once per
step, all in one go (so the time it takes to start a tool is paid once). The
form then folds into one line (*Radius 10–40 · 4 steps*; **Edit** reopens it)
and the sweep slider sits right above the result: drag it and the matrix and
table switch to that step's result — each the tool's own answer at that value,
nothing re-run. A step the tool refused reads *no result*; hover it for the
tool's reason. Press **Run** to go back to a single result.

### The tools in the store

| tool | asks |
|---|---|
| **Neighborhood Composition & Mixing** | how interleaved is each cell's neighbourhood, and who sits next to whom |
| **Ripley's Cross-L Function** | at what DISTANCE does cell type B accumulate around type A |
| **Expression Hotspots (Getis-Ord Gi\*)** | where does one gene form clusters of high or low expression |
| **Cell-Type Co-occurrence** | which pairs of types are adjacent more often than chance |
| **Local Cell Density** | how crowded is the tissue around each cell (needs no annotation) |
| **Vector Field** | which way does a quantity increase across the tissue — arrows over the section |
| **Cell-Type Percolation** | is a cell type one connected mass or many islands |
| **Interface Coherence** | do two cell types meet along one front, or in specks |
| **Tissue Permeability** | which cells does one type seal off from the rest of the tissue |
| **Conditional Contact Odds** | how much does one extra neighbour of type B change the odds a cell is type A |
| **Categorical Chords** | which annotations share contacts or members, as count-weighted ribbons |
| **BANKSY niches** | which tissue niches cells form, from their expression and their neighbourhood's |

### Write your own

A tool is a folder: `plugin.json`, `tool.py` (or `tool.R`), and the
`pixi.toml` and `pixi.lock` of its environment. The registry's
[CONTRIBUTING.md](https://github.com/lamanno-epfl/pointillviz-registry/blob/main/CONTRIBUTING.md)
covers writing one in Python or R, the gates, GPUs and publishing it by pull
request. The SDK it uses is vendored in this checkout (`sdk/`), so from here:

```bash
PYTHONPATH=sdk pixi run python -m pointillviz_tool new my-tool          # a working starter (--r for R)
(cd my-tool && pixi lock)                                               # its environment's lock file
PYTHONPATH=sdk pixi run python -m pointillviz_tool validate my-tool     # the gates, in its own environment
PYTHONPATH=sdk pixi run python -m pointillviz_tool pack my-tool         # -> my-tool-0.1.0.pvtool
```

The starter passes every gate unmodified. Edit `tool.py` — one function,
`run(ds, params)` — and `plugin.json`, which declares your parameters and what
you return. Try it in the viewer with **Install from file**.

## 4. Asking questions in plain language

Use the **Assistant** — the button at the bottom right of the viewer, or
Cmd/Ctrl+J. It is a real Claude Code session running on the machine that serves
this app: it reads your converted datasets, runs the installed community tools,
writes and runs its own analysis when no tool fits, and publishes figures and
notes into a notebook beside the chat.

It uses **your own Claude account**, not an API key. See
**[ASSISTANT.md](ASSISTANT.md)** for setup (one `claude auth login`, once), the
output contract, the permission model and the security posture.

On an atlas the Assistant's spatial tools and the community tools it runs read
the sections you show, every cell of each, whatever Detail draws them; each
answer says which cells it read. A lasso sent with a message holds every cell
inside its outline, the cells Detail does not draw included; a selection without
an outline on the tissue (a slab, a 3D volume) holds the cells drawn. A
rectangle or circle the Assistant draws catches only cells of the sections you
show. When a message carries no view of the atlas (an older message, or another
dataset open), its tools read every section and say so; a shape then needs a
section.

**Picking a model and how hard it thinks.** The **Agent** pill at the bottom
left of the box you type in names the runtime this notebook runs on; press it
and a small panel opens holding **Model** and **Thinking effort** — and
**Runtime**, if you have more than one installed. Model and effort may both be
left on *Runtime default*. The lists are read from whichever runtime you have
installed — Claude Code or ChatGPT Codex — so they are whatever that runtime
offers today, not a list baked into this app; press **Refresh** after upgrading
a CLI. Effort levels follow the selected model, because they differ between
models, and a model that has no effort setting greys the control out rather
than offering levels it would refuse. *Other model…* takes a literal model id
for anything the list does not carry, such as a version-pinned name.

Both lock as soon as the notebook has an entry, and the notebook then shows
what it was actually answered with. Change them on an empty notebook, or press
**New**, to start a notebook on something else. Your choices are remembered per
runtime for the next notebook.

## 5. CLI mode (no browser needed)

Sometimes a script is more convenient than the wizard.

```bash
PENV=/path/to/env/bin/python

# 1) Inspect → JSON describing every field
$PENV -m backend.introspect /path/to/your.h5ad > intro.json

# 2) Author a schema JSON
cat > schema.json <<'EOF'
{
  "name": "my_dataset",
  "title": "My Dataset",
  "spatial": {"mode": "2d", "obsm_key": "X_spatial", "units": "µm"},
  "celltype_obs": "cluster",
  "genes": {"enabled": true, "source": "X"},
  "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}]
}
EOF

# 3) Convert
$PENV -m backend.convert --h5ad /path/to/your.h5ad --schema schema.json
```

The converted dataset shows up in the web UI immediately (the server
re-reads `datasets/manifest.json` on every `GET /api/datasets`).

A schema can also carry `"modalities": [{"name", "source", "kind", "mark",
"kind_label"}]` (or `"modalities": "auto"` to take `uns['modalities']`;
`kind` decides how values are transformed, the optional `kind_label` is only what
the viewer calls the type), a
`"transcripts": {"path", "columns", "scale"}` block, and
`"display": {"cell_radius": 20}` for spot arrays whose spots should be drawn
at their physical size — in the viewer, and on the slide the home Showcase
shows the dataset as. The docstring at the top of `backend/convert.py` is the
full reference.

### Transcripts on an existing dataset

A molecule table can be attached to a dataset that is already converted,
without re-importing it:

```bash
$PENV -m backend.transcripts inspect /path/to/transcripts.parquet     # columns + suggested mapping
$PENV -m backend.transcripts attach --dataset datasets/my_dataset \
      --table /path/to/transcripts.parquet [--scale 4.706]
```

### Images on an existing dataset

An image file can be tiled into a dataset that is already converted. Nothing
is resampled: the file stays where it is, tiles are written under
`datasets/<name>/images/`, and `meta.json` gains the image.

```bash
$PENV -m backend.imagefiles probe  /path/to/image.ome.tif             # size, channels, pixel size
$PENV -m backend.imagefiles attach --dataset datasets/my_dataset \
      --image /path/to/image.ome.tif [--name stain --label "Stain"] \
      [--channels DAPI,CD3E] [--scale 0.2125 --offset 0,0]
$PENV -m backend.imagefiles remove --dataset datasets/my_dataset --name stain
```

| Input | Read through | Notes |
|---|---|---|
| TIFF, OME-TIFF, BigTIFF, QPTIFF | `tifffile` | multi-channel or RGB, tiled or stripped, any pyramid. For a **multi-file** OME set (Xenium `morphology_focus/`) name any one file. Compressed tiles (JPEG 2000, JPEG, LZW) need `imagecodecs`. |
| OME-Zarr (NGFF 0.1–0.4) | `zarr` 2.x | a `.zarr` directory or `.zarr.zip`; also the `images/<name>` group of a SpatialData store. |
| PNG, JPEG | OpenCV | read whole. |

- **Channels and names** come from the file (OME-XML, `omero`, ImageJ labels,
  QPTIFF), and so does the window each channel opens with when the file
  suggests one (10x writes one per channel); otherwise it is the 2nd–99.8th
  percentile. `--channels` / `--exclude` take names or indices.
- **Registration.** By default one image pixel is one unit of the cells'
  coordinates. `--scale S` (units per pixel; `auto` uses the file's pixel size
  when the dataset is in µm), `--offset X,Y` or a full `--affine a,b,c,d,e,f`
  place it otherwise; the transform is recorded and applied in the viewer.
- **Size.** For a dataset's FIRST image, `--tile-size 1024` quarters the
  number of files and requests.
- The same entries work in a convert schema, as `"image_files": [{"path": …,
  "name": …, "channels": […], "scale": …}]`. The wizard's **Image files** field
  writes exactly that.

### A SpatialData store

The wizard takes a [SpatialData](https://spatialdata.scverse.org) store: paste the path of
its `.zarr` folder where a server path goes. Stores written by current releases (Zarr v3)
and by older ones (Zarr v2) are both read, and the `spatialdata` package is not needed.
The rest of the wizard is the one an `.h5ad` gets, with its fields filled from the store:

| In the store | In the wizard |
|---|---|
| `tables/` | Everything an `.h5ad` fills: cells, genes, embeddings, categories. With several tables, a **Table** menu appears above the columns. |
| `images/` | **Images**, all ticked. Three 8-bit channels named r, g, b (or 0, 1, 2) are a colour picture. |
| `shapes/`, `labels/` | **Cell Boundaries**, under polygons in your file. Each kind (`nuc` in the name is a nucleus, anything else a cell) has one ticked: polygons before a label image, circles last. Ticking a second of a kind keeps it, under its own name. |
| `points/` | **Transcripts**, filled in with the store's own column names. Remove it if you do not want it. |

| Question | Answer |
|---|---|
| Where things go | Each layer is placed by its own transform into the chosen coordinate system, `global` when there is one. With several, a **Coordinate system** menu appears above the columns. A layer with no transform into it is not offered. |
| Where cells go | `obsm['spatial']` is in the frame of the element the table annotates, so it moves with that element's transform. A table without it gets the centroids of what it annotates. |
| How a shape finds its cell | Through the table's instance key, among the rows that annotate that element, or through `.obs_names`. A layer the table does not annotate, such as nuclei beside annotated cells, links by the same ids. |
| What is kept of a shape | Integer vertices stay exactly as they are. Fractional ones are stored in a frame fine enough for the outline. A shape in several pieces keeps its largest, a hole is covered by the outer outline, and a circle becomes a regular polygon. |
| Disk | The table is copied into a temporary `.h5ad` under `uploads/spatialdata`, removed after the conversion. The viewer's AnnData preview rebuilds it when asked. |
| Not read | One store at a time: it cannot join a multi-section import. A store is a folder: **Choose a .zarr store** picks it in the folder dialog, or give its path. A store with no table has no cells to import. Geometry stored as GeoArrow rather than WKB is refused in one line. |

The same conversion works from a schema: `"spatialdata": {"path": "/abs/store.zarr", "table": "table",
"coordinate_system": "global"}` with `images` and `polygons` naming layers such as `"images/he"` and
`"shapes/cell_boundaries"`, and `"transcripts": {"path": "/abs/store.zarr/points/transcripts/points.parquet", ...}`.

### Cell Boundaries from label masks

A label mask is traced into the same tiles polygons from the `.h5ad` become. The
wizard's field writes this block; a hand-written schema can too:

```json
"polygon_files": [
  {"path": "/abs/cells.ome.tif", "kind": "cell",
   "link": {"by": "column", "column": "mask_label"},
   "scale": 1.0, "offset": [0, 0]},
  {"path": "/abs/stack.ome.zarr", "label_image": "nuclei", "kind": "nucleus",
   "link": {"by": "position"}}
]
```

| Question | Answer |
|---|---|
| Which files | TIFF and OME-TIFF (flat or pyramidal, tiled or stripped), OME-Zarr (a store with `labels/<name>`, or the path of one label image), PNG. Pyramids are read at full resolution. |
| How a label finds its cell | `link.by`: `column` (an `.obs` column holding the label ids), `obs_names` (the same, in the index), `position` (the label under each cell's coordinates; the nearest to the centroid keeps a shared label), or `row_order` (the k-th smallest label is the k-th row, only when there are exactly as many labels as cells). With no `link`, what Inspect would have proposed. |
| How pixels line up with cells | World coordinate = mask pixel x `scale` + `offset`, or a full `affine`, as for images. The mask's pixels stay the stored integers (`meta.polygons.world_scale`), so a mask in pixels over cells in µm keeps every pixel of its outline. |
| A cell with no label | No outline: it counts in `n_empty`, as a cell with an empty run in `uns/polygons` does. |
| A label with no cell | Left out, and counted in `source.n_labels_no_cell` of its kind and in the import log. |
| Several pieces, holes | The largest piece is the outline; a hole is covered by the outer outline. Both are counted (`n_labels_split`, `n_labels_with_holes`). |
| A very long outline | Simplified until it fits a ring of 254 vertices, and counted. A label too large for any such ring (width + height over 12,192 stored pixels: a whole-tissue region, or a background not stored as 0) is left out with a warning. |
| Size | The file is read in bands of rows and turned into run lengths, so memory follows the number of runs, not the pixels, and a label crossing a band needs no special treatment. |
| With polygons in the `.h5ad` | Both end up in one `meta.polygons`, one kind each. A file takes its kind over from `uns`. |

### Xenium (an output bundle)

`scripts/xenium_to_h5ad.py` turns a Xenium output directory (the files Xenium
Explorer opens are enough) into an h5ad with genes, proteins, clusters and
cell / nucleus boundaries, in the morphology image's pixel frame, plus a
convert schema and a transcripts table. See `scripts/README_xenium.md`.

### Spatial-Mux-seq

`scripts/muxseq_to_h5ad.py` turns the raw files of one Spatial-Mux-seq
sample into an h5ad with RNA in `X`, protein and per-mark gene activity in
`obsm`, and `uns['modalities']`, plus a matching convert schema. See
`scripts/README_muxseq.md`.
