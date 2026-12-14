"""
Read a local Zarr store, format 2 or 3, with what this environment already has.

The app pins ``zarr<3``, and zarr-python 2 cannot open a format 3 store
(``zarr.json``), which is what current ``spatialdata`` and NGFF 0.5 tools write.
Reading is small: a node is a folder with a JSON file, a chunk is a file, and every
codec that matters is in ``numcodecs``, which ``zarr`` already brings. So this module
reads both formats, read-only, from a local folder, and nothing about the zarr pin
has to change. Writing is not its job.

    g = zarrlite.open(path)            # Group or Array
    g.attrs, g.keys(), g["a/b"], "a" in g
    a.shape, a.dtype, a.chunks, a[slices and ints]

What it reads:

  * format 2: ``.zgroup`` / ``.zarray`` / ``.zattrs``; compressors and filters through
    ``numcodecs`` (object arrays through their vlen filter), either dimension separator;
  * format 3: ``zarr.json``; the codecs ``bytes``, ``transpose``, ``gzip``, ``zstd``,
    ``blosc``, ``crc32c``, ``vlen-utf8``, ``vlen-bytes`` and ``sharding_indexed``; both
    chunk key encodings; regular chunk grids;
  * record types, the way AnnData stores a record array (scanpy's rank_genes_groups,
    say): format 3's ``struct`` and its older name ``structured``, with fields given as
    objects or as pairs, and format 2's list of fields;
  * a missing chunk is the fill value, in both formats.

Refused, in one sentence: anything else, such as a codec nobody here can decode.
Consolidated metadata is ignored: every node keeps its own file anyway.
"""

from __future__ import annotations

import base64
import builtins
import json
import math
import os
import struct
from collections import OrderedDict

import numpy as np


class ZarrError(Exception):
    """A store this module cannot read, said in one sentence."""


def _load_json(path):
    try:
        with builtins.open(path, "rb") as f:
            return json.loads(f.read().decode("utf-8"))
    except FileNotFoundError:
        return None
    except (ValueError, UnicodeDecodeError) as e:
        raise ZarrError(f"{path}: not valid JSON ({e})")


def node_format(path):
    """2 or 3 if `path` is a Zarr node of that format, else None."""
    p = str(path)
    if os.path.isfile(os.path.join(p, "zarr.json")):
        return 3
    if os.path.isfile(os.path.join(p, ".zgroup")) or os.path.isfile(os.path.join(p, ".zarray")):
        return 2
    return None


def is_v3(path):
    return node_format(path) == 3


def open(path):            # noqa: A001  (the name every Zarr library uses)
    """The Group or Array at `path`."""
    p = os.path.abspath(str(path)).rstrip("/")
    fmt = node_format(p)
    if fmt is None:
        raise ZarrError(f"{os.path.basename(p)}: no Zarr metadata here (zarr.json, .zgroup or .zarray)")
    if fmt == 3:
        meta = _load_json(os.path.join(p, "zarr.json"))
        if not isinstance(meta, dict) or int(meta.get("zarr_format", 0)) != 3:
            raise ZarrError(f"{os.path.basename(p)}: zarr.json is not a format 3 node")
        attrs = meta.get("attributes") or {}
        if meta.get("node_type") == "array":
            return Array(p, _V3Layout(p, meta), attrs)
        return Group(p, attrs)
    attrs = _load_json(os.path.join(p, ".zattrs")) or {}
    if os.path.isfile(os.path.join(p, ".zarray")):
        return Array(p, _V2Layout(p, _load_json(os.path.join(p, ".zarray"))), attrs)
    return Group(p, attrs)


class Group:
    """A folder of nodes."""

    def __init__(self, path, attrs):
        self.path, self.attrs = path, attrs

    def _child(self, key):
        return os.path.join(self.path, *[s for s in str(key).split("/") if s])

    def __contains__(self, key):
        return node_format(self._child(key)) is not None

    def __getitem__(self, key):
        p = self._child(key)
        if node_format(p) is None:
            raise KeyError(key)
        return open(p)

    def keys(self):
        try:
            names = sorted(e.name for e in os.scandir(self.path) if e.is_dir())
        except OSError:
            return []
        return [n for n in names if node_format(os.path.join(self.path, n)) is not None]

    def __iter__(self):
        return iter(self.keys())

    def group_keys(self):
        return [k for k in self.keys() if isinstance(self[k], Group)]

    def array_keys(self):
        return [k for k in self.keys() if isinstance(self[k], Array)]


