# Xenium output bundle → h5ad (`xenium_to_h5ad.py`)

**Source.** A Xenium Onboard Analysis output directory. Only the files Xenium
Explorer opens are read (`experiment.xenium` and the four `*.zarr.zip`), so the
small `…_xe_outs.zip` download is enough; the parquet and MEX copies of the same
tables are not needed.

**What it builds.** One `.h5ad` with one cell per row, a `<name>.schema.json`
that `backend.convert` reads, and with `--transcripts` a parquet of every molecule.

- `X`: gene counts. Control probes and codewords are summed into `obs`.
- `obsm['spatial']`: cell centroids in **morphology pixels** (µm ÷ pixel size).
- `obsm['protein']`: per-cell protein intensities, when the run has a protein panel.
- `obs['cluster']`, `obs['protein_cluster']`, `obs['kmeans_10']`: 10x's own
  graph-based and k-means clusterings. `cluster` is the cell-type column.
- `uns['polygons']`: cell and nucleus boundaries, integer pixels, one ring per
  cell (a cell with several nuclei keeps the largest).
- `obsm['X_umap']` with `--umap`, from log-normalised gene counts.

Everything is in the morphology image's pixel frame because that is the one
frame in which Xenium's boundary vertices are integers, which the boundary
tiles need. The image then attaches with no transform; the scale bar reads
pixels.

The image is **not** put in the h5ad: a multi-channel morphology image is too
large to hold as arrays. It is tiled straight from the OME-TIFFs afterwards.

**Run**:

```bash
python scripts/xenium_to_h5ad.py --bundle /path/to/outs --out /path/to/h5ad \
       --name <name> [--title "…"] [--umap] [--transcripts]

# then, from the PointillViz root:
python -m backend.convert --h5ad /path/to/h5ad/<name>.h5ad \
       --schema /path/to/h5ad/<name>.schema.json
python -m backend.imagefiles attach --dataset datasets/<name> \
       --image /path/to/outs/morphology_focus/ch0000_dapi.ome.tif \
       --name morphology --label Morphology --tile-size 1024
python -m backend.transcripts attach --dataset datasets/<name> \
       --table /path/to/h5ad/<name>.transcripts.parquet
```

`--image` names any one file of `morphology_focus/`; the set is found through
its OME-XML. `--channels DAPI,CD3E,…` tiles only some of the channels, and
`python -m backend.imagefiles remove --dataset … --name morphology` drops the
image again. Reading the JPEG 2000 tiles needs `pip install imagecodecs`.
