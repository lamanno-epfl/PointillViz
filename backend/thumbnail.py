"""
Render a small static preview PNG for a spatial dataset.

Produces `datasets/<name>/thumbnail.png` — 640x400 RGBA, transparent
background, no axes / legend / labels / chrome — a reduced overview of the
dataset's spatial cell cloud, colored by the FINAL converted Cell-Type palette
(imported or generated), matching what the PointillViz viewer shows.

Design constraints (no matplotlib / Pillow — the convert env has neither):
  * pure numpy software rasterizer + a stdlib zlib PNG encoder;
  * deterministic end-to-end (fixed sampling, deterministic 3D PCA projection,
    no RNG, no jitter) so repeated conversions of identical data are byte-equal;
  * 2D uses the selected X/Y with one shared scale and the viewer's screen-Y
    convention (OrthographicView flipY:true → larger data-Y renders lower);
  * 3D is a deterministic PCA/SVD projection onto the first two principal axes
    (coords are already in physical microns, so no extra axis scaling);
  * failures never raise — conversion must not break — they return None.

Also a CLI backfill for datasets that have no thumbnail:
    python -m backend.thumbnail --dataset <name> [--force]
    python -m backend.thumbnail --all-missing [--force]
Backfill reads coordinates/colors from the CONVERTED dataset (cells.bin +
meta.json), never the original .h5ad, and never touches scientific data.

Lifecycle (this generator is the INITIAL FALLBACK, not the final preview):
  * conversion runs this generator, so a Specimen card has a usable preview
    immediately (no empty card while waiting);
  * the FIRST time a dataset is opened in the Spatial Viewer and fully renders,
    the client captures the real viewer canvas and POSTs it to
    /api/datasets/<name>/thumbnail, which atomically replaces thumbnail.png and
    records {"source": "viewer_capture", "base_angle": N} in the sidecar
    datasets/<name>/thumbnail.json (this generator writes no sidecar, so an
    absent sidecar means source="generated", base_angle=0);
  * exactly ONE canonical image is stored per dataset — the four 2D rotations
    (0/90/180/270) are NOT separate files; they are applied at DISPLAY time by
    rotating this single PNG in CSS to match the persistent per-dataset viewer
    rotation (frontend/js/thumbs.js);
  * a manual "Update Preview" card action re-captures and replaces the same one
    canonical base image;
  * this deterministic generator + its backfill CLI are retained so a missing
    fallback can always be restored and so datasets always start with a preview
    even before their first viewer capture.
"""

from __future__ import annotations

import binascii
import json
import os
import struct
import sys
import traceback
import uuid
import zlib
from typing import Any, Optional

import numpy as np


# ---- Output format -------------------------------------------------------
THUMB_W = 640
THUMB_H = 400
PNG_SIG = b"\x89PNG\r\n\x1a\n"

# ---- Rendering knobs (all deterministic) ---------------------------------
MAX_RENDER_POINTS = 40_000          # fixed sample cap (in the required 30k–50k band)
PAD_FRAC = 0.08                     # ~8% padding around the fitted cloud
# Robust display range: applied per axis ONLY when true outliers exist, i.e.
# the full extent exceeds this factor times the [0.5, 99.5] percentile extent.
# Points outside the applied range are dropped (a ≤0.5% tail per side), never
# piled onto the image border (which would be a misleading edge artifact).
ROBUST_PCT = (0.5, 99.5)
ROBUST_TRIGGER = 1.5
# Stratified sampling grid (spatial coverage). Combined with per-Cell-Type
# grouping so small components and rare types are retained.
SAMPLE_NBX = 100
SAMPLE_NBY = 64

NEUTRAL_COLOR = "#8FA0B3"           # cool neutral, matches the dark preview inset
# Faint gray for cells matching no cell type. The missing index is 255 on u8
# datasets and 65535 on u16 ones; _build_colors matches positionally against
# the level list rather than testing a sentinel, so it handles both.
MISSING_RGBA = (0.55, 0.58, 0.62, 0.40)
BASE_ALPHA = 0.85                   # per-point alpha before density compositing
DENSITY_K = 1.6                     # density → coverage-alpha steepness


