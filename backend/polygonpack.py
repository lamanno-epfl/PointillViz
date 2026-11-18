"""
Pack ``uns/polygons`` segmentation outlines into gzipped, spatially tiled
``PGB2`` files that the viewer streams on demand.

Product:   datasets/<name>/polygons/<kind>/<lod>/<tx>_<ty>.pgb.gz
Summary:   build_polygon_tiles() returns exactly ``meta["polygons"]``. Nothing
           on disk describes the tiling — a ``*.json`` sidecar under
           ``/datasets/`` is served ``no-store`` and would be re-downloaded on
           every view, so the grid lives in meta.json only.

Wire format (little-endian; 24-byte header + 6 length-prefixed streams):

    off  0   char[4]  "PGB2"  ("PGB1" == the same file without the last two
                              streams, i.e. outline-only; also readable)
         4   u8       kind index (position in `kinds`)
         5   u8       lod
         6   u8[2]    reserved, zero
         8   u32      nPoly in this tile
        12   u32      nVert in this tile (== sum of counts)
        16   i32      tile origin x, canvas px (world_offset NOT applied)
        20   i32      tile origin y
        24   ...      6 streams, each: u32 byte length, payload, zero pad to 4

    counts    u8 [nPoly]     vertices per ring, INCLUDING the closing repeat
    first     i16[2*nPoly]   ring origin, TILE-RELATIVE
    delta     i8 [2*nVert]   chained delta; the first vertex of every ring is 0
    ids       u32[nPoly]     obs row index, ascending within a tile
    triCounts u16[nPoly]     triangles for polygon i; 0 == NO FILL AVAILABLE for
                             that polygon (the renderer must skip it in
                             fill/both mode and still stroke it)
    tris      u8 [3*sum(triCounts)]   poly-local vertex indices, 3 per triangle,
                             polygons in the same order as every other stream

Decoding is a prefix sum: seed x,y from `first` (+ tile origin + world_offset),
then add `delta` per vertex.

INDEX CONVENTION, stated once because the JS must agree: `tris` indexes the ring
AS STORED — the same numbering `counts` defines, closing duplicate included — so
every index is < counts[i] and vertex k of polygon i is
positions[2*(startIndices[i] + tris[...])]. The packer never emits the closing
duplicate's index (counts[i]-1); it emits 0, which is the same point. u8 is safe
and ASSERTED per tile: a ring over 255 already fails the u8 `counts` stream.

Format choices:

  * int8 chained delta is EXACTLY lossless: the source coords are integral and
    no stored edge is longer than _MAX_EDGE (see _split_long_edges). It gzips
    far smaller than float32 or u16-absolute coordinates, and smaller than an
    int8 delta relative to the ring origin. The packer ASSERTS the +-127 bound
    instead of trusting it: silently wrapping would corrupt geometry with no
    error anywhere downstream.
  * `first` is int16, never uint16. Rings are bucketed by CENTROID, so a ring
    reaches outside its own tile, and a uint16 origin would wrap and corrupt it.
  * every stream is padded to a 4-byte boundary. Non-negotiable: an odd nPoly
    lands the i16 stream on an odd offset and `new Int16Array(buf, off, n)`
    THROWS in the browser.
  * rings are PRE-CLOSED here (first vertex repeated as last, so
    counts[i] = ringLen + 1) because deck.gl 9.0.36's `_pathType:'loop'` is a
    NO-OP with binary attributes — `segmentTypes` comes out byte-identical to
    `'open'` and the closing edge is simply never drawn. The cost is one
    vertex per ring.
  * gzip -9, served with `Content-Encoding: gzip` so the browser inflates it
    natively. zstd and brotli compress somewhat better, but both need WASM or
    content negotiation this server does not do.

TRIANGLES (`triCounts` / `tris`) exist so the viewer can FILL a boundary, not
only stroke it. They are built here, once, because deck.gl's SolidPolygonLayer
tesselates on the CPU MAIN THREAD when it is not handed an index buffer, far
slower than drawing precomputed indices, and at a coarse rung the whole grid
can be on screen, so browser-side tesselation is not an option. Two paths, both
of which emit ORIGINAL ring indices — the reason `make_valid()` is never used,
since it moves vertices and the moved ones have no index:

  * FAST — shapely.constrained_delaunay_triangles (GEOS 3.13.1), then map every
    triangle vertex back to its ring index by EXACT INTEGER match, which is
    legal only because the source coords are integral. Every ring GEOS calls
    valid comes back as exactly n-2 triangles with no Steiner points, so the
    mapping is total. Vectorised over a chunk of rings.
  * EAR CLIPPING — O(n^2) per ring, emits ring indices BY CONSTRUCTION. Runs on
    the rings the fast path cannot express, such as self-touching simplified
    mask contours that GEOS rejects; leaving those cells unfilled is not
    acceptable.

Two index-preserving repairs run before the fallback, because many "invalid"
rings are only invalid through zero-area features:

  * needle/duplicate removal — a contour that walks out along a 1-px spike and
    back is invalid for that reason alone (the repair removes only zero-area
    features, so the geometry is unchanged);
  * splitting at repeated vertices into simple sub-loops, so a contour that
    pinches to a point becomes two rings that keep their original indices.

Whole-ring ear clipping WITHOUT the split spills fill outside a pinched
outline, which is why the split is not optional. Both paths are gated per ring
by the same check — summed triangle area must equal the ring's area to 1% or
1e-6 — and a ring that fails the gate on the fast path is sent to the fallback.
Rings with fewer than 3 distinct vertices get triCounts 0: there is nothing to
fill.

``triangulate="earclip"`` (CLI ``--triangulation earclip``) runs the clipper
on EVERY ring. Its fill streams are much smaller on the wire, at the same
correctness, because of the index PATTERN, not the count: the clipper walks
the ring, so its triples are near-sequential and gzip predicts them, while
Delaunay's jump around the ring. The default is `cdt`; `earclip` is the lever
when the fill streams' size matters more than the triangle quality (which flat
fill does not use).

LOD ladder: eps 0.0 / 1.0 / 2.0 px through ``cv2.approxPolyDP(closed=True)``,
picked client-side from s = 2^zoom screen px per world px (`min_scale` in the
summary). There is no eps=0.5 rung: it would remove vertices but not bytes,
because gzip already predicts exactly the deltas DP deletes. Simplification is
a vertex/GPU lever here, not a bandwidth lever.

Tiling: fixed 2048 px grid bucketed by ring centroid — the balance between
total bytes (smaller tiles) and the size of the worst tile (larger tiles).
2048 px is also exactly 4x4 level-0 image tiles, so both grids align. Centroid
bucketing is why the summary carries ``margin_px: 64``: geometry spills past a
tile's nominal bounds and without inflating the visibility test by it, cells
pop in at the viewport edge.

``n_parts`` in the source is IGNORED. It is informational, NOT a ring
delimiter: every obs coord run is exactly ONE contour. Empty runs are skipped.
Rings that DP collapses below 3 vertices are dropped and counted; rings that
were already shorter than 3 in the source are passed through untouched, so
lod0 is a faithful, complete copy of the input.

Coordinates are written UNSHIFTED. ``world_offset`` is recorded in the summary
and added by the client at decode time; folding it in here would destroy the
integer exactness the int8 delta depends on (a section x_min is a float).

``world_scale`` is the same idea for a mask whose pixels are not world units
(backend/labelmasks.py): the stored integers stay its pixels, world = stored *
world_scale + world_offset, and the key exists only when it is not 1. tile_size,
margin_px and min_scale in the summary are world units, so a client has to scale
in one place only, where it decodes.

``tile_mask_b64`` is base64 of a bit-per-tile presence bitmask, row-major with
x fastest, LSB-first within each byte — tile i is present iff
``mask[i >> 3] & (1 << (i & 7))`` (i.e. ``np.packbits(..., bitorder="little")``).
1 = the file exists; the client must treat a 0 as "no tile" BEFORE any fetch.

Failures never raise out — ingest must not break — they report through
``progress`` and return None.

CLI:
    python -m backend.polygonpack --h5ad X.h5ad --out-dir datasets/<name>
    ... --triangulation earclip   # smaller fill streams, same correctness
    ... --triangulation none      # PGB1, outline only (the A/B for the fill cost)
"""

from __future__ import annotations

import argparse
import base64
import gzip
import inspect
import json
import multiprocessing as mp
import os
import shutil
import struct
import sys
import tempfile
import time
import traceback
from typing import Optional

import numpy as np

