"""
Spatial-Mux-seq (Guo et al. 2025, Nat Methods 22:520) raw files -> one
PointillViz-ready .h5ad per sample, plus a backend.convert schema.

    python scripts/muxseq_to_h5ad.py --sample <sample>
                                     [--raw-dir R] [--gtf G] [--out D]

What lands in the .h5ad (in-tissue spots only, one spot = one "cell"):

  X                       RNA UMI counts, csr float32 (integer-valued)
  var_names / gene_ids    unique gene symbols / unversioned Ensembl ids
  obsm['X_spatial']       spot centre in µm, image frame (x = pxl_col, y = pxl_row)
  obsm['protein']         DataFrame of ADT counts; isotype controls removed
                          (their per-spot mean is obs['protein_isotype_mean'])
  obsm['<mark>_gene_activity']
                          csr int32, n_spots x n_vars, aligned to var: Tn5 cut
                          sites of the mark's fragments in [TSS-2kb, TES]
  obsm['X_umap']          from RNA
  obs                     n_umi, n_genes, n_adt, n_frag_<mark>, array_row/col,
                          leiden_<Modality>, cell_type (= leiden_RNA)
  uns['modalities']       what each matrix is (read by backend.introspect)
  uns['spatial'][sample]  tissue image resampled to 1 µm/px, so scalef 1.0
                          registers it with the µm coordinates

Barcodes are used as given in every file: that way the per-spot library sizes
of RNA, protein and every mark correlate, and with the two 8-mers swapped they
do not (the A and B sets are the same 100 8-mers, so a swapped barcode is
still "valid" and set membership proves nothing).
"""

from __future__ import annotations

import argparse
import glob
import gzip
import io
import json
import os
import tarfile
import time

import numpy as np
import pandas as pd
import scipy.io as sio
import scipy.sparse as sp

DEFAULT_RAW = "/mnt/uplamanno/scratch/alireza/SpatialMuxSeq_GSE263333/raw"

SAMPLES = {
    "5M_20um": dict(
        stem="SpatialMuxSeq_5M_brain", name="muxseq_5m_brain",
        title="Spatial-Mux-seq brain",
        tissue="Brain (adult, 5 months, EAE model; coronal hemisphere)"),
    "ME13_20um": dict(
        stem="SpatialMuxSeq_ME13_embryo", name="muxseq_me13_embryo",
        title="Spatial-Mux-seq E13 embryo",
        tissue="Embryo (E13)"),
}

# Chromatin readout -> mark class used by the multi-omics state maps.
MARK_CLASS = {"ATAC": "accessibility", "H3K27ac": "active", "H3K4me3": "active",
              "H3K4me1": "active", "H3K27me3": "repressive", "H3K9me3": "repressive"}

UPSTREAM_BP = 2000          # gene-activity window = [TSS - 2 kb, TES]
BIN_BP = 5000               # genome bins for the chromatin LSI embedding
LSI_TOP_BINS = 50000        # most-detected bins kept for LSI
CHROMS = [f"chr{i}" for i in range(1, 20)] + ["chrX", "chrY"]   # chrM, *_random, chrUn_* dropped

# CITE-seq-Count lost the Greek letters of these TotalSeq names; "/" cannot
# appear in an HDF5 member name (obsm['protein'] columns are datasets).
ADT_RENAME = {"TCR_chain": "TCRb", "TCR_": "TCRgd", "Fc_RI": "FceRIa",
              "integrin_7": "Integrin-b7", "IL-33R?": "IL-33Ra", "F4/80": "F4-80"}