# ---------------------------------------------------------------------------
# Data types
# ---------------------------------------------------------------------------

_V3_TYPES = {"bool": "|b1", "int8": "|i1", "int16": "i2", "int32": "i4", "int64": "i8",
             "uint8": "|u1", "uint16": "u2", "uint32": "u4", "uint64": "u8",
             "float16": "f2", "float32": "f4", "float64": "f8",
             "complex64": "c8", "complex128": "c16"}


def _v3_dtype(spec):
    """(numpy dtype, is variable length) of a format 3 data_type."""
    name = spec.get("name") if isinstance(spec, dict) else spec
    cfg = (spec.get("configuration") or {}) if isinstance(spec, dict) else {}
    if name in _V3_TYPES:
        return np.dtype(_V3_TYPES[name]), False
    if name in ("string", "variable_length_utf8", "bytes", "variable_length_bytes"):
        return np.dtype(object), True
    if name == "fixed_length_utf32":
        return np.dtype(f"<U{int(cfg['length_bytes']) // 4}"), False
    if name == "null_terminated_bytes":
        return np.dtype(f"S{int(cfg['length_bytes'])}"), False
    if name in ("struct", "structured"):
        return _record_dtype(cfg.get("fields")), False
    raise ZarrError(f"data type {name!r} is not supported")


def _record_dtype(fields):
    """A format 3 record type as numpy's packed one. Each field is an object
    {"name", "data_type"} ("struct") or a pair [name, data_type] ("structured")."""
    if not isinstance(fields, list) or not fields:
        raise ZarrError("a record data type without fields")
    out = []
    for f in fields:
        if isinstance(f, dict) and "name" in f and "data_type" in f:
            name, spec = f["name"], f["data_type"]
        elif isinstance(f, list) and len(f) == 2:
            name, spec = f
        else:
            raise ZarrError(f"record field {f!r} is not understood")
        dt, vlen = _v3_dtype(spec)
        if vlen:
            raise ZarrError(f"record field {name!r} has a variable length, which a record cannot")
        out.append((str(name), dt))
    return np.dtype(out)


def _v2_dtype(spec):
    """A format 2 dtype: numpy's own string, or a record type as a list of
    [name, type] or [name, type, shape], where a type is either again."""
    if isinstance(spec, str):
        return np.dtype(spec)
    if not isinstance(spec, list) or not spec:
        raise ZarrError(f"data type {spec!r} is not understood")
    try:
        dt = np.dtype([(str(f[0]), _v2_dtype(f[1])) + ((tuple(f[2]),) if len(f) > 2 else ()) for f in spec])
    except (TypeError, ValueError, IndexError) as e:
        raise ZarrError(f"record type {spec!r} is not understood ({e})")
    if dt.hasobject:
        raise ZarrError("a record with an object field is not read")
    return dt


def _record_fill(value, dtype, v2, order):
    """A record's fill value: an object by field name ("struct"), or the base64 of one
    packed record ("structured" and format 2), in the byte order it was stored in.
    Anything else, such as null, fills with zeros."""
    rec = np.zeros((), dtype)
    if isinstance(value, dict):
        for name in dtype.names:
            if name in value:
                rec[name] = _fill(value[name], dtype.fields[name][0], v2, order)
    elif isinstance(value, str):
        stored = dtype if v2 else dtype.newbyteorder(order)
        rec[()] = np.frombuffer(base64.standard_b64decode(value), stored, count=1)[0]
    return rec[()]


