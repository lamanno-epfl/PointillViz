"""
Surface-depth reconstruction for the 3D "Depth from Surface" slab mode.

Given a 3D point cloud (the cell centroids), estimate for every cell its
shortest *inward* distance from the reconstructed outer tissue surface. This is
NOT distance-to-center, radius, or a bounding-box coordinate — it is the
distance to a concavity-aware surface built with a 3D alpha-shape.

Why an alpha-shape (and only scipy)
-----------------------------------
The only geometry dependency available in this environment is SciPy
(scipy.spatial.Delaunay / cKDTree) — no open3d/trimesh/pyvista/alphashape. A 3D
alpha-shape is the canonical concavity-aware surface and is expressible with
exactly those primitives:

  1. Delaunay-tetrahedralize the points.
  2. Drop tetrahedra whose circumsphere radius exceeds `alpha` — this is what
     "carves in" the concavities a convex hull would bridge over.
  3. The surface is the set of triangular faces belonging to exactly ONE
     surviving tetrahedron (boundary faces of the alpha-complex).
  4. Each cell's depth = distance from that cell to the nearest surface vertex,
     measured in the SAME physical (axis-scaled) coordinate system.

Distance-to-nearest-surface-vertex (rather than exact point-to-triangle) is used
deliberately: with a dense-enough surface it is within a vertex spacing of the
true distance, is O(n log n) via a KD-tree, and cannot produce the sign/spike
artifacts an approximate signed mesh distance can. Depth is unsigned; boundary
cells land at ~0.

Disconnected components
-----------------------
Tetrahedra sharing a face are unioned into components; a cell's depth is
measured against the surface of ITS OWN component only, so two genuinely
separate tissue pieces are never bridged by one artificial outer hull.

Everything here is pure numpy/scipy and never raises out to the caller: on any
degenerate input it returns a structured `{"ok": False, "reason": ...}` so the
UI can keep Box mode working and explain why.
"""

from __future__ import annotations

import numpy as np

# Default alpha as a multiple of the median Delaunay edge length. ~2.5x keeps
# the surface tight enough to follow real concavities while tolerating the
# irregular spacing of biological point clouds; smaller shreds the surface,
# larger fills concavities back in toward the convex hull.
DEFAULT_ALPHA_FACTOR = 2.5
# Boundary triangles are decimated to at most this many for the display mesh
# ONLY. Per-cell depth always uses the full-resolution surface.
MAX_DISPLAY_TRIS = 4000
MAX_DISPLAY_VERTS = 6000
MIN_POINTS = 12                # below this a 3D surface is meaningless


def _finite_xyz(x, y, z):
    xyz = np.column_stack([np.asarray(x, float),
                           np.asarray(y, float),
                           np.asarray(z, float)])
    finite = np.isfinite(xyz).all(axis=1)
    return xyz, finite


def _circumradii(points, simplices):
    """Circumsphere radius of every tetrahedron (vectorized)."""
    p = points[simplices]                      # (m, 4, 3)
    a = p[:, 0]; b = p[:, 1] - a; c = p[:, 2] - a; d = p[:, 3] - a
    # Solve 2*[b;c;d] . x = [|b|^2; |c|^2; |d|^2] for the circumcenter offset x.
    M = 2.0 * np.stack([b, c, d], axis=1)      # (m, 3, 3)
    rhs = np.stack([(b * b).sum(1), (c * c).sum(1), (d * d).sum(1)], axis=1)
    dets = np.linalg.det(M)
    r = np.full(len(simplices), np.inf)
    ok = np.abs(dets) > 1e-12                   # skip near-degenerate (sliver) tets
    if ok.any():
        # numpy 2.x stacked solve wants b as (..., M, K).
        sol = np.linalg.solve(M[ok], rhs[ok][..., None])[..., 0]
        r[ok] = np.linalg.norm(sol, axis=1)
    return r


def _boundary_faces(simplices, keep):
    """Triangular faces belonging to exactly one KEPT tetrahedron."""
    kept = simplices[keep]
    faces = np.concatenate([
        kept[:, [0, 1, 2]], kept[:, [0, 1, 3]],
        kept[:, [0, 2, 3]], kept[:, [1, 2, 3]],
    ], axis=0)
    faces_sorted = np.sort(faces, axis=1)
    uniq, counts = np.unique(faces_sorted, axis=0, return_counts=True)
    return uniq[counts == 1]                    # surface = faces shared by one tet