try:                                    # both are hard requirements at run time,
    import cv2                          # but an import error must degrade to
except Exception:                       # "no polygons", never to a failed ingest
    cv2 = None
try:
    import h5py
except Exception:
    h5py = None
try:
    import shapely as _sh                   # FAST triangulation path only. Absent
except Exception:                           # => every ring goes through the pure
    _sh = None                              # Python ear clipper, which needs nothing


# ---- format constants ----------------------------------------------------

_MAGIC = b"PGB2"
_MAGIC_OUTLINE = b"PGB1"                        # same file minus the two tri streams
_HEADER = struct.Struct("<4sBBBBIIii")          # 24 bytes, see module docstring

# Screen px per world px at which each rung takes over (client-side selection).
# 0.5 / 0.2 / 0.08 for the three shipped rungs; below 0.08 nothing is drawn at
# all — a cell is then only a few screen px across, so an outline carries no
# signal.
_MIN_SCALE = (0.5, 0.2, 0.08)
_MIN_SCALE_STEP = 2.5

_MARGIN_PX = 64                                  # see module docstring
_KIND_LABELS = {"cell": "Cell boundary", "nucleus": "Nucleus boundary"}


class _PackError(RuntimeError):
    """An invariant the wire format depends on was violated — fails the build."""


# ---- worker side ---------------------------------------------------------
# Arrays are handed to workers as .npy files on tmpfs and mmapped, not pickled:
# the vertex arrays are large and would otherwise be copied into every task.

_MM_CACHE: dict[str, np.ndarray] = {}


def _mm(path: str) -> np.ndarray:
    arr = _MM_CACHE.get(path)
    if arr is None:
        arr = np.load(path, mmap_mode="r")
        _MM_CACHE[path] = arr
    return arr


# Longest edge a stored ring may have. The delta stream is int8, so the hard
# limit is 127; 96 leaves room for the rounding of the points put in.
_MAX_EDGE = 96


def _split_long_edges(ri):
    """`ri` (open ring, int32) with whole-pixel points added along any edge —
    the closing one included — longer than _MAX_EDGE.

    A no-op on a ring whose edges are all short, such as a contour traced
    from a mask. Xenium's own boundaries are not like that: every cell is
    drawn with at most 24 vertices, so a large cell has edges of 130 px and
    more, and Douglas-Peucker then removes any point a caller added on that
    edge beforehand, because it is collinear. So the split has to happen
    here, after the simplification, at every lod. The outline moves by at
    most half a pixel; _pack_tile's check stays as the backstop.
    """
    n = ri.shape[0]
    if n < 2:
        return ri
    step = np.abs(np.roll(ri, -1, axis=0) - ri).max(axis=1)
    if int(step.max()) <= _MAX_EDGE:
        return ri
    out = []
    for i in range(n):
        a = ri[i].astype(np.float64)
        b = ri[(i + 1) % n].astype(np.float64)
        out.append(ri[i])
        k = -(-int(step[i]) // _MAX_EDGE)            # ceil
        for j in range(1, k):
            out.append(np.rint(a + (b - a) * j / k).astype(np.int32))
    return np.asarray(out, np.int32)


def _simplify_chunk(task):
    """Simplify + pre-close obs rows [lo, hi) of one kind. Runs in a worker.

    Returns (lo, vertices int32 (V,2), counts int32 (hi-lo,), n_dropped).
    `counts` is 0 for an empty source run and for a ring dropped as degenerate,
    which is exactly what the centroid/bucketing pass treats as "not present".
    """
    coords_path, offsets_path, eps, lo, hi = task
    coords = _mm(coords_path)
    offsets = _mm(offsets_path)
    rings = []
    counts = np.zeros(hi - lo, np.int32)
    dropped = 0
    for i in range(lo, hi):
        s = int(offsets[i])
        e = int(offsets[i + 1])
        if e == s:
            continue                     # empty run
        p = np.ascontiguousarray(coords[s:e], dtype=np.float32)
        if eps > 0.0:
            sp = cv2.approxPolyDP(p.reshape(-1, 1, 2), float(eps), True).reshape(-1, 2)
            if sp.shape[0] < 3 <= (e - s):
                # DP collapsed a real ring to a segment or a point. Keeping it
                # would draw a stray line. Rings that were ALREADY < 3 vertices
                # in the source fall through untouched.
                dropped += 1
                continue
        else:
            sp = p
        ri = np.rint(sp).astype(np.int32)          # exact: source coords are integral
        ri = _split_long_edges(ri)
        ring = np.empty((ri.shape[0] + 1, 2), np.int32)
        ring[:-1] = ri
        ring[-1] = ri[0]                           # PRE-CLOSE, see module docstring
        rings.append(ring)
        counts[i - lo] = ring.shape[0]
    pts = np.concatenate(rings) if rings else np.zeros((0, 2), np.int32)
    return lo, pts, counts, dropped


# ---- triangulation -------------------------------------------------------
# See the module docstring for WHY this is a build-time product and why neither
# path is allowed to invent a vertex. Everything below works on ONE ring at a
# time in the ring's own index space: `R` is the (m, 2) int64 array of the ring's
# DISTINCT vertices (the stored ring minus its closing duplicate, so R's indices
# are already the on-wire indices), and `idx` is an ordered subset of range(m).

_KEY_BITS = 21                     # canvas coords are < 2^21 = 2,097,152 px
_AREA_REL_TOL = 0.01               # area gate: 1% relative
_AREA_ABS_TOL = 1e-6               # ... or 1e-6 absolute, whichever is looser


def _clean_loop(R, idx):
    """Drop consecutive duplicates and zero-area needles (R[a] == R[c] across b).

    Purely a repair for GEOS's validity test — it removes only features of zero
    area, so the ring's geometry and its shoelace area are unchanged, and the
    surviving entries are still ORIGINAL indices. Many rings GEOS calls
    invalid are valid again afterwards.
    """
    out = []
    for i in idx:
        if out and R[i, 0] == R[out[-1], 0] and R[i, 1] == R[out[-1], 1]:
            continue
        out.append(i)
    while len(out) > 1 and R[out[0], 0] == R[out[-1], 0] and R[out[0], 1] == R[out[-1], 1]:
        out.pop()
    changed = True
    while changed and len(out) > 3:
        changed = False
        i = 0
        while i < len(out) and len(out) > 3:
            n = len(out)
            a = out[(i - 1) % n]
            c = out[(i + 1) % n]
            if R[a, 0] == R[c, 0] and R[a, 1] == R[c, 1]:
                for k in sorted([i, (i + 1) % n], reverse=True):
                    out.pop(k)
                changed = True
                i = max(0, i - 1)
                continue
            i += 1
    return out


def _split_loops(R, idx):
    """Split a self-TOUCHING closed loop into simple sub-loops at repeated points.

    Stack walk: when a vertex repeats a coordinate still on the stack, everything
    above it closes a loop of its own. Indices are original throughout, so the
    sub-loops can be triangulated independently and their triangles concatenated.
    This is what keeps a pinched (figure-eight) contour from being ear-clipped as
    one ring, which spills fill outside the outline.
    Genuinely CROSSING edges (an intersection at a non-vertex point) cannot be
    split this way — they would need a new vertex — and are left to the clipper.
    """
    stack = []
    seen = {}
    loops = []
    for i in idx:
        key = (int(R[i, 0]), int(R[i, 1]))
        p = seen.get(key)
        if p is None:
            seen[key] = len(stack)
            stack.append(i)
            continue
        loop = stack[p:]
        for j in stack[p + 1:]:
            k2 = (int(R[j, 0]), int(R[j, 1]))
            if seen.get(k2) is not None and seen[k2] > p:
                del seen[k2]
        del stack[p + 1:]
        if len(loop) >= 3:
            loops.append(loop)
    if len(stack) >= 3:
        loops.append(stack)
    return loops


def _earclip(R, idx):
    """Ear-clip one loop; returns [(i, j, k), ...] of ORIGINAL ring indices.

    All arithmetic is exact integer (the coords are integral), so there is no
    epsilon to tune. Two escape hatches keep it from stalling on the contours
    that got it called in the first place: a vertex whose cross product is 0 is
    dropped without emitting a triangle (it is collinear or duplicated, so it
    carries no area), and if a full pass finds no ear at all the most convex
    vertex is clipped anyway. Exact on valid rings — summed triangle area
    equals the shoelace area — so the fallback is not a lower-quality
    triangulation, only a slower one.
    """
    m = len(idx)
    if m < 3:
        return []
    xs = [int(R[i, 0]) for i in idx]
    ys = [int(R[i, 1]) for i in idx]
    iv = list(range(m))
    a2 = 0
    for t in range(m):
        u = (t + 1) % m
        a2 += xs[t] * ys[u] - xs[u] * ys[t]
    if a2 < 0:
        iv.reverse()                      # walk CCW so "convex" means cross > 0
    tris = []
    guard = 0
    while len(iv) > 3 and guard < 4 * m:
        guard += 1
        k = len(iv)
        found = -1
        add = None
        best_t = -1
        best_cr = 0
        for t in range(k):
            ia, ib, ic = iv[(t - 1) % k], iv[t], iv[(t + 1) % k]
            cr = ((xs[ib] - xs[ia]) * (ys[ic] - ys[ia])
                  - (xs[ic] - xs[ia]) * (ys[ib] - ys[ia]))
            if cr == 0:
                found = t                 # zero area: drop the vertex, emit nothing
                break
            if cr < 0:
                continue
            if cr > best_cr:
                best_cr = cr
                best_t = t
            blocked = False
            for u in range(k):
                if u == t or u == (t - 1) % k or u == (t + 1) % k:
                    continue
                ip = iv[u]
                px, py = xs[ip], ys[ip]
                if ((px == xs[ia] and py == ys[ia]) or (px == xs[ib] and py == ys[ib])
                        or (px == xs[ic] and py == ys[ic])):
                    continue              # a coincident vertex would block forever
                d1 = (xs[ib] - xs[ia]) * (py - ys[ia]) - (px - xs[ia]) * (ys[ib] - ys[ia])
                d2 = (xs[ic] - xs[ib]) * (py - ys[ib]) - (px - xs[ib]) * (ys[ic] - ys[ib])
                d3 = (xs[ia] - xs[ic]) * (py - ys[ic]) - (px - xs[ic]) * (ys[ia] - ys[ic])
                if d1 >= 0 and d2 >= 0 and d3 >= 0:
                    blocked = True
                    break
            if not blocked:
                found = t
                add = (idx[ia], idx[ib], idx[ic])
                break
        if found < 0:
            if best_t < 0:
                break                     # every vertex reflex or collinear: done
            t = best_t
            k = len(iv)
            found = t
            add = (idx[iv[(t - 1) % k]], idx[iv[t]], idx[iv[(t + 1) % k]])
        if add is not None:
            tris.append(add)
        iv.pop(found)
    if len(iv) == 3:
        ia, ib, ic = iv
        cr = ((xs[ib] - xs[ia]) * (ys[ic] - ys[ia])
              - (xs[ic] - xs[ia]) * (ys[ib] - ys[ia]))
        if cr != 0:
            tris.append((idx[ia], idx[ib], idx[ic]))
    return tris


def _tri_area_sum(R, tris):
    """Total |area| of a triangle list, in the ring's own integer coordinates."""
    if not tris:
        return 0.0
    V = R[np.asarray(tris, np.int64)].astype(np.float64)
    return float(0.5 * np.abs((V[:, 1, 0] - V[:, 0, 0]) * (V[:, 2, 1] - V[:, 0, 1])
                              - (V[:, 2, 0] - V[:, 0, 0]) * (V[:, 1, 1] - V[:, 0, 1])).sum())


def _shoelace(R, idx):
    """|shoelace| area of one loop of R."""
    if len(idx) < 3:
        return 0.0
    P = R[np.asarray(idx, np.int64)].astype(np.float64)
    x, y = P[:, 0], P[:, 1]
    return float(0.5 * abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))))


