# Interactive figures — the full reference for the Assistant

The system prompt carries the short version: which helper fits which plot,
and the link vocabulary. This file is the rest. Read it before your first
composed chart or clickable matplotlib figure in a session. Every helper lives
in `backend.agent_kit`, takes `dataset=` (a name or the `ds` handle), validates
its input and its links against that dataset, and returns the path to publish
with `publish_panel(kind="interactive_figure", body=path, ...)`.

## Links

A link says what a figure element stands for in the main Cell View:

| link | meaning |
|---|---|
| `{"cell_type": "T cell"}` or `{"cell_type": ["A", "B"]}` | those cell types |
| `{"section": "<section id>"}` | a section |
| `{"field": "<categorical field>", "values": ["x", ...]}` | any categorical field from `describe_dataset` (a niche column, a condition) |
| `{"cells": "<group id>"}` with `cell_groups={"<group id>": [cell indices]}` | an explicit set of cells (a community, a cluster you computed) |
| `{"gene": "Sst"}` | paints that gene instead |
| `None` | the element stands for nothing in particular |

Hovering a linked element previews its cells; clicking pins them; clicking
again releases them. A gene link paints the gene in the Genes tab. Use the
exact labels the dataset has. On a sharded atlas link by field, never by cell
index (`cells`, `cell_indices` are refused there).

## The app's own plot types

```python
import numpy as np
from backend.agent_kit import (dataset, save_heatmap, save_dot_plot,
    save_bar_chart, save_scatter_chart, save_interactive_figure)
ds = dataset("<name>")
labels, codes = ds.cell_types()

# Heatmap (Colocalization / Niche Enrichment). A CELL click spotlights its
# row's and its column's cells together.
path = save_heatmap(labels, labels, z_matrix, colormap="icefire",
    value_label="z-score", show_values=True, dataset=ds,
    row_links=[{"cell_type": t} for t in labels],
    column_links=[{"cell_type": t} for t in labels])

# Dot plot (Marker): rows = types, columns = genes. A dot click pins the
# type and paints the gene.
path = save_dot_plot(types, genes, mean_matrix, frac_matrix, dataset=ds,
    row_links=[{"cell_type": t} for t in types],
    column_links=[{"gene": g} for g in genes])

# Bar chart (Cell-Type Distribution, communities, sections).
path = save_bar_chart(labels, counts, value_label="cells", dataset=ds,
    colors=[ds.cell_type_colors.get(t) for t in labels],
    links=[{"cell_type": t} for t in labels])

# Volcano / ranked list: a point click paints its gene.
path = save_scatter_chart(log2fc, neglog10p, labels=genes, dataset=ds,
    links=[{"gene": g} for g in genes], x_label="log2FC", y_label="-log10 p")

# Cells in space, 2D or 3D, with switchable colour layers.
path = save_interactive_figure(
    x=ds.coords[:, 0], y=ds.coords[:, 1],
    z=ds.coords[:, 2] if ds.is_3d else None,
    title="Cell types",
    color_layers=[
        {"id": "cell_type", "label": "Cell type", "kind": "categorical",
         "categories": labels, "values": [labels[c] if c >= 0 else None for c in codes]},
        {"id": "total_counts", "label": "Total counts", "kind": "continuous",
         "values": ds.total_counts(), "colormap": "viridis"},
    ],
    default_layer="cell_type",
    cell_indices=np.arange(ds.n_cells), dataset=ds)
```

With `cell_indices` (the dataset cell index of each point; `np.flatnonzero(mask)`
for a subset) the legend entries and points spotlight their cells, and the
panel offers "Paint in Cell View" for the active layer.

## Any other plot: compose it from marks

```python
from backend.agent_kit import save_composed_chart
path = save_composed_chart(
    x={"scale": "band", "categories": types},           # or "linear" / "log"
    y={"label": "mean expression"},
    layers=[
        {"mark": "bar", "name": "mean", "x": types, "y": means,
         "links": [{"cell_type": t} for t in types]},
        {"mark": "errorbar", "x": types, "y": lo, "y2": hi},
        {"mark": "rule", "y": [threshold], "labels": ["threshold"], "dash": True},
    ],
    title="...", dataset=ds)
```

Axes: `{"scale": "linear" | "log" | "band", "label": ..., "domain": [lo, hi],
"categories": [...] (band only)}`.

| mark | channels |
|---|---|
| `point` | `x`, `y`, `size` (px radius, or one per point), `shape` circle/square |
| `bar` | `x`, `y`; on a numeric axis `width` in data units (a histogram bin), one number or one per bar for unequal bins; `base` (stacking: where each bar starts), `dodge` `{"index": i, "n": k}` (grouped bars), `orientation` vertical/horizontal (horizontal: `y` is the band) |
| `rect` | `x`, `y`, `x2`, `y2`, or band cells with only `x`/`y` |
| `errorbar` | `x`, `y` (low), `y2` (high) |
| `text` | `x`, `y`, `text` |
| `line` / `area` | `series=[{"name", "x", "y", "y2" (area band), "color", "link"}]`; `None` in `y` breaks the line |
| `rule` | `x=[...]` and/or `y=[...]` reference lines, `labels`, `dash` |

Every layer: `name` (legend), `color` `#rrggbb`, `opacity`. Per datum of point,
bar, rect, errorbar and text layers: `color_by` (`{"kind": "categorical",
"categories", "values", "colors"}` or `{"kind": "continuous", "values",
"colormap", "domain"}`), `tooltip` (one string per datum), `links` (one link
or None per datum). `legend_links={"<legend label>": link}` makes legend
entries clickable. Several panels side by side:
`panels=[{"title", "x", "y", "layers"}, ...]`, `columns=2`.

Recipes: a histogram is `bar` on a linear x with `width` = bin width; a box
plot is `bar` (base = q1, y = q3) + `errorbar` (whiskers) + `point` (median);
stacked bars use `base`; a line along a gradient or pseudotime is `line`; a
ribbon is `area` with `y2`.

## Anything matplotlib draws: make it clickable

```python
from backend.agent_kit import style, link, save_clickable_figure
plt = style()
fig, ax = plt.subplots(figsize=(7, 4))
parts = ax.violinplot(data_per_type)
ax.set_xticks(range(1, len(types) + 1), types)        # exactly one label per type
link(parts["bodies"], links=[{"cell_type": t} for t in types], tooltips=types)
link(ax.get_xticklabels(), links=[{"cell_type": t} for t in types])
path = save_clickable_figure(fig, "violins.png", dataset=ds)
```

`link(artist, links=..., tooltips=...)` takes what a plotting call returned:
a scatter (one region per point), bars, violin bodies or `fill_between` (one
polygon each), a line, text labels, any patch — with one link for all items
or a list with one per item. Set the ticks explicitly before linking tick
labels: matplotlib usually draws more ticks than you have categories.

## Bounds and colours

Up to 50,000 spatial points and 8 colour layers; heatmap and dot plot up to
150 x 150; 500 bars; 20,000 scatter-chart points (keep the top genes plus the
significant ones); 50,000 data in a composed chart. Colormaps: viridis,
plasma, inferno, magma, cividis, and icefire for signed values (centred on 0).
Arrays may be lists or numpy; NaN means "no value". Use a static
`figure` only when nothing in the plot is worth clicking.