def _components(n_points, simplices, keep):
    """Union-find over kept tets that share a triangular face → per-point label."""
    parent = np.arange(n_points)

    def find(i):
        root = i
        while parent[root] != root:
            root = parent[root]
        while parent[i] != root:
            parent[i], i = root, parent[i]
        return root

    def union(i, j):
        ri, rj = find(i), find(j)
        if ri != rj:
            parent[ri] = rj

    for tet in simplices[keep]:
        union(tet[0], tet[1]); union(tet[0], tet[2])
        union(tet[0], tet[3]); union(tet[1], tet[2])
    labels = np.array([find(i) for i in range(n_points)])
    # Compact labels to 0..k-1
    _, labels = np.unique(labels, return_inverse=True)
    return labels


def compute_surface_depth(x, y, z, *, axis_scale=None,
                          alpha_factor=DEFAULT_ALPHA_FACTOR):
    """
    Returns a dict describing per-cell surface depth over the ORIGINAL indexing
    (length == len(x)); cells that were non-finite or unreachable get depth NaN.

    On success::

        {"ok": True,
         "depth": float32[n_cells],        # NaN where invalid
         "max_depth": float,
         "n_valid": int, "n_components": int,
         "units_scaled": bool,             # was an anisotropic scale applied
         "method": "alpha_shape",
         "alpha": float,
         "mesh": {"vertices": [[x,y,z],...],   # DISPLAY-ONLY, decimated, UNSCALED
                  "triangles": [[i,j,k],...],
                  "depth_at_vertex": [...]},    # 0 on the surface, for colouring
         }

    On failure::  {"ok": False, "reason": "...", "n_valid": int}
    """
    try:
        from scipy.spatial import Delaunay, cKDTree
    except Exception as exc:                     # pragma: no cover
        return {"ok": False, "reason": f"SciPy unavailable: {exc}", "n_valid": 0}

    xyz, finite = _finite_xyz(x, y, z)
    n_total = xyz.shape[0]
    valid_idx = np.nonzero(finite)[0]
    if valid_idx.size < MIN_POINTS:
        return {"ok": False, "n_valid": int(valid_idx.size),
                "reason": f"Too few valid 3D points ({valid_idx.size}); "
                          f"need at least {MIN_POINTS}."}

    pts_raw = xyz[valid_idx]
    # De-duplicate coincident coordinates (Qhull rejects them, and duplicates
    # would otherwise force depth 0 onto interior stacks). Depth is copied back
    # to every duplicate afterwards.
    uniq, inverse = np.unique(pts_raw, axis=0, return_inverse=True)
    if uniq.shape[0] < MIN_POINTS:
        return {"ok": False, "n_valid": int(uniq.shape[0]),
                "reason": f"Too few distinct coordinates ({uniq.shape[0]})."}

    # Physical scaling: apply the SAME anisotropic axis scale used for spatial
    # distance elsewhere, so reconstruction and distance share one metric. We
    # never normalize axes independently — a single shared scale only.
    scale = np.array([1.0, 1.0, 1.0])
    units_scaled = False
    if axis_scale:
        s = np.array([abs(axis_scale.get("x", 1) or 1),
                      abs(axis_scale.get("y", 1) or 1),
                      abs(axis_scale.get("z", 1) or 1)], float)
        if np.isfinite(s).all() and (s > 0).all() and not np.allclose(s, s[0]):
            scale = s / s.max()
            units_scaled = True
    P = uniq * scale                             # physical coordinates

    # Reject (near-)coplanar clouds: no meaningful interior to have depth in.
    centered = P - P.mean(0)
    svals = np.linalg.svd(centered, compute_uv=False)
    if svals.size < 3 or svals[2] < 1e-9 * max(svals[0], 1e-12):
        return {"ok": False, "n_valid": int(uniq.shape[0]),
                "reason": "Points are coplanar/degenerate; no 3D interior."}

    try:
        tri = Delaunay(P)
    except Exception as exc:
        return {"ok": False, "n_valid": int(uniq.shape[0]),
                "reason": f"Delaunay tetrahedralization failed ({exc})."}

    simplices = tri.simplices
    if simplices.shape[0] == 0:
        return {"ok": False, "n_valid": int(uniq.shape[0]),
                "reason": "Empty tetrahedralization."}

    # Alpha threshold from the Delaunay edge-length distribution.
    edge = np.linalg.norm(P[simplices[:, 0]] - P[simplices[:, 1]], axis=1)
    med_edge = float(np.median(edge)) or 1.0
    alpha = alpha_factor * med_edge
    radii = _circumradii(P, simplices)
    keep = radii <= alpha
    if not keep.any():                           # alpha too tight — fall back to hull
        keep = np.isfinite(radii)

    faces = _boundary_faces(simplices, keep)
    if faces.shape[0] < 4:
        return {"ok": False, "n_valid": int(uniq.shape[0]),
                "reason": "Reconstructed surface has too few faces."}

    labels = _components(uniq.shape[0], simplices, keep)
    n_comp = int(labels.max() + 1)

    # Per-component depth: distance from each point to the nearest boundary
    # vertex of its OWN component (never a neighbouring component's surface).
    depth_uniq = np.full(uniq.shape[0], np.nan)
    surf_mask = np.zeros(uniq.shape[0], bool)
    surf_mask[np.unique(faces)] = True
    for comp in range(n_comp):
        cmask = labels == comp
        csurf = np.nonzero(cmask & surf_mask)[0]
        cpts = np.nonzero(cmask)[0]
        if csurf.size == 0:
            depth_uniq[cpts] = 0.0               # component with no boundary → treat as surface
            continue
        tree = cKDTree(P[csurf])
        d, _ = tree.query(P[cpts], k=1)
        depth_uniq[cpts] = d

    depth_uniq = np.maximum(depth_uniq, 0.0)
    depth_valid = depth_uniq[inverse]            # back to per-valid-point
    depth = np.full(n_total, np.nan, dtype=np.float32)
    depth[valid_idx] = depth_valid.astype(np.float32)
    max_depth = float(np.nanmax(depth)) if np.isfinite(depth).any() else 0.0

    mesh = _display_mesh(uniq, faces, surf_mask, depth_uniq, scale)

    return {
        "ok": True,
        "depth": depth,
        "max_depth": max_depth,
        "n_valid": int(valid_idx.size),
        "n_components": n_comp,
        "units_scaled": units_scaled,
        "method": "alpha_shape",
        "alpha": float(alpha),
        "mesh": mesh,
    }