# ADT (after ADT_RENAME) -> mouse gene symbol, for the TotalSeq-A mouse panel
# and a custom panel. Only entries whose gene is in var are written.
ADT_GENE = {
    "B220": "Ptprc", "CD45R_B220": "Ptprc", "CD45": "Ptprc", "CD45.2": "Ptprc",
    "CD3": "Cd3e", "CD4": "Cd4", "CD8a": "Cd8a", "CD8b": "Cd8b1", "CD5": "Cd5",
    "CD2": "Cd2", "CD19": "Cd19", "CD20": "Ms4a1", "CD22": "Cd22", "CD79b": "Cd79b",
    "CD21_CD35": "Cr2", "CD23": "Fcer2a", "IgM": "Ighm", "IgD": "Ighd",
    "CD11a": "Itgal", "CD11b": "Itgam", "CD11c": "Itgax", "CD29": "Itgb1",
    "CD41": "Itga2b", "CD49a": "Itga1", "CD49b": "Itga2", "CD49d": "Itga4",
    "CD49f": "Itga6", "CD51": "Itgav", "CD61": "Itgb3", "CD103": "Itgae",
    "Integrin-b7": "Itgb7", "CD31": "Pecam1", "CD34": "Cd34", "CD133": "Prom1",
    "CD140a": "Pdgfra", "CD90.1": "Thy1", "CD90.2": "Thy1", "CD9": "Cd9",
    "CD24": "Cd24a", "CD36": "Cd36", "CD38": "Cd38", "CD44": "Cd44",
    "CD48": "Cd48", "CD54": "Icam1", "CD102": "Icam2", "CD106": "Vcam1",
    "CD55": "Cd55", "CD63": "Cd63", "CD68": "Cd68", "CD71": "Tfrc",
    "CD73": "Nt5e", "CD81": "Cd81", "CD93": "Cd93", "CD107a": "Lamp1",
    "CD155": "Pvr", "CD172a": "Sirpa", "CD200": "Cd200", "CD200R": "Cd200r1",
    "CD200R3": "Cd200r3", "CD26": "Dpp4", "CD138": "Sdc1", "CD304": "Nrp1",
    "CD115": "Csf1r", "CD64": "Fcgr1", "CD163": "Cd163",
    "CX3CR1": "Cx3cr1", "CD169_Siglec-1": "Siglec1", "CD170": "Siglecf",
    "F4-80": "Adgre1",
    "Siglec_H": "Siglech", "CD301a": "Clec10a", "CD301b": "Mgl2",
    "Tim-4": "Timd4", "XCR1": "Xcr1", "CD205": "Ly75", "CD86": "Cd86",
    "CD83": "Cd83", "CD40": "Cd40", "I-A_I-E": "H2-Ab1", "CD1d": "Cd1d1",
    "CD317": "Bst2", "CD371": "Clec12a", "CD85k": "Lilrb4a", "FceRIa": "Fcer1a",
    "Ly-6C": "Ly6c1", "Ly-6G": "Ly6g", "Ly-6A_E": "Ly6a", "TER-119": "Ly76",
    "NK-1.1": "Klrb1c", "CD94": "Klrd1", "CD159a": "Klrc1", "KLRG1": "Klrg1",
    "Ly49H": "Klra8", "Ly49D": "Klra4", "Ly-49A": "Klra1", "CD160": "Cd160",
    "CD226": "Cd226", "Ly108": "Slamf6", "CD150": "Slamf1", "TCRb": "Trbc2",
    "CD25": "Il2ra", "CD127": "Il7r", "CD69": "Cd69", "CD62L": "Sell",
    "CD43": "Spn", "CD27": "Cd27", "CD134": "Tnfrsf4", "CD137": "Tnfrsf9",
    "CD357": "Tnfrsf18", "CD270": "Tnfrsf14", "CD120b": "Tnfrsf1b",
    "CD272": "Btla", "CD274": "Cd274", "CD279": "Pdcd1", "CD366": "Havcr2",
    "CD223": "Lag3", "VISTA": "Vsir", "CD185": "Cxcr5", "CD186": "Cxcr6",
    "CD199": "Ccr9", "JAML": "Amica1", "IL-33Ra": "Il1rl1",
}


def log(msg):
    print(f"[{time.strftime('%H:%M:%S')}] {msg}", flush=True)


# ---------------------------------------------------------------------------
# Raw readers
# ---------------------------------------------------------------------------

def _one(pattern):
    hits = sorted(glob.glob(pattern))
    if len(hits) != 1:
        raise FileNotFoundError(f"expected one file for {pattern}, found {hits}")
    return hits[0]


