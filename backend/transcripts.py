"""
Pack a transcripts table (one row per detected molecule) into the ``TXB1``
product the Transcripts tab streams.

Input: exactly three formats, chosen by extension — ``.parquet``, ``.csv`` and
``.csv.gz`` — streamed with pyarrow (``ParquetFile.iter_batches`` /
``pyarrow.csv.open_csv``, which inflates .gz itself). Columns are x, y, gene
and optionally qv and cell_id; vendor names are recognised (Xenium
``x_location/y_location/feature_name/qv/cell_id``, MERSCOPE
``global_x/global_y/gene/cell_id``, CosMx ``x_global_px/y_global_px/target/
cell_ID``, generic ``x/y/gene``). ``scale`` multiplies x and y into the cell
coordinate space; ``world_offset`` is recorded, never applied (the same rule
as images and polygons, see convert._layout_shift).

Product:

    datasets/<name>/transcripts/
      genes.bin                   gene-major, every transcript
      tiles/L<L>/<tx>_<ty>.bin    nested random pyramid, level 0 = finest

Summary: build_transcripts() returns exactly ``meta["transcripts"]``. Nothing
on disk describes the layout — a ``*.json`` under /datasets/ is served
no-store — and the files are headerless: n = byteLength / record size.

Priority. Every kept transcript gets a fixed priority u in [0, 1): its rank in
ONE seeded random permutation, divided by n. Level L holds exactly
{u < 4^-L}, i.e. the first ceil(n / 4^L) transcripts in priority order, so the
levels are nested by construction; and every record list below is sorted by u,
so ANY PREFIX of a gene run or of a tile is a uniform random subsample of it.
The permutation depends only on (seed, n), never on how the reader batched the
table, which is what makes a .parquet and a .csv.gz with the same rows build
byte-identical files.

Records (little-endian):

    genes.bin  6 B  {u16 qx, u16 qy, u8 qv, u8 flags}
               gene g (the order of meta.genes) starts at byte
               6 * sum(gene_counts[:g]); no offset table.
               x = quant.x0 + qx/65535 * (quant.x1 - quant.x0)   (same for y)
    tile       8 B  {u16 qx, u16 qy, u16 gene, u8 qv, u8 flags}
               x = quant.x0 + tx*side + qx/65535 * side, side = t0 * 2^L

    flags  bit0 = assigned to a cell (cell_id not null/NaN/''/'UNASSIGNED'/-1,
                  nor the text NA/None/NULL/N/A; '-1.0' counts as -1; and not
                  0 when the column is CosMx's `cell_ID`)
           bit1 = control / blank probe (NegControl*, BLANK*, Unassigned*,
                  Deprecated*, antisense*, SystemControl*, NegPrb*, and
                  Intergenic* — Xenium's genomic_control_probe; any case)
    qv     floor(clamp(qv, 0, 254)); 255 = unknown: no qv column, or a null qv
           inside one ("unknown" must not be hidden by the Q>=20 default).
           Floor, not round: for an integer t, floor(qv) >= t exactly when
           qv >= t, so the viewer's `u8 >= qvMin` is Xenium's `qv >= 20` rule
           (rounding would let 19.5 <= qv < 20 through)

Quantisation error is half a step: (x1-x0)/131070 in genes.bin (0.12 px over
a 16k px extent) and side/131070 in a tile (0.004 px at t0 = 512).

Tiles are squares of side t0 * 2^L from quant.(x0, y0), row-major, empty ones
not written; per level meta carries a presence bitmask (row-major, x fastest,
LSB-first, as imagepyramid/polygonpack) and one u32 count per tile. t0 is the
LARGEST power of two (world units) whose 99th-percentile non-empty level-0 tile
holds <= 131,072 records. Levels are added until one tile covers the extent,
so each level's tiles stay near the same per-tile count.

Files are raw, not gzipped: random-order u16 coordinates do not compress, and
raw keeps HTTP Range working (a gene is one Range prefix of genes.bin).

The build is written into a temp dir next to <out_dir>/transcripts and renamed
into place, so a reader never sees a half-written pyramid. Failures never
raise out of build_transcripts() — ingest must not break — they report
through ``progress`` and return None.

CLI:
    python -m backend.transcripts inspect <table>
    python -m backend.transcripts attach --dataset datasets/<name> --table F \
        [--x col --y col --gene col --qv col|none --cell-id col|none] [--scale s]
"""

from __future__ import annotations

import argparse
import base64
import gzip
import hashlib
import inspect
import json
import math
import os
import re
import shutil
import sys
import time
import traceback
from concurrent.futures import ThreadPoolExecutor

import numpy as np

FORMAT = "TXB1"
TABLE_FORMATS = ("parquet", "csv", "csv.gz")

REC_GENES = np.dtype([("qx", "<u2"), ("qy", "<u2"), ("qv", "u1"), ("flags", "u1")])
REC_TILES = np.dtype([("qx", "<u2"), ("qy", "<u2"), ("gene", "<u2"),
                      ("qv", "u1"), ("flags", "u1")])
assert REC_GENES.itemsize == 6 and REC_TILES.itemsize == 8

FLAG_ASSIGNED = 1
FLAG_CONTROL = 2
TILE_CAP = 131072            # p99 level-0 tile budget (records)
QV_DEFAULT_MIN = 20          # Xenium Explorer's default
QV_BINS = 32                 # histogram over 0..40, last bin also takes 40+
QV_BIN_WIDTH = 40.0 / QV_BINS
DEFAULT_SEED = 20260923
_Q = 65535.0
_CHUNK = 1 << 22             # rows per vectorised step: bounds the temporaries
_MAX_GENES = 65536           # u16 gene id

_CONTROL_PREFIXES = ("negcontrol", "blank", "unassigned", "deprecated",
                     "antisense", "systemcontrol", "negprb", "intergenic")

# Exact names first (in this order), then the same names case-insensitively.
_SUGGEST = {
    "x": ("x_location", "global_x", "x_global_px", "x"),
    "y": ("y_location", "global_y", "y_global_px", "y"),
    "gene": ("feature_name", "gene", "target", "gene_name", "feature"),
    "qv": ("qv",),
    "cell_id": ("cell_id", "cell_ID", "cell"),
}
_VENDORS = (("xenium", "x_location"), ("merscope", "global_x"),
            ("cosmx", "x_global_px"))


class TranscriptsError(ValueError):
    """Something the user can fix: wrong extension, missing column, bad scale."""


# ---- small helpers -------------------------------------------------------