# =========================================================================
# PNG encoding (stdlib only)
# =========================================================================
def _png_bytes(img: np.ndarray) -> bytes:
    """Encode an (H, W, 4) uint8 RGBA array as a PNG byte string."""
    h, w = img.shape[:2]
    # filter-type byte 0 prepended to each scanline, done vectorised
    raw = np.zeros((h, 1 + w * 4), dtype=np.uint8)
    raw[:, 1:] = np.ascontiguousarray(img, dtype=np.uint8).reshape(h, w * 4)

    def _chunk(typ: bytes, payload: bytes) -> bytes:
        crc = binascii.crc32(typ + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + typ + payload + struct.pack(">I", crc)

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)   # 8-bit, colour-type 6 (RGBA)
    idat = zlib.compress(raw.tobytes(), 6)
    return PNG_SIG + _chunk(b"IHDR", ihdr) + _chunk(b"IDAT", idat) + _chunk(b"IEND", b"")


def _png_dims(path: str) -> Optional[tuple[int, int]]:
    """Return (w, h) read from a PNG's IHDR, or None if not a valid PNG."""
    try:
        with open(path, "rb") as f:
            head = f.read(24)
        if len(head) < 24 or head[:8] != PNG_SIG or head[12:16] != b"IHDR":
            return None
        w, h = struct.unpack(">II", head[16:24])
        return int(w), int(h)
    except Exception:
        return None


# =========================================================================
# Color helpers
# =========================================================================
def _hex_to_rgb(h: Optional[str]) -> Optional[tuple[float, float, float]]:
    """Parse '#rrggbb' / '#rgb' → (r,g,b) floats in 0..1, or None if invalid."""
    if not isinstance(h, str):
        return None
    s = h.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(c * 2 for c in s)
    if len(s) != 6:
        return None
    try:
        return (int(s[0:2], 16) / 255.0, int(s[2:4], 16) / 255.0, int(s[4:6], 16) / 255.0)
    except ValueError:
        return None


def _build_colors(
    n: int,
    type_idx: Optional[np.ndarray],
    cell_types: Optional[list[str]],
    cell_type_colors: Optional[dict[str, str]],
) -> tuple[np.ndarray, str]:
    """
    Return (rgba float32 (n,4), var_label) using the color priority:
      1/2. imported or final generated Cell-Type palette (cell_type_colors);
      4.   single neutral fallback.
    Invalid/missing color values fall back to the missing color safely.
    """
    if type_idx is not None and cell_types and cell_type_colors:
        rgba = np.empty((n, 4), dtype=np.float32)
        rgba[:] = np.array(MISSING_RGBA, dtype=np.float32)
        ti = np.asarray(type_idx)
        used = False
        for i, name in enumerate(cell_types):
            rgb = _hex_to_rgb(cell_type_colors.get(name))
            if rgb is None:
                continue
            mask = ti == i
            if not mask.any():
                continue
            rgba[mask, 0], rgba[mask, 1], rgba[mask, 2] = rgb
            rgba[mask, 3] = BASE_ALPHA
            used = True
        if used:
            return rgba, "cell_type"

    rgb = _hex_to_rgb(NEUTRAL_COLOR) or (0.56, 0.63, 0.70)
    rgba = np.tile(np.array([rgb[0], rgb[1], rgb[2], BASE_ALPHA], dtype=np.float32), (n, 1))
    return rgba, "neutral"


# =========================================================================
# Geometry: robust bounds, deterministic 3D projection, stratified sampling
# =========================================================================
def _robust_bounds(v: np.ndarray) -> tuple[float, float]:
    """Deterministic display range for one axis: exact min/max unless true
    outliers stretch it past ROBUST_TRIGGER× the [0.5,99.5] percentile extent,
    in which case the robust percentile range is used."""
    lo_f = float(np.min(v))
    hi_f = float(np.max(v))
    if hi_f <= lo_f:
        return lo_f, hi_f
    lo_r, hi_r = (float(x) for x in np.percentile(v, ROBUST_PCT))
    if hi_r > lo_r and (hi_f - lo_f) > ROBUST_TRIGGER * (hi_r - lo_r):
        return lo_r, hi_r
    return lo_f, hi_f


