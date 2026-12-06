<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/readme/wordmark-dark.svg">
    <source media="(prefers-color-scheme: light)" srcset="docs/media/readme/wordmark-light.svg">
    <img src="docs/media/readme/wordmark-light.svg" width="440" alt="PointillViz">
  </picture>
</p>

<p align="center">
  <b>The spatial omics workbench.</b> Sections, volumes, atlases and multi-omics, in the browser, combined with community-driven tools, AI-assistant, and tool store.
</p>

<p align="center">
  <a href="https://pointillviz.com"><b>Website</b></a> &nbsp;·&nbsp;
  <a href="https://docs.pointillviz.com"><b>Documentation</b></a> &nbsp;·&nbsp;
  <a href="https://store.pointillviz.com"><b>Tool&nbsp;Store</b></a> &nbsp;·&nbsp;
  <a href="https://www.biorxiv.org/content/10.64898/2026.12.02.770895v1"><b>Paper</b></a>
</p>

<p align="center">
  <a href="https://pointillviz.com"><img src="docs/media/readme/hero.webp" width="100%" alt="The cases of pointillviz.com in turn: real cells fly from a 2D mouse colon section into a 3D breast-carcinoma volume, a tissue array of fourteen mouse tissues and one gene in four molecular layers, then the AI assistant and the Tool Store open"></a>
</p>

## Every cell, every molecule, every modality

<p align="center">
  <a href="https://docs.pointillviz.com/images/"><img src="docs/media/readme/images.webp" width="400" alt="Images: the H&amp;E image of a mouse colon section, then its fluorescence stains over it, then each cell outlined and filled in its cell-type colour"></a>
  <a href="https://docs.pointillviz.com/transcripts/"><img src="docs/media/readme/molecules.webp" width="400" alt="Molecules: the transcripts of three genes as green, pink and cyan spots in a mouse tissue array, zooming out from a few crypts"></a>
  <a href="https://docs.pointillviz.com/multimodal/"><img src="docs/media/readme/multiomics.webp" width="400" alt="Multi-omics: one gene in a split view of a mouse brain section, RNA on one side and H3K27me3 on the other, the divider sweeping across"></a>
  <a href="https://docs.pointillviz.com/2d-data/"><img src="docs/media/readme/landscape.webp" width="400" alt="Expression Landscape: each cell of a mouse colon section rises as a column by one gene's expression"></a>
  <a href="https://docs.pointillviz.com/2d-data/"><img src="docs/media/readme/lens.webp" width="400" alt="Lens and Gating: a loupe moves over the colon while its panel recounts the cell types under it"></a>
  <a href="https://docs.pointillviz.com/2d-data/"><img src="docs/media/readme/analyses.webp" width="400" alt="30+ analyses: two lasso regions and their volcano plot, Moran's I of the top genes, and the Cell Communication map of Cxcl13 → Cxcr5, where Cxcr5 cells among Cxcl13 cells light up"></a>
</p>

## Extend with community tools and AI agents

<p align="center">
  <a href="https://store.pointillviz.com"><img src="docs/media/readme/tools.webp" width="400" alt="Tool Store: a community tool's form, generated from its manifest, runs and paints the colon section with its result"></a>
  <a href="https://docs.pointillviz.com/ai-assistant/"><img src="docs/media/readme/assistant.webp" width="400" alt="AI assistant: beside a Spatial-Mux-seq brain section, a question is typed, the agent runs its own analysis and publishes a figure"></a>
</p>

## Install

```bash
curl -fsSL https://pixi.sh/install.sh | sh     # pixi, once; then open a new terminal
git clone https://github.com/lamanno-epfl/PointillViz.git && cd PointillViz
pixi install
pixi run serve                                 # the viewer, on http://localhost:8090
```

Or, with the repository cloned or downloaded as a ZIP, install it without typing commands from **[installers/](installers/)**: `PointillViz-Installer.dmg` on a Mac, `bash installers/install.sh` on Linux. Both add a PointillViz app that starts it.

Windows, `wget` instead of `curl`, the AI assistant and running without pixi: see the **[installation guide](https://docs.pointillviz.com/installation/)**.

## Tutorials

<p align="center">
  <a href="https://docs.pointillviz.com/installation/"><img src="docs/media/readme/docs-installation.webp" width="132" alt="Installation"></a>
  <a href="https://docs.pointillviz.com/importing/"><img src="docs/media/readme/docs-importing.webp" width="132" alt="Importing"></a>
  <a href="https://docs.pointillviz.com/2d-data/"><img src="docs/media/readme/docs-2d-data.webp" width="132" alt="2D data"></a>
  <a href="https://docs.pointillviz.com/3d-data/"><img src="docs/media/readme/docs-3d-data.webp" width="132" alt="3D data"></a>
  <a href="https://docs.pointillviz.com/atlases/"><img src="docs/media/readme/docs-atlases.webp" width="132" alt="Atlases"></a>
  <a href="https://docs.pointillviz.com/multimodal/"><img src="docs/media/readme/docs-multimodal.webp" width="132" alt="Multimodal"></a>
  <br>
  <a href="https://docs.pointillviz.com/images/"><img src="docs/media/readme/docs-images.webp" width="132" alt="Images"></a>
  <a href="https://docs.pointillviz.com/polygons/"><img src="docs/media/readme/docs-polygons.webp" width="132" alt="Polygons"></a>
  <a href="https://docs.pointillviz.com/transcripts/"><img src="docs/media/readme/docs-transcripts.webp" width="132" alt="Transcripts"></a>
  <a href="https://docs.pointillviz.com/exporting/"><img src="docs/media/readme/docs-exporting.webp" width="132" alt="Exporting"></a>
  <a href="https://docs.pointillviz.com/tool-store/"><img src="docs/media/readme/docs-tool-store.webp" width="132" alt="Tool Store"></a>
  <a href="https://docs.pointillviz.com/ai-assistant/"><img src="docs/media/readme/docs-ai-assistant.webp" width="132" alt="AI assistant"></a>
</p>

## For developers

- [ARCHITECTURE.md](ARCHITECTURE.md): the binary format, the HTTP API and the design rationale.
- [PLUGINS.md](PLUGINS.md): how PointillViz installs and runs community tools. To write one, see the registry's [CONTRIBUTING.md](https://github.com/lamanno-epfl/pointillviz-registry/blob/main/CONTRIBUTING.md).
- [ASSISTANT.md](ASSISTANT.md): the Assistant's runtimes, MCP tools, permissions and limits.
- [HOWTO.md](HOWTO.md): every tab and instrument, in depth.

## Citation

When using PointillViz, please cite:

> **PointillViz: an extensible workbench for dynamic exploration and AI-enhanced analysis of spatial omics data**<br>
> Gargoori Motlagh A. *et al.*, bioRxiv (2026). [doi:10.64898/2026.12.02.770895](https://www.biorxiv.org/content/10.64898/2026.12.02.770895v1)

<sub>Ligand–receptor pairs come from [LIANA+](https://github.com/scverse/liana) and OmniPath, the bivariate statistic follows [SpatialDM](https://doi.org/10.1038/s41467-023-39608-w), and the viewer draws with [deck.gl](https://deck.gl).</sub>

## License

PointillViz is made available for use only by non-profit academic, education and research institutions under the license terms found [here](LICENSE.txt). By using or downloading PointillViz, you are implicitly agreeing to the terms of the license. If you are not a member of a non-profit academic, education or research institution you may not install, download or use the software. Please contact [alireza.gargoorimotlagh@epfl.ch](mailto:alireza.gargoorimotlagh@epfl.ch) regarding obtaining a license.