def _tar_read(tar_path, basename):
    """Bytes of the member called `basename` (paths inside differ per tarball)."""
    with tarfile.open(tar_path, "r:gz") as t:
        for m in t.getmembers():
            if m.isfile() and os.path.basename(m.name) == basename:
                return t.extractfile(m).read()
    raise FileNotFoundError(f"{basename} not in {tar_path}")


def read_positions(spatial_tar):
    """Visium-style tissue_positions_list.csv (no header) -> all spots."""
    raw = _tar_read(spatial_tar, "tissue_positions_list.csv")
    cols = ["barcode", "in_tissue", "array_row", "array_col", "pxl_row", "pxl_col"]
    pos = pd.read_csv(io.BytesIO(raw), header=None, names=cols)
    if str(pos.iloc[0, 0]) == "barcode":                 # tolerate a header row
        pos = pos.iloc[1:].reset_index(drop=True)
    for c in cols[1:]:
        pos[c] = pd.to_numeric(pos[c])
    return pos


def read_10x(tar_path):
    """(barcodes x features csr int, barcodes, feature table) from an mtx tarball."""
    bcs = pd.read_csv(io.BytesIO(gzip.decompress(_tar_read(tar_path, "barcodes.tsv.gz"))),
                      header=None)[0].astype(str).values
    feats = pd.read_csv(io.BytesIO(gzip.decompress(_tar_read(tar_path, "features.tsv.gz"))),
                        header=None, sep="\t")
    M = sio.mmread(io.BytesIO(gzip.decompress(_tar_read(tar_path, "matrix.mtx.gz"))))
    return sp.csr_matrix(M.T), bcs, feats


def reindex_rows(M, from_bcs, to_bcs):
    """Rows of M (labelled from_bcs) in to_bcs order; absent barcodes -> zero rows."""
    where = pd.Series(np.arange(len(to_bcs)), index=to_bcs).reindex(from_bcs).values
    C = M.tocoo()
    dst = where[C.row]
    ok = ~np.isnan(dst)
    return sp.csr_matrix((C.data[ok], (dst[ok].astype(np.int64), C.col[ok])),
                         shape=(len(to_bcs), M.shape[1]))


def read_gtf_genes(gtf):
    g = pd.read_csv(gtf, sep="\t", comment="#", header=None, usecols=[0, 2, 3, 4, 6, 8],
                    names=["chr", "feat", "start", "end", "strand", "attr"])
    g = g[g.feat == "gene"].reset_index(drop=True)
    g["gene_id"] = g.attr.str.extract(r'gene_id "([^".]+)')[0]
    g["gene_name"] = g.attr.str.extract(r'gene_name "([^"]+)"')[0]
    g["start"] -= 1                                     # GTF 1-based closed -> 0-based half-open
    plus = (g.strand == "+").values
    g["ws"] = np.maximum(np.where(plus, g.start - UPSTREAM_BP, g.start), 0)
    g["we"] = np.where(plus, g.end, g.end + UPSTREAM_BP)
    return g.drop(columns=["attr", "feat"])


def gene_windows(gtf_genes, var_ids, var_names):
    """One window per var column that has a GTF gene: match by unversioned
    Ensembl id, then by a unique symbol."""
    g = gtf_genes.drop_duplicates("gene_id")
    by_id = pd.Series(np.arange(len(g)), index=g.gene_id.values)
    row = by_id.reindex(var_ids).values
    uniq = g.drop_duplicates("gene_name", keep=False)
    by_name = pd.Series(np.arange(len(g))[g.index.isin(uniq.index)], index=uniq.gene_name.values)
    miss = np.isnan(row)
    row[miss] = by_name.reindex(np.asarray(var_names)[miss]).values
    col = np.where(~np.isnan(row))[0]
    w = g.iloc[row[col].astype(int)][["chr", "ws", "we"]].reset_index(drop=True)
    w["col"] = col
    n_id, n_name = int((~miss).sum()), int((~np.isnan(row) & miss).sum())
    return w[w.chr.isin(CHROMS)].reset_index(drop=True), n_id, n_name