def _mk_reporter(progress):
    """Normalise `progress` to reporter(pct, msg); never let it raise.

    convert.py's callback is progress(pct, msg); a standalone caller is more
    likely to pass progress(msg). Same contract as polygonpack._mk_reporter,
    copied rather than imported so this module never pays for cv2/shapely.
    """
    if progress is None:
        return lambda pct, msg: None
    two_arg = True
    try:
        params = list(inspect.signature(progress).parameters.values())
        positional = [p for p in params
                      if p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD)]
        if not any(p.kind == p.VAR_POSITIONAL for p in params):
            two_arg = len(positional) >= 2
    except Exception:
        pass

    def report(pct, msg):
        try:
            if two_arg:
                progress(int(pct), msg)
            else:
                progress(msg)
        except Exception:
            pass
    return report


def table_format(path) -> str:
    """'parquet' | 'csv' | 'csv.gz' from the file name, else TranscriptsError."""
    low = os.path.basename(str(path)).lower()
    if low.endswith(".parquet"):
        return "parquet"
    if low.endswith(".csv.gz"):
        return "csv.gz"
    if low.endswith(".csv"):
        return "csv"
    raise TranscriptsError(
        f"unsupported transcripts table {os.path.basename(str(path))!r}: "
        f"use .parquet, .csv or .csv.gz")


def _parquet_parts(path) -> list:
    """The files of a Parquet table: itself, or a folder's parts in part order (how a
    SpatialData store keeps points). Numbered parts sort as numbers."""
    if not os.path.isdir(path):
        return [path]
    names = [e.name for e in os.scandir(path) if e.is_file() and e.name.endswith(".parquet")]
    if not names:
        raise TranscriptsError(f"{os.path.basename(str(path))}: this folder has no .parquet parts")
    names.sort(key=lambda n: [int(t) if t.isdigit() else t for t in re.split(r"(\d+)", n)])
    return [os.path.join(path, n) for n in names]


def is_control(name) -> bool:
    return str(name).strip().lower().startswith(_CONTROL_PREFIXES)


def suggest_columns(names) -> dict:
    """{x, y, gene, qv, cell_id} -> a column name or None."""
    names = [str(n) for n in names]
    lower = {}
    for n in names:
        lower.setdefault(n.lower(), n)
    out = {}
    for role, cands in _SUGGEST.items():
        hit = next((c for c in cands if c in names), None)
        if hit is None:
            hit = next((lower[c.lower()] for c in cands if c.lower() in lower), None)
        out[role] = hit
    return out


def _vendor(names) -> str:
    s = set(map(str, names))
    return next((v for v, col in _VENDORS if col in s), "generic")


def _num(v):
    """A power of two as int when it is one, float otherwise (for meta)."""
    v = float(v)
    return int(v) if v.is_integer() else v


def _b64(a: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(a).tobytes()).decode("ascii")


def _mask_b64(counts: np.ndarray) -> str:
    """Bit-per-tile presence bitmask, row-major, x fastest, LSB-first."""
    bits = (np.asarray(counts) > 0).astype(np.uint8)
    if bits.size == 0:
        bits = np.zeros(1, np.uint8)
    return _b64(np.packbits(bits, bitorder="little"))


def _quant(v, span) -> np.ndarray:
    """[0, span] -> u16, round to nearest; clamped (the far edge lands on 65535)."""
    q = np.rint(np.asarray(v, np.float64) * (_Q / float(span)))
    return np.clip(q, 0, _Q).astype(np.uint16)


# ---- reading -------------------------------------------------------------

def _schema_names(path, fmt):
    import pyarrow.parquet as pq
    import pyarrow.csv as pcsv
    if fmt == "parquet":
        return list(pq.ParquetFile(_parquet_parts(path)[0]).schema_arrow.names)
    with pcsv.open_csv(path, read_options=pcsv.ReadOptions(block_size=1 << 20)) as r:
        return list(r.schema.names)


def _batches(path, fmt, cols: dict):
    """Yield RecordBatches holding exactly the mapped columns.

    CSV types are FORCED, never inferred: pyarrow infers from the first block
    only, so a cell_id column that reads as int64 for 1 MB and then hits
    "UNASSIGNED" (or a gene called "1") would abort the stream half way.
    """
    import pyarrow as pa
    want = [c for c in dict.fromkeys(cols.values()) if c]
    if fmt == "parquet":
        import pyarrow.parquet as pq
        for part in _parquet_parts(path):
            yield from pq.ParquetFile(part).iter_batches(batch_size=1 << 20, columns=want, use_threads=True)
        return
    import pyarrow.csv as pcsv
    types = {}
    for role in ("x", "y", "qv"):
        if cols.get(role):
            types[cols[role]] = pa.float64()
    for role in ("gene", "cell_id"):
        if cols.get(role):
            types[cols[role]] = pa.string()
    with pcsv.open_csv(
            path, read_options=pcsv.ReadOptions(block_size=16 << 20),
            convert_options=pcsv.ConvertOptions(include_columns=want,
                                                column_types=types)) as reader:
        for b in reader:
            yield b


def _f64(arr) -> np.ndarray:
    """Any numeric arrow array -> float64 numpy, null -> NaN."""
    import pyarrow as pa
    import pyarrow.compute as pc
    if pa.types.is_dictionary(arr.type):
        arr = arr.cast(arr.type.value_type)
    if arr.type != pa.float64():
        arr = pc.cast(arr, pa.float64(), safe=False)
    if arr.null_count:
        arr = pc.fill_null(arr, float("nan"))
    return arr.to_numpy(zero_copy_only=False)


def _gene_codes(arr, names: list, index: dict) -> np.ndarray:
    """Arrow gene column -> int32 temp ids (first-appearance order), -1 = null.

    Only dictionary entries a batch actually USES get an id: a parquet row
    group carries its whole dictionary, used or not.
    """
    import pyarrow as pa
    import pyarrow.compute as pc
    if not pa.types.is_dictionary(arr.type):
        if not (pa.types.is_string(arr.type) or pa.types.is_large_string(arr.type)):
            arr = pc.cast(arr, pa.string())
        arr = pc.dictionary_encode(arr)
    ind = arr.indices
    if ind.null_count:
        ind = pc.fill_null(ind, -1)
    ind = ind.to_numpy(zero_copy_only=False).astype(np.int64, copy=False)
    values = arr.dictionary.to_pylist()
    lut = np.full(len(values) + 1, -1, np.int32)        # slot [-1] catches null
    used = np.bincount(ind[ind >= 0], minlength=len(values)) if len(values) else []
    for j in np.flatnonzero(used):
        v = values[j]
        if v is None:
            continue
        # dictionary<binary> (e.g. a categorical of Xenium v1's bytes column)
        # yields bytes, and str(b"Actb") is "b'Actb'".
        v = v.decode("utf-8", "replace") if isinstance(v, (bytes, bytearray)) else str(v)
        if not v:
            continue
        gid = index.get(v)
        if gid is None:
            gid = index[v] = len(names)
            names.append(v)
            if gid >= _MAX_GENES:
                raise TranscriptsError(f"more than {_MAX_GENES:,} distinct genes; "
                                       f"the u16 gene id cannot hold them")
        lut[j] = gid
    return lut[ind]


