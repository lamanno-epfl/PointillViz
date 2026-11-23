"""Mouse Colon (Xenium 5K) - ImmGenMaps: convert the example archive into a dataset.

    python scripts/examples/mouse_colon_xenium5k_immgenmaps.py --source DIR [--out-root ROOT]

The archive holds one .h5ad and the transcripts table:

  mouse_colon_xenium5k_immgenmaps.h5ad
      X                          gene counts
      obsm['spatial']            cell centroids, pixels of the registered image canvas
      obsm['X_umap']             UMAP
      obsm['IFQUANT']            protein channels; names in uns['IFQUANT_stainpanel']
      obs                        cell types (cell_type, the finest label: the Subtype,
                                 or the Type where the Subtype is Unspecified; with
                                 Class, Type and Subtype beside it), niches
                                 (level_1 > level_2), segmentation method, counts, areas
      uns['spatial']             images on the same pixel canvas: H&E (hires), DAPI
                                 (xenium_dapi) and Xenium's three cell segmentation
                                 stains (xenium_morphology_c2, _c3, _c4); each
                                 fluorescence image with its name, display range,
                                 colour and visibility in metadata
      uns['polygons']            cell and nucleus boundaries, one run per cell
  transcripts.parquet            one row per molecule, in the same pixels

One convert() call builds every layer: cells, genes, protein channels, UMAP, the
image pyramid, the boundary tiles and the transcripts.
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import find_one, main, stage  # noqa: E402

SLUG = "mouse_colon_xenium5k_immgenmaps"
TITLE = "Mouse Colon (Xenium 5K) - ImmGenMaps"
DATASET = "colon_immgenmaps"


def _files(source: str) -> tuple[str, str]:
    """(the .h5ad, the transcripts table beside it)."""
    h5ad = os.path.abspath(find_one(source, f"{SLUG}.h5ad"))
    table = os.path.join(os.path.dirname(h5ad), "transcripts.parquet")
    if not os.path.isfile(table):
        raise FileNotFoundError(f"no transcripts.parquet beside {os.path.relpath(h5ad, source)}")
    return h5ad, table


def _schema(table: str, name: str = DATASET) -> dict:
    return {
        "name": name,
        "title": TITLE,
        "spatial": {"mode": "2d", "obsm_key": "spatial", "units": "px"},
        "section_obs": None,
        "celltype_obs": "cell_type",
        "niche_obs": ["level_1", "level_2"],
        "niche_hierarchy_obs": ["level_1", "level_2"],
        "extra_categorical_obs": ["Class", "Type", "Subtype", "segmentation_method"],
        "extra_continuous_obs": ["n_counts", "transcript_counts", "cell_area", "nucleus_area"],
        "genes": {"enabled": True, "source": "X", "value_dtype": "u16",
                  "values": {"kind": "counts"}},
        "obsm_matrices": [{"name": "IFQUANT", "channel_names": None,
                           "z_score_per_channel": False, "label": "Protein Channels"}],
        "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
        "boundaries": [],
        "images": ["hires", "xenium_dapi", "xenium_morphology_c2", "xenium_morphology_c3",
                   "xenium_morphology_c4"],
        "polygons": ["cell", "nucleus"],
        "transcripts": {"path": table, "format": "parquet",
                        "columns": {"x": "x_location", "y": "y_location", "gene": "feature_name",
                                    "qv": "qv", "cell_id": "cell_id"},
                        "scale": 1.0, "seed": 20260923},
        "provenance": {"organism": "Mus musculus", "tissue": "colon",
                       "modality": "Xenium + H&E + mIF"},
    }


def describe(source: str) -> dict:
    h5ad, table = _files(source)
    return {"kind": "flat", "h5ad": h5ad, "schema": _schema(table)}


def run(source: str, out_root: str, *, name=None, unique_name=True, progress=None,
        manifest_lock=None, on_name=None) -> dict:
    """Convert the archive at `source` into `out_root`/datasets/<name>. `on_name(name)`
    is called with the dataset's final name before anything is written there."""
    found = stage(progress, 0, 1)
    if found:
        found(0, "Finding the archive's files")
    h5ad, table = _files(source)
    if found:
        found(100, f"Found {os.path.basename(h5ad)} and {os.path.basename(table)}")

    from backend.convert import convert
    result = convert(h5ad_path=h5ad, schema=_schema(table, name or DATASET), out_root=out_root,
                     progress=stage(progress, 1, 100) or (lambda pct, msg="": None),
                     unique_name=unique_name, manifest_lock=manifest_lock, on_name=on_name)
    out_dir = result["out_dir"]
    return {"dataset": os.path.basename(out_dir), "out_dir": out_dir, "result": result}


if __name__ == "__main__":
    main(sys.modules[__name__])