def _display_mesh(uniq_scaled_free, faces, surf_mask, depth_uniq, scale):
    """
    A decimated, UNSCALED surface mesh for drawing only. Vertices are returned
    in the dataset's own coordinate frame (divide the physical scale back out)
    so the frontend can place them with the same positions it draws cells at.
    Per-cell depth is unaffected by this decimation.
    """
    verts_all = uniq_scaled_free                 # UNSCALED unique points (drawn where cells are)
    surf_v = np.unique(faces)
    tris = faces

    if tris.shape[0] > MAX_DISPLAY_TRIS:
        step = int(np.ceil(tris.shape[0] / MAX_DISPLAY_TRIS))
        tris = tris[::step]
        surf_v = np.unique(tris)

    # Re-index the kept vertices densely.
    remap = -np.ones(verts_all.shape[0], dtype=np.int64)
    remap[surf_v] = np.arange(surf_v.size)
    tris_re = remap[tris]
    tris_re = tris_re[(tris_re >= 0).all(axis=1)]
    v = verts_all[surf_v]                        # already unscaled (input was unique raw pts)
    if v.shape[0] > MAX_DISPLAY_VERTS:
        # keep triangles referencing the first MAX_DISPLAY_VERTS only
        keepv = np.arange(MAX_DISPLAY_VERTS)
        vset = set(keepv.tolist())
        tmask = np.array([all(t in vset for t in tri) for tri in tris_re]) \
            if tris_re.size else np.zeros(0, bool)
        tris_re = tris_re[tmask]
        v = v[:MAX_DISPLAY_VERTS]

    return {
        "vertices": v.round(3).tolist(),
        "triangles": tris_re.astype(int).tolist(),
        "depth_at_vertex": [0.0] * v.shape[0],   # boundary vertices are on the surface
    }