def _assigned(arr, zero_unassigned: bool) -> np.ndarray:
    """Arrow cell_id column -> bool 'assigned to a cell'."""
    import pyarrow as pa
    import pyarrow.compute as pc
    t = arr.type
    if pa.types.is_dictionary(t):
        vals = np.append(_assigned(arr.dictionary, zero_unassigned), False)
        ind = arr.indices
        if ind.null_count:
            ind = pc.fill_null(ind, -1)
        return vals[ind.to_numpy(zero_copy_only=False).astype(np.int64)]
    valid = (np.ones(len(arr), bool) if not arr.null_count else
             arr.is_valid().to_numpy(zero_copy_only=False))
    if pa.types.is_integer(t) or pa.types.is_floating(t):
        if pa.types.is_floating(t):
            v = _f64(arr)
            ok = valid & np.isfinite(v)
        else:
            v = (pc.fill_null(arr, 0) if arr.null_count else arr).to_numpy(
                zero_copy_only=False).astype(np.int64, copy=False)
            ok = valid.copy()
        ok &= v != -1
        if zero_unassigned:
            ok &= v != 0
        return ok
    if not (pa.types.is_string(t) or pa.types.is_large_string(t)):
        arr = pc.cast(arr, pa.string())
    s = pc.utf8_upper(pc.utf8_trim_whitespace(arr))
    # CSV cell ids are read as text: pandas writes an int column holding NaN as
    # '-1.0' / '7.0' and R writes NA, so fold '<int>.0' to '<int>' and treat
    # the usual null spellings as unassigned, as a parquet float column would.
    s = pc.replace_substring_regex(s, pattern=r"^([+-]?\d+)\.0*$", replacement=r"\1")
    bad = (["", "UNASSIGNED", "-1", "NA", "NAN", "NONE", "NULL", "N/A"]
           + (["0"] if zero_unassigned else []))
    hit = pc.is_in(s, value_set=pa.array(bad, pa.string()))
    if hit.null_count:
        hit = pc.fill_null(hit, True)
    return valid & ~hit.to_numpy(zero_copy_only=False)


def _resolve_columns(names, cfg_cols) -> dict:
    """Mapped columns, defaulting to the recognised vendor names.

    x/y/gene fall back to suggestions when unset. qv / cell_id follow the
    import convention of three states: key ABSENT = auto-detect, key present
    but null/"" = the user said "none".
    """
    cfg_cols = dict(cfg_cols or {})
    sug = suggest_columns(names)
    out = {}
    for role in ("x", "y", "gene"):
        out[role] = cfg_cols.get(role) or sug[role]
        if not out[role]:
            raise TranscriptsError(f"no {role} column: pick one of {', '.join(names)}")
    for role in ("qv", "cell_id"):
        out[role] = (cfg_cols.get(role) or None) if role in cfg_cols else sug[role]
    for role, col in out.items():
        if col and col not in names:
            raise TranscriptsError(f"{role} column {col!r} is not in the table "
                                   f"(columns: {', '.join(names)})")
    req = [out["x"], out["y"], out["gene"]]
    if len(set(req)) != 3:
        raise TranscriptsError(f"x, y and gene must be three different columns, got {req}")
    return out


def _read_table(path, fmt, cols, scale, report, n_hint=None, affine=None):
    """Stream the table into flat numpy arrays (kept rows only). `affine`, six numbers
    (x' = a*x + b*y + c, y' = d*x + e*y + f), replaces `scale` when it is given.

    Returns (x f64, y f64, gene temp-id i32, qv u8, flags u8, names, stats).
    """
    names, index = [], {}
    xs, ys, gs, qs, fs = [], [], [], [], []
    hist = np.zeros(QV_BINS, np.int64)
    n_in = n_drop = 0
    zero_unassigned = cols.get("cell_id") == "cell_ID"
    t0 = time.time()
    next_report = 10_000_000
    for b in _batches(path, fmt, cols):
        m = b.num_rows
        if not m:
            continue
        n_in += m
        x = _f64(b.column(cols["x"]))
        y = _f64(b.column(cols["y"]))
        if affine is None:
            x, y = x * scale, y * scale
        else:
            x, y = (affine[0] * x + affine[1] * y + affine[2],
                    affine[3] * x + affine[4] * y + affine[5])
        g = _gene_codes(b.column(cols["gene"]), names, index)
        keep = np.isfinite(x) & np.isfinite(y) & (g >= 0)
        if cols.get("qv"):
            q = _f64(b.column(cols["qv"]))
            qf = q[keep]
            fin = ~np.isnan(qf)
            if fin.any():
                bins = np.floor(np.clip(qf[fin] / QV_BIN_WIDTH, 0, QV_BINS - 1)).astype(np.int64)
                hist += np.bincount(bins, minlength=QV_BINS)
            # floor + cap 254: see the qv line of the format notes above.
            qu = np.where(fin, np.floor(np.clip(np.nan_to_num(qf, nan=0.0), 0, 254)),
                          255).astype(np.uint8)
        else:
            qu = np.full(int(keep.sum()), 255, np.uint8)
        if cols.get("cell_id"):
            fl = (_assigned(b.column(cols["cell_id"]), zero_unassigned)[keep]
                  .astype(np.uint8) * FLAG_ASSIGNED)
        else:
            fl = np.zeros(int(keep.sum()), np.uint8)
        n_drop += int(m - keep.sum())
        xs.append(x[keep])
        ys.append(y[keep])
        gs.append(g[keep])
        qs.append(qu)
        fs.append(fl)
        if n_in >= next_report:
            next_report += 10_000_000
            pct = 40.0 * n_in / n_hint if n_hint else 20
            report(min(40, pct), f"read {n_in:,} rows ({time.time() - t0:.1f}s)")

    def cat(parts, dt):
        return np.concatenate(parts).astype(dt, copy=False) if parts else np.zeros(0, dt)
    x = cat(xs, np.float64); del xs
    y = cat(ys, np.float64); del ys
    g = cat(gs, np.int32); del gs
    qv = cat(qs, np.uint8); del qs
    fl = cat(fs, np.uint8); del fs
    return x, y, g, qv, fl, names, {"n_in": n_in, "n_dropped": n_drop,
                                    "qv_hist": hist, "read_seconds": time.time() - t0}


