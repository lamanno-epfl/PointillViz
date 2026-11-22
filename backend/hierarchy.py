"""
Hierarchical annotations: a few .obs columns that nest, coarse -> fine.

A hierarchy is declared at import as a set of columns — e.g. `class`,
`subclass` above a `cell_type` column, or `niche_coarse` > `niche_fine`. The
columns are ordered coarse -> fine by their number of categories, and they form
a tree over the cells that carry a finest-level label when every category of a
level maps to exactly one category of the level above it. `resolve_hierarchy`
checks that, and says in plain words which categories break it.

A category under more than one category of the level above (an "Unspecified"
subtype under several types) is the one break an import can repair, by one of
two policies (SHARED_POLICIES):

  "split"  the category becomes one category per parent, named
           "<category> - <parent>" ("Unspecified - enterocyte");
  "drop"   its cells are left out of the import.

Asked with shared="ask", `resolve_hierarchy` lists those categories
(`shared`) and what each policy would do (`fix`), for the import screens.
Given a policy, it repairs the label combinations, checks them again and
returns the repaired tree with what changed (`applied`); the importer then
relabels the finest level (`split_leaf`) or leaves the cells out
(`drop_mask`). Without either, they are refused like any other break: the
niche hierarchies have no repair. A coarser level that is
split is renamed only in the hierarchy, as the coarser levels have no per-cell
field. Cells with no label at a coarser level, or a coarser column with more
categories than the finest, have no repair.

Nothing per cell is written for a hierarchy. The finest level is already a
per-cell field, and because every step is a function, each coarser label is
recoverable from it. meta.json carries the mapping instead — one small integer
array per coarser level (`parents[k][leaf] -> index into levels[k]`):

    "hierarchies": {
      "cell_types": {
        "leaf_field": "cell_type_idx",
        "chain": ["class", "subclass", "cell_type"],        # coarse -> fine
        "levels": [{"source_obs": "class", "labels": [...], "colors": {...}},
                   {"source_obs": "subclass", ...}],          # parents only
        "parents": [[0, 0, 1, ...], [3, 4, 4, ...]],
        "shared": {"policy": "split", ...}                    # only after a repair
      },
      "niches": {
        "leaf_field": "cat_niche_fine",
        "chain": ["niche_coarse", "niche_fine"],
        "levels": [{"source_obs": "niche_coarse", "field": "cat_niche_coarse"}],
        "parents": [[...]]
      }
    }

Cell-type levels carry their own labels and colours (there is no per-cell
field behind them). Niche levels point at their own niche field instead, whose
`extra_categorical` entry already holds the labels and colours — so a rename or
recolour made anywhere in the viewer stays one edit.
"""

from __future__ import annotations

import numpy as np

MAX_LEVELS = 5
_MAX_EXAMPLES = 3
#: What an import does with a category under more than one category of the
#: level above: one category per parent, or its cells left out.
SHARED_POLICIES = ("split", "drop")
#: Between a split category and its parent: "Unspecified - enterocyte".
SPLIT_SEPARATOR = " - "
#: Shared categories, and the categories a split makes of each, listed in a
#: verdict; the counts are always complete.
_LISTED = 100
#: Finest categories a verdict's tree lists at most (`tree_preview`), the
#: most common ones; its `n_leaves` counts them all.
TREE_MAX_LEAVES = 2000
#: Characters a label keeps in a verdict's tree.
_TREE_LABEL_CHARS = 120


def _label(v):
    """Cell value -> category label, exactly as convert._encode_categorical
    spells it (str of the value), or None when missing."""
    try:
        import pandas as pd
        if pd.isna(v):
            return None
    except (TypeError, ValueError):
        pass
    return str(v)


def _quote(labels) -> str:
    return ", ".join(f"'{l}'" for l in labels)


def _plural(n: int, one: str, many: str) -> str:
    return f"{n} {one if n == 1 else many}"


def _codes_labels(values) -> "tuple[np.ndarray, list]":
    """One column as (codes, labels): each cell's index into `labels`, -1
    where it has none."""
    import pandas as pd

    k, u = pd.factorize(values, use_na_sentinel=True)
    return np.asarray(k, dtype=np.int64), [_label(v) for v in u]


