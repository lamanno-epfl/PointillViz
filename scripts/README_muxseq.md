# Spatial-Mux-seq → h5ad (`muxseq_to_h5ad.py`)

**Source.** The raw files of a Spatial-Mux-seq run: RNA / protein / spatial
tarballs, one `fragments.tsv.gz` per chromatin mark, and
`gencode.vM25.basic.annotation.gtf.gz` (the last GRCm38/mm10 GENCODE release).

**What it builds.** It writes one `.h5ad` per sample with one spot per row, plus a
`<stem>.schema.json` that `backend.convert` reads.

- `X`: RNA counts.
- `obsm['protein']`: ADT counts. Isotype controls are removed; their mean per spot is kept in `obs['protein_isotype_mean']`.
- `obsm['<mark>_gene_activity']`: Tn5 cut sites in [TSS − 2 kb, TES], aligned to `var`.
- `obsm['X_spatial']`: position in µm, using a 40 µm spot pitch.
- `obs['leiden_<Modality>']`: Leiden clusters for each modality. `cell_type` is the same as `leiden_RNA`.
- `obsm['X_umap']`: UMAP computed from RNA.
- `uns['modalities']`: the list of modalities, with ADT → gene aliases.
- The tissue image, resampled to 1 µm/px.

See the script's docstring for details.

**Run** (`--sample` names an entry of the script's `SAMPLES` table, which sets
the output stem, title and tissue):

```bash
python scripts/muxseq_to_h5ad.py --sample <sample>      # -> ../h5ad/<stem>.{h5ad,schema.json}
# options: --raw-dir DIR  --gtf FILE  --out DIR  --pitch-um 40

# then import into PointillViz:
python -m backend.convert --h5ad <stem>.h5ad --schema <stem>.schema.json --out-root <root>
```

**Caveats.**

- Chromatin at a single spot is sparse. Smooth over neighbouring spots before you correlate a mark with RNA.
- H3K27ac and H3K27me3 mark the same lysine. Both marks at one spot means the spot holds a mix of cells; it is not bivalency. Testing bivalency needs H3K4me3 and H3K27me3 in the same sample.