def read_fragments(path, bc2spot):
    """In-tissue fragments as {chrom: (cut_sites, spot)} + fragments per spot.

    Both fragment ends are Tn5 insertions: `start` and `end - 1` (0-based).
    The 5th column (duplicate reads) is ignored — fragments are counted once."""
    f = pd.read_csv(path, sep="\t", header=None, usecols=[0, 1, 2, 3], comment="#",
                    names=["chr", "s", "e", "bc"], engine="c",
                    dtype={"chr": "category", "s": np.int32, "e": np.int32, "bc": "category"})
    code2spot = bc2spot.reindex(f.bc.cat.categories.astype(str)).fillna(-1).astype(np.int64).values
    spot = code2spot[f.bc.cat.codes.values]
    n_frag = np.bincount(spot[spot >= 0], minlength=len(bc2spot))
    ccode = f.chr.cat.codes.values
    out = {}
    for ci, ch in enumerate(f.chr.cat.categories):
        if ch not in CHROMS:
            continue
        m = (ccode == ci) & (spot >= 0)
        if not m.any():
            continue
        ins = np.concatenate([f.s.values[m], f.e.values[m] - 1])
        sid = np.concatenate([spot[m], spot[m]]).astype(np.int32)
        o = np.argsort(ins, kind="stable")
        out[ch] = (ins[o], sid[o])
    return out, n_frag, len(f)


def gene_activity(cuts, windows, n_spots, n_vars):
    """csr int32 (n_spots x n_vars): cut sites falling in each gene window."""
    rows, cols = [], []
    for ch, w in windows.groupby("chr"):
        if ch not in cuts:
            continue
        ins, sid = cuts[ch]
        lo = np.searchsorted(ins, w.ws.values, "left")
        hi = np.searchsorted(ins, w.we.values, "left")
        n = hi - lo
        if n.sum() == 0:
            continue
        # indices lo..hi-1 of every window, flattened
        idx = np.repeat(lo - np.concatenate([[0], np.cumsum(n)[:-1]]), n) + np.arange(n.sum())
        rows.append(sid[idx])
        cols.append(np.repeat(w.col.values, n).astype(np.int32))
    r = np.concatenate(rows) if rows else np.zeros(0, np.int32)
    c = np.concatenate(cols) if cols else np.zeros(0, np.int32)
    M = sp.csr_matrix((np.ones(len(r), np.int32), (r, c)), shape=(n_spots, n_vars))
    M.sum_duplicates()
    return M


def bin_matrix(cuts, n_spots):
    """Binary spot x 5-kb-bin matrix over the canonical chromosomes (for LSI)."""
    rows, cols, off = [], [], 0
    for ch in CHROMS:
        if ch not in cuts:
            continue
        ins, sid = cuts[ch]
        b = ins // BIN_BP
        rows.append(sid)
        cols.append(off + b)
        off += int(b.max()) + 1
    M = sp.csr_matrix((np.ones(sum(len(r) for r in rows), np.float32),
                       (np.concatenate(rows), np.concatenate(cols))), shape=(n_spots, off))
    M.sum_duplicates()
    M.data[:] = 1.0
    return M


# ---------------------------------------------------------------------------
# Embeddings and clustering (import-time, so the viewer never computes them)
# ---------------------------------------------------------------------------

def rna_embedding(X, names, n_pcs=30):
    """Analytic Pearson residuals (Lause 2021) on 2000 HVGs, then PCA.

    Residuals rather than normalize_total + log1p, under which PC1 can track
    log UMI depth and Leiden then splits spots by depth."""
    import anndata as ad
    import scanpy as sc
    r = ad.AnnData(X.astype(np.float32))
    r.var_names = names
    sc.experimental.pp.highly_variable_genes(r, flavor="pearson_residuals", n_top_genes=2000)
    hv = r.var.highly_variable.values & ~r.var_names.str.startswith("mt-")
    r = r[:, hv].copy()
    sc.experimental.pp.normalize_pearson_residuals(r)
    return sc.pp.pca(r.X, n_comps=n_pcs, random_state=0)