def _combos(obs, wanted, count_col=None):
    """
    The distinct label combinations of `wanted` in `obs` (str | None), with
    `_n`, the number of cells that hold each. With `count_col`, each row of
    `obs` already stands for that many cells (the combinations of several
    files, unioned).
    """
    import pandas as pd

    wanted = list(wanted)
    if not len(obs):
        return pd.DataFrame({**{c: pd.Series([], dtype=object) for c in wanted},
                             "_n": pd.Series([], dtype=np.int64)})
    cols = [_codes_labels(obs[c]) for c in wanted]
    rows, inv = np.unique(np.stack([k for k, _ in cols], axis=1), axis=0, return_inverse=True)
    weights = None if count_col is None else np.asarray(obs[count_col], dtype=np.float64)
    n = np.bincount(np.asarray(inv).ravel(), weights=weights, minlength=len(rows))
    out = pd.DataFrame({c: [None if k < 0 else cols[j][1][k] for k in rows[:, j]]
                        for j, c in enumerate(wanted)}, columns=wanted)
    out["_n"] = np.rint(n).astype(np.int64)
    # Two values can read the same once they are labels (1 and "1").
    out = out.groupby(wanted, dropna=False, sort=False, as_index=False)["_n"].sum()
    for c in wanted:
        out[c] = out[c].astype(object).where(out[c].notna(), None)
    return out


def _shared(sub, parent: str, child: str) -> list:
    """The categories of `child` under more than one category of `parent`, as
    [(label, number of parents, number of cells)], most cells first."""
    known = sub[sub[child].notna() & sub[parent].notna()]
    if known.empty:
        return []
    g = known.groupby(child, sort=False)
    n_par = g[parent].nunique()
    multi = n_par[n_par > 1]
    if multi.empty:
        return []
    cells = g["_n"].sum()
    return sorted(((lab, int(multi[lab]), int(cells[lab])) for lab in multi.index),
                  key=lambda t: (-t[2], str(t[0])))


def _check_chain(sub, chain):
    """
    How `chain` (coarse -> fine) nests over the label combinations `sub`, the
    ones with a finest label: (errors, shared, parent_maps, links).

    `errors` are the breaks no policy repairs (cells with no label at the level
    above); `shared` lists, per level, the categories under more than one
    category of the level above. `parent_maps[k]` maps chain[k+1] -> chain[k]
    and is complete only when both are empty. `links[k]` says how chain[k+1]
    sits under chain[k]: {"parent", "child", "status"}, the status "ok",
    "shared" (a category under more than one parent) or "orphans" (cells with
    no parent label), the latter first when both hold.
    """
    errors, shared, maps, links = [], [], [], []
    for k in range(len(chain) - 1):
        parent, child = chain[k], chain[k + 1]
        pairs = sub[[child, parent]].drop_duplicates()
        pairs = pairs[pairs[child].notna()]
        orphans = sorted(pairs.loc[pairs[parent].isna(), child].unique())
        if orphans:
            errors.append(
                f"{_plural(len(orphans), 'category', 'categories')} of '{child}' "
                f"{'has' if len(orphans) == 1 else 'have'} cells with no '{parent}' "
                f"value (e.g. {_quote(orphans[:_MAX_EXAMPLES])})")
        multi = _shared(sub, parent, child)
        if multi:
            shared.append({"parent": parent, "child": child, "labels": multi})
        known = pairs[pairs[parent].notna()]
        maps.append(dict(zip(known[child], known[parent])))
        links.append({"parent": parent, "child": child,
                      "status": "orphans" if orphans else "shared" if multi else "ok"})
    return errors, shared, maps, links


def _shared_error(entry, sub) -> str:
    """One level's shared categories as a refusal: for a hierarchy that also
    has a break no policy repairs."""
    parent, child, multi = entry["parent"], entry["child"], entry["labels"]
    ex = []
    for lab, _, _ in multi[:_MAX_EXAMPLES]:
        ps = sorted(sub.loc[(sub[child] == lab) & sub[parent].notna(), parent].unique())
        ex.append(f"'{lab}' → {_quote(ps[:4])}{', …' if len(ps) > 4 else ''}")
    return (f"{_plural(len(multi), 'category', 'categories')} of '{child}' "
            f"{'maps' if len(multi) == 1 else 'map'} to more than one '{parent}' "
            f"(e.g. {'; '.join(ex)})")


