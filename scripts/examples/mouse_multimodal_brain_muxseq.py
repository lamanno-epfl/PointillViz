"""Mouse Multi-modal Brain (MuxSeq): convert the example archive into a dataset.

    python scripts/examples/mouse_multimodal_brain_muxseq.py --source DIR \
        [--out-root ROOT] [--name NAME]
    python scripts/examples/mouse_multimodal_brain_muxseq.py --source DIR --describe

DIR is the extracted archive. Its one data file, mouse_multimodal_brain_muxseq.h5ad
(as scripts/muxseq_to_h5ad.py writes it from GEO GSE263333), holds RNA counts
in X, protein counts in obsm['protein'], one gene-activity matrix per chromatin
mark in obsm['<mark>_gene_activity'], spot centres in µm in obsm['X_spatial'],
the five modalities in uns['modalities'] (read with "modalities": "auto") and
the tissue image at 1 µm per pixel in uns['spatial'], which becomes the
dataset's image layer.
"""

from __future__ import annotations

import copy
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from _common import find_one, main, stage  # noqa: E402  (puts the checkout on sys.path)

SLUG = "mouse_multimodal_brain_muxseq"
TITLE = "Mouse Multi-modal Brain (MuxSeq)"
DATASET = "muxseq_5m_brain"

PROTEINS = [
    "CD133", "CD140a", "CD4", "CD8a", "CD366", "CD279", "Ly-6C", "CD11b", "Ly-6G",
    "CD49f", "CD44", "CD54", "CD90.2", "CD73", "CD49d", "CD200", "CD19", "CD45", "CD25",
    "CD45R_B220", "CD102", "CD115", "CD11c", "CD21_CD35", "CD23", "CD43", "CD5",
    "CD62L", "CD93", "F4-80", "FceRIa", "I-A_I-E", "NK-1.1", "Siglec_H", "TCRb",
    "TCRgd", "TER-119", "Ly-6A_E", "CD45.2", "CD3", "CD274", "CD27", "CD20", "CD357",
    "CD137", "CD134", "CD69", "CD127", "CD86", "CD103", "CD64", "CD150", "CD24",
    "Integrin-b7", "CD106", "CD8b", "KLRG1", "CD223", "CD163", "CD49b", "CD172a",
    "CD48", "CD170", "CD169_Siglec-1", "CD71", "CD41", "IgM", "CD301a", "CD304", "CD36",
    "CD38", "CD55", "CD63", "CD68", "CD79b", "CD83", "CX3CR1", "CD301b", "Tim-4",
    "XCR1", "CD29", "IgD", "CD11a", "CD200R", "CD200R3", "CD138", "CD317", "CD9",
    "CD371", "CD22", "IL-33Ra", "Ly49H", "Ly49D", "Ly-49A", "CD185", "CD49a", "CD1d",
    "CD226", "CD199", "JAML", "CD272", "PIR-A_B", "CD26", "CD270", "CD2", "CD120b",
    "CD40", "CD31", "CD107a", "CD61", "VISTA", "CD186", "CD159a", "Ly108", "CD160",
    "CD85k", "CD51", "CD94", "CD205", "CD155", "CD81",
]

SCHEMA = {
    "name": DATASET,
    "title": TITLE,
    "spatial": {"mode": "2d", "obsm_key": "X_spatial", "units": "µm"},
    "section_obs": None,
    "celltype_obs": "cell_type",
    "extra_categorical_obs": ["leiden_RNA", "leiden_ATAC", "leiden_H3K27ac",
                              "leiden_H3K27me3", "leiden_Protein"],
    "extra_continuous_obs": ["n_umi", "n_genes", "n_adt", "protein_isotype_mean",
                             "n_frag_ATAC", "n_frag_H3K27ac", "n_frag_H3K27me3"],
    "genes": {"enabled": True, "source": "X"},
    # The proteins also as a dense matrix, so the Obsm tab lists them.
    "obsm_matrices": [{"name": "protein", "channel_names": PROTEINS,
                       "z_score_per_channel": False}],
    "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
    "modalities": "auto",
    # A spot's radius is half the 40-µm pitch, so neighbouring spots touch, as
    # in the publication's maps.
    "display": {"cell_radius": 20.0},
    "provenance": {"organism": "Mus musculus",
                   "tissue": "Brain (adult, 5 months, EAE model; coronal hemisphere)",
                   "modality": "Spatial-Mux-seq", "geo": "GSE263333"},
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