def _project_3d(xyz: np.ndarray) -> np.ndarray:
    """
    Deterministic 2D PCA projection of centered XYZ (already physical microns).

    Uses the covariance eigen-decomposition (order-independent) and pins the
    otherwise-ambiguous eigenvector signs / axis order deterministically:
      * sign: make each principal axis' largest-|loading| component positive,
        tie-broken by axis order (x<y<z);
      * order/handedness: PC1 = largest eigenvalue, PC2 = next; if the top two
        eigenvalues are near-degenerate, order the two axes by their dominant-
        loading axis index (then by that loading) so the assignment is stable;
      * degenerate (rank<2): fall back to the two stored axes with the largest
        variance (deterministic, axis-order tie-break).
    Returns an (n,2) array (u, v).
    """
    c = xyz - xyz.mean(axis=0, keepdims=True)
    cov = (c.T @ c) / max(len(c) - 1, 1)
    evals, evecs = np.linalg.eigh(cov)          # ascending eigenvalues, orthonormal columns
    order = np.argsort(evals)[::-1]             # descending
    evals = evals[order]
    evecs = evecs[:, order]

    top = float(evals[0])
    # Degenerate: essentially no second axis of variance → use best stored pair.
    if top <= 1e-12 or float(evals[1]) <= 1e-9 * top:
        var = c.var(axis=0)
        pair = sorted(range(3), key=lambda a: (-var[a], a))[:2]
        pair.sort()                              # stable axis order
        return c[:, pair]

    pc1 = evecs[:, 0].copy()
    pc2 = evecs[:, 1].copy()

    def _dominant(vec: np.ndarray) -> int:
        mags = np.abs(vec)
        m = mags.max()
        # earliest axis achieving the max magnitude (deterministic tie-break)
        return int(np.flatnonzero(mags >= m - 1e-12)[0])

    # Near-degenerate top-2 eigenvalues → fix which axis is PC1 vs PC2 by a
    # stable key so the projection can't swap between runs.
    if abs(evals[0] - evals[1]) <= 1e-6 * top:
        keyed = sorted(
            [pc1, pc2],
            key=lambda v: (_dominant(v), -float(v[_dominant(v)])),
        )
        pc1, pc2 = keyed[0], keyed[1]

    # Sign convention: dominant loading positive.
    for pc in (pc1, pc2):
        d = _dominant(pc)
        if pc[d] < 0:
            pc *= -1.0

    u = c @ pc1
    v = c @ pc2
    return np.column_stack([u, v])