def _split(sub, chain):
    """
    The "split" policy over the label combinations `sub`. Level by level,
    coarse -> fine, each category under several parents becomes one category
    per parent, "<category> - <parent>" (with " (2)", " (3)", ... when that name
    is taken). Each level is checked against the renamed level above it, so a
    split coarser level can split the categories under it too.

    Returns (repaired combinations, what changed): {"labels": [{column,
    parent_column, label, n_cells, into: [{label, parent, n_cells}]}],
    "n_new": int, "leaf_map": {labels along chain: new finest label}}.
    """
    cur = sub.copy()
    labels, n_new = [], 0
    for k in range(1, len(chain)):
        parent, child = chain[k - 1], chain[k]
        multi = _shared(cur, parent, child)
        if not multi:
            continue
        taken = set(cur[child].dropna())
        for lab, _, n_cells in multi:
            rows = (cur[child] == lab) & cur[parent].notna()
            parts = cur[rows].groupby(parent, sort=False)["_n"].sum()
            into = []
            for par, n in sorted(parts.items(), key=lambda t: (-int(t[1]), str(t[0]))):
                new = f"{lab}{SPLIT_SEPARATOR}{par}"
                if new in taken:
                    i = 2
                    while f"{new} ({i})" in taken:
                        i += 1
                    new = f"{new} ({i})"
                taken.add(new)
                cur.loc[rows & (cur[parent] == par), child] = new
                into.append({"label": new, "parent": par, "n_cells": int(n)})
            labels.append({"column": child, "parent_column": parent, "label": lab,
                           "n_cells": int(n_cells), "into": into})
            n_new += len(into)
    leaf = chain[-1]
    changed = cur.index[cur[leaf].to_numpy(dtype=object) != sub[leaf].to_numpy(dtype=object)]
    leaf_map = {tuple(sub.loc[i, chain]): cur.loc[i, leaf] for i in changed}
    return cur, {"labels": labels, "n_new": n_new, "leaf_map": leaf_map}


def _drop(sub, chain):
    """
    The "drop" policy over the label combinations `sub`. Level by level,
    coarse -> fine, the cells of each category under several parents are left
    out, and the next level is checked over the cells still in.

    Returns (remaining combinations, what changed): {"labels": [{column, label,
    n_cells}], "n_cells": int, "drop_labels": {column: [label, ...]}}.
    """
    cur = sub
    labels, drop_labels = [], {}
    for k in range(1, len(chain)):
        parent, child = chain[k - 1], chain[k]
        multi = _shared(cur, parent, child)
        if not multi:
            continue
        names = [lab for lab, _, _ in multi]
        labels += [{"column": child, "label": lab, "n_cells": n} for lab, _, n in multi]
        drop_labels.setdefault(child, []).extend(names)
        cur = cur[~cur[child].isin(names)]
    return cur, {"labels": labels, "n_cells": int(sum(e["n_cells"] for e in labels)),
                 "drop_labels": drop_labels}


def _leaf_counts(fixed, leaf) -> dict:
    """{finest label: cells}, for the label combinations after a repair."""
    g = fixed[fixed[leaf].notna()].groupby(leaf, sort=False)["_n"].sum()
    return {str(k): int(v) for k, v in g.items()}


def _cut(label) -> str:
    s = str(label)
    return s if len(s) <= _TREE_LABEL_CHARS else s[:_TREE_LABEL_CHARS - 1] + "…"


def tree_preview(sub, chain, parent_maps, max_leaves: int = TREE_MAX_LEAVES) -> "dict | None":
    """
    The tree a hierarchy that nests makes over the label combinations `sub`
    (its finest label set), in meta.hierarchies' shape, for an import screen
    to draw before anything is converted:

        {"chain": [...],                                   # coarse -> fine
         "levels": [{"source_obs", "labels"}, ...],        # the coarser levels
         "parents": [[...], ...],                          # parents[k][leaf] -> levels[k]
         "leaf_labels": [...], "leaf_counts": [...],       # the finest level
         "n_leaves": int, "n_cells": int, "truncated": bool}

    Every list is ordered as the importer orders it: by cells, most first.
    At most `max_leaves` finest categories are listed, the most common;
    `n_leaves` and `n_cells` count them all, and the coarser levels list the
    categories those leaves reach. Labels are cut to a bounded length. None
    when the maps do not cover the finest categories.
    """
    leaf = chain[-1]
    g = sub[sub[leaf].notna()].groupby(leaf, sort=False)["_n"].sum()
    items = sorted(((str(k), int(v)) for k, v in g.items()), key=lambda t: (-t[1], t[0]))
    kept = items[:max(1, int(max_leaves))]
    labels, counts = [l for l, _ in kept], [n for _, n in kept]
    try:
        h = build_hierarchy_meta(chain=chain, parent_maps=parent_maps,
                                 leaf_levels=labels, leaf_counts=counts)
    except ValueError:
        return None
    return {
        "chain": list(chain),
        "levels": [{"source_obs": l["source_obs"], "labels": [_cut(x) for x in l["labels"]]}
                   for l in h["levels"]],
        "parents": h["parents"],
        "leaf_labels": [_cut(l) for l in labels],
        "leaf_counts": counts,
        "n_leaves": len(items),
        "n_cells": int(sum(n for _, n in items)),
        "truncated": len(items) > len(kept),
    }