def _fill(value, dtype, v2=False, order="<"):
    if dtype.names is not None:
        return _record_fill(value, dtype, v2, order)
    if dtype.kind == "O":
        return value if value is not None else ""
    if value is None:
        return np.zeros((), dtype)[()]
    if isinstance(value, str):
        if value in ("NaN", "Infinity", "-Infinity"):
            return float(value.replace("Infinity", "inf"))
        if dtype.kind in "US" and v2:
            try:
                raw = base64.standard_b64decode(value)
                return raw if dtype.kind == "S" else raw.decode("utf-32-le", "replace").rstrip("\0")
            except Exception:
                return value
        if dtype.kind == "S":
            return value.encode()
        if dtype.kind == "f" and value.startswith("0x"):
            raw = bytes.fromhex(value[2:])
            return struct.unpack({2: ">e", 4: ">f", 8: ">d"}[len(raw)], raw)[0]
    return value


# ---------------------------------------------------------------------------
# Codecs
# ---------------------------------------------------------------------------

def _numcodec(cfg):
    """The numcodecs codec for a {"id": ...} config, refusing what could run code."""
    import numcodecs
    if str(cfg.get("id")) == "pickle":
        raise ZarrError("this array is stored with the pickle codec, which is not read")
    try:
        return numcodecs.get_codec(dict(cfg))
    except Exception as e:
        raise ZarrError(f"codec {cfg.get('id')!r} cannot be decoded here ({e})")


def _decode_vlen(raw, utf8=True):
    """numcodecs' and Zarr v3's variable-length layout: count, then length + bytes."""
    import numcodecs
    codec = numcodecs.VLenUTF8() if utf8 else numcodecs.VLenBytes()
    return codec.decode(raw)


class _V2Layout:
    def __init__(self, path, meta):
        if not isinstance(meta, dict) or int(meta.get("zarr_format", 0)) != 2:
            raise ZarrError(f"{os.path.basename(path)}: .zarray is not a format 2 array")
        self.path = path
        self.shape = tuple(int(v) for v in meta["shape"])
        self.chunks = tuple(int(v) for v in meta["chunks"])
        self.dtype = _v2_dtype(meta["dtype"])
        self.order = meta.get("order") or "C"
        self.sep = meta.get("dimension_separator") or "."
        self.fill = _fill(meta.get("fill_value"), self.dtype, v2=True)
        comp = meta.get("compressor")
        self.compressor_cfg = comp
        self._comp = _numcodec(comp) if comp else None
        self._filters = [_numcodec(f) for f in (meta.get("filters") or [])]

    def chunk_path(self, coords):
        key = self.sep.join(str(int(c)) for c in coords) if coords else "0"
        return os.path.join(self.path, *key.split("/"))

    def read_chunk(self, coords):
        try:
            with builtins.open(self.chunk_path(coords), "rb") as f:
                raw = f.read()
        except FileNotFoundError:
            return None
        buf = self._comp.decode(raw) if self._comp is not None else raw
        for flt in reversed(self._filters):
            buf = flt.decode(buf)
        shape = self.chunks if coords else ()
        if isinstance(buf, np.ndarray) and buf.dtype == object:
            return buf.reshape(shape, order=self.order)
        a = np.frombuffer(buf, dtype=self.dtype)
        return a.reshape(shape, order=self.order)