def lsi_embedding(B, n_comp=30):
    """Signac-style TF-IDF + truncated SVD on binary bins; component 1 tracks
    sequencing depth and is dropped."""
    from sklearn.decomposition import TruncatedSVD
    df = np.diff(B.tocsc().indptr)
    keep = np.argsort(-df)[:LSI_TOP_BINS]
    keep = np.sort(keep[df[keep] >= 5])
    B = B[:, keep].tocsr()
    rs = np.asarray(B.sum(1)).ravel()
    T = sp.diags(1.0 / np.maximum(rs, 1)) @ B @ sp.diags(B.shape[0] / df[keep])
    T = T.tocsr()
    T.data = np.log1p(T.data * 1e4)
    Z = TruncatedSVD(n_comp + 1, random_state=0).fit_transform(T)
    depth_r = abs(np.corrcoef(Z[:, 0], np.log1p(rs))[0, 1])
    Z = Z[:, 1:]
    return (Z - Z.mean(0)) / (Z.std(0) + 1e-9), len(keep), depth_r


def protein_embedding(P):
    """Seurat-style per-spot CLR, per-protein z-score, PCA; components that
    track log ADT depth (|r| > 0.5) are dropped, as LSI drops component 1."""
    from sklearn.decomposition import PCA
    P = np.asarray(P, np.float64)
    clr = np.log1p(P / np.exp(np.log1p(P).mean(1, keepdims=True)))
    z = (clr - clr.mean(0)) / (clr.std(0) + 1e-9)
    Z = PCA(min(21, P.shape[1] - 1), random_state=0).fit_transform(z)
    depth = np.log1p(P.sum(1))
    r = np.array([abs(np.corrcoef(Z[:, i], depth)[0, 1]) for i in range(Z.shape[1])])
    return Z[:, r <= 0.5][:, :20], int((r > 0.5).sum())


def leiden_auto(Z, lo=8, hi=15, want_umap=False):
    """Leiden on a 15-NN graph; the resolution whose cluster count is in
    [lo, hi] and closest to the middle wins. Labels "0".. by decreasing size."""
    import anndata as ad
    import scanpy as sc
    t = ad.AnnData(np.zeros((len(Z), 0), np.float32))
    t.obsm["Z"] = np.asarray(Z, np.float32)
    # Exact kNN: pynndescent's JIT compilation alone costs more than the
    # exact search at this size.
    sc.pp.neighbors(t, use_rep="Z", n_neighbors=15, random_state=0, transformer="sklearn")
    mid, best = (lo + hi) / 2, None
    for res in (0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0, 2.5, 3.0):
        sc.tl.leiden(t, resolution=res, key_added="l", flavor="igraph",
                     n_iterations=2, directed=False, random_state=0)
        n = t.obs["l"].nunique()
        score = (0 if lo <= n <= hi else 1, abs(n - mid))
        if best is None or score < best[0]:
            best = (score, res, t.obs["l"].astype(str).values.copy())
        if n > hi:                                  # counts only grow from here
            break
    _, res, lab = best
    order = pd.Series(lab).value_counts().index
    lab = pd.Series(lab).map({c: str(i) for i, c in enumerate(order)}).values
    umap = None
    if want_umap:
        sc.tl.umap(t, random_state=0)
        umap = t.obsm["X_umap"].astype(np.float32)
    return lab, res, umap


# ---------------------------------------------------------------------------
# h5ad post-processing with h5py
# ---------------------------------------------------------------------------

