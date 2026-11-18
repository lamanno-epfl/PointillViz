"""
Xenium output bundle -> one PointillViz-ready .h5ad, a backend.convert schema
and (optionally) a transcripts table, all in the MORPHOLOGY IMAGE'S PIXEL frame.

    python scripts/xenium_to_h5ad.py --bundle <outs dir> --out <dir> [--name N]
                                     [--umap] [--transcripts]

Only the four ``*.zarr.zip`` files and ``experiment.xenium`` are read — the
files Xenium Explorer opens, so the small "xe_outs" download is enough and the
parquet / MEX copies of the same tables are not needed.

What lands in the .h5ad (one row per cell, in the bundle's own cell order):

  X                       gene counts, csr float32 (integer-valued); control
                          probes and codewords are summed into obs, not kept
  obsm['spatial']         cell centroid in MORPHOLOGY PIXELS (µm / pixel_size)
  obsm['protein']         per-cell protein intensities, when the run has a
                          protein panel (dense float32, one column per target)
  obsm['X_umap']          with --umap: from log-normalised gene counts
  obs                     cell_id, cluster (graph-based, gene expression),
                          protein_cluster (graph-based, protein), kmeans_10,
                          n_counts, n_genes, cell_area_um2, nucleus_area_um2,
                          nucleus_count, control_probe_counts,
                          control_codeword_counts
  uns['polygons'][kind]   {coords (N,2) float32, offsets (rows+1,) int64} for
                          'cell' and 'nucleus', integer pixels, one OPEN ring
                          per row (the packer closes them); a cell with several
                          nuclei keeps the largest

Why pixels and not microns. Segmentation boundaries are packed as int8 deltas
of INTEGER coordinates (backend/polygonpack.py), and Xenium's vertices are
integers in exactly one frame: the morphology image's. So the cells go there
too, the image attaches with no transform, and the scale bar reads pixels
(pixel_size is in provenance and on every image layer).

The image itself is NOT put in the .h5ad, where all its channels at full
resolution would be far too large as arrays. It is tiled straight from the
OME-TIFFs afterwards:

    python -m backend.convert --h5ad <out>/<name>.h5ad --schema <out>/<name>.schema.json
    python -m backend.imagefiles attach --dataset datasets/<name> \\
           --image <bundle>/morphology_focus/ch0000_dapi.ome.tif \\
           --name morphology --label Morphology --tile-size 1024
    python -m backend.transcripts attach --dataset datasets/<name> \\
           --table <out>/<name>.transcripts.parquet          # with --transcripts
"""

from __future__ import annotations

import argparse
import json
import os
import time

import numpy as np
import scipy.sparse as sp


def _open(bundle, name):
    import zarr
    path = os.path.join(bundle, name)
    if not os.path.exists(path):
        raise SystemExit(f"{path}: not found — is --bundle a Xenium output directory?")
    return zarr.open(zarr.ZipStore(path, mode="r"), mode="r")


def cell_id_strings(pairs):
    """Xenium cell ids: 8 hex digits of the prefix shifted to a-p, '-', suffix."""
    shift = str.maketrans("0123456789abcdef", "abcdefghijklmnop")
    return np.array([f"{int(p):08x}".translate(shift) + f"-{int(s)}" for p, s in pairs],
                    dtype=object)


def read_groups(analysis, name, n_cells):
    """One clustering as a string array ('Cluster 3'), 'Unassigned' elsewhere."""
    attrs = dict(analysis["cell_groups"].attrs)
    names = list(attrs.get("grouping_names") or [])
    if name not in names:
        return None
    gi = names.index(name)
    g = analysis["cell_groups"][str(gi)]
    indptr, indices = g["indptr"][:], g["indices"][:]
    labels = attrs["group_names"][gi]
    out = np.full(n_cells, "Unassigned", dtype=object)
    for k, lab in enumerate(labels):
        end = indptr[k + 1] if k + 1 < len(indptr) else len(indices)
        out[indices[indptr[k]:end]] = lab
    return out


