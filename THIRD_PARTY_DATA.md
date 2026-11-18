# Third-party data

Data that PointillViz ships, or looks up on a person's request, and the terms
it comes under. The files listed are generated from pinned downloads by the
script named beside them and are never edited by hand.

## Shipped with the app

| File | Content | Source and version | Licence |
|------|---------|--------------------|---------|
| `frontend/js/pathways.js` | The 50 MSigDB Hallmark gene sets, human (H) and mouse (MH), with their brief descriptions | MSigDB release 2026.2 (`h.all`, `mh.all`, `msigdb_v2026.2.Hs.xml`), Broad Institute and UC San Diego; built by `scripts/build_pathway_library.py` | [CC BY 4.0](https://www.gsea-msigdb.org/gsea/msigdb_license_terms.jsp) |
| `backend/resources/orthologs_human_mouse.tsv.gz` | Human–mouse ortholog pairs predicted by at least 3 resources | HGNC Comparison of Orthology Predictions (HCOP); built by `scripts/build_pathway_library.py` | [CC0](https://www.genenames.org/about/license/) |
| `backend/resources/gene_synonyms_human.tsv.gz`, `gene_synonyms_mouse.tsv.gz` | Gene symbols and their synonyms | NCBI Gene `gene_info` (Homo sapiens, Mus musculus); built by `scripts/build_pathway_library.py` | Public domain ([NCBI policies](https://www.ncbi.nlm.nih.gov/home/about/policies/)) |

The Hallmark gene lists are unmodified; the descriptions are MSigDB's
`DESCRIPTION_BRIEF` with its `[GeneID=…]` cross-references removed. The
process categories that group them come from Table 1 of the Hallmark paper.

Please cite, when you use the Hallmark gene sets:

- Liberzon A, Birger C, Thorvaldsdóttir H, Ghandi M, Mesirov JP, Tamayo P.
  The Molecular Signatures Database hallmark gene set collection.
  *Cell Systems* 1(6):417–425 (2015). doi:10.1016/j.cels.2015.12.004
- for the mouse lists: Castanza AS, Recla JM, Eby D, Thorvaldsdóttir H,
  Bult CJ, Mesirov JP. Extending support for mouse data in the Molecular
  Signatures Database (MSigDB). *Nature Methods* 20:1619–1620 (2023).
  doi:10.1038/s41592-023-02014-7

## Looked up online, when a person searches

The Pathways tab's Reactome and GO tabs fetch through the PointillViz server
(`backend/pathways.py`); only the search words and pathway IDs leave the
machine. A pathway saved to My Pathways keeps its gene list, ID and release.

| Service | What is fetched | Licence |
|---------|-----------------|---------|
| [Reactome](https://reactome.org) ContentService | Human pathways by name, their genes and summaries | [CC0](https://reactome.org/license) |
| [QuickGO](https://www.ebi.ac.uk/QuickGO/), EMBL-EBI | Gene Ontology biological processes by name, and their annotated genes per species | Gene Ontology: [CC BY 4.0](https://geneontology.org/docs/go-citation-policy/) |