def _tree_after(fixed, chain) -> "dict | None":
    """tree_preview over the combinations a repair left, or None when they
    still do not nest (or none is left)."""
    if fixed.empty:
        return None
    errors, rest, maps, _ = _check_chain(fixed, chain)
    return None if errors or rest else tree_preview(fixed, chain, maps)


def _fix_preview(sub, chain, n_cells: int, tree: bool = False) -> dict:
    """What each policy would do, for the import screens; with `tree`, each
    also carries the tree it would make (tree_preview)."""
    split_sub, split = _split(sub, chain)
    drop_sub, drop = _drop(sub, chain)
    out = {
        "split": {
            "n_new": split["n_new"],
            "n_categories": [int(split_sub[c].nunique(dropna=True)) for c in chain],
            "labels": [{"column": e["column"], "parent_column": e["parent_column"],
                        "label": e["label"], "n_cells": e["n_cells"],
                        "n_into": len(e["into"]),
                        "into": [i["label"] for i in e["into"][:_LISTED]]}
                       for e in split["labels"][:_LISTED]],
        },
        "drop": {
            "possible": not drop_sub.empty,
            "n_cells": drop["n_cells"],
            "fraction": drop["n_cells"] / n_cells if n_cells else 0.0,
            "n_categories": [int(drop_sub[c].nunique(dropna=True)) for c in chain],
            "labels": drop["labels"][:_LISTED],
            # Coarser categories whose every cell is dropped: they leave the
            # hierarchy too, largest first.
            "emptied": [{"column": c, "n_labels": len(gone), "labels": gone[:_LISTED]}
                        for c in chain[:-1]
                        for gone in [_emptied(sub, drop_sub, c)] if gone],
        },
    }
    if tree:
        out["split"]["tree"] = _tree_after(split_sub, chain)
        out["drop"]["tree"] = _tree_after(drop_sub, chain)
    return out


def _emptied(before, after, column) -> list:
    """The categories of `column` with cells in `before` and none in `after`,
    most cells first."""
    left = set(after[column].dropna())
    g = before[before[column].notna()].groupby(column, sort=False)["_n"].sum()
    return [str(k) for k, _ in sorted(((k, int(v)) for k, v in g.items() if k not in left),
                                      key=lambda t: (-t[1], str(t[0])))]


