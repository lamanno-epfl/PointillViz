"""Mouse Placenta and Fetal-Maternal Interface (Xenium 5K) - ImmGenMaps: convert the example archive into a dataset.

    python scripts/examples/mouse_maternal_fetal_interface_xenium5k_immgenmaps.py --source DIR [--out-root ROOT]

The archive holds one .h5ad:

  mouse_maternal_fetal_interface_xenium5k_immgenmaps.h5ad
      X                          gene counts
      obsm['X_spatial']          cell centroids, µm
      obsm['X_umap']             UMAP
      obsm['IFQUANT']            protein channels; names in uns['IFQUANT_stainpanel']
      obs                        cell types (cell_type, the finest label: the Subtype,
                                 or the Type where the Subtype is Unspecified; under
                                 Type), niches (niche_medium > niche_fine), counts,
                                 cell and nucleus areas
      uns                        organism, tissue, modality, spatial units

One convert() call builds the cells, genes, protein channels, UMAP, the two
cell-type levels and the two niche levels with their hierarchies.
"""

from __future__ import annotations

import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import find_one, main, stage  # noqa: E402

SLUG = "mouse_maternal_fetal_interface_xenium5k_immgenmaps"
TITLE = "Mouse Placenta and Fetal-Maternal Interface (Xenium 5K) - ImmGenMaps"
DATASET = "mfi_immgenmaps"


def _h5ad(source: str) -> str:
    return os.path.abspath(find_one(source, f"{SLUG}.h5ad"))


def _schema(name: str = DATASET) -> dict:
    return {
        "name": name,
        "title": TITLE,
        "spatial": {"mode": "2d", "obsm_key": "X_spatial", "units": "µm"},
        "section_obs": None,
        "celltype_obs": "cell_type",
        "celltype_hierarchy_obs": ["Type"],
        "niche_obs": ["niche_medium", "niche_fine"],
        "niche_hierarchy_obs": ["niche_medium", "niche_fine"],
        "extra_categorical_obs": [],
        "extra_continuous_obs": ["transcript_counts", "cell_area", "nucleus_area"],
        "genes": {"enabled": True, "source": "X", "value_dtype": "u16",
                  "values": {"kind": "counts"}},
        "obsm_matrices": [{"name": "IFQUANT", "channel_names": None,
                           "z_score_per_channel": False, "label": "Protein Channels"}],
        "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
        "boundaries": [],
        "images": [],
        "polygons": [],
        "provenance": {"organism": "Mus musculus",
                       "tissue": "Placenta and Fetal-Maternal Interface (gestation day 16.5)",
                       "modality": "Xenium 5K + protein channels; ImmGenMaps cell-type annotation"},
    }


def describe(source: str) -> dict:
    return {"kind": "flat", "h5ad": _h5ad(source), "schema": _schema()}


def run(source: str, out_root: str, *, name=None, unique_name=True, progress=None,
        manifest_lock=None, on_name=None) -> dict:
    """Convert the archive at `source` into `out_root`/datasets/<name>. `on_name(name)`
    is called with the dataset's final name before anything is written there."""
    found = stage(progress, 0, 1)
    if found:
        found(0, "Finding the archive's files")
    h5ad = _h5ad(source)
    if found:
        found(100, f"Found {os.path.basename(h5ad)}")

    from backend.convert import convert
    result = convert(h5ad_path=h5ad, schema=_schema(name or DATASET), out_root=out_root,
                     progress=stage(progress, 1, 100) or (lambda pct, msg="": None),
                     unique_name=unique_name, manifest_lock=manifest_lock, on_name=on_name)
    out_dir = result["out_dir"]
    return {"dataset": os.path.basename(out_dir), "out_dir": out_dir, "result": result}


if __name__ == "__main__":
    main(sys.modules[__name__])