def _stratified_indices(u01: np.ndarray, v01: np.ndarray,
                        type_idx: Optional[np.ndarray], budget: int) -> np.ndarray:
    """
    Deterministic, order-independent stratified sample of point indices.

    Points are grouped by (Cell-Type, spatial-grid-cell); each occupied group
    gets at least one point, the remaining budget is split proportionally to
    group size, and within a group evenly-spaced (stride) indices are taken from
    the group's sorted global indices. This preserves spatial coverage and
    categorical representation, keeps small components, never takes "the first
    N", and does not depend on dictionary/iteration order.
    """
    n = u01.shape[0]
    if n <= budget:
        return np.arange(n)

    ix = np.clip((u01 * SAMPLE_NBX).astype(np.int64), 0, SAMPLE_NBX - 1)
    iy = np.clip((v01 * SAMPLE_NBY).astype(np.int64), 0, SAMPLE_NBY - 1)
    spatial = iy * SAMPLE_NBX + ix
    if type_idx is not None:
        # Combine into a single deterministic group id. The radix must exceed
        # every possible type index, INCLUDING the u16 missing sentinel
        # (65535) and taxonomies past 1000 types — a radix of 1000 would
        # alias type 1042 onto the next spatial bin. 2**32 is collision-free
        # for u8/u16/u32 and still far inside int64.
        group = (spatial.astype(np.int64) << 32) + np.asarray(type_idx, dtype=np.int64)
    else:
        group = spatial.astype(np.int64)

    order = np.argsort(group, kind="stable")     # stable, index-ascending within group
    g_sorted = group[order]
    boundaries = np.flatnonzero(np.diff(g_sorted)) + 1
    starts = np.concatenate([[0], boundaries])
    ends = np.concatenate([boundaries, [n]])
    sizes = ends - starts
    ngroups = starts.shape[0]

    # Allocate: floor of 1 per group, remainder proportional to size.
    if ngroups >= budget:
        # more groups than budget — deterministically pick `budget` groups
        # evenly across the sorted-group order, 1 point each (its median idx).
        pick = np.linspace(0, ngroups - 1, budget).astype(np.int64)
        chosen = []
        for gi in pick:
            s, e = starts[gi], ends[gi]
            chosen.append(order[s + (e - s) // 2])
        return np.unique(np.asarray(chosen, dtype=np.int64))

    alloc = np.ones(ngroups, dtype=np.int64)
    remaining = budget - ngroups
    if remaining > 0:
        extra_f = remaining * (sizes / sizes.sum())
        extra = np.floor(extra_f).astype(np.int64)
        # distribute the rounding remainder to the largest fractional parts
        short = remaining - int(extra.sum())
        if short > 0:
            frac = extra_f - extra
            take = np.argsort(frac, kind="stable")[::-1][:short]
            extra[take] += 1
        alloc += extra
    alloc = np.minimum(alloc, sizes)

    out = np.empty(int(alloc.sum()), dtype=np.int64)
    pos = 0
    for gi in range(ngroups):
        k = int(alloc[gi])
        if k <= 0:
            continue
        s, e = starts[gi], ends[gi]
        sz = e - s
        if k >= sz:
            sel = order[s:e]
        else:
            # evenly-spaced (stride) within the group's sorted indices
            local = np.linspace(0, sz - 1, k).astype(np.int64)
            sel = order[s + local]
        out[pos:pos + sel.shape[0]] = sel
        pos += sel.shape[0]
    return np.unique(out[:pos])


# =========================================================================
# Rasterizer (numpy software splatting, anti-aliased, deterministic)
# =========================================================================
def _radius_for(m: int) -> float:
    return float(np.clip(np.sqrt(50_000.0 / max(m, 1)), 0.9, 3.0))


def _rasterize(px: np.ndarray, py: np.ndarray, rgba: np.ndarray,
               w: int, h: int, radius: float) -> np.ndarray:
    """Splat anti-aliased Gaussian points with density-aware alpha compositing."""
    acc_rgb = np.zeros((h, w, 3), dtype=np.float64)
    acc_w = np.zeros((h, w), dtype=np.float64)

    sigma = max(radius * 0.5, 0.5)
    half = int(np.ceil(sigma * 2.5))
    offs = np.arange(-half, half + 1)
    kdx, kdy = (a.ravel() for a in np.meshgrid(offs, offs))
    koff = kdx.shape[0]

    ix = np.floor(px).astype(np.int64)
    iy = np.floor(py).astype(np.int64)
    fx = (px - ix).astype(np.float32)
    fy = (py - iy).astype(np.float32)

    # weights (n, koff): gaussian of distance from the sub-pixel point center
    dx = kdx[None, :].astype(np.float32) - fx[:, None]
    dy = kdy[None, :].astype(np.float32) - fy[:, None]
    wgt = np.exp(-(dx * dx + dy * dy) / (2.0 * sigma * sigma)).astype(np.float32)
    wgt *= rgba[:, 3][:, None]

    tx = ix[:, None] + kdx[None, :]
    ty = iy[:, None] + kdy[None, :]
    valid = (tx >= 0) & (tx < w) & (ty >= 0) & (ty < h)

    n = px.shape[0]
    pidx = np.broadcast_to(np.arange(n)[:, None], (n, koff))
    tx = tx[valid]; ty = ty[valid]
    ww = wgt[valid]
    pc = rgba[pidx[valid]]                       # (K,4)

    np.add.at(acc_w, (ty, tx), ww)
    np.add.at(acc_rgb[..., 0], (ty, tx), ww * pc[:, 0])
    np.add.at(acc_rgb[..., 1], (ty, tx), ww * pc[:, 1])
    np.add.at(acc_rgb[..., 2], (ty, tx), ww * pc[:, 2])

    col = acc_rgb / np.maximum(acc_w[..., None], 1e-9)
    alpha = 1.0 - np.exp(-DENSITY_K * acc_w)     # dense → more opaque, never >1

    out = np.zeros((h, w, 4), dtype=np.uint8)
    out[..., 0] = np.clip(col[..., 0] * 255.0, 0, 255)
    out[..., 1] = np.clip(col[..., 1] * 255.0, 0, 255)
    out[..., 2] = np.clip(col[..., 2] * 255.0, 0, 255)
    out[..., 3] = np.clip(alpha * 255.0, 0, 255)
    return out


# =========================================================================
# Public render entry point (used by convert.py AND the backfill CLI)
# =========================================================================
def render_thumbnail(
    out_dir: str,
    *,
    x_layout: np.ndarray,
    y_layout: np.ndarray,
    z: Optional[np.ndarray] = None,
    spatial_mode: str = "none",
    cell_types: Optional[list[str]] = None,
    type_idx: Optional[np.ndarray] = None,
    cell_type_colors: Optional[dict[str, str]] = None,
    gene_matrix=None,          # accepted for call-site compatibility; unused
    gene_names=None,           # (thumbnails never use a continuous gene gradient)
    width: int = THUMB_W,
    height: int = THUMB_H,
    max_points: Optional[int] = None,
) -> Optional[dict]:
    """
    Render `<out_dir>/thumbnail.png` (atomic). Returns a dict on success or None.
    Never raises: any failure is logged, the temp file removed, None returned.
    """
    # MAX_RENDER_POINTS is calibrated for ONE specimen filling the frame. A
    # cohort montage packs n specimens into the same frame, so the same budget
    # divided n ways renders each of them as speckle; callers in that position
    # pass a larger cap. Single-section callers are unaffected.
    cap = int(max_points) if max_points else MAX_RENDER_POINTS
    tmp_path = None
    try:
        if spatial_mode not in ("2d", "3d"):
            return None

        x = np.asarray(x_layout, dtype=np.float64).ravel()
        y = np.asarray(y_layout, dtype=np.float64).ravel()
        finite = np.isfinite(x) & np.isfinite(y)
        zz = None
        if spatial_mode == "3d" and z is not None:
            zz = np.asarray(z, dtype=np.float64).ravel()
            finite &= np.isfinite(zz)

        idx = np.flatnonzero(finite)
        if idx.size < 3:                          # too few valid cells → no thumbnail
            return None

        x = x[idx]; y = y[idx]
        ti = None
        if type_idx is not None:
            ti = np.asarray(type_idx).ravel()[idx]

        # --- display coordinates (u = horizontal, v = vertical) ---
        if spatial_mode == "3d":
            uv = _project_3d(np.column_stack([x, y, zz[idx]]))
            u, v = uv[:, 0], uv[:, 1]
        else:
            u, v = x, y

        # --- robust display range (drop only true outliers) ---
        ulo, uhi = _robust_bounds(u)
        vlo, vhi = _robust_bounds(v)
        if uhi <= ulo or vhi <= vlo:
            return None
        inb = (u >= ulo) & (u <= uhi) & (v >= vlo) & (v <= vhi)
        if inb.sum() < 3:
            return None
        u, v = u[inb], v[inb]
        if ti is not None:
            ti = ti[inb]

        # normalized coords for stratified spatial binning
        u01 = (u - ulo) / (uhi - ulo)
        v01 = (v - vlo) / (vhi - vlo)

        sel = _stratified_indices(u01, v01, ti, cap)
        u, v = u[sel], v[sel]
        sti = ti[sel] if ti is not None else None
        m = u.shape[0]

        rgba, var_label = _build_colors(m, sti, cell_types, cell_type_colors)

        # --- fit to pixels: one shared scale, centered, ~PAD_FRAC padding,
        #     screen-Y down (larger v lower) to match the viewer flipY:true ---
        uspan, vspan = uhi - ulo, vhi - vlo
        avail_w = width * (1.0 - 2.0 * PAD_FRAC)
        avail_h = height * (1.0 - 2.0 * PAD_FRAC)
        scale = min(avail_w / uspan, avail_h / vspan)
        draw_w, draw_h = uspan * scale, vspan * scale
        ox = (width - draw_w) / 2.0
        oy = (height - draw_h) / 2.0
        px = ox + (u - ulo) * scale
        py = oy + (v - vlo) * scale               # y-down: larger v → larger row

        img = _rasterize(px, py, rgba, width, height, _radius_for(m))

        # --- atomic write: temp → validate → replace ---
        tmp_path = os.path.join(out_dir, f".thumbnail.{os.getpid()}.{uuid.uuid4().hex}.tmp.png")
        with open(tmp_path, "wb") as f:
            f.write(_png_bytes(img))
        dims = _png_dims(tmp_path)
        if os.path.getsize(tmp_path) == 0 or dims != (width, height):
            raise ValueError(f"thumbnail validation failed (dims={dims})")
        final_path = os.path.join(out_dir, "thumbnail.png")
        os.replace(tmp_path, final_path)
        tmp_path = None

        return {
            "path": "thumbnail.png",
            "var": var_label,
            "n_drawn": int(m),
            "n_valid": int(idx.size),
            "sample_cap": cap,
        }
    except Exception as exc:
        sys.stderr.write(f"[thumbnail] render failed: {type(exc).__name__}: {exc}\n")
        sys.stderr.write(traceback.format_exc())
        if tmp_path and os.path.exists(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        return None


# =========================================================================
# Backfill: read the CONVERTED dataset (cells.bin + meta.json) and render
# =========================================================================
def _cells_dtype(record_layout: list[dict]) -> np.dtype:
    m = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}
    return np.dtype([(c["name"], m[c["dtype"]]) for c in record_layout])


def render_for_converted(dataset_dir: str) -> Optional[dict]:
    """Render a thumbnail from an already-converted dataset directory, using its
    persisted coordinates and Cell-Type palette (never the original .h5ad)."""
    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        raise FileNotFoundError(f"meta.json not found in {dataset_dir}")
    with open(meta_path) as f:
        meta = json.load(f)

    spatial_mode = ((meta.get("spatial") or {}).get("mode")) or "none"
    if spatial_mode not in ("2d", "3d"):
        return None                               # non-spatial → keep placeholder

    layout = meta.get("record_layout")
    cells_path = os.path.join(dataset_dir, "cells.bin")
    if not layout or not os.path.isfile(cells_path):
        raise FileNotFoundError("record_layout / cells.bin missing")

    arr = np.fromfile(cells_path, dtype=_cells_dtype(layout))
    names = arr.dtype.names
    x = arr["x"]; y = arr["y"]
    z = arr["z"] if ("z" in names and spatial_mode == "3d") else None
    ti = arr["cell_type_idx"] if "cell_type_idx" in names else None

    return render_thumbnail(
        dataset_dir,
        x_layout=x, y_layout=y, z=z,
        spatial_mode=spatial_mode,
        cell_types=meta.get("cell_types"),
        type_idx=ti,
        cell_type_colors=meta.get("cell_type_colors"),
    )


# ---- path containment (reuse-alike of the backend's dataset guards) ------
def _safe_dataset_dir(datasets_root: str, name: str) -> Optional[str]:
    """Resolve <root>/<name>, rejecting traversal / absolute / symlink escape."""
    if not name or name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
        return None
    root = os.path.realpath(datasets_root)
    target = os.path.realpath(os.path.join(root, name))
    if target != root and not target.startswith(root + os.sep):
        return None
    if not os.path.isdir(target):
        return None
    return target


def _datasets_root() -> str:
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "datasets")


def _has_valid_thumb(dataset_dir: str) -> bool:
    p = os.path.join(dataset_dir, "thumbnail.png")
    return os.path.isfile(p) and os.path.getsize(p) > 0 and _png_dims(p) is not None


def _is_spatial(dataset_dir: str) -> bool:
    try:
        with open(os.path.join(dataset_dir, "meta.json")) as f:
            return ((json.load(f).get("spatial") or {}).get("mode")) in ("2d", "3d")
    except Exception:
        return False


def _cli(argv: list[str]) -> int:
    import argparse
    ap = argparse.ArgumentParser(
        prog="python -m backend.thumbnail",
        description="Generate preview thumbnails for converted PointillViz datasets.",
    )
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dataset", help="dataset directory name under datasets/")
    g.add_argument("--all-missing", action="store_true",
                   help="generate for every spatial dataset lacking a valid thumbnail")
    ap.add_argument("--force", action="store_true",
                    help="overwrite an existing thumbnail")
    args = ap.parse_args(argv)

    root = _datasets_root()

    if args.dataset:
        targets = [args.dataset]
        explicit = True
    else:
        explicit = False
        targets = sorted(
            d for d in os.listdir(root)
            if os.path.isdir(os.path.join(root, d)) and _is_spatial(os.path.join(root, d))
        )

    rc = 0
    for name in targets:
        ddir = _safe_dataset_dir(root, name)
        if ddir is None:
            unsafe = (not name or name in (".", "..") or "/" in name
                      or "\\" in name or "\x00" in name)
            reason = "unsafe dataset name" if unsafe else "dataset not found"
            sys.stderr.write(f"[thumbnail] {name!r}: {reason}\n")
            if explicit:
                rc = 2
            continue
        if not os.path.isfile(os.path.join(ddir, "meta.json")):
            sys.stderr.write(f"[thumbnail] {name}: not a converted dataset (no meta.json)\n")
            if explicit:
                rc = 2
            continue
        if not explicit and not _is_spatial(ddir):
            continue
        if _has_valid_thumb(ddir) and not args.force:
            print(f"[thumbnail] {name}: skip (thumbnail exists; use --force)")
            continue
        try:
            info = render_for_converted(ddir)
        except Exception as exc:
            sys.stderr.write(f"[thumbnail] {name}: FAILED — {type(exc).__name__}: {exc}\n")
            rc = 1
            continue
        if info is None:
            if _is_spatial(ddir):
                sys.stderr.write(f"[thumbnail] {name}: FAILED — no thumbnail produced\n")
                rc = 1
            else:
                print(f"[thumbnail] {name}: skip (non-spatial)")
            continue
        # keep manifest/meta has_thumbnail in sync after (re)generation
        _sync_has_thumbnail(root, name, True, ddir)
        print(f"[thumbnail] {name}: OK ({info['n_drawn']}/{info['n_valid']} cells, "
              f"var={info['var']}) → thumbnail.png")
    return rc


def _sync_has_thumbnail(root: str, name: str, value: bool, ddir: str) -> None:
    """Best-effort: reflect a (re)generated thumbnail in meta.json + manifest.json
    using the project's existing on-disk conventions. Never raises."""
    try:
        meta_path = os.path.join(ddir, "meta.json")
        with open(meta_path) as f:
            meta = json.load(f)
        thumb = meta.get("thumbnail") or {}
        thumb = {**thumb, "path": "thumbnail.png"} if value else None
        meta["thumbnail"] = thumb
        with open(meta_path, "w") as f:
            json.dump(meta, f, indent=1)
    except Exception:
        pass
    try:
        man_path = os.path.join(root, "manifest.json")
        with open(man_path) as f:
            man = json.load(f)
        for e in man.get("datasets", []):
            if e.get("name") == name:
                e["has_thumbnail"] = bool(value)
        with open(man_path, "w") as f:
            json.dump(man, f, indent=1)
    except Exception:
        pass


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv[1:]))
