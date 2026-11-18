"""The joint (niche × cell type) counts behind the Niche Enrichment panel.

The panel (frontend/js/nicheenrichment.js) compares each niche's cell types with
what its size and the cell types' totals predict, section by section, and adds
the sections up:

    observed[k][t] = Σ_s O_s[k][t]
    expected[k][t] = Σ_s rows_s[k] · cols_s[t] / N_s
    value          = log2((observed + 1) / (expected + 1))

where O_s is section s's count of cells in niche k of type t, rows_s and cols_s
its niche and type totals and N_s its cells carrying both annotations. A niche
is therefore compared with the composition of its own section, never with a
pool of sections whose compositions differ. With one section this is the
product of the marginals over all cells.

`niche_counts` gives the panel the O_s of every section. `meta` is the one
backend.atlas.statistics_meta binds to the request: for an atlas, the sections
the browser shows, every row of each, whatever level of detail it draws them
at (every section when the request names none); any other dataset as it is.
An atlas is counted per section of that composition; a flat dataset whose
cells carry a section column (written when it has more than one section), per
section; any other dataset as one section.

  {status, field, niches, cell_types, n_cells, n_counted, composition_key,
   sections: [{section_id, n_cells, n_counted,
               counts: n_niches × n_types, niche-major}]}

Cells missing either annotation are counted in no cell of the table; n_cells
says how many cells were read, n_counted how many carry both.
"""

from __future__ import annotations

import os
import threading
from collections import OrderedDict

import numpy as np

_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_LOCK = threading.Lock()
_KEEP = 16


class NicheCountsError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status

    def result(self) -> dict:
        return {"status": "error", "code": self.code, "error": self.message}


def _strata(meta: dict, fields: dict, n: int):
    """(per-cell stratum codes or None, [(section_id, code)]): an atlas's
    composed sections, a flat dataset's sections when its cells carry them,
    else one stratum holding every cell."""
    sections = meta.get("sections") or []
    codes = fields.get("section_idx")
    if codes is not None and len(sections) > 1:
        return (np.asarray(codes).astype(np.int64),
                [(str(s.get("section_id")), int(s.get("index", i))) for i, s in enumerate(sections)])
    sid = str(sections[0].get("section_id")) if len(sections) == 1 else "all"
    return None, [(sid, 0)]


def niche_counts(dataset_dir: str, meta: dict, field) -> dict:
    """Per-section joint counts of the niche column `field` and the cell
    types over the cells `meta` binds (module docstring)."""
    if not isinstance(field, str) or not field:
        raise NicheCountsError("bad_request", "Name the niche column ('field').")
    entry = next((c for c in meta.get("extra_categorical") or []
                  if c.get("name") == field and field != "cell_type_idx"), None)
    if entry is None or not entry.get("levels"):
        raise NicheCountsError("unknown_field", f"This dataset has no categorical column {field!r}.")
    types = meta.get("cell_types") or []
    if not types:
        raise NicheCountsError("no_cell_types", "This dataset has no cell types to count.")

    from backend.atlas import composition_key
    comp = meta.get("_composition")
    ckey = composition_key(comp) if comp is not None else None
    try:
        st = os.stat(os.path.join(dataset_dir, "meta.json"))
        stamp = (st.st_mtime_ns, st.st_size)
    except OSError:
        stamp = None
    key = (os.path.realpath(dataset_dir), field, ckey, stamp)
    with _LOCK:
        hit = _CACHE.get(key)
        if hit is not None:
            _CACHE.move_to_end(key)
            return hit

    from backend.diffexp import _load_cells_bin
    fields = _load_cells_bin(dataset_dir, meta)
    niche_raw, type_raw = fields.get(field), fields.get("cell_type_idx")
    if niche_raw is None:
        raise NicheCountsError("unknown_field", f"The cells of this dataset carry no column {field!r}.")
    if type_raw is None:
        raise NicheCountsError("no_cell_types", "The cells of this dataset carry no cell type.")
    n_niches, n_types = len(entry["levels"]), len(types)
    niche = np.asarray(niche_raw).astype(np.int64)
    ctype = np.asarray(type_raw).astype(np.int64)
    n = int(niche.shape[0])
    niche_missing = int(entry.get("missing_idx", 255))
    type_missing = int(meta.get("cell_type_missing_idx", 255))
    ok = ((niche != niche_missing) & (niche >= 0) & (niche < n_niches)
          & (ctype != type_missing) & (ctype >= 0) & (ctype < n_types))

    sec, strata = _strata(meta, fields, n)
    size = n_niches * n_types
    cell = niche * n_types + ctype
    out_sections = []
    if sec is None:
        sid, _ = strata[0]
        counts = np.bincount(cell[ok], minlength=size)
        out_sections.append({"section_id": sid, "n_cells": n, "n_counted": int(ok.sum()),
                             "counts": counts.tolist()})
    else:
        codes = [c for _, c in strata]
        lo, hi = min(codes), max(codes)
        span = hi - lo + 1
        inside = (sec >= lo) & (sec <= hi)
        both = ok & inside
        joint = np.bincount((sec[both] - lo) * size + cell[both], minlength=span * size)
        per_sec = np.bincount(sec[inside] - lo, minlength=span)
        per_ok = np.bincount(sec[both] - lo, minlength=span)
        for sid, c in strata:
            j = c - lo
            out_sections.append({"section_id": sid, "n_cells": int(per_sec[j]),
                                 "n_counted": int(per_ok[j]),
                                 "counts": joint[j * size:(j + 1) * size].tolist()})

    out = {"status": "ok", "field": field,
           "niches": [str(v) for v in entry["levels"]],
           "cell_types": [str(v) for v in types],
           "n_cells": n, "n_counted": int(sum(s["n_counted"] for s in out_sections)),
           "composition_key": ckey, "sections": out_sections}
    with _LOCK:
        _CACHE[key] = out
        while len(_CACHE) > _KEEP:
            _CACHE.popitem(last=False)
    return out
