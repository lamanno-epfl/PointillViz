"""Human 3D HER2+ Breast Cancer (IMC): convert the example archive into a dataset.

    python scripts/examples/human_3d_her2_breast_cancer_imc.py --source DIR \
        [--out-root ROOT] [--name NAME]
    python scripts/examples/human_3d_her2_breast_cancer_imc.py --source DIR --describe

DIR is the extracted archive. Its one data file, human_3d_her2_breast_cancer_imc.h5ad,
holds the 25 protein channels per cell in X (winsorised mean ion counts) and as
arcsinh values in obsm['protein'], cell centroids in µm in obsm['spatial']
(x, y, z), a UMAP in obsm['X_umap'], and the cell types in obs['cell_type'],
which nest in obs['cell_type_broad']: the two levels become one cell-type
hierarchy.
"""

from __future__ import annotations

import copy
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _common import find_one, main, stage  # noqa: E402  (puts the checkout on sys.path)

SLUG = "human_3d_her2_breast_cancer_imc"
TITLE = "Human 3D HER2+ Breast Cancer (IMC)"
DATASET = "kuett_her2_3d"

CHANNELS = [
    "CK5", "CK19", "CK8/18", "CD68", "CK14", "SMA", "Vimentin", "CD138", "CD3",
    "phospho-H3", "HER2 (bis)", "CD44", "CD45", "CD20", "CD8a", "Collagen I", "Ki-67",
    "pS6", "vWF+ CD31", "E/P-Cadherin", "CK7", "panCK", "cPARP+cCasp3", "Histone H3",
    "Ir193",
]

SCHEMA = {
    "name": DATASET,
    "title": TITLE,
    "spatial": {"mode": "3d", "obsm_key": "spatial", "units": "µm"},
    "section_obs": None,
    "celltype_obs": "cell_type",
    "celltype_hierarchy_obs": ["cell_type_broad"],
    "extra_categorical_obs": ["cell_type_broad", "cluster_label", "leiden",
                              "curated_invasive_front", "edge_truncated"],
    "extra_continuous_obs": ["volume_um3", "cell_area", "equiv_diameter_um", "n_z_planes",
                             "z_extent_um", "elongation_xy", "dna_content",
                             "proliferation_ki67", "apoptosis_cparp_ccasp3", "mtor_ps6",
                             "total_intensity", "n_channels_detected"],
    "genes": {"enabled": True, "source": "X", "value_dtype": "f32"},
    "obsm_matrices": [{"name": "protein", "channel_names": CHANNELS,
                       "z_score_per_channel": False}],
    "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
    "provenance": {"organism": "Homo sapiens", "tissue": "Breast — HER2+ ductal carcinoma",
                   "modality": "3D imaging mass cytometry (Kuett et al. 2022, model201710)"},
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