# ---- geometry ------------------------------------------------------------

def _tile_keys(x, y, sel, x0, y0, side, cols, rows) -> np.ndarray:
    """int32 row-major tile index of rows `sel` at one level (chunked)."""
    key = np.empty(sel.size, np.int32)
    for a in range(0, sel.size, _CHUNK):
        s = sel[a:a + _CHUNK]
        # side is a power of two, so this division is exact and the level L+1
        # tile of a point is exactly its level L tile >> 1 — nesting is exact.
        tx = np.clip(np.floor((x[s] - x0) / side), 0, cols - 1).astype(np.int32)
        ty = np.clip(np.floor((y[s] - y0) / side), 0, rows - 1).astype(np.int32)
        key[a:a + _CHUNK] = ty * np.int32(cols) + tx
    return key


def _choose_t0(x, y, x0, y0, w, h, cap, report):
    """(k0, k_max): t0 = 2^k0, one tile of 2^k_max covers the extent.

    One fine histogram (<= 1024 cells a side), pooled 2x2 per coarser power of
    two — exact, because the grids share an origin and a coarse tile is
    exactly four fine ones — then the coarsest level whose p99 fits the cap.
    """
    span = max(w, h)
    k_max = int(math.ceil(math.log2(span)))
    k_f = k_max - 10
    side = 2.0 ** k_f
    cols = max(1, int(math.ceil(w / side)))
    rows = max(1, int(math.ceil(h / side)))
    allrows = np.arange(x.size, dtype=np.int64)
    H = np.bincount(_tile_keys(x, y, allrows, x0, y0, side, cols, rows),
                    minlength=cols * rows).reshape(rows, cols)
    del allrows
    grids = [(k_f, H)]
    while H.shape != (1, 1):
        H = np.pad(H, ((0, H.shape[0] % 2), (0, H.shape[1] % 2)))
        H = H[0::2, 0::2] + H[1::2, 0::2] + H[0::2, 1::2] + H[1::2, 1::2]
        grids.append((grids[-1][0] + 1, H))
    for k, G in reversed(grids):                        # coarse -> fine
        nz = G[G > 0]
        if nz.size and float(np.percentile(nz, 99)) <= cap:
            return k, max(k, k_max)
    report(45, f"  WARN: even {side:g}-unit tiles hold more than {cap:,} "
               f"transcripts at p99; using that grid")
    return k_f, k_max


# ---- writing -------------------------------------------------------------

def _write_bytes(task):
    path, buf = task
    with open(path, "wb") as f:
        f.write(buf)
    return len(buf)