def resolve_hierarchy(obs, columns, leaf=None, max_levels: int = MAX_LEVELS, *,
                      count_col=None, shared=None, tree: bool = False) -> dict:
    """
    Order `columns` coarse -> fine and check that every level nests in the one
    above it.

    `leaf`, when given, is the fixed finest level (the cell-type column) and
    `columns` are the coarser ones; without it the finest of `columns` is the
    leaf (the niche case). Only cells with a leaf label are considered — a cell
    the finest level leaves unlabelled is not in the tree at all. `count_col`
    names a column of `obs` that says how many cells each row stands for (rows
    that are label combinations already); without it each row is one cell.

    `shared` says what becomes of categories under more than one parent:
    None refuses them in `errors`, like any other break; "ask" describes them
    in `shared` and both repairs in `fix`, `ok` staying False; a policy
    (SHARED_POLICIES) repairs them, `ok` is True and `applied` says what
    changed.

    With `tree`, a hierarchy that nests (as it is, or once repaired) also
    carries the tree it makes (`tree_preview`), and so does each repair in
    `fix`: what an import screen draws before anything is converted.

    Returns::

        {"ok": bool,
         "chain": [col, ...],              # coarse -> fine, leaf last
         "n_categories": [int, ...],       # per chain entry, over those cells
                                           # (after a repair, when one was made)
         "n_cells": int,                   # every cell read, labelled or not
         "errors": [str, ...],             # plain words: the breaks no policy repairs
         "links": [{"parent", "child", "status"}, ...],   # per step of the chain,
                                           # as the cells read have it (_check_chain)
         "too_fine": [col, ...],           # coarser columns with more categories
                                           # than the leaf (then no links)
         "shared": [{"parent", "child", "n_labels",
                     "labels": [{"label", "n_parents", "n_cells"}, ...]}, ...],
         "fix": {"split": {...}, "drop": {...}},   # shared="ask", and a repair would do
         "applied": {"policy", ...},       # a policy given and needed
         "tree": {...},                    # with `tree`, when ok
         "parent_maps": [{child: parent}, ...]}   # chain[k+1] -> chain[k], when ok

    `applied` holds what the importer needs to repair the cells — `leaf_map`
    for "split", `drop_labels` for "drop" — and `leaf_counts`, the cells of
    each finest category afterwards. `shared_summary` is its public part.

    Cost is one pass over the chosen columns; every later step works on the
    distinct label combinations, never on the cells.
    """
    out = {"ok": False, "chain": [], "n_categories": [], "n_cells": 0, "errors": [],
           "links": [], "shared": [], "parent_maps": []}

    def fail(msg):
        out["errors"].append(msg)
        return out

    if shared is not None and shared != "ask" and shared not in SHARED_POLICIES:
        return fail(f"unknown policy {shared!r} for categories under more than one parent "
                    f"(one of {', '.join(SHARED_POLICIES)})")

    cols: list[str] = []
    for c in columns or []:
        c = str(c) if c is not None else ""
        if c and c != leaf and c not in cols:
            cols.append(c)
    wanted = cols + ([leaf] if leaf else [])
    missing = [c for c in wanted if c not in obs.columns]
    if missing:
        return fail(f"column(s) not found: {_quote(missing)}")
    if len(wanted) < 2:
        return fail("a hierarchy needs at least two levels")
    if len(wanted) > max_levels:
        return fail(f"a hierarchy has at most {max_levels} levels ({len(wanted)} chosen)")

    combos = _combos(obs, wanted, count_col)
    out["n_cells"] = int(combos["_n"].sum())

    n_all = {c: int(combos[c].nunique(dropna=True)) for c in wanted}
    # Stable: columns with the same number of categories keep the order given.
    order = sorted(range(len(cols)), key=lambda i: (n_all[cols[i]], i))
    chain = [cols[i] for i in order] + ([leaf] if leaf else [])
    out["chain"] = chain

    if leaf:
        too_fine = [c for c in cols if n_all[c] > n_all[leaf]]
        if too_fine:
            for c in too_fine:
                out["errors"].append(
                    f"'{c}' has more categories ({n_all[c]}) than '{leaf}' "
                    f"({n_all[leaf]}), so it cannot be a coarser level")
            out["n_categories"] = [n_all[c] for c in chain]
            out["too_fine"] = too_fine
            return out

    finest = chain[-1]
    sub = combos[combos[finest].notna()]
    out["n_categories"] = [int(sub[c].nunique(dropna=True)) for c in chain]

    errors, levels, maps, links = _check_chain(sub, chain)
    out["links"] = links
    if errors or (levels and shared is None):
        out["errors"] = errors + [_shared_error(e, sub) for e in levels]
        return out
    if not levels:
        out.update(ok=True, parent_maps=maps)
        if tree:
            out["tree"] = tree_preview(sub, chain, maps)
        return out

    out["shared"] = [{"parent": e["parent"], "child": e["child"], "n_labels": len(e["labels"]),
                      "labels": [{"label": lab, "n_parents": p, "n_cells": n}
                                 for lab, p, n in e["labels"][:_LISTED]]}
                     for e in levels]
    if shared == "ask":
        out["fix"] = _fix_preview(sub, chain, out["n_cells"], tree=tree)
        return out

    fixed, applied = (_split if shared == "split" else _drop)(sub, chain)
    if fixed.empty:
        return fail(f"no cell with a '{finest}' label is left once the categories under "
                    "more than one parent are dropped")
    errors, rest, maps, _ = _check_chain(fixed, chain)
    if errors or rest:            # the policies repair exactly these breaks
        out["errors"] = errors + [_shared_error(e, fixed) for e in rest]
        return out
    out.update(ok=True, parent_maps=maps,
               n_categories=[int(fixed[c].nunique(dropna=True)) for c in chain],
               applied={"policy": shared, **applied, "leaf_counts": _leaf_counts(fixed, finest)})
    if tree:
        out["tree"] = tree_preview(fixed, chain, maps)
    return out