def _cdt_loop(R, idx):
    """Constrained-Delaunay one loop, mapped back to original indices, or None.

    None means "the fast path cannot express this loop" for any reason — GEOS
    calls it invalid, GEOS threw, a triangle vertex has no exact integer match
    in the ring, or the triangles do not add up to the ring's area. Every one of
    those must fall through to the ear clipper rather than ship a wrong fill.
    """
    if _sh is None or len(idx) < 3:
        return None
    try:
        poly = _sh.polygons(_sh.linearrings(R[np.asarray(idx, np.int64)].astype(np.float64)))
        if not _sh.is_valid(poly):
            return None
        parts = _sh.get_parts(_sh.constrained_delaunay_triangles(poly))
        co = _sh.get_coordinates(parts)
        ref = float(_sh.area(poly))
    except Exception:
        return None
    nt = len(parts)
    if nt == 0 or co.shape[0] != 4 * nt:      # every part must be a triangle ring
        return None
    lut = {}
    for i in idx:
        lut.setdefault((int(R[i, 0]), int(R[i, 1])), int(i))
    out = []
    for t in range(nt):
        tri = []
        for j in range(3):
            v = lut.get((int(co[4 * t + j, 0]), int(co[4 * t + j, 1])))
            if v is None:
                return None
            tri.append(v)
        out.append((tri[0], tri[1], tri[2]))
    if abs(_tri_area_sum(R, out) - ref) > max(_AREA_ABS_TOL, _AREA_REL_TOL * ref):
        return None
    return out


def _triangulate_ring_slow(R, use_cdt=True):
    """Triangulate one ring the vectorised batch could not take.

    Returns (tris, used_earclip). Repairs first (both index-preserving), clipper
    last; a polygon counts as ear-clipped if ANY of its sub-loops needed the
    clipper. With use_cdt False the clipper does all of it — see the module
    docstring on ``triangulate="earclip"``.
    """
    idx = _clean_loop(R, list(range(R.shape[0])))
    tris = _cdt_loop(R, idx) if use_cdt else None
    if tris is not None:
        return tris, False
    out = []
    used_ear = False
    for lp in _split_loops(R, idx):
        sub = _cdt_loop(R, lp) if use_cdt else None
        if sub is None:
            sub = _earclip(R, lp)
            used_ear = True
        out.extend(sub)
    return out, used_ear


def _cdt_batch(vco, pid, ncand, ulen, uoff):
    """Vectorised fast path over a whole chunk of rings.

    vco  (V, 2) int64   every candidate ring's distinct vertices, concatenated
    pid  (V,)   int64   candidate index per vertex
    ulen (ncand,)       vertices per candidate, uoff its prefix sum

    Returns (accepted bool[ncand], tri_counts i32[ncand], flat u8 indices grouped
    by candidate) or None if GEOS could not process the batch at all, in which
    case every candidate falls back to the per-ring path. Vectorised because the
    per-ring Python loop costs several times more at identical output: one GEOS
    call, one argsort/searchsorted for the whole index mapping, one bincount for
    the area gate.
    """
    try:
        polys = _sh.polygons(_sh.linearrings(vco.astype(np.float64), indices=pid))
        valid = _sh.is_valid(polys)
        vsel = np.flatnonzero(valid)
        if vsel.size == 0:
            return (np.zeros(ncand, bool), np.zeros(ncand, np.int32), np.zeros(0, np.uint8))
        parts, ppid = _sh.get_parts(_sh.constrained_delaunay_triangles(polys[vsel]),
                                    return_index=True)
        tco = _sh.get_coordinates(parts)
        ref = np.zeros(ncand, np.float64)
        ref[vsel] = _sh.area(polys[vsel])
    except Exception:
        return None
    nt = len(parts)
    if nt == 0 or tco.shape[0] != 4 * nt:
        return None
    T = tco.reshape(nt, 4, 2)[:, :3, :]
    tpid = vsel[ppid].astype(np.int64)                 # candidate index per triangle

    # Exact-integer key: (candidate, x, y) packed into one int64, so the whole
    # chunk's index mapping is a single sorted lookup. Bails out (=> per-ring
    # path) rather than risk a key collision if a coordinate is out of range.
    mnx = int(vco[:, 0].min())
    mny = int(vco[:, 1].min())
    kx = vco[:, 0] - mnx
    ky = vco[:, 1] - mny
    if (int(kx.max()) >= (1 << _KEY_BITS) or int(ky.max()) >= (1 << _KEY_BITS)
            or ncand >= (1 << (62 - 2 * _KEY_BITS))):
        return None
    kring = (pid << (2 * _KEY_BITS)) | (kx << _KEY_BITS) | ky
    order = np.argsort(kring, kind="stable")           # stable => lowest local index
    ks = kring[order]                                  #           wins on a duplicate
    kloc = (np.arange(vco.shape[0], dtype=np.int64) - np.repeat(uoff[:-1], ulen))[order]

    TX = np.rint(T[:, :, 0]).astype(np.int64) - mnx
    TY = np.rint(T[:, :, 1]).astype(np.int64) - mny
    inr = (TX >= 0) & (TY >= 0) & (TX < (1 << _KEY_BITS)) & (TY < (1 << _KEY_BITS))
    ktri = ((np.repeat(tpid, 3).reshape(nt, 3) << (2 * _KEY_BITS))
            | (np.where(inr, TX, 0) << _KEY_BITS) | np.where(inr, TY, 0)).ravel()
    pos = np.minimum(np.searchsorted(ks, ktri), ks.size - 1)
    hit = (ks[pos] == ktri) & inr.ravel()
    mapped = kloc[pos].reshape(nt, 3)

    unmapped = np.bincount(np.repeat(tpid, 3)[~hit], minlength=ncand) > 0
    area = 0.5 * np.abs((T[:, 1, 0] - T[:, 0, 0]) * (T[:, 2, 1] - T[:, 0, 1])
                        - (T[:, 2, 0] - T[:, 0, 0]) * (T[:, 1, 1] - T[:, 0, 1]))
    asum = np.bincount(tpid, weights=area, minlength=ncand)
    ntri = np.bincount(tpid, minlength=ncand)
    acc = (valid & (~unmapped) & (ntri > 0)
           & (np.abs(asum - ref) <= np.maximum(_AREA_ABS_TOL, _AREA_REL_TOL * ref)))

    keep = np.flatnonzero(acc[tpid])
    keep = keep[np.argsort(tpid[keep], kind="stable")]     # group by polygon
    counts = np.bincount(tpid[keep], minlength=ncand).astype(np.int32)
    flat = mapped[keep].ravel()
    if flat.size and int(flat.max()) > 255:
        raise _PackError(f"triangle index {int(flat.max())} exceeds the u8 tris stream")
    return acc, counts, flat.astype(np.uint8)