def read_polygons(cells, set_index, n_cells, px_per_um):
    """(coords float32 (V,2), offsets int64 (n_cells+1,)) for one polygon set."""
    g = cells["polygon_sets"][str(set_index)]
    verts = g["vertices"][:].reshape(-1, g["vertices"].shape[1] // 2, 2)
    nv = g["num_vertices"][:].astype(np.int64)
    owner = g["cell_index"][:].astype(np.int64)
    px = np.rint(verts * px_per_um).astype(np.float32)
    worst = float(np.abs(verts * px_per_um - px).max())
    # Xenium closes its rings (last vertex == first); the packer wants them open.
    last = px[np.arange(px.shape[0]), np.maximum(nv - 1, 0)]
    closed = (nv > 1) & (last == px[:, 0]).all(axis=1)
    nv = nv - closed
    # Shoelace area over the used vertices, to pick one ring per cell.
    mask = np.arange(px.shape[1])[None, :] < nv[:, None]
    x = np.where(mask, px[:, :, 0], 0.0).astype(np.float64)
    y = np.where(mask, px[:, :, 1], 0.0).astype(np.float64)
    idx_next = (np.arange(px.shape[1])[None, :] + 1) % np.maximum(nv[:, None], 1)
    xn = np.take_along_axis(x, idx_next, axis=1)
    yn = np.take_along_axis(y, idx_next, axis=1)
    area = np.abs(np.where(mask, x * yn - xn * y, 0.0).sum(axis=1)) / 2.0
    order = np.lexsort((-area, owner))             # per cell, largest first
    first = np.ones(order.size, bool)
    first[1:] = owner[order][1:] != owner[order][:-1]
    keep = order[first]                            # one polygon per owning cell
    counts = np.zeros(n_cells, np.int64)
    counts[owner[keep]] = nv[keep]
    offsets = np.zeros(n_cells + 1, np.int64)
    np.cumsum(counts, out=offsets[1:])
    coords = np.zeros((int(offsets[-1]), 2), np.float32)
    for p in keep:
        c = owner[p]
        coords[offsets[c]:offsets[c + 1]] = px[p, :nv[p]]
    return coords, offsets, {"n_polygons": int(px.shape[0]), "n_kept": int(keep.size),
                             "max_rounding_px": worst}


def write_transcripts(bundle, out_path, px_per_um, log):
    """transcripts.zarr.zip (level 0 = every molecule) -> parquet in pixels."""
    import pyarrow as pa
    import pyarrow.parquet as pq

    t = _open(bundle, "transcripts.zarr.zip")
    genes = np.array(dict(t.attrs)["gene_names"], dtype=object)
    lvl = t["grids"]["0"]
    schema = pa.schema([("x", pa.float32()), ("y", pa.float32()),
                        ("gene", pa.dictionary(pa.int32(), pa.string())),
                        ("qv", pa.float32())])
    gdict = pa.array(genes.tolist(), pa.string())
    n = 0
    with pq.ParquetWriter(out_path, schema, compression="zstd") as w:
        for i, key in enumerate(sorted(lvl.keys())):
            c = lvl[key]
            loc = c["location"][:]
            if loc.shape[0] == 0:
                continue
            ok = c["valid"][:, 0].astype(bool) if "valid" in c else np.ones(loc.shape[0], bool)
            gi = c["gene_identity"][:, 0].astype(np.int32)[ok]
            w.write_table(pa.table({
                "x": pa.array(loc[ok, 0] * px_per_um, pa.float32()),
                "y": pa.array(loc[ok, 1] * px_per_um, pa.float32()),
                "gene": pa.DictionaryArray.from_arrays(pa.array(gi, pa.int32()), gdict),
                "qv": pa.array(c["quality_score"][:, 0][ok], pa.float32()),
            }, schema=schema))
            n += int(ok.sum())
            if i % 200 == 0:
                log(f"  transcripts: {n:,} molecules")
    return n


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--bundle", required=True, help="Xenium output directory")
    ap.add_argument("--out", required=True, help="where the .h5ad and schema go")
    ap.add_argument("--name", default=None, help="dataset name (default: from the run)")
    ap.add_argument("--title", default=None)
    ap.add_argument("--umap", action="store_true", help="compute a UMAP of the genes")
    ap.add_argument("--transcripts", action="store_true",
                    help="also write <name>.transcripts.parquet (every molecule)")
    args = ap.parse_args()
    t0 = time.time()

    def log(msg):
        print(f"[{time.time() - t0:6.1f}s] {msg}", flush=True)

    import anndata as ad
    import pandas as pd

    with open(os.path.join(args.bundle, "experiment.xenium")) as f:
        exp = json.load(f)
    pixel_size = float(exp["pixel_size"])
    ppu = 1.0 / pixel_size
    name = args.name or "xenium_" + "".join(
        ch if ch.isalnum() else "_" for ch in str(exp.get("region_name") or "run")).strip("_").lower()
    os.makedirs(args.out, exist_ok=True)

    cells = _open(args.bundle, "cells.zarr.zip")
    n = int(dict(cells.attrs)["number_cells"])
    cols = list(dict(cells["cell_summary"].attrs)["column_names"])
    summ = pd.DataFrame(cells["cell_summary"][:], columns=cols)
    log(f"{n:,} cells, pixel size {pixel_size} µm")

    mat = _open(args.bundle, "cell_feature_matrix.zarr.zip")["cell_features"]
    fa = dict(mat.attrs)
    ftypes = np.array(fa["feature_types"], dtype=object)
    fkeys = np.array(fa["feature_keys"], dtype=object)
    fids = np.array(fa["feature_ids"], dtype=object)
    # Stored feature-major: row = feature, column = cell.
    full = sp.csr_matrix((mat["data"][:].astype(np.float32), mat["indices"][:], mat["indptr"][:]),
                         shape=(len(fkeys), n)).T.tocsr()
    is_gene = ftypes == "gene"
    is_prot = ftypes == "protein"
    X = full[:, np.flatnonzero(is_gene)].tocsr()
    X.sort_indices()
    log(f"{int(is_gene.sum())} genes ({X.nnz:,} non-zeros), {int(is_prot.sum())} proteins")

    obs = pd.DataFrame(index=pd.Index(cell_id_strings(cells["cell_id"][:]), name="cell_id"))
    analysis = _open(args.bundle, "analysis.zarr.zip")
    for col, grouping in (("cluster", "gene_expression_graphclust"),
                          ("protein_cluster", "protein_expression_graphclust"),
                          ("kmeans_10", "gene_expression_kmeans_10_clusters")):
        lab = read_groups(analysis, grouping, n)
        if lab is not None:
            order = sorted(set(lab) - {"Unassigned"}, key=lambda s: int(s.split()[-1]))
            cats = order + (["Unassigned"] if "Unassigned" in set(lab) else [])
            obs[col] = pd.Categorical(lab, categories=cats)
    obs["n_counts"] = np.asarray(X.sum(axis=1)).ravel().astype(np.float32)
    obs["n_genes"] = np.diff(X.indptr).astype(np.float32)
    obs["cell_area_um2"] = summ["cell_area"].to_numpy(np.float32)
    obs["nucleus_area_um2"] = summ["nucleus_area"].to_numpy(np.float32)
    obs["nucleus_count"] = summ["nucleus_count"].to_numpy(np.float32)
    for col, kinds in (("control_probe_counts", ("negative_control_probe",)),
                       ("control_codeword_counts", ("negative_control_codeword",
                                                    "unassigned_codeword"))):
        sel = np.flatnonzero(np.isin(ftypes, kinds))
        if sel.size:
            obs[col] = np.asarray(full[:, sel].sum(axis=1)).ravel().astype(np.float32)

    var = pd.DataFrame({"gene_ids": fids[is_gene]}, index=pd.Index(fkeys[is_gene], name="gene"))
    a = ad.AnnData(X=X, obs=obs, var=var)
    a.obsm["spatial"] = (summ[["cell_centroid_x", "cell_centroid_y"]].to_numpy(np.float64)
                         * ppu).astype(np.float32)
    prot_names = fkeys[is_prot].tolist()
    if prot_names:
        a.obsm["protein"] = np.asarray(full[:, np.flatnonzero(is_prot)].todense(), np.float32)
        a.uns["protein_names"] = prot_names

    polys = {}
    for kind, set_name in (("cell", "cell"), ("nucleus", "nucleus")):
        sets = list(dict(cells.attrs).get("polygon_set_names") or [])
        if set_name not in sets:
            continue
        coords, offsets, st = read_polygons(cells, sets.index(set_name), n, ppu)
        polys[kind] = {"coords": coords, "offsets": offsets}
        log(f"{kind} boundaries: {st['n_kept']:,} of {st['n_polygons']:,} rings, "
            f"{coords.shape[0]:,} vertices, rounding <= {st['max_rounding_px']:.4f} px")
    if polys:
        a.uns["polygons"] = polys

    embeddings = []
    if args.umap:
        import scanpy as sc
        b = ad.AnnData(X=X.copy())
        sc.pp.normalize_total(b, target_sum=None)
        sc.pp.log1p(b)
        sc.pp.pca(b, n_comps=min(30, X.shape[1] - 1))
        sc.pp.neighbors(b, n_neighbors=15)
        sc.tl.umap(b, min_dist=0.3)
        a.obsm["X_umap"] = b.obsm["X_umap"].astype(np.float32)
        embeddings.append({"name": "UMAP", "obsm_key": "X_umap"})
        log("UMAP done")

    a.uns["xenium"] = {k: exp[k] for k in ("run_name", "region_name", "panel_name",
                                           "preservation_method", "analysis_sw_version",
                                           "pixel_size", "segmentation_stain")
                       if isinstance(exp.get(k), (str, int, float))}
    h5 = os.path.join(args.out, f"{name}.h5ad")
    a.write_h5ad(h5)
    log(f"wrote {h5}")

    schema = {
        "name": name,
        "title": args.title or str(exp.get("region_name") or name),
        "spatial": {"mode": "2d", "obsm_key": "spatial", "units": "px"},
        "section_obs": None,
        "celltype_obs": "cluster" if "cluster" in obs else None,
        "extra_categorical_obs": [c for c in ("protein_cluster", "kmeans_10") if c in obs],
        "extra_continuous_obs": [c for c in ("n_counts", "n_genes", "cell_area_um2",
                                             "nucleus_area_um2", "nucleus_count",
                                             "control_probe_counts",
                                             "control_codeword_counts") if c in obs],
        "genes": {"enabled": True, "source": "X", "value_dtype": "u16"},
        "obsm_matrices": ([{"name": "protein", "channel_names": prot_names,
                            "z_score_per_channel": True}] if prot_names else []),
        "embeddings": embeddings,
        "images": [],                              # tiled from the OME-TIFFs instead
        "provenance": {
            "organism": str(exp.get("panel_organism") or ""),
            "tissue": str(exp.get("region_name") or ""),
            "modality": "Xenium" + (" + protein" if prot_names else ""),
            "source_h5ad": os.path.abspath(h5),
            "pixel_size_um": pixel_size,
            "panel": str(exp.get("panel_name") or ""),
            "software": str(exp.get("analysis_sw_version") or ""),
        },
    }
    sj = os.path.join(args.out, f"{name}.schema.json")
    with open(sj, "w") as f:
        json.dump(schema, f, indent=2)
    log(f"wrote {sj}")

    if args.transcripts:
        tp = os.path.join(args.out, f"{name}.transcripts.parquet")
        nt = write_transcripts(args.bundle, tp, ppu, log)
        log(f"wrote {tp} ({nt:,} molecules, scale 1.0: already in pixels)")


if __name__ == "__main__":
    main()
