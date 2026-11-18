"""Mouse 3D E7 Embryo (cycleHCR): convert the example archive into a dataset.

    python scripts/examples/mouse_3d_e7_embryo_cyclehcr.py --source DIR \
        [--out-root ROOT] [--name NAME]
    python scripts/examples/mouse_3d_e7_embryo_cyclehcr.py --source DIR --describe

DIR is the extracted archive. Its one data file, mouse_3d_e7_embryo_cyclehcr.h5ad,
holds transcripts per cell in X (254 genes), cell centres in µm in
obsm['spatial'] (x, y, z), the publication's clusters in obs['cluster'] and its
UMAP in obsm['X_umap'].
"""

from __future__ import annotations

import copy
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _common import find_one, main, stage  # noqa: E402  (puts the checkout on sys.path)

SLUG = "mouse_3d_e7_embryo_cyclehcr"
TITLE = "Mouse 3D E7 Embryo (cycleHCR)"
DATASET = "e7embryo_3d"

SCHEMA = {
    "name": DATASET,
    "title": TITLE,
    "spatial": {"mode": "3d", "obsm_key": "spatial", "units": "µm"},
    "section_obs": None,
    "celltype_obs": "cluster",
    "extra_categorical_obs": [],
    "extra_continuous_obs": ["total_counts", "n_genes_by_counts"],
    "genes": {"enabled": True, "source": "X", "value_dtype": "u16"},
    "obsm_matrices": [],
    "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
    "provenance": {"organism": "Mus musculus", "tissue": "Embryo (E7)",
                   "modality": "cycleHCR (3D spatial)"},
}


def _h5ad(source: str) -> str:
    return find_one(source, f"{SLUG}.h5ad")


def _schema(name: str | None = None) -> dict:
    schema = copy.deepcopy(SCHEMA)
    if name:
        schema["name"] = name
    return schema


def describe(source: str) -> dict:
    """What the conversion reads and builds."""
    return {"kind": "flat", "h5ad": _h5ad(source), "schema": _schema()}


def run(source: str, out_root: str, *, name: str | None = None, unique_name: bool = True,
        progress=None, manifest_lock=None, on_name=None) -> dict:
    """Convert the archive in `source` into `out_root`/datasets/<name>."""
    from backend.convert import convert

    h5ad = _h5ad(source)
    result = convert(h5ad_path=h5ad, schema=_schema(name), out_root=out_root,
                     progress=stage(progress, 0, 100), unique_name=unique_name,
                     manifest_lock=manifest_lock, on_name=on_name)
    return {"dataset": os.path.basename(result["out_dir"]), "out_dir": result["out_dir"],
            "result": result}


if __name__ == "__main__":
    main(sys.modules[__name__])