def _triangulate_chunk(task):
    """Triangulate obs rows [lo, hi) of one already-simplified level. In a worker.

    Returns (lo, tri_counts int32[hi-lo], tris u8 (3*sum,), stats dict). Indices
    are poly-local into the ring AS STORED, and `tris` is concatenated in ROW
    order so the tiler can slice it by obs row.
    """
    pts_path, off_path, lo, hi, use_cdt = task
    pts = _mm(pts_path)
    off = _mm(off_path)
    base = int(off[lo])
    block = np.asarray(pts[base:int(off[hi])], np.int64)
    cs = np.asarray(off[lo:hi + 1], np.int64) - base
    lens = np.diff(cs)                          # stored length, closing dup included
    n = int(hi - lo)
    tri_counts = np.zeros(n, np.int32)
    per_row = [None] * n
    st = {"fast": 0, "earclip": 0, "area_mismatch": 0}

    cand = np.flatnonzero(lens >= 4)            # >= 3 distinct vertices to fill
    res = None
    if use_cdt and _sh is not None and cand.size:
        ulen = (lens[cand] - 1).astype(np.int64)
        uoff = np.zeros(cand.size + 1, np.int64)
        np.cumsum(ulen, out=uoff[1:])
        loc = np.arange(int(uoff[-1]), dtype=np.int64) - np.repeat(uoff[:-1], ulen)
        vco = block[np.repeat(cs[cand], ulen) + loc]
        res = _cdt_batch(vco, np.repeat(np.arange(cand.size, dtype=np.int64), ulen),
                         int(cand.size), ulen, uoff)
    if res is not None:
        acc, bcounts, bflat = res
        boff = np.zeros(cand.size + 1, np.int64)
        np.cumsum(3 * bcounts.astype(np.int64), out=boff[1:])

    for c, row in enumerate(cand):
        row = int(row)
        if res is not None and acc[c]:
            per_row[row] = bflat[boff[c]:boff[c + 1]]
            tri_counts[row] = bcounts[c]
            st["fast"] += 1
            continue
        R = block[cs[row]:cs[row] + lens[row] - 1]        # distinct vertices
        tris, used_ear = _triangulate_ring_slow(R, use_cdt)
        if tris:
            flat = np.asarray(tris, np.int64).ravel()
            if int(flat.max()) >= lens[row]:
                raise _PackError(f"triangle index {int(flat.max())} outside a ring of "
                                 f"{int(lens[row])} stored vertices (obs row {lo + row})")
            per_row[row] = flat.astype(np.uint8)
            tri_counts[row] = len(tris)
            # A ring that came back with nothing is counted by no_fill, never
            # here, so fast + earclip + no_fill is exactly the ring count.
            st["earclip" if used_ear else "fast"] += 1
        # Diagnostic only: a ring that self-CROSSES (as opposed to self-touching)
        # cannot be split at a vertex and has no single well-defined area — its
        # shoelace cancels the lobes — so a mismatch here is reported, not an
        # error. Such crossings come mostly from the DP rungs, where the
        # simplification can introduce them.
        ref = _shoelace(R, list(range(R.shape[0])))
        if abs(_tri_area_sum(R, tris) - ref) > max(_AREA_ABS_TOL, _AREA_REL_TOL * ref):
            st["area_mismatch"] += 1

    st["no_fill"] = int(((lens > 0) & (tri_counts == 0)).sum())
    st["n_triangles"] = int(tri_counts.sum())
    out = [p for p in per_row if p is not None and p.size]
    return lo, tri_counts, (np.concatenate(out) if out else np.zeros(0, np.uint8)), st


def _pad4(payload: bytes) -> bytes:
    """u32 byte length + payload + zero pad to the next 4-byte boundary."""
    return struct.pack("<I", len(payload)) + payload + b"\0" * ((-len(payload)) % 4)