def shared_summary(res: dict) -> "dict | None":
    """What a policy changed, small and JSON-safe, for meta.json and the import
    log; None when the hierarchy nested as it was."""
    a = res.get("applied")
    if not a:
        return None
    if a["policy"] == "split":
        return {"policy": "split", "n_new": a["n_new"],
                "labels": [{"column": e["column"], "parent_column": e["parent_column"],
                            "label": e["label"], "n_cells": e["n_cells"],
                            "into": [i["label"] for i in e["into"]]} for e in a["labels"]]}
    n = int(res.get("n_cells") or 0)
    return {"policy": "drop", "n_cells": a["n_cells"], "n_total": n,
            "fraction": a["n_cells"] / n if n else 0.0, "labels": a["labels"]}


def shared_text(res: dict) -> str:
    """shared_summary in one line, for the import log."""
    s = shared_summary(res)
    if not s:
        return ""
    names = _quote([e["label"] for e in s["labels"][:_MAX_EXAMPLES]]) \
        + (f" and {len(s['labels']) - _MAX_EXAMPLES} more" if len(s["labels"]) > _MAX_EXAMPLES else "")
    if s["policy"] == "split":
        return f"{names} split by parent into {_plural(s['n_new'], 'category', 'categories')}"
    return f"{names} dropped: {s['n_cells']:,} cells ({100 * s['fraction']:.1f}%)"


def drop_mask(obs, drop_labels) -> np.ndarray:
    """Per cell of `obs`, True where the "drop" policy keeps it: none of its
    labels is one that `drop_labels` ({column: [label, ...]}) leaves out."""
    keep = np.ones(len(obs), dtype=bool)
    for col, labels in (drop_labels or {}).items():
        codes, labs = _codes_labels(obs[col])
        gone = set(labels)
        hit = [i for i, l in enumerate(labs) if l in gone]
        if hit:
            keep &= ~np.isin(codes, hit)
    return keep


def split_leaf(obs, chain, leaf_map) -> np.ndarray:
    """
    Per cell of `obs`, its finest label (`chain[-1]`) under the "split"
    policy: the name `leaf_map` gives its labels along `chain` (coarse ->
    fine), else its own. An object array of str | None.
    """
    codes, labs = _codes_labels(obs[chain[-1]])
    out = np.asarray(labs + [None], dtype=object)[np.where(codes < 0, len(labs), codes)]
    renamed = {key[-1] for key in leaf_map}
    hit = [i for i, l in enumerate(labs) if l in renamed]
    if not hit:
        return out
    m = np.isin(codes, hit)
    cols = [_codes_labels(obs[c]) for c in chain]
    rows, inv = np.unique(np.stack([k[m] for k, _ in cols], axis=1), axis=0, return_inverse=True)
    new = np.empty(len(rows), dtype=object)
    for j, r in enumerate(rows):
        key = tuple(None if c < 0 else cols[i][1][c] for i, c in enumerate(r))
        new[j] = leaf_map.get(key, key[-1])
    out[m] = new[np.asarray(inv).ravel()]
    return out


def _dec(v) -> str:
    return v.decode() if isinstance(v, (bytes, bytearray)) else str(v)


def distinct_label_combos(path: str, columns) -> "tuple[object, list[str]]":
    """
    The distinct label combinations of `columns` in one .h5ad, as a DataFrame
    of str | None with `_n`, the number of cells that hold each, plus the
    columns the file does not have (left out of it).

    Categorical columns are read as codes with h5py — never the matrix, never
    any other column — which is what keeps a check across a hundred sections
    to seconds. Any other encoding falls back to anndata's backed reader.
    """
    import pandas as pd

    try:
        import h5py
        with h5py.File(path, "r") as f:
            obs = f["obs"]
            present = [c for c in columns if c in obs]
            n_rows = int(obs[_dec(obs.attrs.get("_index", "_index"))].shape[0])
            codes, cats = {}, {}
            for c in present:
                o = obs[c]
                if not (isinstance(o, h5py.Group)
                        and _dec(o.attrs.get("encoding-type", "")) == "categorical"):
                    raise TypeError(f"{c!r} is not a categorical")
                cats[c] = [_dec(v) for v in o["categories"][:]]
                codes[c] = o["codes"][:].astype(np.int64)
        if present:
            g = pd.DataFrame(codes, columns=present).groupby(present, sort=False).size()
            g = g.reset_index(name="_n")
            out = pd.DataFrame({c: [None if k < 0 else cats[c][k] for k in g[c].to_numpy()]
                                for c in present}, columns=present)
            out["_n"] = g["_n"].to_numpy(dtype=np.int64)
        else:
            out = pd.DataFrame({"_n": [n_rows]})
    except Exception:
        import anndata as ad
        a = ad.read_h5ad(path, backed="r")
        try:
            present = [c for c in columns if c in a.obs.columns]
            out = _combos(a.obs, present) if present else pd.DataFrame({"_n": [int(a.n_obs)]})
        finally:
            try:
                a.file.close()
            except Exception:
                pass
    return out.reset_index(drop=True), [c for c in columns if c not in present]