def finish_h5(path, sid, img, mod_order):
    """Add the image as gzip (rows, cols, 1) chunks — one chunk = one channel
    of one band, the layout backend/imagepyramid.py decompresses directly —
    and store uns/modalities in creation order."""
    import h5py
    with h5py.File(path, "r+") as f:
        g = f[f"uns/spatial/{sid}/images"]
        H, W = img.shape[:2]
        d = g.create_dataset("hires", data=img, chunks=(min(512, H), min(512, W), 1),
                             compression="gzip", compression_opts=4, shuffle=False)
        d.attrs["encoding-type"] = "array"
        d.attrs["encoding-version"] = "0.2.0"
        # h5py lists group members alphabetically unless the group tracks
        # creation order; the viewer shows modalities in this order.
        src, tmp = "uns/modalities", "uns/_modalities_ordered"
        ng = f.create_group(tmp, track_order=True)
        for k, v in f[src].attrs.items():
            ng.attrs[k] = v
        for k in mod_order:
            f.move(f"{src}/{k}", f"{tmp}/{k}")
        del f[src]
        f.move(tmp, src)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def build(sample, raw_dir, gtf, out_dir, pitch_um=40.0):
    import anndata as ad
    import cv2
    from PIL import Image

    cfg = SAMPLES[sample]
    t0 = time.time()
    R = lambda pat: _one(os.path.join(raw_dir, f"*_{sample}_{pat}"))

    # --- spots and geometry ------------------------------------------------
    spatial_tar = R("spatial.tar.gz")
    pos_all = read_positions(spatial_tar)
    px_r = np.polyfit(pos_all.array_row, pos_all.pxl_row, 1)[0]
    px_c = np.polyfit(pos_all.array_col, pos_all.pxl_col, 1)[0]
    px_per_spot = (abs(px_r) + abs(px_c)) / 2
    um_per_px = pitch_um / px_per_spot
    pos = pos_all[pos_all.in_tissue == 1].reset_index(drop=True)
    bcs = pos.barcode.astype(str).values
    bc2spot = pd.Series(np.arange(len(bcs)), index=bcs)
    n = len(bcs)
    log(f"{sample}: {n} in-tissue of {len(pos_all)} spots; {px_per_spot:.3f} px/spot "
        f"(row {px_r:.3f}, col {px_c:.3f}) -> {um_per_px:.4f} µm/px at {pitch_um} µm pitch")

    # --- RNA -----------------------------------------------------------------
    M, rbcs, feats = read_10x(R("RNA.tar.gz"))
    X = reindex_rows(M, rbcs, bcs).astype(np.float32)
    var = pd.DataFrame({"gene_ids": feats[0].astype(str).str.split(".").str[0].values},
                       index=ad.utils.make_index_unique(pd.Index(feats[1].astype(str).values)))
    log(f"RNA: {X.shape[1]} features, {len(set(rbcs) & set(bcs))}/{n} spots present")

    obs = pd.DataFrame(index=pd.Index(bcs, name="barcode"))
    obs["array_row"] = pos.array_row.astype(np.int32).values
    obs["array_col"] = pos.array_col.astype(np.int32).values
    obs["n_umi"] = np.asarray(X.sum(1)).ravel().astype(np.int32)
    obs["n_genes"] = np.diff(X.indptr).astype(np.int32)

    a = ad.AnnData(X=X, obs=obs, var=var)
    a.obsm["X_spatial"] = (pos[["pxl_col", "pxl_row"]].values * um_per_px).astype(np.float32)

    # --- protein ---------------------------------------------------------------
    Pm, pbcs, pfeats = read_10x(R("protein.tar.gz"))
    pnames = [ADT_RENAME.get(s, s) for s in pfeats[0].astype(str).str.rsplit("-", n=1).str[0]]
    P = reindex_rows(Pm, pbcs, bcs).toarray().astype(np.int32)
    keep = np.array([s not in ("unmapped", "-", "") for s in pnames])
    iso = np.array(["isotype" in s.lower() for s in pnames])
    ab = keep & ~iso
    ab_names = pd.Index(np.array(pnames)[ab])
    if ab_names.has_duplicates:
        ab_names = pd.Index(ad.utils.make_index_unique(ab_names))
    a.obsm["protein"] = pd.DataFrame(P[:, ab], index=a.obs_names, columns=list(ab_names))
    a.obs["n_adt"] = P[:, ab].sum(1).astype(np.int32)
    if iso.any():
        a.obs["protein_isotype_mean"] = P[:, iso].mean(1).astype(np.float32)
        a.uns["protein_isotypes"] = [s for s, i in zip(pnames, iso) if i]
    aliases = {p: ADT_GENE[p] for p in ab_names if ADT_GENE.get(p) in a.var_names}
    log(f"Protein: {int(ab.sum())} antibodies, {int(iso.sum())} isotype controls dropped, "
        f"{len(set(pbcs) & set(bcs))}/{n} spots present, {len(aliases)} gene aliases")

    # --- chromatin marks ----------------------------------------------------
    t = time.time()
    windows, n_id, n_name = gene_windows(read_gtf_genes(gtf), a.var.gene_ids.values, a.var_names)
    a.var["has_gene_window"] = np.isin(np.arange(a.n_vars), windows.col.values)
    log(f"GTF: {len(windows)}/{a.n_vars} var genes get a window ({n_id} by Ensembl id, "
        f"{n_name} by symbol; chrM/unplaced excluded) in {time.time() - t:.1f}s")

    marks = sorted(os.path.basename(p).split(f"_{sample}_")[1].split(".fragments")[0]
                   for p in glob.glob(os.path.join(raw_dir, f"*_{sample}_*.fragments.tsv.gz")))
    Z, stats = {"RNA": rna_embedding(a.X, a.var_names)}, {}
    how = {"RNA": "Pearson residuals, 2000 HVG, PCA(30)"}
    for mark in marks:
        t = time.time()
        cuts, n_frag, n_total = read_fragments(R(f"{mark}.fragments.tsv.gz"), bc2spot)
        GA = gene_activity(cuts, windows, n, a.n_vars)
        a.obsm[f"{mark}_gene_activity"] = GA
        a.obs[f"n_frag_{mark}"] = n_frag.astype(np.int32)
        Z[mark], n_bins, depth_r = lsi_embedding(bin_matrix(cuts, n))
        how[mark] = f"TF-IDF on top {n_bins} 5-kb bins, SVD components 2..31"
        stats[mark] = dict(fragments=n_total, in_tissue=int(n_frag.sum()),
                           median_per_spot=float(np.median(n_frag)), ga_nnz=int(GA.nnz),
                           lsi_bins=n_bins, lsi1_depth_r=round(float(depth_r), 3))
        log(f"{mark}: {stats[mark]} in {time.time() - t:.1f}s")
        del cuts
    Z["Protein"], n_depth = protein_embedding(a.obsm["protein"].values)
    how["Protein"] = f"CLR + PCA, {n_depth} depth-tracking component(s) dropped"

    # --- clusters and UMAP ----------------------------------------------------
    t = time.time()
    clustering = {}
    for mod, z in Z.items():
        lab, res, umap = leiden_auto(z, want_umap=(mod == "RNA"))
        a.obs[f"leiden_{mod}"] = pd.Categorical(lab, categories=sorted(set(lab), key=int))
        clustering[mod] = {"resolution": float(res), "n_clusters": int(len(set(lab))),
                           "embedding": how[mod]}
        if umap is not None:
            a.obsm["X_umap"] = umap
    a.obs["cell_type"] = a.obs["leiden_RNA"].copy()
    log(f"Leiden: { {m: c['n_clusters'] for m, c in clustering.items()} } in {time.time() - t:.1f}s")

    # --- uns ------------------------------------------------------------------
    mods = {"RNA": {"source": "X", "kind": "rna"}}
    for mark in marks:
        mods[mark] = {"source": f"obsm/{mark}_gene_activity", "kind": "chromatin",
                      "features": "var"}
        if mark in MARK_CLASS:
            mods[mark]["mark"] = MARK_CLASS[mark]
    mods["Protein"] = {"source": "obsm/protein", "kind": "protein", "feature_aliases": aliases}
    a.uns["modalities"] = mods
    a.uns["clustering"] = clustering
    a.uns["muxseq"] = {
        "geo": "GSE263333", "sample": sample, "pitch_um": float(pitch_um),
        "um_per_source_px": float(um_per_px),
        "gene_activity": f"Tn5 cut sites (fragment start, end-1) in [TSS-{UPSTREAM_BP}bp, TES], "
                         "strand-aware, GENCODE vM25 basic (mm10), matched by unversioned "
                         "Ensembl id then unique symbol; duplicate reads counted once",
        "barcodes": "as given in every file (no swap, no reverse complement)",
    }

    # Tissue image at 1 µm/px so tissue_hires_scalef = 1.0 registers it with
    # X_spatial (imagepyramid skips any layer whose scalef != 1).
    src = np.asarray(Image.open(io.BytesIO(_tar_read(spatial_tar, "tissue_lowres_image.png"))).convert("RGB"))
    H, W = src.shape[:2]
    img = cv2.resize(src, (int(round(W * um_per_px)), int(round(H * um_per_px))),
                     interpolation=cv2.INTER_LINEAR)
    a.uns["spatial"] = {sample: {
        "images": {},                                   # filled by finish_h5
        "scalefactors": {"tissue_hires_scalef": 1.0, "microns_per_pixel_fullres": 1.0,
                         "spot_diameter_fullres": 20.0},
        "metadata": {"source_image": "tissue_lowres_image.png",
                     "source_um_per_px": float(um_per_px)},
    }}

    # --- write ------------------------------------------------------------------
    os.makedirs(out_dir, exist_ok=True)
    path = os.path.join(out_dir, cfg["stem"] + ".h5ad")
    tmp = path[:-len(".h5ad")] + ".tmp.h5ad"
    a.write_h5ad(tmp, compression="gzip")
    finish_h5(tmp, sample, img, list(mods))
    os.replace(tmp, path)

    schema = {
        "name": cfg["name"], "title": cfg["title"],
        "spatial": {"mode": "2d", "obsm_key": "X_spatial", "units": "µm"},
        "section_obs": None,
        "celltype_obs": "cell_type",
        "extra_categorical_obs": [f"leiden_{m}" for m in mods],
        "extra_continuous_obs": [c for c in ["n_umi", "n_genes", "n_adt", "protein_isotype_mean"]
                                 + [f"n_frag_{m}" for m in marks] if c in a.obs],
        "genes": {"enabled": True, "source": "X"},
        # Protein also as a named dense matrix, so the Obsm tab lists the ADTs.
        "obsm_matrices": [{"name": "protein", "channel_names": list(ab_names),
                           "z_score_per_channel": False}],
        "embeddings": [{"name": "UMAP", "obsm_key": "X_umap"}],
        "modalities": "auto",
        # Draw each DBiT pixel as a tile touching its neighbours (radius =
        # half the pitch), the way the Spatial-Mux-seq paper's maps show
        # them; the spacing heuristic draws them at a sixth of the pitch, a
        # grid of specks. (The barcoded footprint itself is 20 µm on the
        # 40 µm pitch.)
        "display": {"cell_radius": 0.5 * pitch_um},
        "provenance": {"organism": "Mus musculus", "tissue": cfg["tissue"],
                       "modality": "Spatial-Mux-seq", "geo": "GSE263333",
                       "source_h5ad": path},
    }
    spath = os.path.join(out_dir, cfg["stem"] + ".schema.json")
    with open(spath, "w", encoding="utf-8") as fh:
        json.dump(schema, fh, indent=2, ensure_ascii=False)
    log(f"wrote {path} ({os.path.getsize(path) / 1e6:.1f} MB) and {spath} "
        f"in {time.time() - t0:.1f}s")
    return path


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--sample", required=True, choices=sorted(SAMPLES))
    ap.add_argument("--raw-dir", default=DEFAULT_RAW)
    ap.add_argument("--gtf", default=None,
                    help="GENCODE vM25 basic GTF (default: <raw-dir>/gencode.vM25.basic.annotation.gtf.gz)")
    ap.add_argument("--out", default=None,
                    help="output directory (default: <raw-dir>/../h5ad)")
    ap.add_argument("--pitch-um", type=float, default=40.0,
                    help="spot centre-to-centre distance; 20-µm channels at 2x width")
    args = ap.parse_args(argv)
    gtf = args.gtf or os.path.join(args.raw_dir, "gencode.vM25.basic.annotation.gtf.gz")
    out = args.out or os.path.join(os.path.dirname(os.path.abspath(args.raw_dir)), "h5ad")
    build(args.sample, args.raw_dir, gtf, out, pitch_um=args.pitch_um)


if __name__ == "__main__":
    main()