def _build_level(L, side, x, y, g, qv, fl, sel0, x0, y0, w, h, level_dir, pool):
    """Write tiles/L<L>/ for the rows `sel0` (priority order); return meta entry."""
    cols = max(1, int(math.ceil(w / side)))
    rows = max(1, int(math.ceil(h / side)))
    ntiles = cols * rows
    key = _tile_keys(x, y, sel0, x0, y0, side, cols, rows)
    # STABLE sort keeps the priority order inside every tile; u16 keys (up to
    # 65,536 tiles a level) take numpy's radix sort.
    order = np.argsort(key.astype(np.uint16) if ntiles <= 65536 else key, kind="stable")
    counts = np.bincount(key, minlength=ntiles).astype(np.uint32)
    key = key[order]
    sel = sel0[order]
    del order
    rec = np.empty(sel.size, REC_TILES)
    for a in range(0, sel.size, _CHUNK):
        s = sel[a:a + _CHUNK]
        k = key[a:a + _CHUNK]
        tx0 = x0 + (k % cols).astype(np.float64) * side
        ty0 = y0 + (k // cols).astype(np.float64) * side
        r = rec[a:a + _CHUNK]
        r["qx"] = _quant(x[s] - tx0, side)
        r["qy"] = _quant(y[s] - ty0, side)
        r["gene"] = g[s]
        r["qv"] = qv[s]
        r["flags"] = fl[s]
    del key, sel
    os.makedirs(level_dir, exist_ok=True)
    raw = rec.view(np.uint8)
    ends = np.cumsum(counts.astype(np.int64)) * REC_TILES.itemsize
    tasks = []
    for t in np.flatnonzero(counts):
        lo = int(ends[t]) - int(counts[t]) * REC_TILES.itemsize
        ty, tx = divmod(int(t), cols)
        tasks.append((os.path.join(level_dir, f"{tx}_{ty}.bin"), raw[lo:int(ends[t])]))
    n_bytes = sum(pool.map(_write_bytes, tasks))
    nz = counts[counts > 0]
    return {
        "level": int(L), "side": _num(side), "cols": cols, "rows": rows,
        "n": int(rec.size), "n_tiles": len(tasks),
        "max_tile": int(nz.max()) if nz.size else 0,
        "bytes": int(n_bytes),
        "tile_mask_b64": _mask_b64(counts),
        "counts_b64": _b64(counts.astype("<u4")),
    }


def _swap_into_place(tmp_dir, final_dir):
    """Replace final_dir by tmp_dir. A directory rename cannot overwrite a
    non-empty one, so the old product is moved aside first and deleted last."""
    old = None
    if os.path.lexists(final_dir):
        old = os.path.join(os.path.dirname(final_dir),
                           f".{os.path.basename(final_dir)}.old-{os.getpid()}-{time.time_ns()}")
        os.rename(final_dir, old)
    os.rename(tmp_dir, final_dir)
    if old:
        shutil.rmtree(old, ignore_errors=True)


# ---- public API ----------------------------------------------------------

def build_transcripts(table_path, out_dir, cfg=None, *, world_offset=(0.0, 0.0),
                      cell_extent=None, progress=None):
    """Build <out_dir>/transcripts/** from a transcripts table.

    `out_dir` is the DATASET directory. `cfg` is schema.transcripts:
    {format?, columns: {x, y, gene, qv?, cell_id?}, scale?, seed?, tile_cap?}.
    `cell_extent` ({x: [lo, hi], y: [lo, hi]} of the cells) only feeds a
    registration warning. Returns exactly meta["transcripts"], or None when
    anything at all went wrong (reported through `progress`).
    """
    report = _mk_reporter(progress)
    t_start = time.time()
    cfg = dict(cfg or {})
    tmp = None
    pool = None
    try:
        import pyarrow  # noqa: F401  (a clear WARN, not an ImportError trace)
    except Exception:
        report(0, "  WARN: the transcripts builder needs pyarrow; skipping transcripts")
        return None
    try:
        path = os.path.abspath(str(table_path))
        fmt = table_format(path)
        want_fmt = str(cfg.get("format") or "auto").lower()
        if want_fmt not in ("auto", fmt):
            raise TranscriptsError(f"format {want_fmt!r} does not match the file name ({fmt})")
        if not (os.path.isfile(path) or (fmt == "parquet" and os.path.isdir(path))):
            raise TranscriptsError(f"transcripts table not found: {path}")
        scale = float(cfg.get("scale") or 1.0)
        if not (math.isfinite(scale) and scale > 0):
            raise TranscriptsError(f"scale must be a positive number, got {cfg.get('scale')!r}")
        seed = int(cfg.get("seed", DEFAULT_SEED))
        cap = int(cfg.get("tile_cap", TILE_CAP))
        names_in = _schema_names(path, fmt)
        cols = _resolve_columns(names_in, cfg.get("columns"))
        n_hint = None
        if fmt == "parquet":
            import pyarrow.parquet as pq
            n_hint = sum(pq.ParquetFile(f).metadata.num_rows for f in _parquet_parts(path))
        affine = cfg.get("affine")
        if affine is not None:
            affine = [float(v) for v in affine]
            if len(affine) != 6 or not all(math.isfinite(v) for v in affine):
                raise TranscriptsError(f"affine must be six numbers, got {cfg.get('affine')!r}")
        report(0, f"reading {os.path.basename(path)} ({fmt}"
                  f"{f', {n_hint:,} rows' if n_hint else ''}; x={cols['x']} y={cols['y']} "
                  f"gene={cols['gene']} qv={cols['qv']} cell_id={cols['cell_id']}"
                  f"{f', scale {scale:g}' if scale != 1.0 and affine is None else ''}"
                  f"{', transform from the store' if affine is not None else ''})")

        x, y, gtmp, qv, fl, tnames, st = _read_table(path, fmt, cols, scale, report, n_hint, affine=affine)
        n = int(x.size)
        if n == 0:
            report(40, f"  WARN: no usable transcripts in {os.path.basename(path)} "
                       f"({st['n_in']:,} rows, all dropped)")
            return None
        warnings = []
        if st["n_dropped"]:
            warnings.append(f"{st['n_dropped']:,} rows dropped (non-finite x/y or no gene)")
        report(40, f"read {n:,} transcripts, {len(tnames):,} genes in {st['read_seconds']:.1f}s"
                   + (f" ({warnings[-1]})" if st["n_dropped"] else ""))

        # Final gene order: case-insensitive name order — deterministic whatever
        # order the reader met them in (a parquet dictionary vs CSV rows).
        tcounts = np.bincount(gtmp, minlength=len(tnames))
        live = [i for i in range(len(tnames)) if tcounts[i] > 0]
        live.sort(key=lambda i: (tnames[i].casefold(), tnames[i]))
        genes = [tnames[i] for i in live]
        lut = np.zeros(len(tnames), np.uint16)
        lut[live] = np.arange(len(live), dtype=np.uint16)
        g = lut[gtmp]
        del gtmp
        gene_counts = np.bincount(g, minlength=len(genes)).astype(np.int64)
        ctrl = np.array([is_control(s) for s in genes], bool)
        fl |= (ctrl[g].astype(np.uint8) * FLAG_CONTROL)

        # Quantisation box: integer-aligned, at least one unit wide.
        xlo, xhi, ylo, yhi = (float(v) for v in (x.min(), x.max(), y.min(), y.max()))
        x0, x1 = math.floor(xlo), math.ceil(xhi)
        y0, y1 = math.floor(ylo), math.ceil(yhi)
        x1 = max(x1, x0 + 1)
        y1 = max(y1, y0 + 1)
        w, h = float(x1 - x0), float(y1 - y0)

        if cell_extent and cell_extent.get("x") and cell_extent.get("y"):
            (cx0, cx1), (cy0, cy1) = cell_extent["x"], cell_extent["y"]
            px, py = 0.05 * (cx1 - cx0), 0.05 * (cy1 - cy0)
            inside = float(np.mean((x >= cx0 - px) & (x <= cx1 + px)
                                   & (y >= cy0 - py) & (y <= cy1 + py)))
            sug, ratio = _suggest_scale({"x": [xlo, xhi], "y": [ylo, yhi]}, cell_extent)
            if inside < 0.5:
                warnings.append(f"only {100 * inside:.1f}% of transcripts fall inside the "
                                f"cells' extent — the coordinates probably need a scale")
                report(41, f"  WARN: {warnings[-1]}")
            elif (ratio is not None and cx1 - cx0 > 2 * (xhi - xlo)
                  and cy1 - cy0 > 2 * (yhi - ylo)):
                # All inside, yet under half the cells' span on both axes: a
                # crop, or a µm table over px cells built at scale 1 — which
                # the inside test alone never flags. Scales are of the raw table.
                warnings.append(
                    f"the transcripts cover about 1/{ratio:.3g} of the cells' extent"
                    + (f" and scale ~{sug * scale:.4g} would register them with the "
                       f"cells: other units?" if sug != 1.0 else
                       f": a crop, or other units (then scale ~{ratio * scale:.4g})?"))
                report(41, f"  WARN: {warnings[-1]}")

        # Priority = rank in one seeded permutation (see module docstring).
        perm = np.random.default_rng(seed).permutation(n)
        k0, k_max = _choose_t0(x, y, x0, y0, w, h, cap, report)
        t0 = 2.0 ** k0
        n_levels = k_max - k0 + 1
        report(45, f"t0 = {t0:g} world units, {n_levels} levels, extent {w:g} x {h:g} "
                   f"({time.time() - t_start:.1f}s)")

        final_dir = os.path.join(out_dir, "transcripts")
        os.makedirs(out_dir, exist_ok=True)
        tmp = os.path.join(out_dir, f".transcripts.tmp-{os.getpid()}-{time.time_ns()}")
        os.makedirs(os.path.join(tmp, "tiles"))
        pool = ThreadPoolExecutor(max_workers=min(32, os.cpu_count() or 4))

        # genes.bin: stable sort of the priority order by gene (u16 -> radix).
        order = perm[np.argsort(g[perm], kind="stable")]
        rec = np.empty(n, REC_GENES)
        for a in range(0, n, _CHUNK):
            s = order[a:a + _CHUNK]
            r = rec[a:a + _CHUNK]
            r["qx"] = _quant(x[s] - x0, w)
            r["qy"] = _quant(y[s] - y0, h)
            r["qv"] = qv[s]
            r["flags"] = fl[s]
        del order
        sha = hashlib.sha1(rec.view(np.uint8))
        genes_path = os.path.join(tmp, "genes.bin")
        rec.tofile(genes_path)
        genes_bytes = int(rec.nbytes)
        del rec
        report(55, f"genes.bin {genes_bytes / 1e6:.1f} MB ({time.time() - t_start:.1f}s)")

        levels = []
        tile_bytes = 0
        for L in range(n_levels):
            n_L = -(-n // 4 ** L)                       # |{rank < n / 4^L}|
            lvl = _build_level(L, t0 * 2 ** L, x, y, g, qv, fl, perm[:n_L], x0, y0, w, h,
                               os.path.join(tmp, "tiles", f"L{L}"), pool)
            levels.append(lvl)
            tile_bytes += lvl["bytes"]
            report(55 + 40 * (L + 1) / n_levels,
                   f"L{L}: side {lvl['side']}, {lvl['n_tiles']} tiles, {lvl['n']:,} "
                   f"records, max {lvl['max_tile']:,}/tile, {lvl['bytes'] / 1e6:.1f} MB "
                   f"({time.time() - t_start:.1f}s)")
        pool.shutdown(wait=True)
        pool = None
        del perm

        _swap_into_place(tmp, final_dir)
        tmp = None
        n_assigned = int(np.count_nonzero(fl & FLAG_ASSIGNED)) if cols["cell_id"] else None
        hist = st["qv_hist"]
        # Content key for ?v= cache busting (tiles are served immutable): the
        # bytes of genes.bin plus the pyramid's shape, so an identical rebuild
        # keeps every cached tile and a changed one never serves stale bytes.
        sha.update(json.dumps([t0, seed, [x0, y0, x1, y1], genes,
                               [lv["counts_b64"] for lv in levels]]).encode())
        total_bytes = genes_bytes + tile_bytes
        build_seconds = round(time.time() - t_start, 2)
        report(100, f"{n:,} transcripts, {len(genes):,} genes, {n_levels} levels, "
                    f"{sum(lv['n_tiles'] for lv in levels):,} tiles, "
                    f"{total_bytes / 1e6:.1f} MB in {build_seconds:.1f}s")
        return {
            "format": FORMAT,
            "n_total": n,
            "genes": genes,
            "gene_counts": [int(c) for c in gene_counts],
            "gene_ctrl": [int(c) for c in ctrl],
            "quant": {"x0": x0, "y0": y0, "x1": x1, "y1": y1},
            "world_offset": [float(world_offset[0]), float(world_offset[1])],
            "t0": _num(t0),
            "record_bytes": {"genes": REC_GENES.itemsize, "tiles": REC_TILES.itemsize},
            "levels": levels,
            "qv": {"present": bool(cols["qv"]),
                   "default_min": QV_DEFAULT_MIN if cols["qv"] else 0,
                   "hist": [int(v) for v in hist] if cols["qv"] else None,
                   "hist_bin_width": QV_BIN_WIDTH},
            "has_cell_id": bool(cols["cell_id"]),
            "n_assigned": n_assigned,
            "n_dropped": int(st["n_dropped"]),
            "source": {"path": path, "format": fmt, "columns": cols, "scale": scale,
                       "seed": seed, **({"affine": affine} if affine is not None else {})},
            "content_key": sha.hexdigest()[:12],
            "warnings": warnings,
            "build_seconds": build_seconds,
            "total_bytes": int(total_bytes),
        }
    except Exception as e:
        report(0, f"  WARN: transcripts builder failed: {type(e).__name__}: {e}")
        if not isinstance(e, TranscriptsError):
            traceback.print_exc()
        return None
    finally:
        if pool is not None:
            pool.shutdown(wait=True)
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


# ---- introspection -------------------------------------------------------

def _jsonable(v):
    if v is None or isinstance(v, (bool, int, str)):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else None
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    return str(v)


def _type_name(t) -> str:
    import pyarrow as pa
    if pa.types.is_dictionary(t):
        return f"dictionary<{t.value_type}>"
    return str(t)


def _extent_of(tbl, xcol, ycol):
    ext = {}
    for axis, col in (("x", xcol), ("y", ycol)):
        if not col or col not in tbl.column_names:
            return None
        try:
            v = _f64(tbl.column(col).combine_chunks())
        except Exception:
            return None
        v = v[np.isfinite(v)]
        if not v.size:
            return None
        ext[axis] = [float(v.min()), float(v.max())]
    return ext


def _parquet_stats_extent(pf, xcol, ycol):
    """Exact x/y extent from row-group statistics, or None if any is missing."""
    md = pf.metadata
    ext = {}
    for axis, col in (("x", xcol), ("y", ycol)):
        if not col:
            return None
        lo, hi = math.inf, -math.inf
        for i in range(md.num_row_groups):
            rg = md.row_group(i)
            cc = next((rg.column(j) for j in range(rg.num_columns)
                       if rg.column(j).path_in_schema == col), None)
            s = cc.statistics if cc is not None else None
            if s is None or not s.has_min_max:
                return None
            try:
                lo, hi = min(lo, float(s.min)), max(hi, float(s.max))
            except (TypeError, ValueError):
                return None
        if not (math.isfinite(lo) and math.isfinite(hi)):
            return None
        ext[axis] = [lo, hi]
    return ext


def _csv_row_estimate(path, fmt, sample_bytes=8 << 20):
    """(n_rows, exact) from newline density in the first `sample_bytes`."""
    size = os.path.getsize(path)
    if fmt == "csv":
        with open(path, "rb") as f:
            buf = f.read(sample_bytes)
        eof = len(buf) >= size
        consumed = max(1, len(buf))
    else:
        with open(path, "rb") as raw, gzip.GzipFile(fileobj=raw) as gz:
            buf = gz.read(sample_bytes)
            eof = len(buf) < sample_bytes
            consumed = max(1, raw.tell())
    lines = buf.count(b"\n") + (1 if buf and not buf.endswith(b"\n") and eof else 0)
    if eof:
        return max(0, lines - 1), True                  # minus the header
    return max(0, int(round((lines - 1) * size / consumed))), False


def _suggest_scale(ext, cell_extent):
    """(scale, span ratio cells/table) mapping the table onto the cells, or
    (None, None). The ratio r is the geometric mean of the per-axis ratios.

    Scale r when x * r, y * r (about the origin, as the build applies it)
    lands the table's box on the cells' box with one ratio for both axes:
    other units. That test comes first because a µm table over px cells whose
    origin is near 0 (Xenium µm onto 0.2125 µm px, r = 4.706) also lies inside
    the cells' box. Otherwise a table inside the cells' box is a crop and keeps
    scale 1, and a table that does not fit gets r.
    """
    try:
        (cx0, cx1), (cy0, cy1) = cell_extent["x"], cell_extent["y"]
        (tx0, tx1), (ty0, ty1) = ext["x"], ext["y"]
        rx, ry = (cx1 - cx0) / (tx1 - tx0), (cy1 - cy0) / (ty1 - ty0)
        r = math.sqrt(rx * ry)
        mx, my = 0.05 * (cx1 - cx0), 0.05 * (cy1 - cy0)
        fits = (tx0 >= cx0 - mx and tx1 <= cx1 + mx and ty0 >= cy0 - my and ty1 <= cy1 + my)
        registers = (abs(rx / ry - 1) < 0.1
                     and max(abs(tx0 * r - cx0), abs(tx1 * r - cx1)) <= 2 * mx
                     and max(abs(ty0 * r - cy0), abs(ty1 * r - cy1)) <= 2 * my)
    except Exception:
        return None, None
    if not (math.isfinite(r) and r > 0):
        return None, None
    if 0.9 <= r <= 1.1 or (fits and not registers):
        return 1.0, r
    return float(f"{r:.4g}"), r


def introspect_table(path, cell_extent=None, n_sample=5) -> dict:
    """Describe a transcripts table for the import wizard.

    Returns {path, format, size_bytes, n_rows, n_rows_exact, columns [{name,
    type}], vendor, suggested {x, y, gene, qv, cell_id}, sample_rows,
    sample_extent {x, y} | None, extent_exact, suggested_scale, ratio,
    warnings}. `ratio` is the cells'/table's span ratio (geometric mean of x
    and y, 4 significant digits) whenever `cell_extent` is given and the
    table's extent is known, else None: the scale that would make the spans
    agree, even where suggested_scale stays 1 because the table looks like a crop.
    Raises TranscriptsError for an unsupported extension or a missing file.
    """
    import pyarrow as pa
    path = os.path.abspath(str(path))
    fmt = table_format(path)
    if not (os.path.isfile(path) or (fmt == "parquet" and os.path.isdir(path))):
        raise TranscriptsError(f"not a file: {path}")
    warnings = []
    size_bytes = 0
    if fmt == "parquet":
        import pyarrow.parquet as pq
        files = _parquet_parts(path)
        size_bytes = sum(os.path.getsize(f) for f in files)
        readers = [pq.ParquetFile(f) for f in files]
        pf = readers[0]
        schema = pf.schema_arrow
        n_rows, exact = sum(int(r.metadata.num_rows) for r in readers), True
        sug = suggest_columns(schema.names)
        first = next(pf.iter_batches(batch_size=n_sample), None)
        sample = pa.Table.from_batches([first]) if first is not None else schema.empty_table()
        exts = [_parquet_stats_extent(r, sug["x"], sug["y"]) for r in readers]
        ext = None
        if all(e is not None for e in exts):
            ext = {a: [min(e[a][0] for e in exts), max(e[a][1] for e in exts)] for a in ("x", "y")}
        ext_exact = ext is not None
        if ext is None and sug["x"] and sug["y"]:
            # No statistics: sample up to 8 row groups spread over the table
            # (row groups are often spatially ordered, e.g. by FOV).
            groups = [(r, i) for r in readers for i in range(r.metadata.num_row_groups)]
            picks = sorted(set(np.linspace(0, len(groups) - 1, min(8, len(groups))).astype(int))) if groups else []
            parts = [groups[int(k)][0].read_row_group(groups[int(k)][1], columns=[sug["x"], sug["y"]]).slice(0, 50_000)
                     for k in picks]
            ext = _extent_of(pa.concat_tables(parts), sug["x"], sug["y"]) if parts else None
    else:
        size_bytes = os.path.getsize(path)
        import pyarrow.csv as pcsv
        batches = []
        with pcsv.open_csv(path, read_options=pcsv.ReadOptions(block_size=4 << 20)) as r:
            schema = r.schema
            got = 0
            try:
                for b in r:
                    batches.append(b)
                    got += b.num_rows
                    if got >= 200_000:
                        break
            except pa.ArrowInvalid as exc:
                # Types are inferred from the first block only; a later block
                # can contradict them ("UNASSIGNED" in an int-looking cell_id).
                # The build forces types, so this only shortens the sample.
                warnings.append(f"sample stopped at row {got:,}: {exc}")
        tbl = pa.Table.from_batches(batches, schema=schema)
        n_rows, exact = _csv_row_estimate(path, fmt)
        sug = suggest_columns(schema.names)
        sample = tbl.slice(0, n_sample)
        ext = _extent_of(tbl, sug["x"], sug["y"])
        ext_exact = tbl.num_rows >= n_rows and exact
        if not exact:
            warnings.append(f"row count estimated from the first 8 MB (~{n_rows:,})")
        if ext is not None and not ext_exact:
            warnings.append(f"extent measured on the first {tbl.num_rows:,} rows only")
    for role in ("x", "y", "gene"):
        if not sug[role]:
            warnings.append(f"no {role} column recognised — pick one")
    rows = [{k: _jsonable(v) for k, v in row.items()} for row in sample.to_pylist()]
    scale, ratio = _suggest_scale(ext, cell_extent) if (ext and cell_extent) else (None, None)
    if scale is not None and scale != 1.0:
        warnings.append(f"the table spans {1 / scale:.4g}x the cells' extent; "
                        f"suggested scale {scale:g}")
    elif scale == 1.0 and ratio > 1.5:
        warnings.append(f"the table covers about 1/{ratio:.3g} of the cells' extent: a "
                        f"crop at scale 1, or other units (then scale ~{ratio:.4g})")
    return {
        "path": path,
        "format": fmt,
        "size_bytes": size_bytes,
        "n_rows": n_rows,
        "n_rows_exact": bool(exact),
        "columns": [{"name": f.name, "type": _type_name(f.type)} for f in schema],
        "vendor": _vendor(schema.names),
        "suggested": sug,
        "sample_rows": rows,
        "sample_extent": ext,
        "extent_exact": bool(ext_exact),
        "suggested_scale": scale,
        "ratio": float(f"{ratio:.4g}") if ratio is not None else None,
        "warnings": warnings,
    }


# ---- retrofit an existing dataset ------------------------------------------

def _atomic_json(path, obj):
    tmp = f"{path}.tmp-{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def _with_key_after(d: dict, key, value, anchors) -> dict:
    """`d` with d[key] = value, in place if present, else right after the first
    anchor that exists (else at the end). Key order is preserved otherwise."""
    if key in d:
        return {k: (value if k == key else v) for k, v in d.items()}
    anchor = next((a for a in anchors if a in d), None)
    out = {}
    for k, v in d.items():
        out[k] = v
        if k == anchor:
            out[key] = value
    if anchor is None:
        out[key] = value
    return out


def attach(dataset_dir, table, columns=None, scale=1.0, seed=None, progress=None):
    """Build <dataset_dir>/transcripts/ and patch meta.json + the manifest.

    Refuses atlases and multi-section grids (one coordinate frame per product;
    the viewer shifts every section separately). Returns the meta block, or
    None if the build failed (meta.json is then left untouched).
    """
    report = _mk_reporter(progress)
    dataset_dir = os.path.abspath(dataset_dir)
    meta_path = os.path.join(dataset_dir, "meta.json")
    with open(meta_path) as f:
        meta = json.load(f)
    if meta.get("atlas"):
        raise TranscriptsError("transcripts cannot be attached to an atlas dataset")
    spatial = meta.get("spatial") or {}
    mode = spatial.get("mode")
    sections = meta.get("sections") or []
    n_levels = len(meta.get("section_levels") or [])
    if mode not in ("2d", "3d"):
        raise TranscriptsError(f"dataset has no spatial coordinates (mode {mode!r})")
    if mode == "2d" and n_levels > 1 and len(sections) > 1:
        raise TranscriptsError(f"{len(sections)} sections are laid out on a grid and "
                               f"meta.transcripts carries a single world_offset")
    from backend.convert import _json_finite, _layout_shift
    dx, dy = _layout_shift(sections, mode, n_levels,
                           section_id=sections[0].get("section_id") if sections else None)
    ranges = spatial.get("ranges") or {}
    cfg = {"format": table_format(table), "columns": dict(columns or {}), "scale": scale}
    if seed is not None:
        cfg["seed"] = int(seed)
    summary = build_transcripts(table, dataset_dir, cfg, world_offset=(dx, dy),
                                cell_extent={"x": ranges.get("x"), "y": ranges.get("y")},
                                progress=report)
    if not summary:
        return None

    with open(meta_path) as f:                          # re-read: may have changed
        meta = json.load(f)
    _atomic_json(meta_path, _json_finite(_with_key_after(
        meta, "transcripts", summary, ("polygons", "images", "boundaries", "embeddings"))))

    name = os.path.basename(dataset_dir)
    man_path = os.path.join(os.path.dirname(dataset_dir), "manifest.json")
    try:
        with open(man_path) as f:
            man = json.load(f)
        entries = man.get("datasets", [])
        hit = next((i for i, e in enumerate(entries) if e.get("name") in (name, meta.get("name"))), None)
        if hit is None:
            report(100, f"  WARN: {name!r} is not in {man_path}; manifest not patched")
        else:
            e = _with_key_after(entries[hit], "has_transcripts", True,
                                ("has_polygons", "has_images", "has_boundaries"))
            entries[hit] = _with_key_after(e, "n_transcripts", summary["n_total"],
                                           ("has_transcripts",))
            _atomic_json(man_path, man)
    except FileNotFoundError:
        report(100, f"  WARN: no manifest at {man_path}; manifest not patched")
    return summary


# ---- CLI -----------------------------------------------------------------

def _col_arg(v):
    """CLI column value: 'none' / '' switch an optional column off."""
    return None if v is None or str(v).strip().lower() in ("", "none", "null") else v


def main(argv=None):
    p = argparse.ArgumentParser(description="Transcripts tables -> TXB1 for PointillViz")
    sub = p.add_subparsers(dest="cmd", required=True)
    pi = sub.add_parser("inspect", help="describe a table (columns, suggestions, extent)")
    pi.add_argument("table")
    pa_ = sub.add_parser("attach", help="build <dataset>/transcripts and patch meta.json")
    pa_.add_argument("--dataset", required=True, help="datasets/<name>")
    pa_.add_argument("--table", required=True, help=".parquet, .csv or .csv.gz")
    for role in ("x", "y", "gene", "qv", "cell-id"):
        pa_.add_argument(f"--{role}", default=argparse.SUPPRESS,
                         help=f"{role} column (default: auto-detect"
                              f"{'; none = no column' if role in ('qv', 'cell-id') else ''})")
    pa_.add_argument("--scale", type=float, default=1.0,
                     help="multiply x/y by this to reach the cells' coordinates")
    pa_.add_argument("--seed", type=int, default=None)
    args = p.parse_args(argv)

    if args.cmd == "inspect":
        print(json.dumps(introspect_table(args.table), indent=2))
        return 0
    cols = {}
    for role, attr in (("x", "x"), ("y", "y"), ("gene", "gene"), ("qv", "qv"),
                       ("cell_id", "cell_id")):
        if hasattr(args, attr):
            cols[role] = _col_arg(getattr(args, attr))
    t = time.time()
    summary = attach(args.dataset, args.table, columns=cols, scale=args.scale,
                     seed=args.seed,
                     progress=lambda pct, msg: print(f"  [{int(pct):3d}%] {msg}", flush=True))
    if not summary:
        print("no transcripts written", file=sys.stderr)
        return 1
    try:
        import resource
        rss = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1e6
    except Exception:
        rss = float("nan")
    print(json.dumps({k: v for k, v in summary.items()
                      if k not in ("genes", "gene_counts", "gene_ctrl")}, indent=1)[:4000])
    print(f"attached {summary['n_total']:,} transcripts in {time.time() - t:.1f}s, "
          f"{summary['total_bytes'] / 1e6:.1f} MB, peak RSS {rss:.2f} GB")
    return 0


if __name__ == "__main__":
    sys.exit(main())