def resolve_hierarchy_files(paths, columns, leaf=None, max_levels: int = MAX_LEVELS, *,
                            shared=None, tree: bool = False) -> dict:
    """resolve_hierarchy() over several .h5ad files at once — the sections of
    one import. Only each file's distinct label combinations are read and
    unioned, so the verdict covers every cell of every file. A column missing
    from some files is refused by name rather than reported as orphaned
    categories."""
    import os

    import pandas as pd

    wanted = list(dict.fromkeys([c for c in (columns or []) if c] + ([leaf] if leaf else [])))
    frames, missing_in = [], {}
    for p in paths:
        df, missing = distinct_label_combos(p, wanted)
        frames.append(df)
        for c in missing:
            missing_in.setdefault(c, []).append(os.path.basename(p))
    partly = {c: fs for c, fs in missing_in.items() if len(fs) < len(paths)}
    if partly:
        return {"ok": False, "chain": [], "n_categories": [], "n_cells": 0, "parent_maps": [],
                "links": [], "shared": [],
                "errors": [f"'{c}' is missing from {len(fs)} of {len(paths)} files "
                           f"(e.g. {_quote(fs[:_MAX_EXAMPLES])})" for c, fs in partly.items()]}
    union = pd.concat(frames, ignore_index=True).reindex(columns=wanted + ["_n"])
    union["_n"] = union["_n"].fillna(0)
    return resolve_hierarchy(union, columns, leaf=leaf, max_levels=max_levels,
                             count_col="_n", shared=shared, tree=tree)


def ancestors_of(leaf_labels, parent_maps) -> list[list]:
    """For each leaf label, its label at every coarser level, coarse -> fine
    (the leaf itself excluded). None where the maps do not reach."""
    out = []
    for lab in leaf_labels:
        path, cur = [], lab
        for k in range(len(parent_maps) - 1, -1, -1):
            cur = parent_maps[k].get(cur) if cur is not None else None
            path.append(cur)
        out.append(path[::-1])
    return out


def build_hierarchy_meta(*, chain, parent_maps, leaf_levels,
                         leaf_codes=None, leaf_missing=None, leaf_counts=None,
                         level_labels=None, level_colors=None) -> dict:
    """
    The `levels` + `parents` of a resolved hierarchy, indexed against the
    encoded leaf levels (`leaf_levels`, the order cells.bin uses). Cell counts
    per leaf come from the per-cell `leaf_codes` (with `leaf_missing` as the
    unlabelled sentinel), or directly as `leaf_counts` when the caller already
    has them — the atlas importer does, from its scan.

    `level_labels[k]`, when given, is level k's already-encoded label list (a
    niche level is its own field); otherwise level k's labels are derived and
    ordered by cell count, most common first — the order every categorical
    field in this app uses.

    `level_colors(k, labels)` gives level k's `{label: colour}` — the caller's
    own rule (a colour column the user chose, else the automatic palette), so
    a coarse level is coloured exactly like any other categorical. Without it
    the levels carry no colours (a niche level keeps its field's).

    Raises ValueError if a leaf level has no ancestor in the maps (it cannot,
    for a hierarchy resolve_hierarchy accepted over the same cells).
    """
    n_leaf = len(leaf_levels)
    n_par = len(chain) - 1
    if leaf_counts is not None:
        leaf_counts = np.asarray(leaf_counts, dtype=np.int64)[:n_leaf]
        if leaf_counts.size < n_leaf:
            leaf_counts = np.pad(leaf_counts, (0, n_leaf - leaf_counts.size))
    else:
        codes = np.asarray(leaf_codes)
        valid = codes[(codes != leaf_missing) & (codes < n_leaf)]
        leaf_counts = np.bincount(valid.astype(np.int64), minlength=n_leaf)[:n_leaf]

    anc = ancestors_of(leaf_levels, parent_maps)
    bad = [leaf_levels[i] for i, p in enumerate(anc) if any(a is None for a in p)]
    if bad:
        raise ValueError(f"{_plural(len(bad), 'category', 'categories')} of "
                         f"'{chain[-1]}' have no ancestor (e.g. {_quote(bad[:_MAX_EXAMPLES])})")

    levels, parents = [], []
    for k in range(n_par):
        anc_k = [p[k] for p in anc]
        if level_labels is not None and level_labels[k] is not None:
            labels = [str(l) for l in level_labels[k]]
        else:
            tally: dict[str, int] = {}
            for i, lab in enumerate(anc_k):
                tally[lab] = tally.get(lab, 0) + int(leaf_counts[i])
            labels = sorted(tally, key=lambda l: (-tally[l], l))
        pos = {l: j for j, l in enumerate(labels)}
        missing = sorted({l for l in anc_k if l not in pos})
        if missing:
            raise ValueError(f"'{chain[k]}' has no category {_quote(missing[:_MAX_EXAMPLES])}")
        colors = (level_colors(k, labels) if level_colors else None) or {}
        levels.append({"source_obs": chain[k], "labels": labels,
                       "colors": {l: colors.get(l, "#888888") for l in labels} if level_colors else {}})
        parents.append([int(pos[l]) for l in anc_k])
    return {"chain": list(chain), "levels": levels, "parents": parents}


