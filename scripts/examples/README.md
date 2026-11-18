# Example datasets

Six datasets new users can open in one click from the home page's **Example
Datasets**. Each is one archive on Zenodo (record "PointillViz Spatial Omics
Datasets") and one script here that converts it into the dataset the app shows.

| file | what |
|---|---|
| `catalog.json` | the six datasets: slug, display name, category, the dataset name a conversion produces, facts shown on the card, the archive's name, size and md5 |
| `_common.py` | what every script shares: the command line, progress stages, file lookup |
| `<slug>.py` | one per dataset: `describe(source)` and `run(source, out_root, ...)` |

## The archive

`<slug>.zip` holds one folder, `<slug>/`:

| path | always | what |
|---|---|---|
| `README.md` | yes | the dataset in a few lines: species, tissue, technology, source, licence, citation, contents |
| `<slug>.h5ad` | yes | the integrated AnnData: expression in `X`, coordinates in `obsm`, cell types and niches in `obs` (with the coarser hierarchy levels as their own columns when there are any), embeddings and protein channels in `obsm` |
| `transcripts.parquet` | when measured | one row per molecule |
| `boundaries/` | when segmented | cell and nucleus boundaries |
| `images/` | when imaged | the images, with their pixel size |

Whatever the conversion reads must be in the archive, and nothing it does not
read. A script never reads outside `--source`.

## A script

```
python scripts/examples/<slug>.py --source DIR [--out-root ROOT] [--name NAME]
python scripts/examples/<slug>.py --source DIR --describe
```

- `describe(source)` → `{"kind": "flat" | "atlas", "h5ad": path, "schema": {...}}`:
  what the conversion reads and builds. The convert page draws its Wires board
  from it.
- `run(source, out_root, *, name=None, unique_name=True, progress=None,
  manifest_lock=None, on_name=None)` → `{"dataset", "out_dir", "result"}`.
  `progress(pct, message)` runs 0..100 over the whole script; `_common.stage()`
  gives each step its share. With `unique_name` a taken name gets `_2`, `_3`, …
  `manifest_lock` and `on_name` go to `convert()` / `build_atlas()` as given.
- The dataset it builds is named `catalog.dataset`, with the display name as its
  title.

## The server

`backend/examples.py` serves the catalog, downloads an archive with progress,
checks its md5, extracts it, runs its script and reports every step:

| route | |
|---|---|
| `GET /api/examples` | the catalog, each entry with its local state |
| `POST /api/examples/download {slug}` | starts a job, returns `{job}` |
| `GET /api/examples/job?id=…` | the job: phase, bytes, total, fraction, message, `describe` (with the file's introspection) once extracted, the dataset when done |
| `POST /api/examples/cancel {job}` | stops it |