def _pack_tile(task):
    """Encode + gzip one tile. Runs in a worker.

    Returns (bytes, nVert, nPoly, nTri, triBytesRaw, triBytesGzip). With
    tri_path None the output is a byte-identical PGB1 file — outline only — which
    is what makes `triangulate=False` a true A/B of the fill streams' cost.
    """
    (pts_path, off_path, ids, tx, ty, tile_size, kind_code, lod, out_path,
     tri_path, troff_path) = task
    pts = _mm(pts_path)
    off = _mm(off_path)
    ids = np.asarray(ids, np.int64)
    lens = (off[ids + 1] - off[ids]).astype(np.int64)
    sel = np.concatenate([np.arange(off[i], off[i + 1], dtype=np.int64) for i in ids])
    ox = int(tx) * int(tile_size)
    oy = int(ty) * int(tile_size)
    P = np.asarray(pts[sel], dtype=np.int64) - np.array([ox, oy], np.int64)
    n = int(ids.size)
    V = int(P.shape[0])

    starts = np.zeros(n, np.int64)
    np.cumsum(lens[:-1], out=starts[1:])
    first = P[starts]
    delta = np.empty_like(P)
    delta[0] = 0
    delta[1:] = P[1:] - P[:-1]
    delta[starts] = 0                    # every ring restarts from its own origin

    # These three are the format's load-bearing assumptions. Wrapping any of
    # them corrupts geometry silently, so fail the build instead.
    if V and int(np.abs(delta).max()) > 127:
        raise _PackError(f"chained delta {int(np.abs(delta).max())} exceeds int8 "
                         f"at tile {tx}_{ty} lod{lod} — int8 encoding would be lossy")
    if n and int(lens.max()) > 255:
        raise _PackError(f"ring of {int(lens.max())} vertices exceeds the u8 counts "
                         f"stream at tile {tx}_{ty} lod{lod}")
    if n and int(np.abs(first).max()) > 32767:
        raise _PackError(f"tile-relative origin {int(np.abs(first).max())} exceeds "
                         f"int16 at tile {tx}_{ty} lod{lod}")

    magic = _MAGIC if tri_path is not None else _MAGIC_OUTLINE
    header = _HEADER.pack(magic, int(kind_code) & 0xFF, int(lod) & 0xFF, 0, 0, n, V, ox, oy)
    body = b"".join(_pad4(s) for s in (
        lens.astype("<u1").tobytes(),
        first.astype("<i2").tobytes(),
        delta.astype("<i1").tobytes(),
        ids.astype("<u4").tobytes(),
    ))

    tri_body = b""
    n_tri = 0
    if tri_path is not None:
        tri = _mm(tri_path)
        troff = _mm(troff_path)
        tc = ((troff[ids + 1] - troff[ids]) // 3).astype(np.int64)
        tsel = (np.concatenate([np.arange(troff[i], troff[i + 1], dtype=np.int64)
                                for i in ids]) if n else np.zeros(0, np.int64))
        tvals = np.asarray(tri[tsel], np.uint8)
        # The wire format's other load-bearing assumption: every index must
        # address the ring AS STORED. u8 is implied (counts is u8 too), but an
        # index that ran past its own ring would read a NEIGHBOUR's vertex and
        # draw a triangle across the tile with no error anywhere downstream.
        if tvals.size:
            lim = np.repeat(lens, 3 * tc)
            if int(tvals.max()) > 255 or np.any(tvals.astype(np.int64) >= lim):
                raise _PackError(f"triangle index out of its ring at tile {tx}_{ty} "
                                 f"lod{lod} — the u8 tris stream would be corrupt")
        if tc.size and int(tc.max()) > 65535:
            raise _PackError(f"{int(tc.max())} triangles exceeds the u16 triCounts "
                             f"stream at tile {tx}_{ty} lod{lod}")
        tri_body = _pad4(tc.astype("<u2").tobytes()) + _pad4(tvals.tobytes())
        n_tri = int(tc.sum())

    # mtime=0: identical input must produce byte-identical tiles, so a re-ingest
    # does not invalidate every immutable-cached tile in every browser.
    blob = gzip.compress(header + body + tri_body, compresslevel=9, mtime=0)
    # What the fill actually costs on the wire, measured rather than guessed: the
    # same tile gzipped without the two streams. One extra deflate of the smaller
    # payload, so meta can carry a real number instead of a raw-bytes proxy.
    gz_tri = (len(blob) - len(gzip.compress(header + body, compresslevel=9, mtime=0))
              if tri_body else 0)
    with open(out_path, "wb") as f:
        f.write(blob)
    return len(blob), V, n, n_tri, len(tri_body), gz_tri


# ---- helpers -------------------------------------------------------------

def _mk_reporter(progress):
    """Normalise `progress` to reporter(pct, msg); never let it raise.

    convert.py's callback is ``progress(pct, msg)``; a standalone caller is
    more likely to pass ``progress(msg)``. Accept either.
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


def _mask_b64(present: set, cols: int, rows: int) -> str:
    """Bit-per-tile presence bitmask, row-major, x fastest, LSB-first."""
    bits = np.zeros(max(cols * rows, 1), np.uint8)
    for (tx, ty) in present:
        bits[ty * cols + tx] = 1
    return base64.b64encode(np.packbits(bits, bitorder="little").tobytes()).decode("ascii")


def _tri_mode(triangulate) -> Optional[str]:
    """Normalise the `triangulate` argument to "cdt", "earclip" or None.

    True/"cdt" is the default (constrained Delaunay with the clipper as the
    fallback); "earclip" clips every ring, which is cheaper on the wire at the
    same correctness (see the module docstring); False/None writes PGB1.
    """
    if triangulate is True:
        return "cdt"
    if triangulate is False or triangulate is None:
        return None
    m = str(triangulate).strip().lower()
    if m in ("cdt", "delaunay"):
        return "cdt"
    if m in ("earclip", "ear", "clip"):
        return "earclip"
    if m in ("none", "off", "no", ""):
        return None
    raise ValueError(f"triangulate must be True, False, 'cdt' or 'earclip', got {triangulate!r}")


def _min_scales(n_lods: int) -> list:
    """`min_scale` per rung — the shipped ladder, extended if asked for more.

    The coarsest rung always reaches the 0.08 draw-nothing floor: a caller who
    builds a SHORTER ladder should still get outlines all the way down to the
    cut-off, not have them vanish at moderate zoom-out.
    """
    out = [_MIN_SCALE[i] if i < len(_MIN_SCALE)
           else round(_MIN_SCALE[-1] / _MIN_SCALE_STEP ** (i - len(_MIN_SCALE) + 1), 6)
           for i in range(n_lods)]
    if n_lods <= len(_MIN_SCALE):
        out[-1] = _MIN_SCALE[-1]
    return out


def _canvas_from_images(h5: "h5py.File") -> Optional[tuple]:
    """(width, height) of the full-res canvas from uns/spatial/<sid>/images.

    The polygon grid must cover the same canvas the image pyramid tiles, not
    just the polygons' own bounding box — otherwise grid_cols/grid_rows (and
    therefore every tile_mask_b64) disagree between the two products.
    `lowres` is by definition a downsample and is skipped; of the rest the
    LARGEST wins (`hires` and `xenium_dapi` can both be full-res).
    """
    best = None
    try:
        spatial = h5["uns/spatial"]
    except Exception:
        return None
    for sid in spatial.keys():
        try:
            imgs = spatial[sid]["images"]
            for key in imgs.keys():
                if key == "lowres":
                    continue
                shape = getattr(imgs[key], "shape", None)
                if not shape or len(shape) < 2:
                    continue
                wh = (int(shape[1]), int(shape[0]))
                if best is None or wh[0] * wh[1] > best[0] * best[1]:
                    best = wh
        except Exception:
            continue          # one malformed section must not void the canvas
    return best


def _mask_obs_for(h5: "h5py.File", kind: str) -> Optional[str]:
    """An obs bool column that flags which rows have this kind, if one exists.

    E.g. ``has_nucleus_mask``, True exactly for the non-empty nucleus runs.
    Purely informational for the frontend; the authoritative
    "this row has no ring" signal is the row's absence from every tile.
    """
    for name in (f"has_{kind}_mask", f"has_{kind}", f"{kind}_mask"):
        try:
            node = h5["obs"].get(name)
            if node is not None and getattr(node, "dtype", None) == np.dtype(bool):
                return name
        except Exception:
            continue
    return None


def _read_kind(h5: "h5py.File", kind: str):
    """(coords float32 (N,2), offsets int64 (rows+1,)) for one uns/polygons kind."""
    grp = h5["uns/polygons"][kind]
    coords = np.asarray(grp["coords"][:], dtype=np.float32)
    offsets = np.asarray(grp["offsets"][:], dtype=np.int64)
    if coords.ndim != 2 or coords.shape[1] != 2:
        raise ValueError(f"uns/polygons/{kind}/coords is {coords.shape}, want (N, 2)")
    if offsets.ndim != 1 or offsets.size < 2:
        raise ValueError(f"uns/polygons/{kind}/offsets is {offsets.shape}, want (rows+1,)")
    if offsets[0] != 0 or int(offsets[-1]) != coords.shape[0] or np.any(np.diff(offsets) < 0):
        raise ValueError(f"uns/polygons/{kind}/offsets is not a monotonic 0..{coords.shape[0]} run index")
    return coords, offsets


def _keep_runs(coords: np.ndarray, offsets: np.ndarray, rows) -> tuple:
    """(coords, offsets) of the runs of `rows` (ascending) only, renumbered
    0 .. len(rows) - 1."""
    rows = np.asarray(rows, dtype=np.int64)
    if rows.size and (rows[0] < 0 or rows[-1] >= offsets.size - 1):
        raise ValueError(f"rows reach past the {offsets.size - 1} runs stored")
    starts = offsets[rows]
    lens = offsets[rows + 1] - starts
    out = np.zeros(rows.size + 1, dtype=np.int64)
    np.cumsum(lens, out=out[1:])
    take = np.repeat(starts - out[:-1], lens) + np.arange(int(out[-1]), dtype=np.int64)
    return coords[take], out


# ---- one (kind, lod) -----------------------------------------------------

def _build_level(pool, tmp, out_dir, kind, kind_code, lod, eps, coords_path,
                 offsets_path, n_rows, tile_size, cols, rows, workers, report, pct,
                 triangulate="cdt", subdir="polygons"):
    t0 = time.time()
    bounds = np.linspace(0, n_rows, max(1, workers) + 1).astype(np.int64)
    tasks = [(coords_path, offsets_path, float(eps), int(bounds[k]), int(bounds[k + 1]))
             for k in range(len(bounds) - 1) if bounds[k + 1] > bounds[k]]
    chunks = sorted(pool.map(_simplify_chunk, tasks), key=lambda r: r[0])
    pts = np.concatenate([c[1] for c in chunks]) if chunks else np.zeros((0, 2), np.int32)
    counts = np.concatenate([c[2] for c in chunks]).astype(np.int64)
    dropped = int(sum(c[3] for c in chunks))
    if counts.size != n_rows:
        raise _PackError(f"{kind} lod{lod}: {counts.size} counts for {n_rows} obs rows")

    off = np.zeros(counts.size + 1, np.int64)
    np.cumsum(counts, out=off[1:])
    n_vertices = int(off[-1])

    # Centroid of the (closed) ring decides its tile (module docstring:
    # Tiling).
    nz = counts > 0
    csx = np.zeros(pts.shape[0] + 1, np.int64)
    csy = np.zeros(pts.shape[0] + 1, np.int64)
    np.cumsum(pts[:, 0], dtype=np.int64, out=csx[1:])
    np.cumsum(pts[:, 1], dtype=np.int64, out=csy[1:])
    cx = np.zeros(counts.size, np.float64)
    cy = np.zeros(counts.size, np.float64)
    cx[nz] = (csx[off[1:][nz]] - csx[off[:-1][nz]]) / counts[nz]
    cy[nz] = (csy[off[1:][nz]] - csy[off[:-1][nz]]) / counts[nz]

    key = (cy // tile_size).astype(np.int64) * cols + (cx // tile_size).astype(np.int64)
    key[~nz] = -1
    if nz.any() and (key[nz].min() < 0 or key[nz].max() >= cols * rows):
        raise _PackError(f"{kind} lod{lod}: a centroid falls outside the {cols}x{rows} grid")

    order = np.argsort(key, kind="stable")        # stable => ids ascend within a tile
    ks = key[order]
    start = int(np.searchsorted(ks, 0, side="left"))       # skip the empty/dropped block
    cuts = np.flatnonzero(np.diff(ks[start:])) + start + 1
    group_lo = np.concatenate([[start], cuts]).astype(np.int64)
    group_hi = np.concatenate([cuts, [ks.size]]).astype(np.int64)

    level_dir = os.path.join(out_dir, *subdir.split("/"), kind, f"lod{lod}")
    if os.path.isdir(level_dir):
        shutil.rmtree(level_dir)                  # never serve stale tiles from an older grid
    os.makedirs(level_dir, exist_ok=True)

    pts_path = os.path.join(tmp, f"{kind}_pts_lod{lod}.npy")
    off_path = os.path.join(tmp, f"{kind}_off_lod{lod}.npy")
    np.save(pts_path, pts)
    np.save(off_path, off)

    # Triangulate before tiling, in obs-row order, so a tile is a pure slice of
    # the result. 4 chunks per worker rather than 1: the fallback rings are not
    # spread evenly (they cluster where the mask was noisy) and one straggler
    # chunk otherwise sets the wall clock for the whole level.
    tri_path = troff_path = None
    tri_stats = {"fast": 0, "earclip": 0, "no_fill": 0, "n_triangles": 0,
                 "area_mismatch": 0}
    t_tri = 0.0
    if triangulate:
        t1 = time.time()
        tb = np.linspace(0, n_rows, max(1, workers) * 4 + 1).astype(np.int64)
        ttasks = [(pts_path, off_path, int(a), int(b), triangulate == "cdt")
                  for a, b in zip(tb[:-1], tb[1:]) if b > a]
        tres = sorted(pool.map(_triangulate_chunk, ttasks), key=lambda r: r[0])
        tri_counts = np.concatenate([r[1] for r in tres]) if tres else np.zeros(0, np.int32)
        tri_flat = np.concatenate([r[2] for r in tres]) if tres else np.zeros(0, np.uint8)
        if tri_counts.size != n_rows:
            raise _PackError(f"{kind} lod{lod}: {tri_counts.size} triCounts for "
                             f"{n_rows} obs rows")
        for k in tri_stats:
            tri_stats[k] = int(sum(r[3][k] for r in tres))
        troff = np.zeros(n_rows + 1, np.int64)
        np.cumsum(3 * tri_counts.astype(np.int64), out=troff[1:])
        if int(troff[-1]) != tri_flat.size:
            raise _PackError(f"{kind} lod{lod}: {tri_flat.size} tri indices for "
                             f"{int(troff[-1])} expected")
        tri_path = os.path.join(tmp, f"{kind}_tri_lod{lod}.npy")
        troff_path = os.path.join(tmp, f"{kind}_troff_lod{lod}.npy")
        np.save(tri_path, tri_flat)
        np.save(troff_path, troff)
        t_tri = time.time() - t1

    tile_tasks = []
    present = set()
    for lo, hi in zip(group_lo, group_hi):
        if hi <= lo:
            continue
        u = int(ks[lo])
        ty, tx = divmod(u, cols)
        present.add((tx, ty))
        tile_tasks.append((pts_path, off_path, order[lo:hi].astype(np.int64), tx, ty,
                           int(tile_size), kind_code, lod,
                           os.path.join(level_dir, f"{tx}_{ty}.pgb.gz"),
                           tri_path, troff_path))

    results = pool.map(_pack_tile, tile_tasks) if tile_tasks else []
    n_bytes = int(sum(r[0] for r in results))
    packed_v = int(sum(r[1] for r in results))
    packed_p = int(sum(r[2] for r in results))
    packed_t = int(sum(r[3] for r in results))
    tri_raw = int(sum(r[4] for r in results))
    tri_gz = int(sum(r[5] for r in results))
    if packed_v != n_vertices or packed_p != int(nz.sum()):
        raise _PackError(f"{kind} lod{lod}: tiled {packed_p} polys / {packed_v} verts, "
                         f"expected {int(nz.sum())} / {n_vertices}")
    if triangulate and packed_t != tri_stats["n_triangles"]:
        raise _PackError(f"{kind} lod{lod}: tiled {packed_t} triangles, "
                         f"triangulated {tri_stats['n_triangles']}")

    for p in (pts_path, off_path, tri_path, troff_path):
        if not p:
            continue
        try:
            os.remove(p)
        except OSError:
            pass

    fill = (f", {packed_t:,} tris ({100.0 * tri_stats['earclip'] / max(1, packed_p):.1f}% "
            f"earclip, {tri_stats['no_fill']} unfilled) +{tri_gz / 1e6:.2f} MB gz "
            f"in {t_tri:.1f}s" if triangulate else ", outline only")
    report(pct, f"  polygons {kind} lod{lod} (eps={eps:g}): {len(results)} tiles, "
                f"{packed_p:,} rings, {n_vertices:,} verts, {n_bytes / 1e6:.2f} MB, "
                f"{time.time() - t0:.1f}s{fill}")
    return {
        "lod": int(lod),
        "n_tiles": len(results),
        "n_vertices": n_vertices,
        "bytes": n_bytes,
        "n_degenerate_dropped": dropped,
        "n_triangles": packed_t,
        "n_polys_fast_path": tri_stats["fast"],
        "n_polys_earclip": tri_stats["earclip"],
        "n_polys_no_fill": tri_stats["no_fill"],
        "n_polys_area_mismatch": tri_stats["area_mismatch"],
        "tri_bytes_raw": tri_raw,
        "tri_bytes": tri_gz,
        "tile_mask_b64": _mask_b64(present, cols, rows),
    }


# ---- public API ----------------------------------------------------------

def build_polygon_tiles(h5ad_path, out_dir, *, kinds=("cell", "nucleus"),
                        lod_eps=(0.0, 1.0, 2.0), tile_size=2048, workers=48,
                        world_offset=(0.0, 0.0), triangulate=True,
                        progress=None, extra_kinds=None, world_scale=1.0,
                        uns_origin=(0.0, 0.0), min_grid=None,
                        subdir="polygons", keep_rows=None) -> Optional[dict]:
    """Build datasets/<name>/polygons/** from ``uns/polygons``.

    `out_dir` is the DATASET directory; tiles land under `out_dir/<subdir>/`,
    `polygons/` unless a caller asks for another folder (post-hoc boundaries build
    a whole new block beside the one meta.json still points at, then switch).
    `world_offset` is recorded, never applied (see module docstring).
    `triangulate` is True/"cdt" (default), "earclip", or False. False writes
    PGB1 — outline only — and is the A/B baseline for the cost of the fill
    streams.
    `extra_kinds` adds kinds that do not come from uns/polygons: {kind: {"coords",
    "offsets", "source"}}, the same two arrays, already in stored pixels, plus what
    to record about their origin (backend/labelmasks.py). An entry may also carry
    "label" and "mask_obs", which then win over the defaults (a kind re-packed from
    its own tiles keeps what it had). When they need a `world_scale` other than 1
    or a frame that starts elsewhere, `uns_origin` is that frame's world corner, and
    uns kinds are converted into it.
    `h5ad_path` None builds `extra_kinds` alone: no uns kinds and no image canvas.
    `min_grid` (cols, rows) keeps the grid at least that large, so a rebuild without
    the canvas does not shrink a grid the images share.
    `keep_rows` (ascending) are the obs rows an import kept when it left cells
    out: uns kinds keep those rows only, numbered as the kept cells are.
    Returns exactly ``meta["polygons"]``, or None if there is nothing to build
    or anything at all went wrong.
    """
    report = _mk_reporter(progress)
    t_start = time.time()
    if (h5py is None and h5ad_path is not None) or cv2 is None:
        report(0, "  WARN: polygon packer needs h5py and cv2; skipping polygons")
        return None

    tmp = None
    pool = None
    try:
        tile_size = int(tile_size)
        if tile_size <= 0:
            raise ValueError(f"tile_size must be positive, got {tile_size}")
        tri_mode = _tri_mode(triangulate)
        lod_eps = [float(e) for e in lod_eps]
        if not lod_eps:
            raise ValueError("lod_eps is empty")
        workers = max(1, min(int(workers), os.cpu_count() or 1))

        extra_kinds = extra_kinds or {}
        world_scale = float(world_scale)
        uns_origin = (float(uns_origin[0]), float(uns_origin[1]))
        if h5ad_path is None:
            want, canvas = [], None
            loaded = {kind: (ex["coords"], ex["offsets"], ex.get("mask_obs"))
                      for kind, ex in extra_kinds.items()}
            if not loaded:
                return None
        else:
            with h5py.File(h5ad_path, "r") as h5:
                if "uns/polygons" not in h5 and not extra_kinds:
                    report(0, "  polygons: uns/polygons absent, nothing to build")
                    return None
                available = list(h5["uns/polygons"].keys()) if "uns/polygons" in h5 else []
                want = [k for k in kinds if k in available]
                missing = [k for k in kinds if k not in available]
                for k in missing:
                    report(0, f"  WARN: uns/polygons/{k} absent (have: {', '.join(available) or 'none'})")
                if not want and not extra_kinds:
                    return None

                canvas = _canvas_from_images(h5)
                loaded = {}
                for kind in want:
                    try:
                        coords, offsets = _read_kind(h5, kind)
                        if keep_rows is not None:
                            coords, offsets = _keep_runs(coords, offsets, keep_rows)
                        loaded[kind] = (coords, offsets, _mask_obs_for(h5, kind))
                    except Exception as e:
                        report(0, f"  WARN: uns/polygons/{kind} unusable: {e!r}")
                if world_scale != 1.0 or uns_origin != (0.0, 0.0):
                    # World coordinates into the frame the masks chose. The image canvas
                    # is in world units too, and the rings cover what they cover anyway.
                    canvas = None
                    org = np.asarray(uns_origin, np.float64)
                    for kind, (coords, offsets, mask_obs) in loaded.items():
                        loaded[kind] = (((coords - org) / world_scale).astype(np.float32), offsets, mask_obs)
                for kind, ex in extra_kinds.items():
                    loaded[kind] = (ex["coords"], ex["offsets"],
                                    ex["mask_obs"] if "mask_obs" in ex else _mask_obs_for(h5, kind))
                if not loaded:
                    return None

        # Grid: cover the image canvas (so both products share one grid) and,
        # defensively, any polygon that reaches past it.
        max_x = max(float(c[:, 0].max()) if c.size else 0.0 for c, _, _ in loaded.values())
        max_y = max(float(c[:, 1].max()) if c.size else 0.0 for c, _, _ in loaded.values())
        canvas_w = max(int(canvas[0]) if canvas else 0, int(max_x) + 1)
        canvas_h = max(int(canvas[1]) if canvas else 0, int(max_y) + 1)
        cols = max(1, -(-canvas_w // tile_size))
        rows = max(1, -(-canvas_h // tile_size))
        if min_grid:
            cols, rows = max(cols, int(min_grid[0])), max(rows, int(min_grid[1]))

        tmp_root = "/dev/shm" if os.path.isdir("/dev/shm") and os.access("/dev/shm", os.W_OK) else None
        tmp = tempfile.mkdtemp(prefix="pvpoly-", dir=tmp_root)
        paths = {}
        for kind, (coords, offsets, _mask) in loaded.items():
            cp = os.path.join(tmp, f"{kind}_coords.npy")
            op = os.path.join(tmp, f"{kind}_offsets.npy")
            np.save(cp, coords)
            np.save(op, offsets)
            paths[kind] = (cp, op)

        if tri_mode == "cdt" and _sh is None:
            report(0, "  WARN: shapely absent — every ring will be ear-clipped "
                      "instead (same correctness, a smaller artifact, slower)")
        report(0, f"  polygons: {len(loaded)} kind(s) x {len(lod_eps)} lod(s) on a "
                  f"{cols}x{rows} grid of {tile_size}px tiles, {workers} workers, "
                  f"{'PGB2 (outline+fill, ' + tri_mode + ')' if tri_mode else 'PGB1 (outline only)'}")

        # The h5py handle is closed above BEFORE the pool exists: forking with an
        # open HDF5 file gives the children a shared, non-thread-safe handle.
        # Workers get their data as mmapped .npy on tmpfs instead.
        ctx = mp.get_context("fork") if "fork" in mp.get_all_start_methods() else mp.get_context()
        pool = ctx.Pool(workers)

        kind_meta = []
        total_files = 0
        total_bytes = 0
        total_tris = 0
        total_tri_bytes = 0
        n_steps = max(1, len(loaded) * len(lod_eps))
        step = 0
        for kind_code, kind in enumerate(loaded):
            coords, offsets, mask_obs = loaded[kind]
            n_rows = int(offsets.size - 1)
            n_empty = int((np.diff(offsets) == 0).sum())
            levels = []
            for lod, eps in enumerate(lod_eps):
                step += 1
                lvl = _build_level(pool, tmp, out_dir, kind, kind_code, lod, eps,
                                   paths[kind][0], paths[kind][1], n_rows, tile_size,
                                   cols, rows, workers, report,
                                   int(round(100.0 * step / n_steps)),
                                   triangulate=tri_mode, subdir=subdir)
                levels.append(lvl)
                total_files += lvl["n_tiles"]
                total_bytes += lvl["bytes"]
                total_tris += lvl["n_triangles"]
                total_tri_bytes += lvl["tri_bytes"]
            ex = extra_kinds.get(kind)
            kind_meta.append({
                "name": kind,
                "label": (ex or {}).get("label") or _KIND_LABELS.get(kind, f"{kind.capitalize()} boundary"),
                "path": f"{subdir}/{kind}",
                "n_polys": n_rows,
                "n_empty": n_empty,
                "mask_obs": mask_obs,
                # A re-packed kind that never had a source keeps having none.
                **({"source": ex.get("source")} if ex is not None and "source" in ex else {}),
                "levels": levels,
            })

        pool.close()
        pool.join()
        pool = None

        build_seconds = round(time.time() - t_start, 2)
        report(100, f"  polygons: {total_files} files, {total_bytes / 1e6:.2f} MB "
                    f"({total_tris:,} triangles, {total_tri_bytes / 1e6:.2f} MB of it), "
                    f"{build_seconds:.1f}s")
        return {
            # PGB2 == outline + fill. `has_triangles` is the flag the UI gates
            # Fill/Both on: a PGB1 artifact can only be stroked.
            "format": "PGB2" if tri_mode else "PGB1",
            "has_triangles": bool(tri_mode),
            "triangulation": tri_mode,
            "source": ("uns.polygons" if not extra_kinds
                       else "uns.polygons+label_masks" if want else "label_masks"),
            "encoding": "gzip",
            "ext": "pgb.gz",
            "tile_size": tile_size if world_scale == 1.0 else tile_size * world_scale,
            "grid_cols": cols,
            "grid_rows": rows,
            "world_offset": [float(world_offset[0]), float(world_offset[1])],
            **({"world_scale": world_scale} if world_scale != 1.0 else {}),
            "margin_px": _MARGIN_PX if world_scale == 1.0 else _MARGIN_PX * world_scale,
            "id_space": "obs_row",
            "lods": [{"lod": i, "eps": float(e),
                      "min_scale": ms if world_scale == 1.0 else ms / world_scale}
                     for i, (e, ms) in enumerate(zip(lod_eps, _min_scales(len(lod_eps))))],
            "total_files": total_files,
            "total_bytes": total_bytes,
            "total_triangles": total_tris,
            "total_tri_bytes": total_tri_bytes,
            "build_seconds": build_seconds,
            "kinds": kind_meta,
        }
    except Exception as e:
        report(0, f"  WARN: polygon packer failed: {e!r}")
        traceback.print_exc()
        return None
    finally:
        if pool is not None:
            try:
                pool.terminate()
                pool.join()
            except Exception:
                pass
        if tmp:
            shutil.rmtree(tmp, ignore_errors=True)


def decode_tile(blob, world_offset=(0.0, 0.0), world_scale=1.0) -> dict:
    """Reference Python reader for one tile — PGB2 or PGB1, gzipped or raw.

    The SHIPPING decoder is frontend/js/boundaries.js; this one exists so the
    build and the tests can round-trip what was written without a browser, and
    so the two implementations can be diffed against one wire spec.

    Returns {magic, kind, lod, origin, nPoly, nVert, ids, rings, tri_counts,
    tris} where `rings` is a list of (n, 2) arrays in ABSOLUTE world units
    (world_scale and world_offset applied; int64 at world_scale 1) and `tris[i]` is
    an (t, 3) array of indices INTO
    rings[i] (see the module docstring on the index convention). PGB1 tiles come
    back with tri_counts all zero and every tris[i] empty — outline only.
    """
    raw = bytes(blob)
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if len(raw) < _HEADER.size:
        raise ValueError("truncated header")
    magic, kind, lod, r6, r7, n_poly, n_vert, ox, oy = _HEADER.unpack_from(raw, 0)
    if magic not in (_MAGIC, _MAGIC_OUTLINE):
        raise ValueError(f"bad magic {magic!r}")
    names = (["counts", "first", "delta", "ids"]
             + (["triCounts", "tris"] if magic == _MAGIC else []))
    at, sz, p = {}, {}, _HEADER.size
    for name in names:
        if p + 4 > len(raw):
            raise ValueError(f"missing stream {name}")
        (ln,) = struct.unpack_from("<I", raw, p)
        p += 4
        if p + ln > len(raw):
            raise ValueError(f"stream {name} overruns the buffer")
        at[name], sz[name] = p, ln
        p += ln + ((-ln) % 4)
    if p != len(raw):
        raise ValueError("streams do not account for the whole file")

    counts = np.frombuffer(raw, np.uint8, n_poly, at["counts"]).astype(np.int64)
    first = np.frombuffer(raw, "<i2", 2 * n_poly, at["first"]).astype(np.int64).reshape(-1, 2)
    delta = np.frombuffer(raw, "<i1", 2 * n_vert, at["delta"]).astype(np.int64).reshape(-1, 2)
    ids = np.frombuffer(raw, "<u4", n_poly, at["ids"]).astype(np.int64)
    if magic == _MAGIC:
        tri_counts = np.frombuffer(raw, "<u2", n_poly, at["triCounts"]).astype(np.int64)
        tris_flat = np.frombuffer(raw, np.uint8, 3 * int(tri_counts.sum()), at["tris"])
    else:
        tri_counts = np.zeros(n_poly, np.int64)
        tris_flat = np.zeros(0, np.uint8)

    q = float(world_scale)
    org = (np.array([ox + float(world_offset[0]), oy + float(world_offset[1])], np.float64)
           if q == 1.0 else np.array([ox, oy], np.float64))
    off = np.zeros(n_poly + 1, np.int64)
    np.cumsum(counts, out=off[1:])
    toff = np.zeros(n_poly + 1, np.int64)
    np.cumsum(3 * tri_counts, out=toff[1:])
    rings, tris = [], []
    for i in range(n_poly):
        d = delta[off[i]:off[i + 1]].copy()
        d[0] = first[i] + org               # the first vertex is reached by the origin
        ring = np.cumsum(d, axis=0)
        rings.append(ring if q == 1.0 else ring * q + np.asarray(world_offset, np.float64))
        tris.append(tris_flat[toff[i]:toff[i + 1]].astype(np.int64).reshape(-1, 3))
    return {"magic": magic.decode("ascii"), "kind": int(kind), "lod": int(lod),
            "origin": (int(ox), int(oy)), "nPoly": int(n_poly), "nVert": int(n_vert),
            "ids": ids, "rings": rings, "tri_counts": tri_counts, "tris": tris}


def tile_rings(blob):
    """(ids int64 (n,), counts int64 (n,), xy int64 (V, 2)) of one tile, vectorised.

    The rings come back as STORED integers — the tile origin added, world_scale
    and world_offset not applied — each with its closing repeat, in the tile's
    own order. This is what re-packing a kind from its lod0 tiles needs
    (backend/boundaryattach.py): decode_tile's per-ring loop takes seconds for
    a section's worth of rings, one prefix sum over the whole tile does
    not. Integer arithmetic throughout, so the vertices are exactly the ones
    packed. Raises ValueError on a file whose streams disagree with its header.
    """
    raw = bytes(blob)
    if raw[:2] == b"\x1f\x8b":
        raw = gzip.decompress(raw)
    if len(raw) < _HEADER.size:
        raise ValueError("truncated header")
    magic, _kind, _lod, _r6, _r7, n_poly, n_vert, ox, oy = _HEADER.unpack_from(raw, 0)
    if magic not in (_MAGIC, _MAGIC_OUTLINE):
        raise ValueError(f"bad magic {magic!r}")
    at, p = {}, _HEADER.size
    for name in ("counts", "first", "delta", "ids"):
        if p + 4 > len(raw):
            raise ValueError(f"missing stream {name}")
        (ln,) = struct.unpack_from("<I", raw, p)
        p += 4
        if p + ln > len(raw):
            raise ValueError(f"stream {name} overruns the buffer")
        at[name] = (p, ln)
        p += ln + ((-ln) % 4)
    want = {"counts": n_poly, "first": 4 * n_poly, "delta": 2 * n_vert, "ids": 4 * n_poly}
    for name, n in want.items():
        if at[name][1] != n:
            raise ValueError(f"stream {name} holds {at[name][1]} bytes, the header says {n}")
    counts = np.frombuffer(raw, np.uint8, n_poly, at["counts"][0]).astype(np.int64)
    first = np.frombuffer(raw, "<i2", 2 * n_poly, at["first"][0]).astype(np.int64).reshape(-1, 2)
    delta = np.frombuffer(raw, "<i1", 2 * n_vert, at["delta"][0]).astype(np.int64).reshape(-1, 2)
    ids = np.frombuffer(raw, "<u4", n_poly, at["ids"][0]).astype(np.int64)
    if int(counts.sum()) != n_vert:
        raise ValueError(f"ring lengths add up to {int(counts.sum())} vertices, the header says {n_vert}")
    starts = np.cumsum(counts) - counts
    nz = counts > 0
    d = delta.copy()
    d[starts[nz]] = first[nz] + np.array([ox, oy], np.int64)   # each ring from its own origin
    cs = np.cumsum(d, axis=0)
    base = cs[starts[nz]] - d[starts[nz]]                         # the sum before each ring
    xy = cs - np.repeat(base, counts[nz], axis=0)
    return ids, counts, xy


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    p = argparse.ArgumentParser(
        description="Pack uns/polygons into tiled PGB2 files for PointillViz")
    p.add_argument("--h5ad", required=True)
    p.add_argument("--out-dir", required=True,
                   help="dataset directory; tiles are written under <out-dir>/polygons/")
    p.add_argument("--kinds", default="cell,nucleus",
                   help="comma-separated uns/polygons keys (default: cell,nucleus)")
    p.add_argument("--lod-eps", default="0.0,1.0,2.0",
                   help="comma-separated approxPolyDP epsilons, one per LOD rung")
    p.add_argument("--tile-size", type=int, default=2048)
    p.add_argument("--workers", type=int, default=48)
    p.add_argument("--triangulation", default="cdt", choices=("cdt", "earclip", "none"),
                   help="fill triangles: constrained Delaunay (default), ear clipping "
                        "(2.3x smaller on the wire), or none == PGB1 outline only")
    p.add_argument("--json", default=None, help="also write the summary to this path")
    args = p.parse_args()

    os.makedirs(args.out_dir, exist_ok=True)
    summary = build_polygon_tiles(
        args.h5ad, args.out_dir,
        kinds=tuple(k.strip() for k in args.kinds.split(",") if k.strip()),
        lod_eps=tuple(float(e) for e in args.lod_eps.split(",") if e.strip()),
        tile_size=args.tile_size, workers=args.workers,
        triangulate=args.triangulation,
        progress=lambda pct, msg: print(f"  [{pct:3d}%] {msg}", flush=True))
    if summary is None:
        print("no polygons written", file=sys.stderr)
        return 1
    text = json.dumps(summary, indent=2)
    if args.json:
        with open(args.json, "w") as f:
            f.write(text)
    print(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
