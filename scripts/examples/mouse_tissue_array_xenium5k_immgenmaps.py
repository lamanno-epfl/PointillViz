"""Mouse Tissue Array (Xenium 5K) - ImmGenMaps: an atlas of the slide's tissues; --slide adds the whole slide.

    python scripts/examples/mouse_tissue_array_xenium5k_immgenmaps.py --source DIR [--slide]

The archive holds one .h5ad, the cells of every tissue of one tissue microarray, and
transcripts.parquet, their transcripts.

The atlas has one section per tissue: the .h5ad split by its `tissue` column, with
the cells in µm (obsm['spatial']). `tissue` is also kept per cell, for the Cats tab
and for differential expression between tissues; `tissue_name` labels each section.

With --slide (run(..., slide=True)) the script also builds the whole slide as one
flat dataset, named after the atlas with "_slide": the cells where they lie on the
slide, in morphology-image pixels (obsm['spatial_px']), with their cell and nucleus
boundaries (uns['polygons'], in the same pixels) and the transcripts.
"""

from __future__ import annotations

import functools
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
from _common import find_one, main, stage  # noqa: E402

SLUG = "mouse_tissue_array_xenium5k_immgenmaps"
TITLE = "Mouse Tissue Array (Xenium 5K) - ImmGenMaps"
SLIDE_TITLE = f"{TITLE} (whole slide)"
DATASET = "immgenmaps_tma"
SLIDE_SUFFIX = "_slide"

SPLIT = "tissue"                 # one section per tissue code
COVARIATES = ["tissue_name"]     # the section's label for grouping and the Atlas tab
CONTINUOUS = ["transcript_counts", "total_counts", "cell_area", "nucleus_area", "nucleus_count",
              "control_probe_counts", "control_codeword_counts", "unassigned_codeword_counts",
              "genomic_control_counts", "deprecated_codeword_counts"]
PROVENANCE = {"organism": "Mus musculus", "tissue": "14 tissues, one tissue microarray",
              "modality": "Xenium 5K (mMulti_100g, 5,106 genes)"}
TRANSCRIPT_COLUMNS = {"x": "x_location", "y": "y_location", "gene": "feature_name",
                      "qv": "qv", "cell_id": "cell_id"}

# Share of the whole script's progress taken by the atlas when the slide is built too.
ATLAS_SHARE_WITH_SLIDE = 10.0


def _h5ad(source: str) -> str:
    return os.path.abspath(find_one(source, f"{SLUG}.h5ad"))


def _transcripts(source: str) -> str:
    return os.path.abspath(find_one(source, "transcripts.parquet"))


def _run_facts(h5ad: str) -> tuple[float, str]:
    """(µm per morphology-image pixel, slide id), as the run recorded them in uns['xenium']."""
    import h5py

    with h5py.File(h5ad, "r") as f:
        slide_id = f["uns/xenium/slide_id"][()]
        return (float(f["uns/xenium/pixel_size"][()]),
                slide_id.decode() if isinstance(slide_id, bytes) else str(slide_id))


def _declared_levels(h5ad: str, column: str) -> list[str]:
    import h5py

    with h5py.File(h5ad, "r") as f:
        return [v.decode() if isinstance(v, bytes) else str(v)
                for v in f["obs"][column]["categories"][:]]


def _tissue_report(h5ad: str) -> dict:
    """The atlas scan of the .h5ad split by `tissue`, with `tissue` also a per-cell annotation.

    The split column has one value per section, so the scan lists it as section metadata.
    The atlas keeps it per cell as well (the Cats tab colours by it, and differential
    expression compares two of its levels, which takes a per-cell annotation): every tissue
    the file declares, ordered by number of cells, most first, the order of any per-cell
    annotation of an atlas. Each section's metadata is then what remains: dataset,
    slide_id and tissue_name."""
    from backend.atlas import scan_source

    report = scan_source(h5ad, split_obs=SPLIT)
    report["section_covariates"].pop(SPLIT, None)
    declared = _declared_levels(h5ad, SPLIT)
    counts = dict.fromkeys(declared, 0)
    for f in report["files"]:
        f["covariates"].pop(SPLIT, None)
        counts[f["split"]["value"]] += int(f["n_cells"])
    levels = sorted(declared, key=lambda lvl: -counts[lvl])
    report["categoricals"][SPLIT] = {
        "levels": levels,
        "n_levels": len(levels),
        "identical_across_sections": True,
        "per_file_n_levels": [len(levels)] * len(report["files"]),
        "counts": [counts[lvl] for lvl in levels],
        "too_many": False,
    }
    return report