# ---------------------------------------------------------------------------
# Cell-type levels as groupings
# ---------------------------------------------------------------------------
#: The per-cell field each coarser cell-type level is grouped by, k = 0 the
#: coarsest. The browser derives the same fields (frontend/js/hierarchy.js
#: addLevelFields) and so does the tool SDK (sdk/pointillviz_tool/_format.py).
CELL_TYPE_LEVEL_PREFIX = "cell_type_level_"


def cell_type_levels(meta: dict) -> list:
    """The coarser levels of the cell-type hierarchy as groupings, coarse ->
    fine: [{field, k, source_obs, labels, colors, parents, missing_idx}].

    [] when the dataset has none, or when its mapping does not fit the cell
    types — the checks the browser's HIERARCHY.model makes, so both sides
    offer the same levels: fewer than MAX_LEVELS levels, one parent per cell
    type and in range, and every group under a single group of the level
    above. `missing_idx` is 255, or 65535 past 254 groups."""
    h = (meta.get("hierarchies") or {}).get("cell_types")
    leaves = meta.get("cell_types") or []
    if not h or not leaves:
        return []
    levels, parents = h.get("levels"), h.get("parents")
    if (not isinstance(levels, list) or not levels or not isinstance(parents, list)
            or len(parents) != len(levels) or len(levels) >= MAX_LEVELS):
        return []
    out = []
    for k, (lvl, par) in enumerate(zip(levels, parents)):
        lvl = lvl or {}
        labels = lvl.get("labels")
        if not isinstance(labels, list) or not labels:
            return []
        if (not isinstance(par, list) or len(par) != len(leaves)
                or any(type(p) is not int or p < 0 or p >= len(labels) for p in par)):
            return []
        out.append({
            "field": f"{CELL_TYPE_LEVEL_PREFIX}{k}", "k": k,
            "source_obs": lvl.get("source_obs") or f"level {k + 1}",
            "labels": [str(x) for x in labels], "colors": dict(lvl.get("colors") or {}),
            "parents": list(par), "missing_idx": 255 if len(labels) <= 254 else 65535,
        })
    for k in range(1, len(out)):
        up = {}
        for g, p in zip(out[k]["parents"], out[k - 1]["parents"]):
            if up.setdefault(g, p) != p:
                return []
    return out


def cell_type_level_codes(meta: dict, leaf_codes) -> dict:
    """{field: codes} for each coarser cell-type level: a cell's level-k group,
    from its cell_type_idx code, or the level's missing sentinel where the cell
    has no type (or a code outside the cell types)."""
    levels = cell_type_levels(meta)
    if not levels:
        return {}
    leaf = np.asarray(leaf_codes)
    n = len(meta["cell_types"])
    leaf_missing = int(meta.get("cell_type_missing_idx", 255))
    top = int(leaf.max()) if leaf.size else 0
    size = max(n, leaf_missing + 1, top + 1)
    out = {}
    for lvl in levels:
        dtype = np.uint8 if lvl["missing_idx"] == 255 else np.uint16
        lut = np.full(size, lvl["missing_idx"], dtype=dtype)
        lut[:n] = np.asarray(lvl["parents"], dtype=dtype)
        if leaf_missing < n:
            lut[leaf_missing] = lvl["missing_idx"]
        out[lvl["field"]] = lut[leaf]
    return out