class _V3Layout:
    def __init__(self, path, meta):
        self.path = path
        self.shape = tuple(int(v) for v in meta["shape"])
        grid = meta.get("chunk_grid") or {}
        if grid.get("name") != "regular":
            raise ZarrError(f"{os.path.basename(path)}: chunk grid {grid.get('name')!r} is not supported")
        self.grid = tuple(int(v) for v in grid["configuration"]["chunk_shape"])
        enc = meta.get("chunk_key_encoding") or {"name": "default"}
        self.key_name = enc.get("name", "default")
        self.sep = (enc.get("configuration") or {}).get("separator", "/" if self.key_name == "default" else ".")
        self.dtype, self.vlen = _v3_dtype(meta["data_type"])
        self.codecs = list(meta.get("codecs") or [])
        self.fill = _fill(meta.get("fill_value"), self.dtype, order=_byte_order(self.codecs))
        self.compressor_cfg = None
        for c in self.codecs:
            if c.get("name") in ("zstd", "blosc", "gzip"):
                self.compressor_cfg = {"id": c["name"]}
        shard = next((c for c in self.codecs if c.get("name") == "sharding_indexed"), None)
        self.shard = shard.get("configuration") if shard else None
        # What a reader sees as a chunk: the smallest thing it can read on its own.
        self.chunks = tuple(int(v) for v in self.shard["chunk_shape"]) if self.shard else self.grid
        self._shard_index = OrderedDict()

    def chunk_path(self, coords):
        parts = [str(int(c)) for c in coords]
        if self.key_name == "default":
            key = self.sep.join(["c"] + parts)
        else:
            key = self.sep.join(parts) if parts else "0"
        return os.path.join(self.path, *key.split("/"))

    def _decode(self, raw, codecs, shape):
        """One chunk's bytes through a codec chain, last codec first."""
        arr = None
        buf = raw
        for c in reversed(codecs):
            name, cfg = c.get("name"), c.get("configuration") or {}
            if name == "crc32c":
                buf = bytes(buf)[:-4]
            elif name == "gzip":
                buf = _numcodec({"id": "gzip"}).decode(buf)
            elif name == "zstd":
                buf = _numcodec({"id": "zstd"}).decode(buf)
            elif name == "blosc":
                buf = _numcodec({"id": "blosc"}).decode(buf)
            elif name == "bytes":
                dt = self.dtype
                if dt.itemsize > 1 and dt.kind not in "O":
                    dt = dt.newbyteorder("<" if cfg.get("endian", "little") == "little" else ">")
                arr = np.frombuffer(buf, dtype=dt).reshape(_transposed(shape, codecs))
            elif name in ("vlen-utf8", "vlen-bytes"):
                arr = _decode_vlen(buf, utf8=name == "vlen-utf8").reshape(_transposed(shape, codecs))
            elif name == "transpose":
                arr = np.transpose(arr, np.argsort(cfg["order"]))
            else:
                raise ZarrError(f"codec {name!r} is not supported")
        return arr

    def read_chunk(self, coords):
        if self.shard is None:
            try:
                with builtins.open(self.chunk_path(coords), "rb") as f:
                    raw = f.read()
            except FileNotFoundError:
                return None
            return self._decode(raw, self.codecs, self.grid if coords else ())
        return self._read_sharded(coords)

    def _read_sharded(self, coords):
        inner = self.chunks
        per = tuple(g // c for g, c in zip(self.grid, inner))
        shard = tuple(int(c) // p for c, p in zip(coords, per))
        local = tuple(int(c) % p for c, p in zip(coords, per))
        path = self.chunk_path(shard)
        index = self._index_of(path, per)
        if index is None:
            return None
        off, n = index[local + (0,)], index[local + (1,)]
        if off == 0xFFFFFFFFFFFFFFFF and n == 0xFFFFFFFFFFFFFFFF:
            return None
        with builtins.open(path, "rb") as f:
            f.seek(int(off))
            raw = f.read(int(n))
        return self._decode(raw, self.shard.get("codecs") or [], inner)

    def _index_of(self, path, per):
        got = self._shard_index.get(path)
        if got is not None:
            return got
        n = int(np.prod(per))
        codecs = self.shard.get("index_codecs") or [{"name": "bytes", "configuration": {"endian": "little"}},
                                                    {"name": "crc32c"}]
        extra = 4 if any(c.get("name") == "crc32c" for c in codecs) else 0
        size = 16 * n + extra
        try:
            with builtins.open(path, "rb") as f:
                if self.shard.get("index_location", "end") == "start":
                    raw = f.read(size)
                else:
                    f.seek(-size, os.SEEK_END)
                    raw = f.read(size)
        except FileNotFoundError:
            return None
        order = "<" if next((c.get("configuration", {}).get("endian", "little") for c in codecs
                             if c.get("name") == "bytes"), "little") == "little" else ">"
        index = np.frombuffer(raw[:16 * n], dtype=f"{order}u8").reshape(per + (2,))
        self._shard_index[path] = index
        while len(self._shard_index) > 64:
            self._shard_index.popitem(last=False)
        return index


def _byte_order(codecs):
    """The byte order of the bytes codec, inside a shard if need be; little without one."""
    for c in codecs:
        cfg = c.get("configuration") or {}
        if c.get("name") == "bytes":
            return ">" if cfg.get("endian") == "big" else "<"
        if c.get("name") == "sharding_indexed":
            return _byte_order(cfg.get("codecs") or [])
    return "<"


def _transposed(shape, codecs):
    """The in-chunk shape a `transpose` codec, if any, stored the array in."""
    for c in codecs:
        if c.get("name") == "transpose":
            return tuple(shape[i] for i in c["configuration"]["order"])
    return shape


class _Compressor:
    def __init__(self, cfg):
        self.codec_id = cfg.get("id") or cfg.get("name")


class Array:
    """One array. Indexing takes ints, slices without a step, and Ellipsis."""

    def __init__(self, path, layout, attrs):
        self.path, self.attrs = path, attrs
        self._l = layout
        self.shape = layout.shape
        self.chunks = layout.chunks
        self.dtype = layout.dtype
        self.ndim = len(self.shape)
        self.size = int(np.prod(self.shape)) if self.shape else 1
        cfg = layout.compressor_cfg
        self.compressor = _Compressor(cfg) if cfg else None

    def __len__(self):
        if not self.shape:
            raise TypeError("len() of a 0-d array")
        return self.shape[0]

    def _normal(self, key):
        key = key if isinstance(key, tuple) else (key,)
        if any(k is Ellipsis for k in key):
            i = next(n for n, k in enumerate(key) if k is Ellipsis)
            key = key[:i] + (slice(None),) * (self.ndim - len(key) + 1) + key[i + 1:]
        key = key + (slice(None),) * (self.ndim - len(key))
        if len(key) != self.ndim:
            raise IndexError(f"{len(key)} indices for a {self.ndim}-d array")
        out, squeeze = [], []
        for ax, (k, n) in enumerate(zip(key, self.shape)):
            if isinstance(k, (int, np.integer)):
                i = int(k) + (n if k < 0 else 0)
                if not 0 <= i < n:
                    raise IndexError(f"index {k} out of bounds for axis {ax} of size {n}")
                out.append((i, i + 1))
                squeeze.append(ax)
            elif isinstance(k, slice):
                a, b, step = k.indices(n)
                if step != 1:
                    raise IndexError("steps are not supported")
                out.append((a, max(a, b)))
            else:
                raise IndexError(f"unsupported index {k!r}")
        return out, tuple(squeeze)

    def __getitem__(self, key):
        box, squeeze = self._normal(key)
        shape = tuple(b - a for a, b in box)
        if not self.shape:                         # 0-d
            c = self._l.read_chunk(())
            return np.full((), self._l.fill, self.dtype)[()] if c is None else np.asarray(c)[()]
        out = np.full(shape, self._l.fill, self.dtype)
        if out.size:
            self._fill_box(out, box)
        return out.squeeze(squeeze) if squeeze else out

    def _fill_box(self, out, box):
        chunks = self.chunks
        ranges = [range(a // c, (b - 1) // c + 1) for (a, b), c in zip(box, chunks)]
        for coords in _product(ranges):
            data = self._l.read_chunk(coords)
            if data is None:
                continue
            src, dst = [], []
            for co, (a, b), c in zip(coords, box, chunks):
                c0 = co * c
                lo, hi = max(a, c0), min(b, c0 + c)
                src.append(slice(lo - c0, hi - c0))
                dst.append(slice(lo - a, hi - a))
            out[tuple(dst)] = data[tuple(src)]

    def __array__(self, dtype=None, copy=None):
        a = self[...]
        return a if dtype is None else a.astype(dtype)


def _product(ranges):
    if not ranges:
        yield ()
        return
    head, rest = ranges[0], ranges[1:]
    for h in head:
        for t in _product(rest):
            yield (h,) + t