def _atlas_schema(h5ad: str, name: str, report: dict) -> dict:
    return {
        "name": name,
        "title": TITLE,
        "source_file": h5ad,
        "split_obs": SPLIT,
        "files": [{**f, "label": f["section_id"]} for f in report["files"]],
        "spatial": {"mode": "2d", "obsm_key": "spatial", "units": "µm"},
        "celltype_obs": None,
        "extra_categorical_obs": [SPLIT],
        "extra_continuous_obs": CONTINUOUS,
        "section_covariate_obs": COVARIATES,
        "genes": {"enabled": True, "source": "X", "value_dtype": "u16"},
        "embeddings": [],
        "provenance": {**PROVENANCE, "annotation": "tissue per section; no cell types",
                       "slide": _run_facts(h5ad)[1], "source_h5ad": h5ad},
    }


def _slide_schema(h5ad: str, transcripts: str, name: str) -> dict:
    pixel_size, slide_id = _run_facts(h5ad)
    px_per_um = 1.0 / pixel_size
    return {
        "name": name,
        "title": SLIDE_TITLE,
        "spatial": {"mode": "2d", "obsm_key": "spatial_px", "units": "px"},
        "celltype_obs": None,
        "extra_categorical_obs": [SPLIT],
        "extra_continuous_obs": CONTINUOUS,
        "genes": {"enabled": True, "source": "X", "value_dtype": "u16"},
        "obsm_matrices": [],
        "embeddings": [],
        "polygons": None,                       # every set uns['polygons'] holds: cell, nucleus
        "transcripts": {"path": transcripts, "format": "parquet",
                        "columns": dict(TRANSCRIPT_COLUMNS), "scale": px_per_um},
        "provenance": {**PROVENANCE, "pixel_size_um": 1 / px_per_um, "slide": slide_id,
                       "source_h5ad": h5ad},
    }


def describe(source: str, *, slide: bool = False) -> dict:
    """The atlas the script builds, and with `slide` the whole-slide dataset too."""
    h5ad = _h5ad(source)
    out = {"kind": "atlas", "h5ad": h5ad,
           "schema": _atlas_schema(h5ad, DATASET, _tissue_report(h5ad))}
    if slide:
        out["slide"] = {"kind": "flat", "h5ad": h5ad,
                        "schema": _slide_schema(h5ad, _transcripts(source), DATASET + SLIDE_SUFFIX)}
    return out


def run(source: str, out_root: str, *, name=None, unique_name=True, progress=None,
        manifest_lock=None, on_name=None, slide: bool = False) -> dict:
    """Build the atlas; with `slide`, the whole-slide dataset as well (named after the
    atlas's requested name plus "_slide"). `manifest_lock` and `on_name` go to
    build_atlas() and convert() as given, so `on_name(name)` is called with each
    dataset's name before anything is written into its folder. Returns the atlas's
    {dataset, out_dir, result}, with the slide's under "slide"."""
    from backend.atlas import build_atlas
    from backend.convert import convert, reserve_unique_dataset_name

    h5ad = _h5ad(source)
    transcripts = _transcripts(source) if slide else None
    base = name or DATASET
    split_at = ATLAS_SHARE_WITH_SLIDE if slide else 100.0

    atlas_progress = stage(progress, 0.0, split_at)
    if atlas_progress:
        atlas_progress(0, f"Scanning {os.path.basename(h5ad)} by {SPLIT}")
    report = _tissue_report(h5ad)
    # build_atlas writes into the folder of its name; a free name is claimed first.
    atlas_name = reserve_unique_dataset_name(out_root, base) if unique_name else base
    schema = _atlas_schema(h5ad, atlas_name, report)
    try:
        result = build_atlas({**schema, "_scan": report}, out_root, progress=atlas_progress,
                             max_workers=min(8, os.cpu_count() or 1),
                             manifest_lock=manifest_lock, on_name=on_name)
    except BaseException:
        if unique_name:                         # the folder claimed above, while still empty
            try:
                os.rmdir(os.path.join(out_root, "datasets", atlas_name))
            except OSError:
                pass
        raise
    out = {"dataset": os.path.basename(result["out_dir"]), "out_dir": result["out_dir"],
           "result": result}

    if slide:
        slide_progress = stage(progress, split_at, 100.0)
        res = convert(h5ad_path=h5ad, schema=_slide_schema(h5ad, transcripts, base + SLIDE_SUFFIX),
                      out_root=out_root, progress=slide_progress, unique_name=unique_name,
                      manifest_lock=manifest_lock, on_name=on_name)
        out["slide"] = {"dataset": os.path.basename(res["out_dir"]), "out_dir": res["out_dir"],
                        "result": res}
    return out


if __name__ == "__main__":
    if "--slide" in sys.argv[1:]:
        sys.argv.remove("--slide")
        run = functools.partial(run, slide=True)
        describe = functools.partial(describe, slide=True)
    main(sys.modules[__name__])
